// ============================================================================
//  模型可见正文与指纹（observers/desktop/model-text.mjs）—— node dev/test-window-fp.mjs
//  覆盖截取、归一化与指纹比较。
// ============================================================================

import assert from 'node:assert';
import { modelContentLines, normalizeModelText, modelTextFingerprint } from '../observers/desktop/model-text.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

ok('单行超过 300 字截断到 300', () => {
  const lines = modelContentLines('字'.repeat(500));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, 300);
});

ok('多行总量不超过 1500 字', () => {
  const lines = modelContentLines(Array.from({ length: 8 }, () => '行'.repeat(300)).join('\n'));
  assert.ok(lines.reduce((a, s) => a + s.length, 0) <= 1500);
});

ok('空白差异归一化后相同', () => {
  assert.equal(normalizeModelText('问 AI  百年难题\n 被AI攻破'), normalizeModelText('问 AI 百年难题 被AI攻破'));
});

ok('数字变化归一化后相同', () => {
  assert.equal(normalizeModelText('留言 51 人听过 471'), normalizeModelText('留言 62 人听过 500'));
});

ok('正文变化后指纹不同', () => {
  assert.notEqual(modelTextFingerprint('阅读数学文章').h, modelTextFingerprint('观看娱乐视频').h);
});

ok('零宽字符不影响指纹', () => {
  const a = modelTextFingerprint('阅读数学文章');
  const zw = String.fromCharCode(0x200b, 0x200f, 0xfeff);
  const b = modelTextFingerprint('阅' + zw + '读数学文章');
  assert.equal(a.h, b.h);
  assert.equal(a.n, b.n);
});

ok('空内容长度为 0', () => {
  const fp = modelTextFingerprint('   ');
  assert.equal(fp.n, 0);
  assert.equal(modelContentLines('').length, 0);
});

console.log('模型可见正文与指纹：' + n + ' 项通过');
