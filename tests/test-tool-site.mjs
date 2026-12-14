// 工具站免判的匹配逻辑检查（b150）。在仓库根跑：node dev/test-tool-site.mjs
//
// ⚠ 它**不复制一份实现**：把 content.js 里 toolSiteHit() 的原文抠出来，喂假的
//   location / settings 跑一组用例。改了那个函数，这里跟着会红 —— 复制一份的话
//   两边迟早漂，而"前缀匹配"这种一行错就误放行的逻辑，漂了没人看得出来。
// 覆盖：整站 / 子域继承父域 / 前缀边界（/dictionaryfoo、首页）/ hash 路由 /
//      精确主机优先 / 路径写成 / 当整站。
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../observers/browser/content.js', import.meta.url), 'utf8');
const i = src.indexOf('function toolSiteHit()');
if (i < 0) throw new Error('没找到 toolSiteHit');
const j = src.indexOf('\n  }', i);
const fnText = src.slice(i, j + 4);

const cases = [
  { name: '整站命中', host: 'figma.com', href: 'https://figma.com/board/abc', sites: { 'figma.com': { paths: [] } }, want: '整站' },
  { name: '子域继承父域', host: 'www.figma.com', href: 'https://www.figma.com/x', sites: { 'figma.com': { paths: [] } }, want: '整站' },
  { name: '前缀命中', host: 'ldoceonline.com', href: 'https://ldoceonline.com/dictionary/abc', sites: { 'ldoceonline.com': { paths: ['/dictionary'] } }, want: '路径 /dictionary' },
  { name: '前缀正好等于路径', host: 'ldoceonline.com', href: 'https://ldoceonline.com/dictionary', sites: { 'ldoceonline.com': { paths: ['/dictionary'] } }, want: '路径 /dictionary' },
  { name: '前缀不误中 dictionaryfoo', host: 'ldoceonline.com', href: 'https://ldoceonline.com/dictionaryfoo', sites: { 'ldoceonline.com': { paths: ['/dictionary'] } }, want: null },
  { name: '前缀不命中首页', host: 'ldoceonline.com', href: 'https://ldoceonline.com/', sites: { 'ldoceonline.com': { paths: ['/dictionary'] } }, want: null },
  { name: 'hash 路由', host: 'app.example.com', href: 'https://app.example.com/#/dashboard/x', sites: { 'example.com': { paths: ['/dashboard'] } }, want: '路径 /dashboard' },
  { name: '精确主机优先于父域', host: 'gemini.google.com', href: 'https://gemini.google.com/app/1', sites: { 'google.com': { paths: [] }, 'gemini.google.com': { paths: ['/nope'] } }, want: null },
  { name: '父域管其余子域', host: 'mail.google.com', href: 'https://mail.google.com/', sites: { 'google.com': { paths: [] } }, want: '整站（google.com）' },
  { name: '路径写成 / 当整站', host: 'x.com', href: 'https://x.com/anything', sites: { 'x.com': { paths: ['/'] } }, want: '整站' },
];

const run = new Function('location', 'settings', fnText + '\n return toolSiteHit();');
let bad = 0;
for (const c of cases) {
  const u = new URL(c.href);
  const got = run({ hostname: u.hostname, pathname: u.pathname, hash: u.hash }, { toolSites: c.sites });
  const label = got ? (String(got.scope).indexOf('整站') === 0 ? '整站' : got.scope)
                    + '（' + got.host + '）' : null;
  // 允许两种"整站"写法：带匹配域名或不带
  const bare = got ? String(got.scope) : null;   // 只比 scope，不比域名
  const ok = c.want === null ? got === null
    : (c.want.indexOf('整站') === 0 ? bare === '整站' : bare === c.want);
  if (!ok) bad++;
  console.log((ok ? '✅' : '❌'), c.name, '→', label);
}
console.log(bad ? '有 ' + bad + ' 条不符合预期' : '全部通过');
process.exitCode = bad ? 1 : 0;

/* ── 第二部分：范围宽窄的比较（b157 的合并提示）────────────────────────────
   同一套做法：把 server.mjs 里的 normPrefix / prefixCovers / scopeWider 原文抠出来跑。
   这几个函数决定"要不要提示用户合并"，算错会多弹窗或者该弹不弹。 */
const srv = fs.readFileSync(new URL('../shared/server.mjs', import.meta.url), 'utf8');
const a = srv.indexOf('function normPrefix(');
const b = srv.indexOf('function appendDecision(');
if (a < 0 || b < 0) throw new Error('没找到 normPrefix / scopeWider');
const scopeFn = new Function(srv.slice(a, b) + '\n return { normPrefix, prefixCovers, scopeWider };')();
const { scopeWider } = scopeFn;

const widerCases = [
  { name: '前缀 → 整站', next: [], cur: ['/zh'], want: true },
  { name: '整站 → 整站', next: [], cur: [], want: false },
  { name: '前缀没变', next: ['/zh'], cur: ['/zh'], want: false },
  { name: '尾斜杠不算变化', next: ['/zh/'], cur: ['/zh'], want: false },
  { name: '多一个前缀（盖住旧的）', next: ['/zh', '/en'], cur: ['/zh'], want: true },
  { name: '换了前缀（没盖住旧的）', next: ['/en'], cur: ['/zh'], want: false },
  { name: '整站 → 前缀（变窄）', next: ['/zh'], cur: [], want: false },
  { name: '两段 → 整站', next: [], cur: ['/a', '/b'], want: true },
  { name: '父路径盖住子路径', next: ['/a'], cur: ['/a/b'], want: true },
  { name: '子路径盖不住父路径', next: ['/a/b'], cur: ['/a'], want: false },
  { name: '前缀边界：/ab 盖不住 /a/b', next: ['/ab'], cur: ['/a/b'], want: false },
  { name: '两段 → 只盖住一段', next: ['/a'], cur: ['/a', '/b'], want: false },
];
let bad2 = 0;
for (const c of widerCases) {
  const got = scopeWider(c.next, c.cur);
  const ok = got === c.want;
  if (!ok) bad2++;
  console.log((ok ? '✅' : '❌'), c.name, '→', got);
}
console.log(bad2 ? '范围比较有 ' + bad2 + ' 条不符合预期' : '范围比较全部通过');
process.exitCode = (bad + bad2) ? 1 : 0;
