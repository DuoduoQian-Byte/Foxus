// ============================================================================
//  标签的落盘层：按天分文件
//
//  分文件的原因：单文件 ai-labels.json 为状态表（每块一条，会被反复覆盖），
//  不是事件流；每次保存写全文，文件增大后读写开销显著。
//
//  存储布局：
//    observers/day/labels/<day>.json   每天一个文件，内容为 { "<块起点>": 标签 }
//
//  写入仅涉及内容变化的日期，单天文件使用临时文件加 rename 原子替换。
//  字段名兼容仅在 labels.mjs 的读取层处理（见数据字段总表）。
//
//  读写均支持单日操作：
//      · loadDayLabels(day)：仅读取该日，文件不存在时返回空；
//      · saveDayLabels(day, entries)：仅写入该日，entries 为该日的完整内容；
//      · 全表接口（loadAllLabels、saveAllLabels、backupAllLabels 不带 days）
//        仅用于备份导出、dev 工具与显式全量重算。
//
//  本模块维护状态表而非追加式 jsonl：
//    · 块被重判时覆盖同日文件中的同一键；
//    · 块被合并或作废时由 pruneDay 删除键；
//    · 不需要墓碑记录，也不需要读取端去重。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { readSettings } from '../../shared/settings.mjs';
import { retentionDays } from '../../shared/archive.mjs';

export // 情节落盘白名单：仅写入以下键，其余字段丢弃。
const EP_KEEP = new Set([
  'startTs', 'endTs', 'app', 'title',
  'epSec', 'epN', 'epKind', 'epName', 'epNameFrom', 'epNameWhy',
  'epBy', 'epSide', 'epEv', 'epUnkWhy', 'epUrl', 'epRanges', 'epInheritWhy',
]);

export const LABELS_DIR = dataPath('observers/day/labels');

const dayFile = day => path.join(LABELS_DIR, day + '.json');
const hmOf = ts => {
  const d = new Date(Number(ts) || 0);
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
};
const dayOf = ts => {
  const d = new Date(Number(ts) || 0);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function dayFiles() {
  try {
    return fs.readdirSync(LABELS_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch { return []; }
}

/** 目录签名：由文件名、修改时间与大小组成，任一日变化都会改变签名。 */
export function labelsSignature() {
  const files = dayFiles();
  if (!files.length) return 'none';
  return files.map(f => {
    try {
      const s = fs.statSync(path.join(LABELS_DIR, f));
      return f + ':' + s.mtimeMs + ':' + s.size;
    } catch { return f + ':0:0'; }
  }).join(',');
}

/** 读取对象不做旧字段补齐，旧键已全部移除或迁移。 */
function normalizeLoaded(data) {
  return data;
}

/** 写盘前将内存别名转换为文件字段名（深拷贝，不修改入参）。 */
export function serializeDay(entries) {
  const out = {};
  for (const [k, v0] of Object.entries(entries)) {
    if (!v0 || typeof v0 !== 'object') continue;
    const v = JSON.parse(JSON.stringify(v0));
    v.writtenAt = Number(v.writtenAt) || 0;
    v.t = hmOf(v.startTs);
    for (const e of (v.episodes || [])) {
      if (!e || typeof e !== 'object') continue;
      e.startTs = Number(e.startTs) || 0;
      e.endTs = Number(e.endTs) || 0;
      // 落盘前按白名单裁剪情节字段；未登记的字段会被静默丢弃。
      // 新增情节字段须登记到 EP_KEEP（与数据字段总表同一契约）。
      for (const k of Object.keys(e)) if (!EP_KEEP.has(k)) delete e[k];
    }
    out[k] = v;
  }
  return JSON.stringify(out);
}

// 全量视图缓存：签名不变时不重新读取。
// 不缓存每日序列化结果，保存时按需比较。
let cache = { sig: '', data: null };
// 单天缓存：热路径（labelsForDay / hasLabel / isStaleLabel）只看一天。
const dayCache = new Map();     // day -> { mtime, size, data }

/** 返回合并全部日期的标签；返回值为模块内缓存对象，调用方不应长期持有。 */
export function loadAllLabels() {
  const sig = labelsSignature();
  if (cache.data && cache.sig === sig) return cache.data;

  const data = {};
  for (const f of dayFiles()) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(LABELS_DIR, f), 'utf8'));
      if (o && typeof o === 'object') Object.assign(data, o);
    } catch (e) {
      // 单日文件损坏不影响其他日期，但必须记录：静默跳过会使该日全部变为未判定，
      // 启动补作业会将其作为新数据重新判定。
      console.error('  [labels] 读不了 ' + f + '：' + (e && e.message));
    }
  }
  normalizeLoaded(data);
  cache = { sig, data };
  return data;
}

