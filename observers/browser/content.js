/**
 * Browser Observer · 抓取层
 * 运行环境：隔离环境（ISOLATED）—— 看不到网页的 JS 变量，但能操作 DOM。
 *
 * 设计思路（v0.2 之后重写）：
 *   旧写法问的是"B站把标题存在哪个字段里"，所以每换一个网站、换一种页面就要重写一遍。
 *   新写法问的是"对下面这张 schema 里的每个字段，这个页面上能拿到的、最可信的值是什么"。
 *
 *   schema 与网站无关：
 *     标题 / 作者 / 分类 / 标签 / 简介 / 正文 / 时长 / 发布时间 / 作者简介 / 内容ID
 *
 *   值从六个来源汇集，每个来源给一个可信度分数，同一个字段取分最高的：
 *     ① 页面数据对象  网页自己的 JS 变量（最准，但不是每个站都有）
 *     ② meta 标签     写给搜索引擎的，跨站通用
 *     ③ 页面内嵌结构  ld+json 结构化数据，跨站通用
 *     ④ 站点选择器    针对已知网站的精选选择器（捷径，命中率高但会随改版失效）
 *     ⑤ 通用启发式    只看 DOM 结构，不看网站（兜底，任何页面都能用一点）
 *
 *   最后一个来源是关键：它让系统在完全陌生的网页上也能拿到东西，而不是白屏。
 */
(() => {
  'use strict';

  const CHANNEL = 'focus-demo';
  const ROOT_ID = 'focus-demo-root';
  // 版本标记，显示在面板标题上，用于确认浏览器内运行的是否为最新代码。
  // 重载扩展不会重新注入已打开的标签页：须重载扩展并刷新网页。
  // 修改本文件时同步更新该编号。
  const BUILD = 'b378';
  const STATE_TIMEOUT = 8000;
  // 各阶段上限：阶段不同，合理耗时不同。
  //   · 存储读取：本地 chrome.storage，正常低于 100 ms；卡住就按默认值继续。
  //   · 站点类别：只读域名和标题，正常远低于 2 秒；超时就当作没类别，继续走后续规则。
  //   · 整趟：采集 + AI + 收尾，防止多个阶段依次叠加。
  //   · AI：后台模型 20 秒，留 5 秒收尾。
  const STORAGE_TIMEOUT = 3000;
  const SITE_KIND_TIMEOUT = 10000;
  const RUN_DEADLINE_MS = 35000;
  const ASK_AI_TIMEOUT = 25000;

  /**
   * 可以在面板上当场调整的设置，存进扩展自己的本地存储，刷新页面也不丢。
   * 之所以做成可调而不是写死：迭代期要反复试"正文取多少字合适"，
   * 每试一次都改代码、重载扩展、刷新页面，太慢了。
   */
  const DEFAULT_SETTINGS = {
    mainTextMax: 1500, // 正文最多取多少字
    focusOn: false, // 专注模式开关。没开就全部放行。
    whitelist: [], // 白名单域名
    blacklist: [], // 黑名单域名
    // 名单时间元数据（服务端写、这里只读）：
    //   whitelistMeta[域名] = { effectiveAt, ... } —— 加入白名单后 5 分钟才生效
    //   blacklistMeta[域名] = { removeAt, ... }    —— 黑名单删除后 24 小时才落地
    // 没有元数据的条目 = 老数据，视为立即生效。
    whitelistMeta: {},
    blacklistMeta: {},
    focusGoal: '', // 用户这次专注想做什么，作为 AI 的参考
    userContext: '', // 用户自己划的边界（做与不做），进页判定提示词
    // 站点类别表：域名 → { kind, scope, paths, by, at, reason, confidence }。
    // kind 是六类之一（work / life / trade / entertain / mixed / unknown，见 site-kind.js）。
    // 留空只是兜底：名单只有一份，存在扩展设置里，判过的站首次访问时问一次 AI 并写回。
    siteKinds: {},
    // 工具站名单（b148）：域名 → { paths, by, reason, at, declined }。
    // **paths 空数组 = 整站免判**。b149 起接入 rulesBeforeContent：命中不抓正文、不调 AI。
    toolSites: {},
    // 工具站候选与采样开关
    toolSiteProposals: {},
    toolSiteSampling: true,
    siteSampleTrigger: 11,
    siteSampleEvery: 5,
    // 网页申诉的结论：
    //   pageKey（当前地址去追踪参数后的哈希）→ { allow, by:'user', at, until, host, reason, url, note }。
    // 来源只有一个：用户在遮罩上申诉、AI 裁定采纳（服务端 observers/browser/page-appeal.mjs）。
    // 和 siteKinds **不是一回事**：那个说的是"这个站属于哪一类"，这个说的是
    //   "**这一页**七天内放行"。判定时先查这一份（见 rulesBeforeContent 第 2.5 条）。
    pageVerdicts: {},
    confidenceFloor: 0.6, // AI 的把握低于这个值就不拦
    distractionFloor: 0.6, // AI 给的分心分低于这个值就不拦
    // 两个总开关的**只读副本**（服务经 background 下发，扩展不写回）：
    //   judgeOn = 「判定模式」（settings.observeOn）；false 时服务已把 focusOn 压成 false。
    //   maskOn  = 「拦截遮罩」。false 时判定照做、流水照记，但**不弹拦截层**（网页与桌面一致）。
    judgeOn: true,
    maskOn: true,
    // 页面小按钮默认收起：一进页面不再自动展开大面板，
    // 只留右下角那颗胶囊；收起时胶囊里显示状态与结论，下方两行是判定文案与站点性质。
    // 最近一次改动存 `panelUiPrefs`（见下面），不在这里。
    // 开发者面板功能：主界面进入/退出开发者模式时写
    // browser-settings.json，扩展只读。false 时普通菜单只留「重新抓取」，
    // 诊断日志与「同步设置」「复制诊断报告」都不渲染。
    panelDev: false,
  };
  let settings = { ...DEFAULT_SETTINGS };

  /**
   * 「判定模式」= 主界面顶部那个总开关（`observeOn`），经服务下发成 `judgeOn`。
   * 扩展面板上的开关改成**只读显示**，判定开关只剩主界面这一处。
   * 与本地 `focusOn` 的关系：`focusOn` 是旧的面板开关，已不再决定判定；
   *   保留字段只为不破坏已有存储与同步，代码里不再读它。
   */
  const judgeModeOn = () => settings.judgeOn !== false;

  /**
   * 带 3 秒上限的本地存储读取。
   *
   * `chrome.storage.local.get` 通常在几十毫秒内返回；超时后判定链不得在此阻塞。
   * 超时按调用方给的默认值继续，宁可少读一份旧数据，也不让面板停在「抓取中」。
   * 回调只执行一次；晚到的真实结果直接丢掉。
   */
  function storageGet(defaults, cb) {
    let done = false;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      cb && cb(v || defaults);
    };
    timer = setTimeout(() => finish(defaults), STORAGE_TIMEOUT);
    try {
      chrome.storage.local.get(defaults, (v) => {
        void chrome.runtime.lastError;
        finish(v);
      });
    } catch {
      finish(defaults);
    }
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        storageGet(DEFAULT_SETTINGS, (v) => {
          settings = { ...DEFAULT_SETTINGS, ...(v || {}) };
          resolve();
        });
      } catch {
        resolve(); // 拿不到就用默认值，不影响使用
      }
    });
  }

  /**
   * 面板 UI 的两个默认状态：只记最近一次改动，所有页面共用一份，
   * 键为 `panelUiPrefs`。
   */
  const PANEL_UI_KEY = 'panelUiPrefs';
  let panelPrefs = { collapsed: true, diagOpen: false };
  function savePanelPrefs() {
    try { chrome.storage.local.set({ [PANEL_UI_KEY]: { ...panelPrefs } }); } catch { /* 存不进去只影响下次 */ }
  }
  function applyPanelPrefs(p) {
    if (!p || typeof p !== 'object') return false;
    let changed = false;
    if (p.collapsed === true || p.collapsed === false) {
      if (panelPrefs.collapsed !== p.collapsed) { panelPrefs.collapsed = p.collapsed; changed = true; }
    }
    if (p.diagOpen === true || p.diagOpen === false) {
      if (panelPrefs.diagOpen !== p.diagOpen) { panelPrefs.diagOpen = p.diagOpen; changed = true; }
    }
    return changed;
  }
  function loadPanelPrefs() {
    return new Promise((resolve) => {
      try {
        storageGet({ [PANEL_UI_KEY]: null }, (v) => {
          void chrome.runtime.lastError;
          const fresh = v && v[PANEL_UI_KEY];
          if (fresh && typeof fresh === 'object') {
            applyPanelPrefs(fresh);
          } else {
            savePanelPrefs();          // 第一次读到就落一份默认值，之后只认它
          }
          resolve();
        });
      } catch { resolve(); }
    });
  }
  // 别的标签页改了默认状态，本页跟上。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch || !ch[PANEL_UI_KEY]) return;
      if (applyPanelPrefs(ch[PANEL_UI_KEY].newValue)) {
        // 默认状态一变，所有页面的实际展开状态都跟着变，而不只是按钮高亮。
        collapsed = panelPrefs.collapsed;
        diagOpen = panelPrefs.diagOpen;
        if (hasRendered && !orbDragActive) render(lastData);
      }
    });
  } catch { /* 挂不上只影响跨页同步 */ }

  /**
   * 当前网站在白名单冷静期里时，到点自己重判一次。
   * 没有这个定时器，已打开的标签页要刷新才会放行 —— 用户会以为"加了没用"。
   */
  let whiteTimer = null;
  function scheduleWhiteActivation() {
    if (whiteTimer) clearTimeout(whiteTimer);
    whiteTimer = null;
    const LM = globalThis.FocusListMeta;
    if (!LM) return;
    const raw = LM.matchRaw(location.hostname, settings.whitelist);
    if (!raw) return;
    const meta = settings.whitelistMeta || {};
    const at = Number((meta[raw] || meta[FocusDomain.normHost(raw)] || {}).effectiveAt) || 0;
    const left = at - Date.now();
    if (left <= 0) return;
    whiteTimer = setTimeout(() => { whiteTimer = null; run(true); }, left + 500);
  }

  /* ==================================================================
   * Content Schema —— 抓取的目标，与具体网站无关
   * ================================================================== */

  const SCHEMA = [
    { key: 'title', label: '标题', hint: '内容标题' },
    { key: 'creator', label: '作者', hint: 'UP主 / 主播 / 博主' },
    { key: 'category', label: '分类', hint: '网站官方分区或栏目' },
    { key: 'tags', label: '标签', hint: '判断内容性质最直接的信号' },
    { key: 'duration', label: '时长', hint: '短视频与长视频的消费性质完全不同' },
    { key: 'description', label: '简介', hint: '创作者自己写的说明' },
    { key: 'mainText', label: '正文', hint: '主要内容区域的文字（文章 / 帖子类页面才有）' },
    { key: 'publishedAt', label: '发布时间', hint: '' },
    { key: 'creatorBio', label: '作者简介', hint: '' },
    { key: 'identifier', label: '内容ID', hint: '' },
  ];

  // 各来源的可信度。数值只表示相对顺序，不用来算概率。
  const SCORE = {
    页面数据对象: 90,
    // 同域 iframe 排在这个位置：只有"主框架是个空壳"时它才会给出值，
    // 而那种时候它给的东西比主框架里的站点自我介绍可信得多。
    同域iframe: 80,
    meta标签: 70,
    站点选择器: 65,
    内嵌结构: 60,
    通用启发式: 40,
  };

  /* ==================================================================
   * 与 bridge.js 通信
   * ================================================================== */

  let pending = null;

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.channel !== CHANNEL) return;
    // Foxus 主界面保存限额后叫人立刻对账（见 page-main.js 的 vuLimSave）。
    // 只认本地页面 —— 普通网页发这条不该能触发扩展的同步请求。
    if (d.type === 'settings-changed') {
      if (!/^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(location.hostname)) return;
      try { chrome.runtime.sendMessage({ type: 'sync-now' }, () => { void chrome.runtime.lastError; }); } catch { /* 扩展重载瞬间 */ }
      return;
    }
    if (d.type !== 'snapshot') return;
    if (pending) {
      const fn = pending;
      pending = null;
      fn(d.payload);
    }
  });

  function askPageState() {
    return new Promise((resolve) => {
      function done(payload) {
        clearTimeout(timer);
        resolve(payload);
      }
      const timer = setTimeout(() => {
        if (pending === done) pending = null;
        resolve(null);
      }, STATE_TIMEOUT);
      pending = done;
      window.dispatchEvent(new CustomEvent(CHANNEL + ':request'));
    });
  }

  /* ==================================================================
   * 小工具
   * ================================================================== */

  function txt(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.map(txt).filter(Boolean).join(' / ');
    return String(v).trim();
  }

  /** 全是标点的值等于没填。B站上大量 UP主把简介写成 "-"。 */
  function meaningful(s) {
    const t = (s || '').trim();
    if (!t) return '';
    if (/^[\s\-—–_=.。、,，·*~]+$/.test(t)) return '';
    return t;
  }

  function cap(s, n) {
    return s && s.length > n ? s.slice(0, n) + '…' : s;
  }

  function metaOne(...pairs) {
    for (const [kind, value] of pairs) {
      const el = document.querySelector(`meta[${kind}="${value}"]`);
      const c = el ? (el.getAttribute('content') || '').trim() : '';
      if (c) return c;
    }
    return '';
  }

  function metaMany(kind, value) {
    return [...document.querySelectorAll(`meta[${kind}="${value}"]`)]
      .map((m) => (m.getAttribute('content') || '').trim())
      .filter(Boolean);
  }

  function queryAll(selectors) {
    for (const sel of selectors) {
      let els;
      try {
        els = [...document.querySelectorAll(sel)];
      } catch {
        continue;
      }
      if (els.length) return { els, sel };
    }
    return { els: [], sel: '' };
  }

  /* ==================================================================
   * 清洗规则
   * ================================================================== */

  // 网站往 meta keywords 末尾固定塞的样板词，不是真标签
  const META_NOISE = new Set([
    '哔哩哔哩',
    'bilibili',
    'B站',
    '弹幕',
    '字幕',
    '生放送',
    '哔哩哔哩直播',
    'B站直播',
    '在线观看',
  ]);

  // 标题尾巴上常见的网站名
  const SITE_WORDS = [/哔哩哔哩/, /bilibili/i, /B站/, /知乎/, /小红书/, /微博/, /抖音/, /YouTube/i];

  /**
   * 去掉标题尾巴上的网站名。
   * "标题_哔哩哔哩_bilibili" 这类是搜索引擎用的固定后缀，不是标题的一部分。
   * 只删能确认是网站名的尾巴，否则宁可不删 —— 砍错标题比留着脏更糟。
   */
  function cleanTitle(raw, host) {
    let t = (raw || '').trim();
    if (!t) return '';
    t = t.replace(/[_|｜]\s*(哔哩哔哩|bilibili|B站)[^\n]*/gi, '');
    const m = t.match(/^(.*?)\s*[-–—|｜]\s*([^-–—|｜]{1,20})$/);
    if (m) {
      const tail = m[2].trim();
      const looksLikeSite =
        SITE_WORDS.some((re) => re.test(tail)) ||
        (host && host.replace(/^www\./, '').includes(tail.toLowerCase()));
      if (looksLikeSite && m[1].trim().length >= 4) t = m[1].trim();
    }
    return t.trim();
  }

  /**
   * 某个字段的值是不是标题的副本。
   * 有些来源会把标题顺手填进别的字段 —— B站的 ld+json 就是这样，
   * VideoObject.description 与 BreadcrumbList 最后一项填的都是标题。
   * 这类值看似有内容，实际零信息量且会干扰判断层，必须过滤。
   */
  function isTitleCopy(v, title) {
    const a = (v || '').trim();
    const b = (title || '').trim();
    if (!a || !b) return false;
    if (a === b) return true;
    return a.length >= 8 && b.includes(a);
  }

  /**
   * 清洗标签列表。
   * 边界一：B站把标题也写进 keywords，标题含逗号时会被切成多段混入标签。
   *       用"标题的逗号切片"精确比对剔除 —— 不能用"包含"，否则标签「顾客」会被
   *       标题「…顾客：原因说不完」误伤。
   * 边界二：数组可能含重复项，B站的 tags 数组带 tag_type 字段时会被重复读取。
   */
  function cleanTags(list, title) {
    const pieces = new Set(
      String(title || '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      const t = txt(raw).trim();
      if (!t || t.length > 30) continue;
      if (META_NOISE.has(t) || pieces.has(t)) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  /**
   * B站的 meta description 长这样：
   *   {标题}, 视频播放量…、转发人数 N, 视频作者 {UP}, 作者简介 {简介}，相关视频：{一堆别的视频标题}
   * 除了 UP主简介那一截，其余全是样板；而"相关视频"那段是**别的视频的标题**，
   * 拿来当本视频的简介，会把别的内容算到这条头上。
   * 所以这里只做一件事：认出这段是不是样板。是样板就整个不要。
   */
  const META_DESC_BOILERPLATE = /视频播放量|视频作者|作者简介|相关视频|弹幕量|投硬币枚数/;

  /** 从 meta description 里抠出 UP主的个人简介。 */
  function extractCreatorBio(raw) {
    if (!raw) return '';
    const m = raw.match(/作者简介\s*([\s\S]*?)(?:[，,]?\s*相关视频|$)/);
    return m ? m[1].replace(/[\s,，]+$/, '').trim() : '';
  }

  /** 时长：可能是秒数，可能是 "12:34"，也可能是 ISO8601 的 "PT1H2M3S"。 */
  function parseDuration(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return v > 0 ? v : null;
    const s = String(v).trim();
    const iso = s.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
    if (iso) {
      const sec =
        (+iso[1] || 0) * 86400 + (+iso[2] || 0) * 3600 + (+iso[3] || 0) * 60 + (+iso[4] || 0);
      return sec || null;
    }
    const clock = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (clock) {
      return (+clock[1] || 0) * 3600 + (+clock[2] || 0) * 60 + (+clock[3] || 0);
    }
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function fmtDuration(sec) {
    if (!sec) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}小时${m}分`;
    return `${m}分${s}秒`;
  }

  function parseDate(v) {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'number') {
      const d = new Date(v < 1e12 ? v * 1000 : v);
      return Number.isNaN(d.getTime()) ? '' : d;
    }
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? '' : d;
  }

  function fmtDate(d) {
    return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
  }

  /* ==================================================================
   * 来源⑤：通用启发式 —— 不看网站，只看 DOM 结构
   * 这是让系统能在陌生网页上工作的关键，也是唯一不依赖任何站点知识的来源。
   *
   * 它的适用边界要说清楚：这套办法是为「文章型页面」设计的（阅读模式的原理就是它），
   * 在视频播放页、直播间、聊天这类「应用型页面」上，页面根本没有"正文区域"，
   * 硬找一定会找到垃圾。所以下面加了两道闸：排除不可见内容，以及判断文字像不像人话。
   * ================================================================== */

  // 这些标签里的文字不会显示在页面上。textContent 照样能读到它们，
  // 不排除的话，"正文"会变成一坨 JS 源码 —— 直播间就是这么翻车的。
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'SVG',
    'TEMPLATE',
    'IFRAME',
    'CANVAS',
    'TEXTAREA',
    'CODE',
    'PRE',
  ]);

  /** 元素里"真正显示在页面上"的文字。 */
  function visibleText(el) {
    let out = '';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let p = node.parentNode;
        while (p && p !== el) {
          if (p.nodeType === 1 && SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent;
      if (t) out += t;
    }
    return out;
  }

  /**
   * 这个元素**真的渲染在页面上**吗？
   *
   * 为什么需要它：`visibleText` 只排掉了 SCRIPT / STYLE 这类标签，
   *   **没判断元素是不是真的显示着**。SPA（ChatGPT、千问）会把上一个对话的 DOM
   *   留在树里，只是 `display:none` 或挪出可视区 —— 于是选块算法把那段隐藏的对话
   *   当成"字最多、链接最少的块"，判定拿着**上一页/上一轮**的内容去判。
   *   实测：chatgpt.com/images（图片页）连着三次抓到上一个对话的正文。
   *   探针记录里那条「14:05:01 /images」就是它。
   *
   * 判据只用两样最便宜的：
   *   · `getClientRects().length === 0` —— display:none、脱离文档的都不给矩形
   *   · 祖先上有 `[hidden]` / `aria-hidden="true"` —— 明确声明"别读我"
   * 不查 `visibility:hidden`：那要 `getComputedStyle`，几千个候选块逐个算太贵；
   *   而且那种写法在正文区极少见。宁可漏一点，也不能让抓取慢一倍。
   */
  function isRendered(el) {
    try {
      if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
      if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) return false;
      return true;
    } catch {
      return true; // 无法判断时按可见处理，避免误杀正文
    }
  }

  /**
   * 播放器 / 控件那一类"不是内容"的行。
   *
   * 起因：B站视频页抓到的正文有时会整段变成播放器控件 —— "00:05/""06:08/"
   * "优先使用 HEVC""自动连播"。这些行让同一个视频的正文版本忽高忽低，缓存反复不命中，
   * 模型也被"00:05/"这种输入带偏。
   * 只剔这几种**只可能是控件**的行，正常句子里出现"倍速"之类的词不受影响。
   */
  const UI_LINE = /^(?:\s*\d{1,2}:\d{2}\s*\/?\s*|\s*(?:自动连播|优先使用 HEVC|网页全屏|进入全屏|退出全屏|倍速播放|画质|弹幕设置|投屏)\s*)$/;

  function dropUiLines(text) {
    const lines = String(text || '').split('\n');
    const kept = lines.filter((l) => l.trim() && !UI_LINE.test(l.trim()));
    return kept.join('\n').trim();
  }

  /**
   * 判断一段文字像不像人写的正文。
   * 密度算法在应用型页面上一定会挑出一块垃圾，所以出口这里再拦一道：
   * 代码符号占比过高的、含典型代码关键字的，一律不算正文。
   * 宁可返回空 —— 空只是少一个参考，垃圾会污染判断，还白烧 token。
   */
  function looksLikeProse(text, minLen) {
    if (!text || text.length < (minLen || 80)) return false;
    const len = text.length;
    let cjk = 0;
    let letter = 0;
    let symbol = 0;
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if (c >= 0x4e00 && c <= 0x9fff) cjk++;
      else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) letter++;
      else if ('{}();=<>[]$#\\|`~^'.includes(ch)) symbol++;
    }
    // 门槛从 0.02 放宽到 0.06。0.02 太严了：**一段正常的中文技术内容
    //   里夹几个半角括号、英文缩写、箭头，就会超过 2%** —— 于是整段被当"代码"丢掉。
    //   千问那种 AI 问答就正中这一枪（答案里 `(SCN)`、`->`、`**加粗**` 一多就废）。
    //   真正要拦的代码块由**下面那条**关键字判据负责（function/document./=>{ 这些），
    //   分工没变，只是不再把"带括号的正常文章"误伤掉。
    if (symbol / len > 0.06) return false;
    if (/function\s*\(|=>\s*\{|document\.|window\.|var\s+\w+\s*=|;\s*\}|\.forEach\(/.test(text)) return false;
    return (cjk + letter) / len > 0.3;
  }

  /** 作者名要挡掉聊天行、时间戳这类东西（直播间很容易抓到弹幕用户名）。 */
  function cleanCreator(s) {
    const raw = txt(s).trim();
    if (!raw) return '';
    // 名字里不该出现冒号。带冒号的多半是聊天行（"用户名 : 说了什么"）
    // 或者"作者：某某"这种标签行，两种都不是干净的名字，整体不要。
    // 注意不能先把尾部冒号剥掉再检查 —— 那样等于自己把自己的检查废掉了。
    if (/[:：]/.test(raw)) return '';
    const t = raw.replace(/^@/, '').trim();
    if (!t || t.length > 24) return '';
    return t;
  }

  function genericTitle(host) {
    const h1s = [...document.querySelectorAll('h1')]
      .map((e) => e.textContent.trim())
      .filter((t) => t && t.length <= 200);
    if (h1s.length) return h1s.sort((a, b) => b.length - a.length)[0];
    return cleanTitle(document.title, host);
  }

  function genericCreator() {
    // 按可靠性从高到低依次试，每个选择器的命中结果都要过一遍合法性检查，
    // 不合格就继续往下试 —— 不能因为第一个选择器"有命中"就认了它。
    const selectors = [
      '[rel="author"]',
      '[itemprop="author"]',
      '[class*="author" i]',
      '[class*="up-name" i]',
      '[class*="user-name" i]',
      '[class*="username" i]',
    ];
    for (const sel of selectors) {
      let els;
      try {
        els = [...document.querySelectorAll(sel)];
      } catch {
        continue;
      }
      for (const el of els) {
        const t = cleanCreator(el.textContent);
        if (t) return { value: t, via: sel };
      }
    }
    return { value: '', via: '' };
  }

  function genericTags() {
    const { els, sel } = queryAll([
      '[rel="tag"]',
      'a[href*="/tag/"]',
      '[class*="tag-list" i] a',
      '[class*="tags" i] a',
    ]);
    const vals = els.map((e) => e.textContent.trim()).filter((t) => t && t.length <= 30);
    return { value: vals, via: sel };
  }

  function genericCategory() {
    // 面包屑的最后一项通常就是栏目名
    const crumbs = [...document.querySelectorAll('[class*="crumb" i] a, [class*="bread" i] a')]
      .map((e) => e.textContent.trim())
      .filter((t) => t && t.length <= 12);
    if (crumbs.length) return { value: crumbs[crumbs.length - 1], via: '面包屑末项' };
    // 分区/栏目链接的文案常以"频道"结尾。
    // 页面上链接可能上千条（有些还是整张卡片包在一个 a 里），所以限个数量，
    // 别为了找一个分类把整页扫一遍。
    const anchors = document.querySelectorAll('a');
    const limit = Math.min(anchors.length, 1200);
    for (let i = 0; i < limit; i++) {
      const t = anchors[i].textContent.trim();
      if (t.endsWith('频道') && t.length <= 10) {
        return { value: t.replace(/频道$/, ''), via: 'a[*频道]' };
      }
    }
    return { value: '', via: '' };
  }

  /**
   * 把一堆**小块**按文档顺序合起来当正文 —— 只在找不到单个大块时才用。
   *
   * 为什么需要它：genericMainText 找的是"**单个**字最多、链接最少的块，而且 ≥120 字"。
   *   对话页（ChatGPT / Claude 网页版）的正文**碎在几十个 `<p>` 里**，每条消息一个，
   *   每个都不到 120 字 —— 一个过得了门槛的块都没有。这不是"这一页没内容"，
   *   是**内容被拆碎了**，所以不能就此认定"没有正文"。
   *
   * 判据和上面的块筛选一致：字数够、链接少。门槛降到 20 字（一条消息可能就几十字）。
   */
  /**
   * 上一次正文提取**内部走到哪一步** —— 只给抓取报告看。
   * 为什么要有它：正文取不到时，报告里只有一句「正文 [未取到]: （未取到）」，
   * 分不清是"没去取"、"取到的是垃圾被丢了"还是"这一页真没正文" ——
   * 三种情况的修法完全不同。把它摊在报告里，下次一眼就能定位。
   */
  let lastMainTextDiag = '（还没跑过）';
  // 抽取耗时打点（为"身份命中跳过正文提取"做依据）。
  // 只记本趟各段的毫秒数，不改变任何抽取行为。
  const perfNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  let lastPerf = { gatherMs: 0, mainTextMs: 0, resolveMs: 0 };

  /**
   * 一个碎块能不能当正文。
   *
   * 合并只按"≥20 字 + 链接率 <0.35"收取时，**侧栏、历史对话名、搜索结果标题行**
   *   会被一并收进来：送给模型的正文前 120 字可能全是结果列表标题，模型会据此判断
   *   是否偏离目标。内容指纹同样取正文前 120 字，侧栏一变指纹就变，缓存无法命中。
   *
   * 三条判据，都宁可少收：
   *   · 在列表 / 侧栏 / 导航里 → 不是正文（**超长块豁免**：文档站的正文常写在 <li> 里）
   *   · 不到 60 字 → 不是正文，除非它是"一句话"（带句子标点）
   *   · 90 字以内的"标题 - 站点" / "标题 | 站点" → 链接卡片标题
   */
  function looksLikeProseBlock(el, text) {
    const s = String(text || '').trim();
    if (!s) return false;
    if (s.length >= 200) return true;
    if (el && el.closest) {
      try {
        if (el.closest('nav, aside, header, footer, ul, ol, [role="navigation"], [role="complementary"], [role="list"], [role="listitem"]')) return false;
      } catch { /* 选择器不支持就算了，下面的判据照旧 */ }
    }
    if (s.length <= 90 && /[-–—|｜]\s*[^-–—|｜]{1,20}$/.test(s) && !/[。！？]$/.test(s)) return false;
    if (s.length >= 60) return true;
    if (s.length < 8) return false;   // 八个字以下的无标点短语：菜单项、按钮
    return /[。！？；：，、,.!?;:]/.test(s);
  }

  function mergeSmallBlocks(els, tight, contentPage) {
    const parts = [];
    const taken = new Set();          // 第一趟收下的块（第二趟要避开它们，免得文字出现两遍）
    let grouped = 0;                  // 第二趟补进来的组数
    let skippedShort = 0;
    let skippedLine = 0;
    let skippedHidden = 0;
    let skippedChrome = 0;
    let skippedLinks = 0;
    for (const el of els) {
      const raw = el.textContent || '';
      if (raw.length < 20 || raw.length > 3000) { skippedShort++; continue; }   // 太短的没信息；超长的多半是容器
      if (isChromeBlock(el)) { skippedChrome++; continue; }                    // 导航 / 侧栏 / 推广位
      if (!isRendered(el)) { skippedHidden++; continue; }   // 隐藏 / 没渲染的块
      const text = visibleText(el);
      if (text.length < 20) { skippedShort++; continue; }
      let linkLen = 0;
      for (const a of el.querySelectorAll('a')) linkLen += (a.textContent || '').length;
      if (linkLen / text.length > 0.35) { skippedLinks++; continue; }   // 链接堆不是正文
      if (!looksLikeProseBlock(el, text)) { skippedLine++; continue; }  // 侧栏 / 标题行，见函数上面的说明
      parts.push(text);
      taken.add(el);
      if (parts.length >= 400) break;                       // 封顶，避免整页内容进入后续处理
    }
    // 门槛分三档：
    //   · 语义内容容器（<article>/<main>）里，一条正文也算数；
    //   · 判成"内容页"的页面：两条 / 80 字就够（小红书、百度百科的正文都被拆成碎块，
    //     按 3 块 120 字一条都收不到）；
    //   · 其余页面（列表页、首页、看不准的）保持 3 块 / 120 字，避免把卡片和评论收进来。
    const minParts = tight ? 1 : (contentPage ? 2 : 3);
    const minTotal = tight ? 80 : (contentPage ? 80 : 120);
    // 第二趟：碎块**先合并再算长度**。
    //   第一趟是"先判长度、再合并"—— 每个块单独看不够 20 字就扔，weibo.com 的正文
    //   被拆成这样：一屏九十到一百四十个块，没有一个是够长的，整页被判成"没内容"
    //   （10-24 13:59 那三轮「扫了 91~144 个块、够长的 0 个」，而几秒后同一页又能
    //   取到 115 字 —— 内容一直在，只是碎）。第一趟不够数时，把短块按"最近的、
    //   合起来够一个块的祖先"归并，再拿合并后的文字去过门槛。
    let mergeMiss = null;             // 第二趟的候选统计（归并 0 组时拿来解释原因）
    if (parts.length < minParts) {
      const g = mergeShortIntoGroups(els, taken);
      grouped = g.parts.length;
      mergeMiss = g;
      for (const t of g.parts) {
        parts.push(t);
        if (parts.length >= 400) break;
      }
      skippedShort += g.short;
      skippedLinks += g.skippedLinks;
      skippedLine += g.skippedLine;
    }
    if (parts.length < minParts) {
      lastMainTextDiag = `扫了 ${els.length} 个块，够长的只有 ${parts.length} 个（不够 ${minParts} 个）`
        + (grouped ? `，短块归并补了 ${grouped} 组`
                   : (mergeMiss && mergeMiss.cand ? `，短块归并 0/${mergeMiss.cand} 组（${mergeMissNote(mergeMiss)}）` : ''))
        + (skippedShort ? `，另有 ${skippedShort} 个太短或超长` : '')
        + (skippedLine ? `，另有 ${skippedLine} 个是侧栏/标题行` : '')
        + (skippedHidden ? `，另有 ${skippedHidden} 个是隐藏的` : '')
        + (skippedChrome ? `，另有 ${skippedChrome} 个在外壳里` : '')
        + (skippedLinks ? `，另有 ${skippedLinks} 个是链接堆` : '');
      return null;
    }
    if (looksLikePlaceholder(parts)) {
      lastMainTextDiag = `碎块合并 ${parts.length} 块，但七成以上是重复的行 —— 当占位符丢弃`;
      return { value: '', via: '' };
    }
    const merged = dropUiLines(parts.join('\n')).trim();
    const groupedNote = grouped ? `（其中 ${grouped} 组由短块归并）` : '';
    if (merged.length < minTotal) {
      lastMainTextDiag = `碎块合并 ${parts.length} 块${groupedNote}，但合起来只有 ${merged.length} 字`;
      return null;
    }
    if (!looksLikeProse(merged, 80)) {
      // 长文本豁免：技术对话、代码、表格页的符号占比天然超过 6%，
      //   整段被当"不像正文"丢掉（DeepSeek / ChatGPT / 豆瓣 都这么丢过）。
      //   ≥600 字且 ≥10 块时不再看符号占比 —— 这类内容恰恰是要判的正事；
      //   误收风险由链接密度与外壳排除兜底。
      if (!(merged.length >= 600 && parts.length >= 10)) {
        lastMainTextDiag = `碎块合并 ${parts.length} 块${groupedNote}、${merged.length} 字，但不像人写的正文`;
        return { value: '', via: '' };
      }
      lastMainTextDiag = `碎块合并 ${parts.length} 块${groupedNote}、${merged.length} 字（长文本豁免符号判据）`;
    }
    lastMainTextDiag = `碎块合并 ${parts.length} 块${groupedNote}，共 ${merged.length} 字`;
    return {
      value: cap(merged, settings.mainTextMax),
      via: `碎块合并 ${parts.length} 块（这一页没有单个大块）`,
    };
  }

  /** 列表里的合并候选至少要多少字（见 looksLikeMergedBlock）。 */
  const MERGED_LIST_MIN = 60;

  /**
   * 短块归并—— mergeSmallBlocks 的第二趟，见那边的说明。
   *
   * 做法：从每个短块往上找最近的、**合起来够一个块**的祖先，把那个祖先的文字
   * 当作一个候选。等于把"每个碎片的长度"换成"碎片合起来的长度"再判门槛。
   *   · 只从过了外壳 / 隐藏检查的块往上爬，最多 6 层；
   *   · 门槛一般是 20 字；**在列表里是 MERGED_LIST_MIN**（列表里更容易混进侧栏标题）；
   *   · 候选超过 3000 字不算 —— 那是容器（整屏 / 整页），不是碎块合并；
   *   · 第一趟已经收下的块所在的候选整组跳过，否则同一段话会出现两遍；
   *   · 合并后的文字要重新过一遍链接密度与"像不像正文"。
   */
  function mergeShortIntoGroups(els, taken) {
    const cand = [];
    const seen = new Set();
    let short = 0;
    // 同一个祖先会被很多短块反复问到长度，缓存一次（textContent 在大容器上是整棵子树）
    const lenCache = new Map();
    const lenOf = (el) => {
      let v = lenCache.get(el);
      if (v === undefined) {
        v = (el.textContent || '').length;
        lenCache.set(el, v);
      }
      return v;
    };
    const needOf = (el) => {
      try {
        return el && el.closest && el.closest('ul, ol, [role="list"], [role="listitem"]')
          ? MERGED_LIST_MIN : 20;
      } catch { return 20; }
    };
    for (const el of els) {
      if (cand.length >= 400) break;          // 封顶，避免在极端页面上执行平方级互含比较
      if (!el || el.isConnected === false) continue;
      if (isChromeBlock(el) || !isRendered(el)) continue;
      let g = el;
      let steps = 0;
      while (g && steps <= 6) {
        if (lenOf(g) >= needOf(g)) break;
        g = g.parentElement;
        steps++;
      }
      if (!g || lenOf(g) < needOf(g) || isChromeBlock(g)) { short++; continue; }
      if (seen.has(g)) continue;
      seen.add(g);
      cand.push(g);
    }
    // 候选之间互相包含时**只留里面那层**：越靠近短块的那层越精确。
    // 反过来的话，页面最外层容器（body / #app）会把所有候选都包住、把整页当成一组。
    const groups = cand.filter((g) => !cand.some((o) => o !== g && g.contains(o)));
    const out = [];
    let skippedLinks = 0;
    let skippedLine = 0;
    let skippedBig = 0;
    let skippedHidden = 0;
    let skippedOverlap = 0;
    for (const g of groups) {
      if (out.length >= 400) break;
      if (lenOf(g) > 3000) { skippedBig++; continue; }       // 容器，不是碎块
      if (!isRendered(g)) { skippedHidden++; continue; }
      const text = visibleText(g);
      if (text.length < 20) { short++; continue; }
      let overlap = false;
      for (const t of taken) if (g === t || g.contains(t)) { overlap = true; break; }
      if (overlap) { skippedOverlap++; continue; }
      let linkLen = 0;
      for (const a of g.querySelectorAll('a')) linkLen += (a.textContent || '').length;
      const density = linkLen / text.length;
      if (density > 0.35) { skippedLinks++; continue; }
      if (!looksLikeMergedBlock(g, text, density)) { skippedLine++; continue; }
      out.push(text);
    }
    return { parts: out, short, skippedLinks, skippedLine, cand: groups.length,
             skippedBig, skippedHidden, skippedOverlap };
  }

  /**
   * 归并候选全军覆没时，把**为什么**拼成一句 —— 面板和判定流水里都靠它。
   * 没有它的话，诊断只剩「短块归并补了 0 组」，看不出是链接太多还是压根没候选
   */
  function mergeMissNote(g) {
    const bits = [];
    if (g.skippedLinks) bits.push(`链接太多 ${g.skippedLinks}`);
    if (g.skippedLine) bits.push(`不像正文 ${g.skippedLine}`);
    if (g.skippedBig) bits.push(`太大 ${g.skippedBig}`);
    if (g.skippedHidden) bits.push(`隐藏 ${g.skippedHidden}`);
    if (g.skippedOverlap) bits.push(`与已收块重叠 ${g.skippedOverlap}`);
    return bits.join('、') || '没有可用候选';
  }

  /**
   * 归并出来的候选像不像正文。判据与 looksLikeProseBlock 一样，只有一处不同：
   * **列表里的门槛**。列表（ul / ol / role=list）在页面上既可能是侧栏的推荐 /
   * 历史记录（如对话页右侧的历史会话名），也可能是信息流的卡片
   * （要修的就是这类）。原判据在列表里一律不认 <200 字的块 —— 对归并候选太狠，
   * 所以改成"≥MERGED_LIST_MIN（60）字且基本不是链接"，侧栏那类短标题仍然进不来。
   */
  function looksLikeMergedBlock(el, text, density) {
    const s = String(text || '').trim();
    if (!s) return false;
    if (s.length >= 200) return true;
    if (el && el.closest) {
      try {
        if (el.closest('ul, ol, [role="list"], [role="listitem"]')) {
          return s.length >= MERGED_LIST_MIN && density < 0.2;
        }
      } catch { /* 选择器不支持就算了，下面的判据照旧 */ }
    }
    if (s.length <= 90 && /[-–—|｜]\s*[^-–—|｜]{1,20}$/.test(s) && !/[。！？]$/.test(s)) return false;
    if (s.length >= 60) return true;
    if (s.length < 8) return false;
    return /[。！？；：，、,.!?;:]/.test(s);
  }

  /**
   * 这块是不是"页面外壳"（导航 / 侧栏 / 页眉页脚 / 推广位）。
   *
   * 帖子页正文常只有一百来字，达不到单块门槛，回退到"碎块合并"时会把
   *   **右侧栏的推广卡片**并入正文，导致模型按广告内容判定。外壳元素不是正文。
   *   `[data-testid="sidebarColumn"]` 是 X 的侧栏容器（它用的是 div，不是 aside）。
   */
  function isChromeBlock(el) {
    if (!el || !el.closest) return false;
    try {
      return !!el.closest(
        'nav, aside, header, footer, [role="navigation"], [role="complementary"], '
        + '[data-testid="sidebarColumn"], [data-testid="BottomBar"], [data-testid="TopBar"]'
      );
    } catch { return false; }
  }

  /**
   * 正文提取：找页面上"字最多、链接最少"的那块。
   * 链接密度是关键 —— 导航栏、推荐列表、页脚的字也很多，但几乎全是链接。
   * 真正的正文区域链接很少。
   * 找到之后还要过 looksLikeProse：应用型页面上这块一定是垃圾，那就返回空。
   */
  function genericMainText(opts) {
    const sel = 'article, main, [role="main"], [class*="article-content" i]';
    const scope = document.querySelector(sel);
    // 命中了**语义容器**才算 tight（整页 body 不算：那里的短文本多半是导航和菜单）
    const tight = !!scope && scope !== document.body && !isChromeBlock(scope);
    // 「判成内容页」或「地址里有强内容 ID」都按内容页放宽：
    //   百度百科的 vbaike 词条页被判成"不确定"，正文只有 2 块，按 3 块的门槛一条都收不到。
    //   强 ID（/…/90597 这种）说明这就是一条内容，不是列表。
    let strongId = false;
    try { strongId = !!idFromUrl().strong; } catch { /* 地址畸形就当没有 */ }
    const contentPage = !!(opts && opts.contentPage) || strongId;
    const r = mainTextIn(scope || document.body, { tight, contentPage });
    // 选中的容器里没有正文时，**换整页再试一次**。
    //   `querySelector` 只返回第一个匹配元素：页面上有多个 <main>，
    //   或第一个匹配的是侧栏时，正文会整个漏掉。
    //   仅在前一次确实没有结果时才多跑一趟，避免每次抓取耗时翻倍。
    if (!r.value && scope && scope !== document.body) {
      const r2 = mainTextIn(document.body, { tight: false, contentPage });
      if (r2.value) return { value: r2.value, via: r2.via + '（第一个容器里没有，换整页才找到）' };
      lastMainTextDiag += '；换整页也没找到';
    }
    return r;
  }

  function mainTextIn(scope, opts) {
    if (!scope) { lastMainTextDiag = '没有可用的容器'; return { value: '', via: '' }; }
    // `tight`：scope 是一个语义上的内容容器（<article> / <main>）。这种容器里的正文
    // 本来就该短（一条推文、一条朋友圈），不能拿 120 字的门槛把它全部筛掉，
    // 否则页面会退到"碎块合并"，把侧栏的推广卡片收进来。
    const tight = !!(opts && opts.tight);
    const minLen = tight ? 60 : 120;

    let best = null;
    let bestText = '';
    let bestScore = 0;

    // 只给"叶子块"打分 —— 也就是内部不再包含其它块的元素。
    //
    // **不要在筛选之前截断**：截断会漏掉正文块。
    //   原来是 `querySelectorAll(…).slice(0, 2000)` **再** filter 掉"有块级后代的"。
    //   可 React 那种深 DOM（千问、ChatGPT）里，文档序**最前面几千个全是容器或小组件**，
    //   先截断就够不着后面那篇正文 —— 表现是"找不到正文"，而它明明好好地在那儿。
    //   用户在千问上就是这么撞到的。
    // 也别"凑够多少个叶子就停"：那样还是停在前面的小组件上，一样够不着正文。
    //   真正的性能保护在**下面那个打分循环的粗筛**（先看 textContent 长度，够长才做
    //   昂贵的可见文字提取），不在这一步 —— 这一步只做一件 O(直接子元素) 的判断。
    const els = [];
    let scanned = 0;
    // 开放 shadow root 也要钻进去。Gemini 这类 Web Component 应用把
    //   聊天内容放在自定义元素的 shadow DOM 里，`querySelectorAll` 看不见 ——
    //   表现就是"扫了 26 个块、够长的只有 0 个"，正文永远是空、每页都判不出东西。
    const roots = [scope];
    while (roots.length && scanned < 20000) {
      const root = roots.shift();
      for (const el of root.querySelectorAll('div, section, article, p, pre, td, blockquote, li')) {
        if (++scanned > 20000) break;          // 整页最多看这么多元素，防极端页面
        if (!hasBlockChild(el)) els.push(el);
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }

    for (const el of els) {
      // 先看原始长度做粗筛，避免对每个元素都跑一次昂贵的可见文字提取
      if ((el.textContent || '').length < minLen) continue;
      if (!isRendered(el)) continue;   // 隐藏 / 没渲染的块不算正文（见 isRendered）
      if (isChromeBlock(el)) continue; // 导航 / 侧栏 / 推广位
      const text = visibleText(el);
      if (text.length < minLen) continue;
      let linkLen = 0;
      for (const a of el.querySelectorAll('a')) linkLen += (a.textContent || '').length;
      const density = linkLen / text.length;
      if (density > 0.35) continue;
      const score = text.length * (1 - density);
      if (score > bestScore) {
        bestScore = score;
        best = el;
        bestText = text;
      }
    }
    // 找不到"单个大块"、或者找到的那块不像正文 → 退一步试**碎块合并**
    //   （对话页那种"内容被拆碎"的情况，见 mergeSmallBlocks 的注释）。
    if (!best || !looksLikeProse(bestText, tight ? 60 : 80)) {
      const merged = mergeSmallBlocks(els, tight, !!(opts && opts.contentPage));
      if (merged) return merged;
      if (!best) return { value: '', via: '' };
      lastMainTextDiag = `密度最高区块 <${best.tagName.toLowerCase()}> 不像正文；${lastMainTextDiag}`;
      return { value: '', via: '' };
    }

    const blocks = [];
    const walker = document.createTreeWalker(best, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let p = node.parentNode;
        while (p && p !== best) {
          if (p.nodeType === 1 && SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        const t = node.textContent.replace(/\s+/g, ' ').trim();
        return t.length > 15 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let node;
    while ((node = walker.nextNode())) blocks.push(node.textContent.replace(/\s+/g, ' ').trim());

    if (looksLikePlaceholder(blocks)) {
      lastMainTextDiag = `单个大块 <${best.tagName.toLowerCase()}> 里 ${blocks.length} 行`
        + '，七成以上是重复的 —— 当占位符丢弃';
      return { value: '', via: '' };
    }

    const value = cap(dropUiLines(blocks.join('\n')), settings.mainTextMax);
    lastMainTextDiag = `单个大块 <${best.tagName.toLowerCase()}>，${value.length} 字`;
    return { value, via: `密度最高区块 <${best.tagName.toLowerCase()}>` };
  }

  /* ==================================================================
   * 来源⑥：同域 iframe
   *
   * 有些站点（网易云音乐）主框架只是个壳 —— 导航、搜索框在外面，真正的内容
   * 全在同域的 iframe 里。而主框架的标题和 meta 是站点自己的介绍
   * （标题「网易云音乐」、简介「网易云音乐是一款专注于发现与分享的音乐产品」），
   * 抓它等于没抓：判定层看到的是一句网站自我介绍，于是把这一页当成"没有主题"，
   * 走了"首页只看行为"那条规则；而行为也收不到（滚动发生在 iframe 里），
   * 结果这一页永远不会被判断、也不会被拦 —— 用起来就像插件坏了。
   *
   * 同域 iframe 的文档可以直接读；跨域的读不到（浏览器会拦），跳过即可。
   * 所以这一来源**不会让现有站点变差**，只在"主框架是空壳"时补上内容。
   *
   * 只抓标题和正文：这两样足够让判定层认出这一页讲的是什么。其余字段
   * （作者、时长……）在 iframe 里未必有，不值得为它们再铺一套。
   * ================================================================== */

  function fromIframe() {
    // 只在"主框架自己说不清这一页是什么"时才动用它：主框架标题若是站点自我介绍
    // （网易云的「网易云音乐」就是），或者压根没有标题，才轮到 iframe 里的内容说话。
    // 主框架本来就有像样标题的站点不去掺和 —— 那说明这一页的内容就在外面，
    // 而 iframe 里更可能是广告位或挂件，拿它去盖主框架反而误伤。
    const mainTitle = genericTitle(location.hostname);
    if (mainTitle && !isGenericPageTitle(mainTitle)) return {};

    for (const f of document.querySelectorAll('iframe')) {
      let d = null;
      try {
        d = f.contentDocument;
      } catch {
        continue; // 跨域，浏览器不让读
      }
      if (!d || !d.body) continue;

      const text = (d.body.innerText || '').trim();
      // 太短的当它是空壳（广告位、埋点之流），不是内容区
      if (text.length < 80) continue;

      // 挑标题：**必须分开查、按优先级取**。
      // 写成 querySelector('h1, [class*="title" i], [class*="name" i]') 是错的 ——
      // 它返回的是文档里**最靠前**的那个匹配，而不是选择器列表里的第一个，
      // 实测因此抓到了「评论共7667条评论」当标题。
      // 另外把明显属于评论区的东西滤掉：它们也常带 title / name 这类类名。
      let title = '';
      for (const sel of [
        'h1',
        '[class*="song" i][class*="name" i]',
        '[class*="title" i]',
        '[class*="name" i]',
      ]) {
        const n = d.querySelector(sel);
        const t = ((n && n.textContent) || '').replace(/\s+/g, ' ').trim();
        if (t.length < 2 || t.length > 60) continue;
        if (/评论|回复|展开|收起/.test(t)) continue;
        title = t;
        break;
      }
      if (!title) title = (d.title || '').trim();

      const out = {};
      if (title) out.title = { value: title, via: '同域 iframe' };
      out.mainText = { value: text, via: '同域 iframe' };
      return out; // 只认第一个像样的，免得把嵌套的广告框也当内容
    }
    return {};
  }

  /* ==================================================================
   * 来源④：站点选择器 —— 捷径，命中率高但会随网站改版失效
   * ================================================================== */

  const SITE_SELECTORS = {
    title: ['h1.video-title', '.video-title', 'h1[title]'],
    creator: ['.up-name', '.up-info-container .up-name', '.username', '.up-detail-top .up-name'],
    description: ['.desc-info-text', '#v_desc', '.video-desc-container .desc-info-text', '.basic-desc-info'],
    tags: ['.tag-panel a', 'a.tag-link', '.video-tag-container a'],
    category: ['.video-category', '.video-info-meta a[href*="/v/"]'],
  };

  function fromSiteSelectors() {
    const out = {};
    for (const [field, selectors] of Object.entries(SITE_SELECTORS)) {
      if (field === 'tags') {
        const { els, sel } = queryAll(selectors);
        const vals = els.map((e) => e.textContent.trim()).filter(Boolean);
        if (vals.length) out.tags = { value: vals, via: sel };
        continue;
      }
      const { els, sel } = queryAll(selectors);
      const v = els.length ? els[0].textContent.trim() : '';
      if (v) out[field] = { value: v, via: sel };
    }
    return out;
  }

  /* ==================================================================
   * 来源③：ld+json 内嵌结构化数据 —— 跨站通用
   * ================================================================== */

  function fromLdJson() {
    const out = {};
    const put = (field, v, via) => {
      if (!out[field] && v !== undefined && v !== null && String(v).trim() !== '') {
        out[field] = { value: v, via: `ld+json ${via}` };
      }
    };

    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try {
        data = JSON.parse(s.textContent);
      } catch {
        continue;
      }
      const nodes = Array.isArray(data) ? data : data['@graph'] || [data];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const type = String(node['@type'] || '');
        const author = node.author ? (Array.isArray(node.author) ? node.author[0] : node.author) : null;
        const creator = node.creator || node.director || author;
        const creatorName = creator && (creator.name || creator);

        if (/VideoObject|Movie|TVEpisode|TVSeries|Clip|CreativeWork/i.test(type)) {
          put('title', node.name || node.headline, type);
          put('description', node.description, type);
          put('creator', creatorName, type);
          put('duration', node.duration, type);
          put('publishedAt', node.uploadDate || node.datePublished, type);
          put('identifier', node['@id'] || node.url, type);
          if (node.keywords) {
            put('tags', Array.isArray(node.keywords) ? node.keywords : String(node.keywords).split(/[,，]/), type);
          }
        } else if (/Article|Posting|Review/i.test(type)) {
          put('title', node.headline || node.name, type);
          put('description', node.description, type);
          put('creator', creatorName, type);
          put('publishedAt', node.datePublished, type);
          put('identifier', node['@id'] || node.url, type);
        } else if (/BreadcrumbList/i.test(type)) {
          const items = (node.itemListElement || [])
            .map((x) => x && (x.name || (x.item && x.item.name)))
            .filter(Boolean);
          if (items.length) put('category', items[items.length - 1], 'BreadcrumbList');
        }
      }
    }
    return out;
  }

  /* ==================================================================
   * 来源②：meta 标签
   * ================================================================== */

  function fromMeta() {
    const out = {};
    const put = (field, v, via) => {
      if (!out[field] && v !== undefined && v !== null && String(v).trim() !== '') {
        out[field] = { value: v, via };
      }
    };

    // 标题的边界：单页应用换内容时会更新**标签页标题**（用户可见的那个），
    // 但不一定会更新 og:title —— 那是写给搜索引擎的，很多站只在首次加载时设一次。
    // 必应搜索就是这样：换了搜索词，标签页标题变了，og:title 还是旧的。
    // 两边不一致时就以标签页标题为准；但如果标签页标题只是"网站自我介绍"，
    // 那说明它就是没内容，还是用 og:title。
    const ogTitle = metaOne(['property', 'og:title'], ['name', 'twitter:title'], ['itemprop', 'name']);
    const tabTitle = cleanTitle(document.title, location.hostname);
    const siteName = metaOne(['property', 'og:site_name'], ['name', 'application-name']);
    const tabIsGeneric = !tabTitle || (siteName.length >= 2 && tabTitle.includes(siteName));
    if (ogTitle && (tabIsGeneric || ogTitle.trim() === tabTitle)) {
      put('title', ogTitle, 'og:title');
    }
    put(
      'description',
      metaOne(['property', 'og:description'], ['name', 'description'], ['itemprop', 'description']),
      'description'
    );
    put('creator', metaOne(['name', 'author'], ['property', 'article:author'], ['itemprop', 'author']), 'author');
    put('duration', metaOne(['property', 'video:duration'], ['name', 'video:duration']), 'video:duration');
    put(
      'publishedAt',
      metaOne(['property', 'video:release_date'], ['property', 'article:published_time'], ['itemprop', 'datePublished']),
      'release_date'
    );

    // 标签：video:tag 是每个标签一个元素，最干净；没有它才退回 keywords
    // （keywords 是一整行逗号连接的，里面混着标题碎片和网站样板词，要靠 cleanTags 洗）
    const vt = metaMany('property', 'video:tag');
    if (vt.length) {
      put('tags', vt, 'video:tag');
    } else {
      const kw = metaOne(['name', 'keywords']);
      if (kw) put('tags', kw, 'keywords');
    }

    return out;
  }

  /* ==================================================================
   * 来源①：页面数据对象 —— 网页自己的 JS 变量，对这个站来说最准
   * ================================================================== */

  const STATE_PATHS = {
    title: ['title', 'long_title', 'epTitle', 'seasonTitle', 'headline'],
    category: ['tname_v2', 'tname', 'subTitle', 'categoryName', 'typeName', 'seasonTypeName', 'channelName'],
    duration: ['duration', 'episodeDuration', 'length'],
    publishedAt: ['pubdate', 'release_date', 'ctime', 'publishTime', 'datePublished'],
    description: ['desc', 'evaluate', 'summary', 'introduction', 'content'],
    creator: ['owner.name', 'upName', 'author.name', 'staff.name', 'uname'],
    creatorBio: ['sign', 'owner.sign', 'upData.sign'],
    identifier: ['bvid', 'ep_id', 'season_id', 'media_id', 'aid', 'cid'],
  };

  function fromState(containers) {
    const out = {};
    if (!containers) return out;

    for (const [field, paths] of Object.entries(STATE_PATHS)) {
      for (const [cname, c] of Object.entries(containers)) {
        const scalars = c.scalars || {};
        for (const p of paths) {
          const v = scalars[p];
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            out[field] = { value: v, via: `${cname}.${p}` };
            break;
          }
        }
        if (out[field]) break;
      }
    }

    // 标签：B站把普通视频的标签单独挂在顶层的 tags 数组上，不在 videoData 里
    for (const [cname, c] of Object.entries(containers)) {
      if (c.isArray && (c.items || []).length && !out.tags) {
        const vals = c.items.filter((x) => x && String(x).trim());
        if (vals.length) out.tags = { value: vals, via: `${cname}[]` };
      }
    }

    return out;
  }

  /* ==================================================================
   * 汇集与解析
   * ================================================================== */

  /** 每个来源产出一批候选，统一成 { 字段: [{value, source, via}] } */
  function gatherCandidates(snap, opts, form) {
    const tGather = perfNow();
    const skipHeavy = !!(opts && opts.skipHeavy);
    // 正文提取是整套里最慢的一步 —— 要对每个候选元素遍历一遍子树读可见文字。
    // 两种情况直接跳过：
    //   1. 第一趟（还没等到页面数据对象）：先让面板尽快出东西
    //   2. 列表页：正文在那儿本来就是垃圾，而且规则引擎压根不会拿它判内容。
    //      这是 B站首页那类页面卡顿的主因。
    // 只跳过「首页 / 信息流」的列表页：Gemini 这类对话页会被判成列表页，
    //   若一并跳过，正文始终为空、每页都判不出内容。正文提取耗时约 5 毫秒，
    //   只有首页那种数千卡片的页面才值得跳过。
    const skipMainText = skipHeavy || (form && form.form === '列表页' && isHomepageUrl());
    const batches = [];
    const add = (sourceName, map) => {
      const fields = {};
      for (const [field, entry] of Object.entries(map || {})) {
        if (!entry) continue;
        const value = entry.value;
        if (value === '' || value === null || value === undefined) continue;
        if (Array.isArray(value) && !value.length) continue;
        fields[field] = { value, via: entry.via };
      }
      if (Object.keys(fields).length) batches.push({ source: sourceName, fields });
    };

    const host = location.hostname;

    const heuristic = {
      title: { value: genericTitle(host), via: 'h1 / document.title' },
      creator: genericCreator(),
      category: genericCategory(),
      tags: genericTags(),
    };
    // 正文提取要遍历上千个元素，是整套里最慢的一步。
    // 第一趟（还没等到页面数据对象）先跳过它，好让面板尽快出东西 ——
    // 否则这段同步计算会卡住主线程，把桥接层的回话也一起拖超时。
    let mainTextMs = 0;
    if (!skipMainText) {
      const tMain = perfNow();
      heuristic.mainText = genericMainText(form);
      mainTextMs = perfNow() - tMain;
    } else {
      lastMainTextDiag = form && form.form === '列表页'
        ? '跳过了：页型判成列表页'
        : '跳过了：第一趟不等页面数据对象';
    }

    add('页面数据对象', fromState(snap && snap.containers));
    add('meta标签', fromMeta());
    add('内嵌结构', fromLdJson());
    add('站点选择器', fromSiteSelectors());
    add('同域iframe', fromIframe());
    add('通用启发式', heuristic);

    lastPerf.gatherMs = Math.round(perfNow() - tGather);
    lastPerf.mainTextMs = Math.round(mainTextMs);
    return batches;
  }

  /**
   * 解析：每个字段在所有候选里取可信度最高的。
   * 同时统计"有几个来源支持这个值" —— 多个来源互相印证，可信度才真的高。
   * 这也是为什么不再只信一条路：单来源的值可能是错的，而我们无从判断。
   */
  function resolve(batches, ctx) {
    const byField = {};
    for (const b of batches) {
      for (const [field, entry] of Object.entries(b.fields)) {
        (byField[field] = byField[field] || []).push({
          source: b.source,
          via: entry.via,
          raw: entry.value,
          score: SCORE[b.source] || 0,
        });
      }
    }

    const result = {};
    for (const def of SCHEMA) {
      const cands = byField[def.key] || [];
      if (!cands.length) {
        result[def.key] = { value: '', source: '', via: '', support: 0, candidates: [] };
        continue;
      }

      // 按字段做归一化，顺便把配方里各来源的值统一成可比较的形式
      for (const c of cands) c.norm = normalize(def.key, c.raw, ctx);

      const usable = cands.filter((c) => c.norm !== '' && c.norm !== null);
      if (!usable.length) {
        result[def.key] = { value: '', source: '', via: '', support: 0, candidates: cands };
        continue;
      }

      usable.sort((a, b) => b.score - a.score);
      const winner = usable[0];
      const winnerKey = Array.isArray(winner.norm) ? winner.norm.join('|') : String(winner.norm);
      const support = new Set(
        usable
          .filter((c) => (Array.isArray(c.norm) ? c.norm.join('|') : String(c.norm)) === winnerKey)
          .map((c) => c.source)
      ).size;

      result[def.key] = {
        value: winner.norm,
        source: winner.source,
        via: winner.via,
        support,
        candidates: cands,
      };
    }
    return result;
  }

  /** 按字段做归一化和清洗。这里是"把原始值变成能用的值"的唯一入口。 */
  function normalize(field, raw, ctx) {
    switch (field) {
      case 'title':
        return cleanTitle(txt(raw), ctx.host);
      case 'creator':
        return txt(raw).replace(/^@/, '').trim();
      case 'category': {
        const t = txt(raw).replace(/频道$/, '').trim();
        if (!t) return '';
        // 面包屑的最后一项经常就是标题本身，那不是分类
        if (isTitleCopy(t, ctx.title)) return '';
        return t;
      }
      case 'tags':
        return cleanTags(Array.isArray(raw) ? raw : txt(raw).split(/[,，]/), ctx.title);
      // 时长要存成"秒数的文本"。parseDuration 返回的是数字，直接返回出去，
      // 这个字段的值就成了数字 —— 面板显示还看不出来，但下游拿它当字符串用
      // （askAI 里要对每个字段 .trim()）就会当场抛错，整套抓取直接失败。
      case 'duration': {
        const sec = parseDuration(raw);
        return sec ? String(sec) : '';
      }
      case 'publishedAt':
        return fmtDate(parseDate(raw));
      case 'description': {
        const s = meaningful(txt(raw));
        if (!s) return '';
        // meta 里那段是"标题 + 播放量 + UP主简介"拼起来的样板，不是创作者写的简介。
        // 放它过去，判断层就会把 UP主的自我描述当成视频内容。宁可返回空。
        if (META_DESC_BOILERPLATE.test(s)) return '';
        // 有些来源（B站的 ld+json）把简介字段直接填成了标题，那是零信息量的值
        if (isTitleCopy(s, ctx.title)) return '';
        return s;
      }
      case 'creatorBio':
        return meaningful(extractCreatorBio(txt(raw)) || txt(raw));
      case 'mainText':
        return meaningful(txt(raw));
      case 'identifier':
        return txt(raw);
      default:
        return txt(raw);
    }
  }

  /* ==================================================================
   * 页面形态：这个页面上是「一条内容」，还是「一列内容」？
   *
   * 注意：这是一个**判断层的输入，不是一个判决**。
   * 列表页不代表放行 —— 漫无目的地刷首页同样是分心。
   * 它只是告诉判断层"该用哪套判据"。
   * ================================================================== */

  // 常见的"单条内容"地址形态
  const CONTENT_URL_PATTERNS = [
    /\/video\/[A-Za-z0-9]+/i,
    /\/bangumi\/play\/ep\d+/i,
    /\/cheese\/play\/\w+/i,
    /\/read\/cv\d+/i,
    /\/question\/\d+\/answer\/\d+/i, // 知乎回答
    /\/answer\/\d+/i,
    /\/p\/\d+/i, // 知乎专栏 / 小红书笔记
    /\/s\/[A-Za-z0-9_-]{6,}/i, // 公众号文章
    /\/item\/\d+/i, // 电商商品
    /\/explore\/[A-Za-z0-9]+/i,
    /\/status\/\d+/i, // 微博 / X 的单条
    /\/watch\?v=/i, // YouTube
  ];

  // 首页 / 信息流：没有主题，只有一条条推荐。
  //
  // 结尾必须卡死（`\/?$`），不能用 \b —— 斜杠也是词边界，
  // 那样 /explore/65a1b2c3（小红书单条笔记）会被当成首页，
  // 而它是一条具体内容。
  const HOMEPAGE_PATTERNS = [
    /^\/$/,
    /^\/(home|index|explore|feed|recommend|discover|timeline|following|hot|popular)\/?$/i,
  ];

  /**
   * 这个页面的"路径" —— 把 hash 路由也算进去。
   *
   * 有些站点（网易云音乐、一部分 SPA）用 `#/xxx` 做路由，`location.pathname`
   * 永远是 `/`。只看 pathname 的话，**站内每一页都会被当成首页**：
   * 网易云的歌手页 `music.163.com/#/artist?id=6458` 就是这么被判成首页的 ——
   * 于是它走了"首页只看行为"那条规则，而滚动又发生在 iframe 里收不到，
   * 结果这一页永远不会被判断、也不会被拦。
   *
   * 判据：pathname 是 `/`、且 hash 以 `/` 开头时，用 hash 里那一段当路径。
   * `#video` 这类普通锚点不以 `/` 开头，不会被误当成路径；pathname 不是 `/`
   * 的站点（绝大多数）行为与从前完全一致 —— 所以整体替换是安全的。
   */
  function pagePath() {
    const h = location.hash.replace(/^#/, '');
    if (location.pathname === '/' && h.startsWith('/')) return h;
    return location.pathname;
  }

  // 搜索结果页：有明确主题（搜索词）
  const SEARCH_PATTERNS = [/^\/(search|so|results?)\b/i];

  // 各家网站用来放搜索词的参数名。顺序 = 优先取哪个：q 最通用，排最前。
  const SEARCH_KEY_ORDER = ['q', 'wd', 'keyword', 'query', 'search_query', 'search_key', 'word', 'kw'];
  const SEARCH_PARAM = new RegExp('[?&](' + SEARCH_KEY_ORDER.join('|') + ')=', 'i');

  /**
   * 找出页面上"长得最像的一组重复块"，返回它们的数量和文字总量。
   *
   * 为什么要连文字总量一起算：光数个数是不够的。
   * 推荐位、侧边栏、剧集列表在任何页面上都有 —— B站视频页自己也挂着二十几个
   * 推荐卡片。所以判"这是不是列表页"要看这些块**占不占整页文字的大头**，
   * 而不是它们有多少个。
   */
  /**
   * 重复区块的**块内链接占比**高于这个值，才当它是列表页的卡片。
   * 列表页每块是一个链接卡片（整块的字大半在 `<a>` 里，实测 B站首页那类接近 1）；
   * 对话页每块是纯文字（接近 0）。15% 是两者中间很宽的一段，不敏感。
   */
  const LIST_LINK_DENSITY = 0.15;

  /** "块级"标签 —— 判断一个元素是不是**叶子块**（自己里面不再有块）用的。 */
  const LEAF_TAGS = new Set(['DIV', 'SECTION', 'ARTICLE', 'P', 'PRE', 'BLOCKQUOTE']);

  /** 这个元素的**直接子元素**里有块级标签吗（有 = 它是容器，不是叶子块）。 */
  function hasBlockChild(el) {
    for (const c of el.children) if (LEAF_TAGS.has(c.tagName)) return true;
    return false;
  }

  /**
   * 这一堆"正文块"看着像**占位符 / 模板文字**吗？
   *
   * 起因：B站首页上，广告拦截插件（AdGuard / AdBlock）把广告位换成了占位元素，
   *   里面的文字是「该内容被AdGuard/AdBlock类插件屏蔽」—— 十几个**一模一样**。
   *   正文提取把它们当成正文抓了上来（那些元素通常是隐藏的，而 `visibleText`
   *   只看"是不是 script/style"，**不看 CSS 可见性**）。
   *   后果不只是界面上难看：这些字会进正文，被送进网页判定提示词，**污染判定**。
   *
   * 判据是**重复度**，不是那句具体的话 —— 以后换个插件、换了措辞，照样适用。
   */
  function looksLikePlaceholder(lines) {
    if (lines.length < 5) return false;                 // 太少，看不出重复
    const uniq = new Set(lines).size;
    return uniq / lines.length < 0.3;                   // 七成以上是重复的行
  }

  /**
   * 页面上最大的那一组"长得一样的重复区块" —— 列表页的结构信号。
   *
   * 除块数与字数外，同时回报**链接密度**。
   *   光看"块长得一样"分不出列表页和对话页：ChatGPT 的对话也是"一屏十几个
   *   结构相同的块"（每条消息一个 div）。两者的真正差别是**每块里装的是什么**：
   *     · 列表页：每块是一个**链接卡片**，整块的字大半在 `<a>` 里 → 密度高；
   *     · 对话页：每块是一段**纯文字** → 密度接近 0。
   *   判据在 pageForm 里用，理由见那边。
   */
  function biggestCardGroup() {
    let best = null;
    let bestLen = 0;
    // 按**块内文字总量**挑组，不按元素个数：按个数会挑中 24 个几乎空的布局 div
    //   （合计 120 字、整页 44 万字），页型判断因此落到「不确定」，
    //   证据中还会出现自相矛盾的数字。
    //   每组文字量只算一次，按元素缓存 —— 同一个子元素会出现在多个父容器的组里。
    const lenCache = new Map();
    const textLenOf = (el) => {
      let v = lenCache.get(el);
      if (v === undefined) {
        v = (el.textContent || '').length;
        lenCache.set(el, v);
      }
      return v;
    };
    const parents = [...document.querySelectorAll('main, section, ul, ol, div')].slice(0, 500);
    for (const p of parents) {
      const kids = p.children;
      if (kids.length < 5) continue;
      const groups = new Map();
      for (const k of kids) {
        const cls = typeof k.className === 'string' ? k.className : '';
        const key = k.tagName + '|' + cls;
        let g = groups.get(key);
        if (!g) {
          g = [];
          groups.set(key, g);
        }
        g.push(k);
      }
      for (const g of groups.values()) {
        if (g.length < 5) continue;
        let len = 0;
        for (const k of g) len += textLenOf(k);
        if (!len) continue;   // 空壳组（纯布局 div）不参与比较
        if (len > bestLen) { best = g; bestLen = len; }
      }
    }
    if (!best) return { count: 0, textLen: 0, linkDensity: 0 };

    let linkLen = 0;
    for (const el of best) {
      for (const a of el.querySelectorAll('a')) linkLen += (a.textContent || '').length;
    }
    const textLen = bestLen;
    return { count: best.length, textLen, linkDensity: textLen ? linkLen / textLen : 0 };
  }

  /**
   * 对"每个能碰到的文档"各执行一遍 —— 主文档，外加所有**同域** iframe 的文档。
   *
   * 为什么要这样：有些站点（网易云音乐）把内容连同播放器一起放在同域的 iframe 里。
   * 只认主文档的话，内容抓不到、声音暂停不了、滚动也收不到 ——
   * 表现就是"画面挡住了，歌还在唱"。
   *
   * 跨域的 iframe 读不到（浏览器不允许一个网站读另一个网站的内容），跳过 ——
   * 那种情况没有别的办法。同域的不仅能读，事件也能挂上去（见 watchIframes）。
   */
  function eachDoc(fn) {
    fn(document);
    for (const f of document.querySelectorAll('iframe')) {
      let d = null;
      try {
        d = f.contentDocument;
      } catch {
        continue;
      }
      if (d && d.body) fn(d);
    }
  }

  /** 主文档 + 同域 iframe 里，所有匹配这个选择器的媒体元素。 */
  function collectMedia(selector) {
    const out = [];
    eachDoc((d) => out.push(...d.querySelectorAll(selector)));
    return out;
  }

  /**
   * 页面上有没有"正在消费的那一条内容"。
   *
   * 判据是真实的播放器：时长的元数据加载了（duration 有值），
   * 而且画面已经出来（videoWidth 有值），并且尺寸不是小缩略图。
   * 三条都满足，基本可以确定这是一个真在用的播放器，而不是隐藏的预加载元素。
   */
  function hasPlayingMedia() {
    for (const v of collectMedia('video')) {
      if (!(v.duration > 0) || !(v.videoWidth > 0)) continue;
      const r = v.getBoundingClientRect();
      if (r.width >= 240 && r.height >= 135) return '页面上有一条正在播的视频';
    }
    return '';
  }

  function pageForm() {
    const ogType = (metaOne(['property', 'og:type'], ['name', 'og:type']) || '').toLowerCase();
    const path = pagePath();
    const evidence = [];

    // ① og:type —— 跨站标准，网站自己声明的
    if (/^(article|video|music|book|movie|tv_show)/.test(ogType)) {
      return { form: '内容页', evidence: [`og:type = ${ogType}`] };
    }

    // ② 地址形态 —— 比 og:type 更常见，但要为每个网站维护一条。
    // 注意要连查询串一起匹配：YouTube 的播放页是 /watch?v=xxx，光看路径识别不出来。
    const full = path + location.search;
    if (CONTENT_URL_PATTERNS.some((re) => re.test(full))) {
      return { form: '内容页', evidence: ['地址形态像单条内容'] };
    }

    // ③ 页面上有正在播的视频 —— 这一页的主体就是那一条内容。
    //    必须排在"重复区块"前面：游戏详情页、活动页这类地方，
    //    主体是一条视频，旁边照样挂着一堆推荐卡片。
    const media = hasPlayingMedia();
    if (media) return { form: '内容页', evidence: [media] };

    const looksLikeList =
      HOMEPAGE_PATTERNS.some((re) => re.test(path)) ||
      SEARCH_PATTERNS.some((re) => re.test(path)) ||
      SEARCH_PARAM.test(location.search);
    if (looksLikeList) evidence.push('地址形态像列表/搜索');

    // ④ 结构信号：重复区块，而且要它们占整页文字的大头才算列表页
    const group = biggestCardGroup();
    const pageTextLen = document.body ? (document.body.textContent || '').length : 0;
    const ratio = pageTextLen ? group.textLen / pageTextLen : 0;
    // 占比保留小数：整页 44 万字、这组只占 0.03% 时，取整会写成「占 0%」，
    // 和「24 个重复区块」摆在一起自相矛盾。
    const pct = (ratio * 100).toFixed(ratio >= 0.01 ? 1 : 2);

    if (group.count >= 8 && ratio > 0.5) {
      // **块内链接占比**这条用于避免"对话页被误判成列表页"：
      //   ChatGPT / Claude 网页版的对话也是"一屏十几个结构相同的块"（每条消息一个 div），
      //   正好撞在这条上 → 判成列表页 → **正文整个跳过** → AI 手里只剩标题，
      //   只能回一句「内容缺失」。用户就是这么撞上的。
      //   两者的真正差别是**每块里装的是什么**：列表页是链接卡片，对话页是纯文字。
      if (group.linkDensity > LIST_LINK_DENSITY) {
        return { form: '列表页', evidence: [...evidence,
          `${group.count} 个重复区块，占了整页 ${pct}% 的文字`,
          `块内链接占 ${Math.round(group.linkDensity * 100)}%`] };
      }
      // 链接密度低 → 重复但**成篇**（对话、评论、问答），不是卡片墙：
      // 不当列表页，往下走（多半落到"不确定"），正文照取。
      evidence.push(`${group.count} 个重复区块，但块里几乎没链接（占 `
        + `${Math.round(group.linkDensity * 100)}%）—— 按成篇内容处理`);
    }
    if (evidence.length && group.count >= 3 && ratio > 0.3
        && group.linkDensity > LIST_LINK_DENSITY) {
      return { form: '列表页', evidence: [...evidence, `重复区块 ${group.count} 个，占 ${pct}%`] };
    }

    // ⑤ 标题数量兜底
    const h1s = document.querySelectorAll('h1').length;
    if (h1s === 1 && group.count < 3) {
      return { form: '内容页', evidence: [`只有一个 h1，重复区块 ${group.count} 个`] };
    }
    // 链接密度这一条要跟上面 ④ 同一套判据：Gemini 的对话页
    //   每条消息是一个重复块，og:type 又是 website，于是被这条兜底直接判成列表页。
    //   卡片墙的块里链接多，成篇的对话/评论链接少 —— 少的不算列表。
    if (ogType === 'website' && group.count >= 5 && group.linkDensity > LIST_LINK_DENSITY) {
      return { form: '列表页', evidence: ['og:type = website 且有重复区块'] };
    }

    return {
      form: '不确定',
      evidence: [...evidence, `h1 ${h1s} 个，重复区块 ${group.count} 个（占 ${pct}%）`],
    };
  }

  /**
   * 用户这次导航时输入/点击的搜索词。
   * 这是用户意图最直接的表达 —— 他自己打出来的字，比任何猜出来的标签都准。
   * 网购场景要靠它，B站搜教程、知乎搜问题也靠它。
   */
  function searchKeyword() {
    try {
      const u = new URL(location.href);
      // 按"标准程度"的顺序试，而不是按地址里的先后。
      // q 是最通用的（Google / 必应 / 淘宝 / YouTube 都用它），所以排最前。
      for (const wanted of SEARCH_KEY_ORDER) {
        for (const [k, v] of u.searchParams) {
          if (k.toLowerCase() === wanted && v.trim()) return v.trim();
        }
      }
    } catch {
      /* 地址不合法就算了 */
    }
    // 有些站把搜索词放在路径里，比如 /search/关键词
    const m = location.pathname.match(/\/(?:search|so)\/([^/?#]+)/i);
    if (m) {
      try {
        return decodeURIComponent(m[1]).trim();
      } catch {
        return m[1].trim();
      }
    }
    return '';
  }

  /**
   * 这次导航"有没有目的"。
   * 为"列表页该不该拦"准备的：搜完点进来下滑，和打开首页直接下滑，
   * 消费的性质完全不同。现在只采集信号，还没拿去判断。
   */
  function intentSignal() {
    const evidence = [];
    const keyword = searchKeyword();
    if (keyword) evidence.push(`搜索词「${cap(keyword, 40)}」`);
    if (/\/(search|so|results?)\b/i.test(pagePath())) evidence.push('当前是搜索结果页');
    const ref = document.referrer || '';
    if (/google\.|bing\.|baidu\.|duckduckgo\.|sogou\.|so\.com|yandex\./i.test(ref)) {
      evidence.push('从搜索引擎点进来的');
    }
    if (/\/search|\/so\/|[?&](q|wd|keyword|query)=/i.test(ref)) evidence.push('从站内搜索结果点进来的');
    return { purposeful: evidence.length > 0, evidence, keyword };
  }

  /* ==================================================================
   * 页面类型（网站自己的分类，用于展示和排查）
   * ================================================================== */

  function pageType() {
    const host = location.hostname;
    const path = pagePath();
    if (host === 'live.bilibili.com') return '直播间';
    if (/^\/video\//.test(path)) return '视频详情页';
    if (/^\/bangumi\//.test(path)) return '番剧 / 剧集';
    if (/^\/cheese\//.test(path)) return '课堂 / 付费课程';
    if (/^\/(list|medialist)\//.test(path)) return '合集 / 播放列表';
    if (/^\/read\//.test(path)) return '专栏文章';
    if (host === 'search.bilibili.com') return '搜索结果页';
    if (/^\/(search|so|results?)\b/i.test(path) || SEARCH_PARAM.test(location.search)) {
      return '搜索结果页';
    }
    return '未分类页面';
  }

  /* ==================================================================
   * 抓一次
   * ================================================================== */

  /**
   * 把六个来源的候选汇总成最终结果。
   * snap 为 null 表示页面数据对象还没拿到 —— 这时只有 meta / 内嵌结构 / 通用启发式三条路，
   * 依然能出一版结果，不用干等。
   */
  function buildResult(snap, opts) {
    const host = location.hostname;
    // 页面形态在这里算一次，往下传给抓取层用 —— 它在里面还要决定
    // "要不要提取正文"，而那个判断依据正是页面形态。
    const form = pageForm();
    const batches = gatherCandidates(snap, opts, form);
    const gatherMs = lastPerf.gatherMs;
    const mainTextMs = lastPerf.mainTextMs;

    // 标题要先用起来：标签清洗需要用标题来判断哪些是标题碎片
    const ctx = { host, title: '' };
    const preTitle = resolve(batches, ctx).title;
    // 标题必须转成字符串再往下传：标签清洗、简介去重都拿它做比对，
    // 万一某个来源给出数字或对象，不能让它把后面整层带崩。
    ctx.title = typeof preTitle.value === 'string' ? preTitle.value : '';

    const tResolve = perfNow();
    const fields = resolve(batches, ctx);
    const resolveMs = Math.round(perfNow() - tResolve);

    // 内容 ID：优先用页面给的，没有就从地址里抠
    if (!fields.identifier.value) {
      const got = idFromUrl();
      fields.identifier = {
        value: got.id,
        // `地址栏 ID` = 路径里那一段真是内容的编号（进指纹第 ① 层）；
        // `地址栏` = 拿整条路径兜底，不是 ID（第 ① 层会把它排掉，见 mainFingerprint）。
        source: got.strong ? '地址栏 ID' : '地址栏',
        via: got.strong ? 'pathname ID' : 'pathname',
        support: 1,
        candidates: fields.identifier.candidates,
      };
    }

    const durationSec = parseDuration(fields.duration.value);
    const result = {
      pageType: pageType(),
      form,
      intent: intentSignal(),
      fields,
      batches,
      snap,
      durationSec,
      // 正文那一步走到哪了 —— 给抓取报告用（见 lastMainTextDiag）
      mainTextDiag: lastMainTextDiag,
      // 抽取耗时（毫秒）：gather = 六路来源汇总（含正文），mainText = 其中正文那一步，
      // resolve = 字段解析。给"要不要做快路径"提供依据，不参与判定。
      perf: { gatherMs, mainTextMs, resolveMs },
    };
    // 指纹要用到 title / mainText / identifier，所以得等 fields 算完
    result.fingerprint = fingerprintOf(result);
    return result;
  }

  /**
   * 从地址里认出内容编号，比如 BV1gjh66kEbx / ep6250276 / cv123456。
   *
   * 返回 `{ id, strong }`：`strong` 表示"这是网页给这一条内容专用的编号"，
   * 而不是把整条路径当编号兜底（兜底那个不是 ID，只是一段地址 ——
   * 见 mainFingerprint 第 ① 层的排除规则）。
   *
   * 通用形态（`/chat/<32 位十六进制>`、UUID）作为强 ID：
   *   SPA 的对话 ID 位于路径中，按旧规则只算"地址栏"，指纹会落到整条地址；
   *   地址带有投放参数，换入口即换指纹。路径中的 ID 跨入口稳定：同一内容从任何入口
   *   进入都是同一个值。判据只要求"最后一段是长十六进制 / UUID"，不区分站点。
   */
  function idFromUrl() {
    const m = pagePath().match(/\/(BV[0-9A-Za-z]+|av\d+|ep\d+|ss\d+|md\d+|cv\d+)/);
    if (m) return { id: m[1], strong: true };
    const segRaw = pagePath().split('/').filter(Boolean).pop() || '';
    const seg = segRaw.replace(/\.(s?html?|php|aspx?)$/i, '');
    if (/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i.test(seg)) {
      return { id: seg, strong: true };
    }
    // 稳定路径 ID 的两类例外：央视稿号（ARTIGD…shtml）、UP 主页（/13030183）。
    //   央视文章没有内容 ID 时身份落到整条地址，正文一抖就触发重判。
    // 5 位数字同样视为强 ID：百度百科的 vbaike 词条为 /…/90597；
    //   不按强 ID 处理时页面被判成"不确定"，正文按 3 块门槛收不到。
    if (/^[A-Za-z0-9_-]{16,}$/.test(seg) || /^\d{5,}$/.test(seg)) {
      return { id: seg, strong: true };
    }
    return { id: pagePath(), strong: false };
  }

  /* ==================================================================
   * 内容指纹：这条内容"是谁"。
   * 从最准的一层层退到最模糊的，前四层都拿不到才用最后一层。
   * 用途：同一条内容被抓到多次时，判断层只判一次，不重复花钱。
   * ================================================================== */

  // 跟踪参数的剔除规则、以及"哪些通用参数只在值是投放串时才剔"，只在
  // `page-identity.js` 里实现一份（`stripTracking` 由那边导出，这里直接调用）。
  // 规则与理由集中在该文件注释中；修改判定只改那里，不要在本文件复制一份。

  function canonicalUrl() {
    const el = document.querySelector('link[rel="canonical"]');
    return el ? (el.getAttribute('href') || '').trim() : '';
  }

  /**
   * 去掉跟踪参数、把参数排序、去掉锚点 —— 让同一条内容的地址长得一样。
   * 实现只有一份，在 `page-identity.js`（搬过去）。
   * hash 路由站点（网易云音乐这类）的 hash 是**路径**，那边会保留；
   *   `#video` 这种普通锚点照旧去掉。理由见 page-identity.js。
   */
  function stripTracking(href) {
    return FocusPageIdentity.stripTracking(href);
  }

  /* ==================================================================
   * 结论仓库：按「内容身份」缓存判定结论
   *
   * 为什么不再拿指纹当缓存键：指纹里带「正文前 120 字」，滚一下、自动刷新多一行、
   * 翻译插件改几个字，就成了"另一条内容" —— 同一篇文章一天能被判几十次。
   * 这里改成：**先认这一条内容是谁**（内容 ID / 搜索词 / 规范化地址），同一个身份
   * 24 小时内只问一次 AI；内容真变了（正文相似度跌破 0.7）才重判。
   *
   * 与 AI 结论缓存（background.js 的 chrome.storage.session）分工不同：
   *   那份是"同一份提示词输入别重复花钱"，关浏览器就没；这份是"同一条内容别重复判"，
   *   存 local、跨重启有效。两份都在，命中哪份都不花钱。
   * 判错了不要紧：用户申诉采纳后照样放行；手动「重新抓取」会强制重判并覆盖。
   * ================================================================== */
  const VERDICT_CACHE_KEY = 'pageVerdictCache';
  // 结论仓库有效期系统固定为 1 天，界面不提供修改入口。
  // 每次现算：设置在页面存活期间可能被服务端对账更新。
  function verdictTtlMs() {
    const d = Number(settings && settings.verdictTtlDays);
    return (d > 0 ? d : 1) * 86400000;
  }
  const VERDICT_SIM_MIN = 0.7;               // 正文相似度低于它就当"换了内容"
  let verdictCache = {};
  let lastCacheNote = '本次：还没判过';

  function todayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function loadVerdictCache(done) {
    try {
      storageGet({ [VERDICT_CACHE_KEY]: {} }, (v) => {
        void chrome.runtime.lastError;
        const all = (v && v[VERDICT_CACHE_KEY]) || {};
        const now = Date.now();
        // 载入是异步的：读盘期间可能已经判过一次、往内存里写了一条。
        //   直接覆盖会把刚写的那条抹掉（表现就是"刚判过、下一次又不认"）。
        //   所以先把盘里的装进去，再把内存里更新的盖上来。
        const mem = verdictCache || {};
        verdictCache = {};
        for (const [k, e] of Object.entries(all)) {
          if (e && now - (e.at || 0) < verdictTtlMs()) verdictCache[k] = e;
        }
        for (const [k, e] of Object.entries(mem)) verdictCache[k] = e;
        if (done) done();
      });
    } catch { if (done) done(); }
  }

  function saveVerdictCache() {
    try { chrome.storage.local.set({ [VERDICT_CACHE_KEY]: verdictCache }); } catch { /* 忽略 */ }
  }

  // 其他标签页写入的条目需要**合并进来**。
  //   每个标签页各持一份内存副本，只在页面加载时读一次盘；A 标签刚写入的条目，
  //   B 标签内存中没有，B 会重复调用模型。两个标签加载时间错开时即可复现。
  //   仅监听并合并（按写入时间取新），不删除；过期由 TTL 管理。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch || !ch[VERDICT_CACHE_KEY]) return;
      const all = ch[VERDICT_CACHE_KEY].newValue || {};
      for (const [k, e] of Object.entries(all)) {
        const cur = verdictCache[k];
        if (!cur || (e && (e.at || 0) > (cur.at || 0))) verdictCache[k] = e;
      }
    });
  } catch { /* 挂不上最多还是老样子 */ }

  // 两个总开关是**只读副本**，由 background 对账时写进本地存储。
  // 这里跟上：主界面一关「拦截遮罩」，已经打开的页面立刻停止拦截，不必刷新。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch) return;
      const judgeWasOff = settings.judgeOn === false
        || (ch.judgeOn && ch.judgeOn.oldValue === false);
      let changed = false;
      for (const k of ['focusOn', 'judgeOn', 'maskOn', 'panelDev']) {
        if (!ch[k]) continue;
        settings[k] = ch[k].newValue;
        changed = true;
      }
      if (!changed) return;
      // 拦截从"开"切到"关"：把还盖着的遮罩撤掉，页面恢复可用。
      if (settings.maskOn === false && halted) {
        halted = false;
        lastVerdict = null;
        renderedKey = '';
        hideMask();
      } else if (ch.maskOn && settings.maskOn !== false && !halted) {
        // 仅记录 → 全功能：当前结论已经是拦截就立刻盖罩，
        // 不必等下一次判定 —— 面板已经写着「拦截」，页面却还露着。
        const v = pageVerdictFor(lastData);
        if (v && v.decision === 'block' && v.key !== releasedKey && !tempPassActive()) {
          halted = true;
          lastVerdict = v;
          showMask(v);
        }
      }
      // 模式徽标与状态词跟着开关走，不必等下一次判定。
      if (hasRendered && !orbDragActive) render(lastData);
      // 休眠 → 全功能/仅记录，或当前结论仍是休眠遗留的 `mode-off`：必须重判。
      // 清掉 renderedKey 强制重画 —— 内容没变时 run() 默认不重画，否则面板会
      // 停在「抓取中」不再更新。
      const stale = settings.judgeOn !== false && isStaleModeOff(pageVerdictFor(lastData));
      if (settings.judgeOn !== false && (judgeWasOff || stale)) {
        renderedKey = '';
        run(false, { repaint: true });
      }
    });
  } catch { /* 同上 */ }

  // 黑白名单与时间元数据：服务端一改就重判一次。
  // 白名单 5 分钟到点也要重判 —— 已打开的标签页不能等刷新才放行。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch) return;
      let hit = false;
      for (const k of ['whitelist', 'blacklist', 'whitelistMeta', 'blacklistMeta']) {
        if (!ch[k]) continue;
        settings[k] = ch[k].newValue;
        hit = true;
      }
      if (!hit) return;
      scheduleWhiteActivation();
      run(true);
    });
  } catch { /* 挂不上最多是名单改动要等下次判定 */ }

  /* ── 面板成绩单（后台记账，见 background.js 的 TALLY 段）──
   * 不在内容脚本记账的原因：按标签页各记一份，多标签互相覆盖，跨午夜还会把昨天的数
   * 带进今天。
   * 三个数均由后台提供：calls 读用量账（与「用量」页同一份），hits / cached 由本脚本
   * 每命中一次上报一次。 */
  let tally = { day: '', calls: 0, hits: 0, cached: 0, ok: false };

  function tallyLine() {
    return '今日网页汇总：调用 AI 判定 ' + tally.calls
      + ' 次，命中缓存 ' + tally.hits + ' 次';
  }

  function refreshTally(done) {
    try {
      chrome.runtime.sendMessage({ type: 'verdict-tally' }, (r) => {
        void chrome.runtime.lastError;
        if (r && typeof r.calls === 'number') {
          tally = { ...r, ok: true };
          // 面板已在屏上就原地改这一行，不整帧重画。
          if (tallyEl && tallyEl.isConnected) tallyEl.textContent = tallyLine();
        }
        if (done) done();
      });
    } catch { if (done) done(); }
  }

  function bumpTally(field) {
    // 一次可以记多格：AI 缓存命中要同时记「命中缓存」和「会话防抖命中」，
    // 分两条消息会在后台 get→set 之间互相覆盖，丢掉其中一笔。
    const fields = Array.isArray(field) ? field : [field];
    try {
      chrome.runtime.sendMessage({ type: 'verdict-bump', fields }, () => {
        void chrome.runtime.lastError;
        // 后台记完这一笔再读总账，否则读到的还是旧数。
        refreshTally();
      });
    } catch { /* 忽略 */ }
  }

  // 本页（同一地址，本标签页）的调用与命中次数。
  // 全天数字与「本次」含义不同：判定详情里的一条 AI 调用与面板的「命中缓存」可以并存，
  //   前者是第一次调用，后者是之后的命中。同时显示本页两个计数即可读出先后关系。
  // 计数**落盘**（chrome.storage.local 的 `pageStats`）：只存在内存时页面一刷新就归零，
  //   面板的「本页：调用 AI 1 次」会与判定流水对不上。
  let pageStats = { day: '', map: {} };
  function pageLineText(key) {
    const ps = (pageStats.map && pageStats.map[key || pageKey()]) || { ai: 0, hits: 0 };
    return '本页：调用 AI ' + ps.ai + ' 次 · 命中缓存 ' + ps.hits + ' 次';
  }
  function loadPageStats(done) {
    try {
      storageGet({ pageStats: null }, (v) => {
        void chrome.runtime.lastError;
        const p = v && v.pageStats;
        const day = todayKey();
        pageStats = (p && p.day === day && p.map && typeof p.map === 'object')
          ? p : { day, map: {} };
        if (pageLineEl && pageLineEl.isConnected) pageLineEl.textContent = pageLineText();
        if (done) done();
      });
    } catch { if (done) done(); }
  }
  function bumpPage(key, field) {
    const day = todayKey();
    if (pageStats.day !== day) pageStats = { day, map: {} };
    const st = pageStats.map[key] || { ai: 0, hits: 0 };
    st[field] = (st[field] || 0) + 1;
    pageStats.map[key] = st;
    try { chrome.storage.local.set({ pageStats }); } catch { /* 忽略 */ }
    // 同一内容重判可能不整帧重画，这一行要就地更新。
    if (pageLineEl && pageLineEl.isConnected) pageLineEl.textContent = pageLineText();
  }

  /**
   * 判定结果记账的**唯一出口**。
   *
   * 面板只认两类：
   *   · `ai`   —— 真实模型调用（花钱的那一次）；
   *   · `cache` —— 任何“沿用旧结论”：24 小时结论库、后台 AI 结果缓存、
   *                同站采样复用、对话页限频/正文暂空沿用。
   * 本地规则命中不计数：工具站、黑名单等不单独显示。
   * 今日 tally 的 `hits` 与页面 `hits` 同一口径；`cached` 只作 AI 缓存的细分，
   * 供「复制诊断报告」用，不影响面板主行。
   */
  function noteJudgeOutcome(outcome, cacheKind, key) {
    const k = key || pageKey();
    if (outcome === 'ai') {
      bumpPage(k, 'ai');
      return;
    }
    if (outcome !== 'cache') return;
    bumpPage(k, 'hits');
    // AI 缓存命中同时记细分；一次消息写两格，避免两次 get→set 互相覆盖。
    bumpTally(cacheKind === 'ai' ? ['hits', 'cached'] : 'hits');
  }
  // 别的标签页判定后，本页的「本页 / 今日」计数跟上。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch) return;
      if (ch.pageStats) {
        const p = ch.pageStats.newValue;
        if (p && p.day === todayKey() && p.map && typeof p.map === 'object') {
          pageStats = p;
          if (pageLineEl && pageLineEl.isConnected) pageLineEl.textContent = pageLineText();
        }
      }
      // usage 是「今日 calls」的源头；verdictTally 是 hits/cached。
      if (ch.verdictTally || ch.usage) refreshTally();
    });
  } catch { /* 挂不上只影响跨页计数 */ }
  // 切回本标签页时补一次：别的标签页可能刚判过。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    refreshTally();
    loadPageStats();
    // 切回本页立刻探一次服务，不等 10 秒心跳。
    try {
      chrome.runtime.sendMessage({ type: 'service-check' }, () => {
        void chrome.runtime.lastError;
      });
    } catch { /* 忽略 */ }
  });

    /**
   * 手动重试站点性质：绕过 `run()` 的 10 分钟节流，只问这一次。
   * 失败后把 `siteKindTriedAt` 写上，避免紧接着的 `run()` 又自动问一遍。
   */  /**
   * 「本域采样」这一行的内容。
   * 把判定次数、阈值、采样状态、以及**卡在哪一关**写清楚 —— 规则和
   * maybeProposeToolSite() 里那几条一一对应，改那边记得改这边。
   */  /** 面板上那一行（三个全局数 + 本页两个数 + 本次结论）。 */  /** 归一化正文，用作版本比较。 */
  function versionText(data) {
    const t = String((data && data.fields && data.fields.mainText && data.fields.mainText.value) || '')
      .replace(/\s+/g, ' ').trim();
    // 取「头 400 + 尾 400」而不是"前 800"：对话页的新回答长在**尾部**，
    //   只取开头的话，追问再多轮，版本也纹丝不动 —— 缓存永远命中，等于再也不重判。
    if (t.length <= 800) return t;
    return t.slice(0, 400) + '…' + t.slice(-400);
  }

  /** 字符三元组 Jaccard。够用、纯本地、不用引模型。 */
  function textSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const grams = (s) => {
      const set = new Set();
      for (let i = 0; i + 2 < s.length; i++) set.add(s.slice(i, i + 3));
      return set;
    };
    const A = grams(a);
    const B = grams(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    return inter / (A.size + B.size - inter);
  }

  /**
   * 这一条内容"是谁"。
   *   · 搜索页 → 站点 + 搜索词（结果条数变了不算换内容）
   *   · 有真内容 ID（BV / status / 笔记 / 对话 UUID / 路径 ID）→ 用它
   *   · 其余 → 去掉跟踪参数的地址
   */
  /**
   * 内容身份（收口）：判定只有一份实现，在 `page-identity.js`。
   * 这里只负责把"事实"从 DOM 与页面数据里取出来，交给它算。
   * `key` 的 id 支带域名（不同站同编号不再共用结论）；旧键双查见 verdictLookup。
   */
  function contentIdn(data) {
    const f = (data && data.fields) || {};
    const kw = String((data && data.intent && data.intent.keyword) || '');
    return FocusPageIdentity.contentIdentity({
      href: location.href,
      host: location.hostname,
      keyword: kw || searchKeyword(),
      canonical: canonicalUrl(),
      ogUrl: metaOne(['property', 'og:url'], ['name', 'og:url']),
      identifier: f.identifier,
      title: (f.title && f.title.value) || '',
      mainText: (f.mainText && f.mainText.value) || '',
    });
  }

  /** 身份键 + 类别。结论仓库、对话页限频用它。 */
  function identityOf(data) {
    const idn = contentIdn(data);
    return { key: idn.key, kind: idn.kind };
  }

  /**
   * 版本怎么取，取决于"这一页是什么"：
   *   · 内容页 + 真内容 ID（B站视频、文章、推文）→ **标题 + 简介的前 200 字**。
   *     内容 ID 已唯一确定内容，正文中混入的播放器文字（"00:05/"、优先使用 HEVC）、
   *     评论、推荐位都不应改变版本。实测同一视频页两次抓到的正文会在"简介"与
   *     "播放器控件"之间跳变，导致版本判定为变化、缓存无法命中。
   *   · 其余（对话、SPA、看不准的页面）→ 全文头 400 + 尾 400，尾部变化算新版本。
   */
  function versionTextFor(id, data) {
    const f = (data && data.fields) || {};
    const val = (k) => String((f[k] && f[k].value) || '');
    const isContent = data && data.form && data.form.form === '内容页';
    if (isContent) {
      // 内容页只用「标题 + 简介」判版本，**不回退到正文**（第二次修）。
      //   回退过一版，B站无简介的视频就退到 mainText，而 mainText 在"简介块"和
      //   "播放器控件块"之间来回跳 —— 版本照样每次都变，缓存还是不命中。
      //   标题 + 简介是这一条内容里最稳的两样。
      const head = (val('title') + '|' + val('description').slice(0, 200)).replace(/\s+/g, ' ').trim();
      return head.slice(0, 400);
    }
    const body = versionText(data);
    if (body) return body;
    // 没有正文的页面（工具页 / 仪表盘 / 列表页）返回**空串**时，条目中的正文记为空，
    //   下一次 `textSimilarity('', '')` 恒为 0，结果永远判为"内容变了"，无法命中。
    //   标题是这类页面唯一稳定的字段，用它兜底。
    return val('title').replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  /** 旧的无域名 id 键可能属于别的站：条目里存了 `url`，必须同站才认。 */
  function sameHostEntry(e) {
    try { return new URL(String((e && e.url) || '')).hostname === location.hostname; } catch { return false; }
  }

  /** 命中返回结论对象；未命中返回 null。 */
  function verdictLookup(data) {
    const idn = contentIdn(data);
    const id = { key: idn.key, kind: idn.kind };
    // 同一个页面在不同次抓取里，身份可能一个走"内容 ID"、一个走"规范化地址"
    //   （页面结构未渲染完时认不出内容 ID）。因此写入时两个键都写、查询时两个都试；
    //   键对不上会导致缓存该命中时仍然调用模型。
    const cands = [{ key: id.key, verifyHost: false }];
    if (id.key.indexOf('id:') === 0) cands.push({ key: 'url:' + pageKey(), verifyHost: false });
    if (id.kind === 'search') cands.push({ key: 'url:' + pageKey(), verifyHost: false });
    // 改键（id 支带域名）：旧键双查。无域名的旧 id 键必须用条目里的 url 校验同站。
    for (const l of FocusPageIdentity.legacyKeys(idn, location.hostname)) {
      if (!cands.some(c => c.key === l.key)) cands.push({ key: l.key, verifyHost: !!l.verifyHost });
    }
    let e = null;
    let usedKey = '';
    for (const c of cands) {
      const x = verdictCache[c.key];
      if (!x) continue;
      if (c.verifyHost && !sameHostEntry(x)) continue;
      e = x; usedKey = c.key;
      break;
    }
    // 旧键命中 → 搬到新键下；同站的旧无域名 id 键顺手删掉，免得再被别的站读到。
    if (e && usedKey !== id.key) {
      verdictCache[id.key] = e;
      if (usedKey.indexOf('id:') === 0) delete verdictCache[usedKey];
      saveVerdictCache();
    }
    if (!e) { lastCacheNote = '本次：结论库未命中（' + id.key + '）'; return null; }
    const now = Date.now();
    if (now - (e.at || 0) >= verdictTtlMs()) { delete verdictCache[usedKey]; saveVerdictCache(); lastCacheNote = '本次：结论库未命中（条目已过期）'; return null; }
    // 行为类结论（"无目的浏览"等）取决于当时的操作，写入仓库后会让首页被当成已判定
    //   直接拦截。读到这类条目即丢弃，本次重新走规则；当前版本不再写入这类条目。
    // 旧条目可能没有理由字段，这类条目会直接拦截而无法说明原因。
    //   没有理由的结论一律视为未命中，重判一次并写入带理由的新条目。
    if (!e.reason) {
      delete verdictCache[usedKey]; saveVerdictCache();
      lastCacheNote = '本次：结论库未命中（旧条目无理由，重判）';
      return null;
    }
    if (/无目的浏览|连续滚动/.test(e.rule || '')) {
      delete verdictCache[usedKey]; saveVerdictCache();
      lastCacheNote = '本次：结论库未命中（旧版行为类条目已移除）';
      return null;
    }
    if (id.kind !== 'search') {
      const now0 = versionTextFor(id, data);
      // 长度差得多就直接算变了（相似度对"只长了一截"不敏感，这一条兜住它）
      const L0 = (e.text || '').length;
      const L1 = now0.length;
      // 两边都没有可比正文时**跳过相似度**：`textSimilarity('', '')` 返回 0，低于门槛，
      //   会把没有正文的页面判为内容变化，永远无法命中。身份（内容 ID / 规范化地址）
      //   已经对上，版本无从比较时按同一版本处理。
      //   只有一边为空仍按内容变化处理：重判后会带标题兜底重新写入，之后可正常命中。
      if (L0 || L1) {
        if (L0 > 100 && L1 > 100 && (L0 / L1 > 1.4 || L1 / L0 > 1.4)) { lastCacheNote = '本次：结论库未命中（正文长度变化）'; return null; }
        const sim = textSimilarity(e.text || '', now0);
        if (sim < VERDICT_SIM_MIN) {
          lastCacheNote = '本次：结论库未命中（正文相似度 ' + sim.toFixed(2) + '，' + L0 + ' 字 vs ' + L1 + ' 字）';
          return null;
        }
      }
    }
    e.hits = (e.hits || 0) + 1;
    lastCacheNote = '本次：结论库命中（' + usedKey + '）';
    saveVerdictCache();
    // 没有理由字段的旧条目：在结论中注明，避免把「缓存命中」当成完整依据。
    const why = e.reason ? '：' + e.reason : '（旧条目：写入时未记录理由，可点「重新抓取」重判）';
    return {
      decision: e.verdict === 'block' ? 'block' : 'allow',
      rule: '结论仓库命中（24 小时内已判过此内容）：'
        + (e.verdict === 'block' ? '拦截' : '放行') + why,
      source: 'ai',
      cached: true,
      key: pageKey(),
      // 面板显示"沿用 HH:mm 的结论"用：缓存条目的写入时刻。
      reuseAt: Number(e.at) || 0,
      // 分数与理由原样带回去（面板 / 遮罩 / 流水都靠它显示"为什么"）
      d: Number.isFinite(e.d) ? e.d : null,
      c: Number.isFinite(e.c) ? e.c : null,
      reason: e.reason || '',
      // 当时那次 AI 调用的 id —— 缓存命中时也能翻开原始往来
      cid: String(e.cid || ''),
      callTs: Number(e.callTs) || 0,
      // 依据：这一轮没调模型，沿用仓库里那份结论。
      bt: pageBt({ reuse: 'cache' }),
    };
  }

  function verdictStore(data, verdict) {
    if (!verdict || (verdict.decision !== 'block' && verdict.decision !== 'allow')) return;
    const id = identityOf(data);
    // 没有正文的抓取（页面重载瞬间）**不覆盖已有条目**：
    //   否则会把"有正文时判的结论"换成"只有标题时判的结论"，等正文回来版本对不上，
    //   又要重判一次 —— ChatGPT 反复调 AI 就是这么来的。
    {
      const f = (data && data.fields) || {};
      const len = String((f.mainText && f.mainText.value) || '').length
                + String((f.description && f.description.value) || '').length;
      if (!len && verdictCache[id.key]) return;
    }
    const entry = {
      verdict: verdict.decision,
      rule: verdict.rule || '',
      // 结构化原因：站点免判/工具站这类没有分数的结论，
      // 命中缓存时靠它把 why 带回来，Day 才能按规则继承。
      why: verdict.why || '',
      text: versionTextFor(id, data),
      at: Date.now(),
      hits: 0,
      kind: id.kind,
      // 分数、把握、理由：命中缓存时也要能说明结论依据。
      d: Number.isFinite(data && data.ai && data.ai.distraction_score) ? data.ai.distraction_score : null,
      c: Number.isFinite(data && data.ai && data.ai.confidence) ? data.ai.confidence : null,
      reason: String((data && data.ai && data.ai.reason) || '').slice(0, 120),
      // 当时那次 AI 调用的 id：命中缓存时靠它取出「当时的提示词与模型原话」，
      // 否则缓存命中记录只剩一句结论。
      // 会话缓存命中（background 那份）没有 cid，存空串；那种情况只少一个入口。
      cid: String((data && data.ai && data.ai.callCid) || '').slice(0, 40),
      callTs: Number(data && data.ai && data.ai.callTs) || 0,
      // 下面三项仅用于「主界面 › 缓存管理」，不参与判定与命中判断。
      url: location.href,
      title: String(document.title || '').slice(0, 160),
      ident: String((data && data.fields && data.fields.identifier && data.fields.identifier.value) || '').slice(0, 120),
    };
    verdictCache[id.key] = entry;
    // 有内容 ID 的页面，顺便用规范化地址再存一份（查的时候两个都试）
    if (id.key.indexOf('id:') === 0) verdictCache['url:' + pageKey()] = { ...entry, kind: 'content' };
    if (id.kind === 'search') verdictCache['url:' + pageKey()] = { ...entry, kind: 'content' };
    // 顺手把过期的清掉，免得无限长
    const now = Date.now();
    for (const [k, e] of Object.entries(verdictCache)) {
      if (now - (e.at || 0) >= verdictTtlMs()) delete verdictCache[k];
    }
    saveVerdictCache();
  }

  function shortHash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(16);
  }

  // canonical 是否"只指这一屏"，由 `page-identity.js` 的
  // `canonicalIsSpecific()` 判定（理由与判据都在那边），这里不再各存一份。

  /**
   * 这一屏的指纹 —— 判"内容换了没有"就靠它。
   *
   * **正文也算进去**。起因：千问切新对话时**地址栏不一定立刻变**
   *   （它先渲染、后改地址），于是"内容明明换了"却被算成同一条 → 判定一直用旧的，
   *   用户看到的就是"切了新对话半天不更新、内容ID还是旧的"。
   * 只取**前 120 字**是有讲究的：AI 的回答是**流式**打出来的，取全文的话
   *   一条回答从开始到结束会被算成十几条不同的内容、反复重判烧钱；
   *   而前 120 字在回答刚开头就定下来了，之后再怎么长都不影响它。
   * 没正文的（列表页 / 首页）就只用地基指纹，行为不变。
   */
  function fingerprintOf(data) {
    const main = mainFingerprint(data);
    const text = String((data.fields.mainText && data.fields.mainText.value) || '')
      .replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!text) return main;
    return { fp: main.fp + '/t:' + shortHash(text), via: main.via + ' ＋ 正文' };
  }

  /**
   * 内容指纹的身份层（不含正文）。六层退让规则只在 `page-identity.js`
   * 实现一份：内容 ID → 搜索词 → canonical（站点级的不算）→ og:url →
   * 去跟踪参数的地址 → 标题+正文兜底。
   * 上面 `fingerprintOf` 再叠"正文前 120 字"构成版本层。
   */
  function mainFingerprint(data) {
    const idn = contentIdn(data);
    return { fp: idn.fp, via: idn.via };
  }

  /**
   * 分两趟出结果。
   * 第一趟不等页面数据对象，用 meta / 内嵌结构 / 通用启发式先渲染一版 ——
   * 否则用户要盯着空白面板等好几秒，中途还会闪一下"抓取失败"。
   * 第二趟数据对象回来了，再覆盖一次。
   */
  async function collect(onPartial) {
    const t0 = perfNow();
    const statePromise = askPageState();
    onPartial(buildResult(null, { skipHeavy: true }));
    const snap = await statePromise;
    const waitMs = Math.round(perfNow() - t0);
    const data = buildResult(snap);
    data.perf = { ...(data.perf || {}), waitMs, totalMs: Math.round(perfNow() - t0) };
    return data;
  }

  /* ==================================================================
   * 界面
   * ================================================================== */

  // 收起 / 展开。null = 还没读到设置（见 collapsedNow）。
  // 默认状态由 `panelUiPrefs.collapsed` 决定（默认收起），
  // 手动点过之后以手动为准，直到下一次页面加载。
  let collapsed = null;
  function collapsedNow() {
    return collapsed == null ? panelPrefs.collapsed : collapsed;
  }
  // 橙色悬浮按钮的位置（用户要的：它可以拖）。同样只记内存。
  let pillPos = null;
  let lastData = null;
  let lastError = '';
  /**
   * 最近一次**画出来过**的那份结果（含规则拦下时拼的"空壳版"，）。
   *
   * 前置规则拦的页面**不抓内容**，`lastData` 一直为 null，面板由 `buildResult(null, …)`
   * 绘制。此时点浮层上的「该拦 / 不该拦」会重新 `render(lastData)`，画成"抓取失败"，
   * 表现为"点完标注面板就坏了，重新抓取也没用"。
   */
  let lastPainted = null;
  let hasRendered = false; // 画过没有 —— 用来区分"还没画"和"画了但被冲掉了"
  // 现在挂在 shadow root 上的那个面板（或者收起后的那个小圆点）。
  // 它要一直压在遮罩上面 —— 见 raisePanel。
  let panelEl = null;
  // 真正那个面板节点。`panelEl` 在 attachPanel 里**最后被赋成 pill**
  //   （面板和橙色按钮一起挂，后挂的赢），所以凡是要操作"面板本体"的地方都不能用它 ——
  //   缓存表的吸顶偏移就是这么算错的：拿到的是那个小圆点，`.bar` 自然找不到。
  let panelNode = null;
  let panelMenuEl = null; // 面板右上角「⋯」弹出的菜单（fixed，挂在 shadow root 上，不被面板裁剪）
  let toastEl = null;     // 操作回执（复制 / 同步 / 重抓）
  let toastTimer = null;
  let behaviorEl = null; // 面板上那行实时刷新的行为数据
  let pageLineEl = null; // 诊断里「本页」行，计数变化时就地刷新
  let tallyEl = null; // 诊断里「今日」行，计数变化时就地刷新
  let verdictEl = null; // 面板上那行判定结论，临时放行时要拿它刷倒计时
  let passUntilShown = 0; // 临时放行的到期时刻，来自 verdict.until
  // 「重新抓取」期间强制显示抓取中：旧实现会把上一趟
  // 结论继续画在面板上。只在菜单点击时置位，画到新结论对象或这一趟结束就清。
  let grabPending = false;
  let grabOldVerdict = null;
  let grabQueued = false;
  // 「抓取中」至少可见 600ms：工具站这类前置规则立即返回，没有最短时间时
  // 只闪一下，用户无法确认是否生效。
  const GRAB_MIN_MS = 600;
  let grabHoldUntil = 0;
  let grabTimer = null;
  let grabResultData = null;
  let grabKey = '';
  function startGrabHold() {
    grabResultData = null;
    grabKey = pageKey();
    grabHoldUntil = Date.now() + GRAB_MIN_MS;
    if (grabTimer) clearTimeout(grabTimer);
    grabTimer = setTimeout(() => {
      grabTimer = null;
      if (!grabPending) return;
      // 换页后作废，避免把上一页的结果画到新页面上。
      if (pageKey() !== grabKey) {
        grabPending = false;
        grabResultData = null;
        return;
      }
      const d = grabResultData;
      if (d && d.verdict && d.verdict !== grabOldVerdict) {
        grabPending = false;
        grabHoldUntil = 0;
        grabResultData = null;
        renderedKey = grabKey;
        if (hasRendered) render(d);
      }
      // 结果还没到 → 继续显示抓取中，等最终 render 自己收尾。
    }, GRAB_MIN_MS);
  }
  // 对话页限频的实时计时行：每秒重算一次。
  let convEl = null;
  // 调试行（临时，定位完删）。面板"卡在判定还没跑完"这个毛病犯过三次、每次都得靠猜，
  // 所以直接把内部状态摊在面板上 —— 尤其看前两项对不对得上。
  let aiAskCount = 0; // 调试用：这一页问过几次 AI。为 0 就说明压根没走到调 AI 那一步。
  // 「AI 原始输出」默认收起（诊断日志整体默认收起）。
  // 展开状态会记住（见 buildAiOutput）。
  let aiOpen = false;
  // 诊断日志默认收起：默认状态由 `panelUiPrefs.diagOpen` 决定，
  // 手动点过之后以手动为准，直到下一次页面加载）。
  let diagOpen = null;
  function diagOpenNow() {
    return diagOpen == null ? panelPrefs.diagOpen : diagOpen;
  }

  /** 面板上的行为文字。这一行是实时刷新的，方便你盯着看自己怎么用。 */
  function behaviorText() {
    const b = behaviorSnapshot();
    return (
      `行为：停留 ${b.dwell_time} 秒 ` +
      `累计滑动 ${b.scroll_time} 秒 ` +
      `滚动 ${b.scroll_events} 次 ` +
      `点击打开 ${b.opened} 条信息` +
      (b.is_playing ? ' 播放中' : '')
    );
  }

    /**
   * 收起态胶囊里的结论行：拦截红、放行绿。
   * 有分数就带上「分心 X% · 把握 Y%」，规则结论（黑名单、免判…）没有分数就只写动作。
   */  /**
   * 收起态摘要的第一行 —— 判定文案（与展开面板 verdict 行同一份数据）。
   * 去掉「AI 判定：」前缀与结论里的分数括号，留下「拦截：理由」这种形态
   * （分数已经在胶囊里，不重复）。
   */  function refreshBehaviorLine() {
    if (behaviorEl && behaviorEl.isConnected) behaviorEl.textContent = behaviorText();
  }

    /**
   * 临时放行的倒计时。
   *
   * 判定那行本来写的是"还有约 5 分钟"—— 那是按下按钮那一刻算出来的一个死数字，
   * 之后再没人动它。于是它永远停在"约 5 分钟"，跟下面那行真实的秒数对不上。
   * 这里每秒重写一次，用同一个时钟，才是一致的。
   */
  function refreshPassLine() {
    if (!verdictEl || !verdictEl.isConnected) return;
    if (!tempPassActive()) return;
    const left = Math.max(0, passUntilShown - Date.now());
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    verdictEl.textContent =
      `规则：临时放行中，剩余 ${m}:${String(s).padStart(2, '0')}`;
  }

  const CSS = `
    :host {
      all: initial;
      /* 悬浮球与面板固定浅色，不跟随系统深色。 */
      --bg-canvas: #eef1f5;
      --orb-bg: #ffffff;
      --panel-bg: rgba(248, 249, 250, 0.95);
      --surface-1: #f1f3f6;
      --surface-2: #eaecf0;
      --hover: rgba(15, 23, 42, 0.06);
      --border: rgba(15, 23, 42, 0.10);
      --border-strong: rgba(15, 23, 42, 0.16);
      --inner-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.9);
      --text-1: #111827;
      --text-2: #4b5563;
      --text-3: #6b7280;
      --c-green: #10b981;
      --c-green-text: #059669;
      --c-green-bg: rgba(16, 185, 129, 0.10);
      --c-red: #ef4444;
      --c-red-text: #dc2626;
      --c-red-bg: rgba(239, 68, 68, 0.10);
      --c-blue: #3b82f6;
      --c-blue-text: #2563eb;
      --c-blue-bg: rgba(59, 130, 246, 0.10);
      --c-yellow: #f59e0b;
      --c-yellow-text: #b45309;
      --c-yellow-bg: rgba(245, 158, 11, 0.12);
      --c-gray: #71717a;
      --c-gray-text: #52525b;
      --c-gray-bg: rgba(113, 113, 122, 0.12);
      --shadow-orb: 0 4px 14px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.06);
      --shadow-panel: 0 18px 48px rgba(15, 23, 42, 0.18), 0 0 0 1px rgba(255, 255, 255, 0.85), 0 0 0 2px rgba(15, 23, 42, 0.06);
      --font-sans: "Inter", "SF Pro Text", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      /* ── 深色层令牌（深色统一）─────────────────────────────
         只给拦截遮罩 / 申诉面板 / 额度弹窗 / 提示浮层用；悬浮球与浅色面板
         仍走上面对那组浅色变量（面板固定浅色）。
         值必须与 shared/styles/tokens.css 的深色档一致，改那边要同步这里。 */
      --dk-bg: #0B1017;
      --dk-panel: #111822;
      --dk-input: #16202E;
      --dk-raise: #1C2A3B;
      --dk-line: rgba(153,209,255,.12);
      --dk-line-strong: rgba(153,209,255,.24);
      --dk-tint: rgba(153,209,255,.05);
      --dk-fg: #EEF5FC;
      --dk-text2: #B8CAE0;
      --dk-dim: #7F97B0;
      --dk-dim2: #6B8099;
      --dk-faint: #586E87;
      --dk-accent: #99D1FF;
      --dk-ok: #34D399;
      --dk-bad: #F87171;
      --dk-warn: #FBBF24;
      --dk-scrim: rgba(11,16,23,.98);
      --dk-scrim-soft: rgba(11,16,23,.72);
    }
    * { box-sizing: border-box; font-family: var(--font-sans); }

    /* ── 悬浮球（按设计稿） ───────────────────────────── */
    .orb {
      position: fixed; width: 40px; height: 40px; padding: 5px;
      border-radius: 50%; background: var(--orb-bg);
      border: 1.5px solid var(--border-strong); box-shadow: var(--shadow-orb);
      display: flex; align-items: center; justify-content: center;
      cursor: grab; user-select: none; touch-action: none;
      z-index: 2147483647;
      transition: transform .2s cubic-bezier(.2,.8,.2,1), box-shadow .25s ease, border-color .25s ease;
    }
    .orb:hover { transform: scale(1.06); background: var(--orb-bg); }
    .orb:active { cursor: grabbing; transform: scale(.96); }
    .orb img { width: 100%; height: 100%; display: block; object-fit: contain; pointer-events: none; }
    .orb[data-color="green"] { border-color: var(--c-green); box-shadow: var(--shadow-orb), 0 0 0 3px var(--c-green-bg); }
    .orb[data-color="red"] { border-color: var(--c-red); box-shadow: var(--shadow-orb), 0 0 0 3.75px var(--c-red-bg); }
    .orb[data-color="blue"] { border-color: var(--c-blue); box-shadow: var(--shadow-orb), 0 0 0 3.75px var(--c-blue-bg); animation: pulse-ring 1.8s infinite ease-in-out; }
    .orb[data-color="yellow"] { border-color: var(--c-yellow); box-shadow: var(--shadow-orb), 0 0 0 3.75px var(--c-yellow-bg); }
    .orb[data-color="gray"] { border-color: var(--c-gray); box-shadow: var(--shadow-orb), 0 0 0 3px var(--c-gray-bg); }
    @keyframes pulse-ring {
      0%, 100% { box-shadow: var(--shadow-orb), 0 0 0 3px var(--c-blue-bg); }
      50% { box-shadow: var(--shadow-orb), 0 0 0 6.75px rgba(59, 130, 246, 0.05); }
    }

    /* ── 面板（按设计稿） ─────────────────────────────── */
    .panel {
      position: fixed; width: 372px; max-width: calc(100vw - 24px);
      max-height: calc(100vh - 96px); overflow: hidden;
      display: flex; flex-direction: column;
      background: var(--panel-bg);
      backdrop-filter: blur(24px) saturate(160%);
      -webkit-backdrop-filter: blur(24px) saturate(160%);
      color: var(--text-1); border-radius: 22px;
      box-shadow: var(--shadow-panel), var(--inner-highlight);
      z-index: 2147483647; font-size: 12px; line-height: 1.6;
      -webkit-user-select: text; user-select: text;
      transform-origin: top center;
      animation: panel-in .18s cubic-bezier(.2,.8,.2,1);
    }
    @keyframes panel-in {
      from { opacity: 0; transform: translateY(-6px) scale(.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .panel::before {
      content: ""; position: absolute; top: 0; left: 0; right: 0; height: 68px;
      pointer-events: none; opacity: .5; transition: background .3s ease;
    }
    .panel[data-color="green"]::before { background: radial-gradient(100% 100% at 15% 0%, var(--c-green-bg) 0%, transparent 100%); }
    .panel[data-color="red"]::before { background: radial-gradient(100% 100% at 15% 0%, var(--c-red-bg) 0%, transparent 100%); }
    .panel[data-color="blue"]::before { background: radial-gradient(100% 100% at 15% 0%, var(--c-blue-bg) 0%, transparent 100%); }
    .panel[data-color="yellow"]::before { background: radial-gradient(100% 100% at 15% 0%, var(--c-yellow-bg) 0%, transparent 100%); }
    .panel[data-color="gray"]::before { background: radial-gradient(100% 100% at 15% 0%, var(--c-gray-bg) 0%, transparent 100%); }
    .panel-head {
      position: relative; display: flex; align-items: center; justify-content: space-between;
      padding: 11px 12px 10px 14px; border-bottom: 1px solid var(--border);
      user-select: none; flex: none;
    }
    .head-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .state-dot {
      width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
      background: var(--c-green); box-shadow: 0 0 6px var(--c-green);
      transition: background .2s, box-shadow .2s;
    }
    .panel[data-color="red"] .state-dot { background: var(--c-red); box-shadow: 0 0 6px var(--c-red); }
    .panel[data-color="blue"] .state-dot { background: var(--c-blue); box-shadow: 0 0 6px var(--c-blue); }
    .panel[data-color="yellow"] .state-dot { background: var(--c-yellow); box-shadow: 0 0 6px var(--c-yellow); }
    .panel[data-color="gray"] .state-dot { background: var(--c-gray); box-shadow: 0 0 6px var(--c-gray); }
    .head-title { font-size: 13px; font-weight: 600; letter-spacing: -.01em; }
    .meta-pill {
      font-size: 10.5px; line-height: 1; padding: 3px 6px; border-radius: 5px;
      background: var(--surface-2); color: var(--text-3); font-family: var(--font-mono);
    }
    .meta-pill.mode { font-family: var(--font-sans); color: var(--text-2); font-weight: 500; }
    /* 顶部主控：面板 [ 常驻 | 默认关 ]（按设计稿） */
    .panel-seg {
      display: inline-flex; align-items: center; background: #eff6ff;
      border: 1px solid #bfdbfe; padding: 2px; border-radius: 7px;
      height: 22px; box-shadow: inset 0 1px 1px rgba(37, 99, 235, .05);
      flex-shrink: 0; margin-left: 4px;
    }
    .panel-seg-label {
      font-size: 10px; font-weight: 600; color: rgba(37, 99, 235, .8);
      padding: 0 5px; user-select: none; white-space: nowrap;
    }
    .panel-seg-btn {
      appearance: none; border: 0; background: transparent;
      font-size: 10.5px; line-height: 1; padding: 3px 6px; border-radius: 5px;
      font-weight: 500; color: #64748b; cursor: pointer;
      white-space: nowrap; transition: all .16s ease;
    }
    .panel-seg-btn:hover:not(.active) { color: #1e40af; background: transparent; }
    .panel-seg-btn.active {
      background: #2563eb; color: #fff; font-weight: 600;
      box-shadow: 0 1px 2px rgba(37, 99, 235, .28);
    }
    @media (max-width: 390px) {
      .head-title, .meta-pill.mode, .panel-seg-label { display: none; }
      .head-left { gap: 4px; }
    }
    .head-actions { display: flex; align-items: center; gap: 2px; position: relative; }
    .icon-btn {
      appearance: none; border: 0; background: transparent; color: var(--text-3);
      width: 26px; height: 26px; padding: 0; border-radius: 6px;
      display: inline-flex; align-items: center; justify-content: center;
      cursor: pointer; transition: background-color .15s, color .15s;
    }
    .icon-btn:hover { background: var(--hover); color: var(--text-1); }
    .icon-btn svg { width: 14px; height: 14px; stroke: currentColor; stroke-width: 1.75; fill: none; stroke-linecap: round; stroke-linejoin: round; }
    .p-menu {
      position: fixed; min-width: 148px; padding: 4px; border-radius: 9px;
      background: var(--panel-bg); backdrop-filter: blur(20px);
      border: 1px solid var(--border-strong); box-shadow: var(--shadow-panel);
      display: none; flex-direction: column; z-index: 2147483647;
    }
    .p-menu.open { display: flex; }
    .p-menu button {
      appearance: none; border: 0; background: transparent; color: var(--text-1);
      padding: 6px 8px; border-radius: 6px; font-size: 12px; text-align: left;
      cursor: pointer; transition: background .12s;
    }
    .p-menu button:hover { background: var(--hover); }
    /* 操作回执：复制 / 同步 / 重抓后浮一小条，1.8 秒收起。
       位置在**面板内部**的下方：不盖到页面上，也不受面板拖动影响。 */
    .p-toast {
      position: absolute; left: 50%; bottom: 14px; z-index: 5;
      max-width: calc(100% - 28px); padding: 7px 12px; border-radius: 999px;
      background: rgba(17, 24, 39, 0.92); color: #fff;
      font-size: 12px; line-height: 1.35; white-space: nowrap;
      overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.20);
      opacity: 0; pointer-events: none;
      transform: translate(-50%, 8px);
      transition: opacity .16s ease, transform .16s ease;
    }
    .p-toast.show { opacity: 1; transform: translate(-50%, 0); }
    .panel-body {
      position: relative; padding: 14px; overflow-y: auto;
      display: flex; flex-direction: column; gap: 10px; min-height: 0;
      user-select: text;
    }
    .status-word {
      display: inline-flex; align-items: center; align-self: flex-start;
      font-size: 13px; font-weight: 600; padding: 2.5px 9px; border-radius: 999px;
      background: var(--c-green-bg); color: var(--c-green-text);
    }
    .panel[data-color="red"] .status-word { background: var(--c-red-bg); color: var(--c-red-text); }
    .panel[data-color="blue"] .status-word { background: var(--c-blue-bg); color: var(--c-blue-text); }
    .panel[data-color="yellow"] .status-word { background: var(--c-yellow-bg); color: var(--c-yellow-text); }
    .panel[data-color="gray"] .status-word { background: var(--c-gray-bg); color: var(--c-gray-text); }
    .basis-line {
      font-size: 13px; line-height: 1.45; color: var(--text-1);
      word-break: break-word; white-space: pre-wrap;
    }
    details.diag { border-top: 1px solid var(--border); padding-top: 9px; }
    details.diag > summary {
      list-style: none; font-size: 13px; color: var(--text-2); cursor: pointer;
      display: flex; align-items: center; justify-content: space-between;
      user-select: none; transition: color .15s;
    }
    details.diag > summary::-webkit-details-marker { display: none; }
    details.diag > summary:hover { color: var(--text-1); }
    details.diag > summary .chevron { width: 16px; height: 16px; color: var(--text-3); transition: transform .2s ease; }
    details.diag[open] > summary .chevron { transform: rotate(180deg); }
    .diag-sum-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
    /* 诊断日志行控制器：[ 默认展开 | 默认收起 ]（按设计稿） */
    .log-seg {
      display: inline-flex; align-items: center; background: #fff;
      border: 1px solid #d1d5db; padding: 1.5px; border-radius: 6px;
      height: 20px; flex-shrink: 0;
    }
    .log-seg-btn {
      appearance: none; border: 0; background: transparent;
      font-size: 10px; line-height: 1; padding: 2.5px 6px; border-radius: 4px;
      font-weight: 500; color: #6b7280; cursor: pointer;
      white-space: nowrap; transition: all .16s ease;
    }
    .log-seg-btn:hover:not(.active) { color: #111827; background: transparent; }
    .log-seg-btn.active { background: #374151; color: #fff; font-weight: 600; }
    .diag-list {
      margin-top: 8px; padding: 12px; border-radius: 12px;
      background: #f1f3f6; border: 1px solid #e5e7eb;
      font-size: 12px; line-height: 1.6; max-height: 340px; overflow-y: auto;
      color: var(--text-2); display: flex; flex-direction: column; gap: 4px;
      word-break: break-word;
    }
    .bar {
      display: flex; flex-direction: column; gap: 7px; padding: 8px 10px;
      background: var(--dk-input); border-bottom: 1px solid var(--dk-line); position: sticky; top: 0; z-index: 2;
      cursor: move;
    }
    .barrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .title { font-weight: 600; font-size: 12px; flex: 1; color: var(--dk-accent); }

    /* 专注模式开关。这是整个产品最核心的一个动作，做成真正的拨动开关，
       而不是一个混在按钮堆里的小方块 —— 之前那个几乎找不到。 */
    .focuswrap {
      display: flex; align-items: center; gap: 7px; flex: none;
      background: none; border: 0; padding: 2px 4px; cursor: pointer;
      font: inherit; font-size: 11px; color: var(--dk-dim);
    }
    .focuswrap:hover { color: var(--dk-fg); background: none; }
    .switch {
      position: relative; width: 38px; height: 20px; border-radius: 10px; flex: none;
      background: var(--dk-input); border: 1px solid var(--dk-line-strong);
      transition: background .15s, border-color .15s;
    }
    .switch .knob {
      position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%;
      background: var(--dk-dim); transition: left .15s, background .15s;
    }
    .switch.on { background: #2f4a35; border-color: #3f6a48; }
    .switch.on .knob { left: 20px; background: var(--dk-ok); }
    button {
      font: inherit; font-size: 11px; padding: 3px 8px; cursor: pointer;
      background: var(--dk-raise); color: var(--dk-fg); border: 1px solid var(--dk-line-strong); border-radius: 5px;
    }
    button:hover { background: var(--dk-raise); }
    .body { padding: 10px; }
    .pagehead { display: flex; flex-wrap: wrap; gap: 6px; }
    .pagetag {
      display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 4px;
      background: #2f3a52; color: #9fc4ff;
    }
    .pagetag.form { background: var(--dk-raise); color: #b8b8c4; }
    .pagetag.form.ok { background: #2f4a35; color: #9fe0a8; }
    .pagetag.form.warn { background: #2A2118; color: #ffc078; }
    .pagetag.intent { background: var(--dk-raise); color: var(--dk-dim); }
    .pagetag.intent.on { background: #3a3352; color: #c3aaff; }
    .hintline { font-size: 10px; color: var(--dk-dim); margin: 6px 0 8px; line-height: 1.5; }
    .warnline { color: #c9a06a; }
    .behavior { color: #8ab4d8; }
    .verdict { font-size: 11px; padding: 5px 8px; border-radius: 5px; margin: 6px 0 8px; }
    .verdict.ok { background: #23331f; color: #9fe0a8; }
    .verdict.warn { background: #2A2118; color: #ffc078; }
    .verdict.bad { background: #3a1f26; color: #ff9aa8; }
    .setting {
      display: flex; align-items: center; gap: 6px; margin-top: 8px;
      padding-top: 8px; border-top: 1px solid var(--dk-line); font-size: 11px; color: var(--dk-dim);
    }
    .setting input {
      width: 74px; font: inherit; font-size: 11px; padding: 2px 5px;
      background: var(--dk-input); color: var(--dk-fg); border: 1px solid var(--dk-line-strong); border-radius: 4px;
    }
    /* 复选框不套用上方输入框样式（「默认收起」开关） */
    .setting input[type="checkbox"] {
      width: 15px; height: 15px; padding: 0; margin: 0; flex: none;
      accent-color: var(--dk-accent); cursor: pointer;
    }
    .row { display: grid; grid-template-columns: 66px 1fr; gap: 6px; padding: 5px 0; border-bottom: 1px dashed var(--dk-line); }
    .row:last-child { border-bottom: 0; }
    .k { color: var(--dk-dim); }
    .k .hint { display: block; font-size: 10px; color: var(--dk-faint); }
    .v { word-break: break-word; white-space: pre-wrap; }
    .v.empty { color: var(--dk-dim); font-style: italic; }
    .src { font-size: 10px; color: var(--dk-dim); margin-top: 1px; }
    .src .sup { color: var(--dk-ok); }
    .src .bad { color: #c96; }
    details { margin-top: 8px; border-top: 1px solid var(--dk-line); padding-top: 6px; }
    summary { cursor: pointer; color: var(--dk-dim); font-size: 11px; outline: none; }
    /* AI 原始输出 —— 等宽、能换行、限高。模型跑飞的时候能吐几千字，
       不限高的话整个面板会被它撑得没法看。 */
    .ailabel { color: var(--dk-dim2); font-size: 10px; margin: 8px 0 3px; }
    .airaw {
      margin: 0; padding: 8px; max-height: 240px; overflow: auto;
      background: var(--dk-input); border: 1px solid var(--dk-line); border-radius: 6px;
      font-family: ui-monospace, Consolas, "Courier New", monospace;
      font-size: 11px; line-height: 1.55; color: var(--dk-text2);
      white-space: pre-wrap; word-break: break-word;
    }
    .airaw.think { color: var(--dk-dim); }
    .airaw.empty { color: var(--dk-dim); font-style: italic; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 11px; }
    th, td { text-align: left; vertical-align: top; padding: 4px 6px; border-bottom: 1px solid var(--dk-line); word-break: break-word; }
    th { color: var(--dk-dim); font-weight: 500; background: var(--dk-input); }
    td.ok { color: var(--dk-ok); }
    td.no { color: var(--dk-faint); }
    .diag { color: var(--dk-text2); font-size: 11px; }
    .diag b { color: var(--dk-fg); font-weight: 600; }
    .diag code { background: var(--dk-input); padding: 1px 4px; border-radius: 3px; color: var(--dk-text2); }
    .kv { display: grid; grid-template-columns: 170px 1fr; gap: 2px 8px; margin: 2px 0 6px; }
    .kv .n { color: var(--dk-dim2); word-break: break-all; }
    .kv .m { color: var(--dk-text2); word-break: break-word; }
    /* ── 拦截遮罩（与桌面端同一套版式） ────────────────── */
    .blockmask {
      position: fixed; inset: 0; z-index: 2147483647;
      background: var(--dk-scrim);
      display: flex; align-items: center; justify-content: center;
      padding: 16px; box-sizing: border-box; overflow: auto;
      scrollbar-width: none;
    }
    .blockmask::-webkit-scrollbar { display: none; }
    .blockcard {
      width: 100%; max-width: 420px; box-sizing: border-box; margin: auto;
      background: var(--dk-panel); border: 1px solid var(--dk-line-strong); border-radius: 12px;
      padding: 18px 20px; text-align: left;
      box-shadow: 0 20px 40px rgba(0,0,0,.5);
      display: flex; flex-direction: column; gap: 11px;
      color: var(--dk-fg);
    }
    .blockhead {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .title-group { display: flex; align-items: center; gap: 8px; }
    .env-pill {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px; color: var(--dk-dim);
      background: var(--dk-input); border: 1px solid var(--dk-line-strong);
      border-radius: 4px; padding: 1px 6px;
    }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dk-bad); flex-shrink: 0; }
    .blocktitle { font-size: 18px; font-weight: 600; color: var(--dk-fg); margin: 0; letter-spacing: .01em; }
    .blockreason { font-size: 14px; line-height: 1.5; color: var(--dk-fg); font-weight: 500; margin: 0; }
    /* 身份行：域名 + 页面标题。桌面端那一行是"进程名 类名 标题"，
       网页这边没有进程和类名，用域名顶上 —— 标题会骗人（"首页"、"登录"），域名不会。 */
    .blockdetail {
      font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--dk-dim); background: var(--dk-input); border: 1px solid var(--dk-line-strong);
      border-radius: 4px; padding: 6px 10px;
      /* 与桌面端同一截断方式：单行、溢出省略 */
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      cursor: default;
    }
    /* "请关闭当前页面" / 扩展已更新的提示 —— 红色警示条，与桌面端同一个组件 */
    .blockclosing {
      display: flex; align-items: flex-start; gap: 8px;
      padding: 9px 11px; border-radius: 4px;
      background: rgba(239,68,68,.10); border: 1px solid rgba(239,68,68,.26);
      color: var(--dk-bad); font-size: 12px; line-height: 1.45; white-space: pre-line;
      margin: 0;
    }
    .blockclosing svg { flex-shrink: 0; margin-top: 1px; }
    .release-section { display: flex; flex-direction: column; gap: 8px; }
    .section-label { font-size: 11px; color: var(--dk-dim); letter-spacing: .03em; }
    .release-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
    .release-grid.cols-3 { grid-template-columns: repeat(3, 1fr); }
    .blockbtn {
      font: inherit; font-size: 12px; padding: 8px; cursor: pointer;
      background: var(--dk-raise); color: var(--dk-dim);
      border: 1px solid var(--dk-line-strong); border-radius: 6px;
      transition: background .14s ease, color .14s ease, border-color .14s ease;
    }
    .blockbtn:hover:not(:disabled):not(.is-off) {
      background: var(--dk-raise); border-color: var(--dk-line-strong); color: var(--dk-fg);
    }
    /* 今天用过的机会：按钮变灰，而且 hover 也不要再亮起来 —— 它确实点不动了 */
    .blockbtn:disabled, .blockbtn.is-off { opacity: .34; cursor: not-allowed; }
    /* 申诉单独一行 —— 它和上面四个"放行出口"不是一类东西：
       放行是通行证，申诉是告诉它判错了（要走 AI 裁决、要花一次申诉额度） */
    .appeal-row { display: flex; justify-content: center; padding-top: 2px; }
    .btn-appeal-link {
      background: transparent; border: none; color: var(--dk-dim); font: inherit; font-size: 12px;
      padding: 4px 8px; border-radius: 4px; cursor: pointer;
      display: inline-flex; align-items: center; gap: 5px;
    }
    .btn-appeal-link:hover { color: var(--dk-fg); background: var(--dk-raise); }

    /* ── 申诉面板（与桌面端同一套结构；网页没有"软件归属类别"） ──────
       盖在遮罩上面（遮罩不收，就地弹面板）。住在 shadow root 里，页面 CSS 管不着。 */
    .appealbox {
      position: fixed; inset: 0; z-index: 2147483647; overflow: auto;
      overscroll-behavior: contain;
      background: var(--dk-scrim); padding: 16px; box-sizing: border-box;
      font: 13px/1.5 system-ui, "Microsoft YaHei", sans-serif; color: var(--dk-fg);
      scrollbar-width: none;
    }
    .appealbox::-webkit-scrollbar { display: none; }
    /* 额度耗尽弹窗：与申诉面板同一套深色卡片 */
    .capbox {
      position: fixed; inset: 0; z-index: 2147483647; display: flex;
      align-items: center; justify-content: center; padding: 16px; box-sizing: border-box;
      background: var(--dk-scrim-soft);
      font: 13px/1.5 system-ui, "Microsoft YaHei", sans-serif; color: var(--dk-fg);
    }
    .capcard {
      width: 100%; max-width: 380px; box-sizing: border-box; background: var(--dk-panel);
      border: 1px solid var(--dk-line-strong); border-radius: 12px; padding: 18px 20px;
      display: flex; flex-direction: column; gap: 10px;
      box-shadow: 0 20px 40px rgba(0,0,0,.5);
    }
    .cap-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .cap-title { margin: 0; font-size: 16px; font-weight: 600; color: var(--dk-fg); }
    .cap-x { background: none; border: none; color: var(--dk-dim); font-size: 18px; line-height: 1;
      cursor: pointer; padding: 0 4px; }
    .cap-x:hover { color: var(--dk-fg); }
    .cap-body { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--dk-dim); }
    .cap-ft { display: flex; justify-content: flex-end; padding-top: 2px; }
    .cap-btn { background: var(--dk-accent); color: #002244; border: 1px solid var(--dk-accent); border-radius: 6px;
      padding: 7px 14px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
    .cap-btn:hover { background: #B8E0FF; }
    .appealcard {
      width: 100%; max-width: 420px; box-sizing: border-box; margin: 0 auto;
      background: var(--dk-panel); border: 1px solid var(--dk-line-strong); border-radius: 12px;
      padding: 18px 20px; display: flex; flex-direction: column; gap: 11px;
      box-shadow: 0 20px 40px rgba(0,0,0,.5);
    }
    .appeal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .appealtitle { font-size: 16px; font-weight: 600; color: var(--dk-fg); margin: 0; }
    /* 截图倒计时态（按设计稿）：申诉卡留着，表单一整块收起，只留头部/诊断/倒计时卡 */
    .appealbox.is-capturing .field,
    .appealbox.is-capturing .action-bar,
    .appealbox.is-capturing .feedback,
    .appealbox.is-capturing .reject-panel { display: none; }
    .appealbox.is-capturing .status-dot { background: var(--dk-warn); }
    .diag-grid {
      display: grid; grid-template-columns: 1fr auto; gap: 6px 12px;
      background: var(--dk-input); border: 1px solid var(--dk-line-strong); border-radius: 6px;
      padding: 8px 10px; font-size: 11.5px;
    }
    .diag-target {
      grid-column: 1 / -1;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--dk-text2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      padding-bottom: 5px; border-bottom: 1px solid var(--dk-line); cursor: default;
    }
    .diag-reason { color: var(--dk-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .diag-metrics {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--dk-text2); white-space: nowrap;
    }
    .diag-metrics:empty { display: none; }
    .diag-metrics span { color: var(--dk-dim); margin-right: 3px; }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .field-label { font-size: 12px; font-weight: 500; color: var(--dk-text2); }
    .req { color: var(--dk-bad); margin-left: 2px; }
    .ap-pill {
      background: var(--dk-raise); border: 1px solid var(--dk-line-strong);
      color: var(--dk-dim); border-radius: 5px; padding: 5px 9px; font: inherit;
      font-size: 11.5px; cursor: pointer;
      transition: background .14s ease, color .14s ease;
    }
    .ap-pill:hover { background: var(--dk-raise); color: var(--dk-fg); }
    .ap-pill.active { background: var(--dk-accent); color: #002244; border-color: var(--dk-accent); font-weight: 600; }
    .textarea-wrap { position: relative; }
    .appealbox textarea {
      width: 100%; box-sizing: border-box; min-height: 64px;
      background: var(--dk-input); border: 1px solid var(--dk-line-strong); border-radius: 6px;
      padding: 7px 10px 20px; color: var(--dk-fg); font: inherit; font-size: 12px;
      line-height: 1.45; resize: vertical; outline: none;
    }
    .appealbox textarea:focus { border-color: var(--dk-line-strong); }
    .counter {
      position: absolute; right: 8px; bottom: 5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px; color: var(--dk-dim);
    }
    .shot-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .btn-mini {
      background: var(--dk-raise); border: 1px solid var(--dk-line-strong);
      color: var(--dk-dim); border-radius: 5px; padding: 4px 9px; font: inherit;
      font-size: 11.5px; cursor: pointer;
    }
    .btn-mini:hover:not(.is-off) { background: var(--dk-raise); color: var(--dk-fg); }
    .btn-mini.is-off { opacity: .36; cursor: not-allowed; }
    .thumb-chip {
      display: none; align-items: center; justify-content: space-between; gap: 8px;
      background: rgba(16,185,129,.10); border: 1px solid rgba(16,185,129,.24);
      color: var(--dk-ok); border-radius: 5px; padding: 5px 9px; font-size: 11.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .thumb-chip.on { display: flex; }
    .thumb-del { cursor: pointer; text-decoration: underline; flex-shrink: 0; }
    .appealthumb {
      max-width: 100%; max-height: 150px; margin-top: 2px; border-radius: 6px;
      border: 1px solid var(--dk-line-strong); display: none;
    }
    .appealthumb.on { display: block; }
    .action-bar { display: flex; align-items: center; gap: 8px; padding-top: 4px; }
    .btn-submit {
      background: var(--dk-accent); color: #002244; border: 1px solid var(--dk-accent); border-radius: 6px;
      padding: 7px 14px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .btn-submit:hover:not(.is-off) { background: #B8E0FF; }
    .btn-submit.is-off { opacity: .36; cursor: not-allowed; }
    .btn-cancel {
      background: transparent; border: 1px solid var(--dk-line-strong); color: var(--dk-dim);
      border-radius: 6px; padding: 7px 12px; font: inherit; font-size: 12px; cursor: pointer;
    }
    .btn-cancel:hover { color: var(--dk-fg); border-color: var(--dk-line-strong); }
    .feedback {
      display: none; font-size: 11.5px; line-height: 1.45; padding: 7px 10px;
      border-radius: 6px; border: 1px solid transparent; white-space: pre-line;
    }
    .feedback.on { display: block; }
    .feedback.tone-muted { color: var(--dk-dim); background: var(--dk-raise); border-color: var(--dk-line); }
    .feedback.tone-ok { color: var(--dk-ok); background: rgba(16,185,129,.10); border-color: rgba(16,185,129,.24); }
    .feedback.tone-warn { color: var(--dk-warn); background: rgba(229,192,123,.08); border-color: rgba(229,192,123,.22); }
    .feedback.tone-err { color: var(--dk-bad); background: rgba(239,68,68,.10); border-color: rgba(239,68,68,.26); }
    /* 驳回之后只说明原因与下一步，不提供按钮 */
    .reject-panel {
      display: none; flex-direction: column; gap: 4px;
      background: rgba(239,68,68,.08); border: 1px solid rgba(239,68,68,.24);
      border-radius: 6px; padding: 10px 11px; font-size: 11.5px; line-height: 1.5;
      color: var(--dk-text2); white-space: pre-line;
    }
    .reject-panel.on { display: flex; }
    .reject-panel .reject-why { color: var(--dk-bad); }
    /* Tooltip（唯一一种：身份行 / 截图按钮共用） */
    .tooltip-bubble {
      position: fixed; z-index: 2147483647; max-width: 280px;
      padding: 7px 9px; border-radius: 6px;
      background: var(--dk-panel); border: 1px solid var(--dk-line-strong);
      box-shadow: 0 10px 24px rgba(0,0,0,.65);
      color: var(--dk-fg); font-size: 11.5px; line-height: 1.45; white-space: pre-line;
      pointer-events: none; opacity: 0; transition: opacity .12s ease;
    }
    .tooltip-bubble.visible { opacity: 1; }
  `;

  function ensureRoot() {
    const existing = document.getElementById(ROOT_ID);
    if (existing && existing.shadowRoot) return existing.shadowRoot;
    const host = document.createElement('div');
    host.id = ROOT_ID;
    host.style.cssText = 'all: initial;';
    document.documentElement.appendChild(host);
    const sh = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    // 倒计时条的样式是**两端共用**的（见 appeal-capture.js 的 CAP_CSS）
    style.textContent = CSS
      + (globalThis.FocusAppealCapture ? globalThis.FocusAppealCapture.CAP_CSS : '');
    sh.appendChild(style);
    guardRoot();
    return sh;
  }

  /**
   * 看住宿主节点。
   *
   * 宿主挂在 <html> 下面，面板和遮罩都住在它的 shadow root 里。页面把自己的 DOM
   * 重排一遍时（播放器换清晰度、切网页全屏这类），宿主有可能被顺手清掉 ——
   * 那一瞬间面板和遮罩会一起消失，而原来只靠每秒一次的检查补回来，
   * 用户看到的就是"遮罩闪一下又回来"。
   *
   * 这里只盯 <html> 直接子元素的增删（不盯子树），开销可以忽略；
   * 一旦发现宿主没了，当场补回来，不用等下一轮检查。
   */
  let rootGuard = null;
  function guardRoot() {
    if (rootGuard || !document.documentElement) return;
    rootGuard = new MutationObserver(() => {
      if (document.getElementById(ROOT_ID)) return; // 还在，什么都不用做
      // 宿主被拿掉了。遮罩和面板住在同一个 shadow root 里，一起没了 ——
      // 所以**两个都要补**：只补遮罩的话面板就永远回不来了（面板是要压在
      // 遮罩上面、被拦时也要看得见的那个，见 raisePanel）。
      // 补哪个元素的判断依据与每秒检查保持一致，不另写一套。
      if (halted && lastVerdict) showMask(lastVerdict);
      // 只补曾画过、现已掉线的面板。用 panelEl 判断而不是 hasRendered：
      // showMask 也会把 hasRendered 置真，而硬规则拦截那次是**没画过面板**的
      // （前置规则命中时连爬都不爬），那种情况不该补出一块"抓取失败"。
      if (panelEl && !panelEl.isConnected) render(lastData);
    });
    rootGuard.observe(document.documentElement, { childList: true });
  }

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    return n;
  }

    /**
   * 这一页是不是 **AI 对话页**（限频只作用于对话页）。
   *
   * 判据不看站点、也不看 ID 形状，只看页面的功能结构：
   *   ① 有可输入的编辑区（textarea / contenteditable / role=textbox）—— 聊天必然有输入框；
   *   ② 页面主体是"一条条消息"：重复块 ≥3 且块内链接密度低（卡片墙的块里链接多）。
   * ChatGPT / Gemini / DeepSeek / Claude / Kimi / 豆包 都满足；图书馆、百科、文章页不满足。
   */
  /**
   * 这一页现在是不是**前台**（只有前台才判定）。
   *
   * 判据两件一起看：
   *   · visibilityState —— 标签页有没有被切走；
   *   · hasFocus()      —— 浏览器窗口有没有被别的程序盖住（切到别的 app 时为 false）。
   * 只用其中一个都会漏：只看可见性时，"浏览器被盖住"仍会判定。
   * 读不到（老环境没有 hasFocus）就按"是前台"，宁可多判一次也别整页不判。
   */
  /** 面板里是否有选中的文字：有则跳过每秒重画，避免冲掉选区。 */
  function hasPanelSelection() {
    try {
      const sel = getSelection();
      return !!(sel && !sel.isCollapsed
        && ((panelNode && panelNode.contains(sel.anchorNode))
          || (panelEl && panelEl.contains(sel.anchorNode))));
    } catch { return false; }
  }

  function isForegroundPage() {
    try {
      if (document.visibilityState !== 'visible') return false;
      return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    } catch {
      return true;
    }
  }

  function isChatPage() {
    let composer = null;
    try {
      composer = document.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
    } catch { /* 选择器不支持就当没有 */ }
    if (!composer || !isRendered(composer)) return false;
    const g = biggestCardGroup();
    return g.count >= 3 && g.linkDensity <= LIST_LINK_DENSITY;
  }

  /* ── 缓存表：勾选 + 删除（用户要的）────────────────────────
   * 为什么要两步：项目铁律「删除类动作一律先弹确认框」。面板是浮层，塞不下系统
   * confirm，所以第二步就在原地把按钮换成「确认删除 N 条？再点一次」——再点一次才真删。
   * 选择状态按**行标识**存（结论用「网址 + 写入时刻」，站点用域名），不按下标：
   *   重画一次顺序变了也不会删错行。
   */

  /* ==================================================================
   * 面板模型与渲染
   *
   * 状态、依据、诊断行都在这里算一次，render 只负责画。
   * 文案以 `dev/archive/2026-12-04-插件面板待办.md` 第 4 节为准，不得就地新写。
   * ================================================================== */
  let uiAbort = null;
  const ORB_SIZE = 40;
  let orbDragActive = false;

  function p2(n) { return String(n).padStart(2, '0'); }
  function fmtHM(ts) {
    const n = Number(ts);
    if (!(n > 0)) return '';
    const d = new Date(n);
    return p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function fmtMD(ts) {
    const n = Number(ts);
    if (!(n > 0)) return '';
    const d = new Date(n);
    return p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  }
  function fmtMDHM(ts) {
    const hm = fmtHM(ts);
    return hm ? fmtMD(ts) + ' ' + hm : '';
  }
  function scopeWord(scope) {
    return scope === 'site' ? '整站' : scope === 'entry' ? '首页' : scope === 'path' ? '指定路径' : '';
  }
  function kindWord(kind) {
    return kind === 'life' ? '生活服务类站' : '办公学习站';
  }
  function btOf(v) { return (v && v.bt) || {}; }
  function hitOf(bt, slot) { return (bt && bt.hits && bt.hits[slot]) || null; }
  function pageVerdictFor(data) {
    const v = data && data.verdict;
    if (v && (!v.key || v.key === pageKey())) return v;
    if (lastVerdict && lastVerdict.key === pageKey()) return lastVerdict;
    return null;
  }
  function isTempV(v) {
    const u = hitOf(btOf(v), 'user');
    if (u && u.ruleId === 'user-release' && String(u.value || '') === 'timed') return true;
    return !!(v && v.why === 'temp-pass');
  }
  function siteFreeOf(v) {
    const f = (v && v.siteFree) || null;
    if (f && f.kind) return f;
    const r = hitOf(btOf(v), 'rule');
    if (r && r.ruleId === 'site-free' && r.value) return { kind: r.value, scope: '' };
    return null;
  }
  function aiTextOf(v, data) {
    const ai = (data && data.ai) || null;
    const dRaw = Number.isFinite(v && v.d) ? v.d
      : (ai && Number.isFinite(ai.distraction_score) ? ai.distraction_score : null);
    const cRaw = Number.isFinite(v && v.c) ? v.c
      : (ai && Number.isFinite(ai.confidence) ? ai.confidence : null);
    const d = dRaw == null ? null : Math.round(dRaw * 100);
    const c = cRaw == null ? null : Math.round(cRaw * 100);
    const reason = String((v && v.reason) || (ai && ai.reason) || '').trim();
    const bt = btOf(v);
    if (bt.subject === 'low-conf' || (v && v.why === 'low-conf')) {
      return 'AI：分心倾向 ' + (d == null ? '—' : d) + '% · 判定把握 ' + (c == null ? '—' : c)
        + '%（低于置信度阈值 ' + Math.round(Number(settings.confidenceFloor) * 100) + '%）';
    }
    return 'AI：分心倾向 ' + (d == null ? '—' : d) + '% · 判定把握 ' + (c == null ? '—' : c)
      + '%' + (reason ? '，' + reason : '');
  }
  function basisTextOf(v, data) {
    if (!v) return '';
    const bt = btOf(v);
    const user = hitOf(bt, 'user');
    const builtin = hitOf(bt, 'builtin');
    const rule = hitOf(bt, 'rule');
    if (releasedKey && releasedKey === pageKey()) return '规则：本次放行中';
    if (user && user.ruleId === 'user-release') {
      if (String(user.value || '') === 'once') return '规则：本次放行中';
      if (String(user.value || '') === 'timed') {
        const left = Math.max(0, (Number(v.until) || 0) - Date.now());
        const m = Math.floor(left / 60000);
        const s = Math.floor((left % 60000) / 1000);
        return '规则：临时放行中，剩余 ' + m + ':' + p2(s);
      }
    }
    if (builtin && builtin.ruleId === 'mode-off') return '规则：休眠模式已开启，暂停判定与拦截';
    if (user && user.ruleId === 'page-whitelist') return '规则：白名单';
    if (user && user.ruleId === 'user-block') return '规则：黑名单';
    if (user && user.ruleId === 'user-appeal') {
      return '规则：申诉已通过，有效期至 ' + (Number(v.until) > 0 ? fmtMD(v.until) : '—');
    }
    if (rule && rule.ruleId === 'site-tool') return '规则：工具站';
    if (rule && rule.ruleId === 'site-live') {
      return '规则：实时流（' + (v.liveText || '直播内容') + '）';
    }
    const sf = siteFreeOf(v);
    if (sf) {
      const scope = scopeWord(sf.scope);
      if (sf.noBody) {
        return '规则：办公学习 / 生活服务类站' + (scope ? ' · ' + scope : '') + ' · 无正文，跳过判定';
      }
      return '规则：' + kindWord(sf.kind) + (scope ? ' · ' + scope : '');
    }
    if (builtin && builtin.ruleId === 'local-file') return '规则：本地文件 / 本地开发地址';
    if (bt.subject === 'no-content' || v.why === 'no-content') return '规则：无有效内容（无正文）';
    if (bt.subject === 'image-only') return '规则：无有效内容（图片为主）';
    if (bt.subject === 'no-topic') return '规则：首页 / 信息流，无明确主题，暂不判定';
    if (rule && rule.ruleId === 'site-entertain') return '规则：娱乐站 · 整站';
    if ((rule && rule.ruleId === 'site-feed') || v.why === 'feed-mindless') {
      return '规则：信息流网站，无目的浏览行为';
    }
    if (bt.subject === 'ai-failed' || v.why === 'model-error') {
      return '异常：AI 未返回结果，当前按放行处理。';
    }
    if (bt.subject === 'low-conf' || v.why === 'low-conf') return aiTextOf(v, data);
    if (bt.reuse === 'cache') {
      if (v.reuseNote === 'body-empty') {
        return '规则：正文暂空，沿用 ' + (fmtHM(v.reuseAt) || '—') + ' 判定结论';
      }
      // AI 会话防抖命中：结论本身就是 AI 给的，照 AI 文案显示（不写缓存有效期）。
      if (data && data.ai && data.ai.cached) return aiTextOf(v, data);
      if (bt.call === 'page') {
        const at = Number(v.reuseAt) || 0;
        if (v.decision === 'block') {
          return '规则：缓存命中，沿用 ' + (fmtMDHM(at) || '—') + ' 判定结论';
        }
        return '规则：缓存命中，有效期至 ' + (fmtMDHM(at + verdictTtlMs()) || '—');
      }
    }
    if (bt.reuse === 'session') {
      return '规则：对话页采样降频（累计 10 分钟采样一次），沿用 '
        + (fmtHM(v.reuseAt) || '—') + ' 同对话结论';
    }
    if (bt.reuse === 'throttle') {
      return '规则：同站采样降频，沿用 ' + (fmtHM(v.reuseAt) || '—') + ' 同站结论';
    }
    if (bt.call === 'page' || v.source === 'ai') return aiTextOf(v, data);
    // 兜底：没有对应的结构化依据就不显示（面板只允许清单内的文案）。
    return '';
  }
  function sampleLinesOf(model) {
    const h = location.hostname.replace(/^www\./, '');
    // 工具站不参与同站降频：判定结论已经写明 `why: 'tool-site'`，
    // 这一页不在降频序列里，采样行整段不显示。只吃 verdict，不再查名单。
    // 休眠时判定与采样都停，历史降频状态没有意义，也整段不显示。
    // 白名单 / 黑名单 / 站点免判 / 临时放行这类**规则直接定完**的页面也不显示：
    // 这些分支在 `siteReuseDecision` 之前就返回了，降频状态是历史残留，不属于本页结论。
    if (model && (model.toolSite || model.hideSample || model.mode === '休眠')) return [];
    const cur = siteSample[h] || null;
    const calls = cur && Array.isArray(cur.calls) ? cur.calls.length : 0;
    const blocks = cur && Array.isArray(cur.blocks) ? cur.blocks.length : 0;
    const trigger = Math.max(3, Number(settings.siteSampleTrigger) || 11);
    const every = Math.max(2, Number(settings.siteSampleEvery) || 5);
    const pct = calls ? Math.round((blocks / calls) * 100) : 0;
    const stat = '本域 24h 有效判定 ' + calls + ' 次 · 拦截 ' + blocks
      + ' 次（' + pct + '%）';
    if (isChatPage()) {
      const base = '本域采样：' + stat;
      // 本次会话还没判过 → 只留统计行
      return [convHasRec ? base + ' · 对话页不参与同站降频' : base];
    }
    const state = cur && cur.on ? '降频中' : '未降频';
    const line = '本域采样：24h 有效判定 ' + calls + ' 次 · 拦截 ' + blocks
      + ' 次（' + pct + '%） · 降频进度 ' + calls + '/' + trigger + ' | ' + pct
      + '%/10% · ' + state;
    if (!cur || !cur.on) return [line];

    const pr = (settings.toolSiteProposals || {})[h];
    const review = pr && pr.ok ? '复核通过，待用户确认归类为工具站'
      : pr && pr.why ? '复核未通过，继续执行降频检查'
      : '复核进行中（不阻塞降频）';
    let reason = '';
    if (settings.toolSiteSampling === false) reason = '全局总开关已关闭';
    else if (!judgeModeOn()) reason = '判定模式已关闭';
    return [
      line,
      '本页降频第 ' + (cur.n || 0) + '/' + every + ' 次 · ' + review
        + (reason ? ' · ' + reason : ''),
    ];
  }
  function fieldVal(data, key) {
    const f = data && data.fields && data.fields[key];
    return f && f.value != null ? f.value : '';
  }
  function diagLinesOf(model) {
    const lines = [];
    if (model.mode === '仅记录' && model.status !== '无法判定'
        && model.status !== '抓取中' && model.status !== '休眠') {
      lines.push('规则：仅记录模式已开启，暂停拦截功能，时间线正常记录');
    }
    lines.push(pageLineText());
    lines.push(...sampleLinesOf(model));
    return lines;
  }
  /** 诊断末尾三行：标题、正文前 150 字、前 5 个标签。 */
  function diagTailOf(data) {
    const title = String(fieldVal(data, 'title') || '');
    const body = String(fieldVal(data, 'mainText') || '');
    const excerpt = body.slice(0, 150);
    const rawTags = fieldVal(data, 'tags');
    const tags = Array.isArray(rawTags)
      ? rawTags
      : String(rawTags || '').split(/[，,、]+/).map(s => s.trim()).filter(Boolean);
    return [
      '标题：' + title,
      '正文（前 150 字）：' + excerpt + (body.length > 150 ? '...' : ''),
      '标签：' + tags.slice(0, 5).join('、'),
    ];
  }
  /**
   * 休眠期间留下的结论（`bt.hits.builtin.ruleId === 'mode-off'`）。
   * 判定重新开启后它不再是有效依据 —— 否则面板会出现「仅记录」配
   * 「休眠模式已开启」这种自相矛盾的组合。
   */
  function isStaleModeOff(v) {
    if (!v || settings.judgeOn === false) return false;
    const b = hitOf(btOf(v), 'builtin');
    return !!(b && b.ruleId === 'mode-off');
  }
  function panelModel(data) {
    const cur = pageVerdictFor(data);
    const v = isStaleModeOff(cur) ? null : cur;
    const mode = settings.judgeOn === false ? '休眠'
      : (settings.maskOn === false ? '仅记录' : '全功能');
    let status = '放行';
    let color = 'green';
    let basis = '';
    if (serviceAlive === false) {
      status = '无法判定'; color = 'yellow';
      basis = '异常：Foxus 服务未运行。启动 Foxus 后将自动重试判定。';
    } else if (extGone) {
      status = '无法判定'; color = 'yellow';
      basis = extGoneKind === 'disabled'
        ? '异常：Foxus 浏览器扩展被禁用/移除。请前往【管理扩展】启用后刷新当前页面。'
        : '异常：扩展连接已中断。请刷新当前页面以恢复判定。';
    } else if (lastError && !data) {
      status = '无法判定'; color = 'yellow';
      basis = '异常：抓取失败，请点击“重新抓取”';
    } else if (v && (btOf(v).subject === 'ai-failed' || v.why === 'model-error')) {
      status = '无法判定'; color = 'yellow';
      basis = '异常：AI 未返回结果，当前按放行处理。';
    } else if (grabPending) {
      // 「重新抓取」期间强制显示抓取中，直到画出新结论。
      status = '抓取中'; color = 'blue'; basis = '读取页面中';
    } else if (!v || v.decision === 'ai') {
      // 有结论就按结论画，即使这一趟还在重判 —— 否则遮罩已经拦了、面板却写「抓取中」。
      status = '抓取中'; color = 'blue'; basis = '读取页面中';
    } else if (settings.judgeOn === false) {
      status = '休眠'; color = 'gray';
      basis = '规则：休眠模式已开启，暂停判定与拦截';
    } else if (releasedKey && releasedKey === pageKey()) {
      status = '放行'; color = 'green'; basis = '规则：本次放行中';
    } else if (isTempV(v)) {
      status = '放行'; color = 'green';
      passUntilShown = Number(v.until) || 0;
      basis = basisTextOf(v, data) || '规则：临时放行中';
    } else if (settings.maskOn === false) {
      status = '仅记录';
      color = v.decision === 'block' ? 'red' : 'green';
      basis = basisTextOf(v, data) || '规则：仅记录模式已开启，暂停拦截功能，时间线正常记录';
    } else if (v.decision === 'block') {
      status = '拦截'; color = 'red'; basis = basisTextOf(v, data);
    } else {
      status = '放行'; color = 'green'; basis = basisTextOf(v, data);
    }
    const bt = v ? btOf(v) : null;
    // 只有“这一页真的在走同站降频”时才显示采样行：本轮待 AI 判定 / 已调用 AI /
    // 按同站采样复用。白名单、黑名单、站点免判、临时放行等规则结论不显示 ——
    // 它们根本没进入 `siteReuseDecision`，域名的历史降频状态与本页无关。
    // 还没有结论时（首帧抓取中）也不显示：本页尚未参与判定，域名历史账不是它的状态。
    const hideSample = !(
      v && (v.decision === 'ai' || v.source === 'ai' || (bt && bt.reuse === 'throttle')));
    // 面板半快照化（F 组）：渲染侧要用的数一次算完，构建函数只读这里。
    // 不深拷贝 `data`（只留引用），不冻结深层；顶层约定构建后不再修改。
    const chat = isChatPage();
    return {
      status, color, basis, mode,
      lines: Object.freeze(diagLinesOf({
        mode, status,
        // 工具站免判是 verdict 里的结构化事实，诊断行据此隐藏同站采样。
        toolSite: !!(v && v.why === 'tool-site'),
        hideSample,
      })),
      after: Object.freeze([tallyLine()]),
      conv: { chat, line: chat ? convLine() : '', hasRec: chat && convHasRec },
      behavior: behaviorText(),
      tail: Object.freeze(diagTailOf(data)),
      diagOpen: diagOpenNow(),
      hasData: !!data,
      ai: data ? data.ai : null,
      verdict: data ? data.verdict : null,
      head: { mode, data },
    };
  }

  function buildOrb(color) {
    const b = el('button', 'orb');
    b.type = 'button';
    b.dataset.color = color;
    b.title = '拖动调整位置，点击展开面板';
    // 真实品牌 logo（与主界面左上角同一份 SVG），不再手画字母。
    b.innerHTML = '<svg viewBox="-12.54 1.26 512 512" aria-hidden="true">'
      + "<g transform=\"scale(0.333333)\">\n    <g id=\"body\" transform=\"matrix(0.904953 0 0 0.996792 33.8988 1.5433)\">\n      <path fill=\"#a2d3ff\" fill-rule=\"evenodd\" d=\"M 631.0 1460.074 C 680.483 1461.720, 687.202 1460.672, 698.931 1449.485 C 710 1438.926, 708.779 1469.530, 709.164 1193 C 709.416 1011.808, 709.798 949.752, 710.694 944.500 C 715.755 914.812, 735.136 889.195, 762.500 876.023 C 780.545 867.336, 764.831 868.002, 952.206 867.982 C 1044.865 867.972, 1122.325 867.562, 1127.139 867.055 C 1147.490 864.913, 1158.983 853.091, 1163.092 830.077 C 1167.014 808.107, 1168.358 717.841, 1165.021 700.500 C 1163.313 691.619, 1158.264 684.468, 1151.525 681.383 L 1146.186 678.938 C 790.372 678.990, 791.520 679.020, 775 673.853 C 742.936 663.826, 718.202 637.251, 710.450 604.500 C 708.375 595.737, 708.389 527.370, 710.467 516.509 C 718.012 477.076, 747.210 443.607, 785.158 430.894 C 802.578 425.058, 804.376 424.999, 965.500 425.002 C 1048.257 425.003, 1114.163 424.609, 1117.648 424.093 C 1121.029 423.591, 1128.679 421.534, 1134.648 419.522 C 1175.348 405.798, 1202.523 371.514, 1211.066 323.114 C 1212.171 316.851, 1213.621 310.776, 1214.288 309.614 C 1215.158 308.097, 1215.599 297.195, 1215.851 271 C 1216.230 231.461, 1215.581 222.206, 1211.295 206.073 C 1209.188 198.144, 1208.965 196.059, 1209.895 192.957 C 1210.503 190.928, 1211 188.003, 1211 186.457 C 1211 183.189, 1204.138 168.516, 1200.661 164.351 C 1199.352 162.783, 1197.502 159.981, 1196.550 158.125 C 1194.499 154.125, 1186.345 143.871, 1184.228 142.628 C 1182.305 141.500, 768.509 141.884, 744 143.038 C 723.459 144.004, 708.315 145.349, 700 146.944 C 696.975 147.524, 689.550 148.947, 683.500 150.107 C 658.351 154.926, 649.856 157.046, 632 162.958 C 608.726 170.665, 592.700 177.306, 573.727 187.107 L 563.955 192.155 C 558.952 186.911, 554.528 181.814, 550.896 177.444 C 524.765 146.009, 463.078 90.069, 441.736 78.453 C 434.698 74.622, 431.906 74.046, 427.578 75.534 C 417.732 78.919, 414.298 87.423, 410.430 118 C 405.404 157.726, 404.862 224.217, 409.033 289.248 C 409.992 304.203, 409.940 305.197, 408.008 308.985 L 405.973 312.973 C 410.735 317.735, 412.669 332.882, 410.903 336.180 C 410.407 337.109, 410 343.483, 410 350.345 C 410 362.428, 409.877 363.146, 406.085 373.160 C 390.780 413.579, 379.543 468.248, 375.902 520 C 373.658 551.903, 372.702 693.412, 374.567 717.500 C 375.637 731.313, 377.007 746.885, 377.635 752.385 C 378.509 760.028, 376.990 759.659, 371.648 750.931 Z\"/>\n      <path fill=\"#002342\" fill-rule=\"evenodd\" d=\"M 1097.837 144 C 1081.308 144.954, 1076.011 154.408, 1085.880 165.340 C 1087.946 167.628, 1090.609 170.907, 1091.798 172.627 C 1094.677 176.790, 1099.148 178.762, 1107.549 179.578 C 1114.162 180.219, 1118.728 181.331, 1143 188.206 C 1148.775 189.842, 1156.425 191.776, 1160 192.504 C 1163.575 193.232, 1169.425 194.805, 1173 196 C 1178.181 197.731, 1182.132 198.205, 1192.472 198.336 L 1205.445 198.500 C 1208.884 191.525, 1209.909 188.363, 1209.941 186.972 C 1210.053 182.190, 1198.871 162.767, 1188.511 149.750 L 1183.935 144 C 1124.278 143.533, 1105.470 143.559, 1097.837 144 Z\"/>\n    </g>\n    <g id=\"tail\" transform=\"matrix(1.014674 0 0 1.059784 -39.4228 -87.5065)\">\n      <path fill=\"#a2d3ff\" fill-rule=\"evenodd\" d=\"M 371.648 750.931 C 344.509 706.582, 334.276 672.228, 332.112 618.211 C 331.493 602.746, 330.822 600.364, 327.447 601.659 C 324.800 602.675, 316.351 625.489, 309.544 650 C 307.176 658.525, 304.063 668.292, 302.626 671.705 C 279.716 726.098, 256.867 813.654, 249.964 873.500 C 249.329 879, 248.412 886.875, 247.925 891 C 245.285 913.382, 244.561 931.598, 244.589 975 C 244.617 1018.794, 244.977 1027.181, 247.958 1053.500 C 248.456 1057.900, 249.336 1065.775, 249.912 1071 C 254.774 1115.076, 270.006 1173.803, 289.338 1223 C 313.788 1285.223, 343.096 1332.473, 381.156 1371.031 C 422.951 1413.371, 475.947 1439.910, 543.500 1452.329 C 569.875 1457.178, 585.510 1458.562, 631 1460.074 Z\"/>\n      <path fill=\"#002342\" fill-rule=\"evenodd\" d=\"M 326.616 605.183 C 322.204 611.917, 309.768 650.645, 305.480 671 C 300.442 694.919, 298.915 739.177, 302.298 763.269 C 311.370 827.888, 338.426 882.225, 396.022 951.500 C 430 992.368, 450.204 1024.416, 463.998 1059.326 C 469.193 1072.475, 469.390 1072.144, 455 1074.478 C 389.632 1085.085, 330.074 1119.241, 294.912 1166.290 C 282.256 1183.225, 279.607 1188.142, 280.416 1193.203 C 283.540 1212.739, 316.678 1284.017, 336.343 1313.500 C 386.048 1388.020, 444.639 1429.177, 527 1447.427 C 531.125 1448.341, 536.075 1449.485, 538 1449.969 C 539.925 1450.453, 546.675 1451.576, 553 1452.464 C 559.325 1453.352, 566.975 1454.496, 570 1455.006 C 590.633 1458.487, 669.702 1460.795, 672.356 1457.994 C 677.583 1452.476, 678.058 1359.126, 673.054 1320.833 C 672.527 1316.800, 671.359 1307.425, 670.459 1300 C 668.810 1286.395, 662.261 1248.601, 659.403 1236.194 C 651.420 1201.536, 644.402 1175.992, 637.096 1155 C 607.681 1070.478, 564.155 990.812, 507.612 918 C 481.696 884.627, 477.464 879.661, 424.649 820.628 C 413.015 807.624, 394.817 785.206, 385.988 773 C 383.004 768.875, 378.934 763.475, 376.943 761 C 370.003 752.373, 355.188 725.211, 347.487 706.998 C 337.600 683.616, 331 648.653, 331 619.662 C 331 603.976, 329.864 600.225, 326.616 605.183 Z\"/>\n    </g>\n  </g>"
      + '</svg>';
    return b;
  }
  const ORB_POS_KEY = 'orbPos';
  const ORB_EDGE = 12;
  const ORB_CENTER = ORB_SIZE / 2;
  /**
   * 悬浮球记「圆心」的视口物理坐标（乘 devicePixelRatio），不记 CSS left/top
   * ：页面缩放不同、window.innerWidth 不同，CSS 坐标会漂；
   * 乘上 DPR 后落回同一块屏幕位置，圆心就一致。球的大小仍随页面缩放，
   * 用户只要求圆心一致。
   * 旧格式 { right, bottom } 与 { left, top } 仍能读，读到后立即迁移。
   */
  function posFromStored(p, dpr) {
    if (!p) return null;
    const cx = Number(p.cx);
    const cy = Number(p.cy);
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      return {
        pos: { left: cx / dpr - ORB_CENTER, top: cy / dpr - ORB_CENTER },
        legacy: false,
      };
    }
    const right = Number(p.right);
    const bottom = Number(p.bottom);
    if (Number.isFinite(right) && Number.isFinite(bottom)) {
      return {
        pos: {
          left: window.innerWidth - ORB_SIZE - right,
          top: window.innerHeight - ORB_SIZE - bottom,
        },
        legacy: true,
      };
    }
    const left = Number(p.left);
    const top = Number(p.top);
    if (Number.isFinite(left) && Number.isFinite(top)) {
      return { pos: { left, top }, legacy: true };
    }
    return null;
  }
  function applyOrbPos(p) {
    const dpr = window.devicePixelRatio || 1;
    const parsed = posFromStored(p, dpr);
    if (!parsed) return;
    const edge = ORB_EDGE;
    // 读到就按当前视口夹紧；旧格式迁移保存时也用夹紧后的值。
    pillPos = {
      left: Math.round(Math.max(edge,
        Math.min(parsed.pos.left, window.innerWidth - ORB_SIZE - edge))),
      top: Math.round(Math.max(edge,
        Math.min(parsed.pos.top, window.innerHeight - ORB_SIZE - edge))),
    };
    if (panelEl && panelEl.isConnected) placeOrb(panelEl);
    if (panelNode && panelEl && panelNode.isConnected) positionPanel(panelNode, panelEl);
    if (parsed.legacy) saveOrbPos(); // 旧坐标就地迁移，下次换页就一致了
  }
  function loadOrbPos() {
    return new Promise((resolve) => {
      try {
        storageGet({ [ORB_POS_KEY]: null }, (v) => {
          void chrome.runtime.lastError;
          applyOrbPos(v && v[ORB_POS_KEY]);
          resolve();
        });
      } catch { resolve(); }
    });
  }
  function saveOrbPos() {
    if (!pillPos) return;
    // 记圆心，单位是视口物理像素：不同页面缩放不同，换算回 CSS 坐标后仍落在同一位置。
    const dpr = window.devicePixelRatio || 1;
    const p = {
      cx: Math.round((Number(pillPos.left) + ORB_CENTER) * dpr),
      cy: Math.round((Number(pillPos.top) + ORB_CENTER) * dpr),
    };
    try { chrome.storage.local.set({ [ORB_POS_KEY]: p }); } catch { /* 存不进去只影响下次 */ }
  }
  // 其他标签页拖动后，已打开的页面位置同步。
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch || !ch[ORB_POS_KEY] || orbDragActive) return;
      applyOrbPos(ch[ORB_POS_KEY].newValue);
    });
  } catch { /* 老环境没有 onChanged */ }
  function placeOrb(orb) {
    const edge = ORB_EDGE;
    let left = pillPos ? Number(pillPos.left) : (window.innerWidth - ORB_SIZE - edge);
    let top = pillPos ? Number(pillPos.top) : 88;
    left = Math.max(edge, Math.min(left, window.innerWidth - ORB_SIZE - edge));
    top = Math.max(edge, Math.min(top, window.innerHeight - ORB_SIZE - edge));
    orb.style.left = left + 'px';
    orb.style.top = top + 'px';
    orb.style.right = 'auto';
    orb.style.bottom = 'auto';
    pillPos = { left, top };
  }
  function positionPanel(panel, orb) {
    if (!panel || !orb || !panel.isConnected || !orb.isConnected) return;
    const r = orb.getBoundingClientRect();
    const w = panel.offsetWidth || 372;
    const h = panel.offsetHeight || 240;
    const gap = 10;
    const edge = 12;
    const os = r.width || ORB_SIZE;
    // 垂直：始终锚定在球下方 10px，只做视口内夹紧；不翻转（设计稿）。
    const rawTop = r.top + os + gap;
    const top = Math.max(edge, Math.min(rawTop, window.innerHeight - h - edge));
    // 水平：左半屏贴面板左上角，右半屏贴右上角，中线 ±48px 内 smoothstep 过渡。
    const centerX = r.left + os / 2;
    const mid = window.innerWidth / 2;
    const dead = 48;
    const t = Math.max(0, Math.min(1, (centerX - (mid - dead)) / (dead * 2)));
    const st = t * t * (3 - 2 * t);
    const leftAligned = r.left;
    const rightAligned = r.left + os - w;
    const rawLeft = leftAligned * (1 - st) + rightAligned * st;
    const left = Math.max(edge, Math.min(rawLeft, window.innerWidth - w - edge));
    panel.style.transformOrigin = st < 0.5 ? 'top left' : 'top right';
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(top) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }
  function bindOrb(orb) {
    let dragging = false;
    let moved = false;
    let offX = 0;
    let offY = 0;
    let startX = 0;
    let startY = 0;
    const moveTo = (x, y) => {
      const edge = 12;
      const left = Math.max(edge, Math.min(x, window.innerWidth - ORB_SIZE - edge));
      const top = Math.max(edge, Math.min(y, window.innerHeight - ORB_SIZE - edge));
      orb.style.left = left + 'px';
      orb.style.top = top + 'px';
      pillPos = { left, top };
      if (panelNode) positionPanel(panelNode, orb);
    };
    orb.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const r = orb.getBoundingClientRect();
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      startX = e.clientX;
      startY = e.clientY;
      dragging = true;
      moved = false;
      orbDragActive = true;
      try { orb.setPointerCapture(e.pointerId); } catch { /* 老环境 */ }
      e.preventDefault();
    });
    orb.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
      moved = true;
      moveTo(e.clientX - offX, e.clientY - offY);
    });
    const up = (e) => {
      if (!dragging) return;
      dragging = false;
      orbDragActive = false;
      try { orb.releasePointerCapture(e.pointerId); } catch { /* 已经松开 */ }
      if (moved) saveOrbPos();
      if (!moved) {
        collapsed = !collapsedNow();
        render(lastData);
      }
    };
    orb.addEventListener('pointerup', up);
    orb.addEventListener('pointercancel', (e) => {
      if (!dragging) return;
      dragging = false;
      orbDragActive = false;
      try { orb.releasePointerCapture(e.pointerId); } catch { /* 已经松开 */ }
    });
  }
  function positionMenu(menu, btn) {
    menu.classList.add('open');
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth || 148;
    const h = menu.offsetHeight || 96;
    let left = r.right - w;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = r.top - h - 6;
    top = Math.max(8, top);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }
  function syncNow(btn) {
    const restore = () => setTimeout(() => { btn.textContent = '同步设置'; }, 3000);
    btn.disabled = true;
    btn.textContent = '同步中…';
    try {
      chrome.runtime.sendMessage({ type: 'sync-now' }, (r) => {
        void chrome.runtime.lastError;
        const at = r && r.ok ? (Number(r.at) || Date.now()) : 0;
        btn.disabled = false;
        if (at) {
          btn.textContent = '已同步 ' + new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
          showToast(btn.textContent);
        } else {
          btn.textContent = '同步失败';
          showToast('同步失败');
        }
        restore();
      });
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '同步失败';
      showToast('同步失败');
      restore();
    }
  }
  function buildMenu(data) {
    const menu = el('div', 'p-menu');
    const add = (label, fn, title) => {
      const b = el('button', null, label);
      b.type = 'button';
      if (title) b.title = title;
      b.onclick = (e) => {
        e.stopPropagation();
        menu.classList.remove('open');
        fn(b);
      };
      menu.appendChild(b);
    };
    add('重新抓取', () => {
      // 立刻切成「抓取中」，不等下一帧：即使这一趟在排队或有旧结论，
      // 用户也要马上看到反馈。
      grabOldVerdict = (lastData && lastData.verdict) || pageVerdictFor(lastData);
      grabPending = true;
      startGrabHold();
      render(lastData);
      // freshAi：用户主动重抓，连后台 AI 结果缓存也不沿用，真正问一次模型。
      // 工具站等前置规则仍在 AI 之前返回，不受影响。
      run(true, { freshAi: true });
      showToast('已重新抓取');
    }, '重新抓取将调用AI判定');
    // 普通用户只留「重新抓取」：这两项是排障用的，
    // 只有主界面进入开发者模式（panelDev=true）才渲染。
    if (settings.panelDev === true) {
      add('同步设置', (b) => syncNow(b));
      add('复制诊断报告', (b) => copyReport(data, b));
    }
    return menu;
  }
  function buildPanelSeg() {
    const seg = el('div', 'panel-seg');
    seg.title = '设置新开或刷新页面时面板的默认显示状态';
    seg.appendChild(el('span', 'panel-seg-label', '面板'));
    const openBtn = el('button', 'panel-seg-btn', '常驻');
    const closeBtn = el('button', 'panel-seg-btn', '默认关闭');
    openBtn.type = 'button';
    closeBtn.type = 'button';
    const defaultClose = panelPrefs.collapsed;
    openBtn.classList.toggle('active', !defaultClose);
    closeBtn.classList.toggle('active', defaultClose);
    const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
    seg.addEventListener('click', stop);
    openBtn.addEventListener('click', (e) => { stop(e); setPanelDefault(false); });
    closeBtn.addEventListener('click', (e) => { stop(e); setPanelDefault(true); });
    seg.append(openBtn, closeBtn);
    return seg;
  }
  function buildPanelHead(model) {
    const head = el('div', 'panel-head');
    const left = el('div', 'head-left');
    left.appendChild(el('span', 'state-dot'));
    left.appendChild(el('span', 'head-title', 'Foxus'));
    left.appendChild(el('span', 'meta-pill', BUILD));
    left.appendChild(el('span', 'meta-pill mode', model.head.mode));
    left.appendChild(buildPanelSeg());
    const actions = el('div', 'head-actions');
    const more = el('button', 'icon-btn');
    more.type = 'button';
    more.title = '更多操作';
    more.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>';
    const close = el('button', 'icon-btn');
    close.type = 'button';
    close.title = '收起面板';
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    actions.append(more, close);
    head.append(left, actions);

    const menu = buildMenu(model.head.data);
    panelMenuEl = menu;
    ensureRoot().appendChild(menu);
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menu.classList.contains('open')) menu.classList.remove('open');
      else positionMenu(menu, more);
    });
    document.addEventListener('click', (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.includes(menu) && !path.includes(more)) menu.classList.remove('open');
    }, { signal: uiAbort.signal });
    close.addEventListener('click', () => {
      collapsed = true;
      render(lastData);
    });
    return head;
  }
  function setPanelDefault(closeByDefault) {
    panelPrefs.collapsed = closeByDefault;
    savePanelPrefs();
    collapsed = closeByDefault;
    render(lastData);
  }
  function setLogDefault(openByDefault) {
    panelPrefs.diagOpen = openByDefault;
    savePanelPrefs();
    diagOpen = openByDefault;
    render(lastData);
  }
  function buildLogSeg(model) {
    const seg = el('div', 'log-seg');
    seg.title = '设置诊断日志的默认展开/收起状态';
    const openBtn = el('button', 'log-seg-btn', '默认展开');
    const closeBtn = el('button', 'log-seg-btn', '默认收起');
    openBtn.type = 'button';
    closeBtn.type = 'button';
    openBtn.classList.toggle('active', model.diagOpen);
    closeBtn.classList.toggle('active', !model.diagOpen);
    const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
    seg.addEventListener('click', stop);
    openBtn.addEventListener('click', (e) => { stop(e); setLogDefault(true); });
    closeBtn.addEventListener('click', (e) => { stop(e); setLogDefault(false); });
    seg.append(openBtn, closeBtn);
    return seg;
  }
  function buildDiag(model) {
    const det = el('details', 'diag');
    det.open = model.diagOpen;
    const sum = el('summary');
    const left = el('div', 'diag-sum-left');
    left.appendChild(el('span', null, '诊断日志'));
    left.appendChild(buildLogSeg(model));
    sum.appendChild(left);
    const chev = document.createElement('span');
    chev.innerHTML = '<svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
    sum.appendChild(chev.firstElementChild);
    det.appendChild(sum);

    const box = el('div', 'diag-list');
    convEl = null;
    pageLineEl = null;
    tallyEl = null;
    for (const line of model.lines) {
      const d = el('div', null, line);
      if (line.startsWith('本页：')) pageLineEl = d;
      box.appendChild(d);
    }
    if (model.conv.chat) {
      // 对话页限频：有记录才显示，每秒原地刷新。
      convEl = el('div', null, model.conv.line);
      convEl.hidden = !model.conv.hasRec;
      box.appendChild(convEl);
    }
    for (const line of model.after) {
      const d = el('div', null, line);
      if (line.startsWith('今日网页汇总')) tallyEl = d;
      box.appendChild(d);
    }
    // 行为行每秒原地刷新；位置固定在「今日调用」之后、「标题」之前。
    behaviorEl = el('div', null, model.behavior);
    box.appendChild(behaviorEl);
    for (const line of model.tail) box.appendChild(el('div', null, line));
    if (model.hasData) box.appendChild(buildAiOutput(model));

    det.appendChild(box);
    det.addEventListener('toggle', () => {
      diagOpen = det.open;
      if (panelNode && panelEl) positionPanel(panelNode, panelEl);
    }, { signal: uiAbort.signal });
    return det;
  }
  function buildPanel(model) {
    const p = el('div', 'panel');
    p.dataset.color = model.color;
    p.appendChild(buildPanelHead(model));
    const body = el('div', 'panel-body');
    body.appendChild(el('span', 'status-word', model.status));
    verdictEl = el('div', 'basis-line', model.basis);
    body.appendChild(verdictEl);
    // 诊断日志是开发者功能：普通用户只看状态词与判定依据。
    if (settings.panelDev === true) body.appendChild(buildDiag(model));
    p.appendChild(body);
    return p;
  }

  function render(data) {
    try {
      const sh = ensureRoot();
      if (!halted) hideMask();
      [...sh.querySelectorAll('.panel, .orb, .p-menu')]
        .forEach((n) => n.remove());
      hasRendered = true;
      panelMenuEl = null;
      pageLineEl = null;
      tallyEl = null;
      if (data) lastPainted = data;
      // 画到新结论 = 这一趟重抓有结果了。结果回得太快（< GRAB_MIN_MS）时先
      // 保持「抓取中」，由 startGrabHold 的定时器到点再画。
      // 抢跑版没有 verdict，不会误清；同一份旧结论是同一个对象，也不会误清。
      if (grabPending && data && data.verdict && data.verdict.decision !== 'ai'
          && data.verdict !== grabOldVerdict) {
        grabResultData = data;
        if (Date.now() >= grabHoldUntil) {
          grabPending = false;
          grabResultData = null;
        }
      }
      if (uiAbort) uiAbort.abort();
      uiAbort = new AbortController();

      const model = panelModel(data);
      const orb = buildOrb(model.color);
      bindOrb(orb);
      placeOrb(orb);
      sh.appendChild(orb);
      panelEl = orb;
      panelNode = null;

      if (!collapsedNow()) {
        const panel = buildPanel(model);
        sh.appendChild(panel);
        panelNode = panel;
        // 重画会替换整个面板：回执需一并迁移，避免消失。
        if (toastEl) {
          const toastShown = toastEl.classList.contains('show');
          panel.appendChild(toastEl);
          if (toastShown) toastEl.classList.add('show');
        }
        // 面板里的右键与复制不冒泡给页面（站点常在这两个事件上挂东西）
        panel.addEventListener('contextmenu', (e) => e.stopPropagation(),
          { signal: uiAbort.signal });
        panel.addEventListener('copy', (e) => e.stopPropagation(),
          { signal: uiAbort.signal });
        positionPanel(panel, orb);
        if (panelMenuEl) sh.appendChild(panelMenuEl);
        sh.appendChild(orb); // 球再挂到最后 = 压面板上层（设计稿 z-50）
      }

      window.addEventListener('resize', () => {
        try {
          if (panelEl && panelEl.isConnected) placeOrb(panelEl);
          if (panelNode && panelNode.isConnected) positionPanel(panelNode, panelEl);
        } catch { /* 面板已经不在 */ }
      }, { signal: uiAbort.signal });
      // 重画后把面板与球重新顶一次（回执在面板内部，跟着面板走）。
      raisePanel();
    } catch (e) {
      console.warn('[Foxus] 面板渲染失败', e);
    }
  }
    /* ==================================================================
   * 复制报告
   * ================================================================== */

  function buildAiOutput(model) {
    const ai = model.ai;
    const det = el('details');
    const sum = el('summary');
    det.open = aiOpen;
    det.addEventListener('toggle', () => {
      aiOpen = det.open;
    });

    if (!ai) {
      const pending = !model.verdict;
      sum.textContent = 'AI 原始输出（' + (pending ? '判定中' : '本次未调用 AI') + '）';
      det.appendChild(sum);
      det.appendChild(el('div', 'hintline', pending
        ? '当前为预渲染结果，完整判定尚未返回'
        : '判定依据：本地规则 · ' + (model.verdict.rule || '—')));
      return det;
    }

    sum.textContent = 'AI 原始输出（'
      + (ai.error ? '调用失败' : (ai.model || '未记录模型名称')) + '）';
    det.appendChild(sum);

    if (ai.error) {
      det.appendChild(el('pre', 'airaw empty', ai.error));
      return det;
    }

    const stale = ai.cached && !ai.model;
    const rawText = ai.raw || (stale ? '（此为旧版缓存记录，未保存原始输出）' : '（模型本次未返回结论）');
    det.appendChild(el('pre', 'airaw' + (ai.raw ? '' : ' empty'), rawText));
    return det;
  }

  function reportSourceOf(data) {
    const v = (data && data.verdict) || {};
    if (data && data.ai && (data.ai.cached || data.ai.reused)) return '缓存';
    if (!v || !Object.keys(v).length) return '—';
    if (v.source === 'ai') return v.cached ? '缓存' : 'AI';
    if (v.source === 'site-reuse' || v.cached) return '缓存';
    return '规则';
  }
  function reportChainOf(data) {
    const v = (data && data.verdict) || {};
    if (v.source === 'site-reuse') return '同站采样';
    if (v.why === 'rate-limit') return '对话页限频';
    if (v.reuseNote === 'body-empty') return '正文暂空';
    if (data && data.ai) {
      if (data.ai.error) return '真实调用 AI（失败）';
      if (data.ai.cached) return 'AI 结果缓存';
      return '真实调用 AI';
    }
    if (v.cached) return '24 小时结论库';
    if (v.decision !== 'ai') return '本地规则';
    return '待判定';
  }
  function reportStatusOf(v) {
    if (!v) return '无法判定';
    if (v.why === 'model-error' || v.why === 'run-timeout') return '无法判定';
    if (v.decision === 'block') return '拦截';
    if (v.decision === 'allow') return '放行';
    return '无法判定';
  }
  function reportSchemaLine(data) {
    const parts = [];
    for (const def of SCHEMA) {
      const f = (data.fields && data.fields[def.key]) || {};
      const val = txt(f.value).replace(/\s+/g, ' ');
      const shown = val.length > 60 ? val.slice(0, 60) + '…' : val;
      parts.push(def.label + '=' + (shown || '（未取到）') + '（' + (f.source || '未取到') + '）');
    }
    return parts.join(' · ');
  }
  function reportSnapLine(data) {
    const d = data.snap;
    if (!d) return '（bridge 没有回话）';
    const cs = Object.entries(d.containers || {}).map(([name, c]) =>
      name + (c && c.isArray ? '[' + (c.length || 0) + ']' : '(' + ((c && c.keys) || []).length + ')')
    );
    const gs = (d.globals || []).map((x) => x && x.name).filter(Boolean);
    return '页面数据对象=' + (d.hasInitialState ? '是' : '否')
      + ' · 容器=' + (cs.join(', ') || '（无）')
      + ' · 全局=' + (gs.join(', ') || '（无）');
  }
  function buildReport(data) {
    const v = (data && data.verdict) || {};
    const ai = data && data.ai;
    const b = behaviorSnapshot();
    const mainLen = data ? txt((data.fields || {}).mainText && data.fields.mainText.value).length : 0;
    const out = [
      'Foxus 网页诊断 · ' + BUILD,
      '时间：' + new Date().toLocaleString('zh-CN'),
      '页面：' + (document.title || '（无标题）'),
      '地址：' + location.href,
      '结论：' + reportStatusOf(v) + ' · 来源：' + reportSourceOf(data),
      '依据：' + (v.rule || '（无）'),
      '本次链路：' + reportChainOf(data),
      '页面：' + (data ? ((data.pageType || '—') + ' · ' + ((data.form && data.form.form) || '—')) : '—') + ' · 正文 ' + mainLen + ' 字',
      '行为：停留 ' + b.dwell_time + 's · 滚动 ' + b.scroll_events + ' 次 · 点开 ' + b.opened + ' 条',
      '模型：' + (ai && !ai.error && ai.model ? ai.model : '—')
        + ' · 分心倾向 ' + (ai && Number.isFinite(ai.distraction_score) ? Math.round(ai.distraction_score * 100) : '—') + '%'
        + ' · 判定把握 ' + (ai && Number.isFinite(ai.confidence) ? Math.round(ai.confidence * 100) : '—') + '%',
      'AI 理由：' + ((ai && ai.reason) || v.reason || '（无）'),
      '异常：' + ((ai && ai.error) || lastError || '无'),
      '指纹：' + (data && data.fingerprint
        ? data.fingerprint.fp + '（' + data.fingerprint.via + '）' : '—'),
      '诊断：' + (lastCacheNote || '—'),
      'AI 原始输出：' + ((ai && ai.raw) || '（无）'),
      'Schema 字段：' + (data ? reportSchemaLine(data) : '（无）'),
      '页面数据结构：' + (data ? reportSnapLine(data) : '（无）'),
    ];
    return out.join('\n');
  }

  async function copyReport(data, btn) {
    const text = data ? buildReport(data) : '（还没有抓取结果）';
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '已复制';
      showToast('已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;';
      document.documentElement.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        btn.textContent = '已复制';
        showToast('已复制');
      } catch {
        btn.textContent = '复制失败';
        showToast('复制失败');
      }
      ta.remove();
    }
    setTimeout(() => (btn.textContent = '复制诊断报告'), 1500);
  }

  /* ==================================================================
   * 规则引擎
   *
   * 按顺序跑，第一条命中的说了算。顺序不能乱 ——
   * 白名单必须排在直播前面：用户明确说要放行的站点，哪怕是直播间也不该拦。
   *
   * 分成两段：
   *   前置规则 —— 不用看内容就能定（专注模式、黑白名单、直播）。
   *              命中拦截就直接封，连爬都不爬。
   *   后置规则 —— 得先看过内容才知道（有没有可用内容、是不是单条内容）。
   *
   * 「本次放行」是最后一道出口（逃生口）：误判时这一页不至于彻底没法用。
   * 它只放这一页、页面一换就重新判；申诉是它的长期版 —— 也只放这一页，撑七天。
   * ================================================================== */

  let halted = false;
  // 扩展是否还在：重载扩展不会重新注入已打开的页面，旧脚本会变成
  // "孤儿" —— 遮罩照常画、判定照常跑，但 chrome.runtime 已不能发消息：
  // 标签静音、申诉、加名单都会**静默失败**。检测到之后在遮罩上直说"刷新本页"，
  // 避免静音未生效时被误认为功能故障。
  let extGone = false;
  // 扩展失联的原因：reloaded（重载/更新）或 disabled（禁用/移除）。
  // 浏览器对这两种情况都让旧脚本失去 runtime.id，只能按 runtime 对象是否还存在
  // 做尽力区分；分不出来时按“刷新本页”提示，刷新后仍无面板就说明扩展未启用。
  let extGoneKind = 'reloaded';
  function extGoneKindNow() {
    try {
      if (!globalThis.chrome || !chrome.runtime) return 'disabled';
      return 'reloaded';
    } catch { return 'disabled'; }
  }
  /**
   * 拦截遮罩开着吗。
   * 关掉 = **判定照做、流水照记，但不弹拦截层**；网页与桌面同一个开关（服务下发）。
   * 与 `focusOn` 是两件事：`focusOn` 关 = 不判定；`maskOn` 关 = 只判定不拦。
   */
  const blockMaskOn = () => settings.maskOn !== false;
  let lastVerdict = null;
  let releasedKey = '';
  /**
   * 本地服务还活着吗：由后台探测后写 chrome.storage，内容脚本只读。
   * null = 还没探过；只有明确 false 才停判，避免服务刚起时误停。
   */
  let serviceAlive = null;
  function haltForService() {
    if (halted) {
      halted = false;
      lastVerdict = null;
      renderedKey = '';
      hideMask(); // 内含 setTabMute(false)，声音一并恢复
    }
    if (hasRendered) render(lastData);
  }
  try {
    storageGet({ focusServiceAlive: null }, (v) => {
      void chrome.runtime.lastError;
      const a = v && v.focusServiceAlive;
      if (a !== true && a !== false) return;
      serviceAlive = a;
      if (a === false) haltForService();
    });
  } catch { /* 读不到按未知处理 */ }
  // 页面一打开就催后台探一次，别等 30 秒的 alarm。
  try {
    chrome.runtime.sendMessage({ type: 'service-check' }, () => {
      void chrome.runtime.lastError;
    });
  } catch { /* 忽略 */ }
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch || !ch.focusServiceAlive) return;
      const next = ch.focusServiceAlive.newValue;
      if (next !== true && next !== false) return;
      const was = serviceAlive;
      serviceAlive = next;
      if (next === false) haltForService();
      else if (was === false) { render(lastData); run(true); }
    });
  } catch { /* 挂不上就只靠下一次判定 */ }
  // 「本次放行」按下那一刻的判定。离开页面再回来时照着它立刻拦回去，
  // 不用重新等 AI 那一两秒；紧接着那趟重判会确认或者推翻它。
  let releasedVerdict = null;
  let pausedMedia = [];

  /** 当前页面的标识，用来记住"这一页用户已经手工放行过了"。 */
  function pageKey() {
    return shortHash(stripTracking(location.href));
  }

  /**
   * 域名匹配：等于它，或者以 ".它" 结尾。
   *
   * 绝对不能写成"网址里包含这几个字" —— 那样 bilibili.com.evil.com
   * 和 notbilibili.com 都会命中：黑名单会误伤无关网站，
   * 白名单更糟，会被一个长得像的域名骗过去。
   */
  function matchDomain(host, list) {
    // 归一只有一份（domain.js）：小写、去协议/路径/**端口**/开头的 www.
    // 端口须一并归一：名单常写成 `127.0.0.1:8080` 或整条地址，不归一就静默失效。
    // 父域与子域同时存在时取**最长后缀**。
    const h = FocusDomain.normHost(host);
    if (!h) return '';
    let best = '';
    for (const raw of list || []) {
      const d = FocusDomain.normHost(raw);
      if (!d) continue;
      if (h === d) return d;                                        // 精确优先
      if (h.endsWith('.' + d) && d.length > best.length) best = d;  // 最长后缀
    }
    return best;
  }

  /**
   * 本地开发地址：回环 / 局域网私有地址 / `.local` / `.localhost`。
   * 一律放行，不判、不抓正文、不调模型 —— 这些是本机跑的东西，不是网页。
   */
  function isLocalDevHost(host) {
    let h = String(host || '').trim().toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
    if (!h) return false;
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    if (h === '::1' || h === '0.0.0.0') return true;
    if (h.endsWith('.local')) return true;
    const p = h.split('.');
    if (p.length === 4 && p.every(x => /^\d+$/.test(x))) {
      const a = Number(p[0]), b = Number(p[1]);
      if (a === 127) return true;                       // 127.0.0.0/8
      if (a === 10) return true;                        // 10.0.0.0/8
      if (a === 192 && b === 168) return true;          // 192.168.0.0/16
      if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    }
    return false;
  }

  /**
   * 实时流的判据。
   * 最通用的一条是 video.duration === Infinity —— 在浏览器里，
   * 直播流的时长就是"无穷大"，这是它和点播视频的本质区别，跨站有效。
   * 域名和地址形态只是辅助，因为直播站远不止 B站一家。
   */
  function liveEvidence() {
    for (const v of collectMedia('video')) {
      if (v.duration === Infinity) return '页面视频是实时流';
    }
    if (location.hostname === 'live.bilibili.com') return 'B站直播间';
    if (/^\/(live|room|stream)\b/i.test(pagePath())) return '地址形态像直播';
    return '';
  }

  /** 有内容可判吗？连标题、标签、正文、简介全空，AI 也没东西可判，拦了就是瞎拦。 */
  function hasUsableContent(ctx) {
    const f = ctx.fields;
    return !!(f.title.value || (f.tags.value || []).length || f.mainText.value || f.description.value);
  }

  /**
   * 这个页面的标题是不是"网站自我介绍"？
   *
   * 判断这个是为了区分两种完全不同的页面：
   *   B站首页       标题「哔哩哔哩 (゜-゜)つロ 干杯~」 —— 没主题，就是网站自己
   *   活动页        标题「鬼畜星探企划第二十七期」   —— 有主题，是具体的东西
   *
   * 前一种没什么可判的（它描述的是网站，不是内容），后一种可以判。
   * 拿标题和网页自己声明的网站名（og:site_name）比就行。
   */
  // 标题开头就是这些词 = 这是"站点的某一屏"，不是一条具体内容。
  const GENERIC_TITLE_HEAD = /^(首页|主页|发现|推荐|为你推荐|热门|探索|话题|专栏广场|搜索|关注|最新|全部)$/i;
  function isGenericPageTitle(title) {
    const t = (title || '').trim();
    if (!t) return true; // 连标题都没有，那就是没主题
    const site = metaOne(['property', 'og:site_name'], ['name', 'application-name']);
    if (site && site.length >= 2 && t.includes(site)) return true;
    // 站点未声明 og:site_name 时（如知乎），标题中的站点名无法识别，
    //   「首页 - 知乎」会被当成"有具体主题的页面"，走 6d 按 topic 送 AI。
    //   判据放宽到"标题第一段是通用词"，不依赖站点声明。
    const head = t.split(/[\s\-–—|｜·:：/]+/).filter(Boolean)[0] || '';
    if (GENERIC_TITLE_HEAD.test(head)) return true;
    return false;
  }

  /**
   * 这个地址是不是"首页 / 信息流"形态？
   *
   * 首页主要靠**地址**判，不靠标题 —— 标题是软的：站点没声明 og:site_name
   * 就没法确认它是不是"网站自我介绍"。地址是硬的。
   *
   * 这两类页面本来也该分开处理：
   *   有主题的列表页（活动页、频道页）→ 判断它的主题
   *   没主题的首页 / 信息流            → 不判内容，交给行为判断
   */
  function isHomepageUrl() {
    return HOMEPAGE_PATTERNS.some((re) => re.test(pagePath()));
  }

  // 依据：构造只有一处实现 —— `observers/browser/page-basis.js`
  //（`dev/网页依据对照表.md` 的代码实现）。这里只负责把"命中了哪一条"告诉它。
  // 加载顺序见 manifest：page-basis.js 必须排在 content.js 前面。
  function pageBt(f) {
    const PB = globalThis.FocusPageBasis;
    // 加载顺序错了也**不能**让整页判定挂掉：退回空形状，服务端按兜底码处理。
    return PB ? PB.pageBasisOf(f) : null;
  }

  /** 前置规则：不需要看内容。返回 null 表示"这几条都没命中，继续往下走"。 */
  function rulesBeforeContent() {
    // 0.0 本地文件（file://）→ 放行，不抓不判，按工作算。
    //     本地 HTML / 文档不是"网页"，不该为它调 AI；但它是在看自己的文件，
    //     时间线上按工作归类。
    //     PDF 走同一口径：浏览器打开的 PDF 注入不了内容脚本，由后台补判定行
    //     （见 background.js 的 reportPdfJudgement），依据码也是这一条。
    //     放在最前面：专注模式、白名单这些分支都不用走。
    if (location.protocol === 'file:') {
      return { decision: 'allow', skipContent: true, rule: '本地文件，按工作算',
               bt: pageBt({ localFile: true }) };
    }

    // 0.1 本地开发地址→ 一律放行，不判不抓不调模型。
    //     与本地文件同一口径（依据码仍是 builtin.local-file），时间线按工作算。
    //     `127.0.0.1:8080` / `localhost` / 局域网私有地址 / `.local` 都算。
    if (isLocalDevHost(location.hostname)) {
      return { decision: 'allow', skipContent: true, rule: '本地开发地址，按工作算',
               bt: pageBt({ localFile: true }) };
    }

    // 0. 专注模式没开 → 全部放行
    if (!judgeModeOn()) {
      return { decision: 'allow', rule: '判定模式已暂停',
               bt: pageBt({ modeOff: true }) };
    }

    // 0.5 白名单 → 放行。最高优先级，能压过下面所有规则。
    //       **白名单排在临时放行之前**：与桌面侧保持同一优先级顺序，
    //       落盘的依据码也因此一致。
    const white = matchDomain(location.hostname, settings.whitelist);
    if (white) {
      // 白名单条目有 5 分钟冷静期：没到点不算放行，继续往下走。
      // 同时：黑名单里正在 24h 删除冷静期的条目**仍然拦截**，即使它被白名单父域覆盖
      // （父子域转白名单场景要求"倒计时结束前拦截仍生效"）。
      const LM = globalThis.FocusListMeta;
      const now = Date.now();
      const whiteOk = LM
        ? LM.whiteActive(location.hostname, settings.whitelist, settings.whitelistMeta, now)
        : true;
      const blackRemoving = LM
        ? LM.blackRemoveLeft(location.hostname, settings.blacklist, settings.blacklistMeta, now) > 0
        : false;
      if (whiteOk && !blackRemoving) {
        return { decision: 'allow', rule: `在你的白名单里（${white}）`, source: 'whitelist',
                 bt: pageBt({ whitelist: true }) };
      }
    }

    // 0.6 临时放行还没到期 → 放行。
    if (tempPassActive()) {
      const left = Math.ceil(tempLeftMs() / 60000);
      // `released: true` → 上报时记 mask-release：
      // pass 只用于"不拦截的正常放行"，定时放行与「本次放行」同属用户放行。
      return { decision: 'allow', rule: `临时放行中，还有约 ${left} 分钟`,
               why: 'temp-pass', released: true,
               until: Date.now() + Math.max(0, tempLeftMs()),
               bt: pageBt({ tempRelease: true }) };
    }

    // 2. 黑名单 → 拦截
    const black = matchDomain(location.hostname, settings.blacklist);
    if (black) {
      return { decision: 'block', rule: `在你的黑名单里（${black}）`,
               bt: pageBt({ blacklist: true }) };
    }

    // 2.5 你申诉过、AI 裁定采纳的**这一页** → 放行。
    //     排在黑名单**后面**：黑名单是你亲手写的，"AI 裁定放行"不该悄悄盖过它
    //     （服务端也不会给黑名单里的域名建这条结论，见 page-appeal.mjs）。
    //     命中就到此为止 —— 不再爬内容、不再问 AI，一分钱不花、一秒不等。
    //     只认当前这一页（pageKey）且只一周内有效（由"当天结束"改来），
    //        **不再按域名整站放行**。
    const pv = pageVerdictState();
    if (pv) {
      return { decision: 'allow', until: Number(pv.until) || 0,
               rule: `你申诉过，AI 采纳了：七天内放行这一页${pv.reason ? '（' + pv.reason + '）' : ''}`,
               bt: pageBt({ appeal: true }) };
    }

    // 2.6 工具站免判：整站或按路径前缀放行 —— **不抓正文、不调 AI**。
    //     排在黑名单之后：黑名单是你点名的拦截，不能被免判盖过。
    //     排在网页申诉之前：免判不产生申诉调用，命中即返回。
    //     `skipContent` 只有这一支带 —— 白名单 / 临时放行 / 申诉仍然照常抓内容画面板，
    //       改它们会改变现有面板长什么样。
    const tool = toolSiteHit();
    if (tool) {
      return {
        decision: 'allow',
        source: 'tool',
        skipContent: true,
        rule: `工具站免判（${tool.host}${tool.scope ? ' · ' + tool.scope : ''}）`,
        why: 'tool-site',
        bt: pageBt({ toolSite: true }),
      };
    }

    // 3. 直播 / 实时流 → 拦截
    const live = liveEvidence();
    if (live) {
      return { decision: 'block', rule: `实时流：${live}`, liveText: live,
               bt: pageBt({ live: true }) };
    }

    // 7.5 站点性质（位于直播与免判之间）：
    //     第一次见到这个域名就先判一次，**首页也一样要判**：否则首页会走
    //     "首页 / 无主题信息流"分支，站点性质始终不判（网易云音乐首页即如此）。
    //     这里只返回一个标记，真正发请求在 run() 里（要异步、要重跑一遍规则）。
    if (!hasSiteKind()) return { needSiteKind: true };

    // 2.7 站点类别免判（第 3 步·之二）：办公 / 学习、生活 / 政务 / 金融类站点，
    //     在**首页 / 默认入口**上直接放行 —— 不抓正文、不调 AI。和其它免判一样，命中就到此为止。
    //     只免首页这一屏：内容页仍然逐页判（判错一次是永久漏拦，这条路先走保守的）。
    //     排在直播之后：直播拦截是一条"强信号"，不该被站点类别盖过去。
    const free = siteKindFreeEntry();
    if (free && (free.follow || isHomepageUrl())) {
      // follow = 把握 ≥0.8（或用户自己标的）→ 照 AI 给的范围免（整站 / 入口 / 指定路径）；
      // 不然只免首页这一屏。
      return {
        decision: 'allow',
        skipContent: true,
        note: free.follow
          ? '本次：站点类别免判（未抓正文、未调用 AI）'
          : '本次：站点类别免判（首页，未抓正文、未调用 AI）',
        rule: siteKindRuleText(free.e, free.follow ? '免判' : '首页免判'),
        why: 'site-free',
        // 面板显示范围用：bt 只带 kind，不带 scope。
        siteFree: { kind: free.e.kind, scope: free.e.scope },
        // 依据：站点类别免判只可能产出 work / life 两档 ——
        // siteKindFreeEntry 只放行这两类；工具类站点走名单那一支（toolSiteHit）。
        bt: pageBt({ siteFreeEntry: true, siteFreeKind: free.e.kind }),
      };
    }

    return null;
  }

  /* ==================================================================
   * 同站采样降频（b154，成"触发即降频"）
   *
   * 干什么：某个域名 24 小时内真实调用 AI 超过 10 次、且判成拦截的占比 ≤10% 时，
   * 请服务端复核一次"它算不算工具站"。**统计一达标就立刻降频**（不必等复核结论），
   * 这个域名每 5 次请求只调 1 次 AI，另外 4 次沿用上一次"低分高把握的放行"结论。
   *   · 用户确认工具站 → 永久免判（toolSites 名单）
   *   · AI 驳回 → 继续降频检查，24 小时后再复核一次
   *   · 出现拦截 → 该站累积数据全部清零，视作首次打开
   *
   * 四条硬性约束：
   *   ① **只对没有强内容 ID 的页面生效** —— 视频/文章/帖子/对话每页都是新内容，
   *      哔站这种站必须逐页判；词典、压缩工具、控制台才是"同一件事做很多遍"。
   *   ② 采样中只要判到**拦截**，累积数据清零并从头再来（见 siteAfterJudge）。
   *   ③ 复用只复"放行"，绝不复用拦截 —— 否则一次误判会连带 4 个页面。
   *   ④ 计数与状态存 chrome.storage.local、按滚动 24 小时算，重启浏览器不作废。
   *   ⑤ **AI 对话页不参与**：对话页每轮正文都变，有它自己的
   *      "同一会话前台累计 10 分钟判一次"；降频排在前面会把它几乎全部轮次复用掉，
   *      既绕开对话页限频，也绕开真正的内容判定。`siteReuseDecision` 与
   *      `maybeProposeToolSite` 两处都先挡掉 `isChatPage()`。
   * ================================================================== */
  const SITE_SAMPLE_KEY = 'siteSample';
  // 清零时刻（host → ts）：拦截后该站的累积数据全部作废，别的标签页写回的旧样本
  // 也要按它过滤，否则一清零就被别的标签页的旧副本复活。
  const SITE_RESET_KEY = 'siteSampleReset';
  let siteSample = {};
  let siteReset = {};
  // 本次要**从盘上抹掉**的域名（拦截清零）。合并写回时按它删，否则磁盘那份会原样留下。
  const siteSampleDrop = new Set();
  let siteSampleReady = false;

  function loadSiteSample(done) {
    try {
      storageGet({ [SITE_SAMPLE_KEY]: {}, [SITE_RESET_KEY]: {} }, (v) => {
        siteSample = (v && v[SITE_SAMPLE_KEY]) || {};
        siteReset = (v && v[SITE_RESET_KEY]) || {};
        siteSampleReady = true;
        if (done) done();
      });
    } catch {
      siteSampleReady = true;
      if (done) done();
    }
  }
  /**
   * 存采样状态。
   *
   * 多个标签页各持一份**内存副本**，整份覆盖会使后写的那份冲掉其他标签页刚记的次数
   *   （整棵树一起写，进程名、站点不同也一并被覆盖）。当前实现先读盘、按**时刻并集**
   *   合并再写回：`calls` / `blocks` 取并集（同一秒的重复自动去重），其余状态取
   *   "最后一次判定更晚"的那份。
   */
  function saveSiteSample() {
    try {
      chrome.storage.local.get({ [SITE_SAMPLE_KEY]: {} }, (v) => {
        const disk = (v && v[SITE_SAMPLE_KEY]) || {};
        const out = { ...disk };
        const union = (x, y) => [...new Set([...(x || []), ...(y || [])])].sort((m, n) => m - n);
        for (const host of Object.keys(siteSample)) {
          const cur = siteSample[host];
          const old = disk[host];
          if (!old) { out[host] = cur; continue; }
          const newer = (Number(cur && cur.last && cur.last.at) || 0)
                     >= (Number(old && old.last && old.last.at) || 0) ? cur : old;
          out[host] = { ...newer, calls: union(old.calls, cur.calls), blocks: union(old.blocks, cur.blocks) };
        }
        // 拦截清零的站：合并完再删（顺序不能反，否则下面会把它补回来）
        for (const host of siteSampleDrop) delete out[host];
        siteSampleDrop.clear();
        try { chrome.storage.local.set({ [SITE_SAMPLE_KEY]: out }); } catch { /* 忽略 */ }
        siteSample = out;      // 本页也同步成合并后的版本
      });
    } catch { /* 存不进去最多是多判几次 */ }
  }

  /** 当前域名的采样记录（顺手把 24 小时外、以及清零之前的计数扔掉）。 */
  function siteRec() {
    const h = location.hostname.replace(/^www\./, '');
    const now = Date.now();
    // 清零时刻也当作下界：别的标签页内存里的旧副本会写回盘，读的时候必须按它过滤。
    const resetAt = Number(siteReset[h]) || 0;
    const cut = Math.max(now - 86400000, resetAt);
    const r = siteSample[h] || (siteSample[h] = {
      calls: [], blocks: [], n: 0, on: false, onAt: 0, triedAt: 0, last: null,
    });
    r.calls = (r.calls || []).filter(t => t > cut);
    r.blocks = (r.blocks || []).filter(t => t > cut);
    if (Number(r.triedAt) <= cut) r.triedAt = 0;
    if (!r.last || !(Number(r.last.at) > cut)) r.last = null;
    // 降频状态只在**出现过拦截、被清零**之后才作废，不按 24 小时自然过期：
    //   降频持续到"用户确认 / 用户拒绝 / 判出拦截"三者之一。
    //   统计窗口滚动后只剩 1 条时**不解除降频**：否则会反复开关（冷静 24 小时 →
    //   统计清空 → 解除 → 又满阈值 → 再降频）。
    //   面板上的矛盾用文案解决（见 siteSampleLine），不改状态机。
    if (resetAt && !(Number(r.onAt) > resetAt)) { r.on = false; r.n = 0; }
    return r;
  }

  /**
   * 拦截 → 该站累积数据全部清零，视作首次打开。
   * 清零时刻另存一份（`siteReset`）：只删本页那份没用，别的标签页内存里还有旧副本，
   *   它下一次 saveSiteSample 就会把旧计数合并回去。
   */
  function resetSiteSample(h) {
    siteReset = { ...siteReset, [h]: Date.now() };
    delete siteSample[h];
    siteSampleDrop.add(h);
    try { chrome.storage.local.set({ [SITE_RESET_KEY]: siteReset }); } catch { /* 忽略 */ }
    saveSiteSample();
  }

  /**
   * 这一趟要不要**复用**上次结论（不抓正文、不调 AI）。
   * 返回 { n, verdict } 表示复用（n = 本组第几次）；返回 null 表示照常判。
   */
  function siteReuseDecision() {
    if (!siteSampleReady || settings.toolSiteSampling === false) return null;
    // **AI 对话页不参与同站降频**：同站降频的前提是"同一个工具站反复打开、内容相近"，
    //   对话页每轮正文都在变，有自己的"同一会话前台累计 10 分钟判一次"。
    //   降频排在前面会把该域名绝大多数轮次直接复用掉，绕开对话页限频与内容判定。
    if (isChatPage()) return null;
    // 整站工具站不参与同站降频：正常路径上 rulesBeforeContent
    // 已经免判返回，这里加一道防线，防止规则顺序调整后复用又生效。
    if (toolSiteWhole(location.hostname)) return null;
    const r = siteRec();
    if (!r.on) return null;
    // 用户在界面上按了「暂不加入」：立刻停止降频 ——
    // 他既然没确认，就说明不想让这个站少判；拒绝两次则永久停（不会再有候选）。
    // 24 小时之后若记录仍超标，会重新走一遍复核。
    const pr = (settings.toolSiteProposals || {})[location.hostname.replace(/^www\./, '')];
    if (pr && Number(pr.declined) >= 1) {
      const recent = Number(pr.declinedAt) > 0 && Date.now() - Number(pr.declinedAt) < 86400000;
      if (Number(pr.declined) >= 2 || recent) {
        r.on = false;
        saveSiteSample();
        return null;
      }
    }
    // ① 有强内容 ID（BV 号 / UUID / 长数字路径）→ 每页都是新内容，一律逐页判
    let strong = false;
    try { strong = !!idFromUrl().strong; } catch { /* 地址畸形就当没有 */ }
    if (strong) return null;
    // 首页 / 信息流不参与（那边走娱乐站的行为规则）
    if (isHomepageUrl()) return null;
    if (!r.last || !(r.last.at > 0)) return null;      // 还没有可复用的放行结论
    const every = Math.max(2, Number(settings.siteSampleEvery) || 5);
    if (r.n >= every - 1) { r.n = 0; saveSiteSample(); return null; }   // 第 every 次：调 AI
    r.n++;
    saveSiteSample();
    const t = new Date(r.last.at);
    const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
    return {
      n: r.n,
      verdict: {
        decision: 'allow',
        source: 'site-reuse',
        skipContent: true,
        // 原因码统一（P1-2，）：不再往 `why` 写 `same-site-reuse`，
        // 由下面 basisTrace 的 `reuse: 'throttle'` 统一表达
        // （basisWhy = `cache-site-revisit-throttle`）。读端仍兼容旧值。
        rule: '同站采样复用（本组第 ' + r.n + '/' + every + ' 次，沿用 ' + hh + ' 的结论）',
        reason: r.last.reason || '',
        d: Number.isFinite(r.last.d) ? r.last.d : null,
        c: Number.isFinite(r.last.c) ? r.last.c : null,
        // 面板显示"沿用 HH:mm 同站结论"用。
        reuseAt: Number(r.last.at) || 0,
        // 依据：这一轮轮到不判，沿用上次结论。
        bt: pageBt({ reuse: 'throttle' }),
      },
    };
  }

  /** 一次真实 AI 判定之后：记账、维护采样状态、必要时请服务端复核。 */
  function siteAfterJudge(verdict, ai) {
    if (!ai || ai.error || ai.cached || ai.siteCached) return;   // 只算真花钱的那一次
    if (typeof ai.distraction_score !== 'number') return;        // 站点性质那一档不是内容判定
    const h = location.hostname.replace(/^www\./, '');
    const r = siteRec();
    const now = Date.now();
    r.calls.push(now);
    if (verdict.decision === 'block') {
      // ② 判到拦截 → 这个站不能免判：候选作废，**累积数据全部清零**，视作首次打开
      //     不采用"退出采样、连续 2 次放行再回来"的做法：它会让出过拦截的站
      //     带着旧样本重新降频。
      dropProposalIfAny();
      resetSiteSample(h);
      return;
    }
    const d = Number(ai.distraction_score) || 0;
    const c = Number(ai.confidence) || 0;
    if (d < 0.3 && c >= 0.8) {
      r.last = { d, c, at: now, reason: String(ai.reason || '').slice(0, 80) };
    }
    saveSiteSample();
    maybeProposeToolSite(r);
  }

  /**
   * 触发条件全过 → **立刻降频**并请服务端复核一次（同一域名 24 小时只问一次）。
   *
   * 降频不等 AI 结论：统计一达标就开降频；
   *   复核通过 → 等用户确认后永久免判；驳回 → 继续降频，24 小时后再复核。
   * **降频开启不受复核的 24 小时冷却限制**：两者绑定会导致一次驳回后需等满一天
   *   才重新降频，面板会同时显示"达标"与"未降频"。冷却只控制是否再次调用模型，
   *   降频是本地统计的直接结果。
   */
  function maybeProposeToolSite(r) {
    if (!judgeModeOn()) return;
    // 对话页不参与工具站提名：对话页的内容每轮都变，判得多不等于
    //   "这是工具站"；它的采样节奏由对话页限频管。否则聊天站会被反复提名成工具站。
    if (isChatPage()) return;
    const trigger = Math.max(3, Number(settings.siteSampleTrigger) || 11);
    if (r.calls.length < trigger) return;
    if (r.blocks.length / r.calls.length > 0.10) return;
    const h = location.hostname.replace(/^www\./, '');
    if (siteIsFeedLike()) return;                                // 信息流型站点（娱乐/混合）不降频
    // 整站已免判 → 没什么可提的（这种页面根本不会走到这里）。
    // 只免判了部分前缀的**要继续提**：范围可能该扩大（b157 的合并提示），
    //   名单外的那些路径还在逐页判，正是要看的样本。
    if (toolSiteWhole(h)) return;
    const p0 = (settings.toolSiteProposals || {})[h];
    const declined = p0 ? Number(p0.declined) || 0 : 0;
    const declinedRecent = declined > 0 && Number(p0.declinedAt) > 0
      && Date.now() - Number(p0.declinedAt) < 86400000;
    // 用户按过「暂不加入」→ 尊重他的选择，不降频、也不再提名
    if (declined >= 2 || declinedRecent) return;
    const now = Date.now();
    const canAsk = !(r.triedAt && now - r.triedAt < 86400000);
    // ① 统计达标 → 立刻降频（每次判定都会走到这里，不再受冷却影响）
    if (!r.on) { r.on = true; r.onAt = now; r.n = 0; }
    // ② 复核请求受 24 小时冷却
    if (canAsk) r.triedAt = now;
    saveSiteSample();
    if (!canAsk) return;
    const every = Math.max(2, Number(settings.siteSampleEvery) || 5);
    try {
      chrome.runtime.sendMessage({ type: 'tool-site-propose', host: h, title: document.title }, (resp) => {
        void chrome.runtime.lastError;
        if (!resp || !resp.ok) {
          lastCacheNote = '本次：工具站复核未通过（' + ((resp && resp.why) || '后台没回话')
            + '），继续降频检查';
        } else {
          lastCacheNote = resp.merge
            ? '本次：复核通过（免判范围可扩大，待确认），已降频至每 ' + every + ' 次判 1 次'
            : '本次：复核通过（' + (resp.scope || '整站') + '），已降频至每 ' + every + ' 次判 1 次，待确认';
        }
        if (lastData) render(lastData);
      });
    } catch { /* 后台不在：下次再说 */ }
  }

  /**
   * 这个站出现拦截时，把候选作废，服务端那份一并删除。
   * 服务端那份要单独发请求删：对账时扩展推上去的 `toolSiteProposals` 会被服务端丢掉，
   *   只删本地那份的话，控制台上的红点还会挂着，用户点确认就把出过拦截的站永久免判了。
   */
  function dropProposalIfAny() {
    const h = location.hostname.replace(/^www\./, '');
    if (settings.toolSiteProposals && settings.toolSiteProposals[h]) {
      delete settings.toolSiteProposals[h];       // 本页先消失，服务端那份下面异步删
    }
    try {
      chrome.runtime.sendMessage({ type: 'tool-site-drop', host: h }, () => { void chrome.runtime.lastError; });
    } catch { /* 后台不在：服务端候选留到下一次拦截再删 */ }
  }

  /**
   * 这一页是不是「工具站免判」命中的？
   *
   * 名单在 `settings.toolSites`（「规则配置 › 站点名单」右栏）：域名 → { paths, ... }，
   * `paths` **空数组 = 整站**，非空 = 只免判这些路径前缀。
   *
   * 匹配顺序（和娱乐站名单一致）：
   *   ① **精确主机优先**，没有再看父域 —— `google.com` 与 `gemini.google.com` 是两个站：
   *      两条都在时子域用自己的那条，父域管其余子域。
   *   ② 前缀后必须是 `/` 或已到结尾 —— 否则 `/dictionary` 会误中 `/dictionaryfoo`。
   *   ③ `#/` 路由（单页应用）取 hash 后那一段一起比：地址栏路径不变、内容全在 hash 里。
   *
   * 判不准一律不命中（宁可多判一次），这张名单只做"免判"，不做拦截。
   */
  /**
   * 工具站名单命中：主机与名单键都走 `domain.js` 归一
   * （小写、去协议/路径/端口、去 `www.`），并按**最长后缀**取父域。
   * 主机与名单键须同时归一：只归一主机时，用户填写 `www.example.com` 的条目
   *   会静默不生效（精确键与后缀都对不上）。
   * @returns {{entry:object, matched:string}|null} matched 是归一后的命中域名
   */
  function toolEntryOf(host) {
    const h = FocusDomain.normHost(host);
    if (!h) return null;
    const map = settings.toolSites || {};
    let raw = '', best = '';
    for (const k of Object.keys(map)) {
      const d = FocusDomain.normHost(k);
      if (!d) continue;
      if (d === h) { raw = k; best = d; break; }            // 精确优先
      if (h.endsWith('.' + d) && d.length > best.length) { raw = k; best = d; }
    }
    return raw ? { entry: map[raw], matched: best } : null;
  }

  function toolSiteHit() {
    const found = toolEntryOf(location.hostname);
    if (!found) return null;
    const hit = found.entry;
    const matched = found.matched;
    const paths = Array.isArray(hit.paths) ? hit.paths : [];
    // 空前缀 / 写成 `/` 的一律当整站
    const list = paths.map(p => String(p || '').trim().replace(/\/+$/, '')).filter(p => p && p !== '/');
    if (!list.length) return { host: matched, scope: '整站' };

    const cands = [location.pathname || '/'];
    const hash = location.hash || '';
    if (hash.indexOf('#/') === 0) cands.push(hash.slice(1).split('?')[0]);

    for (const p of list) {
      for (const c of cands) {
        if (c === p || c.indexOf(p + '/') === 0) return { host: matched, scope: '路径 ' + p };
      }
    }
    return null;
  }

  /**
   * 这个主机是不是已经在工具站名单里、且**整站免判**（空前缀 / 只写了 `/`）。
   * b157：只免判了部分前缀的站还要继续观察（范围可能该扩大）。
   */
  function toolSiteWhole(host) {
    const found = toolEntryOf(host);
    if (!found) return false;
    const hit = found.entry;
    const list = (Array.isArray(hit.paths) ? hit.paths : [])
      .map(p => String(p || '').trim().replace(/\/+$/, '')).filter(p => p && p !== '/');
    return !list.length;
  }

  /** 后置规则：得先抓过内容。 */

  /**
   * 这一页有没有"申诉过、AI 采纳了"的结论？有就返回那一条，没有返回 null。
   *
   * 存在扩展设置里（`settings.pageVerdicts`），来源只有一个：用户在遮罩上申诉、
   * 服务端让 AI 裁决、采纳之后写进去（observers/browser/page-appeal.mjs）。
   *
   * 键是 **pageKey()**（当前地址去追踪参数后的哈希），**不是域名**。
   *   键为域名时，在小红书一篇笔记上申诉通过会让 `xiaohongshu.com` 整站
   *   （含所有子域）永久放行，且是 AI 按提示词判的、非用户本意。
   *   当前与「本次放行」使用同一个键：**申诉 = 这一页的长期放行**，有效期更长
   *   （七天，见下面的 until）。
   *
   * **没有 `until` 字段的条目一律不生效**：那是域名级旧记录，保留等于恢复上述缺陷。
   *
   * 它与 `siteKinds` 是两件不同的事，不可合并：
   *   siteKinds     —— "这个站属于哪一类"（AI 判的，影响首页/信息流怎么处理）
   *   pageVerdicts  —— "这一页七天内放行"（人申诉的，命中就到此为止）
   */
  function pageVerdictState() {
    const v = (settings.pageVerdicts || {})[pageKey()];
    if (!v || !v.allow) return null;
    if (!(v.until > 0) || Date.now() >= v.until) return null;
    return v;
  }

  /**
   * 首页/信息流上连续滑动多少秒算"无目的"。这是拍脑袋定的，但方向是对的：
   * 一直在滚、又没搜过任何东西，就是在消磨时间。嫌严就调大，嫌松就调小。
   */
  const FEED_SCROLL_LIMIT_S = 5;
  /** 滑够之后，隔多久可以再催一次判定。见 maybeNudgeJudgment 的说明。 */
  const FEED_NUDGE_GAP_MS = 10000;

  /**
   * 这一页是不是"在无目的地刷"？是就返回一句理由，不是返回 ''。
   *
   * 只在娱乐/信息流站点上生效。几条豁免，每一条都是为了让"人不在此处"不被误判：
   *   · 页面在后台（切走了）      → 人不在，别拦
   *   · 搜过东西                  → 有明确目的，交给搜索判断
   *   · 完全没动过（没滚没点没打字）→ 电脑开着人不在，别拦
   *
   * **"正在播东西就放过"这条豁免删掉了。** 它原来的理由是"那是有内容在看，
   * 交给内容判断"—— 可这一类页面（娱乐站首页/信息流）压根不走内容判断，
   * 那个理由指向的路不存在。而信息流首页上的自动播放视频是常态（微博、
   * B站首页都有），留着它等于把这条规则整个废掉：实测就是"在微博刷了十几秒
   * 一声不吭就放过去了"。真在看视频的人不会一直往下滑；而"人不在"那种情况
   * 由上面那条"完全没动过"兜着，不需要它。
   */
  /** 当前域名有没有可用的站点类别（没有就返回 false）。**不看首页/路径** —— 任何页面都算。 */
  function hasSiteKind() {
    const SK = globalThis.FocusSiteKind;
    if (!SK) return true;                 // 模块没加载 → 不阻塞判定
    try {
      const hit = SK.kindOf(location.hostname, settings, settings.siteTtlDays);
      return !!hit;
    } catch { return true; }
  }

  /**
   * 这个站在首页 / 信息流上该不该走**行为规则**。
   *
   * 娱乐站已经按类别直接拦了，所以这条规则实际归**混合站**；而混合站里也有两种：
   *   · 推荐流型（B站 / X / 抖音首页）：算法排序、翻不到头 → 算信息流，走行为规则；
   *   · 编选门户型（China Daily / 纽约时报首页）：一堆文章标题，滚着读新闻不是无目的刷 → 不算。
   * 区分靠站点判定多给的那个 `feed` 字段（AI 一次判出来，不用再猜）。
   * 老条目没有这个字段 → 当作"不是流"，宁可少拦。
   */
  function siteIsFeedLike() {
    const SK = globalThis.FocusSiteKind;
    if (!SK) return false;
    let hit = null;
    try { hit = SK.kindOf(location.hostname, settings, settings.siteTtlDays); } catch { return false; }
    const e = hit && hit.entry;
    if (!e) return false;
    if (e.kind === 'entertain') return true;
    return e.kind === 'mixed' && e.feed === true;
  }

  function feedMindless(b) {
    if (!siteIsFeedLike()) return '';
    if (!b.is_visible) return '';
    if (b.searched) return '';
    if (b.scroll_events === 0 && b.opened === 0 && !b.edited) return '';
    if (b.scroll_time >= FEED_SCROLL_LIMIT_S) {
      // 列表页不一律写「首页」：B站个人空间这类有主题的列表页也会走到这里，
      // 弹窗应写「本页」。
      return (isHomepageUrl() ? '首页' : '本页')
        + `连续滚动 ${b.scroll_time} 秒，未搜索、未点开，判定为无目的浏览`;
    }
    return '';
  }

  /**
   * 类别条目对**当前这一页**生不生效（按 scope 算）。
   *   site  —— 所有路径
   *   entry —— 只在首页 / 默认入口形态
   *   path  —— 只在前缀命中的页面
   */
  function siteKindInScope(e) {
    const SK = globalThis.FocusSiteKind;
    if (!SK || !e) return false;
    if (e.scope === 'site') return true;
    if (e.scope === 'path') return SK.pathHit(e.paths, pagePath());
    return isHomepageUrl();                 // entry（也是缺省值）
  }

  /** 这个条目的把握够不够走"直接拦 / 直接免"（用户自己标的永远够）。 */
  function siteKindConfident(e) {
    if (!e || e.by === 'user') return true;
    const conf = e.confidence == null ? 1 : Number(e.confidence);
    return conf >= (e.scope === 'site' ? 0.85 : 0.75);
  }

  /**
   * 站点类别命中"直接拦"时给一个结论，否则 null（第 3 步·之一）。
   *
   * 为什么要有它：站点已经被判成娱乐 / 消遣，却还要等"滚满 5 秒"才拦 —— 而玩游戏、
   * 看视频根本不会产生滚动，那条规则对它们**永远不会触发**（贪吃蛇就是这样漏过去的）。
   * 类别是整站级的事实，事实成立就直接拦，不必再走一遍内容或行为。
   *
   * 只有娱乐站走这条路。work / life 的免判见 `siteKindFreeEntry`；trade 按中性站处理。
   * 门槛：整站 0.85、入口 0.75 —— 判错一次是整站不可用，不能让模型的"我挺确定"单独担这个。
   */
  function siteKindBlockVerdict() {
    const SK = globalThis.FocusSiteKind;
    if (!SK) return null;
    let hit = null;
    try { hit = SK.kindOf(location.hostname, settings, settings.siteTtlDays); } catch { return null; }
    if (!hit || !hit.entry || hit.entry.kind !== 'entertain') return null;
    const e = hit.entry;
    if (!siteKindInScope(e) || !siteKindConfident(e)) return null;
    return {
      decision: 'block',
      rule: siteKindRuleText(e),
      bt: pageBt({ siteEntertain: true }),
    };
  }

  /**
   * 工具类站点（work / life）的**免判**。
   * 命中就返回 `{ e, follow }`，否则 null。
   *
   * `follow` = 要不要**照 AI 给的作用范围**免：
   *   · 用户自己标的（`by:'user'`）→ 是；
   *   · 把握 ≥ 0.8（"这个结论很少会被推翻"那一档）→ 是；
   *   · 把握不够 → 否，只免"首页 / 无正文"那一档（保守，见调用处）。
   *
   * 判错一次是**永久漏拦**，比误拦更难被发现（没人会申诉一个没被拦的页面），
   *   所以 0.8 以下不给整站。
   */
  function siteKindFreeEntry() {
    const SK = globalThis.FocusSiteKind;
    if (!SK) return null;
    let hit = null;
    try { hit = SK.kindOf(location.hostname, settings, settings.siteTtlDays); } catch { return null; }
    if (!hit || !hit.entry) return null;
    const e = hit.entry;
    // **trade（交易）不免判**，与 mixed 一样走内容判定。
    //   理由：交易站点的首页也可能是一屏商品推荐流（淘宝、京东那种），
    //   "交易 = 一定在办事"不成立。
    // 站点类别六类中没有 tool（见 site-kind.js 的 KINDS），工具类站点走 `toolSites`
    //   名单（rulesBeforeContent 的工具站免判）。
    //   这里只放行 work / life；tool 若出现在数据里，按"不认定"处理、走内容判定。
    if (e.kind !== 'work' && e.kind !== 'life') return null;
    if (!siteKindInScope(e)) return null;
    const conf = e.confidence == null ? 1 : Number(e.confidence);
    return { e, follow: e.by === 'user' || conf >= 0.8 };
  }

  /** 站点类别的一句话结论（遮罩、面板、流水都用它，别各写一份）。 */
  function siteKindRuleText(e, tail) {
    const SK = globalThis.FocusSiteKind;
    const label = SK ? SK.labelOf(e.kind) : e.kind;
    const scopeTxt = e.scope === 'site' ? '整站' : e.scope === 'path' ? '指定路径' : '默认入口';
    const conf = e.confidence == null ? 1 : Number(e.confidence);
    const byTxt = e.by === 'user' ? '用户设定' : '把握 ' + Math.round(conf * 100) + '%';
    return '站点类别：' + label + '（' + scopeTxt + ' · ' + byTxt + '）'
      + (tail ? ' · ' + tail : '')
      + (e.reason ? '：' + e.reason : '');
  }

  /**
   * 判定当时的**站点类别快照**（P1-6，：改分类不得影响历史）。
   *
   * 口径：
   *   · 工具站名单先算一种类别 `tool`（与服务端 `siteKindOf()` 的优先级一致）；
   *   · 其余查六类，用判定同一个 `kindOf()`（带 `siteTtlDays` 过期判断）；
   *   · 查不到就写空串 —— **不回退、不猜**。旧行没有这个字段 = 不知道。
   *
   * 服务端只照收 `siteKind`，不做补算；补算等于把
   *   「服务端此刻看到的分类」当成「判定时的分类」，正是这次要修的东西。
   */
  function siteKindSnapshot() {
    const raw = String(location.hostname || '').toLowerCase();
    if (!raw) return '';
    const h = raw.replace(/^www\./, '');
    const tools = settings.toolSites || {};
    if (tools[raw] || tools[h]) return 'tool';
    const SK = globalThis.FocusSiteKind;
    if (!SK) return '';
    try {
      const hit = SK.kindOf(raw, settings, settings.siteTtlDays);
      const kind = hit && hit.entry && hit.entry.kind;
      return kind ? String(kind).slice(0, 16) : '';
    } catch { return ''; }
  }

  /**
   * 把一次站点类别结果记进**内存里的**名单（写存储是后台的事，见 saveSiteKind）。
   * 返回规整过的结果（拿不到就 null）。
   */
  function applySiteKind(ai) {
    const k = ai && ai.siteKind;
    if (!k || !k.kind) return null;
    const h = location.hostname.replace(/^www\./, '');
    const at = Date.now();
    settings.siteKinds = {
      ...(settings.siteKinds || {}),
      [h]: { kind: k.kind, scope: k.scope, confidence: k.confidence, feed: k.feed === true, by: 'ai', at, reason: ai.reason || '' },
    };
    return k;
  }

  /**
   * 保证这个域名有一个有效的站点类别（第 3 步·之三）。
   * 有就直接回；没有就**当场问一次**（一个域名一辈子一次）。
   *
   * `done(got)`：`got` 为真表示"刚刚判出来的"，调用方要**重跑一遍**规则 ——
   *   类别的答案**不是这一页的结论**（内容页不能被站点答案直接放行，它只是决定走哪条路）。
   * 只在内存里更新名单；落盘由后台做（见 `saveSiteKind`），两边都写会互相覆盖。
   */
  let siteKindAsking = false;
  let siteKindTried = '';      // 这次打开里已经问过类别的域名
  // 站点类别失败后的重试：同一域名 10 分钟内只问一次，超过后可再试。
  //   若"问失败也不重问"，一次临时失败（AI 超时、限频）会使该页面永远没有站点性质。
  let siteKindTriedAt = 0;
  function ensureSiteKind(done) {
    const SK = globalThis.FocusSiteKind;
    if (!SK) { done(false); return; }
    let hit = null;
    try { hit = SK.kindOf(location.hostname, settings, settings.siteTtlDays); } catch { hit = null; }
    if (hit) { done(false); return; }
    if (siteKindAsking) { done(false); return; }
    siteKindAsking = true;
    // 10 秒上限：这个请求只读域名和标题，正常远低于 2 秒。
    // MV3 后台被挂起时回调可能一直不来；没有这个定时器，`siteKindAsking` 会永远为真，
    // 后续每一趟 run() 都在 `if (siteKindAsking) return;` 处直接返回，面板永久停在「抓取中」。
    let settled = false;
    let timer = null;
    const finish = (got) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      siteKindAsking = false;
      done(got);
    };
    timer = setTimeout(() => {
      finish(false);
    }, SITE_KIND_TIMEOUT);
    // 最小请求：站点判定只读域名和标题（见 background.js 的 classifySite）。
    const payload = { mode: 'site', content: { site: location.hostname, title: document.title || '' } };
    try {
      chrome.runtime.sendMessage({ type: 'classify', payload }, (resp) => {
        void chrome.runtime.lastError;
        if (!resp || resp.error || !resp.siteKind) {
          finish(false);
          return;
        }
        finish(!!applySiteKind(resp));
      });
    } catch { finish(false); }
  }

  /**
   * 这一页会不会走"纯看行为"那条规则（娱乐站 + 没有主题的首页/信息流）。
   *
   * 判据和 rulesAfterContent 的 6b 保持一致 —— 这里只是为了提前知道
   * "判这一页要不要花钱"，具体判什么还是那边说了算。用最近一次的抓取结果
   * 看形态（lastData）：滚动期间页面的形态和标题不会变，够用了。
   */
  function behaviorOnlyPage() {
    if (!siteIsFeedLike()) return false;
    if (isHomepageUrl()) return true;
    if (!lastData || !lastData.form || !lastData.fields) return false;
    if (lastData.form.form === '列表页' && isGenericPageTitle(lastData.fields.title.value)) return true;
    // **没有正文的非首页也算**：花瓣网这类"娱乐站 + 图片瀑布流首页"会被页型判成
    //   "内容页"，行为规则从不生效。判据只看"有没有可取正文"，与页型无关。
    const bodyLen = String((lastData.fields.mainText && lastData.fields.mainText.value) || '').length;
    return bodyLen === 0;
  }

  /**
   * 滚动满 5 秒了 → 立刻判一次，别排队。
   *
   * **为什么不能只调 scheduleCollect**：那个是去抖 + 退避的（抓取间隔从 3 秒
   * 一路涨到 30 秒）。信息流首页的内容指纹就是地址栏 —— 你滚多久它都不变，
   * 于是"内容没变"每次成立，退避一次比一次长。结果就是：你明明已经连滑了 5 秒，
   * 判定却被排到几十秒之后才跑，表现成"我都刷了一分钟才拦我"。
   *
   * **但"立刻"只能用在不用问 AI 就能定的页面上**（见 behaviorOnlyPage）：
   * 娱乐站首页走的是纯行为规则，不花钱，随时判都行。内容页不能这么干 ——
   * 那是真要调 AI 的，5 秒催一次太贵。
   *
   * 传 false 不传 true：force 是"用户主动点的"那个意思（重新抓取 / 本次放行 /
   * 切专注开关），会强制重画面板；这里是页面自己在滚，算自动触发，
   * 跟其它重抓走同一条路就行 —— 何况重画会把面板的滚动位置打回顶部，
   * 用户正盯着面板看的时候被打断很烦。
   */
  function nudgeJudgment() {
    if (behaviorOnlyPage()) {
      // halted 时不用再判（已经拦着了）；临时放行期间用户说了别烦他。
      if (!halted && !tempPassActive()) run(false);
      return;
    }
    scheduleCollect('scroll');
  }

  /**
   * 滚动计时到 5 秒了没有？到了就催一次判定（**每 FEED_NUDGE_GAP_MS 可以再催**，见下）。
   *
   * **为什么不能只在滚动事件里查**：这个计时是"从第一次滚动那一刻起一直走"的，
   * 用户完全可能滚一下就停手不滚了 —— 那一秒没有新的滚动事件，
   * 光等事件就永远等不到 5 秒。所以滚动事件里查一次（准），
   * 每秒那个循环里再查一次（兜住停手的情况），两边都走这个函数，
   * 由 `lastNudgeAt` 节流。
   */
  function maybeNudgeJudgment(now) {
    const t = now || Date.now();
    if (scrollSeconds(t) < FEED_SCROLL_LIMIT_S) return;
    // 这里是**节流**，不是"一页只催一次"。
    //   若改为"催过一次就不再催"：站点尚未判定时，第一次催出的结论是"先问 AI 它算不算
    //   娱乐站"，那一趟不拦也不放。该标记一旦置位，且页面结构未变（不触发重抓），
    //   页面不会再重判，表现为滚动足够时长后仍不拦截。
    //   节流实现：结论未落定时每隔 FEED_NUDGE_GAP_MS 再催一次，直到判出结果。
    if (t - behavior.lastNudgeAt < FEED_NUDGE_GAP_MS) return;
    behavior.lastNudgeAt = t;
    nudgeJudgment();
  }

  /**
   * 这一页是不是"主要在看图"？
   *
   * 起因：点开一张照片往往会打开一个新链接，每个图集页都送一次 AI —— 既贵、也判不出什么。
   * 判据两条都要满足，宁可漏判成"不是图片页"：
   *   · 页面可见文字 ≤ 300 字 —— 有实质正文的一律不算
   *   · 视口里有一张图占了 40% 以上的面积
   * 只用 `getBoundingClientRect`，不读图片内容、不等加载完成。
   */
  function isImageOnlyPage() {
    const textLen = document.body ? (document.body.innerText || '').length : 0;
    if (textLen > 300) return false;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const area = vw * vh;
    let best = 0;
    for (const img of document.querySelectorAll('img')) {
      const r = img.getBoundingClientRect();
      if (r.width < 200 || r.height < 200) continue;
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      const w = Math.min(r.right, vw) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (w <= 0 || h <= 0) continue;
      best = Math.max(best, (w * h) / area);
    }
    return best >= 0.4;
  }

  function rulesAfterContent(ctx) {
    // 4. 没有可用内容 → 放行
    if (!hasUsableContent(ctx)) {
      return { decision: 'allow', rule: '没有可用内容', why: 'no-content',
               bt: pageBt({ noContent: true }) };
    }

    // 4.4 站点类别先行（第 3 步·之一）：娱乐站按类别直接拦。
    //     放在"没有可用内容"之后：连标题都没有的页面
    //     不判好歹，先放过去；只要这一页说得清自己是什么，类别成立就拦。
    //     这里**不调 AI**：类别已判好并存入名单；名单里没有的站，
    //       仍然走下面原路（6b 会问一次，但那一条是后面几步要拆的）。
    const kindBlock = siteKindBlockVerdict();
    if (kindBlock) return kindBlock;

    // 4.45 站点类别免判（第 3 步·之二）：办公 / 学习、生活 / 政务 / 金融类站点上
    //      **取不到正文**的页面也不判 —— 正文都没有，AI 只能拿标题猜，问了也是白花钱。
    //      首页那一屏已经在前置规则里免掉了；这里管的是剩下的那些（工具页、仪表盘、设置页）。
    //      内容页仍然逐页判：这条路只免"没正文"的那一类。
    {
      const free = siteKindFreeEntry();
      if (free) {
        const bodyLen = String((ctx.fields.mainText && ctx.fields.mainText.value) || '').length
                      + String((ctx.fields.description && ctx.fields.description.value) || '').length;
        if (bodyLen < 50) {
          return { decision: 'allow', rule: siteKindRuleText(free.e, '无正文，不判'),
                   siteFree: { kind: free.e.kind, scope: free.e.scope, noBody: true },
                   bt: pageBt({ siteFreeNoBody: true, siteFreeKind: free.e.kind }) };
        }
      }
    }

    // 4.5 主要在看图 → 放行，不送 AI
    if (isImageOnlyPage()) {
      return { decision: 'allow', rule: '以图片为主，不判', bt: pageBt({ imageOnly: true }) };
    }

    // 5. 是单条内容 → 判这条内容
    //
    //    **但首页地址永远不是"一条内容"。** 形态检测偶尔会把带大 banner、
    //    大图的首页判成内容页（B站首页就中过），那样这一条会抢在 6b 前面
    //    把人送进 AI —— 而首页恰恰是 AI 最判不准的一类：标题是网站自我介绍、
    //    标签是整站标签。结果就是"我啥也没干，坐在首页上被 AI 判了个娱乐消遣，
    //    还花了一次钱"。首页该走 6b（只看行为）或者 6c（别的站放行）。
    //
    //    **有搜索词的页面也不是"一条内容"。** 搜索结果页常常"页面上挂着一条
    //    正在播的视频"（B站搜索结果页鼠标一悬停就自动播），形态检测就把它算成
    //    内容页 —— 于是抢在 6a 前面，用"判这条内容"的角度送进 AI。
    //    可它抓到的全是噪声：标题就是那串搜索词、标签是站点的整站标签、
    //    简介是站点自己的官方介绍。模型只能瞎猜。
    //    （实测：搜一个鸡汤词的 B站搜索页，AI 回"标题像鸡汤/职场感悟，
    //      内容缺失难判，偏中性" 55 分放行 —— 用户明明在标准里勾了"心灵鸡汤"该拦。）
    //    用户搜什么，是他意图最直接的表达，该走 6a。
    const kw = (ctx.intent.keyword || '').trim();
    if (ctx.form.form === '内容页' && !isHomepageUrl() && !kw) {
      return { decision: 'ai', mode: 'content', rule: '' };
    }

    // 6. 不是单条内容（列表页 / 不确定）。
    //    这里的关键不是"它是不是列表页"，而是"这个页面上有没有具体主题"。

    // 6a. 有搜索词 —— 搜索词是用户自己打的字，是他意图最直接的表达
    if (kw) return { decision: 'ai', mode: 'search', rule: `这次是搜索「${kw}」` };

    // 6a-2. 地址里有强内容 ID、而且已经取到成篇正文 → 按**一条内容**判。
    //   起因：Gemini 的对话地址是 /app/<32 位 ID>，页型判成"不确定"、标题里带着站名
    //   （Google Gemini）→ 一路落到"没有具体主题，暂不判断"，正文取到了却从不问 AI。
    //   排除列表页：个人主页（B站 /13030183）这类也是强 ID，但它们是卡片墙。
    {
      let strong = false;
      try { strong = !!idFromUrl().strong; } catch { /* 地址畸形就当没有 */ }
      const bodyLen = String(ctx.fields.mainText.value || '').length;
      if (strong && bodyLen >= 200 && ctx.form.form !== '列表页') {
        return { decision: 'ai', mode: 'content', rule: '' };
      }
    }

    // 6b. 娱乐 / 信息流站点的"没有主题的首页和列表页" —— 不看内容，看行为。
    //
    //     这里是"漫无目的地刷"的主战场，也是内容判断最使不上劲的地方：
    //     首页标题是网站自我介绍，标签是整站标签（B站首页能列出六十几个二次元词），
    //     喂给 AI 只能靠猜。所以这一类不看内容，只问一个问题：
    //     你是不是一直在往下滑、又没搜过任何东西。
    //
    //     注意：有主题的列表页（活动页、频道页）不走这里，它们照旧交给 AI 判主题 ——
    //     这一条只针对"没有主题的信息流"。
    // "有实质正文的"不算"没有主题的信息流"。
    // 网易云这类站点主框架是个壳、内容在同域 iframe 里，标题到现在仍是站点名，
    // 但它显然是有具体内容的页面（抓到的正文里是歌名、歌手、歌词）——
    // 按"首页信息流"处理会走进"只看行为"那条路，而它的行为恰恰收不到。
    // 真正无主题的信息流首页没有长正文，所以这一条挡不住它们。
    const hasBody = String(ctx.fields.mainText.value || '').length >= 200;
    const noTopicFeed =
      isHomepageUrl() ||
      (ctx.form.form === '列表页' && isGenericPageTitle(ctx.fields.title.value) && !hasBody) ||
      // 娱乐站 + 取不到正文的页面也算"无主题信息流"：花瓣网被判成娱乐站、首页是图片
      //   瀑布流，但页型是"内容页"；若不纳入这一条，滚动 23 秒也不会触发行为规则。
      // 判据为"信息流型站点"（娱乐 + 混合），见 siteIsFeedLike。
      // **收紧**：仅凭"信息流型站点 + 没正文"会把**有主题的列表页**也算成无主题 ——
      //   个人主页、投稿列表、频道页都有明确的主题（这个 UP 主 / 这类内容），
      //   应按主题判，不按"是否在无目的地刷"判。
      //   要求页面**自己没主题**：首页地址，或标题为「首页 / 推荐 / 热门」这类通用词。
      //   花瓣网首页（huaban.com/）走的是 isHomepageUrl，仍覆盖。
      // 个人主页这类仍可能被判成娱乐（走 6d 送 AI），但理由会是内容，不再是"首页连续滚动"。
      (siteIsFeedLike() && !hasBody
       && (isHomepageUrl() || isGenericPageTitle(ctx.fields.title.value)));
    if (noTopicFeed) {
      // 行为规则归**混合站**（娱乐站按类别直接拦截）。
      if (siteIsFeedLike()) {
        const why = feedMindless(behaviorSnapshot());
        if (why) {
          return { decision: 'block', rule: why, why: 'feed-mindless',
                   bt: pageBt({ feedMindless: true }) };
        }
        return { decision: 'allow',
                 rule: (isHomepageUrl() ? '首页 / 信息流' : '信息流页') + '，未出现无目的浏览迹象',
                 bt: pageBt({ noTopic: true }) };
      }
      // 不是信息流型站点（work / life / trade / unknown）→ 没有主题，放行。
      // 这一步同时补回 6c 删掉之后暴露的问题：**首页不能被当成"有主题的页面"送去
      //   内容判定** —— X 的标题是「Home / X」、B站首页标题是站名，6d 认不出来，
      //   于是首页被当成 topic 页判了一次（用户当天被这么拦了两次）。
      return {
        decision: 'allow',
        rule: isHomepageUrl() ? '首页 / 信息流，无具体主题，暂不判定' : '没有具体主题，暂不判断',
        // 结构化原因：Day 那边按它认类型，不再靠这句中文
        why: 'no-topic',
        bt: pageBt({ noTopic: true }),
      };
    }

    // 6d. 有具体主题的列表页（活动页、频道页）
    const title = ctx.fields.title.value;
    if (!isGenericPageTitle(title)) {
      return { decision: 'ai', mode: 'topic', rule: `页面主题「${title}」` };
    }

    // 7. 既不是首页、又没有主题 —— 没什么可判的
    // 首页走到这里时把"首页 / 信息流"写回结论里：6c 删掉之后，这一条成了首页的
    //   唯一出口，不带上这句话面板上就看不出"这是首页兜底"。
    return {
      decision: 'allow',
      rule: (isHomepageUrl() ? '首页 / 信息流，' : '') + '没有具体主题，暂不判断',
      bt: pageBt({ noTopic: true }),
    };
  }

  /**
   * 把这一页交给后台去问 AI。
   * 内容脚本发不出跨域请求 —— 网页里的代码受网页的安全规则管，
   * 所以必须转一手，由后台代发。
   */
  // 字段名发给 AI 时换成英文 —— 短、无歧义，也方便以后换模型。
  const AI_FIELD_NAMES = {
    title: 'title',
    creator: 'author',
    category: 'category',
    tags: 'tags',
    duration: 'duration',
    description: 'description',
    mainText: 'main_text',
    publishedAt: 'published_at',
    creatorBio: 'author_bio',
    identifier: 'identifier',
  };

  /**
   * 这段文字是不是**站点级的样板**（跟当前这一页无关）。
   *
   * B站**搜索页**的 `<meta name="keywords">` 填的是
   *   **全站关键词** ——
   *   「AMV / MAD / MTV / ANIME / 动漫 / 动漫音乐 / 游戏 / 游戏解说 / ACG /
   *     galgame / 动画 / 番组 / 新番 / 初音 / 洛天依 / vocaloid」，
   *   和用户搜什么、在看什么**毫无关系**；`description` 同样是全站默认那句
   *   「bilibili是国内知名的视频弹幕网站…」。任何 B站页面都是这两串。
   *   它们进入提示词后，AI 会把一次「搜怎么学英语」判成
   *   「标签含动漫音乐等娱乐内容、偏离学习目标」并拦截。
   *
   * 屏幕上**真的**有那些内容时不该滤（那是真信号），所以判据不是"含娱乐词"，
   *   而是「**用户在页面上根本看不到它**」—— 站点样板是写给爬虫看的，贴在 meta 里，
   *   正文里一个字都没有。这条判据对哪个站都成立，不是 B站专用的黑名单。
   */
  let _bodyText = null;
  function bodyText() {
    // 用 textContent 而不是 innerText：后者会触发一次布局，长页面上很贵，
    // 而这里只是拿去 indexOf 找一小段文字，不需要"渲染后的样子"。
    if (_bodyText === null) {
      try { _bodyText = (document.body && document.body.textContent) || ''; }
      catch { _bodyText = ''; }
    }
    return _bodyText;
  }
  function isSiteWide(key, value, mode) {
    if (key !== 'tags' && key !== 'description') return false;
    // 搜索页 / 列表页本来就不是"一条内容"，它那两个字段基本都是站点样板
    if (mode === 'search') return true;
    const probe = String(value).slice(0, 24).replace(/\s+/g, ' ').trim();
    if (!probe) return true;
    return bodyText().indexOf(probe) < 0;   // 正文里找得到 → 用户看得到 → 留着
  }

  function askAI(data, opts) {
    aiAskCount++; // 调试用（见 diagText）
    const noCache = !!(opts && opts.noCache);
    const mode = data.verdict.mode || 'content';
    // 拼成结构化的 JSON，而不是一段中文文本。
    // 好处是字段边界清晰；另外"没取到"和"取到了但是空"能分开表达 ——
    // 后者是空字符串，前者进 missing 列表，模型据此知道哪些是真的缺。
    //
    // page_type 是页面**形态**（一条内容还是一列内容），page_mode 是这次该从
    // 哪个**角度**判（单条内容 / 搜索 / 有主题的页面 / 首页信息流）。
    // 两个都要给：前者说"页面上有什么"，后者说"该看什么"。
    const content = {
      page_type: data.form.form,
      page_mode: mode,
      site: location.hostname,
    };
    const missing = [];
    for (const def of SCHEMA) {
      const f = (data.fields && data.fields[def.key]) || { value: '' };
      // 字段值是从多个来源汇总来的，类型不保证是字符串（时长曾是数字，标签是数组，
      // 页面数据对象还可能给出别的标量）。统一用 txt 过一遍 —— 它管 null / 数组 /
      // 任意标量 —— 否则在非字符串上调 .trim() 会抛错，整个抓取流程一起失败。
      const v = txt(f.value).trim();
      const key = AI_FIELD_NAMES[def.key] || def.key;
      // 站点样板**不进提示词**，当它"没取到"（见 isSiteWide 那段说明）。
      //   算进 missing 而不是静默丢掉：模型据此知道这个字段是真的没有，
      //   而不是"这页刚好没写"。
      if (v && isSiteWide(key, v, mode)) { missing.push(key); continue; }
      if (v) content[key] = v;
      else missing.push(key);
    }
    if (data.durationSec) {
      content.duration = fmtDuration(data.durationSec);
      content.duration_seconds = data.durationSec; // 原始秒数也给它，比"7分2秒"好判
    }

    // 以下字段已移除，不再加入：
    //   · focus.mode: 'task' —— 恒为 'task'，而提示词里**从来没解释过它**，
    //     模型只能自己猜；属于"送了但没人读"的占位；
    //   · intent.page_form —— 和 content.page_type 是**同一个 data.form.form**，
    //     同一个事实送了两遍，而提示词只解释了 content.page_type 那一个。
    //   输入里的噪音字段会稀释模型的注意力，还白占 token。
    const payload = {
      fingerprint: data.fingerprint.fp,
      // 用户主动重抓：后台跳过 10 秒复用与会话结果缓存，真正调用一次模型。
      // 这个字段不进提示词、也不进缓存键。
      ...(noCache ? { noCache: true } : {}),
      mode,
      focus: { goal: settings.focusGoal || '', userContext: settings.userContext || '' },
      content: { ...content, missing },
      intent: {
        purposeful: data.intent.purposeful,
        keyword: data.intent.keyword || '',
      },
      behavior: behaviorSnapshot(),
      // **不参与判定**：`buildUserMessage` 只读 focus / content / intent / behavior，
      //   所以加这一项**不改提示词、也不动缓存键**。它跟着请求走一趟，只是为了后台
      //   把"这一次判的是哪一页"写进 AI 总账（`shared/ai-calls/`）——
      //   没有它，判定详情那本账里**量最大的一档**（page）全是无主的记录。
      page: { host: location.hostname, url: location.href, title: document.title },
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ error: '后台等太久没回应' }), ASK_AI_TIMEOUT);
      try {
        chrome.runtime.sendMessage({ type: 'classify', payload }, (resp) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError) {
            resolve({ error: '后台没响应：' + chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { error: '后台返回了空结果' });
        });
      } catch (err) {
        clearTimeout(timer);
        resolve({ error: String(err) });
      }
    });
  }

  /**
   * 把 AI 的结果变成一条判定。两条路，先看有没有命中标准：
   *
   * ① 命中了用户确认过的标准（hit = block / allow）→ 直接照办，不看分数、不过门槛。
   *    标准是他自己认下来的，误拦的风险也该由他担。
   * ② 没命中（hit = none，或者他还没对过标准）→ 通用判定，靠两个数 + 两道门槛：
   *      distraction_score  这个内容有多分心
   *      confidence         它对这个分准不准
   *    两道门槛任一不过就放行 —— "分很高但模型自己在猜"正是最该放行的时候。
   *    两个门槛由服务下发（隐藏层参数 `distractionFloor` / `confidenceFloor`）。
   */
  function aiVerdict(ai, key) {
    if (!ai || ai.error) {
      return {
        decision: 'allow',
        rule: 'AI 未返回结果，放行（' + ((ai && ai.error) || '未知原因') + '）',
        source: 'ai',
        why: 'model-error',
        key,
        bt: pageBt({ aiFailed: true }),
      };
    }

    // 站点性质判断：结果不是分心分，而是"这个站属于哪一类"（六类，见 site-kind.js）。
    // 它只补上"这个站是什么"；该拦该放仍走 6b 的规则。
    // 返回值为 `siteKind: { kind, scope, confidence }`。
    // 站点判定已前移到流程最前面（见 run() 的 ensureSiteKind），此处只会遇到内容判定
    //   结果；站点名单只由 applySiteKind 一处写入。

    const score = Math.max(0, Math.min(1, Number(ai.distraction_score) || 0));
    const conf = Math.max(0, Math.min(1, Number(ai.confidence) || 0));
    const pct = Math.round(score * 100);
    const cpct = Math.round(conf * 100);
    const why = ai.reason ? '：' + ai.reason : '';
    const tail = `（分心 ${pct}% · 把握 ${cpct}%${ai.cached ? ' · 会话防抖命中' : ''}）`;

    // 通用判定：分数 + 两道门槛。
    // 后台不输出 hit / hit_item，「拦截标准」清单也不进提示词；
    //   不保留"命中标准"捷径分支，避免该字段被重新加入后静默生效。
    // `fallback-low-conf` **仅表示「把握 < 门槛」**（c < confidenceFloor）。
    // 把握够、只是分心分没到门槛的，是模型已经给出的“不分心”结论 —— 按内容判定记
    // （`ai-page-content`），不再落进“把握不足”。
    if (conf < settings.confidenceFloor) {
      return {
        decision: 'allow',
        rule: `AI 判定分心倾向（${pct}%），判定把握 ${cpct}% 低于门槛，放行${why}`,
        source: 'ai',
        why: 'low-conf',
        key,
        bt: pageBt({ lowConf: true, aiCached: ai.cached }),
      };
    }
    if (score < settings.distractionFloor) {
      return { decision: 'allow', rule: `AI 判定：放行${tail}${why}`, source: 'ai', key,
               bt: pageBt({ aiCall: true, aiCached: ai.cached }) };
    }
    return { decision: 'block', rule: `AI 判定：拦截${tail}${why}`, source: 'ai', key,
             bt: pageBt({ aiCall: true, aiCached: ai.cached }) };
  }

  // AI 没给出结果时的快速重试。有次数上限 —— 接口要是一直挂着，
  // 不能就一直重试下去，那只会白烧资源。
  const MAX_AI_RETRIES = 3;
  let aiRetryCount = 0;

  function retryAfterAiFailure() {
    if (halted) return;
    if (aiRetryCount >= MAX_AI_RETRIES) return;
    aiRetryCount++;
    // 清除退避间隔：避免连续多次无变化累积出的长间隔压制本次重试
    sameFingerprintCount = 0;
    gapMs = BASE_GAP_MS;
    setTimeout(() => scheduleCollect('navigate'), 3000);
  }

  /**
   * 强制遮罩：暂停 + 遮挡。
   * 只盖一层是不够的 —— 视频不暂停，声音还在耳机里，
   * 用户照样在"消费"内容，只是看不见画面而已。
   */
  function pauseAllMedia() {
    const list = [];
    for (const el of collectMedia('video, audio')) {
      if (!el.paused && !el.ended) {
        try {
          el.pause();
          list.push(el);
        } catch {
          /* 有些媒体元素不让控制，跳过 */
        }
      }
    }
    return list;
  }

  function resumeMedia(list) {
    for (const el of list) {
      try {
        el.play();
      } catch {
        /* 浏览器可能拦自动播放，用户自己点一下就行 */
      }
    }
  }

  /**
   * 暂停当前正在播的媒体，并记进 pausedMedia（用户点放行时一起恢复）。
   *
   * 记的时候是**合并**不是覆盖：连着拦两次（比如遮罩被页面冲掉后补画）时，
   * 第一次暂停的那些如果被覆盖掉，用户点放行就只有最后一批会恢复播放。
   * 先剔掉已经不在页面上的元素，免得数组随着单页应用换播放器一直涨。
   */
  function pauseAndRemember() {
    pausedMedia = pausedMedia.filter((m) => m.isConnected);
    for (const m of pauseAllMedia()) {
      if (!pausedMedia.includes(m)) pausedMedia.push(m);
    }
  }

  /**
   * 拦截期间的声音看门狗。
   *
   * 只在盖遮罩那一刻暂停一次是不够的，会漏两种情况：
   *   1. 判定要一两秒，这期间才开始播的 —— 页面加载慢的播放器自动播放，
   *      盖遮罩时它还没开始，等它开始了声音就出来了；
   *   2. 站点自己又把播放恢复了的 —— 播放器发现被暂停，会重试 play()。
   * 两种都是"画面被挡住了，声音还在耳机里"。
   *
   * 所以来两道：play 事件听到就按掉（当场），再加每秒一次的兜底（漏网的）。
   */
  const GUARD_PAUSE_GAP_MS = 250; // 与页面自身的重试竞争时限制频率，避免 CPU 占用过高
  let lastGuardPauseAt = 0;

  function guardMedia() {
    if (!halted) return;
    if (Date.now() - lastGuardPauseAt < GUARD_PAUSE_GAP_MS) return;
    lastGuardPauseAt = Date.now();
    pauseAndRemember();
  }

  // play / playing 都不冒泡，但挂捕获阶段照样收得到。
  // playing 才是"真的开始出声了"，play 只是"被要求播放" —— 两个都听，少漏一个。
  for (const ev of ['play', 'playing']) {
    document.addEventListener(ev, guardMedia, true);
  }

  /* --------------------------------------------------------------
   * 遮罩
   *
   * 只建一次，之后只换文字。
   * 每次拦截都重建 DOM 时，页面结构一动就会触发重抓，重抓又重建，视觉上持续闪烁。
   * -------------------------------------------------------------- */

  /* ==================================================================
   * 放行
   *
   * 误判是躲不掉的，所以必须留出口 —— 但出口不能是"关掉插件"。
   * 四个按钮，按用途分：
   *   本次放行          只放这一条内容，地址一变、或者切走再回来就重新判。
   *                      AI 判错了、临时看一眼，用它。
   *   放行 3/5/10 分钟 整个网站放一段时间。需要连着用一会儿（比如在网易云里挑歌）。
   *
   * **每种每天只能用一次。** 为什么要限额：这个口子太容易变成习惯 ——
   * 拦一次放一次，插件就白装了。限额逼你想一下"我是真需要，还是只是手快"。
   * 过了午夜重新给四次，不用定时器，每次读的时候对一下日期就行。
   * ================================================================== */

  const PASS_QUOTA_KEY = 'passQuota';   // 存储键**不要改**：改了会读不出老数据
  const TEMP_PASS_KEY = 'tempPass';     // 老格式（只存一个域名），loadPassState 里迁移

  // 四种出口、配额算法、午夜重置、合并规则全在 pass-rules.js ——
  // 那是**浏览器插件和桌面端共用**的同一份源码（桌面端 import 它）。
  // 这个文件只管网页这边的两件事：存哪里、以及"临时放行按域名算"。
  const R = globalThis.FocusPassRules;
  if (!R || !R.PASS_KINDS) {
    // 这里必须炸得响：manifest 的加载顺序错了的话，四个出口会全部失效，
    // 而"按钮点不动"这种表现极难查到根因。
    throw new Error('[Focus] pass-rules.js 没加载 —— manifest 里它必须排在 content.js 前面');
  }
  const PASS_KINDS = R.PASS_KINDS;

  // state 形状 { day, used, tempPasses }（见 pass-rules.js）。
  // used 是配额（全局），tempPasses 是临时放行（网页这边目标键就是 hostname）。
  let passQuota = R.normalizeState(null);
  let tempPassTimer = null;

  /**
   * 一次把"今天的配额"和"临时放行"都读出来。**两个都读完才算就绪。**
   *
   * 为什么必须一次性读完再开跑：配额是异步读的，如果让 run 先跑起来，
   * 遮罩会在配额还没到位时就画出来 —— 那时内存里是空的，四个按钮全显示成"可用"，
   * 看起来就像每开一个新页面又白送四次机会。
   */
  function loadPassState(done) {
    const finish = () => done && done();
    try {
      storageGet({ [PASS_QUOTA_KEY]: {}, [TEMP_PASS_KEY]: null }, (v) => {
        // 老数据里临时放行是**单独一个键**（只记一个域名）。并进新形状（tempPasses）里 ——
        // 不做这步的话，升级后正在生效的那个"放行 10 分钟"会丢，页面当场被重新拦住。
        const legacy = v[TEMP_PASS_KEY];
        const raw = v[PASS_QUOTA_KEY] || {};
        const migrated = !!(legacy && legacy.domain && legacy.until > Date.now());
        const seed = migrated
          ? { day: R.todayStr(), used: raw.used || {}, tempPasses: { [legacy.domain]: legacy.until } }
          : raw;

        // 归一：过了午夜重新给四次、清掉过期的临时放行
        passQuota = R.normalizeState(seed);
        if (raw.day !== passQuota.day || migrated) {
          try {
            chrome.storage.local.set({ [PASS_QUOTA_KEY]: passQuota });
            if (legacy) chrome.storage.local.remove(TEMP_PASS_KEY);
          } catch {
            /* 存不进去只影响下次开页面时的计数 */
          }
        }

        // 服务在跑就以它为准（桌面端读同一份），并顺手把本地离线期间用掉的次数并上去、
        // 拿回本域名的临时放行。连不上就继续用本地那份 —— 不能因为桌面没开就点不动按钮。
        askService({ type: 'pass-merge', used: passQuota.used,
                     resetAt: passQuota.resetAt || 0,
                     target: location.hostname }, (s) => {
          adoptService(s);
          // 遮罩可能先于配额读取完成而绘制，此处补正按钮状态，
          // 否则会一直显示为"四次机会都在"。
          if (maskEls) refreshMaskButtons(maskEls);
          scheduleTempPassEnd();
          finish();
        });
      });
    } catch {
      finish();
    }
  }

  function passLeft(key) {
    return R.passLeft(passQuota, key);
  }

  /**
   * 问后台要**共享配额**（桌面端读的是同一份，存在本地服务里）。
   * 为什么要绕一层后台：内容脚本的 fetch 算页面的跨域请求，会被 CORS 拦；
   * 后台有 host_permissions，不受这个限制（见 background.js 的说明）。
   * 服务没开就回调 null —— 调用方用本地那份兜底。
   */
  function askService(msg, cb) {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) return cb(null);
        cb(r && !r.offline ? r : null);
      });
    } catch {
      cb(null);
    }
  }

  function savePassQuota() {
    try {
      chrome.storage.local.set({ [PASS_QUOTA_KEY]: passQuota });
    } catch {
      /* 存不进去只影响下次开页面时的计数 */
    }
  }

  /**
   * 采用服务那份状态。
   * 不能整体替换 passQuota：服务回的是**扁平视图**（没有 tempPasses），
   *   整体替换会把本地正在生效的临时放行一起抹掉。所以只覆盖它管得着的两样：
   *   配额（并集）和本域名的临时放行。
   * 服务端若在我们上次见到之后**被重置过**（`resetAt` 更新），本地 used 是重置前的
   *   残留，本轮直接采用服务端那份，不合并；否则命令行重置会被扩展下一次对账撤销。
   */
  function adoptService(s) {
    if (!s) return;
    const srvReset = Number(s.resetAt) || 0;
    const myReset = Number(passQuota.resetAt) || 0;
    if (srvReset > myReset) {
      passQuota = R.normalizeState({
        day: R.todayStr(),
        used: s.used || {},
        tempPasses: passQuota.tempPasses || {},
        resetAt: srvReset,
      });
    } else {
      passQuota = R.mergeUsed(passQuota, s.used || {});
      passQuota.resetAt = Math.max(myReset, srvReset);
    }
    if (s.tempUntil) passQuota.tempPasses[location.hostname] = s.tempUntil;
    savePassQuota();
  }

  /** 当前域名上还剩多少毫秒的临时放行（0 = 没有）。 */
  function tempLeftMs() {
    return R.tempLeftMs(passQuota, location.hostname);
  }

  /** 临时放行还有效吗（域名对得上、也还没到点）。 */
  function tempPassActive() {
    return tempLeftMs() > 0;
  }

  /**
   * 到点了自动恢复拦截 —— 用户不用自己记着"我放行了 10 分钟"。
   * 存进本地存储是为了刷新页面后还算数：内存里的定时器会随页面一起没掉。
   */
  function scheduleTempPassEnd() {
    if (tempPassTimer) clearTimeout(tempPassTimer);
    tempPassTimer = null;
    const left = tempLeftMs();
    if (left <= 0) return;
    tempPassTimer = setTimeout(() => {
      tempPassTimer = null;
      passQuota = R.normalizeState(passQuota); // 到期了，把过期那条清掉
      try {
        chrome.storage.local.set({ [PASS_QUOTA_KEY]: passQuota });
      } catch {
        /* 存不进去也不影响：内存里已经清空了 */
      }
      // 到期处理：前台重判（读结论仓库）；后台直接拦截，等回到前台再判。
      handleTempPassEnd();
    }, left + 500);
  }

  /** 放行之后要做的事（几条路共用）：撤遮罩、恢复媒体、重判一趟。 */
  function afterUsePass(kind) {
    if (kind.minutes > 0) {
      scheduleTempPassEnd();
      // 到期由后台 alarm 保底：页面最小化 / 被浏览器冻结时，
      // 这里的 setTimeout 不跑，声音会一直放到用户切回来。
      try {
        chrome.runtime.sendMessage({ type: 'temp-pass-end',
          until: Date.now() + Math.max(0, tempLeftMs()) });
      } catch { /* 没有 runtime 就退回页面定时器 */ }
    } else {
      // 本次放行：只放这一条内容。地址一变 releasedKey 就对不上，会重新判。
      releasedKey = (lastVerdict && lastVerdict.key) || pageKey();
      releasedVerdict = lastVerdict ? { ...lastVerdict } : null;
      // 本次放行只对现在这个窗口有效：挂上前台监控，离开浏览器就作废。
      startForegroundWatch();
    }

    halted = false;
    lastVerdict = null;
    hideMask();
    resumeMedia(pausedMedia);
    pausedMedia = [];
    run(true);
  }

  /** 按下某个放行按钮。今天这个已经用过就什么都不做。 */
  function usePass(kind) {
    if (!passLeft(kind.key)) return;

    // 先问服务：配额是**两端共用**的，在桌面端用掉一次，这里也该少一次。
    // 连不上就用本地那份兜底 —— 插件不能因为桌面程序没开就点不动按钮。
    // （服务没开时 fetch 立刻 ECONNREFUSED，不会让用户等。）
    askService({ type: 'pass-use', kind: kind.key, target: location.hostname }, (s) => {
      if (s && s.state) {
        adoptService(s.state);
        afterUsePass(kind);
        return;
      }
      if (s && s.error) {
        // 服务说"今天这个出口已经用过了"（多半是在桌面端用掉的）——
        // 同步过来，避免按钮显示为可点击。
        passQuota = R.mergeUsed(passQuota, { [kind.key]: true });
        savePassQuota();
        if (maskEls) refreshMaskButtons(maskEls);
        return;
      }
      // 服务连不上：使用本地记录
      // 配额和"临时放行到几点"都由共用规则算（pass-rules.js）。
      // 时长也来自那里的出口定义，不由这里传 —— 否则调用方能给自己开 999 分钟。
      const r = R.consume(passQuota, kind, location.hostname);
      if (r.error) return; // 竞态：另一个标签页刚把这个出口用掉了
      passQuota = r.state;
      savePassQuota();
      afterUsePass(kind);
    });
  }

  /* --------------------------------------------------------------
   * 「本次放行」的边界：离开这一页，放行就作废
   *
   * 用户按它时的意思是"我现在要用这个页面"，不是"这个网址今天都别拦我"。
   * 原来 releasedKey 只是内存里的一个变量，设上就一直有效：切到别的标签页、
   * 或者在站内跳到别的视频再退回来，key 又和 releasedKey 对上了，于是照旧放行。
   *
   * 两种"离开"都要认，缺一不可：
   *   切标签页 / 最小化 → 页面变不可见，visibilitychange 收得到；
   *   站内跳走又退回来   → 地址一变就当场作废，退回来时 key 已经对不上。
   * 第二种必须在"地址一变"的当下作废，不能等重抓那一趟 —— 用户退得太快的话，
   * 中间那趟重抓会被去抖合并掉，就永远不知道他离开过。
   * -------------------------------------------------------------- */

  /* 前台窗口监控：「本次放行」只对**现在这个窗口**有效。
   * 浏览器自己拿不到「别的应用是否在前台」，所以向本地服务长轮询
   * （`/api/foreground-watch`，前台一变就返回）。
   * 只在有本次放行时挂；离开浏览器 → 作废；回到浏览器 → 立刻重判。
   * 服务不可用（offline）时 5 秒退避重试，不影响现有放行逻辑。 */
  let fgWatchAlive = false;
  const BROWSER_APPS = /^(msedge|chrome|chromium|firefox|brave|opera|safari|edge)$/i;
  /** 前台窗口标题是否就是当前这一页。浏览器窗口标题通常带后缀或多标签，
   *  所以双向包含 + 前 12 字兜底；标题缺失时不据此判离开（宁可放行）。 */
  function fgTitleMatches(fgTitle) {
    const a = String(document.title || '').replace(/\s+/g, ' ').trim();
    const b = String(fgTitle || '').replace(/\s+/g, ' ').trim();
    if (!a || !b) return true;
    if (b.includes(a) || a.includes(b)) return true;
    const short = b.slice(0, 12);
    return short.length >= 4 && a.includes(short);
  }
  function stopForegroundWatch() { fgWatchAlive = false; }
  function startForegroundWatch() {
    if (fgWatchAlive) return;
    fgWatchAlive = true;
    const loop = () => {
      if (!fgWatchAlive) return;
      try {
        chrome.runtime.sendMessage({ type: 'foreground-watch', timeout: 25000 }, (out) => {
          if (!fgWatchAlive) return;
          if (!out || out.offline) { setTimeout(loop, 5000); return; }
          const app = String((out.fg && out.fg.app) || '');
          const isBrowser = !!app && BROWSER_APPS.test(app);
          // 标题匹配：浏览器窗口标题对不上当前页 → 视为切到了别的窗口 / 另一个浏览器。
          const sameWin = isBrowser && fgTitleMatches(out.fg && out.fg.title);
          if (out.changed && app && (!isBrowser || !sameWin)) {
            // 前台已经不是这一页 → 本次放行作废，继续等"回到这一页"
            // `releasedVerdict` 要留着：回来时用它立刻盖遮罩，不等重判。
            releasedKey = '';
            leftAfterRelease = true;
            // 离开即恢复拦截状态：先停止声音。
            // 页面可能还看得见（只是别的窗口在前台），遮罩盖不上，但音频不该继续。
            setTabMute(true);
            loop();
            return;
          }
          if (out.changed && app && sameWin && leftAfterRelease) {
            // 回到这一页 → 先用放行前那条判定盖回遮罩，再让重判去纠正
            leftAfterRelease = false;
            stopForegroundWatch();
            restoreReleaseMask();
            run(true);
            return;
          }
          loop();
        });
      } catch { setTimeout(loop, 5000); }
    };
    loop();
  }

  /** 地址一旦离开放行的那一页，放行就作废。由几个"地址变了"的信号调用。 */
  function voidReleaseIfLeft() {
    if (releasedKey && pageKey() !== releasedKey) {
      releasedKey = '';
      releasedVerdict = null;
      stopForegroundWatch();
    }
  }

  /**
   * 回到被放行的那一页：立刻用放行前那条判定盖回遮罩。
   *
   * 为什么不等重判：用户离开再回来，看到的第一眼就该是被拦住的样子，不能先露出
   * 几秒可操作的分心页面再被盖掉。
   * 之后仍会跑一次 `run(true)`：放行期间页面内容可能变了，重判认为该放行时
   *   会自己把遮罩撤掉 —— 遮罩是"先拦住"，不是"一直拿着过期结论不放"。
   * 遮罩总开关关着（`maskOn = false`）时不盖，和拦截本身同一口径。
   */
  function restoreReleaseMask() {
    if (!releasedVerdict || !blockMaskOn()) return;
    halted = true;
    lastVerdict = releasedVerdict;
    releasedVerdict = null;
    showMask(lastVerdict);
  }

  let leftAfterRelease = false; // 放行之后离开过页面，回来要重新拦

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (!releasedKey) return;
      // 只作废「本次放行」。5/15/30 分钟那三个是按时间算的，切走再回来照样有效。
      releasedKey = '';
      leftAfterRelease = true;
      setTabMute(true);      // 离开即静音，不让声音在后台继续放
      stopForegroundWatch();
      return;
    }
    if (!leftAfterRelease) return;
    leftAfterRelease = false;
    // 回来时先把当时那条判定原样盖回去 —— 拦截时延从一两秒缩到零，
    // 不用让用户眼睁睁看着被拦的页面再跑一遍判定。
    // 紧接着 force 重判一趟：万一 AI 这次判放行，那一趟自己会把遮罩撤掉。
    restoreReleaseMask();
    run(true);
  });

  let maskEls = null; // { mask, reason, detail, btns, closing }

  // ── Tooltip（唯一一种：身份行 / 截图按钮共用） ────────────────────
  //   shadow 里自己画一个，不用原生 title —— 原生提示延迟约 1 秒、样式不可改，
  //   和卡片里的自定义气泡并存会像两套东西。
  let tipEl = null;
  function ensureTip() {
    if (tipEl && tipEl.isConnected) return tipEl;
    const sh = ensureRoot();
    tipEl = el('div', 'tooltip-bubble');
    sh.appendChild(tipEl);
    return tipEl;
  }
  function showTip(target) {
    const t = target.getAttribute('data-tip');
    if (!t) return;
    const tip = ensureTip();
    tip.textContent = t;
    tip.classList.add('visible');
    const r = target.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, r.left)) + 'px';
    tip.style.top = Math.max(8, r.top - tr.height - 6) + 'px';
  }
  function hideTip() { if (tipEl) tipEl.classList.remove('visible'); }
  function bindTip(target) {
    target.addEventListener('mouseenter', () => showTip(target));
    target.addEventListener('mouseleave', hideTip);
    target.addEventListener('focus', () => showTip(target));
    target.addEventListener('blur', hideTip);
  }

  function ensureMask() {
    const sh = ensureRoot();
    // 宿主节点被页面重渲染冲掉时，这里存的引用就失效了，得重建
    if (maskEls && maskEls.mask.isConnected) return maskEls;

    const mask = el('div', 'blockmask');
    const card = el('div', 'blockcard');

    const head = el('div', 'blockhead');
    const titleGroup = el('div', 'title-group');
    titleGroup.append(el('span', 'status-dot'), el('h1', 'blocktitle', '已拦截'));
    head.append(titleGroup, el('span', 'env-pill', 'EXTENSION'));

    const reason = el('p', 'blockreason', '');
    // 身份行：域名 + 页面标题（桌面端那一行是"进程名 类名 标题"）
    const detail = el('div', 'blockdetail', '');
    // 「请关闭当前页面」警示条 —— 和桌面端同一个组件（扩展更新时改这里的文字）
    const closing = el('div', 'blockclosing');
    closing.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" '
      + 'stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle>'
      + '<line x1="12" y1="8" x2="12" y2="12"></line>'
      + '<line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';
    const closingText = el('span', '', '请关闭当前页面');
    closing.appendChild(closingText);

    // 四个出口。按钮只负责调 usePass，亮/灰的状态由 showMask 刷新 ——
    // 遮罩是复用的，同一个 DOM 会服务很多次拦截。
    const releaseSection = el('div', 'release-section');
    releaseSection.appendChild(el('div', 'section-label', '临时放行'));
    const btnRow = el('div', 'release-grid');
    const btns = {};
    for (const kind of PASS_KINDS) {
      const b = el('button', 'blockbtn', kind.label);
      b.onclick = () => usePass(kind);
      btns[kind.key] = b;
      btnRow.appendChild(b);
    }
    if (PASS_KINDS.length === 3) btnRow.classList.add('cols-3');
    releaseSection.appendChild(btnRow);

    // 申诉单独一行。它和上面四个不是一类东西：
    // 放行是通行证，申诉是告诉它判错了 —— 要走 AI 裁决、要花一次申诉额度。
    const appealRow = el('div', 'appeal-row');
    const appealBtn = el('button', 'btn-appeal-link');
    // 图标与桌面端同一枚（问号圆环）—— 视觉统一，不改文案
    appealBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" '
      + 'stroke="currentColor" stroke-width="1.8">'
      + '<circle cx="12" cy="12" r="10"></circle>'
      + '<path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path>'
      + '<line x1="12" y1="17" x2="12.01" y2="17"></line></svg>'
      + '<span>判定有误？发起申诉</span>';
    appealBtn.onclick = () => { void openAppealChecked(); };
    appealRow.appendChild(appealBtn);

    card.append(head, reason, detail, closing, releaseSection, appealRow);

    mask.appendChild(card);
    sh.appendChild(mask);

    maskEls = { mask, reason, detail, btns, closing: closingText };
    return maskEls;
  }

  /** 四个按钮的亮/灰状态。遮罩是复用的，每次显示和每次重置都要刷一遍。
   *  置灰即可，不在按钮文字后追加「（今天用过了）」。 */
  function refreshMaskButtons(m) {
    for (const kind of PASS_KINDS) {
      const b = m.btns[kind.key];
      b.disabled = !passLeft(kind.key);
    }
  }

  /**
   * 操作回执：复制 / 同步 / 重抓后浮一小条，1.8 秒收起。
   * 文案沿用按钮或状态行已有的词（「已复制」「已同步 HH:mm」「抓取中」），不另造说法。
   */
  function showToast(text) {
    // 回执挂在面板内部：面板收起时没有落点，不显示。
    if (!panelNode || !panelNode.isConnected) return;
    if (!toastEl) toastEl = el('div', 'p-toast');
    toastEl.textContent = String(text || '');
    if (toastEl.parentNode !== panelNode) panelNode.appendChild(toastEl);
    toastEl.classList.remove('show');
    void toastEl.offsetWidth;          // 重启动画
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (toastEl) toastEl.classList.remove('show');
    }, 1800);
  }

  /**
   * 把面板挪到 shadow root 的末尾 —— **面板必须永远在最上面，包括压在遮罩上面**。
   *
   * 用户明确要的就是这个：遮罩盖页面，但**不盖面板**。被拦的时候面板照样看得见、
   * 点得动 —— 否则遮罩上只有一句理由，AI 到底判了什么、行为数据是多少，全查不了。
   *
   * 为什么要显式挪：面板和遮罩的 z-index 都顶到 2147483647 了，没法靠调层级压过对方，
   * 谁盖住谁全看 DOM 顺序。而遮罩是"第一次拦截时创建、之后一直复用"的 ——
   * 它完全可能比面板晚挂上去，那一瞬间就把面板盖住了。凡是重新挂过遮罩的地方，
   * 挂完都要叫一下它。
   */
  function raisePanel() {
    // 顺序：先面板、再 pill —— pill 压在最上面，面板压在遮罩上面。
    // panelEl 最终指向 pill，提取面板必须用 panelNode。
    const raise = (n) => { if (n && n.isConnected && n.parentNode) n.parentNode.appendChild(n); };
    raise(panelNode);
    raise(panelMenuEl); // 菜单压面板
    raise(panelEl);     // 球压最上（设计稿 z-50）
  }

  /** 扩展还活着吗（重载扩展后，已打开页面里的旧脚本拿不到 `chrome.runtime.id`）。 */
  function extAlive() {
    try { return !!(globalThis.chrome && chrome.runtime && chrome.runtime.id); }
    catch { return false; }
  }

  /** 在遮罩底部写明"扩展已更新，刷新本页"——静音/申诉已经发不出去了。 */
  function updateExtNotice() {
    if (!maskEls || !maskEls.closing) return;
    maskEls.closing.textContent = extGone
      ? '请关闭当前页面　⚠ 扩展已更新：刷新本页后静音与申诉才会生效。'
      : '请关闭当前页面';
  }

  function markExtGone() {
    if (extGone) return;
    extGoneKind = extGoneKindNow();
    extGone = true;
    updateExtNotice();
    // 面板要立刻写「无法判定 · 扩展连接已中断」，不能等下一次判定。
    if (hasRendered && !orbDragActive) render(lastData);
  }

  /** 标签级静音：遮罩在 → 静音；遮罩撤 → 按原状态恢复。
   *  detached audio / WebAudio / iframe / Shadow DOM 里的播放器，元素级 pause 拿不到，
   *  只有整标签静音管得住（网易云网页就是这一类）。
   *  扩展刚重载的页面中，旧脚本无法发送该消息（孤儿脚本）。
   *    发送失败须记录下来并在遮罩提示刷新，否则表现为拦截后未静音。 */
  function setTabMute(on) {
    if (!extAlive()) { markExtGone(); return; }
    try { chrome.runtime.sendMessage({ type: 'tab-mute', on: !!on }); }
    catch { markExtGone(); }
  }

  /** 服务心跳（方案 A）：平时 5 秒，遮罩期间 2 秒。
   *  服务一死就停判；遮罩页撤罩更快，非遮罩页最多约 10 秒。 */
  let serviceWatchTimer = null;
  let serviceWatchMs = 0;
  function startServiceWatch(ms) {
    const next = Number(ms) > 0 ? Number(ms) : 10000;
    if (serviceWatchTimer && serviceWatchMs === next) return; // 已在该频率上，别重置
    stopServiceWatch();
    serviceWatchMs = next;
    serviceWatchTimer = setInterval(() => {
      try {
        chrome.runtime.sendMessage({ type: 'service-check' }, () => {
          void chrome.runtime.lastError;
        });
      } catch { /* 扩展失联由 markExtGone 管 */ }
    }, next);
  }
  function stopServiceWatch() {
    if (serviceWatchTimer) {
      clearInterval(serviceWatchTimer);
      serviceWatchTimer = null;
    }
    serviceWatchMs = 0;
  }

  function showMask(verdict) {
    if (serviceAlive === false) { haltForService(); return; }
    const m = ensureMask();
    hasRendered = true;
    raisePanel(); // 遮罩刚挂上去（或刚建出来），把面板重新顶回最上面
    m.reason.textContent = verdict.reason || verdict.rule || '';
    // 身份行：域名 + 页面标题（桌面端那一行是"进程名 类名 标题"，网页这边
    // 没有进程和类名，用域名顶上 —— 标题会骗人，域名不会）
    // 标题截到 60 字：百科/公众号的标题很长，整句塞进去会把下面
    //   那行判定理由挤没 —— 用户只看到"缓存命中"，看不到为什么。
    const ident = [location.hostname, String(document.title || '').slice(0, 60)]
      .filter(Boolean).join('  ');
    m.detail.textContent = ident;
    refreshMaskButtons(m);
    m.mask.style.display = '';
    updateExtNotice();
    // 暂停放在显示之后 —— 先把画面挡住，再停声音，用户不会看到播放器跳一下
    pauseAndRemember();
    setTabMute(true);
    startServiceWatch(2000);
  }

  function hideMask() {
    if (maskEls && maskEls.mask.isConnected) maskEls.mask.style.display = 'none';
    startServiceWatch(5000);
    setTabMute(false);
  }

  /* 临时放行到期：
   *   · 页面在前台 → 正常重判（先命中结论仓库）；
   *   · 页面在后台 → **不做判定**（后台一律不判，force 也不该例外），直接拦截：
   *     遮罩挂上、保持静音；回到前台后再重新判定，判放行会自动撤罩。 */
  let passEndParked = false;
  function blockAfterPassEnd() {
    if (halted) return;
    passEndParked = true;
    halted = true;
    lastVerdict = {
      decision: 'block', reason: '临时放行已到期，页面在后台，先拦截',
      rule: '临时放行到期', key: pageKey(), until: 0,
      d: null, c: null, cat: '', by: 'rule', source: 'rule',
    };
    showMask(lastVerdict);
  }
  function handleTempPassEnd() {
    if (tempPassActive()) return;
    if (isForegroundPage()) { run(false, { skipCache: false }); return; }
    blockAfterPassEnd();
  }

  /* ==================================================================
   * 申诉
   *
   * 遮罩上那个「申诉」按钮点开的就是这一块。设计上抄桌面端那张卡片，
   * 但**少一样东西**：网页没有"窗口类别"可改 —— 一个网址不是"什么软件"。
   * 所以这里只有主张、理由、截图三样：
   *   主张  这个页面不该拦（网页申诉只有这一种诉求，"该拦"等于没申诉）
   *   理由  必填，最多 200 字
   *   截图  选填，点一下倒计时 5 秒后自动截一张当前画面（期间页面保持锁定，
   *         和桌面端一样：不放页面出去；秒数与文案见 appeal-capture.js）
   *
   * 裁决不在这一页：一句理由（+ 一张图）交给本地服务，由它问模型裁定、
   *   采纳才把"**这一页**七天内放行"写进设置（observers/browser/page-appeal.mjs）。
   *   这里永远只是"提交并转述结果"。
   * ================================================================== */

  let appealEls = null;      // { box, now, conclusion, metrics, kindBtns, note, count, msg, send,
                             //   thumb, chip, chipName, cap, capnum, capfill, badge, reject, rejectWhy }
  let capturedImage = '';    // 这一次申诉带着的那张图（data URL）
  let capturedName = '';     // 缩略图行上显示的名字
  let appealKind = '';       // 'focus' | 'distract'（与桌面端同一套"内容性质"）
  let appealing = false;     // 面板开着（判断要不要重复开）
  let capturing = false;     // 倒计时那几秒里
  /**
   * 「让系统截图」已经用掉额度的那条结论（对象引用）。
   *
   * 每次拦截只给一次额度：换一条结论（即下一次拦截）才重新有额度，否则同一张遮罩
   *   可无限次截图。
   * 取消不收、截完不退：退还会使额度变为无限制。
   */
  let captureBudgetUsed = null;
  // 没有结论时也有"一次"的概念 —— 用这个占位对象，免得 `null` 被当成"还没用过"
  const CAPTURE_NO_VERDICT = {};
  const SELF_DENY_MSG = '申诉内容性质不得与判定内容性质相同';
  const SHOT_TIP = '点击后，系统将在 5 秒后自动截取当前画面，期间遮罩层保持冻结；每次申诉仅允许一次截图。';
  const SHOT_TIP_USED = '本页面申诉已耗尽截图机会。';
  // 截图失败提示
  const CAP_FAIL = {
    switched: '截图失败：截图时页面切换，截图已取消。',
    blocked: '截图失败：浏览器不允许扩展截取当前页面。请改用「本地图片」。',
    empty: '截图失败：未取到画面。请刷新后让页面保持打开状态，再重试截图；或改用「本地图片」。',
    exception: '截图失败：未授权扩展截取当前页面。请刷新页面或检查扩展权限后重试，或改用「本地图片」。',
  };

  // 秒数、暂停规则、文案、倒计时条界面都是**两端共用**的 —— 见 appeal-capture.js。
  // 它由 manifest 排在 content.js 前面加载；没加载就别装作能截。
  const AC = globalThis.FocusAppealCapture;
  if (!AC) throw new Error('[Focus] appeal-capture.js 没加载 —— manifest 里它必须排在 content.js 前面');

  function ensureAppeal() {
    const sh = ensureRoot();
    if (appealEls && appealEls.box.isConnected) return appealEls;

    const box = el('div', 'appealbox');
    box.style.display = 'none';        // 建好先藏着，点「申诉」才露出来
    const card = el('div', 'appealcard');

    const header = el('div', 'appeal-header');
    const titleGroup = el('div', 'title-group');
    const titleEl = el('h2', 'appealtitle', '申诉：纠正当前判定');
    titleGroup.append(el('span', 'status-dot'), titleEl);
    header.append(titleGroup, el('span', 'env-pill', 'EXTENSION'));

    // 诊断块：身份 / 当前结论 / 分数
    const diag = el('div', 'diag-grid');
    const now = el('div', 'diag-target', '');
    const conclusion = el('div', 'diag-reason', '');
    const metrics = el('div', 'diag-metrics', '');
    diag.append(now, conclusion, metrics);

    // ① 内容性质（网页没有"软件归属类别" —— 一个网址不是"什么软件"）
    const f0 = el('div', 'field');
    const h0 = el('div', 'field-head');
    const l0 = el('span', 'field-label', '① 此刻内容性质');
    l0.appendChild(el('span', 'req', '*'));
    h0.appendChild(l0);
    const kindRow = el('div', 'pill-row');
    const kindBtns = {};
    for (const [v, label] of [['focus', '非分心内容'], ['distract', '分心内容']]) {
      const b = el('button', 'ap-pill', label);
      b.dataset.v = v;
      b.onclick = () => selectKind(v);
      kindBtns[v] = b;
      kindRow.appendChild(b);
    }
    f0.append(h0, kindRow);

    // ② 申诉理由
    const f1 = el('div', 'field');
    const h1 = el('div', 'field-head');
    const l1 = el('span', 'field-label', '② 申诉理由');
    l1.appendChild(el('span', 'req', '*'));
    h1.appendChild(l1);
    const noteWrap = el('div', 'textarea-wrap');
    const note = document.createElement('textarea');
    note.rows = 3; note.maxLength = 200; note.spellcheck = false;
    note.placeholder = '例如：查阅导师学术会议通知，非分心内容';
    const count = el('span', 'counter', '0 / 200');
    noteWrap.append(note, count);
    f1.append(h1, noteWrap);

    // ③ 证据截图（说明放在按钮的 tooltip 里，与桌面端一致）
    const f2 = el('div', 'field');
    const h2 = el('div', 'field-head');
    h2.appendChild(el('span', 'field-label', '③ 证据截图'));
    const capRow = el('div', 'shot-bar');
    const cap = el('button', 'btn-mini', '截图');
    cap.setAttribute('data-tip', SHOT_TIP);
    bindTip(cap);
    const pickFile = el('button', 'btn-mini', '本地图片');
    const file = document.createElement('input');
    file.type = 'file'; file.accept = 'image/png,image/jpeg,image/webp';
    file.style.display = 'none';
    capRow.append(cap, pickFile);
    const chip = el('div', 'thumb-chip');
    const chipName = el('span', '', '');
    const chipDel = el('span', 'thumb-del', '移除');
    chip.append(chipName, chipDel);
    const thumb = el('img', 'appealthumb');
    f2.append(h2, capRow, file, chip, thumb);

    // 提交 / 取消
    const action = el('div', 'action-bar');
    const send = el('button', 'btn-submit', '提交');
    const cancel = el('button', 'btn-cancel', '取消');
    action.append(send, cancel);

    // 反馈（四档语气）与驳回块（只说明，不再给按钮）
    const msg = el('div', 'feedback', '');
    const reject = el('div', 'reject-panel');
    const rejectWhy = el('div', 'reject-why', '');
    const rejectShot = el('div', '', '本次未附带截图；补充当时画面截图后重试更利于裁决。');
    rejectShot.hidden = true;
    reject.append(rejectWhy, rejectShot, el('div', '', '如需临时使用，请先取消申诉，再选择「临时放行」。'));

    // 倒计时卡：**两端同一份**（appeal-capture.js 的 capBarHtml + CAP_CSS）。
    // 按设计稿：它不再是一层盖屏的浮层，而是申诉卡里诊断块下面的一块。
    const capWrap = document.createElement('div');
    capWrap.innerHTML = AC.capBarHtml();
    const badge = capWrap.firstElementChild;
    const capnum = badge.querySelector('.capnum');
    const capfill = badge.querySelector('.capfill');
    const capNow = badge.querySelector('[data-cap="now"]');
    const capStop = badge.querySelector('[data-cap="stop"]');
    capNow.onclick = () => { capWant = 'now'; };
    capStop.onclick = () => { capWant = 'stop'; };

    card.append(header, diag, badge, f0, f1, f2, action, msg, reject);
    box.appendChild(card);
    sh.append(box);

    note.addEventListener('input', () => {
      count.textContent = note.value.length + ' / 200';
      refreshSubmitEnabled();
    });
    cancel.onclick = closeAppeal;
    send.onclick = () => { void submitAppeal(); };
    cap.onclick = () => { void startCapture(); };
    pickFile.onclick = () => file.click();
    chipDel.onclick = () => { capturedImage = ''; capturedName = ''; showThumb(); setAppealMsg(''); };
    file.addEventListener('change', () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 6 * 1024 * 1024) { setAppealMsg('图片大小不得超过 6MB，请更换较小图片。', 'err'); return; }
      const fr = new FileReader();
      fr.onload = () => {
        capturedImage = String(fr.result);
        capturedName = f.name || '本地图片';
        showThumb();
        setAppealMsg('');
      };
      fr.onerror = () => setAppealMsg('无法读取该图片，请重新选择。', 'err');
      fr.readAsDataURL(f);
    });

    appealEls = { box, now, conclusion, metrics, kindBtns, note, count, msg, send,
                  thumb, chip, chipName, cap, capnum, capfill, badge, reject, rejectWhy, rejectShot,
                  title: titleEl };
    return appealEls;
  }

  /** 反馈（四档语气统一走这里）：muted / ok / warn / err。 */
  function setAppealMsg(t, tone) {
    if (!appealEls) return;
    const m = appealEls.msg;
    if (!t) { m.className = 'feedback'; m.textContent = ''; return; }
    m.className = 'feedback on tone-' + (tone || 'muted');
    m.textContent = t;
  }

  function clearReject() {
    if (!appealEls) return;
    appealEls.reject.classList.remove('on');
    appealEls.rejectWhy.textContent = '';
  }

  function showReject(why) {
    if (!appealEls) return;
    // 有理由时照原样转述；没有理由时使用固定句兜底
    appealEls.rejectWhy.textContent = why
      ? 'AI 未采纳：' + why
      : 'AI 未采纳，申诉理由与当前拦截判定依据不符';
    appealEls.rejectShot.hidden = !!capturedImage;
    appealEls.reject.classList.add('on');
  }

  /**
   * 申诉额度耗尽弹窗。标题/正文/按钮由服务端返回，
   * 三端共用同一份原文；这里只负责画。
   */
  function showAppealCap(dialog) {
    const sh = ensureRoot();
    const dlg = dialog || {};
    const box = el('div', 'capbox');
    const card = el('div', 'capcard');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const hd = el('div', 'cap-hd');
    const title = el('h2', 'cap-title', dlg.title || '');
    const x = el('button', 'cap-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', '关闭');
    hd.append(title, x);

    const body = el('p', 'cap-body', dlg.body || '');
    const ft = el('div', 'cap-ft');
    const ok = el('button', 'cap-btn', dlg.button || '');
    ok.type = 'button';
    ft.append(ok);

    card.append(hd, body, ft);
    box.append(card);

    const closeBox = () => box.remove();
    x.onclick = closeBox;
    box.addEventListener('click', e => { if (e.target === box) closeBox(); });
    ok.onclick = () => {
      closeBox();
      void askBackground({ type: 'open-usage' });
    };
    sh.append(box);
  }

  function selectKind(v) {
    appealKind = v;
    refreshKindBtns();
  }

  /**
   * 内容性质的选中态。
   * 网页申诉只有"这一页该不该放"一种诉求：选「分心内容」等于承认该拦 ——
   *   按钮保持高亮，**提交按钮置灰**，底部红字说明。
   */
  /** 必填项没齐（内容性质 / 申诉理由）或选了「分心内容」→ 提交保持置灰。 */
  function refreshSubmitEnabled() {
    if (!appealEls) return;
    appealEls.send.disabled = !appealKind
      || !appealEls.note.value.trim()
      || appealKind === 'distract';
  }

  function refreshKindBtns() {
    if (!appealEls || !appealEls.kindBtns) return;
    for (const [v, b] of Object.entries(appealEls.kindBtns)) {
      b.classList.toggle('active', appealKind === v);
    }
    const selfDeny = appealKind === 'distract';
    if (selfDeny) {
      setAppealMsg(SELF_DENY_MSG, 'err');
    } else if (appealEls.msg.textContent === SELF_DENY_MSG) {
      setAppealMsg('');
    }
    refreshSubmitEnabled();
  }

  function showThumb() {
    if (!appealEls) return;
    if (capturedImage) {
      appealEls.chip.classList.add('on');
      appealEls.chipName.textContent = '已附带截图：' + (capturedName || '截图');
      appealEls.thumb.src = capturedImage;
      appealEls.thumb.classList.add('on');
    } else {
      appealEls.chip.classList.remove('on');
      appealEls.chipName.textContent = '';
      appealEls.thumb.removeAttribute('src');
      appealEls.thumb.classList.remove('on');
    }
  }

  /**
   * 点「申诉」先查额度：耗尽就直接弹窗，不打开表单。
   * 查不到（后台/服务没响应）就照常打开，提交时再由服务端兜底。
   */
  async function openAppealChecked() {
    if (appealing) return;
    const st = await askBackground({ type: 'appeal-cap' });
    if (st && st.exhausted) { showAppealCap(st.dialog); return; }
    openAppeal();
  }

  function openAppeal() {
    if (appealing) return;
    const a = ensureAppeal();
    appealing = true;
    capturedImage = '';
    capturedName = '';
    appealKind = '';
    showThumb();
    setAppealMsg('');
    clearReject();
    a.note.value = '';
    a.count.textContent = '0 / 200';
    a.send.textContent = '提交';
    a.title.textContent = '申诉：纠正当前判定';
    a.box.classList.remove('is-capturing');
    refreshKindBtns();

    // 截图额度：这次拦截已经截过一次 → 按钮置灰、tooltip 换成"已耗尽"
    const used = captureBudgetUsed === (lastVerdict || CAPTURE_NO_VERDICT);
    a.cap.classList.toggle('is-off', used);
    a.cap.setAttribute('data-tip', used ? SHOT_TIP_USED : SHOT_TIP);

    // 诊断块：身份 / 当前结论 / 分数
    // 域名与标题之间用 ` · `（与桌面端同一套读法）
    const ident = [location.hostname, document.title].filter(Boolean).join(' · ');
    a.now.textContent = ident;
    const rule = (lastVerdict && (lastVerdict.reason || lastVerdict.rule)) || '（没记录）';
    a.conclusion.textContent = '当前结论：' + rule;
    const d = lastVerdict && lastVerdict.d;
    const c = lastVerdict && lastVerdict.c;
    a.metrics.innerHTML = (d != null && c != null)
      ? '<span>分心分</span>' + d + ' <span>把握</span>' + c
      : '';

    a.box.style.display = 'block';
    // 重新挂到 shadow root 末尾：面板（那个诊断浮层）和遮罩的 z-index 都顶到
    //   2147483647 了，谁盖住谁全看 DOM 顺序，而 raisePanel 随时可能把面板挪到最后。
    a.box.parentNode.appendChild(a.box);
    a.note.focus();
  }

  function closeAppeal() {
    appealing = false;
    capturing = false;
    if (appealEls) {
      appealEls.box.style.display = 'none';
      appealEls.box.classList.remove('is-capturing');
      appealEls.badge.classList.remove('on');
    }
  }

  // ── 倒计时那几秒 ─────────────────────────────────────────────────
  //  点完之后**页面继续锁着**（遮罩不撤，与桌面端一致）：不可点、不可滚，
  //  只留倒计时条。到点扩展截一张当前画面 —— 拍的仍是申诉时那一屏。
  //  秒数、暂停规则、文案、倒计时条全部来自 appeal-capture.js（两端共用），
  //    这里只做网页这一侧的事：显隐遮罩、发消息给后台截图。
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  const CAP_STEP_MS = 250;   // 网页这里每 250 毫秒走一步（桌面那边每秒一步，tick 同一套规则）

  // 倒计时条上那两个按钮点的是这两个标志（和桌面端同一种做法）
  let capWant = '';        // '' | 'now' | 'stop'

  /** 从倒计时退回申诉面板（取消 / 截不成 / 截完都走它）。 */
  function endCapture() {
    capturing = false;
    capWant = '';
    if (!appealEls) return;
    appealEls.badge.classList.remove('on');
    appealEls.box.classList.remove('is-capturing');
    appealEls.title.textContent = '申诉：纠正当前判定';
    appealEls.box.style.display = 'block';
    if (maskEls && maskEls.mask.isConnected) maskEls.mask.style.display = '';
  }

  async function startCapture() {
    if (capturing) return;
    // 每次拦截只截一次（见 captureBudgetUsed 的说明）
    const budgetKey = lastVerdict || CAPTURE_NO_VERDICT;
    if (captureBudgetUsed === budgetKey) {
      setAppealMsg(SHOT_TIP_USED, 'err');
      return;
    }
    captureBudgetUsed = budgetKey;
    const a = ensureAppeal();
    capturing = true;
    capWant = '';
    a.cap.classList.add('is-off');
    a.cap.setAttribute('data-tip', SHOT_TIP_USED);
    // 按设计稿：申诉卡**不收**，表单一整块藏起来，标题换成倒计时
    a.box.classList.add('is-capturing');
    a.title.textContent = '屏幕截图倒计时';
    // 遮罩**不撤**：倒计时期间页面保持不可点、不可滚，截出来的就是申诉时那一屏。
    if (maskEls && maskEls.mask.isConnected) maskEls.mask.style.display = '';
    a.badge.classList.add('on');

    // 切到别的标签页/窗口时**暂停计时**（规则在 AC.tick 里）
    let remain = AC.CAP_SECONDS * 1000;
    a.capnum.textContent = AC.secondsLeft(remain);
    setCapFill(a, remain);
    while (remain > 0 && capturing) {
      await sleep(CAP_STEP_MS);
      if (!capturing) return;
      const r = AC.tick(remain, CAP_STEP_MS, { hidden: document.hidden, want: capWant });
      if (r.action === 'cancel') { endCapture(); return; }
      if (r.paused) continue;
      remain = r.remainMs;
      a.capnum.textContent = AC.secondsLeft(remain);
      setCapFill(a, remain);
      if (r.action === 'snap') break;
    }
    if (!capturing) return;
    // 抓取前移除倒计时条：它是浮层，留在画面中会污染截图内容
    a.badge.classList.remove('on');
    // `captureVisibleTab` 截的是**合成后的画面**，遮罩自己会被拍进去 ——
    //   所以只在按快门的这一下把遮罩藏起来（SHUTTER_HIDE_MS 毫秒），截完立刻恢复。
    const maskWasUp = !!(maskEls && maskEls.mask.isConnected
      && maskEls.mask.style.display !== 'none');
    if (maskWasUp) maskEls.mask.style.display = 'none';
    // 倒计时卡住在申诉卡里，申诉卡这时也盖在屏幕上 ——
    //   不一起藏掉的话 `captureVisibleTab` 拍到的就是它，而不是网页内容。
    a.box.style.display = 'none';
    await sleep(AC.SHUTTER_HIDE_MS);

    // 抓之前核一下"是不是还在看这一页"：`captureVisibleTab` 截的是**当前窗口
    //   正在显示的那个标签页**，用户切走了的话截到的会是别人 —— 那样的图不能当证据。
    if (document.hidden) {
      endCapture();
      setAppealMsg(CAP_FAIL.switched, 'err');
      return;
    }

    const r = await askBackground({ type: 'capture-tab' });
    if (maskWasUp) maskEls.mask.style.display = '';
    endCapture();
    if (r && r.dataUrl) {
      capturedImage = r.dataUrl;
      capturedName = '系统截图';
      showThumb();
    } else {
      setAppealMsg(CAP_FAIL[(r && r.code) || 'empty'] || CAP_FAIL.empty, 'err');
    }
  }

  /** 倒计时进度条：只改宽度，不重建任何节点（按钮每秒重建会吞点击）。 */
  function setCapFill(a, remainMs) {
    if (!a || !a.capfill) return;
    const pct = Math.max(0, Math.min(100,
      (Number(remainMs) || 0) / (AC.CAP_SECONDS * 1000) * 100));
    a.capfill.style.width = pct + '%';
  }

  /** 发一条消息给后台，拿回它的答复（拿不到就回 null，不让它抛）。 */
  function askBackground(msg) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) {
            if (!extAlive()) markExtGone();
            return resolve(null);
          }
          resolve(r || null);
        });
      } catch {
        markExtGone();
        resolve(null);
      }
    });
  }

  async function submitAppeal() {
    const a = ensureAppeal();
    if (!appealKind) return setAppealMsg('请选择此刻内容性质（非分心内容 / 分心内容）。', 'err');
    if (appealKind === 'distract') {
      return setAppealMsg(SELF_DENY_MSG, 'err');
    }
    const note = a.note.value.trim();
    if (!note) return setAppealMsg('请填写申诉理由。', 'err');
    if (note.length > 200) return setAppealMsg('申诉理由不超过 200 字。', 'err');

    a.send.disabled = true;
    setAppealMsg(capturedImage ? '正在读图并提交 AI 裁决…' : '正在提交 AI 裁决…', 'muted');
    // 提交前算一次 key 并连着送上去 —— 服务端不自己算（`stripTracking`/`shortHash`
    //   只住在这一份 content.js 里，服务端抄一份必然漂移）。申诉的结论就按它存、
    //   按它查，所以**同一页七天内再打开还是放行，换一页照旧判**。
    const appealKey = pageKey();
    const r = await askBackground({
      type: 'page-appeal',
      host: location.hostname,
      url: location.href,
      title: document.title,
      note,
      image: capturedImage,
      key: appealKey,
      // 类别：被拦的是「分心内容」，用户申诉它是「非分心内容」。
      // 网页申诉只改这一页的放行结论，不改站点性质；这两列记的就是这层含义。
      oldCat: 'distract',
      wantCat: appealKind === 'distract' ? 'distract' : 'ok',
    });
    if (!r) {
      a.send.disabled = false;
      return setAppealMsg(extGone
        ? '扩展已更新，请刷新当前页面后再申诉。'
        : '无法连接 Foxus 本地服务，请确认 Foxus 正在运行后重试。', 'err');
    }
    if (r.code === 'appeal-cap') {
      a.send.disabled = false;
      setAppealMsg('');
      showAppealCap(r.dialog);
      return;
    }
    if (r.error) {
      a.send.disabled = false;
      return setAppealMsg(r.error, 'err');
    }
    if (r.accepted) {
      // 后台已经把结论写进设置并推给了服务；这里就地把它记进内存，
      // 下一次判定（run(true)）立刻按新结论放行。
      // 键用的是提交那一刻算的 appealKey —— 不等服务端回话期间地址可能已经变了
      // （SPA 站内跳转），那时再算 pageKey() 存的就不是被申诉的那一页了。
      settings.pageVerdicts = {
        ...(settings.pageVerdicts || {}),
        [appealKey]: r.verdict,
      };
      // 两端使用同一句文案
      setAppealMsg('已采纳，稍后自动解除遮罩。', 'ok');
      setTimeout(() => {
        closeAppeal();
        hideMask();
        lastVerdict = null;
        halted = false;
        run(true);              // 重判一趟 —— 新结论会当场放行
      }, 2500);
    } else {
      // 驳回：反馈条不重复，原因与下一步统一放在驳回块
      a.send.disabled = false;
      setAppealMsg('');
      showReject(r.why);
    }
  }

  /* --------------------------------------------------------------
   * 申诉驳回后的出口
   *
   *   · 不提供改名单的按钮：加白/加黑会让「申诉」与「改名单」的职责混在一起；
   *   · 也不再提供「今天先放它走」按钮 —— 主卡上本来就有四档临时放行，
   *     申诉页里再放一个只有 3 分钟的按钮是重复且误导。
   * 现在驳回只显示原因，并提示"请先取消申诉，再选择「临时放行」"（见 reject-panel）。
   * -------------------------------------------------------------- */

  /* --------------------------------------------------------------
   * 遮罩期间的输入隔离
   *
   * 盖一层只解决"看不见"。滚轮和键盘照样喂给后面的页面：
   * 滚轮是滚动，空格是"播放/暂停"（视频站都这么定义）加翻页，
   * 方向键、字母键是站点自己的快捷键 —— 于是用户一边被拦着，
   * 一边还能把后面的视频翻来翻去、用空格让它接着放。
   *
   * 所以遮罩一显示就把这些输入吃掉。只吃不带修饰键的按键：
   * 带 Ctrl / Alt / Meta 的和 F1–F12 一律放过 —— 那些是浏览器自己的快捷键
   * （关标签页、刷新、开发者工具），网页本来也无权拦。
   * -------------------------------------------------------------- */

  /** 遮罩现在是不是真的盖着（halted 只代表"判定为拦截"，遮罩可能刚被撤掉）。 */
  function maskUp() {
    return !!(halted && maskEls && maskEls.mask.isConnected && maskEls.mask.style.display !== 'none');
  }

  /**
   * 事件是不是发生在我们自己的面板/遮罩上。
   *
   * 监听器挂在 window 上，事件从 shadow root 里出来时 target 会被换成宿主节点，
   * 所以只能拿宿主对 —— 判断依据就是它的 id。
   */
  function inOurUI(e) {
    return !!(e.target && e.target.id === ROOT_ID);
  }

  /**
   * 事件是不是发生在申诉面板里。
   *
   * 申诉面板比遮罩高，内容超出屏幕时必须能滚。而下面的输入隔离会把滚轮
   *   一并吃掉；面板内容超出屏幕时，底部按钮会被挡在视口外，无法滚动即无法点击。
   *   所以面板内的滚轮/触摸放行，遮罩本身（面板之外）照旧拦住页面滚动。
   *
   * 判据用 composedPath：事件从 shadow root 里出来时 `target` 会被换成宿主节点，
   * 只看 target 分不出"遮罩"还是"面板里的某个子节点"。
   */
  function inAppealBox(e) {
    let path = [];
    try { path = (e.composedPath && e.composedPath()) || []; } catch { path = []; }
    return path.some(n => n && n.classList && n.classList.contains('appealbox'));
  }

  function blockInput(e) {
    // 遮罩盖着时拦；截图倒计时期间遮罩可能临时藏了一帧，但页面**仍然锁着**
    if (!maskUp() && !capturing) return;
    // 申诉面板内的滚动放行（截图倒计时期间除外：那一帧要保持不动）。
    if (!capturing && inAppealBox(e)) return;
    e.preventDefault();
    // 同层的其他监听器也一并停掉：行为采集那几个同样挂在 window 上，
    // 被拦住的时候不该还把滚动和点击记成"用户在浏览"。
    e.stopImmediatePropagation();
  }

  // 滚轮和触摸：不拦的话，光标搁在遮罩上滚，滚的是后面那一页
  for (const ev of ['wheel', 'touchmove']) {
    window.addEventListener(ev, blockInput, { passive: false, capture: true });
  }

  // 鼠标中键。Windows 上中键会进入"自动滚动"模式，之后光移动鼠标就能滚页面 ——
  // 那条路不发滚轮事件，上面那个拦不住。
  window.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 1) return; // 只吃中键，左右键照常（遮罩上的按钮要点）
      blockInput(e);
    },
    { passive: false, capture: true }
  );

  // 键盘：遮罩上那几个放行按钮要用键盘能点到（Tab 切过去 + 回车/空格），
  // 所以焦点在我们自己界面上时不吃；Tab / Esc 也放过 —— Tab 被吃了的话，
  // 焦点在页面里的用户就永远 Tab 不到那几个按钮上。
  const PASS_THROUGH_KEYS = new Set(['Tab', 'Escape']);

  window.addEventListener(
    'keydown',
    (e) => {
      if ((!maskUp() && !capturing) || inOurUI(e)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (PASS_THROUGH_KEYS.has(e.key) || /^F\d+$/.test(e.key)) return;
      blockInput(e);
    },
    { passive: false, capture: true }
  );

  // 截图倒计时期间**页面不可操作**，与桌面端一致：滚动同样禁用。
  // 点进链接就换了页面，截出来的不是被拦的那一页，等于把截图当成入口用。
  // 自己那两枚按钮（立即截取 / 取消）住在 shadow root 里，事件会被改写成宿主，
  //   `inOurUI` 认得出来，所以照常能点。
  window.addEventListener(
    'click',
    (e) => {
      if (!capturing || inOurUI(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    { passive: false, capture: true }
  );

  /* ==================================================================
   * 行为采集
   *
   * **这一版只采集、只显示，不参与判断。**
   *
   * 理由：阈值现在拍脑袋定一定是错的。"滑多久算漫无目的"要看真实数据 ——
   * 你自己正常浏览时滑多久、摸鱼时滑多久，找到那个分界点再定。
   * 先采集几天，比先写一个猜的阈值靠谱得多。
   *
   * 采集的都是浏览器原生信号，不花钱、不联网、不需要 AI。
   * ================================================================== */

  const behavior = {
    pageSince: Date.now(), // 当前这条内容是什么时候就位的
    firstScrollAt: 0, // 这一页上第一次滚动发生在什么时候；0 = 还没滚过
    hiddenMsAtFirstScroll: 0, // 第一次滚动那一刻，页面已经"在后台"挂了多久
    scrollCount: 0,
    opens: 0, // 点开过多少条内容
    edited: false, // 有没有在输入框里打过字
    searched: false, // 有没有提交过搜索
    lastNudgeAt: 0, // 上一次因为"滑够了"催判定的时刻（0 = 还没催过）。节流用，见 maybeNudgeJudgment
  };

  /**
   * "累计滚动"计时（秒）：**从这一页第一次滚动那一刻起，时间一直走**，
   * 你停手不滚了它照样走。
   *
   * 注意它既不是"每段滑动时长加起来"，也不是"最长的那一段"。
   * 后两种都试过，都不对：滑一下、看两眼、再滑一下，手指头一共动了多久
   * 说明不了什么；要判"人是不是在这儿磨时间"，看的是**从你动手那一刻起过了多久**。
   *
   * 两处特殊处理：
   *   · **页面在后台的那段时间要扣掉**（跟"停留"同一个口径）。不扣的话，
   *     你切走去干别的十分钟再回来，一进页面就直接被拦。
   *   · 没滚过就是 0 —— 干坐着不涨，不能让"停留"冒充"滚动"。
   *
   * 扣的后台时间是从**第一次滚动那一刻**起算的，不是从页面加载起算：
   * 加载完先切走十分钟、回来才开始滚，那十分钟不算数
   * （就是 hiddenMsAtFirstScroll 存的那个数）。
   */
  function scrollSeconds(now) {
    if (!behavior.firstScrollAt) return 0;
    const awayNow = hiddenMs + (hiddenSince ? now - hiddenSince : 0);
    const away = awayNow - behavior.hiddenMsAtFirstScroll;
    return Math.max(0, Math.round((now - behavior.firstScrollAt - away) / 1000));
  }

  /**
   * 页面在后台待了多久。
   *
   * 这个必须扣掉。原来"停留时长"就是墙上时钟的差值 —— 页面切到后台挂着，
   * 人早就走了，这个数字照样一秒一秒涨。涨到几分钟之后，AI 看到"停留 137 秒
   * 没有任何操作"，很合理地判成"无目的浏览"，于是把你拦在门外 ——
   * 而你只是把它晾在那儿去干别的了。
   */
  let hiddenSince = 0;
  let hiddenMs = 0;

  /**
   * 离开页面 → 把「累计滚动」清零。
   *
   * 起因：`scrollSeconds` 的口径是"从第一次滚动那一刻起，时间一直走"（只扣后台时间）。
   * 于是**切走再回来、地址没变**时，累计值接着涨 —— 在同一个首页待得越久越容易被判
   * "无目的刷"。用户在探针里连着 8 次把这个拦截改判成放行，备注写得很直接：
   *   「退出去再进来你得重置累计滚动次数」「离开了页面，累计滚动时长归零」。
   *
   * 只清滚动相关的三个数：停留时长、点开、搜索这些不动 —— 它们是"这一页发生了什么"，
   * 不代表"人还在这儿磨时间"。
   */
  function resetScrollAccum() {
    if (!behavior.firstScrollAt && !behavior.scrollCount) return;
    behavior.firstScrollAt = 0;
    behavior.hiddenMsAtFirstScroll = 0;
    behavior.scrollCount = 0;
    behavior.lastNudgeAt = 0;
  }

  function noteVisibility() {
    if (document.hidden) {
      if (!hiddenSince) hiddenSince = Date.now();
      flushVisit(Date.now(), true); // 网页访问段：离开前台就结束
      resetScrollAccum();          // 离开页面：累计滑动从头算
    } else {
      if (hiddenSince) {
        hiddenMs += Date.now() - hiddenSince;
        hiddenSince = 0;
      }
      // 回前台（含"加载时就在后台标签页里"那种）：从这里开始计时
      if (isForegroundPage() && !visit) startVisit();
    }
  }
  document.addEventListener('visibilitychange', noteVisibility);
  // 切到别的应用（标签页仍然"可见"，只是窗口失去焦点）也算离开页面 —— 同一个口径。
  window.addEventListener('blur', () => {
    flushVisit(Date.now(), true);   // 访问段按"前台"算：浏览器失焦就结束
    resetScrollAccum();
  });

  function resetBehavior() {
    behavior.pageSince = Date.now();
    behavior.firstScrollAt = 0;
    behavior.hiddenMsAtFirstScroll = 0;
    behavior.scrollCount = 0;
    behavior.opens = 0;
    behavior.edited = false;
    behavior.searched = false;
    behavior.lastNudgeAt = 0;
    // 换内容了，后台时间也重新起算 —— 它和 pageSince 是配套的
    hiddenMs = 0;
    hiddenSince = document.hidden ? Date.now() : 0;
  }

  /**
   * 最近一次**真人操作**的时刻。
   *
   * 为什么要它：`scroll` 事件本身分不清是谁发出来的 —— 轮播图、虚拟列表补位、
   * 对话页自动滚到底、信息流加载完校正位置，都会发 scroll。这些页面只要开着，
   * `scrollCount` 就会涨、`firstScrollAt` 就会被立起来，五秒后直接判成
   * 「首页连续滚动 5 秒，未搜索、未点开」——**而用户一次都没滚过**。
   * （跑批打开的测试页两秒不到就被盖住，就是这条。）
   *
   * 真人的滚动一定伴随输入事件：滚轮 / 触摸 / 按键 / 拖滚动条时的鼠标移动。
   * 所以只认"两秒内有过输入"的 scroll —— 两秒留给惯性滚动和拖滚动条的慢动作。
   */
  const SCROLL_INPUT_WINDOW_MS = 2000;
  const INPUT_EVENTS = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'mousedown', 'mousemove', 'keydown'];
  let lastUserInputAt = 0;
  function noteUserInput() { lastUserInputAt = Date.now(); }
  /** 给一个文档挂上"有人在操作"的信号。事件不跨文档，同域 iframe 各挂一份（见 watchIframes）。 */
  function watchUserInput(target) {
    for (const ev of INPUT_EVENTS) target.addEventListener(ev, noteUserInput, { passive: true, capture: true });
  }
  watchUserInput(window);

  /** 记一次滚动。主框架和同域 iframe 共用它 —— iframe 那边见 watchIframes。 */
  function onScroll() {
    const now = Date.now();
    // 不是人滚的 → 不算（见上面 lastUserInputAt 那段）
    if (now - lastUserInputAt > SCROLL_INPUT_WINDOW_MS) return;
    behavior.scrollCount++;
    // 第一次滚动 → 立起计时起点。顺手记下"此刻页面已经后台挂了多久"，
    // 之后算累计滚动时要把它扣掉（见 scrollSeconds）。
    if (!behavior.firstScrollAt) {
      behavior.firstScrollAt = now;
      behavior.hiddenMsAtFirstScroll = hiddenMs + (hiddenSince ? now - hiddenSince : 0);
    }
    maybeNudgeJudgment(now);
  }

  // capture 是为了连元素内部的滚动也收到（滚动事件本身不冒泡）
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });

  window.addEventListener('pagehide', () => {
    flushVisit(Date.now(), true);
  });

  /* ── 网页访问段──────────────────────────────────────────
   *
   * 一行 = 一次连续的前台网页访问的一段。和上面的 web span 分开：
   *   · span：页面可见就计时，记滚动/搜索，按 60 秒切；
   *   · visit：只有**浏览器窗口在前台**（可见 + 有焦点）才计时，给 Day 用来归属情节。
   *
   * 500ms 是**检查间隔**，不是写盘间隔：状态没变不写。
   * 切段条件：离开前台 / 换 URL / 60 秒心跳 / 页面卸载。
   * 同一次访问被心跳切开的多行共用 `visitId`，`seq` 递增，只有 `final=1` 是真结束。
   */
  const VISIT_CHECK_MS = 500;
  const VISIT_HEARTBEAT_MS = 60000;
  let visit = null;   // { id, seq, startAt, url, host, title, verdict }
  // 浏览器窗口这一段连续前台的起点：可见 + 有焦点时设置，
  // 失焦 / 隐藏时清零。页面内换 URL / 标题不重置。
  // 它**不是**网页判定行的 `fgAt` —— 网页行取**访问段**的 `startAt`（见 pageFgAt）。
  //   这里只用于"刚进入前台、访问段还没开"那一刻的兜底。
  let fgSessionAt = 0;
  // 最近一个**访问段**的起点（**内存变量，不是落盘字段**）。含义与
  // `-web-visits` 那几行的 `startAt` 相同：换 URL / 标题会换段，60 秒心跳也会
  // 产生新的一段（`visit.startAt` 前移），这里跟着它走。
  // 为什么要单独记：离开前台后 `visit` 被清掉，而迟到结论仍要写回原段。
  let lastVisitStartAt = 0;
  /** 网页判定行的 `fgAt`：这条判定所属**前台目标段**的起点。
   *  段 = 同一页面（URL + 标题）；换 URL / 标题才重置，60 秒心跳与结论变化都不动。 */
  function pageFgAt() {
    return Math.max(lastVisitStartAt, fgSessionAt) || 0;
  }
  // 当前页面最后一次**结论**的快照（reportJudgement 里更新）。访问段只认同 URL 的。
  let lastVisitVerdict = null;

  function currentVisitVerdict(url) {
    return lastVisitVerdict && lastVisitVerdict.url === url ? lastVisitVerdict : null;
  }
  function verdictSig(v) {
    if (!v) return '';
    return [v.action, v.d, v.c, v.by, v.why, v.cached ? 1 : 0].join('|');
  }

  /**
   * 报给流水 / 访问段的标题。
   *
   * `document.title` 为空时用地址兜底。为什么需要：
   *   · 本地文件（尤其 Edge / Chrome 的 PDF 查看器）没有 `document.title`，
   *     浏览器只是拿文件名当标签页 / 窗口标题；
   *   · 没有写 `<title>` 的本地开发页面，标签页显示的是地址。
   * 判定行和访问段的标题一空，Day 就没法把它挂到情节上：
   * `episode-classify` 的 `bestUrlFrom` 按标题给情节补 `epUrl`，补不上就只能退回
   * `linkPage` 的标题匹配，而那边空标题直接跳过 —— 整段判定变成"没有记录"。
   * 只对本地场景兜底；普通网页保持原样（标题空是页面自己的事）。
   */
  function reportTitle() {
    const t = String(document.title || '').trim();
    if (t) return t;
    try {
      const u = new URL(location.href);
      if (u.protocol === 'file:') {
        const name = decodeURIComponent(u.pathname.split('/').pop() || '');
        if (name) return name;
      } else if (isLocalDevHost(u.hostname)) {
        const s = (u.host + u.pathname).replace(/\/+$/, '');
        if (s) return s;
      }
    } catch { /* 地址坏了就不兜底 */ }
    return '';
  }

  function startVisit(now = Date.now(), resetAnchor = true) {
    const url = stripTracking(location.href);
    // 目标段起点：只有换 URL / 标题（新的一段前台目标）才重置。
    // 结论变化也会开一条新的访问段行（快照要分开），但**不是新目标**，锚点不动。
    if (resetAnchor) lastVisitStartAt = now;
    visit = {
      id: `${now}-${shortHash(url)}`,
      seq: 1,
      startAt: now,
      url,
      host: location.hostname || '',
      title: reportTitle(),
      verdict: currentVisitVerdict(url),
      // 站点类别快照（P1-6）：**起这段时**这个站是什么性质。
      // 一次访问被心跳切成几行时共用同一个值 —— 中途改分类不影响已经开始的这段。
      siteKind: siteKindSnapshot(),
    };
  }

  function sendVisit(v, leaveTs, final) {
    const vd = v.verdict || null;
    const msg = {
      // `startAt` = 段起点；`writtenAt` = 这一行写入文件的时刻。
      startAt: v.startAt,
      writtenAt: Date.now(),
      leaveTs,
      visitId: v.id,
      seq: v.seq,
      title: v.title,
      url: v.url,
      host: v.host,
      siteKind: v.siteKind || '',
      final: final ? 1 : 0,
      // 结论快照：没有判定就都空着。
      pageAction: vd ? vd.action : '',
      pageD: vd && vd.d != null ? vd.d : null,
      pageC: vd && vd.c != null ? vd.c : null,
      decidedAt: vd ? (vd.at || 0) : 0,
      // 依据：取代 pageBy / pageWhy / pageCached。
      // 本地文件、本地开发地址与休眠这三档压根不会有结论快照，单独给。
      // 本地开发地址也要走 `local-file`：只判 `file:` 的话，
      //   `localhost` / `127.x` 的访问段会写成 `no-verdict`，Day 继承不到「工作」。
      basisTrace: (location.protocol === 'file:' || isLocalDevHost(location.hostname))
        ? mkBt(pageBt({ localFile: true }))
        : !judgeModeOn()
          ? mkBt(pageBt({ modeOff: true }))
          : (vd && vd.bt) ? vd.bt
          : mkBt(pageBt({ noVerdict: true })),
    };
    try {
      chrome.runtime.sendMessage({ type: 'report-visit', visit: msg }, () => {
        void chrome.runtime.lastError;      // 后台没起来就算了
      });
    } catch { /* 扩展重载那一瞬没有 runtime */ }
  }

  function flushVisit(now = Date.now(), final = true) {
    if (!visit) return;
    if (now <= visit.startAt) { if (final) visit = null; return; }
    sendVisit(visit, now, final);
    if (final) {
      visit = null;          // 段起点留在 lastVisitStartAt：迟到结论仍要写回这一段
      return;
    }
    // 心跳切段：同一次访问继续，seq+1，快照换成当前页面状态。
    // 只前移 `visit.startAt`（这一条续行的起点），**不动** `lastVisitStartAt`。
    visit.seq++;
    visit.startAt = now;
    visit.url = stripTracking(location.href);
    visit.host = location.hostname || '';
    visit.title = reportTitle();
    visit.verdict = currentVisitVerdict(visit.url);
  }

  function checkVisit(now = Date.now()) {
    const fg = isForegroundPage();
    if (!fg) { fgSessionAt = 0; if (visit) flushVisit(now, true); return; }
    // 浏览器窗口刚开始前台 → 记为会话起点，并立刻写一条会话起始行。
    // 页面内换 URL / 标题 / 结论都**不**重置它。
    if (!fgSessionAt) {
      fgSessionAt = now;
      reportPageSession();
    }
    if (!visit) { startVisit(now); return; }
    const url = stripTracking(location.href);
    if (url !== visit.url) {
      // URL 变了：旧访问段按检测到的时刻结束（最多晚 500ms），新开一段。
      flushVisit(now, true);
      startVisit(now);
      return;
    }
    // 标题变了也切段：标题是情节身份的一部分，
    // 同 URL 但标题换了（个人中心换页、站内弹层、未读计数）不能混在同一段里。
    if (reportTitle() !== visit.title) {
      flushVisit(now, true);
      startVisit(now);
      return;
    }
    // 结论变了也切段：一段只能有一个结论快照（pageAction / 分数 / decidedAt）。
    // 旧=null、新=有结论 属于**首次填充**，不切段：否则页面打开后第一次判定到达时
    //   会留下一条亚秒级的 no-verdict 前缀。
    //   旧、新都有结论且不同，才是真正的结论变化，必须切段。
    const curVerdict = currentVisitVerdict(visit.url);
    if (!visit.verdict && curVerdict) {
      visit.verdict = curVerdict;
    } else if (verdictSig(curVerdict) !== verdictSig(visit.verdict)) {
      flushVisit(now, true);
      // 结论变化只切访问段行（快照要分开），**不是新的前台目标** → 锚点不动。
      startVisit(now, false);
      return;
    }
    if (now - visit.startAt >= VISIT_HEARTBEAT_MS) flushVisit(now, false);
  }

  setInterval(() => { try { checkVisit(Date.now()); } catch { /* 不让状态机拖垮页面 */ } },
    VISIT_CHECK_MS);

  // 锁屏：扩展后台监听 chrome.idle 的 locked 状态，广播过来强制结算。
  // 锁屏不一定触发 blur/visibilitychange（尤其浏览器在前台时），不能只靠页面事件。
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      // 后台换了数据根：本地存储已清空并重新拉过设置。
      // 本页内存里的旧设置、结论缓存、计数都要丢掉，再按新根重判一次。
      if (msg.type === 'root-changed') {
        settings = { ...DEFAULT_SETTINGS };
        verdictCache = {};
        lastCacheNote = '本次：还没判过';
        pageStats = { day: todayKey(), map: {} };
        tally = { day: '', calls: 0, hits: 0, cached: 0, ok: false };
        halted = false;
        lastVerdict = null;
        renderedKey = '';
        hideMask();
        loadSettings().then(() => {
          loadVerdictCache(() => {
            loadPageStats();
            refreshTally();
            if (document.visibilityState === 'visible') run(true, { repaint: true });
          });
        });
        return;
      }
      // 后台想知道这个标签页有没有内容脚本在管访问段：有就不重复记。
      if (msg.type === 'visit-ping') {
        sendResponse({ ok: true, visit: !!visit });
        return;
      }
      if (msg.type === 'system-locked') flushVisit(Date.now(), true);
      if (msg.type === 'pass-ended') {
        // 后台通知：临时放行到期（页面可能刚从冻结恢复）。
        // 前台重判（读结论仓库）；后台直接拦截，等回到前台再判。
        handleTempPassEnd();
      }
    });
    // 告诉后台"内容脚本已就位"：它可能刚为本标签页起了后台访问段，要停掉。
    chrome.runtime.sendMessage({ type: 'visit-hello' }, () => {
      void chrome.runtime.lastError;
    });
  } catch { /* 没有 runtime 就算了 */ }

  /**
   * 给同域 iframe 里的文档补上事件监听：滚动，以及 play / playing。
   *
   * **事件不跨文档边界。** 内容在 iframe 里的站点（网易云音乐这类），
   * 主框架一个事件都收不到：
   *   · 收不到滚动 → 面板上"滚动 0 次"永远不动，而"无目的地刷"那条规则
   *     唯一的判据就是它；
   *   · 收不到播放 → 站点自己把播放恢复时按不住，表现就是"画面挡住了，歌还在唱"。
   * 上面那些 capture:true 只能穿透同一棵文档树里的元素，穿不过 iframe 的边界。
   *
   * 同域 iframe 的文档能读、也能挂监听；跨域的读不到，跳过（浏览器不允许，
   * 没有别的办法）。挂在每秒那个循环里，因为 iframe 是页面自己加载的、
   * 什么时候出现说不准；WeakSet 保证同一个文档只挂一次。
   */
  const watchedFrames = new WeakSet();

  function watchIframes() {
    for (const f of document.querySelectorAll('iframe')) {
      let d = null;
      try {
        d = f.contentDocument;
      } catch {
        continue;
      }
      if (!d || watchedFrames.has(d)) continue;
      watchedFrames.add(d);
      d.addEventListener('scroll', onScroll, { passive: true, capture: true });
      watchUserInput(d);        // 滚轮/拖动发生在 iframe 里，主框架收不到（见 onScroll 上面那段）
      // play / playing 同样不冒泡，挂捕获阶段收得到 —— 和主文档那边一个道理，
      // 用来按掉"站点自己把播放又恢复了"那种情况（guardMedia 里会先看拦没拦）。
      for (const ev of ['play', 'playing']) {
        d.addEventListener(ev, guardMedia, true);
      }
    }
  }

  window.addEventListener(
    'click',
    (e) => {
      const t = e.target;
      if (t && t.closest) {
        const a = t.closest('a[href]');
        if (a) behavior.opens++;
        // 点了一个"长得像搜索"的按钮
        if (looksLikeSearch(t.closest('button, [role="button"], input[type="submit"], a'))) {
          behavior.searched = true;
        }
      }
    },
    { passive: true, capture: true }
  );

  // 在输入框里打了字 —— 这是"有目的而来"的早期信号
  window.addEventListener(
    'input',
    (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && !t.readOnly) {
        behavior.edited = true;
        if (looksLikeSearch(t)) behavior.searched = true;
      }
    },
    { passive: true, capture: true }
  );

  window.addEventListener(
    'submit',
    () => {
      behavior.searched = true; // 表单提交多半就是搜索
    },
    { passive: true, capture: true }
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter') return;
      const t = e.target;
      if (t && looksLikeSearch(t)) behavior.searched = true; // 搜索框里回车
    },
    { passive: true, capture: true }
  );

  /** 这个东西看起来是不是搜索框 / 搜索按钮。 */
  function looksLikeSearch(el) {
    if (!el || !el.getAttribute) return false;
    const s = [
      el.tagName,
      el.type,
      el.name,
      el.id,
      el.className,
      el.getAttribute('placeholder'),
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
    ].join(' ');
    return /search|搜索|sousuo|query|keyword|sougou|ss_/i.test(String(s));
  }

  /** 取一份当前的行为快照。滑动时长按"段"算，不是累计 —— 累计的话刷一小时就爆表了。 */
  function behaviorSnapshot() {
    const now = Date.now();
    // 后台待着的时间全扣掉，正在后台的话连当前这一段也扣
    const away = hiddenMs + (hiddenSince ? now - hiddenSince : 0);
    return {
      dwell_time: Math.max(0, Math.round((now - behavior.pageSince - away) / 1000)),
      scroll_time: scrollSeconds(now), // 累计滑了多久（不是最长的那一段，见 scrollSeconds）
      scroll_events: behavior.scrollCount,
      opened: behavior.opens,
      searched: behavior.searched,
      edited: behavior.edited,
      is_visible: !document.hidden,
      is_playing: collectMedia('video, audio').some((m) => !m.paused && !m.ended),
    };
  }

  /* ==================================================================
   * 换内容 → 行为数据归零
   *
   * 判据是"去掉跟踪参数之后的地址变了没"，不是"地址变了没"。两个理由：
   *   一、一次导航会被好几个信号重复报（桥接层的 pushState、每秒兜底比对），
   *       比干净地址就能认出来是同一个，不会把计时一路往后推；
   *   二、B站播放时一直往地址里塞播放进度、来源这类参数，那些不算换内容 ——
   *       拿它们重置的话，同一条视频会被记成好几条。
   *
   * 这里原来还兼着「验证记录」的计时起点（随浏览器测试功能一起删除），
   *   现在只剩行为数据归零这一件事。
   * ================================================================== */

  // 记住"当前这个页面"的干净地址。必须先填上：页面加载完之后，单页应用常常
  // 还会再调一次 replaceState 整理地址，那时要是还空着就会被当成"换内容了"。
  let verifyUrl = stripTracking(location.href);

  function verifyReset() {
    const clean = stripTracking(location.href);
    if (clean === verifyUrl) return;
    verifyUrl = clean;
    // 行为数据也在这里归零。
    // **只跟着地址走，不跟着内容指纹走**：行为数据挂在"指纹变了"上时，
    //   信息流页面的指纹会随加载新内容跳变，出现"停留 2 秒却滚了 102 次"
    //   这类矛盾数字（停留被反复清零、滚动次数却累积）。
    //   两者同生共死：面板写"停留 N 秒"时，AI 收到的也是同一个 N。
    resetBehavior();
  }

  /* ── 把这一页的判定报给本地服务────────────────────────
   *
   * 为什么要报：桌面端那份「判定流水」里，浏览器窗口永远只能写一行
   * "浏览器，归插件管" —— 按分工它不判网页。网页的判定**只有这里知道**，
   * 不报上去，用户在流水里就看不到"浏览器里刚才在干什么"：桌面端的浏览器行只写
   * "浏览器，归插件管"，网页判定只有内容脚本知道。
   *
   * 只在**开了专注模式**时报：没开时那条"全部放行"不是判定结果，报上去全是噪音。
   * 同一页、同一条结论 5 分钟内只报一次：单页应用内容一变就重判一次，
   *   每次都报的话，一个信息流页面会填满流水（与桌面端去重口径一致）。
   * 报上去的是**结论**（放/拦 + 理由 + 域名），不是页面内容 —— 正文一个字都不传。
   */
  const PAGE_REPORT_GAP_MS = 5 * 60 * 1000;
  const pageReported = new Map();      // 页面 key + 结论 → 上次报的时刻

  // 会话起始行：浏览器窗口开始前台的那一刻写一条判定行。
  // 不做 30 秒去重 —— 每一次「切到这个窗口」都该有一条。
  // 本地文件 / 本地开发地址的结论是**确定性规则**（本地文件按工作算），
  //   会话起点直接写成结论行，而不是 pending 占位；否则这类页面回到前台
  //   且未重新判定时，Day 拿不到任何依据。
  //   普通网页仍然写占位会话行：判定还没发生，不能瞎写结论。
  function reportPageSession() {
    if (!judgeModeOn()) return;
    const url = stripTracking(location.href);
    const key = 'page\u0000' + location.hostname + '\u0000' + url.slice(0, 200);
    const local = location.protocol === 'file:' || isLocalDevHost(location.hostname);
    try {
      if (local) {
        chrome.runtime.sendMessage({
          type: 'report-judgement',
          rec: {
            fgAt: pageFgAt(),
            // 调用点只在 `checkVisit` 确认前台之后。
            fgSeen: 1,
            host: location.hostname, url, title: reportTitle(), key,
            masked: false, action: 'pass',
            rule: '本地文件，按工作算', reason: '',
            basisTrace: mkBt(pageBt({ localFile: true })),
            d: null, c: null, cat: '', siteKind: siteKindSnapshot(),
            cid: '', callTs: 0,
          },
        }, () => { void chrome.runtime.lastError; });
        return;
      }
      chrome.runtime.sendMessage({
        type: 'judge-pending',
        rec: {
          host: location.hostname, url, title: reportTitle(), key,
          writtenAt: Date.now(), fgAt: pageFgAt(),
          // 会话行也带前台快照：同样只在 `checkVisit` 确认前台后调用。
          fgSeen: 1,
          siteKind: siteKindSnapshot(), sessionStart: true,
          // 依据：会话起始行没有结论。
          // 改用 `session` —— 它不是排队，是会话开始。
          basisTrace: mkBt(pageBt({ session: true })),
        },
      }, () => { void chrome.runtime.lastError; });
    } catch { /* 扩展重载那一瞬没有 runtime */ }
  }

  // 判定发起时的占位上报（P3-9）：让流水里有一条"这一刻判过、结果还没回"。
  // 只走真调模型的路径（缓存/规则/限频都不写）；同一页 30 秒内只发一次。
  let lastPendingAt = 0, lastPendingKey = '';
  function reportPagePending(data) {
    if (!judgeModeOn()) return;
    // 只在前台发：这条占位行同时是"发起判定时用户在看这一页"的凭据，
    // 结论返回时若已切走，服务端靠它保留判定（P3-9）。
    if (!isForegroundPage()) return;
    const url = stripTracking(location.href);
    const key = 'page\u0000' + location.hostname + '\u0000' + url.slice(0, 200);
    const now = Date.now();
    if (key === lastPendingKey && now - lastPendingAt < 30000) return;
    lastPendingKey = key; lastPendingAt = now;
    const title = txt(data && data.fields && data.fields.title && data.fields.title.value)
      || reportTitle();
    try {
      chrome.runtime.sendMessage({
        type: 'judge-pending',
        rec: { host: location.hostname, url, title, key, writtenAt: now,
               fgAt: pageFgAt(),
               // 占位行只在前台发（见上面的 isForegroundPage 门禁），前台快照恒为 1。
               fgSeen: 1,
               siteKind: siteKindSnapshot(),
               // 依据：判定已发起、结论还没回。
               basisTrace: mkBt(pageBt({ queued: true })) },
      }, () => { void chrome.runtime.lastError; });
    } catch { /* 扩展重载那一瞬没有 runtime */ }
  }

  /**
   * 补全 basisTrace 的形状。
   * 扩展是独立脚本，不能 import shared/basis-trace.mjs，所以这里手写一份 ——
   *   **只补默认值，不做任何判断**：basis / basisWhy 由服务端算。
   * 出口没给 `bt` 时这里会产出空形状，服务端按 40 条全不命中兜底成
   *   `fallback-no-content`（不拒收）—— 看到它增多就说明有出口漏填了。
   */
  function mkBt(o) {
    const h = (o && o.hits) || {};
    return {
      btVersion: 2,
      btSide: 'page',
      hits: { user: h.user || null, builtin: h.builtin || null, rule: h.rule || null },
      call: (o && o.call) || 'none',
      reuse: (o && o.reuse) || 'none',
      subject: (o && o.subject) || '',
    };
  }

  /** 出口给的依据；用户按了「本次放行」时覆盖成一次放行。 */
  function basisOfVerdict(verdict, released) {
    const bt = verdict && verdict.bt;
    const u = bt && bt.hits && bt.hits.user;
    if (u && u.ruleId === 'user-release') return bt;   // 定时放行出口已经写好了
    if (released) return pageBt({ releasedOnce: true });
    return bt;
  }

  function reportJudgement(verdict, data, judgedFg) {
    // 判定模式关着时，整页放行不是判定结论，不往流水里写。
    if (!judgeModeOn()) return;
    if (!verdict || verdict.decision === 'ai') return;   // 'ai' = 还没拿到结论，不算判定
    // 判定发起时页面是否在前台：由 `run()` 在进入判定链路时取一次。
    // 不能在这里现取 `isForegroundPage()` —— 判定是异步的，用户切走往往就发生在
    //   判定进行中；报告时再取，正好把要救的那一行判成后台。服务端拿它当
    //   「没有占位行时的前台证据」，核对失败也保留（见 server.mjs 的 /api/decisions）。
    const fgSeen = judgedFg ? 1 : 0;
    const ai = (data && data.ai) || null;
    const ok = !!(ai && !ai.error);                      // AI 出错时分数和理由都不作数
    const block = verdict.decision === 'block';
    // **结论**和**动作**要分开报：你按了「本次放行」之后结论还是"该拦"，
    //   只是当前不拦。混成一个的话，流水会出现"拦"而页面实际在用户眼前 ——
    //   桌面端那份流水是两个字段分开的（类别 = 结论、判定 = 动作），照它来。
    // 「用户放行」有两条路：遮罩上按「本次放行」，以及定时的「放行 3/5/10 分钟」。
    // 两种都记成 mask-release：pass 只用于"不拦截的正常放行"。
    const released = (!!releasedKey && releasedKey === pageKey()) || verdict.released === true;
    // 拦截遮罩关着时，结论仍是"该拦"，但**没有实际拦截** —— `masked` 必须如实报 false，
    // 否则流水和 Day 证据会把"该拦却没拦"算成"拦了"。
    const maskOff = !blockMaskOn();
    const masked = block && !released && !maskOff;

    // 网页访问段的结论快照：每拿到一次网页结论就更新。
    // 放在 5 分钟上报去重**之前** —— 去重是流水的节流，不是结论的变化。
    const basisInput = basisOfVerdict(verdict, released);
    const basisTrace = mkBt(basisInput);
    lastVisitVerdict = {
      url: stripTracking(location.href),
      action: released ? 'mask-release' : (block ? 'mask' : 'pass'),
      d: Number.isFinite(verdict.d) ? verdict.d : (ok ? ai.distraction_score : null),
      c: Number.isFinite(verdict.c) ? verdict.c : (ok ? ai.confidence : null),
      // 依据：访问段结算时原样带给后台。
      bt: basisTrace,
      at: Date.now(),
    };

    // 这一条判定所属页面段的起点：同一个 URL 的两次判定，
    // 段起点不同 = 用户切走又切回，属于两段情节，两段都要落行；
    // 段内（60 秒心跳、结论变化）起点不动，节流照旧生效。
    const fgAt = pageFgAt();
    const sig = pageKey() + '|' + fgAt + '|' + verdict.decision + '|' + masked + '|' + (verdict.rule || '');
    const now = Date.now();
    const prev = pageReported.get(sig);
    if (prev && now - prev < PAGE_REPORT_GAP_MS) return;
    pageReported.set(sig, now);
    if (pageReported.size > 300) {
      for (const [k, t] of pageReported) if (now - t > PAGE_REPORT_GAP_MS) pageReported.delete(k);
    }

    const title =
      txt(data && data.fields && data.fields.title && data.fields.title.value) ||
      reportTitle();
    const url = stripTracking(location.href);
    try {
      chrome.runtime.sendMessage({
        type: 'report-judgement',
        rec: {
          // 这一行的 `fgAt` = 这条判定所属**前台目标段**（页面 = URL + 标题）的起点：
          // 换 URL / 标题才重置，60 秒心跳与结论变化都不动；
          // 结论晚到时页面可能已切走，这时用刚结束那一段的起点，不写 0。
          fgAt,
          // 判定发起时的前台快照：1 = 当时页面可见且有焦点。
          fgSeen,
          host: location.hostname,
          url,
          title,
          // 键只在服务端和界面上当"这是哪一行"用（网页行盖不了章、也申诉不了）。
          // 用干净地址而不是标题：标题会重名（一堆"首页"），地址不会。
          key: 'page\u0000' + location.hostname + '\u0000' + url.slice(0, 200),
          // 类别**不填**（网页不是软件，填了没信息量）；只报"这会儿到底拦没拦"，
          // 按了「本次放行」或拦截遮罩关着，都是没拦（见上面 released / maskOff）。
          masked,
          // 动作四值（P1-1）：结论该拦时区分「真遮了 / 用户放行 / 遮罩关闭」。
          action: released ? 'mask-release' : (block ? (maskOff ? 'mask-off' : 'mask') : 'pass'),
          rule: verdict.rule || '',
          reason: ok && ai.reason ? String(ai.reason) : '',
          // 依据：唯一的事实来源，取代 by / why / cached。
          basisTrace,
          d: (Number.isFinite(verdict.d) ? verdict.d
              : (ok ? ai.distraction_score : null)),
          c: (Number.isFinite(verdict.c) ? verdict.c
              : (ok ? ai.confidence : null)),
          cat: block ? 'page-block' : 'page-allow',
          // 站点类别快照（P1-6，）：判定当时生效的类别，随行落盘。
          // 之后用户改站点分类只影响新判定，不影响这一行的历史结论。
          siteKind: siteKindSnapshot(),
          // AI 那一趟的调用 id + 调用时刻：后台靠它把**最终拦没拦**补进 AI 总账
          //   （见 shared/ai-call-log.mjs 的"一次调用两行"）。AI 那一趟只知道分数，
          //   "放/拦"是这里按两道门槛定的 —— 不补的话总账里"判定"那一列时有时无。
          //   缓存命中的没有这两个（那种情况本来就没调模型，总账里也没有对应记录）。
          cid: (ai && ai.callCid) || '',
          callTs: (ai && ai.callTs) || 0,
        },
      }, () => { void chrome.runtime.lastError; });      // 后台没接就算了
    } catch { /* 后台没起来就算了 */ }
  }

  /* ==================================================================
   * 什么时候重新抓
   *
   * 三个环节：
   *   信号 → 事件驱动，不再每秒轮询问"变了吗"
   *   时机 → 等内容安静下来，而不是等一个固定时长
   *   去重 → 算内容指纹，同一条内容只认一次
   * ================================================================== */

  const QUIET_MS = 600; // 连续这么久没有结构变化，就认为内容到位了
  const HARD_CAP_MS = 2500; // 但最多等这么久 —— 页面要是一直在动（弹幕、行情），到点也得抓
  const BASE_GAP_MS = 3000; // 两次抓取之间的基础间隔
  // 流式页面（AI 回答、聊天消息、滚动加载）在硬上限到点时通常**只渲染了一半**。
  //   到点先看正文还在不在长 —— 还在长就再等一段，最多等 STREAM_MAX_WAIT_MS。
  //   起因是 DeepSeek 上同一条消息被判了两次（16:27 问题刚发出、回答还没出；16:29 回答已渲染），
  //   前一次花钱没换来任何新信息。
  const STREAM_STEP_MS = 2500;      // 还在长，就再等这么久
  const STREAM_MAX_WAIT_MS = 60000; // 最长回答约一分多钟；到点照抓，避免整页卡住
  const STREAM_GROW_CHARS = 40;     // 增长超过这么多字符才算"还在长"，抖动不算
  // 同一个页面地址两次判定之间至少隔 10 秒。
  //   起因：同一段对话在 16 秒里判了 3 次、天气页 6 秒里判了 2 次 —— 页面自己
  //   在换内容（流式回答、轮播条），每次换一块正文就换一次指纹。
  //   这不是"复用旧结论"，只是**限频**：间隔内的信号排队，到点后按那时的最新内容判一次。
  const MIN_JUDGE_GAP_MS = 10000;

  let quietTimer = null;
  let capTimer = null;
  let lastCollectAt = 0;
  let gapMs = BASE_GAP_MS;
  let sameFingerprintCount = 0;
  let waitStartedAt = 0;            // 这一轮"等安静"从什么时候开始
  let probeLen = 0;                 // 上一次探到的正文长度
  let lastRunKey = '';              // 上一次判定的页面地址
  let lastRunAt = 0;                // 上一次判定的时刻

  /** 页面当前可见正文的长度。只用来判"还在不在长"，不参与判定。 */
  function textLen() {
    try {
      const t = document.body && document.body.innerText;
      return t ? t.length : 0;
    } catch {
      return 0;
    }
  }

  /** 硬上限到点：还在长就再等一段，否则照抓。 */
  function onHardCap() {
    capTimer = null;
    if (halted) return;
    const len = textLen();
    const growing = len > probeLen + STREAM_GROW_CHARS;
    probeLen = len;
    if (growing && Date.now() - waitStartedAt < STREAM_MAX_WAIT_MS) {
      capTimer = setTimeout(onHardCap, STREAM_STEP_MS);
      return;
    }
    fireCollect();
  }

  function scheduleCollect(reason) {
    // 拦截生效后不再抓取、不再判定，**导航也不例外**。
    //   试过"导航时即使拦着也重判"，他否掉了：实测 b73 的节奏已经准
    //   （切新对话正文马上跟得上），不需要为这个再加一条路径 ——
    //   多一条路径就多一处"什么时候会重判"的心智负担，出了怪现象更难查。
    //   代价要说清：**正在拦截时在 SPA 里切页面，不会重判**（遮罩盖着，
    //     实际上也很难操作到页面上的导航；真导航会重新加载脚本，状态自然重置）。
    if (halted) return;
    if (!isForegroundPage()) return;     // 后台不排队，回到前台会补一次
    // 不需要页面内容的规则**不排队**：黑名单 / 白名单 /
    // 临时放行 / 工具站 / 直播 / 站点类别免判都是纯内存判断，命中就直接判。
    // 这些规则排在去抖之后时，fireCollect 的"正文仍在增长就再等 2.5 秒、最长 60 秒"
    // 保护会使活跃页面（网易云这类 SPA）上的黑名单也要等待十余秒。
    // 只在首次判定 / 导航 / 回到前台时抢跑：结构变动与滚动每秒能来八九次，
    //   每次都跑一遍直播检测这类 DOM 查询没必要。
    // 站点类别还没判过（needSiteKind）要异步问一次，不能在这里抢跑 —— 照旧走去抖。
    // 这里跳过的只是等待，规则本身 run() 开头会再算一遍（纯内存，可忽略）。
    if (reason !== 'mutation' && reason !== 'scroll') {
      const pre = rulesBeforeContent();
      const key = pageKey();
      // `key !== releasedKey`：本次放行的页面必须照常走去抖 —— 抢跑会绕过限频
      // 直接进 collect()，页面上每次结构变动都抓一次正文，白花钱。
      const blocked = pre && pre.decision === 'block' && key !== releasedKey;
      const free = pre && (!!pre.skipContent || pre.source === 'whitelist' || pre.why === 'temp-pass');
      if (blocked || free) {
        // 先把排队中的去抖计时器收掉，免得这一趟结束后又补一轮（只清计时器，不调 fireCollect）
        if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
        if (capTimer) { clearTimeout(capTimer); capTimer = null; }
        run(false);
        return;
      }
    }
    // 真正的导航要立刻恢复灵敏，不能被上一次的退避间隔压着 ——
    // 否则换了内容却要等 30 秒才抓，那是错的。
    if (reason === 'navigate') {
      sameFingerprintCount = 0;
      gapMs = BASE_GAP_MS;
    }
    // 只要还有新变化，安静计时就往后推 —— 等它安静下来
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(fireCollect, QUIET_MS);
    // 硬上限只在第一次排期时挂上，之后不再延后（流式页面由 onHardCap 续等）
    if (!capTimer) {
      waitStartedAt = Date.now();
      probeLen = textLen();
      capTimer = setTimeout(onHardCap, HARD_CAP_MS);
    }
  }

  function fireCollect() {
    if (quietTimer) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
    if (capTimer) {
      clearTimeout(capTimer);
      capTimer = null;
    }
    // 每次判定前先检查页面是否仍在增长。
    //   上一版只在"硬上限到点"时看一次，结果长回答变成了**每 10 秒判一次**的滴灌：
    //   10 秒限频到点就判一次，判完内容又长了，再等 10 秒再判……比原来还贵。
    //   现在把判据前移：只要正文还在增长，就一律不判，等到它停下来为止（最多 60 秒）。
    const len = textLen();
    if (!waitStartedAt) waitStartedAt = Date.now();
    const growing = len > probeLen + STREAM_GROW_CHARS;
    probeLen = len;
    if (growing && Date.now() - waitStartedAt < STREAM_MAX_WAIT_MS) {
      quietTimer = setTimeout(fireCollect, STREAM_STEP_MS);
      return;
    }
    const elapsed = Date.now() - lastCollectAt;
    if (elapsed < gapMs) {
      quietTimer = setTimeout(fireCollect, gapMs - elapsed);
      return;
    }
    // 同一地址 10 秒内最多判一次：期间攒下的变化合并成一次（到点按最新内容判）
    const key = pageKey();
    if (key === lastRunKey) {
      const wait = MIN_JUDGE_GAP_MS - (Date.now() - lastRunAt);
      if (wait > 0) {
        quietTimer = setTimeout(fireCollect, wait);
        return;
      }
    }
    lastRunKey = key;
    lastRunAt = Date.now();
    lastCollectAt = Date.now();
    waitStartedAt = 0;          // 这一轮结束，下一轮重新计等待预算
    run(false);
  }

  // 信号一：地址变了。桥接层把 pushState 包了一层，这里直接收事件。
  // popstate / hashchange 是浏览器原生事件，两边都听着，桥接层挂了也不至于全瞎。
  const onNavigate = () => {
    // SPA 换路由：先把**旧 URL** 的访问段结算掉，再按新地址重开计时。
    flushVisit(Date.now(), true);
    voidReleaseIfLeft(); // 站内跳走的那一刻就把「本次放行」作废，不能等重抓
    verifyReset(); // 换内容了，行为数据重新起表
    scheduleCollect('navigate');
  };
  window.addEventListener(CHANNEL + ':navigate', onNavigate);
  window.addEventListener('popstate', onNavigate);
  window.addEventListener('hashchange', onNavigate);

  // 信号二：页面结构变了。
  // 只看"元素的增删"，不看文字和属性变化 —— 计时器、播放进度条、动画
  // 改的都是文字，只盯增删就能把这类噪声自动滤掉，不然页面上永远有东西在动。
  let lastMutationNote = 0;
  function watchDom() {
    if (!document.body) return;
    new MutationObserver(() => {
      const now = Date.now();
      if (now - lastMutationNote < 120) return; // 高频页面限流，最多每秒八九次
      lastMutationNote = now;
      scheduleCollect('mutation');
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) watchDom();
  else document.addEventListener('DOMContentLoaded', watchDom);

  // 兜底的首次判定。在此之前，只有"变化信号"（结构变动 / 地址变 /
  // 标题变）才会触发抓取。于是一种页面会**一次都不判**：它在脚本挂上之前就渲染完了，
  // 之后不再变化、标题也稳定 —— 千问的对话页当场复现（同一标签页 16:55 的抓取报告
  // 有内容，判定流水里却一条都没有）。
  // 只排这一次，之后全靠信号；1.2 秒是等首屏渲染与懒加载稳定下来。
  setTimeout(() => scheduleCollect('init'), 1200);

  // 信号三（兜底）：每秒比对一次地址和标题。
  // 万一 pushState 补丁在某个站点失效（页面自己缓存了原函数、或者用了 iframe 之类），
  // 还有这条路。只比两个字符串，开销可以忽略。
  //
  // 两个要分开看：地址变了才是"换了一条内容"，重抓、重起计时；
  // 标题变了也重抓（单页应用常常只换标题不换地址），但**不能重起计时** ——
  // 页面加载过程中标签页标题从"哔哩哔哩"变成视频名，那是同一次导航里的中间状态，
  // 拿它当起点会把时延算少一大截。
  let lastSeenUrl = '';
  let lastSeenTitle = '';
  // 回到前台 → 补一次调度（后台期间一律不判，见 run() 里那道门槛）。
  // 到期时若因后台被暂扣拦截（passEndParked），回到前台先解除它并重判一次。
  // 两个事件都要听：切标签页只有 visibilitychange，切窗口只有 focus。
  function resumeFromPassEndPark() {
    if (!passEndParked || !isForegroundPage()) return false;
    passEndParked = false;
    halted = false;
    lastVerdict = null;
    run(false, { skipCache: false });
    return true;
  }
  document.addEventListener('visibilitychange', () => {
    if (isForegroundPage()) { if (!resumeFromPassEndPark()) scheduleCollect('focus'); }
    else flushConvFg();          // 切走时把前台计时落盘（对话页限频，见 tickConvFg）
  });
  window.addEventListener('focus', () => {
    if (isForegroundPage()) {
      if (resumeFromPassEndPark()) return;
      if (!visit) startVisit();
      scheduleCollect('focus');
    }
  });
  window.addEventListener('pagehide', flushConvFg);

  setInterval(() => {
    const url = location.href;
    const title = document.title;
    const first = lastSeenUrl === '';
    if (url !== lastSeenUrl) {
      lastSeenUrl = url;
      if (!first) {
        // 桥接层没接到 replaceState 时靠这条兜底：同样先按旧 URL 结算访问段。
        flushVisit(Date.now(), true);
        voidReleaseIfLeft();
        verifyReset();
        scheduleCollect('navigate');
      }
    } else if (title !== lastSeenTitle) {
      scheduleCollect('navigate');
    }
    lastSeenTitle = title;
    // 面板（或遮罩）被页面重渲染冲掉时补回来
    // 面板（或遮罩）被页面重渲染冲掉时补回来。
    // 必须加 hasRendered 判断 —— 否则"还没画过"会被当成"被冲掉了"，
    // 于是抢在结果出来之前先画一版空的，显示"抓取失败"。
    if (hasRendered && !document.getElementById(ROOT_ID)) {
      // 宿主被页面冲掉时，遮罩和面板一起没了 —— 两个都要补（原因见 guardRoot）。
      if (halted && lastVerdict) showMask(lastVerdict);
      if (panelEl && !panelEl.isConnected) render(lastData);
    }
    watchIframes(); // iframe 是页面自己加载的，什么时候出现说不准，每秒看一眼
    // 用户正在面板里选字时**不刷新那几行** —— 一秒一次的重画会把选区冲掉，
    //   否则选区会在重画时丢失。
    if (!hasPanelSelection()) {
      refreshBehaviorLine();
      refreshPassLine(); // 倒计时得每秒走，所以这个循环本身就是 1 秒一次
      refreshConvLine(); // 对话页限频的前台累计同样得每秒走
    }
    // 扩展刚被重载 → 已打开页面里的旧脚本成为孤儿。每秒检查一次，
    // 面板立即切换为「扩展失联」。
    if (!extGone && !extAlive()) markExtGone();
    guardMedia(); // 拦截期间兜一道：新起的播放、站点自己恢复的播放，重新按掉
    // 滚动计时到点没到点也要在这里查 —— 它是"从第一次滚动起一直走"的，
    // 用户滚一下就停手的话，滚动事件那边永远等不到那一刻（见 maybeNudgeJudgment）
    maybeNudgeJudgment();
    // 对话页限频的计时：只数**前台**停留的时间，见 tickConvFg
    tickConvFg();
  }, 1000);

  /* ==================================================================
   * 跑一趟
   * ================================================================== */

  let running = false;
  let rerunQueued = false;
  let rerunRepaint = false; // 排队那一趟要不要强制重画
  let rerunForce = false;   // 排队那一趟是不是用户主动触发（重抓排队时不能丢）
  let rerunFreshAi = false; // 排队那一趟要不要强制问一次模型（重抓排队时不能丢）
  // 整趟判定看门狗：采集 + AI + 收尾最多 35 秒。
  // 站点类别有自己的 10 秒上限，存储读取 3 秒，这里管的是它们之后的主链路。
  // `runSeq` 同时当“这一趟还有效”的令牌：超时后自增，仍在 await 的旧 run 回来也不会再画。
  let runSeq = 0;
  let runWatchdogTimer = null;
  function beginRunWatchdog(deadlineAt) {
    const id = ++runSeq;
    if (runWatchdogTimer) clearTimeout(runWatchdogTimer);
    const left = Number.isFinite(deadlineAt) ? Math.max(1000, deadlineAt - Date.now()) : RUN_DEADLINE_MS;
    runWatchdogTimer = setTimeout(() => {
      if (id !== runSeq) return;
      runSeq++;                    // 让旧 run 后续的 await 全部作废
      runWatchdogTimer = null;
      running = false;
      siteKindAsking = false;
      grabPending = false;
      grabQueued = false;
      grabResultData = null;
      grabHoldUntil = 0;
      rerunQueued = false;
      rerunRepaint = false;
      rerunForce = false;
      rerunFreshAi = false;
      halted = false;
      lastData = null;
      lastVerdict = null;
      renderedKey = '';
      lastError = '整趟判定超过 35 秒';
      lastCacheNote = '本次：判定超时（35 秒），已停止本次判定';
      render(null);
    }, RUN_DEADLINE_MS);
    return id;
  }
  function endRunWatchdog(id) {
    if (id !== runSeq) return;
    if (runWatchdogTimer) clearTimeout(runWatchdogTimer);
    runWatchdogTimer = null;
  }
  // "内容还没渲染出来"的重试计数：按页面地址计，换页归零。
  // 取不到正文时，是否已经为这一页等过一次。
  // 只等一次：等页面加载完成 600ms；之后无论有没有正文都照常判、照常入库。
  //   反复"暂缓→重试→再判"是闪烁和重复调 AI 的来源，整段逻辑已回退。
  let thinWaiting = false;
  // 对话页"等正文"的计数：最多等 8 次 × 700ms。
  let chatWait = 0;
  // 最近一次**有正文**时的结论。页面重载/切换会出现"标题还在、正文为空"
  // 的瞬间快照；这时候不判、直接沿用这一份，避免"内容没变却又调一次 AI"。
  let lastGoodVerdict = null;   // { key, at, verdict }
  // 沿用窗口与结论仓库同一个 TTL（默认 1 天，可在「限额管理」改）：
  // 同一会话只要最近判过且有正文，之后出现空快照就沿用，不重复调用 AI。
  // 对话页限频（**前台累计**）：
  // 同一会话**前台累计** 10 分钟才允许再判一次。
  // 按墙钟计算时，切走、最小化、关闭标签页期间时间仍在累计，回来刷新会显示
  //   "又被限频了"，而实际停留在该页的时间可能只有两分钟。
  //   实现只累计"这一页是前台"的秒数（判据同 isForegroundPage：可见 + 有焦点）。
  //   旧记录没有 `fg` 字段 → 从 0 开始累计（等于重新计时），不会卡死。
  const CONV_THROTTLE_MS = 10 * 60 * 1000;
  // 墙钟上限：前台累计不到 10 分钟、但**距上次判定已超过一小时**的结论不再沿用。
  // 10 分钟规则用于"同一段对话内不反复判"，此规则用于"间隔过久应重新判定"。
  const CONV_REUSE_MAX_MS = 60 * 60 * 1000;
  const CONV_FG_TICK_MS = 1000;
  const CONV_FG_FLUSH_MS = 5000;      // 每 5 秒落一次盘，别每秒写 storage
  let convFgKey = '';                 // 正在给哪个会话计时
  let convFgPending = 0;              // 还没落盘的前台毫秒
  let convFgFlushAt = 0;
  // 这一页是不是对话页 —— 由 run() 判一次（isChatPage 要扫 DOM，别每秒扫）
  let convPageFlag = false;
  // 已落盘的前台累计（毫秒）与"这个会话有没有判定记录"—— 面板那行实时计时用
  let convStoredFg = 0;
  let convHasRec = false;

  /** 把还没落盘的前台毫秒并进 `convRecent[key].fg`。没有记录就不计（还没判过）。 */
  function flushConvFg() {
    const key = convFgKey, add = convFgPending;
    convFgPending = 0;
    if (!key || !add) return;
    try {
      chrome.storage.local.get({ convRecent: {} }, (v) => {
        void chrome.runtime.lastError;
        const m = (v && v.convRecent) || {};
        const rec = m[key];
        if (!rec) return;
        if (Date.now() - (rec.at || 0) > 86400000) return;   // 已过期，下次判会重写
        rec.fg = Math.max(0, Number(rec.fg) || 0) + add;
        m[key] = rec;
        chrome.storage.local.set({ convRecent: m });
        if (key === convFgKey) { convStoredFg = rec.fg; convHasRec = true; }
      });
    } catch { /* 记不上最多是多判一次 */ }
  }

  /** 面板那行实时计时的文字（每秒重算，见 refreshConvLine）。 */
  function convLine() {
    if (!convHasRec) return '对话页限频：当前会话尚未判定，首次判定后开始累计前台时长';
    const total = convStoredFg + convFgPending;
    const m = Math.floor(total / 60000);
    const s = Math.floor((total % 60000) / 1000);
    const running = !!convFgKey && isForegroundPage();
    return '对话页限频：前台累计 ' + m + ' 分 ' + s + ' 秒 / 10 分钟'
      + (running ? '（切换标签页或最小化窗口时暂停计时）' : '（已暂停：当前页面处于后台）');
  }
  function refreshConvLine() {
    if (!convEl || !convEl.isConnected) return;
    convEl.textContent = convLine();
    convEl.hidden = !convHasRec;
  }

  /** 每秒一次：前台就累加，切走就落盘停下。只在对话页、且面板画的就是这一页时计。 */
  function tickConvFg() {
    if (!convPageFlag || !lastData || renderedKey !== pageKey()) {
      flushConvFg();
      convFgKey = '';
      return;
    }
    if (!isForegroundPage()) { flushConvFg(); return; }
    let key = '';
    try { key = identityOf(lastData).key; } catch { /* 数据不全就先不计 */ }
    if (!key) return;
    if (key !== convFgKey) {
      flushConvFg();
      convFgKey = key;
      convFgFlushAt = 0;
      convStoredFg = 0;
      convHasRec = false;
      // 这个会话此前判过（如页面刚刷新）：读出已累计的时长，避免面板显示为 0
      convRecentGet(key).then(rec => {
        if (convFgKey === key && rec) {
          convStoredFg = Number(rec.fg) || 0;
          convHasRec = true;
        }
      });
    }
    convFgPending += CONV_FG_TICK_MS;
    const now = Date.now();
    if (now - convFgFlushAt >= CONV_FG_FLUSH_MS) { convFgFlushAt = now; flushConvFg(); }
  }
  function convRecentGet(idKey) {
    return new Promise((resolve) => {
      try {
        storageGet({ convRecent: {} }, (v) => {
          const m = (v && v.convRecent) || {};
          resolve(m[idKey] || null);
        });
      } catch { resolve(null); }
    });
  }
  function convRecentSet(idKey, rec) {
    try {
      chrome.storage.local.get({ convRecent: {} }, (v) => {
        const m = (v && v.convRecent) || {};
        m[idKey] = rec;
        const now = Date.now();
        for (const k of Object.keys(m)) {
          if (!m[k] || now - (m[k].at || 0) > 86400000) delete m[k];
        }
        chrome.storage.local.set({ convRecent: m });
      });
    } catch { /* 记不上最多是下次再判一次 */ }
  }
  // 面板上现在画的是哪一页（页面 key）。用来判断"这一趟要不要先出一版残缺结果"——
  // 同一页重抓时不能出，那一版会把面板上的判定结论擦掉（见下面 onPartial 处的说明）。
  let renderedKey = '';

  // ── 判前顺手对一次账──────────────────────────────────────
  // 门槛、正文上限这些参数由服务统一下发，原来只靠后台每分钟轮询 —— 改完最多等一分钟。
  // 判定恰恰是"用到参数的那一刻"，所以在这里补一次：距上次触发超过 10 秒就让后台
  // 立刻对账；后台写完 chrome.storage，本页下面的 onChanged 会立即换掉设置。
  // 只是"叫一声"，**不等回值** —— 判定不能因为同步慢而被拖住。
  let lastSyncAskAt = 0;
  function askSettingsSync() {
    const now = Date.now();
    if (now - lastSyncAskAt < 10000) return;
    lastSyncAskAt = now;
    try {
      chrome.runtime.sendMessage({ type: 'sync-now' }, () => { void chrome.runtime.lastError; });
    } catch { /* 后台没起就算了，下一轮再说 */ }
  }

  async function run(force, opts) {
    if (serviceAlive === false) {
      grabPending = false;
      grabResultData = null;
      haltForService();
      return;
    }
    // `force` 具有两个含义，需分开使用：
    //   · "用户主动触发的这一趟"（重新抓取 / 本次放行 / 切专注开关）→ 越过 halted 与临时放行；
    //   · "绕过结论仓库" → **只有用户点「重新抓取」才应如此**。
    //   首屏一趟若也传 true，每次打开/刷新都会绕过缓存并必然调用 AI，同一内容在
    //   24 小时有效期内被重复判定。
    //   使用 `opts.skipCache` 单独控制：未提供时沿用 force，既有调用点行为不变。
    //   freshAi：用户点「重新抓取」时所有沿用分支均让路，真正调用一次模型。
    const freshAi = !!(opts && opts.freshAi);
    const skipCache = opts && 'skipCache' in opts ? !!opts.skipCache : (!!force || freshAi);
    // 内容没变也要重画一次：模式切换后旧结论失效，
    // run() 默认的「同指纹不重画」会让面板停在「抓取中」。
    const repaint = !!(opts && opts.repaint);
    askSettingsSync();          // 判之前把参数对一次（节流 10 秒，不等回值）
    // 上一趟还没跑完时，新请求不能直接丢掉 ——
    // 丢掉就等于"内容明明变了，却永远不会重抓"。
    // 记个标记，这一趟跑完立刻补一次。
    if (running) {
      rerunQueued = true;
      if (repaint) rerunRepaint = true;
      // force 必须一起排队：重抓被排到下一趟时丢了 force，下一趟会走
      // 普通运行的早退/不重画分支，面板就永远停在「抓取中」。
      if (force) rerunForce = true;
      // freshAi 也一样：补跑那一趟如果丢了它，重抓就会被 24 小时结论库或后台缓存接走。
      if (freshAi) rerunFreshAi = true;
      // 这一趟跑完会补一次；把「抓取中」挂到补跑那一趟上。
      if (grabPending) grabQueued = true;
      return;
    }

    // 已经拦下了就不再抓 —— 和 scheduleCollect 里同一个道理。
    // 少了这一条，上面记下的 rerunQueued 会在拦截生效之后又补跑一趟：
    // 那一趟要先出一版部分结果，而它会走 render，把遮罩藏掉，
    // 等这一趟判完再盖回来 —— 表现就是遮罩闪一下。
    // force 是用户主动点的（重新抓取 / 本次放行 / 切专注开关），必须放行。
    if (halted && !force) return;

    // 临时放行期间不抓也不判：此期间问 AI 既产生费用，结论也不产生动作。
    //   手动点「重新抓取」除外。
    // 该分支必须按放行结论绘制面板：直接 return 会使面板与占位胶囊停在
    //   "正在抓取中"（撤掉胶囊只发生在 render() 里）。绘制时带剩余时间，
    //   到期由 scheduleTempPassEnd() 的 run(true) 自动重判。
    if (tempPassActive() && !force) {
      if (!isForegroundPage()) {
        lastCacheNote = '本次：临时放行中，页面在后台';
        return;
      }
      const key = pageKey();
      const left = tempLeftMs();
      const mm = Math.floor(left / 60000);
      const ss = Math.floor((left % 60000) / 1000);
      const rule = `临时放行中，剩余 ${mm}:${String(ss).padStart(2, '0')}`;
      halted = false;
      lastVerdict = { decision: 'allow', key, rule,
        until: Date.now() + left,
        bt: pageBt({ tempRelease: true }) };
      lastCacheNote = '本次：临时放行中（未抓取、未调用 AI）';
      // 同一页已经画过就不再重画（倒计时那行每秒由 refreshPassLine 更新）；
      // 页面地址变了或还没画过才画 —— 与前置规则那几条分支同一套做法。
      // 重抓期间必须画：面板此刻写的是「抓取中」，不画就停在那一帧。
      if (repaint || grabPending || renderedKey !== key) {
        const bare = buildResult(null, { skipHeavy: true });
        bare.verdict = lastVerdict;
        renderedKey = key;
        render(bare);
      }
      return;
    }

    // **后台一律不判**：后台标签页、或被其他程序盖住的浏览器窗口，
    // 不抓、不判、不花钱 —— 这也顺带解决了"后台对话页每生成一次答案就多一条流水"：
    // 判定本身不再发生，自然没有那一条。
    // force 不受限（用户点「重新抓取」时页面必然是前台）。
    if (!force && !isForegroundPage()) {
      lastCacheNote = '本次：页面在后台，未判定';
      return;
    }

    // 判定发起时的前台快照：**整趟沿用这一个值**，供服务端在
    // 写入时刻前台核对失败时保留这一行（见 reportJudgement 与 server.mjs）。
    // 必须在这里取，不能在 reportJudgement 里现取：采集与模型调用是异步的，
    //   用户切走往往就发生在判定进行中。force 也照取（force 时页面通常就是前台，
    //   真不在前台就记 0，不冒充）。
    const judgedFg = isForegroundPage();

    const key = pageKey();
    // 每一趟都要先清空上一次的结论：这一行表示"**本次**判成了什么"，
    //   不清的话，被本地规则拦下的页面会继续显示上一页留下的"新页面调用 AI"——
    //   用户看到的就是"明明没调 AI，面板却说调了"。
    lastCacheNote = '本次：判定中';
    // 整趟上限从一个时刻算起：站点类别等待、采集、AI、收尾共用 35 秒。
    // 站点类别分支把它传给补跑那一趟，避免“10 + 35”叠成 45 秒。
    const deadlineAt = opts && Number.isFinite(opts.deadlineAt)
      ? opts.deadlineAt : Date.now() + RUN_DEADLINE_MS;

    // 前置规则：不用看内容就能定。命中拦截就直接封，连爬都不爬。
    let pre = rulesBeforeContent();
    // 7.5 站点性质还没判 → 先问一次再重跑（问过没拿到就当作没类别，继续往下走）。
    if (pre && pre.needSiteKind) {
      if (siteKindAsking) return;
      if (siteKindTried !== location.hostname || Date.now() - siteKindTriedAt > 10 * 60 * 1000) {
        siteKindTried = location.hostname;
        siteKindTriedAt = Date.now();
        lastCacheNote = '本次：站点类别未判定，先问一次';
        // 先起整趟看门狗：这一趟马上 return，由补跑那一趟接着用同一个截止时刻。
        beginRunWatchdog(deadlineAt);
        ensureSiteKind(() => run(false, { repaint, freshAi, deadlineAt }));
        return;
      }
      pre = null;
    }
    if (pre && pre.decision === 'block' && key !== releasedKey) {
      // 拦截遮罩关着：结论照记，但不盖上、也不停页面。
      const maskOff = !blockMaskOn();
      lastCacheNote = maskOff
        ? '本次：拦截遮罩已关闭，本地规则命中但不拦'
        : '本次：本地规则拦截（未调用 AI）';
      halted = !maskOff;
      lastVerdict = { ...pre, key };
      reportJudgement(lastVerdict, null, judgedFg);   // 也要报给本地服务（流水里那一行）
      if (!maskOff) showMask(lastVerdict);
      // 面板也需更新：该分支原先直接 return，面板会保留上一页的内容（可能是那版
      // 残缺的"判定还没跑完"），看起来像插件故障。
      // 前置规则不看内容，此处绘制一版不含抓取数据的面板并填入结论。
      // force（用户点「重新抓取」）时必须重画：这几条分支不抓内容，面板上可能是
      // 其他内容（例如点标注后的重画）；不重画时点击「重新抓取」看起来没有反应。
      if (force || repaint || grabPending || renderedKey !== key) {
        const bare = buildResult(null, { skipHeavy: true });
        bare.verdict = lastVerdict;
        renderedKey = key;
        render(bare);
      }
      return;
    }

    // 工具站免判（b150）：命中就到此为止 —— **不抓正文、不调 AI**，连 collect 都不启动。
    // 面板画一版没有抓取数据的（和上面本地拦截那条分支同一个办法），
    // 否则面板上留着的是上一页的结论。
    if (pre && pre.skipContent) {
      // `note` 由规则自己写（站点类别免判 / 工具站免判 的措辞不一样），没给才退回老文案。
      lastCacheNote = pre.note || '本次：工具站免判（未抓正文、未调用 AI）';
      halted = false;
      lastVerdict = { ...pre, key };
      reportJudgement(lastVerdict, null, judgedFg);      // 流水里留一行：这些时段在时间线上不该是空白
      // force（用户点「重新抓取」）时必须重画：这几条分支不抓内容，面板上可能是
      // 其他内容（例如点标注后的重画）；不重画时点击「重新抓取」看起来没有反应。
      if (force || repaint || grabPending || renderedKey !== key) {
        const bare = buildResult(null, { skipHeavy: true });
        bare.verdict = lastVerdict;
        renderedKey = key;
        render(bare);
      }
      return;
    }

    // 站点类别判定已前移到 rulesBeforeContent 的 7.5：
    //   第一次见到这个域名、**任何页面（含首页）**都先问一次，再重跑规则。
    //   这里不再重复问 —— 问过没拿到的情况由 7.5 放行到下面各条。

    // 同站采样（b154）：复核通过后每 5 次只判 1 次，其余复用上次的低分高把握放行。
    // 排在 pre 之后：白名单 / 临时放行 / 申诉这些"用户明确定过"的结论优先。
    // freshAi（用户主动重抓）不走同站采样：那条复用的前提是"这一趟按正常节奏判"，
    //   用户点了重抓就是要现在问一次。
    if (!pre && !freshAi) {
      const reuse = siteReuseDecision();
      if (reuse) {
        lastCacheNote = '本次：同站采样复用（第 ' + reuse.n + '/5 次，未调用 AI）';
        halted = false;
        lastVerdict = { ...reuse.verdict, key };
          noteJudgeOutcome('cache', 'site', key);
          reportJudgement(lastVerdict, null, judgedFg);
        if (force || repaint || grabPending || renderedKey !== key) {
          const bare = buildResult(null, { skipHeavy: true });
          bare.verdict = lastVerdict;
          renderedKey = key;
          render(bare);
        }
        return;
      }
    }

    // 抢跑版要不要画，只在这里算一次。下面完整版要用同一个判断决定
    // "该不该把完整结果画回面板" —— 抢跑版画上去了，完整版就必须跟着画，
    // 否则面板会永远停在"判定还没跑完"（见下面 same 分支）。
    const drewPartial = force || repaint || grabPending || renderedKey !== key;

    const runId = beginRunWatchdog(deadlineAt);
    running = true;
    try {
      const data = await collect((partial) => {
        // 先画一版，让面板尽快出来 —— 完整结果还要等页面数据对象和 AI。
        // 现在敢这么做，是因为遮罩已经改成复用了：不会再重复重建 DOM，
        // 所以"面板 → 遮罩"只是一次正常切换，不是闪。
        // 先画一版，让面板尽快出来 —— 完整结果还要等页面数据对象和 AI。
        //
        // 但这版是残缺的：还没有判定结论。所以只在"面板上现在画的不是这一页"
        // 或者用户主动要求时才画。同一页重抓不画 —— 否则会把面板上那行
        // 绿色的"放行"结论连同颜色一起擦掉，而这一趟判定结果没变时又不会重画，
        // 那行就再也回不来了，看起来就是闪一下然后消失。
        //
        // 判据必须用页面地址（key），不能用内容指纹：残缺版算出来的指纹和完整版
        // 可能不一样（少了"页面数据对象"这个来源），拿它比会把同一页误判成换了内容。
        if (drewPartial) render(partial);
      });
      // 看门狗已经收尾并作废了这趟：不要再拿迟到的数据往下判。
      if (runId !== runSeq) return;
      lastError = '';

      // 后置规则：得先看过内容才知道。前置已经定了的话就直接沿用。
      data.verdict = { ...(pre || rulesAfterContent(data)), key };

      // 正文长度为零时的处理见下面两个分支：
      //   · 页面尚未加载完成 → 等 600ms 重判一次；
      //   · 对话页没有消息正文 → 沿用旧结论，或最多等待 8 次（每次 700ms）。
      // 凭标题判定既不准，也会多产生一次调用。

      const bodyNow = String((data.fields.mainText && data.fields.mainText.value) || '').length
                    + String((data.fields.description && data.fields.description.value) || '').length;
      // 判据从"页型 = 内容页"放宽到"**有强内容 ID**"：
      //   ChatGPT / Gemini 这类对话页的页型是"不确定"，但地址里有会话 ID；
      //   刚打开时正文未渲染，凭标题判定会在正文到达后再判一次，同一轮对话产生两次调用。
      let strongIdNow = false;
      try { strongIdNow = !!idFromUrl().strong; } catch { /* 地址畸形就当没有 */ }
      const thinPage = data.form.form === '内容页' || strongIdNow;
      // 不实现"暂缓判定"：取不到正文时用标题/描述判定，结果照常写入结论仓库。
      //   反复"暂缓→重试→再判"会导致闪烁、重复调用，以及长时间抓不到结果。
      // 对话页在**没有任何消息正文**时一律不判：
      //   空白页的结论无意义，正文到达后会再判一次。
      //   有旧结论 → 沿用；没有 → 等待渲染（最多 8 次、每次 700ms）。
      const mainLenNow = String((data.fields.mainText && data.fields.mainText.value) || '').length;
      const chatNow = isChatPage();
      convPageFlag = chatNow;      // 对话页限频的前台计时只在这种页面走（见 tickConvFg）
      if (!chatNow || mainLenNow) chatWait = 0;
      if (data.verdict.decision === 'ai' && chatNow && !mainLenNow) {
        if (!freshAi && lastGoodVerdict && lastGoodVerdict.key === key
            && Date.now() - lastGoodVerdict.at < verdictTtlMs()) {
          const v = lastGoodVerdict.verdict;
          data.verdict = { ...v, key,
            rule: (v.rule || '') + '（对话正文暂空，沿用上次结论）',
            reuseNote: 'body-empty',
            reuseAt: Number(lastGoodVerdict.at) || 0,
            bt: mkBt(pageBt({ reuse: 'cache' })) };
          noteJudgeOutcome('cache', 'body-empty', key);
          lastCacheNote = '本次：对话正文暂空，沿用上次结论（未调用 AI）';
        } else if (chatWait < 8) {
          chatWait++;
          lastCacheNote = '本次：对话页暂无正文，等待渲染';
          setTimeout(() => run(false, { freshAi, deadlineAt }), 700);
          return;
        } else {
          data.verdict = { decision: 'allow', rule: '对话页暂无正文，放行', source: 'rule',
            why: 'no-content', key, bt: pageBt({ noContent: true }) };
          lastCacheNote = '本次：对话页始终没有正文，放行（未调用 AI）';
          chatWait = 0;
        }
      } else if (data.verdict.decision === 'ai' && thinPage && !bodyNow
          && !freshAi && lastGoodVerdict && lastGoodVerdict.key === key
          && Date.now() - lastGoodVerdict.at < verdictTtlMs()) {
        // 正文暂时为空（页面在重载/切换）→ 沿用最近一次有正文的结论，不调 AI
        const v = lastGoodVerdict.verdict;
        data.verdict = {
          ...v, key,
          rule: (v.rule || '') + '（正文暂空，沿用 ' + new Date(lastGoodVerdict.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 的结论）',
          reuseNote: 'body-empty',
          reuseAt: Number(lastGoodVerdict.at) || 0,
          // 依据：这次没有重新判，沿用上次那份结论。
          bt: mkBt(pageBt({ reuse: 'cache' })),
        };
        noteJudgeOutcome('cache', 'body-empty', key);
        lastCacheNote = '本次：正文暂空，沿用上次结论（未调用 AI）';
      } else if (data.verdict.decision === 'ai' && thinPage && !bodyNow
          && document.readyState !== 'complete' && !thinWaiting) {
        thinWaiting = true;
        lastCacheNote = '本次：页面尚未加载完成，600ms 后判定';
        if (renderedKey === key) render(data);
        setTimeout(() => { thinWaiting = false; run(false, { freshAi, deadlineAt }); }, 600);
        return;
      }

      // 规则判不出来 → 先查「内容身份」仓库：同一条内容 24 小时内只问一次 AI。
      // 手动「重新抓取」（force）绕过缓存，强制重判并覆盖。
      if (data.verdict.decision !== 'ai') {
        // 本地规则（黑白名单、站点性质、信息流无目的刷…）已经定完了 —— 这一趟没有问 AI。
        lastCacheNote = '本次：本地规则判定（未调用 AI）';
      } else {
        const hit = skipCache ? null : verdictLookup(data);
        if (hit) {
          data.verdict = hit;
          // 沿用 24 小时结论库（不调 AI）。
          noteJudgeOutcome('cache', 'verdict', key);
        } else {
          // ── 对话页限频：同一会话 10 分钟内最多判一次 ──
          // 对话页每轮回答都会让正文尾部变化，照版本判据必然每轮重判；
          // 用户明确要求按会话限频，10 分钟内沿用第一次的结论。
          // 判据从"页型 = 不确定"放宽到"**有强内容 ID 且不是搜索页**"：
          //   ChatGPT/Gemini 是"不确定"，但 DeepSeek 的对话页被判成"内容页" ——
          //   只认页型会把最常用的那个漏掉。同一 ID 的内容十分钟内再变也不重判。
          // 只认**会话型 ID**（UUID 或 16 位以上十六进制）。数字路径 ID（如 13030183）
          //   是内容/主页编号，不是会话 —— 图书馆那种页面被误当成"对话页"限频就是这么来的。
          let convKey = '';
          let convIdn = null;
          try { convIdn = contentIdn(data); convKey = convIdn.key; } catch { /* 忽略 */ }
          const convPage = isChatPage()
            && !String((data.intent && data.intent.keyword) || '').trim();
          let throttled = false;
          // 手动「重新抓取」必须能绕过限频，否则点击后无反应并继续显示旧结论。
          // force 的语义即"用户要现在重判"。
          if (!skipCache && convPage && convKey) {
            let rec = await convRecentGet(convKey);
            // 改键（id 支带域名）：旧键双查，命中就搬到新键下。
            if (!rec && convIdn) {
              for (const l of FocusPageIdentity.legacyKeys(convIdn, location.hostname)) {
                if (l.key === convKey) continue;
                rec = await convRecentGet(l.key);
                if (rec) { convRecentSet(convKey, rec); break; }
              }
            }
            if (runId !== runSeq) return;
            // 面板那行实时计时要用的两个数
            convStoredFg = Number(rec && rec.fg) || 0;
            convHasRec = !!rec;
            // 前台累计 = 已落盘的 + 本页还在内存里的那几秒（每 5 秒才落一次盘）
            const fg = convStoredFg
              + (rec && convKey === convFgKey ? convFgPending : 0);
            // **没有分数的结论不得沿用**：限频的目的是"同一会话十分钟内不重复问"，
            //   但上次 AI 未给出分数时（站点性质档、或返回缺少 distraction_score），
            //   沿用等于把"没判出来"固化为"判过了"，之后永远落 none。
            //   老记录没有 `hasScore` 字段 → `!== false` 为 true，行为不变。
            if (rec && fg < CONV_THROTTLE_MS && rec.hasScore !== false
                && Date.now() - (rec.at || 0) < CONV_REUSE_MAX_MS) {
              const hh = new Date(rec.at);
              const t = String(hh.getHours()).padStart(2, '0') + ':' + String(hh.getMinutes()).padStart(2, '0');
              const spent = Math.floor(fg / 60000);
              data.verdict = {
                decision: rec.decision === 'block' ? 'block' : 'allow',
                rule: '对话页限频（同一会话前台累计 10 分钟判一次，已累计 ' + spent + ' 分钟）：沿用 '
                  + t + ' 的结论' + (rec.reason ? '：' + rec.reason : ''),
                source: 'ai', cached: true, key,
                // 结构化原因：Day 那边按它认"这是限频沿用的"，不再靠中文正则
                why: 'rate-limit',
                d: Number.isFinite(rec.d) ? rec.d : null,
                c: Number.isFinite(rec.c) ? rec.c : null,
                // 面板显示"沿用 HH:mm 同对话结论"用。
                reuseAt: Number(rec.at) || 0,
                // 依据：会话限频，这一轮没重判。
                bt: pageBt({ reuse: 'session' }),
              };
              noteJudgeOutcome('cache', 'session', key);
              lastCacheNote = '本次：结论库未命中 · 对话页限频，沿用上次结论';
              throttled = true;
            }
          }
          if (throttled) {
            // 跳到下面的"结论已定"流程，不再调 AI
          } else {
          reportPagePending(data);
          data.ai = await askAI(data, { noCache: freshAi });
          if (runId !== runSeq) return;
          data.verdict = aiVerdict(data.ai, key);
          // "本次"这行须记录**实际发生的事**：
          //   进入这一支不等于真发了请求 —— 可能是会话请求防抖命中。
          // `siteVerdict` 相关分支随"站点判定前移"删除：站点答案不经过 `data.ai`
          //   （见 run() 的 ensureSiteKind），这里只会是内容判定。
          const aiErr = !!(data.ai && data.ai.error);
          // 后台该缓存名为「会话请求防抖命中」：挡住"**同一趟请求**刚刚发过"
          //   （键 = 内容指纹 + 页型 + 目标 + 背景 + 行为），与「结论库」
          //   （按内容身份存 24 小时）是两件事，不可混淆。
          //   这一支未发请求，因此不附「结论库未命中」；该信息只在真实调用时有用。
          if (data.ai && data.ai.reused) {
            // 后台按「内容指纹 + 目标 + 背景」记了 10 秒，别的标签页
            // 刚判过同一条内容时直接把结论还回来 —— 这一趟没有花钱。
            lastCacheNote = '本次：同一内容 10 秒内刚判过（跨标签页复用，未调用 AI）';
          } else if (data.ai && data.ai.cached) {
            lastCacheNote = '本次：会话请求防抖命中（未调用 AI）';
          } else {
            const outcome = aiErr ? '调用 AI 失败' : '调用 AI 判定';
            // 保留 verdictLookup 给出的原因（相似度 / 过期 / 键），再接上"实际发生了什么"
            lastCacheNote = (/^本次：结论库(命中|未命中)/.test(String(lastCacheNote))
              ? lastCacheNote : '本次：结论库未命中') + ' · ' + outcome;
          }

          if (!aiErr) {
            // 正文和描述都空的内容页**不入库**：那是"还没渲染完"的版本，
            // 存进去只会让下一次（正文到了）判成"内容变了"再花一次钱。
            // （列表页 / 搜索页本来就没有正文，照旧入库。）
            verdictStore(data, data.verdict);
            // 记住"有正文"的结论，供上面"正文暂空"时沿用
            if (bodyNow) {
              lastGoodVerdict = { key, at: Date.now(), verdict: { ...data.verdict } };
            }
            // 判定结果记账：真实模型调用记 AI；后台 AI 结果缓存命中记缓存。
            // **真实调用不用再记今日调用数** —— 后台的 `recordUsage` 已经写进用量账，
            // 面板读的就是那一份（与「用量」页同源，必然对得上）。
            if (data.ai && data.ai.cached) noteJudgeOutcome('cache', 'ai', key);
            else noteJudgeOutcome('ai', null, key);
            // 对话页：把这一趟的结论记下来，供**前台累计 10 分钟**内的后续轮次沿用
            if (convPage && convKey) {
              convRecentSet(convKey, {
                at: Date.now(), decision: data.verdict.decision,
                fg: 0,          // 新结论 = 前台计时重新开始
                d: Number.isFinite(data.ai && data.ai.distraction_score) ? data.ai.distraction_score : null,
                c: Number.isFinite(data.ai && data.ai.confidence) ? data.ai.confidence : null,
                // 「这条结论有没有分数」—— 没有的话下次不许沿用，
                // 见上面限频那一支的说明。
                hasScore: Number.isFinite(data.ai && data.ai.distraction_score),
                reason: String((data.ai && data.ai.reason) || '').slice(0, 80),
              });
              convFgKey = convKey;
              convFgPending = 0;
              convFgFlushAt = 0;
              convStoredFg = 0;       // 新结论 = 前台计时从头开始
              convHasRec = true;
            }
          }
          }
        }

        if (data.ai && data.ai.error) {
          // 这一趟没拿到结论（接口报错、超时、读不懂回答）。
          // 文案已在上面的 `outcome` 里定过，这里不要再覆盖。
          // 得安排一次较快的重试，否则要等下一次自然重抓 ——
          // 而那个间隔可能已经退避到 30 秒了，表现就是"刷了半天才拦"。
          // 日限额用完（`capped`）不重试：再问一万次也是同一个答复，
          //   等下一次自然重抓即可 —— 那时要么换了页面，要么到了第二天。
          if (!data.ai.capped) retryAfterAiFailure();
        } else if (!data.verdict.cached) {
          aiRetryCount = 0;
        }
      }

      const prev = lastData && lastData.fingerprint ? lastData.fingerprint.fp : '';
      const same = !!prev && data.fingerprint.fp === prev;
      lastData = data;

      // 同站采样的账（b154）：真实 AI 判定的次数、拦截数、最近一次低分放行结论
      siteAfterJudge(data.verdict, data.ai);
      // 同一份结论也报给本地服务 —— 判定流水里那一行就是它（自己带去重，见 reportJudgement）
      reportJudgement(data.verdict, data, judgedFg);

      // 判定拦截 → 强制遮罩（暂停 + 遮挡）
      // 临时放行期间即使判出"该拦"也不拦 —— 那个判断是 AI 的，放行是用户的，用户说了算。
      // 拦截遮罩关着：判定与流水照常，只是不盖拦截层。
      // 这里不 return，继续走下面的正常渲染，面板照常显示"该拦"与理由。
      if (data.verdict.decision === 'block' && key !== releasedKey
          && !tempPassActive() && !blockMaskOn()) {
        lastCacheNote = '本次：拦截遮罩已关闭（结论：该拦，未拦截）';
      }
      if (data.verdict.decision === 'block' && key !== releasedKey
          && !tempPassActive() && blockMaskOn()) {
        // 遮罩是复用的：结论没变就只换文字，不重建 DOM。
        // 页面结构一动就会重抓，重建的话会闪个不停。
        const unchanged = halted && lastVerdict && lastVerdict.rule === data.verdict.rule;
        halted = true;
        lastVerdict = data.verdict;
        if (!unchanged) showMask(lastVerdict);
        // 面板始终落到完整版：前面抢跑那版画的是「抓取中」，结论没变就跳过重画
        // 会让面板一直停在「抓取中」，而遮罩已经拦了（截图复现）。
        if (!unchanged || drewPartial) {
          renderedKey = key;
          render(lastData);
        }
        return;
      }

      halted = false;
      if (same) {
        // 还是同一条内容，不重画（免得面板反复闪、滚动位置被打回顶部）。
        // 连续多次没变就把抓取间隔拉长 —— 直播间这类页面结构一直在动，
        // 不拉长的话会一直白抓。
        sameFingerprintCount++;
        gapMs = Math.min(BASE_GAP_MS * Math.pow(2, sameFingerprintCount), 30000);
        // 内容没变通常不重画，但抢跑版画上去了就得画回来 ——
        // 否则那一版残缺的"判定还没跑完"会一直留在面板上（见 drewPartial）。
        if (drewPartial) {
          renderedKey = key;
          render(lastData);
        }
      } else {
        sameFingerprintCount = 0;
        gapMs = BASE_GAP_MS;
        // 行为数据**不在这里归零** —— 它跟着地址走（见 verifyReset）。
        // 挂在"内容变了"上会让信息流页面反复清零，停留时间和滚动次数对不上。
        renderedKey = key;
        render(lastData);
      }
    } catch (err) {
      // 看门狗已经收尾并作废了这趟：迟到的异常不要再覆盖当前面板。
      if (runId !== runSeq) return;
      lastData = null;
      lastError = String((err && err.message) || err);
      grabPending = false;
      grabResultData = null;
      console.warn('[Browser Observer] 抓取出错:', err);
      render(null);
    } finally {
      endRunWatchdog(runId);
      // 看门狗已收尾（或者已经有新的一趟在跑）时，这一趟不能再改 `running`、
      // 补画、重放队列 —— 否则会把新那趟的状态一起清掉。
      const live = runId === runSeq;
      if (!live) return;
      running = false;
      // 兜底：抢跑版画到面板上过，这一趟却没能把完整版画回来（某个分支提前 return 了），
      // 面板就会永远停在"判定还没跑完"。
      // 这个毛病已经犯过两次，两次都是某个 return 分支漏了重画（拦截分支的"结论没变"、
      // 前置规则分支）。与其每次都去数一遍有哪些分支，不如在这里统一补一次。
      // 正常路径下 render 早把 renderedKey 设成 key 了，这里不会触发。
      // halted 已经是 true 时 render 里的 hideMask 不会执行，遮罩不会掉。
      if (live && drewPartial && renderedKey !== key && lastData) {
        renderedKey = key;
        render(lastData);
      }
      // 「抓取中」至少显示 GRAB_MIN_MS；到点前由 startGrabHold 的定时器收尾。
      // 清「抓取中」必须伴随一次重画：只清标志不画，面板会永远
      //   停在最后一帧「抓取中」—— 早上工具站那次就是这个形状。
      //   排队重抓时不在这一趟清，交给下面重放那一趟继续显示抓取中。
      if (!grabQueued && grabPending && Date.now() >= grabHoldUntil) {
        const d = grabResultData
          || (lastData && lastData.verdict && lastData.verdict.decision !== 'ai'
              && lastData.verdict !== grabOldVerdict ? lastData : null);
        if (d) {
          grabPending = false;
          grabHoldUntil = 0;
          grabResultData = null;
          renderedKey = pageKey();
          render(d);
        }
        // 没有拿到新结论就先留着「抓取中」，等下一趟处理，不静默清标志。
      }
      if (rerunQueued) {
        rerunQueued = false;
        const rp = rerunRepaint;
        rerunRepaint = false;
        const rf = rerunForce;       // 用户重抓的 force 不能丢
        rerunForce = false;
        const rfAi = rerunFreshAi;   // 同理：强制问模型也不能丢
        rerunFreshAi = false;
        if (grabQueued) {                // 排队的是用户点的重抓 → 补跑这趟继续显示抓取中
          grabQueued = false;
          grabOldVerdict = pageVerdictFor(lastData);
          grabPending = true;
          startGrabHold();
        }
        run(rf, { repaint: rf || rp, freshAi: rfAi });
      }
    }
  }

  // 先把面板上的设置读出来再开跑，否则第一次抓取用的还是默认值。
  // 配额和临时放行也必须等它读完 —— 不然一进页面就先把用户刚放行的东西拦下来，
  // 而且遮罩上那四个按钮会全显示成"可用"（看着像每开一页又白送四次机会）。
  // 先读球的坐标；不等它，首次画面在设置与默认状态读完后再画。
  loadOrbPos();

  loadSettings().then(() => {
    loadSiteSample();
    loadVerdictCache();
    loadPageStats();
    startServiceWatch(5000); // 平时 5 秒心跳；遮罩期间 showMask 会切到 2 秒
    // 不等抓取：先按默认状态把面板/球画出来，状态是「抓取中」。
    loadPanelPrefs().then(() => {
      if (judgeModeOn()) render(lastData);
    });
    refreshTally();
    scheduleWhiteActivation();
    loadPassState(() => {
      lastCollectAt = Date.now();
      // 首屏不**立刻**判定，与后续走同一套去抖（安静 600ms / 最多 2.5 秒）：
      //   立刻判会在页面未渲染完时抓取空白快照，正文到达后再判一次。
      scheduleCollect('initial');
    });
  });
})();
