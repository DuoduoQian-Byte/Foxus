// ============================================================================
//  识别分心源窗口
//
//  纯逻辑：输入为采集到的窗口记录（与 observer 写入 jsonl 的字段一致），
//  输出为是否需要遮罩。不依赖 Electron 与网络，可独立测试。
//
//  判据仅使用结构性字段（进程名、窗口类名与标题），不使用尺寸与位置：
//  尺寸与位置可由用户调整，实测同一窗口的尺寸变化范围较大。
//
//  除内置规则外，可使用用户自定义名单（按进程名，见 classify 的 lists 参数）；
//  名单外的程序一律放行。
//
//  判据不明确时一律放行，误拦率优先于漏拦率。规则表仅收录判据明确的规则：
//  标题可直接说明身份的才写入，判据不明确的不写入。
//
//  依据停留时长的公众号文章拦截规则已删除：同一「微信」标题可能对应文章、
//  搜一搜或视频号，依靠停留时长推断不合理。
// ============================================================================

// 微信小程序按名单处理，不统一拦截：小程序中包含工具类应用（如柚子记账），
// 统一遮罩会造成误拦。
const MP_NAMES = ['校园集市'];
import { normApp } from '../../shared/app-name.mjs';

export const RULES = [
  {
    id: 'wx-mp',
    // 显示名不能写死为「微信小程序」：该 label 显示在遮罩卡片上，
    // 需说明命中的具体小程序名称与拦截依据。
    // 名称后的「微信小程序」字样不能删除：shared/timeline.template.html 的
    // LEGACY_BASIS 使用正则 /微信小程序/ 将历史记录映射为规则档。
    label: r => {
      const n = MP_NAMES.find(n => String((r && r.title) || '').startsWith(n));
      return (n ? n : '微信小程序') + '（微信小程序）';
    },
    // 声明该规则可能生效的进程范围；判据仍由 test() 定义。
    // 用途见 guardedApps() 的说明。
    guards: ['wechatappex'],
    // WeChatAppEx 为微信内嵌浏览器，标题为小程序名时视为小程序。
    // 标题为「微信」的窗口（文章页、搜一搜与视频号共用该标题）不在此处拦截：
    // 窗口属性无法区分具体类型，判据不明确时放行。
    test: r => r.app === 'WeChatAppEx' && !!r.title && r.title !== '微信'
               && MP_NAMES.some(n => String(r.title).startsWith(n)),
  },
  {
    id: 'wx-moments',
    label: '朋友圈',
    guards: ['weixin'],
    test: r => r.app === 'Weixin' && r.title === '朋友圈',
  },
  // 该规则必须排在前两条之后：先拦截校园集市，再拦截朋友圈，其余微信主窗口放行。
  // 顺序颠倒会使朋友圈窗口因类名相同被该放行规则抢先处理。
  //
  // allow 标记不可省略：缺少该标记时调用方（app/main.mjs）会将其视为需遮罩的窗口。
  // 判据为规则自身的标记，不使用 id（见 ALLOW_RULE 的说明）。
  {
    id: 'wx-main',
    label: '微信主窗口（放行，不判定、不抓屏）',
    allow: true,
    guards: ['weixin'],
    test: r => isWxMainWindow(r),
  },
  // 紧随 wx-main 之后，位于浏览器名单之前。
  // 微信主界面弹出的辅助窗口（搜索框、添加或发起面板）使用另一类名，wx-main 无法识别，
  // 缺少该规则时会进入 AI 判定。这些窗口包含搜索记录与联系人名单，
  // 属于私人内容，规则为内容不出本地。
  // 与 wx-main 相同，必须携带 allow 标记，否则调用方会将其视为需遮罩的窗口。
  {
    id: 'wx-toolwin',
    label: '微信主窗口基础功能（放行，不判定、不抓屏）',
    allow: true,
    guards: ['weixin'],
    test: r => isWxToolWindow(r),
  },
];

/**
 * 返回内置规则管理的进程集合：合并 RULES 中的 guards 声明，进程名转为小写。
 *
 * 免判写入的是进程名，而 classify() 中放行名单优先于内置规则：
 * 将 weixin 加入放行名单会同时关闭朋友圈规则，将 wechatappex 加入后校园集市也不再拦截。
 * 因此免判前须确认该进程是否由内置规则管理。
 *
 * 此处不重复定义判据，仅声明规则的作用进程；判据仍由各规则的 test() 定义，
 * 避免维护第二份进程清单。
 * SELF_RULE 不列入：其判据为窗口标题，不对应具体进程名。
 */
