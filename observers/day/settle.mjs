// ============================================================================
//  离线定稿
//
//  功能：段活动结束后（静默 10 分钟或满 60 分钟），将该段情节切分为最终块，
//  生成规则名，并以 closed 状态输出。
//
//  独立成层的原因：在线层仅处理进行中的段，不切块；切块仅在段结束、
//  数据不再变化后执行一次，从而保证块边界稳定。
//
//  规则：
//    · 切块使用 blocks-dev.mjs 的算法（时长分档与短块并入）；
//    · 切分完成后，全部短块（不足 20 分钟，含首尾）按同一套规则并入：
//      间隔不足 10 分钟且合并后满足时长与主导占比表；不满足时保留；
//    · 覆盖率使用 ruleNameOf，与 V2 及页面使用同一实现。
//
//  纯函数：不读取文件、不调用模型、不写盘；调用方负责将结果写入快照。
// ============================================================================

import { buildDevBlocks, fitsTiers, tiersOf } from './blocks-dev.mjs';
import { ruleNameOf } from './name-block.mjs';

const MIN = 60000;

/**
 * 执行快照级合并（跨定稿批次使用）。
 *
 * 已定稿块仅以快照格式存在（无 eps），因此按 tasks 累加，不重新执行 buildDevBlocks。
 * 合并后不重新切块，仅更新成分与起止时刻。
 */
export function joinSnapshots(a, b) {
  const m = new Map();
  for (const t of [...(a.tasks || a._tasks || []), ...(b.tasks || b._tasks || [])]) {
    const x = m.get(t.name) || { name: t.name, sec: 0, kind: t.kind };
    x.sec += Number(t.sec) || 0;
    m.set(t.name, x);
  }
  const tasks = [...m.values()].sort((x, y) => y.sec - x.sec);
  const eff = tasks.reduce((s, t) => s + t.sec, 0);
  const startTs = Math.min(a.startTs, b.startTs);
  const endTs = Math.max(a.endTs, b.endTs);
  const rn = ruleNameOf({ tasks, eff });
  // 必须同时保留 a 与 b 的情节与 segs：仅保留 a 的情节会使块时长与逐段区间不一致，
  // 导致成分表与主导占比不匹配。
  const eps = [...(a.eps || []), ...(b.eps || [])].sort((x, y) => x.startTs - y.startTs || x.endTs - y.endTs);
  return {
    ...a,
    startTs, endTs,
    span: Math.round((endTs - startTs) / 1000),
    eff: Math.round(eff),
    tasks,
    _tasks: tasks,
    parts: tasks.map(t => ({ name: t.name, sec: t.sec, kind: t.kind })),
    ...(eps.length ? { eps } : {}),
    segs: [...(a.segs || []), ...(b.segs || [])],
    state: 'closed',
    ruleName: rn.name,
    share: rn.share,
    cover: rn.share,
    covers: rn.covers || [],
  };
}

/**
 * 执行短块并入（短块、分段强制并入与全天强制并入使用同一套规则）。
 *
 * · 短块为时长不足 20 分钟，首尾块不豁免；
 * · 仅合并间隔不足 10 分钟的相邻块（10 分钟为活动空档，合并不得跨越）；
 * · 合并后须满足时长与主导占比表（fitsTiers），否则不合并；
 * · 优先选择同一任务的块，其次选择间隔更近的块；
 *   相邻块均无法合并时保留短块。
 *
 * 使用快照级合并：已定稿块仅以快照存在（无 eps），按 tasks 累加。
 */
export function forceShortInto(blocks, tiers = null) {
  const list = (blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 50) {
    changed = false;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if ((b.endTs - b.startTs) / MIN >= 20) continue;
      const prev = list[i - 1], next = list[i + 1];
      const cands = [];
      if (prev) {
        const d = b.startTs - prev.endTs;
        if (d >= 0 && d < 10 * MIN) cands.push({ t: prev, at: i - 1, same: prev.blockName === b.blockName, d });
      }
      if (next) {
        const d = next.startTs - b.endTs;
        if (d >= 0 && d < 10 * MIN) cands.push({ t: next, at: i + 1, same: next.blockName === b.blockName, d });
      }
      cands.sort((x, y) => (Number(y.same) - Number(x.same)) || (x.d - y.d));
      let done = false;
      for (const c of cands) {
        const nb = joinSnapshots(c.t, b);
        if (tiers && !fitsTiers((nb.endTs - nb.startTs) / 1000, nb.cover, tiers)) continue;
        list.splice(Math.min(i, c.at), 2, nb);
        changed = true;
        done = true;
        break;
      }
      if (done) break;
    }
  }
  return list.sort((a, b) => a.startTs - b.startTs);
}

/**
 * 定稿一段。
 *
 * @param eps  该段的全部情节（已带任务名，按 startTs 升序）
 * @param s    设置（时长分档从此处读取）
 * @returns {Array} closed 块：原块字段 + state 为 closed + ruleName、cover、covers
 */
export function settleSegment(eps, s) {
  if (!Array.isArray(eps) || !eps.length) return [];
  // 输入不超过 60 分钟；buildDevBlocks 不含长块切分，仅负责种子与短块合并。
  // keepS 与 glanceS 用于上层切段，不传入此处。
  const blocks = buildDevBlocks(eps, {
    baseShare: s && s.baseShare,
    extendShare: s && s.extendShare,
    longShare: s && s.longShare,
    midSec: s && s.midSec,
    hardSec: s && s.hardSec,
  });
  const fixed = forceShortInto(blocks, tiersOf(s));
  return fixed.map(b => {
    const rn = ruleNameOf(b);
    return {
      ...b,
      state: 'closed',
      ruleName: rn.name,
      cover: rn.share,
      covers: rn.covers || [],
    };
  });
}
