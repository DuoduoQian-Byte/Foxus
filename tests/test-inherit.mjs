// inheritOf 单测（2026-11-22）
// 覆盖：每个叶子至少一条正例；层间顺序；规则内部取最近；不继承。
// 运行：node dev/test-inherit.mjs

import { inheritOf } from '../observers/day/inherit-of.mjs';

const ev = (o = {}) => ({
  evSide: 'win', action: 'pass', dSeen: null, cSeen: null,
  catSeen: '', siteKind: '', basis: '', basisWhy: '', ts: 1, ...o,
});

let n = 0, bad = 0;
function eq(name, list, kind, whyOrSide) {
  n++;
  const r = inheritOf(list);
  let ok = r.kind === kind;
  if (ok && whyOrSide && (whyOrSide === 'win' || whyOrSide === 'page')) {
    ok = r.side === whyOrSide;
  } else if (ok && whyOrSide) {
    ok = r.epInheritWhy === whyOrSide;
  }
  if (!ok) { bad++; console.log('FAIL', name, '→', JSON.stringify(r)); }
  else console.log('ok  ', name, '→', r.kind, r.epInheritWhy ? '(' + r.epInheritWhy + ')' : '');
}

// ── 1 用户显式意志 ─────────────────────────────────────────────
eq('临时放行', [ev({ basisWhy: 'user-temp-release' })], 'fun');
eq('白名单', [ev({ basisWhy: 'user-whitelist' })], 'work');
eq('黑名单', [ev({ basisWhy: 'user-blacklist' })], 'fun');
eq('申诉采纳·放行', [ev({ basisWhy: 'user-appeal', action: 'pass' })], 'work');
eq('申诉采纳·拦截', [ev({ basisWhy: 'user-appeal', action: 'mask' })], 'fun');
eq('白名单压过黑名单', [ev({ basisWhy: 'user-blacklist' }), ev({ basisWhy: 'user-whitelist' })], 'work');

// ── 2 内置身份 ─────────────────────────────────────────────────
eq('朋友圈', [ev({ basisWhy: 'builtin-wx-moments', action: 'mask' })], 'fun');
eq('小程序', [ev({ basisWhy: 'builtin-wx-miniprogram', action: 'mask' })], 'fun');
eq('微信主窗口', [ev({ basisWhy: 'builtin-wx-main' })], 'neutral');
eq('基础功能浮层', [ev({ basisWhy: 'builtin-wx-floating' })], 'neutral');
eq('身份基线', [ev({ basisWhy: 'builtin-wx-appex' })], 'neutral');
eq('企业微信聊天 → 中性（不被分数改判）', [
  ev({ app: 'WXWork', title: '企业微信', catSeen: 'neutral', action: 'pass', dSeen: 0.25, cSeen: 0.55 }),
], 'neutral');
eq('Foxus 自身', [ev({ basisWhy: 'builtin-foxus-self' })], 'work');
eq('本地文件 / PDF → work', [ev({ basisWhy: 'builtin-local-file', evSide: 'page' })], 'work');
eq('安装器', [ev({ basisWhy: 'builtin-installer' })], 'neutral');

// ── 3 确定性规则 ───────────────────────────────────────────────
eq('工具站', [ev({ basisWhy: 'rule-tool-site' })], 'work');
eq('直播', [ev({ basisWhy: 'rule-live-stream', action: 'mask' })], 'fun');
eq('信息流', [ev({ basisWhy: 'rule-page-behavior', action: 'mask' })], 'fun');
eq('站点娱乐', [ev({ siteKind: 'entertain' })], 'fun');
eq('站点工作', [ev({ siteKind: 'work' })], 'work');
eq('程序类别 work', [ev({ catSeen: 'work' })], 'work');
eq('程序类别 system', [ev({ catSeen: 'system' })], 'work');
eq('程序类别 entertainment', [ev({ catSeen: 'entertainment' })], 'fun');
eq('程序 neutral + 拦截', [ev({ catSeen: 'neutral', action: 'mask', dSeen: 0.8, cSeen: 0.8 })], 'fun');
eq('程序 neutral + 放行 → 按分数 work（2026-11-24）', [ev({ catSeen: 'neutral', action: 'pass', dSeen: 0.2, cSeen: 0.8 })], 'work');
eq('程序 neutral + 无分数', [ev({ catSeen: 'neutral' })], 'neutral');
eq('拦截优先于程序类别（2026-11-24）', [ev({ catSeen: 'work', action: 'mask', dSeen: 0.9, cSeen: 0.9 })], 'fun');

