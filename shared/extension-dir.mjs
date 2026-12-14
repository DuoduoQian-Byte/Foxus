// ============================================================================
//  浏览器扩展的运行副本（2026-12-14）
//
//  安装态下扩展源码位于 <安装目录>\resources\observers\browser，用户须在扩展
//  管理页「加载已解压的扩展程序」指向该目录。安装目录一变（改目录重装、
//  卸载后重装到别处），该路径随之失效。
//
//  本模块把扩展源码同步到固定目录 %USERPROFILE%\Foxus\extension：
//    · 路径固定，与安装目录、FOXUS_DATA_DIR 均无关；
//    · 家目录在资源管理器左侧「用户」下直接可见 —— 用户在扩展页「选择文件夹」
//      对话框里能点进去。此前放在 %LOCALAPPDATA%（AppData 默认隐藏），普通用户
//      只能粘贴地址，走不通（2026-12-14 用户实测后调整）；
//    · 程序升级只更新内容，路径不变，扩展无需重新选择加载目录；
//    · 扩展 ID 由 manifest.json 的 key 固定（2026-12-14 起），与目录无关，
//      因此即使仍从安装目录加载，更换目录也不会产生新的扩展身份。
//
//  同步策略：逐文件比较 size 与 mtime，不一致则原子替换；目标中源不存在的
//  文件删除，避免旧脚本残留。单文件失败不中断，下次启动重试。
//  本模块只写固定副本目录与调用方给出的源目录读取，不删除其他位置。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 固定副本目录。基址不读 FOXUS_DATA_DIR：数据根可换，扩展加载路径不能换。 */
export const EXTENSION_COPY_DIR = path.join(os.homedir(), 'Foxus', 'extension');

/** 旧副本位置（2026-12-14 之前）。启动时清理，避免浏览器里留着两份 Foxus。 */
const LEGACY_COPY_DIR = path.join(
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Foxus')
                          : path.join(os.homedir(), '.foxus'),
  'extension');

/** 删除旧位置副本。只删本模块以前写过的目录（要求有 manifest.json）。 */
function removeLegacyCopy() {
  try {
    const legacy = path.resolve(LEGACY_COPY_DIR);
    if (legacy === path.resolve(EXTENSION_COPY_DIR)) return;
    if (!fs.existsSync(path.join(legacy, 'manifest.json'))) return;
    fs.rmSync(legacy, { recursive: true, force: true });
  } catch { /* 删除失败不影响启动，下次再试 */ }
}

/** 扩展运行不需要、也不应进副本的文件：文档、脚本、隐藏文件。 */
const SKIP = name => name.startsWith('.') || /\.(md|bat)$/i.test(name);

/** 递归收集相对路径（以 / 分隔），跳过 SKIP。 */
function walk(root, rel = '', out = []) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (SKIP(e.name)) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(root, r, out);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** 删除空目录（自底向上），保留根目录。 */
function pruneEmptyDirs(root, dir = root) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  let empty = true;
  for (const e of entries) {
    if (e.isDirectory() && pruneEmptyDirs(root, path.join(dir, e.name))) continue;
    empty = false;
  }
  if (empty && dir !== root) {
    try { fs.rmdirSync(dir); return true; } catch { return false; }
  }
  return false;
}

/**
 * 把扩展源码同步到目标目录。
 * @returns {{copied:number, removed:number, failed:number, error:string}}
 */
export function syncExtensionDir(srcDir, destDir = EXTENSION_COPY_DIR) {
  const r = { copied: 0, removed: 0, failed: 0, error: '' };
  const srcFiles = walk(srcDir);
  if (!srcFiles.length) { r.error = '源目录为空'; return r; }
  try { fs.mkdirSync(destDir, { recursive: true }); }
  catch (e) { r.error = String((e && e.message) || e); return r; }

  const srcSet = new Set(srcFiles);
  for (const rel of srcFiles) {
    const s = path.join(srcDir, rel), d = path.join(destDir, rel);
    try {
      const ss = fs.statSync(s);
      const ds = fs.statSync(d, { throwIfNoEntry: false });
      // mtime 比较留 2ms 余量：utimesSync 写入的精度低于源文件时间戳，
      // 严格相等会导致每次启动都把全部文件重拷一遍。
      if (ds && ds.size === ss.size && Math.abs(ds.mtimeMs - ss.mtimeMs) < 2) continue;
      fs.mkdirSync(path.dirname(d), { recursive: true });
      // 先写临时文件再改名：扩展正在读取时也不会读到半截内容。
      const tmp = path.join(path.dirname(d), '.tmp-' + path.basename(d));
      fs.copyFileSync(s, tmp);
      fs.renameSync(tmp, d);
      try { fs.utimesSync(d, ss.atime, ss.mtime); } catch { /* mtime 保留失败下次重拷 */ }
      r.copied++;
    } catch { r.failed++; }
  }

  for (const rel of walk(destDir)) {
    if (srcSet.has(rel)) continue;
    try { fs.unlinkSync(path.join(destDir, rel)); r.removed++; } catch { r.failed++; }
  }
  pruneEmptyDirs(destDir);
  return r;
}

/**
 * 决定界面展示、用户在扩展管理页加载的目录。
 *
 * 开发态直接返回源码目录：改代码后不需要同步步骤，加载仓库目录即可。
 * 安装态返回固定副本；同步失败但没有可用的旧副本时回退源码目录，
 * 保证扩展仍能从安装目录加载。
 */
export function resolveExtensionDir(srcDir, packaged) {
  if (!packaged) return srcDir;
  const r = syncExtensionDir(srcDir);
  const usable = fs.existsSync(path.join(EXTENSION_COPY_DIR, 'manifest.json'));
  if (!usable) {
    console.log('  ⚠ 扩展副本同步失败（' + (r.error || '副本不可用') + '），本次从源码目录加载');
    return srcDir;
  }
  if (r.copied || r.removed || r.failed) {
    console.log('  扩展副本   更新 ' + r.copied + ' 个文件'
      + (r.removed ? '，删除 ' + r.removed + ' 个' : '')
      + (r.failed ? '，失败 ' + r.failed + ' 个（下次启动重试）' : ''));
  }
  removeLegacyCopy();
  return EXTENSION_COPY_DIR;
}
