// ============================================================================
//  情节到块结论（纯函数）
//
//  判块请求路径已停用，提示词、请求拼装与回答解析均已删除。
//  本文件负责三项功能：
//    · episodesToResult：将逐条情节汇总为块的占比、成分与未判原因
//    · alignEpisodesToEff：写标签前将情节秒数对齐到块 eff
//    · unknownReason 与 evidenceState：未判原因与证据等级
// ============================================================================

import { readSettings } from '../../shared/settings.mjs';
import { normApp } from '../../shared/app-name.mjs';
import { isObserveOffAt } from '../../shared/observe-log.mjs';
// episodesToResult 使用 Activities.consolidate，
// 此处显式加载两份 IIFE 脚本，不依赖其他模块的先行加载。
import '../../shared/activity-grouping.js';
import '../../shared/activities.js';
import { cleanTitle, EP_EV_TOL_MS, pageTitleKey } from './segment.mjs';

// 判断动作值是否表示拦截结论（mask-release 与 mask-off 均表示应拦截）。
const IS_MASK = a => a === 'mask' || a === 'mask-release' || a === 'mask-off';


// 浏览器进程名：出厂配置仅含 Edge，其余以设置中的「已接管浏览器」为准。
// 扩展仅支持 Edge 与 Chrome，列入其他浏览器会导致放行后无判定。
// 桌面端 window-judge.mjs 的 BROWSER_PROCS 同样仅含 Edge，两处必须一致，
// 否则同一批记录会得到两种归属。
const BROWSER_PRESETS = ['msedge'];
const normProc = s => normApp(s);
export function isBrowserProc(app) {
  const a = normProc(app);
  if (!a) return false;
  if (BROWSER_PRESETS.includes(a)) return true;
  try {
    return String(readSettings().browserApps || '')
      .split(/[\s,;，；]+/).map(normProc).filter(Boolean).includes(a);
  } catch { return false; }
}

/**
 * 返回情节的显示名：优先使用模型给出的名称，其次为清洗后的标题，最后为程序名。
 */