// ── 4 有分数的结论 ─────────────────────────────────────────────
eq('高把握·分心', [ev({ dSeen: 0.8, cSeen: 0.8 })], 'fun');
eq('高把握·工作', [ev({ dSeen: 0.2, cSeen: 0.8 })], 'work');
eq('低把握·分心', [ev({ dSeen: 0.8, cSeen: 0.4 })], 'fun');
eq('低把握·工作', [ev({ dSeen: 0.2, cSeen: 0.4 })], 'work');

// ── 5 缺结论 ───────────────────────────────────────────────────
eq('无主题·娱乐站', [ev({ basisWhy: 'fallback-no-topic', siteKind: 'entertain' })], 'fun');
eq('无主题·工作站点', [ev({ basisWhy: 'fallback-no-topic', siteKind: 'work' })], 'work');
eq('无主题·工具站', [ev({ basisWhy: 'fallback-no-topic', siteKind: 'tool' })], 'work');
eq('无主题·混合站', [ev({ basisWhy: 'fallback-no-topic', siteKind: 'mixed' })], '');
eq('无内容·工作站点', [ev({ basisWhy: 'fallback-no-content', siteKind: 'work' })], 'work');
eq('以图片为主·工作站点（2026-11-24 收进第 5 层）', [ev({ basisWhy: 'fallback-image-only', siteKind: 'work' })], 'work');
eq('以图片为主·混合站 → 不继承', [ev({ basisWhy: 'fallback-image-only', siteKind: 'mixed' })], '');
eq('无内容·交易站', [ev({ basisWhy: 'fallback-no-content', siteKind: 'trade' })], '');
eq('无内容优先于低把握', [ev({ basisWhy: 'fallback-no-content', siteKind: 'mixed', dSeen: 0.2, cSeen: 0.4 })], '');
eq('模型失败', [ev({ basisWhy: 'fallback-ai-failed' })], '');
eq('未判', [ev({ basisWhy: 'fallback-no-verdict' })], '');

// ── 边界 ───────────────────────────────────────────────────────
eq('空列表', [], '');

// ── 6 2026-11-24 用户定的两条 ───────────────────────────────────
eq('拦截优先于身份基线', [
  ev({ basisWhy: 'builtin-wx-appex', writtenAt: 1 }),
  ev({ basisWhy: 'rule-neutral-app', action: 'mask', dSeen: 0.72, cSeen: 0.75, writtenAt: 2 }),
], 'fun');
eq('类别快照冲突取最近的一条', [
  ev({ catSeen: 'work', writtenAt: 1 }),
  ev({ catSeen: 'neutral', writtenAt: 2 }),
], 'neutral');
eq('分数结论冲突取最近的一条', [
  ev({ action: 'pass', dSeen: 0.2, cSeen: 0.9, writtenAt: 1 }),
  ev({ action: 'pass', dSeen: 0.8, cSeen: 0.9, writtenAt: 2 }),
], 'fun');
eq('程序类别按顺序：work 优先', [
  ev({ catSeen: 'neutral', ts: 10 }),
  ev({ catSeen: 'work', ts: 20 }),
], 'work');
eq('站点类别按顺序：娱乐优先', [
  ev({ siteKind: 'work', ts: 10 }),
  ev({ siteKind: 'entertain', ts: 20 }),
], 'fun');
eq('第 4 层按顺序：高分优先', [
  ev({ dSeen: 0.2, cSeen: 0.8, ts: 10 }),
  ev({ dSeen: 0.8, cSeen: 0.8, ts: 20 }),
], 'fun');
eq('低把握按顺序：高分优先', [
  ev({ dSeen: 0.2, cSeen: 0.4, ts: 10 }),
  ev({ dSeen: 0.8, cSeen: 0.4, ts: 20 }),
], 'fun');
eq('无主题但站点未收录', [ev({ basisWhy: 'fallback-no-topic', siteKind: '' })], '');
eq('无主题取另一条的站点性质', [
  ev({ basisWhy: 'fallback-no-topic', siteKind: '', ts: 10 }),
  ev({ siteKind: 'work', ts: 20 }),
], 'work');

console.log(`\n${n - bad}/${n} 通过`);
if (bad) process.exit(1);