export function guardedApps() {
  const out = new Set();
  for (const r of RULES) for (const a of (r.guards || [])) out.add(String(a).toLowerCase());
  return out;
}

/** 默认启用的规则集合。 */
export const ENABLED = new Set(['wx-mp', 'wx-moments', 'wx-main', 'wx-toolwin']);

/**
 * 微信主窗口：Weixin 与 Qt51514QWindowIcon 组合。
 *
 * 该规则为硬性要求，与判据是否充分无关：
 *   · 一律放行：该窗口为微信主界面，判定其是否分心没有意义；
 *   · 不抓屏、不 OCR、不进入判定队列：窗口内为聊天记录与支付记录，
 *     接入 AI 会使这些内容上传至云端。判据仅使用进程名与类名，不使用标题。
 *   同一类名下的窗口不限于聊天，还包括微信支付、收藏、图片和视频与公众号等子窗口，
 *   这些窗口同样放行。
 *   如需改为拦截或接入 AI 判定，通过设置页的名单配置，不在此处修改。
 */
export function isWxMainWindow(rec) {
  // 进程名比较不区分大小写：缓存键中的进程名为小写（经 windowKey 归一化），
  // 采集侧上报为 Weixin，此处统一转为小写后比较。
  return !!rec
    && String(rec.app || '').toLowerCase() === 'weixin'
    && String(rec.cls || '') === 'Qt51514QWindowIcon';
}

/**
 * 微信主窗口的基础功能浮层：Weixin 与 Qt51514QWindowToolSaveBits 组合。
 *
 * 与 isWxMainWindow 同属硬性规则：
 *   · 一律放行：实际出现的是搜索框、添加或发起面板及「朋友权限」等设置子页；
 *   · 不判定、不抓屏、不送 AI：搜索框包含搜索记录，添加面板包含联系人与群聊名单，
 *     与主窗口同属私人内容，规则为内容不出本地。
 *   判据仅使用进程名与类名，不使用标题（实测标题几乎恒为 Weixin）。
 *   如需改为拦截或接入 AI 判定，通过设置页的名单配置，不在此处修改。
 */
export function isWxToolWindow(rec) {
  return !!rec
    && String(rec.app || '').toLowerCase() === 'weixin'
    && String(rec.cls || '') === 'Qt51514QWindowToolSaveBits';
}

/** 用户名单命中规则，label 显示在遮罩卡片上。 */
export const CUSTOM_RULE = { id: 'user-list', label: '命中黑名单' };

/**
 * 用户放行名单命中的规则，表示明确的放行结论而非未命中。
 *
 * 返回 null 会与规则表未命中无法区分，调用方将继续进入 AI 判定，导致放行名单不生效。
 * 因此放行结论使用独立 id，供调用方识别并直接放行。
 */
export const ALLOW_RULE = { id: 'user-allow', label: '命中白名单', allow: true };

/**
 * Foxus 自身窗口：一律放行，且优先于全部规则（含用户名单）。
 *
 * 进程名为 electron，属于通用名称，用户可能将该名称写入拦截名单，
 * 从而使遮罩覆盖自身时间线页面。
 * 该窗口没有抽样与判定价值。
 * 判据使用标题而非进程名；窗口标题固定为 Foxus，不带版本号（见 CLAUDE.md）。
 * 不能仅做前缀匹配，具体规则见 isSelfWindow。
 */
export const SELF_RULE = { id: 'self', label: 'Foxus 自身', allow: true };

/**
 * 判断窗口是否为 Foxus 自身，桌面端与抽样链路共用。
 *
 * 判据依次为：
 *   ① 窗口进程路径等于本程序可执行文件；
 *   ② 等于 FOCUS_APP_EXE 指定的可执行文件。服务由 node 或启动.bat 启动时，
 *      process.execPath 与本程序不同，外壳通过该变量传入自身路径；
 *   ③ 拿不到进程路径时按标题兜底：标题为 Foxus、foxus-desktop（遮罩窗口默认标题），
 *      或其后紧跟冒号或空格，且进程名为 electron。
 * 无法识别的后果是遮罩覆盖自身窗口并占用抽样名额。
 */
export function isSelfWindow(rec) {
  if (!rec) return false;
  const p = String(rec.path || '').trim().toLowerCase();
  const me = String(process.execPath || '').trim().toLowerCase();
  if (p && me && p === me) return true;
  const appExe = String(process.env.FOCUS_APP_EXE || '').trim().toLowerCase();
  if (p && appExe && p === appExe) return true;
  // 进程路径不可用或与上述两者不同时，按标题与进程名兜底。
  if (!/^(Foxus|foxus-desktop)($|[：: ])/.test(String(rec.title || ''))) return false;
  const app = normApp(rec.app);
  // 安装态进程名为 foxus，开发态为 electron，两者都属自身。
  return !app || app === 'electron' || app === 'foxus';
}

