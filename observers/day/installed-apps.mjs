// ============================================================================
//  本机可拦截的程序列表
//
//  桌面端拦截名单要求填写进程名，用户通常不了解进程名。
//  本模块提供可识别的名称与对应的进程名，点击即可填入。
//
//  合并两个数据源：
//
//    A. 开始菜单快捷方式：表示用户安装的程序及名称。
//       .lnk 为二进制格式，可通过 PowerShell 的 WScript.Shell 解析目标路径。
//
//    B. 采集记录中实际出现过的进程（data/YYYY-MM-DD.jsonl）：表示用户实际使用过的程序，
//       且提供真实进程名。
//       快捷方式常指向启动器而非主程序（如钉钉快捷方式指向 DingtalkLauncher，
//       实际进程为 DingTalk.exe），按快捷方式填入拦截名单无法拦截。
//       绿色软件与命令行工具没有快捷方式，不会被数据源 A 收录。
//
//  两个来源中仅一方存在时同样保留：绿色软件仅有使用记录，仍有使用价值；
//  仅安装未使用的程序可能与拦截需求相关。
//
//  过滤仅使用结构判据，不写死软件名。
//  卸载器、安装器、系统自带命令行与工具不属于用户主动打开的程序，
//  判据均为名称形态与文件路径等事实。
//
//  PowerShell 输出中文须显式设为 UTF-8，否则 Node 接收到 GBK 编码，产生乱码。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { execFile } from 'node:child_process';
import { normApp } from '../../shared/app-name.mjs';

const DATA_DIR = dataPath('observers/day/data');

const PS = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$sh = New-Object -ComObject WScript.Shell',
  '$dirs = @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",',
  '          "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs")',
  'Get-ChildItem -Path $dirs -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {',
  '  try {',
  '    $t = $sh.CreateShortcut($_.FullName).TargetPath',
  '    if ($t -like "*.exe") {',
  // 同时返回 path，用于过滤系统自带工具（相关 exe 位于 System32 目录）
  '      [PSCustomObject]@{ name = $_.BaseName; app = [System.IO.Path]::GetFileNameWithoutExtension($t); path = $t }',
  '    }',
  '  } catch {}',
  '} | Sort-Object name -Unique | ConvertTo-Json -Compress',
].join('\n');

function readStartMenu() {
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS],
      { timeout: 25000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);                    // 读取失败时返回空列表
        try {
          const j = JSON.parse(String(stdout).trim() || '[]');
          const arr = Array.isArray(j) ? j : [j];       // 仅一项时 PowerShell 返回对象而非数组
          resolve(arr
            .filter(x => x && x.name && x.app)
            .map(x => ({ name: String(x.name).trim(), app: String(x.app).trim(),
                         path: String(x.path || '').trim() })));
        } catch { resolve([]); }
      });
  });
}

/**
 * 统计采集记录中实际出现过的进程。
 *
 * 时长为相邻两条记录的间隔（采集器仅在内容变化时写入），最后一条没有时长。
 * 单条间隔上限为 5 分钟，避免关机、休眠与断档产生的间隔被计为使用时长。
 * 同时返回路径与描述：路径用于判断是否为系统自带工具，
 * 描述用于界面展示，比进程名更易理解（如 WindowsTerminal 显示为 Windows Terminal Host）。
 */
function readUsage(days = 7) {
  let files = [];
  try {
    files = fs.readdirSync(DATA_DIR)
      .filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort().slice(-days);
  } catch { return new Map(); }

  const CAP_MS = 5 * 60 * 1000;
  const byApp = new Map();
  for (const f of files) {
    let lines;
    try { lines = fs.readFileSync(path.join(DATA_DIR, f), 'utf8').split('\n'); }
    catch { continue; }
    let prev = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      // 采集时刻字段为 scrapeAt。
      const recAt = Number(rec.scrapeAt) || 0;
      // 进程名从记录中读取；缺少该赋值会使接口抛出 app is not defined。
      const app = normApp(rec.app);
      if (!app) continue;
      if (prev && prev.app === app) {
        const dt = Math.min(Math.max(0, recAt - prev.at), CAP_MS);
        const e = byApp.get(app);
        if (e) e.sec += dt / 1000;
      }
      let e = byApp.get(app);
      if (!e) { e = { app, sec: 0, lastAt: 0, desc: '', path: '', titles: new Set() }; byApp.set(app, e); }
      e.lastAt = Math.max(e.lastAt, recAt);
      if (!e.desc && rec.desc) e.desc = String(rec.desc);
      if (!e.path && rec.path) e.path = String(rec.path);
      // 保留若干标题：缺少快捷方式与描述时用于展示该进程
      if (rec.title && e.titles.size < 6) e.titles.add(String(rec.title).slice(0, 30));
      prev = { app, at: recAt };
    }
  }
  return byApp;
}

/* ── 过滤规则 ───────────────────────────────────
 * 全部使用结构判据，不使用写死的软件名单，保证跨机器与跨软件通用。
 */

/** 系统目录：位于这些目录的 exe 属于 Windows 自带工具，不是用户安装的应用。 */
const SYS_ROOT = String(process.env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '');
const SYSTEM_DIRS = [
  /[\\/]System32[\\/]/i,
  /[\\/]SysWOW64[\\/]/i,
  // Windows 根目录下的 exe（如 regedit.exe 与 explorer.exe，不在 System32 目录）；
  // 仅匹配直接位于根目录的文件，System32 下的文件由上述两条规则处理。
  new RegExp('^' + SYS_ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\\\/][^\\\\/]+$', 'i'),
];

/**
 * 显示名包含以下关键词的多为向导、安装中心或授权工具，不属于日常打开的程序。
 * 该判据基于名称形态，适用于任意软件的向导。
 */
