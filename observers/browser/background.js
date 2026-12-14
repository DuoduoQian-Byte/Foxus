/**
 * Browser Observer · 后台
 *
 * 跑在扩展自己的环境里，不在网页里。三件事：
 *
 * ① 代发 AI 请求：转发给本地服务的 worker 代理（127.0.0.1:8091，见
 *    `shared/browser-ai-proxy.mjs`）。网页里的代码受网页的安全规则管，请求
 *    发不到别的服务器；后台不受这条规则管。扩展本身不持有密钥。
 *
 * ② 转发上报：内容脚本的判定行、网页访问段都由这里送到本地服务
 *    （页内直接 fetch 本地服务会被 CORS 拦下）。
 *
 * ③ 内容脚本注入不到的标签页（PDF、chrome:// 等）由后台补记：
 *    PDF 按本地文件规则写一行判定，其余只记访问段。
 *
 * 密钥不经过扩展：它只在服务那份设置里，由代理读取、转发时使用。
 */

// 站点类别表（第 1 步）：和 content.js 共用同一份源码。
// 后台是经典 service worker（manifest 里没写 "type": "module"），所以用 importScripts。
importScripts('domain.js', 'site-kind.js', 'list-meta.js');

/* ==================================================================
 * 设置读取
 * ================================================================== */

/* ==================================================================
 * 娱乐站名单
 *
 * 用途只有一个：「娱乐站的无主题首页 / 列表页」这类页面不看内容、只看行为
 * （累计滑动满 5 秒即拦，见 content.js 第 6b 条）。要执行它，得先知道
 * "这个站算不算娱乐站"。
 *
 * 为什么需要名单、而不是靠算法猜：每个网站的首页都是 `/`，拿地址形态和页面结构
 * 去推断必然误伤 —— 你在 GitHub 首页滚十秒是为了找仓库，在公司文档首页滚十秒
 * 是为了找接口，那都不该拦。
 *
 * 内置域名清单已删除：人工清单无法覆盖新站，且会把"这个站算不算娱乐站"的判断
 *   从 AI 手中拿走。名单只有两个来源：
 *     ① 用户修改的（主界面「规则配置 › 站点名单」）
 *     ② AI 判定的（见 classifySite，判完存下来，同一个站不再问第二次）
 *   代价：老用户首次访问哔站/微博这类站时会各问一次 AI；该结论长期有效。
 *   旧存储键由 dropLegacyStorageKeys 清理。
 *
 * 存储位置：chrome.storage.local，长期保留、不自动过期（到期规则见 siteTtlDays）——
 * "这个站属于哪一类"是年级别的属性，没必要反复判；万一判错，
 * 在主界面的「规则配置 › 站点名单」里改掉即可（所以必须让它可见可改，否则误判会一直生效）。
 * ================================================================== */

/**
 * 旧存储键清理（幂等）：`feedSites` 已并入 `siteKinds`；面板两个默认状态已并入 `panelUiPrefs`；
 * `aiKey` 不再使用（模型调用走本地服务代理）。
 */
function dropLegacyStorageKeys() {
  try {
    chrome.storage.local.remove(['feedSites', 'panelCollapsedByDefault', 'diagExpandedByDefault', 'aiKey']);
  } catch { /* 读不到就算了 */ }
}
dropLegacyStorageKeys();

const AI_DEFAULTS = {
  aiBaseUrl: 'https://api.deepseek.com',
  // 用轻量档。deepseek-chat 已经在 2026 年 7 月底退役了，填它会报模型不存在。
  aiModel: 'deepseek-flash',
  focusGoal: '',
  // 用户自己划的边界（做与不做），进页判定提示词；
  // 和 focusGoal 一样，权威在主界面，这里只是同步过来的运行副本。
  userContext: '',
  // 站点类别表：域名 → { kind, scope, paths, by, at, reason }。
  // 六类见 site-kind.js；唯一权威就是这一份。
  siteKinds: {},
  // 工具站名单：域名 → { paths, by, reason, at, declined }。
  // **paths 空数组 = 整站免判**；非空 = 只免判这些路径前缀。
  // 命中的页面不抓正文、不调 AI（b149 接入 rulesBeforeContent）。形状见 shared/settings.mjs。
  toolSites: {},
  toolSiteProposals: {},
  toolSiteSampling: true,
  siteSampleTrigger: 11,
  siteSampleEvery: 5,
  // 浏览器侧三条日限额与站点性质 TTL。
  // `readSettings()` 用的是 `chrome.storage.local.get(AI_DEFAULTS, ...)` ——
  //   **只有这个对象里列出的键才会被读出来**。这三条限额和对账下发的 `siteTtlDays`
  //   这三条限额与对账下发的 `siteTtlDays` 必须列在这里，否则 `capBlocked()` 拿到的
  //   永远是 undefined（NaN → 不限额），用户把上限改成 3 也不生效。
  //   默认值与 `shared/settings.mjs` 的浏览器侧一致。
  pageDailyCap: 200,
  siteKindDailyCap: 20,
  siteDailyCap: 10,
  siteTtlDays: 90,
  // 站点性质 3 个月、页面结论 1 天，均由服务端固定下发，扩展不推回。
};

function readSettings() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(AI_DEFAULTS, (v) => resolve({ ...AI_DEFAULTS, ...(v || {}) }));
    } catch {
      resolve({ ...AI_DEFAULTS });
    }
  });
}

/* ==================================================================
 * 判断结果的缓存
 *
 * 存 session 而不是 local：同一条内容不重复判、不重复花钱，
 * 但关掉浏览器就清空 —— 因为同一条内容在换了目标之后，结论可能不一样。
 * ================================================================== */

const CACHE_PREFIX = 'ai:';

function shortHash(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

function cacheGet(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.session.get(CACHE_PREFIX + key, (v) => {
        resolve(v && v[CACHE_PREFIX + key] ? v[CACHE_PREFIX + key] : null);
      });
    } catch {
      resolve(null);
    }
  });
}

function cacheSet(key, value) {
  try {
    chrome.storage.session.set({ [CACHE_PREFIX + key]: value });
  } catch {
    /* 存不进去只是下次重判，不影响正确性 */
  }
}

/* ── 最近判定：跨标签页的 10 秒复用────────────────────────
 *
 * 起因：每个标签页各持一份"上次判定时刻 + 指纹"，于是同一页开两个标签、
 * 或者页面自己的行为数据变一点，两个标签会各判一次 —— 实测同一 host+path
 * 在 10 秒内的重复判定约占 26%，全是白花的钱。
 *
 * 这里在**后台**记一份短窗口（10 秒）：同一「内容指纹 + 判定方式 + 目标 + 背景」
 * 刚判过就直接把那份结论还给页面，不再调模型。
 *   · **不带 behaviorKey**：行为只影响提示词里那几行，不值得为它重判一次；
 *   · **不带提示词原文**：用户明确"改提示词不作废旧结论"；
 *   · 只存**成功**的结论；错误不进这份账（下次照常重试）。
 * 存内存即可：service worker 被回收最多丢这 10 秒的复用机会。
 */
const RECENT_JUDGE_MS = 10000;
const RECENT_MAX = 200;
const recentJudge = new Map();          // key → { at, result }

function recentGetJudge(key) {
  const hit = recentJudge.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RECENT_JUDGE_MS) { recentJudge.delete(key); return null; }
  return hit.result;
}

function recentSetJudge(key, result) {
  recentJudge.set(key, { at: Date.now(), result });
  if (recentJudge.size <= RECENT_MAX) return;
  const cut = Date.now() - RECENT_JUDGE_MS * 6;
  for (const [k, v] of recentJudge) if (v.at < cut) recentJudge.delete(k);
  while (recentJudge.size > RECENT_MAX) recentJudge.delete(recentJudge.keys().next().value);
}

/* ==================================================================
 * 提示词
 *
 * 两件事决定这个判断准不准：给足信息、以及明确要求"判不准就说判不准"。
 * 后者更重要 —— 这个产品的误拦代价远大于漏拦，所以要主动给模型一个
 * 体面的退路（低置信度），而不是逼它在信息不足时也硬给一个结论。
 * ================================================================== */

// 提示词约束：
//   · 【命中尺度与优先级】须写明"命中的宽严尺度""目标与标准谁优先""防误杀例外"。
//     **"说得出是哪一条"即算命中**，不是"完全符合该条"：缺少这一句时，
//     无硬关键词的消遣内容（鸡汤 / 音乐歌单 / 明星动态）会系统性落进 none 并被放行。
//   · search 要求**结合 content.site** 判定（同一个词在视频站与学术库含义不同）。
//   · 正文须与用户提供的原文逐字一致，仅可调整排版；修改前先确认原文。
// hit 机制已移除：模型看到标准清单会先套标准。提示词只保留"内容本质 + 用户边界"，
//   输出只有分数与理由。
const SYSTEM_PROMPT = `## 任务
判断当前网页是否会让用户偏离目标，只输出一个 JSON 对象。不要 Markdown 代码块，不要任何解释文字。

##用户背景：
-用户近期目标为：
{{focusGoal}}
-用户希望自己的专注状态为：
{{userContext}}

## 输入说明
 content: {page_type, page_mode, site, title, author, description, main_text, identifier, missing}
  intent:  {purposeful, keyword}
  behavior:{dwell_time, scroll_time, scroll_events, opened, searched, edited, is_visible, is_playing}

其中内容页以 main_text / description 为主要依据，title 只作辅助，missing表示该字段未取到

## 输出
{"distraction_score":0.0,"confidence":0.0,"reason":"中文描述"}
示例：{"distraction_score":0.05,"confidence":0.95,"reason":"阅读MDN数组方法技术文档"}
三个字段都必须出现


## 输出字段
1. distraction_score
- 0.75 ~ 1.00：明确是娱乐/无目的消遣与信息流刷取
- 0.60 ~ 0.74：主要目的是娱乐，可能混杂看似正式的信息，但与学习工作关系不强
- 0.31 ~ 0.59：不确定/娱乐和工作均有很大可能
- 0.00 ~ 0.30：明确是工作/学习/教程/工具/精准搜索参考

2. confidence
0~0.59：信息不足，此结论不确定
0.6~0.79：此结论通常成立
0.8~1：这个结论很少会被推翻

3. reason：中文，不超过 30 个字符，须较准确地体现用户当前消费的具体内容，不要照抄窗口标题
正确示范：
"阅读美国政府时政新闻"
"阅读减肥/穿搭休闲资讯"
"操作原神游戏内界面"
错误示范：
"新闻阅读"
"娱乐内容消费"

##给分原则
命中用户「不看」清单时distraction_score ≥ 0.8；命中「要看」时≤0.35；两边都不命中，按内容本质判定。这条优先于所有其他规则
用户专注时需要消费的内容通常指向性与知识性明确，标题和语言正式/包含明显的学术/技术知识/工具类倾向；要判断用户目的，而不是单凭借页面上有的个别词汇去套用分心常见场景

##behavior
- behavior：仅辅助。短停留不判分心；长滚动可作无目的浏览佐证；禁止编造。

## 搜索页只按用户实际输入的关键词判, 娱乐、休闲、兴趣、八卦、购物、追星、宠物、旅游、美食等的检索distraction_score给 0.75–0.85；
工作 / 学习 / 工具 /  技术检索distraction_score给 0.15–0.35；关键词看不出用途时distraction_score给 0.31–0.59 且 confidence < 0.6
##列表页 / 首页只按主题与搜索词判，不逐条看卡片；卡片上的零散文字不作为分心依据。
##网页类别和搜索词或者网页文字都不能完全单独决定用户行为，要结合二者。比如在淘宝网页搜索双十一可能是分心，但在素材库搜索双十一就是在做设计

## 兜底规则
当有效信息严重不足以判定时，可适当参考站点性质调整distraction_score ，confidence 要低于 0.6，并在 reason 中说明信息不足

confidence 与分数联动,把握低于 0.6 时，不要把分数给到两端（≥0.8 或 ≤0.15）。`;

/**
 * 输入直接给 JSON —— 字段边界清晰，比拼接的中文文本更好读。
 *
 * `focus` **不进 JSON**：专注目标与辅助背景走提示词中的 `{{focusGoal}}` /
 *   `{{userContext}}` 占位符（见 pagePrompt）。同一事实送两遍会让模型把"目标"
 *   当成第二个判据硬套。
 */
function buildUserMessage(p) {
  return JSON.stringify({
    content: p.content || {},
    intent: p.intent || {},
    behavior: p.behavior || {},
  });
}

/**
 * 填页判定提示词里的变量。
 *
 * 扩展里不能 import `shared/prompts.mjs`，这里照它的 `fillPlaceholders` 抄一份
 *   最小实现 —— **规则必须一致**：一整行只有一个占位符、而值为空时整行删掉。
 *   `{{userContext}}` 在提示词里独占一行，空的时候才不会留下一句孤零零的小标题。
 */
function fillPrompt(text, vars) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const only = line.match(/^\{\{(\w+)\}\}$/);
    if (only) {
      const v = vars[only[1]];
      if (v == null || v === '') continue;
      out.push(String(v));
      continue;
    }
    out.push(line.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k]))));
  }
  return out.join('\n');
}

/**
 * 这一趟实际要发出去的页判定提示词。
 * 专注目标没填时给一句兜底（和桌面端、Day 那边同一个默认值），否则那一行会只剩
 * 「- 用户近期专注目标：」—— 模型会以为"目标是空的"。
 */
function pagePrompt(s, goal, context) {
  return fillPrompt(SYSTEM_PROMPT, {
    focusGoal: goal || '专注工作与学习，处理必要事务，获取有价值的信息',
    userContext: context || '允许:官方渠道发布的国际政治新闻、实用工具教程及必要信息检索;禁止:短视频、娱乐八卦、心灵鸡汤、网络争论、猎奇内容、社会新闻及无目的浏览',
  });
}

/* ==================================================================
 * 用量统计
 *
 * 只记次数和 token 数。**不记内容、不记网址** ——
 * 统计这件事本身不该变成一个新的隐私问题。
 * 按天分桶，只留最近 30 天，不让这个键无限长大。
 * ================================================================== */

const USAGE_KEY = 'usage';
const USAGE_KEEP_DAYS = 30;
// 报给本地服务时用的档名。服务那张用量表按档分账，这一档是"浏览器页面判定"。
const USAGE_KIND = 'page';

function todayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function recordUsage({ ok, promptTokens = 0, completionTokens = 0, cacheHitTokens = 0, kind = '' }) {
  try {
    chrome.storage.local.get({ [USAGE_KEY]: {} }, (v) => {
      const all = v[USAGE_KEY] || {};
      const key = todayKey();
      const day = all[key] || { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 };
      if (ok) day.calls += 1;
      else day.failed += 1;
      day.promptTokens += promptTokens;
      day.completionTokens += completionTokens;
      // 缓存命中须计数：缺这一项时服务端只能按"全部未命中"估算费用，
      // 而供应商按命中价收费，网页档费用会被高估。
      day.cacheHitTokens = (day.cacheHitTokens || 0) + (Number(cacheHitTokens) || 0);
      // 按档记次数：日限额要在扩展本地即时判断，不能等服务端。
      // 分档也开始记 token —— 服务端要把「站点性质」从网页判定里拆出来，
      // 只靠顶层合计拆不了（顶层仍是全部档相加，页面那一档按差额扣除）。
      if (kind) {
        day.kinds = day.kinds || {};
        const k = day.kinds[kind]
          || (day.kinds[kind] = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 });
        if (ok) k.calls += 1; else k.failed += 1;
        // 老数据里的分档只有 calls/failed，先补零再累加，别加出 NaN。
        k.promptTokens = (Number(k.promptTokens) || 0) + promptTokens;
        k.completionTokens = (Number(k.completionTokens) || 0) + completionTokens;
        k.cacheHitTokens = (Number(k.cacheHitTokens) || 0) + (Number(cacheHitTokens) || 0);
      }
      all[key] = day;

      const days = Object.keys(all).sort();
      while (days.length > USAGE_KEEP_DAYS) delete all[days.shift()];
      chrome.storage.local.set({ [USAGE_KEY]: all }, () => queueUsageSync(kind === 'site-kind'));
    });
  } catch {
    /* 记不上不影响判断本身 */
  }
}

