// buildBasisTrace 单测（2026-11-22）
// 覆盖：40 个 basisWhy 全部可达；6 层顺序；认不出来的层跳过、全不命中兜底。
// 运行：node dev/test-basis-trace.mjs

import { buildBasisTrace, BASIS_TRACE_VERSION, BASIS_WHY_TEXT } from '../shared/basis-trace.mjs';

const R = (ruleId, value = '') => ({ ruleId, value });
const H = (o = {}) => ({ user: o.user || null, builtin: o.builtin || null, rule: o.rule || null });
const run = (side, hits, rest = {}) => buildBasisTrace({ side, hits: H(hits), ...rest });

let n = 0, bad = 0;
const SEEN = new Set();       // 这一轮真正产出的 basisWhy

function expect(name, side, hits, rest, basis, why) {
  n++;
  const r = run(side, hits, rest);
  if (r.basis !== basis || r.basisWhy !== why) {
    bad++;
    console.log('FAIL', name, '→', r.basis + '/' + r.basisWhy, '期望', basis + '/' + why);
    return;
  }
  // ⚠ 每个产出的 basisWhy 都必须有中文标签：界面在「结论来源」这一列拿它兜底显示，
  //   少一条就会退化成英文码（2026-12-07 的空白事故就是漏了这一层覆盖检查）。
  if (!BASIS_WHY_TEXT[r.basisWhy]) {
    bad++;
    console.log('FAIL', name, '→ basisWhy', r.basisWhy, '没有对应的 BASIS_WHY_TEXT 标签');
    return;
  }
  SEEN.add(r.basisWhy);
  console.log('ok  ', name, '→', r.basis + '/' + r.basisWhy);
}

// ── 1 用户显式意志 ─────────────────────────────────────────────
expect('白名单·桌面', 'win', { user: R('user-allow') }, {}, 'user', 'user-whitelist');
expect('白名单·网页', 'page', { user: R('page-whitelist', 'domain') }, {}, 'user', 'user-whitelist');
expect('黑名单·桌面', 'win', { user: R('user-block') }, {}, 'user', 'user-blacklist');
expect('黑名单·网页', 'page', { user: R('user-block') }, {}, 'user', 'user-blacklist');
expect('本次放行', 'win', { user: R('user-release', 'once') }, {}, 'user', 'user-temp-release');
expect('定时放行', 'page', { user: R('user-release', 'timed') }, {}, 'user', 'user-temp-release');
expect('申诉采纳', 'page', { user: R('user-appeal') }, {}, 'user', 'user-appeal');

// ── 2 内置身份规则 ─────────────────────────────────────────────
expect('Foxus 自身', 'win', { builtin: R('self') }, {}, 'builtin', 'builtin-foxus-self');
expect('微信主窗口', 'win', { builtin: R('wx-main') }, {}, 'builtin', 'builtin-wx-main');
expect('基础功能浮层', 'win', { builtin: R('wx-toolwin') }, {}, 'builtin', 'builtin-wx-floating');
expect('朋友圈', 'win', { builtin: R('wx-moments') }, {}, 'builtin', 'builtin-wx-moments');
expect('小程序', 'win', { builtin: R('wx-mp') }, {}, 'builtin', 'builtin-wx-miniprogram');
expect('身份基线', 'win', { builtin: R('wx-appex') }, {}, 'builtin', 'builtin-wx-appex');
expect('安装卸载', 'win', { builtin: R('installer') }, {}, 'builtin', 'builtin-installer');
expect('休眠', 'page', { builtin: R('mode-off') }, {}, 'builtin', 'builtin-mode-off');
expect('本地文件', 'page', { builtin: R('local-file') }, {}, 'builtin', 'builtin-local-file');

