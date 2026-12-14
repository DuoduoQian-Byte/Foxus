// 网页访问段落盘层的自检：字段、拒绝条件、追加/读取、去重
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeVisit, appendVisits, readVisits } from '../observers/day/visits.mjs';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : `\n      得到 ${JSON.stringify(got)}\n      期望 ${JSON.stringify(want)}`));
};

const base = { startAt: 1_700_000_000_000, writtenAt: 1_700_000_000_500,
  leaveTs: 1_700_000_003_000,
  visitId: 'v1', seq: 1, title: '标题', url: 'https://example.com/a', host: 'example.com', final: 1 };
const r = normalizeVisit(base);
eq('合法记录通过', !!r.visit, true);
eq('t 由服务端按 writtenAt 生成', typeof r.visit.t, 'string');
eq('字段原样保留', [r.visit.startAt, r.visit.writtenAt, r.visit.leaveTs, r.visit.visitId, r.visit.seq, r.visit.final],
  [base.startAt, base.writtenAt, base.leaveTs, 'v1', 1, 1]);
const legacy = normalizeVisit({ ts: base.startAt, leaveTs: base.leaveTs, visitId: 'v2', seq: 1,
  title: 'x', url: 'https://example.com/', host: 'example.com', final: 1 });
eq('旧 ts 行被拒（不再补 startAt）', !!legacy.error, true);
eq('app 缺省补 msedge（旧扩展没报这个字段）', r.visit.app, 'msedge');
eq('app 原样保留（换浏览器后由后台报上来）',
  normalizeVisit({ ...base, app: 'chrome' }).visit.app, 'chrome');
eq('host 缺失时从 url 推导', normalizeVisit({ ...base, host: '' }).visit.host, 'example.com');
eq('leaveTs 不晚于 startAt 被拒', !!normalizeVisit({ ...base, leaveTs: base.startAt }).error, true);
eq('url 为空被拒', !!normalizeVisit({ ...base, url: '', host: '' }).error, true);
eq('file:// 允许空 host', !!normalizeVisit({ ...base, url: 'file:///C:/a.pdf', host: '' }).visit, true);
eq('chrome:// 从 URL 推导 host', normalizeVisit({ ...base, url: 'chrome://extensions/', host: '' }).visit.host, 'extensions');
eq('seq=0 被拒', !!normalizeVisit({ ...base, seq: 0 }).error, true);
eq('final 非 1 记 0', normalizeVisit({ ...base, final: 0 }).visit.final, 0);
const cv = normalizeVisit({ ...base, pageAction: 'mask-release', pageD: 0.9, pageC: 0.9,
  pageWhy: '', decidedAt: 123 }).visit;
eq('结论字段原样保留', [cv.pageAction, cv.pageD, cv.pageC, cv.decidedAt], ['mask-release', 0.9, 0.9, 123]);
eq('pageD=null 不会被写成 0', normalizeVisit({ ...base, pageD: null, pageC: null }).visit.pageD, null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-visits-'));
const dayOf = ts => {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const a = appendVisits(dir, [base, { ...base, seq: 2, startAt: base.leaveTs, writtenAt: base.leaveTs + 500, leaveTs: base.leaveTs + 1000 }]);
eq('追加两条', [a.written, a.skipped], [2, 0]);
const again = appendVisits(dir, [base]);
eq('重复 visitId+seq 被去重', [again.written, again.skipped], [0, 1]);
const rows = readVisits(dir, dayOf(base.startAt));
eq('读回两条', rows.length, 2);
eq('读回的 seq 顺序', rows.map(x => x.seq), [1, 2]);

try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
console.log('\n' + (fail === 0 ? '全部通过（' + pass + ' 项）' : fail + ' 项没过'));
process.exit(fail ? 1 : 0);
