// ============================================================================
//  归属层
//
//  唯一职责：判断判定记录属于哪条情节及归属依据。
//  不定类、不排序、不读取文件、不计算 URL，这些分别由 episode-kind.mjs、
//  调用方与 classifyEpisodes 负责。
//
//  输入包含两项：
//    · 情节：startTs、endTs、epRanges、app、title、epUrl
//    · mappingOut：16 个字段，decisions 与 web-visits 两种来源形状相同
//  不需要可见片段（spans）：网页条目自带 url，访问段覆盖率为 100%。
//
//  旧实现 episode-match.mjs 已删除，本文件为归属的唯一实现。
//  时间定位仅使用 fgAt 或 writtenAt：迟到结论行的 writtenAt 为结论到达时刻，
//  使用它会将结论挂到下一段会话；fgAt 为判定发生时的前台起点。
//    · 桌面行：fgAt 为该窗口连续前台会话的起点，窗口键变化时重置；
//    · 网页行：fgAt 为该页面段（URL 与标题）的起点，
//      60 秒心跳与结论变化不重置，URL 或标题变化时重置。
//  排队占位行（basis 为 pending）在归属时直接排除：它仅表示发起过判定，不是结论，
//  计入后会使情节的记录判断失真。
//  两类时间容差不同：
//    · 窗口：判定与 Day 采集在同一台机器上运行，时间戳相差数百毫秒，
//      起点放宽 2 秒，终点不放宽（落在终点之后属于下一段）；
//    · 网页：判定时刻与访问段边界偏差较大（上报时机与心跳切段），两端各放宽 2 分钟。
// ============================================================================

import { cleanTitle, pageTitleKey, urlKey, EP_EV_TOL_MS, EP_VIS_TOL_MS } from './segment.mjs';
import { normApp } from '../../shared/app-name.mjs';

/** 返回判定用于定位的时刻：优先使用 fgAt，缺失时使用写入时刻。 */
export const linkAt = mo => Number(mo && (mo.fgAt || mo.writtenAt)) || 0;

/**
 * 判断时刻是否落在情节区间内。区间为情节自身占用的区间，恒存在。
 * @param bothSides true 表示终点放宽（网页）；false 表示终点不放宽（窗口）
 */
function inEp(ep, ts, tol, bothSides) {
  return ep.epRanges.some(([a, b]) => ts >= a - tol && (bothSides ? ts <= b + tol : ts < b));
}

/** 微信主窗口的两种标题（微信与 Weixin）视为同一目标，仅对主窗口生效。 */
const wxMain = (app, t) => /^weixin$/i.test(String(app || ''))
  && /^(微信|weixin)$/i.test(String(t || '').trim());

/** 判断标题是否相同：任一方无标题时不拦截，比较前清洗标题。 */
const sameTitle = (mo, ep) => !mo.title || !ep.title || cleanTitle(mo.title) === cleanTitle(ep.title);

/** 判断是否为排队占位行；占位行不是结论，归属时排除。 */
const isPending = mo => !!(mo && (mo.basis === 'pending' || mo.pending));

/**
 * 判断窗口判定是否属于该情节。
 * 网页判定由 linkPage 处理，不在此函数范围。
 *
 * @returns {null | {rule: 'time-app-title'|'whitelist-app'|'wx-title', at: number}}
 *   at 为命中使用的时刻（优先 fgAt），供调用方排序与记录理由。
 */
export function linkWindow(ep, mo) {
  if (!ep || !mo || mo.evSide !== 'win') return null;
  if (isPending(mo)) return null;
  const t = linkAt(mo);
  if (!t || !inEp(ep, t, EP_EV_TOL_MS, false)) return null;
  if (normApp(mo.app) !== normApp(ep.app)) return null;

  // 用户白名单为进程级：标题变化不影响继承。
  if (mo.basisWhy === 'user-whitelist') return { rule: 'whitelist-app', at: t };
  // 微信主窗口的两种标题等价。
  if (wxMain(mo.app, mo.title) && wxMain(ep.app, ep.title)) return { rule: 'wx-title', at: t };
  if (sameTitle(mo, ep)) return { rule: 'time-app-title', at: t };
  return null;
}

/**
 * 计算浏览器情节可归属的网页判定。
 *
 * 匹配顺序：
 *   ① 情节存在 epUrl 时，判定 URL 必须精确相同（忽略协议与末尾斜杠），
 *      时刻落在情节区间前后 2 分钟内；未找到时返回空结果，不退回标题匹配，
 *      避免同名页面错误关联。
 *   ② 情节无 epUrl（旧数据）时，退回标题归一化匹配，仅接受相等或前缀（至少 6 字）。
 *
 * @returns {Array<{mo: object, rule: 'url'|'title', at: number}>}
 */
export function linkPage(ep, mos) {
  const out = [];
  if (!ep) return out;
  const epUrl = String(ep.epUrl ?? '').trim();
  const et = pageTitleKey(ep.title);

  for (const mo of mos || []) {
    if (!mo || mo.evSide !== 'page') continue;
    if (isPending(mo)) continue;                 // 占位行不是结论，排除
    const t = linkAt(mo);
    if (!t) continue;

    if (epUrl) {
      if (urlKey(mo.url) !== urlKey(epUrl)) continue;
      if (!inEp(ep, t, EP_VIS_TOL_MS, true)) continue;
      out.push({ mo, rule: 'url', at: t });
      continue;
    }

    if (!et) continue;
    const x = pageTitleKey(mo.title);
    if (!x) continue;
    if (!inEp(ep, t, EP_VIS_TOL_MS, true)) continue;
    const hit = x === et
      || (x.length >= 6 && et.startsWith(x))
      || (et.length >= 6 && x.startsWith(et));
    if (hit) out.push({ mo, rule: 'title', at: t });
  }
  return out;
}

/**
 * 同一情节内 catSeen 或 siteKind 冲突时，取时刻最近的一条。
 * 排队占位行（basis 为 pending）不是结论，跳过。
 * @param {Array} mos 已归属到该情节的条目
 */
export function pickLatest(mos) {
  let best = null;
  for (const mo of mos || []) {
    if (!mo || mo.basis === 'pending') continue;
    if (!best || linkAt(mo) > linkAt(best)) best = mo;
  }
  return best;
}
