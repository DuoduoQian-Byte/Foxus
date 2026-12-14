// ============================================================================
//  遮罩使用的写操作：设置 owner、调整 z-order、最小化。
//
//  本文件不并入 shared/backends/win32.mjs：该文件为只读模块，
//  写操作须单独成文件。
//  本文件仅由 app 使用，归属外壳（f）。
//  WindowFromPoint 与 GetAncestor 为读取操作，作为遮罩的观察接口，与写操作共用同一组 API。
// ============================================================================

import koffi from 'koffi';

const GWLP_HWNDPARENT = -8;      // 顶层窗口的 owner 字段
const GWLP_USERDATA   = -21;     // 窗口自留指针，同一进程内不同窗口亦不相同，
                                 // 可用于判断窗口身份，比类名可靠
const GW_HWNDPREV     = 3;       // z-order 中位于当前窗口上方的窗口
const GA_ROOT         = 2;       // 从子窗口上溯到顶层窗口
const SW_MINIMIZE     = 6;
const SW_RESTORE      = 9;
const HWND_TOP        = 0;
const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_SHOWWINDOW = 0x0040;
const WM_CLOSE = 0x0010;
const PROCESS_TERMINATE = 0x0001;   // OpenProcess 权限位，仅申请结束进程权限
const DWMWA_CLOAKED   = 14;      // DWM 是否将该窗口屏蔽（见 isCloaked）

let A = null;

function init() {
  if (A) return A;
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const dwmapi = koffi.load('dwmapi.dll');
  const POINT = koffi.struct('POINT', { x: 'int', y: 'int' });
  A = {
    GetWindowLongPtrW: user32.func('intptr_t GetWindowLongPtrW(void *h, int idx)'),
    SetWindowLongPtrW: user32.func('intptr_t SetWindowLongPtrW(void *h, int idx, intptr_t v)'),
    SetLastError:      kernel32.func('void SetLastError(uint32 e)'),
    GetLastError:      kernel32.func('uint32 GetLastError()'),
    GetWindow:         user32.func('void *GetWindow(void *h, uint cmd)'),
    GetAncestor:       user32.func('void *GetAncestor(void *h, uint flags)'),
    GetClassNameW:     user32.func('int GetClassNameW(void *h, _Out_ uint16_t *buf, int n)'),
    IsWindowVisible:   user32.func('bool IsWindowVisible(void *h)'),
    IsWindow:          user32.func('bool IsWindow(void *h)'),
    SetWindowPos:      user32.func('bool SetWindowPos(void *h, void *after, int x, int y, int cx, int cy, uint flags)'),
    ShowWindow:        user32.func('bool ShowWindow(void *h, int cmd)'),
    PostMessageW:      user32.func('bool PostMessageW(void *h, uint msg, intptr_t w, intptr_t l)'),
    OpenProcess:       kernel32.func('void *OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    TerminateProcess:  kernel32.func('bool TerminateProcess(void *h, uint32 code)'),
    CloseHandle:       kernel32.func('bool CloseHandle(void *h)'),
    // WindowFromPoint 接收结构体本身而非指针；返回该点最深的子窗口，
    // 比较前须经 rootOf 上溯到顶层窗口
    WindowFromPoint:   user32.func('void *WindowFromPoint(POINT p)'),
    GetWindowThreadProcessId: user32.func('uint32 GetWindowThreadProcessId(void *h, _Out_ uint32 *pid)'),
    // 签名与 dev/probe-cloak.mjs 一致
    DwmGetWindowAttribute: dwmapi.func('int DwmGetWindowAttribute(void *h, uint32 attr, _Out_ int32_t *val, uint32 size)'),
    POINT,
    _cls: new Uint16Array(256),
    _pid: new Uint32Array(1),
  };
  return A;
}

const N = h => Number(h) || 0;

/** 返回窗口当前的 owner，无 owner 时为 0。 */
export function getOwner(hwnd) {
  if (!hwnd) return 0;
  try { return N(init().GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT)); } catch { return 0; }
}

