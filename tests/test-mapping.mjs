// 新转译层单测：字段集、优先级、缺省、历史分流、守卫。
// 运行：node dev/test-mapping.mjs
import assert from 'node:assert/strict';
import {
  mappingOf, visitMapping, assertMapping,
  MAPPING_FIELDS, MAPPING_VERSION,
} from '../shared/mapping-layer.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

ok('字段集固定 16 个、顺序固定', () => {
  assert.equal(MAPPING_FIELDS.length, 16);
  assert.deepEqual([...MAPPING_FIELDS], [
    'writtenAt', 'fgAt', 'moSrc', 'basis', 'basisWhy', 'action',
    'dSeen', 'cSeen', 'catSeen', 'siteKind', 'host',
    'app', 'title', 'evSide', 'cls', 'url',
  ]);
  assert.match(MAPPING_VERSION, /^map16-/);
});

ok('moSrc：判定行与访问段各写自己的来源', () => {
  assert.equal(mappingOf({ ts: 1 }).moSrc, 'decisions');
  assert.equal(visitMapping({ startAt: 1 }).moSrc, 'web-visits');
  assert.equal(assertMapping(mappingOf({})), true);
  const m = mappingOf({});
  m.moSrc = 'rule';
  assert.throws(() => assertMapping(m), /moSrc/);
});

ok('新行：落盘依据原样使用，字段齐全', () => {
  const m = mappingOf({
    writtenAt: 1000, fgAt: 900, basis: 'rule', basisWhy: 'rule-tool-site',
    action: 'mask', dSeen: 0.9, cSeen: 0.8, catSeen: 'work', siteKind: 'tool',
    host: 'x.com', app: 'msedge', title: 'T', evSide: 'page', cls: '', url: 'https://x.com',
  });
  assert.equal(m.basis, 'rule');
  assert.equal(m.basisWhy, 'rule-tool-site');
  assert.equal(m.dSeen, 0.9);
  assert.equal(m.evSide, 'page');
  assert.deepEqual(Object.keys(m), [...MAPPING_FIELDS]);
});

ok('依据只认落盘值：没有 basis 时为空，不再推导', () => {
  const m = mappingOf({ writtenAt: 5000, src: 'rule', label: '微信主窗口（放行）', action: 'pass' });
  assert.equal(m.writtenAt, 5000);
  assert.equal(m.basis, '');
  assert.equal(m.basisWhy, '');
  assert.equal(m.evSide, 'win');
});

ok('只有 basis 没有 basisWhy 时 basisWhy 为空', () => {
  const m = mappingOf({ basis: 'ai', writtenAt: 1 });
  assert.equal(m.basis, 'ai');
  assert.equal(m.basisWhy, '');
});

ok('旧字段 why 不再推导依据', () => {
  const m = mappingOf({ why: 'no-topic', writtenAt: 1 });
  assert.equal(m.basis, '');
  assert.equal(m.basisWhy, '');
});

ok('历史访问段：旧字段 pageWhy 不再推导依据', () => {
  const m = visitMapping({ startAt: 1, pageAction: 'pass', pageWhy: 'no-topic' });
  assert.equal(m.basis, '');
  assert.equal(m.basisWhy, '');
});

ok('action 只保留四值，未知值归 pass', () => {
  assert.equal(mappingOf({ action: 'MASK' }).action, 'pass');
  assert.equal(mappingOf({ action: 'mask-release' }).action, 'mask-release');
  assert.equal(mappingOf({ action: 'mask-off' }).action, 'mask-off');
  assert.equal(mappingOf({}).action, 'pass');
});

ok('数值：0 保留，字符串与 NaN 归 null', () => {
  assert.equal(mappingOf({ dSeen: 0 }).dSeen, 0);
  assert.equal(mappingOf({ dSeen: '0.5' }).dSeen, null);
  assert.equal(mappingOf({ dSeen: NaN }).dSeen, null);
});

ok('catSeen / siteKind：行内优先，缺失用 ctx', () => {
  assert.equal(mappingOf({ catSeen: 'work' }, { catSeen: 'neutral' }).catSeen, 'work');
  assert.equal(mappingOf({}, { catSeen: 'neutral' }).catSeen, 'neutral');
  assert.equal(mappingOf({ siteKind: 'mixed' }, { siteKind: 'tool' }).siteKind, 'mixed');
  assert.equal(mappingOf({ siteKindSeen: 'mixed' }, { siteKind: 'tool' }).siteKind, 'tool');
  assert.equal(mappingOf({}, { siteKind: 'tool' }).siteKind, 'tool');
});

ok('evSide：只认 evSide 与 basisTrace，旧名 src/evSrc 不再生效', () => {
  assert.equal(mappingOf({ evSide: 'page', src: 'rule' }).evSide, 'page');
  assert.equal(mappingOf({ basisTrace: { btSide: 'page' }, src: 'rule' }).evSide, 'page');
  assert.equal(mappingOf({ src: 'page' }).evSide, 'win');
  assert.equal(mappingOf({}).evSide, 'win');
});

ok('停用字段不出现在输出里', () => {
  const m = mappingOf({ writtenAt: 1, ts: 1, src: 'rule', evSrc: 'rule', evLabel: 'x', evWhy: 'y' });
  for (const k of ['ts', 'src', 'evSrc', 'evLabel', 'evWhy']) {
    assert.equal(k in m, false);
  }
});

ok('访问段：writtenAt 与 fgAt 来源不同', () => {
  const m = visitMapping({
    startAt: 100, writtenAt: 200, pageAction: 'mask', pageD: 0.88, pageC: 0.9,
    siteKind: 'mixed', url: 'https://x.com', host: 'x.com', title: 'T',
  });
  assert.equal(m.writtenAt, 200);
  assert.equal(m.fgAt, 100);
  assert.equal(m.action, 'mask');
  assert.equal(m.catSeen, '');
  assert.equal(m.cls, '');
  assert.equal(m.app, 'msedge');
  assert.equal(m.evSide, 'page');
});

ok('访问段：只有 startAt、无结论 → 依据为空', () => {
  const m = visitMapping({ startAt: 300, pageAction: '' });
  assert.equal(m.writtenAt, 0);
  assert.equal(m.fgAt, 300);
  assert.equal(m.action, 'pass');
  assert.equal(m.basisWhy, '');
});

ok('assertMapping：合法对象通过', () => {
  assert.equal(assertMapping(mappingOf({ writtenAt: 1 })), true);
  assert.equal(assertMapping(visitMapping({ startAt: 1 })), true);
});

ok('assertMapping：未登记字段被拒绝', () => {
  const m = mappingOf({});
  m.evLabel = 'x';
  assert.throws(() => assertMapping(m), /未登记字段/);
});

ok('assertMapping：缺字段被拒绝', () => {
  const m = mappingOf({});
  delete m.title;
  assert.throws(() => assertMapping(m), /缺少字段/);
});

console.log('\n全部通过（' + n + ' 项）');
