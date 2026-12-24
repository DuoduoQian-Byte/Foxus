// ============================================================================
//  设置 + 用量
//
//  两个文件，分开存：
//    settings.json  —— 接口地址、模型名、密钥、几个门槛。密钥只在本机，不得提交到 git。
//    usage.json     —— 每天调用次数与 token 消耗
//
//  密钥只在本进程使用，不回传浏览器；发给网页的版本已打码。
// ============================================================================

import fs from 'node:fs';
import { normApp } from './app-name.mjs';
import { adv, advStamp } from './advanced.mjs';
import { recordObserveToggle } from './observe-log.mjs';
import { dataPath } from './paths.mjs';

const SETTINGS_FILE = dataPath('shared/settings.json');
const USAGE_FILE = dataPath('shared/usage.json');

// 判定依据的默认值（用户未填写时使用）。
// 扩展（observers/browser/background.js）有同文兜底，修改时必须同步，否则两边判定依据不一致。
export const DEFAULT_FOCUS_GOAL = '专注工作与学习，处理必要事务，获取有价值的信息';
export const DEFAULT_USER_CONTEXT = '允许:官方渠道发布的国际政治新闻、实用工具教程及必要信息检索;禁止:短视频、娱乐八卦、心灵鸡汤、网络争论、猎奇内容、社会新闻及无目的浏览';

export const DEFAULT_SETTINGS = {
  aiBaseUrl: 'https://api.deepseek.com',
  aiModel: 'deepseek-flash',
  // 模型备注，仅供界面查看，不参与判定。
  aiModelNote: '',
  aiKey: '',

  // ── 模型定价规则 ────────────────────────────────────────────────
  // 两档：text = 判块 / 判窗口 / 判网页 / 文字申诉；vision = 读图。
  // 每档六个价（元 / 百万 token）：输入缓存命中、输入未命中、输出，各分空闲与高峰。
  // peakRule = 'none' 时按空闲价计费，高峰价与例外日期不生效。
  // exceptions = 例外日期表，表达法定节假日 / 调休这类按日期的规则；
  //   条目 { from:'YYYY-MM-DD', to:'YYYY-MM-DD', mode:'off'|'peak' }。
  //   off = 当天全天空闲；peak = 当天按工作日时段计费；to 可等于 from。
  // 历史调用没有命中 / 高峰拆分，按未命中 + 空闲价计算。
  pricing: {
    peakRule: 'none',                                   // none | workday | all_days
    peakSlots: [{ start: '09:00', end: '12:00' }],
    exceptions: [],
    text:   { hitOff: 0, hitPeak: 0, missOff: 0, missPeak: 0, outOff: 0, outPeak: 0 },
    vision: { hitOff: 0, hitPeak: 0, missOff: 0, missPeak: 0, outOff: 0, outPeak: 0 },
    // 按型号单列的价，key = `name|url`；没有条目的型号退回 text/vision。
    models: {},
    // 新增型号不继承全局规则，高峰时段 / 例外日期需单独填写。
    modelRules: false,
  },

  // ── 模型池与槽位绑定 ───────────────────────────────────────────
  // 模型池保存用户添加的模型（地址 / 型号 / 密钥，密钥仅本机）。
  // 槽位为四个处理节点各绑定一个模型 id；绑定后由 server.mjs 把该模型的
  // 地址 / 型号 / 密钥写入对应字段（ai* / win* / ml* / 浏览器配置），判定链路无需改动。
  modelPool: [],
  modelSlots: { browser: '', desktop: '', summarizer: '', judge: '' },

  // 判断依据。新用户默认留空，判定侧（window-judge / background.js）在空值时回退 DEFAULT_* 常量。
  focusGoal: '',
  // 长期背景（“这周在忙什么”），可留空；填写后能提高“算不算正事”的判定准确度。
  userContext: '',
  // 两道门槛都通过才会拦截。

  // 窗口判定的门槛与重查间隔（见 observers/desktop/window-judge.mjs）。
  // 分心分与把握都超过门槛才算分心；重查为纯本地请求，不调 AI。
  // 该值决定新窗口首次出现到被拦截的延迟。

  // ── 浏览器程序名单（一行一个进程名）─────────────────────────────────
  // 名单内进程的窗口一律放行且不上报：页面判定与拦截由浏览器扩展负责。
  // 这里是追加名单，出厂名单始终生效。
  // 出厂只接管 Edge；其余浏览器需用户自行添加，否则会出现“放行但无人判定”。
  // 新用户默认不托管任何浏览器，由用户勾选。
  browserApps: '',

  // ── 两条缓存的有效期 ─────────────────────────────────────────────
  // 粗缓存（进程级，“这是什么软件”，见 window-judge.mjs）：自然时间，默认 3 个月。
  // 过期不自动重判，程序下次出现时才重判。
  ttlCoarseDays: 90,
  // 细缓存（内容级，“这会儿在干什么”）：自然时间默认 24 小时，不按午夜清空。
  ttlFineHours: 24,

  // 内容取证总开关已停用：取证是判定必需能力，只保留「永不截图的程序」名单。
  // 旧配置中的 windowContentGrab 字段不再读取，保留不影响运行。

  // 窗口判定可单独配置一套 AI（接口 / 模型 / 密钥），与记录端判时间块相互独立。
  // 留空则沿用主配置。
  winBaseUrl: '',
  winModel: '',
  winKey: '',
  // Desktop Observer 被主动解绑或其模型被删除后置 true：窗口判定不再回退主 AI。
  // 从未绑定过的安装保持 false，避免升级后窗口判定停止。
  desktopModelOff: false,

  // ── 读图（多模态）配置 ──────────────────────────────────────────
  // 仅在 OCR 读不出文字时使用（图片、视频封面、纯图形界面）。
  // 按图片计费，单独配置地址 / 模型 / 密钥与单价。
  // 地址留空表示没有这一档，按“未取到内容”处理，不会调用。
  mlBaseUrl: '',
  mlModel: '',
  mlKey: '',

  // ── 禁止截图的程序（一行一个，见 parseNameList）────────────────────
  // 名单内窗口不截图、不读屏，标题判定照常执行。
  // 独立于放行名单：放行名单使窗口完全不判，这里只禁止读取屏幕内容。
  captureDeny: '',

  // ── 窗口判定的三条独立日限额 ─────────────────────────────────────
  // 三趟调用性质不同，各自计数与限额，便于定位费用来源。
  capCoarse: 30,   // 类别判定：按进程名询问软件类别，每个程序每月一次
  capTitle: 60,    // 标题判定：按窗口询问当前活动
  capDeepen: 30,   // 内容判定：标题把握不足时抓屏或读控件树再判
  // 旧键 windowTitleCap 已删除，旧配置中的值被忽略。
  // 申诉每日上限：用户主动触发，限制手滑连点与滥用。
  appealCap: 10,
  // 读图每日上限（按图片计费，单独计限额）。
  visionCap: 30,
  windowSampleCap: 30,     // 内容抽样每日上限

  // ── 「一键免判」门槛（固定值，不开放修改）────────────────────────
  // 免判 = 加入「一律放行的程序」名单：不判标题、不抽样、不抓屏。
  // 真值在 observers/desktop/window-judge.mjs 的 EXEMPT_* 常量；
  // 旧配置中的 exemptMinRows / exemptMinRows2 / exemptMaxPct 不再读取。
  // 「判定次数 / 拦截次数」使用最近 N 天的判定流水，不使用内存缓存
  //（内存缓存有 800 条上限，会导致计数回退）。

  // 被拦窗口的冷静时长（分钟）：住隐藏层 `shared/advanced.json` 的 `coolMinutes`，
  // 读取点为 `readSettings().coolMinutes`。期间不抽样；这不是放行。

  // ── 判块节奏参数已移出设置 ───────────────────────────────────────
  // batchMax / triggerBlocks / triggerSeconds / singleBlockSeconds / fanoutCount /
  // settleSeconds / longBlockSec / minJudgeSeconds / dailyCap 仅服务旧链路，
  // 现固定于 observers/day/scheduler.mjs 的 LEGACY_PACE。

  // ── V1 / V2 日限额 ─────────────────────────────────────────────
  // V1 = 窗口级命名（scheduler.mjs 的 flushV1）；V2 = 块级命名与合并（runV2Round）。
  // 旧 block 档 dailyCap 已移入 LEGACY_PACE。
  v1DailyCap: 40,
  v2DailyCap: 40,

  // ── 生产使用 dev 链路（固定开启，开关已删除）────────────────────────
  // 块由 blocks-dev 切分：20~70 分钟常态，短块并入；命名仍走 V1/V2。
  // 历史日子只读当天的窗口名缓存。

  // ── 块生命周期（固定开启，开关已删除）────────────────────────────
  // 在线层显示未定稿区间，静默 10 分钟 / 满 60 分钟定稿切块；已定稿块不再重切。

  // 时长分档（合并许可）：≤70 分钟需 ≥50%；70~180 需 ≥60%；180~240 需 ≥70%；
  // >240 不允许合并。单位：秒。
  baseShare: 0.5,
  extendShare: 0.6,
  longShare: 0.7,
  midSec: 10800,
  hardSec: 14400,

  // 活动规则名显示宽度范围，可在「限额管理」修改；汉字 / 全角计 2 格，英文 / 数字 / 半角标点计 1 格。

  // ── 开机自动运行 ───────────────────────────────────────────────
  // 本机运行方式，由外壳写入系统启动项（app/main.mjs 的 applyAutostart）；服务只存储并转发状态。
  // 入口在时间线页顶部的 Setting 页签；托盘菜单不再提供该项。
  // 默认 false：不擅自修改系统行为。
  autostart: false,

  // ── 开发者模式已删除 ───────────────────────────────────────────
  // 判定详情 / 异常记录 / 存储与台账收进「高级」页；提示词与变量总表仅支持 URL 访问。
  // 旧配置中的 devMode 键不再读取或写回。

  // ── 两个总开关 ─────────────────────────────────────────────────
  // observeOn：判定引擎。关闭 = 休眠：不采集前台、不判定、不抽样、不判块，
  //            浏览器侧同步关闭网页判定；时间线不再新增记录（2026-12-12 起）。
  // maskOn：   自动拦截遮罩。关闭 = 判定照做、只记录，不弹遮罩。
  // 新装默认休眠，新手引导完成后由用户开启全功能；已配置的旧设置不受影响。
  // 开关改动即时生效（每轮判定现读设置）。
  observeOn: false,
  maskOn: false,

  // ── 自动休眠的来源与恢复目标 ─────────────────────────────────────
  // 因配置缺口（四个槽位有空）自动切休眠时写入；缺口补齐后据此自动恢复。
  // 存于服务端而非 localStorage：清缓存、换界面、重启外壳都不丢失。
  // 用户在「运行模式」手动切换时一律清空，避免把手动休眠误判为缺口休眠。
  sleepCause: '',                    // 'gap' = 因缺口自动休眠；'' = 正常运行 / 手动休眠
  sleepResumeMode: '',               // 'full' | 'logonly'，恢复目标

  // ── 数据保留 ───────────────────────────────────────────────────
  // 存于 shared/advanced.json 的 retentionDays（默认 15，允许 7~730）。
  // 超过期限的日子归档：保留标签与日汇总，删除判定证据（见 archive.mjs）。
  // 下调会实际删除证据。

  // 「更新规则后重判」（rejudgeOnRuleChange）已删除：新规则只作用于新数据，
  // 已判过的块保留原结论。旧配置中的该键不再读取或写回。

  // 切块门槛（网页上的两个下拉框对应此项）。

  // ── 桌面端按程序拦截 ────────────────────────────────────────────
  // 一行一个程序名（进程名，带不带 .exe 均可）。
  // 用户自填名单，非写死规则；放行名单优先级更高。
  // 两份都为空时行为与未启用该功能一致（只按内置规则拦截：朋友圈、微信小程序名单）。
  desktopBlock: '',
  desktopAllow: '',
  // 桌面名单的时间元数据（与网页名单同一口径）：
  //   desktopAllowMeta[进程名] = { effectiveAt, at, forced, ackedAt, cat, what, reason }
  //   desktopBlockMeta[进程名] = { removeAt, at }
  // 进程名使用 normApp 归一后的写法（小写、不带 .exe）。
  desktopAllowMeta: {},
  desktopBlockMeta: {},
};

