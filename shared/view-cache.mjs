// ============================================================================
//  显示层快照的读写
//
//  用途：将日视图与周视图的渲染产物按天落盘（observers/day/view-cache/<日>.json），
//  页面直接读取，无需现场切块并套用标签。设计见 dev/2026-11-28-显示层快照设计.md。
//
//  仅服务页面渲染：判定层不读取，不作为数据备份，不替代 dev-blocks 与标签。
//  签名字段为 ViewCacheSig（情节的块级缓存使用 tempCacheSig）；sig 在本项目中禁用。
//  写盘采用临时文件加 rename 的方式，读取方不会读到不完整的文件。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from './paths.mjs';

/** 快照结构版本。仅字段结构变化时递增；代码升级不修改该值（旧快照按原逻辑显示）。 */
export const VIEW_CACHE_VERSION = 5;

/** 存储保留期：7 天。数据可随时重建；已封存日期读取 day-snapshots。 */
export const VIEW_CACHE_KEEP_DAYS = 7;

const DIR = dataPath('observers/day/view-cache');

/** 按天的生成锁：同一天仅允许一个生成任务，后续请求等待前一个的结果。 */
const locks = new Map();

// 解析结果的内存缓存：单日文件 0.6 至 0.8 MB，周视图单次读取 6 份；
// 缓存每 30 秒过期时需重新解析。按「路径 + 修改时间 + 大小」判断命中；
// 服务重启后清空，不落盘。
const parsed = new Map();      // path → { key, data }

export function viewCachePath(day) {
  return path.join(DIR, day + '.json');
}

const dayKey = ts => {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 删除早于保留期的日文件。读取或删除失败不影响页面（下次请求会重建）。 */
export function pruneViewCache(keepDays = VIEW_CACHE_KEEP_DAYS, now = Date.now()) {
  const cut = dayKey(now - Math.max(0, keepDays) * 86400000);
  let n = 0;
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
      if (f.slice(0, 10) >= cut) continue;
      try { fs.unlinkSync(path.join(DIR, f)); n++; } catch { /* 删除失败时忽略 */ }
    }
  } catch { /* 目录不存在时忽略 */ }
  return n;
}

/** 读取快照。缺失、损坏或版本不一致时返回 null（调用方回退现算）。 */
export function readViewCache(day) {
  try {
    const p = viewCachePath(day);
    let st = null;
    try { st = fs.statSync(p); } catch { return null; }
    const key = st.mtimeMs + ':' + st.size;
    const hit = parsed.get(p);
    if (hit && hit.key === key) return hit.data;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || typeof j !== 'object') return null;
    if (j.viewCacheVersion !== VIEW_CACHE_VERSION) return null;
    parsed.set(p, { key, data: j });
    // 单份 0.6 至 0.8 MB，上限 24 份（约 15 至 20 MB），超出时丢弃最早条目
    if (parsed.size > 24) parsed.delete(parsed.keys().next().value);
    return j;
  } catch { return null; }
}

/** 原子写入。失败返回 false，调用方继续使用内存结果，下次请求重试。 */
export function writeViewCache(day, obj) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const p = viewCachePath(day);
    const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, p);
    parsed.delete(p);         // 同步失效解析缓存，下次读取时重新解析
    return true;
  } catch { return false; }
}

/**
 * 按天串行执行：fn 未完成时，同一天后续调用返回同一个 Promise。
 * 该锁仅在生成期间存在；快照已存在时调用方不应进入该函数。
 */
export function withViewLock(day, fn) {
  const prev = locks.get(day);
  if (prev) return prev;
  const p = Promise.resolve().then(fn).finally(() => { locks.delete(day); });
  locks.set(day, p);
  return p;
}

/** 已锁定（封存或归档）的快照不重建，解封或显式 force 时除外。 */
export function isViewLocked(cache) {
  return !!(cache && cache.locked === true);
}
