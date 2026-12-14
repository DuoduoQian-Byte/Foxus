// ============================================================================
//  限额登记表（对应 /limits 页面）
//
//  该表回答两类问题：发送给 AI 的文字上限位于何处、如何调整；
//  当前存在哪些限额设置，需要统一管理。
//
//  此前限额分散在三处：
//    · 设置页中可修改的键（settings.json），分散在多个区域的卡片中，无法集中查看；
//    · 代码中固定的常量（如抓屏超时 GRAB_TIMEOUT_MS），不可修改且不易发现；
//    · 各账本的保留天数，分散在各自模块的导出常量中。
//  本表集中列出三类限额：可修改项提供输入，固定项同时列出所在文件与常量名。
//
//  两条约束：
//    · 可修改项必须为 settings.json 中存在的键，此处不新增配置；
//      新增项须先在 settings.mjs 的 DEFAULT_SETTINGS 中加键，再在此登记。
//    · def 为出厂默认值，当前值从 /api/limits 读取；两者不一致表示用户已修改。
//
//  修改立即生效：readSettings() 每次现读磁盘，无内存缓存，保存后下一次判定即使用新值。
//  浏览器扩展侧除外：阈值需等待下一轮对账（约一分钟）。
// ============================================================================

import { defaultOf, DEFAULT_BROWSER_SETTINGS } from './settings.mjs';

/**
 * 分组名与「节奏与有效期」页签已删除。
 * /limits 页面仅渲染变量总表（数据来自 /api/vars），不再提供可修改项；
 * LIMIT_REG 保留已迁移到其他页面的条目，作为 POST /api/limits 的范围校验源。
 */

/**
 * 已迁移到其他页面修改的项：带 at 的条目保留在登记表中，
 * 因为 POST /api/limits 的范围校验需要逐项对照，该接口当前由其他页面使用。
 *   · at: 'usage' → 「用量 › AI 调用限额配置」
 *   · at: 'cache' → 「日志与记录 › 缓存管理 › 免判设置」
 * /limits 页面渲染时跳过带 at 的项，避免同一数值存在两处修改入口。
 */

/**
 * 位于浏览器设置文件（browser-settings.json，经 /api/browser-settings 读写）中的项，
 * 其余项位于 settings.json。两者为不同文件与接口，保存时需分别写入。
 * 以该集合为准，无需在每条登记上重复标注。
 */
export const BROWSER_KEYS = new Set(['distractionFloor', 'confidenceFloor', 'mainTextMax',
  'verdictTtlDays', 'siteTtlDays', 'siteSampleTrigger', 'siteSampleEvery',
  'pageDailyCap', 'siteKindDailyCap', 'siteDailyCap']);

/**
 * 限额项 → /api/limits 的 usageToday 字段名（仅次数类限额存在该字段）。
 * /api/limit-alerts 与外壳提醒窗口均从此处取值，不另行复制。
 * 页面 shared/js/page-main.js 中的 VU_USAGE_OF 为同一映射（经典脚本无法 import）。
 */
export const LIMIT_USAGE_KEY = {
  v1DailyCap: 'v1', v2DailyCap: 'v2',
  capCoarse: 'coarse', capDeepen: 'deepen',
  visionCap: 'vision', windowSampleCap: 'sample',
  pageDailyCap: 'page', siteKindDailyCap: 'siteKind', siteDailyCap: 'site',
  appealCap: 'appeal',
};

/** 限额提醒的分组与顺序，按项数 4、3、2、1 排列。 */
export const LIMIT_GROUPS = ['桌面端', '浏览器端', '时间线端', '反馈'];

/**
 * 提醒窗口中各组内部的先后顺序（与页面 VU_LIM_SECS 一致）。
 * 登记表的物理顺序不同，排序以该数组为准。
 */
export const LIMIT_ALERT_ORDER = ['capCoarse', 'capDeepen', 'visionCap', 'windowSampleCap',
  'pageDailyCap', 'siteKindDailyCap', 'siteDailyCap',
  'v1DailyCap', 'v2DailyCap', 'appealCap'];

