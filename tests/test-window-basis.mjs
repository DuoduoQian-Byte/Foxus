// 窗口依据单测（2026-11-24）：逐行覆盖 dev/窗口依据对照表.md
// 运行：node dev/test-window-basis.mjs
import assert from 'node:assert/strict';
import { windowBasisOf, maskBasis } from '../observers/desktop/window-basis.mjs';
import { buildBasisTrace } from '../shared/basis-trace.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

/** 把 windowBasisOf 的输出交给 buildBasisTrace，取最终的 basisWhy。 */
const whyOf = input => {
  const b = windowBasisOf(input);
  if (!b) return null;
  return buildBasisTrace({ side: 'win', ...b }).basisWhy;
};

const rec = (o = {}) => ({ app: 'Code', cls: 'Chrome_WidgetWin_1', title: 'main', ...o });

console.log('\n【一】用户显式意志');
ok('本次放行 → user-temp-release', () => {
  assert.equal(whyOf({ rec: rec(), releasedOnce: true }), 'user-temp-release');
});
ok('定时放行 → user-temp-release', () => {
  assert.equal(whyOf({ rec: rec(), tempRelease: true }), 'user-temp-release');
});
ok('白名单 → user-whitelist', () => {
  assert.equal(whyOf({ rec: rec(), rule: { id: 'user-allow', allow: true } }), 'user-whitelist');
});
ok('黑名单 → user-blacklist', () => {
  assert.equal(whyOf({ rec: rec(), rule: { id: 'user-list' } }), 'user-blacklist');
});
ok('申诉采纳（细缓存）→ user-appeal', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.2, c: 0.8, basis: 'user', basisWhy: 'user-appeal' } }), 'user-appeal');
});
ok('申诉采纳（粗缓存）→ user-appeal', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: 'work', basis: 'user', basisWhy: 'user-appeal' } }), 'user-appeal');
});

console.log('\n【二】内置身份规则');
ok('Foxus 自身 → builtin-foxus-self', () => {
  assert.equal(whyOf({ rec: rec({ app: 'electron', title: 'Foxus' }), rule: { id: 'self', allow: true } }),
    'builtin-foxus-self');
});
ok('微信主窗口 → builtin-wx-main', () => {
  assert.equal(whyOf({ rec: rec({ app: 'Weixin' }), rule: { id: 'wx-main', allow: true } }), 'builtin-wx-main');
});
ok('微信浮层 → builtin-wx-floating', () => {
  assert.equal(whyOf({ rec: rec({ app: 'Weixin' }), rule: { id: 'wx-toolwin', allow: true } }), 'builtin-wx-floating');
});
ok('朋友圈 → builtin-wx-moments', () => {
  assert.equal(whyOf({ rec: rec({ app: 'Weixin', title: '朋友圈' }), rule: { id: 'wx-moments' } }), 'builtin-wx-moments');
});
ok('小程序 → builtin-wx-miniprogram', () => {
  assert.equal(whyOf({ rec: rec({ app: 'WeChatAppEx', title: '校园集市' }), rule: { id: 'wx-mp' } }),
    'builtin-wx-miniprogram');
});
ok('安装器（临时名）→ builtin-installer', () => {
  assert.equal(whyOf({ rec: rec({ app: '7201-2026-11-21100108-1795226468342', title: 'DingTalk 下载器' }) }),
    'builtin-installer');
});
ok('安装器（.tmp）→ builtin-installer', () => {
  assert.equal(whyOf({ rec: rec({ app: '9934-2026-11-11044459-1794386699866.tmp', title: 'Git Setup' }) }),
    'builtin-installer');
});
ok('微信身份基线（builtin）→ builtin-wx-appex', () => {
  assert.equal(whyOf({ rec: rec({ app: 'WeChatAppEx' }),
                       coarse: { cat: 'neutral', by: 'builtin', builtin: 'wx-appex' } }),
    'builtin-wx-appex');
});

console.log('\n【三】确定性规则与分数');
ok('娱乐类别 → rule-entertain-app', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: 'entertainment' } }), 'rule-entertain-app');
});
ok('系统软件 → rule-system-app（不看分数）', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: 'system' },
                       verdict: { d: 0.9, c: 0.9, by: 'content' } }), 'rule-system-app');
});
ok('两道门槛都过、无类别 → cache-window-content（沿用结论）', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.8, c: 0.8, by: 'content' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'cache-window-content');
});
ok('两道门槛都过、有类别 → 类别码优先', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.8, c: 0.8, by: 'content' },
                       coarse: { cat: 'neutral' }, thresholds: { score: 0.6, conf: 0.6 } }),
    'rule-neutral-app');
});
ok('门槛正好等于 → 仍命中', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.6, c: 0.6, by: 'content' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'cache-window-content');
});
ok('system 类别 + 高分 → 系统软件，不拦', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.9, c: 0.9, by: 'content' }, coarse: { cat: 'system' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'rule-system-app');
});
ok('把握不足（c<0.6）→ fallback-low-conf', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.8, c: 0.4, by: 'content' }, coarse: { cat: 'neutral' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'fallback-low-conf');
});
ok('分数没到门槛但把握够 → 按结论记（rule-neutral-app）', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.2, c: 0.8, by: 'content' }, coarse: { cat: 'neutral' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'rule-neutral-app');
});
ok('分数没到门槛、把握够、无类别 → 沿用 cache-window-content', () => {
  assert.equal(whyOf({ rec: rec(), verdict: { d: 0.2, c: 0.8, by: 'content' },
                       thresholds: { score: 0.6, conf: 0.6 } }), 'cache-window-content');
});
ok('只有程序类别 → rule-work-app', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: 'work' } }), 'rule-work-app');
});
ok('只有中性类别 → rule-neutral-app', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: 'neutral' } }), 'rule-neutral-app');
});
ok('有类别但值不认识 → fallback-no-content', () => {
  assert.equal(whyOf({ rec: rec(), coarse: { cat: '???' } }), 'fallback-no-content');
});

console.log('\n【四】缺结论');
ok('刚排进队列 → win-queued', () => {
  assert.equal(whyOf({ rec: rec(), queued: true }), 'win-queued');
});
ok('什么都没有 → 不输出', () => {
  assert.equal(windowBasisOf({ rec: rec() }), null);
});

console.log('\n【五】拦截出口共用');
ok('maskBasis：黑名单 → user-blacklist', () => {
  assert.equal(buildBasisTrace({ side: 'win', ...maskBasis({ id: 'user-list' }, null) }).basisWhy,
    'user-blacklist');
});
ok('maskBasis：申诉改判为分心 → user-appeal', () => {
  assert.equal(buildBasisTrace({ side: 'win', ...maskBasis({ id: 'ai' }, { basis: 'user', basisWhy: 'user-appeal', d: 0.9, c: 0.9 }) }).basisWhy,
    'user-appeal');
});
ok('maskBasis：AI 结论 → 类别码', () => {
  assert.equal(buildBasisTrace({ side: 'win', ...maskBasis(null, { cat: 'entertainment', d: 0.9 }) }).basisWhy,
    'rule-entertain-app');
});

console.log('\n全部通过（' + n + ' 项）');