/**
 * 及时判定窗口：WeChatAppEx、Chrome_WidgetWin_0 与标题「微信」的组合。
 *
 * 该规则属于内容层，与 isWxMainWindow 的身份层规则不同：
 *   · isWxMainWindow 表示窗口内容不出本地（不判定、不抓屏）；
 *   · 本规则表示内容结论不可复用：照常抽样与抓屏，但分数有效期仅为 5 分钟。
 *
 * 该键（进程名、类名与标题）对应多种内容，包括公众号文章、搜一搜、视频号与微信游戏。
 * 若写入 24 小时细缓存，后续内容会被先前结论影响。
 *
 * 该窗口不进入标题判定队列（见 window-judge.mjs、server.mjs 与 app/main.mjs）：
 * 标题恒为「微信」，模型无法据此判断用途，调用无法产生有效结果。
 * 该键的分数仅来自抽样。
 *
 * 判据使用归一化标题（与 windowKey 及细缓存键一致），
 * 避免标题包含计数括号时两种算法不一致。
 */
export function isTimelyWindow(rec, cls, title) {
  const app = rec == null ? '' : rec.app;
  const c = rec == null ? cls : rec.cls;
  const t = rec == null ? title : rec.title;
  return normApp(app) === 'wechatappex'
    && String(c || '') === 'Chrome_WidgetWin_0'
    && normalizeTitle(t) === '微信';
}

/**
 * 微信小程序窗口：WeChatAppEx 且标题为具体小程序名（非「微信」）。
 *
 * 用途为识别开屏广告后延后数秒重新抓屏与判定：
 * 开屏广告为窗口打开后的覆盖层，抓取到的文字均为广告文案，
 * 待其消失后再抓屏才能获得小程序页面内容。
 * 判据与 wx-mp 规则一致（进程名匹配、标题非空且不为「微信」），
 * 但不要求标题位于拦截名单中，工具类小程序同样会出现开屏广告。
 * 类名不参与判断：公众号文章与视频号同样使用 Chrome_WidgetWin_0，按标题区分。
 */
export function isWxMiniProgram(rec, cls, title) {
  const app = rec == null ? '' : rec.app;
  const t = rec == null ? title : rec.title;
  return normApp(app) === 'wechatappex'
    && !!String(t || '').trim()
    && normalizeTitle(t) !== '微信';
}

/**
 * AI 判定窗口命中的规则。
 *
 * 判定不在本文件执行，此处仅定义命中结论的结构。
 * 实际判定位于 observer/window-judge.mjs（服务侧后台攒批调用 AI 并缓存结论），
 * 桌面端仅在拦截路径上查询该结论。AI 响应缓慢、不可用或未配置密钥时
 * 不影响遮罩触发，仅该档位不生效。
 */
export const AI_RULE = { id: 'ai-window', label: '判定为易分心窗口' };

/**
 * AI 判定窗口为娱乐类软件（游戏、小说、追剧等）。
 *
 * 与上一条的区别在判据：本规则不使用分心分，仅依据类别，娱乐软件无论分数高低均应拦截。
 * 把握仍须达到门槛：判据不明确时放行，类别判断同样存在误判可能。
 *
 * 办公学习类（work）不走本规则，该类窗口不拦截，其中的分心行为由内容抽样处理。
 */
export const ENT_RULE = { id: 'ai-ent', label: '判定为娱乐类软件' };

/**
 * 判断记录是否需要遮罩，返回命中的规则或 null。
 *
 * @param enabled 启用的内置规则集合（默认 ENABLED）
 * @param lists   用户名单 { block, allow }（见 observer/settings.mjs 的 readDesktopLists）；
 *                传入 null 或省略时跳过该段。
 *                传入的名单须已规范化（小写、不含扩展名），由 parseNameList 处理。
 *
 * 名单优先于内置规则，放行先于拦截判断，
 * 可通过放行名单处理误拦或临时例外，无需修改拦截名单。
 */
