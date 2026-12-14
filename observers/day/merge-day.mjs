// ============================================================================
//  块级合并（V2 的合并层）
//
//  合并以块为单位：模型输出 merge_prev 与 merge_next，本地按护栏判断
//  相邻块是否为同一件事，合并后按合并成分重新命名。
//
//  产物：observers/day/merges/<day>.json
//    { day, builtAt, items: [{ start, end, members[], gaps[], mergeName, nameFrom,
//                              nameWhy, nameShare, hit }] }
//  合并结果不修改块标签：块标签仍为单块结果，合并在其之上叠加，
//  因此重建合并可重复执行，重判后重新计算即可。
//  重命名调用计入 V2 日限额（settings.v2DailyCap）；历史重跑传入 noCap。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { isSealed } from '../../shared/seal.mjs';
import { nameBlock, blockInfoOf, coverageOf, pageRuleNameOf } from './name-block.mjs';
import { dominantIds } from './block-prompt.mjs';
import { shortHash } from '../../shared/ai-client.mjs';
import { fitsTiers, tiersOf } from './blocks-dev.mjs';
import { episodesToResult } from './ai.mjs';

const DIR = dataPath('observers/day/merges');

// 护栏
const GAP_MERGE_MAX = 5 * 60 * 1000;   // 仅合并间隔不超过 5 分钟的块，比全局阈值更严格
// 合并后的时长与主导占比使用数据层的同一张表：
// 不超过 70 分钟要求主导不低于 50%；70 至 180 分钟不低于 60%；
// 180 至 240 分钟不低于 70%；超过 240 分钟不允许合并。

const fileOf = day => path.join(DIR, String(day) + '.json');

// 延期命名的日志去重：同一合并组每轮重建均缺少成员时仅记录一次日志。
const deferLogged = new Set();

export function readMerges(day) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(day), 'utf8'));
    const items = Array.isArray(j && j.items) ? j.items : [];
    return items;
  } catch { return []; }
}

function saveMerges(day, items) {
  if (isSealed(day)) return;          // 封存日期拒绝写入
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const f = fileOf(day);
    const tmp = f + '.tmp';
    const out = (items || []).map(g => {
      if (!g || typeof g !== 'object') return g;
      const o = { ...g };
      return o;
    });
    fs.writeFileSync(tmp, JSON.stringify({ day, builtAt: Date.now(), items: out }, null, 1), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* 合并写入失败不影响判定 */ }
}

/**
 * 将若干块的情节合并为合成成分（按名称聚合）。
 *
 * 合并护栏的占比直接从 episodes 计算，不读取 parts：
 * parts 为展示表，旧标签包含 8 项截断，以其合计为分母会使占比偏高
 * （截断丢弃的小成分不计入分母），导致本不应合并的块被合并。
 * 情节为权威数据，与展示层的截断和补齐无关。
 * 标签恒有 episodes，不存在退回 parts 的分支。
 */
function combinedParts(members, getLab) {
  const by = new Map();
  let total = 0;
  const add = (name, sec) => {
    if (!(sec > 0)) return;
    total += sec;
    const x = by.get(name) || { name, sec: 0 };
    x.sec += sec;
    by.set(name, x);
  };
  for (const b of members) {
    const l = getLab(b.startTs);
    for (const e of (l && Array.isArray(l.episodes) ? l.episodes : [])) {
      add(String(e.epName ?? e.title ?? '未命名'), Number(e.epSec) || 0);
    }
  }
  const list = [...by.values()].sort((a, b) => b.sec - a.sec);
  return { list, total };
}

/** 计算合成成分的覆盖率，与页面规则名使用同一实现（分母 eff 为成分合计）。 */
function shareOf(parts) {
  return coverageOf({ tasks: parts.list, eff: parts.total }).share;
}

/** 构造合并组的命名输入：成分为成员标签成分相加，与活动层使用同一算法。 */
function mergedInfo(members, getLab) {
  const eps = [];
  const parts = [];
  for (const b of members) {
    const l = getLab(b.startTs);
    for (const e of (l && Array.isArray(l.episodes) ? l.episodes : [])) eps.push(e);
    for (const p of (l && Array.isArray(l.parts) ? l.parts : [])) parts.push(p);
  }
  const startTs = members[0].startTs;
  const endTs = members[members.length - 1].endTs;
  const eff = members.reduce((a, b) => a + (Number(b.eff) || 0), 0)
    || Math.round((endTs - startTs) / 1000);
  const pseudo = { startTs, endTs, eff };
  // 合并组不能使用合并后的情节重新计算成分：这会再次合并跨块的同主题成分，
  // 与活动层的成员成分相加得到不同的表，导致命名与界面排名不一致。
  // 存在成员标签时使用相加表，否则退回情节重算。
  let use = parts.length ? parts : null;
  if (!use) {
    const preview = eps.length ? episodesToResult(pseudo, eps, null, null) : null;
    use = preview ? preview.parts : combinedParts(members, getLab).list;
  }
  const info = blockInfoOf(pseudo, eps, use);
  info._eps = eps;
  return { info, eps, startTs, endTs, eff };
}

