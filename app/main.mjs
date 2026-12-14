// ============================================================================
//  桌面端遮罩 —— Electron 主进程
//
//  职责：
//    ① 启动入口：本地服务未运行时拉起服务，并创建主窗口显示时间线
//    ② 每 400 毫秒采样一次前台窗口（复用 observer 的只读系统调用）
//    ③ 命中分心源时显示遮罩（判定规则在 identify.mjs，纯逻辑、可单独测试）
//    ④ 放行出口调用本地服务的共用配额，与浏览器插件共享同一份状态
//
//  行为约束：
//    · 遮罩窗口不抢焦点（focusable: false + showInactive）。
//      遮罩抢到焦点后，前台窗口变为遮罩自身，识别循环无法读取真正的前台窗口。
//    · 本地服务不可达时：无法取得新的 AI 结论，内置规则与用户名单仍按本地数据判定；
//      配额查询失败时仍显示遮罩，并在卡片上标注"配额查询异常"。
//      遮罩是已得出的判定结论，通道故障不应撤销结论。
//    · 遮罩只作提醒，不构成强制拦截：Alt+Tab、任务栏均可绕开。
//      强制拦截需要键盘钩子，会明显加重"流氓软件"观感，暂不实现。
// ============================================================================

import { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage,
         desktopCapturer, shell, dialog, powerMonitor } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn, execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { sample, foregroundHwnd, rectOf, useHighResTimer, restoreTimer } from '../shared/backends/win32.mjs';
import { readDesktopLists, readSettings } from '../shared/settings.mjs';
import { DATA_ROOT, dataPath } from '../shared/paths.mjs';
import { compareVersions, normalizeState, autoDue, msUntilNext, recordAttempt,
         fetchManifest } from './update-check.mjs';
import { dataRootId } from '../shared/ui-state.mjs';
// 控制台设为 UTF-8；Electron 启动时会将其重置为 GBK
import { useUtf8Console } from '../shared/console-utf8.mjs';
import { normApp } from '../shared/app-name.mjs';
import { windowKey, coarseKey, isBrowserApp, builtinOf, isInstallerWindow } from '../observers/desktop/window-judge.mjs';
import { windowBasisOf, maskBasis } from '../observers/desktop/window-basis.mjs';
import { classify, targetKey, releaseKey, AI_RULE, ENT_RULE, isTimelyWindow } from '../observers/desktop/identify.mjs';
// 每个出口直接构造 basisTrace，不发送 src / by / why / label。
import { buildBasisTrace } from '../shared/basis-trace.mjs';
// 遮罩所需的写操作（设置 owner、调整 z-order），独立于只读的 win32 后端
import { setOwner, windowClass, windowAbove, insertAbove, topWindowAt,
         windowPid, windowUserData, getOwner, isVisible, isCloaked, rootOf,
         isWindow, postClose, terminatePid } from './mask-win.mjs';
// 开机启动项的读写（启动文件夹快捷方式与系统登记的开关）。
// 不使用 Electron 的 setLoginItemSettings，原因见该文件头。
// 判断"系统里当前是否启用"必须用 loginItemEnabled，不能用 loginItemExists：
// 后者只检查 .lnk 是否存在，启动项被标记为"关闭"时仍返回 true。
import { loginItemEnabled, loginItemMatches, setLoginItem, removeLoginItem,
         clearStartupApproval, clearLegacyRunKey, ensureInstallerRegistration,
         installerRegistrationMatches, removeLegacyAppRegistration } from './login-item.mjs';

// 放行出口的定义在两端共用的文件中，此处不重复实现
const SHARED = path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'pass-rules.js');
let R;
try {
  const mod = await import(pathToFileURL(SHARED).href);
  R = mod.default || globalThis.FocusPassRules;
  if (!R || !R.PASS_KINDS) throw new Error('文件在，但没导出 API');
} catch (e) {
  throw new Error('读不到共用的放行规则（' + SHARED + '）：' + (e && e.message));
}

// 申诉截图的秒数、文案与倒计时规则同样由两端共用同一个文件提供。
// 加载方式与 pass-rules.js 相同：MV3 只能加载扩展目录内的文件，因此文件位于 observers/browser。
const CAPTURE_SHARED = path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'appeal-capture.js');
let AC;
try {
  const mod = await import(pathToFileURL(CAPTURE_SHARED).href);
  AC = mod.default || globalThis.FocusAppealCapture;
  if (!AC || !AC.CAP_SECONDS) throw new Error('文件在，但没导出 API');
} catch (e) {
  throw new Error('读不到共用的申诉截图规则（' + CAPTURE_SHARED + '）：' + (e && e.message));
}

// ── 更新检查（F2）：每日 12:00 + 启动补检 + 唤醒补检 + 失败 2 小时重试（当天最多 3 次）
// 只检查与提示，不自动下载、不自动安装。开发态（未打包）跳过自动检查，保留托盘手动入口。
const UPDATE_STATE_FILE = dataPath('shared/update-state.json');
let updateState = loadUpdateState();
let updateTimer = null;
let updateBusy = false;
let lastUpdateResult = null;

function loadUpdateState() {
  try { return normalizeState(JSON.parse(fs.readFileSync(UPDATE_STATE_FILE, 'utf8'))); }
  catch { return normalizeState(null); }
}
function saveUpdateState() {
  try { fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(updateState)); } catch { /* 失败静默 */ }
}
function scheduleUpdateCheck() {
  if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
  const ms = Math.min(msUntilNext(updateState, Date.now()), 2147483647);
  updateTimer = setTimeout(() => { updateTimer = null; updateEvaluate(); }, ms);
  if (updateTimer.unref) updateTimer.unref();
}
async function runUpdateCheck(manual = false) {
  if (updateBusy) return { ok: false, busy: true };
  updateBusy = true;
  const now = Date.now();
  const r = await fetchManifest();
  if (r.ok) {
    updateState.lastManifest = { version: r.manifest.version, date: r.manifest.date,
                                 download: r.manifest.download, notes: r.manifest.notes };
  }
  if (!manual) recordAttempt(updateState, now, r.ok);
  else if (r.ok) { updateState.lastAttemptAt = now; updateState.lastSuccessAt = now; }
  saveUpdateState();
  updateBusy = false;
  const current = app.getVersion();
  if (r.ok) {
    const hasUpdate = compareVersions(r.manifest.version, current) > 0;
    lastUpdateResult = { ok: true, at: now, current, latest: r.manifest.version, date: r.manifest.date,
                         download: r.manifest.download, notes: r.manifest.notes, hasUpdate };
    if (!manual && hasUpdate && mainWin && !mainWin.isDestroyed()) {
      try { mainWin.webContents.send('update:available', lastUpdateResult); } catch { /* 页面未就绪 */ }
    }
  } else {
    lastUpdateResult = { ok: false, at: now, current };
  }
  if (!manual) scheduleUpdateCheck();
  return lastUpdateResult;
}
function updateEvaluate() {
  if (autoDue(updateState, Date.now())) runUpdateCheck(false);
  else scheduleUpdateCheck();
}
/** 给页面的更新状态快照：优先本次进程内的结果；重启后由持久化的状态还原。 */
function updateSnapshot() {
  const current = app.getVersion();
  let last = lastUpdateResult;
  if (!last) {
    const m = updateState.lastManifest;
    if (m && updateState.lastSuccessAt >= updateState.lastAttemptAt) {
      last = { ok: true, at: updateState.lastSuccessAt, current, latest: m.version, date: m.date,
               download: m.download, notes: m.notes, hasUpdate: compareVersions(m.version, current) > 0 };
    } else if (updateState.lastAttemptAt > updateState.lastSuccessAt) {
      last = { ok: false, at: updateState.lastAttemptAt, current };
    }
  }
  return { state: updateState, last, current };
}
function registerUpdateIpc() {
  ipcMain.handle('update:state', () => updateSnapshot());
  ipcMain.handle('update:check', () => runUpdateCheck(true));
  ipcMain.handle('update:prompted', (_e, version) => {
    updateState.lastPromptedVersion = String(version || '');
    saveUpdateState();
    return { ok: true };
  });
  ipcMain.handle('update:open', (_e, which) => {
    const m = updateState.lastManifest;
    const url = which === 'notes' ? (m && m.notes) : (m && m.download);
    if (!url) return { ok: false };
    try { shell.openExternal(url); return { ok: true }; } catch { return { ok: false }; }
  });
}

const SERVICE = 'http://127.0.0.1:8080';

// ── 版本标识 ────────────────────────────────────────────────────────
// 手工递增的外壳编号，用于确认运行的是否为最新构建。
// 窗口标题固定为 "Foxus"，不带版本号；三个部件的版本号由页面加载后显示在顶部，
// 形如「Foxus f25： b60 / ds1 / do1」。
// 该常量由 observer 服务在启动时从本文件读取。
// 括号内的 git 短哈希供开发定位使用。
// 桌面端改动后递增 VERSION。
// 编号只增不跳：已回退提交用过的编号仍保留在 reflog 中，复用会使版本号失去唯一性。
const VERSION = 'f235';

// 首装判据：外壳启动时读一次数据根，服务尚未拉起。
// 没有 settings.json = 全新安装 → 主窗口一出现就把任务栏角标点亮；
// 页面算出真实状态后会在一秒内覆盖（正常使用时会自动熄灭）。
const FIRST_RUN_AT_START = !fs.existsSync(path.join(DATA_ROOT, 'shared', 'settings.json'));

function gitTag() {
  try {
    const dir = import.meta.dirname;
    const git = a => execSync('git ' + a, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return git('rev-parse --short HEAD') + (git('status --porcelain') ? '＋有未提交改动' : '');
  } catch {
    return '';   // 打包后没有 .git，仅显示版本号
  }
}
const GIT = gitTag();
const TAG = VERSION + (GIT ? '（' + GIT + '）' : '');

// 采样间隔（自适应）：静止时 400 毫秒；被拦窗口移动（拖动、缩放）时提升到 33 毫秒，
// 停止 0.5 秒后回落。
// 静止间隔不可调小：会提高系统调用频率与 CPU 占用，仅移动时需要高频率。
// 该值不是跟随延迟的主要因素：单轮耗时主要来自 setBounds 移动窗口（跨进程重合成，
// 十余毫秒），采样仅占一两毫秒。进一步降低延迟依赖事件钩子替代轮询，当前未实现。
const SLOW_MS = 400;
const FAST_MS = 33;
const SETTLE_MS = 500;

// 「判过的窗口」整表（细缓存 + 粗缓存）的刷新间隔。
// 该值决定后台新结论在桌面端生效的延迟，不是性能参数。
// 取 1 秒：刷新间隔大于前台窗口停留时间时，结论落地后遮罩可能来不及显示。
// 若仍出现漏遮，应改为轻量版本号轮询（每轮只取版本号，变化时才拉整表），
// 不继续降低本间隔；当前每次刷新都会传输整表 JSON 并重建两张 Map。
const TABLE_REFRESH_MS = 1000;

// 演示模式（`npm start -- --demo-rect=200,150,400,300`）：遮住指定矩形，
// 不执行判定规则、不查询配额。用于验证遮罩的几何位置、置顶、不抢焦点与按钮交互。
//   `--demo` 不带矩形时遮住启动时的前台窗口。
// 演示模式不消耗共用配额，按钮仅撤下遮罩。
const DEMO_RECT = (process.argv.find(a => a.startsWith('--demo-rect=')) || '').slice(12);
// `--demo-follow=notepad`：遮住指定进程的前台窗口并持续跟随，
// 用于测量跟随延迟（由自动化脚本拖动窗口，日志中记录跟随周期）。
const DEMO_FOLLOW = (process.argv.find(a => a.startsWith('--demo-follow=')) || '').slice(14);
// `--probe-owner[=进程名]`：owner 语义探针（见 app/probe-owner.mjs）。
// 创建一个与遮罩配置相同但不置顶的窗口，验证遮罩紧贴被拦窗口、
// 且被其他窗口压住时会退到其下方。
const PROBE_OWNER = process.argv.find(a => a === '--probe-owner' || a.startsWith('--probe-owner='));
const DEMO = process.argv.includes('--demo') || !!DEMO_RECT || !!DEMO_FOLLOW;
// `--ui=<url>`：主窗口加载的界面，默认为本地服务（SERVICE）。
// 外壳的判定、遮罩与托盘仍连接 SERVICE，仅主窗口指向另一实例（如
// `--ui=http://127.0.0.1:8081/`），用于在不接触真实数据的情况下调整空态界面。
// 遮罩、限额提醒等其他窗口不受影响，仍从 SERVICE 取数。
const UI_URL = (process.argv.find(a => a.startsWith('--ui=')) || '').slice(5) || (SERVICE + '/');
let demoRect = null;

// 日志时间戳（毫秒），用于测量跟随延迟
const ts = () => {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
};

let mask = null;        // 遮罩窗口（懒创建，之后复用）
let shownFor = null;    // 当前遮罩的目标键
let releasedOnce = '';  // 「本次放行」的目标；目标变化后作废，与网页端"地址变化即作废"一致
let busy = false;
let lastSent = '';      // 上一次发给页面的内容签名（拦截对象、已用出口）
// 上一次发给页面的内容本体：页面晚加载时签名无法恢复内容，加载完成后靠它补发。
let lastPayload = null;
let lastRect = '';      // 上一次发给页面的位置签名；位置未变时不重复发送
let lastStuckLogAt = 0; // 上一次记录「位置未变但窗口不可见」的时刻（日志节流）
let lastOrphanAt = 0;   // 上一次检查「状态无遮罩、窗口仍在屏幕上」的时刻（日志节流）
// 被拦窗口"句柄有效但已不在屏幕上"的起始时刻（0 = 可见）。
let maskInvisAt = 0;
let lastInvisLogAt = 0;
let maskBlockAt = 0;    // 遮罩生命周期块最近一次执行的时刻；外层哨兵据此判断停摆
let lastBlockStallAt = 0; // 上一次记录生命周期块停摆的时刻（日志节流）
// 主循环心跳统计（见 tick 开头）。
let lastTickAt = 0;     // 上一轮 tick 的起始时刻
let lastTickCost = 0;   // 上一轮 tick 的执行耗时
let lastTickBeatAt = 0; // 上一次输出主循环心跳的时刻（日志节流）
let tickSkipped = 0;    // 被 busy 跳过的轮数
let tickPath = '?';     // 本轮执行路径（各早退分支使用不同短标签）
let nextDelay = SLOW_MS;   // 下一次采样间隔（自适应）
// 快档连续执行轮数上限；超过后强制完整判定一次。
const FAST_MAX = 30;
let fastStreak = 0;
let lastMoveAt = 0;        // 最近一次检测到窗口移动的时刻
let maskHwnd = 0;          // 遮罩当前覆盖的窗口（0 = 未覆盖）
// 「关闭这个窗口」后的免打扰窗口：系统自身的确认对话框可能要求再次确认，
// 该期间不重新显示遮罩，避免对话框被压住。
let maskSuppressHwnd = 0;
let maskSuppressUntil = 0;
// 遮罩窗口显示的时刻，用于计算渲染耗时（判定 → 用户看见链路的最后一段）。
// 仅在显示时设置，收到页面回执后清零；位置变化时的 onRect 不计入。
// 撤罩时同样清零，避免下一次显示计算出错误的大值。
let maskShownAt = 0;
let maskApp = '';          // 被遮窗口的进程名（截图申诉时用于查询「禁止截图的程序」）
// 被遮窗口的窗口键（进程\0类名\0标题）。申诉采纳后用它确认改判对象与当前遮罩一致，
// 然后撤罩（见 appeal:close）；申诉面板会抢占前台，无法靠前台识别目标窗口。
let maskWinKey = '';
// 当前遮罩是否由 AI 结论驱动（规则与名单驱动的为 false）。
// 仅该值为 true 时执行"结论不成立即撤罩"；内置规则与用户名单没有结论过期的概念，
// 其遮罩去留由规则自身决定。
let maskByAI = false;
// ── 遮罩与目标窗口的绑定 ─────────────────────────────────────────────
//  maskOwnerFor：已尝试设置 owner 的目标窗口；记录后不再每轮重试（无论成功与否）。
//  maskCls：被遮窗口的类名。遮罩在前台切换时不撤，需每轮核对句柄是否仍指向原窗口：
//    窗口关闭后句柄可能被系统重新分配，rectOf() 仍会返回矩形，导致遮罩无法撤下。
//  maskTopmost：遮罩是否依靠全局置顶显示。无法设置 owner 的窗口（提权进程）只能退回置顶。
//    两种方式互斥：owner 生效时必须关闭置顶，否则置顶会压过 owner 关系，
//    其他窗口无法覆盖遮罩。
let maskOwnerFor = 0;
let maskCls = '';
// 被拦窗口的进程号与窗口自留指针（GWLP_USERDATA），用于识别句柄是否已被回收。
// 仅比较类名不足：微信内置浏览器每篇文章使用同一类名（Chrome_WidgetWin_0），
// 句柄被回收给新文章时类名不变，遮罩会跟随已被关闭的窗口。
let maskPid = 0;
let maskUd = 0;
let maskTopmost = false;
// 遮罩覆盖被拦窗口的方式，按优先级逐级回退（见 showMask）：
//   'owner'   设置 owner，由系统维持遮罩紧贴被拦窗口正上方
//   'zorder'  owner 设置失败时，每轮用 SetWindowPos 将遮罩插入被拦窗口正上方
//   'topmost' 插入也失败时（提权窗口），退回全局置顶；可覆盖目标，但会遮挡其他窗口
let maskMode = '';
// 遮罩在 z-order 中的锚点。通常为被拦窗口本身；被拦窗口是子窗口时
// （微信主窗口内的页面窗口）为其顶层根，见 showMask。
let maskAnchor = 0;
// ── 首次显示探针的补测状态（只读，见 probeMask）────────────────────────
// 遮罩显示后当轮可判断其是否位于最上层；判定为"不在"时每 1.5 秒补测一次，
// 直到恢复正常或达到 PROBE_MAX 行上限。
let probePending = false;
let probeCount = 0;
let lastProbeAt = 0;
const PROBE_MAX = 40;

/* ── 遮罩诊断流水 ─────────────────────────────────────────────────────
 * 写入磁盘而不只 console.log：用户通过启动.bat 启动时没有控制台，
 * console 输出不可见。凡用于定位问题的日志同时写入本文件。
 * 文件位于系统临时目录，不进入仓库；按天一个文件，保留 7 天。
 * 每次启动仅清理过期文件，不截断当天日志，以保留跨启动的现场。
 * 内容仅含元信息，不含屏幕上的文字。
 */
const DIAG_KEEP_DAYS = 7;
let diagFile = '', diagDay = '';
function diagPath() {
  const d = new Date();
  const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
            + '-' + String(d.getDate()).padStart(2, '0');
  if (day !== diagDay) {                  // 跨零点自动换文件
    diagDay = day;
    diagFile = path.join(app.getPath('temp'), 'focus-mask-diag-' + day + '.log');
  }
  return diagFile;
}
function diagLog(line) {
  console.log('  ' + line);
  try {
    fs.appendFileSync(diagPath(), new Date().toISOString().slice(11, 23) + '  ' + line + '\n');
  } catch { /* 写入失败不影响判定 */ }
}

/** 清理过期诊断日志（遮罩与取证两类，保留期均为 7 天）。 */
function sweepDiagLogs() {
  try {
    const dir = app.getPath('temp');
    const cut = Date.now() - DIAG_KEEP_DAYS * 86400000;
    for (const f of fs.readdirSync(dir)) {
      if (!/^focus-(mask|grab)-diag(-[\d-]+)?\.log$/.test(f)) continue;
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } catch { /* 删除失败时忽略 */ }
    }
  } catch { /* 目录不可读时忽略 */ }
}

// ── 遮罩上的申诉面板 ─────────────────────────────────────────────────
// 面板需要输入文字，要求遮罩窗口可聚焦；而遮罩平时为 focusable: false，
// 以保证不抢焦点（抢焦点会使识别循环读到遮罩自身作为前台）。
// 两者不能同时成立，因此按需切换：面板打开时 setFocusable(true)，主循环整轮让开；
// 关闭时恢复。见 tick 开头与 appeal:open / appeal:close。
let appealOpen = false;
// 最近一次被采纳的申诉对应的窗口键，用于面板关闭时撤罩。
// 采纳后前台通常为遮罩或其他窗口，tick 中"被拦窗口结论不成立"的判据不会执行。
// 申诉被驳回时清空。
let appealAcceptedFor = '';
let capBusy = false;       // 申诉截图倒计时进行中
let capCtl = null;         // 本轮倒计时控制位：{ cancel, snap }，由页面按钮设置
// 本次拦截中已完成截图的窗口键。
// 截图时遮罩需暂时隐藏，被拦窗口完整露出；不限制次数会成为反复查看分心内容的途径。
// 按窗口键记录，切换目标时重置；取消同样计为已使用，防止反复点按刷新画面。
let capUsedFor = '';
const CAP_SECONDS = AC.CAP_SECONDS;          // 「截取被拦窗口的画面」倒计时时长（与网页端共用同一值）