/**
 * 某一项的出厂默认值。
 *
 * 默认值的唯一事实源。显示“默认 N”或执行“恢复默认”时一律调用此处，
 * 不要另行抄写数字，避免与代码默认值漂移。
 */
export function defaultOf(key) {
  return DEFAULT_SETTINGS[key];
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return { ...fallback };
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...fallback, ...o };
  } catch {
    return { ...fallback };
  }
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------
// 数字字段兜底：非法值回退默认值。
// 历史文件可能存有 null（非数字被 JSON 化为 null），参与数值比较时按 0 处理，
// 会导致限额判断恒为真；写入与读取两端都要拦截。
// Number(null) 与 Number('') 都等于 0 且通过 isFinite，必须先判空值，不能只依赖 isFinite。
function sanitizeNumbers(o) {
  const out = { ...o };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof DEFAULT_SETTINGS[k] !== 'number') continue;
    const v = out[k];
    const blank = v === null || v === undefined || (typeof v === 'string' && !v.trim());
    if (blank) { out[k] = DEFAULT_SETTINGS[k]; continue; }
    const n = Number(v);
    out[k] = Number.isFinite(n) ? n : DEFAULT_SETTINGS[k];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Browser Observer 的设置
// ---------------------------------------------------------------------------
// 权威副本存放在本地服务，控制台与扩展都读写这一份。
// 扩展运行时读 chrome.storage（每页读取，避免 HTTP 延迟），由 background.js 定时对账，
// 有变化才回写 chrome.storage。
const BROWSER_FILE = dataPath('shared/browser-settings.json');

export const DEFAULT_BROWSER_SETTINGS = {
  mainTextMax: 1500,
  focusOn: false,
  whitelist: [],
  blacklist: [],
  // 名单时间元数据：
  //   whitelistMeta[原始条目] = { effectiveAt, at, forced, ackedAt, kind, reason }
  //     effectiveAt 为空/0 = 老数据，立即生效；否则到点才放行（5 分钟冷静期）。
  //   blacklistMeta[原始条目] = { removeAt, at }
  //     removeAt 为空/0 = 正常拦截；否则 24 小时后由服务端清理移除。
  // 键使用名单中的原始字符串（可能含 `host:port`），不做归一，避免端口冲突。
  whitelistMeta: {},
  blacklistMeta: {},
  aiBaseUrl: 'https://api.deepseek.com',
  aiModel: 'deepseek-flash',
  aiKey: '',
  aiModelNote: '',          // 模型备注，不参与判断
  focusGoal: '',
  // 站点类别表：域名 → { kind, scope, paths, by, at, reason, confidence }。
  // kind = work / life / trade / entertain / mixed / unknown（见 observers/browser/site-kind.js）；
  // scope = site（整站）/ entry（只默认入口）/ path（只 paths 前缀）。
  // 唯一权威；旧布尔表 feedSites 已删除。
  siteKinds: {},
  // 工具站名单：域名 → { paths, by, reason, at, declined }。
  //   paths：免判路径前缀；空数组 = 整站免判。
  //   by：'ai'（AI 提名、用户确认）| 'user'（用户手动添加）。
  //   declined：拒绝次数，连续两次后不再提名（设置页可清除）。
  // 一个域名一条记录；前缀后必须是 `/` 或结束，避免 /dictionary 误中 /dictionaryfoo。
  // 与 siteKinds 互斥：同一域名只能出现在一边，设置页负责去重。
  toolSites: {},
  // 工具站候选：域名 → { paths, kind, confidence, reason, at, declined }。
  // 由 /api/tool-site-propose 写入，界面提示用户确认；确认后写入 toolSites（by='user'）。
  toolSiteProposals: {},
  // 同站采样降频开关：关闭 = 逐页判定，不进入每 5 次调 1 次的节奏。
  toolSiteSampling: true,
  // 浏览器侧两种缓存的有效期：页面结论 24 小时、站点性质 3 个月。
  // verdictTtlDays：页面结论 TTL；siteTtlDays：站点性质 TTL，内置名单不过期。
  verdictTtlDays: 1,
  siteTtlDays: 90,
  // 浏览器侧三条日限额：
  //   pageDailyCap：网页内容判定每日上限（缓存命中不占）；
  //   siteKindDailyCap：站点性质判定每日上限；
  //   siteDailyCap：工具站复核每日上限。
  // 存于 browser-settings.json，由扩展每分钟对账下发；0 = 当天不调用。
  pageDailyCap: 200,
  siteKindDailyCap: 20,
  siteDailyCap: 10,
  // 同站采样降频阈值，可在「限额管理」调整，扩展读取这两个数。
  // 网页申诉结论：页面键 → { allow, by:'user', at, until, key, host, reason, url, note }。
  // 与 siteKinds 不同：siteKinds 记录站点类别，这里记录“这一页七天内放行”。
  // 键为扩展计算的 pageKey，到期失效；无 until 的老条目不认。
  // 判定时先查这里，命中直接放行，不调 AI、不计费。
  pageVerdicts: {},
  // 已弃用：网页判定按「用量 › 模型定价规则」的文字价计费；字段仅为兼容旧配置保留。
  priceInput: '',
  priceOutput: '',
  // 面板开发者功能：主界面进入/退出开发者模式时写入，扩展只读。
  // false = 普通面板：只保留「重新抓取」，不显示诊断日志、同步设置与诊断报告。
  panelDev: false,
};

/** 读整份（含 rev）。rev 供扩展轮询：没变化就不传设置。 */
export function readBrowserSettings() {
  const o = readJson(BROWSER_FILE, { rev: 0, at: 0, settings: DEFAULT_BROWSER_SETTINGS });
  return {
    rev: o.rev || 0,
    // 数据根标识：首装首次对接时写入。扩展按它判断「服务端换了一份数据根」，
    // 换了就丢掉本地旧副本、以服务端为准（2026-12-12）。
    epoch: Number(o.epoch) || 0,
    at: o.at || 0,
    lastPull: o.lastPull || 0,        // 扩展最后一次拉取的时刻
    // 分浏览器的拉取时刻：键为 chrome / edge / brave / opera / other；
    // 同家族多 profile 合并为一个时刻。
    pullers: (o.pullers && typeof o.pullers === 'object' && !Array.isArray(o.pullers))
      ? o.pullers : {},
    // 扩展最后一次推送的时刻与摘要（诊断用）。
    // 与 lastPull 分开记录，用于区分“扩展活着但推不上去”与正常状态。
    lastPush: o.lastPush || null,
    settings: { ...DEFAULT_BROWSER_SETTINGS, ...(o.settings || {}) },
  };
}

/**
 * 记录扩展最后一次推送设置（诊断用）。
 * 不 bump rev：这不是设置变化，避免扩展多余对账。
 * 只存键名与条数，不存值（可能包含 API 密钥）。
 */
export function setBrowserLastPush(v) {
  const o = readJson(BROWSER_FILE, { rev: 0, at: 0, settings: DEFAULT_BROWSER_SETTINGS });
  o.lastPush = v || null;
  writeJson(BROWSER_FILE, o);
}

