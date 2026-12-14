// ============================================================================
//  判定结果存储
//
//  键为块的开始时刻（毫秒）。切块具有确定性，同一切块结果中 startTs 相同，
//  可直接作为键。
//
//  切块门槛（keepS、glanceS）变化会使块边界移动，同一 startTs 可能对应不同块。
//  因此每条标签记录生成时的门槛，并增加终点校验：起点相同且终点相差不超过
//  1 分钟时才视为匹配。
//
//  标签不按存储时长删除。标签是历史结论的唯一载体，原始记录归档删除后标签仍需保留；
//  按 savedAt 删除会使旧日期变回未判定，并触发补作业重新调用模型。
//  清理仅发生在已确认归档的日期，且归档本身保留标签（见 shared/archive.mjs）。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
// 块结论汇总。标签不再写入 rules 字段。
import { episodesToResult, unknownReason } from './ai.mjs';
// 切块逻辑指纹（见 segment.mjs 的说明）
import { SEG_FP, isBlankBrowserTitle } from './segment.mjs';
import { isConclusivePageEvent, backfillEventFor, selfPageKind } from './episode-kind.mjs';
import { inheritOf } from './inherit-of.mjs';
import { linkWindow, linkPage } from './link.mjs';
// 判定事件的时序内容，重算类别时使用。
import { reviewFor, appCategoryOf } from '../../shared/evidence.mjs';
import { isSealed } from '../../shared/seal.mjs';
// 归档日期：原始记录已压缩，日汇总固化于 archive.json，修改标签会与汇总不一致。
import { isArchived } from '../../shared/archive.mjs';

// 存储层：标签按天分文件，见 label-files.mjs 的文件头。
// 此处保留 load() 与 save() 名称，调用方无需调整。
import {
  loadAllLabels as load, saveAllLabels as save, loadDayLabels, saveDayLabels,
  backupAllLabels, backupDayLabels, labelsSignature, hasDayFiles,
} from './label-files.mjs';
export { load as loadAllLabels, save as saveAllLabels,
         backupAllLabels, labelsSignature, hasDayFiles };

const DATA_DIR = dataPath('observers/day/data');

// ── 清算门槛 ────────────────────────────────────────
// 「未覆盖秒数」= eff −（work、neutral、fun 的秒数）：
//   · 包含显式 unknown 情节，以及无情节覆盖的缺口与取整差；
//   · 达到 max(30 秒, 3% × eff) 时才重新调用判定，低于该值的多为算术噪声。
// 跨日清算、页面提示与手动清算共用该判据。
export const SWEEP_MIN_SEC = 30;
export const SWEEP_SHARE = 0.03;

export function uncoveredSec(label, eff) {
  const e = Math.max(0, Number(eff) || 0);
  if (!label) return e;
  return Math.max(0, (Number(label.unknownShare) || 0) * e);
}

export function needsJudge(label, eff) {
  if (!label) return true;
  return uncoveredSec(label, eff) >= Math.max(SWEEP_MIN_SEC, SWEEP_SHARE * Math.max(0, Number(eff) || 0));
}

/**
 * 当天首次写入前备份一次（块生命周期写标签时使用）。
 * 分天存储后仅备份该日：labels/<day>.bak-lifecycle.json，已存在时不覆盖。
 */
export function backupLabelsOnce(day) {
  return backupDayLabels(day, 'lifecycle');
}