/** 遮罩窗口自身的 HWND，用于识别前台是否为遮罩（见 tick）。 */
function selfHwnd() {
  try {
    if (!mask || mask.isDestroyed()) return 0;
    const b = mask.getNativeWindowHandle();
    return b.length >= 8 ? Number(b.readBigUInt64LE(0)) : b.readUInt32LE(0);
  } catch {
    return 0;
  }
}

// ── 本地服务：共用配额 ────────────────────────────────────────────────
async function getState(target) {
  try {
    // 该请求在主循环中 await，必须设置超时：服务阻塞（如执行抽样）时整轮 tick 会停在此处，
    // 导致遮罩延迟显示。查询失败按"配额查询异常"处理，不阻塞遮罩。
    const r = await fetch(SERVICE + '/api/pass?target=' + encodeURIComponent(target),
      { signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;                      // 服务未运行或超时
  }
}

/**
 * 「有程序的类别等你确认」每天在控制台提示一次，不弹窗。
 * 限额提醒统一由主界面「今日额度提醒」承担，不使用系统弹窗。
 * 每分钟查询一次 /api/window-status，仅输出待确认日志。
 */
const pendingNoticed = new Map();       // 日期 → true
function localDay() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

async function checkPendingNotice() {
  let ws = null;
  try {
    const r = await fetch(SERVICE + '/api/window-status', { signal: AbortSignal.timeout(4000) });
    ws = r.ok ? await r.json() : null;
  } catch { /* 服务未运行 */ }
  const pend = Number(ws && ws.coarsePending) || 0;
  const day = localDay();
  if (pend > 0 && !pendingNoticed.has(day)) {
    pendingNoticed.set(day, true);
    console.log('  ⚠ 有 ' + pend + ' 个程序的类别等你确认（「日志与记录 › 缓存管理 › 应用级缓存」）');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 限额提醒窗口
 *
 * 使用独立的无边框置顶窗口加载 /limit-alert，不依赖主界面是否打开；
 * 外壳运行期间即可弹出。不使用系统弹窗。
 *
 * 记档规则：
 *   · 同一项同一档（80% / 100%）每天只弹一次；
 *   · 某项回落到 80% 以下时撤销当天记档，之后再次触达仍会弹出；
 *   · 两档同时满足时只记 100%（服务端 /api/limit-alerts 按此计算 level）。
 * 记档保存在内存中：外壳重启后当天可能再次弹出。
 * 窗口已打开时新触发的项暂不记档：关闭后下一轮轮询会连同新项一起弹出。
 * ══════════════════════════════════════════════════════════════════════ */
const LIMIT_ALERT_POLL_MS = 15000;
let limitAlertWin = null;
const limitWarned = new Map();          // '日期|id|档' → true

function closeLimitAlertWin() {
  if (limitAlertWin && !limitAlertWin.isDestroyed()) limitAlertWin.close();
}

function openLimitAlertWin() {
  if (limitAlertWin && !limitAlertWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const width = 480, height = 620;
  limitAlertWin = new BrowserWindow({
    width, height,
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: Math.round(wa.y + (wa.height - height) / 2),
    frame: false,                      // 无边框：无系统标题栏，关闭与拖动由页面绘制
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: false,                // 保留任务栏按钮，最小化后可恢复
    show: false,                       // 页面就绪后再显示，避免白屏
    title: '今日额度提醒',
    icon: path.join(import.meta.dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'limit-alert-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  limitAlertWin.setAlwaysOnTop(true, 'floating');
  limitAlertWin.once('ready-to-show', () => {
    if (!limitAlertWin || limitAlertWin.isDestroyed()) return;
    limitAlertWin.show();
    limitAlertWin.focus();
  });
  limitAlertWin.on('closed', () => { limitAlertWin = null; });
  limitAlertWin.loadURL(SERVICE + '/limit-alert');
}

/** 唤起主窗口并跳转到「AI 调用限额配置」。 */
function openUsageLimitsInMain() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const jump = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    mainWin.webContents.executeJavaScript(
      "try{VU_LIMIT_MODE=true;VU_PRICING_MODE=false;VU_LIM=null;v2Go('usage');}catch(e){}"
    ).catch(() => { /* 页面未就绪时忽略；用户可通过侧栏进入该页 */ });
  };
  if (mainWin.webContents.isLoading()) mainWin.webContents.once('did-finish-load', jump);
  else jump();
}

/**
 * 每 15 秒同步一次限额状态：出现新触达项时打开提醒窗口，条件解除时关闭。
 * 无法取得数据时保持现状，不关闭已打开的窗口。
 */
async function syncLimitAlert() {
  let d = null;
  try {
    const r = await fetch(SERVICE + '/api/limit-alerts', { signal: AbortSignal.timeout(4000) });
    d = r.ok ? await r.json() : null;
  } catch { /* 服务不在：保持现状 */ }
  if (!d || !Array.isArray(d.items)) return;
  const day = localDay();
  for (const it of d.items) {          // 已回到 80% 以下的项：撤销当天记档
    if (it.level > 0) continue;
    limitWarned.delete(day + '|' + it.id + '|80');
    limitWarned.delete(day + '|' + it.id + '|100');
  }
  const bad = d.items.filter(x => x.level > 0);
  if (!bad.length) { closeLimitAlertWin(); return; }
  if (limitAlertWin && !limitAlertWin.isDestroyed()) return;   // 已开着：新项留到关掉后再弹
  const fresh = bad.filter(it => !limitWarned.has(day + '|' + it.id + '|' + it.level));
  if (!fresh.length) return;
  for (const it of fresh) limitWarned.set(day + '|' + it.id + '|' + it.level, true);
  openLimitAlertWin();
}

/**
 * 目标窗口的冷静剩余秒数，供遮罩卡片倒计时使用。
 *
 * 数值必须取自采样侧的计时（本地服务中的 3 分钟冷却），不能由遮罩自行计数：
 * 遮罩重新显示时自行计数会从初始值重新开始，与服务端的持续计时产生偏差。
 * 一次请求返回全部会话的冷静剩余，同一目标在 TTL 内不重复查询。
 */
const COOL_TTL_MS = 3000;
let coolCache = { at: 0, map: new Map() };
async function coolLeftOf(key) {
  const now = Date.now();
  if (now - coolCache.at > COOL_TTL_MS) {
    const m = new Map();
    try {
      const r = await fetch(SERVICE + '/api/sampling', { signal: AbortSignal.timeout(2000) });
      const j = r.ok ? await r.json() : null;
      for (const x of (j && j.sessions) || []) if (x.key) m.set(x.key, x.coolingS || 0);
    } catch { /* 获取失败按 0 处理，卡片不显示倒计时 */ }
    coolCache = { at: now, map: m };
  }
  return coolCache.map.get(key) || 0;
}

// 配额查询走 HTTP。快档采样为 33 毫秒一轮，逐轮请求会造成每秒约三十次请求，
// 因此同一目标的结果缓存数秒，目标变化时立即重新查询。
// 执行放行后必须清除缓存（见 pass:use），否则旧状态会导致遮罩重新显示。
const ST_TTL_MS = 5000;
// 临时放行按进程键查询，旧数据仍保存在窗口键上；两种键都需要缓存，
// 否则每轮会在两种键之间反复未命中。
const stCache = new Map();          // target -> { at, val }

async function getStateCached(target) {
  const now = Date.now();
  const hit = stCache.get(target);
  if (hit && now - hit.at < ST_TTL_MS) return hit.val;
  const val = await getState(target);
  stCache.set(target, { at: now, val });
  if (stCache.size > 8) stCache.clear();
  return val;
}

async function usePass(kind, target) {
  try {
    const r = await fetch(SERVICE + '/api/pass', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, target }),
    });
    return await r.json();
  } catch (e) {
    return { error: '连不上本地服务（' + SERVICE + '）：' + (e && e.message) };
  }
}

// ── 遮罩窗口 ────────────────────────────────────────────────────────
//
//  摆法只有一种：窗口大小等于被拦窗口，通过 setBounds 跟随其位置。
//  不支持"窗口铺满整屏、位置固定、遮罩区域由页面 CSS 绘制"的方案：
//  该方案依赖透明窗口的鼠标穿透，穿透失效时整屏无法点击；且置顶透明窗口
//  无法通过抓屏验证视觉效果。代价是移动时需反复 setBounds，
//  由自适应采样提高频率（拖动时 33 毫秒一次）。
//
//  遮罩不抢焦点（focusable: false + showInactive）：否则前台窗口变为遮罩自身，
//  识别循环无法读取真正的前台窗口。
function ensureMask() {
  if (mask && !mask.isDestroyed()) return mask;
  const opts = {
    show: false,
    frame: false,
    // 标题用于服务识别自身窗口；遮罩无边框、不进任务栏，标题不显示。
    title: 'Foxus',
    // 不使用透明窗口：该环境下透明窗口无法完成合成，系统视为可见但实际不绘制、
    // 不接收鼠标事件。遮罩底色本身接近不透明，取消透明对视觉效果影响可忽略，
    // 换取可靠的绘制与覆盖。
    // 默认不置顶：通过 owner 关系（见 showMask 的 setOwner）让 Windows 维持遮罩紧贴
    // 被拦窗口正上方，被拦窗口最小化时遮罩自动隐藏，被其他窗口压住时遮罩自动退到其下方。
    // 置顶会压过 owner 关系，两者不能同时生效：owner 设置成功时不置顶，
    // 设置失败（提权进程）时才退回置顶。
    // 两种方式分别由 dev/probe-owner.ps1（Win32 层）与 app/probe-owner.mjs
    // （真实遮罩窗口）验证。
    transparent: false,
    backgroundColor: '#0B1017',       // 与 mask.html 的 --bg 一致，避免加载完成前闪白
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    focusable: false,
    fullscreenable: false,
    alwaysOnTop: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  mask = new BrowserWindow(opts);
  // 遮罩窗口的创建与重建必须写入诊断日志：仅 console.log 在无控制台启动时不可见，
  // hwnd 变化时无法区分系统销毁、渲染进程崩溃与程序重启。
  diagLog('遮罩窗口  新建 hwnd=' + selfHwnd());
  // 此处不调用 setAlwaysOnTop：遮罩通过 owner 关系位于被拦窗口上方，
  // 仅在 owner 设置失败时临时置顶，见 setMaskTopmost。
  mask.loadFile(path.join(import.meta.dirname, 'mask.html'));
  // 窗口延迟创建：首次显示时页面可能尚未加载完成，此时发送的状态会丢失。
  // 加载完成后清除签名，并在存在上一份状态时立即补发一次 ——
  // 仅依赖"下一轮重新推送"不够：若结论未变、不再触发 showMask，卡片会停留在空壳状态。
  mask.webContents.once('did-finish-load', () => {
    lastSent = ''; lastRect = '';
    if (lastPayload) {
      try {
        mask.webContents.send('mask:state', lastPayload);
        lastSent = JSON.stringify(lastPayload);
      } catch { /* 窗口已销毁，下一轮重建 */ }
    }
  });
  // 渲染进程崩溃后窗口不会自行关闭：'closed' 不触发，isDestroyed() 仍为 false，
  // 后续每轮都会向失效的 webContents 发送消息，遮罩不再出现。因此主动销毁窗口，
  // 由下一轮 ensureMask() 重新创建。
  mask.webContents.on('render-process-gone', (_e, d) => {
    console.log('  ⚠ 遮罩的渲染进程没了（' + ((d && d.reason) || '?') + '，退出码 '
      + ((d && d.exitCode) ?? '?') + '）—— 销毁，下一轮重建');
    diagLog('遮罩窗口  渲染进程没了（' + ((d && d.reason) || '?') + '，退出码 '
      + ((d && d.exitCode) ?? '?') + '）—— 销毁，下一轮重建');
    try { mask.destroy(); } catch { /* 已销毁 */ }
    mask = null;
    hideMask('渲染进程没了，销毁重建');      // 复用现成的清理：shownFor / lastSent / lastRect / maskHwnd
    lastArea = 0;    // 归零，避免重建后首次摆位被判定为尺寸剧变
  });
  mask.on('closed', () => {
    diagLog('遮罩窗口  收到 closed 事件，窗口被关掉了');
    mask = null;
    // 预热重建：遮罩的 owner 是被拦窗口，被拦窗口结束时会连带销毁遮罩；
    // 下次拦截需重新创建并加载页面，约增加 0.9 秒延迟。
    // 因此在后台预先创建隐藏窗口，拦截时只执行摆位与状态推送。退出过程中不创建。
    setTimeout(() => {
      if (!mask && !quitting) { try { ensureMask(); } catch { /* 创建失败时退回懒创建 */ } }
    }, 800).unref();
  });
  return mask;
}

/**
 * 设置遮罩是否使用全局置顶。
 *
 * 置顶与 owner 关系互斥：置顶会覆盖 owner 关系，使其他窗口无法盖住遮罩，
 * "跟随被拦窗口、被压住时让位"随之失效。规则：
 *   owner 设置成功 → 关闭置顶；
 *   owner 设置失败（提权窗口）→ 开启置顶，保证至少能覆盖目标。
 * 仅在状态变化时调用：该调用跨进程，不应每 400 毫秒执行一次。
 */
function setMaskTopmost(on) {
  if (!mask || mask.isDestroyed()) return;
  if (on === maskTopmost) return;
  try {
    if (on) mask.setAlwaysOnTop(true, 'screen-saver');
    else mask.setAlwaysOnTop(false);
    maskTopmost = on;
    // 日志文案保持中性，只说明置顶状态变化；具体原因由调用方记录。
    diagLog('遮罩      置顶=' + on
      + (on ? '（退回全局置顶 —— 别的窗口会被遮罩盖住）'
            : '（不置顶了 —— 别的窗口压上来时遮罩会让位）'));
  } catch { /* 窗口已销毁 */ }
}

/**
 * 遮罩存在期间，前台窗口变化时记录一行 z-order 实况（每次切换只记一次）。
 *
 * 截图只能说明"遮罩盖住了前台窗口"，无法区分两种情况：
 * 前台窗口位于被拦窗口上方时遮罩仍覆盖它，说明 owner 未生效；
 * 前台窗口位于被拦窗口下方时，遮罩覆盖该区域是正确的。
 * 本函数沿 z-order 逐级向上检查（遮罩 → … → 前台），直接给出前后关系。
 */
let diagFg = -1;
function diagMaskStack() {
  if (!maskHwnd) return;
  const fg = foregroundHwnd();
  if (!fg || fg === diagFg) return;
  diagFg = fg;
  const self = selfHwnd();
  const above = windowAbove(maskHwnd);
  let h = maskHwnd, steps = 0, fgAbove = false;
  while (h && steps < 20) {
    const up = windowAbove(h);
    if (!up) break;
    h = up; steps++;
    if (up === fg) { fgAbove = true; break; }
  }
  diagLog('遮罩诊断  被拦=' + maskHwnd + '　遮罩=' + self + '（走的是 ' + maskMode
    + '　置顶=' + maskTopmost + '）'
    + '　A上面那个=' + above + '　前台=' + fg
    + '　前台在被拦窗口上面吗=' + (fgAbove ? '是' : '否（那 B 本来就被 A 挡着，遮罩盖住那块是对的）'));
}

/**
 * 采样遮罩的层级与系统可见状态，只读取、不修改行为。
 *
 * owner 路径不会检查"该坐标上的最上层窗口"，遮罩可见性问题在日志中缺少可证伪的测量。
 * 返回一组相互独立的事实，需结合判断：
 *   · topAt(遮罩中心) ≠ 遮罩  → 有其他窗口覆盖在其上方（层级）
 *   · cloaked ≠ 0            → DWM 未合成该窗口（合成）；此项命中时 topAt 仍可能返回遮罩
 *   · OS可见=false           → 窗口未显示（位置或时序）
 * topWindowAt 命中遮罩不能证明用户可见：被 cloak 的窗口同样会被命中。
 *
 * @param {string} tag    「owner后」或「补测」
 * @param {?object} expect 期望的遮罩矩形（DIP）；为空时不记录该项
 * @returns {boolean} 遮罩当前确实位于被拦窗口上方（补测可停止）
 */
function probeMask(tag, expect) {
  const self = selfHwnd();
  if (!self) { diagLog('遮罩探针[' + tag + '] 遮罩窗口不存在'); return true; }
  const mr = rectOf(self);                        // 遮罩实际矩形（物理像素）
  const ar = maskHwnd ? rectOf(maskHwnd) : null;  // 被拦窗口（可能已关闭）
  // 中心点必须为物理像素（topWindowAt 的入参要求，见 mask-win.mjs）。
  const mc = mr ? { x: mr.x + mr.w / 2, y: mr.y + mr.h / 2 } : null;
  const ac = ar ? { x: ar.client_x + ar.client_w / 2, y: ar.client_y + ar.client_h / 2 } : null;
  const atMask = mc ? topWindowAt(mc.x, mc.y) : 0;
  const atA = ac ? topWindowAt(ac.x, ac.y) : 0;
  // 同时输出物理像素矩形与换算后的 DIP 矩形：前者与 topWindowAt 单位一致，
  // 后者用于与期望值比较；只输出其一会误判为位置错误。
  const d = v => Math.round(v / CALIB);
  diagLog('遮罩探针[' + tag + '] 遮罩=' + self + '　被拦=' + (maskHwnd || '?')
    + '　Electron可见=' + (mask && !mask.isDestroyed() ? mask.isVisible() : '?')
    + '　OS可见=' + isVisible(self)
    + '　cloaked=' + isCloaked(self)
    + '　owner=' + getOwner(self)
    + '　遮罩矩形(物理)=' + (mr ? mr.x + ',' + mr.y + ' ' + mr.w + 'x' + mr.h : '?')
    + '　遮罩矩形(DIP)=' + (mr ? d(mr.x) + ',' + d(mr.y) + ' ' + d(mr.w) + 'x' + d(mr.h) : '?')
    + (expect ? '　期望(DIP)=' + expect.x + ',' + expect.y + ' '
        + expect.width + 'x' + expect.height : '')
    + '　topAt(遮罩中心)=' + atMask + (atMask === self ? '(=遮罩)' : '(≠遮罩)')
    + '　topAt(被拦中心)=' + atA + (atA === maskHwnd ? '(=被拦)' : '')
    // 覆盖窗口同时记录类名，避免只凭 hwnd 需要回查日志。
    + '　压在遮罩中心的是=' + (atMask && atMask !== self ? atMask + '(' + windowClass(atMask) + ')' : '无')
    // 记录被拦窗口是否为子窗口：rootOf() 上溯到顶层，与本窗口不同即为子窗口。
    // 子窗口与顶层窗口不在同一 z-order 层级，SetWindowPos 无法将顶层遮罩插入子窗口上方；
    // WindowFromPoint 配合 rootOf 会把子窗口映射到宿主顶层窗口，可能表现为被宿主覆盖。
    + '　被拦是子窗口=' + (maskHwnd ? (rootOf(maskHwnd) !== maskHwnd) : '?')
    + '(顶层=' + (maskHwnd ? rootOf(maskHwnd) : '?') + ')'
    + '　遮罩上面=' + windowAbove(self)
    + '　被拦上面=' + (maskHwnd ? windowAbove(maskHwnd) : '?')
    + '　被拦OS可见=' + (maskHwnd ? isVisible(maskHwnd) : '?')
    + '　模式=' + (maskMode || '?'));
  // 判据使用被拦窗口的中心点：以遮罩自身中心点判断"最上层是否为遮罩"会形成循环论证，
  // 遮罩整体位于被拦窗口下方时仍返回正常，无法触发补测。
  // 无被拦窗口（演示模式或已撤罩）时退回遮罩中心点。
  // 被拦窗口为子窗口时，topWindowAt 会上溯到顶层根；遮罩作为顶层窗口覆盖该点时仍为最上层，
  // 判据成立。
  return ac ? (atA === self) : (atMask === self);
}

/**
 * 撤下遮罩。`why` 为调用来源，必传。
 *
 * 撤罩记录写入诊断日志：无控制台启动时 console 输出不可见，撤罩是否被调用、
 * hide() 是否生效都需可从日志确认。
 * 落盘时在 hide() 之后重新读取系统侧可见性，用于判断 hide() 是否生效；
 * Electron 与系统两侧状态不一致属于另一类问题。
 */
function hideMask(why = '?') {
  const self = selfHwnd();
  const osBefore = self ? isVisible(self) : false;
  const had = !!maskHwnd;      // 本次调用前是否确实存在遮罩（决定是否写日志）
  const alive = !!mask && !mask.isDestroyed();
  let called = false;
  if (alive) {
    mask.webContents.send('mask:hide');            // 页面收起遮罩
    // 申诉面板可能处于打开状态，此时窗口可聚焦；此处不恢复不可聚焦，
    // 下一次显示会继承该状态，导致识别循环读到遮罩自身。
    try {
      mask.setFocusable(false);
    } catch { /* 窗口已销毁 */ }
    // 解除系统层面的 owner 关系。
    // 下方只清空 maskOwnerFor 记账变量，不改变系统状态。owner 锚点为被拦窗口的顶层根；
    // owner 被激活时系统会一并显示其名下的 owned window，即使遮罩刚被 hide。
    // 若不解除，遮罩会以空壳形式重新出现：页面已收起遮罩，窗口仍留在屏幕上。
    // 必须在 mask.hide() 之前解除，否则该瞬间 owner 可能再次显示遮罩。
    if (self) setOwner(self, 0);
    if (mask.isVisible()) {
      console.log('  ' + ts() + '  撤下遮罩');
      mask.hide();
      called = true;                  // 实际调用了 hide()；false 表示 Electron 认为窗口已隐藏
    }
  }
  // 仅在两种情况下写日志：本次调用前确实存在遮罩，或系统仍认为窗口可见
  // （见 tick 中的镜像自检）。演示跟随模式每轮都可能调用，无条件写会淹没日志。
  if (had || osBefore) {
    diagLog('撤罩      ' + why + '　被拦=' + (maskHwnd || '-') + '　遮罩=' + (self || '-')
      + '　窗口=' + (mask ? (mask.isDestroyed() ? '已销毁' : '在') : '无')
      + '　Electron可见=' + (alive ? mask.isVisible() : '-')
      + '　调hide=' + called + '　OS可见 ' + osBefore + ' → ' + (self ? isVisible(self) : '-'));
  }
  shownFor = null;
  lastSent = '';
  lastRect = '';
  maskHwnd = 0;
  maskApp = '';
  maskWinKey = '';
  maskByAI = false;
  appealAcceptedFor = '';
  capUsedFor = '';          // 遮罩撤下，下一次拦截重新获得截图机会
  // 复位 owner 记账：系统 owner 关系已在上方解除，下一次 showMask 按新目标重设。
  // 同时复位置顶状态，避免前一个目标（无法设置 owner）的置顶残留，
  // 压过新目标的 owner 关系。
  maskOwnerFor = 0;
  maskAnchor = 0;
  maskCls = '';
  maskPid = 0;
  maskUd = 0;
  maskMode = '';
  setMaskTopmost(false);
  diagFg = -1;          // 下一次显示遮罩时重新记录 z-order 诊断
  probePending = false; // 停止探针补测，下一次显示重新判定
  maskInvisAt = 0;      // 清除"被拦窗口不在屏幕上"的计时
  // 清除渲染耗时起点：显示后未收到页面回执即撤罩时，保留该值会导致下一次计算错误。
  maskShownAt = 0;
  // 撤罩后申诉面板与倒计时失效，状态一并清除；
  // 否则 appealOpen 残留会使下一轮 tick 整轮跳过，遮罩无法重新显示。
  appealOpen = false;
  capBusy = false;
  capCtl = null;
}

/**
 * 将采集到的窗口矩形换算为遮罩窗口内坐标（CSS 像素 = DIP）。
 *
 * 必须换算：DPI 感知是进程级设置。
 *   采集器运行在非 DPI 感知的普通 Node 进程中，系统返回逻辑坐标；
 *   同一窗口在本进程（Electron，DPI 感知）中读取为物理像素。
 *   遮罩窗口与 CSS 使用 DIP，不换算会导致位置与尺寸错误。
 *
 * 换算系数由两个宽度标定，不依赖进程的 DPI 感知模式：
 * 采集结果中的 scr_w 为采样进程看到的屏幕宽度，Electron 的 display.size.width 为 DIP 宽度，
 * 两者之商即缩放系数（如 1920 / 1397 ≈ 1.374）。显示器或缩放变化后无需修改代码。
 * rec.scale 不可用：它来自 GetDpiForWindow，与本机实际缩放不一致。
 */
let CALIB = 1;                       // 物理像素到 DIP 的除数
function calibrate(rec) {
  const disp = screen.getPrimaryDisplay();
  const dipW = disp && disp.size ? disp.size.width : 0;
  const raw = (dipW > 0 && rec && rec.scr_w > 0) ? rec.scr_w / dipW : 0;
  // 超出 1.0~3.0 的标定值视为无效
  if (raw > 0.9 && raw < 3.01) CALIB = Math.round(raw * 1000) / 1000;
  return { raw, dipW, physW: rec ? rec.scr_w : 0, calib: CALIB };
}

// 遮罩覆盖范围使用客户区（窗口实际显示内容的区域），不使用外框。
//
// 外框包含标题栏与边框，覆盖外框需先计算标题栏高度，而该值不稳定：
// 标准窗口需读取 frame_top，自绘窗口读取为 0，最大化窗口的上边缘可能在屏幕外，
// 读到的值（如 7）属于隐形缩放边框而非标题栏。客户区由系统直接提供，
// 标准窗口与最大化窗口均可直接使用。
//
// 仅无边框自绘窗口（微信、企业微信等）需要留出顶部间距：
// 其客户区覆盖整个窗口，控制条绘制在客户区内部，不留间距会遮挡控制条。
// 判据：读取的 frame_top 低于门槛即视为自绘。
const SELF_DRAWN_TOP = 60;
const FRAME_MIN      = 20;      // frame_top 达到该值才视为存在标题栏

function toRect(rec) {
  // 部分窗口 GetClientRect 返回 0（刚创建或特殊窗口），此时退回外框并按自绘处理：
  // 预留间距优先于覆盖精度，不能遮挡用户关闭窗口的控件。
  const hasClient = rec.client_w > 0 && rec.client_h > 0;
  const x = hasClient ? rec.client_x : rec.x;
  const y = hasClient ? rec.client_y : rec.y;
  const w = hasClient ? rec.client_w : rec.w;
  const h = hasClient ? rec.client_h : rec.h;

  const frame = Math.round((rec.frame_top || 0) / CALIB);
  const top = (!hasClient || frame < FRAME_MIN) ? SELF_DRAWN_TOP : 0;

  // 顶部间距不设上限：按窗口高度比例压缩会使间距小于控制条高度，
  // 窗口变矮后关闭与最小化按钮会被遮挡，且在该高度下持续存在。
  // 窗口高度不足以容纳间距时不显示遮罩（见 applyRect），优先保证窗口可关闭。
  return {
    x: Math.round(x / CALIB),
    y: Math.round(y / CALIB) + top,
    width: Math.round(w / CALIB),
    height: Math.round(h / CALIB) - top,
  };
}

let lastArea = 0;          // 上一轮遮罩面积，用于识别尺寸剧变
let lastLogAt = 0;         // 上一次输出位置日志的时刻（节流，见 applyRect）
let lastOffLogAt = 0;      // 上一次记录"位置整体在屏幕外"的时刻（节流）

/**
 * 判断矩形与任一显示器可见区域是否相交。
 *
 * r 来自 toRect()，显示器边界来自 screen.getAllDisplays()，二者均为 DIP，
 * 不需要再除以 CALIB（CALIB 仅用于采集侧的物理像素）。
 * 无法读取显示器信息时按"在屏幕内"处理，避免因单次读取失败导致遮罩停止跟随。
 */
function onAnyScreen(r) {
  try {
    for (const d of screen.getAllDisplays()) {
      const b = d.bounds;
      if (r.x + r.width > b.x && r.x < b.x + b.width
        && r.y + r.height > b.y && r.y < b.y + b.height) return true;
    }
    return false;
  } catch { return true; }
}

/** 将遮罩移动到目标位置。返回计算出的矩形；无有效区域时返回 null。 */
function applyRect(rec) {
  const win = ensureMask();
  const r = toRect(rec);
  // 窗口高度不足以容纳顶部间距时撤下遮罩，不显示成一条线
  if (r.width <= 0 || r.height <= 0) { hideMask('窗口太矮，没地方可盖'); return null; }
  const rsig = r.x + ',' + r.y + ',' + r.width + ',' + r.height;
  // 计算出的矩形整体位于屏幕外时不移动窗口，保持当前位置。
  // 微信在内置页面间切换时会把内容窗口移到屏幕外，遮罩矩形随目标计算，
  // 会一并移出屏幕：用户不可见，程序仍认为已覆盖。
  // 此时不撤罩，保持上一次的屏幕内位置；窗口移回后位置变化会重新摆位。
  // 该判断必须位于下方"位置未变不动作"的早退之前，否则遮罩会停在屏幕外矩形上，
  // 每轮早退，既不再移动也无法撤下。
  if (!onAnyScreen(r)) {
    if (Date.now() - lastOffLogAt > 1000) {
      lastOffLogAt = Date.now();
      diagLog('遮罩      算出来的位置整块在屏幕外（' + rsig + '）—— 这一轮不摆，停在原地');
    }
    return r;
  }
  if (rsig === lastRect) {
    // 该早退每 400 毫秒命中一次，正常情况下不写日志。但"位置未变"与"窗口应显示却未显示"
    // 是两种状态：该路径不发送 mask:rect，而页面显示遮罩仅由 mask:rect 触发
    // （见 mask.html 的 onRect）。一旦处于"位置未变且窗口不可见"，遮罩不会显示且无日志。
    // 仅在窗口不可见时记录，节流 3 秒。
    if (!win.isVisible() && Date.now() - lastStuckLogAt > 3000) {
      lastStuckLogAt = Date.now();
      diagLog('⚠ 位置没变，但遮罩窗口不可见 —— 该显示却没显示（这一轮不会重发 mask:rect）'
        + '　矩形=' + rsig + '　被拦=' + maskHwnd + '　模式=' + maskMode);
    }
    return r;
  }

  // 尺寸剧变（最大化、还原、全屏）时不立即跟随：该状态会触发整屏重排与重合成，
  // 立即跟随会表现为闪烁。本轮保持原位置，待尺寸稳定后一次性摆位。
  const area = r.width * r.height;
  const prev = lastArea;
  const jumped = prev > 0 && (area > prev * 1.25 || area < prev / 1.25);
  lastArea = area;
  if (jumped) {
    lastMoveAt = Date.now();   // 维持快采样，以便尽快跟上稳定后的位置
    // 写入诊断日志：无控制台启动时 console 输出不可见。
    diagLog('尺寸剧变，这一轮不摆：' + prev + ' → ' + area);
    return r;                  // ← 这一轮不摆（lastRect 也不更新，下一轮会重新判）
  }

  // 摆位前必须先发送坐标：页面显示遮罩仅由 mask:rect 触发。
  // 只发送内容（mask:state）而缺少坐标时，页面会按 CSS 默认值（inset:0）绘制，
  // 显示为卡死状态并覆盖窗口按钮。坐标为窗口内坐标，窗口尺寸等于被拦窗口，恒为整块。
  // 发送前无条件记录一行：该消息是页面显示遮罩的唯一触发点，
  // 位于上方两个早退之后，问题定位需要确认是否发送。
  diagLog('发坐标  页面该画布了 ' + r.width + 'x' + r.height + '　窗口可见=' + win.isVisible());
  win.webContents.send('mask:rect', { x: 0, y: 0, width: r.width, height: r.height });
  win.setBounds(r);
  lastRect = rsig;
  lastMoveAt = Date.now();          // 记下"刚动过"，主循环据此临时提高采样频率
  // 日志节流：Windows 控制台写入较慢，拖动时逐轮输出会使单轮耗时升至 100~300 毫秒。
  // 位置日志最快 300 毫秒一行；尺寸剧变、撤罩等关键事件不受此限制。
  if (Date.now() - lastLogAt > 300) {
    console.log('  ' + ts() + '  摆遮罩 ' + r.x + ',' + r.y + ' ' + r.width + 'x' + r.height
      + '  （max=' + !!rec.max + ' frame=' + Math.round((rec.frame_top || 0) / CALIB) + '）');
    lastLogAt = Date.now();
  }
  return r;
}

function showMask(rec, rule, target, st, aiHit = null) {
  const win = ensureMask();
  const r = applyRect(rec);
  if (!r) return;                     // 高度不足以容纳顶部间距，applyRect 已撤罩
  maskHwnd = rec.hwnd || 0;           // 记录被遮窗口，供下一轮快速跟随使用
  maskApp = rec.app || '';
  // 记录窗口键：申诉采纳后用于确认改判对象与当前遮罩一致（见 appeal:close）。
  // 目标变化时清除上一次的采纳标记，避免归于错误的对象。
  const wk = windowKey(rec.app, rec.cls, rec.title);
  if (wk !== maskWinKey) { appealAcceptedFor = ''; capUsedFor = ''; }
  maskWinKey = wk;
  maskByAI = aiHit != null;

  // 必须先显示窗口，再调整 z-order：隐藏窗口不在 z-order 中，
  // 对其调用 SetWindowPos 会失败，点探测也无法命中。
  // 若将设置 owner、插入上方与自检放在 showInactive 之前，owner 回退路径会始终失败。
  // 每次显示仅在 owner 设置完成后执行一次探针。
  const wasHidden = !win.isVisible();
  if (wasHidden) {
    win.showInactive();               // showInactive = 显示但不抢焦点
    maskShownAt = Date.now();         // 渲染耗时的起点（见 maskShownAt 那段）
    shownFor = target;
    console.log('  遮罩：' + rule.label + '　' + target
      + '　采集 ' + rec.w + 'x' + rec.h + ' @' + rec.x + ',' + rec.y + '（scale ' + (rec.scale || 1) + '）'
      + ' → 窗口 ' + r.width + 'x' + r.height + ' @' + r.x + ',' + r.y);
  }

  // ── 将遮罩绑定到被拦窗口 ────────────────────────────────────────────
  // 仅在目标变化时设置一次：showMask 每 400 毫秒调用，逐轮调用 Win32 接口没有意义。
  // 判据是回读的 owner 等于目标，而不是调用未报错：
  // SetWindowLongPtr 失败与原先没有 owner 均返回 0（见 mask-win.mjs 的 setOwner）。
  if (maskHwnd && maskHwnd !== maskOwnerFor) {
    const self = selfHwnd();
    // 绑定对象是被拦窗口的顶层根，不是窗口本身：
    // 微信主窗口内的页面（小程序、小游戏、搜一搜、视频号等）运行在子窗口中，
    // 子窗口与顶层窗口不在同一 z-order 层级，SetWindowPos 将顶层遮罩插入子窗口上方
    // 会返回成功但实际不生效。以顶层根为锚点可以正确覆盖。
    // 被拦窗口本身为顶层窗口时，rootOf 返回其自身，行为不变。
    const anchor = rootOf(maskHwnd) || maskHwnd;
    maskAnchor = anchor;
    const so = self ? setOwner(self, anchor) : { ok: false, now: 0, err: -1 };
    maskOwnerFor = maskHwnd;              // 无论成功与否都不重试，逐轮重试无效果
    maskCls = windowClass(maskHwnd);      // 记录类名，供下一轮核对句柄
    // 类名不足以识别：微信内置浏览器每篇文章类名相同。同时记录进程号与窗口自留指针。
    maskPid = windowPid(maskHwnd);
    maskUd = windowUserData(maskHwnd);

    // ── 按优先级回退（见 maskMode 的说明）─────────────────────────────
    let mode = 'owner';
    let why = 'owner 设上了';
    if (!so.ok) {
      // 次选：不置顶，每轮用 SetWindowPos 将遮罩插入被拦窗口正上方。
      // 插入后立即验证：查询被拦窗口客户区中心点的最上层窗口，为遮罩才算成功。
      // 插入失败（跨权限拒绝）时退回置顶；遮罩不能落在被拦窗口下方。
      setMaskTopmost(false);
      const hinted = self ? insertAbove(self, anchor) : false;
      const cx = rec.client_w ? rec.client_x + rec.client_w / 2 : rec.x + (rec.w || 0) / 2;
      const cy = rec.client_h ? rec.client_y + rec.client_h / 2 : rec.y + (rec.h || 0) / 2;
      const top = (self && rec.hwnd) ? topWindowAt(cx, cy) : 0;
      if (hinted && top === self) {
        mode = 'zorder';
        why = 'owner 没设上（now=' + so.now + ' err=' + so.err + '）→ 改成每轮插到它正上方（已验证盖住）';
      } else {
        mode = 'topmost';
        why = 'owner 没设上（now=' + so.now + ' err=' + so.err + '）连插也插不上'
            + '（insert=' + hinted + ' topAt中心=' + top + '）→ 退回全局置顶';
      }
    }
    maskMode = mode;
    setMaskTopmost(mode === 'topmost');
    // 每次切换目标时写入诊断日志，记录遮罩采用的覆盖方式。
    // 客户区与外框均换算为 DIP 后输出：顶部间距以 DIP 计算，
    // 单位不一致时无法判断控制条是否被遮挡。
    const d = v => Math.round(v / CALIB);
    diagLog('遮罩      盖住 ' + (rec.app || '?') + '「' + String(rec.title || '').slice(0, 24) + '」'
      + '　A类名=' + (rec.cls || '?')
      + '　hwnd=' + maskHwnd + '　走的是 ' + maskMode + '　' + why
      + '　客户区(DIP)=' + d(rec.client_x ?? rec.x) + ',' + d(rec.client_y ?? rec.y)
      + ' ' + d(rec.client_w ?? rec.w) + 'x' + d(rec.client_h ?? rec.h)
      + '　外框(DIP)=' + d(rec.x) + ',' + d(rec.y) + ' ' + d(rec.w) + 'x' + d(rec.h)
      + '　遮罩矩形(DIP)=' + r.x + ',' + r.y + ' ' + r.width + 'x' + r.height
      + '　frame_top(原始)=' + (rec.frame_top ?? '?')
      + '　是子窗口=' + (maskAnchor && maskAnchor !== maskHwnd) + '(锚点=' + (maskAnchor || 0) + ')'
      + '　置顶=' + maskTopmost
      // 出现延迟：窗口成为前台到遮罩显示的时间，用于区分判定延迟与外壳延迟。
      // 结论龄较小时说明结论来自本会话的实时判定。
      + '　距会话开始=' + (fgAt ? (Date.now() - fgAt) + 'ms' : '?')
      + (aiHit && aiHit.at ? '　结论龄=' + Math.round((Date.now() - Number(aiHit.at)) / 1000) + 's' : ''));

    // ── 显示后自检：确认遮罩位于被拦窗口上方 ──────────────────────────
    // showInactive()（SW_SHOWNOACTIVATE）受前台锁限制，无法显示在前台窗口之上；
    // SetWindowLongPtr 只设置 owner 关系，不调整 z-order。结果遮罩位于被拦窗口下方：
    // 位置正确、系统认为可见、未被 cloak、owner 回读正确，但用户不可见。
    // 窗口可见后再次调用 SetWindowPos 是唯一能将其抬到上方的操作。
    // 判据与 zorder 路径相同：查询被拦窗口客户区中心点的最上层窗口。
    // 插入失败时继续执行后续流程，保持原有行为。
    if (self) {
      const cx = rec.client_w ? rec.client_x + rec.client_w / 2 : rec.x + (rec.w || 0) / 2;
      const cy = rec.client_h ? rec.client_y + rec.client_h / 2 : rec.y + (rec.h || 0) / 2;
      const before = rec.hwnd ? topWindowAt(cx, cy) : 0;
      if (before !== self) {
        const ok = insertAbove(self, maskAnchor || maskHwnd);   // 锚点 = 顶层根（见上面那段）
        const after = topWindowAt(cx, cy);
        // 此处不退回全局置顶。全局置顶会使遮罩覆盖其上方的所有窗口（切换到浏览器、
        // 终端时仍在最上层），该代价仅适用于无法设置 owner 的提权窗口，
        // 不适用于子窗口。
        diagLog('遮罩      显示后不在最上层 → 插到被拦窗口正上方：insert=' + ok
          + '　topAt ' + before + ' → ' + after
          + (after === self ? '（修好了）' : '（还是没上去 —— 下一轮补测再看）'));
      }
    }

    // 探针「owner后」：owner 与 z-order 均已设置，记录当前层级状态。
    // 仅当判定异常（topAt(遮罩中心) ≠ 遮罩）时启动补测。
    probeCount = 0;
    lastProbeAt = 0;                 // 让第一次补测落在下一轮（约 400ms 后），别等满 1.5 秒
    probePending = !probeMask('owner后', r);
  } else if (!maskHwnd) {
    // 无目标窗口（演示模式的构造数据）时不设置 owner，只能置顶，
    // 否则遮罩会落到其他窗口后面。
    maskMode = 'topmost';
    setMaskTopmost(true);
  }

  // 申诉面板所需的类别限制（禁止申诉与需提醒的类别）。
  // 权威定义在 window-judge.mjs 的 BUILTINS，服务端会再次校验（见 correctWindow）。
  // 随卡片一同下发，面板打开时即可禁用对应按钮，避免用户操作后才被拒绝。
  const bl = builtinOf(rec.app);

  const payload = {
    rule: rule.label,
    title: rec.title || '',
    // target 必须传递：放行操作按目标回报服务，临时放行以该目标记录。
    // 缺少该字段时配额会被扣除，但放行截止时间不会记录，下一轮遮罩重新显示。
    target,
    // 申诉使用窗口键，不能用 target 代替：target 属于放行配额标识
    // （app·归一化标题，见 identify.mjs 的 targetKey），窗口键格式为
    // app\0类名\0归一化标题（window-judge.mjs 的 windowKey）。两者格式不同，
    // 用 target 申诉会导致键解析错误、查询不到条目。
    key: windowKey(rec.app, rec.cls, rec.title),
    detail: target,          // 卡片显示的详情文本
    used: st.used || {},
    // 娱乐类不提供「本次放行」：该出口用于短时查看，
    // 应用于游戏、短视频等软件会形成每次拦截附带一次放行。娱乐类只提供定时放行。
    kinds: st.cat === 'entertainment'
      ? R.PASS_KINDS.filter(k => k.key !== 'once')
      : R.PASS_KINDS,
    // ── 卡片状态提示 ──────────────────────────────────────────────────
    // quotaErr：配额查询失败（服务不可达），卡片显示提示并禁用出口按钮
    quotaErr: !!st.quotaErr,
    // coolLeftS：距离系统重新判定该窗口的剩余秒数（0 = 无倒计时）
    coolLeftS: st.coolLeftS || 0,
    // cat：窗口类别（仅缓存命中时有值）。娱乐类不会自动解除
    cat: st.cat || '',
    // ── 卡片显示字段 ─────────────────────────────────────────────────
    // 理由：优先使用判定时的 AI 理由；无 AI 结论时使用规则名称。
    reason: (aiHit && aiHit.r) ? aiHit.r : rule.label,
    // 身份：进程名、类名、标题，用于明确被遮窗口。
    // 微信的多个窗口标题相同，仅凭标题无法区分。
    app: rec.app || '',
    cls: rec.cls || '',
    d: aiHit && typeof aiHit.d === 'number' ? aiHit.d : null,
    c: aiHit && typeof aiHit.c === 'number' ? aiHit.c : null,
    // 申诉面板的类别限制；无内置身份的窗口为 null
    limits: bl ? { app: bl.app, name: bl.name,
                   denyCats: bl.denyCats || {}, warnCats: bl.warnCats || {} } : null,
  };
  const sig = JSON.stringify(payload);
  lastPayload = payload;               // 页面晚加载时靠它补发（见 did-finish-load）
  if (sig !== lastSent) {
    win.webContents.send('mask:state', payload);
    lastSent = sig;
  }
}

// ── 本地服务与主界面 ────────────────────────────────────────────────
//
//  本进程负责检测本地服务，未运行时拉起，然后创建主窗口。
//  服务也可由 shared/启动.bat 单独启动；检测到已在运行时不重复启动。
//
//  子进程使用 Electron 内置的 Node（ELECTRON_RUN_AS_NODE），不使用系统安装的 Node：
//  运行不依赖机器上是否安装 Node，打包后同样成立。
//  Electron 内置 Node 可加载 koffi（N-API 模块，跨版本通用）。
//  FOCUS_APP_EXE 把本程序的可执行文件路径传给服务；服务由 node 或启动.bat 启动时，
//  其 process.execPath 与本程序不同，自身窗口判据需要该路径。
const SERVICE_DIR = path.join(import.meta.dirname, '..', 'shared');
let serviceChild = null;
// 只有确认 8080 上跑的是“本数据根 + 本版本”的 Foxus 服务，才允许退出前向它写设置；
// 冲突时直接退出，不能把 panelDev=false 写进别人的数据根。
let serviceVerified = false;

/** 端口上有没有东西在监听。用来区分“服务没启动”和“被别的进程占了”。 */
function portListening(port = 8080, ms = 600) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* 已关闭 */ }
      resolve(v);
    };
    let sock;
    try { sock = net.createConnection({ host: '127.0.0.1', port }); }
    catch { return resolve(false); }
    sock.setTimeout(ms, () => finish(true));
    sock.once('connect', () => finish(true));
    sock.once('error', (e) => finish(!(e && e.code === 'ECONNREFUSED')));
  });
}

