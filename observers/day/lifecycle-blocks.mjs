// ============================================================================
//  块生命周期：切块算法的唯一实现
//
//  本文件包含段结束后的切块、跨批合并与短块处理的全部规则。
//  调用方有两处：
//    · scheduler.mjs 的 runLifecycle（实时）：负责取数据、写快照、推进状态与
//      决定触发时机，切块仅调用本文件的函数；
//    · replayDay（见下）：按时钟重放整天，供服务端现算历史日期与开发脚本复验。
//
//  修改规则仅修改本文件，避免多处实现产生偏差。
//
//  replayDay 与实时路径存在两处差异：
//    · 名称：重放仅使用已有的窗口名缓存与兜底名（nameWindows 为 false），
//      实时使用当时的名称；名称会影响切块（种子与主任务），复算结果可能存在偏差；
//    · 时间：实时按 tick 检查，重放按 stepS 秒步进，空档判定可能相差一个步长。
// ============================================================================

import { buildLiveBlocks } from './live-blocks.mjs';
import { buildDayEpisodes } from './dev-chain.mjs';
import { settleSegment, joinSnapshots, forceShortInto } from './settle.mjs';
import { fitsTiers, tiersOf } from './blocks-dev.mjs';

const MIN = 60000;
export const SHORT_MS = 20 * MIN;      // 短块：不足 20 分钟
export const GAP_MS = 10 * MIN;        // 空档：达到 10 分钟禁止合并

/**
 * 执行一次定稿：将一段记录切分为块，并确定本批写入的块。
 *
 * @param o.day          'YYYY-MM-DD'
 * @param o.recs         待切分的记录（从 settledUntil 起）
 * @param o.s            设置
 * @param o.nameWindows  true 表示缺少名称的窗口交由 V1 处理（实时路径使用，返回 misses 供入队）；
 *                       false 表示仅使用缓存与兜底名（重放与现算使用，不产生调用）
 * @returns { eps, misses, closed, write, settledUntil, pending }
 *   write        本批写入磁盘的块（不包含保留的最后一块）
 *   settledUntil 下次定稿的起点
 *   pending      保留的块数（0 或 1）
 *
 * 保留最后一块属于切块规则：满 60 分钟为强制切分，并非该段实际结束；
 * 静默结束同理，下一段首块可能需要与之合并。仅当整段只切出一块时直接写入，
 * 否则 settledUntil 不推进会导致循环。
 */
export async function settleOnce({ day, recs, s, nameWindows = true }) {
  const { eps, misses } = await buildDayEpisodes(day, recs, s, {
    nameWindows, ...(nameWindows ? { mode: 'queue' } : {}),
  });
  const closed = settleSegment(eps, s);
  if (!closed.length) {
    return { eps, misses, closed, write: [], settledUntil: null, pending: 0 };
  }
  if (closed.length > 1) {
    const last = closed[closed.length - 1];
    return { eps, misses, closed, write: closed.slice(0, -1), settledUntil: last.startTs, pending: 1 };
  }
  return { eps, misses, closed, write: closed, settledUntil: closed[0].endTs, pending: 0 };
}

/**
 * 执行跨批合并：将 cur 并入 prev（已定稿的最后一块）。
 *
 * 三个条件须同时满足：
 *   · 间隔不足 10 分钟；
 *   · 至少一边为短块（不足 20 分钟）；
 *   · 合并后满足时长与主导占比表。
 *
 * @returns 合并后的块；不允许合并时返回 null
 */
export function mergeAcrossBatch({ prev, cur, s }) {
  if (!prev || !cur) return null;
  const gap = cur.startTs - prev.endTs;
  if (!(gap >= 0 && gap < GAP_MS)) return null;
  const prevShort = (prev.endTs - prev.startTs) < SHORT_MS;
  const curShort = (cur.endTs - cur.startTs) < SHORT_MS;
  if (!prevShort && !curShort) return null;
  const nb = joinSnapshots(prev, cur);
  return fitsTiers((nb.endTs - nb.startTs) / 1000, nb.cover, tiersOf(s)) ? nb : null;
}

/**
 * 执行收尾：对已定稿块与本批新块执行全天短块处理
 * （不足 20 分钟、间隔不足 10 分钟且满足时长表时合并，否则保留）。
 * 范围为全天，而非单次定稿段。
 */
export function finalizeBlocks(blocks, s) {
  return forceShortInto(blocks, tiersOf(s));
}

/**
 * 复算指定日期：按时钟推进记录，模拟实时定稿全过程。
 * 纯计算，不调用模型、不写文件。
 *
 * @param o.day     'YYYY-MM-DD'
 * @param o.recs    当天的采集记录（已按 ts 升序）
 * @param o.s       设置
 * @param o.stepS   推进步长（秒），默认 60，与调度器 tick 同量级
 * @param o.maxMin  强制定稿的段长上限（分钟），默认 60；0 表示仅按静默定稿
 * @returns { blocks, settleRuns, maxOpenMin }
 */
