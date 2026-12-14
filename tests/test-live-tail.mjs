// ============================================================================
//  在线层起点与块尾落后自检（observers/day/live-blocks.mjs）
//  跑法：node dev/test-live-tail.mjs
// ============================================================================

import assert from 'node:assert';
import { buildLiveBlocks, liveStartOf, tailLagOf } from '../observers/day/live-blocks.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };
const t = s => new Date('2026-12-06T' + s).getTime();

ok('在线层起点：块尾优先于 settledUntil', () => {
  assert.equal(liveStartOf(t('08:33:00'), t('09:50:00')), t('08:33:00'));
  assert.equal(liveStartOf(t('09:50:00'), t('08:33:00')), t('09:50:00'));
});

ok('在线层起点：没有块才退回 settledUntil', () => {
  assert.equal(liveStartOf(0, t('09:50:00')), t('09:50:00'));
  assert.equal(liveStartOf(0, 0), 0);
});

ok('settledUntil 领先快照时，在线层仍从块尾补到最新记录', () => {
  const recs = [];
  for (let x = t('08:00:00'); x <= t('09:41:00'); x += 5000) {
    recs.push({ scrapeAt: x, app: 'Code', title: 'a.js', idle_s: 0 });
  }
  const from = liveStartOf(t('08:33:00'), t('09:50:00'));
  const lv = buildLiveBlocks(recs, { keepS: 120, glanceS: 10, breakS: 600 }, { settledUntil: from });
  const tail = (lv.opens || []).reduce((a, b) => Math.max(a, b.endTs), 0);
  assert.equal(tail, t('09:41:00'));
});

ok('块尾落后自检：有活动、块停在旧位置 → 落后', () => {
  const r = tailLagOf([{ endTs: t('08:33:00') }], t('09:41:00'));
  assert.equal(r.lastActiveTs, t('09:41:00'));
  assert.equal(r.tailEnd, t('08:33:00'));
  assert.equal(r.lagMs, t('09:41:00') - t('08:33:00'));
});

ok('块尾落后自检：最后活动就是块尾（离开后的心跳不算） → 不落后', () => {
  const leave = t('08:33:00');
  const r = tailLagOf([{ endTs: leave }], leave);
  assert.equal(r.lastActiveTs, leave);
  assert.equal(r.lagMs, 0);
});

ok('块尾落后自检：块追到最新活动 → 不落后', () => {
  const r = tailLagOf([{ endTs: t('09:40:00') }], t('09:40:00'));
  assert.equal(r.lagMs, 0);
});

ok('块尾落后自检：不知道最后活动 → 不参与判断', () => {
  const r = tailLagOf([{ endTs: t('08:33:00') }], 0);
  assert.equal(r.lastActiveTs, 0);
  assert.ok(r.lagMs < 0);
});

console.log('\n通过 ' + n + ' 项');
