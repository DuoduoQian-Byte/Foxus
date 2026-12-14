// ============================================================================
//  page-identity.js 的用例表（2026-11-28）
//
//  锁两件事：
//    1. `fp`（内容指纹身份层）与 2026-11-28 之前**逐字相同** —— 否则全会话缓存失效；
//    2. `key`（结论仓库 / 对话页限频的身份键）口径正确，id 支带域名。
//
//  用法：node dev/test-page-identity.mjs
// ============================================================================

import assert from 'node:assert';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FILE = path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'page-identity.js');
await import(pathToFileURL(FILE).href);        // UMD 脚本，跑完挂在 globalThis 上
const PI = globalThis.FocusPageIdentity;
if (!PI) { console.error('✗ page-identity.js 没把 API 挂到 globalThis.FocusPageIdentity'); process.exit(1); }
const { contentIdentity, legacyKeys, stripTracking } = PI;

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

const hash = (s) => {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(16);
};

// 2026-11-28 之前的 mainFingerprint（照抄旧代码），用来比对 fp 不漂。
function oldFp(f) {
  const id = ((f.identifier && f.identifier.value) || '').trim();
  if (id && f.identifier.source !== '地址栏') return { fp: 'id:' + id, via: '内容ID' };
  if (f.keyword) return { fp: 'search:' + hash(stripTracking(f.href)), via: '地址栏（带搜索词）' };
  if (f.canonical) {
    let spec = true;
    try {
      const segs = u => u.pathname.split('/').filter(Boolean).length;
      spec = segs(new URL(f.canonical, f.href)) >= segs(new URL(f.href));
    } catch { spec = true; }
    if (spec) return { fp: 'canonical:' + hash(f.canonical), via: 'canonical 标签' };
  }
  if (f.ogUrl) return { fp: 'ogurl:' + hash(f.ogUrl), via: 'og:url' };
  const clean = stripTracking(f.href);
  let origin = '';
  try { origin = new URL(f.href).origin; } catch { /* 空 */ }
  if (clean && clean !== origin + '/') return { fp: 'url:' + hash(clean), via: '地址栏（已去跟踪参数）' };
  return { fp: 'text:' + hash(String(f.title || '') + '\n' + String(f.mainText || '')), via: '标题+正文（模糊，仅兜底）' };
}

const BILI = {
  href: 'https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.999',
  host: 'www.bilibili.com',
  identifier: { value: 'BV1xx411c7mD', source: '地址栏 ID' },
  keyword: '',
};
const GEMINI = {
  href: 'https://gemini.google.com/app/6a185466-4876-49fe-804f-7e9c54207665',
  host: 'gemini.google.com',
  identifier: { value: '6a185466-4876-49fe-804f-7e9c54207665', source: '地址栏 ID' },
  keyword: '',
};
const SEARCH = {
  href: 'https://www.google.com/search?q=%E8%8B%B9%E6%9E%9C&oq=1',
  host: 'www.google.com',
  identifier: { value: '/search', source: '地址栏' },
  keyword: '苹果',
};
const ARTICLE = {
  href: 'https://news.example.com/a/2026/12345',
  host: 'news.example.com',
  identifier: { value: '/a/2026/12345', source: '地址栏' },
  keyword: '',
  canonical: 'https://news.example.com/a/2026/12345',
  title: '一篇文章',
  mainText: '正文',
};
const SITEWIDE_CANON = {
  href: 'https://chat.example.com/chat/36b3abcdef0123456789',
  host: 'chat.example.com',
  identifier: { value: '/chat/36b3abcdef0123456789', source: '地址栏' },
  keyword: '',
  canonical: 'https://chat.example.com/chat',
  ogUrl: 'https://chat.example.com/chat/36b3abcdef0123456789',
};
const OG_ONLY = {
  href: 'https://www.msn.cn/zh-cn/entertainment/x',
  host: 'www.msn.cn',
  identifier: { value: '/zh-cn/entertainment/x', source: '地址栏' },
  keyword: '',
  ogUrl: 'https://www.msn.cn/zh-cn/entertainment/x',
};
const PLAIN = {
  href: 'https://tool.example.com/dashboard?utm_source=a&b=2#video',
  host: 'tool.example.com',
  identifier: { value: '/dashboard', source: '地址栏' },
  keyword: '',
};
const ROOT = {
  href: 'https://tool.example.com/',
  host: 'tool.example.com',
  identifier: { value: '/', source: '地址栏' },
  keyword: '',
  title: '工具站',
  mainText: '首页',
};

console.log('内容身份：');

ok('有内容 ID：key 带域名，fp 与旧实现一致', () => {
  const a = contentIdentity(BILI);
  assert.equal(a.key, 'id:www.bilibili.com:BV1xx411c7mD');
  assert.equal(a.kind, 'content');
  assert.equal(a.fp, 'id:BV1xx411c7mD');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(BILI));
});

ok('会话型 UUID：认成强 ID', () => {
  const a = contentIdentity(GEMINI);
  assert.equal(a.key, 'id:gemini.google.com:6a185466-4876-49fe-804f-7e9c54207665');
  assert.equal(a.fp, 'id:6a185466-4876-49fe-804f-7e9c54207665');
});

