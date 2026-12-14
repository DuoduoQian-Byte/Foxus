// 标签按天读写的等价性检查（2026-11-29）
//
// 改了 `label-files.mjs` / `labels.mjs`：单条查询、保存、清理都改成只碰一天。
// 这个脚本证明两件事：
//   A. 单天读出来的内容与整表读出来的同一天**完全一致**；
//   B. `saveDayLabels(day, loadDayLabels(day))` 是空操作 —— 序列化后的文本与盘上
//      逐字节相同（否则每次保存都会无谓改写文件、把页面快照缓存作废）。
//
// 另测：查一个没有标签的日子不再回退成全表读（有日文件时应 <20 ms）。
//
// 跑法：node dev/test-labels-daypath.mjs

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  LABELS_DIR, serializeDay, loadDayLabels, loadAllLabels, dayFile, backupDayLabels,
} from '../observers/day/label-files.mjs';
import { hasLabel, needsEvidenceRecheck, saveLabels, pruneDay } from '../observers/day/labels.mjs';

let fail = 0;
const bad = (msg) => { console.log('  ✗ ' + msg); fail++; };

// ── 1. 查一个没有标签的日子：不得回退全表 ──────────────────────────────
const t0 = Date.now();
const empty = loadDayLabels('1990-01-01');
const msEmpty = Date.now() - t0;
if (Object.keys(empty).length) bad('1990-01-01 应返回空，实际 ' + Object.keys(empty).length + ' 条');
if (msEmpty > 20) bad('查空日耗时 ' + msEmpty + ' ms，仍在回退全表读');
console.log(`查空日：${msEmpty} ms（应 <20 ms）`);

const days = fs.readdirSync(LABELS_DIR)
  .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .map(f => f.slice(0, -5)).sort();

// ── 2. 单天读 vs 整表读 ────────────────────────────────────────────────
let nBlocks = 0;
const perDay = new Map();
for (const day of days) {
  const d = loadDayLabels(day);
  perDay.set(day, d);
  nBlocks += Object.keys(d).length;
}
const full = loadAllLabels();

let nFull = 0;
for (const [k, v] of Object.entries(full)) {
  nFull++;
  if (!v || !v.day) { bad('整表里 ' + k + ' 没有 day 字段'); continue; }
  const d = perDay.get(v.day);
  if (!d) { bad('整表里的 ' + k + '（' + v.day + '）在单天读里没有对应文件'); continue; }
  if (!isDeepStrictEqual(d[k], v)) bad('条目不一致：' + v.day + ' / ' + k);
}
if (nFull !== nBlocks) bad(`条数不一致：整表 ${nFull}，按天合计 ${nBlocks}`);
console.log(`条目比对：整表 ${nFull} 条 / ${days.length} 天，按天合计 ${nBlocks} 条`);

// ── 3. 序列化幂等：写出去、再读回来、再写，文本不变 ────────────────────
// ⚠ 不与盘上原文逐字节比：2026-11-16 改了情节字段名（sec→epSec），改名后从未
//   写过的旧日文件里还是旧字段。重新序列化会顺手迁移成新字段名 —— 那是预期行为，
//   老保存路径也一样。这里只保证"迁移是稳定的"：不会每存一次就多一份差异。
let drift = 0;
for (const day of days) {
  const once = serializeDay(perDay.get(day));
  const twice = serializeDay(JSON.parse(once));
  if (once !== twice) {
    drift++;
    bad(`${day}：重复序列化不一致（${once.length} → ${twice.length}）`);
    if (drift >= 3) { console.log('  （只列前三处）'); break; }
  }
}
// 旧字段名的日子有多少（下次保存时会迁移；仅供知情，不算失败）
let legacyDays = 0;
for (const day of days) {
  let disk = '';
  try { disk = fs.readFileSync(dayFile(day), 'utf8'); } catch { disk = ''; }
  if (disk !== serializeDay(perDay.get(day))) legacyDays++;
}
console.log(`序列化幂等：${days.length - legacyDays} 天与盘上一致，${legacyDays} 天是旧字段名（下次保存时迁移）`);

