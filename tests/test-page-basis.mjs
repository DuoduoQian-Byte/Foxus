// ============================================================================
//  网页依据单测（2026-11-24）：逐行覆盖 dev/网页依据对照表.md
//
//  运行：node dev/test-page-basis.mjs
//  ⚠ 只测纯函数 pageBasisOf()，不碰 DOM / 存储 / 网络。
// ============================================================================

import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBasisTrace } from '../shared/basis-trace.mjs';

const FILE = path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'page-basis.js');
await import(pathToFileURL(FILE).href);          // UMD 脚本，跑完挂在 globalThis 上
const PB = globalThis.FocusPageBasis;
if (!PB) { console.error('✗ page-basis.js 没把 API 挂到 globalThis.FocusPageBasis'); process.exit(1); }

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

/** 对照表每一行的输入 → 最终 basisWhy；pageBasisOf 返回 null 时也给 null。 */
const whyOf = f => {
  const bt = PB.pageBasisOf(f);
  if (!bt) return null;
  return buildBasisTrace({ side: 'page', ...bt }).basisWhy;
};

console.log('\n【一】前置规则（第 1–10 行）');
ok('file:// → builtin-local-file', () => {
  assert.equal(whyOf({ localFile: true }), 'builtin-local-file');
});
ok('判定模式关 → builtin-mode-off', () => {
  assert.equal(whyOf({ modeOff: true }), 'builtin-mode-off');
});
ok('域名白名单 → user-whitelist', () => {
  assert.equal(whyOf({ whitelist: true }), 'user-whitelist');
});
ok('临时放行 → user-temp-release', () => {
  assert.equal(whyOf({ tempRelease: true }), 'user-temp-release');
});
ok('域名黑名单 → user-blacklist', () => {
  assert.equal(whyOf({ blacklist: true }), 'user-blacklist');
});
ok('申诉采纳 → user-appeal', () => {
  assert.equal(whyOf({ appeal: true }), 'user-appeal');
});
ok('工具站 → rule-tool-site', () => {
  assert.equal(whyOf({ toolSite: true }), 'rule-tool-site');
});
ok('直播 → rule-live-stream', () => {
  assert.equal(whyOf({ live: true }), 'rule-live-stream');
});
ok('站点性质未判 → 不输出', () => {
  assert.equal(PB.pageBasisOf({ siteKindUnknown: true }), null);
});
ok('站点类别免判（首页，work）→ rule-work-site', () => {
  assert.equal(whyOf({ siteFreeEntry: true, siteFreeKind: 'work' }), 'rule-work-site');
});
ok('站点类别免判（首页，life）→ rule-life-site', () => {
  assert.equal(whyOf({ siteFreeEntry: true, siteFreeKind: 'life' }), 'rule-life-site');
});

console.log('\n【二】抓取之后（第 11–21 行）');
ok('没有可用内容 → fallback-no-content', () => {
  assert.equal(whyOf({ noContent: true }), 'fallback-no-content');
});
ok('娱乐站 → rule-entertain-site', () => {
  assert.equal(whyOf({ siteEntertain: true }), 'rule-entertain-site');
});
ok('站点免判（无正文）→ rule-life-site', () => {
  assert.equal(whyOf({ siteFreeNoBody: true, siteFreeKind: 'life' }), 'rule-life-site');
});
ok('以图片为主 → fallback-image-only', () => {
  assert.equal(whyOf({ imageOnly: true }), 'fallback-image-only');
});
ok('信息流无目的浏览 → rule-page-behavior', () => {
  assert.equal(whyOf({ feedMindless: true }), 'rule-page-behavior');
});
ok('无主题（信息流）→ fallback-no-topic', () => {
  assert.equal(whyOf({ noTopic: true }), 'fallback-no-topic');
});
ok('无主题（其余兜底）→ fallback-no-topic', () => {
  assert.equal(whyOf({ noTopic: true }), 'fallback-no-topic');
});

