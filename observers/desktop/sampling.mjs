// ============================================================================
//  内容抽样：中性窗口的行为监控
//
//  跟踪用户连续使用的窗口，按检查点读取一次屏幕内容以判断当前活动。
//  中性窗口（如微信，既可用于办公也可用于消遣）无法仅凭身份判定，需依据行为：
//  连续停留时长与停留时的屏幕内容。
//
//  以连续活跃时间而非墙钟时间为基准：按墙钟计时会使长时间无人操作的窗口到点抽样；
//  按连续前台时间计时才对应窗口的实际使用。
//
//  检查点为间隔而非绝对时刻：每一项表示距上一次检查的时间，最后一项重复。
//  累计活跃时间依次为 30、120、300、600、1200 秒，此后每 600 秒一次。
//
//  约束：
//    1. 同一时刻仅抽样一个窗口：抓屏与读屏耗时 1 至 3 秒，并发会相互干扰并重复读屏。
//    2. 正在被拦截的窗口不抽样。
//    3. 失败次数有上限：同一窗口连续失败 3 次后停止抽样。
//    4. 会话不继承：窗口键变化（标题变化）或离开前台超过宽限期即为新会话，
//       活跃时间与检查进度归零；身份缓存不清除（位于 window-cache.json）。
//       会话按窗口键划分（进程名、类名与归一化标题），与判定结论使用同一键；
//       窗口句柄每次打开窗口都会变化，不作为键。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { sample, rectOf, foregroundHwnd, listWindows, windowId } from '../../shared/backends/win32.mjs';
import { readSettings, readUsage, readDesktopLists } from '../../shared/settings.mjs';
// 临时放行（3、5 或 10 分钟及浏览器侧使用）：权威状态位于服务端，
// 此处仅查询窗口当前是否处于放行有效期内。
import { readPass } from '../../shared/pass-state.mjs';
import { judgeByContent, lookupWindows, isBrowserApp, windowKey, clearVerdict,
         wasJustDeepened, isTimelyWindow, AD_RETRY_MS } from './window-judge.mjs';
import { isSelfWindow, isWxMainWindow, isWxToolWindow, targetKey, releaseKey, classify } from './identify.mjs';
// 抽样流水：每次抓屏或读屏写入一条，按天落盘并保留 30 天。
// 此前不落盘，页面仅显示内存会话表，服务重启后数据丢失，无法用于复盘。
import { recordSample } from './sample-log.mjs';
// 性能账：按天汇总耗时并永久保留，见 perf-log.mjs 的文件头。
import { rollPerf } from './perf-log.mjs';
// 读不出内容账本（有效期 24 小时）：累计无效抓屏达到阈值时停止抓取。
import { readNoContent, recordNoContent, clearNoContent } from './no-content.mjs';

// 采样间隔为 1000 毫秒，决定进入页面到判定的延迟，同时影响两项：
//   · 会话发现：两次 tick 之间进入页面时，需等待下一次 tick 才能识别；
//   · 阈值命中：activeMs 每次 tick 增加一个间隔，首档阈值仅在 tick 上检查，
//     3 秒间隔会使 4 秒阈值实际延迟到 6 秒。
// 间隔改为 1 秒后该链路延迟降至 4 至 5 秒。
// 代价为前台采样次数增加，单次采样耗时十余毫秒；抽样次数与模型调用次数不变。
const POLL_MS = 1000;
export { POLL_MS };
const GRACE_MS = 8000;                // 切走后该时间内返回仍视为连续（排除误触与瞬时切换），相比采样间隔留有足够余量
const HOLD_MS = 20000;                // 因正在拦截而跳过后的再次检查间隔
const MAX_FAILS = 3;                  // 同一窗口连续失败达到该次数后本轮会话停止抽样
// 小程序开屏广告：抽样命中广告时连续重抓的上限。
// 达到上限后推进一档，不写入结论。
const AD_MAX_CANCEL = 3;
const SESSION_TTL_MS = 15 * 60 * 1000;// 会话未出现的丢弃时限，防止内存增长
const MAX_SESSIONS = 40;              // 会话表上限
// 抽查进度落盘：服务重启后恢复档位与累计活跃，避免从第一档重放。
// 仅恢复当天的条目；超过一小时未出现的条目视为上一轮使用结束，加载时丢弃。
const PROGRESS_FILE = dataPath('observers/desktop/sampling-progress.json');
const PROGRESS_WRITE_MS = 30000;      // 写盘间隔；强制结束时最多丢失该时长的进度
// 离开时长的处理规则：
//   · 离开超过 5 分钟：档位退一档，不归零。阈值降低后，返回时的累计活跃通常已超过新阈值，
//     会在下一次 tick 抽样。
//   · 离开超过 1 小时：视为本次使用结束，累计活跃与档位归零。
//     系统无法感知窗口关闭事件，以长时间未出现作为替代判据。
const AWAY_DEMOTE_MS = 5 * 60 * 1000;
const AWAY_RESET_MS  = 60 * 60 * 1000;

/**
 * 检查点间隔（秒），为间隔而非绝对时刻，见文件头。
 *
 * 分两档：
 *   · 及时判定窗口（微信内置浏览器等，键固定而内容变化）：首档 4 秒，
 *     进入 4 秒即可判断活动内容。该值不宜再小：页面加载期间的抓屏多为白屏，
 *     会进入读图路径，成本显著增加。
 *   · 其他中性窗口：首档 30 秒。
 * 后续增量为 +30、+90、+180、+300、+600，此后每 600 秒一次。
 */
export const INTERVALS_TIMELY_S  = [4, 30, 90, 180, 300, 600];
export const INTERVALS_NEUTRAL_S = [30, 90, 180, 300, 600];

