// ============================================================================
//  Windows 后端：读取当前前台窗口的全部可观察属性
//
//  通过 koffi 调用 Win32，无需编译依赖（koffi 自带预编译二进制）。
//  接口与 PowerShell 版本一致，切换后端不影响分析代码。
//
//  该模块只读，不执行写操作，不访问网络。
// ============================================================================

import koffi from 'koffi';
import path from 'node:path';

export const name = 'win32';
export const platform = 'win32';

let A = null;                                    // 懒加载：非 Windows 平台导入时不应抛出异常

function init() {
  if (A) return A;
  const user32   = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const version  = koffi.load('version.dll');
  const winmm    = koffi.load('winmm.dll');

  const RECT = koffi.struct('RECT', { Left: 'int', Top: 'int', Right: 'int', Bottom: 'int' });
  const POINT = koffi.struct('POINT', { x: 'int', y: 'int' });
  const MONITORINFO = koffi.struct('MONITORINFO', {
    cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32',
  });
  const LASTINPUTINFO = koffi.struct('LASTINPUTINFO', { cbSize: 'uint32', dwTime: 'uint32' });

  A = {
    GetForegroundWindow:        user32.func('void *GetForegroundWindow()'),
    // 枚举顶层窗口（见 listWindows）—— 抓屏脚本找窗口走的也是这条 API
    EnumWindows:                user32.func('bool EnumWindows(void *cb, intptr_t p)'),
    GetWindowTextW:             user32.func('int GetWindowTextW(void *h, _Out_ uint16_t *buf, int n)'),
    GetClassNameW:              user32.func('int GetClassNameW(void *h, _Out_ uint16_t *buf, int n)'),
    GetWindowThreadProcessId:   user32.func('uint32 GetWindowThreadProcessId(void *h, _Out_ uint32 *pid)'),
    GetWindowRect:              user32.func('bool GetWindowRect(void *h, _Out_ RECT *r)'),
    GetClientRect:              user32.func('bool GetClientRect(void *h, _Out_ RECT *r)'),
    ClientToScreen:             user32.func('bool ClientToScreen(void *h, _Inout_ POINT *p)'),
    IsIconic:                   user32.func('bool IsIconic(void *h)'),
    IsZoomed:                   user32.func('bool IsZoomed(void *h)'),
    // 系统层判断窗口是否在屏幕上可见。
    // 该状态与 IsIconic（是否最小化）不同：窗口可被隐藏而非最小化，
    // 此时 IsIconic 为 false、句柄有效、矩形可获取，但窗口不在屏幕上显示。
    // 抓屏脚本的第一道筛选即为此项（probe-common.ps1 的 [Shot]::List）；
    // 缺少该字段时，无法从日志确认窗口是否实际可见。
    IsWindowVisible:            user32.func('bool IsWindowVisible(void *h)'),
    GetWindowLongPtrW:          user32.func('intptr_t GetWindowLongPtrW(void *h, int idx)'),
    GetDpiForWindow:            user32.func('uint32 GetDpiForWindow(void *h)'),
    GetLastInputInfo:           user32.func('bool GetLastInputInfo(_Inout_ LASTINPUTINFO *li)'),
    MonitorFromWindow:          user32.func('void *MonitorFromWindow(void *h, uint32 flags)'),
    GetMonitorInfoW:            user32.func('bool GetMonitorInfoW(void *m, _Inout_ MONITORINFO *mi)'),
    GetSystemMetrics:           user32.func('int GetSystemMetrics(int n)'),

    GetTickCount:               kernel32.func('uint32 GetTickCount()'),
    timeBeginPeriod:            winmm.func('uint32 timeBeginPeriod(uint32 ms)'),
    timeEndPeriod:              winmm.func('uint32 timeEndPeriod(uint32 ms)'),
    OpenProcess:                kernel32.func('void *OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    CloseHandle:                kernel32.func('bool CloseHandle(void *h)'),
    QueryFullProcessImageNameW: kernel32.func('bool QueryFullProcessImageNameW(void *h, uint32 flags, _Out_ uint16_t *buf, _Inout_ uint32 *size)'),

    GetFileVersionInfoSizeW:    version.func('uint32 GetFileVersionInfoSizeW(str16 file, _Out_ uint32 *handle)'),
    GetFileVersionInfoW:        version.func('bool GetFileVersionInfoW(str16 file, uint32 handle, uint32 len, _Out_ void *data)'),

    RECT, POINT, MONITORINFO, LASTINPUTINFO,
    _bufT: new Uint16Array(1024),
    _bufC: new Uint16Array(512),
    _bufP: new Uint16Array(2048),
  };
  return A;
}

// UTF-16 缓冲区 → JS 字符串（去除结尾 NUL）
function u16(buf, chars) {
  return Buffer.from(buf.buffer, buf.byteOffset, chars * 2).toString('utf16le').replace(/\0+$/, '');
}

// ---------------------------------------------------------------------------
// 进程信息：exe 完整路径与产品名（文件说明字段）
// 读取产品名需访问文件版本信息，开销较大，因此按 exe 路径缓存，每个程序仅读取一次
// ---------------------------------------------------------------------------
const descCache = new Map();

function processInfo(pid) {
  const a = init();
  const out = { app: null, path: null, desc: null };
  if (!pid) return out;

  const h = a.OpenProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, false, pid);
  if (!h) return out;                                     // 系统进程通常无法打开，属于正常情况
  try {
    const sz = [2048];
    if (a.QueryFullProcessImageNameW(h, 0, a._bufP, sz)) {
      out.path = u16(a._bufP, sz[0]);
      out.app = path.basename(out.path).replace(/\.exe$/i, '');
    }
  } finally {
    a.CloseHandle(h);
  }

  if (out.path) {
    const key = out.path.toLowerCase();
    if (descCache.has(key)) {
      out.desc = descCache.get(key);
    } else {
      out.desc = readFileDescription(out.path);
      descCache.set(key, out.desc);
    }
  }
  return out;
}

