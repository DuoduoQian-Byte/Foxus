// ============================================================================
//  引用体检（2026-11-28，只读）：找"启动即崩 / 走到才崩"的那类引用
//
//  为什么要有：退役 web-spans 时删了 `spans.mjs` 的 import，但 `server.mjs` 里还留着一处
//  `isSpanFile()` 调用 —— 启动 3 秒内一切正常，30 秒后调度器第一次读记录就 ReferenceError，
//  进程直接退出（用户看到"连不上本地服务"）。
//
//  它查四件事：
//    1. 静态/动态 import、require 的相对路径是否存在（`.mjs` / `.js` 都查）；
//    2. ESM 具名导入的名字，在被导入的 `.mjs` 里是否真的有导出；
//    3. 今天退役/改名过的符号是否还有残留引用（按注释剥离后查）；
//    4. package.json 的 scripts 与仓库里的 .bat 是否还指向不存在的文件。
//
//  用法：node dev/check-refs.mjs
//  ⚠ 只读，不改任何文件。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const DIRS = ['observers', 'shared', 'app', 'dev'];

// 今天删掉 / 改名过的符号 —— 出现就是隐患
const RETIRED = ['isSpanFile', 'readSpans', 'appendSpans', 'normalizeSpan', 'spansPath',
  'cacheClear', 'winKeyOf', 'windowsOf', 'applyWindowNames', 'promptTag', 'normTitle',
  'flushSpan', 'startSpan', 'spanStart', 'spanScrollBase', 'CACHE_FILE', 'report-activity'];

const files = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (/node_modules|probe-shots|\.git|window-names|labels|data$|evidence-blocks/.test(p)) continue;
      walk(p);
    } else if (/\.(mjs|js|cjs|bat)$/.test(e.name)) files.push(p);
  }
}
for (const d of DIRS) if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));

const rel = p => path.relative(ROOT, p).replace(/\\/g, '/');
const stripComments = s => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

let problems = 0;
const bad = (msg) => { problems++; console.log('  ✗ ' + msg); };

// ── 1. 路径 ────────────────────────────────────────────────────────────────
console.log('— 相对引用路径 —');
for (const f of files) {
  if (!/\.(mjs|js|cjs)$/.test(f)) continue;
  const src = fs.readFileSync(f, 'utf8');
  const specs = [];
  for (const m of src.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  for (const m of src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  for (const s of specs) {
    if (!s.startsWith('.')) continue;
    const abs = path.resolve(path.dirname(f), s);
    if (!fs.existsSync(abs) && !fs.existsSync(abs + '.mjs') && !fs.existsSync(abs + '.js')
        && !fs.existsSync(abs + '.cjs')) bad(rel(f) + ' → ' + s + '（文件不存在）');
  }
}

// ── 2. ESM 具名导入的导出存在性 ────────────────────────────────────────────
console.log('— 具名导入 —');
const exportCache = new Map();
function exportsOf(file) {
  if (exportCache.has(file)) return exportCache.get(file);
  // ⚠ 不剥注释：正则剥注释会把后面一行真代码连带吃掉（实测 judge-log 的 export const 被吞），
  //   误报比漏报更烦。注释掉的老导出可能被算进来，可接受。
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}\s*(?:from\s*['"][^'"]+['"])?/g)) {
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      const as = t.split(/\s+as\s+/);
      names.add((as[1] || as[0]).trim());
    }
  }
  if (/\bexport\s+default\b/.test(src)) names.add('default');
  exportCache.set(file, names);
  return names;
}
for (const f of files) {
  if (!/\.mjs$/.test(f)) continue;   // 只查 ESM 文件；浏览器那边的 UMD 脚本挂 globalThis，不按名导出
  const src = stripComments(fs.readFileSync(f, 'utf8'));
  for (const m of src.matchAll(/^\s*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
    const clause = m[1], spec = m[2];
    if (!spec.startsWith('.')) continue;
    const abs = path.resolve(path.dirname(f), spec);
    if (!abs.endsWith('.mjs') || !fs.existsSync(abs)) continue;
    const named = clause.match(/\{([^}]*)\}/);
    if (!named) continue;
    const exports = exportsOf(abs);
    for (const part of named[1].split(',')) {
      let t = part.trim();
      if (!t) continue;
      if (/^type\s/.test(t)) continue;
      t = t.split(/\s+as\s+/)[0].trim();
      if (!exports.has(t)) bad(rel(f) + ' → import { ' + t + ' } from ' + spec + '（目标没有这个导出）');
    }
  }
}

// ── 3. 退役符号残留（剥掉注释后）──────────────────────────────────────────
console.log('— 退役符号 —');
for (const f of files) {
  if (!/\.(mjs|js|cjs|bat)$/.test(f)) continue;
  if (/check-refs\.mjs$/.test(f)) continue;          // 本文件里的清单不算残留
  const src = stripComments(fs.readFileSync(f, 'utf8'));
  for (const name of RETIRED) {
    const id = name.replace(/-/g, '\\-');
    if (!new RegExp('\\b' + id + '\\b').test(src)) continue;
    // 本地自己声明了同名函数/常量（oneshot demo 里的 windowsOf 等）→ 不是退役符号残留
    if (new RegExp('(?:function|const|let|var)\\s+' + id + '\\b').test(src)) continue;
    bad(rel(f) + ' 仍引用 ' + name);
  }
}

// ── 4. scripts / .bat 指向的文件 ──────────────────────────────────────────
console.log('— npm scripts 与 .bat —');
let pkg = null;
try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch { /* 没有 */ }
for (const [k, cmd] of Object.entries((pkg && pkg.scripts) || {})) {
  for (const m of String(cmd).matchAll(/\b(node|bun|deno)\s+([\w./-]+\.(?:mjs|js|cjs))/g)) {
    const abs = path.resolve(ROOT, m[2]);
    if (!fs.existsSync(abs)) bad('package.json scripts.' + k + ' → ' + m[2] + '（文件不存在）');
  }
}
for (const f of files.filter(x => /\.bat$/.test(x))) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/\bnode\s+(?:--?[\w-]+\s+)*([\w./\\-]+\.(?:mjs|js|cjs))/g)) {
    const abs = path.resolve(path.dirname(f), m[1].replace(/\\/g, '/'));
    if (!fs.existsSync(abs)) bad(rel(f) + ' → node ' + m[1] + '（文件不存在）');
  }
}

console.log(problems ? '\n共 ' + problems + ' 处问题' : '\n没有发现问题');
process.exit(problems ? 1 : 0);
