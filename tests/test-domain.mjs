// ============================================================================
//  域名归一与最长后缀（2026-11-28）
//  运行：node dev/test-domain.mjs
// ============================================================================

import assert from 'node:assert';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

await import(pathToFileURL(path.resolve(import.meta.dirname, '..', 'observers', 'browser', 'domain.js')).href);
const D = globalThis.FocusDomain;
if (!D) { console.error('✗ domain.js 没挂到 globalThis.FocusDomain'); process.exit(1); }

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

ok('归一：协议 / 路径 / 端口 / www / 大小写', () => {
  assert.equal(D.normHost('WWW.Example.COM'), 'example.com');
  assert.equal(D.normHost('https://www.example.com/a/b?x=1'), 'example.com');
  assert.equal(D.normHost('127.0.0.1:8080'), '127.0.0.1');
  assert.equal(D.normHost('  example.com.  '), 'example.com');
  assert.equal(D.normHost(''), '');
  assert.equal(D.normHost(null), '');
});

ok('最长后缀：子域优先于父域（与插入顺序无关）', () => {
  const keys = ['example.com', 'sub.example.com', 'other.com'];
  assert.equal(D.bestHostKey('a.sub.example.com', keys), 'sub.example.com');
  assert.equal(D.bestHostKey('sub.example.com', keys), 'sub.example.com');
  assert.equal(D.bestHostKey('example.com', keys), 'example.com');
  assert.equal(D.bestHostKey('notexample.com', keys), '');
});

ok('最长后缀：候选键带 www / 端口也能命中（返回归一后的键）', () => {
  assert.equal(D.bestHostKey('www.example.com', ['WWW.Example.com']), 'example.com');
  assert.equal(D.bestHostKey('m.example.com', ['example.com:443']), 'example.com');
});

ok('不在名单里不误中（后缀必须是点边界）', () => {
  assert.equal(D.bestHostKey('badexample.com', ['example.com']), '');
  assert.equal(D.bestHostKey('example.com.evil.com', ['example.com']), '');
});

console.log('\n全部通过（' + n + ' 项）');
