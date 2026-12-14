// ============================================================================
//  变量总表自检（2026-11-10）
//
//  回答的是"这张表会不会过期"：
//    · 登记表里的每一项，都能从各自的来源取到默认值与现值吗？
//    · 浏览器那几项真的在 DEFAULT_BROWSER_SETTINGS 里吗？
//    · 「只读常量」写的位置（文件 › 常量名）那个文件还在吗？
//    · 层标注有没有指向已经不存在的项？
//
//  用法（仓库根）：node dev/check-vars.mjs
//  退出码：0 = 全过；1 = 有漂移（接到 npm run check 里会挡住）
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { LIMIT_REG, FIXED_LIMITS, BROWSER_KEYS } from '../shared/limits.mjs';
import { DEFAULT_BROWSER_SETTINGS, defaultOf } from '../shared/settings.mjs';
import { varsSnapshot, CODE_MODS } from '../shared/vars.mjs';
import { ADV_SPEC, adv, advProblems } from '../shared/advanced.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const problems = [];

// ① 每一项都要能拿到"默认值"和"现值"
for (const L of LIMIT_REG) {
  const isBrowser = BROWSER_KEYS.has(L.id);
  const def = isBrowser ? DEFAULT_BROWSER_SETTINGS[L.id] : defaultOf(L.id);
  if (def === undefined) {
    problems.push(`默认值缺失：${L.id}（${isBrowser ? 'DEFAULT_BROWSER_SETTINGS' : 'DEFAULT_SETTINGS'} 里没有）`);
  }
  if (L.def === undefined) problems.push(`登记表没回填 def：${L.id}`);
}

// ② 快照本身要跑得通，且条目数与登记表对得上
let snap = null;
try { snap = varsSnapshot(); }
catch (e) { problems.push('varsSnapshot() 抛错：' + ((e && e.message) || e)); }
if (snap) {
  const want = LIMIT_REG.length + FIXED_LIMITS.length + Object.keys(ADV_SPEC).length + CODE_MODS.length;
  if (snap.items.length !== want) {
    problems.push(`快照条目数 ${snap.items.length} ≠ 登记表 ${LIMIT_REG.length} + 常量 ${FIXED_LIMITS.length} + 隐藏层 ${Object.keys(ADV_SPEC).length} + 模块常量 ${CODE_MODS.length}`);
  }
  const noTier = snap.items.filter(x => !x.tier);
  if (noTier.length) problems.push('这些项没有层标注：' + noTier.map(x => x.id).join('、'));
}

// ③ 「只读常量」指的文件还在不在（只认文件，不认行号 —— 行号会漂）
for (const F of FIXED_LIMITS) {
  const first = String(F.where || '').split(/\s+/)[0].replace(/:\d+$/, '');
  if (!first) continue;
  const p = path.join(ROOT, first);
  if (!fs.existsSync(p)) problems.push(`只读常量的位置不存在：${F.id} → ${first}`);
}

// ④ 隐藏层（advanced.json）：默认值要在允许范围内；现读必须拿到有限数
for (const k of Object.keys(ADV_SPEC)) {
  const sp = ADV_SPEC[k];
  if (!(sp.min <= sp.def && sp.def <= sp.max)) {
    problems.push(`隐藏层默认值越界：${k} def=${sp.def} 不在 ${sp.min}~${sp.max}`);
  }
  const v = adv(k);
  if (!Number.isFinite(v)) problems.push(`隐藏层取不到数：${k}`);
}

// ⑤ advanced.json 本身的问题（未知键 / 值越界 / 解析失败）
for (const x of advProblems()) problems.push('advanced.json：' + x);

if (problems.length) {
  console.error('❌ 变量总表自检没过（' + problems.length + ' 项）：');
  for (const x of problems) console.error('   · ' + x);
  process.exit(1);
}
console.log(`✅ 变量总表自检通过：${LIMIT_REG.length} 项设置 + ${FIXED_LIMITS.length} 个只读常量 + ${Object.keys(ADV_SPEC).length} 个隐藏层参数 + ${CODE_MODS.length} 个模块常量`);
