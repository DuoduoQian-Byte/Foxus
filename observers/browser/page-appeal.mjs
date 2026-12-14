// ============================================================================
//  网页申诉的裁决（Browser Observer）
//
//  归属：结论决定被申诉页面后续是否放行，仅扩展读取，因此放在浏览器侧目录。
//  执行进程：本地服务（`shared/server.mjs` 加载），与 Desktop Observer 的
//  `window-judge.mjs` 同进程。
//
//  与桌面端申诉（`window-judge.mjs` 的 `correctWindow`）是两套实现，不得合并：
//  桌面申诉判定「程序类别 + 内容分数」，写入两层缓存；
//  网页申诉判定「这一页是否放行」，写入浏览器设置。
//  两者共用的只有申诉日限额、模型配置与 AI 裁决规则。
//
//  范围约束：键为扩展计算的页面键（`pageKey()`，当前地址剔除追踪参数后的哈希），
//  不是域名；有效期七天。若以域名为键，单篇内容申诉通过即等于整站（含全部子域）
//  放行，与用户意图不符。当前语义等同于遮罩「本次放行」的长期版本：仍只放行这一页，
//  持续七天。
//
//  数据流：
//    网页遮罩点「申诉」→ 扩展后台 POST /api/page-correct
//      → 本模块调用一次模型（可带截图）→ 采纳后写入 browser-settings.json 的
//        settings.pageVerdicts → 扩展对账拉回 → 判定时先查，命中直接放行
//      → 扩展同时自行写入 chrome.storage（见 background.js），
//        用户无需等待对账即可生效。
// ============================================================================

import { readSettings, readBrowserSettings, writeBrowserSettings }
  from '../../shared/settings.mjs';
import { callModel, extractJson, visionContent, modelCanSeeImages }
  from '../../shared/ai-client.mjs';
// 异常流水：申诉被驳回时界面只显示「没看懂模型的回答」，模型原话仅在此账中
// （见 shared/error-log.mjs）。带截图的记录不含图片本身。
import { recordError } from '../../shared/error-log.mjs';
// 申诉流水：成功、驳回、未走到裁决三种情况各记一条，含提示词全文与模型原话。
// 与异常流水分工不同：后者记录技术故障，前者记录申诉过程本身。
// 两端的申诉记入同一份账（见 shared/appeal-log.mjs）。
import { recordAppeal, appealResult, noteAppealVerdict } from '../../shared/appeal-log.mjs';
// 提示词正文的唯一来源是 DEFAULT_PROMPTS；/prompts 面板只读展示。
import { renderPrompt } from '../../shared/prompts.mjs';
// 名单的生效状态：白名单有 5 分钟冷静期，黑名单有 24 小时删除期。
// 申诉必须判断名单当前是否生效；仅检查数组中是否存在该域名会给出自相矛盾的答复
// （域名在白名单内却仍被判拦截）。
import { whiteActive, blackRemoveLeft, metaOf } from '../../shared/list-meta.mjs';
// 申诉额度耗尽的统一提示。
import { appealCapResult, appealCapState } from '../../shared/appeal-cap.mjs';

const TIMEOUT_MS = 60000;

/** 将毫秒数格式化为剩余时长文案。 */
function leftText(ms) {
  const s = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  if (s >= 3600) {
    const h = Math.floor(s / 3600), m = Math.ceil((s % 3600) / 60);
    return h + ' 小时' + (m ? ' ' + m + ' 分' : '');
  }
  if (s >= 60) {
    const m = Math.floor(s / 60), r = s % 60;
    return m + ' 分' + (r ? ' ' + r + ' 秒' : '');
  }
  return s + ' 秒';
}

/** 域名归一：小写、去协议、去路径、去端口、去 www.；与 content.js 的 feedSiteState 同一套规则。 */
export function normHost(h) {
  return String(h || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '')
    .replace(/:\d+$/, '').replace(/^www\./, '');
}

/** 申诉放行的截止时刻：申诉时刻起七天。 */
export function weekUntil(ts) {
  return (Number(ts) || Date.now()) + 7 * 86400000;
}

