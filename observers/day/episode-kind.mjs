// ============================================================================
//  情节定类：判定层
//
//  · 继承由 inherit-of.mjs 的 inheritOf(events) 负责；
//  · 四条兜底：身份（自带页与空标题）、无记录微信、回填、程序类别；
//  · classifyEpisode(ep, ctx)：单条情节的七段顺序，命中即短路，最后统一记为中性。
//
//  顺序即业务规则，固定在本文件，不接受外部传参；调整顺序会改变判定结果。
//  继承函数的输入仅有事件列表，不处理时间、情节与归属。
//  归属位于 link.mjs，批量编排位于 episode-classify.mjs。
// ============================================================================

import { cleanTitle, urlKey } from './segment.mjs';
import { normApp } from '../../shared/app-name.mjs';

/** 判断网页判定是否具有结论（可用于回填）：存在拦截结论，或同时存在分数与把握。 */
// 判断动作值是否表示拦截结论（mask-release 与 mask-off 均表示应拦截）。
const IS_MASK = a => a === 'mask' || a === 'mask-release' || a === 'mask-off';

/** 返回判定条目的写入时刻（字段名 writtenAt）。 */
const evAt = e => Number(e.writtenAt) || 0;

export function isConclusivePageEvent(e) {
  if (!e || e.evSide !== 'page') return false;
  if (IS_MASK(e.action)) return true;
  return e.dSeen != null && e.cSeen != null;
}

/**
 * 执行反向回填：对仅有 no-topic 且无结论的浏览器情节，查找同一 host 稍后
 * （BACKFILL_MAX_MS 以内）的有结论网页判定，作为补充证据交由继承函数使用。
 *
 * 回填条件须同时满足：
 *   · 该情节本身没有类别（ep.epKind 为空）；
 *   · 其中的网页判定均无结论（均为暂不判断或无分数）；
 *   · 同 host 的结论发生在其开始之后，且距结束不超过 30 分钟。
 *
 * 返回对应事件，无匹配时返回 null；不修改入参。
 */
export function backfillEventFor(ep, list, allEvents) {
  if (!ep || ep.epKind) return null;
  const mine = (list || []).filter((e) => e && e.evSide === 'page');
  if (!mine.length) return null;
  if (mine.some(isConclusivePageEvent)) return null;
  const host = String((mine[mine.length - 1] || {}).host || '');
  const url = String(ep.epUrl ?? '').trim();
  if (!host && !url) return null;
  const t0 = Number(ep.startTs) || 0;
  const t1 = Number(ep.endTs) || t0;
  // 存在 url 时按 url 回填（唯一键）；旧数据使用 host。
  return (allEvents || []).find((e) => isConclusivePageEvent(e)
    && (url ? urlKey(e.url) === urlKey(url)
            : String(e.host || '') === host)
    && evAt(e) >= t0
    && evAt(e) - t1 <= BACKFILL_MAX_MS) || null;
}

/**
 * 在无判定记录时仅凭身份确定类别（当前仅适用于长时间停留的微信主窗口）。
 * 修复脚本（dev/backfill-unknown.mjs）使用同一判据，因此导出。
 * @returns {string} neutral 或空串（无可确定类别）
 */
export function noRecordKind(ep) {
  // 排队占位行不计为记录：它仅表示发起过判定，没有结论。
  // 若计为记录，长时间停留的微信主窗口在排队后无法获得身份结论。
  const evs = ep.epEvents ?? [];
  if (evs.some(e => e && !e.pending && e.basis !== 'pending')) return '';  // 存在有效记录时走继承，不由身份规则处理
  if (!(Number(ep.epSec) >= WX_CHAT_MIN_S)) return '';  // 短时停留不计为长时停留
  const app = normApp(ep.app);
  if (app !== 'weixin') return '';
  // 仅识别标题为「微信」的主窗口；朋友圈、公众号与视频号功能页的标题不同。
  return String(ep.title || '').trim() === '微信' ? 'neutral' : '';
}

/**
 * 将浏览器自带页、扩展页与 Foxus 自身页面归为工作。
 *
 * 仅识别明确的标题：新建标签页、扩展、以 Foxus 开头的页面、前台窗口时间线、配色工作台。
 * 无标题与未知标题不在此列：它们可能是任意页面的加载状态，不能按身份归为工作。
 * 该规则属于身份规则而非继承，仅在继承未获得类别时使用，避免覆盖实际判定。
 */
export function selfPageKind(ep, isBrowser = () => false) {
  if (!isBrowser(ep.app)) return '';
  // 先去除零宽字符再执行 cleanTitle：旧数据的 Edge 标题中，
  // 「Microsoft Edge」可能包含 U+200B，导致 cleanTitle 的浏览器后缀正则无法匹配。
  const t = cleanTitle(String(ep.title || '')
    .replace(/[​-‍﻿]/g, '')).trim();
  if (!t || t === '无标题' || t === '(无标题)' || t === '(未知)') return '';
  if (/^(新建标签页|扩展)$/i.test(t)) return 'work';
  // 「Foxus · …」与「Foxus - …」为自身页面。
  // 关于 Foxus 的外部页面（标题中 Foxus 后直接接汉字）不计入。
  // 判据：名称后须为结尾、空白或分隔符（· - — : ：），不能直接接汉字。
  if (/^Foxus(\s*$|\s*[·\-—:：]|\s+)/i.test(t)) return 'work';
  if (/^(前台窗口时间线|配色工作台|活动合并 demo)/.test(t)) return 'work';
  return '';
}


// URL 比较口径：忽略协议与末尾斜杠，其余部分（host、路径与查询）精确比较。
// 不整体转为小写：路径大小写敏感，转为小写会合并不同页面。

/**
 * 定义情节的继承规则（实现见 inherit-of.mjs）。
 * 仅执行保守继承：存在明确拦截结论或分心分不低于 0.7 时记为分心；
 * work 与 neutral 类别直接沿用；低分放行与无类别的情况留空交由下一层处理，
 * 因为低分仅表示不像分心，不能确定属于正事。
 */
export const BACKFILL_MAX_MS = 30 * 60 * 1000;

// 微信主窗口在完全没有判定记录时归为沟通或等待类别的时长门槛（秒）。
// 仅识别标题为「微信」的 Weixin 主窗口；朋友圈、公众号与视频号功能页的标题不同，
// 不适用该规则。短于门槛的停留不计为长时停留，由未判原因说明。
export const WX_CHAT_MIN_S = 300;


