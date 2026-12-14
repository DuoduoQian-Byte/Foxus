// ============================================================================
//  AI 调用总账，为判定详情查询提供数据。
//
//  回答「这一次为什么如此判定」需要当时的完整提示词与模型回答，
//  此前这些信息没有落盘：
//    · ai-client.mjs 仅保留内存中最近 20 条（recentAiCalls），重启后清空；
//    · errors/ 仅在失败时记录，用于排障而非复盘；
//    · decisions/ 记录去重后的判定事件，不是调用记录。
//  因此事后无法追溯判定依据，本账本用于补足该缺口。
//
//  形态：按天一个 JSONL（ai-calls/YYYY-MM-DD.jsonl），一行一次调用。
//
//  一次调用写两行：
//      {"t":"call",    cid, ts, time, kind, model, ms, ok, err, target, prompt, reply, thinking}
//      {"t":"verdict", cid, ts, time, action, cat, d, c, by, basis, basisWhy, r, vat, items?}
//    time 为本地时间字符串，供阅读；ts 为毫秒时刻，用于排序与对齐。
//    拆分为两行的原因：结论在调用点解析后才确定，callModel 写入第一行时尚不可见。
//    由调用点通过 recordAiVerdict 补写第二行，即使遗漏也不丢失调用记录；
//    若等待结论后一并写入，则每个调用点均需挂载回调，遗漏一次即丢失整条记录。
//    readAiCallsOfDay 读取时按 cid 合并两行。
//
//  三项约束：
//    · 截图不落盘：base64 数据单次数 MB，提示词中以占位行替代（复用 error-log 的 slimMessages）。
//    · 内容包含屏幕文字（窗口标题、OCR 原文、网页正文摘要），因此 ai-calls/ 位于
//      .gitignore 中，与 errors/、appeals/ 一致。
//    · 保留 AI_CALL_KEEP_DAYS 天。该账本数据量最大（单日数百行、数 MB），
//      保留期直接决定磁盘占用，修改前需核对 usage.json 的日调用量。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { slimMessages } from './error-log.mjs';
import { dataPath } from './paths.mjs';

const DIR = dataPath('shared/ai-calls');
export const AI_CALL_KEEP_DAYS = 30;
const REPLY_MAX = 4000;        // 模型原话与思维链的保留长度
const ERR_MAX = 400;
const ITEM_MAX = 32;           // verdict.items 保留条数上限

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/** 供阅读的本地时间（秒级）。ts 仍保留，用于排序与对齐。 */
function clockOf(ts = Date.now()) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return dayOf(ts) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

let seq = 0;
/** 每次调用一个 id，同一天内唯一即可（读取按天分文件，跨天不会重复）。 */
export function newCid() {
  seq = (seq + 1) % 100000;
  return Date.now().toString(36) + '-' + seq.toString(36)
       + '-' + Math.random().toString(36).slice(2, 6);
}

function append(rec) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    // 按调用发生的日期分文件：重判历史日时调用发生在今天，记入今天，费用计入当日。
    fs.appendFileSync(path.join(DIR, dayOf(rec.ts) + '.jsonl'), JSON.stringify(rec) + '\n');
  } catch (e) {
    console.log('  [AI 总账] 写不进去：' + ((e && e.message) || e));
  }
}

/**
 * 记录一次 AI 调用的往来（提示词与回答）。由 callModel 统一调用：
 * 该处为全项目唯一出口，可覆盖全部调用点，确保不遗漏任何档位。
 *
 * @param cid    调用 id（由 callModel 生成，通过返回值的 .call 供调用点回填）
 * @param kind   调用档位：coarse / title / deepen / sample / vision / appeal / apx-img / page / block
 * @param target 本次判定对象 {app, cls, title, key, host, url, n}，各档填写对应字段
 * @param msgs   发出的完整提示词（数组，格式同 ai-client 的 messages）
 * @param result callModelRaw 的返回值（读取 text / thinking / error / fail）
 *
 * 写入失败仅记录日志，不影响判定本身（同 recordSample / recordAppeal）。
 */