/**
 * 记录扩展最近一次对账时刻，供控制台显示同步状态。
 * 节流 20 秒；按浏览器家族分别记录（pullers）。
 */
let _lastPullWrite = {};
export function touchBrowserPull(family) {
  const now = Date.now();
  const f = String(family || 'other');
  if (now - (_lastPullWrite[f] || 0) < 20000) return;
  _lastPullWrite[f] = now;
  const o = readJson(BROWSER_FILE, { rev: 0, at: 0, settings: DEFAULT_BROWSER_SETTINGS });
  o.lastPull = now;
  const p = (o.pullers && typeof o.pullers === 'object' && !Array.isArray(o.pullers))
    ? { ...o.pullers } : {};
  p[f] = now;
  o.pullers = p;
  try { writeJson(BROWSER_FILE, o); } catch { /* 写不进去只影响显示 */ }
}

/**
 * 服务启动时复位面板开发者开关。
 *
 * 开发者模式是主界面的内存态：服务重启后不存在活跃会话，磁盘上的 panelDev=true
 * 只能是上次未收回的残留（托盘退出时 pagehide 请求可能发不出去）。
 * 启动时复位，避免残留跨重启复活。
 * @returns 是否写盘（false = 本来就关闭，不推 rev）
 */
export function resetBrowserPanelDev() {
  const o = readJson(BROWSER_FILE, { rev: 0, at: 0, settings: DEFAULT_BROWSER_SETTINGS });
  if (!o.settings || o.settings.panelDev !== true) return false;
  o.settings.panelDev = false;
  o.rev = (o.rev || 0) + 1;
  o.at = Date.now();
  writeJson(BROWSER_FILE, o);
  return true;
}

// aiKey 传空字符串 = 不改动；要清空密钥传 '__CLEAR__'。
export function writeBrowserSettings(patch) {
  const cur = readBrowserSettings();
  const next = { ...cur.settings, ...(patch || {}) };
  // 数据根标识只写一次：首次对接时由 server 传入 brEpoch；之后原样保留。
  const epoch = Number(patch && patch.brEpoch) || cur.epoch || 0;
  delete next.brEpoch;
  if (!patch || !patch.aiKey) next.aiKey = cur.settings.aiKey;
  if (patch && patch.aiKey === '__CLEAR__') next.aiKey = '';
  // 提示词覆盖层已移除；保留 delete 以兜住旧版扩展可能推回的 prompts 字段。
  delete next.prompts;
  // focusGoal 不存这一份：权威在 settings.json，下发时由 browserSettingsOut 注入；
  // 扩展/面板推上来的值在 POST 侧丢弃，避免两份配置漂移。
  delete next.focusGoal;
  // 名单删除后同步清理元数据；不补时间，新增条目的时间由 /api/web-list 写入。
  const normKey = (h) => String(h || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  for (const [listKey, metaKey] of [['whitelist', 'whitelistMeta'], ['blacklist', 'blacklistMeta']]) {
    const arr = Array.isArray(next[listKey]) ? next[listKey] : [];
    const meta = next[metaKey];
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) { next[metaKey] = {}; continue; }
    const kept = {};
    for (const [k, v] of Object.entries(meta)) {
      if (arr.some(raw => raw === k || normKey(raw) === normKey(k))) kept[k] = v;
    }
    next[metaKey] = kept;
  }
  // 保留顶层诊断字段：推送后 pullers 不能归零。
  const out = { rev: cur.rev + 1, at: Date.now(), lastPull: cur.lastPull,
                pullers: cur.pullers || {}, lastPush: cur.lastPush, epoch, settings: next };
  writeJson(BROWSER_FILE, out);
  return out;
}

/** 页面使用的版本：密钥打码，真值不出本进程。 */
export function publicBrowserSettings() {
  const { rev, at, lastPull, settings } = readBrowserSettings();
  const s = { ...settings };
  s.aiKeyMasked = maskKey(s.aiKey || '');
  s.aiKeySet = !!s.aiKey;
  delete s.aiKey;
  s.rev = rev;
  s.at = at;
  s.lastPull = lastPull;
  return s;
}

// 设置读取的 1 秒缓存：避免高频调用反复读盘与 JSON.parse。
// 写入设置时立即作废；返回浅拷贝，调用方修改字段不影响缓存。
let _setCache = { at: 0, out: null };

export function readSettings() {
  const now = Date.now();
  if (_setCache.out && now - _setCache.at < 1000) return { ..._setCache.out };
  const s = sanitizeNumbers(readJson(SETTINGS_FILE, DEFAULT_SETTINGS));
  // 以下字段存于隐藏层 advanced.json；统一在出口覆盖，保证所有读取点拿到同一值。
  s.windowScoreFloor = adv('windowScoreFloor');
  s.windowConfFloor = adv('windowConfFloor');
  s.ruleNameMinW = adv('ruleNameMinW');
  s.ruleNameMaxW = adv('ruleNameMaxW');
  s.flowStatDays = adv('flowStatDays');
  s.keepS = adv('keepS');
  s.glanceS = adv('glanceS');
  // 限额页不再提供编辑后，这两项仅存于隐藏层。
  s.coolMinutes = adv('coolMinutes');
  s.retentionDays = adv('retentionDays');
  delete s.retentionMonths;   // 旧键（2026-12-11 改为按天）；下次保存设置时不再写回
  _setCache = { at: now, out: s };
  return { ...s };
}

// ── 模型定价 ──────────────────────────────────────────────────────
// 六个数一档，两档（文字 / 读图）；此处只做归一化与合并，界面在「用量 › 模型定价规则」。
const PRICE_KEYS = ['hitOff', 'hitPeak', 'missOff', 'missPeak', 'outOff', 'outPeak'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 校验日期真实存在（排除 2026-02-31 这类格式合法、日期非法的值）。 */
const isRealDate = s => {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00');
  return !Number.isNaN(d.getTime()) && d.getDate() === Number(s.slice(8, 10));
};
const priceNum = v => Math.max(0, Number(v) || 0);
/** 高峰时段表：只接收合法时间，最多 12 段。 */
const normSlots = list => (Array.isArray(list) ? list : [])
  .filter(s => s && TIME_RE.test(String(s.start || '')) && TIME_RE.test(String(s.end || '')))
  .slice(0, 12)
  .map(s => ({ start: String(s.start), end: String(s.end) }));
/** 例外日期表：只接收合法日期，丢弃 from > to，按开始日期排序。 */
const normExceptions = list => (Array.isArray(list) ? list : [])
  .filter(e => e && isRealDate(String(e.from || '')) && isRealDate(String(e.to || '')))
  .map(e => ({ from: String(e.from), to: String(e.to), mode: e.mode === 'peak' ? 'peak' : 'off' }))
  .filter(e => e.from <= e.to)
  .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  .slice(0, 120);

/** 合并外部传入的定价：只接收白名单字段与合法时间段。 */
export function mergePricing(cur, patch) {
  const out = {
    ...DEFAULT_SETTINGS.pricing,
    ...(cur || {}),
    text:   { ...DEFAULT_SETTINGS.pricing.text,   ...((cur || {}).text   || {}) },
    vision: { ...DEFAULT_SETTINGS.pricing.vision, ...((cur || {}).vision || {}) },
    models: { ...((cur || {}).models || {}) },
    peakSlots: Array.isArray((cur || {}).peakSlots) ? cur.peakSlots.slice() : [],
    exceptions: Array.isArray((cur || {}).exceptions) ? cur.exceptions.slice() : [],
  };
  if (!patch || typeof patch !== 'object') return out;
  if (patch.peakRule === 'none' || patch.peakRule === 'workday' || patch.peakRule === 'all_days') {
    out.peakRule = patch.peakRule;
  }
  // 按型号的价：整份替换；key 为 `name|url`，值只接收六个价字段与型号级高峰规则。
  if (patch.models && typeof patch.models === 'object' && !Array.isArray(patch.models)) {
    const m = {};
    for (const [key, val] of Object.entries(patch.models)) {
      if (typeof key !== 'string' || !key || key.length > 240) continue;
      if (!val || typeof val !== 'object') continue;
      const t = {};
      for (const k of PRICE_KEYS) t[k] = priceNum(val[k]);
      if (val.peakRule === 'none' || val.peakRule === 'workday' || val.peakRule === 'all_days') {
        t.peakRule = val.peakRule;
      }
      if (Array.isArray(val.peakSlots)) t.peakSlots = normSlots(val.peakSlots);
      if (Array.isArray(val.exceptions)) t.exceptions = normExceptions(val.exceptions);
      m[key] = t;
    }
    out.models = m;
  }
  // 全局规则已固化到现有型号；新增型号不再继承。
  if (patch.modelRules === true) out.modelRules = true;
  if (Array.isArray(patch.peakSlots)) {
    out.peakSlots = normSlots(patch.peakSlots);
  }
  // 例外日期：只接收合法日期与两种档位；from > to 直接丢弃。
  if (Array.isArray(patch.exceptions)) {
    out.exceptions = normExceptions(patch.exceptions);
  }
  for (const tier of ['text', 'vision']) {
    const src = patch[tier];
    if (!src || typeof src !== 'object') continue;
    for (const k of PRICE_KEYS) if (src[k] !== undefined) out[tier][k] = priceNum(src[k]);
  }
  return out;
}

/**
 * 实际计费使用的价格。
 * 缺省规则（估算偏高，不会少算）：
 *   · 缓存命中价未填 → 按缓存未命中价；
 *   · 同一档只填了空闲或高峰一列 → 两列都按已填的价。
 * 旧字段 pricePerMillion* / mlPrice* 已删除（值已迁入 pricing）。
 */
export function pricingOf(s = readSettings()) {
  const p = mergePricing(DEFAULT_SETTINGS.pricing, s.pricing);
  const fill = (t) => {
    if (!t.hitOff)  t.hitOff  = t.missOff;
    if (!t.hitPeak) t.hitPeak = t.missPeak;
    // 同一档两列只填一列时，两列使用同一价格。
    const pair = (offKey, peakKey) => {
      const off = t[offKey], peak = t[peakKey];
      if (off && !peak) t[peakKey] = off;
      else if (peak && !off) t[offKey] = peak;
    };
    pair('missOff', 'missPeak');
    pair('outOff',  'outPeak');
    pair('hitOff',  'hitPeak');
    return t;
  };
  fill(p.text);
  fill(p.vision);
  // 型号价使用同一套缺省规则。
  for (const t of Object.values(p.models || {})) fill(t);
  return p;
}

/**
 * 一次性迁移：把当前全局高峰规则 / 例外日期 / 阶梯定价复制进现有型号，
 * 完成后置 pricing.modelRules=true；新增型号不继承。
 * 幂等：已迁移返回 false。
 */
export function ensurePricingModelRules(){
  const s = readSettings();
  const p = s.pricing || {};
  if (p.modelRules === true) return false;
  const models = { ...(p.models || {}) };
  const seen = new Set();
  for (const m of (s.modelPool || [])) {
    if (!m || !m.name) continue;
    const key = String(m.name) + '|' + String(m.url || '');
    if (seen.has(key)) continue;
    seen.add(key);
    const cur = models[key] || {};
    const base = p[m.type === 'vision' ? 'vision' : 'text'] || {};
    const t = {};
    for (const k of PRICE_KEYS) t[k] = Number(cur[k]) || Number(base[k]) || 0;
    t.peakRule = cur.peakRule || p.peakRule || 'none';
    t.peakSlots = Array.isArray(cur.peakSlots) ? cur.peakSlots : (p.peakSlots || []).map(x => ({ ...x }));
    t.exceptions = Array.isArray(cur.exceptions) ? cur.exceptions : (p.exceptions || []).map(x => ({ ...x }));
    models[key] = t;
  }
  writeSettings({ pricing: { ...p, models, modelRules: true } });
  return true;
}

/**
 * 判断某时刻是否处于高峰时段（支持跨零点时段，如 22:00–02:00）。
 *
 * 判定顺序：
 *   ① peakRule='none' 或无时段 → 非高峰，例外日期不生效；
 *   ② 命中例外日期：'off' = 当天全天空闲；'peak' = 视为工作日，继续按时段判断；
 *   ③ 未命中例外且规则为「工作日」：周六、周日全天非高峰；
 *   ④ 落在任一时段内 = 高峰。
 */
export function isPeakAt(ts, pricing) {
  const p = pricing || pricingOf();
  if (p.peakRule === 'none' || !p.peakSlots.length) return false;
  const d = new Date(ts);
  const p2 = n => String(n).padStart(2, '0');
  const day = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  const ex = (p.exceptions || []).find(e => e && day >= e.from && day <= e.to);
  if (ex && ex.mode !== 'peak') return false;
  if (!ex && p.peakRule === 'workday' && (d.getDay() === 0 || d.getDay() === 6)) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  const toMin = t => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));
  return p.peakSlots.some(s => {
    const a = toMin(s.start), b = toMin(s.end);
    return a <= b ? (m >= a && m < b) : (m >= a || m < b);
  });
}

