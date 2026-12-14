// 更新检查纯逻辑用例（F6 的离线部分）：node dev/test-update-check.mjs
import assert from 'node:assert/strict';
import {
  parseVersion, compareVersions, validateManifest, normalizeState, dateStr,
  lastNoon, nextNoon, autoDue, msUntilNext, recordAttempt, fetchManifest, RETRY_MS, MAX_ATTEMPTS_PER_DAY
} from '../app/update-check.mjs';

// 版本号
assert.deepEqual(parseVersion('0.1.0'), [0, 1, 0]);
assert.equal(parseVersion('v0.1.0'), null);
assert.equal(parseVersion('1.2'), null);
assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
assert.equal(compareVersions('9.9.9', '0.1.0'), 1);
assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
assert.equal(compareVersions('0.1.0', '0.2.0'), -1);

// 清单校验
const good = { version: '9.9.9', date: '2026-12-14', download: 'https://example.com/a.exe', notes: 'https://example.com/n' };
assert.equal(validateManifest(good).ok, true);
assert.equal(validateManifest({ ...good, version: 'v9.9.9' }).ok, false);
assert.equal(validateManifest({ ...good, download: 'http://example.com/a.exe' }).ok, false);
assert.equal(validateManifest({ ...good, notes: 'javascript:alert(1)' }).ok, false);
assert.equal(validateManifest(null).ok, false);
assert.equal(validateManifest({}).ok, false);

// 时间点
const t = (s) => new Date(s).getTime();   // 本地时间字符串
const d9 = t('2026-12-14T09:00:00');
const d13 = t('2026-12-14T13:00:00');
assert.equal(dateStr(d13), '2026-12-14');
assert.equal(lastNoon(d9), t('2026-12-13T12:00:00'));
assert.equal(lastNoon(d13), t('2026-12-14T12:00:00'));
assert.equal(nextNoon(d9), t('2026-12-14T12:00:00'));
assert.equal(nextNoon(d13), t('2026-12-15T12:00:00'));

// 启动补检 / 每日 12:00
let s = normalizeState(null);
assert.equal(autoDue(s, d9), true);                     // 从未检查
s = recordAttempt(s, d13, true);
assert.equal(autoDue(s, d13 + 1000), false);            // 本轮已成功
assert.equal(msUntilNext(s, d13), t('2026-12-15T12:00:00') - d13);
// 次日 12:00 之前仍属上一轮
assert.equal(autoDue(s, t('2026-12-15T11:59:00')), false);
assert.equal(autoDue(s, t('2026-12-15T12:00:00')), true);

// 失败重试：2 小时后，当天最多 3 次
s = normalizeState(null);
s = recordAttempt(s, d9, false);
assert.equal(autoDue(s, d9 + RETRY_MS - 1), false);
assert.equal(autoDue(s, d9 + RETRY_MS), true);
assert.equal(msUntilNext(s, d9 + 1000), RETRY_MS - 1000);
s = recordAttempt(s, d9 + RETRY_MS, false);
assert.equal(autoDue(s, d9 + 2 * RETRY_MS), true);
s = recordAttempt(s, d9 + 2 * RETRY_MS, false);
assert.equal(s.attemptsToday, MAX_ATTEMPTS_PER_DAY);
assert.equal(autoDue(s, d9 + 3 * RETRY_MS), false);     // 当天用尽
assert.equal(msUntilNext(s, d9 + 3 * RETRY_MS), nextNoon(d9 + 3 * RETRY_MS) - (d9 + 3 * RETRY_MS));
// 次日次数重置
assert.equal(autoDue(s, t('2026-12-15T12:00:00')), true);
s = recordAttempt(s, t('2026-12-15T12:00:00'), true);
assert.equal(s.attemptsToday, 1);

// 状态归一
assert.deepEqual(normalizeState({ lastSuccessAt: 5 }), {
  lastSuccessAt: 5, lastAttemptAt: 0, lastAttemptDate: '', attemptsToday: 0, lastPromptedVersion: '', lastManifest: null
});
assert.deepEqual(normalizeState('bad'), normalizeState(null));

// fetchManifest：假清单 / 404 / 抛错 / 超时异常
const fake = (resp) => async () => resp;
assert.equal((await fetchManifest(fake({ ok: true, json: async () => good }))).manifest.version, '9.9.9');
assert.equal((await fetchManifest(fake({ ok: false }))).ok, false);
assert.equal((await fetchManifest(async () => { throw new Error('timeout'); })).ok, false);
assert.equal((await fetchManifest(fake({ ok: true, json: async () => { throw new Error('bad json'); } }))).ok, false);

console.log('test-update-check: 全部通过');