/**
 * 为合并组重新命名：使用合并后的成分调用一次 V2。
 * 不传入相邻块：相邻块仅用于 merge_prev 与 merge_next，
 * 合并组调用的返回值中这两个字段被丢弃；传入后相邻标签变化会影响命名输入。
 * 名称仅由本组成分决定。
 */
async function renameMerged(info, known, s, noCap) {
  if (!info._eps || !info._eps.length) return null;
  const r = await nameBlock(info, null, null, known, { settings: s, noCap });
  return { mergeName: r.name, nameFrom: r.nameFrom, nameWhy: r.nameWhy ?? '',
    nameShare: r.nameShare, hit: r.nameHit ?? [] };
}

/** 计算 hit 对应成分秒数占 eff 的比例，与 checkV2Name 的 cover 使用同一算法。 */
function shareOfHit(info, hit) {
  const A = globalThis.Activities;
  const main = (A && typeof A.ruleDominant === 'function' && Array.isArray(info.groups))
    ? A.ruleDominant(info.groups, info.eff).main
    : (info.tasks || []);
  const sec = (Array.isArray(hit) ? hit : [])
    .reduce((a, i) => a + Number((main[i - 1] || {}).sec || 0), 0);
  return info.eff > 0 ? Math.min(1, sec / info.eff) : 0;
}

/**
 * 计算命名输入的指纹：同一输入仅请求一次模型。
 *
 * 重建在每批判定完成后执行，同一组会被反复处理。按名称文字启发式判断会导致
 * 模型缩写名称时被误判为过期并重复请求。当前以输入指纹为唯一判据：
 * 输入未变化时沿用上次名称，输入变化时才请求模型。
 * 秒数按 30 秒一档取整，避免小幅波动触发重新命名。
 * 相邻组不计入指纹：它们既不参与命名，也不进入模型输入（见 renameMerged）。
 */
function renameSigOf(info) {
  const r = sec => Math.round((Number(sec) || 0) / 30);
  const own = [info.startTs, info.endTs, info.span, r(info.eff), info.n, info.kindSec,
    (info.groups || info.tasks || []).map(t => [t.name, r(t.sec)])];
  return shortHash(JSON.stringify(own));
}

/**
 * 按模型标记与护栏将相邻块归并为组（纯函数，不调用模型、不写盘）。
 * @param tiers 时长分档（tiersOf(settings)），缺省使用默认表
 * @returns {{items:Array, rejects:Array}} rejects 仅供排查与对照脚本使用
 */