/**
 * 网页申诉提示词的构造。
 *
 * 裁决规则：AI 是裁决者，不是顺从用户结论的工具。用户只会主张「这一页不该拦」，
 * 因此裁决只有一件事：这一页是否放行。驳回时不修改任何数据。
 *
 * 生成此提示词时必须遵守的约束：
 *   · 不写入用户的专注目标。放行是长期结论，与当天目标无关；写入后同一份申诉
 *     会在不同目标下得出不同结果。
 *   · 证据按有序优先级排列：截图 > URL > 域名 > 理由 > 标题。
 *   · 要求 reason 不得描述用户态度（「用户说」「用户认为」），该文本直接显示在
 *     遮罩的驳回提示上，转述态度不构成理由。
 *
 * 导出用于单独查看拼装结果；它是纯函数，不读设置、不调模型。
 */
/**
 * 提示词原文的唯一来源（覆盖层已移除，面板只读）。
 * `{{...}}` 为占位符，运行时由 shared/prompts.mjs 填充。占位符名称不得删除：
 * 删除后模型看不到域名、标题、网址，判定结果不可用。
 */
export const DEFAULT_PROMPTS = {
  appealPage: `有人申诉网页拦截并请求放行。
输入：域名 {{host}}、标题 {{title}}、网址 {{url}}、理由 {{note}}、截图（可选）

判断原则：依据客观证据裁决，严禁因用户坚持而盲目放行。
证据优先级：1.截图/实际内容 2.URL路径/页面类型 3.域名性质 4.用户理由 5.标题。

⚠ **截图是第一优先，先看它。** 它在演示什么、你一眼能看出来 —— 那就够了，
别再去拿"这个站平时是干什么的"把它否掉。**"这个站通常是娱乐站"不是否决票**，
那正是用户申诉要反驳的东西。B站、知乎、小红书这类平台**既有娱乐也有学习**，
判的是**这一页 / 这张截图**是什么，不是平台的默认用途。

accept=true 条件（满足任一条即可）：
- 截图里明确是在**学习、查资料、看教程、看技术演示、写东西、做正事** ——
  哪怕它发生在一个内容平台上；
- 或无截图，但域名/URL明确属工具/文档/教育/企业站且理由一致。

accept=false 条件：
- 证据不足或截图模糊、空白、无关；
- 用户仅空洞宣称“这是正事”但无有效依据；
- 用户理由与域名性质不匹配；
- 缺乏新有效证据时，不可仅凭重复理由推翻旧结论。

影响警示（⚠ 别说重了，见下面那行）：accept=true 只是**七天内放行这一页**。
⚠ **既不跨页面、也不跨周** —— 只认当前这一页的地址（同一条内容换个入口点进来
算同一页，跟踪参数已经剔除），换一页照旧判；七天后自动失效。所以这个决定
**没有你想的那么重**，别因为"放行小红书太危险"就一律驳回。真正该驳回的是
"证据本身不足"，不是"这个站很有名"。

输出规范：仅输出合法 JSON 对象，严禁 Markdown 代码块标记或任何附加文字：
{"accept": false, "reason": "中文一句话裁决依据，不超过30字"}

reason 要求：
- 仅说明客观裁决依据。
- 严禁描述用户态度（禁止使用“用户说”、“用户认为”等表述）。`,
};

export function appealPrompt({ host, title, url, note }) {
  return renderPrompt('appealPage', DEFAULT_PROMPTS.appealPage, {
    host,
    title: title || '（没有）',
    url: url || '（没有）',
    note,
  });
}

/**
 * 对一次网页申诉作出裁决。
 *
 * @param host  域名（扩展取自 location.hostname；用于查询黑白名单与展示）
 * @param url   完整地址（提供给模型作上下文，并存入结论备查）
 * @param title 页面标题
 * @param note  用户填写的申诉理由（必填）
 * @param image 截图（data URL，选填）
 * @param key   页面键（扩展的 `pageKey()` 计算）。结论按此键存储与查询。
 *              本模块不自行计算：`stripTracking` / `shortHash` 仅在 content.js 中实现，
 *              服务端另抄一份必然与实际实现漂移。
 * @returns {{ok:true,accepted:boolean,why:string,hint?:string,verdict?:object}} 或 {error}
 */
