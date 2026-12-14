// ============================================================================
//  变量总表：集中展示可调数值、当前值与修改位置。
//
//  本模块不存储数值，仅描述数值的位置与读取方式。默认值从 settings.mjs 的
//  defaultOf 与 DEFAULT_BROWSER_SETTINGS 读取，当前值现读设置文件，
//  不复制数值，避免与实际配置不一致。
//
//  四层定义：
//    · user     用户可配置：在功能页中修改
//    · readonly 只读：仅在变量总表中显示，无编辑入口（如 mainTextMax）
//    · hidden   隐藏参数：由维护者修改 shared/advanced.json，界面不显示
//    · code     代码固定：位于源码中，修改需变更代码并重启或迁移
//
//  本模块仅汇总清单，层级与修改位置由 TIER 标注。
// ============================================================================

import { LIMIT_REG, FIXED_LIMITS, BROWSER_KEYS } from './limits.mjs';
import { readSettings, readBrowserSettings, defaultOf, DEFAULT_BROWSER_SETTINGS } from './settings.mjs';
import { advSnapshot, advProblems, ADV_SPEC } from './advanced.mjs';
// 代码固定常量：直接导入真实值，不手动复制。
import { V1_BATCH, V1_MIN_GAP, CATCHUP_DAYS, CATCHUP_MAX_ROUNDS, SWEEP_MAX_ROUNDS }
  from '../observers/day/scheduler.mjs';
import { REJUDGE_GROWTH_MS, FINAL_TAIL_MS } from '../observers/day/labels.mjs';
import { SHORT_MS, GAP_MS } from '../observers/day/lifecycle-blocks.mjs';
import { EXEMPT_MIN_ROWS, EXEMPT_MIN_ROWS2, EXEMPT_MAX_MASK }
  from '../observers/desktop/window-judge.mjs';

/**
 * 变量层级与修改位置的标注。
 *
 * 该表是变量层级归属的唯一依据。新增限额项时必须在此加一行，
 * 否则按 hidden 兜底处理。
 */
