/**
 * 工具站复核（运行在本地服务进程，与 page-appeal.mjs 一致）
 *
 * 域名当天判定次数超过 10 次且拦截占比较低时，扩展请求复核。本模块负责两项：
 *   ① 由模型根据域名、使用概况与代表标题给出分类；
 *   ② 根据近 7 天路径分布计算建议免判范围（整站或若干前缀）。
 *
 * 范围由记录计算而非模型推断：模型仅判断站点性质，范围与性质分开处理。
 * 判据不明确时返回非工具站；将娱乐站误判为工具站会导致漏拦。
 */

import { callModel, extractJson } from '../../shared/ai-client.mjs';

export const TOOL_SITE_PROMPT = `你是网站工具站识别器与免判范围审核器。根据输入的 JSON 判断网站是否属于工具站，并审核服务端建议的免判范围。仅输出一个合法 JSON 对象。

##一、工具站判断
工具站：主要用于完成明确的具体任务，如查词、翻译、计算、格式转换等，用户通常有明确目的，完成任务后离开，不依赖推荐流、短视频、话题或信息流引发持续浏览。

判断规则：
综合域名、路径、页面标题及历史统计，判断网站的整体主要用途。
优先识别页面实际功能；不得因局部工具属性直接认定整个网站为工具站。
allowedSampleTitles、blockedSampleTitles 及历史统计仅作参考，不代表历史判定必然正确。
页面标题末尾的站点名称或品牌名称可忽略，重点判断标题反映的实际内容。
证据不足或相互矛盾时，判为「非工具站」。

##二、免判范围审核
先判断 kind。若为「非工具站」，直接输出 scopeOk: false、scopeWhy: ""，省略 scopePaths，不再审核范围。
若为「工具站」，按以下规则审核：
判断建议范围是否覆盖工具功能，同时避免包含娱乐或其他非工具内容。无充分证据证明范围不合理时，默认接受原建议。
范围合理时：scopeOk: true、scopeWhy: ""，省略 scopePaths。
范围明确不合理时：scopeOk: false，scopeWhy 用30字内中文说明原因；有明确修正方案时才输出 scopePaths。
scopePaths 一旦输出，就是修正后的完整范围列表，用于替换原 proposedScope.paths，不是增量追加。
路径只能使用 pathGroups 中已有的 prefix 或其更短前缀，不得编造路径。
不能提出比 prefix 更深的路径（记录里没有更细的统计）
扩大范围时，必须有充分证据支持扩大后的范围适合免判。放行率高、拦截率低只能作为辅助证据，不能单独作为扩大依据。
"/" 表示整站免判。只有有充分证据证明整个网站均适合免判时，才可建议该范围。


##三、输入字段

输入为一段 JSON，格式如下：
{
"domain": "ldoceonline.com",
"pathGroups": [
{
"prefix": "/dictionary",
"total": 23,
"allowed": 20,
"blocked": 3,
"allowedSampleTitles": ["illustrate", "abandon", "benefit"],
"blockedSampleTitles": ["每日英语趣闻", "趣味英语测试"]
}
],
"proposedScope": {
"type": "prefix",
"paths": ["/dictionary"]
}
}

字段说明：
domain：网站域名。
pathGroups：路径分组及历史判定记录。
prefix：路径前缀。
total：总判定次数。
allowed / blocked：历史放行与拦截次数。
allowedSampleTitles / blockedSampleTitles：对应历史判定的代表性页面标题。注意：空数组表示该类样本为空
proposedScope：服务端建议的免判范围。
type：site 或 prefix。    proposedScope.type 为 site 时，paths 就是 ["/"]
paths：建议免判的路径前缀数组。

##四、输出字段
kind：仅限 "工具站"、"非工具站"。
confidence：0～1，表示对当前分类结论的把握程度。kind 为「工具站」时，表示对其属于工具站的把握；为「非工具站」时，表示对其不属于工具站的把握。
scopeOk：布尔值，表示建议免判范围是否合理。
scopeWhy：中文，30字内；按上述规则留空或说明范围问题。
scopePaths：可选，修正后的完整路径列表，仅在存在明确修正方案时输出。
reason：中文，30字内，说明分类依据。

##输出示例
工具站，建议范围合理：
{"kind":"工具站","confidence":0.95,"scopeOk":true,"scopeWhy":"","reason":"主要页面用于查词，任务目标明确"}
工具站，建议范围过宽：
{"kind":"工具站","confidence":0.86,"scopeOk":false,"scopeWhy":"整站包含非工具内容，免判范围过宽","scopePaths":["/dictionary"],"reason":"主要功能是查词，但网站存在非工具内容"}
非工具站：
{"kind":"非工具站","confidence":0.91,"scopeOk":false,"scopeWhy":"","reason":"网站主要用途不符合工具站定义"}`;