// 保存设置。aiKey 传空字符串 = 不改动。
// ── 模型池 / 槽位 ──────────────────────────────────────────────────
const SLOT_KEYS = ['browser', 'desktop', 'summarizer', 'judge'];

/** 模型池：只保留白名单字段；密钥传空 = 沿用旧值。 */
/**
 * 模型字段可用性检查：
 *   · 模型型号与密钥：非空、可见 ASCII（0x21–0x7E，排除空格 / 中文 / 全角）；
 *   · 接口地址：可被 URL 解析且协议为 http / https。
 * @returns null 可用；否则返回出错字段名（'name' / 'url' / 'key' / 'shape'）。
 * 这是唯一判据：保存校验、页面「配置无效」标记、定价统计过滤都使用它。
 */
const MODEL_FIELD_ASCII = /^[\x21-\x7E]+$/;
function isHttpServiceUrl(v){
  try {
    const u = new URL(String(v || ''));
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch { return false; }
}
export function modelConfigIssue(m){
  if(!m || typeof m !== 'object') return 'shape';
  const name = String(m.name || '').trim();
  const url = String(m.url || '').trim();
  const key = String(m.key || '').trim();
  if(!name || !MODEL_FIELD_ASCII.test(name)) return 'name';
  if(!isHttpServiceUrl(url)) return 'url';
  if(!key || !MODEL_FIELD_ASCII.test(key)) return 'key';
  return null;
}
export const modelConfigInvalid = m => !!modelConfigIssue(m);

export function mergeModelPool(list, cur){
  if(!Array.isArray(list)) return Array.isArray(cur) ? cur : [];
  const old = new Map((Array.isArray(cur) ? cur : []).map(m => [m.id, m]));
  const out = [];
  for(const m of list.slice(0, 30)){
    if(!m || typeof m !== 'object') continue;
    const id = String(m.id || '').trim().slice(0, 40);
    if(!id || out.some(x => x.id === id)) continue;
    const prev = old.get(id);
    const name = String(m.name || '').trim().slice(0, 120);
    out.push({
      id,
      type: m.type === 'vision' ? 'vision' : 'text',
      // 昵称必填：同一型号可能配多把密钥，靠昵称区分；缺失时回退型号名，避免空标题。
      nick: String(m.nick || '').trim().slice(0, 60) || name || '未命名',
      name,
      url:  String(m.url || '').trim().slice(0, 300),
      key:  m.key ? String(m.key).trim().slice(0, 400) : (prev ? prev.key : ''),
    });
  }
  return out;
}

/**
 * 判重：**型号 + 密钥** 决定一个模型是不是同一个（昵称不参与）。
 * 同型号不同 key（给不同任务各配一把）是允许的。
 * @returns 重复的那一条（没有重复返回 null）
 */
export function findDuplicateModel(pool, candidate){
  const key = String(candidate.key || '');
  return (pool || []).find(m =>
    m.id !== candidate.id
    && (m.type || 'text') === (candidate.type || 'text')
    && String(m.name || '') === String(candidate.name || '')
    && String(m.key || '') === key
  ) || null;
}

/** 槽位绑定：四个键、值必须是池里存在的模型 id（由调用方校验存在性）。 */
export function mergeModelSlots(patch, cur){
  const out = { ...{ browser: '', desktop: '', summarizer: '', judge: '' }, ...(cur || {}) };
  if(!patch || typeof patch !== 'object') return out;
  for(const k of SLOT_KEYS){
    if(patch[k] === undefined) continue;
    out[k] = String(patch[k] || '').slice(0, 40);
  }
  return out;
}

export function writeSettings(patch) {
  const cur = readSettings();
  const next = { ...cur };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (patch[k] === undefined) continue;
    if ((k === 'aiKey' || k === 'winKey' || k === 'mlKey') && !String(patch[k] || '').trim()) continue;
    if (k === 'pricing') { next.pricing = mergePricing(cur.pricing, patch.pricing); continue; }
    if (k === 'modelPool')  { next.modelPool  = mergeModelPool(patch.modelPool, cur.modelPool); continue; }
    if (k === 'modelSlots') { next.modelSlots = mergeModelSlots(patch.modelSlots, cur.modelSlots); continue; }
    if (typeof DEFAULT_SETTINGS[k] === 'number') {
      const v = patch[k];
      // 空输入框与 null 视为“未填写”，不能存成 0（0 会改变行为）；空 = 不改动。
      if (v === null || v === undefined) continue;
      if (typeof v === 'string' && !v.trim()) continue;
      const n = Number(v);
      if (!Number.isFinite(n)) continue;   // 非法值保留原值
      next[k] = n;
    } else if (typeof DEFAULT_SETTINGS[k] === 'boolean') {
      // 字符串 'true'/'false' 也接受（表单值）。
      const v = patch[k];
      next[k] = (v === true || v === 'true' || v === 1 || v === '1');
    } else {
      // 字数上限：专注目标 50 字、辅助背景 120 字；空值原样保存表示“未填写”，
      // 判定侧在空值时回退 DEFAULT_* 常量。
      if (k === 'focusGoal')   { next[k] = String(patch[k]).slice(0, 50);  continue; }
      if (k === 'userContext') { next[k] = String(patch[k]).slice(0, 120); continue; }
      // 自动休眠来源：只接受白名单值，其余置空。
      if (k === 'sleepCause')       { next[k] = patch[k] === 'gap' ? 'gap' : ''; continue; }
      if (k === 'sleepResumeMode')  { next[k] = (patch[k] === 'full' || patch[k] === 'logonly') ? patch[k] : ''; continue; }
      if (k === 'desktopAllowMeta' || k === 'desktopBlockMeta') {
        next[k] = (patch[k] && typeof patch[k] === 'object' && !Array.isArray(patch[k]))
          ? { ...patch[k] } : (cur[k] || {});
        continue;
      }
      next[k] = String(patch[k]);
    }
  }
  // 桌面名单删除后同步清理元数据。
  for (const [listKey, metaKey] of [['desktopAllow', 'desktopAllowMeta'], ['desktopBlock', 'desktopBlockMeta']]) {
    const names = new Set(parseNameList(next[listKey]));
    const meta = next[metaKey] || {};
    for (const k of Object.keys(meta)) if (!names.has(normApp(k))) delete meta[k];
    next[metaKey] = meta;
  }
  writeJson(SETTINGS_FILE, next);
  _setCache = { at: 0, out: null };     // 刚写过：缓存作废
  // 判定开关切换时记录一条流水，用于区分“没判”和“判不出来”（见 observe-log.mjs）。
  if ((next.observeOn !== false) !== (cur.observeOn !== false)) {
    recordObserveToggle(next.observeOn !== false, 'settings');
  }
  return next;
}