export async function replayDay({ day, recs, s, stepS = 60, maxMin = 60 }) {
  const breakMs = (Number(s.breakS) || 600) * 1000;
  const closed = [];
  let settledUntil = 0;
  let settleRuns = 0;
  let maxOpenMin = 0;
  if (!recs || recs.length < 2) return { blocks: closed, settleRuns, maxOpenMin };

  for (let T = recs[0].scrapeAt; T <= recs[recs.length - 1].scrapeAt; T += stepS * 1000) {
    const upTo = recs.filter(r => r.scrapeAt <= T);
    if (upTo.length < 2) continue;
    const live = buildLiveBlocks(upTo, s, { settledUntil });
    if (!live.open) continue;
    const idleEnded = T - live.open.endTs >= breakMs;
    const longEnded = maxMin > 0 && T - live.open.startTs >= maxMin * MIN;
    if (!idleEnded && !longEnded) continue;
    maxOpenMin = Math.max(maxOpenMin, (live.open.endTs - live.open.startTs) / MIN);

    const tail = upTo.filter(r => r.scrapeAt >= settledUntil);
    if (tail.length < 2) continue;
    let once;
    try { once = await settleOnce({ day, recs: tail, s, nameWindows: false }); } catch { continue; }
    if (!once.closed.length) continue;

    const write = once.write.slice();
    if (closed.length && write.length) {
      const nb = mergeAcrossBatch({ prev: closed[closed.length - 1], cur: write[0], s });
      if (nb) { closed[closed.length - 1] = nb; write.shift(); }
    }
    closed.push(...write);
    settledUntil = once.settledUntil;
    settleRuns++;
  }

  // 日终收尾：剩余部分一并定稿（对应调度器的日终动作）
  const rest = recs.filter(r => r.scrapeAt >= settledUntil);
  if (rest.length >= 2) {
    let once = null;
    try { once = await settleOnce({ day, recs: rest, s, nameWindows: false }); } catch { once = null; }
    if (once && once.closed.length) { closed.push(...once.closed); settleRuns++; }
  }

  return { blocks: finalizeBlocks(closed, s), settleRuns, maxOpenMin };
}

const TAIL_CACHE = new Map();   // 'day|lastEnd|lastTs' 到补出的尾部块的映射

/**
 * 在快照之后仍有记录时，将尾部记录补成块。
 * 块快照是块的唯一身份，但快照仅在判定完一批后写入。进程在块进行中退出
 * （关机、重启或服务终止）时，该段不会定稿，快照与页面均不会包含该段。
 *
 * 处理方式：仅重放最后一个快照块结束之后的记录，将切分结果追加在其后；
 * 已有块不做修改（起点与终点为身份标识）。
 *
 * @param snapBlocks 快照块（读取的原始格式）
 * @param dayRecs    当天原始记录（按 ts 升序）
 * @param s          设置
 * @param day        日期串
 * @returns {Promise<Array>} 原块与补出的尾部块（无尾部时原样返回）
 */
export async function tailBlocksAfter(snapBlocks, dayRecs, s, day) {
  const list = Array.isArray(snapBlocks) ? snapBlocks : [];
  const recs = Array.isArray(dayRecs) ? dayRecs : [];
  if (recs.length < 2) return list;
  const lastEnd = list.reduce((a, b) => Math.max(a, Number(b.endTs) || 0), 0);
  const lastTs = Number(recs[recs.length - 1].scrapeAt) || 0;
  // 不足 2 分钟不成块，与切块的最小写入时长一致
  if (lastTs - lastEnd < 120 * 1000) return list;
  // 页面每次刷新均会调用，重放结果按「快照末块与末条记录」缓存，不重复计算。
  const ck = day + '|' + lastEnd + '|' + lastTs;
  const hit = TAIL_CACHE.get(ck);
  if (hit) return [...list, ...hit];
  const tail = recs.filter(r => r.scrapeAt >= lastEnd);
  if (tail.length < 2) return list;
  let blocks = [];
  try { ({ blocks } = await replayDay({ day, recs: tail, s, stepS: 60, maxMin: 60 })); }
  catch { return list; }
  const add = (blocks || [])
    .filter(b => b && Number.isFinite(b.startTs) && b.endTs - b.startTs >= 120 * 1000)
    .map(b => ({
      ...b,
      // 页面与判块需要的逐段区间（重放返回的是 eps）
      segs: (Array.isArray(b.segs) && b.segs.length) ? b.segs
        : (b.eps || []).map(e => ({
            app: e.app, title: e.title, startTs: e.startTs, endTs: e.endTs, sec: Number(e.epSec) || 0,
          })),
    }));
  if (add.length) {
    TAIL_CACHE.set(ck, add);
    if (TAIL_CACHE.size > 40) TAIL_CACHE.delete(TAIL_CACHE.keys().next().value);
  }
  return add.length ? [...list, ...add] : list;
}