/* ==================================================================
 * 把账报给本地服务（**服务那一份才是权威**）
 *
 * 为什么非这样不可：本地的账存在 chrome.storage.local 里，而那是**按扩展 ID 存的** ——
 * 换一次目录（浏览器就换一个 ID）、重装一次、清一次浏览器数据，账就没了。
 * 搬家时真丢过一次（b60 那一批调用记录全没了）。
 * 用户当时的原话：「不管 AI API 怎么变，这个记录表一定是要有的，找个稳妥的地方存起来。」
 *
 * 一次往返干两件事：把本地的报上去，服务合并后把**全量**回给我们 ——
 * 所以只要跑一次这里，重装之后历史就回来了。服务没开就算了，本地照常记，下次再报。
 *
 * 别每记一笔就发一次（一次判定可能连着记好几笔）：5 秒并成一次。
 * 合并规则和服务端一致：逐字段取**最大**（单调）。本地先清空过、或者服务先丢过，
 *   只要另一边还在就能合回来；代价是数字只能涨 —— 对账来说正是想要的。
 * ================================================================== */
let usageTimer = null;

/** 报一次账，并把服务那份合回来。服务没开就静默返回（返回的 Promise 保证会 resolve）。 */
function doSyncUsage() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ [USAGE_KEY]: {} }, async (v) => {
      try {
        await ensureRootBinding(true);
        // 绑定可能刚清空过本地账（换数据根）：必须清空之后再读，
        // 不能拿进来时读到的那一份，否则旧根的历史会被推到新根。
        const fresh = await localGet({ [USAGE_KEY]: {} });
        const mine = fresh[USAGE_KEY] || {};
        const back = await passFetch('/api/usage', passJson({ kind: USAGE_KIND, days: mine }));
        if (!back || back.offline || !back.days) return resolve();   // 服务没开：本地照常
        const merged = { ...mine };
        for (const [day, got] of Object.entries(back.days)) {
          const cur = merged[day] || { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 };
          const kinds = { ...(cur.kinds || {}) };
          // 服务端按档计数也要合并回来。只合顶层时，扩展重装或本地账丢失后
          // `kinds` 会一直为空，日限额从 0 重新计数，上限失效。
          const pk = kinds.page || (kinds.page = { calls: 0, failed: 0 });
          pk.calls = Math.max(pk.calls || 0, Number(got.calls) || 0);
          pk.failed = Math.max(pk.failed || 0, Number(got.failed) || 0);
          merged[day] = {
            calls: Math.max(cur.calls || 0, got.calls || 0),
            failed: Math.max(cur.failed || 0, got.failed || 0),
            promptTokens: Math.max(cur.promptTokens || 0, got.promptTokens || 0),
            completionTokens: Math.max(cur.completionTokens || 0, got.completionTokens || 0),
            cacheHitTokens: Math.max(cur.cacheHitTokens || 0, got.cacheHitTokens || 0),
            // 按档计数：服务端不存全部档，这里合上 page / site-kind。
            kinds,
          };
        }
        // 站点性质分两本拉：`site-kind-ext` 是扩展自己判的（带 token），
        // `site-kind-srv` 是服务端白名单审核那一路。分开存，报回去时只报扩展这一本 ——
        // 混进同一个键会被服务端 max 合并，再把服务端的数当成扩展的报回去。
        for (const [remoteKind, localKey] of [['site-kind-ext', 'site-kind'], ['site-kind-srv', 'site-kind-srv']]) {
          const kindBack = await passFetch('/api/usage', passJson({ kind: remoteKind, days: {} }));
          if (!kindBack || kindBack.offline || !kindBack.days) continue;
          for (const [day, got] of Object.entries(kindBack.days)) {
            const cur = merged[day] || { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 };
            const kinds = { ...(cur.kinds || {}) };
            const sk = kinds[localKey] || (kinds[localKey] = { calls: 0, failed: 0 });
            sk.calls = Math.max(sk.calls || 0, Number(got.calls) || 0);
            sk.failed = Math.max(sk.failed || 0, Number(got.failed) || 0);
            merged[day] = { ...cur, kinds };
          }
        }
        const days = Object.keys(merged).sort();
        while (days.length > USAGE_KEEP_DAYS) delete merged[days.shift()];
        chrome.storage.local.set({ [USAGE_KEY]: merged }, resolve);
      } catch {
        resolve();
      }
    });
  });
}

/** 记完一笔账调它：默认 5 秒并成一次，免得一次判定连着发好几趟。 */
function queueUsageSync(immediate = false) {
  // 站点性质：它和服务端白名单审核共用日限额，判定完要尽快让服务端看到。
  // 直接对一次账，并清掉待触发的 5 秒定时器 —— 否则同一笔账会报两趟。
  // 别的档照旧合并：网页判定的调用频率高，5 秒合并是为了减少本地往返。
  if (immediate) {
    if (usageTimer) { clearTimeout(usageTimer); usageTimer = null; }
    doSyncUsage();
    return;
  }
  if (usageTimer) return;
  usageTimer = setTimeout(() => { usageTimer = null; doSyncUsage(); }, 5000);
}

/* ==================================================================
 * 面板成绩单
 *
 * 搬到后台的原因：内容脚本按标签页各记一份，多标签互相覆盖，跨午夜会把昨天的数
 * 带进今天。后台是**唯一**调用模型的地方，这里记录的才是全局账。
 *
 * 三个数的来源分工（别混）：
 *   · calls  —— **不在这里记**，直接读 `usage[今天].calls`（`recordUsage` 写的，
 *               和「用量」页 Browser 那一行同源，必然对得上）；
 *   · hits   —— 内容脚本每命中一次“沿用旧结论”就报一次：24 小时结论库、
 *               后台 AI 结果缓存、同站采样复用、对话页限频/正文暂空沿用；
 *   · cached —— 上面这些里 AI 结果缓存的**细分**，供「复制诊断报告」用，
 *               面板主行只读 hits（统一口径）。
 * ================================================================== */
const TALLY_KEY = 'verdictTally';

function bumpTallyFields(fields, done) {
  try {
    const list = Array.isArray(fields) ? fields : [fields];
    chrome.storage.local.get({ [TALLY_KEY]: null }, (v) => {
      const day = todayKey();
      const old = v[TALLY_KEY] || {};
      // 跨天归零：昨天那一份不往今天带
      const cur = old.day === day ? { ...old } : { day, hits: 0, cached: 0 };
      for (const field of list) cur[field] = (Number(cur[field]) || 0) + 1;
      // 落盘后再回话：内容脚本收到回话会立刻读总账，先回会读到旧数。
      chrome.storage.local.set({ [TALLY_KEY]: cur }, () => {
        void chrome.runtime.lastError;
        if (done) done();
      });
    });
  } catch { if (done) done(); }
}

function bumpTally(field, done) {
  bumpTallyFields(field, done);
}

function readTally(cb) {
  chrome.storage.local.get({ [TALLY_KEY]: null, [USAGE_KEY]: {} }, (v) => {
    const day = todayKey();
    const t = v[TALLY_KEY] || {};
    const u = (v[USAGE_KEY] || {})[day] || {};
    const same = t.day === day;
    cb({
      day,
      calls: Number(u.calls) || 0,
      hits: same ? (Number(t.hits) || 0) : 0,
      cached: same ? (Number(t.cached) || 0) : 0,
    });
  });
}

/**
 * 今天某一档调了几次（扩展本地计数，见 `recordUsage` 的 `kinds`）。
 * 这是**花钱的调用次数**，不是页面数：缓存命中、本地规则都不占。
 */
function readKindCalls(kind) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ [USAGE_KEY]: {} }, (v) => {
        const day = ((v && v[USAGE_KEY]) || {})[todayKey()] || {};
        const kinds = (day && day.kinds) || {};
        // 站点性质从 `site` 改名为 `site-kind`。
        if (kind === 'site-kind') {
          const a = Number(((kinds['site-kind'] || {}).calls)) || 0;
          // 服务端白名单审核那一路单独存（见 doSyncUsage）：它也算站点性质调用。
          const c = Number(((kinds['site-kind-srv'] || {}).calls)) || 0;
          resolve(a + c);
          return;
        }
        const k = kinds[kind];
        // 按档计数可能缺失（升级前的本地数据）：退回当天总次数（含站点性质），
        // 宁可高估、不会低估。
        resolve(k ? (Number(k.calls) || 0)
          : (kind === 'page' ? (Number(day.calls) || 0) : 0));
      });
    } catch { resolve(0); }
  });
}

/**
 * 日限额检查（用户加，站点性质）：
 * 网页判定 / 站点性质判定各一条。
 *
 * 判据：今天这一档花的钱（`calls`）≥ 设置里的限额。**0 = 今天一次也不调**。
 * 超了就地返回 `{ error, capped }`，由内容脚本按"判不准一律放行"处理 ——
 * 绝不因为限额把页面拦下来。设置没下发（undefined）时**不限额**，避免刚装好
 * 扩展、服务还没对账的那一分钟把判定全停掉。
 *
 * 工具站复核那一档在**服务端**执行（`/api/tool-site-propose`，kind='tool-site'），
 *   那边读同一份 browser-settings，自己检查 `siteDailyCap`。
 * 并发不做锁：两个标签页同时进来可能都读到 N < cap，最多多花一两次。
 *   限额管的是"别意外烧钱"，不是硬配额。
 */
const CAP_FIELD = {
  page: { field: 'pageDailyCap', name: '网页判定' },
  'site-kind': { field: 'siteKindDailyCap', name: '站点性质判定' },
};
async function capBlocked(kind, s) {
  const c = CAP_FIELD[kind];
  if (!c) return null;
  const cap = Number(s[c.field]);
  if (!Number.isFinite(cap)) return null;
  // 站点性质的日限额是扩展与服务端**共用**的：白名单审核在服务端也调这一档。
  // 扩展本地那份 `site-kind-srv` 要等下一次对账才拿得到；判上限前先现拉一次，
  // 否则服务端刚用完额度，扩展这边还会再放一次，两边合计顶破上限。
  // 服务没开时 doSyncUsage 静默返回，沿用本地那份（此时服务端也不会产生新审核）。
  if (kind === 'site-kind') await doSyncUsage();
  const used = await readKindCalls(kind);
  if (used < cap) return null;
  return {
    error: `今日${c.name}已达限额（${used}/${cap} 次），本次不判、放行`,
    capped: kind,
  };
}

// 装好一次、浏览器起来一次，各拉一遍历史（重装之后账就是靠这两条回来的）
chrome.runtime.onInstalled.addListener(() => doSyncUsage());
chrome.runtime.onStartup.addListener(() => doSyncUsage());

/* ==================================================================
 * 调 AI
 * ================================================================== */

const TIMEOUT_MS = 20000;
// 模型调用走本地服务的 worker 代理：扩展不再持有密钥。
// 代理自己加密钥调供应商，判定逻辑仍全在扩展这边。
const PROXY_URL = 'http://127.0.0.1:8091/chat';

/** 从模型返回的文字里把 JSON 抠出来。有些接口不保证严格输出 JSON。 */
function extractJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  // 去掉可能包着的代码块标记
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 解析失败时的抢救：不管 JSON 结构完不完整，直接按字段名用正则抠。
 * 最常见的失败是 reason 里写了没转义的引号 —— 比如
 * 「这是一段"荒野求生"的视频」，中间那对引号会把 JSON 撑破。
 * 这种情况结构已经坏了，但字段本身还是好的，抠出来照样能用。
 */
/**
 * 从 message.content 里取出文字。
 * 它可能是字符串，也可能是数组（多模态那种 [{type:'text', text:'...'}] 的格式）。
 */
function pickText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || ''))
      .join('');
  }
  return '';
}

function salvage(text) {
  const s = String(text || '');
  const d = s.match(/"distraction_score"\s*:\s*([\d.]+)/i);
  if (!d) return null;
  const c = s.match(/"confidence"\s*:\s*([\d.]+)/i);
  const r = s.match(/"reason"\s*:\s*"([\s\S]*?)"\s*[,}]/i);
  return {
    distraction_score: Number(d[1]),
    confidence: c ? Number(c[1]) : 0,
    reason: r ? r[1] : '',
  };
}

/**
 * 行为摘要 —— 专门进缓存键用。
 *
 * 带上它的理由：AI 的理由里会引用行为数字，同一个键复用旧结论时，
 * 面板上的行为数据和 AI 理由里的数字才不会互相打架。
 *
 * **这里不放停留时长**（b43 移除）。它的档位单调递增 —— 每跨一档就是一个
 * 从未出现过的新键，永远命不中缓存。实测同一个视频页看五分钟，光停留一项就
 * 开出七个新键、花七次钱，而七次送出去的内容一个字没变（标题、标签、时长、
 * 清单完全相同），模型看到的始终是同一个视频。
 *
 * 为什么不放：停留时长只能回答"这个人投入了多少"，回答不了"这个内容是什么性质"，
 * 而拦不拦取决于后者。真正靠行为定夺的场景（无目的地刷）走 6b 条，那条不调 AI。
 * 何况首次判定发生在页面打开后 1–2 秒，那时停留、滚动全是 0，本就没参与判断。
 *
 * 剩下的三项都不会单调增长，支出有上限：
 *   滚动每 25 次一档 —— 内容页上滚到 25 次通常已经换了内容，指纹变了本就重判
 *   点开 0 / 1 / 2 条以上
 *   播放中 —— 只有两个取值，来回切换会命中已有缓存，上限两次
 */
/**
 * 缓存键里的"行为摘要"。
 *
 * 只保留两件事：
 *   · **点开过链接**（从"看这一屏"变成"进了另一处"）；
 *   · 是否正在播放媒体。
 *
 * 滚动次数、页内搜索、编辑过内容**都不进键**（两轮收紧）：
 *   · 滚动原来每 25 次一档，同一篇内容多滚几屏就换键、重新花一次钱（7 天里 836 次）；
 *   · 搜索/编辑在聊天页上等于"在输入框里打了字"——那一刻页面内容**还没变**，
 *     判一次也拿不到新信息；等回答真的渲染进页面时，内容指纹会变，自然会再判。
 *     16:12 在 DeepSeek 上连着判两次就是这么来的（内容完全相同、只有这两个标记变了）。
 *
 * 行为数据本身照旧**全部**送进提示词（见 content.js 的 behaviorSnapshot）——
 *   这里只决定"结论能不能复用"，不改变模型看到什么、也不改变什么时候重判
 *   （重判由内容指纹决定，跟这个函数无关）。
 */
function behaviorKey(b) {
  if (!b) return 'none';
  const n = (x) => Math.max(0, Number(x) || 0);
  return [n(b.opened) > 0 ? 1 : 0, b.is_playing ? 1 : 0].join(',');
}

/**
 * 判定缓存的两个键（收口，原先在 classify 里各拼各的）：
 *   · `full` —— 会话缓存（`chrome.storage.session`）用：内容指纹 + 判定方式 +
 *     专注目标 + 用户背景 + 行为摘要。行为摘要要带，否则复用结论时面板上的
 *     行为数据会与 AI 理由里的数字打架（见 behaviorKey）。
 *   · `wide` —— 跨标签页 10 秒复用用：同上但不带行为摘要。行为只影响提示词里
 *     那几行，不值得为它重判一次。
 * 提示词不进键：修改提示词不作废旧结论。
 * **空指纹返回空串**：空指纹会让所有页面共用一个键，等于乱复用。
 *   调用方拿到空串就跳过对应的缓存（不读也不写）。
 * 两段输出必须与既有拼接**逐字相同**，否则现有会话缓存全部失效。
 */