/**
 * 删除模型后清空残留配置：模型删除后不得继续使用。
 * 密钥通常传空表示不改动；此处直接写盘，绕开该约定。
 * @param slots 要清空的槽位名（summarizer / desktop / judge；browser 由调用方处理）
 */
export function clearSlotLegacyConfig(slots){
  const cur = readSettings();
  const next = { ...cur };
  const clear = (slot, modelK, urlK, keyK) => {
    if(!slots.includes(slot)) return false;
    if(!next[modelK] && !next[urlK] && !next[keyK]) return false;
    next[modelK] = ''; next[urlK] = ''; next[keyK] = '';
    return true;
  };
  let changed = false;
  changed = clear('summarizer', 'aiModel', 'aiBaseUrl', 'aiKey') || changed;
  changed = clear('desktop', 'winModel', 'winBaseUrl', 'winKey') || changed;
  changed = clear('judge', 'mlModel', 'mlBaseUrl', 'mlKey') || changed;
  if(changed){
    writeJson(SETTINGS_FILE, next);
    _setCache = { at: 0, out: null };
  }
  return changed;
}

// 页面使用的版本：密钥打码，仅保留尾部用于确认。
export function publicSettings() {
  const s = readSettings();
  return {
    ...s,
    // 以下字段存于隐藏层 advanced.json；页面仍读 SETTINGS.xxx，这里统一注入。
    windowAskMs: adv('windowAskMs'),
    windowRecheckMs: adv('windowRecheckMs'),
    windowMinGapMs: adv('windowMinGapMs'),
    aiKey: '',
    aiKeyMasked: s.aiKey ? maskKey(s.aiKey) : '',
    aiKeySet: !!s.aiKey,
    // 窗口判定独立密钥，只返回打码版本。
    winKeyMasked: s.winKey ? maskKey(s.winKey) : '',
    winKeySet: !!s.winKey,
    // 读图（多模态）密钥，只返回打码版本。
    mlKeyMasked: s.mlKey ? maskKey(s.mlKey) : '',
    mlKeySet: !!s.mlKey,
    // 模型池密钥同样只返回打码版本，明文不出本进程。
    modelPool: (s.modelPool || []).map(m => ({
      id: m.id, type: m.type, nick: m.nick || m.name || '未命名',
      name: m.name, url: m.url,
      keyMasked: m.key ? maskKey(m.key) : '', keySet: !!m.key,
      // 页面据此显示「配置无效」，并排除在定价统计与绑定之外。
      invalid: modelConfigInvalid(m),
    })),
  };
}

export function maskKey(k) {
  const t = String(k);
  if (t.length <= 8) return '••••';
  // 使用 U+2022（`•`）作为掩码字符，与密码框原生圆点一致。
  return t.slice(0, 5) + '••••••' + t.slice(-4);
}

// ---------------------------------------------------------------------------
// 桌面端的拦截 / 放行名单
// ---------------------------------------------------------------------------

/** 把多行文本拆成程序名列表；统一小写并去掉 .exe。 */
export function parseNameList(text) {
  return String(text || '')
    .split('\n')
    .map(normApp)
    .filter(Boolean);
}

// 桌面端每轮判定都使用这两份名单，按文件修改时间缓存：设置改动后 mtime 变化，下次判定生效。
let listCache = {
  sig: -1, expireAt: 0, block: [], allow: [], captureDeny: [], browsers: [],
  // 两个总开关同时缓存：主循环高频读取，避免重复读盘。
  observeOn: true, maskOn: true,
};
export function readDesktopLists() {
  try {
    // 签名包含 advanced.json 的 mtime：隐藏层参数变化时缓存必须失效。
    const sig = fs.statSync(SETTINGS_FILE).mtimeMs + '|' + advStamp();
    // 放行冷静期到点时 settings.json 不会变化；缓存记录最早到点时刻 expireAt，到点强制重建。
    if (sig === listCache.sig && (!listCache.expireAt || Date.now() < listCache.expireAt)) {
      return listCache;
    }
    const s = readSettings();
    const allowMeta = s.desktopAllowMeta || {};
    const now = Date.now();
    const pendingAt = Object.values(allowMeta)
      .map(m => Number(m && m.effectiveAt) || 0)
      .filter(t => t > now);
    listCache = {
      sig,
      // 缓存到期时刻：最早的待生效条目；无待生效条目时为 0（仅按 mtime 失效）。
      expireAt: pendingAt.length ? Math.min(...pendingAt) : 0,
      block: parseNameList(s.desktopBlock),
      // 放行名单的 5 分钟冷静期：未到点的条目不算放行。
      allow: parseNameList(s.desktopAllow).filter(n => {
        const at = Number((allowMeta[n] || {}).effectiveAt) || 0;
        return !at || at <= now;
      }),
      // 禁止截图的程序：控制是否读取屏幕内容，不影响拦截判定。
      captureDeny: parseNameList(s.captureDeny),
      // 浏览器名单追加到出厂名单；没有扩展接管的浏览器不认作已接管，改由桌面 Observer 直接判定。
      // 未知自定义进程名保留，不替用户删除数据。
      browsers: parseNameList(s.browserApps).filter(a =>
        a === 'msedge' || a === 'chrome'
        || !['firefox', 'brave', 'opera', 'vivaldi', 'chromium', 'iexplore'].includes(a)),
      // 窗口判定参数一并缓存，主循环高频使用。
      windowScoreFloor: s.windowScoreFloor,
      windowConfFloor: s.windowConfFloor,
      windowAskMs: adv('windowAskMs'),
      windowRecheckMs: adv('windowRecheckMs'),
      observeOn: s.observeOn !== false,
      maskOn: s.maskOn !== false,
    };
  } catch {
    // 读取失败沿用上一次缓存；启动初期为空 = 不拦截。
  }
  return listCache;
}

// ---------------------------------------------------------------------------
// 用量：按天记录，只记数字，不记内容和网址
// ---------------------------------------------------------------------------
const today = () => {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * 记账的跨进程互斥。
 *
 * 服务进程与 dev 脚本共用同一份 usage.json，而记账是“读 → 改 → 写”；
 * 并发写入会互相覆盖，导致账目丢失。
 * 使用独占锁文件（wx 原子创建）串行化；抢不到锁时退化为直接写，不阻塞调用本身。
 */
function withUsageLock(fn){
  const lock = USAGE_FILE + '.lock';
  const sleep = ms => {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
    catch { const t = Date.now(); while (Date.now() - t < ms) { /* 兜底忙等 */ } }
  };
  for(let i = 0; i < 40; i++){
    try{
      const fd = fs.openSync(lock, 'wx');
      try { return fn(); }
      finally {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        try { fs.unlinkSync(lock); } catch { /* 忽略 */ }
      }
    }catch(e){
      if(!e || e.code !== 'EEXIST') throw e;
      // 锁超过 10 秒 = 上一个写者崩了，清掉重试
      try{
        if(Date.now() - fs.statSync(lock).mtimeMs > 10000){ fs.unlinkSync(lock); continue; }
      }catch{ /* 锁刚消失，下一轮重试 */ }
      sleep(5 + (i % 5) * 5);
    }
  }
  return fn();
}

export function recordUsage({ ok, promptTokens = 0, completionTokens = 0,
                              cacheHitTokens = 0, note = '', kind = 'block',
                              modelKey = '', ts = 0, browserSrv = false }) {
  return withUsageLock(() => recordUsageRaw({ ok, promptTokens, completionTokens,
                                              cacheHitTokens, note, kind,
                                              modelKey, ts, browserSrv }));
}

function recordUsageRaw({ ok, promptTokens = 0, completionTokens = 0,
                          cacheHitTokens = 0, note = '', kind = 'block',
                          modelKey = '', ts = 0, browserSrv = false }) {
  const u = readJson(USAGE_FILE, { days: {} });
  if (!u.days) u.days = {};
  // 按调用发生的日期记账：重判历史日时，调用与费用都记在今天。
  // ts 用于指定调用发生时刻（网页代理按请求开始时刻记高峰）。
  const when = Number(ts) || Date.now();
  const wd = new Date(when);
  const k = `${wd.getFullYear()}-${String(wd.getMonth() + 1).padStart(2, '0')}-${String(wd.getDate()).padStart(2, '0')}`;
  const d = u.days[k] || { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, lastNote: '' };
  // 首次由服务端代理记网页调用时，把当天旧扩展写入的 page 账（含站点性质的合并总数）
  // 换算为纯网页判定：扣除 site-kind-ext / site-kind 的数值后再标记 browserSrv。
  if (browserSrv && !d.browserSrv) {
    const pg = d.kinds && d.kinds.page;
    if (pg) {
      const ext = d.kinds[d.siteKindSplit ? 'site-kind-ext' : 'site-kind'] || {};
      for (const f of ['calls', 'failed', 'promptTokens', 'completionTokens',
                       'cacheHitTokens', 'peakPromptTokens', 'peakCompletionTokens',
                       'peakCacheHitTokens']) {
        if (ext[f]) pg[f] = Math.max(0, (pg[f] || 0) - ext[f]);
      }
    }
    d.browserSrv = 1;
  }
  // calls 只计成功调用，失败只进 failed；与扩展侧口径一致，便于直接相加对比。
  if (ok) d.calls += 1;
  if (!ok) d.failed += 1;
  d.promptTokens += promptTokens;
  d.completionTokens += completionTokens;
  if (note) d.lastNote = String(note).slice(0, 200);
  // 按用途分别记录（block = 判时间块，window = 判窗口）；
  // 两类调用量级差异大，合并后无法单独统计费用。
  d.kinds = d.kinds || {};
  const kk = d.kinds[kind] || (d.kinds[kind] = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0 });
  if (ok) kk.calls += 1;
  if (!ok) kk.failed += 1;
  kk.promptTokens += promptTokens;
  kk.completionTokens += completionTokens;
  // ── 分档计价需要的两项 ──────────────────────────────────────────
  // ① 输入中命中缓存的 token 数（供应商返回 prompt_cache_hit_tokens 时才有）；
  // ② 落在高峰时段的那部分量。
  // 只新增字段：历史天没有这两项，计费时按「未命中 + 空闲」处理。
  const hit = Math.min(Math.max(0, Number(cacheHitTokens) || 0), promptTokens);
  // 高峰规则按调用所属型号取；显式给出型号时按该型号规则（网页代理记账），
  // 否则按用途所属槽位的当前型号，缺失时退回全局规则。
  const rule = modelKey ? modelPricingByKey(modelKey) : modelPricingOfKind(kind);
  const effPricing = rule || pricingOf();
  const peak = promptTokens > 0 && isPeakAt(when, effPricing);
  const add = (x) => {
    if (hit) x.cacheHitTokens = (x.cacheHitTokens || 0) + hit;
    if (peak) {
      x.peakPromptTokens = (x.peakPromptTokens || 0) + promptTokens;
      x.peakCompletionTokens = (x.peakCompletionTokens || 0) + completionTokens;
      // 高峰调用中命中缓存的输入 token：高峰与平峰调用的命中率可能不同，
      // 只存高峰总量再按比例分摊会与账单产生偏差，此处按调用精确累计。
      if (hit) x.peakCacheHitTokens = (x.peakCacheHitTokens || 0) + hit;
    }
  };
  for (const x of [d, kk]) add(x);
  // 调用时固化金额（2026-12-24 用户定）：按本次调用当时的单价算出花费并存入 cost。
  // 之后改价或清理过期例外日期都不再重算历史，只有新调用按新单价累计。
  const missTokens = Math.max(0, promptTokens - hit);
  const callCost = peak
    ? (hit * effPricing.hitPeak + missTokens * effPricing.missPeak
       + completionTokens * effPricing.outPeak) / 1e6
    : (hit * effPricing.hitOff + missTokens * effPricing.missOff
       + completionTokens * effPricing.outOff) / 1e6;
  kk.cost = (typeof kk.cost === 'number' ? kk.cost : 0) + callCost;
  // 按型号分桶：网页调用在响应时刻记下实际型号，历史日期按当时型号计价；
  // 同一天切换型号也不会被当前槽位型号覆盖。
  if (modelKey) {
    kk.models = kk.models || {};
    const mm = kk.models[modelKey] || (kk.models[modelKey] =
      { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0 });
    if (ok) mm.calls += 1;
    if (!ok) mm.failed += 1;
    mm.promptTokens += promptTokens;
    mm.completionTokens += completionTokens;
    add(mm);
    mm.cost = (typeof mm.cost === 'number' ? mm.cost : 0) + callCost;
  }
  u.days[k] = d;
  writeJson(USAGE_FILE, u);
  return d;
}