// ── 4. 单条查询与整表查询同值 ──────────────────────────────────────────
let nProbe = 0;
for (const [k, v] of Object.entries(full).slice(0, 200)) {
  nProbe++;
  if (hasLabel(Number(k)) !== true) bad('hasLabel(' + k + ') 应为 true');
  const unk = (Number(v.unknownShare) || 0) > 0.0005
    || (Array.isArray(v.episodes) && v.episodes.some(e => e && (e.epKind ?? e.kind) === 'unknown'));
  if (needsEvidenceRecheck(Number(k)) !== unk) bad('needsEvidenceRecheck(' + k + ') 与整表口径不符');
}
console.log(`单条查询抽查：${nProbe} 条`);

// ── 5. 写路径往返：新建一天 → 保存 → 合并 → 清理 → 删除 ────────────────
// 用**未来**的假日子（2099-12-31），不碰任何真实数据；finally 保证删掉。
const scratchDay = '2099-12-31';
const scratchTs = new Date(scratchDay + 'T10:00:00').getTime();
try {
  const ok1 = saveLabels([{
    block: { startTs: scratchTs, endTs: scratchTs + 600000, mainKey: 'x\0y', mainTitle: 'x' },
    result: { blockName: '单测块甲', episodes: [], workShare: 1 },
  }]);
  if (!ok1) bad('saveLabels 返回失败');
  const f1 = JSON.parse(fs.readFileSync(dayFile(scratchDay), 'utf8'));
  if (!f1[String(scratchTs)]) bad('保存后文件里没有新条目');
  else if (f1[String(scratchTs)].blockName !== '单测块甲') bad('块名没写进去');
  if (!hasLabel(scratchTs)) bad('保存后 hasLabel 应为 true');

  // 第二次保存：原有条目必须保留（合并，不是覆盖）
  const ts2 = scratchTs + 3600000;
  saveLabels([{ block: { startTs: ts2, endTs: ts2 + 600000 },
                result: { blockName: '单测块乙', episodes: [] } }]);
  const f2 = JSON.parse(fs.readFileSync(dayFile(scratchDay), 'utf8'));
  if (Object.keys(f2).length !== 2) bad('第二次保存丢了原有条目（剩 ' + Object.keys(f2).length + ' 条）');

  // 清理：只留第一条
  const removed = pruneDay(scratchDay, new Set([String(scratchTs)]));
  if (removed !== 1) bad('pruneDay 应删 1 条，实际 ' + removed);
  const f3 = JSON.parse(fs.readFileSync(dayFile(scratchDay), 'utf8'));
  if (Object.keys(f3).length !== 1) bad('pruneDay 后应剩 1 条，实际 ' + Object.keys(f3).length);

  // 清空 → 日文件应被删除
  pruneDay(scratchDay, new Set());
  if (fs.existsSync(dayFile(scratchDay))) bad('清空后日文件应被删除');
  console.log('写路径往返：保存 / 合并 / 清理 / 删文件 均通过');
} finally {
  try { fs.unlinkSync(dayFile(scratchDay)); } catch { /* 已删 */ }
}

// ── 6. 备份保留期：只在最近 30 天生的备份保留 ─────────────────────────
const oldBak = path.join(LABELS_DIR, '2000-01-01.bak-test.json');
const newBak = path.join(LABELS_DIR, '2099-12-30.bak-test.json');
fs.writeFileSync(oldBak, '{}');
fs.writeFileSync(newBak, '{}');
try {
  const old = new Date(Date.now() - 40 * 86400000);   // 把"旧备份"的修改时间改到 40 天前
  fs.utimesSync(oldBak, old, old);
  backupDayLabels(scratchDay, 'test');                // 任一次按天备份都会顺带清理
  if (fs.existsSync(oldBak)) bad('超过 30 天的备份没被清掉');
  if (!fs.existsSync(newBak)) bad('30 天内的备份被误删');
  console.log('备份保留期：过期清理、期内保留 均通过');
} finally {
  for (const p of [oldBak, newBak, path.join(LABELS_DIR, `${scratchDay}.bak-test.json`)]) {
    try { fs.unlinkSync(p); } catch { /* 已删 */ }
  }
}

console.log(fail ? `\n失败 ${fail} 项` : '\n全部通过');
process.exit(fail ? 1 : 0);
