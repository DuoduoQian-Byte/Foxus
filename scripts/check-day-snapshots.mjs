#!/usr/bin/env node
// 历史日永久显示快照的静态检查（2026-12-03）。
//
// 检查三类事：
//   ① 结构：顶层 14 字段、daySnapshotVersion、16 个情节字段、无旧名 / 状态字段；
//   ② 完结条件：无 open 块、unknown 情节为 0、unknownShare 为 0、三类占比和为 1；
//   ③ 存在性：已封存的日子必须有快照；今天不许有快照。
//
// ⚠ 历史快照是只读存档：占比和超出容差只报**警告**，不改文件、不判失败。
//   新封存日子的写入校验在 `observers/day/day-snapshot.mjs`，那里是严格的。

import { snapshotDays, readDaySnapshot, validateDaySnapshot }
  from '../observers/day/day-snapshot.mjs';
import { sealedDays } from '../shared/seal.mjs';

function todayKey() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

const days = snapshotDays().sort();
let bad = 0, warned = 0, blocks = 0, episodes = 0;

for (const day of days) {
  const snap = readDaySnapshot(day);
  if (!snap) {
    bad++;
    console.error('✗ ' + day + '：读不出来');
    continue;
  }
  const v = validateDaySnapshot(day, snap, { strictShares: false });
  blocks += Array.isArray(snap.blocks) ? snap.blocks.length : 0;
  for (const L of Object.values(snap.labels || {})) {
    episodes += Array.isArray(L && L.episodes) ? L.episodes.length : 0;
  }
  if (!v.ok) {
    bad++;
    console.error('✗ ' + day + '：' + v.errors.slice(0, 6).join('；')
      + (v.errors.length > 6 ? '；…' : ''));
    continue;
  }
  if (v.warnings.length) {
    warned++;
    console.log('⚠ ' + day + '：' + v.warnings.slice(0, 3).join('；')
      + (v.warnings.length > 3 ? '；…' : ''));
  }
}

// 已封存的日子必须有快照（生成失败 / 删除前置条件都靠这一条兜住）。
const have = new Set(days);
const missing = sealedDays().filter(d => !have.has(d));
for (const d of missing) console.error('✗ 已封存但没有快照：' + d);

// 今天与未来不许有快照（今天一直在长，不能固化）。
const td = todayKey();
const early = days.filter(d => d >= td);
for (const d of early) console.error('✗ 今天或未来不该有快照：' + d);

const failed = bad + missing.length + early.length;
console.log('');
console.log('快照检查：' + days.length + ' 天 / ' + blocks + ' 块 / ' + episodes + ' 条情节；'
  + '结构失败 ' + bad + ' 天，占比警告 ' + warned + ' 天，缺快照 ' + missing.length + ' 天，'
  + '今天或未来 ' + early.length + ' 天');
if (failed) {
  console.error('快照检查未通过：' + failed + ' 项');
  process.exit(1);
}
console.log('快照检查通过。');
