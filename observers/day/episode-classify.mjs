// ============================================================================
//  情节定类管线
//
//  将一段时间的记录切分为情节，并为每条情节确定类别，分三步：
//    ① 切情节：同一目标（同程序与同清洗标题）间隔不超过 300 秒时合并为一条；
//    ② 归属：将判定行与网页判定分配到各情节（link.mjs 的 linkWindow 与 linkPage，唯一实现）；
//    ③ 判定：继承（inheritOf）加四条兜底，每条情节必须有类别，最后一级为 neutral。
//
//  判断单位为情节，不是块；块为切块的产物，情节是块在时间上的细分。
//  纯函数：不读取文件、不操作 DOM、不联网；块、判定与网页数据由调用方传入。
//  入口为 classifyEpisodes(block, ctx)，其余函数为其内部步骤；
//  归属位于 link.mjs，定类位于 episode-kind.mjs。
//  页面不使用本文件；模板仅内联 segment.mjs，且只使用 build() 与 cleanTitle()。
// ============================================================================

import { linkWindow, linkPage } from './link.mjs';
import { inheritOf } from './inherit-of.mjs';
import { selfPageKind, noRecordKind, backfillEventFor,
         isConclusivePageEvent } from './episode-kind.mjs';
import { EP_GAP_S, pageTitleKey, isBlankBrowserTitle } from './segment.mjs';

/**
 * 将块切分为情节，并为每条情节附上当时的判定记录。
 *
 * @param block    切块结果中的一块（包含 parts 段）
 * @param events   reviewFor().events 的逐条判定；缺省时仅切分情节，不执行继承
 * @param isBrowser 判断进程名是否为浏览器的函数，决定网页判定是否归属该情节
 * @param appCat    程序到粗类别的查询函数（shared/evidence.mjs 的 appCategoryOf）；
 *                  传入后才执行零行情节的程序类别兜底
 * @param webVisits 当天的网页访问段（readVisits），仅用于为情节关联 URL；
 *                  web-spans 已退役，该处的兜底仅剩访问段
 * @returns {Array} 情节：{startTs,endTs,app,title,epSec,epN,epEvents,epKind,epBy}
 *                  每条情节均带 kind，最后一级兜底为 neutral 且 by 为 fallback
 */
export function classifyEpisodes(block, events = [], isBrowser = () => false,
                                appCat = null, webVisits = null) {
  const spans = (block.parts || []).slice().sort((a, b) => a.startTs - b.startTs);
  const eps = [];

  for (const sp of spans) {
    const last = eps[eps.length - 1];
    if (last && last.app === sp.app && last.title === sp.title
        && sp.startTs - last.endTs <= EP_GAP_S * 1000) {
      last.endTs = Math.max(last.endTs, sp.endTs);
      last.epSec += sp.sec;
      last.epN++;
      last.epRanges.push([sp.startTs, sp.endTs]);
      continue;
    }
    eps.push({ startTs: sp.startTs, endTs: sp.endTs, app: sp.app, title: sp.title,
               epSec: sp.sec, epN: 1, epEvents: [],
               // 该段自身占用的区间。合并同目标段时仅追加自身区间；
               // 证据匹配使用 ranges，不使用合并后的包络。
               epRanges: [[sp.startTs, sp.endTs]] });
  }

  // 情节对应 URL：同名页面一天可能出现多次，URL 为唯一键。
  // 数据源为网页访问段（前台计时，精度最高）；web-spans 退役后无第二兜底，
  // 缺少访问段时退回标题匹配。仅使用标题相同的段，
  // 重叠但标题不同的段属于其他页面（分屏或多标签），关联会导致错配。
  const overlapRange = (ep, a, b) => {
    let n = 0;
    for (const [x, y] of ep.epRanges) n += Math.max(0, Math.min(y, b) - Math.max(x, a));
    return n;
  };
  /**
   * 访问段标题为空时的 URL 兜底。
   *
   * 本地文件（如 Edge 与 Chrome 的 PDF 查看器）及未设置 title 的本地开发页，
   * document.title 为空，访问段标题同样为空，而桌面采集的窗口标题为文件名或地址。
   * 缺少该兜底时 bestUrlFrom 无法补充 epUrl，linkPage 退回标题匹配时又会因空标题跳过，
   * 导致整段记录无法归属情节。
   *
   * 仅用于访问段标题为空的情况；标题非空时仍严格相等。
   * 候选为解码后的文件名（file:// 的 PDF 与 HTML）及去除协议与末尾斜杠的地址。
   */
  const urlTitleKeys = (url) => {
    const out = [];
    try {
      const u = new URL(String(url || ''));
      const name = decodeURIComponent(u.pathname.split('/').pop() || '');
      if (name) out.push(pageTitleKey(name));
      const full = (u.host ? u.host + u.pathname : u.pathname).replace(/\/+$/, '');
      if (full) out.push(pageTitleKey(full));
    } catch { /* 地址解析失败时不兜底 */ }
    return out;
  };
  const bestUrlFrom = (ep, list, rangeOf) => {
    const mt = pageTitleKey(ep.title);
    if (!mt) return '';
    let bestUrl = '', bestOv = 0;
    for (const s of list || []) {
      if (!s || !s.url) continue;
      const st = pageTitleKey(s.title);
      // 访问段标题为空（cleanTitle 会转为「无标题」）时使用 URL 兜底。
      const same = st === mt
        || (isBlankBrowserTitle(s.title) && urlTitleKeys(s.url).includes(mt));
      if (!same) continue;
      const [a, b] = rangeOf(s);
      const ov = overlapRange(ep, a, b);
      if (ov > bestOv) { bestOv = ov; bestUrl = String(s.url).trim(); }
    }
    return bestUrl;
  };
  for (const ep of eps) {
    if (!isBrowser(ep.app)) continue;
    const bestUrl = Array.isArray(webVisits)
      ? bestUrlFrom(ep, webVisits, s => [Number(s.startAt) || 0, Number(s.leaveTs) || 0])
      : '';
    if (bestUrl) ep.epUrl = bestUrl;
  }

  // 归属：窗口判定与网页判定分别由 link.mjs 中的函数处理，为唯一实现。
  // 标题必须参与匹配：仅按进程名时，微信主窗口的朋友圈拦截会归属到
  // 同进程的微信聊天情节，导致聊天被继承为分心。
  for (const ep of eps) {
    for (const e of events) if (linkWindow(ep, e)) ep.epEvents.push(e);
    // 网页判定只挂到浏览器情节上（旧 matchPage 的 isBrowser 守卫，行为不变）。
    if (isBrowser(ep.app)) ep.epEvents.push(...linkPage(ep, events).map(x => x.mo));
  }

  // ④ 逐条定类：七段顺序位于 episode-kind.mjs 的 classifyEpisode，此处仅负责循环与写回。
  // 顺序（身份、继承、无记录、回填、程序类别、中性兜底）属于业务规则，不在此处重述。
  const conclusive = events.filter(isConclusivePageEvent);
  const ctx = { events, isBrowser, appCat, conclusive };
  for (const ep of eps) {
    const r = classifyOne(ep, ctx);
    ep.epKind = r.kind;
    ep.epBy = r.by;
    // epSrc 已停用：继承来源由 epInheritWhy 承担。
    ep.epInheritWhy = r.epInheritWhy || '';
    ep.epSide = r.side;
  }
  return eps;
}

