// ============================================================================
//  站点类别表干跑（2026-10-26；2026-12-06 删除旧布尔表后重写）
//
//  验的是三件事：
//   ① 没有记录 → 判不出来（null）；非法/缺 kind 的条目不认；
//   ② 新形状（六类）能被正确读出，父子域取最长后缀；
//   ③ 过期规则没变（有 `at` 才过期，没有 `at` 的老条目永不过期）。
//
//  用法（仓库根）：node dev/test-site-kind.mjs
//  ⚠ 它只读文件、不改任何数据。
// ============================================================================

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIR = path.resolve(import.meta.dirname, '..', 'observers', 'browser');
await import(pathToFileURL(path.join(DIR, 'domain.js')).href);   // site-kind 依赖它（2026-11-28）
await import(pathToFileURL(path.join(DIR, 'site-kind.js')).href); // UMD 脚本，跑完挂在 globalThis 上
const SK = globalThis.FocusSiteKind;
if (!SK) { console.error('✗ site-kind.js 没把 API 挂到 globalThis.FocusSiteKind'); process.exit(1); }

const DAY = 86400000;
const NOW = 1793000000000;                        // 固定时刻，别让测试跟时钟走
let bad = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { bad++; console.log('✗ ' + name + '：得到 ' + JSON.stringify(got) + '，应为 ' + JSON.stringify(want)); }
  else console.log('✓ ' + name);
}
/** 查到的类别名；没判过 / 过期都是 null。 */
const kind = (settings, host, ttl = 1) => {
  const h = SK.kindOf(host, settings, ttl, NOW);
  return h ? h.entry.kind : null;
};
const hit = (settings, host, ttl = 1) => SK.kindOf(host, settings, ttl, NOW);

console.log('— 查表 —');
eq('没有记录 → null', kind({}, 'example.com'), null);
eq('缺 kind 的条目不认', kind({ siteKinds: { 'a.com': { feed: true, at: NOW } } }, 'a.com'), null);
// 2026-11-28：父域与子域同时存在时取**最长后缀**，不能"先插入的父域抢先"。
eq('父子域同时存在取子域', kind({
  siteKinds: {
    'google.com': { kind: 'mixed', at: NOW },
    'gemini.google.com': { kind: 'work', at: NOW },
  },
}, 'gemini.google.com'), 'work');
// 2026-11-28：名单键带 `www.`（历史写法 / 用户手填）也能命中。
eq('名单键带 www 也能命中', kind({ siteKinds: { 'www.bilibili.com': { kind: 'entertain', at: NOW } } }, 'bilibili.com'), 'entertain');
eq('www. 被规范化掉', kind({ siteKinds: { 'bilibili.com': { kind: 'entertain', at: NOW } } }, 'www.bilibili.com'), 'entertain');

console.log('— 过期规则 —');
eq('超过 TTL → 等于没判过', kind({ siteKinds: { 'x.com': { kind: 'entertain', at: NOW - 2 * DAY } } }, 'x.com'), null);
eq('没有 at 的老条目永不过期', kind({ siteKinds: { 'x.com': { kind: 'entertain' } } }, 'x.com'), 'entertain');
eq('TTL 调大就还在', kind({ siteKinds: { 'x.com': { kind: 'entertain', at: NOW - 2 * DAY } } }, 'x.com', 5), 'entertain');

console.log('— 新形状（六类）—');
const K = (k, extra = {}) => ({ siteKinds: { 'a.com': { kind: k, by: 'ai', at: NOW - DAY / 2, ...extra } } });
// ⚠ 2026-10-30 用户定：**不再有 unknown**，读成 mixed（两者行为完全一样，都走正常页面判定）。
for (const k of ['work', 'life', 'trade', 'mixed', 'entertain']) {
  eq('kind=' + k, kind(K(k), 'a.com'), k);
}
eq('kind=unknown 读成 mixed（2026-10-30）', kind(K('unknown'), 'a.com'), 'mixed');
eq('非法 kind 读成 mixed（2026-10-30）', hit({ siteKinds: { 'a.com': { kind: 'nonsense', at: NOW } } }, 'a.com').entry.kind, 'mixed');

console.log('— 推荐流标记 feed（只对 mixed 有意义）—');
eq('新条目保留 feed:true',
  hit({ siteKinds: { 'a.com': { kind: 'mixed', feed: true, at: NOW } } }, 'a.com').entry.feed, true);
eq('没写 feed 就是 false',
  hit({ siteKinds: { 'a.com': { kind: 'mixed', at: NOW } } }, 'a.com').entry.feed, false);

console.log('— 前缀与路径 —');
eq('路径前缀清洗', SK.normEntry({ kind: 'trade', paths: ['search?q=1', '/item/', 'cart', '/item'] }).paths,
  ['/search', '/item', '/cart']);
eq('前缀不误中同前缀词', SK.pathHit(['/dictionary'], '/dictionaryfoo'), false);
eq('前缀命中子路径', SK.pathHit(['/dictionary'], '/dictionary/word'), true);
eq('空前缀即整站', SK.pathHit(['/'], '/anything'), true);
eq('scope 默认 entry', SK.normEntry({ kind: 'work' }).scope, 'entry');
eq('未知 scope 归到 entry', SK.normEntry({ kind: 'work', scope: '???' }).scope, 'entry');

console.log(bad ? `\n✗ ${bad} 项不通过` : '\n全部通过');
process.exitCode = bad ? 1 : 0;