const dayOf = ts => {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * 按 startTs 读取标签，仅读取其所属日期。
 *
 * 标签按起点存储并按天分文件，所属日期可确定，读取单日即可。
 * 全表读取会在调度器逐块查询时产生明显停顿。
 */
function labelOf(startTs) {
  return loadDayLabels(dayOf(Number(startTs)))[String(startTs)] || null;
}

// 判断标签是否匹配当前切块门槛。缺少门槛字段的旧标签按兼容处理。
function sameSeg(v, seg) {
  // 新规则仅作用于新数据：标签为历史产物，其成分、名称与结论属于生成时的规则。
  // 修改 keepS、glanceS、时长表或短块规则不使旧标签失效。
  // 此处不比对设置或指纹（seg、rules 仅作为记录保留）。
  // 新块与旧标签键相同时，由终点校验处理：起点相同、终点相差超过 60 秒时不采用
  // 该标签（见 server.mjs 的 /api/labels 及其终点校验说明）。
  return true;
}

// 记录一批判定结果，results 为 [{ block, result }]。
// seg 为切块使用的门槛 { keepS, glanceS }，随标签保存供追溯。
export function saveLabels(pairs, seg = null) {
  // 封存日期拒绝写入；解封仅通过开发工具并记录审计。
  // 逐条按各自日期判断，不能仅检查首条，否则会遗漏批次中其他被封存的日期。
  const list = (Array.isArray(pairs) ? pairs : [])
    .filter(p => p && p.block && !isSealed(dayOf(p.block.startTs)));
  if (!list.length) return false;
  // 按天分组，仅读写本批涉及的日期，避免冷启动时读取全表。
  const byDay = new Map();
  for (const { block, result } of list) {
    const day = dayOf(block.startTs);
    if (!byDay.has(day)) byDay.set(day, {});
    byDay.get(day)[String(block.startTs)] = {
      day,
      startTs: block.startTs,
      endTs: block.endTs,
      savedAt: Date.now(),
      // 切块逻辑指纹，仅作记录：sameSeg 恒为真，修改切块或门槛不使旧标签失效。
      seg: SEG_FP,
      keepS: seg && seg.keepS != null ? seg.keepS : null,
      glanceS: seg && seg.glanceS != null ? seg.glanceS : null,
      // 主目标键，显示层据此归并同一目标
      mainKey: block.mainKey || null,
      mainTitle: block.mainTitle || '',
      ...result,
    };
  }
  // 不按 savedAt 清理旧标签：归档删除原始数据但保留标签；
  // 删除标签会使历史变为未判定并触发补作业，见文件头说明。
  let ok = true;
  for (const [day, entries] of byDay) {
    // 与该日现有标签合并后整份写回（条目为完整内容，非增量）
    if (!saveDayLabels(day, { ...loadDayLabels(day), ...entries })) ok = false;
  }
  return ok;
}

/**
 * 删除指定日期中键不在 keepStarts 内的标签（日期定稿时使用）。
 * dev 切块日内块起点可能变化，旧起点标签会失效，定稿时统一清理。
 * 仅处理该日，不影响其他日期。
 * @returns {number} 删除条数
 */
export function pruneDay(day, keepStarts) {
  if (isSealed(day)) return 0;          // 封存日期不清理标签
  const all = loadDayLabels(day);       // 仅读取该日
  const keep = keepStarts instanceof Set ? keepStarts : new Set([...(keepStarts || [])].map(String));
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(all)) {
    if (!v) continue;
    if (v.day !== day) { out[k] = v; continue; }   // 异常数据保留，不丢弃
    if (keep.has(k)) out[k] = v; else n++;
  }
  if (n) saveDayLabels(day, out);
  return n;
}

// 某一天的判断结果，按 startTs 索引
export function labelsForDay(day, seg = null) {
  // 分天存储后仅读取该日（热路径：调度器每 30 秒查询一次）。
  const all = loadDayLabels(day);
  const out = {};
  for (const [k, v] of Object.entries(all)) {
    if (v.day === day && sameSeg(v, seg)) out[k] = v;
  }
  return out;
}

export function hasLabel(startTs, seg = null) {
  const v = labelOf(startTs);
  return !!v && sameSeg(v, seg);
}


/**
 * 判断标签中是否存在无依据（unknown）时间。
 *
 * 用于延后复核：块判定时部分情节没有依据，后续网页判定、正文摘要或抽样文字
 * 可能补充证据。仅含 unknown 的块需要重判，其余块不重复调用。
 */
export function needsEvidenceRecheck(startTs, seg = null) {
  const v = labelOf(startTs);
  if (!v || !sameSeg(v, seg)) return false;
  if ((Number(v.unknownShare) || 0) > 0.0005) return true;
  return Array.isArray(v.episodes)
    && v.episodes.some(e => e && e.epKind === 'unknown');
}

// 块相对判定时刻增长达到该值时重判一次。
// 取 30 分钟，3 小时的块约每小时重判一次；重判后 saveLabels 更新 endTs，不会循环。
export const REJUDGE_GROWTH_MS = 30 * 60 * 1000;

// 块结束后，标签结尾与块尾相差达到该值时才补判。
// 取 2 分钟，更短的尾部对统计无影响。
export const FINAL_TAIL_MS = 2 * 60 * 1000;

