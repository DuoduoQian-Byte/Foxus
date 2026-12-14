// ============================================================================
//  数据根解析
//
//  所有可写数据（设置、流水、标签、缓存）的路径由本模块给出；其他模块不再以
//  import.meta.dirname 自行拼接。代码资源（模板、脚本、提示词源文件）仍以代码根为准。
//
//  解析顺序：
//    1. 环境变量 FOXUS_DATA_DIR；
//    2. 代码根下存在旧数据时，原地使用代码根；
//    3. 默认目录 %LOCALAPPDATA%\Foxus。
//  旧数据原地读取，不搬迁；搬迁属于数据迁移，需单独授权。
//
//  约束：本模块只依赖 Node 内置模块，不得 import 业务模块，否则会与 settings.mjs
//  形成循环依赖。取路径时尝试创建父目录，失败时忽略：读取仍可进行，写入由调用方
//  处理错误。
// ============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 代码根：仓库根或安装目录根。 */
export const CODE_ROOT = path.join(import.meta.dirname, '..');

/** 旧版数据位置标记。任一存在即认定代码根为数据根，避免误判后数据「消失」。 */
const LEGACY_MARKERS = [
  'shared/settings.json',
  'shared/browser-settings.json',
  'shared/pass-state.json',
  'shared/advanced.json',
  'observers/day/data',
  'observers/day/labels',
  'observers/desktop/window-cache.json',
];

function defaultDataRoot() {
  const base = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Foxus')
    : path.join(os.homedir(), '.foxus');
  return base;
}

const envRoot = String(process.env.FOXUS_DATA_DIR || '').trim();
const hasLegacy = LEGACY_MARKERS.some(rel => fs.existsSync(path.join(CODE_ROOT, rel)));

/** 数据根（绝对路径）。 */
export const DATA_ROOT = envRoot ? path.resolve(envRoot)
  : hasLegacy ? CODE_ROOT
  : defaultDataRoot();

/** 数据根的来源：'env' | 'legacy' | 'default'，用于启动日志与排查。 */
export const DATA_SOURCE = envRoot ? 'env' : hasLegacy ? 'legacy' : 'default';

const ensured = new Set();

/** 数据根下某个相对路径的绝对路径。首次取用时创建父目录，失败时忽略。 */
export function dataPath(rel) {
  const p = path.join(DATA_ROOT, rel);
  const dir = path.dirname(p);
  if (!ensured.has(dir)) {
    ensured.add(dir);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 无权限时由写入方处理 */ }
  }
  return p;
}
