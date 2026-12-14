// ============================================================================
//  历史日永久显示快照
//
//  读取：shared/server.mjs 从此处获取路径与缓存，历史日优先读取快照。
//  写入：仅在锁定前（先生成并校验，通过后锁定）或已锁定、已归档的日期生成；
//  今天与未定稿日一律拒绝。
//
//  快照为独立文件 observers/day/day-snapshots/<day>.json.gz，压缩存储并永久保留，
//  旧 .json 仍可读取，不向原数据追加字段。
//  daySnapshotVersion 仅由开发者手动修改；本模块只校验，不推导、不递增。
//  写前校验不通过时不落盘，并记录一条异常流水；原始数据保持不变。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import zlib from 'node:zlib';
import { isSealed } from '../../shared/seal.mjs';
import { isArchived } from '../../shared/archive.mjs';
import { recordError } from '../../shared/error-log.mjs';

const DIR = dataPath('observers/day/day-snapshots');

// 结构版本：仅在快照结构变化时递增，与 f、b、ds、do 版本号无关。
export const DAY_SNAPSHOT_VERSION = 1;

// 顶层字段，顺序即写入顺序
export const TOP_FIELDS = [
  'day', 'daySnapshotVersion', 'builtAt',
  'blocks', 'merges', 'summary', 'stats', 'holes', 'slices',
  'weekBlocks', 'acts', 'weekSummary', 'labels',
];

// 情节字段，顺序即写入顺序
export const EP_FIELDS = [
  'startTs', 'endTs', 'app', 'title',
  'epSec', 'epN', 'epKind', 'epName', 'epNameFrom', 'epNameWhy',
  'epBy', 'epSide', 'epEv', 'epUnkWhy', 'epUrl', 'epRanges',
];

const BANNED_TOP = ['sealed', 'archived', 'judgeOn', 'locked', 'ViewCacheSig', 'viewCacheVersion', 'apps'];
const BANNED_EP = [
  'sec', 'n', 'kind', 'name', 'nameFrom', 'nameWhy', 'by', 'src', 'evKind', 'ev',
  'unkWhy', 'url', 'ranges', 'orig', 'folded', 'why',
  'epSrc', 'epOrig', 'epInheritWhy',
];
const KINDS = new Set(['work', 'neutral', 'fun']);
const SHARE_TOL = 0.001;          // 占比保留 4 位小数，三项之和允许误差 0.001

// ── 路径与读取 ────────────────────────────────────
// 新快照一律写入 .json.gz 并永久保留；旧 .json 为迁移前的格式，读取时两种均支持。
// 明文文件的保留期与明细证据一致（见 compressPlainSnapshotsBefore）。
function plainPathOf(day) { return path.join(DIR, day + '.json'); }
function gzPathOf(day) { return path.join(DIR, day + '.json.gz'); }

const readCache = new Map();      // 日期到 { key, data } 的映射
const countCache = new Map();     // 日期到 { key, n } 的映射

/** 读取快照原文：优先使用明文，缺失时解压 .json.gz。 */
function readSnapshotRaw(day) {
  const plain = plainPathOf(day), gz = gzPathOf(day);
  let file = plain, st = null;
  try { st = fs.statSync(plain); } catch {
    file = gz;
    try { st = fs.statSync(gz); } catch { return null; }
  }
  const key = file + ':' + st.mtimeMs + ':' + st.size;
  const buf = fs.readFileSync(file);
  const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return { key, text };
}

/** 读取快照；不存在、解析失败或版本不符时返回 null。 */
export function readDaySnapshot(day) {
  try {
    const raw = readSnapshotRaw(day);
    if (!raw) return null;
    const hit = readCache.get(day);
    if (hit && hit.key === raw.key) return hit.data;
    const j = JSON.parse(raw.text);
    if (!j || j.day !== day || j.daySnapshotVersion !== DAY_SNAPSHOT_VERSION) return null;
    readCache.set(day, { key: raw.key, data: j });
    if (readCache.size > 24) readCache.delete(readCache.keys().next().value);
    return j;
  } catch { return null; }
}

/** 返回存在快照的日期（不保证内容可读），支持明文与压缩两种后缀。 */
export function snapshotDays() {
  try {
    const out = new Set();
    for (const f of fs.readdirSync(DIR)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.json(?:\.gz)?$/.exec(f);
      if (m) out.add(m[1]);
    }
    return [...out];
  } catch { return []; }
}