console.log('\n【三】模型结论（第 22、28、29 行）');
ok('模型没返回 → fallback-ai-failed', () => {
  assert.equal(whyOf({ aiFailed: true }), 'fallback-ai-failed');
});
ok('低分放行 → fallback-low-conf', () => {
  assert.equal(whyOf({ lowConf: true }), 'fallback-low-conf');
});
ok('低分放行 + 会话防抖命中 → 仍是 fallback-low-conf', () => {
  assert.equal(whyOf({ lowConf: true, aiCached: true }), 'fallback-low-conf');
});
ok('过门槛拦截 → ai-page-content', () => {
  assert.equal(whyOf({ aiCall: true }), 'ai-page-content');
});
ok('过门槛 + 会话防抖命中 → cache-page-content', () => {
  assert.equal(whyOf({ aiCall: true, aiCached: true }), 'cache-page-content');
});

console.log('\n【四】沿用结论（第 23–27 行）');
ok('页面结论缓存 → cache-page-content', () => {
  assert.equal(whyOf({ reuse: 'cache' }), 'cache-page-content');
});
ok('对话 / 正文暂空沿用 → cache-page-content', () => {
  assert.equal(whyOf({ reuse: 'cache' }), 'cache-page-content');
});
ok('对话页限频 → cache-ai-session-reuse', () => {
  assert.equal(whyOf({ reuse: 'session' }), 'cache-ai-session-reuse');
});
ok('同站降频 → cache-site-revisit-throttle', () => {
  assert.equal(whyOf({ reuse: 'throttle' }), 'cache-site-revisit-throttle');
});
ok('对话页始终无正文 → fallback-no-content', () => {
  assert.equal(whyOf({ noContent: true }), 'fallback-no-content');
});

console.log('\n【五】用户显式放行与占位行（第 0、30、31 行）');
ok('本次放行 → user-temp-release', () => {
  assert.equal(whyOf({ releasedOnce: true }), 'user-temp-release');
});
ok('结论还没到（占位行）→ page-queued', () => {
  assert.equal(whyOf({ queued: true }), 'page-queued');
});
ok('会话起始行 → page-session（不是排队）', () => {
  assert.equal(whyOf({ session: true }), 'page-session');
});
ok('页面刚打开、无结论 → fallback-no-verdict', () => {
  assert.equal(whyOf({ noVerdict: true }), 'fallback-no-verdict');
});

console.log('\n【六】优先级（命中即停）');
ok('本次放行压过一切', () => {
  assert.equal(whyOf({ releasedOnce: true, localFile: true, modeOff: true }), 'user-temp-release');
});
ok('file:// 压过一切其余条件', () => {
  assert.equal(whyOf({ localFile: true, modeOff: true, whitelist: true, blacklist: true }),
    'builtin-local-file');
});
ok('白名单先于临时放行（与桌面侧一致）', () => {
  assert.equal(whyOf({ whitelist: true, tempRelease: true }), 'user-whitelist');
});
ok('临时放行先于黑名单', () => {
  assert.equal(whyOf({ tempRelease: true, blacklist: true }), 'user-temp-release');
});
ok('黑名单先于申诉', () => {
  assert.equal(whyOf({ blacklist: true, appeal: true }), 'user-blacklist');
});
ok('工具站先于直播', () => {
  assert.equal(whyOf({ toolSite: true, live: true }), 'rule-tool-site');
});
ok('站点性质未判先于免判（不写流水）', () => {
  assert.equal(PB.pageBasisOf({ siteKindUnknown: true, siteFreeEntry: true, siteFreeKind: 'work' }), null);
});
ok('没有可用内容先于娱乐站', () => {
  assert.equal(whyOf({ noContent: true, siteEntertain: true }), 'fallback-no-content');
});
ok('娱乐站先于图片页', () => {
  assert.equal(whyOf({ siteEntertain: true, imageOnly: true }), 'rule-entertain-site');
});
ok('图片页先于信息流', () => {
  assert.equal(whyOf({ imageOnly: true, feedMindless: true }), 'fallback-image-only');
});
ok('低分放行先于沿用判定', () => {
  assert.equal(whyOf({ lowConf: true, reuse: 'cache' }), 'fallback-low-conf');
});
ok('沿用缓存先于本次调用', () => {
  assert.equal(whyOf({ reuse: 'cache', aiCall: true }), 'cache-page-content');
});
ok('什么都没有 → 不输出', () => {
  assert.equal(PB.pageBasisOf({}), null);
});

console.log('\n全部通过（' + n + ' 项）');