function judgeCacheKeys(payload, goal, context) {
  const fp = String((payload && payload.fingerprint) || '');
  if (!fp) return { full: '', wide: '' };
  const mode = (payload && payload.mode) || 'content';
  const base = [fp, mode, shortHash(goal), shortHash(context)];
  return {
    full: base.concat(behaviorKey(payload && payload.behavior)).join('|'),
    wide: base.join('|'),
  };
}

/** 原始输出存多少字。够看清模型写了什么就行 —— 它跑飞的时候可能吐几千字。 */
const RAW_LIMIT = 2000;

function clip(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + `\n……（太长，截掉了后面 ${t.length - n} 字）` : t;
}

/**
 * 往接口发一次请求，把模型的回答原文拿回来。
 *
 * 「判定」走这条路，所以抽成一份 —— 下面那套可选参数降级、
 * 超时、错误文案是这类接口的通病，复制两份迟早改漏一处。
 * 成功返回 { text, thinking, msg, finish }；失败返回 { error }，调用方原样转出去就行。
 */
/**
 * 上报一次失败给本地服务。
 *
 * 为什么扩展要自己报：页面判定在扩展里直接调模型，**不经过服务端的 callModel**，
 * 那张异常记录网撒不到这一档。这里只报失败、只报摘要与提示词，不报截图。
 * 带 `cid` —— 和 AI 总账那条记录对上号，异常记录里点一下就能看到完整往来。
 */
function reportExtensionError(stage, called, messages, cid, extra) {
  try {
    const e = extra || {};
    const body = {
      ts: Date.now(),
      kind: e.kind || 'page',
      stage: String(stage || 'http'),
      model: e.model || '',
      ms: (called && called.ms) || null,
      err: String((called && called.error) || e.err || ''),
      finish: String((called && called.finish) || ''),
      reply: String((called && called.text) || '').slice(0, 4000),
      thinking: String((called && called.thinking) || '').slice(0, 2000),
      messages: (messages || []).slice(0, 6).map(m => ({
        role: String((m && m.role) || ''),
        content: String((m && m.content) || '').slice(0, 4000),
      })),
      cid: String(cid || ''),
      page: e.page || null,
    };
    // 报账不影响判定：失败就当没发生；5 秒超时、失败重试一次（同 reportPageAiCall）。
    const post = (left) => passFetch('/api/errors/report', passJson(body), 5000).then((r) => {
      if (r && r.offline && left > 0) setTimeout(() => post(left - 1), 1200);
    }).catch(() => {});
    post(1);
  } catch { /* 报账绝不影响判定 */ }
}

async function callModel(s, messages, maxTokens = 2048, kind = 'page', page = null) {
  await ensureRootBinding(true);
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  const baseBody = {
    model: s.aiModel,
    messages,
    temperature: 0,
    // 给宽一点：截断的响应会变成半截 JSON，直接解析不了。
    // 带思考过程的模型，思考部分也吃这个预算 —— 1024 在那种模型上会不够，
    // 表现就是 content 是空的、finish_reason 是 length。上限调大不会让常规
    // 回答多花钱（模型答完就停），只是给它们留出余量。
    max_tokens: maxTokens,
    stream: false,
  };

  // 发往本地代理：代理用服务端配置的地址 / 模型 / 密钥转发，
  // timeoutMs 交给它协商（它最多等这么长 + 5 秒缓冲）。
  const doFetch = (bodyObj) =>
    fetch(PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: bodyObj, timeoutMs: TIMEOUT_MS }),
      signal: controller.signal,
    });

  // 两个"可选的优化参数"，各家接口的兼容程度不一样，所以按"最想用 → 最朴素"排好挨个试：
  //
  //   thinking: {type:'disabled'}  关掉思考过程。带思考的模型（reasoner 那类）会把
  //                                预算花在思考上，正式回答变成空的，我们只能收到一段
  //                                英文推理 —— 这个参数直接把思考关掉，最省事也最省钱。
  //   response_format: json_object 强制 JSON 输出，能挡掉"reason 里写了没转义的引号
  //                                把整个 JSON 撑破"这种最常见的失败。
  //
  // 接口不认某个参数时会回 400 并说明是哪个参数不认识 —— 那就换下一个变体再试。
  // 只在 400 时降级；其它错误（401 密钥不对、429 限流）要如实报回去，不能被重试掩盖。
  const variants = [
    { ...baseBody, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } },
    { ...baseBody, thinking: { type: 'disabled' } },
    { ...baseBody, response_format: { type: 'json_object' } },
    baseBody,
  ];

  let res;
  try {
    for (let i = 0; i < variants.length; i++) {
      res = await doFetch(variants[i]);
      if (res.status !== 400) break;
      const detail = await res.text().catch(() => '');
      // 400 但不是在抱怨"某个可选参数不认识" → 是真的出问题了，把接口原话带回去
      const aboutOptional = /thinking|response_format|json_object|extra_body/i.test(detail);
      if (!aboutOptional || i === variants.length - 1) {
        recordUsage({ ok: false, kind });
        const r400 = { error: `接口返回 400：${detail.slice(0, 300)}`, stage: 'http' };
        reportExtensionError('http', r400, messages, '', { kind, model: s.aiModel, page });
        return r400;
      }
    }
  } catch (err) {
    clearTimeout(timer);
    recordUsage({ ok: false, kind });
    const why = err && err.name === 'AbortError' ? `等超过 ${TIMEOUT_MS / 1000} 秒没回应` : String(err);
    const rNet = { error: '请求发不出去：' + why, ms: Date.now() - t0,
                   stage: err && err.name === 'AbortError' ? 'timeout' : 'net' };
    reportExtensionError(rNet.stage, rNet, messages, '', { kind, model: s.aiModel, page });
    return rNet;
  }
  clearTimeout(timer);

  if (!res.ok) {
    recordUsage({ ok: false, kind });
    // 把接口的原话带回去 —— 地址填错、模型名写错、密钥不对，
    // 接口自己会说明白，比我猜要准。
    // 代理层的错误为 `{ error: '...' }`，先取出来，避免把整段 JSON 展示给用户。
    let detail = '';
    try {
      const raw = await res.text();
      try {
        const j = JSON.parse(raw);
        // 两种错误形状：代理给 `{ error: '...' }`，供应商给 `{ error: { message } }`。
        const e = j && j.error;
        detail = typeof e === 'string' ? e : (e && (e.message || e.code)) || raw;
        detail = String(detail).slice(0, 300);
      } catch { detail = raw.slice(0, 300); }
    } catch {
      /* 读不出来就算了 */
    }
    const rHttp = { error: `接口返回 ${res.status}：${detail || res.statusText}`, ms: Date.now() - t0, stage: 'http' };
    reportExtensionError('http', rHttp, messages, '', { kind, model: s.aiModel, page });
    return rHttp;
  }

  let json;
  try {
    json = await res.json();
  } catch {
    // 响应体解析失败 = 没有拿到回答，记**失败**；记为成功会虚增调用次数。
    recordUsage({ ok: false, kind });
    const rJson = { error: '接口返回的不是 JSON', ms: Date.now() - t0, stage: 'http' };
    reportExtensionError('http', rJson, messages, '', { kind, model: s.aiModel, page });
    return rJson;
  }

  // 先取出 usage —— 迟到的行也要把 token 记上（钱已经花了，
  // 只是结论不采用）。下面迟到分支与正常分支共用这一份。
  const uEarly = (json && json.usage) || {};
  const usageEarly = {
    kind,
    promptTokens: Number(uEarly.prompt_tokens) || 0,
    completionTokens: Number(uEarly.completion_tokens) || 0,
    cacheHitTokens: Number(uEarly.prompt_cache_hit_tokens)
      || Number(uEarly.prompt_tokens_details && uEarly.prompt_tokens_details.cached_tokens) || 0,
  };

  // **事后超时检查**。`setTimeout(() => controller.abort(), TIMEOUT_MS)` 在 MV3 中
  //   不可靠：Service Worker 空闲时会被浏览器挂起，挂起期间定时器不会执行，
  //   实测 20 秒上限的调用有拖到 900 秒才返回的情况。
  //   过期的网页结论没有使用价值：网页判定一律按超时丢弃，走调用方"没拿到结果就放行"
  //   的兜底路径。
  //   按用途区分：站点性质判的是域名，晚几分钟不变，模型已答即照常使用并写缓存；
  //   只有实时画面（page）继续丢弃。
  const spent = Date.now() - t0;
  if (spent > TIMEOUT_MS && kind !== 'site-kind') {
    // 迟到的网页判定：结论丢弃，但这次调用确实发生了 → 失败 + token 照记。
    recordUsage({ ...usageEarly, ok: false });
    const rTo = { error: `等超过 ${TIMEOUT_MS / 1000} 秒没回应（实际等了 ${Math.round(spent / 1000)} 秒）`,
                  ms: spent, stage: 'timeout' };
    reportExtensionError('timeout', rTo, messages, '', { kind, model: s.aiModel, page });
    return rTo;
  }

  // 请求成功就记一笔。token 数从接口返回的 usage 里读，读不到就只记次数。
  // 先取回答再记账：模型未给出内容（content 与 reasoning 都空）记为失败、不加调用次数，
  //   token 照常记录（供应商可能照收）。
  const choice = (json && json.choices && json.choices[0]) || {};
  const msg = choice.message || {};
  // 回答可能不在 content 里。两种常见情况：
  //   一、带思考过程的模型（deepseek-reasoner 这类）把内容放进 reasoning_content，
  //      content 是空的；
  //   二、content 是数组（多模态那种格式），得把里面的文字拼起来。
  const text = pickText(msg.content);
  const thinking = String(msg.reasoning_content || '');
  const emptyAnswer = !text.trim() && !thinking.trim();
  recordUsage({ ...usageEarly, ok: !emptyAnswer });
  if (emptyAnswer) {
    const rEmpty = { error: '接口返回 HTTP 200，但模型未返回有效回答。', ms: Date.now() - t0, stage: 'empty' };
    reportExtensionError('empty', rEmpty, messages, '', { kind, model: s.aiModel, page });
    return rEmpty;
  }

  return {
    text,
    thinking,
    msg,
    finish: choice.finish_reason || '未知',
    ms: Date.now() - t0,
  };
}

/**
 * 把一次页面判定的完整往来报给本地服务。
 *
 * @returns `{cid, ts}` —— **cid 由扩展自己生成**，不是等服务端回话：判定走完之后
 *   页面那边还要回来补一条"最终拦没拦"（见 reportPageJudgement），那时得用同一个 cid
 *   对上号。等服务端返回的话，判定路径就得多等一次往返。
 *
 * **为什么由扩展自己报**：页面判定跑在扩展里、由扩展自己调模型，不经过服务进程的
 *   `callModel` —— 那边"一处就落账"的那套盖不到这一档。不报的话，判定详情那本账里
 *   **量最大的一档**（一天几百次，正是误判感受最强的一档）永远是空的。
 * 报不上去只当没发生：它和判定本身无关，服务没开不该让判定受影响。
 * 每条消息截到 4000 字；服务端存之前还会再压一遍（压缩口径只有 error-log 那一份）。
 */
function reportPageAiCall(p, called, messages, verdict, kind = 'page') {
  const cid = 'ext-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const ts = Date.now();
  try {
    const t = (p && p.page) || {};
    const body = {
      cid, ts,
      // 哪一趟：page = 网页内容判定，site-kind = 站点性质判定。
      // 不区分时判定详情无法分出站点性质的调用量；服务端按该字段归档。
      kind: String(kind || 'page'),
      model: String((p && p.model) || ''),
      ms: (called && called.ms) || null,
      err: String((called && called.error) || ''),
      // `page` 是 payload 里那三项（host / url / title）—— 加它不改提示词也不动缓存键，
      // 见 content.js 里构造 payload 那段。
      // `app` 填**浏览器本身的进程名**（msedge / chrome…），和上报判定流水那一处
      //   用同一个 `browserProcName()`：判定详情页「从进程分析」那一列问的是
      //   "这是什么软件"，填域名会变成另一个维度。
      target: { app: browserProcName(), host: t.host || '', url: t.url || '',
                title: t.title || '', src: 'browser' },
      prompt: (messages || []).slice(0, 6).map(m => ({
        role: String((m && m.role) || ''),
        text: String((m && m.content) || '').slice(0, 4000),
      })),
      reply: String((called && called.text) || '').slice(0, 4000),
      thinking: String((called && called.thinking) || '').slice(0, 4000),
      verdict: verdict || null,
    };
    // 两处加固，防止"判定详情比用量账少一条"：
    //   ① 超时单独给 5 秒：`passFetch` 默认 1.5 秒适用于放行配额这类快请求，
    //      而这一趟要写整份提示词与模型原话，服务端偶尔超过 1.5 秒；超时即中止，
    //      该行会丢失。
    //   ② 失败再试一次：这本账是复盘"这一页为什么这么判"的唯一依据。
    //      cid 不变，服务端按 cid 合并，重发不会产生重复行。
    const post = (left) => passFetch('/api/ai-calls', passJson(body), 5000).then((r) => {
      if (r && r.offline && left > 0) setTimeout(() => post(left - 1), 1200);
    }).catch(() => {});
    post(1);
  } catch { /* 报账绝不影响判定 */ }
  return { cid, ts };
}