/** 今天某一用途的调用次数（按用途分别记录）。 */
export function kindCallsToday(kind = 'block') {
  const u = readJson(USAGE_FILE, { days: {} });
  const row = (u.days || {})[today()];
  return (row && row.kinds && row.kinds[kind] && row.kinds[kind].calls) || 0;
}

/**
 * 今天各档调用次数，键名沿用 usage.json 的 kinds
 *（coarse / title / deepen / sample / vision / page / block …）。
 * 台账自检使用原始档名；readUsage() 返回的是界面档名，二者不可混用。
 */
export function usageKindsToday() {
  const u = readJson(USAGE_FILE, { days: {} });
  const row = (u.days || {})[today()] || {};
  const out = {};
  for (const [k, v] of Object.entries(row.kinds || {})) out[k] = Number(v && v.calls) || 0;
  return out;
}

// 用途 → 槽位映射（记账时按型号查找规则）。
const USAGE_VISION_KINDS = new Set(['vision', 'apx-img']);
const USAGE_DAY_KINDS = new Set(['block', 'window-name', 'block-name', 'activity-name',
  'v1-rerun', 'v2-rerun']);
const USAGE_BROWSER_KINDS = new Set(['page', 'site-kind', 'site-kind-ext', 'tool-site']);
const usageSlotOf = kind => USAGE_VISION_KINDS.has(kind) ? 'judge'
  : USAGE_DAY_KINDS.has(kind) ? 'summarizer'
  : USAGE_BROWSER_KINDS.has(kind) ? 'browser' : 'desktop';

/** 四个槽位当前实际使用的型号（`{ name, url }`）；浏览器端读取自己的设置。 */
function slotModelsOf(s, bset){
  const pool = new Map(((s.modelPool || [])).map(m => [m.id, m]));
  const slotIds = s.modelSlots || {};
  const pickModel = (slot, name, url) => {
    const m = pool.get(slotIds[slot]);
    return (m && m.name) ? { name: m.name, url: m.url || '' } : { name: name || '', url: url || '' };
  };
  return {
    summarizer: pickModel('summarizer', s.aiModel, s.aiBaseUrl),
    desktop:    pickModel('desktop', s.winModel || s.aiModel, s.winBaseUrl || s.aiBaseUrl),
    browser:    { name: bset.aiModel || s.aiModel || '', url: bset.aiBaseUrl || s.aiBaseUrl || '' },
    judge:      pickModel('judge', s.mlModel, s.mlBaseUrl),
  };
}

/**
 * 某次调用所属型号的计价规则（含高峰时段与例外日期）。
 * 型号没有单独规则时返回 null，调用方退回全局规则。
 */
function modelPricingOfKind(kind){
  const s = readSettings();
  const P = pricingOf(s);
  const models = P.models || {};
  if (!Object.keys(models).length) return null;
  const slot = usageSlotOf(kind);
  const bset = slot === 'browser' ? ((readBrowserSettings().settings) || {}) : {};
  const m = slotModelsOf(s, bset)[slot];
  const mp = models[(m.name || '') + '|' + (m.url || '')];
  return (mp && mp.peakRule !== undefined) ? mp : null;
}

/** 按型号键（name|url）取计价规则；无条目返回 null。 */
function modelPricingByKey(modelKey){
  const P = pricingOf();
  const mp = (P.models || {})[modelKey];
  return (mp && mp.peakRule !== undefined) ? mp : null;
}

const USAGE_COST_FIELDS = ['calls', 'failed', 'promptTokens', 'completionTokens',
  'cacheHitTokens', 'peakPromptTokens', 'peakCompletionTokens', 'peakCacheHitTokens'];

/** 用量计价辅助：按型号价 / 槽位价计算 token 费用（readUsage 与历史冻结共用）。 */
function buildUsageCostHelpers(s, P) {
  // 判定链路使用四个槽位：Day=summarizer、Desktop=desktop、Browser=browser、读图=judge。
  // 先把用途映射到槽位，再取该型号的单列价；没有则退回 text / vision 旧价。
  const hasModelPrices = Object.keys(P.models || {}).length > 0;
  const bset = hasModelPrices ? (readBrowserSettings().settings || {}) : {};
  const slotModels = slotModelsOf(s, bset);
  const modelKeyOf = m => (m.name || '') + '|' + (m.url || '');
  const priceOfKind = kind => {
    const slot = usageSlotOf(kind);
    const mp = (P.models || {})[modelKeyOf(slotModels[slot])];
    // 型号有条目即以其为准；六价全 0 表示用户未填写，按 0 计，不退回 text/vision。
    if (mp) return mp;
    return USAGE_VISION_KINDS.has(kind) ? P.vision : P.text;
  };
  const priceOfModel = (mk, kind) => {
    const mp = (P.models || {})[mk];
    if (mp) return mp;
    // 地址归一后仍匹配不到时退回该用途当前型号的价。
    return priceOfKind(kind);
  };
  // 单档费用：输入命中 / 未命中 / 输出三段，分别按空闲价与高峰价计算。
  // 历史调用没有 cacheHitTokens / peak* 字段，按「未命中 + 空闲」计算。
  const costOf = (x, p) => {
    const prompt = x.promptTokens || 0;
    const comp   = x.completionTokens || 0;
    const hit    = Math.min(x.cacheHitTokens || 0, prompt);
    const miss   = prompt - hit;
    const peakC  = Math.min(x.peakCompletionTokens || 0, comp);
    const peakPro = Math.min(prompt, Math.max(0, x.peakPromptTokens || 0));
    let hitP, missP;
    if (x.peakCacheHitTokens !== undefined && Number.isFinite(Number(x.peakCacheHitTokens))) {
      // 精确口径：高峰调用内实际命中的 token 已知，未命中部分按差额计算。
      hitP = Math.min(hit, Math.max(0, Number(x.peakCacheHitTokens) || 0));
      missP = Math.min(miss, Math.max(0, peakPro - hitP));
    } else {
      // 历史数据没有命中拆分：按高峰输入占比等比切分。
      const ratio = prompt ? peakPro / prompt : 0;
      hitP = hit * ratio;
      missP = miss * ratio;
    }
    const hitO = hit - hitP, missO = miss - missP;
    const outP = peakC,         outO = comp - peakC;
    return (hitO * p.hitOff + hitP * p.hitPeak
          + missO * p.missOff + missP * p.missPeak
          + outO * p.outOff + outP * p.outPeak) / 1e6;
  };
  // 有按型号分桶时逐桶计价；聚合值与分桶之和的差额（如混合了旧记录或
  // 服务端其他来源）按当前槽位价补算，避免重复或遗漏。
  const costOfWithModels = (x, kind) => {
    const ms = x && x.models;
    const keys = ms && typeof ms === 'object' ? Object.keys(ms) : [];
    if (!keys.length) return costOf(x || {}, priceOfKind(kind));
    const used = {};
    let c = 0;
    for (const mk of keys) {
      const mv = ms[mk] || {};
      c += costOf(mv, priceOfModel(mk, kind));
      for (const f of USAGE_COST_FIELDS) used[f] = (used[f] || 0) + (Number(mv[f]) || 0);
    }
    const rest = {};
    for (const f of USAGE_COST_FIELDS) {
      // 原对象没有 peakCacheHitTokens 时不在差额对象里补 0，保留「按占比」旧口径。
      if (x[f] === undefined && !used[f]) continue;
      rest[f] = Math.max(0, (Number(x[f]) || 0) - (used[f] || 0));
    }
    return c + costOf(rest, priceOfKind(kind));
  };
  return { priceOfKind, priceOfModel, costOf, costOfWithModels };
}