// 读取 exe 的文件说明（属性 → 详细信息 → 文件说明）
//
// 不使用 VerQueryValueW：该函数返回裸地址，koffi 解析 BigInt 时会解引用无效地址并崩溃。
// 版本资源块已包含在 Buffer 中，直接搜索更可靠：
// StringFileInfo 以「键\0 对齐填充 值\0」成对排列，编码为 UTF-16LE。
function readFileDescription(file) {
  const a = init();
  try {
    const hh = [0];
    const size = a.GetFileVersionInfoSizeW(file, hh);
    if (!size) return null;
    const block = Buffer.alloc(size);
    if (!a.GetFileVersionInfoW(file, 0, size, block)) return null;

    const needle = Buffer.from('FileDescription\0', 'utf16le');
    const i = block.indexOf(needle);
    if (i < 0) return null;

    let p = i + needle.length;
    while (p + 1 < block.length && block[p] === 0 && block[p + 1] === 0) p += 2;   // 跳过对齐填充
    let end = p;
    while (end + 1 < block.length && !(block[end] === 0 && block[end + 1] === 0)) end += 2;

    const s = block.subarray(p, end).toString('utf16le').trim();
    // 可能匹配到其他键名中恰好包含该字符串的位置，过短的结果丢弃
    return (s && s.length >= 2) ? s : null;
  } catch {
    return null;                                          // 读取失败时返回 null，不影响其他字段
  }
}