/** 返回指定日期的标签（按块起点索引），该日无文件时返回空对象。 */
export function loadDayLabels(day) {
  const f = dayFile(String(day || ''));
  let st = null;
  try { st = fs.statSync(f); } catch { /* 没有分天文件 */ }
  if (!st) {
    // 该日没有标签时返回空，不读取全表。
    return {};
  }
  const hit = dayCache.get(String(day));
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.data;
  let data = {};
  try {
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (o && typeof o === 'object') data = normalizeLoaded(o);
  } catch (e) {
    console.error('  [labels] 读不了 ' + path.basename(f) + '：' + (e && e.message));
    data = {};
  }
  dayCache.set(String(day), { mtime: st.mtimeMs, size: st.size, data });
  return data;
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 写入一个日文件（原子替换）；空表时删除该文件。
 * @returns {boolean} 盘上内容是否发生变化（false 表示相同或已不存在）
 */
function writeDayFile(day, entries, force = false) {
  const file = dayFile(day);
  if (!entries || !Object.keys(entries).length) {
    let had = false;
    try { fs.unlinkSync(file); had = true; } catch { /* 文件已不存在 */ }
    dayCache.delete(day);
    return had;
  }
  const text = serializeDay(entries);
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch { old = null; }
  if (!force && old === text) return false;
  atomicWrite(file, text);
  dayCache.delete(day);
  return true;
}

/**
 * 按天写盘后将该日同步到全量缓存；未执行全量加载时不处理。
 * 不同步会使全量缓存保留旧对象，且签名不一致会触发全量重读。
 */
function syncFullCache(day, entries) {
  if (!cache.data) return;
  for (const k of Object.keys(cache.data)) {
    const v = cache.data[k];
    if (v && v.day === day) delete cache.data[k];
  }
  Object.assign(cache.data, entries || {});
  cache.sig = labelsSignature();     // 文件已落盘，重签一遍（≈15 ms）
}

/**
 * 仅写入指定日期。entries 为该日的完整内容而非增量，
 * 调用方负责与 loadDayLabels(day) 合并。
 */
export function saveDayLabels(day, entries) {
  try {
    if (!fs.existsSync(LABELS_DIR)) fs.mkdirSync(LABELS_DIR, { recursive: true });
    if (writeDayFile(String(day), entries)) syncFullCache(String(day), entries);
    return true;
  } catch (e) {
    console.error('  [labels] 判断结果写不进去（' + day + '）：' + (e && e.message));
    return false;
  }
}

/**
 * 全量保存：仅写入内容变化的日期，删除已无条目的日期。
 * 写入失败时输出原因并返回 false。
 *
 * days 指定本次涉及的日期时，仅重新序列化这些日期，其余日期沿用上次结果。
 * 调用方已知修改范围时应传入 days。
 */
export function saveAllLabels(o, { force = false, days = null } = {}) {
  try {
    if (!fs.existsSync(LABELS_DIR)) fs.mkdirSync(LABELS_DIR, { recursive: true });
    const byDay = new Map();
    for (const [k, v] of Object.entries(o || {})) {
      if (!v || typeof v !== 'object') continue;
      const day = v.day || dayOf(v.startTs);
      if (!byDay.has(day)) byDay.set(day, {});
      byDay.get(day)[k] = v;
    }
    // days 可为数组、Set 或 null，调度器传入 Set；仅重写这些日期
    const touched = days && typeof days !== 'string' && typeof days[Symbol.iterator] === 'function'
      ? new Set([...days].map(String)) : null;
    for (const [day, entries] of byDay) {
      if (touched && !touched.has(day)) continue;
      // 与盘上内容比较，相同时不写入，避免修改时间导致显示层快照失效
      writeDayFile(day, entries, force);
    }
    // 磁盘存在但 o 中已无条目的日期：删除文件
    for (const f of dayFiles()) {
      const day = f.slice(0, -5);
      if (byDay.has(day)) continue;
      try { fs.unlinkSync(dayFile(day)); } catch { /* 已经没了 */ }
      dayCache.delete(day);
    }
    cache = { sig: labelsSignature(), data: o };
    return true;
  } catch (e) {
    console.error('  [labels] 判断结果写不进去：' + (e && e.message));
    return false;
  }
}

/** 从磁盘重新读取，不使用内存缓存。备份须使用该函数：重算会就地修改内存对象。 */
function readFromDisk() {
  const data = {};
  for (const f of dayFiles()) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(LABELS_DIR, f), 'utf8'));
      if (o && typeof o === 'object') Object.assign(data, o);
    } catch (e) {
      console.error('  [labels] 读不了 ' + f + '：' + (e && e.message));
    }
  }
  return normalizeLoaded(data);
}