/**
 * 计算第 index 次抽查所需的累计前台活跃毫秒数。
 * @param timely 是否为及时判定窗口：仅该类首档为 4 秒，其他中性窗口首档为 30 秒。
 */
export function checkAtMs(index, cat = 'neutral', timely = false) {
  // 办公学习类固定每 15 分钟抽查一次，不递增。
  // 与中性档的区别在于：中性档间隔逐档增大，该类保持固定节奏。
  if (cat === 'work') return (index + 1) * 900 * 1000;

  const list = timely ? INTERVALS_TIMELY_S : INTERVALS_NEUTRAL_S;
  let t = 0;
  for (let i = 0; i <= index; i++) {
    t += list[i] !== undefined ? list[i] : list[list.length - 1];
  }
  return t * 1000;
}

// 会话按窗口键划分：进程名、类名与归一化标题。
// 使用窗口句柄划分会使进程名与标题相同的窗口在面板上重复显示，
// 且与按窗口键存储的判定结论、冷静期与抽查进度的粒度不一致。
// 句柄每次打开窗口都会变化，不作为键。
const sessions = new Map();
// 读取前台窗口的系统调用（shared/backends/win32.mjs，只读）。
const sampler = sample;
// 冷静表：窗口键到冷静起始时刻的映射。
// 该表挂在窗口键而非会话上：会话重建后，窗口的冷静状态仍需保留。
const cooling = new Map();
// 遮罩冷静表：窗口键到遮罩出现时刻的映射，与 cooling 用途不同，不可合并：
//   · cooling 由结论驱动：抽样每轮判断窗口是否需要遮罩，不再需要时作废；
//   · maskCooling 由遮罩驱动：桌面端每上报一条 action=mask 判定即记录。
// 规则遮罩的窗口（朋友圈、小程序、拦截名单中的程序）没有可触发 cooling 的结论，
// 需要 maskCooling 记录倒计时，使所有遮罩均显示冷静倒计时。
const maskCooling = new Map();

/* ── 抽查进度 ──────────────────────────────────
 * 该表挂在窗口键而非会话上：会话重建时旧对象被丢弃，档位与累计活跃需跨会话保留。
 *
 * 规则：
 *   · 累计活跃只增不退：离开时冻结，返回后继续累加。
 *     退回当前档次下界会使该值可被无限刷新。
 *   · 离开超过 5 分钟时档位退一档（AWAY_DEMOTE_MS）。阈值降低后累计活跃通常已超过新阈值，
 *     返回后的下一次 tick 即抽样。
 *   · 离开超过 1 小时视为本次使用结束（AWAY_RESET_MS），累计活跃与档位归零。
 *     系统无法感知窗口关闭，以长时间未出现作为替代判据。
 *   · 过夜（条目带 day 字段）与冷静期满时清理；服务重启时从进度文件恢复当天条目。
 */
const prog = new Map();       // 窗口键 → { n: 档位, acc: 累计活跃(毫秒), seen: 最后露面时刻, day }
// 进度表是否有未写盘的变更，以及上次写盘时刻。
let progDirty = false;
let progSavedAt = 0;

/** 返回本地日期串，与细缓存 isExpiredFine 的 dayKey 使用同一写法。 */
function dayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 从进度文件恢复抽查进度。
 * 仅保留当天、且最后露面未超过一小时的条目；文件缺失或损坏时从空表开始。
 */
function loadProgress() {
  try {
    const o = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    if (!o || o.v !== 1 || !o.rows || typeof o.rows !== 'object') return;
    const now = Date.now();
    const today = dayKey();
    const rows = Object.entries(o.rows)
      .filter(([, p]) => p && typeof p === 'object'
        && p.day === today
        && Number.isFinite(Number(p.n)) && Number.isFinite(Number(p.acc))
        && Number.isFinite(Number(p.seen))
        && now - Number(p.seen) <= AWAY_RESET_MS)
      .sort((a, b) => Number(b[1].seen) - Number(a[1].seen))
      .slice(0, 500);
    for (const [k, p] of rows) {
      prog.set(k, {
        n: Math.max(0, Math.round(Number(p.n) || 0)),
        acc: Math.max(0, Number(p.acc) || 0),
        seen: Number(p.seen) || 0,
        day: today,
      });
    }
  } catch { /* 文件不存在、损坏或结构不符时从空表开始 */ }
}

/**
 * 将抽查进度写入文件。
 * 写盘失败时保留内存值，不影响抽样；先写临时文件再替换，避免中断留下半个文件。
 */
function persistProgress(force = false) {
  if (!progDirty) return;
  const now = Date.now();
  if (!force && now - progSavedAt < PROGRESS_WRITE_MS) return;
  try {
    const rows = {};
    for (const [k, p] of prog) rows[k] = { n: p.n, acc: p.acc, seen: p.seen, day: p.day };
    const tmp = PROGRESS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, savedAt: now, rows }), 'utf8');
    fs.renameSync(tmp, PROGRESS_FILE);
    progDirty = false;
    progSavedAt = now;
  } catch { /* 写盘失败时保留内存值 */ }
}

loadProgress();
// 正常退出时补写一次；强制结束时最多丢失一个写盘间隔的进度。
process.once('exit', () => persistProgress(true));

/** 写入抽查进度并标记待写盘。 */
function setProgress(key, value) {
  prog.set(key, value);
  progDirty = true;
}

/** 记录桌面端为该窗口键显示遮罩，由 server.mjs 在收到 action=mask 判定时调用。 */
export function markMasked(key) {
  if (key && !maskCooling.has(key)) maskCooling.set(key, Date.now());
}

/**
 * 申诉面板打开时清除遮罩冷静期的起始时刻。
 *
 * 面板打开期间桌面端主循环暂停上报 action=mask，而服务端仍照常计时；
 * 取消申诉后冷静期已结束、结论被清除，遮罩随即放行。
 * 清除起始时刻后，面板关闭的首轮 tick 会重新上报，重新开始计时。
 */