// ---------------------------------------------------------------------------
// 单次采样
// ---------------------------------------------------------------------------
export function sample() {
  const a = init();
  const h = a.GetForegroundWindow();

  if (!h) {                                               // 锁屏或切换桌面的瞬间
    return { hwnd: 0, app: null, desc: null, pid: null, path: null,
             title: null, cls: null, idle_s: readIdle() };
  }

  const nT = a.GetWindowTextW(h, a._bufT, 1024);
  const nC = a.GetClassNameW(h, a._bufC, 512);

  const pid = [0];
  a.GetWindowThreadProcessId(h, pid);
  const proc = processInfo(pid[0]);

  const r = {};
  a.GetWindowRect(h, r);
  const w = r.Right - r.Left, hh = r.Bottom - r.Top;

  // 客户区为窗口内实际显示内容的区域，其顶边到窗口顶边的距离即标题栏高度（含上边框）。
  // 不能作为固定值使用：微信系窗口为无边框自绘，该距离读数为 0，
  // 其控制条绘制在客户区内部（见 dev/probe-titlebar.mjs）。
  const cr = {};
  a.GetClientRect(h, cr);
  const cp = { x: 0, y: 0 };
  a.ClientToScreen(h, cp);

  const min = !!a.IsIconic(h);
  const max = !!a.IsZoomed(h);
  const vis = !!a.IsWindowVisible(h);   // 系统判断窗口是否可见（不同于未最小化，见 init 中的说明）

  const mi = { cbSize: 40 };
  a.GetMonitorInfoW(a.MonitorFromWindow(h, 2 /* NEAREST */), mi);
  const monW = mi.rcMonitor.Right - mi.rcMonitor.Left;
  const monH = mi.rcMonitor.Bottom - mi.rcMonitor.Top;

  const full = !min && r.Left === mi.rcMonitor.Left && r.Top === mi.rcMonitor.Top
                    && r.Right === mi.rcMonitor.Right && r.Bottom === mi.rcMonitor.Bottom;

  let dpi = a.GetDpiForWindow(h);
  if (!dpi) dpi = 96;

  return {
    hwnd: Number(h),                                      // koffi 返回 BigInt，转换为普通数字
    title: u16(a._bufT, nT),
    cls: u16(a._bufC, nC),
    app: proc.app,
    desc: proc.desc,
    pid: pid[0],
    path: proc.path,
    x: r.Left, y: r.Top, w, h: hh,
    client_x: cp.x, client_y: cp.y,
    client_w: cr.Right - cr.Left, client_h: cr.Bottom - cr.Top,
    frame_top: cp.y - r.Top,                              // 标题栏高度；0 表示无边框自绘窗口
    min, max, full, vis,
    cover: monW * monH > 0 ? Math.round(w * hh / (monW * monH) * 1000) / 1000 : null,
    mon_x: mi.rcMonitor.Left, mon_y: mi.rcMonitor.Top, mon_w: monW, mon_h: monH,
    work_x: mi.rcWork.Left, work_y: mi.rcWork.Top,
    work_w: mi.rcWork.Right - mi.rcWork.Left, work_h: mi.rcWork.Bottom - mi.rcWork.Top,
    scr_w: a.GetSystemMetrics(0), scr_h: a.GetSystemMetrics(1),
    vs_x: a.GetSystemMetrics(76), vs_y: a.GetSystemMetrics(77),
    vs_w: a.GetSystemMetrics(78), vs_h: a.GetSystemMetrics(79),
    monitors: a.GetSystemMetrics(80),
    dpi, scale: Math.round(dpi / 96 * 1000) / 1000,
    idle_s: readIdle(),
  };
}

// ---------------------------------------------------------------------------
// 跟随遮罩使用的轻量读取
//
// 遮罩跟随窗口移动时每 30 毫秒更新一次位置，此时无需读取进程信息与空闲时间，
// 仅需矩形与最小化状态。完整采样约需十余毫秒，下方两项合计不足一毫秒，
// 这是遮罩跟随流畅的关键。
// ---------------------------------------------------------------------------
export function foregroundHwnd() {
  return Number(init().GetForegroundWindow());
}

const EnumProc = koffi.proto('bool EnumProc(intptr_t hwnd, intptr_t lParam)');
const GWLP_USERDATA = -21;     // 窗口自留指针（见 windowId）

/**
 * 返回窗口身份三元组：类名、进程号与 GWLP_USERDATA（窗口自留指针）。
 *
 * 用途：检测抓屏前窗口句柄是否被系统回收并分配给其他窗口。
 * 按句柄抓屏时，句柄被回收后 PrintWindow 与 UIA 可能读取其他窗口的内容，
 * 而结论仍按原键写入缓存，判定对象错误的影响大于抓取失败。
 * 采用三项判据：类名识别回收给其他程序，进程号识别回收给同类程序，
 * 自留指针可识别同一进程内的窗口替换（如微信：同进程、同类名、每篇文章一个新窗口）。
 * 该函数只读，不写。
 *
 * @returns {{cls: string, pid: number, ud: number} | null} 句柄失效时返回 null
 */
export function windowId(hwnd) {
  if (!hwnd) return null;
  try {
    const a = init();
    const pid = [0];
    a.GetWindowThreadProcessId(hwnd, pid);
    if (!pid[0]) return null;
    const n = a.GetClassNameW(hwnd, a._bufC, 512);
    if (n <= 0) return null;
    return { cls: u16(a._bufC, n), pid: pid[0], ud: Number(a.GetWindowLongPtrW(hwnd, GWLP_USERDATA)) };
  } catch { return null; }
}

/** 判断两份 windowId 是否指向同一窗口。任一侧缺失（句柄失效）时返回 false。 */
export function sameWindow(a, b) {
  if (!a || !b) return false;
  return a.cls === b.cls && a.pid === b.pid && a.ud === b.ud;
}

