// ============================================================================
//  正文抽取：短块归并的干跑（2026-10-30）
//
//  测的是 `observers/browser/content.js` 里 mergeSmallBlocks 的第二趟
//  （mergeShortIntoGroups）—— 碎块先合并再算长度。
//
//  ⚠ 为什么要有它：这一趟改的是"哪些元素算正文块"的判据，判据错的后果是
//    每个页面都少一段正文（或者多一段侧栏），而真人测一次只能看一两个站。
//    这里用假 DOM 把几种已知的页面结构各造一遍，盯住三件事：
//      · 碎成短块的正文能并回来（weibo.com 就是这种）；
//      · 侧栏 / 列表里的短标题仍然进不来（10-23 踩过的千问历史记录）；
//      · 第一趟已经收下的块不重复出现。
//
//  ⚠ 假 DOM 只能证明**判据逻辑**，证明不了布局。接口变了（函数改了名、
//    或者判据挪到别处）它会直接报"找不到"—— 那时候是这份测试该更新了，
//    不是测试坏了。
//
//  用法（仓库根）：node dev/test-merge-short.mjs
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'observers', 'browser', 'content.js'), 'utf8');

/**
 * 从 content.js 里切出一个具名函数。
 * 结束标记用"缩进两格的单个 }"—— 这些函数都是顶层声明，函数体从四格起，
 * 不会出现两格的 }。不数大括号：注释和正则里也有花括号（`=>{`），数不准。
 */
function sliceFn(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`content.js 里找不到 function ${name}() —— 结构变了？`);
  const end = SRC.indexOf('\n  }\n', start);
  if (end < 0) throw new Error(`${name} 的结尾没找到`);
  return SRC.slice(start, end + 4);
}

/* ── 假 DOM ─────────────────────────────────────────────────────────── */