async function classify(payload) {
  await ensureRootBinding(true);
  // 站点性质判断走另一条路：输入只有域名和标题、结果是个布尔值，跟内容判定不是一回事。
  if (payload.mode === 'site') return classifySite(payload);

  const s = await readSettings();

  // 不再检查 aiKey —— 模型调用由本地服务的 worker 代理转发
  // （`shared/browser-ai-proxy.mjs`），扩展不持有密钥。没配密钥时由代理回 503。
  // 日限额：用完当天不再调模型，页面按放行处理。
  const blocked = await capBlocked('page', s);
  if (blocked) return blocked;

  // 缓存键：两段（会话缓存 / 10 秒复用）由 `judgeCacheKeys` 一处拼，口径见那里。
  // 同一条内容换了目标或边界之后结论可能完全不同；列表页和内容页也可能共用同一个指纹。
  // `userContext` 进入提示词，因此必须进键：否则改了"不看清单"仍会命中旧结论，
  //   表现为"改了没生效"。
  // `standards` 已移除：页判定不再命中用户确认过的标准，标准变化不触发页面重判。
  // 两个变量都**必须有值**：用户没填时用默认值，
  //   不要让它变成空串 —— 空串会让提示词里那一整行被删掉。
  const goal = (payload.focus && payload.focus.goal) || s.focusGoal || '专注工作与学习，处理必要事务，获取有价值的信息';
  const context = (payload.focus && payload.focus.userContext) || s.userContext || '允许:官方渠道发布的国际政治新闻、实用工具教程及必要信息检索;禁止:短视频、娱乐八卦、心灵鸡汤、网络争论、猎奇内容、社会新闻及无目的浏览';
  // 提示词在**这一趟用哪一份**上现取：面板改过就用改过的，没改过用默认原文。
  const sysPrompt = pagePrompt(s, goal, context);
  const { full: cacheKey, wide: recentKey } = judgeCacheKeys(payload, goal, context);

  // 用户主动重抓：跳过两份结果缓存，真正问一次模型；
  // 新结论仍然照常写回缓存，供之后的页面沿用。
  const noCache = payload.noCache === true;

  // 跨标签页的 10 秒复用（见 recentJudge 那段）。排在这之前：它比会话缓存更便宜，
  // 而且键更宽（不带 behaviorKey），能盖住"同一内容、行为数据略有不同"的那些重复。
  const recent = !noCache && recentKey ? recentGetJudge(recentKey) : null;
  if (recent) return { ...recent, cached: true, reused: 'recent' };

  const cached = !noCache && cacheKey ? await cacheGet(cacheKey) : null;
  if (cached) return { ...cached, cached: true };

  const messages = [
    { role: 'system', content: sysPrompt },
    { role: 'user', content: buildUserMessage(payload) },
  ];

  const called = await callModel(s, messages, 2048, 'page', payload.page);
  if (called.error) {
    // 失败也进账：判定详情中以感叹号标记的行即为此类。
    const c = reportPageAiCall({ ...payload, model: s.aiModel }, called, messages, null);
    return { ...called, callCid: c.cid, callTs: c.ts }; // 请求这一层就失败了，原样报回去
  }
  const text = called.text;
  const thinking = called.thinking;
  const msg = called.msg;
  const fin = called.finish;
  // 思考过程里也可能藏着那个 JSON（有些模型边想边写），所以也拿它试一次 ——
  // 但**只在 content 拿不出东西时**才试，免得思考里的半截 JSON 抢在正式回答前面。
  const parsed = extractJson(text) || salvage(text) || extractJson(thinking) || salvage(thinking);
  if (!parsed) {
    // 报错必须说清"到底是什么情况"，否则只有一个空冒号，谁也查不出原因。
    let why;
    if (!text.trim() && thinking.trim()) {
      why =
        `模型只写了思考过程，没给出最终答案（finish_reason=${fin}）。` +
        `说明"关掉思考"这个参数没被接口接受 —— 去「API 与花费」那一页` +
        `把模型名换成轻量档（比如 deepseek-flash），它默认不做思考。`;
    } else if (!text.trim()) {
      why =
        `接口没给出可读的回答（finish_reason=${fin}，` +
        `message 里只有这些字段：${Object.keys(msg).join('、') || '空的'}）`;
    } else {
      why = text.slice(0, 200);
    }
    // 解析失败也是一种要复盘的下场（模型答了、我们没看懂）
    const c = reportPageAiCall({ ...payload, model: s.aiModel }, called, messages, null);
    reportExtensionError((!String(text || '').trim() && !String(thinking || '').trim()) ? 'empty' : 'parse',
      called, messages, c.cid,
      { kind: 'page', model: s.aiModel, page: payload.page, err: '没看懂模型的回答：' + why });
    return {
      callCid: c.cid, callTs: c.ts,
      error: '没看懂模型的回答：' + why,
      // 解析失败的时候，原始输出才是最有用的东西 —— 光说"没看懂"，
      // 用户没法判断是模型胡说、还是我们解析器太笨。
      model: s.aiModel,
      raw: clip(text, RAW_LIMIT),
      thinking: clip(thinking, RAW_LIMIT),
    };
  }

  // 万一模型还按老格式回（decision 而不是分数），也接住
  if (parsed.distraction_score === undefined && parsed.decision) {
    parsed.distraction_score = parsed.decision === 'block' ? 0.9 : 0.1;
  }

  const result = {
    // **不输出 hit / hit_item**：模型看到"标准清单"会先套标准，把应按内容本质判定的
    //   页面硬塞进某一类。当前只看内容本质 + 用户边界，统一走"分数 + 两道门槛"。
    //   不得加回这两个字段：内容端仍保留几处 `ai.hit` 兼容分支，加回等于重新打开
    //   "命中即拦、不过门槛"的旧路径。
    distraction_score: Math.max(0, Math.min(1, Number(parsed.distraction_score) || 0)),
    confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
    reason: String(parsed.reason || '').slice(0, 120),
    // 以下三类**不参与判定**，仅用于面板的「AI 原始输出」板块：
    //   只解析出的三个数不足以发现模型输出问题 —— 分数可能正确而理由编造，
    //   JSON 也可能从思考过程中提取。
    model: s.aiModel,
    raw: clip(text, RAW_LIMIT),
    thinking: clip(thinking, RAW_LIMIT),
  };

  // AI 总账：这一趟的结论。页面判定这一档给的是**分数** —— 最终拦/放由页面那边按
  // 两道门槛定，那一条由 `reportPageJudgement` 事后用同一个 cid 补上（见那里）。
  const c = reportPageAiCall({ ...payload, model: s.aiModel }, called, messages, {
    // 本次依据：这一趟就是网页内容判定（旧字段 `src: 'page'` 已停用）。
    by: 'page-ai', basis: 'ai', basisWhy: 'ai-page-content',
    d: result.distraction_score, c: result.confidence, r: result.reason,
  });
  result.callCid = c.cid;
  result.callTs = c.ts;

  // 存缓存**之前**把 cid 摘掉：缓存命中时不会再调模型，带着旧 cid 回到页面的话，
  //   页面会拿一个陈旧的 cid 去补 verdict —— 补到别人的记录上去。
  const toCache = { ...result };
  delete toCache.callCid;
  delete toCache.callTs;
  // 空指纹（没有键）**不写**：写进去会让所有缺指纹的页面共用一条结论。
  if (cacheKey) cacheSet(cacheKey, toCache);
  // 同一份结论也进"10 秒内刚判过"那份账：别的标签页这时来问，直接还给它们。
  if (recentKey) recentSetJudge(recentKey, toCache);
  return result;
}

/* ==================================================================
 * 站点性质判断（第 2 步：布尔 → 六类）
 *
 * 回答一个问题：这个站**默认打开时的主要用途**属于哪一类。
 * 五类见 `site-kind.js`：work / life / trade / entertain / mixed，不含 unknown。
 * 目前**仍然只有「娱乐」会影响判定**（首页/信息流走行为规则），其余类别照旧走页面判定 ——
 * 因为路由是第 3 步的事，先把分类攒准。
 *
 * 成本很低，有两个原因：
 *   一、输入只有域名和首页标题 —— 大约是内容判定的百分之一；
 *   二、同一个域名只问一次，结果长期存在设置里（见 saveSiteKind）。
 *
 * 提示词里**故意不写"拦 / 放"**：模型只做事实分类（这个站是干什么的），
 *   拦不拦是本地路由（`content.js` 的 rulesAfterContent）决定的。
 *   好处是以后调整拦放规则不用改提示词、不作废任何缓存。
 *
 * 判断方向必须保守：**拿不准判 mixed**，mixed 在路由上按页面正常判定。
 * 判错的代价是把用户正在用的工具站当成娱乐站拦掉 —— 那比漏拦严重得多。
 * ================================================================== */

// 五分类，输出带 scope；已取消 unknown。
//   `scope` 留着的理由：抖音网页版只有默认流该按娱乐处理，"创作者后台"不该跟着遭殃。
//   模型对这个字段最没把握，所以置信度低时**一律回落 entry**（见 classifySite）。
/** 站点类别的置信度下限：低于它 ⇒ 类别降为 mixed、scope 降为 entry。 */
const SITE_CONF_FLOOR = 0.6;
const SITE_PROMPT = `你是专注助手，判断一个网站默认打开时的主要用途属于哪一类。只判站点本身，不评估当前这一页的具体内容。

## 输入
域名 + 首页标题（有时只有这两样）。

## 类别（只输出其中之一）
- work：办公 / 学习。主路径是搜索框、文档、编辑器、代码仓库、课程页面；默认打开没有推荐流。
- life：生活 / 政务 / 金融。主路径是查询、办理、缴费、看账 —— 终点是办成一件事。
- trade：交易。主路径是浏览商品 → 加购 → 下单 → 支付 —— 终点是买东西。
- entertain：娱乐 / 消遣。默认打开就是无限推荐流（短视频 / 图文 / 帖子），或者单一不可导航的应用（网页游戏、只有一块画布或一个输入框）。
- mixed：混合。同一个域名下同时存在上面两种主路径（UGC 视频站、综合门户、问答社区、开放社交、工具+资讯一体化）。
  ⚠ 信息不足、判不出来时也输出 mixed —— **不要输出 unknown**（2026-10-30 用户定）。

## 判定线索（按这个顺序看）
1. 默认入口长什么样：一打开就是内容流 → entertain 或 mixed；打开是搜索框 / 导航 / 文档 → work 或 life。
2. 有没有「选购 → 下单」这条链：购物车、商品详情、结算 → trade。
3. 是不是办事 / 查询：进度查询、申报、缴费、账户明细 → life。
4. 同时有「内容流」和「工具 / 搜索 / 文档」两条主路径 → mixed。

## 边界规则（重要）
- trade 与 life 只差在终点：买东西 = trade；办成一件事（缴费、查账、申报、订票）= life。拿不准这两个，输出 mixed。
- mixed 与 entertain 只差在有没有第二种主路径：只有内容流 = entertain；还有搜索 / 文档 / 课程 / 工具 = mixed。
- AI 对话助手（豆包 / ChatGPT / Kimi / DeepSeek / 通义这类）：打开就是输入框、没有内容流，
  但用户的使用方法决定了这类网站到底是在工作还是在消遣 → mixed。
  只有整站定位是陪聊 / 角色扮演才判 entertain。
- 不因为页面含社区、评论、推荐位就判 entertain —— 看默认打开时的主路径。
- 拿不准一律 unknown，不要猜；也不要在心里反复权衡，按上面四条线索选一个就直接输出 JSON。

## 输出
仅输出合法 JSON，不要 Markdown，不要任何解释：
{"kind":"work|life|trade|entertain|mixed|unknown","scope":"site|entry","feed":false,"confidence":0.0,"reason":"中文，30字内"}

scope：整站都是这个用途填 site；只有默认入口是、其它路径不确定填 entry。
feed：只有 mixed 有意义 —— 默认入口是不是**无止境的算法推荐流**（B站、X、抖音这种，翻不到头）。
      是 → true；编选的新闻 / 门户 / 列表（China Daily、纽约时报首页）→ false。其它类别填 false。
confidence：
0~0.59：信息不足，此结论不确定
0.6~0.79：此结论通常成立
0.8~1：这个结论很少会被推翻
低于 0.6 会被当作 unknown 处理；0.8 以上才会被当成"可以照着它整站执行"的依据。`;

/**
 * 名单查询搬到 `site-kind.js`（第 1 步）。
 * 不得在此重复实现：两份实现会漂移，且漂移时两边都能运行。
 *   过期规则（有 `at` 才过期、老条目永不过期）和"先精确后后缀"都在那一份里。
 */

/**
 * 把 AI 判出来的**站点类别**写回名单。长期保存，主界面「规则配置 › 站点名单」里可见可改。
 */
function saveSiteKind(host, entry) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ siteKinds: {} }, (v) => {
        const kinds = v.siteKinds || {};
        kinds[host] = {
          kind: entry.kind,
          scope: entry.scope,
          by: 'ai',
          at: Date.now(),
          reason: String(entry.reason || '').slice(0, 80),
          confidence: Number.isFinite(entry.confidence) ? entry.confidence : null,
          // 默认入口是不是无止境的推荐流（只对 mixed 有意义）。
          feed: entry.feed === true,
        };
        chrome.storage.local.set({ siteKinds: kinds }, () => resolve());
      });
    } catch {
      resolve(); // 存不进去最多是下次再判一回，不影响本次结论
    }
  });
}

async function classifySite(p) {
  const s = await readSettings();

  const host = String((p.content && p.content.site) || '')
    .trim()
    .replace(/^www\./, '');
  if (!host) return { error: '没有域名可判', errorCode: 'bad-host' };

  // 先查已经存下来的。网页那边的名单是页面加载时读的，可能还没包含刚判出来的结果，
  // 这一查能避免同一个站在同一个页面里被反复问、反复花钱。
  // 该查询必须**位于调用模型之前**：已判过的站不需要花钱；未配密钥只影响
  //   "真要问模型"的那一次，不能把缓存命中一并挡掉。
  // 查询走 `site-kind.js`（`siteKinds` 是唯一权威）。
  const known = globalThis.FocusSiteKind.kindOf(host, s, s.siteTtlDays);
  if (known) {
    return {
      siteKind: { kind: known.entry.kind, scope: known.entry.scope, confidence: known.entry.confidence, feed: known.entry.feed === true },
      reason: known.entry.reason || '之前判过',
      siteCached: true,
    };
  }

  // 日限额（用户加，默认 20 次/天）：缓存命中不占，只有真要问模型时才算。
  // 用完当天新域名不再判性质，页面照常按内容判（判不准一律放行）。
  const blocked = await capBlocked('site-kind', s);
  if (blocked) return { ...blocked, errorCode: 'cap' };

  // 预算 400（原来 200）：六类输出比一个布尔长，而且带思考的模型会先写一段思考 ——
  //   预算太小时额度全花在思考上，`content` 直接是空的（干跑 `doubao.com`
  //   撞到：解析拿不到东西，白花一次钱还没结论）。实际计费按真实输出，预算大不花钱。
  const messages = [
    { role: 'system', content: SITE_PROMPT },
    {
      role: 'user',
      content: `域名：${host}\n首页标题：${(p.content && p.content.title) || '（没有标题）'}`,
    },
  ];
  const called = await callModel(s, messages, 400, 'site-kind', { host, url: '', title: (p.content && p.content.title) || '' });
  // 站点性质这一档同样是**真实调用**，须同时进用量账与 AI 总账：
  //   只进用量账会使「用量」比「判定详情」多出记录。
  //   这里补一条往来记录（没有拦/放结论，verdict 传 null）。
  const siteCall = reportPageAiCall(
    { model: s.aiModel, page: { host, url: '', title: (p.content && p.content.title) || '' } },
    called, messages, null, 'site-kind'
  );
  if (called.error) return { ...called, errorCode: 'call-failed' };

  // 思考过程里也可能藏着那段 JSON（带思考的模型会把答案写在 reasoning_content 里）。
  //   只在正式回答拿不出东西时才去思考里找，免得半截 JSON 抢在前面。
  const parsed = extractJson(called.text) || salvage(called.text)
    || extractJson(called.thinking) || salvage(called.thinking);
  const SK = globalThis.FocusSiteKind;
  let kind = parsed && SK.KEYS.includes(String(parsed.kind || '')) ? String(parsed.kind) : '';
  if (!kind) {
    reportExtensionError('parse', called, messages, siteCall && siteCall.cid,
      { kind: 'site-kind', model: s.aiModel, page: { host, url: '', title: (p.content && p.content.title) || '' } });
    return {
      error: '没看懂模型的回答' + (called.finish === 'length' ? '（输出被截断，finish_reason=length）' : '')
        + '：' + String(called.text || called.thinking || '').slice(0, 150),
      errorCode: 'parse',
    };
  }

  const rawConf = Number(parsed && parsed.confidence);
  const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : null;
  // 模型自己说没把握 → 落 unknown。unknown 在路由里等于"照旧按页面判"，
  //   比拿一个不可信的分类去整站生效安全得多。
  // 低把握一律落 `mixed`，不落 `unknown`：
  //   `unknown` 不是模型的输出（`SK.KEYS` 只有六类）；mixed 行为相同（都走正常页面判定），
  //   语义上表示"两种主路径都有"，更贴近"判了但整体性质不确定"。
  if (confidence != null && confidence < SITE_CONF_FLOOR) kind = 'mixed';
  // scope 是模型最没把握的一个字段（提示词里就这么写着）：只在"判成 site **且**有把握"
  // 时才采信；否则回落 entry —— 只作用于默认入口，影响面最小。
  const scope = (parsed.scope === 'site' && confidence != null && confidence >= SITE_CONF_FLOOR)
    ? 'site' : 'entry';
  const reason = String(parsed.reason || '').slice(0, 80);
  // `feed` = 默认入口是不是无止境的推荐流（只对 mixed 有意义，见提示词）。
  // 默认入口是不是无止境的推荐流（只对 mixed 有意义）。
  const feed = parsed.feed === true;
  // AI 总账：站点性质这一趟也有结论（类别 / 把握 / 理由）。不传 verdict 时
  // 判定详情中该档的类别、把握、理由全为「—」。
  if (siteCall && siteCall.cid) {
    passFetch('/api/ai-calls/verdict', passJson({
      cid: String(siteCall.cid),
      ts: Number(siteCall.ts) || 0,           // 用调用那一刻，跨午夜不拆家
      cat: kind, c: confidence, by: 'site-kind', r: reason,
    })).catch(() => {});
  }
  await saveSiteKind(host, { kind, scope, confidence, reason, feed });
  return { siteKind: { kind, scope, confidence, feed }, reason };
}