export async function correctPage(args = {}) {
  // 留档通过包装层统一处理，不在内部各 return 处逐条插桩：逐条维护必然遗漏分支，
  // 而遗漏的往往是「驳回」「未受理」这类复盘时最需要的记录。
  // `trace` 为本趟上下文，由 inner 在关键处补上提示词与模型原话。
  const trace = {
    src: 'browser', t0: Date.now(),
    host: args.host, url: args.url, key: args.key,
    title: args.title, note: args.note,
    image: args.image ? 1 : 0,
    // 类别：网页申诉记为「分心内容 → 非分心内容」。
    oldCat: String(args.oldCat || 'distract'),
    wantCat: String(args.wantCat || 'ok'),
  };
  let r;
  try {
    r = await correctPageInner(args, trace);
  } catch (e) {
    recordAppeal({ ...trace, ts: trace.t0, result: 'error',
                   err: '抛异常：' + ((e && e.message) || e) });
    throw e;
  }
  const res = appealResult(r, trace);
  recordAppeal({ ...trace, ts: trace.t0,
    kind: trace.kind || (trace.image ? 'apx-img' : 'appeal'),
    result: res, why: r && r.why, err: r && r.error });
  // AI 总账：把这次裁决的结论补上（提示词那一半在 callModel 里已经落了）
  noteAppealVerdict(trace, r, res);
  return r;
}

