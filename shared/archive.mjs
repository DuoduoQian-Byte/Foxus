// ============================================================================
//  归档索引
//
//  超过保留期的日期进入归档状态：
//    · 保留本文件中的日汇总与永久显示快照；
//    · 原始记录、标签、块边界、块证据、合并与访问段等明细到期删除；
//    · 判定证据（判定流水、抽样、台账、网页摘要）按同一保留期删除。
//
//  删除明细前必须确认该日永久显示快照存在且结构校验通过，
//  否则页面缺少渲染依据（见 server.mjs 的 archiveOldDays）。
//
//  不能仅按 savedAt 删除标签：标签是历史结论的唯一载体，删除后该日在界面上
//  显示为「未判」，启动补作业会将这些日期视为未判定并重新调用模型，
//  导致历史丢失与额外费用。归档将「删除原始数据」与「删除结论」分开处理：
//  结论保留在快照中，仅删除原始数据。
//
//  索引数据量较小（每天一行汇总），永久保留，不含屏幕文字。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from './paths.mjs';

const FILE = dataPath('shared/archive.json');

// 保留期范围为 7 至 730 天。
export const RETENTION_DEFAULT = 15;
export const RETENTION_MIN = 7;
export const RETENTION_MAX = 730;

let cache = { mtime: -1, data: null };

/** 将设置中的保留期收敛为 7 至 730 的整数天，无效值回退默认 15 天。 */
export function retentionDays(v) {
  // Number('') 与 Number(null) 均等于 0，需先判断是否为空值，否则会按 7 天处理。
  if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
    return RETENTION_DEFAULT;
  }
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return RETENTION_DEFAULT;
  return Math.max(RETENTION_MIN, Math.min(RETENTION_MAX, n));
}

export function readArchive() {
  try {
    const st = fs.statSync(FILE);
    if (cache.data && cache.mtime === st.mtimeMs) return cache.data;
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const data = (o && typeof o === 'object' && o.days && typeof o.days === 'object')
      ? o : { version: 1, days: {} };
    cache = { mtime: st.mtimeMs, data };
    return data;
  } catch {
    return { version: 1, days: {} };
  }
}

function saveArchive(o) {
  try {
    fs.writeFileSync(FILE, JSON.stringify(o), 'utf8');
    cache = { mtime: fs.statSync(FILE).mtimeMs, data: o };
    return true;
  } catch (e) {
    console.error('  [archive] 归档索引写不进去：' + (e && e.message));
    return false;
  }
}

export function isArchived(day) {
  return !!(day && readArchive().days[day]);
}

/**
 * 返回供界面显示的状态：归档天数与覆盖范围。
 * compressed（原始记录压缩为 .jsonl.gz 的天数）与 pruned（明细已删除的天数）
 * 为两条不同的时间线：压缩仅改变存储形式，时间线仍可查看；
 * 删除明细按保留期执行，且需当天永久显示快照校验通过。
 */
export function archiveStatus() {
  const days = Object.keys(readArchive().days).sort();
  if (!days.length) return { count: 0, first: '', last: '', bytes: 0, compressed: 0, pruned: 0 };
  let bytes = 0, compressed = 0, pruned = 0;
  for (const d of days) {
    const e = readArchive().days[d] || {};
    bytes += Number(e.bytes) || 0;
    if (e.compressedAt) compressed++;
    if (e.evidencePrunedAt) pruned++;
  }
  return { count: days.length, first: days[0], last: days[days.length - 1], bytes, compressed, pruned };
}

/**
 * 记录或更新该日的归档信息。字段只增不删：同一天先压缩、后删除证据，
 * 两次调用分别写入各自字段，不互相覆盖。
 * @param patch     待合并的字段
 * @param addBytes  本次释放或压缩的字节数，累加至 bytes（仅用于展示）
 */
export function updateArchiveDay(day, patch = {}, addBytes = 0) {
  const o = readArchive();
  const cur = o.days[day] || { at: Date.now(), bytes: 0 };
  const next = { ...cur, ...patch };
  if (addBytes) next.bytes = (Number(cur.bytes) || 0) + Math.round(addBytes);
  if (next.bytes == null) next.bytes = 0;
  o.days[day] = next;
  saveArchive(o);
  return next;
}

const pad2 = n => String(n).padStart(2, '0');
const dayKey = ts => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

/** 返回归档截止日期：早于该日（不含）的日期应归档。days 为天数。 */
export function cutoffDay(days, now = Date.now()) {
  return dayKey(now - retentionDays(days) * 86400000);
}