/* ==================================================================
 * 放行配额：和桌面端**共用同一份**（存在本地服务里）
 *
 * 这个请求必须在这里发，不能在 content script 里发：
 *   内容脚本的 fetch 算**页面的**跨域请求，会被 CORS 拦下（本地服务不发 CORS 头）；
 *   后台有 host_permissions，不受这个限制。
 *
 * 服务没开 / 超时就回 { offline: true }，让内容脚本用本地那份兜底 ——
 * 插件不能因为"桌面程序没开"就点不动放行按钮。
 * ================================================================== */
/* 服务地址可覆盖（验收用）。默认 8080；在扩展的 Service Worker
 * 控制台执行下面这行后重载扩展，该浏览器改连 8081 空态副本 ——
 * 新手引导第 3 步「扩展曾连接」读取 pullers，只有真正连上才算。
 *   chrome.storage.local.set({ foxusServiceBase: 'http://127.0.0.1:8081' })
 * 清除回到默认：
 *   chrome.storage.local.remove('foxusServiceBase')
 */
let PASS_SERVICE = 'http://127.0.0.1:8080';
try {
  chrome.storage.local.get('foxusServiceBase', o => {
    if (o && o.foxusServiceBase) {
      PASS_SERVICE = String(o.foxusServiceBase).replace(/\/+$/, '');
    }
  });
} catch { /* 读取失败就用默认 8080 */ }

/* ── 数据根绑定（2026-12-12）────────────────────────────────
 * 扩展不是独立数据源：服务不启动它就什么都不做。因此本地存的只能是
 * **当前数据根的缓存**，不能跨根保留账本与设置。
 *
 * 服务端 `/api/identity` 返回数据根的 root-id。扩展记住上次绑定的 id：
 *   · 一致   → 继续用本地缓存；
 *   · 不一致 → 清空除服务地址外的全部本地数据，重新从当前数据根拉取；
 *   · 首次连 → 同样先清空，避免升级前留下的旧账、旧设置被当成新根的初始值。
 * 这样「一个数据文件夹 = 一个用户」对扩展也成立。
 * ================================================================ */
const ROOT_ID_KEY = 'focusBoundRootId';
const ROOT_KEEP_KEYS = ['foxusServiceBase', 'foxusServiceMirror'];
const ROOT_OK_MS = 30000;       // 校验成功后的复用窗口：避免每次请求都打一趟
const ROOT_FAIL_MS = 5000;      // 服务没回话时的重试间隔
let rootCheckPromise = null;
let rootOkAt = 0;
let rootFailAt = 0;
let suppressSettingsPush = false;

function localGet(keys) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(keys, (v) => {
        void chrome.runtime.lastError;
        resolve(v || {});
      });
    } catch { resolve({}); }
  });
}
function localSet(obj) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(obj, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}
function localClear() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.clear(() => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}
function sessionClear() {
  return new Promise((resolve) => {
    try {
      chrome.storage.session.clear(() => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

async function fetchRootId(base) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1500);
  try {
    const r = await fetch(base + '/api/identity', { cache: 'no-store', signal: ctl.signal });
    if (!r.ok) return '';
    const j = await r.json();
    const id = String((j && j.rootId) || '');
    return /^[0-9a-f-]{8,64}$/i.test(id) ? id : '';
  } catch { return ''; }
  finally { clearTimeout(timer); }
}

async function clearForNewRoot(rootId) {
  const keep = await localGet(ROOT_KEEP_KEYS);
  suppressSettingsPush = true;
  try {
    await localClear();
    const back = {};
    for (const k of ROOT_KEEP_KEYS) {
      if (keep[k] !== undefined) back[k] = keep[k];
    }
    back[ROOT_ID_KEY] = rootId;
    await localSet(back);
  } finally {
    // 清空会触发 storage.onChanged（旧设置字段的 newValue 为空）；
    // 那个监听会补推设置。等这一轮事件派发完再放开，避免空设置推给服务。
    setTimeout(() => { suppressSettingsPush = false; }, 1000);
  }
  await sessionClear();
  try {
    chrome.alarms.getAll((list) => {
      for (const a of list || []) {
        if (a && String(a.name).startsWith('pass-end:')) chrome.alarms.clear(a.name);
      }
    });
  } catch { /* 没有 alarms 就算了 */ }
  // 后台访问段的内存状态也丢掉；session 已清，下一个心跳按新根重建。
  try { bgVisit = null; } catch { /* 变量尚未初始化 */ }
}

/**
 * 确认当前连在哪个数据根上。失败不阻断调用（服务没开时其它请求本来就会失败），
 * 但只有服务明确回了 root-id 才允许继续用本地缓存。
 */
function ensureRootBinding(force = false) {
  if (rootCheckPromise) return rootCheckPromise;
  const now = Date.now();
  if (now - rootFailAt < ROOT_FAIL_MS) return Promise.resolve(false);
  if (!force && now - rootOkAt < ROOT_OK_MS) return Promise.resolve(true);
  rootCheckPromise = (async () => {
    const base0 = await localGet(['foxusServiceBase']);
    const base = String(base0.foxusServiceBase || PASS_SERVICE).replace(/\/+$/, '');
    // 运行中改了服务地址（8080/8081 验收）时，后面的请求也要跟着走新地址。
    PASS_SERVICE = base;
    const rootId = await fetchRootId(base);
    if (!rootId) { rootFailAt = Date.now(); return false; }
    const v = await localGet([ROOT_ID_KEY]);
    const prev = String((v && v[ROOT_ID_KEY]) || '');
    rootOkAt = Date.now();
    if (prev === rootId) return true;

    await clearForNewRoot(rootId);
    // 先把新根的设置拉回来，再让调用方继续（否则这一趟会拿空设置判页）。
    try { await syncBrowserSettings({ skipBind: true }); } catch { /* 下次对账再补 */ }
    // 用量可以稍后拉；拉完再通知页面重置。
    setTimeout(async () => {
      try { await doSyncUsage(); } catch { /* 同上 */ }
      broadcastToTabs({ type: 'root-changed' });
    }, 0);
    return true;
  })().finally(() => { rootCheckPromise = null; });
  return rootCheckPromise;
}


async function passFetch(path, init, timeoutMs = 1500) {
  // 写请求（上报判定、访问段、用量）每次先对一次身份；读请求用 30 秒缓存。
  const isWrite = !!(init && String(init.method || 'GET').toUpperCase() !== 'GET');
  await ensureRootBinding(isWrite);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);   // 默认 1.5 秒：它在每次开页面时跑，不能让页面等
  try {
    const r = await fetch(PASS_SERVICE + path, { ...init, signal: ctl.signal });
    // 409 = "今天这个出口已经用过了"，那是个正常的业务答复，不是离线
    if (!r.ok && r.status !== 409) return { offline: true };
    return await r.json();
  } catch {
    return { offline: true };
  } finally {
    clearTimeout(timer);
  }
}

/* ── 服务存活门禁──────────────────────────────────────
 * 内容脚本不能自己 fetch 本地服务（跨域），由后台代探。
 * 连续 2 次失败判死，成功一次判活；状态写 focusServiceAlive，内容脚本监听。
 * 不写判定流水，也不记账 —— 只证明服务进程还在。
 */
const SERVICE_ALIVE_KEY = 'focusServiceAlive';
const SERVICE_FAIL_KEY = 'focusServiceFail';
let serviceProbe = null;
let serviceAliveState = null;

function probeService() {
  if (serviceProbe) return serviceProbe;
  serviceProbe = (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 1500);
      const r = await fetch(PASS_SERVICE + '/api/health',
        { cache: 'no-store', signal: ctl.signal });
      clearTimeout(timer);
      return !!r.ok;
    } catch { return false; }
    finally { serviceProbe = null; }
  })();
  return serviceProbe;
}

function setServiceAlive(alive) {
  if (serviceAliveState === alive) return;
  serviceAliveState = alive;
  try { chrome.storage.local.set({ [SERVICE_ALIVE_KEY]: alive }); } catch { /* 忽略 */ }
}

let serviceCheck = null;
function checkService() {
  if (serviceCheck) return serviceCheck;
  serviceCheck = (async () => {
    try {
      const ok = await probeService();
      if (ok) {
        try { await chrome.storage.local.set({ [SERVICE_FAIL_KEY]: 0 }); } catch { /* 忽略 */ }
        setServiceAlive(true);
        return true;
      }
      // 计数必须落盘：MV3 的 service worker 随时会被回收，内存计数会归零，
      // 连续 2 次失败就永远凑不齐。
      let n = 1;
      try {
        const v = await chrome.storage.local.get({ [SERVICE_FAIL_KEY]: 0 });
        n = (Number(v[SERVICE_FAIL_KEY]) || 0) + 1;
        await chrome.storage.local.set({ [SERVICE_FAIL_KEY]: n });
      } catch { /* 读不到就按第一次算 */ }
      if (n >= 2) setServiceAlive(false);
      return false;
    } finally {
      serviceCheck = null; // 单飞：并发的 alarm 与 service-check 共用一次计数
    }
  })();
  return serviceCheck;
}

// 后台每次被唤醒先对一次账；之后每分钟一次，遮罩期间由内容脚本催。
chrome.storage.local.get({ [SERVICE_ALIVE_KEY]: null }, (v) => {
  void chrome.runtime.lastError;
  const a = v && v[SERVICE_ALIVE_KEY];
  if (serviceAliveState === null && (a === true || a === false)) serviceAliveState = a;
});
chrome.alarms.create('service-probe', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'service-probe') checkService();
});
checkService();

const passJson = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// 定时放行到期的静音登记：
//   · 不能只靠内容脚本发 `temp-pass-end` 建立 alarm：页面脚本失效或扩展刚重载时
//     消息会丢失，到期不会静音。
//   · alarm 本身也只活在 service worker 生命周期里，扩展重载会被清空。
//   现在把「tab → 到期时刻」落进 chrome.storage，pass-use 时后台自己登记，
//   service worker 每次启动时重建未到期的 alarm。
const PASS_END_KEY = 'passEnds';
function rememberPassEnd(tabId, until) {
  tabId = Number(tabId) || 0; until = Number(until) || 0;
  if (!tabId) return;
  // 到期时刻已经过去（时钟误差 / 迟到的消息）：立即静音一次。
  if (!(until > Date.now())) until = Date.now() + 500;
  chrome.alarms.create('pass-end:' + tabId, { when: until });
  chrome.storage.local.get(PASS_END_KEY, v => {
    const m = (v && v[PASS_END_KEY]) || {};
    m[tabId] = until;
    chrome.storage.local.set({ [PASS_END_KEY]: m });
  });
}
function forgetPassEnd(tabId) {
  tabId = Number(tabId) || 0;
  if (!tabId) return;
  chrome.alarms.clear('pass-end:' + tabId);
  chrome.storage.local.get(PASS_END_KEY, v => {
    const m = (v && v[PASS_END_KEY]) || {};
    if (!(tabId in m)) return;
    delete m[tabId];
    chrome.storage.local.set({ [PASS_END_KEY]: m });
  });
}
// 启动时重建（扩展重载 / service worker 被回收后）
chrome.storage.local.get(PASS_END_KEY, v => {
  const m = (v && v[PASS_END_KEY]) || {};
  const now = Date.now();
  for (const [id, until] of Object.entries(m)) {
    const tabId = Number(id) || 0;
    if (!tabId || !(Number(until) > now)) continue;
    chrome.tabs.get(tabId, t => {
      if (chrome.runtime.lastError || !t) return;
      chrome.alarms.create('pass-end:' + tabId, { when: Number(until) });
    });
  }
});

/* ==================================================================
 * Browser Observer 的设置：跟本地服务对账
 *
 * 权威那一副本在本地服务的 browser-settings.json 里（控制台页面也读写它）。
 * 但**运行时**仍然读 chrome.storage —— content.js 每页都要拿设置，走 HTTP 太慢。
 * 所以这里只做搬运，两个方向：
 *
 *   服务 → 扩展：每 1 分钟带 rev 问一次，服务那边变了才回写 chrome.storage。
 *               （用 chrome.alarms 而不是 setInterval —— MV3 的 service worker
 *                空闲 30 秒就被杀掉，定时器根本活不到 1 分钟。）
 *   扩展 → 服务：监听 storage.onChanged，一改就推。这样**不用管改设置的那一侧**，
 *               它在哪儿存、分几次存都不影响。
 *
 * 第一次（服务里还是空的，rev=0）以扩展这份为准推上去；服务里已经有数据
 *   就以它为准拉下来。顺序反了会把用户攒的设置清空。
 * ================================================================== */
const BR_REV_KEY = 'focusBrowserSettingsRev';
// 服务端数据根标识：首装首次对接时由服务端写入。与本地存的值不同 =
// 服务端换了一份数据根（新装 / 数据根重置）→ 丢掉本地旧副本，以服务端为准，
// 防止旧名单与旧站点表在后续推送里回流（2026-12-12）。
const BR_EPOCH_KEY = 'focusBrowserSettingsEpoch';
// 最后一次**成功对账**的时刻。面板的「同步设置」显示它，让"同步到哪一步"可见。
const BR_SYNC_AT_KEY = 'focusBrowserLastSyncAt';
// ── 「本地改过、推上去了没有」─────────────────────────
// 推送丢失的根因在推送侧：扩展改设置时只写 chrome.storage，靠 background 的
// chrome.storage.onChanged 触发推送；MV3 service worker 空闲 30 秒即被回收，
// 事件唤醒时本次推送可能已错过。
// 更严重的是：下一次对账"以服务为准、回写本地"，会用旧值覆盖扩展侧的新值，
// 属于数据丢失。因此额外记录两个时刻，对账前先判断是否需要补推。
// 这两个键**不能进 BR_FIELDS** —— 它们是本机的记账，不是要给服务同步的设置。
const BR_LOCAL_KEY = 'focusBrowserLocalChangedAt';
const BR_PUSHED_KEY = 'focusBrowserPushedAt';
// 扩展**只读**的字段：名单与页面申诉结论的权威都在服务端，
// 扩展这份只用于"当场生效"。对账时不再把这三份推回服务端，否则旧副本会把
// 刚写好的 5 分钟 / 24 小时状态、或刚被名单变更作废的申诉结论冲回来
// （服务端也会兜底丢掉，见 `/api/browser-settings`）。
// `aiKey`：扩展不再持有密钥（模型调用走本地服务代理），
// 它已从 BR_FIELDS 与只读清单里一并删除；旧版本残留的副本在后台启动时清掉
// （见文件顶部的 dropLegacyStorageKeys）。
const BR_READONLY_FIELDS = new Set(['whitelist', 'blacklist', 'pageVerdicts',
  'verdictTtlDays', 'siteTtlDays', 'panelDev']);
