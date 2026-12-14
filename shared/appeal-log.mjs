// ============================================================================
//  申诉流水
//
//  申诉是「AI 判定错误」信号中信息量最大的一类，此前没有落盘：
//    · 采纳时仅保留结论（pageVerdicts / 窗口缓存），无法还原申诉原因；
//    · 驳回时没有任何记录。
//  因此事后无法追溯申诉过程与依据。
//
//  形态与 error-log.mjs 一致：
//    · 按天一个 JSONL（appeals/YYYY-MM-DD.jsonl），一行一次申诉；
//    · 记录三种结局：采纳、驳回、未进入裁决（blocked，见下方 result 字段）；
//    · 同时记录完整提示词与模型原话，用于复盘。
//
//  与异常流水的分工：
//    · errors/ 记录未获得可用结论的技术故障（网络、解析），不分档位；
//    · 本账记录申诉事件本身，成功与失败均记录，两端合并。
//    一次申诉解析失败时两个文件各有一条，属于正常情况。
//
//  两项取舍：
//    · 提示词落盘（本账的存在意义），包含页面标题与用户理由，
//      因此 appeals/ 位于 .gitignore 中。
//    · 截图不落盘：base64 数据单次数 MB 且属于屏幕内容本身，
//      提示词中以占位行替代（复用 error-log 的 slimMessages）。
//
//  保留期跟随明细证据保留期（retentionDays）。
//  APPEAL_KEEP_DAYS 仅为无参调用时的兜底值。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { slimMessages } from './error-log.mjs';
import { stamp } from './stamp.mjs';
import { dataPath } from './paths.mjs';

const DIR = dataPath('shared/appeals');
// 申诉流水跟随明细证据保留期；该值仅为无参调用时的兜底。
export const APPEAL_KEEP_DAYS = 30;
const NOTE_MAX = 200;          // 用户理由长度上限（界面同样限制 200 字）
const WHY_MAX = 200;           // AI 裁决理由长度上限
const REPLY_MAX = 2000;        // 模型原话长度上限（可能包含较长思维链）
const ERR_MAX = 400;

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * 计算一次申诉的最终结局，两端 correctXxx 共用该实现。
 *
 * 判据全部基于返回值，不修改内部各 return 分支：
 *   · 无错误且 accepted 为真：accept；为假：reject（AI 裁决驳回）
 *   · 有错误且未调用模型：blocked（黑名单、限额用尽、未配置读图模型等）
 *   · 有错误且已调用模型：error（请求失败）或 parse（返回内容无法解析）
 *
 * @param r     correctXxx 的返回值
 * @param trace 该次申诉的上下文（called 由内部在模型调用后填入）
 */
export function appealResult(r, trace) {
  if (!r || !r.error) return (r && r.accepted) ? 'accept' : 'reject';
  if (!trace || !trace.called) return 'blocked';
  return trace.called.error ? 'error' : 'parse';
}

/**
 * 将本次申诉的裁决补写至 AI 总账（ai-calls/）。提示词部分已由 callModel 记录，
 * 结论部分仅此处可知（见 ai-call-log.mjs 的「一次调用两行」）。
 *
 * 驳回时 action 留空：驳回表示原结论未改变，不是放行；
 * 写为 pass 会在复盘中产生未实际发生的放行记录。
 * 两端申诉共用该实现。
 */
export function noteAppealVerdict(trace, r, res) {
  const c = trace && trace.called;
  if (!c || !c.call) return;
  const v = (r && r.verdict) || {};
  c.call.done({
    action: res === 'accept' ? 'pass' : '',
    by: 'user',
    // 本次依据：仅采纳会产生「申诉采纳」结论；驳回不改变任何状态。
    basis: res === 'accept' ? 'user' : '',
    basisWhy: res === 'accept' ? 'user-appeal' : '',
    r: (r && r.why) || (r && r.error) || '',
    cat: v.cat || '',
    // 申诉前后的类别：判定详情「申诉裁决」显示原类别与申诉类别，口径与桌面申诉一致。
    oldCat: String((trace && trace.oldCat) || ''),
    wantCat: String((trace && trace.wantCat) || ''),
    d: (typeof v.d === 'number') ? v.d : null,
    c: (typeof v.c === 'number') ? v.c : null,
  });
}

