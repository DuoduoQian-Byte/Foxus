// ============================================================================
//  主题变量成对覆盖检查（2026-12-10）
//
//  回答的是"浅色模式会不会偷偷沿用深色的颜色"：
//    · `tokens.css` 的 `:root` 里每个**颜色类**变量，`body.light` 里有没有同名覆盖？
//    · 没覆盖的，必须是 `dev/tokens-baseline.mjs` 里登记过的（说明为什么可以接受）。
//    · 基线里登记过、但实际已经补上或变量已改名消失的 —— 也要报：基线必须与事实一致，
//      否则它会变成一张永久许可证（补完不删，下次再漂回去就没人管）。
//
//  ⚠ 只看"颜色类"。字号 / 间距 / 圆角 / 动效 / 层级这些本来就是两套共用同一值，
//    名字命中了也不报。
//  ⚠ 解析前先剥掉注释 —— tokens.css 的注释里留着历史变量原文（`--ok-text: var(--ok-text)`
//    这类），不剥就会被当成真的声明。
//
//  用法（仓库根）：node dev/check-tokens.mjs
//  退出码：0 = 全过；1 = 有新缺口、或基线失真
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { BASELINE } from './tokens-baseline.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const TOKENS = path.join(ROOT, 'shared', 'styles', 'tokens.css');

// ── 解析 ──────────────────────────────────────────────────────────────
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取 `sel{...}` 的花括号内容（深度扫描，calc()/color-mix() 用的是圆括号，不干扰）。 */
function blockOf(src, sel) {
  const i = src.indexOf(sel);
  if (i < 0) return '';
  const start = src.indexOf('{', i);
  if (start < 0) return '';
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(start + 1, j); }
  }
  return src.slice(start + 1);
}

/** 声明表：变量名 → 原值（含 var() 引用，不做求值）。 */
function declarations(block) {
  const m = new Map();
  const re = /(--[A-Za-z0-9_-]+)\s*:\s*([^;{}]+)/g;
  let x;
  while ((x = re.exec(block))) m.set(x[1], x[2].trim());
  return m;
}

const HEX = /#[0-9a-f]{3,8}\b/i;
const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix|color)\s*\(/i;
const COLOR_WORD = /^(?:transparent|currentcolor|white|black)$/i;
const RGB_TRIPLE = /^\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*$/;

/** 这个变量是不是"颜色类"：值是色值、或者名字是 `--xxx-rgb` 分量三元组。 */
function isColor(name, value) {
  if (HEX.test(value) || COLOR_FN.test(value) || COLOR_WORD.test(value)) return true;
  if (/-(?:rgb|rgba)$/.test(name) && RGB_TRIPLE.test(value)) return true;
  return false;
}

// ── 计算 ──────────────────────────────────────────────────────────────
const raw = fs.readFileSync(TOKENS, 'utf8');
const src = stripComments(raw);
const root = declarations(blockOf(src, ':root'));
const light = declarations(blockOf(src, 'body.light'));

const problems = [];
if (!root.size) problems.push('没解析到 `:root` 里的变量 —— 检查 tokens.css 是否改过结构');
if (!light.size) problems.push('没解析到 `body.light` 里的变量 —— 检查段落名是否改过');

const colors = [...root].filter(([n, v]) => isColor(n, v));
const missing = colors.filter(([n]) => !light.has(n)).map(([n]) => n);

// ① 基线之外的新缺口 → 挡
const unregistered = missing.filter((n) => !BASELINE[n]);
for (const n of unregistered) {
  problems.push(`浅色未覆盖且未登记：${n} = ${root.get(n)}（要修，或写进 dev/tokens-baseline.mjs 说明为什么可以同值）`);
}

// ② 基线失真：登记了但实际已补上 / 变量已不存在
const stale = [];
for (const n of Object.keys(BASELINE)) {
  if (!root.has(n)) stale.push(`基线里的 ${n} 已经不在 :root（改名或删除？）`);
  else if (!isColor(n, root.get(n))) stale.push(`基线里的 ${n} 已经不是颜色类`);
  else if (!missing.includes(n)) stale.push(`基线里的 ${n} 已经补上覆盖（请从基线删除）`);
}
problems.push(...stale);

// ── 输出 ──────────────────────────────────────────────────────────────
const KINDS = ['todo', 'same', 'unused', 'side'];
const bad = Object.entries(BASELINE).filter(([, v]) => !KINDS.includes(v.kind));
for (const [n, v] of bad) problems.push(`基线里的 ${n} kind 非法：${v.kind}（只能是 ${KINDS.join(' / ')}）`);

const todo = Object.entries(BASELINE).filter(([, v]) => v.kind === 'todo');
const same = Object.entries(BASELINE).filter(([, v]) => v.kind === 'same');
const unused = Object.entries(BASELINE).filter(([, v]) => v.kind === 'unused');
const side = Object.entries(BASELINE).filter(([, v]) => v.kind === 'side');

if (problems.length) {
  console.error(`❌ 主题变量检查没过（${problems.length} 项）：`);
  for (const p of problems) console.error('   · ' + p);
  process.exit(1);
}

console.log(
  `✅ 主题变量成对覆盖通过：:root ${root.size} 项，颜色类 ${colors.length} 项；` +
  `已登记缺口 ${missing.length} 项（待修 ${todo.length} · 另一侧待修 ${side.length} · 设计同值 ${same.length} · 无人引用 ${unused.length}）`
);
if (todo.length) {
  console.log('   待修清单（浅色下沿用深色值）：');
  for (const [n, v] of todo) console.log(`     - ${n}${v.note ? ' —— ' + v.note : ''}`);
}
if (side.length) {
  console.log('   另一侧待修（问题在深色侧，补 body.light 无效）：');
  for (const [n, v] of side) console.log(`     - ${n}${v.note ? ' —— ' + v.note : ''}`);
}