/**
 * 为遮罩窗口设置 owner。
 * owner 可为其他进程的窗口。提权进程的窗口可能无法设置，此时 owner 关系不建立，
 * 遮罩仍按全局置顶处理。
 *
 * SetWindowLongPtr 失败与 owner 原值为 0 均返回 0，需清零线程错误码并在调用后读取，
 * 以区分失败与成功。
 * @returns {{ ok, prev, now, err }} ok 表示设置成功（错误码为 0 且回读等于目标值）
 */
export function setOwner(hwnd, owner) {
  const a = init();
  let err = -1, prev = 0, now = 0;
  try {
    a.SetLastError(0);
    prev = N(a.SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner));
    err = a.GetLastError();                       // 须在任何其他 Win32 调用之前读取
    now = N(a.GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT));
  } catch { /* 句柄没了之类：当作没设上 */ }
  // 判据为回读值等于目标值，错误码仅作诊断：koffi 内部调用可能影响错误码，
  // 以其作为判据会把成功误判为失败
  return { ok: now === N(owner), prev, now, err };
}

/** 返回 z-order 中紧邻当前窗口上方的窗口，0 表示已在最顶层。 */
export function windowAbove(hwnd) {
  try { return N(init().GetWindow(hwnd, GW_HWNDPREV)); } catch { return 0; }
}

/** 上溯到顶层窗口，比较窗口前须先执行该操作。 */
export function rootOf(hwnd) {
  if (!hwnd) return 0;
  try { return N(init().GetAncestor(hwnd, GA_ROOT)) || N(hwnd); } catch { return N(hwnd); }
}

/**
 * 返回指定物理像素坐标处最上层的顶层窗口。
 * 坐标来自 rectOf，已是物理像素，不再除以 CALIB。
 */
export function topWindowAt(x, y) {
  const a = init();
  try { return rootOf(N(a.WindowFromPoint({ x: Math.round(x), y: Math.round(y) }))); }
  catch { return 0; }
}

export function isVisible(hwnd) {
  try { return !!init().IsWindowVisible(hwnd); } catch { return false; }
}

/**
 * 向目标窗口发送 WM_CLOSE。
 *
 * 遮罩覆盖分心窗口时，窗口关闭确认框会被遮罩遮挡，用户无法操作；
 * 遮罩提供「关闭这个窗口」按钮，由本函数发送关闭消息，发送后撤除遮罩。
 *
 * 使用 PostMessageW 异步投递：SendMessageW 会等待目标窗口处理，
 * 部分程序在关闭时弹出模态框，会阻塞主进程。
 * 返回 { ok, err }，失败时 err 为 Win32 错误码（UIPI 拒绝或句柄失效等）。
 * @returns {{ok:boolean, err:number}} err 为失败错误码，成功时为 0
 */
export function postClose(hwnd) {
  if (!hwnd) return { ok: false, err: 0 };
  const a = init();
  try {
    a.SetLastError(0);
    const ok = !!a.PostMessageW(hwnd, WM_CLOSE, 0, 0);
    // 错误码须在任何其他 Win32 调用之前读取（与 setOwner 相同）
    return { ok, err: ok ? 0 : a.GetLastError() };
  } catch { return { ok: false, err: -1 }; }
}

/**
 * 强制结束进程（遮罩的「强制结束进程」）。
 *
 * 用于 postClose 被系统拒绝时的兜底。
 * 该操作不可逆：进程全部窗口关闭，未保存内容丢失，调用方须先经用户确认。
 * 目标进程以更高权限运行时 OpenProcess 会返回错误码 5，此时无法结束，
 * 不尝试提权。拒绝结束 PID 不大于 4 的进程与本进程。
 * @returns {{ok:boolean, err:number}} err 为失败错误码，成功时为 0
 */
export function terminatePid(pid, code = 1) {
  const p = Number(pid) || 0;
  if (p <= 4 || p === process.pid) return { ok: false, err: 87 };   // 87 = 参数无效
  const a = init();
  let h = 0;
  try {
    a.SetLastError(0);
    h = a.OpenProcess(PROCESS_TERMINATE, false, p);
    if (!h) return { ok: false, err: a.GetLastError() };
    a.SetLastError(0);
    const ok = !!a.TerminateProcess(h, code);
    return { ok, err: ok ? 0 : a.GetLastError() };
  } catch { return { ok: false, err: -1 }; }
  finally { if (h) { try { a.CloseHandle(h); } catch { /* 句柄关闭失败不影响结果 */ } } }
}

