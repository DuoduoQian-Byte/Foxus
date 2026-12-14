// ============================================================================
//  放行配额：服务端仅负责存储，规则位于共用文件。
//
//  规则（四种出口、每天各一次、午夜重置、按目标隔离的临时放行、合并规则）
//  全部位于 observers/browser/pass-rules.js，浏览器扩展与桌面端共用同一份源码。
//  本模块仅负责：读取文件 → 交由规则整理 → 写回。
//
//  共用文件位于扩展目录的原因：Chrome 扩展只能加载自身目录中的文件（MV3 限制），
//  且 content script 不支持 ESM 静态导入，因此无法在中间位置存放并由两端分别导入。
//  服务端导入扩展目录中的该文件，是保持单一源码的唯一方式；
//  路径变更时会直接报错，且只需修改一处。
//
//  不得在本模块重新实现规则：两份实现会产生差异，且差异出现时两边均能正常运行。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataPath } from './paths.mjs';

const SHARED = path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'pass-rules.js');
const FILE = dataPath('shared/pass-state.json');

let R;
try {
  const mod = await import(pathToFileURL(SHARED).href);
  R = mod.default || globalThis.FocusPassRules;
  if (!R || !R.PASS_KINDS) throw new Error('文件在，但没导出 API');
} catch (e) {
  // 此处必须抛出异常：静默降级会导致两端规则不一致且无法察觉
  throw new Error('读不到共用的放行规则（' + SHARED + '）：' + (e && e.message));
}

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};                       // 文件不存在或损坏时视为当日未使用
  }
}

function save(state) {
  try {
    fs.writeFileSync(FILE, JSON.stringify(state), 'utf8');
    return true;
  } catch (e) {
    // 写入失败必须记录：静默失败会丢失已使用次数，导致额外获得放行机会且无法察觉。
    console.error('  [pass] 配额写不进去：' + (e && e.message));
    return false;
  }
}

/** 四种出口的名称与时长，供控制台显示，不在此处重新定义（来源为共用规则）。 */
export function passKinds() {
  return R.PASS_KINDS.map(k => ({ key: k.key, label: k.label, minutes: k.minutes }));
}

/**
 * 返回当日完整放行状态（包含所有目标的临时放行）。
 * readPass(target) 仅返回单个目标的剩余时长，控制台「遮罩层与放行」需要全量数据。
 * 两者读取同一文件并使用同一套 normalizeState。
 */
export function readPassState(now = Date.now()) {
  return R.normalizeState(load(), now);
}

/**
 * 重置当日放行配额（仅用于开发者调试）。
 * 清除四项出口的已使用状态与所有目标的临时放行。
 * 仅修改 used 与 tempPasses，写入失败需报告（同 save）。
 */
export function resetPass(now = Date.now()) {
  // resetAt 供扩展判断：扩展本地保存旧 used，对账时会合并已使用次数。
  // 携带该时刻后，扩展可判断本地数据早于重置，本轮不执行合并。
  const ok = save({ day: R.todayStr(now), used: {}, tempPasses: {}, resetAt: now });
  return { ok, state: readPassState(now) };
}

/**
 * 读取当前有效状态。
 * @param target 调用方目标，临时放行按目标计算（网页传域名，桌面传进程名）
 */
export function readPass(target = '', now = Date.now()) {
  const s = R.normalizeState(load(), now);
  const left = R.tempLeftMs(s, target, now);
  return { day: s.day, used: s.used, target, resetAt: s.resetAt || 0,
           tempUntil: left ? now + left : null, tempLeftMs: left };
}

/** 使用一个出口。已使用时原样返回，不修改状态。 */
export function usePass(key, target = '', now = Date.now()) {
  const kind = R.PASS_KINDS.find(k => k.key === key);
  if (!kind) return { error: '没有这个出口：' + key };
  const r = R.consume(load(), kind, target, now);
  if (r.error) return { error: r.error, state: readPass(target, now) };
  save(r.state);
  return { state: readPass(target, now) };
}

/**
 * 合并另一端离线期间使用的次数。每种出口每天一次，合并为单调操作，不会丢失。
 * 临时放行不参与合并：两端目标键不同，分别计算。
 *
 * clientResetAt 为调用方最后一次见到的重置时刻。服务端重置后，
 * 调用方本地 used 仍为旧值，此时不合并，否则重置会被撤销。
 * @param target 同时返回该目标的临时放行状态，使扩展单次往返获取两项数据。
 */
export function mergePass(used = {}, target = '', now = Date.now(), clientResetAt = 0) {
  const cur = R.normalizeState(load(), now);
  if (Number(clientResetAt) < cur.resetAt) return readPass(target, now);
  save(R.mergeUsed(cur, used, now));
  return readPass(target, now);
}