/**
 * 为单条情节定类，按七段顺序执行，命中即短路。
 *
 * @param ep   情节（带 epEvents、epRanges、app 与 title）
 * @param ctx  { events, isBrowser, appCat, conclusive }
 *             events     整块的逐条判定，用于反向回填
 *             isBrowser  进程名到是否浏览器的判断函数
 *             appCat     进程名到程序粗类别的查询函数
 *             conclusive 已筛选的有结论网页判定，用于回填
 * @returns {{kind:string, by:string, src:string, side:string, epInheritWhy:string}} kind 恒非空
 */
export function classifyOne(ep, ctx = {}) {
  const events = ctx.events || [];
  const isBrowser = ctx.isBrowser || (() => false);
  const appCat = ctx.appCat || null;
  const conclusive = ctx.conclusive || [];
  const evs = ep.epEvents ?? [];
  // 排队占位行不计为记录，仅影响是否存在可继承的内容；
  // 程序类别兜底与无记录身份判断均使用该集合。
  const realEvs = evs.filter(e => e && !e.pending && e.basis !== 'pending');

  // ① 身份：自带页与扩展页，优先于继承
  const k3 = selfPageKind(ep, isBrowser);
  if (k3) return { kind: k3, by: 'identity', src: 'self-page', side: '', epInheritWhy: '' };

  // ② 浏览器空标题一律记为中性
  if (isBrowser(ep.app) && isBlankBrowserTitle(ep.title)) {
    return { kind: 'neutral', by: 'identity', src: 'empty-title', side: '', epInheritWhy: '' };
  }

  // ③ 继承统一使用 inheritOf。
  const h = inheritOf(realEvs);
  let inheritWhy = h.epInheritWhy || '';
  let kind = h.kind, by = h.kind ? 'inherit' : '', src = h.src || '', side = h.side || '';

  // ④ 微信主窗口长时间停留且无任何判定记录
  if (!kind) {
    const k2 = noRecordKind(ep);
    if (k2) { kind = k2; by = 'inherit'; src = 'wx-chat'; side = ''; inheritWhy = ''; }
  }

  // ⑤ 可见片段补漏已删除：归属使用 linkPage 的 URL 与标题判据，
  // 不使用可见片段域名作为第二套匹配（见 dev/网页依据对照表.md）。

  // ⑥ 反向回填：使用同一 host 稍后的结论
  if (!kind && isBrowser(ep.app) && conclusive.length) {
    const bf = backfillEventFor(ep, evs, conclusive);
    if (bf) {
      const h2 = inheritOf([...realEvs, bf]);
      if (h2.kind) { kind = h2.kind; by = 'backfill'; src = h2.src || ''; side = 'page'; inheritWhy = ''; }
    }
  }

  // ⑦ 零行桌面情节按程序类别兜底；
  // 仅有排队占位行时同样视为零行，占位行不是结论，不阻止类别兜底。
  if (!kind && typeof appCat === 'function' && !realEvs.length && !isBrowser(ep.app)) {
    const c = String(appCat(ep.app) || '');
    const k = (c === 'work' || c === 'system') ? 'work'
            : c === 'entertainment' ? 'fun'
            : c === 'neutral' ? 'neutral' : '';
    if (k) { kind = k; by = 'cat'; src = 'coarse'; side = ''; inheritWhy = ''; }
  }

  // ⑧ 最后一级兜底：每条情节必须有类别
  if (!kind) { kind = 'neutral'; by = 'fallback'; src = ''; side = ''; inheritWhy = ''; }
  return { kind, by, src, side, epInheritWhy: inheritWhy };
}
