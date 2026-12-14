// ============================================================================
//  活动层干跑（2026-10-20）
//
//  用法（仓库根）：
//    node dev/test-activities.mjs 2026-10-20 2026-10-19 2026-10-16
//
//  它只读：记录 + ai-labels.json，不调模型、不写任何文件。
//  输出每个活动的显示名、名字来源（label = 块名过校验 / rule = 规则名）、
//  以及归并后的成分（带进程拆分）。用来看 A2 是否把错名和重复成分修掉。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from '../shared/paths.mjs';
import { build } from '../observers/day/segment.mjs';
import '../shared/activity-grouping.js';
import '../shared/activities.js';
import { loadAllLabels } from '../observers/day/label-files.mjs';

const A = globalThis.Activities;
const days = process.argv.slice(2);
if (!days.length) days.push('2026-10-20', '2026-10-19', '2026-10-16');

const settings = JSON.parse(fs.readFileSync(dataPath('shared/settings.json'), 'utf8'));
const labelsAll = loadAllLabels();
const hm = t => {
  const d = new Date(t);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
const pct = x => Math.round((Number(x) || 0) * 100) + '%';

for (const day of days) {
  const file = dataPath('observers/day/data/' + day + '.jsonl');
  if (!fs.existsSync(file)) { console.log('\n=== ' + day + '：没有记录文件，跳过'); continue; }
  const recs = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  if (recs.length < 2) { console.log('\n=== ' + day + '：记录不足 2 条，跳过'); continue; }
  const res = build(recs, { keepS: settings.keepS ?? 120, glanceS: settings.glanceS ?? 10 });
  const labels = {};
  for (const [k, v] of Object.entries(labelsAll)) if (v.day === day) labels[k] = v;

  const acts = A.activitiesOfDay(res.blocks, labels);
  console.log('\n=== ' + day + '：' + res.blocks.length + ' 块 → ' + acts.length + ' 个活动');
  for (const a of acts) {
    console.log('\n' + hm(a.s) + '–' + hm(a.e) + '  ' + hmDur((a.e - a.s) / 1000)
      + '  【' + a.task + '】  by=' + a.nameBy + '  sig=' + a.sig);
    for (const p of (a.mixLabel.parts || [])) {
      const apps = (p.apps || []).slice(0, 3)
        .map(x => x[0] + ' ' + hmDur(x[1])).join(' / ');
      console.log('    ' + pct(p.share).padStart(4) + '  ' + p.name
        + '  [' + p.kind + ']' + (apps ? '  ← ' + apps : ''));
    }
    // 子块原来的标签名，方便对比"以前会怎么叫"
    const old = a.subs.map(s => (labels[String(s.startTs)] || {}).task).filter(Boolean);
    if (old.length > 1) console.log('    子块名：' + old.join(' ｜ '));
  }
}

function hmDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? h + 'h' + String(m).padStart(2, '0') + 'm' : m + 'm';
}
