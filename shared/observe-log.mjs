// ============================================================================
//  判定开关流水
//
//  记录「判定模式」总开关（settings.observeOn）的开启与关闭时刻。
//
//  关闭期间桌面端与 Day 不执行判定，该时段没有判定记录。重新开启后，
//  补作业产生的原因通常为 nowin（缺少依据），复盘时会被误认为系统无法判定。
//  本流水使 unknownReason() 可按情节时刻查询当时开关状态，归入第 8 类原因 off。
//
//  形态：只追加的 JSONL，一行一次实际切换 {ts, on, by}。
//    · 切换频率低，文件较小；永久保留，不参与归档清理；
//    · 仅在值实际变化时写入（设置页每次保存均调用 writeSettings）。
//
//  写入方：shared/settings.mjs 的 writeSettings。
//  读取方：observers/day/ai.mjs 的 unknownReason，按情节起点查询当时状态。
//
//  没有流水记录时（新机器或文件被删除）按开启处理，避免将历史时段标记为判定关闭。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from './paths.mjs';

const FILE = dataPath('shared/observe-log.jsonl');

// 读取缓存：单次判块会按情节查询上百次，不能每次 readFileSync。
// mtime 变化时重读，最多每 5 秒 stat 一次（与 labels.mjs 一致）。
// 初值 mtime 使用 -2 而非 -1：-1 为「文件不存在」的哨兵值，两者相等时
// 首次读取会进入「未变化」分支并返回空的 rows。
let cache = { at: 0, mtime: -2, rows: null };

function readRows() {
  const now = Date.now();
  if (cache.rows && now - cache.at < 5000) return cache.rows;
  let mtime = -1;
  try { mtime = fs.statSync(FILE).mtimeMs; } catch { mtime = -1; }
  if (mtime !== cache.mtime) {
    const rows = [];
    try {
      for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          const j = JSON.parse(t);
          const ts = Number(j && j.ts);
          if (Number.isFinite(ts) && typeof j.on === 'boolean') rows.push({ ts, on: j.on });
        } catch { /* 跳过无效行，单行异常不影响整份记账 */ }
      }
      rows.sort((a, b) => a.ts - b.ts);
    } catch { /* 文件不存在表示从未切换 */ }
    cache = { at: now, mtime, rows };
  } else {
    cache.at = now;
  }
  return cache.rows || [];
}

/** 记录一次切换。on 为切换后的状态，值未变化时不写入。 */
export function recordObserveToggle(on, by = 'settings') {
  const next = on !== false;
  const rows = readRows();
  const last = rows.length ? rows[rows.length - 1].on : true;   // 无流水记录时视为开启
  if (last === next) return false;
  try {
    fs.appendFileSync(FILE, JSON.stringify({ ts: Date.now(), on: next, by }) + '\n', 'utf8');
  } catch { return false; }
  cache = { at: 0, mtime: -1, rows: null };      // 下次读取时重新加载
  return true;
}

/**
 * 判断指定时刻「判定模式」是否处于关闭状态。
 * @param ts 毫秒时刻（情节起点）
 */
export function isObserveOffAt(ts) {
  const rows = readRows();
  const t = Number(ts) || 0;
  let off = false;                 // 无流水记录时视为开启
  for (const r of rows) {
    if (r.ts > t) break;
    off = !r.on;
  }
  return off;
}