/**
 * 返回 { state, health }：
 *   foxus   —— /api/health 是 Foxus 的响应（旧版没有 app 字段，但带 pid/ok 也算）
 *   free    —— 8080 没人监听
 *   foreign —— 有 HTTP 响应，但不是 Foxus
 *   unknown —— 端口有监听但健康检查超时/无有效响应
 */
async function probeService() {
  try {
    const r = await fetch(SERVICE + '/api/health', {
      cache: 'no-store', signal: AbortSignal.timeout(1200),
    });
    if (r.ok) {
      let j = null;
      try { j = await r.json(); } catch { /* 不是 JSON */ }
      if (j && j.ok && (j.app === 'foxus' || Number(j.pid) > 0)) {
        return { state: 'foxus', health: j };
      }
    }
    return { state: 'foreign', health: null };
  } catch {
    return { state: (await portListening()) ? 'unknown' : 'free', health: null };
  }
}

// 三类启动失败的弹窗文案（2026-12-12 用户定稿）。
// 原生对话框不支持富文本，`处理方法：` 只能按普通文本显示。
const SERVICE_ERROR_COPY = {
  port: {
    message: '本地服务端口 8080 已被其他程序占用',
    detail: 'Foxus 需要使用本机 8080 端口运行本地服务，当前端口无法使用。\n\n'
      + '处理方法：\n'
      + '1. 关闭占用 8080 端口的程序\n'
      + '2. 重新启动 Foxus\n\n'
      + '如果此前运行过 Foxus，请先在任务管理器中结束所有 Foxus 进程，再重新启动。',
  },
  mismatch: {
    message: '检测到其他 Foxus 实例，版本或数据目录不一致',
    detail: '为避免连接至其他版本或使用错误的数据目录，Foxus 已取消本次启动。\n\n'
      + '处理方法：\n'
      + '1. 通过系统托盘退出正在运行的 Foxus\n'
      + '2. 重新启动 Foxus\n\n'
      + '如果无法找到运行中的 Foxus，请在任务管理器中结束所有 Foxus 进程后重试。',
  },
  failed: {
    message: 'Foxus 本地服务启动失败',
    detail: '处理方法：\n'
      + '1. 退出 Foxus 并重新启动\n'
      + '2. 如果问题仍然存在，请重启电脑后重试\n\n'
      + '如仍无法启动，请联系开发者，并提供故障发生前的操作信息。',
  },
};

