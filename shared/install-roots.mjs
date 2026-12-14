// ============================================================================
//  安装目录记录（2026-12-14）：识别改目录安装后残留的旧安装
//
//  只记录安装态（服务由安装版外壳拉起时传 FOXUS_PACKAGED=1）。
//  记录文件为数据根的 shared/install-roots.json。数据根与安装目录无关，
//  因此同一台机器先后安装到不同目录的历史都能看到。
//
//  判据：历史目录与当前目录不同，且该目录下仍有 Foxus.exe。
//  只提示，不删除 —— 删除安装目录属破坏性操作，由用户手动处理。
//  记录文件损坏或不可写不影响启动。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from './paths.mjs';

/** 最多保留的目录数：只用于提示，不需要长期历史。 */
const MAX_ROOTS = 5;

const FILE = () => dataPath('shared/install-roots.json');

/** 路径比较：忽略大小写与末尾分隔符。Windows 路径不区分大小写。 */
function samePath(a, b) {
  const norm = s => path.resolve(String(s || '')).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 记录当前安装目录，返回疑似残留的旧安装目录列表。
 *
 * @param current 当前安装根目录（含 Foxus.exe）
 * @param pack    是否为安装态；开发态不记录也不提示
 * @returns 旧目录的绝对路径数组；无残留时为空数组
 */
export function checkInstallRoots(current, pack) {
  if (!pack || !current) return [];
  let list = [];
  try {
    const o = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    if (Array.isArray(o.roots)) list = o.roots.filter(x => typeof x === 'string' && x);
  } catch { /* 首次运行或文件损坏，按空历史处理 */ }

  const stale = list.filter(dir => !samePath(dir, current)
    && fs.existsSync(path.join(dir, 'Foxus.exe')));

  const next = [current, ...list.filter(dir => !samePath(dir, current))].slice(0, MAX_ROOTS);
  try {
    fs.writeFileSync(FILE(), JSON.stringify({ roots: next }, null, 2));
  } catch { /* 写失败不影响运行 */ }
  return stale;
}