/**
 * 列出顶层窗口（只读）。
 *
 * 用于在抓屏失败时由服务自身记录窗口清单。手工运行探针会使前台窗口变为终端，
 * 无法还原失败现场。
 *
 * 筛选口径与抓屏脚本一致（probe-common.ps1 的 [Shot]::List）：按进程名片段匹配，
 * 不区分大小写。本函数不筛选可见性：不可见窗口正是排查对象，
 * vis 作为输出字段返回，不用于过滤。
 *
 * @param {string} filter 进程名片段（不区分大小写），空串表示全部
 * @returns {Array<{hwnd,pid,app,cls,title,vis,min,x,y,w,h}>} 可见窗口及面积较大的排在前面
 */
export function listWindows(filter = '') {
  const a = init();
  const f = String(filter || '').toLowerCase();
  const out = [];
  const byPid = new Map();               // 缓存进程的 exe 路径，避免重复查询（单次耗时数毫秒）
  const cb = koffi.register(h => {
    const hh = Number(h);
    const pid = [0];
    a.GetWindowThreadProcessId(hh, pid);
    let app = byPid.get(pid[0]);
    if (app === undefined) { app = processInfo(pid[0]).app || ''; byPid.set(pid[0], app); }
    if (f && !app.toLowerCase().includes(f)) return true;
    const r = {};
    if (!a.GetWindowRect(hh, r)) return true;
    const nT = a.GetWindowTextW(hh, a._bufT, 1024);
    const nC = a.GetClassNameW(hh, a._bufC, 512);
    out.push({
      hwnd: hh, pid: pid[0], app,
      cls: u16(a._bufC, nC), title: u16(a._bufT, nT),
      vis: !!a.IsWindowVisible(hh), min: !!a.IsIconic(hh),
      x: r.Left, y: r.Top, w: r.Right - r.Left, h: r.Bottom - r.Top,
    });
    return true;
  }, koffi.pointer(EnumProc));
  try { a.EnumWindows(cb, 0); } finally { koffi.unregister(cb); }
  return out.sort((x, y) => (y.vis - x.vis) || (y.w * y.h - x.w * x.h));
}

/** 只读窗口矩形，包含客户区、最小化、最大化与标题栏高度。窗口不存在时返回 null。
 *
 * 返回字段必须满足遮罩定位需求：client_*（遮罩覆盖客户区）与
 * frame_top（用于判断无边框自绘或标准标题栏）。
 * 缺少任一字段时，快速跟随路径与完整采样会得到不同位置，
 * 表现为遮罩在两套数值间跳动。
 * 完整采样中遮罩使用的字段，此处必须全部返回。
 */
export function rectOf(hwnd) {
  const a = init();
  const r = {};
  if (!a.GetWindowRect(hwnd, r)) return null;
  const cr = {};
  a.GetClientRect(hwnd, cr);
  const cp = { x: 0, y: 0 };
  a.ClientToScreen(hwnd, cp);
  return {
    hwnd,
    x: r.Left, y: r.Top, w: r.Right - r.Left, h: r.Bottom - r.Top,
    client_x: cp.x, client_y: cp.y,
    client_w: cr.Right - cr.Left, client_h: cr.Bottom - cr.Top,
    min: !!a.IsIconic(hwnd),
    max: !!a.IsZoomed(hwnd),
    vis: !!a.IsWindowVisible(hwnd),
    frame_top: cp.y - r.Top,
  };
}

// ---------------------------------------------------------------------------
// 定时器精度
//
// Windows 默认系统时钟精度为 15.6 毫秒，setTimeout(33) 实际约 46 毫秒后才触发，
// 与跟随方案无关。跟随流畅性受该限制影响。
// 将精度临时提高至 1 毫秒。该设置为全局生效（影响整台机器，CPU 唤醒更频繁、功耗略增），
// 因此仅在程序运行期间开启，退出时恢复原值。
// ---------------------------------------------------------------------------
export function useHighResTimer() {
  try { return init().timeBeginPeriod(1) === 0; } catch { return false; }
}
export function restoreTimer() {
  try { return init().timeEndPeriod(1) === 0; } catch { return false; }
}

function readIdle() {
  const a = init();
  const li = { cbSize: 8 };
  if (!a.GetLastInputInfo(li)) return null;
  // GetTickCount 与 dwTime 均为 32 位，约 49.7 天回绕一次，差值取正
  let d = a.GetTickCount() - li.dwTime;
  if (d < 0) d += 4294967296;
  return Math.round(d / 100) / 10;
}