function epDisplayName(ep) {
  // 运行时与落盘情节统一使用 epName（buildDayEpisodes 输出新名）。
  const nm = ep.epName;
  if (nm) return String(nm).slice(0, 20).trim();
  const t = String(ep.title || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  // 浏览器标题通常为「页面名 - 站点 - 浏览器」，成分名仅取第一段。
  const base = (t && t !== '(无标题)' ? t : String(ep.app || '其他'))
    .split(/\s+-\s+/)[0].trim();
  return (base || ep.app || '其他').slice(0, 18);
}

/** 写入标签的情节仅保留统计所需字段，不保存 events 正文。 */

/**
 * 判断判定记录是否属于该情节的目标。
 *
 * 必须按目标匹配，不能仅按时间：同一程序可能有多个窗口并存，
 * 其他窗口的判定不能作为本情节的依据。标题口径与 classifyEpisodes 的 hit 一致。
 */
function sameTargetAs(ep, e) {
  if (!e) return false;
  // 网页判定：标题归一化后必须相同，否则其他标签页的判定会被误认为本情节证据。
  if (e.evSide === 'page') {
    if (!isBrowserProc(ep.app)) return false;
    const et = pageTitleKey(ep.title), xt = pageTitleKey(e.title);
    return !et || !xt
      || et === xt || (xt.length >= 6 && et.startsWith(xt)) || (et.length >= 6 && xt.startsWith(et));
  }
  if (normProc(e.app) !== normProc(ep.app)) return false;
  // 用户白名单为进程级放行：标题变化不影响目标匹配。
  // 不再读取 evSrc，历史记录已随保留期删除。
  if (e.basisWhy === 'user-whitelist') return true;
  // 微信主窗口的两种标题（微信与 Weixin）视为同一目标。
  // 仅识别 Weixin 进程及主窗口标题；朋友圈与公众号等功能页按各自标题匹配。
  const wxMain = (a, t) => /^weixin$/i.test(String(a || ''))
    && /^(微信|weixin)$/i.test(String(t || '').trim());
  return !e.title || !ep.title
    || cleanTitle(e.title) === cleanTitle(ep.title)
    || (wxMain(e.app, e.title) && wxMain(ep.app, ep.title));
}

/** 判断判定时刻是否落在情节的占用区间内（区间字段恒存在）。 */
const inEpisode = (ep, ts) => ep.epRanges.some(([a, b]) => ts >= a - EP_EV_TOL_MS && ts < b);

/**
 * 返回情节在该时段留下的证据。
 *
 * 证据等级：
 *   1 = 存在内容证据：有分数或拦截结论的判定、网页摘要、抽样文字或网页片段；
 *   2 = 仅存在放行结论：期间有判定记录，但全部为 pass 且无分数（缓存、规则或名单放行）；
 *   0 = 无任何判定记录：期间三个 Observer 均未判定。
 *
 * 结果用于确定未判原因（见 unknownReason）。
 * 未提供 ctx（重算旧标签）时返回 null，由调用方按已保存的 ev 判断。
 */
export function evidenceState(ep, ctx) {
  if (!ctx) return null;
  const inRange = ts => inEpisode(ep, ts);
  const evs = [...(ep.epEvents ?? [])];
  // 占位行（pending）不计为证据：仅表示发起过判定，没有结论。
  const mine = evs.filter(e => sameTargetAs(ep, e) && inRange(e.writtenAt)
    && !e.pending && e.basis !== 'pending');
  // 口径与 shared/evidence.mjs 的 reviewFor 一致：有分数或拦截结论才计为内容证据。
  if (mine.some(e => IS_MASK(e.action) || typeof e.dSeen === 'number')) return 1;
  // 网页摘要与网页片段仅属于浏览器情节，不计入同一块中的桌面程序。
  if (isBrowserProc(ep.app)) {
    if ((ctx.dgs || []).some(d => inRange(d.ts))) return 1;
    if ((ctx.spans || []).some(s => s.endedAt > ep.startTs && s.startedAt < ep.endTs)) return 1;
  }
  // 抽样文字按窗口匹配：程序与标题一致时才计入。
  if ((ctx.seen || []).some(s => inRange(s.ts) && normProc(s.app) === normProc(ep.app)
      && (!s.title || !ep.title || cleanTitle(s.title) === cleanTitle(ep.title)))) return 1;
  return mine.length ? 2 : 0;
}

// 「未判」原因分类：
//   boundary 边界外判定：存在判定记录，但时刻落在情节起点之前且超出容差；
//            该类别为诊断项，正常情况下应为 0，出现时表示两侧时间戳不一致。
//   policy   名单放行：有判定记录，但仅有放行结论（名单、规则或缓存），无内容判定。
//   short    停留不足：短于桌面端首次抽查门槛，尚未判定。
//   nowin    窗口未知：停留时间足够但无任何判定记录（未识别或未判定）。
//   lowconf  低置信度：存在内容证据但结论未达门槛。
// legacy：旧标签未记录原因，仅出现在历史快照中。
// off：判定模式关闭的时段，无判定记录属于预期状态，开关记录见
//   shared/observe-log.jsonl。
const UNK_SHORT_SEC = 30;     // 桌面端首次中性档抽查的累计活跃门槛（见 sampling.mjs 的 INTERVALS_NEUTRAL_S）
const UNK_BOUNDARY_MS = 4000; // 起点前的漂移容差，超出该范围多为上一情节的判定

/** 判断情节起点前是否存在同目标的边界外判定。 */
function boundaryHit(ep, ctx) {
  const evs = (ctx && ctx.events) || [];
  if (!evs.length) return false;
  return evs.some(e => sameTargetAs(ep, e)
    && e.writtenAt >= ep.startTs - UNK_BOUNDARY_MS && e.writtenAt < ep.startTs - EP_EV_TOL_MS);
}

/**
 * 返回未判情节的原因（分类见上方常量注释）。
 * 未提供 ctx（重算旧标签）时按标签中保存的 ev 与 why 判断，口径与判块一致。
 */
export function unknownReason(ep, ctx) {
  if (ctx) {
    const st = evidenceState(ep, ctx);
    if (st === 2) return 'policy';
    if (st === 1) return 'lowconf';
    if (boundaryHit(ep, ctx)) return 'boundary';
    // 判定模式关闭的时段无判定记录属于预期状态，须在 short 与 nowin 之前判断：
    // 该时段桌面端不执行判定，停留再久也不会有证据。
    if (isObserveOffAt(ep.startTs)) return 'off';
    if (!(Number(ep.epSec) >= UNK_SHORT_SEC)) return 'short';
    return 'nowin';
  }
  const epEv = ep.epEv;
  if (epEv === 2) return 'policy';
  if (epEv === 1) return 'lowconf';
  // 存在 why 时直接使用；否则按旧证据等级换算（ev 为 0 表示未判定）。
  return ep.epUnkWhy || (epEv === 0 ? 'nowin' : 'legacy');
}

// 情节名兜底原因统一使用英文码落盘。
// 写入端仅产生英文码，不维护中文映射。

function compactEpisodes(eps, ctx) {
  const before = eps.reduce((a, e) => a + (Number(e.epSec) || 0), 0);
  const out = eps.map(e => ({
    startTs: e.startTs, endTs: e.endTs, app: e.app, title: e.title,
    // 情节归属的 URL：旧标签缺少该字段时退回按标题匹配。
    // 该字段恒写，无值时写空串。
    epUrl: String(e.epUrl ?? '').slice(0, 300),
    // 写盘字段统一使用 ep 前缀（epSec、epN、epKind、epName）。
    // 运行时情节使用 sec、n、kind（buildDayEpisodes 的输出），落盘情节使用
    // epSec、epN、epKind；仅读取落盘字段会使实时定稿产生零秒情节。
    epSec: Math.round(e.epSec || 0), epN: e.epN ?? 1,
    epKind: e.epKind ?? 'unknown',
    epName: epDisplayName(e),
    // 名称来源（model 或 fallback），空串表示未记录。
    // epNameWhy 仅在 fallback 时有值，取值为英文码。
    epNameFrom: e.epNameFrom ?? '',
    epNameWhy: String(e.epNameWhy ?? ''),
    // kind 为 unknown 时不写入 inherit，避免无依据被误认为继承成功。
    // 字段名用 epBy 与 epSrc，与判定行、缓存及块标签的同名字段区分
    // （见 dev/数据字段总表.md 的「同名清单」）。
    epBy: e.epBy || (e.epKind && e.epKind !== 'unknown' ? 'inherit' : 'unknown'),
    // epSrc 已停止写入；继承来源由 epInheritWhy 承担，
    // 值为胜出判定条目的 basisWhy，非继承路径恒写空串。
    epInheritWhy: String(e.epInheritWhy ?? '').slice(0, 40),
    // 继承结论的来源侧：win 表示桌面端，page 表示网页扩展。
    // 旧标签缺少该字段时，界面仅显示「继承判定」。
    // 字段名 epSide，与 evSide 同词表，含义为继承自哪一侧。
    epSide: e.epSide ?? '',
    // 证据等级 1、2、0（见 evidenceState）；重算旧标签时保留原值，缺失时为 null。
    // 字段名 epEv。
    epEv: e.epEv == null ? (ctx ? evidenceState(e, ctx) : null) : e.epEv,
    // 未判原因（见 unknownReason）：判块与修复时一并保存，供界面与重算使用，
    // 无需重新计算判定流水。已判情节不写入。
    // 兜底路径（by 为 fallback）的 kind 为 neutral 但不具备证据，原因仍需保存，
    // 否则 unknownBy 统计会缺失。
    // 字段名 epUnkWhy，与判定行的规则码区分；写盘仅写新名，读取端兼容旧名。
    epUnkWhy: (!e.epKind || e.epKind === 'unknown' || e.epBy === 'fallback')
      ? (e.epUnkWhy || unknownReason(e, ctx)) : '',
    // 证据区间：恒写，多区间时全部写入。
    // 运行时由 classifyEpisodes 构建，落盘标签同样恒有该字段。
    epRanges: e.epRanges,
    // epOrig 已停用（用户改判功能已删除）：不写不读。
  }));
  // 逐条四舍五入会使零头累积。将差额补到最大的一条，
  // 保证压缩后 Σ epSec 与输入合计一致。
  // 新标签的输入合计已对齐 block.eff（见 alignEpisodesToEff）。
  const after = out.reduce((a, e) => a + (Number(e.epSec) || 0), 0);
  let diff = before - after;
  if (out.length && Math.abs(diff) > 1e-9) {
    if (diff > 0) {
      // 向上补零头：差额全部加到最大的一条，避免多个 0 秒情节变为 1 秒。
      let idx = 0;
      for (let i = 1; i < out.length; i++) if (out[i].epSec > out[idx].epSec) idx = i;
      out[idx].epSec += diff;
    } else {
      // 向下扣零头：从大到小扣除，避免单条变为负数。
      const order = out.map((e, i) => [i, Number(e.epSec) || 0])
        .sort((a, b) => b[1] - a[1]);
      for (const [i] of order) {
        if (diff >= -1e-9) break;
        const take = Math.min(out[i].epSec, -diff);
        out[i].epSec -= take;
        diff += take;
      }
    }
  }
  return out;
}

/**
 * 将情节秒数按比例对齐到块 eff。
 *
 * 仅用于新写标签：调度器判定完成后、写标签之前调用；历史重算与旧标签不处理。
 * 输入合计为 0 或 eff 非正时原样返回，避免兜底块变为 0。
 * 返回新对象，不修改入参。
 */
export function alignEpisodesToEff(eps, eff) {
  const list = Array.isArray(eps) ? eps : [];
  const total = list.reduce((a, e) => a + (Number(e.epSec) || 0), 0);
  const target = Number(eff) || 0;
  if (!(target > 0) || !(total > 0) || Math.abs(total - target) < 1e-6) return list;
  const k = target / total;
  return list.map(e => ({
    ...e,
    epSec: (Number(e.epSec) || 0) * k,
  }));
}

/**
 * 将情节汇总为块结论。
 *
 * 占比由秒数计算，不由模型提供：workShare 为 work 情节秒数除以在电脑前时长。
 * 模型仅判断情节类别，不判断占比。
 * parts 为派生数据：按名称分组并累加秒数，不是模型输出。
 */
export function episodesToResult(block, eps, raw, ctx = null, o = {}) {
  const eff = block && block.eff > 0 ? block.eff : 0;
  // 缺口摊回默认开启：线上判块、历史重跑与标签重算使用同一规则，
  // 否则重跑结果与线上判定不一致。传 o.neutralFill=false 可关闭，仅排查脚本使用。
  const fill = o.neutralFill !== false;
  const groups = new Map();
  const kindSec = { work: 0, neutral: 0, fun: 0, unknown: 0 };
  // 未判统计按原因分类（见 unknownReason），并分记秒数与条数，供界面显示。
  // legacy 表示旧标签未记录原因，仅出现在历史快照中。
  const unkBy = { boundary: 0, policy: 0, short: 0, nowin: 0, lowconf: 0, legacy: 0, off: 0 };
  const unkN = { boundary: 0, policy: 0, short: 0, nowin: 0, lowconf: 0, legacy: 0, off: 0 };
  const reasonOf = ep => unknownReason(ep, ctx);
  const addUnk = (ep, sec, count) => {
    if (!(sec > 0)) return;
    const r = reasonOf(ep);
    unkBy[r] += sec;
    if (count) unkN[r]++;
  };
  const addKind = (k, sec) => {
    if (!(k in kindSec)) kindSec[k] = 0;
    kindSec[k] += sec;
  };
  const addGroup = (key, name, kind, sec, item) => {
    if (sec <= 0) return;
    const g = groups.get(key) || { name, kind, sec: 0, items: new Map() };
    g.sec += sec;
    if (item && item.app != null) {
      const ik = item.app + '\u0000' + item.title;
      const it = g.items.get(ik) || { app: item.app, title: item.title, sec: 0 };
      it.sec += sec;
      g.items.set(ik, it);
    }
    groups.set(key, g);
  };

  for (const ep of eps) {
    const hostName = epDisplayName(ep);
    const hostKey = hostName;
    const hostKind = ep.epKind ?? 'unknown';
    // 兜底路径的 kind 为 neutral 但不具备证据，秒数仍记入 unknownBy，
    // 供巡检识别证据覆盖不足。
    const isFallback = ep.epBy === 'fallback';
    const hostOwn = Number(ep.epSec) || 0;
    addKind(hostKind, hostOwn);
    if (hostKind === 'unknown' || isFallback) addUnk(ep, hostOwn, true);
    addGroup(hostKey, hostName, hostKind, hostOwn, ep);
  }

  // 兜底后未知部分已计入占比，成分表同步归入中性，
  // 避免块内色带与占比数值不一致。
  if (fill) for (const p of [...groups.values()]) if (p.kind === 'unknown') p.kind = 'neutral';
  const rawParts = [...groups.values()]
    .filter(g => g.sec > 0)
    .map(g => ({
      name: g.name,
      kind: g.kind,
      sec: Math.round(g.sec),
      share: eff ? Math.round(g.sec / eff * 1000) / 1000 : 0,
      items: [...g.items.values()].sort((a, b) => b.sec - a.sec)
        .map(x => ({ app: x.app, title: x.title, sec: Math.round(x.sec) })),
    }))
    .sort((a, b) => b.sec - a.sec);
  // 归并前移：写入标签的 parts 即活动层使用的表。
  // 此前命名使用按情节名聚合的细表，界面使用再次归并的表，两者结论不一致。
  // 现在仅在判定前归并一次；活动层识别 grouped 为 true 后不再归并，仅跨块求和。
  const A = globalThis.Activities;
  let parts = rawParts;
  if (A && typeof A.consolidate === 'function' && rawParts.length) {
    try {
      const gs = A.consolidate(rawParts, eff || 0).groups || [];
      if (gs.length) {
        parts = gs.map(g => ({
          name: g.name,
          kind: g.kind,
          sec: Math.round(g.sec),
          share: eff ? Math.round(g.sec / eff * 1000) / 1000 : 0,
          items: (g.items || []).map(x => ({ app: x.app, title: x.title, sec: Math.round(x.sec) })),
          grouped: true,
        })).sort((a, b) => b.sec - a.sec);
      }
    } catch { /* 归并失败时退回细表，不影响判定 */ }
  }
  // 不截断前 8 项：截断会使成分合计低于 eff。
  // 界面展示条数由页面控制，此处不丢弃秒数。

  // 占比保留 4 位小数：3 位会将 0.04% 的占比舍入为 0，导致界面无法显示该类别。
  const shareOf = k => eff ? Math.round((kindSec[k] || 0) / eff * 10000) / 10000 : 0;
  const work = shareOf('work'), neutral = shareOf('neutral'), fun = shareOf('fun');
  let unknown = Math.max(0, Math.round((1 - work - neutral - fun) * 10000) / 10000);
  // 写标签时将缺口按已有三类的比例摊回；无情节的块整块记为中性。
  // 缺口内没有可判内容（窗口折叠、跨批合并、取整），保留会形成无法清除的未分类项。
  // 仅在转 judged 时执行（o.neutralFill），历史标签不处理。
  // 原因仍记入 unknownBy，复盘可查看缺口大小与原因。
  let wF = work, nF = neutral, fF = fun;
  if (fill && unknown > 0) {
    const known = work + neutral + fun;
    if (known > 0) {
      const k = 1 / known;                       // 归一化系数，使三项合计为 1
      wF = Math.round(work * k * 10000) / 10000;
      nF = Math.round(neutral * k * 10000) / 10000;
      fF = Math.round(fun * k * 10000) / 10000;
      // 舍入零头补入最大的一项，保证三项合计为 1
      const diff = Math.round((1 - wF - nF - fF) * 10000) / 10000;
      if (diff) {
        if (wF >= nF && wF >= fF) wF = Math.round((wF + diff) * 10000) / 10000;
        else if (nF >= fF) nF = Math.round((nF + diff) * 10000) / 10000;
        else fF = Math.round((fF + diff) * 10000) / 10000;
      }
    } else {
      nF = 1;                                    // 无情节：整块记为中性
    }
    unknown = 0;
  }
  const dominant = eps.slice().sort((a, b) => b.sec - a.sec)[0];
  const blockName = String((raw && (raw.blockName ?? raw.task)) || '').slice(0, 40).trim()
    || (dominant ? epDisplayName(dominant) : '');
  // 分心分与把握两个字段已删除：模型不输出这两个字段，
  // 界面直接按 funShare 显示，不设门槛判断。
  return {
    blockName,
    parts,
    episodes: (fill
      ? compactEpisodes(eps, ctx).map(e => (e.epKind === 'unknown' ? { ...e, epKind: 'neutral', epBy: 'fallback' } : e))
      : compactEpisodes(eps, ctx)),
    workShare: wF,
    neutralShare: nF,
    funShare: fF,
    unknownShare: unknown,
    // 未判统计按原因拆分（秒数与条数），供界面说明未判原因。
    unknownBy: {
      boundary: Math.round(unkBy.boundary), policy: Math.round(unkBy.policy),
      short: Math.round(unkBy.short), nowin: Math.round(unkBy.nowin),
      lowconf: Math.round(unkBy.lowconf),
      legacy: Math.round(unkBy.legacy),
      off: Math.round(unkBy.off),
    },
    unknownByN: { ...unkN },
    reason: String((raw && raw.reason) || '').slice(0, 200),
  };
}

