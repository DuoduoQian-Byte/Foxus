// 归属层单测（2026-11-24，阶段 2 / P7）
// 运行：node dev/test-link.mjs
import assert from 'node:assert/strict';
import { linkWindow, linkPage, pickLatest, linkAt } from '../observers/day/link.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

const T0 = 1_700_000_000_000;

/** 造一条 mappingOut（16 字段齐全）。 */
const mo = (o = {}) => ({
  writtenAt: 0, fgAt: 0, moSrc: 'decisions', basis: '', basisWhy: '', action: 'pass',
  dSeen: null, cSeen: null, catSeen: '', siteKind: '', host: '',
  app: '', title: '', evSide: 'win', cls: '', url: '',
  ...o,
});

/** 造一条情节。 */
const ep = (o = {}) => ({
  startTs: T0, endTs: T0 + 600_000, app: 'Code', title: 'main', epUrl: '',
  ...o,
});

console.log('\n【一】窗口归属');

ok('进程 + 标题相同 → 命中', () => {
  const r = linkWindow(ep(), mo({ fgAt: T0 + 1000, app: 'Code', title: 'main' }));
  assert.equal(r && r.rule, 'time-app-title');
  assert.equal(r.at, T0 + 1000);
});

ok('进程不同 → 不命中', () => {
  assert.equal(linkWindow(ep(), mo({ fgAt: T0 + 1000, app: 'Notepad', title: 'main' })), null);
});

ok('标题不同 → 不命中', () => {
  assert.equal(linkWindow(ep(), mo({ fgAt: T0 + 1000, app: 'Code', title: 'other' })), null);
});

ok('用户白名单是进程级：标题不同也命中', () => {
  const r = linkWindow(ep(), mo({ fgAt: T0 + 1000, app: 'Code', title: 'changed',
                                   basisWhy: 'user-whitelist' }));
  assert.equal(r && r.rule, 'whitelist-app');
});

ok('微信主窗口两种标题等价', () => {
  const e = ep({ app: 'Weixin', title: '微信' });
  const r = linkWindow(e, mo({ fgAt: T0 + 1000, app: 'Weixin', title: 'Weixin' }));
  assert.equal(r && r.rule, 'wx-title');
});

ok('窗口起点放宽 2 秒，终点不放宽', () => {
  assert.ok(linkWindow(ep(), mo({ fgAt: T0 - 1500, app: 'Code', title: 'main' })));
  assert.equal(linkWindow(ep(), mo({ fgAt: T0 - 3000, app: 'Code', title: 'main' })), null);
  assert.equal(linkWindow(ep(), mo({ fgAt: T0 + 600_000, app: 'Code', title: 'main' })), null);
  assert.ok(linkWindow(ep(), mo({ fgAt: T0 + 600_000 - 1, app: 'Code', title: 'main' })));
});

ok('epRanges 优先：包络里的空档不命中', () => {
  const e = ep({ epRanges: [[T0, T0 + 60_000], [T0 + 300_000, T0 + 360_000]] });
  assert.ok(linkWindow(e, mo({ fgAt: T0 + 30_000, app: 'Code', title: 'main' })));
  assert.equal(linkWindow(e, mo({ fgAt: T0 + 120_000, app: 'Code', title: 'main' })), null);
});

ok('网页判定不归窗口', () => {
  assert.equal(linkWindow(ep(), mo({ evSide: 'page', fgAt: T0 + 1000, app: 'Code', title: 'main' })), null);
});

ok('fgAt 优先于 writtenAt', () => {
  // writtenAt 落在情节之外、fgAt 落在之内：按 fgAt 归属
  const r = linkWindow(ep(), mo({ fgAt: T0 + 1000, writtenAt: T0 + 900_000,
                                  app: 'Code', title: 'main' }));
  assert.ok(r);
});

console.log('\n【二】网页归属');

const PURL = 'https://example.com/a';

ok('有 epUrl：URL 精确命中', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, host: 'example.com', url: PURL })]);
  assert.equal(list.length, 1);
  assert.equal(list[0].rule, 'url');
});

ok('有 epUrl：同 host 不同 URL 不命中', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, host: 'example.com',
                                 url: 'https://example.com/b' })]);
  assert.equal(list.length, 0);
});

ok('有 epUrl：不退回标题', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, title: 'A',
                                 url: 'https://example.com/other' })]);
  assert.equal(list.length, 0);
});

