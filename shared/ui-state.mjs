// ============================================================================
//  数据根身份与界面偏好（2026-12-12）
//
//  目的：让「一个数据文件夹 = 一个用户」成立。
//    · root-id：数据根创建时生成一次，随文件夹走。页面用它判断 localStorage
//      里的缓存是否属于当前数据根：不同 = 换了数据根（清空，回到首态），
//      缺失 = 新机器或清过用户态（从数据根恢复）。
//    · ui-state.json：界面偏好（引导、主题、字号、密度、浮窗位置）的权威副本。
//      页面仍以 localStorage 为即时读写层，变化异步镜像到这里，
//      因此启动与交互速度不受影响。
//
//  只做文件读写与白名单校验，不 import 业务模块（与 paths.mjs 同一约束）。
//  页面侧的键清单在 page-main.js 的 UI_MIRROR_KEYS，两处必须一致。
// ============================================================================

import fs from 'node:fs';
import crypto from 'node:crypto';
import { dataPath } from './paths.mjs';

/** 允许镜像的界面键。 */
export const UI_STATE_KEYS = [
  'fc-guide-done2', 'fc-guide-open', 'fc-guide-pos2',
  'fc-light', 'focusFontScale', 'focusFontBase',
  'fc-day-density', 'fc-week-density', 'foxus-sum-mode',
];

const ROOT_FILE = dataPath('shared/root-id');
const STATE_FILE = dataPath('shared/ui-state.json');
const MAX_BYTES = 64 * 1024;
const MAX_VALUE = 4096;

let _root = null;

/** 数据根标识。不存在时生成一次；不可写时返回空串，页面据此跳过镜像。 */
export function dataRootId() {
  if (_root !== null) return _root;
  try {
    const s = fs.readFileSync(ROOT_FILE, 'utf8').trim();
    if (/^[0-9a-f-]{8,64}$/i.test(s)) { _root = s; return _root; }
  } catch { /* 不存在：下面生成 */ }
  const id = crypto.randomUUID();
  try {
    fs.writeFileSync(ROOT_FILE, id, { flag: 'wx' });
    _root = id;
  } catch {
    // 并发启动时另一个进程刚写入：采用它的值。
    try { _root = fs.readFileSync(ROOT_FILE, 'utf8').trim(); }
    catch { _root = ''; }
  }
  return _root;
}

/** 读取界面偏好；文件不存在或损坏时返回空状态。 */
export function readUiState() {
  try {
    const o = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const src = (o && typeof o.state === 'object' && o.state) || {};
    const state = {};
    for (const k of UI_STATE_KEYS) {
      if (typeof src[k] === 'string') state[k] = src[k].slice(0, MAX_VALUE);
    }
    return { state, updatedAt: Number(o && o.updatedAt) || 0 };
  } catch {
    return { state: {}, updatedAt: 0 };
  }
}

/** 合并写入。值为字符串表示设置，null 表示删除；未知键忽略。原子写。 */
export function writeUiState(patch) {
  const cur = readUiState();
  const next = { ...cur.state };
  let changed = false;
  for (const [k, v] of Object.entries(patch || {})) {
    if (!UI_STATE_KEYS.includes(k)) continue;
    if (v === null) {
      if (k in next) { delete next[k]; changed = true; }
    } else if (typeof v === 'string') {
      const s = v.slice(0, MAX_VALUE);
      if (next[k] !== s) { next[k] = s; changed = true; }
    }
  }
  if (!changed) return { state: next, updatedAt: cur.updatedAt };
  const out = { version: 1, updatedAt: Date.now(), state: next };
  const text = JSON.stringify(out);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('界面偏好超过大小上限');
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, STATE_FILE);
  return { state: next, updatedAt: out.updatedAt };
}

/** 页面首帧前注入的内容。 */
export function uiBootState() {
  const r = readUiState();
  return { rootId: dataRootId(), state: r.state, updatedAt: r.updatedAt };
}