/**
 * 记录一次申诉，无论结果如何均记录（见文件头）。
 *
 * @param ts    提交时刻
 * @param src   申诉来源：'browser' 或 'desktop'
 * @param kind  记账档位：'appeal'（无图）或 'apx-img'（带图）
 * @param host, url, key          浏览器端申诉对象
 * @param app, cls, title         桌面端申诉对象（浏览器端也填写 title）
 * @param note  用户填写的理由
 * @param image 是否包含截图（1/0），图片本身不落盘
 * @param result 结局：'accept' 采纳 · 'reject' 驳回 · 'parse' 返回内容无法解析 ·
 *               'error' 调用失败 · 'blocked' 未进入裁决（黑名单、限额用尽、
 *               未配置读图模型、理由为空等），原因写入 err
 * @param why   AI 给出的裁决依据
 * @param err   失败或未受理的原因
 * @param msgs  发出的完整提示词（数组，格式同 ai-client 的 messages）
 * @param called callModel 的返回值（读取 text / thinking / 耗时）
 *
 * 写入失败仅记录日志，不影响申诉本身（同 recordSample）。
 */
export function recordAppeal({
  ts = Date.now(), src = '', kind = 'appeal',
  host = '', url = '', key = '', app = '', cls = '', title = '',
  note = '', image = 0, result = '', why = '', err = '',
  oldCat = '', wantCat = '', d = null, c = null,
  msgs = null, called = null,
} = {}) {
  try {
    const rec = {
      ts,
      src: src === 'desktop' ? 'desktop' : (src === 'day' ? 'day' : 'browser'),
      kind: kind === 'apx-img' ? 'apx-img' : 'appeal',
      // 申诉对象：两端分别填写对应字段，另一侧为空串
      host: clean(host, 120),
      url: clean(url, 300),
      key: clean(key, 300),
      app: clean(app, 60),
      cls: clean(cls, 80),
      title: clean(title, 120),
      note: clean(note, NOTE_MAX),
      image: image ? 1 : 0,
      result,
      why: clean(why, WHY_MAX),
      err: clean(err, ERR_MAX),
      // 裁决前后的类别与分数，申诉记录表与判定详情共用。
      oldCat: clean(oldCat, 16),
      wantCat: clean(wantCat, 16),
      d: (typeof d === 'number' && Number.isFinite(d)) ? d : null,
      c: (typeof c === 'number' && Number.isFinite(c)) ? c : null,
      // ── 完整往来 ────────────────────────────────────────────────
      // 提示词与模型原话为本账存在的意义（见文件头），截图以占位行替代。
      prompt: msgs ? slimMessages(msgs) : [],
      reply: String((called && called.text) || '').slice(0, REPLY_MAX),
      thinking: String((called && called.thinking) || '').slice(0, REPLY_MAX),
      model: String((called && called.model) || ''),
      ms: (called && Number.isFinite(called.ms)) ? called.ms : null,
    };
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(path.join(DIR, dayOf(ts) + '.jsonl'), JSON.stringify({ t: stamp(rec.ts), ...rec }) + '\n');
  } catch (e) {
    console.log('  [申诉流水] 写不进去：' + ((e && e.message) || e));
  }
}

/** 返回某一天的申诉流水（倒序，新的在前），无记录时返回空数组。 */
export function readAppealsOfDay(day) {
  const f = path.join(DIR, String(day || dayOf()) + '.jsonl');
  try {
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  } catch {
    return [];
  }
}

/** 返回存在文件的日期（倒序），供按天查询使用。 */
export function appealDays() {
  try {
    return fs.readdirSync(DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map(f => f.slice(0, 10)).sort().reverse();
  } catch {
    return [];
  }
}

/** 删除过期文件，服务启动时执行一次（与 pruneErrors、pruneSamples 同一位置）。 */
export function pruneAppeals(keepDays = APPEAL_KEEP_DAYS) {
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