const BR_FIELDS = [
  'mainTextMax', 'focusOn', 'whitelist', 'blacklist',
  'aiBaseUrl', 'aiModel', 'aiModelNote', 'focusGoal', 'userContext',
  'siteKinds', 'toolSites', 'toolSiteProposals', 'toolSiteSampling', 'siteSampleTrigger', 'siteSampleEvery', 'pageVerdicts', 'pageVerdictCache', 'verdictTtlDays', 'siteTtlDays', 'confidenceFloor', 'distractionFloor',
  // 浏览器三条日限额：执行在扩展里，值以服务那份为准下发。
  'pageDailyCap', 'siteKindDailyCap', 'siteDailyCap',
  'priceInput', 'priceOutput',
];

function brFetch(path, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  return fetch(PASS_SERVICE + path, { ...init, signal: ctl.signal })
    .then(r => (r.ok ? r.json() : { offline: true }))
    .catch(() => ({ offline: true }))
    .finally(() => clearTimeout(timer));
}

/* ==================================================================
 * 网页判定报给本地服务
 *
 * 桌面端那份「判定流水」按分工**不判浏览器**（浏览器窗口在它那儿只会写一行
 * "浏览器，归插件管"）。网页的判定只有扩展知道 —— 不报上去，流水里那一段
 * 就永远是"还没有结论"。这里负责把它送到本地服务的 `/api/decisions`。
 *
 * 报的是**结论**：放还是拦、理由、域名、分数。正文一个字都不传。
 * 服务没开就当没这回事（和放行配额一个待遇）—— 判定本身不受影响。
 * ================================================================== */

/** 浏览器自己的进程名。桌面端按进程名认窗口，这里照它的叫法填，好对上号。 */
function browserProcName() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'msedge';
  if (/OPR\//.test(ua)) return 'opera';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Chrome\//.test(ua)) return 'chrome';
  return 'browser';
}

// 判定发起时的占位行（P3-9）：只记录"这一刻判过、结果还没回"，
// 不带分数、不带结论；读端按无结论处理。与 reportPageJudgement 走同一个端点。
function reportPagePending(p) {
  if (!p || !p.host) return;
  const item = {
    writtenAt: Number(p.writtenAt) || Date.now(),
    // 会话起点：content.js 上报，原样转发。
    fgAt: Number(p.fgAt) || 0,
    // 判定发起时页面在前台：占位行与普通网页结论都原样转发；
    // 服务端拿它当「没有占位行时的前台证据」（见 server.mjs 的 /api/decisions）。
    fgSeen: p.fgSeen ? 1 : 0,
    app: browserProcName(),
    cls: '',
    title: String(p.title || '').slice(0, 80),
    key: String(p.key || ('page\u0000' + p.host)),
    action: 'pass',
    siteKind: String(p.siteKind || '').slice(0, 16),
    dSeen: null, cSeen: null,
    host: String(p.host),
    url: String(p.url || '').slice(0, 300),
    // 依据：唯一的事实来源。会话起始行与判定占位行都带 subject=queued。
    basisTrace: p.basisTrace || null,
  };
  passFetch('/api/decisions', passJson({ items: [item] })).catch(() => {});
}

function reportPageJudgement(p) {
  // `file://` 页面的 hostname 为空串；直接丢弃会导致本地文件没有任何判定行
  // （Day 拿不到 builtin-local-file）。
  // 只对 file: 放行；其它 host 为空的地址（about:blank 之类）仍然不收。
  if (!p || (!p.host && !/^file:/i.test(String(p.url || '')))) return;
  const item = {
    writtenAt: Date.now(),
    // 连续前台会话起点：content.js 上报，原样转发。
    // 老版本扩展不发 → 0，服务端照写（判定行 fgAt 恒写）。
    fgAt: Number(p.fgAt) || 0,
    // 判定发起时页面在前台：content.js 的 `run()` 起手快照。
    // 服务端在前台核对失败时靠它保留规则 / 缓存结论（见 /api/decisions）。
    fgSeen: p.fgSeen ? 1 : 0,
    // 界面那一格是三行「进程 / 类名 / 标题」，网页这行照它的格式填：
    // 进程 = 浏览器本身，类名空着（网页没有窗口类名），标题 = 网页标题。
    // 域名另外单独一行显示（走 host 字段）。
    app: browserProcName(),
    cls: '',
    title: String(p.title || '').slice(0, 80),
    key: String(p.key || ('page\u0000' + p.host)),
    action: ['mask', 'mask-release', 'mask-off'].includes(p.action) ? p.action : (p.masked ? 'mask' : 'pass'),
    // 站点类别快照（P1-6，）：页面侧判定时算好，这里原样转发。
    // 服务端只照收、缺失即留空（老版本扩展不发这个字段），不做补算。
    siteKind: String(p.siteKind || '').slice(0, 16),
    dSeen: typeof p.d === 'number' ? p.d : null,
    cSeen: typeof p.c === 'number' ? p.c : null,
    r: String(p.reason || '').slice(0, 80),
    decidedAt: Date.now(),      // 本次结论生效的时刻（口径 A；原 vat）
    host: String(p.host),
    url: String(p.url || '').slice(0, 300),
    // 依据：唯一的事实来源，取代 src / label / by / why / cached。
    basisTrace: p.basisTrace || null,
  };
  // 不等回话：判定是页面那边的事，报流水是附加动作，服务没开也不该拖慢它
  passFetch('/api/decisions', passJson({ items: [item] })).catch(() => {});

  // 顺手把**最终拦没拦**补进 AI 总账（见 shared/ai-call-log.mjs 的"一次调用两行"）。
  // 为什么必须在这儿补：AI 那一趟只知道分数，"放/拦"是页面那边按两道门槛定的 ——
  //   不补的话总账中"判定"一列会时有时无。
  //   `cid` 来自 classify 的返回值，缓存命中的那些没有它（那种情况本来就没调模型，
  //   总账里也没有对应记录，正好不用补）。
  if (p.cid) {
    passFetch('/api/ai-calls/verdict', passJson({
      cid: String(p.cid),
      ts: Number(p.callTs) || 0,          // 用**调用那一刻**，不用"现在"（跨午夜会分家）
      action: p.masked ? 'mask' : 'pass',
      by: String(p.by || ''),
      // 本次依据：把页面那次的 basisTrace 原样带过去，服务端算成
      // `basis` / `basisWhy` 落账（旧字段 `src: 'page'` 已停用）。
      basisTrace: p.basisTrace || null,
      d: typeof p.d === 'number' ? p.d : null,
      c: typeof p.c === 'number' ? p.c : null,
      r: String(p.reason || '').slice(0, 200),
    })).catch(() => {});
  }
}

/* ==================================================================
 * 网页申诉—— 转发给本地服务，并把采纳的结论记下来
 *
 * 判据、提示词、日限额全在服务端（observers/browser/page-appeal.mjs）：
 * 这一端只负责"送过去"和"把结论落到扩展设置里"。两边各有一份的原因和设置同步
 * 一样 —— 服务那份是权威，扩展这份是**当场生效**用的（不然要等一分钟的对账）。
 * ================================================================== */

async function postPageAppeal(m) {
  const ctl = new AbortController();
  // 申诉要过一遍模型（带图那趟是读图模型），1.5 秒那条超时是给配额用的，这里不能用
  const timer = setTimeout(() => ctl.abort(), 120000);
  try {
    const r = await fetch(PASS_SERVICE + '/api/page-correct', {
      ...passJson({
        host: String(m.host || ''),
        url: String(m.url || ''),
        title: String(m.title || ''),
        note: String(m.note || ''),
        image: String(m.image || ''),
        // 页面键（`pageKey()`）由页面算好带上来 —— 服务端不自己算，
        //   `stripTracking`/`shortHash` 只住在 content.js 里。
        //   结论按它存：**只放行这一页、且一周内有效**（由"当天结束"改来）。
        key: String(m.key || ''),
        // 申诉前后类别：网页申诉记「分心内容 → 非分心内容」。
        oldCat: String(m.oldCat || ''),
        wantCat: String(m.wantCat || ''),
        // 申诉窗口：把这一次申诉对应的判定时刻带上，服务端只受理
        // 今天和昨天的。页面上没给就用现在 —— 遮罩当场申诉永远在窗口内。
        ts: Number(m.ts) || Date.now(),
      }),
      signal: ctl.signal,
    });
    const j = await r.json().catch(() => null);
    if (!j) return { error: '服务没回话（HTTP ' + r.status + '）' };
    if (j.accepted && j.verdict) {
      try {
        const v = await chrome.storage.local.get({ pageVerdicts: {} });
        // 只保留**当前仍生效**的条目。判据与读取端（content.js 的 pageVerdictState）
        //   必须一致，否则会出现"本地保留、推回服务、再拉回来"的循环 —— 尤其是此前
        //   写下的**域名级旧记录**（没有 `until`）：它们不生效，也不应在两端来回传递。
        const now = Date.now();
        const map = {};
        for (const [k0, val] of Object.entries(v.pageVerdicts || {})) {
          if (val && val.allow && val.until > now) map[k0] = val;
        }
        // 键用服务端回的那一个（它已经写进 browser-settings.json 了），两边必须一致 ——
        // 拿 m.key 顶上也行，但那样等于假设服务端一个字段都没动过。
        const k = String(j.verdict.key || '');
        if (k) map[k] = j.verdict;
        // 只写本地，用于**当场生效**：服务端在裁决时已写入同一份，扩展不再把
        // pageVerdicts 推回服务端（见 BR_READONLY_FIELDS）。
        await chrome.storage.local.set({ pageVerdicts: map });
      } catch { /* 存不进去只影响"当场生效"，服务那边已经写好了 */ }
    }
    return j;
  } catch (e) {
    return { error: '连不上本地服务：' + ((e && e.message) || '') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 截一张当前标签页**看得见的那一块**。
 *
 * 要 `<all_urls>` 这个 host 权限（manifest 里本来就有，判定网页一直靠它），
 *   没有它这个调用会被浏览器直接拒。
 * 只能截"当前窗口里正在显示的那个标签页"：用户在倒计时的 20 秒里换成别的
 *   标签页的话，截到的会是那一个 —— 所以失败和截错都要如实说，别假装成功。
 */
function captureVisible() {
  return new Promise(resolve => {
    try {
      chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 85 }, (url) => {
        if (chrome.runtime.lastError) {
          return resolve({ code: 'blocked', why: chrome.runtime.lastError.message || '浏览器不让截这一页' });
        }
        resolve(url ? { dataUrl: url } : { code: 'empty', why: '截到的是空的' });
      });
    } catch (e) {
      resolve({ code: 'exception', why: (e && e.message) || '这个浏览器不让截当前页' });
    }
  });
}

/**
 * 记一次"对账成功"的时刻。选项页据此显示"最近一次同步"，
 * 主界面也用它判断"改完要等多久"。
 * 只在**真的问过服务**的分支上调：离线那一趟不算。
 */
function markSynced() {
  try { chrome.storage.local.set({ [BR_SYNC_AT_KEY]: Date.now() }); } catch { /* 存不进去只影响显示 */ }
}

async function syncBrowserSettings(opts) {
  if (!(opts && opts.skipBind)) await ensureRootBinding(true);
  let st;
  try { st = await chrome.storage.local.get([BR_REV_KEY, BR_EPOCH_KEY, ...BR_FIELDS]); }
  catch { return; }
  // **先补推**：本地的改动如果没推上去（service worker 被杀的
  //   那一次丢事件），下面那句"以服务为准、回写本地"会把新值盖掉 —— 那是丢数据。
  //   补推成功之后 BR_PUSHED_KEY 会追平 BR_LOCAL_KEY，就不会再补。
  try {
    const ts = await chrome.storage.local.get([BR_LOCAL_KEY, BR_PUSHED_KEY]);
    if (Number(ts[BR_LOCAL_KEY] || 0) > Number(ts[BR_PUSHED_KEY] || 0)) {
      await pushBrowserSettings();
      st = await chrome.storage.local.get([BR_REV_KEY, BR_EPOCH_KEY, ...BR_FIELDS]);
    }
  } catch { /* 补推失败就按老路走，下一次对账还会再试 */ }

  const rev = Number(st[BR_REV_KEY] || 0);
  const remote = await brFetch('/api/browser-settings?rev=' + rev);
  if (remote.offline) return;
  if (remote.unchanged) {
    // 版本没变也要处理两个总开关：它们住在 settings.json，
    //   改它们不推动浏览器设置的 rev —— 只认 rev 的话，主界面开了「拦截遮罩」
    //   扩展永远收不到。写进存储里，content.js 的 onChanged 会立刻跟上。
    const patch = {};
    if (remote.judgeOn !== undefined) patch.judgeOn = remote.judgeOn;
    if (remote.maskOn !== undefined) patch.maskOn = remote.maskOn;
    // 面板开发者功能开关：服务端写、扩展只读；不进 BR_FIELDS。
    if (remote.panelDev !== undefined) patch.panelDev = remote.panelDev === true;
    // 两个网页门槛住 advanced.json：改它不推动 rev，
    // 所以"没变化"这一支也要把它们同步下来。
    if (remote.distractionFloor !== undefined) patch.distractionFloor = remote.distractionFloor;
    if (remote.confidenceFloor !== undefined) patch.confidenceFloor = remote.confidenceFloor;
    if (remote.siteSampleTrigger !== undefined) patch.siteSampleTrigger = remote.siteSampleTrigger;
    if (remote.siteSampleEvery !== undefined) patch.siteSampleEvery = remote.siteSampleEvery;
    // 新加的站点性质限额：默认值不推动 rev，老扩展只能从这一支拿到。
    if (remote.siteKindDailyCap !== undefined) patch.siteKindDailyCap = remote.siteKindDailyCap;
    if (Object.keys(patch).length) { try { await chrome.storage.local.set(patch); } catch {} }
    markSynced();
    return;
  }

  if (!remote.rev) {
    // 服务里还是空的 —— 第一次对上，把扩展这份推上去。
    // 服务端按「数据根即身份」可能丢弃本次推送，并回传默认设置 + brEpoch；
    // 此时必须以返回值覆盖本地，否则旧名单与旧站点表会在后续推送里回流。
    const patch = {};
    for (const k of BR_FIELDS) if (st[k] !== undefined) patch[k] = st[k];
    const saved = await brFetch('/api/browser-settings', passJson(patch));
    if (!saved.offline && saved.rev) {
      const next = { [BR_REV_KEY]: saved.rev };
      if (saved.brEpoch) {
        next[BR_EPOCH_KEY] = saved.brEpoch;
        for (const k of BR_FIELDS) if (saved[k] !== undefined) next[k] = saved[k];
      }
      try { await chrome.storage.local.set(next); } catch {}
      markSynced();
    }
    return;
  }

  // 服务里有数据 —— 以它为准，回写本地
  const patch = {};
  for (const k of BR_FIELDS) if (remote[k] !== undefined) patch[k] = remote[k];
  // 两个总开关的只读副本：只在下发这一侧回写，**不在 BR_FIELDS 里**，
  // 所以扩展永远不会把它们推回服务。
  if (remote.judgeOn !== undefined) patch.judgeOn = remote.judgeOn;
  if (remote.maskOn !== undefined) patch.maskOn = remote.maskOn;
  if (remote.panelDev !== undefined) patch.panelDev = remote.panelDev === true;
  // 名单时间元数据：和白名单 5 分钟 / 黑名单 24 小时冷静期一起下发。
  // 它们是**单向**的（服务端写、扩展只读），不在 BR_FIELDS 里；推回服务端时会被丢掉。
  if (remote.whitelistMeta !== undefined) patch.whitelistMeta = remote.whitelistMeta;
  if (remote.blacklistMeta !== undefined) patch.blacklistMeta = remote.blacklistMeta;
  patch[BR_REV_KEY] = remote.rev;
  if (remote.brEpoch) patch[BR_EPOCH_KEY] = remote.brEpoch;
  try { await chrome.storage.local.set(patch); } catch {}
  markSynced();
}

async function pushBrowserSettings() {
  if (suppressSettingsPush) return;
  await ensureRootBinding(true);
  const st = await chrome.storage.local.get(BR_FIELDS).catch(() => null);
  if (!st) return;
  const patch = {};
  // 名单不推：它们由服务端写，扩展只读。推上去会被服务端丢掉，
  //   白白多一次 rev 变化；旧版扩展则会被服务端兜底丢掉，提示去主界面修改。
  for (const k of BR_FIELDS) {
    if (!BR_READONLY_FIELDS.has(k) && st[k] !== undefined) patch[k] = st[k];
  }
  const saved = await brFetch('/api/browser-settings', passJson(patch));
  // 只记 rev，不触发 onChanged 的推送分支（这两个键都不在 BR_FIELDS 里）
  if (!saved.offline && saved.rev) {
    try {
      await chrome.storage.local.set({
        [BR_REV_KEY]: saved.rev,
        // 记下"推到哪一刻为止" —— 对账时拿它和 BR_LOCAL_KEY 比，判断要不要补推
        [BR_PUSHED_KEY]: await localChangedAt(),
      });
    } catch {}
  }
}

/** 扩展这边最后一次改设置是什么时候（没改过就是 0）。 */
async function localChangedAt() {
  try { const v = await chrome.storage.local.get(BR_LOCAL_KEY); return Number(v[BR_LOCAL_KEY]) || 0; }
  catch { return 0; }
}

chrome.runtime.onInstalled.addListener(() => syncBrowserSettings());
/* ── 副服务镜像（空态副本验收用）────────────────────────
 * 主服务（默认 8080）照常承担全部业务：判定、上报、放行、设置同步都不动。
 * 副服务只收一条「拉设置」心跳，用来让空态副本记录 pullers —— 新手引导第 3 步
 * 「扩展曾连接」的判据。响应整包丢弃，不写本地任何字段。
 * 设置：chrome.storage.local.set({ foxusServiceMirror: 'http://127.0.0.1:8081' })
 * 清除：chrome.storage.local.remove('foxusServiceMirror')
 */
let MIRROR_SERVICE = '';
function pingMirror() {
  if (!MIRROR_SERVICE) return;
  try {
    chrome.storage.local.get([BR_REV_KEY], o => {
      const rev = Number((o && o[BR_REV_KEY]) || 0);
      fetch(MIRROR_SERVICE + '/api/browser-settings?rev=' + rev, { cache: 'no-store' })
        .then(r => r.text())            // 必须读完，否则连接可能被提前回收
        .catch(() => { /* 副服务没开就静默 */ });
    });
  } catch { /* 忽略 */ }
}
try {
  chrome.storage.local.get('foxusServiceMirror', o => {
    if (o && o.foxusServiceMirror) {
      MIRROR_SERVICE = String(o.foxusServiceMirror).replace(/\/+$/, '');
      pingMirror();
    }
  });
} catch { /* 读取失败就不启用 */ }

chrome.runtime.onStartup.addListener(() => syncBrowserSettings());
// 幂等：service worker 每次被唤醒都会走到这儿，重复 create 只会刷新周期
// 周期 30 秒：Chrome MV3 的最小周期为 30 秒，更小会被钳回。
//   真正的即时性靠"用到时同步"（content.js 判前 10 秒触发一次），这里只是兜底。
chrome.alarms.create('br-settings-sync', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'br-settings-sync') {
    syncBrowserSettings();
    pingMirror();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (BR_FIELDS.some(k => k in changes)) pushBrowserSettings();
});
// 切标签页时顺手对一次账 —— alarms 最快也得一分钟，用户在控制台改完
// 回到浏览器，多半等不了那么久。监听 onActivated 不需要 tabs 权限
//（只有读某个标签的 url 才需要）。
chrome.tabs.onActivated.addListener(() => { syncBrowserSettings(); pingMirror(); });