/** 以旧格式整份导出，用于备份与迁移核对；仅写入文件，不修改内存。 */
export function exportAllLabels() {
  const byDay = new Map();
  for (const [k, v] of Object.entries(readFromDisk())) {
    if (!v || typeof v !== 'object') continue;
    const day = v.day || dayOf(v.startTs);
    if (!byDay.has(day)) byDay.set(day, {});
    byDay.get(day)[k] = v;
  }
  const out = {};
  for (const [day, entries] of byDay) Object.assign(out, JSON.parse(serializeDay(entries)));
  return out;
}

/**
 * 执行备份。
 *
 * 提供 days（Set 或数组）时按天备份为 labels/<day>.bak-<tag>.json，已存在时不覆盖。
 * 调度器的重算备份使用该路径。
 *
 * 未提供 days 时整份导出为 ai-labels.bak-YYYY-MM-DD-<tag>.json，日期取 UTC。
 * 该路径仅供 dev 中的全表维护脚本使用。
 */
export function backupAllLabels(tag, { days = null } = {}) {
  if (days && typeof days[Symbol.iterator] === 'function') {
    const out = [];
    for (const d of [...days].map(String).filter(Boolean).sort()) {
      const p = backupDayLabels(d, tag);
      if (p) out.push(p);
    }
    return out.join(', ');
  }
  const dir = dataPath('observers/day');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 无法创建时由写入失败兜底 */ }
  const base = path.join(dir,
    `ai-labels.bak-${new Date().toISOString().slice(0, 10)}-${tag}`);
  let p = base + '.json';
  for (let i = 2; fs.existsSync(p); i++) p = `${base}-${i}.json`;
  try {
    atomicWrite(p, JSON.stringify(exportAllLabels()));
    return path.basename(p);
  } catch { return ''; }
}

/**
 * 按天备份的保留期，与明细证据保留期（retentionDays）一致。
 * <day>.bak-<tag>.json 按文件修改时间计算，与明细数据同一生命周期。
 * 设置清理逻辑是因为备份不会随标签一同删除，缺少清理会持续累积。
 */
function backupKeepDays() {
  try { return retentionDays(readSettings().retentionDays); } catch { return 15; }
}

function pruneDayBackups(now = Date.now()) {
  const cut = now - backupKeepDays() * 86400000;
  let files = [];
  try { files = fs.readdirSync(LABELS_DIR); } catch { return; }
  for (const f of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.bak-.+\.json$/.test(f)) continue;
    const p = path.join(LABELS_DIR, f);
    try { if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } catch { /* 删除失败时保留 */ }
  }
}

/** 单日备份（块生命周期首次写入前使用）；已存在时不覆盖，并清理过期备份。 */
export function backupDayLabels(day, tag) {
  const src = dayFile(day);
  const p = path.join(LABELS_DIR, `${day}.bak-${tag}.json`);
  try {
    if (!fs.existsSync(p) && fs.existsSync(src)) fs.copyFileSync(src, p);
    pruneDayBackups();
    return path.basename(p);
  } catch { return ''; }
}

/** 判断是否存在分天文件，供迁移脚本使用。 */
export function hasDayFiles() {
  return dayFiles().length > 0;
}

export { dayFile };