export function resetMaskCooling(key) {
  if (key) maskCooling.delete(key);
}

/**
 * 遮罩冷静期结束时清除结论。
 * 清除后桌面端下一轮无法查到该结论：依据结论遮罩的窗口自动撤销，
 * 依据规则遮罩的窗口仍按规则拦截。
 */
function sweepMaskCooling(now, coolMs) {
  for (const [k, since] of maskCooling) {
    if (now - since < coolMs) continue;
    maskCooling.delete(k);
    // clearVerdict 拒绝清除已盖章与娱乐类结论，此处按返回值区分日志内容。
    const cleared = clearVerdict(k);
    // 累计活跃与档位无论结论是否清除均归零。
    // 两条冷却来源（cooling 与 maskCooling）分别位于两处代码，均需调用该逻辑。
    // 规则遮罩的窗口没有结论，clearVerdict 返回 false，但累计活跃同样需要重置，
    // 因此置于条件判断之外。
    resetProgress(k);
    if (cleared) {
      console.log('  [冷静] 遮罩满了 ' + Math.round(coolMs / 60000) + ' 分钟 —— 这个窗口的结论已清掉，累计活跃和档位归零，回到中性监控');
    } else {
      console.log('  [冷静] 遮罩满了 ' + Math.round(coolMs / 60000) + ' 分钟 —— 结论不用清（娱乐类 / 盖过章），累计活跃和档位归零');
    }
  }
  // 防止表持续增长：窗口关闭后对应键不再匹配，超过上限时清理旧条目
  if (maskCooling.size > 200) {
    for (const [k, t] of maskCooling) if (now - t > 3600000) maskCooling.delete(k);
  }
}
let busy = false;               // 是否正在抽样（同一时刻仅抽样一个窗口）
let curKey = '';                // 当前前台窗口键，界面据此标记当前窗口

/**
 * 结束本次连续使用记录：累计活跃与抽查档位归零。
 * 调用时机：判定分心后冷静期满（cooling 与 maskCooling 两处）、离开超过 1 小时
 * （在 tick 中按 prog 处理）。过夜与服务重启另有处理机制。
 */
function resetProgress(sk) {
  prog.delete(sk);
  progDirty = true;
  const s = sessions.get(sk);
  if (!s) return;
  s.checkIndex = 0;
  s.activeMs = 0;
  s.floorMs = 0;
  s.deepenSkipped = 0;
}
// 上一轮的会话对象。窗口键变化时继承连续失败计数：该计数属于程序属性，
// 不随标题变化而重置（见 tick 中的说明）。
let lastSess = null;
let lastRunAt = 0;

function newSession(rec, now) {
  return {
    // 会话键：进程名、类名与归一化标题，会话表按该键索引，判定结论使用同一键。
    key: windowKey(rec.app, rec.cls, rec.title),
    // 句柄仅用于诊断，不作为键；同一键可由不同句柄先后对应。
    hwnd: rec.hwnd,
    app: rec.app,
    cls: rec.cls,
    title: rec.title,
    bornAt: now,
    tickAt: now,                // 上次累加活跃时间的时刻
    lastSeenAt: now,            // 最后一次出现在前台的时刻
    activeMs: 0,                // 本次会话的连续活跃累计，含承接上次进度的部分
    floorMs: 0,                 // activeMs 中承接上次进度的部分，本次实际活跃为 activeMs 减 floorMs
    cat: 'neutral',             // 窗口类别，每轮从缓存刷新
    checkIndex: 0,              // 已抽查次数，决定下一检查点
    fails: 0,                   // 连续失败次数
    halted: false,              // 连续失败达到上限，本轮会话停止抽样
    holdUntil: 0,               // 暂时停止抽样的截止时刻
    holdLabel: '',              // 上次跳过原因，用于冷却期诊断
    passUntilMs: 0,             // 临时放行导致的跳过：放行到期时刻，到点即清除冷却
    checks: [],                 // 最近若干次抽查结果，供界面显示
    lastCheck: null,
  };
}