// ── 3 确定性规则 ───────────────────────────────────────────────
expect('工具站', 'page', { rule: R('site-tool') }, {}, 'rule', 'rule-tool-site');
expect('工具类站点免判', 'page', { rule: R('site-tool') }, {}, 'rule', 'rule-tool-site');
expect('站点免判·work', 'page', { rule: R('site-free', 'work') }, {}, 'rule', 'rule-work-site');
expect('站点免判·life', 'page', { rule: R('site-free', 'life') }, {}, 'rule', 'rule-life-site');
expect('直播', 'page', { rule: R('site-live') }, {}, 'rule', 'rule-live-stream');
expect('娱乐站', 'page', { rule: R('site-entertain') }, {}, 'rule', 'rule-entertain-site');
expect('信息流无目的浏览', 'page', { rule: R('site-feed') }, {}, 'rule', 'rule-page-behavior');
expect('程序类别·work', 'win', { rule: R('cat-rule', 'work') }, {}, 'rule', 'rule-work-app');
expect('程序类别·neutral', 'win', { rule: R('cat-rule', 'neutral') }, {}, 'rule', 'rule-neutral-app');
expect('程序类别·entertainment', 'win', { rule: R('cat-rule', 'entertainment') }, {}, 'rule', 'rule-entertain-app');
expect('程序类别·system', 'win', { rule: R('cat-rule', 'system') }, {}, 'rule', 'rule-system-app');

// ── 4 缺结论 ───────────────────────────────────────────────────
expect('低把握', 'win', {}, { subject: 'low-conf' }, 'fallback', 'fallback-low-conf');
expect('无内容', 'win', {}, { subject: 'no-content' }, 'fallback', 'fallback-no-content');
expect('以图片为主', 'win', {}, { subject: 'image-only' }, 'fallback', 'fallback-image-only');
expect('无主题', 'page', {}, { subject: 'no-topic' }, 'fallback', 'fallback-no-topic');
expect('无结论·访问段', 'page', {}, { subject: 'no-verdict' }, 'fallback', 'fallback-no-verdict');
expect('模型失败', 'page', {}, { subject: 'ai-failed' }, 'fallback', 'fallback-ai-failed');

// ── 5 有分数的结论 ─────────────────────────────────────────────
expect('沿用·桌面', 'win', {}, { reuse: 'cache' }, 'cache', 'cache-window-content');
expect('沿用·网页', 'page', {}, { reuse: 'cache' }, 'cache', 'cache-page-content');
expect('同站降频', 'page', {}, { reuse: 'throttle' }, 'cache', 'cache-site-revisit-throttle');
expect('会话限频', 'page', {}, { reuse: 'session' }, 'cache', 'cache-ai-session-reuse');
expect('AI·网页', 'page', {}, { call: 'page' }, 'ai', 'ai-page-content');
expect('AI·粗类别', 'win', {}, { call: 'coarse' }, 'ai', 'ai-win-coarse');
expect('AI·标题', 'win', {}, { call: 'title' }, 'ai', 'ai-win-title');
expect('AI·抽样', 'win', {}, { call: 'sample' }, 'ai', 'ai-win-sample');
expect('AI·正文', 'win', {}, { call: 'content' }, 'ai', 'ai-win-content');
expect('AI·读图', 'win', {}, { call: 'vision' }, 'ai', 'ai-win-vision');

// ── 0 结论未到 ─────────────────────────────────────────────────
expect('排队·桌面', 'win', {}, { subject: 'queued' }, 'pending', 'win-queued');
expect('排队·网页', 'page', {}, { subject: 'queued' }, 'pending', 'page-queued');
expect('会话起始·桌面', 'win', {}, { subject: 'session' }, 'pending', 'win-session');
expect('会话起始·网页', 'page', {}, { subject: 'session' }, 'pending', 'page-session');
{
  n++;
  const r = run('win', { builtin: R('self') });
  const keys = Object.keys(r.basisTrace).join(',');
  const ok = r.basisTrace.btVersion === BASIS_TRACE_VERSION && keys === 'btVersion,btSide,hits,call,reuse,subject';
  if (ok) console.log('ok   basisTrace 形状 →', keys, 'v' + BASIS_TRACE_VERSION);
  else { bad++; console.log('FAIL basisTrace 形状 →', keys); }
}

// ── 层间顺序：命中即停 ─────────────────────────────────────────
expect('排队压过白名单', 'win', { user: R('user-allow') }, { subject: 'queued' },
       'pending', 'win-queued');