function showServiceError(copy) {
  try {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Foxus 无法启动',
      message: copy.message,
      detail: copy.detail,
      buttons: ['退出'],
      defaultId: 0,
      noLink: true,
    });
  } catch (e) {
    console.log('  ⚠ 服务冲突提示框显示失败：' + ((e && e.message) || e));
  }
}

/** 服务已运行时校验身份后复用，否则启动服务并等待就绪。返回是否可用。 */
async function ensureService() {
  const expectedRoot = dataRootId();
  const first = await probeService();

  if (first.state === 'foxus') {
    const h = first.health || {};
    const sameRoot = !expectedRoot || h.rootId === expectedRoot;
    const sameVersion = h.coreVersion === VERSION;
    if (sameRoot && sameVersion) {
      serviceVerified = true;
      console.log('  本地服务   已在运行，版本与数据根一致，直接用它');
      return true;
    }
    console.log('  本地服务   已有实例但身份不一致：'
      + '版本 ' + (h.coreVersion || '未知') + '（本机 ' + VERSION + '），'
      + '数据根 ' + String(h.rootId || '未知').slice(0, 8)
      + '（本机 ' + String(expectedRoot || '未知').slice(0, 8) + '）');
    showServiceError(SERVICE_ERROR_COPY.mismatch);
    return false;
  }

  if (first.state !== 'free') {
    console.log('  本地服务   8080 被占用，但不是可用的 Foxus 服务');
    showServiceError(SERVICE_ERROR_COPY.port);
    return false;
  }

  let exited = null;
  let spawnError = null;
  serviceChild = spawn(process.execPath, [path.join(SERVICE_DIR, 'server.mjs'), '--no-open'], {
    cwd: SERVICE_DIR,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      FOCUS_APP_EXE: process.execPath,
      // 安装态标志：服务据此把扩展同步到固定副本目录（shared/extension-dir.mjs），
      // 并记录安装目录以识别改目录后的旧安装（shared/install-roots.mjs）。
      ...(app.isPackaged ? { FOXUS_PACKAGED: '1' } : {}),
    },
    stdio: 'inherit',                   // 服务/采集器的日志并到同一个控制台，一份日志
  });
  serviceChild.on('exit', code => {
    exited = code;
    serviceVerified = false;
    console.log('  本地服务退出了（代码 ' + code + '）—— 遮罩会因此不再拦截。');
    // 主动退出 / 重启流程不提示；意外退出才闪任务栏并通知页面显示服务停止横幅。
    if (!quitting && !serviceStopping) {
      flashAttention('service-stop');
      try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('service:stopped'); } catch { /* 页面未就绪 */ }
    }
  });
  serviceChild.on('error', err => {
    spawnError = err;
    console.log('  本地服务启动失败：' + ((err && err.message) || err));
  });
  console.log('  本地服务   已拉起（子进程 ' + serviceChild.pid + '）');

  for (let i = 0; i < 20; i++) {        // 最多等 10 秒
    await new Promise(r => setTimeout(r, 500));
    if (spawnError) break;
    if (exited !== null) break;
    const p = await probeService();
    if (p.state === 'foxus') {
      const h = p.health || {};
      const sameRoot = !expectedRoot || h.rootId === expectedRoot;
      const sameVersion = h.coreVersion === VERSION;
      if (sameRoot && sameVersion) {
        serviceVerified = true;
        console.log('  本地服务   就绪（版本与数据根一致）');
        return true;
      }
      console.log('  本地服务   已启动但身份不一致：'
        + '版本 ' + (h.coreVersion || '未知') + '，数据根 '
        + String(h.rootId || '未知').slice(0, 8));
      showServiceError(SERVICE_ERROR_COPY.mismatch);
      return false;
    }
  }

  const why = spawnError
    ? '启动失败：' + ((spawnError && spawnError.message) || spawnError)
    : (exited !== null
      ? '服务进程已退出（代码 ' + exited + '），常见原因是 8080 端口被占用。'
      : '服务在 10 秒内没有就绪。');
  console.log('  本地服务   启动失败：' + why);
  showServiceError(SERVICE_ERROR_COPY.failed);
  return false;
}

/** 退出时终止本进程启动的服务；由启动.bat 启动的服务不处理 */
function stopService() {
  serviceVerified = false;
  if (!serviceChild || serviceChild.killed || !serviceChild.pid) return;
  try {
    // 使用 taskkill /T 一并终止子进程（采集器）：Windows 上 child.kill() 直接结束进程，
    // 服务的 process.on('SIGTERM') 清理钩子不会执行，采集器会残留。
    execSync('taskkill /PID ' + serviceChild.pid + ' /T /F', { stdio: 'ignore' });
  } catch { /* 已终止 */ }
  serviceChild = null;
}

// ── 托盘 ────────────────────────────────────────────────────────────
//
//  关闭主窗口只收起窗口，不退出程序。
//
//  若关闭主窗口同时停止服务、采集器与遮罩，用户无法区分"收起窗口"与"退出程序"，
//  会导致工具在无提示的情况下停止工作。真正退出通过托盘菜单「退出」执行。
let tray = null;
let quitting = false;         // 为 true 时关闭窗口才真正退出
let trayHintShown = false;

function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

/* ══════════════════════════════════════════════════════════════════════
 * 开机自动运行
 *
 * 外壳未运行时不执行任何窗口判定，因此需要开机自启保证判定持续运行。
 *
 * 唯一入口为时间线页顶部的 Setting 页签；托盘菜单不提供该选项，只负责打开与退出。
 * 启动后没有宽限期，按正常规则拦截。
 *
 * 同步链路（页面 → 设置 → 外壳 → 系统；外壳是唯一操作系统的组件）：
 *   页面选择「开机自动运行」→ POST /api/settings {autostart:true}
 *     → 外壳每 5 秒查询服务（/api/app-autostart）→ 与系统状态不一致时写入一次
 *     → 写入后将系统实际状态回报 → 页面显示的是系统实况，不是设置值
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * 设置中的自启动开关。读取失败按未开启处理，不擅自修改系统。
 */
function autostartWanted() {
  try { return !!readSettings().autostart; } catch { return false; }
}

/**
 * 将「开机自动运行」写入系统（启动文件夹快捷方式，见 login-item.mjs 文件头）。
 *
 * 开发态（npm start）下 process.execPath 为 electron.exe，必须显式传入 main.mjs 路径；
 * 否则开机启动的是空 Electron 进程，不执行任何逻辑。
 * @returns 系统当前状态是否与要求一致
 */
/** 上一次写入系统失败的原因（空串表示无错误），随状态一并上报服务。 */
let lastAutostartErr = '';

/** 应用目录：开发态为仓库的 app/，安装态为 resources/app。 */
const APP_DIR = import.meta.dirname;
/** 安装根：安装态为 Foxus.exe 所在目录，开发态为仓库根。 */
const INSTALL_ROOT = app.isPackaged ? path.dirname(process.execPath) : path.resolve(APP_DIR, '..');
const AUTOSTART_ARGS = '.';

/** 启动项应指向的目标。参数必须是 `.`（工作目录 app/），理由见下方注释。 */
function autostartTarget() {
  return { exe: process.execPath, args: AUTOSTART_ARGS, workDir: APP_DIR };
}

function applyAutostart(on) {
  try {
    if (on) {
      // 使用启动文件夹快捷方式，不使用注册表：Windows 11 的「应用 › 启动」列表
      // 不显示非标准位置的启动项，启动文件夹中的项目会显示（见 login-item.mjs 文件头）。
      // 参数需要自行加引号，路径含空格时会被拆分为多个参数。
      // 参数必须是 `.`（工作目录 app/），不能是 main.mjs 全路径：
      // 传入文件路径时 Electron 不读取 app/package.json，app.getName() 回退为 Electron，
      // userData 变为 %APPDATA%\Electron；传入目录才会读取 focus-core-desktop。
      // requestSingleInstanceLock 按 userData 目录加锁，两处不一致时单实例锁失效，
      // 开机自启实例与手动启动实例会同时运行，争用同一端口与数据文件。
      const t = autostartTarget();
      setLoginItem(t.exe, t.args, t.workDir,
                   // 快捷方式图标（.ico）；未指定时显示 electron.exe 的默认图标。
                   // 图标由 dev/make-icons.ps1 生成。
                   path.join(APP_DIR, 'icon.ico'));
      // 仅写入 .lnk 不足：系统在 StartupApproved 中单独记录该启动项的启用状态
      // （见 login-item.mjs 文件头）。写入 .lnk 不影响该记录，系统标记为关闭时启动项不生效。
      // 清除该记录后恢复系统默认（启用）。
      if (clearStartupApproval()) {
        console.log('  · 清掉了系统里"这条启动项已关闭"的标记');
      }
      // 同时补齐安装器的「已安装的应用」登记：Windows 11 的「应用 › 启动」
      // 只显示已登记应用。登记本身由安装器写入，应用只补 InstallLocation / Publisher，
      // 不再另建 `Uninstall\Foxus`（否则「已安装的应用」会出现两个 Foxus）。
      // 开发态不登记，避免系统列表里出现仓库里的副本。
      if (app.isPackaged && !installerRegistrationMatches(process.execPath, INSTALL_ROOT)) {
        if (!ensureInstallerRegistration({ exe: process.execPath, installDir: INSTALL_ROOT })) {
          console.log('  ⚠ 没找到安装器的卸载登记，Windows 启动列表可能不显示 Foxus');
        }
      }
    } else {
      removeLoginItem();
    }
    // 旧版本应用自建的重复登记：无论开或关都清掉。
    if (app.isPackaged && removeLegacyAppRegistration()) {
      console.log('  · 清掉了应用自己建的那条重复安装登记');
    }
    // 清除旧版写入注册表的启动项，保留两处会导致重复启动
    if (clearLegacyRunKey()) {
      console.log('  · 清掉了注册表里那条老的启动项（现在改走启动文件夹）');
    }
    const now = loginItemEnabled();
    if (now !== !!on) {
      // 回读不一致表示设置未生效（权限、安全软件或启动管理工具拦截）。
      // 必须输出：静默失败会使界面显示已开启而系统实际未注册。
      lastAutostartErr = '写完之后读回来还是' + (now ? '开着' : '没开');
      console.log('  ⚠ 开机自启没设上：现在是 ' + now + '，要的是 ' + !!on
        + '　—— 去系统「应用 › 启动」里手动开一下');
      return false;
    }
    lastAutostartErr = '';
    return true;
  } catch (e) {
    lastAutostartErr = String((e && e.message) || e);
    console.log('  ⚠ 设开机自启出错：' + lastAutostartErr);
    return false;
  }
}

/**
 * 与系统状态同步，每 5 秒执行一次。
 *
 * 单次往返完成三件事：
 *   1. 上报：系统当前是否启用开机自启；
 *   2. 查询：设置中要求的状态，与系统不一致时写入一次；
 *   3. 领取待办：用户在 Setting 页点击「去系统里看看」时，打开 Windows 启动应用设置。
 *
 * 该操作由外壳执行：只有外壳能访问登录启动项与 shell.openExternal，
 * 服务只负责存储设置与转发状态。
 * 5 秒间隔为本机 HTTP 请求，开销可忽略；间隔更长会延迟"打开系统设置"的响应。
 */
