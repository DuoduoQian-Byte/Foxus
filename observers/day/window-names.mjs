// ============================================================================
//  窗口名缓存
//
//  V1（name-window.mjs）按程序与标题为窗口生成任务名，本模块缓存结果，
//  同一窗口当天再次出现时不再调用模型。
//
//  缓存仅当天复用，不跨天读取。原因：
//    · 标题相同不代表同一件事，能跨天稳定复现的多为泛标题
//      （微信、未命名 - 记事本、新标签页），其名称应随当天内容变化；
//    · 重跑某日只需清除当日缓存，与标签、切块的天级闭环一致；
//    · 修改提示词仅影响之后新命名的窗口，当日已命名条目照常命中；
//    · 窗口标题可能包含文档名与网页标题，不跨天留存。
//  存储位置为 observers/day/window-names/<day>.json，每天一个文件。
//
//  本地兜底名（nameFrom 为 fallback）同样写入缓存：调度器每 30 秒重建块，
//  不落盘会导致反复调用模型。正式名可覆盖兜底名（见 putWindowName）。
//  unknown 不作为类别结论落盘，等价于没有结论；仅 work、neutral、fun 写入。
//  名称与类别分开存储，名称不合格不影响已有类别。
//  兜底条目包含 tries、alt 与 final：每天最多请求两次，两次均不合格时定稿，
//  取兜底名与模型名中较短者，final 为 true 后不再入队。
//  仅存储窗口标题到任务名的映射，不包含屏幕内容。
//  键由进程名归一结果与 shared/title-key.mjs 的 keyTitle 组成
//  （去除计数括号、开头装饰符与星号，完整路径取文件名），与桌面判定的缓存键同一份。
//  lookupWindowName 仅读取归一键。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { isSealed } from '../../shared/seal.mjs';
import { normApp } from '../../shared/app-name.mjs';
import { keyTitle } from '../../shared/title-key.mjs';

const DIR = dataPath('observers/day/window-names');
// 仅保留最近 7 天生成的文件；生产链路仅读取当天文件。
export const WINDOW_NAME_KEEP_DAYS = 7;

const memo = new Map();          // day -> { names: {key: entry} }
let lastPrune = 0;

/** 返回本地日期串。不能使用 toISOString：该函数按 UTC 计算，晚间会相差一天。 */
export function windowNameDay(ts) {
  const d = new Date(Number(ts) || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

const fileOf = day => path.join(DIR, String(day) + '.json');

function load(day) {
  const k = String(day || '');
  const m = memo.get(k);
  if (m) return m;
  let names = {};
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(k), 'utf8'));
    if (j && typeof j === 'object' && j.names && typeof j.names === 'object') names = j.names;
  } catch { /* 文件不存在时视为空缓存 */ }
  // 字段名迁移：旧文件使用 task，内存中统一为 name。
  for (const e of Object.values(names)) {
    if (!e || typeof e !== 'object') continue;
    if (e.name == null && e.task != null) e.name = e.task;
  }
  const fresh = { names };
  memo.set(k, fresh);
  return fresh;
}

function save(day) {
  const m = memo.get(String(day || ''));
  if (!m) return;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const f = fileOf(day);
    const tmp = f + '.tmp';
    const names = {};
    for (const [k, e] of Object.entries(m.names || {})) {
      if (!e || typeof e !== 'object') { names[k] = e; continue; }
      names[k] = { ...e, name: e.name ?? '' };
    }
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, names }), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* 缓存写入失败不影响判定 */ }
}

/** 写入窗口名，仅接受模型给出的正式名；空名称不写入。 */
export function putWindowName(day, key, entry, version) {
  const k = String(key || '');
  const name = String((entry && (entry.name ?? entry.task)) || '').trim();
  if (!k || !name) return false;
  if ((entry.nameFrom) !== 'model') return false;
  const m = load(day);
  m.names[k] = {
    name,
    kind: ['work', 'neutral', 'fun'].includes(entry.kind) ? entry.kind : '',
    // unknown 在本地归入 neutral 时记录原值（unknown 或 missing），
    // 供排查区分模型未给出与判定为中性；界面不展示。
    ...(entry.kindFrom ? { kindFrom: String(entry.kindFrom).slice(0, 20) } : {}),
    evidence: String(entry.evidence || '').slice(0, 80),
    nameFrom: 'model',
    v: version || '',
    at: Date.now(),
  };
  save(day);
  pruneOld();
  return true;
}

/**
 * 写入兜底名。
 * 兜底名需落盘：调度器每 30 秒重建当天的块，缺失窗口每轮都会再次请求模型，
 * 落盘后当天仅尝试一次。正式名不会被兜底名覆盖；getWindowEntry 对兜底名正常返回。
 */
