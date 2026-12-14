// ============================================================================
//  开机启动项：启动文件夹中的快捷方式
//    %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Foxus.lnk
//
//  不使用注册表：
//    1. Electron 的 app.setLoginItemSettings() 在开发态不写入，
//       且 getLoginItemSettings().openAtLogin 仍返回 true，注册表中没有对应项。
//    2. 手动写入注册表后，Windows 11 的「设置 › 应用 › 启动」列表不显示该项；
//       该列表仅显示安装在标准位置的项。启动文件夹中的条目会正常显示。
//    3. 需求为该项可在系统设置中查看与开关，因此使用启动文件夹。
//
//  本模块仅操作该 .lnk，不修改注册表其他项与启动文件夹中的其他文件。
//  注册表中的旧条目由 clearLegacyRunKey 清除，避免重复启动。
//  本文件为写操作模块，不并入只读的 shared/backends/win32.mjs。
//
//  .lnk 存在不代表系统会启动该项：实际开关为
//  HKCU\...\Explorer\StartupApproved\StartupFolder 中的同名值，写入 .lnk 不影响该项。
//  该值未记录时系统按默认启用处理。
//    · loginItemEnabled() 读取该值，用于判断是否启用；
//    · clearStartupApproval() 删除该值，恢复默认启用状态。
//  联想电脑管家会将禁用项移入 Run\LenovoDisabled 并添加 rem| 前缀，
//  本文件不操作该子键。旧版本写入的 electron.app.Electron 同样由
//  clearLegacyRunKey 清除。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STARTUP_DIR = path.join(process.env.APPDATA || '',
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
/** 快捷方式名称即系统「应用 › 启动」列表显示的名称。 */
export const LNK_NAME = 'Foxus.lnk';
const LNK = path.join(STARTUP_DIR, LNK_NAME);

// 注册表中的旧条目：值为旧名 Focus Core；更早版本使用 electron.app.Electron
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const LEGACY_RUN_NAMES = ['Focus Core', 'electron.app.Electron'];

// 启动开关的实际状态，为系统是否启动该项的依据
const APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer'
                   + '\\StartupApproved\\StartupFolder';
// 该值首字节表示开关状态。实测（Windows 11 26200，2026-12-12）：
//   0x02 + 全零   = 开启；0x01 + 时间戳 = 由「设置 › 应用 › 启动」关闭；
//   0x03 / 0x06 / 0x07 = 其他版本的关闭编码。
// ⚠ 此前把 0x02 当作关闭、漏掉 0x01，导致系统已关闭时仍按开启上报，
//   页面因此不显示「不一致」提醒（2026-12-12 用户报）。
// 无法识别的值仍按启用处理，避免反复重写系统状态。
const APPROVAL_OFF = new Set([0x01, 0x03, 0x06, 0x07]);

// 「安装的应用」登记由安装器写入（GUID 键）。应用不再另建登记键：
// 两条登记会让「已安装的应用」出现两个 Foxus（2026-12-12 用户报）。
// 应用只补齐启动列表匹配所需的 InstallLocation / Publisher，不改动卸载信息。
const UNINST_ROOT = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
// 旧版本由应用写入的独立登记键；启动时清除，避免重复条目。
const UNINST_KEY = UNINST_ROOT + '\\Foxus';