async function syncAutostart() {
  // 使用 loginItemEnabled 查询系统实况（.lnk 是否存在、是否被标记为关闭），
  // 不使用 app.getLoginItemSettings()：开发态返回值与实际状态不一致（见 login-item.mjs）。
  const systemOn = loginItemEnabled();
  let r = null;
  try {
    r = await (await fetch(SERVICE + '/api/app-autostart?systemOn=' + (systemOn ? '1' : '0')
                           + '&err=' + encodeURIComponent(lastAutostartErr),
                           { signal: AbortSignal.timeout(3000) })).json();
  } catch { return; }        // 服务未运行，跳过本轮
  if (!r) return;
  const want = !!r.want;
  if (want !== systemOn) applyAutostart(want);
  if (r.openSettings) {
    try { shell.openExternal('ms-settings:startupapps'); } catch { /* 打开失败时忽略 */ }
    // 上报待办已领取，否则每 5 秒重复打开系统设置
    fetch(SERVICE + '/api/app-autostart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ done: 'openSettings' }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  }
}

function ensureTray() {
  if (tray && !tray.isDestroyed()) return tray;
  const icon = nativeImage.createFromPath(path.join(import.meta.dirname, 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('Foxus ' + VERSION + '　在后台盯着，关窗口不会退出');
  // 托盘仅提供打开与退出；开机自启配置位于时间线页的 Setting 页签，保持单一入口。
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开时间线', click: showMainWindow },
    { label: '检查更新', click: () => {
        runUpdateCheck(true).then(r => {
          console.log('  · 手动检查更新：' + (r.ok
            ? ('最新 ' + r.latest + (r.hasUpdate ? '（有新版本）' : '（已是最新）'))
            : (r.busy ? '正在检查' : '失败')));
        }).catch(() => {});
      } },
    { type: 'separator' },
    { label: '退出 Foxus', click: () => { quitting = true; app.quit(); } },
  ]));
  // 左键单击打开主窗口：托盘图标单击无响应会被认为程序未运行
  tray.on('click', showMainWindow);
  return tray;
}

let mainWin = null;

// 任务栏角标（2026-12-12）：页面报告「时间线停用 / 配置缺口」时，在任务栏图标右下角
// 叠一个红点，提醒用户回来处理。Windows 走 setOverlayIcon；页面没连上外壳时无操作。
// 状态只由页面推送（preload 的 focusShell.setAttention），外壳不自行推断。
let attentionOn = false;
function setTaskbarAttention(on) {
  if (!mainWin || mainWin.isDestroyed()) return;
  on = !!on;
  if (on === attentionOn) return;
  attentionOn = on;
  try {
    mainWin.setOverlayIcon(
      on ? nativeImage.createFromPath(path.join(import.meta.dirname, 'badge-red.png')) : null,
      on ? '需要处理：新手引导或配置缺口' : '');
  } catch (e) {
    console.log('  任务栏角标设置失败：' + e.message);
  }
}
ipcMain.on('attention:set', (_e, on) => setTaskbarAttention(on));

// 任务栏闪烁（2026-12-14 用户定）：三类需要用户回来看的情况。
// 用 BrowserWindow.flashFrame，Windows 负责闪烁任务栏按钮，窗口获得焦点即停。
//   · service-stop：本地服务意外退出，最高优先级；
//   · ext-lost：浏览器在运行但扩展断开；
//   · timeline-off：配置缺口导致自动休眠，只闪一次（3 秒），不循环。
let attentionKind = '';
let flashTimer = null;
function flashAttention(kind) {
  if (!mainWin || mainWin.isDestroyed()) return;
  const k = String(kind || '');
  if (!k) return;
  attentionKind = k;
  try { mainWin.flashFrame(true); } catch (e) {
    console.log('  任务栏闪烁失败：' + ((e && e.message) || e));
  }
  clearTimeout(flashTimer);
  const once = k === 'timeline-off';
  // 一次性的闪 3 秒；其余最长 60 秒，避免长期打扰（获得焦点会提前停止）。
  flashTimer = setTimeout(() => {
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(false); } catch { /* 忽略 */ }
    if (once) attentionKind = '';
  }, once ? 3000 : 60000);
}
ipcMain.on('attention:flash', (_e, kind) => flashAttention(kind));

/** 服务意外退出 / 重启请求。quitting 与 serviceStopping 用于区分主动停止。 */
let serviceStopping = false;
let restartingService = false;
function restartService() {
  if (restartingService) return;
  restartingService = true;
  (async () => {
    try {
      serviceStopping = true;
      stopService();
      const ok = await ensureService();
      if (ok) {
        attentionKind = '';
        try { mainWin.flashFrame(false); } catch { /* 忽略 */ }
        try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('service:started'); } catch { /* 页面未就绪 */ }
      }
    } finally {
      serviceStopping = false;
      restartingService = false;
    }
  })();
}
ipcMain.on('service:restart', () => restartService());


function openMainWindow() {
  // 按屏幕可用区计算尺寸：固定尺寸在自定义缩放下会超出屏幕
  const wa = screen.getPrimaryDisplay().workAreaSize;
  mainWin = new BrowserWindow({
    width: Math.min(1400, Math.round(wa.width * 0.92)),
    height: Math.min(900, Math.round(wa.height * 0.92)),
    // 窗口标题固定为 "Foxus"，不带版本号；各部件版本号由页面顶部显示。
    title: 'Foxus',
    autoHideMenuBar: true,
    show: false,                       // 页面就绪后再显示，避免白屏
    // 未指定时窗口与任务栏显示 Electron 默认图标；该图标由 dev/make-icons.ps1 生成。
    icon: path.join(import.meta.dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'main-preload.cjs'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  attentionOn = false;                 // 新窗口没有角标；页面首轮状态会重新推送
  // 全新安装：先亮红点提醒用户去完成引导；页面加载后会以真实状态覆盖。
  if (FIRST_RUN_AT_START) setTaskbarAttention(true);
  // 后台启动的进程没有前台权限，系统以不激活方式显示窗口，窗口会处于最小化状态；
  // 需要恢复并显示。
  mainWin.once('ready-to-show', () => {
    console.log('  主窗口     页面已画好（最小化=' + mainWin.isMinimized() + '）→ 显示');
    mainWin.restore();                 // 恢复被系统置成的最小化状态；没最小化时它是空操作
    mainWin.show();
    mainWin.focus();
  });
  // 阻止网页 title 覆盖窗口标题；该标题用于确认运行版本
  mainWin.on('page-title-updated', e => e.preventDefault());
  mainWin.loadURL(UI_URL);
  // 关闭窗口时收起窗口而不退出程序（服务、采集器与遮罩继续运行），见托盘部分。
  // 必须 preventDefault，否则窗口关闭后应用随之退出。
  mainWin.on('close', e => {
    if (quitting) return;                 // 从托盘菜单退出，放行
    e.preventDefault();
    mainWin.hide();
    // 窗口收起后页面仍在运行，通知退出开发者模式；
    // 否则界面恢复普通样式而面板仍按开发者模式渲染。
    try { mainWin.webContents.send('main:hidden'); } catch { /* 页面尚未加载完成 */ }
    console.log('  ' + ts() + '  主窗口收起来了 —— 程序还在后台跑，退出请用托盘图标');
    if (!trayHintShown) {
      trayHintShown = true;
      try {
        if (tray && !tray.isDestroyed()) {
          tray.displayBalloon({
            title: 'Foxus 还在后台',
            content: '关窗口只是收起来（拦截照常）。要真退出，右键托盘图标选「退出」。',
          });
        }
      } catch { /* 系统通知不可用时忽略，不影响运行 */ }
    }
  });
  mainWin.on('closed', () => { mainWin = null; });   // 仅在真正退出时触发
  // 点击任务栏图标或切回窗口：停止闪烁，把待处理事项交给页面跳转
  // （扩展失联 → 运行模式；配置缺口 → 时间线卡片；服务停止 → 横幅已在页面上）。
  mainWin.on('focus', () => {
    try { mainWin.flashFrame(false); } catch { /* 忽略 */ }
    clearTimeout(flashTimer);
    if (!attentionKind) return;
    const k = attentionKind;
    attentionKind = '';
    try { mainWin.webContents.send('attention:open', k); } catch { /* 页面未就绪 */ }
  });
}

// ── AI 判过的窗口结论（遮罩的第三层判据）────────────────────────────
//
//  前两层为内置规则与用户名单（本地执行，无延迟）；本层为 AI 判定结论。
//
//  键使用 window-judge.mjs 的 windowKey（进程名\0类名\0归一化标题），
//  必须与服务端计算结果一致：键不一致时查询必然失败且无提示。
//
//  拦截路径只读取该 Map，不发起请求。数据由服务判定后推送，
//  AI 响应慢、不可用或未配置密钥时遮罩仍可工作，仅本层不生效。
const aiVerdicts = new Map();
// 粗缓存表：进程名 → { cat, c, r, at, by, pending? }。
// 娱乐类由粗层直接拦截且没有分数；缺少该表时需等待窗口被细层判定，
// 期间存在 2~6 秒的放行空窗。
// 键使用 window-judge 的 coarseKey（小写、去掉 .exe），必须与服务端一致。
const aiCoarse = new Map();

/**
 * 类别尚未确认时的提示文本，附加在判定行理由之后。
 * 仅处理娱乐类：system 类别在 label 中已标注"待确认"。
 */
/** 类别值到中文名称的映射，与界面显示一致（见 window-judge.mjs 的 CAT_ZH）。 */
const CAT_CN = { entertainment: '娱乐', work: '办公学习', neutral: '中性', system: '系统' };
const catCn = v => CAT_CN[String(v || '')] || String(v || '');

function catHint(co) {
  return (co && co.unconfirmed) ? '　⚠ 该程序的类别未经内容确认' : '';
}

const pending = new Map();    // target → 首次出现时刻（停留足够久才上报）
const asked = new Map();      // target → { at, got, tries }
const dwell = { target: '', since: 0 };

/** 返回目标连续停留前台的时长；目标变化后重新计时。 */
function trackDwell(target, now) {
  if (target !== dwell.target) { dwell.target = target; dwell.since = now; return 0; }
  return now - dwell.since;
}

/**
 * 处理尚未判定的窗口：停留达到 windowAskMs 后上报服务，之后每隔 windowRecheckMs 重新查询，
 * 直到取得结论。
 *
 * 重新查询不可省略：首次上报时服务端尚无该结论，返回为空；
 * 只查询一次会导致结论无法到达桌面端，表现为新窗口首次使用不拦截、重启后才拦截。
 */
function watchUnknown(rec, target, lists) {
  if (!rec || rec.min || !rec.app || !rec.title) return false;
  const now = Date.now();
  if (!pending.has(target)) pending.set(target, now);
  if (pending.size > 2000) for (const k of [...pending.keys()].slice(0, 1000)) pending.delete(k);

  if (trackDwell(target, now) < (lists.windowAskMs || 1000)) return false;   // 目标刚切换，等待停留稳定

  // "已有结论"的判据是该结论当前仍在内存中，而不是曾经取得过。
  // 服务端会清除过期或冷静期结束的结论，桌面端持有的是副本；
  // 副本消失后必须重新查询，否则该窗口会停留在无结论状态，既不拦截也不重新判定。
  const k = windowKey(rec.app, rec.cls, rec.title);
  const st = asked.get(target);
  // "已取得结论"的判据是细层存在分数（d 有值）；仅有类别的粗层条目不满足该条件，
  // 仍需一次内容判定。
  const got = aiVerdicts.get(k);
  const co = aiCoarse.get(coarseKey(rec.app));
  // 粗层已确定为以下两类时不必查询细层：
  //   娱乐类（直接拦截，不看分数）、system（永不拦截，含未确认）。
  if (co && (co.cat === 'entertainment' || co.cat === 'system')) return false;
  // 及时判定窗口不上报：其分数仅来自抽样，标题判定无法得出结论。
  // 若不在此处拦截，服务端不会入队，桌面端会持续重查并产生大量日志。
  if (isTimelyWindow(rec)) return false;
  // 粗层缺失（未判定或已过期）时仍上报一次：类别为程序级，有效期 3 个月，
  // 过期后桌面端不再持有该类别。若只按"细层有分数则不再查询"处理，
  // 娱乐类软件过期后会失去直接拦截依据且不再重判；因此粗层缺失时，
  // 即使细层有分数也重新上报。
  if (co && st && st.got && got && got.d != null) return false;   // 两层都有，剩余交给主循环
  if (st && st.tries >= 6) return false;                    // 已达重试上限
  if (st && now - st.at < (lists.windowRecheckMs || 20000)) return false;

  if (!st && asked.size > 2000) asked.clear();
  asked.set(target, { at: now, got: false, tries: (st ? st.tries : 0) + 1, k });
  reportWindow(rec, target);
  return true;                  // 已上报服务，可记录「判定中」
}

/** 将窗口上报服务，不等待结论返回；结论在下一轮查询时取得。 */
async function reportWindow(rec, target) {
  try {
    const r = await fetch(SERVICE + '/api/window-lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ app: rec.app, cls: rec.cls, title: rec.title,
                                       // 当前连续前台会话的开始时刻；
                                       // 服务端入队时保存，用于将迟到的结论记回原会话。
                                       fgAt: fgAt || Date.now() }] }),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return;
    const j = await r.json();
    const got = Object.entries(j.verdicts || {});
    for (const [k, v] of got) aiVerdicts.set(k, v);
    for (const [a, v] of Object.entries(j.coarse || {})) aiCoarse.set(a, v);
    // 仅细层返回分数（d 有值）时才算取得结论。粗层仅提供类别，
    // 取得后仍需进行内容查询；将其视为已取得结论会导致重查次数被无限重置。
    const hit = got.find(([, v]) => v && v.d != null);
    if (hit) {
      // 记录窗口键，下一轮用于判断该结论是否仍在内存中（见 watchUnknown）
      asked.set(target, { at: Date.now(), got: true, tries: 1, k: windowKey(rec.app, rec.cls, rec.title) });
      const v = hit[1];
      console.log('  ' + ts() + '  AI 判过：' + rec.app + '　'
        + String(rec.title || '').slice(0, 34) + '　分心 ' + v.d + '　把握 ' + v.c);
    } else if (j.queued) {
      console.log('  ' + ts() + '  交给 AI 判：' + rec.app + '　'
        + String(rec.title || '').slice(0, 34) + '（排队 ' + j.pending + '）');
    }
  } catch {
    // 服务未运行或超时：不输出日志；服务不可达时不显示遮罩
  }
}

/**
 * 拉取服务端的「判过的窗口表」并填充本地内存。
 *
 * 该表是实时判据来源：已判窗口出现时可直接从内存取得结论，无需经过
 * "上报 → 服务判定 → 重查"流程（约 4~6 秒）。
 * 不加载时启动初期内存为空，每个窗口都需走完整流程。
 */
async function refreshTable() {
  try {
    const r = await fetch(SERVICE + '/api/window-table', { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return;
    const j = await r.json();
    const t = j.table || {};
    // 整表替换，不逐条追加：本地表是服务端表的副本，副本必须与正本一致。
    // 只追加不删除会使服务端已清除的结论（冷静期结束、过期）在本地残留，
    // 表现为冷静期结束后遮罩仍显示，只有重启程序才能清除。
    // 获取失败（服务未运行、超时）时不修改现有数据，避免清空全部拦截判据。
    aiVerdicts.clear();
    for (const [k, v] of Object.entries(t)) aiVerdicts.set(k, v);
    aiCoarse.clear();
    for (const [a, v] of Object.entries(j.coarse || {})) aiCoarse.set(a, v);
    console.log('  ' + ts() + '  装了 ' + Object.keys(t).length
      + ' 条判过的窗口（这些一出现就有结论，不用再等 AI）'
      + '　粗缓存 ' + Object.keys(j.coarse || {}).length + ' 个程序');
  } catch { /* 服务未运行，遮罩仍按前两层判据运行 */ }
}

// 浏览器窗口不由桌面端判定：页面级判定与拦截由扩展执行，
// 扩展可获取域名与正文，精度高于窗口标题。桌面端覆盖整个浏览器窗口会与扩展冲突，
// 并影响其他标签页。相关名单定义在 window-judge.mjs，服务端共用同一份。
// ── 判定流水：每次判定上报服务 ─────────────────────────────────────
//
//  「判过的窗口」表按窗口去重，仅保留每个窗口的最后一条结论，
//  无法反映某一时刻实际使用的判据。判定流水逐次记录判定对象、时间、结果、
//  依据与动作。
//
//  仅在结果变化时发送（签名比较）：主循环每 400 毫秒执行一次，逐轮发送会产生大量请求。
//  去重与紧邻的上一条记录比较，签名相同则丢弃，不设时间窗；
//  窗口切换或中间写入其他记录时签名自然变化，因此切换序列完整保留。
//  连续相同的签名只保留最早一条。
let lastWrittenSig = '';
// 诊断用：窗口键 → 上次依据，用于定位依据在相邻轮次间变化的原因。
const lastBasisByKey = new Map();

// 当前连续前台会话的开始时刻。切走再切回时重新计时；
// 判定行与入队请求携带该时刻，服务端据此将迟到的结论归入原会话。
let fgKey = '';                         // 当前连续前台会话的窗口键（windowKey）
let fgAt = 0;                           // 会话开始时刻（毫秒）

// ── 依据：出口到 basisTrace 的输入 ──────────────────────────────────
// 每个出口只提供自身确定的事实，不拼接字符串、不读取 label。

// 依据优先级仅在 observers/desktop/window-basis.mjs 中实现
// （见 dev/窗口依据对照表.md）。

function reportDecision(rec, target, basisInput, info = {}) {
  // 签名使用归一化后的窗口键，不使用 target：target 为"进程·标题"原样拼接，
  // 标题可能包含随时间变化的装饰字符，作为签名会导致同一窗口逐秒产生记录。
  const k = windowKey(rec.app, rec.cls, rec.title);
  // 依据由结构化事实构造，不拼接 src / by / why / label。
  // 构造失败说明出口实现有误：不上报，记录诊断，服务端同样会拒绝接收。
  let built;
  try {
    built = buildBasisTrace({ side: 'win', ...basisInput });
  } catch (e) {
    diagLog('依据构造失败，这一行没有上报：' + ((e && e.message) || e));
    return;
  }
  const sig = [k, built.basis, built.basisWhy, info.action, info.d ?? ''].join('|');
  const now = Date.now();
  // 相邻去重：与上一条写出的记录签名相同则丢弃。
  // 起始行（pending）不参与去重：它标记会话开始，不是重复结论。
  // 切回同一窗口时上一条可能正是该会话的起始行，丢弃会使会话缺少起点。
  if (built.basis !== 'pending' && sig === lastWrittenSig) return;
  lastWrittenSig = sig;
  // 诊断：同一窗口短时间内的依据变化，用于定位跨轮次的依据不一致。
  // 记录上一条依据、间隔、两次 fgAt（变化表示会话重置）与动作。
  const prevB = lastBasisByKey.get(k);
  if (prevB && prevB.b !== built.basisWhy && now - prevB.t < 5000) {
    // 同时记录名单状态：依据变化可能来自 readDesktopLists() 读取失败返回空缓存。
    const L = readDesktopLists();
    const allowHit = L.allow.includes(normApp(rec.app));
    diagLog(`依据变化 ${k} | ${prevB.b} → ${built.basisWhy}`
      + ` | 间隔 ${now - prevB.t}ms | fgAt ${prevB.fgAt} → ${fgAt}`
      + ` | action ${prevB.a} → ${info.action}`
      + ` | 白名单含此程序=${allowHit} | 名单条数=${L.allow.length}`);
  }
  lastBasisByKey.set(k, { b: built.basisWhy, t: now, fgAt, a: info.action });
  if (lastBasisByKey.size > 500) lastBasisByKey.clear();
  // ── 类别兜底 ─────────────────────────────────────────────────────
  // 白名单与内置规则通过早退路径返回，不经过下方 co2 逻辑，
  // 流水中的 catSeen 会为空，页面「软件类别」显示为占位符。
  // 在所有出口统一补齐：info 未提供时从粗缓存查询，仍无结果则留空。
  const coOut = aiCoarse.get(coarseKey(rec.app)) || null;
  const catOut = info.cat || (coOut ? coOut.cat : '') || '';
  const catByOut = info.catBy || (coOut ? (coOut.by || '') : '') || '';
  // 本次结论生效的时刻：缓存命中与规则放行均记录当前时刻，
  // 不记录结论的原始产生时间。
  const decidedOut = Date.now();
  fetch(SERVICE + '/api/decisions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{
      // 本行写入时刻。
      writtenAt: Date.now(), app: rec.app, title: rec.title,
      // 窗口键：界面据此在缓存中查找该行的详情（分数、理由、内容预览）。
      key: k,
      // 窗口键的第二段（类名），页面表头显示完整键时使用。
      cls: rec.cls || '',
      // ── 字段命名见 dev/数据字段总表.md ──────────────────────────────
      // 带 Seen 后缀的字段是判定时刻的快照，不是当前值。
      // t（格式化时刻）由 server.mjs 按 writtenAt 补充，写入端不提供。
      action: info.action,
      // 当前连续前台会话的开始时刻，服务端据此定位本行；缺失时读端退回 writtenAt。
      // 必须与本行的窗口一致。
      // 无会话起点时写 0，不使用当前时刻代替：代替会使无起始行的记录表现为新会话开始。
      // 下游 mappingOf / linkAt 使用 fgAt || writtenAt，0 会回退到写入时刻。
      fgAt: fgAt || 0,
      dSeen: info.d, cSeen: info.c,
      catSeen: catOut, catSeenBy: catByOut,
      siteKind: info.siteKind || '',
      r: info.r, decidedAt: decidedOut,
      // system 类别未经用户确认的标记（界面显示为「系统（未确认）」）
      sysPending: !!info.pend,
      // 依据：唯一事实来源，basis / basisWhy 由服务端据此计算。
      basisTrace: built.basisTrace,
    }] }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => { /* 服务未运行，流水不在关键路径 */ });
}

