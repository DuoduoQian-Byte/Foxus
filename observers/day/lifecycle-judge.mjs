// ============================================================================
//  块生命周期 · 判定层
//
//  仅包含纯函数：V2 的触发条件、分批方式与可转 judged 的组。
//  模型调用、标签写入与快照更新位于 scheduler.mjs 的 runV2Round。
//
//  规则：
//    · 触发：closed 块达到 3 个、最后一块空档达到 10 分钟、跨日或手动；防抖 5 分钟
//    · 分组：组数达到 2 时除最后一组外全部转 judged；仅 1 组时保持 closed
//    · 空档或日终：全部转 judged
// ============================================================================

import { adv } from '../../shared/advanced.mjs';
// 三个参数由隐藏层管理（shared/advanced.json 的 v2MinGapMs、v2IdleMs 与 v2Batch，
// 默认值分别为 5 分钟、10 分钟与 3 块）；读取时现读，修改文件无需重启。

/**
 * 判断 V2 是否应执行。
 * @param {object} o
 *   pending  closed 块（按 startTs 升序）
 *   toName   尚未命名或命名失败的 closed 块
 *   now / lastAt / force / gapEnded
 */
export function v2ShouldRun(o = {}) {
  const pending = o.pending || [];
  const toName = o.toName || [];
  if (o.force) return true;
  if (!pending.length) return false;
  if (o.now - (o.lastAt || 0) < (o.minGapMs || adv('v2MinGapMs'))) return false;
  if (o.gapEnded) return true;
  return toName.length > 0 && pending.length >= (o.minBlocks || 3);
}

/** 将列表按 size 切分为若干批，每批为连续块。 */
export function batchesOf(list, size = adv('v2Batch')) {
  const out = [];
  for (let i = 0; i < (list || []).length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 判断可转 judged 的组。
 * @param {Array} groups   planMergeGroups 的 items
 * @returns {number[]}     组下标
 */
export function decideJudged(groups, o = {}) {
  const list = groups || [];
  if (!list.length) return [];
  if (o.dayEnd || o.gapEnded) return list.map((_, i) => i);
  if (list.length >= 2) return list.map((_, i) => i).slice(0, -1);
  return [];
}

/** 调用层面的失败原因，不计入名称校验失败；额度用尽单独处理且不计次数。 */
export const CALL_FAILS = new Set(['调用失败', '模型没返回']);

/**
 * 将一轮 V2 结果写入块（纯函数，便于验证）。
 * 规则：
 *   · 额度用尽：仅标注，不计失败，保持 closed 等待额度恢复；
 *   · 缺少密钥：直接以规则名定稿；
 *   · 调用失败或模型无返回：累计次数，连续 2 次后以规则名定稿；
 *   · 其余情况（模型名或校验后的规则名）：直接定稿。
 */
export function applyV2Result(b, r) {
  if (!b || !r) return;
  if (r.why === '额度用完') {
    b.v2Why = '额度用完'; b.v2FailAt = Date.now();
    return;
  }
  if (r.why === '没有密钥') {
    const rn = r.name;
    b.blockName = rn; b.nameFrom = 'rule'; b.nameWhy = r.nameWhy ?? r.why;
    b.mergePrev = false; b.mergeNext = false; b.v2Done = true;
    return;
  }
  if (CALL_FAILS.has(r.why)) {
    b.v2Fails = (b.v2Fails || 0) + 1;
    b.v2Why = r.why; b.v2FailAt = Date.now();
    if (b.v2Fails >= 2) {
      const rn = r.name;
      b.blockName = rn; b.nameFrom = 'rule'; b.nameWhy = r.nameWhy ?? r.why;
      b.mergePrev = false; b.mergeNext = false; b.v2Done = true;
    }
    return;
  }
  const rn = r.name;
  const rf = r.nameFrom;
  const rw = r.nameWhy ?? r.why ?? '';
  const rs = r.nameShare;
  const rh = r.nameHit ?? [];
  b.blockName = rn; b.nameFrom = rf; b.nameWhy = rw;
  b.blockNameShare = rs; b.blockNameHit = rh;
  // 字段名迁移 M5：块对象不保留旧字段。
  delete b.task; delete b.taskFrom; delete b.taskWhy;
  delete b.nameShare; delete b.nameCovers; delete b.nameHit;
  b.mergePrev = !!r.mergePrev; b.mergeNext = !!r.mergeNext;
  b.v2Done = true;
  delete b.v2Fails; delete b.v2Why; delete b.v2FailAt;
}

/**
 * 按块区间将情节分配给各块。
 *
 * 必须按重叠区间裁剪，不能按中点整体归属：
 * 整天重建的情节会跨块边界，整体归入单块会使秒数合计超过 eff，
 * 标签中的占比出现超过 100% 的值。
 * 跨边界的情节按重叠比例拆分，秒数按比例分配。
 */
export function bucketEps(blocks, eps) {
  const list = (blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
  const out = new Map();
  for (const e of eps || []) {
    const epStart = Number(e.startTs) || 0;
    const epEnd = Number(e.endTs) || 0;
    const dur = Math.max(1, epEnd - epStart);
    for (const b of list) {
      const a = Math.max(epStart, b.startTs);
      const z = Math.min(epEnd, b.endTs);
      if (z <= a) continue;
      const ratio = (z - a) / dur;
      const copy = { ...e, startTs: a, endTs: z, sec: (Number(e.epSec) || 0) * ratio };
      const arr = out.get(b.startTs) || [];
      arr.push(copy);
      out.set(b.startTs, arr);
    }
  }
  for (const arr of out.values()) arr.sort((x, y) => x.startTs - y.startTs || x.endTs - y.endTs);
  return out;
}