/**
 * 一次性冻结历史金额：按当前定价把 usage.json 中每个档位（及型号桶）的
 * 花费写入 cost 字段。完成后改价与清理例外日期不再影响这些历史金额。
 * 已写入的 cost 会被覆盖（执行前请备份 usage.json）。
 */
export function freezeUsageCosts() {
  return withUsageLock(() => {
    const u = readJson(USAGE_FILE, { days: {} });
    const s = readSettings();
    const P = pricingOf(s);
    const H = buildUsageCostHelpers(s, P);
    for (const d of Object.values(u.days || {})) {
      for (const [kind, v] of Object.entries((d && d.kinds) || {})) {
        if (!v || typeof v !== 'object') continue;
        const ms = v.models;
        if (ms && typeof ms === 'object' && Object.keys(ms).length) {
          const used = {};
          let sum = 0;
          for (const [mk, mv] of Object.entries(ms)) {
            if (!mv || typeof mv !== 'object') continue;
            const c = H.costOf(mv, H.priceOfModel(mk, kind));
            mv.cost = c;
            sum += c;
            for (const f of USAGE_COST_FIELDS) used[f] = (used[f] || 0) + (Number(mv[f]) || 0);
          }
          const rest = {};
          for (const f of USAGE_COST_FIELDS) {
            if (v[f] === undefined && !used[f]) continue;
            rest[f] = Math.max(0, (Number(v[f]) || 0) - (used[f] || 0));
          }
          v.cost = sum + H.costOf(rest, H.priceOfKind(kind));
        } else {
          v.cost = H.costOf(v, H.priceOfKind(kind));
        }
      }
      // 旧口径的网页账（page 含站点性质的合并总数）：readUsage 按差额拆分并计价，
      // 为保证冻结前后金额完全一致，这里按同一差额口径算出纯网页 cost 再加回差额。
      if (!d.browserSrv && d.kinds && d.kinds.page) {
        const ext = d.kinds[d.siteKindSplit ? 'site-kind-ext' : 'site-kind'] || {};
        const pure = {};
        for (const f of USAGE_COST_FIELDS) {
          const all = (d.kinds.page[f] || 0), sub = ext[f] || 0;
          pure[f] = Math.max(0, all - Math.min(all, sub));
        }
        d.kinds.page.cost = H.costOf(pure, H.priceOfKind('page'))
          + (typeof ext.cost === 'number' ? ext.cost : 0);
      }
      // 旧数据的合并展示行（窗口命名 = window-name + v1-rerun，块命名 = block-name +
      // v2-rerun）原本按合并后的高峰占比计价；为保证冻结前后金额完全一致，
      // 无型号分桶时按合并口径计算并记在首档上，另一档记 0。
      for (const [a, b] of [['window-name', 'v1-rerun'], ['block-name', 'v2-rerun']]) {
        const ka = d.kinds && d.kinds[a], kb = d.kinds && d.kinds[b];
        if (!ka || !kb) continue;
        if ((ka.models && Object.keys(ka.models).length) || (kb.models && Object.keys(kb.models).length)) continue;
        const merged = {};
        for (const f of USAGE_COST_FIELDS) {
          if (ka[f] === undefined && kb[f] === undefined) continue;
          merged[f] = (Number(ka[f]) || 0) + (Number(kb[f]) || 0);
        }
        ka.cost = H.costOf(merged, H.priceOfKind(a));
        kb.cost = 0;
      }
    }
    writeJson(USAGE_FILE, u);
    return true;
  });
}

/**
 * 清理已过期的例外日期（to < 今天）；to 为今天的仍保留，明天才删。
 * 过期条目不再影响任何未来调用的高峰判断；历史高峰量已按调用记录、
 * 历史金额已固化在 cost 字段，删除不影响已记录开销。
 */
export function pruneExpiredPricingExceptions(todayStr) {
  const s = readSettings();
  const p = s.pricing;
  if (!p || typeof p !== 'object') return false;
  const now = new Date();
  const today = todayStr || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  let changed = false;
  const prune = (obj) => {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.exceptions)) return;
    const kept = obj.exceptions.filter(e => e && typeof e === 'object'
      && typeof e.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.to) && e.to >= today);
    if (kept.length !== obj.exceptions.length) { obj.exceptions = kept; changed = true; }
  };
  prune(p);
  for (const m of Object.values(p.models || {})) prune(m);
  if (changed) writeSettings({ pricing: p });
  return changed;
}

