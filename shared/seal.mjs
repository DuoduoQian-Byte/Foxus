// ============================================================================
//  封存（冻结）
//
//  将已判定完成且超过申诉期的日期锁定：标签、块快照与合并结果拒绝写入，读取不受影响。
//
//  标签此前没有写入限制，补作业、清算、重跑脚本与申诉均可能修改历史数据。
//  封存用于保证历史数据定稿后不再变化。
//
//  封存条件（需同时成立）：
//    ① 日期早于昨天（超过申诉窗口：仅受理今天与昨天的申诉）；
//    ② 该日没有原始记录时直接封存；
//    ③ 该日有记录时，必须已切块且所有块状态为 judged；
//    ④ 条件不成立时保持可修改，页面显示「未锁定」。
//
//  该机制仅约束通过官方接口的写入；直接修改源码或数据文件不受限制。
//  解封仅通过开发工具（dev/unseal.mjs）执行，不提供 HTTP 接口与界面入口；
//  每次解封向 seal-audit.jsonl 追加一条审计记录。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from './paths.mjs';

const FILE = dataPath('shared/sealed.json');
const AUDIT = dataPath('shared/seal-audit.jsonl');

let cache = { at: 0, mtime: -2, map: null };

function load() {
  const now = Date.now();
  if (cache.map && now - cache.at < 5000) return cache.map;
  let mtime = -1;
  try { mtime = fs.statSync(FILE).mtimeMs; } catch { mtime = -1; }
  if (mtime !== cache.mtime || !cache.map) {
    let map = {};
    try { map = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { map = {}; }
    cache = { at: now, mtime, map };
  } else {
    cache.at = now;
  }
  return cache.map;
}

function save(map) {
  try {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(map, null, 1), 'utf8');
    fs.renameSync(tmp, FILE);
    cache = { at: 0, mtime: -2, map: null };
    return true;
  } catch { return false; }
}

/** 判断该日是否已封存。 */
export function isSealed(day) {
  const d = String(day || '');
  if (!d) return false;
  return !!load()[d];
}

/** 封存指定日期。已封存时返回 false，不重复写入。 */
export function sealDay(day, why = '') {
  const d = String(day || '');
  if (!d) return false;
  const map = { ...load() };
  if (map[d]) return false;
  map[d] = { at: Date.now(), why: String(why || '').slice(0, 80) };
  return save(map);
}

/**
 * 解封（仅用于开发工具）。解封需记录审计信息：执行者、时刻与原因。
 * @returns {boolean} 解封前是否处于封存状态
 */
export function unsealDay(day, { why = '', by = 'dev-tool' } = {}) {
  const d = String(day || '');
  if (!d) return false;
  const map = { ...load() };
  const had = !!map[d];
  if (had) {
    delete map[d];
    save(map);
  }
  try {
    fs.appendFileSync(AUDIT, JSON.stringify({
      ts: Date.now(), day: d, action: 'unseal', by: String(by).slice(0, 40),
      why: String(why).slice(0, 200), had,
    }) + '\n', 'utf8');
  } catch { /* 审计写入失败不影响解封 */ }
  return had;
}

/** 返回全部已封存日期（升序）。 */
export function sealedDays() {
  return Object.keys(load()).sort();
}

/**
 * 判断是否满足封存条件，不写入数据。
 * @param day      日期字符串
 * @param o.records 该日是否存在原始记录
 * @param o.blocks  该日的块快照（无快照时传 null）
 * @param o.today   当天日期（省略时现取）
 */
export function canSeal(day, { records = false, blocks = null, today = '', degraded = false, unknownSec = 0 } = {}) {
  const d = String(day || '');
  const td = today || (() => {
    const x = new Date(), p = n => String(n).padStart(2, '0');
    return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
  })();
  const y = new Date(td + 'T00:00:00'); y.setDate(y.getDate() - 1);
  const p = n => String(n).padStart(2, '0');
  const cut = y.getFullYear() + '-' + p(y.getMonth() + 1) + '-' + p(y.getDate());
  if (!d || d >= cut) return false;               // ① 未超过申诉窗口
  if (degraded) return false;
  // 仅当未分类秒数严格为 0 时封存。
  // 判据使用秒数与 1 秒阈值，不使用占比：占比保留 4 位小数，
  // 0.0001 的舍入误差会使所有日期无法封存。
  if (Number(unknownSec) >= 1) return false;
  if (!records) return true;                      // ② 无原始记录
  if (!Array.isArray(blocks) || !blocks.length) return false;   // ③ 有记录但未切块
  return blocks.every(b => b && b.state === 'judged');          // ③ 全部块已判定
}