async function correctPageInner({ host = '', url = '', title = '', note = '', image = '', key = '' } = {}, trace) {
  const s = readSettings();
  const bs = readBrowserSettings().settings;
  const h = normHost(host);
  if (!h) return { error: '没带上域名，申诉不知道说的是哪个站' };
  // 页面键缺失只可能来自旧版扩展（两边同批修改，正常情况下不会缺失）。
  // 此处必须报错，不得退回按域名放行。
  const pk = String(key || '').trim();
  if (!pk) {
    return { error: '这次申诉没带上页面标识 —— 去扩展页点一下刷新（重载扩展），再刷新网页重试' };
  }
  if (!String(note).trim()) return { error: '得写一句"为什么你觉得判错了" —— 这是申诉的依据' };
  if (String(note).trim().length > 200) return { error: '申诉理由最多 200 字，把话缩短一点' };

  // 域名在用户自填的黑名单中则不受理：该名单由用户明确写入，AI 裁定不得覆盖；
  // 放行需先在设置页删除该条目。
  // 区分「删除中」与「正常拦截」：前者用户已执行删除动作，再提示「先去删除」
  // 属于要求用户重复操作。
  const black = (bs.blacklist || []).map(normHost).filter(Boolean).find(
    d => h === d || h.endsWith('.' + d));
  // 已在白名单中的域名不会被拦截，走到此处说明状态不一致。
  // 白名单新条目有 5 分钟冷静期，未到点时页面仍在判定，不能回复「不会被拦」。
  const white = (bs.whitelist || []).map(normHost).filter(Boolean).find(
    d => h === d || h.endsWith('.' + d));
  const wAt = white
    ? Number((metaOf(h, bs.whitelist, bs.whitelistMeta) || {}).effectiveAt) || 0
    : 0;
  if (black) {
    const left = blackRemoveLeft(h, bs.blacklist, bs.blacklistMeta, Date.now());
    if (left > 0) {
      const wLeft = wAt - Date.now();
      const extra = white
        ? (wLeft > 0
          ? ' 它同时在白名单里，白名单还有 ' + leftText(wLeft) + ' 才生效。'
          : ' 它已经在白名单里，但黑名单删除完成前不会放行。')
        : '';
      return { error: '「' + black + '」已经标记删除，还有 ' + leftText(left)
        + ' 才会真正移出黑名单；这段时间它仍然拦截。' + extra
        + ' 想撤销删除，去设置页「黑白名单」点「恢复」。' };
    }
    return { error: '「' + black + '」在浏览器的黑名单里 —— 那是你自己点名要拦的。'
      + '想放行先去设置页把黑名单里那条删掉，再回来申诉。' };
  }
  if (white) {
    if (whiteActive(h, bs.whitelist, bs.whitelistMeta, Date.now())) {
      return { error: '「' + white + '」本来就在白名单里，不会被拦 —— 不用申诉。' };
    }
    return { error: '「' + white + '」刚加入白名单，还有 ' + leftText(wAt - Date.now())
      + ' 才生效；到点会自动放行，不用申诉。' };
  }

  // 申诉日限额与桌面端共用（两档相加）。
  // 必须用 Number() 直接判断，不能写 `|| 10`：否则「填 0 = 当天禁止申诉」会被当作默认值。
  const { used, cap, exhausted } = appealCapState();
  if (exhausted) return appealCapResult(used, cap);

  const hasImage = !!String(image).trim();
  if (hasImage && !/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(image)) {
    return { error: '无法读取该图片，请重新选择png/jpg格式文件' };
  }
  // 有截图时使用读图模型，且先确认其支持图像输入：纯文本模型收到图片不报错，
  // 只回复「我无法查看这张图片」，导致申诉恒被驳回。
  // （判定依据见 ai-client 的 modelCanSeeImages。）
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

  const ask = appealPrompt({ host: h, title, url, note });
  const head = '这个网页被判成"分心"拦住了：' + h + '　' + (title || '（没有标题）');
  const msgs = hasImage
    ? [{ role: 'system', content: ask },
       { role: 'user', content: visionContent(head + '\n\n（下面这张就是提出申诉的人给的截图）', image) }]
    : [{ role: 'system', content: ask },
       { role: 'user', content: head + '\n\n（这次没给截图）' }];

  // 留档：本趟实际发出的消息（截图替换为一行占位，见 appeal-log.mjs）。
  trace.msgs = msgs;
  trace.kind = hasImage ? 'apx-img' : 'appeal';
  trace.model = conf.aiModel;

  // 记账：带截图记 `apx-img`（占用读图日限额），不带记 `appeal`。
  // 与桌面端申诉同一本账，申诉日限额读取两档之和。
  const called = await callModel(conf, msgs, 500, TIMEOUT_MS, hasImage ? 'apx-img' : 'appeal',
    // AI 总账要的"这一次判的是谁"：网页申诉给域名 + 地址 + 页面键
    { target: { host: h, url, key: pk, title, src: 'browser' } });
  trace.called = called;
  if (called.error) return { error: called.error };

  const parsed = extractJson(called.text) || extractJson(called.thinking);
  if (!parsed) {
    recordError(hasImage ? 'apx-img' : 'appeal', 'parse', msgs, called, {
      model: conf.aiModel,
      err: '没看懂模型的回答：' + String(called.text).slice(0, 200),
      note: h + '　' + (title || ''),
    });
    return { error: '没看懂模型的回答：' + String(called.text).slice(0, 200) };
  }
  const why = String(parsed.reason || '').slice(0, 120);

  // 必须以 `=== true` 采纳。若改为「仅 `=== false` 驳回」，模型返回字符串 "false"、
  // 0 或遗漏该字段时都会被当作采纳，后果是该页七天内放行。
  // 此处兜底方向为保守：无法识别即不采纳。与「判不准一律放行」不矛盾——那条针对
  // 误拦，本处针对误放，方向相反。
  if (parsed.accept !== true) {
    return { ok: true, accepted: false, why,
      hint: hasImage ? '' : '这次没传截图。补一张当时的页面截图再试一次，AI 有证据才好改判。' };
  }

  // 采纳后写入页面级结论，有效期七天。
  // 键为 `pk`（扩展计算的 pageKey），不是域名。
  // 不修改 siteKinds：那是站点类别，属于另一层数据；混入同一份数据后无法区分来源。
  const now = Date.now();
  const verdict = { allow: true, by: 'user', at: now, until: weekUntil(now),
                    key: pk, host: h, reason: why,
                    url: String(url || '').slice(0, 300),
                    note: String(note).slice(0, 200) };
  // 只保留当前仍然生效的条目：过期条目与没有 `until` 的历史域名级记录一并删除。
  // 判定逻辑本就不识别这些条目，但不应长期留在磁盘上，也不应随对账在两端来回传输。
  const map = {};
  for (const [k, v] of Object.entries(bs.pageVerdicts || {})) {
    if (v && v.allow && v.until > now) map[k] = v;
  }
  map[pk] = verdict;
  writeBrowserSettings({ pageVerdicts: map });
  return { ok: true, accepted: true, why, verdict: { ...verdict } };
}