export function classify(rec, enabled = ENABLED, lists = null) {
  if (!rec || !rec.app) return null;

  // Foxus 自身优先于全部规则（含用户名单），避免通用进程名（如 electron）
  // 写入拦截名单后覆盖自身窗口。见 SELF_RULE。
  if (isSelfWindow(rec)) return SELF_RULE;

  const app = normApp(rec.app);
  if (lists) {
    // 放行返回 ALLOW_RULE 而非 null：返回 null 会使调用方视为未命中并继续判定。
    if (lists.allow && lists.allow.includes(app)) return ALLOW_RULE;
    if (lists.block && lists.block.includes(app)) return CUSTOM_RULE;
  }

  for (const rule of RULES) {
    if (!enabled.has(rule.id)) continue;
    if (rule.test(rec)) {
      // 返回浅拷贝而非规则表对象本身：label 可为函数（同一规则对不同窗口给出不同名称，见 wx-mp）。
      // 拷贝并确定名称后，调用方仍读取 rule.label。
      // 名称未变化时返回原对象，避免重复创建。
      const l = ruleLabel(rule, rec);
      return l === rule.label ? rule : { ...rule, label: l };
    }
  }
  return null;
}

/**
 * 返回规则的显示名。
 *
 * 统一通过该函数取名称，不直接读取 rule.label（该字段可能为函数，
 * 直接显示会输出源码）。判据与优先级不使用该名称。
 */
export function ruleLabel(rule, rec) {
  const l = rule && rule.label;
  return typeof l === 'function' ? String(l(rec) || '') : String(l || '');
}

/* ── 窗口标题归一化 ────────────────────────────────
 * 将标题转换为身份标识：同一窗口的装饰字符变化不改变归一化结果。
 *
 * 归一化结果用于身份判断，不用于界面显示；原标题保留原样用于显示。
 *
 * 实现仅此一份：
 *     · 本文件的 targetKey：临时放行目标；
 *     · window-judge.mjs 的 windowKey：AI 结论缓存键。
 *
 * 处理两项内容：
 *   ① 删除计数括号（如 (3)、（5）、[12]、【3】）；
 *   ② 删除开头的装饰字符（终端转圈符、记事本未保存标记），
 *      这类字符频繁变化，计入会导致同一窗口被切分为多个段。
 */

/**
 * 计数括号判据：括号内以数字开头，且整组不超过 8 个字符。
 *   (3)、（5）、[12]、【3】、(12:45)、(3条新消息)、( 3 ) 删除；
 *   （上）、（第 3 章）、(V2)、(见日志) 不删除，因其不以数字开头，属于内容的一部分；
 *   (2026-10-03) 不删除，长度超过限制。
 *   短年份括号（如 (2026)）会被删除，其对应窗口属于同类内容。
 *   已知副作用：Windows 复制文件产生的「未命名原型 (1).zip」会被处理为
 *   「未命名原型 .zip」，原件与副本合并为同一窗口，不影响判定结论。
 */
const COUNT_BRACKETS = new RegExp(
  `\\(\\s*\\d[^()]{0,7}\\)`
  + `|（\\s*\\d[^（）]{0,7}）`
  + `|\\[\\s*\\d[^\\[\\]]{0,7}\\]`
  + `|【\\s*\\d[^【】]{0,7}】`,
  'g',
);

export function normalizeTitle(title) {
  return String(title || '')
    .replace(COUNT_BRACKETS, '')
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .slice(0, 120);
}

/**
 * 生成遮罩目标标识，供临时放行记录使用，与网页侧域名同一层级。
 * 标识由进程与标题组成，切换窗口即切换目标。
 *
 * 标题须经 normalizeTitle 处理：使用原始标题时，记事本未保存标记与终端转圈符
 * 每次变化都会产生新目标，使刚执行的本次放行失效，并重置询问计时。
 * 进程名不做归一化（不删除扩展名、不转小写）：同一进程上报的名称稳定，
 * 且目标需展示给用户，转换后不易识别。
 */
export function targetKey(rec) {
  return String(rec.app || '') + '·' + normalizeTitle(rec.title);
}

/**
 * 生成定时放行的目标：进程。
 *
 * 与 targetKey 用途不同，不可合并：
 *   · targetKey（进程与标题）：本次放行与判定流水的目标，切换窗口即失效；
 *   · releaseKey（进程）：定时放行 3、5 或 10 分钟的作用范围，整个进程一并放行。
 * 使用窗口键作为定时放行目标时，同一进程的菜单、歌词与弹窗会各自成为新目标并重复拦截。
 *
 * 归一化规则与 shared/app-name.mjs 的 normApp 一致（转小写、去除扩展名）：
 * 采样侧上报的进程名大小写不一致，缓存键与粗层类别同样使用该归一化。
 */
export function releaseKey(rec) {
  return String((rec && rec.app) || '').trim().toLowerCase().replace(/\.exe$/, '');
}