function prune(now) {
  for (const [k, s] of sessions) if (now - s.lastSeenAt > SESSION_TTL_MS) sessions.delete(k);
  if (sessions.size > MAX_SESSIONS) {
    const old = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
    for (const [k] of old.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(k);
  }
  // 清理冷静表：窗口关闭或标题变化后，对应键不再匹配
  if (cooling.size > 200) {
    for (const [k, t] of cooling) if (now - t > 3600000) cooling.delete(k);
  }
  // 抽查进度表删除非当天的条目，并设置条数上限兜底。
  const today = dayKey();
  let removed = false;
  for (const [k, p] of prog) if (p.day !== today) { prog.delete(k); removed = true; }
  if (prog.size > 500) {
    const old = [...prog.entries()].sort((a, b) => a[1].seen - b[1].seen);
    for (const [k] of old.slice(0, prog.size - 500)) { prog.delete(k); removed = true; }
  }
  if (removed) progDirty = true;
}

/** 返回当天已抽样次数（普通抽样与读图均计入）；日限额为保护上限，达到后停止。 */
function usedToday() {
  const u = readUsage();
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const k = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const row = (u.days || []).find(x => x.day === k);
  if (!row) return 0;
  return (row.sample.calls || 0) + (row.vision.calls || 0);
}

/* ── 未执行记录 ──────────────────────────────────
 *
 * 资格门的跳过不写入流水。抽样流水的定义为每次实际抓屏或读屏记录一条，
 * 不具备抽样资格的窗口写入流水只会产生噪声。
 * 这些跳过仍在实时面板的「最近一次」与「冷却原因」中显示。
 * 写入流水的 NOT_RUN 仅限已进入抽样但当场取消的情况
 * （禁止截图名单、窗口已切换、开屏广告、读图配额用尽），见 runCheck。
 * 该规则不影响判定，仅决定是否写入流水。
 */
// 未执行去重：进程与类名到上次代码键的映射，仅存内存。
// 仅用于 runCheck 中已进入抽样但当场取消的记录。
const lastSkipCode = new Map();
const skipKeyOf = (app, cls) => String(app || '').toLowerCase() + '|' + String(cls || '').toLowerCase();

/** 本轮提前退出且不写流水（正常等待、稳定状态或资格门跳过）。 */
function skip(label) { return undefined; }

/** 将判定结果映射为流水三值，原因代码键由 window-judge 提供。 */
function ledgerOf(r) {
  if (r.status === 'CHECK_SUCCESS' || r.status === 'CHECK_NO_TEXT') {
    return { status: 'VALID', code: '', detail: '' };
  }
  if (r.status === 'CHECK_FAILED') {
    return { status: 'INVALID', code: r.code || 'model-no-answer', detail: r.detail || '' };
  }
  return { status: 'NOT_RUN', code: r.code || '', detail: r.detail || '' };
}

/**
 * 设置跳过冷却，并记录本次跳过原因。
 * passUntil 仅在临时放行时提供，到期后立即清除冷却，无需等待 HOLD_MS。
 */
function hold(sess, now, label, passUntil) {
  sess.holdUntil = now + HOLD_MS;
  sess.holdLabel = label;
  sess.passUntilMs = passUntil || 0;
}

/**
 * 读取当前前台窗口，维护会话并在满足条件时执行抽样。
 * 由服务端定时调用（server.mjs），不在此处创建定时器。
 */
export function tick() {
  // 总开关：判定引擎关闭时停止采样、判定与抽样。
  // 使用 readDesktopLists()（按设置文件修改时间缓存），不每轮调用 readSettings()。
  // 当前遮罩由外壳撤销（外壳从 /api/pass 获取同一开关）。
  if(readDesktopLists().observeOn === false) return skip('判定引擎已关闭');
  // 未配置模型时不抽样，避免抓屏与模型调用，同时避免显示失败停手状态。
  // 三个密钥均缺失时视为未配置；仅配置读图档时仍可抽样（窗口判定回退主模型）。
  {
    const s0 = readSettings();
    if(!(s0.winKey || s0.aiKey || s0.mlKey)) return skip('未配置模型');
  }
  let rec = null;
  try { rec = sampler(); } catch { return skip('采样不到前台（锁屏/切换桌面那一瞬）'); }
  const now = Date.now();
  prune(now);
  persistProgress();
  // 性能账：跨零点时将前一天汇总写入一行（见 perf-log.mjs）。
  // 在 tick 中调用并由内部判断是否已记录，服务重启后首轮即可补记。
  rollPerf(now);
  // 处理遮罩冷静期满（清除结论），每轮扫描，条目数量较少。
  sweepMaskCooling(now, (Number(readSettings().coolMinutes) || 3) * 60000);

  // 无前台窗口或窗口最小化时不处理，会话保留等待返回。
  if (!rec || !rec.hwnd || rec.min || !rec.app || !rec.title) { curKey = ''; return skip('没有前台窗口 / 最小化 / 字段不全'); }

  // Foxus 自身窗口不建立会话，该判断须位于建立会话之前：
  // 否则该窗口会出现在「内容抽样」面板中并持续累计活跃时间。
  if (isSelfWindow(rec)) { curKey = ''; return skip('Foxus 自己的窗口（不抽样）'); }

  // 浏览器不建立会话：浏览器页面由扩展处理，桌面端不抽样，
  // 会话表不应包含浏览器窗口。禁止截屏名单中的窗口仍建立会话，
  // 因其可能被用户修改，会话用于统计前台停留时长。
  if (isBrowserApp(rec.app)) { curKey = ''; return skip('浏览器（页面归扩展管）'); }

  // 微信主窗口（Weixin 与 Qt51514QWindowIcon）及基础功能浮层
  // （类名 Qt51514QWindowToolSaveBits）不建立会话。
  // 这些窗口包含聊天、支付与搜索记录等私人内容，抓屏会将内容发送至云端模型，
  // 规则为数据不出本地，该判断位于建立会话之前。
  if (isWxMainWindow(rec) || isWxToolWindow(rec)) { curKey = ''; return skip('微信主窗口 / 它的基础浮层'); }

  // 命中硬规则的窗口不建立会话，该判断同样位于建立会话之前：
  // 规则遮罩的窗口不受抽样分数影响，抽样只会产生调用并读取屏幕内容。
  // 判据使用 classify 的返回值（放行与拦截均计入），不另行维护类名列表。
  if (classify(rec, undefined, readDesktopLists())) { curKey = ''; return skip('命中硬规则 / 名单'); }

  // 系统类与娱乐类不建立会话：抽样仅服务于中性（按行为判断）与办公学习（固定 15 分钟）两类，
  // 该两类抽样结果不改变动作。判据使用与下方抽样相同的 lookupWindows，
  // 未判定类别的窗口按中性处理。该判断位于建立会话之前，
  // 并删除上一轮遗留的同类会话。
  const preHit = Object.values(lookupWindows([{ app: rec.app, cls: rec.cls, title: rec.title }]))[0];
  const preCat = (preHit && preHit.cat) || 'neutral';
  if (preCat === 'system' || preCat === 'entertainment') {
    sessions.delete(windowKey(rec.app, rec.cls, rec.title));
    curKey = '';
    return skip('类别=' + preCat + '（这两类不抽样）');
  }

  const sk = windowKey(rec.app, rec.cls, rec.title);
  const prev = lastSess;              // 上一轮那个会话（换键时要把"抽不到"的计数带过来）
  curKey = sk;
  let sess = sessions.get(sk);
  const gap = sess ? now - sess.tickAt : 0;
  // 计算该键上次出现至今的时长。会话被清理后仅能查询抽查进度表的 seen 字段，
  // 两处均需查询，否则会把离开较久误判为首次出现。
  const lastSeen = sess ? sess.lastSeenAt : ((prog.get(sk) || {}).seen || 0);
  const away = lastSeen ? now - lastSeen : 0;

  // 标题变化即窗口键变化，对应新会话，由键本身保证。
  // 键中的标题为 windowKey 归一化后的结果，装饰字符变化不重建会话。
  //
  // 离开较久后返回不清零累计活跃：清零会使该值可被反复刷新。
  // 当前离开时冻结、返回后继续累加，并通过档位退一档处理。

  // 窗口键变化且上一会话有活跃时间时输出一行日志；切换到其他程序不输出
  if (prev && prev.key !== sk && prev.app === rec.app && prev.activeMs > 0) {
    console.log('  [抽样] ' + rec.app + '　换了窗口键 → 另起一个会话　'
      + JSON.stringify(String(prev.title || '').slice(0, 30)) + ' → '
      + JSON.stringify(String(rec.title || '').slice(0, 30))
      + '（上一个键累计活跃 ' + Math.round(prev.activeMs / 1000) + ' 秒，挂在它自己那把键上）');
  }

  // 正在冷静的窗口不累计活跃时间：遮罩期间不属于实际使用。
  // cooling 与 maskCooling 两种来源均计入。
  const inCool = cooling.has(sk) || maskCooling.has(sk);

  if (sess) {
    // 持续在前台时累加活跃时间；离开超过宽限期或正在被拦截时冻结累计活跃，
    // 仅重新计算本次连续停留时长。
    if (gap > GRACE_MS || inCool) sess.floorMs = sess.activeMs;
    else sess.activeMs += gap;
    // 同步刷新句柄：句柄仅用于诊断与流水记录，不作为键。
    if (rec.hwnd) sess.hwnd = rec.hwnd;
  } else {
    sess = newSession(rec, now);
    // 从上一会话继承连续失败计数（程序相同且间隔未超宽限期）：
    // 无法读取内容属于程序属性，不随内容切换而改变，否则每次标题变化都会重新尝试。
    if (prev && prev.app === rec.app && prev.cls === rec.cls
        && now - prev.lastSeenAt <= GRACE_MS) {
      sess.fails = prev.fails;
      sess.halted = prev.halted;
    }
    // 档位与累计活跃从抽查进度表恢复实际值，不使用档次下界。
    // 离开超过重置时限视为本次使用结束，两者归零并删除条目。
    const p = prog.get(sk);
    if (p && away <= AWAY_RESET_MS) {
      sess.checkIndex = p.n || 0;
      sess.activeMs = p.acc || 0;
    } else if (p) {
      prog.delete(sk);
      progDirty = true;
    }
    sess.floorMs = sess.activeMs;
    sessions.set(sk, sess);
  }
  lastSess = sess;

  // 离开超过 5 分钟时档位退一档，会话保留与重建两种情况均适用。
  // 退档后阈值低于累计活跃，返回后的下一次 tick 即抽样。
  // 仅在返回时执行一次，away 基于上次出现时刻计算。
  if (away > AWAY_DEMOTE_MS && sess.checkIndex > 0) {
    sess.checkIndex -= 1;
    console.log('  [抽样] ' + rec.app + '　' + String(rec.title || '').slice(0, 28)
      + '　离开 ' + Math.round(away / 60000) + ' 分钟 → 档位退一档（现在第 '
      + (sess.checkIndex + 1) + ' 档）');
  }

  sess.tickAt = now;
  sess.lastSeenAt = now;
  sess.title = rec.title;         // 标题随内容变化同步更新
  sess.cls = rec.cls;
  // 判断是否为及时判定窗口：该类首档为 4 秒，其他中性窗口为 30 秒
  sess.timely = !!isTimelyWindow({ app: rec.app, cls: rec.cls, title: rec.title });
  // 同步抽查进度表的最后出现时刻，供会话清理后计算离开时长
  const pNow = prog.get(sk);
  if (pNow) { pNow.seen = now; pNow.n = sess.checkIndex; pNow.acc = sess.activeMs; progDirty = true; }

  // 抽样进行期间仍需执行上述会话维护逻辑，仅不发起新的抽样。
  // 提前返回会跳过 tickAt 更新，使下一轮误判为离开超时并重置会话。
  if (busy) return skip('正在抽样中——同一时刻只抽一个窗口，抓屏+模型大约 4 秒');

  // holdUntil 冷却仅阻止抽样，不阻止冷静期处理，因此置于冷静段之后判断。
  if (sess.halted) return skip('这个程序读不出内容，已经停手');

  // 浏览器已在前文排除，此处均为可抽样窗口。内容取证为基础能力，
  // 仅保留禁止截图的程序名单。
  const s = readSettings();

  // 窗口身份结论（类别与最近行为分）：cat 来自粗缓存（程序级），d 与 c 来自细缓存（内容级）；
  // 细层未判定时 d 与 c 为 undefined。复用上文已计算的 preHit 与 preCat，避免重复读取缓存。
  const hit = preHit;
  const cat = preCat;
  sess.cat = cat;
  // system 类别尚未经用户确认，界面据此标注（见 catLabel）
  sess.catPending = !!(hit && hit.pending);

  // 娱乐类不抽样：类别已确定且桌面端直接拦截，行为判断无意义。
  // 该类不走冷静期，其负面缓存长期有效。
  if (cat === 'entertainment') { hold(sess, now, '类别=entertainment'); return skip('类别=entertainment'); }

  // system 类不抽样：该类永不拦截，抽样只会产生抓屏与调用开销。
  if (cat === 'system') { hold(sess, now, '类别=system'); return skip('类别=system'); }

  const key = windowKey(sess.app, sess.cls, sess.title);

  // 刚被深挖读取过内容的窗口，第一个检查点按已抽样一次处理：
  // 深挖与首个检查点读取同一屏幕，间隔内重复抓屏与调用会产生相同结论。
  // 该处理仅跳过重复读屏，进度前移一档，判定标准与冷静期不变。
  // 同时写入 prog，避免会话重建后进度退回第 0 档。
  if (sess.checkIndex === 0 && wasJustDeepened(key)) {
    sess.checkIndex = 1;
    // 本次连续停留时长自此重新计算，累计活跃保持不变
    sess.floorMs = sess.activeMs;
    // 记录被深挖占用的档位：面板的已抽次数需扣除该值，
    // 深挖没有抽样流水记录，不扣除会导致次数与最近一次记录不一致。
    sess.deepenSkipped = (sess.deepenSkipped || 0) + 1;
    // 将档位写入抽查进度表，供会话重建后继续使用
    setProgress(key, { n: 1, acc: sess.activeMs, seen: now, day: dayKey() });
    console.log('  [抽样] ' + sess.app + '　' + String(sess.title || '').slice(0, 28)
      + '　刚被深挖看过这一屏 → 跳过第一个检查点（下一次在累计 '
      + Math.round(checkAtMs(1, cat, sess.timely) / 1000) + ' 秒）');
  }
  // 正在被拦截时进入或延续冷静期。判据须与桌面端遮罩逻辑一致：
  // 不参考类别，仅使用 d 与 c 两项门槛，办公学习类同样适用。
  // 两项门槛均为大于等于判断，本处与 app/main.mjs 须同步修改。
  const blocking = !!(hit && hit.d != null
    && hit.c >= s.windowConfFloor && hit.d >= s.windowScoreFloor);

  if (blocking) {
    const coolMs = (Number(s.coolMinutes) || 3) * 60000;
    const since = cooling.get(key);
    const short = sess.app + '　' + String(sess.title || '').slice(0, 28);

    if (since === undefined) {
      cooling.set(key, now);
      console.log('  [冷静] ' + short + '　被拦下了，冷静 ' + (coolMs / 60000) + ' 分钟'
        + '（要用就走放行出口；等满就自动解除）');
    } else if (now - since >= coolMs) {
      // 冷静结束：清除结论，累计活跃与档位归零，重新从中性状态与第一档开始
      clearVerdict(key);
      cooling.delete(key);
      resetProgress(key);
      console.log('  [冷静] ' + short + '　冷静结束 —— 结论已清掉，累计活跃和档位归零，回到中性监控');
    }
    hold(sess, now, '冷静期中');
    return skip('冷静期中（这个窗口正被拦着）');
  }
  cooling.delete(key);        // 没在拦了（用户放行了、或者结论变了）→ 冷静作废

  if (now < sess.holdUntil) {
    // 临时放行到期时立即重新检查，不等待 HOLD_MS 结束。
    if (sess.passUntilMs && now >= sess.passUntilMs) { sess.holdUntil = 0; sess.passUntilMs = 0; }
    else return skip('冷却中（上一次：' + (sess.holdLabel || '刚看过') + '）');
  }
  if (sess.activeMs < checkAtMs(sess.checkIndex, cat, sess.timely)) return skip('阈值没到');
  if (usedToday() >= (Number(s.windowSampleCap) || 30)) {
    return skip('今天的抽样次数用完了');
  }

  // 放行有效期内不抽样：期间结论不产生动作，抽样只会产生开销。
  // 放行到期后窗口恢复常规判定。
  // 目标计算与桌面端一致：定时放行按进程（releaseKey），旧数据按窗口键（targetKey）兜底查询。
  try {
    let leftMs = readPass(releaseKey({ app: sess.app })).tempLeftMs;
    if (!leftMs) leftMs = readPass(targetKey({ app: sess.app, title: sess.title })).tempLeftMs;
    if (leftMs > 0) {
      hold(sess, now, '临时放行期内', now + leftMs);
      return skip('临时放行期内（抽了也不产生动作）');
    }
  } catch { /* 配额状态读取失败时继续抽样 */ }

  // 读不出内容账本（见 no-content.mjs）：无效抓屏达到 MAX_FAILS 次后暂停抓取，
  // 24 小时后自动重试。
  if (readNoContent(sess.app, sess.cls).n >= MAX_FAILS) {
    hold(sess, now, '读不出内容的停手');
    return skip('这个程序 24 小时内读不出内容，先不抓');
  }

  runCheck(sess).catch(e => {
    console.log('  [抽样] 出错：' + ((e && e.message) || e));
  });
}

// 将指定进程的顶层窗口列表压缩为一行，用于失败记录对照。
// 该记录用于区分窗口隐藏与窗口不存在，无需停机运行探针。
// 过滤输入法辅助窗口（IME、搜狗 SoPY 与 MSCTFIME），这类窗口与内容读取无关。
const WIN_NOISE = new Set(['IME', 'MSCTFIME UI', 'SoPY_Status', 'SoPY_UI', 'SoPY_Hint',
  'Sogou_TSF_UI', 'Base_PowerMessageWindow', 'tooltips_class32']);
const WIN_LIST_MAX = 420;
function describeWins(app) {
  try {
    const s = listWindows(app).filter(w => !WIN_NOISE.has(w.cls))
      .map(w => w.hwnd + ':' + (w.vis ? '可见' : '隐藏') + (w.min ? '·最小化' : '')
        + ' ' + w.w + 'x' + w.h + ' ' + w.cls + (w.title ? '「' + w.title + '」' : ''))
      .join(' ; ');
    return s.length > WIN_LIST_MAX ? s.slice(0, WIN_LIST_MAX) + '…' : s;
  } catch { return ''; }
}

async function runCheck(sess) {
  busy = true;
  try {
    // 同时传入 hwnd：默认抓屏路径遍历顶层窗口清单，部分窗口不在清单中；
    // 无法抓取时 judgeByContent 会尝试按句柄抓屏，仅记录结果不参与判定。
    // 抓屏前记录窗口身份（类名、进程与指针），抓屏后由 judgeByContent 复核，
    // 避免句柄回收后抓到其他窗口。
    const winId = sess.hwnd ? windowId(sess.hwnd) : null;
    const r = await judgeByContent({ app: sess.app, cls: sess.cls, title: sess.title,
                                     hwnd: sess.hwnd, winId });
    const now = Date.now();
    // ── 失败现场：抓屏后立即记录窗口状态与前台窗口 ──
    // 记录时刻为抓屏之后，用于核对脚本报告的窗口状态；成功与失败均记录。
    const sr = sess.hwnd ? rectOf(sess.hwnd) : null;
    const seen = sr
      ? '可见=' + sr.vis + ' 最小化=' + sr.min + ' ' + sr.x + ',' + sr.y + ' ' + sr.w + 'x' + sr.h
      : '查不到了（句柄 ' + (sess.hwnd || 0) + '）';
    const fgNow = foregroundHwnd();
    // 仅失败时记录窗口清单
    const wins = r.status === 'CHECK_FAILED' ? describeWins(sess.app) : '';
    const row = {
      at: now,
      status: r.status,
      by: r.by || '',
      via: r.via || '',        // uia 或 ocr，表示本次使用的抓屏路径
      // 抓屏耗时：此前未单独计量。实测抓屏与模型调用耗时相当。
      // 仅记录抽样完成时刻无法区分两段耗时。
      grabMs: r.grabMs || 0,
      // 抓屏分段记录：uia 为控件树读取，shot 为窗口截图，ocr 为文字识别；
      // grabMs 与 innerMs 之差为 PowerShell 启停耗时。
      innerMs: r.innerMs || 0, uiaMs: r.uiaMs || 0,
      shotMs: r.shotMs || 0, ocrMs: r.ocrMs || 0,
      why: r.why || '',
      d: r.verdict ? r.verdict.d : null,
      c: r.verdict ? r.verdict.c : null,
      reason: r.verdict ? r.verdict.r : '',
      activeS: Math.round(sess.activeMs / 1000),   // 抽样时的累计活跃秒数
      // 该值包含承接上次进度的部分，与本次实际连续停留时长分开记录。
      ownS: Math.max(0, Math.round((sess.activeMs - (sess.floorMs || 0)) / 1000)),
      carriedS: Math.round((sess.floorMs || 0) / 1000),
    };

    sess.checks.push(row);
    if (sess.checks.length > 8) sess.checks.shift();
    sess.lastCheck = row;

    // 推进规则：成功（含读图成功）时推进；失败不推进，下次仍检查同一检查点；
    // 取消不改变进度。
    if (r.status === 'CHECK_SUCCESS' || r.status === 'CHECK_NO_TEXT') {
      sess.checkIndex++;
      sess.fails = 0;
      sess.adFails = 0;                 // 这一次不是广告，开屏重抓链结束
      // 记录抽查进度（挂在窗口键上，跨会话使用）：acc 为累计活跃实际值，
      // seen 用于计算离开时长。
      setProgress(windowKey(sess.app, sess.cls, sess.title), {
        n: sess.checkIndex,
        acc: sess.activeMs,
        seen: now,
        day: dayKey(),          // 过夜就作废（见 prog 那张表的说明）
      });
      // 本次成功读取内容，清除读不出内容账本中的记录
      clearNoContent(sess.app, sess.cls);
    } else if (r.status === 'CHECK_FAILED') {
      sess.fails++;
      sess.adFails = 0;
      if (sess.fails >= MAX_FAILS) sess.halted = true;
      // 仅已抓到屏幕但无可用内容时计入账本（见 no-content.mjs）；
      // 抓屏失败与模型无返回属于状态而非程序属性，不计入。
      if (r.noContent) recordNoContent(sess.app, sess.cls, r.why || '');
    } else {
      // CHECK_CANCEL：不推进进度，但暂停一段时间再检查，避免每次 tick 重复取消。
      // 剩余取消情况包括禁止截图名单中的程序、总开关关闭与密钥缺失。
      sess.passUntilMs = 0;
      if (r.ad) {
        // 小程序开屏广告：本次抓屏内容为广告，使用窗口判定的重抓间隔（AD_RETRY_MS）。
        // 连续命中设有上限，达到上限后推进一档，不写入结论。
        sess.adFails = (sess.adFails || 0) + 1;
        if (sess.adFails >= AD_MAX_CANCEL) {
          sess.adFails = 0;
          sess.checkIndex++;
          setProgress(windowKey(sess.app, sess.cls, sess.title), {
            n: sess.checkIndex, acc: sess.activeMs, seen: now, day: dayKey(),
          });
          sess.holdUntil = now + HOLD_MS;
          sess.holdLabel = '连续抓到开屏广告，推进一档';
        } else {
          sess.holdUntil = now + AD_RETRY_MS;
          sess.holdLabel = '抓到开屏广告，稍后再看';
        }
      } else {
        sess.adFails = 0;
        sess.holdUntil = now + HOLD_MS;
        sess.holdLabel = '取消（没跑成）';
      }
    }

    lastRunAt = now;
    // ── 写入抽样流水 ────────────────────────────────
    // 记录在推进之后：nth 使用推进后的 checkIndex，与界面已抽次数一致。
    // 结果仅保留有效、无效、未执行三值；同一窗口的同一未执行原因仅记录一次。
    const lg = ledgerOf(r);
    const lk = skipKeyOf(sess.app, sess.cls);
    const dupSkip = lg.status === 'NOT_RUN' && lastSkipCode.get(lk) === lg.code;
    if (lg.status === 'NOT_RUN') lastSkipCode.set(lk, lg.code);
    else lastSkipCode.delete(lk);
    if (!dupSkip) recordSample({
      ts: now,
      app: sess.app, cls: sess.cls, title: sess.title,
      key: windowKey(sess.app, sess.cls, sess.title),
      status: lg.status, code: lg.code, detail: lg.detail,
      by: r.by || '',
      via: r.via || '',
      d: row.d, c: row.c, r: row.reason,
      // 仅保留前 60 字，不存屏幕原文（见 sample-log.mjs）
      text: r.text || '',
      hwnd: sess.hwnd, fg: fgNow, seen, wins,
      byHwnd: r.byHwnd || '',
      // 抓屏阶段单独计时，见 row.grabMs
      grabMs: row.grabMs || 0,
      innerMs: row.innerMs || 0, uiaMs: row.uiaMs || 0,
      shotMs: row.shotMs || 0, ocrMs: row.ocrMs || 0,
      halt: sess.fails >= MAX_FAILS && r.status === 'CHECK_FAILED',   // 本次失败达到上限
      activeS: row.activeS,
      ownS: row.ownS,
      carriedS: row.carriedS,
      nth: sess.checkIndex,
    });
    console.log('  [抽样] ' + sess.app + '　' + String(sess.title || '').slice(0, 28)
      + '　活跃 ' + row.activeS + 's　第 ' + sess.checkIndex + ' 次　' + r.status
      + (row.via ? '　取证=' + row.via : '')
      + (r.why ? '（' + r.why + '）' : '')
      + (r.verdict ? '　分心 ' + r.verdict.d + '　把握 ' + r.verdict.c : '')
      + (sess.halted ? '　⚠ 连续失败 ' + sess.fails + ' 次，这一轮会话不再抽它' : ''));
  } finally {
    busy = false;
  }
}


/**
 * 申诉采纳后立即作废该窗口的冷却计时。
 *
 * cooling 与 maskCooling 均需清除：卡片倒计时取两者较大值，仅清一本仍会显示冷静期。
 * 结论已通过申诉修改，继续显示计时会产生误导。
 * 仅清除计时，不修改结论与抽查进度。
 */
export function dropCooling(key) {
  const k = String(key || '');
  if (!k) return;
  cooling.delete(k);
  maskCooling.delete(k);
}

/** 返回界面状态：当前窗口、各会话进度与冷静状态。 */
export function status() {
  const now = Date.now();
  const coolMs = (Number(readSettings().coolMinutes) || 3) * 60000;
  const list = [...sessions.values()]
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, 8)
    .map(s => {
      const sKey = windowKey(s.app, s.cls, s.title);
      const since = cooling.get(sKey);
      const sinceMask = maskCooling.get(sKey);      // 遮罩驱动的冷静，规则类窗口仅有此项
      return {
        app: s.app,
        // 同时返回键，遮罩卡片据此查询剩余冷静时间；
        // 桌面端按进程名、类名与归一化标题计算，两处须一致
        key: windowKey(s.app, s.cls, s.title),
        title: String(s.title || '').slice(0, 60),
        current: s.key === curKey,
        activeS: Math.round(s.activeMs / 1000),
        // 本次实际连续停留时长：activeS 减去承接上次进度的部分，
        // 面板「连续活跃」显示该值；activeS 保留用于检查点判据。
        ownS: Math.max(0, Math.round((s.activeMs - (s.floorMs || 0)) / 1000)),
        carriedS: Math.round((s.floorMs || 0) / 1000),
        // 距上次出现在前台的时长，面板据此区分当前活跃与已离开。
        awayS: Math.max(0, Math.round((now - s.lastSeenAt) / 1000)),
        cat: s.cat,
        catPending: !!s.catPending,
        // 距下一检查点的剩余秒数，已到达时为 0
        nextS: Math.max(0, Math.round((checkAtMs(s.checkIndex, s.cat, s.timely) - s.activeMs) / 1000)),
        // 下一检查点的累计活跃门槛值，面板显示为待抽查阈值
        nextThrS: Math.round(checkAtMs(s.checkIndex, s.cat, s.timely) / 1000),
        // 窗口不在前台时的剩余间隔：离开期间累计活跃冻结，需重新累积当前档位的间隔。
        backS: Math.max(0, Math.round((checkAtMs(s.checkIndex, s.cat, s.timely)
          - (s.checkIndex > 0 ? checkAtMs(s.checkIndex - 1, s.cat, s.timely) : 0)) / 1000)),
        // 已抽次数扣除被深挖占用的档位，以与最近一次记录一致
        checks: Math.max(0, s.checkIndex - (s.deepenSkipped || 0)),
        fails: s.fails,
        halted: !!s.halted,
        // 冷静剩余秒数，0 表示不在冷静期
        coolingS: Math.max(
          since === undefined ? 0 : Math.round((coolMs - (now - since)) / 1000),
          sinceMask === undefined ? 0 : Math.round((coolMs - (now - sinceMask)) / 1000),
          0),
        last: s.lastCheck,
      };
    });
  return {
    pollMs: POLL_MS,
    // 检查点间隔数组，面板区分普通中性窗口与及时判定窗口
    intervals: INTERVALS_NEUTRAL_S,
    intervalsTimely: INTERVALS_TIMELY_S,
    running: busy,
    lastRunAt,
    today: usedToday(),
    coolMinutes: coolMs / 60000,
    sessions: list,
  };
}
