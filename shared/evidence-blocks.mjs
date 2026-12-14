// ============================================================================
//  块证据快照
//
//  用途：判定流水（decisions/、web-visits/）按保留期删除后，块详情仍可说明
//  当时的输入、判定结论与依据。
//
//  位置：observers/day/evidence-blocks/<日期>.json，按天一个，供页面块详情读取。
//
//  形态：
//    {
//      "snapshotVersion": 1,
//      "mappingVersion": "map16-v1",
//      "generatedAt": 0,
//      "day": "<日期>",
//      "blocks": { "<startTs>": { "endTs": 0, "items": [ mappingOut 16 字段 ] } }
//    }
//
//  仅存储有结论的条目：fallback-* 照常存储，pending（排队占位）不存储，
//  占位不是结论，存储后会使记录计数虚高。
//  条目为 mappingOut 的 16 个字段，不附加 evLabel、hasBasis 等旧字段；
//  basis 与 basisWhy 保留落盘原值，读端不调用旧译码器。
//  快照为派生数据：块内条目集合会变化（迟到行、申诉改判、补判、重切），
//  因此变更时标脏、节流合并、整份原子替换；封存前同步写入，封存后不再重建。
//  该快照为存档数据，不作为判定链路输入：inheritOf 与补判不读取。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { reviewFor, IS_MASK } from './evidence.mjs';
import { MAPPING_FIELDS, MAPPING_VERSION, assertMapping } from './mapping-layer.mjs';
import { dataPath } from './paths.mjs';

export const SNAPSHOT_VERSION = 1;

const DIR = dataPath('observers/day/evidence-blocks');
const DEV_BLOCKS = dataPath('observers/day/dev-blocks');
const FLUSH_MS = 5000;          // 标脏后等待该时长再整份重写
const END_TOL_MS = 2000;        // 区间与块终点的允许误差

const fileOf = day => path.join(DIR, String(day) + '.json');
const dayOf = ts => {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};

// 读取缓存：页面按块请求，同一块可能连续打开多次；缓存 1.5 秒以减少重复读取。
const cache = new Map();
let dirty = new Set();
let timer = null;

/** 读取某日快照。缺失或解析失败时返回 null（调用方回退现算）。 */
export function readDay(day) {
  const hit = cache.get(day);
  if (hit && Date.now() - hit.at < 1500) return hit.data;
  let data = null;
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(day), 'utf8'));
    if (j && j.blocks && typeof j.blocks === 'object') data = j;
  } catch { data = null; }
  cache.set(day, { at: Date.now(), data });
  return data;
}

/** 区间 → 快照结果（与 reviewFor() 同形，供 /api/evidence-range 直接返回）。
 *  仅当区间与某个块对应时使用快照；不对应时返回 null，调用方回退现算。 */
export function rangeOf(from, to) {
  if (!(to > from)) return null;
  const j = readDay(dayOf(from));
  if (!j) return null;
  const b = j.blocks[String(from)];
  if (!b || !Array.isArray(b.items)) return null;
  if (Math.abs((Number(b.endTs) || 0) - to) > END_TOL_MS) return null;
  return shapeOf(b.items, from, to, Number(j.generatedAt) || 0);
}

/** 条目 → 与 reviewFor() 同形的结果。统计口径必须与 reviewFor() 一致：
 *  条数按条目数；alarms 为已拦截或达到拦截门槛（d≥0.6 且 c≥0.6）的条目。 */
export function shapeOf(items, from, to, generatedAt = 0) {
  let win = 0, page = 0;
  const alarms = [];
  for (const m of items) {
    if (!m) continue;
    if (m.evSide === 'page') page++; else win++;
    if (IS_MASK(m.action)
        || (m.dSeen != null && m.dSeen >= 0.6 && m.cSeen != null && m.cSeen >= 0.6)) {
      alarms.push(Number(m.writtenAt) || 0);
    }
  }
  alarms.sort((a, b) => a - b);
  return { from, to, total: items.length, win, page, alarms, events: items,
           groups: [], src: 'snapshot', generatedAt };
}

/** 读取当天的块表，直接读取 dev-blocks 文件，避免与 dev-chain 形成循环依赖。 */
function blocksOf(day) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DEV_BLOCKS, day + '.json'), 'utf8'));
    return Array.isArray(j.blocks) ? j.blocks : null;
  } catch { return null; }
}

const pick = m => {
  const o = {};
  for (const k of MAPPING_FIELDS) o[k] = m[k];
  return o;
};

/** 筛选块内条目，同步构建与分片构建共用。 */
function itemsForBlock(b, all) {
  const s = Number(b.startTs) || 0;
  const e = Number(b.endTs) || 0;
  const items = [];
  for (const m of all) {
    if (!m || m.basis === 'pending') continue;    // 占位不是结论，不存储
    // 归属按 fgAt（该判定所属的会话或页面段），缺失时使用写入时刻。
    const at = Number(m.fgAt) || Number(m.writtenAt) || 0;
    if (at < s || at >= e) continue;
    const o = pick(m);
    try { if (!assertMapping(o)) continue; } catch { continue; }  // 跳过无效条目，不影响整份快照
    items.push(o);
  }
  return items;
}

