// ============================================================================
//  站点性质申诉裁决
//
//  修改对象为 siteKinds 中域名的默认用途，属于 Browser Observer 的数据；
//  运行进程与 page-appeal.mjs 相同，由本地服务启动。
//
//  与网页申诉不同：
//    · 网页申诉修改单页的七天放行状态；
//    · 本模块修改域名类别（work、life、trade、entertain 或 mixed），长期有效，
//      影响该域名所有页面的拦放路由。
//  两者共用申诉日限额、模型配置与 AI 裁决规则。
//
//  数据流：缓存管理 › 站点属性 › 申诉 → POST /api/site-correct
//    → 请求模型（可选截图）→ 采纳后写入 browser-settings.json 的 siteKinds[host]（by 为 user）
//    → 扩展下一轮同步时拉取。
// ============================================================================

import { readSettings, readBrowserSettings, writeBrowserSettings }
  from '../../shared/settings.mjs';
import { callModel, extractJson, visionContent, modelCanSeeImages }
  from '../../shared/ai-client.mjs';
import { recordError } from '../../shared/error-log.mjs';
import { recordAppeal, appealResult, noteAppealVerdict } from '../../shared/appeal-log.mjs';
import { renderPrompt } from '../../shared/prompts.mjs';
import { normHost } from './page-appeal.mjs';
import { appealCapResult, appealCapState } from '../../shared/appeal-cap.mjs';

const TIMEOUT_MS = 60000;

/** 可申诉的站点类别，unknown 不可作为目标。 */
export const SITE_KINDS = new Set(['work', 'life', 'trade', 'mixed', 'entertain']);

const KIND_ZH = {
  work: '办公 / 学习', life: '生活 / 政务 / 金融', trade: '交易',
  mixed: '混合', entertain: '娱乐 / 消遣', unknown: '未判定',
};

export const DEFAULT_PROMPTS = {
  appealSite: `有人申诉网站性质判定，要求改变这个域名默认打开时的用途分类。

输入：域名 {{siteHost}}、当前性质 {{kindNow}}（分类依据：{{reasonNow}}）、申诉要求改成 {{kindWant}}、理由 {{note}}、截图（可选）

判断原则：依据客观证据裁决，严禁因用户坚持而盲目放行。用户申诉的是**站点本身的默认用途**，不是某一页的具体内容。

accept=true 条件（满足任一条即可）：
- 截图或已知事实明确显示该站默认入口的主要用途符合 {{kindWant}}；
- 用户理由与站点实际形态一致，且没有与 {{kindWant}} 冲突的明显证据。

accept=false 条件：
- 证据不足或截图与本申诉无关；
- 用户仅空洞宣称分类有误，没有有效依据；
- 该站同时存在两种以上主路径，更接近 mixed 而不是 {{kindWant}}；
- 缺乏新有效证据时，不可仅凭重复理由推翻旧结论。

⚠ 这是**长期结论**：采纳后该域名所有页面都按 {{kindWant}} 参与拦放路由。判不准就驳回。

输出规范：仅输出合法 JSON 对象，严禁 Markdown 代码块标记或任何附加文字：
{"accept": false, "kind": "work|life|trade|mixed|entertain", "confidence": 0.0, "reason": "中文一句话裁决依据，不超过30字"}

reason 要求：
- 仅说明客观裁决依据。
- 严禁描述用户态度（禁止使用“用户说”、“用户认为”等表述）。`,
};

function appealPrompt(vars) {
  return renderPrompt('appealSite', DEFAULT_PROMPTS.appealSite, vars);
}

/**
 * 裁决站点性质申诉。
 *
 * @param host 域名（来自缓存管理页的 host）
 * @param kind 用户要求修改的类别，须为 SITE_KINDS 之一
 * @param note 申诉理由，必填，最多 200 字
 * @param image 截图 data URL，选填
 * @returns {{ok:true,accepted:boolean,why:string,hint?:string,entry?:object}} 或 {error}
 */
export async function correctSite(args = {}) {
  const trace = {
    src: 'browser', t0: Date.now(),
    host: args.host, note: args.note, image: args.image ? 1 : 0,
    kind: args.kind,
  };
  let r;
  try {
    r = await correctSiteInner(args, trace);
  } catch (e) {
    recordAppeal({ ...trace, ts: trace.t0, result: 'error',
                   err: '抛异常：' + ((e && e.message) || e) });
    throw e;
  }
  const res = appealResult(r, trace);
  recordAppeal({ ...trace, ts: trace.t0,
    kind: trace.kind || (trace.image ? 'apx-img' : 'appeal'),
    result: res, why: r && r.why, err: r && r.error });
  noteAppealVerdict(trace, r, res);
  return r;
}