/**
 * 判断标签是否仅覆盖块的一部分。
 *
 * 标签的 endTs 为送判时刻的块尾，此后块继续增长的部分不在标签中，
 * 界面按旧比例外推会显示为已判定。
 * 调用方必须同时确认块已结束（超过 breakS 无新记录，见 scheduler），
 * 否则会对仍在增长的块反复补判。
 */
/**
 * 判断标签是否仍匹配对应块。
 *
 * 判据：起点相同（标签按起点存储），终点相差不超过 1 分钟。
 * 判据为对称比较，块重切时变长或变短均需识别。
 *
 * 该判据为以下三处共用的唯一口径：
 *   · 显示层（server.mjs 的 dayView）：不匹配时不显示名称
 *   · 判块（scheduler.mjs 的 runV2Round）：不匹配时不沿用旧名称
 *   · 未判统计（scheduler.mjs 的 pendingList）：不匹配时视为未判定
 *
 * 与 needsFinalJudgment、isStaleLabel 不同：后者判断是否值得重判（阈值较大、单向），
 * 本函数判断名称与块是否对应。
 */
import { adv } from '../../shared/advanced.mjs';

export function labelFitsBlock(lab, block, tolMs = adv('labelEndTolMs')) {
  if (!lab || !block) return false;
  const le = Number(lab.endTs) || 0;
  const be = Number(block.endTs) || 0;
  if (!le || !be) return false;
  return Math.abs(be - le) <= tolMs;
}

export function needsFinalJudgment(startTs, seg = null, blockEndTs = null) {
  const v = labelOf(startTs);
  if (!v || !sameSeg(v, seg)) return false;
  return !!blockEndTs && !!v.endTs && blockEndTs - v.endTs > FINAL_TAIL_MS;
}

export function isStaleLabel(startTs, seg = null, blockEndTs = null, ended = false) {
  const v = labelOf(startTs);
  if (!v || !sameSeg(v, seg)) return false;
  // 修改提示词不使旧标签失效：新提示词仅用于新块，已判定块保留原结论。
  // 「更新规则后重判」功能已删除，v.rules 仅用于事后对账。
  // 块在判定后继续增长时，本次成分仅代表前半段，需要重判；
  // 该条件与规则变更无关，仅影响当天仍在增长的块。
  if (blockEndTs && v.endTs && blockEndTs - v.endTs > REJUDGE_GROWTH_MS) return true;
  // 块已结束但标签仅覆盖部分时补判一次。
  // 该条件与规则变更无关，门槛为 2 分钟，不依赖 30 分钟增长线，
  // 避免标签之后遗留未判尾部。
  if (ended && needsFinalJudgment(startTs, seg, blockEndTs)) return true;
  // 证据签名比较分支已删除，该判断不再执行。
  // 含 unknown 的块仍会复核，由调度器中的 needsEvidenceRecheck() 负责。
  return false;
}


/**
 * 按当前继承规则重算全部已判块的类别，不调用模型，不修改名称。
 *
 * inheritOf() 规则变更后，已判块标签仍保留旧规则结果；Day 判块使用当时规则，
 * 不会自动重算。本函数用于补算。
 *
 * 边界条件（与 dev/recalc-labels.mjs 一致）：
 *   · 新规则无法判定时使用最后一级兜底（neutral）：每条情节必须有类别；
 *     已有结论不会被改为 unknown，无结论者记录 by='fallback'；
 *   · 不调用模型，名称不做修改，仅按秒数重新汇总占比；
 *   · 封存日与归档日不修改：封存表示结论不可变；归档日日汇总已固化，
 *     修改标签会导致不一致。修改历史仅可通过 dev/unseal.mjs <日期>（记录审计）
 *     解封后重算，调度器在下一轮重新封存。
 *
 * @param o.days  仅重算指定日期（Set<string>）；缺省为全部未封存日期。
 *                调度器封存前按天调用，将迟到与补充判定纳入结果（不产生 AI 调用）。
 * @returns {{changed, blocks, noHint, secDelta, sealedSkipped, archivedSkipped, dry}}
 */
