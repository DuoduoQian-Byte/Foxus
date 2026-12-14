// ============================================================================
//  显示层快照一致性检查（2026-11-28）
//
//  用途：证明「页面改读快照」前后数据一致。对同一批历史日，逐字段比较：
//    `/api/view`（快照）  vs  `/api/labels`（旧路径）
//  比较项：块列表（起止 + 秒数）、两套摘要（model / realtime）。
//
//  用法（仓库根）：
//    node dev/check-view-cache.mjs            # 全部历史日
//    node dev/check-view-cache.mjs --days=10  # 最近 10 天
//  ⚠ 今天不比较（今天不进 2a，开放段两边本来就不同）。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from '../shared/paths.mjs';

const base = 'http://127.0.0.1:8080';
const dir = dataPath('observers/day/data');
const pad = n => String(n).padStart(2, '0');
const d = new Date();
const todayKey = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(f));
const all = [...new Set(files.map(f => f.slice(0, 10)))].filter(x => x < todayKey).sort();
const arg = process.argv.find(a => a.startsWith('--days='));
const limit = arg ? Math.max(1, Number(arg.split('=')[1]) || all.length) : all.length;
const list = all.slice(-limit);

const st = await (await fetch(base + '/api/settings')).json();
const seg = `keepS=${st.keepS}&glanceS=${st.glanceS}`;

const blocksSig = b => (b || []).map(x =>
  `${x.startTs}-${x.endTs}-${Math.round(Number(x.eff ?? x.span) || 0)}`).join(',');
const sumSig = s => s ? JSON.stringify([s.model, s.realtime]) : 'null';

let bad = 0;
for (const day of list) {
  try {
    const [v, l] = await Promise.all([
      (await fetch(`${base}/api/view?day=${day}&${seg}`)).json(),
      (await fetch(`${base}/api/labels?day=${day}&${seg}`)).json(),
    ]);
    const diffs = [];
    if (blocksSig(v.blocks) !== blocksSig(l.blocks)) diffs.push('块列表');
    if (sumSig(v.summary) !== sumSig(l.summary)) diffs.push('摘要');
    if (!Array.isArray(v.weekBlocks)) diffs.push('缺 weekBlocks');
    if (diffs.length) { bad++; console.log(`${day}  ❌ ${diffs.join(' / ')}`); }
    else console.log(`${day}  ✅ 块 ${(v.blocks || []).length}`);
  } catch (e) {
    bad++;
    console.log(`${day}  ❌ 请求失败：${e.message}`);
  }
}
console.log(bad ? `有 ${bad} 天不一致` : '全部一致');