ok('搜索页：key 用 host+关键词；fp 用整条去跟踪地址的哈希', () => {
  const a = contentIdentity(SEARCH);
  assert.equal(a.key, 'search:www.google.com:苹果');
  assert.equal(a.kind, 'search');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(SEARCH));
});

ok('普通文章：canonical 段数足够 → canonical 层', () => {
  const a = contentIdentity(ARTICLE);
  assert.equal(a.key, 'url:' + hash(stripTracking(ARTICLE.href)));
  assert.equal(a.via, 'canonical 标签');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(ARTICLE));
});

ok('站级 canonical（比当前地址短）→ 不信它，退到 og:url', () => {
  const a = contentIdentity(SITEWIDE_CANON);
  assert.equal(a.via, 'og:url');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(SITEWIDE_CANON));
});

ok('只有 og:url → ogurl 层', () => {
  const a = contentIdentity(OG_ONLY);
  assert.equal(a.via, 'og:url');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(OG_ONLY));
});

ok('无元数据：去跟踪参数后的地址（锚点去掉）', () => {
  const a = contentIdentity(PLAIN);
  assert.equal(a.via, '地址栏（已去跟踪参数）');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(PLAIN));
});

ok('站点根地址无元数据 → text 兜底', () => {
  const a = contentIdentity(ROOT);
  assert.equal(a.via, '标题+正文（模糊，仅兜底）');
  assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(ROOT));
});

ok('不同站同编号 → 身份键不同（本次修的点）', () => {
  const a = contentIdentity({ ...BILI });
  const b = contentIdentity({ ...BILI, host: 'other.example.com' });
  assert.notEqual(a.key, b.key);
  assert.equal(a.fp, b.fp, 'fp 不变（不带域名）');
});

ok('同页同时有强 ID 与搜索词 → 两档都按 ID（统一优先级）', () => {
  const f = { ...BILI, keyword: '测试' };
  const a = contentIdentity(f);
  assert.equal(a.key, 'id:www.bilibili.com:BV1xx411c7mD');
  assert.equal(a.fp, 'id:BV1xx411c7mD');
});

ok('旧键双查：有强 ID 时给出无域名 id 键与旧 search 键', () => {
  const a = contentIdentity({ ...BILI, keyword: '测试' });
  const ls = legacyKeys(a, 'www.bilibili.com');
  assert.deepEqual(ls, [
    { key: 'id:BV1xx411c7mD', verifyHost: true },
    { key: 'search:www.bilibili.com:测试', verifyHost: false },
  ]);
  assert.deepEqual(legacyKeys(contentIdentity(SEARCH), 'www.google.com'), []);
});

ok('跟踪参数剔除、hash 路由保留', () => {
  assert.equal(stripTracking('https://x.com/a?utm_source=1&id=2&from=share'), 'https://x.com/a?id=2');
  assert.equal(stripTracking('https://music.163.com/#/artist?id=6458'), 'https://music.163.com/#/artist?id=6458');
  assert.equal(stripTracking('https://x.com/a#video'), 'https://x.com/a');
});

ok('MSN / Bing 会话参数剔除，其他站保留', () => {
  const a = 'https://www.msn.com/zh-cn/a/ar-AA2iVeyP?ocid=msedgntp&cvid=aaa&ei=5';
  const b = 'https://www.msn.com/zh-cn/a/ar-AA2iVeyP?cvid=bbb&ocid=msedgntp&ei=9';
  assert.equal(stripTracking(a), 'https://www.msn.com/zh-cn/a/ar-AA2iVeyP');
  assert.equal(stripTracking(b), 'https://www.msn.com/zh-cn/a/ar-AA2iVeyP');
  assert.equal(stripTracking('https://www.msn.cn/a?cvid=1&ei=2&ocid=3&id=4'), 'https://www.msn.cn/a?id=4');
  assert.equal(stripTracking('https://cn.bing.com/search?q=x&cvid=1&ei=2'), 'https://cn.bing.com/search?q=x');
  // 同一个内容换一组会话参数 → 身份键与指纹都不变
  const idA = contentIdentity({
    href: a, host: 'www.msn.com', identifier: { value: '/zh-cn/a/ar-AA2iVeyP', source: '地址栏' },
  });
  const idB = contentIdentity({
    href: b, host: 'www.msn.com', identifier: { value: '/zh-cn/a/ar-AA2iVeyP', source: '地址栏' },
  });
  assert.equal(idA.key, idB.key);
  assert.equal(idA.fp, idB.fp);
  // 非 MSN / Bing 站点不动
  assert.equal(stripTracking('https://example.com/a?cvid=1&ei=2&ocid=3'), 'https://example.com/a?cvid=1&ei=2&ocid=3');
});

ok('fp 与旧实现逐案一致（全部用例）', () => {
  for (const f of [BILI, GEMINI, SEARCH, ARTICLE, SITEWIDE_CANON, OG_ONLY, PLAIN, ROOT,
    { ...BILI, keyword: '测试' }]) {
    const a = contentIdentity(f);
    assert.deepEqual({ fp: a.fp, via: a.via }, oldFp(f), JSON.stringify(f));
  }
});

console.log('\n全部通过（' + n + ' 项）');
