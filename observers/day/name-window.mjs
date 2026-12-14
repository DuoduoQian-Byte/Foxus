// V1 的生产实现：为一批窗口生成任务名（窗口级，按程序与标题去重）。
//
// 继承由调用方先经 inheritOf 计算（ep.kind 非空表示已确定），本模块仅生成名称。
// 模型给出的 kind 为无继承时的备选，最终 kind 由调用方按继承优先合并。
//
// 不读写 ai-labels.json：缓存由调用方管理。
// 单批最多 20 个窗口，与 dev 原型一致，避免一次请求输出被截断。

import { callModel } from '../../shared/ai-client.mjs';
import { normApp } from '../../shared/app-name.mjs';
import { usageKindsToday } from '../../shared/settings.mjs';
import { NAME_VERSION, buildMessages, parseItems } from './window-prompt.mjs';

const BATCH = 20;
const MAX_TOKENS = 8192;     // 按窗口条数分配，不按批数分配
const TIMEOUT_MS = 60000;

// ── 本地校验（与 dev/probe-task-level.mjs 同口径）────────────────
const charWidth = ch => {
  const cp = ch.codePointAt(0);
  return ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF)
    || (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF)
    || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFF60)
    || (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x1F300 && cp <= 0x1FAFF)) ? 2 : 1;
};
export const displayWidth = s => [...String(s || '')].reduce((a, ch) => a + charWidth(ch), 0);
const clipWidth = (s, maxW) => {
  const out = []; let w = 0;
  for (const ch of String(s || '')) { const cw = charWidth(ch); if (w + cw > maxW) break; out.push(ch); w += cw; }
  return out.join('');
};

export const V1_MIN_W = 8;
// 提示词规定 8 至 24 格，此处放宽至 32：提示词引导模型写短，
// 校验器保留裁剪与和兜底名比较长度的余地。
// 修改此处须同步检查 window-prompt.mjs 的规则 1 与规则 7。
export const V1_MAX_W = 32;

const ACTION_WORDS = ['操作', '使用', '整理', '浏览', '查看', '编辑', '处理', '调试', '查询', '搜索',
  '设计', '编写', '修改', '记录', '分析', '学习', '阅读', '启动', '打开'];
const GENERIC_WORDS = ['终端', '命令行', '网页', '文件', '内容', '消息', '界面', '窗口', '软件', '程序', '应用', '环境'];
const WEAK_OBJECTS = new Set(['项目', '数据', '资料', '工作', '事情', '东西', '事项']);