export function recordAiCall({ cid, ts = Date.now(), kind = '', model = '', ms = null,
                               msgs = null, result = null, target = null,
                               grabMs = null, innerMs = null,
                               uiaMs = null, shotMs = null, ocrMs = null } = {}) {
  const res = result || {};
  append({
    t: 'call',
    cid: String(cid || newCid()),
    ts,
    // 同时保留两列：ts 用于排序与跨账本对齐，time 供阅读。
    time: clockOf(ts),
    kind: clean(kind, 24),
    model: clean(model, 60),
    ms: Number.isFinite(ms) ? Math.round(ms) : null,
    // 本次调用前抓屏的耗时（毫秒）。
    // 用途与 ms 相同：定位「进入页面后十余秒才判定」时，需区分抓屏与模型两段耗时。
    // 两列需并排查看，仅看 ms 会遗漏抓屏耗时。
    // 非抽样档（判块、网页判定）没有抓屏步骤，此处为 null。
    grabMs: Number.isFinite(grabMs) ? Math.round(grabMs) : null,
    // 抓屏分段耗时：
    //   · innerMs 脚本内部总耗时，与 grabMs 的差值即 PowerShell 启停开销；
    //   · uiaMs   读取控件树（UIA 路径，控件较多时较慢）；
    //   · shotMs  窗口截图；
    //   · ocrMs   本机识别截图文字（OCR 路径，通常占比较大）。
    innerMs: Number.isFinite(innerMs) ? Math.round(innerMs) : null,
    uiaMs: Number.isFinite(uiaMs) ? Math.round(uiaMs) : null,
    shotMs: Number.isFinite(shotMs) ? Math.round(shotMs) : null,
    ocrMs: Number.isFinite(ocrMs) ? Math.round(ocrMs) : null,
    // ok 为 false 的行在界面标记感叹号，失败记录同样保留
    ok: !res.error,
    fail: clean(res.fail, 20),          // net / http / empty 等（见 ai-client 的 callModelRaw）
    err: clean(res.error, ERR_MAX),
    target: normTarget(target),
    prompt: msgs ? slimMessages(msgs) : [],
    reply: String(res.text || '').slice(0, REPLY_MAX),
    thinking: String(res.thinking || '').slice(0, REPLY_MAX),
  });
}

function normTarget(t) {
  const o = t || {};
  return {
    app: clean(o.app, 60), cls: clean(o.cls, 80), title: clean(o.title, 120),
    key: clean(o.key, 300), host: clean(o.host, 120), url: clean(o.url, 300),
    n: Number.isFinite(o.n) ? o.n : null,
    src: clean(o.src, 20),               // 'desktop' 或 'browser'，表示发起端
    // 活动命名使用：key 存放活动签名，from 与 to 存放活动的起止毫秒；
    // 缺少这两项时无法从模型原话回溯到对应活动。
    from: Number.isFinite(o.from) ? o.from : null,
    to: Number.isFinite(o.to) ? o.to : null,
    // 命名批次覆盖的时段：[[起,止], …]，表示一批块或一批窗口。
    // 判定详情页的「目标」列据此显示时段与块数。
    // from 与 to 表示一个活动，ranges 表示一批。
    ranges: Array.isArray(o.ranges)
      ? o.ranges.filter(r => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]))
          .slice(0, 6).map(r => [r[0], r[1]])
      : null,
  };
}

/**
 * 调用点解析出结论后补写一行。
 *
 * @param cid     对应的调用 id
 * @param action  'mask' | 'pass' | ''，未产生拦放结论时留空
 * @param items   一次判定多条内容的档位（deepen / sample）携带每条结果，供界面展开
 *
 * 可以不调用（如解析失败或该档位没有结论）。遗漏时仅对应列为空，
 * 调用与提示词仍保留在账本中，这是「一次调用两行」设计的目的（见文件头）。
 */