/** 可修改项，每一项必须为 settings.mjs 中存在的键。 */
export const LIMIT_REG = [
  // ── 调用配额 ──────────────────────────────────────────────────────
  { id: 'v1DailyCap', name: 'V1 窗口命名限额', unit: '次/天', min: 0, max: 2000, step: 10, at: 'usage',
    group: '时间线端', impact: '额度耗尽后，新窗口退回本地规则名；时间线记录照常。' },
  { id: 'v2DailyCap', name: 'V2 块命名限额', unit: '次/天', min: 0, max: 2000, step: 10, at: 'usage',
    group: '时间线端', impact: '额度耗尽后，时间块退回本地规则命名；块合并停止；时间线记录将按单块展示。' },
  { id: 'capCoarse', name: '软件类别判定限额', unit: '次/天', min: 0, max: 500, step: 5, at: 'usage',
    group: '桌面端', impact: '额度耗尽后，新软件将缺少类别结论，导致内容判定增加。' },
  { id: 'capDeepen', name: '窗口内容判定限额', unit: '次/天', min: 0, max: 500, step: 5, at: 'usage',
    group: '桌面端', impact: '额度耗尽后，不再对未判过的窗口做内容判定；这些窗口当天放行，次日重新排队判定' },
  { id: 'appealCap', name: '申诉 AI 调用限额', unit: '次/天', min: 0, max: 100, step: 1, at: 'usage',
    group: '反馈', impact: '额度耗尽后，今日将无法再提交桌面与网页误判申诉。' },
  { id: 'visionCap', name: '内容抽样识图限额', unit: '次/天', min: 0, max: 500, step: 5, at: 'usage',
    group: '桌面端', impact: '额度耗尽后，窗口不再调用识图模型，仅靠窗口标题判断。' },
  { id: 'windowSampleCap', name: '内容抽样文本限额', unit: '次/天', min: 0, max: 500, step: 5, at: 'usage',
    group: '桌面端', impact: '额度耗尽后，已放行窗口不再定时提取文字复查内容变化。' },
  // ── 浏览器侧日限额 ─────────────────────────
  //  执行位于扩展（background.js 的 classify / classifySite），计数取自扩展本地
  //  usage[今天].kinds.page / kinds.site，与插件面板「今日调用 AI 判定」同源。
  //  修改后最多一分钟下发至扩展（对账），无需重启服务。
  { id: 'pageDailyCap', name: '网页判定限额', unit: '次/天', min: 0, max: 2000, step: 10, at: 'usage',
    group: '浏览器端', impact: '额度耗尽后，新网页停止 AI 判定；缓存与本地规则照常，无结论时放行。' },
  { id: 'siteDailyCap', name: '工具站复核限额', unit: '次/天', min: 0, max: 200, step: 1, at: 'usage',
    group: '浏览器端', impact: '额度耗尽后，服务端停止复核候选工具站；但已有降频与拦截照常。' },
  { id: 'siteKindDailyCap', name: '站点性质判定限额', unit: '次/天', min: 0, max: 200, step: 1, at: 'usage',
    group: '浏览器端', impact: '额度耗尽后，新域名不再判定整站性质，页面内容判定照常' },
  // 网页正文上限为单次阈值，不纳入配额页，仅在变量总表中只读显示。
  // 带 readonly 的项不出现在 /api/limits 的 items 中，POST 请求同样被拒绝。
  { id: 'mainTextMax', name: '网页正文长度上限', unit: '字', min: 0, max: 20000, step: 100, at: 'usage',
    readonly: true },

  // ── 判定门槛 ──────────────────────────────────────────────────────
  // 一键免判的三个门槛已固定于 observers/desktop/window-judge.mjs（EXEMPT_* 常量），
  // 不再在此登记，也不接受 POST 修改。

  // ── 节奏与间隔 ────────────────────────────────────────────────────
  // 判块九项（settleSeconds、triggerSeconds、triggerBlocks、singleBlockSeconds、
  // longBlockSec、minJudgeSeconds、fanoutCount、batchMax、dailyCap）已固定于
  // observers/day/scheduler.mjs 的 LEGACY_PACE，仅服务旧链路（补作业、清算、
  // 无块快照的历史日），在此调整无效。
  // coolMinutes（拦截后的冷静期）位于隐藏层（shared/advanced.json），本页不提供编辑。

  // ── 有效期 ────────────────────────────────────────────────────────
  // retentionDays（明细证据保留）位于隐藏层，读取 readSettings().retentionDays。
  // 四项缓存有效期已改为只读：POST /api/limits 不再接收，
  // 值由 shared/settings.mjs 的默认值与服务端强制值决定，变量总表仍显示当前值。
  // ttlCoarseDays 的 0 表示永久（不过期），见 window-judge.mjs 的 coarseTtlMs。
  { id: 'ttlCoarseDays', name: '应用级缓存有效期', unit: '天（0 = 永久）', min: 0, max: 365, step: 1, at: 'cache', readonly: true },
  // 浏览器侧两项：结论缓存 1 天、站点性质 90 天，由服务端在 /api/browser-settings 强制写入。
  { id: 'verdictTtlDays', name: '网页判定缓存有效期', unit: '天', min: 1, max: 30, step: 1, at: 'cache', readonly: true },
  { id: 'siteTtlDays', name: '站点性质缓存期限', unit: '天', min: 1, max: 365, step: 1, at: 'cache', readonly: true },
  // 内容级缓存有效期固定为 24 小时。
  { id: 'ttlFineHours', name: '内容级缓存有效期', unit: '小时', min: 1, max: 240, step: 1, at: 'cache', readonly: true },
];