/** 生成 PowerShell 单引号字符串，路径中的单引号须转义。 */
const psq = s => "'" + String(s).replace(/'/g, "''") + "'";

/** 判断启动文件夹中是否存在该快捷方式。 */
export function loginItemExists() {
  try { return fs.existsSync(LNK); } catch { return false; }
}

/** 路径比较：忽略大小写与末尾分隔符。Windows 路径不区分大小写。 */
function samePath(a, b) {
  const norm = s => path.resolve(String(s || '')).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 读取启动项快捷方式的实际目标、参数与工作目录。
 * 用于升级或换安装目录后识别「快捷方式还在，但指向旧路径」。
 * @returns {{target:string,args:string,workDir:string}|null}
 */
export function readLoginItem() {
  if (!loginItemExists()) return null;
  const ps = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '
    + '$ws = New-Object -ComObject WScript.Shell; '
    + '$s = $ws.CreateShortcut(' + psq(LNK) + '); '
    + '@{ target = $s.TargetPath; args = $s.Arguments; workDir = $s.WorkingDirectory }'
    + ' | ConvertTo-Json -Compress';
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps],
                             { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** 启动项是否与期望的目标、参数、工作目录完全一致。 */
export function loginItemMatches(exe, args, workDir) {
  const it = readLoginItem();
  if (!it) return false;
  return samePath(it.target, exe)
      && String(it.args || '') === String(args || '')
      && samePath(it.workDir, workDir);
}

/**
 * 写入启动项，已存在时覆盖。
 *
 * @param exe     启动的可执行文件（开发态为 electron.exe）
 * @param args    启动参数（开发态为 main.mjs 的完整路径）
 * @param workDir 工作目录，缺省为 exe 所在目录
 * @param icon    图标文件，缺省使用 exe 自带图标
 *
 * 使用 PowerShell 的 WScript.Shell 创建快捷方式；WindowStyle 为 7（最小化）。
 */
export function setLoginItem(exe, args, workDir, icon) {
  if (!fs.existsSync(STARTUP_DIR)) fs.mkdirSync(STARTUP_DIR, { recursive: true });
  const ps = [
    '$ws = New-Object -ComObject WScript.Shell',
    '$s = $ws.CreateShortcut(' + psq(LNK) + ')',
    '$s.TargetPath = ' + psq(exe),
    '$s.Arguments = ' + psq(args || ''),
    '$s.WorkingDirectory = ' + psq(workDir || path.dirname(exe)),
    '$s.WindowStyle = 7',
    '$s.Description = ' + psq('Foxus —— 后台记录与拦截'),
    icon ? '$s.IconLocation = ' + psq(icon) : '',
    '$s.Save()',
  ].filter(Boolean).join('; ');
  execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'pipe', windowsHide: true });
}

/** 删除启动项，该项不存在时同样视为成功。 */
export function removeLoginItem() {
  try { fs.unlinkSync(LNK); } catch { /* 条目不存在 */ }
}

/** 返回系统记录的开关状态首字节，-1 表示未记录。 */
function readApprovalByte() {
  try {
    const out = execFileSync('reg', ['query', APPROVED_KEY, '/v', LNK_NAME],
                             { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
    const m = out.match(/REG_BINARY\s+([0-9A-Fa-f]{2})/);
    return m ? parseInt(m[1], 16) : -1;
  } catch {
    return -1;      // 值不存在
  }
}

/**
 * 判断系统是否会在开机时启动该项。
 * 不能使用 loginItemExists：该项仅判断文件是否存在，关闭状态下仍返回 true。
 */
export function loginItemEnabled() {
  if (!loginItemExists()) return false;
  return !APPROVAL_OFF.has(readApprovalByte());
}

/**
 * 清除系统记录的开关状态。
 * 删除后恢复为未修改的默认状态，即启用。该值编码未公开，仅能识别 APPROVAL_OFF
 * 中的值，无法写入启用状态，因此采用删除方式恢复默认。
 * @returns 是否实际清除
 */
export function clearStartupApproval() {
  try {
    execFileSync('reg', ['query', APPROVED_KEY, '/v', LNK_NAME], { stdio: 'pipe', windowsHide: true });
  } catch {
    return false;      // 值不存在
  }
  try {
    execFileSync('reg', ['delete', APPROVED_KEY, '/v', LNK_NAME, '/f'], { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 找到安装器写入的卸载登记键（GUID）。
 *
 * Windows「已安装的应用」与「应用 › 启动」都读这一份登记。应用若另建
 * `Uninstall\Foxus`，会出现两个 Foxus，因此只补齐安装器键里缺的字段。
 * 通过 UninstallString 中的 `Uninstall Foxus.exe` 识别，避免依赖固定 GUID。
 * @returns 完整键路径；未安装（便携运行）时返回空串
 */
function findInstallerKey() {
  try {
    const out = execFileSync('reg',
      ['query', UNINST_ROOT, '/s', '/f', 'Uninstall Foxus.exe', '/d'],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
    const m = out.match(/^\s*(HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\r\n]+?)\s*$/m);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function readRegValues(key) {
  const out = execFileSync('reg', ['query', key],
    { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
  const pick = name => {
    const m = out.match(new RegExp(name + '\\s+REG_SZ\\s+(.+)'));
    return m ? m[1].trim() : '';
  };
  return { icon: pick('DisplayIcon').split(',')[0], install: pick('InstallLocation'),
           publisher: pick('Publisher') };
}

/** 安装器登记是否仍指向当前 exe 与安装目录。 */
export function installerRegistrationMatches(exe, installDir) {
  const key = findInstallerKey();
  if (!key) return false;
  try {
    const v = readRegValues(key);
    return samePath(v.icon, exe) && samePath(v.install, installDir);
  } catch {
    return false;
  }
}

/**
 * 补齐安装器登记里启动列表匹配所需的字段。
 * 只写 InstallLocation 与缺失的 Publisher，不改 DisplayName / 卸载命令 / 版本。
 * @returns 是否找到并更新了安装器登记
 */
export function ensureInstallerRegistration({ exe, installDir }) {
  const key = findInstallerKey();
  if (!key) return false;
  try {
    const v = readRegValues(key);
    const add = (name, value) => execFileSync('reg',
      ['add', key, '/v', name, '/t', 'REG_SZ', '/d', String(value), '/f'],
      { stdio: 'pipe', windowsHide: true });
    if (!samePath(v.install, installDir)) add('InstallLocation', installDir);
    if (!v.publisher) add('Publisher', 'Foxus');
    return true;
  } catch {
    return false;
  }
}

/**
 * 清除旧版本由应用写入的独立登记键，避免「已安装的应用」出现两个 Foxus。
 * @returns 是否实际删除
 */
export function removeLegacyAppRegistration() {
  try {
    execFileSync('reg', ['query', UNINST_KEY], { stdio: 'pipe', windowsHide: true });
  } catch {
    return false;                              // 不存在
  }
  try {
    execFileSync('reg', ['delete', UNINST_KEY, '/f'], { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 清除旧版本写入注册表的条目（HKCU\...\Run，名称见 LEGACY_RUN_NAMES）。
 *
 * 未清除会导致两处启动；requestSingleInstanceLock 会使第二个实例退出，
 * 但启动项中保留两条记录仍会造成混淆。
 * electron.app.Electron 可能已被联想电脑管家移入 Run\LenovoDisabled 并添加 rem| 前缀，
 * 本模块不操作该子键。
 * @returns 是否实际清除
 */
export function clearLegacyRunKey() {
  let cleared = false;
  // 清除旧名对应的启动快捷方式与安装登记，避免列表重复
  try {
    const old = path.join(STARTUP_DIR, 'Focus Core.lnk');
    if (fs.existsSync(old)) { fs.unlinkSync(old); cleared = true; }
  } catch { /* 删除失败时保留 */ }
  try {
    execFileSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Focus Core', '/f'],
      { stdio: 'pipe', windowsHide: true });
    cleared = true;
  } catch { /* 条目不存在 */ }
  for (const name of LEGACY_RUN_NAMES) {
    try {
      execFileSync('reg', ['query', RUN_KEY, '/v', name], { stdio: 'pipe', windowsHide: true });
    } catch {
      continue;      // 条目不存在
    }
    try {
      execFileSync('reg', ['delete', RUN_KEY, '/v', name, '/f'], { stdio: 'pipe', windowsHide: true });
      cleared = true;
    } catch { /* 删除失败时跳过 */ }
  }
  return cleared;
}