/** 结构判据：去除动作词与程序词后须保留具体对象。 */
export function structureOk(name) {
  const s0 = String(name || '');
  if (!s0) return false;
  let s = s0;
  for (const w of [...ACTION_WORDS, ...GENERIC_WORDS]) s = s.split(w).join('');
  s = s.replace(/[\s\p{P}\p{S}]/gu, '');
  const cjk = (s.match(/[一-鿿]/g) || []).length;
  if (cjk >= 2) return !WEAK_OBJECTS.has(s);
  return (s0.match(/[A-Za-z][A-Za-z0-9+#.]*/g) || []).some(w => w.length >= 2);
}

/** @returns {{ok:boolean, why:string}} */
export function checkTaskName(task) {
  const w = displayWidth(task);
  if (w < V1_MIN_W) return { ok: false, why: '太短' };
  if (w > V1_MAX_W) return { ok: false, why: '太宽' };
  if (!structureOk(task)) return { ok: false, why: '没有具体对象' };
  return { ok: true, why: '' };
}

// ── 兜底：不调用模型，按标题与程序逐级降级 ─────────────────────────
const FILE_EXT = /\.(md|txt|markdown|js|mjs|cjs|json|jsonl|html?|css|py|ts|tsx|jsx|log|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|csv|ya?ml|xml|sh|ps1|bat|toml|ini)$/i;
const APP_SUFFIX = /\s*[-–—|]\s*(文件资源管理器|资源管理器|记事本|Notepad|Visual Studio Code|Microsoft\s*Edge|Google Chrome)\s*$/i;
const APP_ONLY = /^(文件资源管理器|资源管理器|记事本|notepad|visual studio code|code|microsoft e?dge|edge|google chrome|chrome|微信|weixin|企业微信|wxwork|windows powershell|powershell|cmd|命令提示符|terminal|windows terminal|终端)$/i;

/**
 * 返回本地兜底使用的类别：
 *   标题为空且时长不足 60 秒时记为 neutral。该类记录为切换页面或窗口留下的碎片段，
 *   没有可判内容；更长的空标题窗口留空，等待模型或下次命名，
 *   避免将全屏游戏、播放器等直接归入沟通或等待类别。
 */
const BLANK_NEUTRAL_SEC = 60;
export function localKindOf(w) {
  return (!String((w && w.title) || '').trim() && (Number(w && w.sec) || 0) < BLANK_NEUTRAL_SEC)
    ? 'neutral' : '';
}

/** 生成兜底任务名：标题含至少 4 个汉字时使用标题，否则使用动作加程序，最后退回「其他」。 */
export function fallbackTask(app, title) {
  let t = String(title || '').replace(APP_SUFFIX, '').replace(FILE_EXT, '').trim();
  if (APP_ONLY.test(t)) t = '';
  const cjk = (t.match(/[一-鿿]/g) || []).length;
  if (cjk >= 4) return { name: clipWidth(t, V1_MAX_W), tier: 'title' };
  const a = normApp(app);
  const txt = clipWidth(t, 20);
  if (/terminal|cmd|powershell|pwsh|conhost|wt/.test(a)) return { name: txt && !/[:\\/]/.test(txt) ? '终端 ' + txt : '操作命令行终端', tier: 'app' };
  if (/msedge|chrome|firefox|brave|opera|vivaldi|chromium/.test(a)) return { name: txt ? '浏览 ' + txt : '浏览网页', tier: 'app' };
  if (/weixin|wechat|wxwork/.test(a)) return { name: '查看微信消息', tier: 'app' };
  if (/notepad|记事本/.test(a)) return { name: txt ? '编辑 ' + txt : '编辑文本', tier: 'app' };
  if (/explorer/.test(a)) return { name: txt ? '整理 ' + txt : '整理文件', tier: 'app' };
  if (/^code$|devenv|idea|webstorm|pycharm/.test(a)) return { name: txt ? '编写 ' + txt : '编写代码', tier: 'app' };
  return { name: txt ? '查看 ' + txt : '其他', tier: txt ? 'app' : 'other' };
}

/**
 * 为一批窗口命名。
 *
 * @param {Array<{key:string, app:string, title:string, sec:number, segs?:number, startTs:number, endTs:number}>} windows
 * @param {object} opts
 *   settings 模型配置（由 shared/settings.mjs 读取）
 *   known    已使用的任务名，可归入时复用
 *   cap      本次最大模型调用次数
 *   onLog    日志回调 (msg) => void
 * @returns {Promise<Map<string,{task:string,kind:string,evidence:string,from:string,why:string}>>}
 *          key 为窗口的 key；from 为 model 或 fallback；
 *          why 为兜底原因（模型名合格时为空），写入标签用于统计兜底率。
 */
export async function nameWindows(windows, { settings, known = [], cap = 200, onLog, noCap = false,
  noLedger = false, noUsage = false } = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {};
  const result = new Map();
  const knownSet = new Set(known);
  let calls = 0;

  // V1 使用独立的日限额（v1DailyCap），不与块命名档位共用。
  // 历史重跑（dev/rerun-day.mjs）传入 noCap：一次判定多天数据，不受当天限额限制。
  const dailyCap = noCap ? 0 : Math.max(0, Number(settings.v1DailyCap) || 0);
  if (dailyCap > 0) {
    // 使用按原始档名统计的 usageKindsToday() 计算已用次数，
    // 避免读取已按界面档名打包的 usage 结构导致计数恒为 0。
    const used = usageKindsToday()['window-name'] || 0;
    cap = Math.min(cap, Math.max(0, dailyCap - used));
    if (cap <= 0) log(`今日 V1 命名额度已用完（${used}/${dailyCap}），全部走本地兜底`);
  }

  for (let i = 0; i < windows.length; i += BATCH) {
    const slice = windows.slice(i, i + BATCH);
    // 计算本批覆盖的时段（最早开始至最晚结束），写入 AI 总账的 target.ranges，
    // 判定详情页据此显示日期、时段与窗口数。
    const batchT0 = slice.map(w => w.startTs).filter(Number.isFinite);
    const batchT1 = slice.map(w => w.endTs).filter(Number.isFinite);
    const ranges = batchT0.length && batchT1.length
      ? [[Math.min(...batchT0), Math.max(...batchT1)]] : null;
    if (calls >= cap) {
      log(`到达本次上限 ${cap} 次，剩下的走兜底`);
      for (const w of slice) {
        const f = fallbackTask(w.app, w.title);
        result.set(w.key, { name: f.name, nameFrom: 'fallback', nameWhy: '额度用完',
          kind: '', evidence: '本地兜底：未调用模型' });
      }
      continue;
    }
    // 模型输入编号从 1 开始，返回结果按编号对应
    const numbered = slice.map((w, j) => ({ ...w, i: j + 1 }));
    let items = null;
    let apiFail = false;
    let calledRef = null;
    try {
      const called = await callModel(settings, buildMessages(numbered, [...knownSet]),
        MAX_TOKENS, TIMEOUT_MS, noCap ? 'v1-rerun' : 'window-name',
        { target: { src: 'day', n: slice.length, ranges }, noLedger, noUsage });
      if (called && called.error) throw new Error(called.error);
      calledRef = called;
      items = parseItems(called && called.text);
      calls++;
    } catch (e) {
      log('窗口命名调用失败：' + ((e && e.message) || e));
      apiFail = true;
      items = null;
      calls++;
    }

    for (const w of numbered) {
      const r = items && items.get(w.i);
      if (!r) {
        const f = fallbackTask(w.app, w.title);
        // 区分调用层面失败与模型未返回该条：前者计入连续失败并重试，后者仅为该条无结果。
        const lk = localKindOf(w);
        result.set(w.key, {
          name: f.name, nameFrom: 'fallback', nameWhy: apiFail ? '调用失败' : '模型没返回',
          kind: lk, ...(lk ? { kindFrom: 'blank' } : {}),
          evidence: apiFail ? '本地兜底：调用失败' : '本地兜底：模型没返回这一条',
        });
        continue;
      }
      const chk = checkTaskName(r.name);
      if (chk.ok) {
        result.set(w.key, { name: r.name, nameFrom: 'model', nameWhy: '', kind: r.kind,
          ...(r.kindFrom ? { kindFrom: r.kindFrom } : {}), evidence: r.evidence });
        knownSet.add(r.name);
      } else {
        const f = fallbackTask(w.app, w.title);
        // 模型名仅宽度超限时，先裁剪到上限，再与兜底名比较显示宽度，取较短者。
        // 兜底名较为笼统，模型名更为具体；宽度相同时保留模型名。
        let task = f.name, usedModel = false;
        if (chk.why === '太宽') {
          const clipped = clipWidth(String(r.name || '').trim(), V1_MAX_W);
          if (displayWidth(clipped) <= displayWidth(f.name)) { task = clipped; usedModel = true; }
        }
        // 名称不合格时类别仍可能有效，保留 r.kind 并分别保存。
        // alt 用于两次重试均不合格时挑选较短名称。
        result.set(w.key, {
          name: task, nameFrom: usedModel ? 'model' : 'fallback', nameWhy: chk.why,
          kind: r.kind, ...(r.kindFrom ? { kindFrom: r.kindFrom } : {}),
          evidence: (usedModel ? '本地裁剪：' : '本地兜底：') + chk.why,
          alt: r.name,
        });
        log(`兜底（${chk.why}）：${w.app}｜${String(w.title).slice(0, 24)}　${r.name} → ${task}`);
      }
    }

    // 业务结论：本批全部窗口均获得合格模型名时记为通过；
    // 存在退回兜底的窗口时记为驳回，并记录兜底名供对照。
    try {
      if (calledRef && calledRef.call && typeof calledRef.call.done === 'function') {
        const outs = numbered.map(w => result.get(w.key)).filter(Boolean);
        const modelN = outs.filter(x => x.nameFrom === 'model').length;
        const fbs = outs.filter(x => x.nameFrom === 'fallback').map(x => x.name).filter(Boolean);
        calledRef.call.done({
          ok: modelN === outs.length,
          rule: fbs.join('、').slice(0, 120),
          r: '模型名 ' + modelN + '/' + outs.length
            + (fbs.length ? '；规则名：' + fbs.slice(0, 3).join('、') : ''),
          // 逐窗口记录模型名与兜底名，供对比弹窗使用；used 表示最终采用的来源。
          items: numbered.map(w => {
            const got = result.get(w.key);
            const raw = items && items.get(w.i);
            // 对照弹窗的规则名为本地兜底名，不是最终采用名；
            // 模型名合格时记录最终名会使两列相同。
            const ruleName = fallbackTask(w.app, w.title).name;
            return {
              ts: w.startTs, end: w.endTs,
              model: raw ? String(raw.name || '').trim() : '',
              rule: ruleName,
              used: (got && got.nameFrom === 'model') ? 'model' : 'fallback',
            };
          }),
        });
      }
    } catch { /* 记账失败不影响主流程 */ }
  }
  return result;
}

/**
 * 两次名称校验均不通过时定稿：取兜底名与模型名中显示宽度较短者，等宽时取兜底名。
 * 抽为纯函数，供验证脚本（dev/verify-names.mjs）与调度器共用。
 */
export function finalFallbackName(fallbackTask, alts) {
  const list = (alts || []).filter(Boolean).sort((a, b) => displayWidth(a) - displayWidth(b));
  const alt = list[0] || '';
  const name = (alt && displayWidth(alt) < displayWidth(fallbackTask)) ? alt : fallbackTask;
  return { name, alt };
}

export { NAME_VERSION };
