// ============================================================================
//  死代码体检（2026-12-11，只读）：找"定义了但没人用"的代码与样式
//
//  三件事：
//    1. 顶层声明（function / const / let / class）剥注释后零引用；
//    2. `shared/js/copy.js` 的文案键零引用（direct 调用与 deletedCopy('xx') 都算）；
//    3. CSS 类在 HTML / JS 中零出现（动态拼接前缀会跳过）。
//
//  用法：node dev/check-dead.mjs          # 只报告，退出码 0
//        node dev/check-dead.mjs --strict # 有问题时退出码 1（可接进 CI）
//
//  ⚠ 只读，不改任何文件。零引用 ≠ 一定可删：事件回调、动态拼名、外部调用
//    都可能是"静态看不见"的引用，删之前按输出逐条确认。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const STRICT = process.argv.includes('--strict');
const SKIP = /node_modules|\.git|probe-shots|shots|(^|\/)data(\/|$)|evidence-blocks|archive/;

const files = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.test(p)) walk(p); }
    else if (/\.(mjs|js|cjs|html|css)$/.test(e.name)) files.push(p);
  }
}
for (const d of ['shared', 'observers', 'app', 'dev']) {
  if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));
}

const rel = p => path.relative(ROOT, p).replace(/\\/g, '/');
const strip = s => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1\n');

const texts = new Map(files.map(f => [f, fs.readFileSync(f, 'utf8')]));
const clean = new Map([...texts].map(([f, s]) => [f, strip(s)]));
const allClean = [...clean.values()].join('\n');

let problems = 0;
const report = msg => { problems++; console.log('  ✗ ' + msg); };

// ── 1. 顶层声明零引用 ──────────────────────────────────────────────────────
console.log('— 零引用顶层声明 —');
const counts = new Map();
for (const id of (allClean.match(/[A-Za-z_$][\w$]*/g) || [])) counts.set(id, (counts.get(id) || 0) + 1);
for (const f of files) {
  if (!/\.(mjs|js|cjs)$/.test(f) || /check-dead/.test(f)) continue;
  const lines = clean.get(f).split('\n');
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(?:export\s+)?(?:async\s+)?(function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/);
    if (!m) return;
    const name = m[2];
    const uses = (counts.get(name) || 0) - 1;
    if (name.length >= 4 && uses <= 0) report(`${rel(f)}:${i + 1} ${m[1]} ${name}`);
  });
}

// ── 2. 文案键零引用 ────────────────────────────────────────────────────────
console.log('— 零引用文案键 —');
const copyFile = path.join(ROOT, 'shared/js/copy.js');
if (fs.existsSync(copyFile)) {
  const src = clean.get(copyFile) || strip(fs.readFileSync(copyFile, 'utf8'));
  for (const group of ['deleted', 'missing']) {
    const gm = src.match(new RegExp(`${group}\\s*=\\s*\\{([\\s\\S]*?)\\n\\s*\\}`));
    if (!gm) continue;
    for (const km of gm[1].matchAll(/(?:^|\n)\s*([A-Za-z_$][\w$]*)\s*:/g)) {
      const key = km[1];
      const direct = (allClean.match(new RegExp(`FOCUS_COPY\\.${group}\\.${key}\\b`, 'g')) || []).length;
      const dyn = group === 'deleted'
        ? (allClean.match(new RegExp(`deletedCopy\\(\\s*['"]${key}['"]`, 'g')) || []).length : 0;
      if (direct + dyn === 0) report(`shared/js/copy.js ${group}.${key}`);
    }
  }
}

// ── 3. CSS 类零使用 ────────────────────────────────────────────────────────
console.log('— 零使用 CSS 类 —');
const dynPrefixes = new Set();
for (const s of clean.values()) {
  // 'step-block status-' + x → 前缀 status
  for (const m of s.matchAll(/['"]([^'"]*?-)\s*['"]\s*\+/g)) {
    dynPrefixes.add(m[1].trim().split(/\s+/).pop().slice(0, -1));
  }
}
const usage = new Set();
for (const [f, s] of clean) {
  if (f.endsWith('.css')) continue;
  for (const m of s.matchAll(/[A-Za-z_][\w-]*/g)) usage.add(m[0]);
}
const classDefs = new Map();
for (const [f, s] of clean) {
  if (!f.endsWith('.css')) continue;
  for (const m of s.matchAll(/\.([A-Za-z_][\w-]*)/g)) classDefs.set(m[1], rel(f));
}
for (const [name, file] of classDefs) {
  if (name.length < 3 || usage.has(name)) continue;
  if (dynPrefixes.has(name.split('-')[0])) continue;
  report(`${file} .${name}`);
}

console.log(problems ? `\n共 ${problems} 处待确认。` : '\n没有发现零引用的声明、文案或样式。');
process.exitCode = STRICT && problems ? 1 : 0;