export function putFallbackName(day, key, entry, version) {
  const k = String(key || '');
  const name = String((entry && (entry.name ?? entry.task)) || '').trim();
  if (!k || !name) return false;
  const m = load(day);
  const old = m.names[k];
  if (old && old.name && (old.nameFrom) === 'model') return false;
  // unknown 不作为类别结论写入，等价于未判定。
  const kind = ['work', 'neutral', 'fun'].includes(entry && entry.kind) ? entry.kind : '';
  const tries = Math.max(0, Number(entry && entry.tries) || 0);
  m.names[k] = {
    name,
    kind,
    evidence: String((entry && entry.evidence) || '').slice(0, 80),
    nameFrom: 'fallback',
    v: version || '',
    at: Date.now(),
    ...(tries ? { tries } : {}),
    ...(entry && entry.alt ? { alt: String(entry.alt).slice(0, 80) } : {}),
    ...(entry && entry.final ? { final: true } : {}),
  };
  save(day);
  pruneOld();
  return true;
}

/** 读取原始条目（含 tries、alt 与 final），供调度器判断是否再次请求。 */
export function getWindowEntry(day, key, version) {
  const e = load(day).names[String(key || '')];
  if (!e) return null;
  // 不按版本失效：修改 V1 提示词仅影响之后新命名的窗口，当日已命名条目照常命中
  // （与块标签「新规则只用于新数据」同一口径）。
  // v 仍写入并保留追溯用途，不参与命中判断。
  // 如需强制刷新当日名称，删除 window-names/<当日>.json。
  return e;
}

/**
 * 标题的轻量归一由 shared/title-key.mjs 的 keyTitle 实现，仅包含两条规则：
 *   · 去除未保存标记星号，位置不限于文件名前部；
 *   · 标题中的完整路径仅取文件名。
 * 不增加去除数字或时间戳等规则，否则会将同一程序的不同文档合并为同一键，
 * 导致名称与类别错配。
 * 路径按空白切分，含空格的路径仅取第一段，结果仍确定。
 */
/** 生成窗口键：进程名归一结果与 keyTitle 拼接，与桌面判定缓存共用同一实现。 */
export function windowNameKey(app, title) {
  return normApp(app) + '|' + keyTitle(title);
}

/** 按程序与标题读取窗口名。旧缓存已随 7 天保留期清除。 */
export function lookupWindowName(day, app, title, version) {
  return getWindowEntry(day, windowNameKey(app, title), version);
}

/** 返回当天已有的正式任务名，供下一批 V1 作为 known 使用；兜底名不计入，避免泛名影响新名称。 */
export function listTasks(day, version) {
  const out = [];
  const seen = new Set();
  for (const e of Object.values(load(day).names || {})) {
    // 不按版本过滤：当天已有的正式名全部计入 known，
    // 否则修改提示词后旧名无法进入 known，新窗口会为同一件事重复命名。
    if ((e.nameFrom) !== 'model') continue;
    const t = String(e.name || '').trim();
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

/**
 * 写入补判用尽后的兜底类别。
 *
 * 窗口可能全程未取得类别（额度用尽、调用失败、模型漏答或补判两次仍无结论），
 * 此时 kind 留空会使情节保持 unknown，块的 unknownShare 无法清零。
 * 补判次数用尽时写入 neutral，覆盖已有条目的类别但不修改名称；
 * kindFrom 记为 giveup，便于复盘。
 */
export function forceWindowKind(day, key, kind, why = '', version = '') {
  if (isSealed(day)) return false;          // 封存日期不写入
  const k = String(key || '');
  const kd = ['work', 'neutral', 'fun'].includes(kind) ? kind : 'neutral';
  if (!k) return false;
  const m = load(day);
  const old = m.names[k];
  if (old && old.kind === kd) return false;          // 类别未变化，不重复写入
  const base = old || { name: '', nameFrom: 'fallback' };
  m.names[k] = { ...base, kind: kd, kindFrom: 'giveup',
    // 写入当前版本号，v 仅作追溯记录，不参与命中判断。
    v: version || base.v || '',
    kindWhy: String(why || '').slice(0, 60), at: Date.now() };
  save(day);
  return true;
}

/** 删除超过保留天数的日文件，每小时最多扫描一次。 */
function pruneOld() {
  const now = Date.now();
  if (now - lastPrune < 3600000) return;
  lastPrune = now;
  const cutoff = now - WINDOW_NAME_KEEP_DAYS * 86400000;
  let files;
  try { files = fs.readdirSync(DIR); } catch { return; }
  for (const f of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    const abs = path.join(DIR, f);
    try {
      if (fs.statSync(abs).mtimeMs < cutoff) {
        fs.unlinkSync(abs);
        memo.delete(f.slice(0, -5));
      }
    } catch { /* 删除失败时保留文件 */ }
  }
}

/** 服务启动或定期维护时强制执行一次清理，绕过每小时的节流。 */
export function pruneWindowNames() {
  lastPrune = 0;
  pruneOld();
}

/**
 * 清除缓存：指定 day 时仅清除该日，省略时清除全部（供 dev 链路的 o.fresh 使用）。
 * @returns {number} 删除的日文件数量
 */
export function clearWindowNames(day = null) {
  if (day) {
    memo.delete(String(day));
    try { fs.unlinkSync(fileOf(day)); return 1; } catch { return 0; }
  }
  let n = 0;
  let files;
  try { files = fs.readdirSync(DIR); } catch { return 0; }
  for (const f of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    try { fs.unlinkSync(path.join(DIR, f)); n++; } catch { /* 删除失败时保留文件 */ }
  }
  memo.clear();
  return n;
}