// ── 主循环 ──────────────────────────────────────────────────────────
async function tick() {
  // ── 主循环心跳 ─────────────────────────────────────────────────────
  // 遮罩生命周期块位于 tick 前部，其前存在两条无日志的早退（申诉面板打开、前台为遮罩）。
  // 遮罩未撤销时可能长时间无日志，需区分以下情况：
  //   循环未执行（busy 阻塞或定时器中断）、单轮耗时过长（等待 await）、
  //   被前述早退跳过而未进入遮罩块。
  // 心跳记录在所有早退之前，输出距上一轮的间隔、上一轮路径与耗时。
  // 仅在上一轮耗时超过 1.5 秒时写入，正常运行不输出。
  const tStart = Date.now();
  const tickGap = lastTickAt ? tStart - lastTickAt : 0;
  const prevPath = tickPath;      // 上一轮执行路径（本轮先记为完整判定，早退时覆盖）
  tickPath = '完整判定';
  lastTickAt = tStart;
  if (busy) { tickSkipped++; return; }
  busy = true;
  try {
    if (tickGap > 1500 && tStart - lastTickBeatAt > 2000) {
      lastTickBeatAt = tStart;
      diagLog('主循环心跳  距上一轮=' + tickGap + 'ms　上一轮走=' + prevPath
        + '　上一轮耗时=' + lastTickCost + 'ms　busy挡掉=' + tickSkipped + ' 轮'
        + '　被拦=' + (maskHwnd || 0) + '　遮罩=' + selfHwnd() + '　前台=' + foregroundHwnd()
        + '　申诉面板=' + appealOpen);
      tickSkipped = 0;
    }
    // ── 申诉面板打开且被拦窗口已关闭 → 撤罩并关闭面板 ──────────────────
    // 下方"面板打开即整轮早退"无法处理该情况：撤罩判据不会执行，遮罩与面板会持续显示，
    // 后续拦截也不再生效。
    // 判据仅认窗口已消失：句柄失效，或句柄被回收（类名、pid、USERDATA 任一不符，
    // 与下方遮罩生命周期块一致）。不将"不可见"或"最小化"视为关闭：
    // 填表期间切换窗口或最小化属正常操作。
    // 命中时调用 hideMask，由其清除 appealOpen、恢复不可聚焦并通知页面收起面板。
    if (appealOpen && maskHwnd) {
      const rr0 = rectOf(maskHwnd);
      const recycled0 = !!rr0 && ((maskCls && windowClass(maskHwnd) !== maskCls)
        || (maskPid && windowPid(maskHwnd) !== maskPid)
        || (maskUd && windowUserData(maskHwnd) !== maskUd));
      if (!rr0 || recycled0) {
        hideMask(!rr0 ? '申诉面板开着，但被拦窗口已经关掉'
          : '申诉面板开着，但被拦窗口的句柄被回收了');
        return;
      }
    }

    // ── 申诉面板打开时本轮跳过 ────────────────────────────────────────
    //  ① 面板输入要求遮罩窗口可聚焦；用户点击后前台变为遮罩自身，
    //     主循环会将其判定为 Foxus 自身窗口并撤罩，导致面板消失。
    //  ② 跳过可保证填表期间遮罩不跟随目标变化，也不会被撤下。
    //  被拦窗口关闭的情况由上一分支处理；最小化或切换窗口时不撤罩。
    if (appealOpen) { tickPath = '早退:申诉面板开着'; return; }

    // 前台为遮罩自身时仅跳过判定，不跳过遮罩生命周期。
    // 若整轮早退，遮罩生命周期块（含撤罩判据）不会执行，遮罩无法撤下，
    // 只有前台切换到其他窗口后才恢复。
    // 判定部分必须跳过：sample() 会将遮罩自身作为前台，判定为 Foxus 自身窗口并撤罩。
    // 因此以标志记录该状态，在遮罩生命周期块执行完毕后再早退（见 fgIsMask）。
    const fgIsMask = maskHwnd
      ? (() => { const sh = selfHwnd(); return !!sh && foregroundHwnd() === sh; })()
      : false;

    // 演示模式：遮住指定矩形或启动时的前台窗口，不执行判定、不查询配额。
    if (DEMO) {
      // --demo-follow=<进程名>：跟随指定进程的前台窗口，用于验证跟随延迟。
      if (DEMO_FOLLOW) {
        let r = null;
        try { r = sample(); } catch { /* 无前台窗口，下一轮重试 */ }
        calibrate(r);
        const hit = r && !r.min && r.app
          && r.app.toLowerCase().includes(DEMO_FOLLOW.toLowerCase());
        if (!hit) { hideMask('演示跟随：前台不是指定的那个进程'); return; }
        showMask({ x: r.x, y: r.y, w: r.w, h: r.h, title: r.title },
                 { id: 'demo', label: '演示跟随（不看规则、不碰配额）' },
                 'demo·' + r.title, { used: {} });
        return;
      }
      if (!demoRect) {
        if (DEMO_RECT) {
          const [x, y, w, h] = DEMO_RECT.split(',').map(Number);
          if ([x, y, w, h].every(Number.isFinite)) {
            // 命令行矩形以 DIP 给出，标定系数为 1，不进行换算
            CALIB = 1;
            demoRect = { x, y, w, h, title: '演示矩形', app: 'demo' };
          }
        } else {
          try {
            const r = sample();
            if (r && !r.min) {
              calibrate(r);
              demoRect = { x: r.x, y: r.y, w: r.w, h: r.h, title: r.title || '', app: r.app || '' };
            }
          } catch { /* 无前台窗口，下一轮重试 */ }
        }
        if (!demoRect) return;
      }
      showMask({ x: demoRect.x, y: demoRect.y, w: demoRect.w, h: demoRect.h,
                 title: demoRect.title },
               { id: 'demo', label: '演示模式（不看规则、不碰配额）' },
               demoRect.app + '·' + demoRect.title, { used: {} });
      return;
    }

    let rec;
    // ── 遮罩生命周期仅由被遮窗口决定，不依赖前台窗口 ───────────────────
    //  规则：
    //    · 被拦窗口存在 → 保持遮罩，并每轮移动到其当前矩形（跟随）；
    //    · 被拦窗口关闭或最小化 → 撤罩；
    //    · 句柄被系统回收给其他窗口 → 撤罩，否则遮罩无法撤下。
    //  判据使用类名而不是标题：标题会正常变化（未保存标记、浏览器标签切换），
    //  标题比较会误判为新窗口并撤罩。
    //  该判断位于采样之前：窗口关闭时前台可能尚未切换，采样结果会滞后。
    if (maskHwnd) {
      const rr = rectOf(maskHwnd);
      const cls = rr ? windowClass(maskHwnd) : '';
      // 句柄回收的三项判据。rectOf() 无法区分窗口关闭与句柄被重新分配，需核对身份：
      //   ① 类名：区分回收给其他程序；
      //   ② 进程号：区分回收给同类程序的其他进程；
      //   ③ 窗口自留指针（GWLP_USERDATA）：区分同进程内更换窗口，
      //      如微信内置浏览器每篇文章使用新窗口、同进程、同类名。
      const nowPid = rr ? windowPid(maskHwnd) : 0;
      const nowUd = rr ? windowUserData(maskHwnd) : 0;
      // 被拦窗口是否仍在屏幕上。rectOf() 只判断句柄有效性，rr.min 只判断最小化；
      // 窗口未销毁也未最小化但已不在屏幕上时，遮罩会继续覆盖该区域
      // （实际露出的是其后方窗口）。
      // 判据使用系统侧 IsWindowVisible，不使用"前台是否为目标"：窗口失去前台后仍可见，
      // 以前台为判据会把切换窗口误判为关闭。
      // 被拦窗口为子窗口时此项不参与撤罩判定：IsWindowVisible 沿父链检查，
      // 父窗口不可见时子窗口同样返回 false，而用户可能仍在查看该窗口。
      // 子窗口的关闭由句柄失效与最小化判断覆盖；可见性变化仍记录诊断日志。
      const isChildWin = !!maskAnchor && maskAnchor !== maskHwnd;
      let tvis = false;
      if (rr) {
        tvis = isVisible(maskHwnd);
        if (!tvis) {
          if (!maskInvisAt) maskInvisAt = Date.now();
          if (Date.now() - lastInvisLogAt > 1000) {
            lastInvisLogAt = Date.now();
            diagLog('⚠ 被拦窗口已经不在屏幕上（OS可见=false，句柄仍有效，最小化=' + !!rr.min
              + (isChildWin ? '，是子窗口' : '')
              + '）—— 遮罩还盖着它，已经 ' + Math.round((Date.now() - maskInvisAt) / 1000) + ' 秒'
              + (Date.now() - maskInvisAt > 800
                 ? (isChildWin
                    ? (foregroundHwnd() === maskHwnd
                       ? '（子窗口，前台还在它身上——先不撤）'
                       : '（子窗口，前台已经不在它身上——按"关了"处理）')
                    : '（已按"关了"处理）')
                 : ''));
          }
        } else {
          maskInvisAt = 0;
        }
        // 记录生命周期块执行时刻，外层哨兵据此判断停摆（见镜像自检）。
        maskBlockAt = Date.now();
      } else {
        maskInvisAt = 0;
      }
      const recycled = (maskCls && cls && cls !== maskCls)
        || (maskPid && nowPid && nowPid !== maskPid)
        || (maskUd && nowUd && nowUd !== maskUd);
      // 不可见状态需持续 800 毫秒才判定为关闭，避免切换、重绘或锁屏造成的瞬时不可见
      // 导致遮罩闪烁。该判据与最小化、句柄失效一致，判断的是目标区域是否仍可覆盖。
      // 子窗口额外要求前台已离开它：子窗口的可见标记沿父链计算，
      // 父窗口变化时可能误报不可见，而用户仍在查看该页面；误撤后需等待下一次判定
      // （及时判定窗口首档 4 秒）才会重新显示。
      // 仅排除"不可见"时遮罩会固定在父窗口区域不撤。
      // 被拦窗口不可见时露出的区域无法使用；切回后判定会重新拦截，不构成绕过。
      const gone = !!maskInvisAt && Date.now() - maskInvisAt > 800
        && (!isChildWin || foregroundHwnd() !== maskHwnd);
      if (!rr || rr.min || gone) {
        hideMask(!rr ? '被拦窗口查不到了（句柄已失效）'
          : rr.min ? '被拦窗口最小化了'
          : '被拦窗口已经不在屏幕上（OS可见=false 持续超过 0.8 秒）');
      } else if (recycled) {
        console.log('  ⚠ 被拦窗口的句柄被回收给了别的窗口（类名 ' + maskCls + ' → ' + cls
          + '　pid ' + maskPid + ' → ' + nowPid + '　ud ' + maskUd + ' → ' + nowUd
          + '）—— 撤掉遮罩，否则它会永远撤不掉');
        hideMask('句柄被回收给了别的窗口（类名 ' + maskCls + '→' + cls
          + ' pid ' + maskPid + '→' + nowPid + ' ud ' + maskUd + '→' + nowUd + '）');
      } else {
        applyRect(rr);          // 保持并跟随当前矩形
        // ── 每轮将遮罩插入被拦窗口正上方（所有模式均执行）─────────────────
        // 显示后的层级修正仅在目标变化时执行；未更换目标时遮罩若位于被拦窗口下方，
        // 只能等待系统在目标窗口激活时一并抬起其 owned window，表现为离开页面后遮罩才出现。
        // SetWindowPos 只修改 z-order，不改变位置与尺寸，不会引起闪烁。
        // insertAbove 的 SetWindowPos 带有激活语义：添加 SWP_NOACTIVATE 后不再生效
        // （非前台进程无权修改 z-order，激活是绕过该限制的方式）。
        // 因此每轮插入会使遮罩每 400 毫秒获得一次前台状态，focusable: false 不阻止该激活。
        // 降低频率只能通过节流实现，不能添加 SWP_NOACTIVATE。
        const self = selfHwnd();
        if (self) insertAbove(self, maskAnchor || maskHwnd);
      }
      diagMaskStack();          // 前台变化时记录 z-order 状态（见函数头）
      // 探针补测：显示时判定遮罩不在最上层的情况下，按固定间隔补测并修正，直到恢复正常。
      // 恢复瞬间外壳没有其他操作（矩形未变时 applyRect 早退，owner 模式不执行 insertAbove），
      // 只能依靠补测记录翻转时刻。
      // 补测同时执行修正：仅测量的实现会持续空转到上限。
      // 修正方式与显示后自检一致：插入到被拦窗口顶层根正上方，仅修改 z-order。
      if (probePending && Date.now() - lastProbeAt > 1500) {
        lastProbeAt = Date.now();
        probeCount++;
        const ok = probeMask('补测');
        if (ok) probePending = false;                     // 变正常了，收手
        else {
          const self = selfHwnd();
          if (self) insertAbove(self, maskAnchor || maskHwnd);
          if (probeCount >= PROBE_MAX) {
            probePending = false;
            diagLog('遮罩探针  连续 ' + PROBE_MAX + ' 次都没变正常，停止补测');
          }
        }
      }
    }
    // ── 镜像自检：状态中无遮罩，窗口仍在屏幕上 ────────────────────────
    // hideMask() 将 maskHwnd 置 0 后，tick 中所有遮罩分支被跳过，
    // 日志不再输出遮罩信息，而窗口仍覆盖在屏幕上。
    // 判据使用系统侧可见性（IsWindowVisible）：Electron 的 isVisible() 可能返回不同结果。
    if (!maskHwnd && mask && !mask.isDestroyed() && Date.now() - lastOrphanAt > 3000) {
      lastOrphanAt = Date.now();
      const h = selfHwnd();
      if (h && isVisible(h)) {
        diagLog('⚠ 状态说没有遮罩，但遮罩窗口还在屏幕上（遮罩=' + h + '　Electron可见='
          + mask.isVisible() + '　owner=' + getOwner(h) + '）—— 撤罩没生效');
      }
    }
    // ── 哨兵：遮罩存在但生命周期块长时间未执行 ────────────────────────
    // 遮罩取得前台时，tick 若整轮早退，遮罩生命周期块（含撤罩判据）不会执行。
    // 正常情况下该块每 400 毫秒执行一次并刷新 maskBlockAt；
    // 超过 3 秒未刷新即记录诊断。
    // 该判断位于生命周期块之外，否则无法检测"该块未执行"。
    if (maskHwnd && Date.now() - maskBlockAt > 3000 && Date.now() - lastBlockStallAt > 3000) {
      lastBlockStallAt = Date.now();
      diagLog('⚠ 遮罩还挂着，但遮罩生命周期块已经 '
        + Math.round((Date.now() - maskBlockAt) / 1000) + ' 秒没跑过（上一轮走=' + tickPath
        + '　前台=' + foregroundHwnd() + '　遮罩=' + selfHwnd()
        + '）—— 这期间撤罩判据是停摆的');
    }
    // ── 被遮窗口的结论变化 → 撤罩，与前台无关 ──────────────────────────
    // 下方以 rec.hwnd === maskHwnd 为条件的撤罩判据只处理当前判定对象；
    // 申诉面板会抢占前台，关闭后也常停留在其他窗口，被遮窗口不会被判定，
    // 改判结果无法传递到撤罩逻辑。
    // 此处直接以被遮窗口的键查询本地结论副本，门槛与判定一致：
    //   · 娱乐类（粗层）始终拦截；
    //   · 其余类别需同时满足 d 与 c 两道门槛。
    // 该判据依据被遮窗口的结论而非前台，不构成"切换窗口即撤罩"的绕过。
    if (maskHwnd && maskByAI && maskWinKey) {
      const s0 = readSettings();
      const mv = aiVerdicts.get(maskWinKey);
      const mc = aiCoarse.get(coarseKey(maskApp));
      const stillBlock = (mc && mc.cat === 'entertainment')
        || (mv && mv.d != null
            && mv.c >= s0.windowConfFloor && mv.d >= s0.windowScoreFloor);
      if (!stillBlock) {
        hideMask('被遮窗口的结论已经不成立（改判 / 冷静期满 / 过期），与前台无关');
      }
    }
    // 遮罩生命周期（含撤罩判据）到此执行完毕。前台为遮罩自身时在此早退：
    // 跳过判定部分，生命周期部分完整执行（见 tick 开头）。
    if (fgIsMask) { tickPath = '跳过判定(前台是遮罩)'; return; }

    // ── 快速跟随：遮罩覆盖窗口拖动的期间 ──────────────────────────────
    // 该路径只更新位置，不重复判定（判定需读取进程信息、计算分类并查询服务）。
    // 每轮仅执行两个轻量系统调用，以支持每秒约三十次更新。
    // 仅在刚发生移动时使用（nextDelay 为快档）；停止移动后必须回到完整判定，
    // 否则无法感知配额变化、临时放行到期与标题变化。
    // 要求前台仍为目标窗口，前台切换后执行完整判定。
    // rectOf 必须返回遮罩所需的全部字段（max、frame_top）：
    // 字段缺失会导致该路径与完整采样计算出的位置不一致，遮罩持续闪烁。
    if (nextDelay === FAST_MS && maskHwnd && mask && !mask.isDestroyed() && mask.isVisible()) {
      // 快档连续执行不超过 FAST_MAX 轮，之后强制执行一次完整判定。
      // 快档只更新位置，不检查规则、缓存与服务；窗口关闭后句柄可能被分配给其他窗口，
      // "前台句柄 === 被盖句柄"仍成立，遮罩会持续跟随已失效的窗口且无法撤下。
      if (foregroundHwnd() === maskHwnd && fastStreak < FAST_MAX) {
        fastStreak++;
        const rr = rectOf(maskHwnd);
        if (rr && !rr.min) {
          applyRect(rr);
          return;
        }
      }
    }
    fastStreak = 0;

    try { rec = sample(); } catch { return; }
    calibrate(rec);                   // 每轮标定一次，显示器或缩放变化后无需重启

    // 「本次放行」的作废判断必须在 classify 之前执行：切换至非分心窗口时
    // classify 返回 null 并直接返回，该判断不会执行，放行标记会残留。
    const target = targetKey(rec);
    if (releasedOnce && releasedOnce !== target) releasedOnce = '';  // 换了目标，本次放行作废

    // 连续前台会话计时：前台窗口变化时重新开始。
    // 位于 sample 之后、所有判定分支之前，保证各出口上报的 fgAt 均为该窗口的会话开始时刻。
    if (!rec || rec.min) { fgKey = ''; fgAt = 0; }
    else {
      const wk = windowKey(rec.app, rec.cls, rec.title);
      if (wk !== fgKey) {
        fgKey = wk;
        fgAt = Date.now();
        // 会话起始行：窗口切换到前台时写入一条判定行，携带会话开始时刻 fgAt。
        // 该行无结论，仅供 Day 归属；后续判定行各自写入。
        // 依据码为 session，basis 为 pending。
        reportDecision(rec, targetKey(rec), { subject: 'session' }, { action: 'pass' });
      }
    }

    // 最小化或无前台窗口时无覆盖区域。
    // 名单每轮读取（按文件修改时间缓存），设置保存后下一次判定即生效。
    const lists = readDesktopLists();
    let rule = rec && !rec.min ? classify(rec, undefined, lists) : null;
    let aiHit = null;             // 命中的 AI 结论（用于流水与卡片）

    // 放行判定在此结束：用户放行结论优先级高于内置规则与 AI。
    // 若继续执行后续分支，白名单程序可能被 AI 结论拦截。
    // 判据使用规则自身的 allow 标记，不比较 rule.id；放行规则包括用户名单与内置放行规则。
    if (rule && rule.allow) {
      // 依据来源分两类，用于运行日志「本次依据」列：
      //   内置放行规则（Foxus 自身、微信主窗口及其基础浮层）→ rule
      //   用户配置的白名单 → allow
      // 无标题窗口不记录流水：身份键第三段为空串，Day 判块时无法对应；
      // 启动画面、对话框与隐藏窗口会产生此类记录。
      if (rec && rec.title) {
        reportDecision(rec, target, windowBasisOf({ rec, rule }), { action: 'pass' });
      }
      // 仅当前判定对象为被遮窗口时，判定结果才影响遮罩。
      // 判定对象为其他窗口时不改变遮罩，防止通过切换窗口使被遮窗口露出。
      if (rec && rec.hwnd === maskHwnd) hideMask('判定放行（内置规则/白名单）：' + rule.label);
      return;
    }

    // 浏览器在此结束：规则与名单照常生效，但不执行 AI 判定，
    // 也不写入判定流水。浏览器窗口的 AI 判定会与扩展的页面级拦截冲突，
    // 并影响其他标签页。页面判定由扩展上报服务（/api/decisions，src=page）。
    if (!rule && rec && !rec.min && isBrowserApp(rec.app)) {
      if (rec.hwnd === maskHwnd) hideMask('判定放行（浏览器，归插件管）');   // 同上：判的才作数
      return;
    }

    // ── 进程级定时放行 ────────────────────────────────────────────────
    // 作用范围为进程：放行期内同进程的菜单、歌词窗口与无标题弹窗均不判定、不拦截。
    // 按窗口键记录会使同进程的新窗口（标题变化）被视为新目标并重新拦截。
    // 仍写入一行 mask-release 记录（reportDecision 有去重），Day 按分心计入；
    // 不查询缓存、不入队、不抓屏、不调用模型。
    // 历史数据仍保存在窗口键上，由下方 getStateCached(target) 处理。
    if (rec && !rec.min) {
      const stPk = await getStateCached(releaseKey(rec));
      if (stPk && stPk.tempLeftMs > 0) {
        if (rec.title) {
          const co0 = aiCoarse.get(coarseKey(rec.app));
          reportDecision(rec, target, windowBasisOf({ rec, tempRelease: true }),
            { action: 'mask-release',
              cat: co0 ? co0.cat : '', catBy: co0 ? (co0.by || '') : '' });
        }
        if (rec.hwnd === maskHwnd) hideMask('这个进程在临时放行期内');
        return;
      }
    }

    // 前两层未命中时查询 AI 结论（只读内存，不发起请求）。
    // 类别存于粗缓存（程序级，按进程名），分数存于细缓存（内容级，按进程、类名与标题）。
    //   · 娱乐类：直接拦截，不看分心分；
    //   · 其余类别（含办公学习）：分心分与把握同时达到门槛才拦截。
    if (!rule && rec && !rec.min) {
      const v = aiVerdicts.get(windowKey(rec.app, rec.cls, rec.title));
      const co = aiCoarse.get(coarseKey(rec.app));
      // 娱乐类不检查把握：cat 表示软件类别，d/c 表示当前使用内容，两者粒度不同。
      // 娱乐类软件无论分数高低均应拦截。可用于办公的软件（Word、记事本、浏览器）
      // 不应判为娱乐类，归入中性类别，由内容抽样处理。
      if (co && co.cat === 'entertainment') {
        rule = ENT_RULE;
        aiHit = { ...co, d: undefined, cat: 'entertainment' };
      // 两道门槛均使用大于等于。门槛比较在此处与 sampling.mjs 的 blocking 中
      // 必须保持一致。
      } else if (!(co && co.cat === 'system')
                 && v && v.d != null && v.c >= lists.windowConfFloor
                 && v.d >= lists.windowScoreFloor) {
        // system 类别不检查分数（含 AI 判定但未经确认的）：
        // 系统工具（文件资源管理器、任务管理器）误拦截的代价高于漏拦截。
        rule = AI_RULE;
        // 卡片依据类别决定是否自动解除，类别从程序类别表获取，不从窗口结论复制。
        aiHit = { ...v, cat: (co && co.cat) || '' };
      }
    }
    if (!rule) {
      const queued = watchUnknown(rec, target, lists);   // 未判定窗口：停留足够时间后才上报
      // 未命中规则时同样写入流水，并区分"从未判定"与"已判定但未达门槛"：
      // 合并为"未命中规则"会使已命中缓存的情况被误认为持续重新判定。
      const v = rec ? aiVerdicts.get(windowKey(rec.app, rec.cls, rec.title)) : null;
      const co2 = rec ? aiCoarse.get(coarseKey(rec.app)) : null;
      let label;
      // 判断一行是否有结论不能只看细缓存分数：系统软件与微信身份基线的结论来自
      // 粗缓存或规则，不包含 d/c；system 确定后细层不再抽样。
      // 因此各分支同时带上结论来源（by / cat / vat），界面据此判断是否存在结论。
      // 系统分支的 by 固定写 coarse，不使用 co2.by：co2.by 可能为 user，
      // 界面会将其显示为可设永久有效，而粗缓存类别为程序级，没有可操作的细条目。
      let cBy = '', cCat = '', cVat = 0, cPend = false;
      // 分数与判据来源跟随细缓存结论：先写入细缓存的 by/vat，
      // 需要覆盖的分支（如无分数的系统类别）在此基础上覆盖。
      if (v && v.d != null) { cBy = v.by; cVat = Number(v.at) || 0; }
      if (co2) cCat = co2.cat;
      // 类别来源单独记录，显示在「软件类别」列（如"中性（微信身份基线）"）。
      // by 只表示结论本身的建立方式，不记录类别来源。
      const cCatBy = co2 ? (co2.by || '') : '';
      // 未判或特殊放行的结构化原因（口径见 dev/数据字段总表.md §2.3）。
      // 与 label 一同确定；下游不解析 label 中的中文文本。
      let dWhy = '';
      // 按确定性从高到低判断
      if (co2 && co2.by === 'builtin') {
        label = '微信身份基线：中性 —— 放行，是否分心由内容抽样判定';
        // 结构化原因：Day 据此识别"身份基线 = 中性"。
        dWhy = 'identity-neutral';
        // 不将 builtin 写入 cBy：类别来源已由 cCatBy 携带。
        // 细缓存无该窗口结论时 cBy 为空，界面「判据来源」显示为空。
      }
      else if ((v && v.basisWhy === 'user-appeal') || (co2 && co2.basisWhy === 'user-appeal')) {
        // 申诉采纳：缓存条目的依据字段为申诉，用于区分人工改判与模型结论。
        label = '申诉采纳 —— 按你的改判结论';
        dWhy = 'appeal';
      }
      else if (isInstallerWindow(rec.app, rec.cls, rec.title)) {
        // 安装/卸载程序：按中性处理，不进入模型判定。
        label = '安装 / 卸载程序 —— 按中性处理，不进模型';
        dWhy = 'installer';
      }
      else if (co2 && co2.cat === 'system') {
        label = co2.pending
          ? '判定为系统软件（待确认）—— 按系统软件处理，不拦截'
          : '系统软件（已人工确认）—— 永不拦截';
        dWhy = 'sys-app';
        // 系统类别覆盖细缓存结论：该类窗口不抽样，无分数，来源为粗缓存类别。
        cBy = 'coarse'; cCat = co2.cat; cVat = Number(co2.at) || 0;
        // 单独记录"未确认"标记：该类别按系统软件处理，但未经用户确认。
        // 缺少该标记时，界面无法区分已确认与未确认的系统类别。
        cPend = !!co2.pending;
      }
      else if (v && v.d != null) {
        label = '已有判定，未达门槛（' + v.d + '/' + v.c + '）';
        // 结构化原因：有分数但未达门槛，按低分放行处理。
        dWhy = 'low-conf';
      }
      else if (co2) {
        label = '仅有程序类别（' + catCn(co2.cat) + '），尚未判定窗口内容';
        // 结构化原因：仅有粗层类别，无内容结论。
        // Day 仅将类别为中性者按中性计入。
        dWhy = 'cat-only';
      }
      else { label = '未命中规则与名单，判定尚未返回'; dWhy = 'pending'; }
      label += catHint(co2);
      // 微信身份基线（见 window-judge.mjs 的 BUILTINS）由规则确定，不是 AI 判定；
      // 其中性类别是初始值，是否分心由内容抽样决定。
      // 娱乐类不比较把握，命中即拦截；办公学习类同样按 d/c 两道门槛判断。
      //
      // 无标题窗口不写入流水：身份键由进程、类名与标题组成，标题为空时无法判定；
      // 任务栏、任务切换浮层等窗口会产生大量无结论记录。
      // watchUnknown 开头同样以 !rec.title 拦截。
      if (rec && rec.title) {
        // 分数与把握需一并携带：存在结论但未达门槛时，两列不应为空。
        // 有类别或分数即视为有结论（缓存命中），动作依据来自缓存；
        // 规则名单未命中且缓存无数据时视为无结论。
        const hasVerdict = !!(v && v.d != null) || !!cCat;
        // 「判定中」仅在确实入队时记录：短暂出现的窗口（开始菜单、通知中心等）
        // 停留时间不足 windowAskMs，不会上报，记录会使其显示为长期无结论。
        // 存在结论的情况（未达门槛、系统软件、身份基线、仅有类别）每次都记录，
        // 它们是"未显示遮罩"的解释。
        if (hasVerdict || queued) {
          // 依据统一由 windowBasisOf() 按对照表生成。
          // dWhy 仅用于 label 与展示字段，不参与依据构造。
          const bits = windowBasisOf({ rec, verdict: v, coarse: co2, queued });
          if (bits) {
            reportDecision(rec, target, bits, {
              action: 'pass',
              d: v && v.d, c: v && v.c, cat: cCat, catBy: cCatBy,
              r: v && v.r, pend: cPend,
            });
          }
        }
      }
      // 判定对象为被遮窗口且规则与 AI 均不再拦截时撤罩（结论过期、冷静期结束、申诉改判）。
      // 判定对象为其他窗口时不改变遮罩。
      if (rec && rec.hwnd === maskHwnd) hideMask('被拦窗口的结论已经不成立（规则/AI 都不再拦它）');
      return;
    }

    // 类别来源：下方两条放行路径同样需要，提前计算。
    const coNow = aiCoarse.get(coarseKey(rec.app));

    // ── 「本次放行」（遮罩卡片出口，切走即作废）──
    if (releasedOnce === target) {
      // 动作记为 mask-release：结论仍应拦截，由用户选择放行。
      // 无标题窗口不写入流水。
      if (rec && rec.title) {
        reportDecision(rec, target, windowBasisOf({ rec, releasedOnce: true }),
          { action: 'mask-release',
            cat: coNow ? coNow.cat : '', catBy: coNow ? (coNow.by || '') : '' });
      }
      if (rec.hwnd === maskHwnd) hideMask('用户按了「本次放行」');   // 判的才作数（见上面那条说明）
      return;
    }

    const st = await getStateCached(target);
    if (st && st.tempLeftMs > 0) {
      // 临时放行期间仍需记录一行：直接返回会使放行时段内无任何运行日志记录。
      // 理由文本不包含剩余分钟数：数值变化会导致签名变化，去重失效。
      if (rec && rec.title) {
        // 此处 rule 已成立（结论为拦截），但处于临时放行期内。
        // 动作记为 mask-release：pass 仅用于不拦截的正常放行，
        // 定时放行与「本次放行」均属于用户放行。
        reportDecision(rec, target, windowBasisOf({ rec, tempRelease: true }),
          { action: 'mask-release',
            cat: coNow ? coNow.cat : '', catBy: coNow ? (coNow.by || '') : '' });
      }
      // 仅在判定对象为被遮窗口时撤罩：否则切换至处于临时放行期的窗口时，
      // 会连带撤销被遮窗口的遮罩。
      if (rec.hwnd === maskHwnd) hideMask('这个窗口在临时放行期内');
      return;
    }

    // ── 两个总开关 ───────────────────────────────────────────────────
    // 开关由 /api/pass 的返回提供（maskOn / observeOn）。
    //   · 判定引擎关闭：不执行判定，也不显示遮罩；
    //   · 自动拦截关闭：照常判定与记录结论，不显示遮罩。
    // 已显示的遮罩在此撤下，否则关闭开关后遮罩会持续存在。
    if (st && (st.maskOn === false || st.observeOn === false)) {
      if (rec.hwnd === maskHwnd) hideMask(st.maskOn === false ? '自动拦截已关闭' : '判定引擎已关闭');
      // 自动拦截关闭但结论应拦截时记录 mask-off。
      // 判定引擎关闭时不记录：该状态为休眠，归入 Day 的 off。
      // 记录经由 reportDecision 去重。
      if (st.maskOn === false && st.observeOn !== false && rule && rec && rec.title) {
        reportDecision(rec, target, maskBasis(rule, aiHit), {
          action: 'mask-off',
          d: aiHit ? aiHit.d : undefined,
          c: aiHit ? aiHit.c : undefined,
          cat: aiHit ? aiHit.cat : undefined,
          catBy: coNow ? (coNow.by || '') : '',
          r: aiHit ? aiHit.r : undefined,
        });
      }
      return;
    }

    // 服务不可达时仍显示遮罩，并在卡片上标注"配额查询异常"。
    // 遮罩是已得出的判定结论，配额只决定放行方式，通道故障不撤销结论。
    const st2 = st || { used: {}, quotaErr: true };
    // 倒计时使用服务返回的剩余秒数，不自行计数（见 coolLeftOf）。
    st2.coolLeftS = await coolLeftOf(windowKey(rec.app, rec.cls, rec.title));
    st2.cat = aiHit ? aiHit.cat : '';        // 娱乐类不会自动解除

    // 「关闭这个窗口」后的免打扰：系统确认框可能仍在显示，期间不重新显示遮罩。
    // 比较时使用顶层窗口：被遮窗口可能是子窗口，下一轮采样取得的是其父窗口。
    if (maskSuppressUntil && Date.now() >= maskSuppressUntil) {
      maskSuppressHwnd = 0;
      maskSuppressUntil = 0;
    }
    if (maskSuppressHwnd && Date.now() < maskSuppressUntil
        && ((rec.hwnd && rootOf(rec.hwnd)) || rec.hwnd)
           === ((rootOf(maskSuppressHwnd)) || maskSuppressHwnd)) {
      if (maskHwnd === rec.hwnd) hideMask('用户点了「关闭这个窗口」，短时间内不再盖');
      return;
    }

    // 类别来源已在上面计算（本次放行与临时放行路径同样使用）
    showMask(rec, rule, target, st2, aiHit);
    // 无标题窗口不写入流水：菜单与浮层标题可能为空，身份键第三段为空串，
    // Day 判块时无法对应。遮罩照常显示。
    if (rec && rec.title) {
      reportDecision(rec, target, maskBasis(rule, aiHit), {
        action: 'mask',
        d: aiHit ? aiHit.d : undefined,
        c: aiHit ? aiHit.c : undefined,
        cat: aiHit ? aiHit.cat : undefined,
        catBy: coNow ? (coNow.by || '') : '',
        r: aiHit ? aiHit.r : undefined,
      });
    }
  } finally {
    // 自适应采样：最近发生移动时使用快档，停止移动后回落。
    nextDelay = (Date.now() - lastMoveAt < SETTLE_MS) ? FAST_MS : SLOW_MS;
    lastTickCost = Date.now() - tStart;   // 供主循环心跳输出
    busy = false;
  }
}