async function correctSiteInner({ host = '', kind = '', note = '', image = '' } = {}, trace) {
  const s = readSettings();
  const bs = readBrowserSettings().settings;
  const h = normHost(host);
  if (!h) return { error: '没带上域名，申诉不知道说的是哪个站' };

  const want = String(kind || '').trim().toLowerCase();
  if (!SITE_KINDS.has(want)) return { error: '请选择更正后的站点性质。' };
  if (!String(note).trim()) return { error: '请填写申诉理由。' };
  if (String(note).trim().length > 200) return { error: '申诉理由不超过 200 字。' };

  const kinds = bs.siteKinds || {};
  // host 可能包含 www.，缓存键可能已去除；两种均可匹配，写回时使用原键
  const key = Object.keys(kinds).find(k => k === String(host)) ||
              Object.keys(kinds).find(k => normHost(k) === h);
  if (!key) return { error: '这个域名不在站点性质缓存里了 —— 刷新页面后重试。' };
  const cur = kinds[key] || {};
  // 记录裁决前后的类别，供判定详情与申诉记录显示
  trace.oldCat = String(cur.kind || '');
  trace.wantCat = want;
  if (String(cur.kind || '') === want && cur.by === 'user') {
    return { error: '这个域名已经是「' + (KIND_ZH[want] || want) + '」了，不用申诉。' };
  }

  // 申诉日限额与桌面及网页申诉共用
  const { used, cap, exhausted } = appealCapState();
  if (exhausted) return appealCapResult(used, cap);

  const hasImage = !!String(image).trim();
  if (hasImage && !/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(image)) {
    return { error: '无法读取该图片，请重新选择png/jpg格式文件' };
  }
  if (hasImage && !(s.mlBaseUrl && s.mlModel)) {
    return { error: '已附带截图，但尚未配置「读图模型」。请在设置中配置支持图像的模型，或移除截图后提交。' };
  }
  const conf = hasImage
    ? { aiBaseUrl: s.mlBaseUrl, aiModel: s.mlModel, aiKey: s.mlKey || s.winKey || s.aiKey }
    : { aiBaseUrl: s.winBaseUrl || s.aiBaseUrl,
        aiModel: s.winModel || s.aiModel,
        aiKey: s.winKey || s.aiKey };
  if (!conf.aiKey) return { error: '还没有填 API 密钥' };
  if (hasImage) {
    const sees = await modelCanSeeImages(conf);
    if (sees === false) {
      return { error: '当前「读图模型」（' + conf.aiModel + '）不支持图像输入。'
        + '请更换支持图像的模型，或移除截图后重新提交。' };
    }
  }

  const ask = appealPrompt({
    siteHost: h,
    kindNow: KIND_ZH[cur.kind] || cur.kind || '未判定',
    reasonNow: cur.reason || '（没写）',
    kindWant: KIND_ZH[want],
    note,
  });
  const head = '站点性质申诉：' + h + '　当前「' + (KIND_ZH[cur.kind] || cur.kind || '未判定')
    + '」，希望改成「' + KIND_ZH[want] + '」';
  const msgs = hasImage
    ? [{ role: 'system', content: ask },
       { role: 'user', content: visionContent(head + '\n\n（下面这张就是提出申诉的人给的截图）', image) }]
    : [{ role: 'system', content: ask },
       { role: 'user', content: head + '\n\n（这次没给截图）' }];

  trace.msgs = msgs;
  trace.key = key;
  trace.kind = hasImage ? 'apx-img' : 'appeal';
  trace.model = conf.aiModel;

  const called = await callModel(conf, msgs, 500, TIMEOUT_MS, hasImage ? 'apx-img' : 'appeal',
    { target: { host: h, title: '站点性质申诉', src: 'browser' } });
  trace.called = called;
  if (called.error) return { error: called.error };

  const parsed = extractJson(called.text) || extractJson(called.thinking);
  if (!parsed) {
    recordError(hasImage ? 'apx-img' : 'appeal', 'parse', msgs, called, {
      model: conf.aiModel,
      err: '没看懂模型的回答：' + String(called.text).slice(0, 200),
      note: h,
    });
    return { error: '没看懂模型的回答：' + String(called.text).slice(0, 200) };
  }
  const why = String(parsed.reason || '').slice(0, 120);
  const confScore = Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null;

  // 仅当 accept 为 true 且模型类别与申诉类别一致时采纳
  const got = String(parsed.kind || '').toLowerCase();
  if (parsed.accept !== true || (got && got !== want)) {
    return { ok: true, accepted: false, why, verdict: { cat: want, c: confScore },
      hint: hasImage ? '' : '补充截图后重试更利于裁决。' };
  }

  const now = Date.now();
  const entry = {
    kind: want,
    scope: 'site',              // 采纳后按整站生效
    by: 'user',
    at: now,
    reason: why || '用户申诉采纳',
    confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null,
    feed: want === 'mixed' ? cur.feed === true : false,
  };
  writeBrowserSettings({ siteKinds: { ...kinds, [key]: entry } });
  return { ok: true, accepted: true, why, verdict: { cat: want, c: confScore }, entry: { ...entry } };
}