export function planMergeGroups(blocks, getLab, tiers = null) {
  const tr = tiers || tiersOf({});
  const list = (blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
  const items = [];
  const rejects = [];
  let cur = null;
  for (const b of list) {
    if (!cur) { cur = { members: [b], gaps: [] }; continue; }
    const prevB = cur.members[cur.members.length - 1];
    const lp = getLab(prevB.startTs), lb = getLab(b.startTs);
    const wants = (lp && lp.mergeNext === true) || (lb && lb.mergePrev === true);
    let reason = '';
    let share = 0;
    if (!wants) reason = 'no-flag';
    else {
      const gap = b.startTs - prevB.endTs;
      if (gap > GAP_MERGE_MAX) reason = `相隔 ${Math.round(gap / 60000)} 分钟 >5`;
      else {
        const members = [...cur.members, b];
        const parts = combinedParts(members, getLab);
        const span = (members[members.length - 1].endTs - members[0].startTs) / 1000;
        share = shareOf(parts);
        if (!fitsTiers(span, share, tr)) {
          reason = `合并后 ${Math.round(span / 60)} 分钟、主导 ${Math.round(share * 100)}% 不满足时长表`;
        } else { cur.members = members; cur.gaps.push(gap); continue; }
      }
    }
    rejects.push({ from: prevB.startTs, to: b.startTs, reason, share });
    items.push(cur);
    cur = { members: [b], gaps: [] };
  }
  if (cur) items.push(cur);
  return { items, rejects };
}

/**
 * 重建指定日期的合并结果。可重复执行：成员与成分未变化的组复用上次名称，不调用模型。
 *
 * @param day     日期串
 * @param blocks  当天全部切块（segment.build 的 blocks）
 * @param getLab  startTs 到标签的查询函数
 * @param s       设置（读取 v2DailyCap 与 aiKey）
 * @param o       { noCap }
 * @returns {Promise<Array>} 写入磁盘后的 items
 */
export async function rebuildMerges(day, blocks, getLab, s, o = {}) {
  const old = new Map(readMerges(day).map(x => [x.start, x]));
  const known = [];

  // ① 按模型标记与护栏将相邻块归并为组
  const { items } = planMergeGroups(blocks, getLab, tiersOf(s));

  // ② 多块组：名称复用仅依据本组自身成分
  for (let gi = 0; gi < items.length; gi++) {
    const g = items[gi];
    if (g.members.length < 2) continue;

    // 成员标签未齐全时不定名：仅以部分成员的成分请求模型，会得到只覆盖部分时间的名称。
    // 等待成员标签全部落盘后，下一轮按完整成分命名。本轮在成员相同时沿用上次名称，
    // 否则留空，由页面退回规则名。该逻辑不影响判定，仅决定请求模型的时机。
    const missing = g.members.filter(m => {
      const l = getLab(m.startTs);
      return !(l && Array.isArray(l.parts) && l.parts.length
               && Array.isArray(l.episodes) && l.episodes.length);
    });
    const dk = day + ':' + g.members[0].startTs;
    if (missing.length) {
      const prev = old.get(g.members[0].startTs);
      const sameMembers = !!(prev && Array.isArray(prev.members)
        && prev.members.length === g.members.length
        && prev.members.every((x, i) => x === g.members[i].startTs));
      if (sameMembers && prev.mergeName) {
        g.mergeName = prev.mergeName;
        g.nameFrom = prev.nameFrom;
        g.nameWhy = prev.nameWhy;
        g.nameShare = prev.nameShare;
        g.hit = prev.hit || [];
        g.sig = prev.sig || '';
      } else {
        g.mergeName = ''; g.nameFrom = 'rule'; g.nameWhy = '成员标签未齐全，下一轮再命名';
        g.nameShare = null; g.hit = []; g.sig = '';
      }
      if (!deferLogged.has(dk)) {
        deferLogged.add(dk);
        console.log('  [合并] ' + day + ' 合并组 ' + g.members.map(m => m.startTs).join('+')
          + ' 成员标签未齐全（缺 ' + missing.map(m => m.startTs).join('、') + '），本轮不起名');
      }
      continue;
    }
    deferLogged.delete(dk);

    const { info } = mergedInfo(g.members, getLab);
    const expected = pageRuleNameOf(info);
    const dom = dominantIds(info);
    const prev = old.get(g.members[0].startTs);
    // 输入未变化时沿用上次名称。
    // 该判据为唯一的复用条件，不比较名称文字，避免措辞差异造成误判。
    // 相邻组不计入指纹：它们既不参与命名，也不进入模型输入。
    const sig = renameSigOf(info);
    const sameInput = !!(prev && prev.mergeName && prev.sig === sig);
    if (sameInput) {
      g.mergeName = prev.mergeName;
      g.nameFrom = prev.nameFrom;
      g.nameWhy = prev.nameWhy;
      if (prev.nameFrom === 'rule') {
        // 规则名不变，占比与 hit 按当前成分刷新（eff 可能变化）
        g.nameShare = expected ? expected.share : (prev.nameShare || 0);
        g.hit = dom;
      } else {
        // 模型名的 hit 已通过主导集合校验，占比按当前成分重算
        g.hit = (Array.isArray(prev.hit) && prev.hit.length) ? prev.hit : dom;
        g.nameShare = shareOfHit(info, g.hit);
      }
    } else {
      const nm = await renameMerged(info, known, s, o.noCap === true);
      if (nm) { g.mergeName = nm.mergeName; g.nameFrom = nm.nameFrom; g.nameWhy = nm.nameWhy; g.nameShare = nm.nameShare; g.hit = nm.hit; }
      else { g.mergeName = ''; g.nameFrom = 'rule'; g.nameWhy = '没有成分'; g.nameShare = expected ? expected.share : 0; g.hit = []; }
      if (g.mergeName && !known.includes(g.mergeName)) known.push(g.mergeName);
    }
    g.sig = sig;
  }

  const out = items.map(g => ({
    start: g.members[0].startTs,
    end: g.members[g.members.length - 1].endTs,
    members: g.members.map(b => b.startTs),
    gaps: g.gaps,
    mergeName: g.mergeName || '',
    nameFrom: g.nameFrom || '',
    nameWhy: g.nameWhy || '',
    nameShare: g.nameShare == null ? null : g.nameShare,
    hit: g.hit || [],
    // 命名输入指纹，下次重建时输入未变化则不请求模型
    sig: g.sig || '',
  }));
  saveMerges(day, out);
  return out;
}