// ── 遮罩页面上报的日志 ──────────────────────────────────────────────
// 遮罩页面通过 IPC 写入诊断日志（见 preload.cjs 的 sendLog）。
// 使用 on 而非 handle：单向消息，页面不等待回执。
ipcMain.on('mask:log', (_e, msg) => {
  const s = String(msg || '');
  diagLog('页面  ' + s.slice(0, 200));
  // 渲染耗时：页面报告遮罩绘制完成的时刻减去窗口显示时刻。
  // 仅记录首次渲染：位置变化时的 onRect 不计入。
  // 正常为几十毫秒；达到数百毫秒表示延迟出现在渲染侧，与抓屏和模型无关。
  if (maskShownAt && s.indexOf('onRect') === 0) {
    const ms = Date.now() - maskShownAt;
    diagLog('遮罩      渲染耗时 ' + ms + 'ms（窗口显示 → 页面画完布）');
    // 上报服务：该数据仅外壳可取得，判定详情页依赖它显示渲染耗时。
    // 上报失败不影响遮罩，因此不等待结果。
    try {
      fetch(SERVICE + '/api/mask-render', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ts: Date.now(), ms }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => { /* 服务未运行，诊断不影响遮罩 */ });
    } catch { /* 同上 */ }
    maskShownAt = 0;
  }
});

// ── 限额提醒窗口的出口 ─────────────────────────────────────────────
ipcMain.on('limit-alert:close', () => closeLimitAlertWin());
ipcMain.on('limit-alert:minimize', () => {
  if (limitAlertWin && !limitAlertWin.isDestroyed()) limitAlertWin.minimize();
});
ipcMain.on('limit-alert:open-limits', () => {
  // 先清掉待跳转事项：showMainWindow 触发 focus 时会把 pending 的
  // ext-lost / timeline-off 发给页面，覆盖本次「打开用量与限额」，表现为跳到设置页。
  attentionKind = '';
  closeLimitAlertWin();
  showMainWindow();
  openUsageLimitsInMain();
});
ipcMain.on('limit-alert:resize', (_e, h) => {
  if (!limitAlertWin || limitAlertWin.isDestroyed()) return;
  const n = Math.round(Number(h) || 0);
  if (n < 160) return;
  limitAlertWin.setContentSize(480, Math.min(820, n));
  limitAlertWin.center();
});
// 主界面保存限额后立即同步，避免等待下一轮轮询
ipcMain.on('limits:changed', () => { syncLimitAlert(); });

ipcMain.handle('pass:use', async (_e, { kind, target }) => {
  if (DEMO) {                       // 演示模式不消耗配额
    console.log('  演示：按了「' + kind + '」target=' + JSON.stringify(target) + ' ——不调服务');
    hideMask('演示：按了出口');
    return { ok: true, demo: true };
  }
  // 定时放行按进程记录：target 为 targetKey（进程·标题），取 `·` 前的部分归一化为进程键，
  // 与判定时 releaseKey(rec) 使用同一规则。
  // once 保持窗口级：仅放行当前内容，切走即作废。
  const storeTarget = kind === 'once' ? target : normApp(String(target || '').split('·')[0]);
  const r = await usePass(kind, storeTarget);
  if (r && !r.error) {
    if (kind === 'once') releasedOnce = target;
    stCache.clear();   // 配额已变化，清除缓存，避免下一轮读取旧状态
    hideMask('用户按了出口「' + kind + '」，配额已经扣了');   // 放行成功后立即撤罩
  }
  return r || { error: '没有回应' };
});

ipcMain.handle('pass:state', async (_e, target) => getState(target));

// 遮罩上的「关闭这个窗口」：用户点击窗口关闭按钮时，系统的"确认关闭"对话框
// 会被置顶遮罩压住，无法完成操作。
//
// 流程：
//   ① 向顶层窗口发送 WM_CLOSE，等待最多 2 秒；
//   ② 未关闭（程序忽略 WM_CLOSE）时直接强制结束进程（TerminateProcess）；
//   ③ 进程结束后撤罩。强制结束失败（提权进程，错误码 5）时保留遮罩，由用户手动关闭。
// 强制结束作用于整个进程：该程序所有窗口一并关闭，未保存内容会丢失。
// 该行为不提供二次确认。
// 遮罩上的申诉额度弹窗 → 打开主界面的「用量与限额」
ipcMain.handle('mask:open-limits', async () => {
  attentionKind = '';      // 同上：避免 focus 时的待处理跳转覆盖本次目标
  showMainWindow();
  openUsageLimitsInMain();
  return { ok: true };
});

ipcMain.handle('mask:close-target', async () => {
  const hwnd = maskHwnd;
  if (!hwnd) { hideMask('「关闭这个窗口」时已经没有目标窗口'); return { ok: true, err: 0 }; }
  // ① 句柄可能已被回收给其他窗口（判据同撤罩）：此时不发送关闭消息。
  const recycled = (maskCls && windowClass(hwnd) !== maskCls)
    || (maskPid && windowPid(hwnd) !== maskPid)
    || (maskUd && windowUserData(hwnd) !== maskUd);
  // ② WM_CLOSE 必须发送到顶层窗口：被遮窗口常为子窗口（Qt / Chromium 客户区），
  //    子窗口收到 WM_CLOSE 不做处理，关闭操作不会生效。
  const root = rootOf(hwnd) || hwnd;
  const pid0 = recycled ? 0 : windowPid(root);

  let closed = recycled;
  let postErr = 0;
  if (!closed) {
    const r = postClose(root);
    postErr = r.err;
    if (r.ok) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        await new Promise(res => setTimeout(res, 100));
        if (!isWindow(root) || (pid0 && windowPid(root) !== pid0)) { closed = true; break; }
      }
    }
  }
  // ③ 未关闭或系统拒收时，直接结束进程。
  let killErr = 0, viaKill = false;
  if (!closed) {
    const kr = terminatePid(pid0);
    killErr = kr.err;
    if (kr.ok) {
      viaKill = true;
      // 等待进程退出（最多 1.5 秒）后再撤罩，避免窗口仍显示时移除遮罩
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await new Promise(res => setTimeout(res, 50));
        if (!isWindow(root)) break;
      }
      closed = true;
    }
  }
  diagLog('关闭目标  被拦=' + hwnd + '　顶层=' + root + '　pid=' + (pid0 || '-')
    + '　' + (recycled ? '句柄已回收，按已关闭处理'
          : viaKill ? '没有自行关闭，已强制结束进程'
          : closed ? '已投递 WM_CLOSE，窗口已关闭'
                   : '关闭与强制结束都失败（err=' + (killErr || postErr) + '）'));
  // ④ 关闭成功时撤罩；两种方式均失败（提权进程）时保留遮罩。
  if (closed) {
    maskSuppressHwnd = hwnd;
    maskSuppressUntil = Date.now() + 15000;   // 系统确认框可能还需再次确认
    hideMask(recycled ? '用户点了「关闭这个窗口」，但目标窗口已经不在了'
      : viaKill ? '用户点了「关闭这个窗口」：强制结束了进程 pid=' + pid0
                : '用户从遮罩点了「关闭这个窗口」');
  }
  return { ok: closed, err: closed ? 0 : (killErr || postErr) };
});