/* ── 锁屏：强制结算网页访问段────────────────────────────
 * 锁屏不一定让浏览器触发 blur / visibilitychange（浏览器在前台时尤其如此），
 * 内容脚本自己看不到系统锁屏。用 chrome.idle 的 locked 状态，广播给所有标签页。
 * 只处理 locked；idle（人没动）不算离开页面 —— 看文章本来就可以不动。
 */
function broadcastToTabs(msg) {
  try {
    chrome.tabs.query({}, tabs => {
      for (const t of tabs || []) {
        if (!t || !t.id) continue;
        try {
          chrome.tabs.sendMessage(t.id, msg, () => { void chrome.runtime.lastError; });
        } catch { /* 没有内容脚本的标签页忽略 */ }
      }
    });
  } catch { /* idle/tabs 不可用就只靠页面事件 */ }
}
try {
  if (chrome.idle && chrome.idle.onStateChanged) {
    chrome.idle.onStateChanged.addListener(state => {
      if (state === 'locked') {
        bgFlushVisit(Date.now(), true);          // 后台自己记的那一段
        broadcastToTabs({ type: 'system-locked' }); // 内容脚本记的那一段
      }
    });
  }
} catch { /* 老环境没有 idle */ }

/* ── 后台网页访问段────────────────────────────────────────
 *
 * 内容脚本注入不到的标签页（chrome://、edge://、扩展页、PDF、扩展重载前
 * 已打开的普通网页）由后台按**活动标签页**记录。内容脚本在的标签页一律
 * 让内容脚本写：切标签时先发 `visit-ping`，有响应就停掉后台的。
 *
 * MV3 的 service worker 会被回收，所以：
 *   · 状态存 chrome.storage.session，醒来后恢复；
 *   · 心跳用 chrome.alarms（最短 30 秒，这里用 1 分钟）。
 */
const BG_VISIT_ALARM = 'web-visit-heartbeat';
const BG_VISIT_HB_MS = 60000;
let bgVisit = null;

function bgSetVisit(v) {
  bgVisit = v;
  try {
    chrome.storage.session.set({ bgVisit: v }, () => { void chrome.runtime.lastError; });
  } catch { /* 没有 session storage 就只放内存 */ }
}
function bgHostOf(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
}

/* ── 后台自己记的访问段也要给依据────────────────────────────
 *
 * 此前只有 PDF 一档提供 basisTrace，其余写 null，服务端兜底为
 * `fallback-no-verdict`：同一个本地开发页面，内容脚本写 `builtin-local-file`，
 * 后台这一路写“无结论”，两套状态机各记一段。
 *
 * 形状必须与服务端 `buildBasisTrace()` 的入参一致（它只读这六个字段）。
 * 判据与 content.js 的 `isLocalDevHost` 保持同一份口径（那是唯一权威）；改这里时两边一起改。
 */
const LOCAL_FILE_BT = {
  btVersion: 2, btSide: 'page',
  hits: { user: null, builtin: { ruleId: 'local-file' }, rule: null },
  call: 'none', reuse: 'none', subject: '',
};
const NO_VERDICT_BT = {
  btVersion: 2, btSide: 'page',
  hits: { user: null, builtin: null, rule: null },
  call: 'none', reuse: 'none', subject: 'no-verdict',
};
function bgIsLocalDevHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0.0.0.0') return true;
  if (h.endsWith('.local')) return true;
  const p = h.split('.');
  if (p.length === 4 && p.every(x => /^\d+$/.test(x))) {
    const a = Number(p[0]), b = Number(p[1]);
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}
function bgBasisTraceOf(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol === 'file:') return LOCAL_FILE_BT;
    if (bgIsLocalDevHost(u.hostname)) return LOCAL_FILE_BT;
  } catch { /* 畸形地址按无结论处理 */ }
  return NO_VERDICT_BT;
}

/* ── PDF 文档────────────────────────────────────────
 *
 * 浏览器打开的 PDF 文档**注入不了内容脚本**（Chrome 的 PDF 查看器是内置页），
 * 从前这种标签页只会记访问段、没有任何判定行 —— Day 时间线上这一段是空白。
 * PDF 按「本地文件」同一口径处理：**直接算工作**（不调 AI、不拦）。
 *
 * 判据只看地址（拿不到 content-type，也不该为它多开权限）：
 *   · 路径以 .pdf 结尾 —— aclanthology.org/2024.acl-long.345.pdf
 *   · 本地打开的 PDF（file://）：内容脚本不一定能在每个 PDF 查看器中注入，
 *     缺少它时该标签页只剩窗口情节，没有任何判定行。
 *     `bgStartVisit` 只在**两次 ping 都没人应**时才走到这里，所以不会和内容脚本重复。
 *   · arXiv 的 /pdf/<id> —— arxiv.org/pdf/2410.18417（这份不带后缀）
 *     `/pdf/` 只认 arXiv：网站自己用这个路径段做普通页面的话，误判成 PDF
 *       会把一屏网页算成工作（漏拦），所以不按通用路径放开。
 * 依据码沿用 `local-file`：语义就是「文档文件，不是网页」，
 * 服务端算成 `builtin-local-file`，Day 侧按工作继承（见 episode-kind / inherit-of）。
 * 只在**前台**报（bgHandleActiveTab 已经确认窗口聚焦）；服务端还会再核对一遍
 *   （pageRowWorthLogging），后台标签页的 PDF 不会落判定行。
 */
// 依据（形状）：本地文件规则 → 服务端算成 builtin-local-file。
// 判定行与访问段用同一份 —— 两处写不一样的值会让依据码互相打架。
const PDF_BT = {
  btVersion: 2, btSide: 'page',
  hits: { user: null, builtin: { ruleId: 'local-file' }, rule: null },
  call: 'none', reuse: 'none', subject: '',
};
function isPdfUrl(u) {
  try {
    const x = new URL(String(u || ''));
    const p = x.pathname.toLowerCase();
    // 本地文件：只看扩展名；没有域名，也不做 arXiv 规则。
    if (x.protocol === 'file:') return /\.pdf$/.test(p);
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return false;
    if (/\.pdf$/.test(p)) return true;
    return /(^|\.)arxiv\.org$/.test(x.hostname.toLowerCase()) && /^\/pdf\/[^/]+/.test(p);
  } catch { return false; }
}
/** 地址最后一段（解码后）—— 本地 PDF / 无标题页面拿它当标题兜底。 */
function titleOfUrl(u) {
  try { return decodeURIComponent(String(u || '').split('/').pop() || ''); } catch { return ''; }
}
function reportPdfJudgement(tab, now) {
  const url = String((tab && tab.url) || '');
  if (!url) return;
  const key = 'page\u0000' + bgHostOf(url) + '\u0000' + url.slice(0, 200);
  const title = String((tab && tab.title) || '').slice(0, 80) || titleOfUrl(url).slice(0, 80);
  // **不按 URL 去重**：同一份 PDF 只在首次打开时写一行、第二次没有判定行时，
  //   Day 在该区间没有依据。重复由 bgVisit 状态机阻挡：同一标签页、同一地址
  //   连续停留不会重复 startVisit。
  passFetch('/api/decisions', passJson({ items: [{
    writtenAt: now,
    fgAt: now,
    // 前台快照：`bgCheckFocus` 已确认窗口聚焦、这是活动标签页，
    // 和内容脚本的可见 + 有焦点同义。服务端核对失败时靠它保留这一行。
    fgSeen: 1,
    app: browserProcName(),
    cls: '',
    title,
    key,
    action: 'pass',
    siteKind: '',
    dSeen: null,
    cSeen: null,
    r: '',
    decidedAt: now,
    host: bgHostOf(url),
    url: url.slice(0, 300),
    basisTrace: PDF_BT,
  }] })).catch(() => {});
}

function bgStartVisit(tab, windowId, now = Date.now()) {
  const url = String((tab && tab.url) || '');
  if (!url) return;
  const pdf = isPdfUrl(url);
  if (pdf) reportPdfJudgement(tab, now);
  bgSetVisit({
    tabId: tab.id,
    windowId,
    id: now + '-' + shortHash(url) + '-tab',   // 后缀区分：内容脚本写的没有 -tab
    seq: 1,
    startAt: now,
    url,
    pdf,
    host: bgHostOf(url),
    // 本地 PDF / 无标题页：标签标题可能为空，用地址最后一段兜底（与判定行同一口径）。
    title: String((tab && tab.title) || '').trim()
      || (pdf ? titleOfUrl(url) : ''),
    app: browserProcName(),
  });
}
function bgFlushVisit(now = Date.now(), final = true) {
  if (!bgVisit) return;
  if (now <= bgVisit.startAt) { if (final) bgSetVisit(null); return; }
  const msg = {
    startAt: bgVisit.startAt,
    writtenAt: now,
    leaveTs: now,
    visitId: bgVisit.id,
    seq: bgVisit.seq,
    title: bgVisit.title,
    url: bgVisit.url,
    host: bgVisit.host,
    app: bgVisit.app || browserProcName(),
    final: final ? 1 : 0,
    // 结论快照：后台记的段只有 PDF 有结论（本地文件规则 → 工作），
    // 其余（chrome://、扩展页…）没有判定，恒写空值（见 dev/数据字段总表.md §0.1）。
    pageAction: bgVisit.pdf ? 'pass' : '',
    pageD: null,
    pageC: null,
    decidedAt: 0,
    // 依据：与判定行同一份。后台这一路没有内容脚本的结论，
    // 但确定性规则（本地文件 / 本地开发地址）照样要写对。
    basisTrace: bgVisit.pdf ? PDF_BT : bgBasisTraceOf(bgVisit.url),
  };
  passFetch('/api/web-visit', passJson(msg)).catch(() => {});
  if (final) { bgSetVisit(null); return; }
  const next = { ...bgVisit, seq: bgVisit.seq + 1, startAt: now };
  bgSetVisit(next);
}
function bgPing(tabId, cb) {
  let done = false;
  // 超时 700ms（原 250ms）：重页面首帧繁忙时内容脚本无法应答，会被误判为
  // “没有内容脚本”，后台另起一段同时记录，造成访问段重叠。
  const timer = setTimeout(() => { if (!done) { done = true; cb(false); } }, 700);
  try {
    chrome.tabs.sendMessage(tabId, { type: 'visit-ping' }, r => {
      void chrome.runtime.lastError;
      if (done) return;
      done = true;
      clearTimeout(timer);
      cb(!!(r && r.ok));
    });
  } catch {
    if (!done) { done = true; clearTimeout(timer); cb(false); }
  }
}
function bgHandleActiveTab(tab, windowId) {
  if (!tab || !tab.id || !tab.url) { bgFlushVisit(Date.now(), true); return; }
  // 切页时先结算**上一页**的后台访问段。
  // PDF / chrome:// 这类没有内容脚本的页面只能靠后台记录访问段；若在切到有内容脚本的
  // 页面时被 bgDropVisit 一并清除，会出现 PDF 有判定行、没有访问段的结果。
  if (bgVisit && bgVisit.tabId !== tab.id) bgFlushVisit(Date.now(), true);
  // 两次确认：第一次无应答可能是页面繁忙，不代表没有内容脚本；一次无应答就另起一段
  //   会与内容脚本自己的访问段重叠。
  bgPing(tab.id, hasContent => {
    if (hasContent) { bgDropVisit(tab.id); return; }
    bgPing(tab.id, hasContent2 => {
      if (hasContent2) { bgDropVisit(tab.id); return; }
      bgTrackActiveTab(tab, windowId);
    });
  });
}
/** 内容脚本确认存在 → 后台这一段整段作废、不落盘。
 *  若此处 flush，会把“没有结论”的重复段写入流水，Day 会拿到同一区间的两条矛盾
 *  访问段（一条有结论、一条 fallback-no-verdict）。
 *  只丢弃**指定标签页**那一段：其他标签页的后台段可能是唯一记录（PDF）。 */