/** 返回快照中保存的原始记录条数，供日期下拉使用。 */
export function snapshotRecCount(day) {
  try {
    const raw = readSnapshotRaw(day);
    if (!raw) return 0;
    const hit = countCache.get(day);
    if (hit && hit.key === raw.key) return hit.n;
    const j = JSON.parse(raw.text);
    const n = Number(j && j.stats && j.stats.recCount) || 0;
    countCache.set(day, { key: raw.key, n });
    if (countCache.size > 128) countCache.delete(countCache.keys().next().value);
    return n;
  } catch { return 0; }
}

// ── 组装 ────────────────────────────────────────────────────────────────
function projectEpisode(e) {
  const s = v => (typeof v === 'string' ? v : v == null ? '' : String(v));
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    startTs: n(e.startTs),
    endTs: n(e.endTs),
    app: s(e.app),
    title: s(e.title),
    epSec: n(e.epSec),
    epN: n(e.epN),
    epKind: s(e.epKind),
    epName: s(e.epName),
    epNameFrom: s(e.epNameFrom),
    epNameWhy: s(e.epNameWhy),
    epBy: s(e.epBy),
    epSide: s(e.epSide),
    epEv: e.epEv == null ? null : n(e.epEv),
    epUnkWhy: s(e.epUnkWhy),
    epUrl: s(e.epUrl),
    epRanges: Array.isArray(e.epRanges)
      ? e.epRanges.map(r => (Array.isArray(r) ? r.slice() : r)) : [],
  };
}

// A 层精简：快照仅保留显示链路需要的字段。
//   · 标签的 seg、keepS、glanceS 与 t 无读取方，仅记录切块门槛与生成时刻；
//   · 合并组的 sig 无读取方，页面现算活动签名。
// B 层统一：块形态固定为 BLOCK_FIELDS，顺序即写入顺序。
//   · 未 V2 命名的块同样恒写 blockName、nameFrom 与 nameWhy 的空值；
//   · V2 生成期字段 blockNameShare、blockNameHit、v2Done、mergePrev 与 mergeNext
//     不写入快照，页面与活动层均不读取；
//   · A 层的 top1Share、ruleName 与 tasks 同样不在白名单中。
// 结构版本保持为 1。
const LABEL_SKIP = new Set(['seg', 'keepS', 'glanceS', 't']);
const MERGE_SKIP = new Set(['sig']);

export const BLOCK_FIELDS = [
  'startTs', 'endTs', 'eff', 'span', 'mainApp', 'mainTitle', 'mainKey',
  'parts', 'kinds', 'share', 'segs', 'state', 'cover',
  'blockName', 'nameFrom', 'nameWhy',
];

function pickFields(o, skip) {
  if (!o || typeof o !== 'object') return o;
  const out = {};
  for (const k of Object.keys(o)) if (!skip.has(k)) out[k] = o[k];
  return out;
}

export function projectBlock(b) {
  if (!b || typeof b !== 'object') return b;
  const out = {};
  for (const k of BLOCK_FIELDS) {
    if (b[k] !== undefined) { out[k] = b[k]; continue; }
    out[k] = (k === 'parts' || k === 'kinds') ? []
      : (k === 'blockName' || k === 'nameFrom' || k === 'nameWhy'
         || k === 'mainApp' || k === 'mainTitle' || k === 'mainKey' || k === 'state') ? ''
      : 0;
  }
  return out;
}

function projectLabels(labels) {
  const out = {};
  for (const k of Object.keys(labels || {})) {
    const L = labels[k] || {};
    const lab = {};
    for (const f of Object.keys(L)) {
      if (f !== 'episodes' && !LABEL_SKIP.has(f)) lab[f] = L[f];
    }
    // 标签文件不写 savedAt；快照保留该字段，值取 writtenAt，与历史快照一致。
    if (lab.savedAt == null) lab.savedAt = Number(lab.writtenAt) || 0;
    lab.episodes = Array.isArray(L.episodes) ? L.episodes.map(projectEpisode) : [];
    out[k] = lab;
  }
  return out;
}