// ── 遮罩上的申诉 ─────────────────────────────────────────────────────
//
//  申诉请求经 IPC 转发，不在遮罩页面内直接发起：遮罩页以 file:// 加载，
//  向 127.0.0.1 发起请求属跨域，本地服务不返回 CORS 头，浏览器会拦截。
//  主进程为 Node 环境，不受该限制；放行配额同样经此路径。
//
//  面板打开期间主循环整轮跳过（见 tick 开头），关闭时恢复不可聚焦；
//  否则遮罩会持续抢焦点，识别循环无法读取真正的前台窗口。

// 申诉额度预检：点击「申诉」时先查询服务，额度耗尽时不打开表单。
ipcMain.handle('appeal:cap', async () => {
  try {
    const r = await fetch(SERVICE + '/api/appeal-cap', { signal: AbortSignal.timeout(2000) });
    return await r.json();
  } catch { return null; }
});

ipcMain.handle('appeal:open', async () => {
  if (!mask || mask.isDestroyed()) return { ok: false, error: '遮罩窗口不在' };
  appealOpen = true;
  // 面板停留时间不计入遮罩冷静期：否则长时间填写后取消，冷静期已结束、结论被清除，
  // 面板关闭后遮罩直接放行。清除起点后，面板关闭的第一轮 tick 会重新上报 mask 并重新计时。
  if (maskWinKey) {
    fetch(SERVICE + '/api/window-cool-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: maskWinKey }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => { /* 服务未运行，面板仍可打开 */ });
  }
  try {
    mask.setFocusable(true);
    mask.focus();                    // 主动聚焦，避免用户需先点击输入框才能输入
  } catch (e) {
    return { ok: false, error: '打不开申诉面板：' + (e && e.message) };
  }
  return { ok: true };
});

ipcMain.handle('appeal:close', async () => {
  appealOpen = false;
  capBusy = false;
  capCtl = null;
  try {
    if (mask && !mask.isDestroyed()) {
      mask.setFocusable(false);
      mask.blur();                   // 将焦点交还被拦窗口
    }
  } catch { /* 窗口已销毁 */ }
  // 申诉采纳后直接撤罩，不等待主循环判定：
  // 撤罩判据要求当前判定对象为被遮窗口，而申诉面板会抢占前台，
  // 关闭后前台也常停留在遮罩或其他窗口，被遮窗口不会再成为判定对象，
  // 遮罩会持续到冷静期结束。面板已显示结果，此时撤罩不影响阅读。
  if (appealAcceptedFor && appealAcceptedFor === maskWinKey && maskHwnd) {
    hideMask('申诉改判放行（' + appealAcceptedFor.split('\u0000')[0] + '）');
  }
  appealAcceptedFor = '';
  return { ok: true };
});

ipcMain.handle('appeal:submit', async (_e, body) => {
  try {
    const r = await fetch(SERVICE + '/api/window-correct', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(120000),   // 要过一遍读图模型，给足时间
    });
    const j = await r.json();
    // 采纳时记录改判的窗口键，面板关闭（mask.html 在 2.5 秒后关闭）时撤罩。
    // 驳回时清空上一次的采纳标记。
    appealAcceptedFor = (j && j.accepted) ? String((body && body.key) || '') : '';
    return j;
  } catch (e) {
    appealAcceptedFor = '';
    return { error: '无法连接 Foxus 本地服务，请确认 Foxus 正在运行后再发起 AI 申诉。' };
  }
});

// 遮罩不提供「加进一律放行的名单」：该操作是进程级白名单，放在申诉面板中语义不清。
// 名单配置位于 时间线页 › Desktop observer › 黑白名单；
// 遮罩仅提供「今天先放它走（3 分钟）」等临时出口。

/**
 * 截取被拦窗口的当前画面，作为申诉证据。
 *
 * 截图前重新校验以下条件，任一不满足即返回对应原因：
 *   ① 被拦窗口存在且未最小化；
 *   ② 前台为目标窗口或遮罩自身；
 *   ③ 裁剪范围使用目标窗口当前矩形，不使用遮罩的旧矩形。
 * 截图对象错误会产生可用于申诉的无效证据。
 *
 * 不使用 grab-text.ps1：该脚本用于读取文字，会执行 UIA 与 OCR，耗时 1~3 秒，
 * 此处仅需图像。
 */
async function captureBlocked() {
  const rec = maskHwnd ? rectOf(maskHwnd) : null;
  if (!rec || rec.min) return { code: 'closed' };
  const self = selfHwnd();
  const fg = foregroundHwnd();
  if (fg && fg !== maskHwnd && fg !== self) return { code: 'switched' };
  const r = toRect(rec);                       // DIP，与遮罩摆位使用同一套计算
  if (r.width < 8 || r.height < 8) return { code: 'no-picture' };
  try {
    const disp = screen.getDisplayMatching({ x: r.x, y: r.y, width: r.width, height: r.height });
    const ph = { x: Math.round(disp.bounds.x * CALIB), y: Math.round(disp.bounds.y * CALIB),
                 w: Math.round(disp.bounds.width * CALIB), h: Math.round(disp.bounds.height * CALIB) };
    const sources = await desktopCapturer.getSources({
      types: ['screen'], thumbnailSize: { width: ph.w, height: ph.h },
    });
    const src = sources.find(s => String(s.display_id) === String(disp.id)) || sources[0];
    if (!src || !src.thumbnail || src.thumbnail.isEmpty()) return { code: 'no-picture' };

    // 截图实际尺寸可能与请求尺寸不同（系统按需缩放），需按比例换算裁剪框
    const full = src.thumbnail;
    const g = full.getSize();
    const kx = g.width / ph.w, ky = g.height / ph.h;
    let cx = Math.round((Math.round(r.x * CALIB) - ph.x) * kx);
    let cy = Math.round((Math.round(r.y * CALIB) - ph.y) * ky);
    let cw = Math.round(r.width * CALIB * kx);
    let ch = Math.round(r.height * CALIB * ky);
    cx = Math.max(0, Math.min(cx, g.width - 1));
    cy = Math.max(0, Math.min(cy, g.height - 1));
    cw = Math.max(1, Math.min(cw, g.width - cx));
    ch = Math.max(1, Math.min(ch, g.height - cy));
    if (cw < 8 || ch < 8) return { code: 'no-picture' };

    let out = full.crop({ x: cx, y: cy, width: cw, height: ch });
    // 缩放到宽 1400 像素以内：原图 base64 编码后约数兆，接近服务端请求体上限；
    // 送模型按图计费。JPEG q88 可保证屏幕文字清晰。
    const os2 = out.getSize();
    if (os2.width > 1400) out = out.resize({ width: 1400 });
    return { dataUrl: 'data:image/jpeg;base64,' + out.toJPEG(88).toString('base64') };
  } catch (e) {
    console.log('  [截图] 裁剪失败：' + ((e && e.message) || e));
    return { code: 'no-picture' };
  }
}

ipcMain.handle('capture:start', async () => {
  const win = mask;
  if (!win || win.isDestroyed()) return { ok: false, code: 'no-picture' };
  if (capBusy) return { ok: false, code: 'busy' };
  // 每次拦截仅允许一次（取消同样计入），见 capUsedFor 的说明。
  if (maskWinKey && capUsedFor === maskWinKey) {
    return { ok: false, code: 'used' };
  }
  const lists = readDesktopLists();
  const app = normApp(maskApp);
  // 「禁止截图的程序」名单（银行、密码管理器等）在此同样生效：
  // 列入名单的程序不截图，与抽样规则一致。
  if (app && lists.captureDeny.includes(app)) {
    return { ok: false, code: 'deny-app' };
  }
  capUsedFor = maskWinKey;
  capBusy = true;
  capCtl = { cancel: false, snap: false };
  const ctl = capCtl;
  try {
    // 倒计时期间遮罩全程覆盖，被拦窗口不可见、不可操作，用户只能取消。
    // 计时结束后隐藏遮罩一瞬完成截图并立即恢复，避免提供反复查看分心内容的入口。
    win.webContents.send('mask:capture', { phase: 'countdown', seconds: CAP_SECONDS });
    // 倒计时的规则（暂停 / 立即截 / 取消）在共用模块里，网页端走的是同一个 tick()
    let remain = CAP_SECONDS * 1000;
    while (remain > 0) {
      await new Promise(r => setTimeout(r, 1000));
      // capBusy 为 false 表示面板关闭或遮罩撤下，立即终止倒计时
      if (!capBusy) {
        win.webContents.send('mask:capture', { phase: 'cancel' });
        return { ok: false, code: 'cancel' };
      }
      const t = AC.tick(remain, 1000, { want: ctl.cancel ? 'stop' : (ctl.snap ? 'now' : '') });
      if (t.action === 'cancel') {
        win.webContents.send('mask:capture', { phase: 'cancel' });
        return { ok: false, code: 'cancel' };
      }
      remain = t.remainMs;
      if (t.action === 'snap') break;
      win.webContents.send('mask:capture', { phase: 'tick', left: AC.secondsLeft(remain) });
    }
    // 截图前短暂隐藏遮罩，避免遮罩出现在截图中；时长与网页端共用。
    win.hide();
    await new Promise(r => setTimeout(r, AC.SHUTTER_HIDE_MS));
    const got = await captureBlocked();
    if (mask && !mask.isDestroyed()) mask.showInactive();
    win.webContents.send('mask:capture',
      got.dataUrl ? { phase: 'done', image: got.dataUrl }
                  : { phase: 'done', code: got.code });
    return { ok: true };
  } finally {
    capBusy = false;
    capCtl = null;
  }
});

// 倒计时小条上的按钮：立即截图 / 取消
ipcMain.handle('capture:snap', async () => { if (capCtl) capCtl.snap = true; return { ok: true }; });
ipcMain.handle('capture:cancel', async () => { if (capCtl) capCtl.cancel = true; return { ok: true }; });

// ── owner 探针 ──────────────────────────────────────────────────────
// 仅验证遮罩的 owner 语义，不启动服务、不打开主窗口、不执行正式判定。
// 必须位于单实例锁之前：正式 Foxus 通常正在运行，获取不到锁时进程会直接退出。
if (PROBE_OWNER) {
  // 使用独立 userData 目录：否则会与正在运行的 Foxus 争用同一份 Chromium 缓存，
  // 并修改正式的 session/cache。
  app.setPath('userData', path.join(app.getPath('temp'), 'focus-probe-owner'));
  // 该行最先输出，用于确认参数已传入；未输出通常表示启动时没有携带参数。
  console.log('');
  console.log('  [探针] --probe-owner 生效了，正在准备…');
  app.whenReady().then(async () => {
    useUtf8Console();
    try {
      const { runOwnerProbe } = await import('./probe-owner.mjs');
      const v = PROBE_OWNER.indexOf('=');
      await runOwnerProbe(v >= 0 ? PROBE_OWNER.slice(v + 1) : '');
    } catch (e) {
      console.log('  探针出错：' + ((e && e.stack) || e));
    }
    app.quit();
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // 已有实例在运行，本实例被单实例锁拦截。将已有实例的窗口置前，
    // 否则双击后无可见响应，且新版本实际未启动。
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
    console.log('  已经有一个在跑了（版本 ' + TAG + '）—— 把它提到前面来了。');
    console.log('  要用新版就先把它关掉，再重新启动。');
  });
  app.whenReady().then(async () => {
    // 首先设置控制台编码为 UTF-8：否则中文日志输出为乱码；
    // 启动脚本中的 chcp 会被 Electron 重置，不可依赖。
    useUtf8Console();
    registerUpdateIpc();

    // 初始化遮罩诊断流水：按天一个文件，保留 7 天，启动时不截断当天日志。
    // 该文件用于无控制台启动时的问题定位，见 diagPath 与 diagLog。
    try { diagPath(); sweepDiagLogs(); } catch { /* 初始化失败时仅使用 console 输出 */ }

    // 输出坐标标定结果，用于排查遮罩位置错误
    let first = null;
    try { first = sample(); } catch { /* 无前台窗口不影响启动 */ }
    const cal = calibrate(first);

    console.log('');
    console.log('  Foxus 桌面端   ' + TAG);
    console.log('  ───────────────────────────────────────────');
    console.log('  共用规则   ' + SHARED);
    console.log('  共用配额   ' + SERVICE + '/api/pass');
    console.log('  放行出口   ' + R.PASS_KINDS.length + ' 个');
    console.log('  坐标标定   采集到的屏幕宽 ' + cal.physW + ' ÷ Electron 的 DIP 宽 ' + cal.dipW
      + ' = ' + cal.calib + (DEMO_RECT ? '（演示矩形按 DIP 给，固定 1）' : ''));
    console.log('  遮罩摆法   窗口跟着被拦窗口走（setBounds），顶部留缝见 README');
    console.log('  遮罩靠什么站上去   owner → 插到它正上方 → 全局置顶（逐级退，实测见 app/probe-owner.mjs）');
    console.log('  遮罩诊断流水       ' + (diagFile || '（写不进去）'));
    if (first) {
      const d = screen.getPrimaryDisplay();
      console.log('  显示器     size ' + JSON.stringify(d.size) + '　bounds ' + JSON.stringify(d.bounds)
        + '　scaleFactor ' + d.scaleFactor + '　workArea ' + JSON.stringify(d.workArea));
      console.log('  采集侧     scr ' + first.scr_w + 'x' + first.scr_h
        + '　监控区 ' + first.mon_w + 'x' + first.mon_h + '　dpi ' + first.dpi + '　scale ' + first.scale);
    }

    // 演示模式仅验证遮罩几何与按钮，不启动服务、不打开界面
    if (!DEMO) {
      const ok = await ensureService();
      if (!ok) {
        // 冲突/启动失败时已经在 ensureService 里弹过提示；不打开主界面，
        // 避免把另一个数据根或一个连不上的页面显示出来。
        console.log('  ⚠ 本地服务不可用，本次不打开主界面。');
        app.quit();
        return;
      }
      openMainWindow();
      ensureTray();       // 托盘：关窗口之后还能把它叫回来，也是唯一能退出的入口
      // 更新检查（F7）：开发态跳过自动检查，托盘手动入口仍可用。
      if (app.isPackaged) {
        updateEvaluate();
        powerMonitor.on('resume', updateEvaluate);
      }
      // 开机自启：启动时仅补写，不删除。
      //   · 设置已开启、系统未开启 → 补写；
      //   · 设置已开启、快捷方式仍指旧安装目录（覆盖安装或换过目录）→ 重写；
      //   · 设置已关闭、系统仍开启 → 不修改。该启动项可能是用户自行添加的，
      //     仅在设置页明确取消勾选时删除。
      // 系统状态使用 loginItemEnabled 判断（.lnk 存在且未被标记为关闭）。
      if (autostartWanted()) {
        const t = autostartTarget();
        if (!loginItemEnabled() || !loginItemMatches(t.exe, t.args, t.workDir)) {
          applyAutostart(true);
        } else if (app.isPackaged && !installerRegistrationMatches(process.execPath, INSTALL_ROOT)) {
          // 安装登记里的路径同样会因换目录而过期；只在需要时补齐。
          ensureInstallerRegistration({ exe: process.execPath, installDir: INSTALL_ROOT });
        }
      }
      // 无条件清除旧版写入注册表的启动项（HKCU\...\Run）。
      // 仅在 applyAutostart 中清除不够：启动文件夹已存在且注册表仍保留旧值的情况下，
      // 两边都不触发清除，会导致启动两次。
      if (clearLegacyRunKey()) {
        console.log('  · 清掉了注册表里那条老的启动项（现在走启动文件夹）');
      }
      // 旧版本由应用自己写过 `Uninstall\Foxus`，与安装器的登记重复；
      // 「已安装的应用」里会出现两个 Foxus（2026-12-12 用户报）。启动时清除。
      if (app.isPackaged && removeLegacyAppRegistration()) {
        console.log('  · 清掉了应用自己建的那条重复安装登记');
      }
      // 每 5 秒与设置同步一次，并处理"打开系统设置页"待办。
      // 仅在状态不一致时写入系统，避免频繁触发安全软件。
      syncAutostart();
      setInterval(syncAutostart, 5000).unref();
      refreshTable();     // 把"判过的窗口"整张表装进内存（不装的话头几分钟什么都拦不住）
      // 刷新间隔为 TABLE_REFRESH_MS：后台新结论需尽快在桌面端生效。
      // 每次刷新为本机 HTTP 请求并重建两张 Map，当前表规模为数十条，开销可忽略。
      setInterval(refreshTable, TABLE_REFRESH_MS).unref();
      checkPendingNotice();
      setInterval(checkPendingNotice, 60000).unref();
      syncLimitAlert();
      setInterval(syncLimitAlert, LIMIT_ALERT_POLL_MS).unref();
      // 外壳心跳：每 30 秒通知服务进程存活。
      // 判定与上报均在外壳进程的主循环中执行，外壳停止时桌面端完全不再判定，
      // 且界面上无直接表现。「判定详情」页显示最近一次心跳时间。
      // 抽样运行在服务进程中，不依赖外壳心跳。
      const heartbeat = () => {
        fetch(SERVICE + '/api/app-alive', { method: 'POST', signal: AbortSignal.timeout(2000) })
          .catch(() => { /* 服务未运行也继续，心跳不在判定路径 */ });
      };
      heartbeat();
      setInterval(heartbeat, 30000).unref();
    }

    console.log('  关掉主窗口只是收起来（拦截照常跑）—— 要真退出，右键托盘图标选「退出」'
      + (DEMO ? '；演示模式没有主窗口，关掉这个控制台即停' : '') + '。');
    console.log('');

    // 将系统定时器精度从默认 15.6 毫秒提升到 1 毫秒：否则 setTimeout(33) 实际约 46 毫秒
    // 才触发，影响跟随精度（见 win32.mjs）。退出时恢复。
    console.log('  定时器精度  '
      + (useHighResTimer() ? '已提到 1 毫秒（退出时恢复）' : '⚠ 没提上去，跟随会比预期慢'));

    // 预热遮罩窗口：首次拦截需创建窗口并加载页面（约 0.9 秒，见「渲染耗时」）。
    // 启动时预先创建隐藏窗口，首次拦截只执行摆位与状态推送。创建失败时退回懒创建。
    try { ensureMask(); } catch { /* 退回懒创建 */ }

    // 每轮结束后按 nextDelay 决定下一轮间隔（在 tick 末尾计算）。
    // tick 的异常必须在此捕获：未捕获异常会终止循环，遮罩不再出现且无日志。
    (async function loop() {
      try {
        await tick();
      } catch (e) {
        console.log('  ⚠ 这一轮出错，跳过（后面照常）：' + (e && e.stack || e && e.message || e));
      }
      setTimeout(loop, nextDelay);
    })();
  });
  app.on('window-all-closed', () => { /* 遮罩关闭不退出程序；主窗口通过 quit 退出 */ });
  // 退出前复位面板开发者开关：stopService() 使用同步 taskkill /F，
  // 服务终止后页面的 pagehide 请求无法送达，磁盘上会保留 panelDev: true。
  // 最多等待 500 毫秒，服务未响应时正常退出。
  let quitFlushed = false;
  let quitFlushing = false;
  const flushPanelDevOff = () => {
    // 服务身份没确认（冲突/启动失败）时不能往 8080 写：那可能是别人的数据根。
    if (!serviceVerified) return Promise.resolve();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 500);
    return fetch(SERVICE + '/api/browser-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panelDev: false }),
      signal: ctl.signal,
    }).catch(() => { /* 服务已终止，启动时复位兜底 */ }).finally(() => clearTimeout(t));
  };
  app.on('before-quit', (e) => {
    if (quitFlushed) { quitting = true; stopService(); restoreTimer(); return; }
    if (!serviceVerified) {
      // 没有可确认属于本数据根的服务：不写设置，直接退出。
      quitting = true;
      quitFlushed = true;
      stopService();
      restoreTimer();
      return;
    }
    e.preventDefault();
    quitting = true;
    if (quitFlushing) return;              // 清理已在进行
    quitFlushing = true;
    flushPanelDevOff().finally(() => { quitFlushed = true; app.quit(); });
  });
}