function bgDropVisit(tabId) {
  if (bgVisit && (!tabId || bgVisit.tabId === tabId)) bgSetVisit(null);
}
/** 后台起了一段之后再看一眼内容脚本（5 秒）。重页面首帧可能两次 ping 都超时，
 *  等页面空下来就能答话 —— 这时把后台这段丢掉，别和内容脚本重叠。 */
function bgRecheckContent(tabId) {
  setTimeout(() => {
    // 只丢**这一页**那段：5 秒里可能已经切到别的标签页了。
    bgPing(tabId, ok => { if (ok) bgDropVisit(tabId); });
  }, 5000);
}
function bgTrackActiveTab(tab, windowId) {
  const now = Date.now();
  if (bgVisit && bgVisit.tabId === tab.id) {
    const url = String(tab.url || '');
    const title = String(tab.title || '');
    if (url !== bgVisit.url || title !== bgVisit.title) {
      bgFlushVisit(now, true);
      bgStartVisit(tab, windowId, now);
      bgRecheckContent(tab.id);
      return;
    }
    if (now - bgVisit.startAt >= BG_VISIT_HB_MS) bgFlushVisit(now, false);
    return;
  }
  bgFlushVisit(now, true);
  bgStartVisit(tab, windowId, now);
  bgRecheckContent(tab.id);
}
function bgCheckFocus() {
  try {
    chrome.windows.getLastFocused(w => {
      if (!w || w.id == null || !w.focused) { bgFlushVisit(Date.now(), true); return; }
      chrome.tabs.query({ active: true, windowId: w.id }, t => {
        const tab = t && t[0];
        if (!tab) { bgFlushVisit(Date.now(), true); return; }
        bgHandleActiveTab(tab, w.id);
      });
    });
  } catch { bgFlushVisit(Date.now(), true); }
}

try {
  chrome.tabs.onActivated.addListener(info => {
    chrome.windows.get(info.windowId, w => {
      if (!w || !w.focused) return;
      chrome.tabs.get(info.tabId, tab => bgHandleActiveTab(tab, info.windowId));
    });
  });
  chrome.windows.onFocusChanged.addListener(id => {
    if (id === chrome.windows.WINDOW_ID_NONE) { bgFlushVisit(Date.now(), true); return; }
    bgCheckFocus();
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    // 导航到新页面：不继承上一页的静音记录与到期登记（新页面由它自己的遮罩/放行决定）。
    if (changeInfo.url) {
      const rec = mutedByUs.get(tabId);
      mutedByUs.delete(tabId);
      forgetPassEnd(tabId);
      if (rec && !rec.wasMuted) chrome.tabs.update(tabId, { muted: false });
    }
    if (!bgVisit || bgVisit.tabId !== tabId) return;
    if (!changeInfo.url && !changeInfo.title) return;
    bgCheckFocus();
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    mutedByUs.delete(tabId);
    forgetPassEnd(tabId);
    if (bgVisit && bgVisit.tabId === tabId) bgFlushVisit(Date.now(), true);
  });
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg && msg.type === 'visit-hello') {
      // 内容脚本在自己那一帧报到：后台若已有该段记录，属于重复，直接丢弃。
      if (bgVisit && sender.tab && bgVisit.tabId === sender.tab.id) bgDropVisit();
    }
  });
  chrome.alarms.create(BG_VISIT_ALARM, { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener(a => {
    if (a.name === BG_VISIT_ALARM) bgCheckFocus();
  });
  // service worker 醒来：恢复上次的访问段，再按当前活动标签页校正。
  chrome.storage.session.get('bgVisit', r => {
    const startedAt = Number(r && r.bgVisit && r.bgVisit.startAt || 0);
    if (r && r.bgVisit && Date.now() - startedAt < 10 * 60 * 1000) {
      bgVisit = r.bgVisit;
    }
    bgCheckFocus();
  });
} catch { /* 老环境没有这些 API */ }

/* ==================================================================
 * 消息入口
 * ================================================================== */

// 标签静音记录：遮罩出现时静音整个标签，撤罩/放行时按原状态恢复。
// 只记**我们改过**的标签；用户自己静音的标签，放行后要还原成静音，不能替他取消。
const mutedByUs = new Map();   // tabId → { wasMuted, at }

// 标签静音防取消：用户点标签栏上的喇叭图标可以手动解除静音，
// Chromium 没有"锁死静音"的 API —— 只能发现被取消后立刻再静音。
// 只对**我们主动静音**的标签生效（`mutedByUs` 有记录）；用户自己静音的标签不动。
//   我们自己设置时 reason='extension'，不会自触发。
// 防不住系统级：音量合成器静音整个浏览器、调低系统音量、关标签、退出浏览器。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const mi = changeInfo && changeInfo.mutedInfo;
  if (!mi || mi.muted !== false || mi.reason !== 'user') return;
  if (!mutedByUs.has(tabId)) return;
  chrome.tabs.update(tabId, { muted: true });
});

// 临时放行到期：页面可能被浏览器冻结（最小化 / 节省内存），
// 页面里的 setTimeout 不会跑 —— 到期由后台 alarm 保底：先静音，再通知页面重判。
chrome.alarms.onAlarm.addListener(a => {
  if (!a.name.startsWith('pass-end:')) return;
  const id = Number(a.name.slice('pass-end:'.length));
  if (!id) return;
  forgetPassEnd(id);            // 触发后清掉登记，避免启动时重建
  chrome.tabs.get(id, t => {
    if (chrome.runtime.lastError || !t) return;
    const was = !!(t.mutedInfo && t.mutedInfo.muted);
    if (!mutedByUs.has(id)) mutedByUs.set(id, { wasMuted: was, at: Date.now(), byPass: true });
    chrome.tabs.update(id, { muted: true });
    // 页面从冻结恢复时会收到；处理不到也没关系，静音已经生效
    chrome.tabs.sendMessage(id, { type: 'pass-ended' }, () => void chrome.runtime.lastError);
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  // 扩展设置页保存后主动叫后台推一次。
  // "改了不同步"的主因是只靠 onChanged 隐式触发，该事件会丢。
  // 「立即同步」：内容脚本判前触发、面板上的「同步设置」都走这条。
  // 回最近一次成功对账的时刻，面板直接显示。
  // push-settings 那条消息随扩展设置页一起删了：现在只有这一处
  //   主动叫后台推，其余靠 storage.onChanged（见下面的监听）。
  if (msg.type === 'sync-now') {
    syncBrowserSettings()
      .then(async () => {
        const v = await chrome.storage.local.get(BR_SYNC_AT_KEY).catch(() => ({}));
        sendResponse({ ok: true, at: Number(v[BR_SYNC_AT_KEY]) || 0 });
      })
      .catch(e => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }


  // 网页访问段：内容脚本的前台状态机每 500ms 检查、变化才发。
  if (msg.type === 'report-visit') {
    const visit = msg.visit;
    if (!visit || typeof visit !== 'object') {
      sendResponse({ error: 'visit 不是一个对象' });
      return;
    }
    // 内容脚本活着并报了一段 → 后台自己那一段整段作废。
    //   ping 超时误判时两套状态机会一直各记各的、直到切标签页；
    //   直接丢弃而非 flush：重复段没有结论，写入只会与真实结论冲突。
    if (bgVisit && sender && sender.tab && bgVisit.tabId === sender.tab.id) bgDropVisit();
    // `app` 统一在这里补：内容脚本不自己算进程名，
    // 后台才是唯一知道浏览器种类的地方。值要和原始记录里的 `app` 一致
    // （原始记录的进程名就是这个：`msedge` / `chrome` / `firefox`）。
    passFetch('/api/web-visit', passJson({ ...visit, app: browserProcName() }))
      .then(r => sendResponse(r))
      .catch(() => sendResponse({ offline: true }));
    return true;
  }

  // 工具站复核：内容脚本在"某域名 24 小时内真实调用 >10 次"时来问一次。
  // 服务端要跑一次模型（最多 30 秒），所以**不能用 passFetch 那 1.5 秒的超时**。
  if (msg.type === 'tool-site-propose') {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    fetch(PASS_SERVICE + '/api/tool-site-propose', {
      ...passJson({ host: String(msg.host || ''), title: String(msg.title || '').slice(0, 120) }),
      signal: ctl.signal,
    }).then(r => r.json())
      .then(j => sendResponse(j || { ok: false, why: '服务没回话' }))
      .catch(() => sendResponse({ ok: false, why: '本地服务没开' }))
      .finally(() => clearTimeout(timer));
    return true;                   // 异步回
  }

  // 工具站候选作废：内容脚本在"该站出现拦截、累积数据清零"时来删候选，
  // 免得控制台上还挂着红点，用户一点确认就把出过拦截的站永久免判了。
  if (msg.type === 'tool-site-drop') {
    passFetch('/api/tool-site-drop', passJson({ host: String(msg.host || '') }))
      .then(sendResponse).catch(() => sendResponse({ offline: true }));
    return true;                   // 异步回
  }

  // ── 放行配额（三个都走本地服务，和桌面端同一份）──
  // 标签静音：遮罩出现 → 静音整个标签；撤罩/放行 → 按原状态恢复。
  // 覆盖 detached audio / WebAudio / iframe / Shadow DOM 里的播放器 —— 页面脚本拿不到
  // 那些播放对象，只有标签级静音管得住（网易云网页就是这一类）。
  if (msg.type === 'tab-mute' && sender.tab) {
    const id = sender.tab.id;
    if (msg.on) {
      chrome.tabs.get(id, (t) => {
        if (chrome.runtime.lastError || !t) return;
        if (!mutedByUs.has(id)) {
          mutedByUs.set(id, { wasMuted: !!(t.mutedInfo && t.mutedInfo.muted), at: Date.now() });
        }
        chrome.tabs.update(id, { muted: true });
      });
    } else {
      const rec = mutedByUs.get(id);
      mutedByUs.delete(id);
      chrome.tabs.update(id, { muted: rec ? rec.wasMuted : false });
    }
    sendResponse({ ok: true });
    return true;
  }

  // 临时放行登记（持久化）：页面说一声就建 alarm。
  if (msg.type === 'temp-pass-end' && sender.tab) {
    rememberPassEnd(sender.tab.id, Number(msg.until) || 0);
    sendResponse({ ok: true });
    return true;
  }

  // 前台变化长轮询：「本次放行」用。挂起最多 25 秒，前台一变就返回；
  // 不能用 passFetch —— 它 2.5 秒就 abort，长轮询会被当成离线。
  if (msg.type === 'foreground-watch') {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    fetch(PASS_SERVICE + '/api/foreground-watch?timeout=' + (Number(msg.timeout) || 25000),
          { signal: ctl.signal })
      .then(r => (r.ok ? r.json() : { offline: true }))
      .catch(() => ({ offline: true }))
      .finally(() => clearTimeout(timer))
      .then(sendResponse);
    return true;                   // 异步回
  }
  if (msg.type === 'pass-get') {
    passFetch('/api/pass?target=' + encodeURIComponent(msg.target || ''))
      .then(sendResponse).catch(() => sendResponse({ offline: true }));
    return true;
  }
  if (msg.type === 'pass-use') {
    const tabId = sender.tab && sender.tab.id;
    passFetch('/api/pass', passJson({ kind: msg.kind, target: msg.target || '' }))
      .then(r => {
        // 定时放行：服务已回到期时刻，后台直接登记静音，不等页面再发一条消息。
        const until = Number(r && r.state && r.state.tempUntil) || 0;
        if (tabId && until > Date.now()) rememberPassEnd(tabId, until);
        sendResponse(r);
      })
      .catch(() => sendResponse({ offline: true }));
    return true;
  }
  if (msg.type === 'pass-merge') {
    // 开页面时跑一次：把离线期间用掉的次数并上去，顺带拿回这个目标的临时放行
    passFetch('/api/pass/merge', passJson({ used: msg.used || {},
      resetAt: Number(msg.resetAt) || 0, target: msg.target || '' }))
      .then(sendResponse).catch(() => sendResponse({ offline: true }));
    return true;
  }

  // ── 用量对账 ──
  //  选项页打开「API 与花费」时调一次：把服务那份权威的账拉回来再画表。
  //  不先对一次的话，重装（或换目录）之后那里会显示"还没有调用记录" —— 而账其实在服务那边存着。
  //  要等它跑完再回复：选项页是拿到回复才画表的。
  if (msg.type === 'usage-sync') {
    doSyncUsage().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;                        // 异步回复
  }

  if (msg.type === 'classify') {
    classify(msg.payload || {})
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ error: String(err) }));
    return true; // 告诉浏览器"我会异步回话"
  }

  // ── 网页申诉──────────────────────────────────────
  //  必须由后台转发：内容脚本的 fetch 算**页面的**跨域请求，本地服务不发 CORS 头，
  //    会被浏览器拦下来（和放行配额同一个理由，见上面 PASS_SERVICE 那段）。
  //  裁决在服务端（observers/browser/page-appeal.mjs）：它问一次模型，采纳了就把
  //  「这一页七天内放行」写进浏览器设置（键是页面，不是域名）。
  //  这里拿回结果之后**自己也写一份**
  //  chrome.storage —— 不用等那一分钟一次的对账，当场就生效；而上面那个
  //  storage.onChanged 会把它推回服务，两边最终一致。
  // 申诉额度预检：点「申诉」时先问服务，耗尽就不打开表单。
  if (msg.type === 'appeal-cap') {
    fetch(PASS_SERVICE + '/api/appeal-cap')
      .then(r => r.json())
      .then(sendResponse)
      .catch(() => sendResponse(null));
    return true; // 异步回话
  }

  // 申诉额度弹窗的跳转出口：在新标签页打开主界面的「用量与限额」。
  if (msg.type === 'open-usage') {
    chrome.tabs.create({ url: PASS_SERVICE + '/v2#usage' });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'page-appeal') {
    postPageAppeal(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: String((err && err.message) || err) }));
    return true; // 异步回话
  }

  // ── 截一张当前画面（网页申诉当证据用）────────────────────────────
  //  抓之前内容脚本已经把遮罩、申诉面板、倒计时角标都收掉了，
  //  所以截到的是**页面本来的样子**。
  if (msg.type === 'capture-tab') {
    captureVisible().then(sendResponse);
    return true; // 异步回话
  }

  // 面板成绩单：命中 / 后台缓存各报一次，读的时候一把取回。
  if (msg.type === 'verdict-hit') {
    bumpTally('hits', () => sendResponse({ ok: true }));
    return true;                   // 异步回
  }
  if (msg.type === 'verdict-cached') {
    bumpTally('cached', () => sendResponse({ ok: true }));
    return true;                   // 异步回
  }
  if (msg.type === 'verdict-bump') {
    // 一次写多格：AI 缓存命中要同时记 hits 与 cached，分两条消息会丢一笔。
    const fields = (Array.isArray(msg.fields) ? msg.fields : [])
      .filter(f => f === 'hits' || f === 'cached');
    if (!fields.length) { sendResponse({ ok: false }); return; }
    bumpTallyFields(fields, () => sendResponse({ ok: true }));
    return true;                   // 异步回
  }
  if (msg.type === 'verdict-tally') {
    readTally((t) => sendResponse(t));
    return true;                   // 异步回
  }

  // 服务存活探针：遮罩期间内容脚本每 2 秒催一次，单飞去重。
  if (msg.type === 'service-check') {
    checkService().then((ok) => sendResponse({ ok }));
    return true;                   // 异步回
  }

  if (msg.type === 'report-judgement') {
    reportPageJudgement(msg.rec);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'judge-pending') {
    reportPagePending(msg.rec);
    sendResponse({ ok: true });
    return;
  }

});