export function recalcAllLabels({ dry = false, days = null } = {}) {
  const isBrowser = app => /msedge|chrome|firefox|brave|opera|safari/i.test(app || '');
  // 指定日期时仅加载这些日期，避免读取全表后再筛选。
  const scope = days && typeof days[Symbol.iterator] === 'function'
    ? new Set([...days].map(String)) : null;

  // dry 模式必须在副本上执行：load() 返回模块级缓存对象本身，
  // 在其上修改 e.kind 会改变内存中的标签，导致后续预检读取到已修改的数据。
  let all;
  if (scope) {
    all = {};
    for (const d of scope) Object.assign(all, loadDayLabels(d));
    if (dry) all = JSON.parse(JSON.stringify(all));
  } else {
    all = dry ? JSON.parse(JSON.stringify(load())) : load();
  }
  const byDay = new Map();
  for (const v of Object.values(all)) {
    if (!v || !v.day || !Array.isArray(v.episodes)) continue;
    if (!byDay.has(v.day)) byDay.set(v.day, []);
    byDay.get(v.day).push(v);
  }

  let nChanged = 0, nBlock = 0, nNoHint = 0, nFill = 0;
  const touchedDays = new Set();   // 实际修改的日期，仅写入这些日期
  const secDelta = { work: 0, neutral: 0, fun: 0, unknown: 0 };
  const sealedSkipped = [], archivedSkipped = [];

  for (const [day, blocks] of byDay) {
    if (scope && !scope.has(day)) continue;
    // 封存与归档日期整日跳过；dry 与写入使用同一规则，确保预演结果准确。
    if (isSealed(day)) { sealedSkipped.push(day); continue; }
    if (isArchived(day)) { archivedSkipped.push(day); continue; }
    const d0 = new Date(day + 'T00:00:00').getTime();
    let events = [];
    try { events = reviewFor(d0, d0 + 86400000).events || []; } catch { events = []; }
    // web-spans 已退役：此处不读取可见片段，unknownReason 仅依据判定与摘要。
    let spans = [];
    // 反向回填使用的有结论网页判定（判据见 segment.mjs 的 backfillEventFor）
    const conclusive = events.filter(isConclusivePageEvent);
    for (const b of blocks) {
      let touched = false;
      for (const e of b.episodes) {
        // 自带页、扩展页与 Foxus 自身页面优先按身份判定；
        // 否则 no-topic 首页放行会在重算中将 Foxus 页面改为中性。
        const idk = selfPageKind(e, isBrowser);
        if (idk) {
          if (e.epKind !== idk) {
            secDelta[e.epKind] = (secDelta[e.epKind] || 0) - (Number(e.epSec) || 0);
            secDelta[idk] = (secDelta[idk] || 0) + (Number(e.epSec) || 0);
            e.epKind = idk; e.epBy = 'identity'; e.epInheritWhy = '';
            e.epUnkWhy = '';
            nChanged++; touched = true;
          }
          continue;
        }
        // 浏览器情节标题为空时一律记为中性，重算与判块使用同一口径。
        if (isBrowser(e.app) && isBlankBrowserTitle(e.title)) {
          if (e.epKind !== 'neutral') {
            secDelta[e.epKind] = (secDelta[e.epKind] || 0) - (Number(e.epSec) || 0);
            secDelta.neutral = (secDelta.neutral || 0) + (Number(e.epSec) || 0);
            e.epKind = 'neutral'; e.epBy = 'identity'; e.epInheritWhy = '';
            e.epUnkWhy = '';
            nChanged++; touched = true;
          }
          continue;
        }
        // 归属使用唯一实现：窗口与网页分别由 link.mjs 中的函数处理。
        const winList = events.filter(x => linkWindow(e, x));
        // 网页判定仅关联浏览器情节。
        const pageList = isBrowser(e.app) ? linkPage(e, events).map(x => x.mo) : [];
        const list = [...winList, ...pageList];
        // 继承统一使用 inheritOf。
        const raw = inheritOf(list);
        let h = { kind: raw.kind, src: raw.src || '', side: raw.side || '',
                  epInheritWhy: raw.epInheritWhy || '' };
        let viaBackfill = false;
        if (!h.kind && conclusive.length) {
          // 重算传入的是落盘情节，epKind 中为待重算的旧结果；
          // 清除 epKind 后传入，回填与否仍由该情节是否存在有结论条目决定。
          const bf = backfillEventFor({ ...e, epKind: '' }, list, conclusive);
          if (bf) {
            const h2 = inheritOf([...list, bf]);
            if (h2.kind) { h = { ...h2, epInheritWhy: '' }; viaBackfill = true; }
          }
        }
        // 按程序类别兜底：无判定行的桌面情节。
        // 排队占位行不计为记录，仅有 basis='pending' 时同样执行兜底。
        const realList = list.filter(x => x && !x.pending && x.basis !== 'pending');
        let viaCat = false;
        if (!h.kind && !realList.length && !isBrowser(e.app)) {
          const c = String(appCategoryOf(e.app) || '');
          const k = (c === 'work' || c === 'system') ? 'work'
                  : c === 'entertainment' ? 'fun'
                  : c === 'neutral' ? 'neutral' : '';
          if (k) { h = { kind: k, src: 'coarse', side: '', epInheritWhy: '' }; viaCat = true; }
        }
        // 最后一级兜底：每条情节必须有类别，不再保留 unknown。
        // 原因写入 why，标签的 unknownBy 仍记录统计。
        let viaFallback = false;
        if (!h.kind) {
          h = { kind: 'neutral', src: '', side: '', epInheritWhy: '' };
          e.epUnkWhy = unknownReason(e, { events, spans, dgs: [], seen: [] });
          viaFallback = true;
          nNoHint++;              // 新规则判不出、用了最后一级兜底
        }
        // 类别未变化时仍需修正来源：仅比较类别会使旧标签中的错误来源无法更新。
        // 来源变化不影响 work、neutral、fun 的占比。
        const by = viaBackfill ? 'backfill' : viaCat ? 'cat'
          : viaFallback ? 'fallback' : 'inherit';
        // 继承来源：仅在继承路径写入；身份、回填、类别与兜底路径写空串。
        const inheritWhy = by === 'inherit' ? (h.epInheritWhy || '') : '';
        const prevKind = e.epKind;
        const prevBy = e.epBy ?? '';
        const prevWhy = e.epInheritWhy ?? '';
        if (h.kind === prevKind && by === prevBy && inheritWhy === prevWhy) continue;
        if (h.kind !== prevKind) {
          secDelta[prevKind] = (secDelta[prevKind] || 0) - (Number(e.epSec) || 0);
          secDelta[h.kind] = (secDelta[h.kind] || 0) + (Number(e.epSec) || 0);
        }
        e.epKind = h.kind;
        e.epBy = by;
        e.epInheritWhy = inheritWhy;
        if (!viaFallback) e.epUnkWhy = '';
        nChanged++;
        touched = true;
      }
      if (!touched) {
        // 缺口摊平仅在写标签时执行，早期标签仍保留 unknownShare 残值；
        // 不重写会使这些块无法满足封存判据（unknownSec 严格为 0）。
        if ((Number(b.unknownShare) || 0) > 0) { touched = true; nFill++; }
      }
      if (!touched) continue;
      nBlock++;
      touchedDays.add(day);
      const eff = b.episodes.reduce((s, x) => s + (Number(x.epSec) || 0), 0)
        || Math.max(0, (b.endTs - b.startTs) / 1000);
      const r = episodesToResult({ eff }, b.episodes, { blockName: b.blockName, reason: b.reason });
      Object.assign(b, {
        parts: r.parts, episodes: r.episodes,
        workShare: r.workShare, neutralShare: r.neutralShare,
        funShare: r.funShare, unknownShare: r.unknownShare,
        unknownBy: r.unknownBy, unknownByN: r.unknownByN,
        savedAt: Date.now(),
      });
    }
  }

  const out = { changed: nChanged, blocks: nBlock, noHint: nNoHint,
                fillOnly: nFill, secDelta, sealedSkipped, archivedSkipped, dry };
  if (!dry && (nChanged || nFill)) {
    // 备份与写回按天执行：每日一个 .bak-recalc.json，已存在时不覆盖，
    // 保留首次自动重算前的原始数据。仅写入实际修改的日期。
    const b = backupAllLabels('recalc', { days: touchedDays });
    if (b) out.backup = b;
    for (const d of touchedDays) {
      // 从 all 中读取该日全部条目，不能仅从 byDay 读取：
      // 无 episodes 的旧标签不进入 byDay，按 byDay 写入会丢失这些条目。
      const entries = {};
      for (const [k, v] of Object.entries(all)) if (v && v.day === d) entries[k] = v;
      saveDayLabels(d, entries);
    }
  }
  return out;
}