const WIZARD_WORDS = /向导|安装中心|许可证授权|许可授权|部署向导|修复器/;

/**
 * 通用进程名：多个不相关的程序共用这些名称（如 javaw 为全部 Java 程序使用，
 * update 可能属于任意程序）。填入拦截名单会造成误拦，因此不纳入列表。
 * 判据为名称是否对应具体程序，而非排除特定软件。
 */
const GENERIC_NAMES = new Set([
  'javaw', 'java', 'javaws', 'python', 'pythonw', 'update', 'updater', 'launcher', 'unins000',
]);

/**
 * 判断是否为用户主动打开的程序。
 * 以下三类不计入：卸载器（名称包含卸载、Uninstall 或 unins）、
 * 安装器（msiexec、setup 或 install 开头）、
 * 系统自带工具（regedit、control、powershell、cmd，均位于系统目录）。
 */
function looksLikeUserApp({ app, name, path: p }) {
  const a = String(app || '').toLowerCase();
  const n = String(name || '').trim();
  // 卸载器：开始菜单常见「卸载 腾讯会议」，进程名常见 unins000、uninst 或 WeMeetUninstall
  if (/^unins|uninstall/i.test(a)) return false;
  if (/^(卸载|删除)/.test(n) || /^uninstall\b/i.test(n)) return false;
  // 安装器：msiexec、setup 开头，或名称形如 xxx-setup-版本（安装包文件名本身）
  if (a === 'msiexec' || /^setup/i.test(a) || /^install/i.test(a)
      || /(^|-)setup(-|$)/i.test(a)) return false;
  // 通用名（见上）
  if (GENERIC_NAMES.has(a)) return false;
  // 安装缓存生成的临时 exe，名称包含 @ 的不属于正式程序名
  if (a.includes('@')) return false;
  // 向导 / 安装中心 / 授权工具
  if (WIZARD_WORDS.test(n)) return false;
  // 系统自带工具按路径判断，不按名称，路径为不可变事实
  if (p && SYSTEM_DIRS.some(re => re.test(p))) return false;
  return true;
}

/** 采集记录中的窗口宿主进程：有进程名但没有对应程序。 */
const SHELL_HOSTS = new Set([
  'lockapp', 'logonui', 'searchhost', 'shellexperiencehost',
  'startmenuexperiencehost', 'textinputhost', 'applicationframehost', 'sihost', 'dwm',
]);

/** 本仓库根目录与 Foxus 自身可执行文件所在目录，用于排除 Foxus 自身。
 *  开发态进程为 electron.exe，安装态为 Foxus.exe；两者路径不同，
 *  因此同时按「仓库根」与 FOCUS_APP_EXE 所在目录判断。 */
const SELF_DIRS = (() => {
  const dirs = [path.resolve(import.meta.dirname, '..', '..').toLowerCase()];
  const exe = String(process.env.FOCUS_APP_EXE || '').trim();
  if (exe) {
    try { dirs.push(path.dirname(path.resolve(exe)).toLowerCase()); } catch { /* 忽略非法路径 */ }
  }
  return dirs;
})();

/**
 * 合并两个来源，执行过滤并按显示名排序。
 * 排序使用 localeCompare 并指定 zh，中文按拼音排序。
 */
export async function listInstalledApps() {
  const menu = await readStartMenu();
  const usage = readUsage();

  /** 进程名（小写、去除扩展名）到合并结果的映射，两个来源按进程名对应。 */
  const byKey = new Map();
  const key = s => normApp(s);

  for (const m of menu) {
    const k = key(m.app);
    if (!k) continue;
    byKey.set(k, { name: m.name, app: m.app, path: m.path, desc: '', sec: 0, lastAt: 0, from: 'menu' });
  }

  for (const u of usage.values()) {
    const k = key(u.app);
    if (!k) continue;
    const cur = byKey.get(k);
    if (cur) {
      // 两个来源均存在时，名称使用开始菜单的值（用户可识别的中文名），
      // 路径与时长使用采集记录的值（.lnk 的 TargetPath 常为启动器）
      cur.sec = u.sec;
      cur.lastAt = u.lastAt;
      cur.desc = u.desc;
      if (u.path) cur.path = u.path;
      cur.from = 'both';
    } else {
      // 仅存在采集记录：无快捷方式（绿色软件、命令行工具或快捷方式指向其他路径）
      byKey.set(k, { name: u.desc || u.app, app: u.app, path: u.path, desc: u.desc,
                     sec: u.sec, lastAt: u.lastAt, from: 'used' });
    }
  }

  const out = [];
  for (const x of byKey.values()) {
    if (SHELL_HOSTS.has(String(x.app).toLowerCase())) continue;   // 桌面壳窗口宿主，不是应用
    // 排除 Foxus 自身：安装态进程名为 foxus（安装包固定），直接按名字排除；
    // 开发态为 electron（通用名，其他 Electron 程序同样可能被拦截），按路径是否位于
    // 本仓库或 FOCUS_APP_EXE 所在目录判断，不按名字。
    if (normApp(x.app) === 'foxus') continue;
    const xp = x.path ? path.resolve(x.path).toLowerCase() : '';
    if (xp && SELF_DIRS.some(d => xp.startsWith(d + path.sep))) continue;
    if (!looksLikeUserApp(x)) continue;
    out.push({
      // 采集记录中的描述可能为 exe 文件名（如 Notepad.exe），去除扩展名后展示
      name: String(x.name || x.app).replace(/\.exe$/i, ''),
      app: x.app,
      desc: x.desc || '',
      usedSec: Math.round(x.sec || 0),
      lastAt: x.lastAt || 0,
      from: x.from,          // menu / used / both —— 界面上可以说一句"最近用过"
    });
  }

  out.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  return out;
}