class El {
  constructor(tag, opts = {}) {
    this.tag = String(tag).toUpperCase();
    this.nodeType = 1;
    this.own = opts.text || '';
    this.attrs = opts.attrs || {};
    this.rects = opts.rects === undefined ? 1 : opts.rects;
    this.children = [];
    this.parentElement = null;
    this.isConnected = true;
    if (opts.parent) opts.parent.add(this);
  }
  add(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  get textContent() {
    return this.own + this.children.map((c) => c.textContent).join('');
  }
  getClientRects() {
    return { length: this.rects };
  }
  matches(sel) {
    for (const raw of sel.split(',')) {
      const s = raw.trim();
      if (!s) continue;
      let m = s.match(/^([a-zA-Z0-9]*)\[([\w-]+)="([^"]*)"\]$/);
      if (m) {
        if ((!m[1] || this.tag === m[1].toUpperCase()) && this.attrs[m[2]] === m[3]) return true;
        continue;
      }
      m = s.match(/^([a-zA-Z0-9]*)\[([\w-]+)\]$/);
      if (m) {
        if ((!m[1] || this.tag === m[1].toUpperCase()) && m[2] in this.attrs) return true;
        continue;
      }
      if (/^[a-zA-Z0-9]+$/.test(s) && this.tag === s.toUpperCase()) return true;
    }
    return false;
  }
  closest(sel) {
    let p = this;
    while (p) {
      if (p.matches && p.matches(sel)) return p;
      p = p.parentElement;
    }
    return null;
  }
  contains(el) {
    let p = el;
    while (p) {
      if (p === this) return true;
      p = p.parentElement;
    }
    return false;
  }
  querySelectorAll(sel) {
    if (sel !== 'a' && sel !== 'A') throw new Error(`假 DOM 只支持 querySelectorAll('a')，收到 ${sel}`);
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (c.tag === 'A') out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);

function visibleText(el) {
  let out = '';
  const walk = (n) => {
    if (n.tag && SKIP_TAGS.has(n.tag)) return;
    out += n.own;
    for (const c of n.children) walk(c);
  };
  walk(el);
  return out;
}

/* ── 把被测函数装进沙箱 ─────────────────────────────────────────────── */

const NAMES = [
  'cap', 'looksLikeProse', 'dropUiLines', 'looksLikePlaceholder',
  'isChromeBlock', 'isRendered', 'looksLikeProseBlock', 'looksLikeMergedBlock',
  'mergeShortIntoGroups', 'mergeMissNote', 'mergeSmallBlocks',
];
const uiLine = SRC.match(/const UI_LINE = .*?;\n/);
if (!uiLine) throw new Error('content.js 里找不到 const UI_LINE');
const listMin = SRC.match(/const MERGED_LIST_MIN = \d+;/);
if (!listMin) throw new Error('content.js 里找不到 const MERGED_LIST_MIN');

const prelude = `${uiLine[0]}
${listMin[0]}
var settings = { mainTextMax: 1500 };
var lastMainTextDiag = '';`;

const ctx = {
  settings: { mainTextMax: 1500 },
  lastMainTextDiag: '',
  visibleText,
  document: {},
  NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
};
vm.createContext(ctx);
vm.runInContext(
  prelude + '\n' + NAMES.map(sliceFn).join('\n') + '\n' +
  'this.__api = { mergeSmallBlocks, mergeShortIntoGroups };',
  ctx
);
const { mergeSmallBlocks } = ctx.__api;

/* ── 造页面 ─────────────────────────────────────────────────────────── */

function body() {
  return new El('body');
}

/** 按 mainTextIn 的眼光挑"叶子块"：div/section/article/p/pre/td/blockquote/li 且直接子元素里没有块级标签。 */
const SCAN = new Set(['DIV', 'SECTION', 'ARTICLE', 'P', 'PRE', 'TD', 'BLOCKQUOTE', 'LI']);
const BLOCKY = new Set(['DIV', 'SECTION', 'ARTICLE', 'P', 'PRE', 'BLOCKQUOTE']);
function leaves(root) {
  const out = [];
  const walk = (el) => {
    if (SCAN.has(el.tag) && !el.children.some((c) => BLOCKY.has(c.tag))) out.push(el);
    if (el.tag === 'A') return;            // 和 qsa 的选择器一致：a 本身不在扫描范围里
    for (const c of el.children) walk(c);
  };
  walk(root);
  return out;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '通过' : '失败'} · ${name}${detail ? ' · ' + detail : ''}`);
}

/* 1. 微博式：每条内容的正文被拆成两三个短块（每个都不足 20 字） —— 归并后要能取到。 */
{
  const root = body();
  const nav = new El('div', { parent: root });
  for (const t of ['首页', '发现', '视频', '搜索', '消息']) new El('div', { parent: nav, text: t });
  const app = new El('div', { parent: root });
  for (let i = 0; i < 5; i++) {
    const card = new El('div', { parent: app });
    const text = new El('div', { parent: card });
    new El('p', { parent: text, text: `第${i}条：今天下午在图书馆复习了一章计网` });
    new El('p', { parent: text, text: `接着晚上去操场跑了半小时，感觉不错` });
    const act = new El('div', { parent: card, text: '转发评论赞' });
    void act;
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  check('微博式碎块能并成正文', !!r && r.value.length > 0,
    `diag=${ctx.lastMainTextDiag} value=${JSON.stringify((r && r.value || '').slice(0, 40))}`);
  check('微博式：五条内容都在', !!r && (r.value.match(/图书馆复习/g) || []).length === 5,
    r ? `出现 ${(r.value.match(/图书馆复习/g) || []).length} 次` : '没有正文');
}

/* 2. 千问侧栏：aside > ul > li 里的历史对话名（短标题） —— 一条都不能进。 */
{
  const root = body();
  const main = new El('div', { parent: root });
  const aside = new El('aside', { parent: root });
  const ul = new El('ul', { parent: aside });
  for (const t of ['上一条对话', '更早的对话', '再早一点']) {
    const li = new El('li', { parent: ul });
    new El('a', { parent: li, text: t });
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  void main;
  check('侧栏历史记录进不来', !r || r.value === '', r ? `value=${JSON.stringify(r.value.slice(0, 40))}` : '没有正文');
}

/* 3. 无 aside 的侧栏列表：div > ul > li > a（短链接标题） —— 同样不能进。 */
{
  const root = body();
  const side = new El('div', { parent: root });
  const ul = new El('ul', { parent: side });
  for (const t of ['搜索结果一', '搜索结果二', '搜索结果三', '搜索结果四']) {
    const li = new El('li', { parent: ul });
    new El('a', { parent: li, text: t });
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  check('列表里的短链接标题进不来', !r || r.value === '', r ? `value=${JSON.stringify(r.value.slice(0, 40))}` : '没有正文');
}

/* 4. 列表里的长文：ul > li > div > p（每段 25 字左右） —— 合并后要够 120 字并取到。 */
{
  const root = body();
  const ul = new El('ul', { parent: root });
  for (let k = 0; k < 3; k++) {
    const li = new El('li', { parent: ul });
    const box = new El('div', { parent: li });
    for (let i = 0; i < 5; i++) {
      new El('p', { parent: box, text: `这是第${k}条关于计算机网络复习笔记的正文内容，` + i });
    }
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  check('列表里的长文能取到', !!r && r.value.length >= 120, `diag=${ctx.lastMainTextDiag}`);
}

/* 5. 第一趟已经收下的块不能被归并第二遍（否则同一段文字出现两遍）。 */
{
  const root = body();
  const long = new El('div', { parent: root, text: '这是一段已经够长的正文，第一趟就会把它收下，第二趟不该再把它收一遍，否则同一段文字会在正文里出现两次。' });
  void long;
  for (let k = 0; k < 3; k++) {
    const card = new El('div', { parent: root });
    const text = new El('div', { parent: card });
    new El('p', { parent: text, text: `第${k}条内容的第一小段文字，` });
    new El('p', { parent: text, text: '另一条内容的第二小段文字，还挺长的' });
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  const n = r && r.value ? (r.value.match(/一段已经够长的正文/g) || []).length : 0;
  check('第一趟收下的块不重复出现', n === 1, `出现 ${n} 次 · diag=${ctx.lastMainTextDiag}`);
  const m = r && r.value ? (r.value.match(/另一条内容的第二小段文字/g) || []).length : 0;
  check('归并只补没被收下的那几条', m === 3, `出现 ${m} 次`);
  check('另一条内容仍然补进来', !!r && r.value.includes('另一条内容'), r ? '' : '没有正文');
}

/* 9. 候选全军覆没时，诊断要写清**为什么**（2026-10-31 加）：
   每张卡片都是"一小段文字 + 一堆链接"，合起来够 20 字但链接占比过高 → 0 组。
   没有这句说明的话，面板上只剩「短块归并补了 0 组」，看不出是链接太多还是没候选。 */
{
  const root = body();
  const app = new El('div', { parent: root });
  for (let k = 0; k < 3; k++) {
    const card = new El('div', { parent: app });
    const text = new El('div', { parent: card });
    new El('p', { parent: text, text: '这条没有正文只有推广' });
    for (let i = 0; i < 3; i++) {
      new El('a', { parent: card, text: '广告链接文字一二三四五六七八九十一二三四' });
    }
  }
  const r = mergeSmallBlocks(leaves(root), false, false);
  check('归并 0 组时诊断说清原因',
    (!r || r.value === '') && /短块归并 0\/\d+ 组（.*链接太多/.test(ctx.lastMainTextDiag),
    `diag=${ctx.lastMainTextDiag}`);
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