export function readUsage() {
  const u = readJson(USAGE_FILE, { days: {} });
  const s = readSettings();
  const P = pricingOf(s);
  const H = buildUsageCostHelpers(s, P);
  const { priceOfKind, costOfWithModels } = H;
  // 界面「当前单价」按用途取价：用途 → 槽位型号 → 型号价，缺失时退回 text/vision。
  const kindPrices = {
    block: priceOfKind('block'), windowName: priceOfKind('window-name'),
    blockName: priceOfKind('block-name'), activityName: priceOfKind('activity-name'),
    coarse: priceOfKind('coarse'), title: priceOfKind('title'),
    deepen: priceOfKind('deepen'), legacy: priceOfKind('window'),
    sample: priceOfKind('sample'), vision: priceOfKind('vision'),
    appealT: priceOfKind('appeal'), apxImg: priceOfKind('apx-img'),
    page: priceOfKind('page'), siteKind: priceOfKind('site-kind'),
    toolSite: priceOfKind('tool-site'),
  };

  const days = Object.entries(u.days || {})
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))          // 新的在前
    .map(([day, d]) => {
      const k = d.kinds || {};
      const pack = (x, kind = 'block') => {
        const v = x || {};
        return {
          calls: v.calls || 0,
          failed: v.failed || 0,
          promptTokens: v.promptTokens || 0,
          completionTokens: v.completionTokens || 0,
          cacheHitTokens: v.cacheHitTokens || 0,
          peakPromptTokens: v.peakPromptTokens || 0,
          peakCompletionTokens: v.peakCompletionTokens || 0,
          peakCacheHitTokens: v.peakCacheHitTokens || 0,
          // 金额固化：有 cost 直接使用（改价不重算历史）；无 cost 的旧数据按当前价计算。
          cost: (typeof v.cost === 'number' && Number.isFinite(v.cost))
            ? v.cost : costOfWithModels(v, kind),
        };
      };
      // 四档：block 判时间块 / window 标题判定 / sample 抽样（有文字）/ vision 抽样（读图）。
      // 量级与单价不同，分别统计。
      const block  = pack(k.block, 'block');
      const sample = pack(k.sample, 'sample');
      const vision = pack(k.vision, 'vision');
      // ── 窗口判定分为三档 ──────────────────────────────────────────
      // 类别判定（coarse，按进程名）/ 标题判定（title，按窗口）/ 内容判定（deepen，抓屏）。
      // `window` 档仅剩无图申诉的调用，历史数据为三趟合计，无法拆分；
      // 单独显示为「历史未拆分」，不并入其它档。
      const coarse  = pack(k.coarse, 'coarse');
      const titleK  = pack(k.title, 'title');
      const deepen  = pack(k.deepen, 'deepen');
      const legacy  = pack(k.window, 'window');
      // 申诉两档：文字申诉按窗口判定价，带图申诉按读图价。
      const appealT = pack(k.appeal, 'appeal');
      const apxImg  = pack(k['apx-img'], 'apx-img');
      // page：扩展上报的网页判定调用，账由扩展 POST /api/usage 写入同一份 usage.json。
      // 扩展顶层合计含站点性质，需扣掉后才是纯 page。
      // 新版扩展报 site-kind-ext（含 token）；旧版只有 site-kind（仅次数）。
      // 活动命名功能已删除，保留解析以兼容历史账目。
      const activityName = pack(k['activity-name'], 'activity-name');
      // 窗口命名（V1）：Day 判块时给窗口起任务名；未登记的档位会导致花费漏算。
      // 同名多档求和（正式调用 + 历史重跑）：显示与花费按合计，日限额只计正式调用。
      const sumKind = (...keys) => {
        const o = {};
        for (const key of keys) {
          for (const [f, v] of Object.entries(k[key] || {})) {
            if (typeof v === 'number') o[f] = (o[f] || 0) + v;
            else if (f === 'models' && v && typeof v === 'object') {
              o.models = o.models || {};
              for (const [mk, mv] of Object.entries(v)) {
                const dst = o.models[mk] || (o.models[mk] = {});
                for (const [mf, mn] of Object.entries(mv || {})) {
                  if (typeof mn === 'number') dst[mf] = (dst[mf] || 0) + mn;
                }
              }
            }
          }
        }
        return o;
      };
      // `v1-rerun` 为历史重跑：计入花费，不占当天限额。
      const windowName = pack(sumKind('window-name', 'v1-rerun'), 'window-name');
      const windowNameCap = pack(k['window-name'], 'window-name');
      // V2 块级命名：按块计数，与 V1 分别记录。
      const blockName = pack(sumKind('block-name', 'v2-rerun'), 'block-name');
      const blockNameCap = pack(k['block-name'], 'block-name');
      // 工具站复核：扩展触发、服务端判定站点性质；未登记会导致总次数与各行相加不一致。
      const toolSite = pack(k['tool-site'], 'tool-site');
      // 站点性质判定：四项相加 ——
      //   site：改名前的服务端记录（含 token）
      //   site-kind：旧版扩展的重复计数（历史；新数据不再写）
      //   site-kind-srv：服务端白名单审核（含 token）
      //   site-kind-ext：扩展自行判定（新格式含 token）
      // 新格式使用 siteKindSplit，page 中重复计入的部分按 ext 扣除；
      // 旧格式使用 site-kind 扣除。旧格式 token 无法拆分，行级归因自新格式起才准确。
      // browserSrv（2026-12-24 起）：网页调用由服务端代理分档记账，
      // page 与 site-kind-ext 各自独立、不再含重复计入；旧数据仍按差额拆分。
      const serverBrowser = !!d.browserSrv;
      const siteExt = d.siteKindSplit ? (k['site-kind-ext'] || {}) : (k['site-kind'] || {});
      const pageRaw = {};
      if (!serverBrowser) {
        for (const f of ['calls', 'failed', 'promptTokens', 'completionTokens',
                         'cacheHitTokens', 'peakPromptTokens', 'peakCompletionTokens',
                         'peakCacheHitTokens']) {
          const all = (k.page || {})[f] || 0;
          pageRaw[f] = Math.max(0, all - Math.min(all, siteExt[f] || 0));
        }
        // 金额同样按差额拆出纯网页部分（固化的 cost 可直接相减）；
        // 没有站点性质明细时页面金额原样保留。
        if (typeof (k.page || {}).cost === 'number') {
          pageRaw.cost = typeof (siteExt || {}).cost === 'number'
            ? Math.max(0, k.page.cost - siteExt.cost)
            : k.page.cost;
        }
      }
      const page = pack(serverBrowser ? (k.page || {}) : pageRaw, 'page');
      const siteKind = pack((serverBrowser || d.siteKindSplit)
        ? sumKind('site', 'site-kind', 'site-kind-srv', 'site-kind-ext')
        : sumKind('site', 'site-kind', 'site-kind-srv'), 'site-kind');
      // 开发调试档（proto-*）已删除；历史键不再归入任何行。
      // 申诉次数 = 两档相加（不带截图 appeal、带截图 apx-img）。
      // appeal 字段在界面上按数字使用（限额提醒），必须返回次数而非对象。
      const appealCalls = (appealT.calls || 0) + (apxImg.calls || 0);
      return {
        day,
        calls: d.calls || 0,
        failed: d.failed || 0,
        promptTokens: d.promptTokens || 0,
        completionTokens: d.completionTokens || 0,
        cacheHitTokens: d.cacheHitTokens || 0,
        peakPromptTokens: d.peakPromptTokens || 0,
        peakCompletionTokens: d.peakCompletionTokens || 0,
        // 当日花费 = 各档按各自单价求和（各档单价不同，不能按总 token 统一计价）。
        cost: block.cost + coarse.cost + titleK.cost + deepen.cost + legacy.cost
              + sample.cost + vision.cost + page.cost + activityName.cost + toolSite.cost
              + windowName.cost + blockName.cost + appealT.cost + apxImg.cost + siteKind.cost,
        // 本机 OCR 次数：不产生 AI 费用，但涉及抓屏，单独显示。
        ocr: d.ocr || 0,
        appeal: appealCalls,
        block, coarse, title: titleK, deepen, legacy, sample, vision, page,
        activityName, windowName, blockName, windowNameCap, blockNameCap, toolSite, siteKind, appealT, apxImg,
      };
    });

  const total = days.reduce((a, d) => ({
    calls: a.calls + d.calls,
    failed: a.failed + d.failed,
    promptTokens: a.promptTokens + d.promptTokens,
    completionTokens: a.completionTokens + d.completionTokens,
    cacheHitTokens: a.cacheHitTokens + d.cacheHitTokens,
    cost: a.cost + d.cost,
    ocr: a.ocr + d.ocr,
  }), { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0,
        cacheHitTokens: 0, cost: 0, ocr: 0 });

  return { days, total, priced: isPriced(P), pricing: { ...P, kindPrices } };
}

/** 六个数里任意一个填了就算"能算钱"。全 0 = 没填，界面上那几列显示 —。 */
function isPriced(P) {
  const any = t => PRICE_KEYS.some(k => (t && t[k] || 0) > 0);
  return any(P.text) || any(P.vision)
    || Object.values(P.models || {}).some(t => any(t));
}

// 本机 OCR 用了几次。**不产生 AI 调用、不花钱**，所以不记进 kinds（那是"调了几次模型"），
// 单独记一个数 —— 它要抓屏，是这套系统里最打扰的动作，用户有权知道它发生了多少次。
export function recordOcr(n = 1) {
  try {
    const u = readJson(USAGE_FILE, { days: {} });
    if (!u.days) u.days = {};
    const k = today();
    const d = u.days[k] || { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, lastNote: '' };
    d.ocr = (d.ocr || 0) + n;
    u.days[k] = d;
    writeJson(USAGE_FILE, u);
  } catch {
    // 计数写不进去不该影响判定本身 —— 静默吞掉，只在控制台留一句
    console.error('  [usage] OCR 计数写不进去');
  }
}

/* ── 外部端报上来的账（浏览器扩展）──────────────────────────────────
 *
 * 扩展的账原本只存于 chrome.storage.local（按扩展 ID 存储），换目录、重装或清理
 * 浏览器数据都会丢失。因此以服务端这一份为权威：扩展每次记账后上报，启动时拉回历史。
 * 合并规则为单调合并：逐字段取最大值。
 *   · 重发同一份不会翻倍（幂等）
 *   · 任一边被重置，只要另一边仍在即可合并回来
 * 代价是数字只增不减，对费用账而言符合预期。
 */
// cacheHitTokens 必须与其它字段一起合并：供应商按缓存命中价计费，
// 缺该字段会导致费用估算系统性偏高。
const USAGE_FIELDS = ['calls', 'failed', 'promptTokens', 'completionTokens', 'cacheHitTokens'];

export function mergeUsage(kind, days) {
  const u = readJson(USAGE_FILE, { days: {} });
  if (!u.days) u.days = {};
  for (const [day, inc] of Object.entries(days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !inc || typeof inc !== 'object') continue;
    const d = u.days[day] || (u.days[day] = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, lastNote: '' });
    // 该日网页调用已由服务端代理记账：旧版扩展推上来的 page / site-kind 数据不再合并，
    // 避免与代理账目重复计数。
    if (d.browserSrv && (kind === 'page' || kind === 'site-kind-ext')) continue;
    d.kinds = d.kinds || {};
    const cur = d.kinds[kind] || (d.kinds[kind] = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0 });
    const before = { calls: cur.calls || 0, failed: cur.failed || 0 };
    for (const f of USAGE_FIELDS) cur[f] = Math.max(cur[f] || 0, Number(inc[f]) || 0);
    // 扩展上报的分档计数：此前只合并顶层，分档被并入 page，无法单列。
    // 站点性质改存 site-kind-ext（与服务端 site-kind 分开，避免 max 合并互相吞数），并带分档 token。
    // 顶层为全部档相加（page 含站点性质），读取时按 ext 差额扣除。
    // 只接受扩展产出的 site / site-kind；page 已在顶层合并，site-kind-srv 为镜像，不能当本地计数。
    for (const [kk, vv] of Object.entries(inc.kinds || {})) {
      if (kk !== 'site' && kk !== 'site-kind') continue;
      if (!vv || typeof vv !== 'object') continue;
      const c = d.kinds['site-kind-ext']
        || (d.kinds['site-kind-ext'] = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 });
      c.calls = Math.max(c.calls || 0, Number(vv.calls) || 0);
      c.failed = Math.max(c.failed || 0, Number(vv.failed) || 0);
      c.promptTokens = Math.max(c.promptTokens || 0, Number(vv.promptTokens) || 0);
      c.completionTokens = Math.max(c.completionTokens || 0, Number(vv.completionTokens) || 0);
      c.cacheHitTokens = Math.max(c.cacheHitTokens || 0, Number(vv.cacheHitTokens) || 0);
      // 带分档 token 的报告才是新版扩展；旧版没有这一项，历史账不能按差额拆。
      if (Object.prototype.hasOwnProperty.call(vv, 'promptTokens')) d.siteKindSplit = 1;
    }
    // 顶层总数只补差额，不按各档之和重算（早期数据没有 kinds 字段）。
    d.calls  = (d.calls  || 0) + ((cur.calls  || 0) - before.calls);
    d.failed = (d.failed || 0) + ((cur.failed || 0) - before.failed);
  }
  writeJson(USAGE_FILE, u);
  return usageOfKind(kind);
}

/** 读取某档的按天数据（形状与扩展本地一致），供扩展拉取历史。 */
export function usageOfKind(kind) {
  const u = readJson(USAGE_FILE, { days: {} });
  const out = {};
  for (const [day, d] of Object.entries(u.days || {})) {
    const k = ((d.kinds || {})[kind]) || null;
    if (!k) continue;
    out[day] = {
      calls: k.calls || 0, failed: k.failed || 0,
      promptTokens: k.promptTokens || 0, completionTokens: k.completionTokens || 0,
      // 扩展本地数据需可合并回来。
      cacheHitTokens: k.cacheHitTokens || 0,
    };
  }
  return out;
}

