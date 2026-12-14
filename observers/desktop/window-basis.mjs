// ============================================================================
//  窗口依据（dev/窗口依据对照表.md 的代码实现）
//
//  唯一职责：根据窗口当前的事实，按固定优先级输出一个 hits
//  （或 subject、call、reuse），作为 buildBasisTrace 的入参。
//
//  本函数不决定是否拦截，动作（遮罩、放行、改判）由调用方根据 rule 或 aiHit 决定；
//  此处仅确定依据。
//  纯函数：不读取文件、不调用 AI、不操作 DOM。
//  优先级仅在本文件维护；调整顺序会改变判定结果，须先修改对照表再修改此处。
// ============================================================================

import { isInstallerWindow } from './window-judge.mjs';

/** 内置放行规则到 buildBasisTrace 输入的映射，与外壳的 ALLOW_HITS 同一份。 */
export const ALLOW_HITS = {
  'user-allow': { hits: { user: { ruleId: 'user-allow' } } },
  self: { hits: { builtin: { ruleId: 'self' } } },
  'wx-main': { hits: { builtin: { ruleId: 'wx-main' } } },
  'wx-toolwin': { hits: { builtin: { ruleId: 'wx-toolwin' } } },
};

const CAT_VALUES = ['work', 'neutral', 'entertainment', 'system'];
const CALLS = ['coarse', 'title', 'sample', 'content', 'vision'];
const callOf = by => (CALLS.includes(by) ? by : 'none');

/**
 * 拦截与关闭出口共用：将规则命中或 AI 结论转换为 hits。
 * 申诉采纳的结论优先于规则与 AI 结论。
 */
export function maskBasis(rule, aiHit) {
  const id = rule && rule.id;
  if (aiHit && aiHit.basisWhy === 'user-appeal') return { hits: { user: { ruleId: 'user-appeal' } } };
  if (id === 'user-list') return { hits: { user: { ruleId: 'user-block' } } };
  if (id === 'wx-moments' || id === 'wx-mp') return { hits: { builtin: { ruleId: id } } };
  if (aiHit) {
    const cat = String(aiHit.cat || '');
    if (CAT_VALUES.includes(cat)) return { hits: { rule: { ruleId: 'cat-rule', value: cat } } };
    // 存在分数但程序类别未定：本次动作依据现有结论，按沿用处理。
    return { reuse: 'cache', call: callOf(aiHit.by) };
  }
  return { subject: 'queued' };
}

/**
 * 计算窗口依据，命中即返回。
 *
 * @param {object} input
 *   rec          前台窗口 { app, cls, title, path }
 *   lists        { allow: string[], block: string[] }
 *   rule         classify() 的结果（由外部传入）
 *   verdict      细缓存 { d, c, by, basis, basisWhy, cat? }，缺失时为 null
 *   coarse       粗缓存 { cat, by, basis, basisWhy, pending }，缺失时为 null
 *   releasedOnce 本次放行是否命中
 *   tempRelease  是否处于定时放行期内
 *   queued       本轮是否刚排入 AI 队列
 * @returns {null | {hits?, call?, reuse?, subject?}}
 */
export function windowBasisOf(input = {}) {
  const { rec, rule, verdict, coarse, releasedOnce, tempRelease, queued } = input;

  // 1 本次放行
  if (releasedOnce) return { hits: { user: { ruleId: 'user-release', value: 'once' } } };
  // 2 定时放行
  if (tempRelease) return { hits: { user: { ruleId: 'user-release', value: 'timed' } } };

  // 3 至 4 名单与内置身份规则（classify 已按优先级给出唯一结果）
  if (rule) {
    if (rule.allow) return ALLOW_HITS[rule.id] || ALLOW_HITS['user-allow'];
    // 黑名单、朋友圈与小程序归为拦截
    if (rule.id === 'user-list' || rule.id === 'wx-moments' || rule.id === 'wx-mp') {
      return maskBasis(rule, null);
    }
    return { subject: 'queued' };   // 规则表中其余情况不应到达此处
  }

  // 5 安装与卸载
  if (rec && isInstallerWindow(rec.app, rec.cls, rec.title)) {
    return { hits: { builtin: { ruleId: 'installer' } } };
  }

  // 6 申诉采纳（依据来自缓存条目的依据字段）
  if ((verdict && verdict.basisWhy === 'user-appeal') || (coarse && coarse.basisWhy === 'user-appeal')) {
    return { hits: { user: { ruleId: 'user-appeal' } } };
  }

  // 6.5 身份基线（微信内置浏览器）：规则现算，优先于粗缓存
  if (coarse && coarse.by === 'builtin' && coarse.builtin) {
    return { hits: { builtin: { ruleId: coarse.builtin } } };
  }

  // 7 娱乐类别归为拦截，不参考分数
  if (coarse && coarse.cat === 'entertainment') {
    return { hits: { rule: { ruleId: 'cat-rule', value: 'entertainment' } } };
  }

  // 7.5 系统软件归为放行，不参考分数
  if (coarse && coarse.cat === 'system') {
    return { hits: { rule: { ruleId: 'cat-rule', value: 'system' } } };
  }

  // 8 存在分数且两项门槛均通过、不属于系统软件时，采用内容结论
  const th = input.thresholds || { score: 0.6, conf: 0.6 };
  const hasScore = !!(verdict && verdict.d != null);
  const systemCat = !!(coarse && coarse.cat === 'system');
  if (!systemCat && hasScore && verdict.c != null
      && verdict.c >= th.conf && verdict.d >= th.score) {
    const cat = String((coarse && coarse.cat) || '');
    if (CAT_VALUES.includes(cat)) {
      return { hits: { rule: { ruleId: 'cat-rule', value: cat } }, call: callOf(verdict.by) };
    }
    return { reuse: 'cache', call: callOf(verdict.by) };
  }

  // 9 把握低于门槛时记为 fallback-low-conf，仅表示把握低于门槛。
  if (!systemCat && hasScore && verdict.c != null && verdict.c < th.conf) {
    return { subject: 'low-conf', call: callOf(verdict.by) };
  }

  // 9.5 把握达到门槛但分心分低于门槛：模型已给出不分心结论，不属于把握不足，
  //     按有分数结论的同一规则处理（有类别时给 rule，无类别时按沿用）。
  if (!systemCat && hasScore && verdict.c != null && verdict.c >= th.conf
      && verdict.d != null && verdict.d < th.score) {
    const cat = String((coarse && coarse.cat) || '');
    if (CAT_VALUES.includes(cat)) {
      return { hits: { rule: { ruleId: 'cat-rule', value: cat } }, call: callOf(verdict.by) };
    }
    return { reuse: 'cache', call: callOf(verdict.by) };
  }

  // 10 仅有程序类别：类别不在允许值内时按无可用内容处理，与原有出口一致
  if (coarse) {
    const cat = String(coarse.cat || '');
    if (CAT_VALUES.includes(cat)) return { hits: { rule: { ruleId: 'cat-rule', value: cat } } };
    return { subject: 'no-content' };
  }

  // 11 刚排入队列
  if (queued) return { subject: 'queued' };

  // 12 无匹配依据时返回 null，调用方不写流水
  return null;
}

export { CAT_VALUES, callOf };