/**
 * 根据近 7 天路径分布计算建议范围。
 * 规则：
 *   · 按路径第一段聚合，出现次数达到 2 的段为有效段；
 *   · 有效段 1 至 2 个时免判这些前缀，达到 3 个时整站；
 *   · 无有效段时不提出范围。
 * @param {{seg:string,n:number}[]} segs 第一段（含前导 /）与次数
 * @return {string[]|null} 空数组表示整站，null 表示不提议
 */
export function suggestScope(segs) {
  const valid = (segs || []).filter(s => s && s.seg && Number(s.n) >= 2);
  if (!valid.length) return null;
  if (valid.length >= 3) return [];
  return valid
    .sort((a, b) => b.n - a.n)
    .map(s => s.seg)
    .filter(s => s && s !== '/');
}

/**
 * 请求模型判断站点是否为工具站及建议范围是否合理。
 *
 * 输入为提示词中的结构（domain、pathGroups、proposedScope），
 * user 消息为 JSON，便于模型逐项对照统计与标题。
 *
 * @param conf     { aiBaseUrl, aiModel, aiKey }
 * @param payload  见 server.mjs 的 buildToolSiteInput()
 * @param target   { host, title }，仅用于 AI 总账，不进入提示词
 * @return { ok, kind, confidence, scopeOk, scopeWhy, reason, aiPaths } 或 { ok:false, error }
 */
export async function classifyToolSite(conf, payload, target) {
  if (!conf || !conf.aiKey) return { ok: false, error: '还没有填 API 密钥' };
  const host = String((target && target.host) || (payload && payload.domain) || '');
  const title = String((target && target.title) || '').slice(0, 80);
  const messages = [
    { role: 'system', content: TOOL_SITE_PROMPT },
    { role: 'user', content: JSON.stringify(payload || {}) },
  ];
  // target 须为对象（总账按 {app,cls,title,key,host,url,n} 归一），
  // 传入字符串会导致总账目标为空
  const called = await callModel(conf, messages, 200, 30000, 'tool-site',
    { target: { host, url: 'https://' + host, title: String(title || '').slice(0, 80) } });
  if (called.error) return { ok: false, error: called.error };
  const parsed = extractJson(called.text) || null;
  if (!parsed || !parsed.kind) {
    return { ok: false, error: '没看懂模型的回答：' + String(called.text || '').slice(0, 120) };
  }
  // 分类为二元：工具站或非工具站；历史三分类值读取时保持原样
  const kind = parsed.kind === '工具站' ? '工具站' : '非工具站';
  const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
  // AI 总账记录类别、把握与理由
  if(called.call && typeof called.call.done === 'function'){
    called.call.done({ cat: kind, c: confidence, by: 'tool-site',
                       r: String(parsed.reason || '').slice(0, 60) });
  }
  return {
    ok: true, kind, confidence,
    // 仅明确否定时否决，缺失该字段时按通过处理
    scopeOk: parsed.scopeOk !== false,
    scopeWhy: String(parsed.scopeWhy || '').slice(0, 60),
    reason: String(parsed.reason || '').slice(0, 60),
    aiPaths: Array.isArray(parsed.scopePaths) ? parsed.scopePaths : null,
  };
}

/**
 * 将模型建议的范围转换为可采纳范围：仅允许在记录中出现过的路径段上收放。
 *   · 非数组返回 null；
 *   · 包含 / 或空串时返回空数组（整站）；
 *   · 每项须等于有效段或其更短前缀；
 *   · 最多 3 项，均不合法时返回 null。
 * 返回值：null 表示不采纳，空数组表示整站，其余为前缀列表。
 */
export function normalizeAiScope(aiPaths, segs) {
  if (!Array.isArray(aiPaths)) return null;
  const seen = (segs || []).filter(x => x && x.seg && Number(x.n) >= 2).map(x => x.seg);
  const out = [];
  for (const raw of aiPaths.slice(0, 3)) {
    let p = String(raw || '').trim().toLowerCase();
    if (!p) continue;
    if (p === '/' ) return [];
    if (p[0] !== '/') p = '/' + p;
    p = p.replace(/\/+$/, '');
    if (!p || /[\s?#]/.test(p)) continue;
    const ok = seen.some(s => s === p || s.indexOf(p + '/') === 0);
    if (ok && !out.includes(p)) out.push(p);
  }
  return out.length ? out : null;
}
