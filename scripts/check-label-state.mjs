// ============================================================================
//  块状态与标签一致性体检（2026-12-05）
//
//  回答：有没有块被标成 `judged`、却拿不出有效标签。
//  这类脱钩的后果：页面按标签算“待判定”，后端按 state 认为已判完，永远不再补判。
//  12-04 的 7 块就是这样产生的。
//
//  规则：
//    · 只看 `state === 'judged'` 的块；`closed`（还没判）与 `open` 不算异常；
//    · 有效标签 = 存在 + `labelFitsBlock` 通过（起点相同、终点差 ≤ 容差）；
//    · 跳过已封存 / 已归档的日子（标签可能已按保留期移出，不由本检查负责）。
//
//  用法：node dev/check-label-state.mjs
//  退出码：0 = 全部一致；1 = 有异常。
//  只读，不调模型、不写文件。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { labelFitsBlock } from '../observers/day/labels.mjs';
import { isSealed } from '../shared/seal.mjs';
import { isArchived } from '../shared/archive.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const BLOCKS = path.join(ROOT, 'observers/day/dev-blocks');
const LABELS = path.join(ROOT, 'observers/day/labels');

const hm = ts => {
  const d = new Date(Number(ts) || 0);
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
};

const problems = [];
let days = 0;
let judged = 0;

for (const f of fs.readdirSync(BLOCKS).filter(x => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
  const day = f.slice(0, 10);
  if (isSealed(day) || isArchived(day)) continue;
  days++;
  let snap;
  try { snap = JSON.parse(fs.readFileSync(path.join(BLOCKS, f), 'utf8')); } catch { continue; }
  const labsRaw = fs.existsSync(path.join(LABELS, f))
    ? JSON.parse(fs.readFileSync(path.join(LABELS, f), 'utf8')) : {};
  const labs = labsRaw.labels || labsRaw;
  for (const b of snap.blocks || []) {
    if (b.state !== 'judged') continue;
    judged++;
    const l = labs[String(b.startTs)];
    if (!l) { problems.push(day + ' ' + hm(b.startTs) + ' 无标签'); continue; }
    if (!labelFitsBlock(l, b)) {
      problems.push(day + ' ' + hm(b.startTs) + ' 标签终点不符（标签 '
        + hm(l.endTs) + ' / 块 ' + hm(b.endTs) + '）');
    }
  }
}

if (problems.length) {
  console.log('judged 块与标签不一致：' + problems.length + ' 处');
  for (const p of problems) console.log('  ' + p);
  console.log('检查范围：' + days + ' 天 / ' + judged + ' 个 judged 块');
  process.exit(1);
}
console.log('块状态与标签一致：' + days + ' 天 / ' + judged + ' 个 judged 块');