ok('网页时间容差 ±2 分钟，两端都放宽', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const hit = t => linkPage(e, [mo({ evSide: 'page', fgAt: t, url: PURL })]).length;
  assert.equal(hit(T0 - 119_000), 1);
  assert.equal(hit(T0 - 121_000), 0);
  assert.equal(hit(T0 + 600_000 + 119_000), 1);
  assert.equal(hit(T0 + 600_000 + 121_000), 0);
});

ok('多区间：落在任一区间附近都算', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL, endTs: T0 + 660_000,
                 epRanges: [[T0, T0 + 60_000], [T0 + 600_000, T0 + 660_000]] });
  const hit = t => linkPage(e, [mo({ evSide: 'page', fgAt: t, url: PURL })]).length;
  assert.equal(hit(T0 + 630_000), 1);
  assert.equal(hit(T0 + 300_000), 0);   // 两段中间的空档（超过 4 分钟，容差填不满）
});

ok('无 epUrl：标题相等命中', () => {
  const e = ep({ app: 'msedge', title: 'DeepSeek 开放平台' });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, title: 'DeepSeek 开放平台' })]);
  assert.equal(list.length, 1);
  assert.equal(list[0].rule, 'title');
});

ok('无 epUrl：标题前缀（≥6 字）命中', () => {
  const e = ep({ app: 'msedge', title: 'DeepSeek 开放平台' });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, title: 'DeepSeek' })]);
  assert.equal(list.length, 1);
});

ok('无 epUrl：标题过短的前缀不命中', () => {
  const e = ep({ app: 'msedge', title: 'DeepSeek 开放平台' });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 1000, title: 'Deep' })]);
  assert.equal(list.length, 0);
});

ok('窗口判定不归网页', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  assert.equal(linkPage(e, [mo({ evSide: 'win', fgAt: T0 + 1000, url: PURL })]).length, 0);
});

ok('旧标签无 epRanges：退回 startTs–endTs', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL, epRanges: undefined });
  const list = linkPage(e, [mo({ evSide: 'page', fgAt: T0 + 590_000 + 100_000, url: PURL })]);
  assert.equal(list.length, 1);
});

console.log('\n【三】同情节内结论冲突');

ok('pickLatest 取时刻最近的一条', () => {
  const a = mo({ fgAt: T0 + 1000, catSeen: 'work' });
  const b = mo({ fgAt: T0 + 5000, catSeen: 'fun' });
  assert.equal(pickLatest([a, b]), b);
  assert.equal(pickLatest([b, a]), b);
});

ok('pickLatest 空列表 → null', () => {
  assert.equal(pickLatest([]), null);
  assert.equal(pickLatest(null), null);
});

ok('pickLatest 跳过占位行（pending）', () => {
  const queued = mo({ fgAt: T0 + 9000, basis: 'pending' });
  const real = mo({ fgAt: T0 + 1000, basis: 'ai' });
  assert.equal(pickLatest([real, queued]), real);
  assert.equal(pickLatest([queued]), null);
});

console.log('\n【四】来源无关');

ok('decisions 与 web-visits 同一条事实，归属结果一致', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const d = mo({ moSrc: 'decisions', evSide: 'page', fgAt: T0 + 1000, url: PURL });
  const v = mo({ moSrc: 'web-visits', evSide: 'page', fgAt: T0 + 1000, url: PURL });
  assert.equal(linkPage(e, [d]).length, 1);
  assert.equal(linkPage(e, [v]).length, 1);
  assert.equal(linkAt(d), linkAt(v));
});

console.log('\n【五】排队占位行不挂（2026-11-24）');

ok('窗口占位行 → 不命中', () => {
  const r = linkWindow(ep(), mo({ fgAt: T0 + 1000, app: 'Code', title: 'main',
                                  basis: 'pending', basisWhy: 'win-queued' }));
  assert.equal(r, null);
});

ok('网页占位行 → 不命中', () => {
  const e = ep({ app: 'msedge', title: 'A', epUrl: PURL });
  const m = mo({ evSide: 'page', fgAt: T0 + 1000, url: PURL, title: 'A',
                 basis: 'pending', basisWhy: 'page-queued' });
  assert.equal(linkPage(e, [m]).length, 0);
});

console.log('\n全部通过（' + n + ' 项）');