/**
 * 返回 DWM 对窗口的屏蔽状态：0 表示未屏蔽，1 为应用设置，2 为系统设置，
 * 4 为继承，-1 表示读取失败。
 *
 * 该值为窗口是否实际显示的权威依据：IsWindowVisible 可能仍返回 true，
 * WindowFromPoint 也可命中，但 DWM 不合成该窗口时屏幕上不显示。
 * 因此 topWindowAt 命中遮罩不能推出遮罩可见，须同时读取该项。
 * 仅读取，写入侧被系统拒绝，探针位于 dev/probe-cloak.mjs。
 */
export function isCloaked(hwnd) {
  if (!hwnd) return -1;
  try {
    const v = [0];
    return init().DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, v, 4) === 0 ? v[0] : -1;
  } catch { return -1; }
}

/**
 * 返回窗口类名，用于判断窗口身份。
 *
 * 使用类名而非标题：标题会合法变化（未保存标记、浏览器切换标签），按标题比较会误判为换窗口。
 * 遮罩持续显示，需防止被遮窗口关闭后句柄被系统分配给其他窗口。
 */
export function windowClass(hwnd) {
  if (!hwnd) return '';
  try {
    const a = init();
    const n = a.GetClassNameW(hwnd, a._cls, 256);
    return Buffer.from(a._cls.buffer, 0, n * 2).toString('utf16le').replace(/\0+$/, '');
  } catch { return ''; }
}

/**
 * 返回窗口所属进程 ID，无法取得时为 0。
 *
 * 句柄可能被系统回收，仅依据矩形或类名无法区分窗口关闭与句柄复用；
 * 微信内置浏览器不同文章使用同一类名，需同时校验进程 ID。
 */
export function windowPid(hwnd) {
  if (!hwnd) return 0;
  try {
    const a = init();
    a._pid[0] = 0;
    a.GetWindowThreadProcessId(hwnd, a._pid);
    return a._pid[0] || 0;
  } catch { return 0; }
}

/**
 * 返回窗口自留指针 GWLP_USERDATA，同一进程内不同窗口亦不相同，粒度细于进程 ID。
 * 部分程序不使用该字段（返回 0），判据须结合进程 ID 与类名。
 */
export function windowUserData(hwnd) {
  if (!hwnd) return 0;
  try { return N(init().GetWindowLongPtrW(hwnd, GWLP_USERDATA)); } catch { return 0; }
}
export function isWindow(hwnd) {
  try { return !!init().IsWindow(hwnd); } catch { return false; }
}
/** 将窗口置顶，不改变位置与大小。 */
export function raiseTop(hwnd) {
  try { return !!init().SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW); }
  catch { return false; }
}

/**
 * 将 hwnd 插入 afterHwnd 正上方，不改变位置与大小。
 *
 * 与 raiseTop 不同：SetWindowPos 将其他进程窗口置顶时受前台锁限制，结果不稳定；
 * 将窗口插入指定窗口上方为确定操作，且符合实际场景。
 *
 * 不得添加 SWP_NOACTIVATE：添加后 SetWindowPos 仍返回成功，但 z-order 不变，
 * 被拦窗口仍位于遮罩上方。非前台进程无法通过 SetWindowPos 修改 z-order，
 * 激活是使该调用生效的前提。短暂激活前台的影响小于遮罩无法覆盖的后果；
 * 如需避免激活，应采用其他抬升方式，不应在此添加标志位。
 */
export function insertAbove(hwnd, afterHwnd) {
  try { return !!init().SetWindowPos(hwnd, afterHwnd, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE); }
  catch { return false; }
}
export function minimize(hwnd) {
  try { return !!init().ShowWindow(hwnd, SW_MINIMIZE); } catch { return false; }
}
export function restore(hwnd) {
  try { return !!init().ShowWindow(hwnd, SW_RESTORE); } catch { return false; }
}