const TIER = {
  // ── user：用户可理解且可能需要调整 ────────────────────────────────
  // 调用配额（位于用量页）
  v1DailyCap:       { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  v2DailyCap:       { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  capCoarse:        { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  capDeepen:        { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  appealCap:        { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  visionCap:        { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  windowSampleCap:  { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  // 浏览器侧三项日限额（缺少登记时按 hidden 兜底）
  pageDailyCap:     { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  siteDailyCap:     { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  siteKindDailyCap: { tier: 'user', where: '用量与限额 › AI 调用限额配置' },
  mainTextMax:      { tier: 'readonly', where: '变量总表（只读）；手改 browser-settings.json 的 mainTextMax' },
  // 缓存有效期：系统固定，界面不开放修改
  ttlCoarseDays:    { tier: 'readonly', where: '系统固定（shared/settings.mjs 的默认值）' },
  ttlFineHours:     { tier: 'readonly', where: '系统固定（shared/settings.mjs 的默认值）' },
  verdictTtlDays:   { tier: 'readonly', where: '系统固定；服务端在 /api/browser-settings 强制为 1 天' },
  siteTtlDays:      { tier: 'readonly', where: '系统固定；服务端在 /api/browser-settings 强制为 90 天' },

  // ── hidden：由维护者调整，界面不显示 ──────────
  // 不提供用户层三档预设，门槛仅在隐藏层（advanced.json）中手动调整。
  windowAskMs:      { tier: 'hidden', where: '计划搬进 advanced.json（阶段 2，当前仍在设置里）' },
  windowRecheckMs:  { tier: 'hidden', where: '计划搬进 advanced.json（阶段 2，当前仍在设置里）' },
  windowMinGapMs:   { tier: 'hidden', where: '计划搬进 advanced.json（阶段 2，当前仍在设置里）' },
  // 这两项不迁移至隐藏层：属于切块结构参数（修改会移动块边界），
  // 但用户通过时间线下拉调整，因此保留在 user 层。
  keepS:            { tier: 'user', where: '时间线 › 切块门槛（下拉）' },
  glanceS:          { tier: 'user', where: '时间线 › 切块门槛（下拉）' },

  // ── code：代码固定，修改需变更源码 ─────────────────────────────────
};

/**
 * 代码固定常量（code 层）。数值一律导入真实值，此处仅登记名称、单位、位置与原因。
 * 修改需变更源码；生效方式为重启或迁移，涉及历史数据时还需重判。
 */
export const CODE_MODS = [
  { id: 'v1Batch', name: 'V1 批量窗口数', value: V1_BATCH, unit: '个',
    where: 'observers/day/scheduler.mjs › V1_BATCH',
    why: '控制单批次窗口数量。批次越大，AI 调用次数越少。' },
  { id: 'v1MinGapMs', name: 'V1 批次最小间隔', value: V1_MIN_GAP, unit: '毫秒',
    where: 'observers/day/scheduler.mjs › V1_MIN_GAP',
    why: '限制连续批次之间的最短间隔，避免短时间内密集调用。' },
  { id: 'catchupDays', name: '历史数据补扫天数', value: CATCHUP_DAYS, unit: '天',
    where: 'observers/day/scheduler.mjs › CATCHUP_DAYS',
    why: '服务启动时最多补扫的历史天数，超出范围的缺失数据不自动补录。' },
  { id: 'catchupMaxRounds', name: '历史数据补扫最大轮数', value: CATCHUP_MAX_ROUNDS, unit: '轮',
    where: 'observers/day/scheduler.mjs › CATCHUP_MAX_ROUNDS',
    why: '限制单次补扫的重试轮数，防止模型持续无法返回结论时无限重试。' },
  { id: 'sweepMaxRounds', name: '单日清算最大轮数', value: SWEEP_MAX_ROUNDS, unit: '轮',
    where: 'observers/day/scheduler.mjs › SWEEP_MAX_ROUNDS',
    why: '限制单日清算任务的最大处理轮数，防止持续重试。' },
  { id: 'shortMs', name: '短块时长阈值', value: SHORT_MS, unit: '毫秒',
    where: 'observers/day/lifecycle-blocks.mjs › SHORT_MS',
    why: '切块结构参数。 时长低于此值的活动块定义为短块，可被相邻块合并。调整将改变块结构。' },
  { id: 'gapMs', name: '块合并最大间隔', value: GAP_MS, unit: '毫秒',
    where: 'observers/day/lifecycle-blocks.mjs › GAP_MS',
    why: '切块结构参数。 两段活动间隔超过此值时，不予合并。' },
  { id: 'finalTailMs', name: '块尾补判时长阈值', value: FINAL_TAIL_MS, unit: '毫秒',
    where: 'observers/day/labels.mjs › FINAL_TAIL_MS',
    why: '标签尾部与块尾部的时长差超过此值时，触发一次补充判定。' },
  { id: 'rejudgeGrowthMs', name: '块增长重判阈值', value: REJUDGE_GROWTH_MS, unit: '毫秒',
    where: 'observers/day/labels.mjs › REJUDGE_GROWTH_MS',
    why: '块长度超过标签长度达到此差值时，触发重新判定。' },
  // 一键免判的三个门槛：代码固定，不开放修改
  { id: 'exemptMinRows', name: '零拦截免判最低判定次数', value: EXEMPT_MIN_ROWS, unit: '次',
    where: 'observers/desktop/window-judge.mjs › EXEMPT_MIN_ROWS',
    why: '统计窗口内判定次数达到此值且拦截次数为零时，满足免判准入条件。' },
  { id: 'exemptMinRows2', name: '容错免判最低判定次数', value: EXEMPT_MIN_ROWS2, unit: '次',
    where: 'observers/desktop/window-judge.mjs › EXEMPT_MIN_ROWS2',
    why: '判定次数达到此值且拦截次数不超过准入上限时，满足免判准入条件。' },
  { id: 'exemptMaxMask', name: '免判准入拦截次数上限', value: EXEMPT_MAX_MASK, unit: '次',
    where: 'observers/desktop/window-judge.mjs › EXEMPT_MAX_MASK',
    why: '容错准入条件允许的历史拦截次数上限。' },
];

const EFFECT = {
  // 生效方式仅限以下三种，不新增其他表述
  immediate: '立刻（下一次判定 / 刷新页面）',
  sync: '≤30 秒（扩展下一轮对账）',
  restart: '重启服务',
};

/**
 * 返回当前状态快照。只读：不修改设置、不写盘。
 * @returns {{items: Array, groups: Array, generatedAt: number}}
 */
export function varsSnapshot() {
  const s = readSettings();
  const b = readBrowserSettings().settings || {};
  const items = [];

  for (const L of LIMIT_REG) {
    const isBrowser = BROWSER_KEYS.has(L.id);
    const now = isBrowser ? b[L.id] : s[L.id];
    const def = isBrowser ? DEFAULT_BROWSER_SETTINGS[L.id] : defaultOf(L.id);
    const t = TIER[L.id] || { tier: 'hidden', where: '未标注（默认按 hidden 处理）' };
    items.push({
      id: L.id,
      name: L.name,
      tier: t.tier,
      where: t.where,
      effect: isBrowser ? EFFECT.sync : EFFECT.immediate,
      now: now === undefined ? null : now,
      def: def === undefined ? null : def,
      unit: L.unit || '',
      min: L.min, max: L.max,
      changed: now !== undefined && def !== undefined && Number(now) !== Number(def),
      note: t.tier === 'readonly'
        ? '只读，无编辑入口。'
        : (L.at ? '配置入口：用量与限额 → AI 调用限额配置。' : ''),
    });
  }

  // 模块内常量（导入真实值）
  for (const C of CODE_MODS) {
    items.push({
      id: C.id, name: C.name, tier: 'code',
      where: C.where, effect: '重启或迁移',
      now: C.value, def: C.value, unit: C.unit, min: null, max: null,
      changed: false, note: C.why,
    });
  }

  // 代码固定常量（跨语言或跨端，无法读取真实值）：页面仅展示并提供位置。
  for (const F of FIXED_LIMITS) {
    if (ADV_SPEC[F.id]) continue;   // 已进入隐藏层，避免同一 id 重复登记导致页面取值错误
    items.push({
      id: F.id,
      name: F.name,
      tier: 'code',
      where: F.where,
      effect: '重启或迁移',
      now: F.value,
      def: F.value,
      unit: F.unit || '',
      min: null, max: null,
      changed: false,
      note: '代码固定，无界面配置入口。',
    });
  }

  // 隐藏层（advanced.json）：不位于设置文件中，仅从磁盘文件读取。
  for (const A of advSnapshot()) {
    items.push({
      id: A.id, name: A.name || A.id, tier: 'hidden',
      where: 'shared/advanced.json',
      effect: '1 秒内（现读，不用重启）',
      now: A.now, def: A.def, unit: A.unit, min: A.min, max: A.max,
      changed: A.changed,
      note: A.rawBad ? '⚠ 文件里的值不合法，已按默认运行' : (A.why || ''),
    });
  }

  return {
    generatedAt: Date.now(),
    items,
    // 文件损坏、未知键与越界值，页面以红色文字列出
    advancedProblems: advProblems(),
    // 各层条目数，供页面直接显示
    counts: items.reduce((a, x) => { a[x.tier] = (a[x.tier] || 0) + 1; return a; }, {}),
  };
}
