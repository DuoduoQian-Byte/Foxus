// ============================================================================
//  标题键归一（shared/title-key.mjs）—— node dev/test-title-key.mjs
//  只测键的写法；展示用的 normalizeTitle 在 identify.mjs，不在这里。
// ============================================================================

import assert from 'node:assert';
import { keyTitle } from '../shared/title-key.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

ok('计数括号：数字开头的删，非数字的不删', () => {
  assert.equal(keyTitle('微信(3)'), '微信');
  assert.equal(keyTitle('微信（5）'), '微信');
  assert.equal(keyTitle('群聊[12]'), '群聊');
  assert.equal(keyTitle('群聊【3】'), '群聊');
  assert.equal(keyTitle('微信(3条新消息)'), '微信');
  // ⚠ 开头那个全角括号也属于"开头装饰符"，会被削掉 —— 键值少一个括号，
  //   但「上 / 下」仍能区分，和桌面 normalizeTitle 一直以来的行为一致。
  assert.equal(keyTitle('（上）'), '上）');
  assert.equal(keyTitle('（第 3 章）'), '第 3 章）');
  assert.equal(keyTitle('(V2)'), 'V2)');
});

ok('开头装饰符（转圈符 / 未保存点 / 星号）去掉', () => {
  assert.equal(keyTitle('✳ dev/a.md'), 'dev/a.md');
  assert.equal(keyTitle('◐ 构建中'), '构建中');
  assert.equal(keyTitle('● 未保存'), '未保存');
  assert.equal(keyTitle('*无标题 - 记事本'), '无标题 - 记事本');
});

ok('结尾星号去掉', () => {
  assert.equal(keyTitle('报告.docx *'), '报告.docx');
  assert.equal(keyTitle('报告.docx*'), '报告.docx');
});

ok('完整路径只取文件名', () => {
  assert.equal(keyTitle('C:\\Windows\\System32\\cmd.exe'), 'cmd.exe');
  assert.equal(keyTitle('\\\\server\\share\\a.txt'), 'a.txt');
  assert.equal(keyTitle('管理员: C:\\Windows\\System32\\cmd.exe'), '管理员: cmd.exe');
});

ok('组合：计数 + 装饰 + 路径 + 星号', () => {
  assert.equal(keyTitle('✳ C:\\work\\报告.md (2)*'), '报告.md');
});

ok('普通标题原样、空值空串、超长截 120', () => {
  assert.equal(keyTitle('a.js - Visual Studio Code'), 'a.js - Visual Studio Code');
  assert.equal(keyTitle(''), '');
  assert.equal(keyTitle('x'.repeat(200)).length, 120);
});

console.log('\n全部通过（' + n + ' 项）');