expect('用户压过内置', 'win', { user: R('user-allow'), builtin: R('wx-moments') }, {},
       'user', 'user-whitelist');
expect('内置压过规则', 'win', { builtin: R('wx-moments'), rule: R('cat-rule', 'entertainment') }, {},
       'builtin', 'builtin-wx-moments');
expect('规则压过沿用', 'win', { rule: R('cat-rule', 'entertainment') }, { reuse: 'cache' },
       'rule', 'rule-entertain-app');
expect('规则压过缺结论', 'win', { rule: R('cat-rule', 'neutral') }, { subject: 'low-conf' },
       'rule', 'rule-neutral-app');
expect('缺结论压过本次调用', 'win', {}, { subject: 'low-conf', call: 'title' },
       'fallback', 'fallback-low-conf');
expect('沿用压过本次调用', 'page', {}, { reuse: 'cache', call: 'page' },
       'cache', 'cache-page-content');

// ── 认不出来的层跳过，不拒收 ────────────────────────────────────
expect('侧别非法按桌面算', 'mac', { builtin: R('self') }, {}, 'builtin', 'builtin-foxus-self');
expect('缺 hits', 'win', {}, {}, 'fallback', 'fallback-no-content');
expect('未知规则跳过', 'win', { user: R('user-magic') }, {}, 'fallback', 'fallback-no-content');
expect('未知规则不挡后面', 'win', { user: R('user-magic') }, { call: 'title' }, 'ai', 'ai-win-title');
expect('值域越界跳过', 'win', { rule: R('cat-rule', 'fun') }, {}, 'fallback', 'fallback-no-content');
expect('单页白名单值不再校验', 'page', { user: R('page-whitelist', 'key') }, {}, 'user', 'user-whitelist');
expect('站点规则配桌面照算', 'win', { rule: R('site-tool') }, {}, 'rule', 'rule-tool-site');
expect('微信规则配网页照算', 'page', { builtin: R('wx-main') }, {}, 'builtin', 'builtin-wx-main');
expect('call 越界跳过', 'win', {}, { call: 'ocr' }, 'fallback', 'fallback-no-content');
expect('reuse 越界跳过', 'page', {}, { reuse: 'memory' }, 'fallback', 'fallback-no-content');
expect('subject 越界跳过', 'win', {}, { subject: 'unknown' }, 'fallback', 'fallback-no-content');
expect('空 basisTrace 兜底', 'win', {}, {}, 'fallback', 'fallback-no-content');

// ── 非对象输入不炸 ─────────────────────────────────────────────
{
  n++;
  const r = buildBasisTrace({ side: 'win', hits: { user: 'user-allow', builtin: [], rule: null } });
  const ok = r.basis === 'fallback' && r.basisWhy === 'fallback-no-content';
  if (ok) console.log('ok   非对象命中项 → 兜底');
  else { bad++; console.log('FAIL 非对象命中项 →', r.basis + '/' + r.basisWhy); }
}

// ── 标签表本身：键齐全、值非空 ───────────────────────────────────
{
  n++;
  const badKeys = Object.entries(BASIS_WHY_TEXT).filter(([, v]) => !String(v || '').trim());
  if (badKeys.length) {
    bad++;
    console.log('FAIL BASIS_WHY_TEXT 有空标签：', badKeys.map(([k]) => k).join(', '));
  } else {
    console.log('ok   BASIS_WHY_TEXT 全部标签非空（' + Object.keys(BASIS_WHY_TEXT).length + ' 条）');
  }
}
// 每个标签都要有对应的用例真正产出：新增一条 basisWhy 却忘了补用例，这里会挡下。
{
  n++;
  const uncovered = Object.keys(BASIS_WHY_TEXT).filter(k => !SEEN.has(k));
  if (uncovered.length) {
    bad++;
    console.log('FAIL 这些 basisWhy 没有用例覆盖：', uncovered.join(', '));
  } else {
    console.log('ok   BASIS_WHY_TEXT 每个标签都有用例覆盖');
  }
}

console.log('\n' + (bad ? '失败 ' + bad + ' / ' + n : '全部通过 ' + n + ' 项'));
process.exit(bad ? 1 : 0);