/** 构建单日完整快照，不写盘。无块表时返回 null。 */
export function buildDay(day) {
  const blocks = blocksOf(day);
  if (!blocks || !blocks.length) return null;
  // 读取前后各一天：迟到结论行的 writtenAt 为结论到达时刻（可能跨天），
  // 其所属块由 fgAt 决定，仅读取当天会遗漏这些行。
  // reviewFor() 仅读取区间端点所在两天的文件（内部按 dayKey 取端点），
  // 因此必须逐日调用，不能传入三天的大区间。
  const d0 = new Date(day + 'T00:00:00').getTime();
  const all = [];
  const seen = new Set();
  for (let t = d0 - 86400000; t < d0 + 2 * 86400000; t += 86400000) {
    let ev = [];
    try { ev = reviewFor(t, t + 86400000).events || []; } catch { ev = []; }
    for (const m of ev) {
      const k = [m.moSrc, m.writtenAt, m.fgAt, m.app, m.title, m.host, m.url, m.basis].join('\u0000');
      if (seen.has(k)) continue;
      seen.add(k);
      all.push(m);
    }
  }
  const out = {};
  for (const b of blocks) {
    const s = Number(b.startTs) || 0;
    const e = Number(b.endTs) || 0;
    if (!s || !(e > s)) continue;
    out[String(s)] = { endTs: e, items: itemsForBlock(b, all) };
  }
  return { snapshotVersion: SNAPSHOT_VERSION, mappingVersion: MAPPING_VERSION,
           generatedAt: Date.now(), day, blocks: out };
}

/**
 * 分片构建：结果与 buildDay() 一致，但每天之间、每 4 个块之间让出事件循环，
 * 避免读取 3 天判定流水时阻塞 HTTP 请求。
 * 仅用于定时刷写（flushAll）；封存前的 flushNow() 使用同步版本。
 */
async function buildDayAsync(day) {
  const blocks = blocksOf(day);
  if (!blocks || !blocks.length) return null;
  const d0 = new Date(day + 'T00:00:00').getTime();
  const all = [];
  const seen = new Set();
  for (let t = d0 - 86400000; t < d0 + 2 * 86400000; t += 86400000) {
    let ev = [];
    try { ev = reviewFor(t, t + 86400000).events || []; } catch { ev = []; }
    for (const m of ev) {
      const k = [m.moSrc, m.writtenAt, m.fgAt, m.app, m.title, m.host, m.url, m.basis].join('\u0000');
      if (seen.has(k)) continue;
      seen.add(k);
      all.push(m);
    }
    await new Promise(res => setImmediate(res));     // 每个日期之间让出事件循环
  }
  const out = {};
  let i = 0;
  for (const b of blocks) {
    const s = Number(b.startTs) || 0;
    const e = Number(b.endTs) || 0;
    if (!s || !(e > s)) continue;
    out[String(s)] = { endTs: e, items: itemsForBlock(b, all) };
    if (++i % 4 === 0) await new Promise(res => setImmediate(res));
  }
  return { snapshotVersion: SNAPSHOT_VERSION, mappingVersion: MAPPING_VERSION,
           generatedAt: Date.now(), day, blocks: out };
}

/** 重建并整份写入。失败返回 false，不影响判定链路。 */
export function rebuildDay(day) {
  try {
    const body = buildDay(day);
    if (!body) return false;
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = fileOf(day) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(body), 'utf8');
    fs.renameSync(tmp, fileOf(day));
    cache.delete(day);
    return true;
  } catch (e) {
    console.error('[evidence-blocks] ' + day + ' 重建失败：' + ((e && e.message) || e));
    return false;
  }
}

/** 分片重建并写盘，供定时刷写使用；与同步版本使用不同临时文件名，避免冲突。 */
async function rebuildDayAsync(day) {
  try {
    const body = await buildDayAsync(day);
    if (!body) return false;
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = fileOf(day) + '.tmp-a';
    fs.writeFileSync(tmp, JSON.stringify(body), 'utf8');
    fs.renameSync(tmp, fileOf(day));
    cache.delete(day);
    return true;
  } catch (e) {
    console.error('[evidence-blocks] ' + day + ' 重建失败：' + ((e && e.message) || e));
    return false;
  }
}

/** 标记为需要重建：等待 FLUSH_MS 后合并重写，同一轮多个触发仅写入一次。 */
export function markDirty(day) {
  if (!day) return;
  dirty.add(day);
  if (timer) return;
  timer = setTimeout(flushAll, FLUSH_MS);
  if (timer.unref) timer.unref();
}

/** 立即重写指定日期，封存前调用。 */
export function flushNow(day) {
  dirty.delete(day);
  return rebuildDay(day);
}

/** 写出待重建的日期（分片执行：逐日处理，块之间让出事件循环）。 */
export function flushAll() {
  timer = null;
  const days = [...dirty];
  dirty.clear();
  if (!days.length) return;
  (async () => {
    for (const d of days) {
      await rebuildDayAsync(d);
      await new Promise(res => setImmediate(res));
    }
  })().catch(e => console.error('[evidence-blocks] 刷写出错：' + ((e && e.message) || e)));
}