export function recordAiVerdict(cid, { action = '', cat = '', oldCat = '', wantCat = '', d = null, c = null,
                                       by = '', basis = '', basisWhy = '', r = '', vat = null,
                                       ok = null, rule = '',
                                       items = null, ts = Date.now() } = {}) {
  append({
    t: 'verdict',
    cid: String(cid || ''),
    ts,
    time: clockOf(ts),
    action: action === 'mask' ? 'mask' : (action === 'pass' ? 'pass' : ''),
    cat: clean(cat, 16),
    // 申诉前后类别：仅申诉档有值，其余写空串。
    oldCat: clean(oldCat, 16),
    wantCat: clean(wantCat, 16),
    d: Number.isFinite(d) ? d : null,
    c: Number.isFinite(c) ? c : null,
    // 业务成败，与 t:'call' 行的 ok 不同：ok 表示接口是否成功，vok 表示业务结果是否采纳。
    // 活动命名表示候选名是否通过本地校验；判块表示全部块是否解析成功且每条情节均有 kind。
    // null 表示该档位没有采纳概念（网页判定、申诉等）。
    // 字段名必须为 vok：读取时 Object.assign 会将结论行合并到调用行，
    // 同名会覆盖接口成败字段。
    vok: typeof ok === 'boolean' ? ok : null,
    rule: clean(rule, 120),              // 本地规则名，用于比较模型输出与规则结果的差异
    by: clean(by, 20),                   // 判据来源（见 timeline 的 BY_HELP）
    // 本次依据：与判定行使用同一套字段名与取值（basis-trace 的七组与 basisWhy）。
    // 该字段原名 src，属于判定行已停写的旧字段名，不能复用。
    basis: clean(basis, 20),
    basisWhy: clean(basisWhy, 24),
    r: clean(r, 200),
    vat: Number.isFinite(vat) ? vat : null,
    items: Array.isArray(items) ? items.slice(0, ITEM_MAX) : null,
  });
}

/**
 * 返回某一天的调用记录（新的在前），已合并 verdict。
 * 返回项形如 {cid, ts, kind, …, prompt, reply, action, cat, d, …}。
 */
export function readAiCallsOfDay(day) {
  const f = path.join(DIR, String(day || dayOf()) + '.jsonl');
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { return []; }
  const calls = new Map();               // cid → 记录（保持插入顺序 = 时间顺序）
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.t === 'call') {
      calls.set(r.cid, { ...r, action: '', cat: '', oldCat: '', wantCat: '', d: null, c: null, by: '',
                         basis: '', basisWhy: '', src: '', r: '',
                         vat: null, vok: null, rule: '', items: null });
    } else if (r.t === 'verdict' && calls.has(r.cid)) {
      // 后写入的 verdict 覆盖先前的：同一 cid 补写两次时以最新一次为准
      Object.assign(calls.get(r.cid), {
        action: r.action || '', cat: r.cat || '',
        oldCat: r.oldCat || '', wantCat: r.wantCat || '',
        d: r.d, c: r.c,
        by: r.by || '', basis: r.basis || '', basisWhy: r.basisWhy || '',
        r: r.r || '', vat: r.vat,
        // 旧账本没有 vok 字段，读取值为 undefined，统一转为 null，
        // 避免界面无法区分「字段缺失」与「结果为 false」。
        vok: typeof r.vok === 'boolean' ? r.vok : null,
        rule: r.rule || '',
        items: r.items || null,
      });
    }
    // 找不到对应调用行的 verdict 直接丢弃：没有往来的结论无法复盘
  }
  return [...calls.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

/** 返回存在文件的日期（倒序），供按天查询使用。 */
export function aiCallDays() {
  try {
    return fs.readdirSync(DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map(f => f.slice(0, 10)).sort().reverse();
  } catch {
    return [];
  }
}

/** 删除过期文件，服务启动时执行一次（与 pruneErrors、pruneAppeals 同一位置）。 */
export function pruneAiCalls(keepDays = AI_CALL_KEEP_DAYS) {
  const cutoff = Date.now() - keepDays * 86400000;
  let n = 0;
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
      const t = Date.parse(f.slice(0, 10) + 'T00:00:00');
      if (Number.isFinite(t) && t < cutoff) { fs.unlinkSync(path.join(DIR, f)); n++; }
    }
  } catch { /* 目录不存在表示尚未写入，属于正常情况 */ }
  return n;
}