/**
 * def 不在此处写死数值，统一从 DEFAULT_SETTINGS 读取，避免代码修改后默认值不同步。
 * 缺少键时直接抛出异常：登记表中出现不存在的键属于编码错误，不应静默处理。
 */
for (const L of LIMIT_REG) {
  const d = BROWSER_KEYS.has(L.id) ? DEFAULT_BROWSER_SETTINGS[L.id] : defaultOf(L.id);
  if (d === undefined) {
    throw new Error('限额登记表：' + L.id + ' 两份默认设置里都没有（先在 settings.mjs 加键）');
  }
  L.def = d;
}


/**
 * 固定于代码中的常量（只读展示）。
 *
 * 列出的目的为说明这些数值的位置与当前值，设置页无法查看。
 * 修改需变更判定代码，因此仅展示：包含所在文件与常量名。
 * 开放为可调项需逐项评估影响，例如提高发送给 AI 的文字上限会使 token 成本线性增加。
 *
 * where 字段仅记录文件与常量名，不含行号：行号随代码修改漂移。
 */
export const FIXED_LIMITS = [
  // grabMax 位于隐藏层（shared/advanced.json），此处不再列出：
  // 重复登记会使页面显示值与实际配置不一致。
  { id: 'minUiaChars', name: 'UIA 文本读取最低长度', value: 80, unit: '字',
    where: 'observers/desktop/grab-text.ps1 的 `$MinUiaChars = 80`',
    why: '先读控件树（免费），读到的字**超过这个数**就用它、不再截图跑 OCR；读不够才退回 OCR。门槛的作用是"读到的只是界面零件、不是内容"。' },
  { id: 'rawLimit', name: '模型原始回答保留数量', value: 2000, unit: '字',
    where: 'observers/browser/background.js `const RAW_LIMIT = 2000`',
    why: '网页判定时模型的原始输出，留在判定结果里给面板看（解析失败时全靠它）。' },
  { id: 'errMsgMax', name: '异常消息长度上限', value: 8000, unit: '字',
    where: 'shared/error-log.mjs `const MSG_MAX = 8000`',
    why: '记失败时，一条消息最多存这么多字，超了截断并写明还差多少。' },
  { id: 'errTotalMax', name: '异常记录长度上限', value: 16000, unit: '字',
    where: 'shared/error-log.mjs `const TOTAL_MAX = 16000`',
    why: '同上，但管的是**整条记录**（几条消息加起来）。' },
  { id: 'memCallMax', name: '内存调用记录保留数量', value: 20, unit: '条',
    where: 'shared/ai-client.mjs `const AI_CALLS_MAX = 20`',
    why: '「最近几次模型调用」那个按钮看的就是它。⚠ 只在内存里，重启就没 —— 要长期留存看 AI 总账（跟随明细证据保留期）。' },
  { id: 'feedScrollS', name: '首页连续浏览时长阈值', value: 5, unit: '秒',
    where: 'observers/browser/content.js 的 `FEED_SCROLL_LIMIT_S`',
    why: '娱乐站首页/信息流上连着滑够这么久、又没搜过东西 → 判成无目的地刷。' },
  // 判定流水、抽样、AI 总账与异常的保留天数跟随 retentionDays，不在此固定。
  // 申诉流水保留同样跟随 retentionDays，不列为固定常量。
];