/** 从现算视图与标签组装快照，不写盘。 */
export function buildDaySnapshot(day, view, labels, builtAt = Date.now()) {
  const pick = k => (view && view[k] === undefined ? null : view[k]);
  return {
    day,
    daySnapshotVersion: DAY_SNAPSHOT_VERSION,
    builtAt,
    blocks: (pick('blocks') || []).map(projectBlock),
    merges: (pick('merges') || []).map(m => pickFields(m, MERGE_SKIP)),
    summary: pick('summary'),
    stats: pick('stats'),
    holes: pick('holes') || [],
    slices: pick('slices') || [],
    weekBlocks: pick('weekBlocks') || [],
    acts: pick('acts') || [],
    weekSummary: pick('weekSummary'),
    labels: projectLabels(labels),
  };
}

// ── 校验 ────────────────────────────────────────────────────────────────
function sameKeys(obj, fields) {
  const k = Object.keys(obj || {});
  return k.length === fields.length && k.every((x, i) => x === fields[i]);
}

function dayKeyOf(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/**
 * 执行写前校验。
 * @param strictShares 占比之和超出容差时记为错误（默认）；
 *                     dev/check-day-snapshots.mjs 对历史文件放宽为警告。
 * @returns {{ok:boolean, errors:string[], warnings:string[]}}
 */
export function validateDaySnapshot(day, snap, { strictShares = true } = {}) {
  const errors = [], warnings = [];
  if (!snap || typeof snap !== 'object') {
    return { ok: false, errors: ['快照不是对象'], warnings };
  }
  if (!sameKeys(snap, TOP_FIELDS)) errors.push('顶层字段不符：' + Object.keys(snap).join(','));
  for (const k of BANNED_TOP) if (k in snap) errors.push('顶层出现禁用字段：' + k);
  if (snap.day !== day) errors.push('day 不符：' + snap.day);
  if (snap.daySnapshotVersion !== DAY_SNAPSHOT_VERSION) {
    errors.push('daySnapshotVersion 不是 ' + DAY_SNAPSHOT_VERSION);
  }
  if (!(Number(snap.builtAt) > 0)) errors.push('builtAt 缺失');

  const blocks = Array.isArray(snap.blocks) ? snap.blocks : null;
  const labels = snap.labels && typeof snap.labels === 'object' ? snap.labels : null;
  if (!blocks) errors.push('blocks 不是数组');
  if (!labels) errors.push('labels 不是对象');
  if (!blocks || !labels) return { ok: false, errors, warnings };

  const starts = new Set();
  for (const b of blocks) {
    const s = Number(b && b.startTs) || 0;
    starts.add(String(s));
    if (!sameKeys(b, BLOCK_FIELDS)) {
      errors.push('块 ' + s + ' 字段不符：' + Object.keys(b || {}).join(','));
    }
    if (!b || b.open) {
      errors.push('块 ' + s + ' 仍在进行中（open）');
      continue;
    }
    const L = labels[String(s)];
    if (!L) { errors.push('块 ' + s + ' 缺标签'); continue; }
    if (Number(L.startTs) !== s) errors.push('块 ' + s + ' 标签起点不符');
    if (Math.abs((Number(L.endTs) || 0) - (Number(b.endTs) || 0)) > 2000) {
      errors.push('块 ' + s + ' 标签终点不符');
    }
    const eps = Array.isArray(L.episodes) ? L.episodes : null;
    if (!eps) { errors.push('块 ' + s + ' 标签缺 episodes'); continue; }
    if (!eps.length) errors.push('块 ' + s + ' 没有情节');
    for (const e of eps) {
      if (!sameKeys(e, EP_FIELDS)) errors.push('块 ' + s + ' 情节字段不符');
      for (const f of BANNED_EP) if (f in e) errors.push('块 ' + s + ' 情节出现禁用字段 ' + f);
      if (!KINDS.has(e.epKind)) errors.push('块 ' + s + ' 情节种类不符：' + e.epKind);
      if (!(Number(e.epSec) >= 0)) errors.push('块 ' + s + ' 情节秒数不合法');
    }
    const work = Number(L.workShare), neutral = Number(L.neutralShare),
          fun = Number(L.funShare), unknown = Number(L.unknownShare) || 0;
    if (![work, neutral, fun].every(Number.isFinite)) {
      errors.push('块 ' + s + ' 三类占比缺失');
    } else if (Math.abs(work + neutral + fun + unknown - 1) > SHARE_TOL) {
      const msg = '块 ' + s + ' 三类占比和不等于 1：' + (work + neutral + fun + unknown).toFixed(4);
      (strictShares ? errors : warnings).push(msg);
    }
    if (Math.abs(unknown) > 1e-12) errors.push('块 ' + s + ' unknownShare 不为 0');
  }
  for (const k of Object.keys(labels)) {
    if (!starts.has(k)) warnings.push('标签 ' + k + ' 没有对应块');
  }
  return { ok: !errors.length, errors, warnings };
}

// ── 写入 ────────────────────────────────────────────────────────────────
let tmpSeq = 0;
function writeAtomic(file, buf) {
  const tmp = file + '.tmp-' + process.pid + '-' + (++tmpSeq);
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

/**
 * 生成并写入快照，仅接受已封存或已归档的历史日期。
 * beforeSeal 为 true 时用于锁定前生成，先生成并校验，通过后写入锁定状态。
 * 已有文件不覆盖。校验不通过时不落盘，记录异常流水并返回 ok 为 false；原始数据保持不变。
 *
 * 校验通过后直接压缩写入 .json.gz 并永久保留，不保留明文文件。
 * 流程为内存校验、gzip 压缩、解压回读比对、原子改名。
 */
export function writeDaySnapshot(day, view, labels, { builtAt = Date.now(), beforeSeal = false } = {}) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) {
      return { ok: false, skipped: true, reason: 'bad-day' };
    }
    if (day >= dayKeyOf(Date.now())) return { ok: false, skipped: true, reason: 'today' };
    if (!beforeSeal && !isSealed(day) && !isArchived(day)) {
      return { ok: false, skipped: true, reason: 'not-final' };
    }
    const file = gzPathOf(day);
    if (fs.existsSync(file) || fs.existsSync(plainPathOf(day))) {
      return { ok: true, skipped: true, reason: 'exists' };
    }

    const snap = buildDaySnapshot(day, view, labels, builtAt);
    const v = validateDaySnapshot(day, snap);
    if (!v.ok) {
      recordError('day-snapshot', 'check', [], null, {
        source: 'day', err: v.errors.join('；'), note: day,
      });
      return { ok: false, errors: v.errors, warnings: v.warnings };
    }
    fs.mkdirSync(DIR, { recursive: true });
    const text = JSON.stringify(snap) + '\n';
    const buf = zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 });
    // 回读校验：压缩须无损，否则不落盘。
    if (zlib.gunzipSync(buf).toString('utf8') !== text) {
      recordError('day-snapshot', 'write', [], null, {
        source: 'day', err: '压缩回读与原文本不一致', note: day,
      });
      return { ok: false, errors: ['压缩回读不一致'] };
    }
    writeAtomic(file, buf);
    readCache.delete(day);
    countCache.delete(day);
    return { ok: true, bytes: buf.length,
             blocks: snap.blocks.length, labels: Object.keys(snap.labels).length };
  } catch (e) {
    const msg = String((e && e.message) || e);
    try {
      recordError('day-snapshot', 'write', [], null, { source: 'day', err: msg, note: day });
    } catch { /* 异常流水写入失败时仍需返回失败结果 */ }
    return { ok: false, errors: [msg] };
  }
}

/**
 * 将早于 cutoffDay（不含）的明文快照压缩为 .json.gz。
 * 明文仅为过渡形态，保留期与明细证据一致；压缩文件永久保留。
 * 先写临时文件，解压比对通过后删除明文。
 */
export function compressPlainSnapshotsBefore(cutoffDay) {
  let files;
  try { files = fs.readdirSync(DIR); } catch { return 0; }
  let n = 0;
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
    if (!m || !(m[1] < cutoffDay)) continue;
    const day = m[1];
    const src = path.join(DIR, f);
    const dst = gzPathOf(day);
    try {
      const raw = fs.readFileSync(src);
      let gz;
      if (fs.existsSync(dst)) {
        gz = fs.readFileSync(dst);
      } else {
        gz = zlib.gzipSync(raw, { level: 9 });
        const tmp = dst + '.tmp-' + process.pid + '-' + (++tmpSeq);
        fs.writeFileSync(tmp, gz);
        fs.renameSync(tmp, dst);
      }
      if (!zlib.gunzipSync(gz).equals(raw)) continue;   // 校验不通过：保留明文
      fs.unlinkSync(src);
      readCache.delete(day);
      countCache.delete(day);
      n++;
    } catch { /* 失败时保留明文 */ }
  }
  return n;
}
