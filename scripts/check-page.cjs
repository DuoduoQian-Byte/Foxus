// ============================================================================
//  页面脚本的语法检查 —— `shared/*.template.html` 里那几段 JS
//
//  为什么单独来一个：那些 JS 藏在 HTML 里，`node --check` 看不见它。
//  改坏一个花括号、或者**一个字符串跨了行**，后果是**整页白屏**：
//  脚本在解析阶段就失败了、一行都不执行，而浏览器只往控制台打一句话，
//  界面上什么提示都没有 —— 骨架（HTML 是静态的）还在，看着"能用"，其实全空。
//
//  ⚠ 2026-10-04 踩过一次：重写 flowHtml 时漏了收尾的 `}`。
//  ⚠ 2026-10-14 又踩了一次，而且是**新写的判定详情页**：一个 `<button ...>` 的
//    字符串被写成了跨两行的单引号字符串。当时是靠**无头浏览器截图**才发现的 ——
//    这个脚本那时只查 timeline，新模板不在它的范围里。所以它现在**扫整个目录**：
//    新增一个模板不用改这里，自动就被管上了。
//
//  跑法（在仓库根）：node dev/check-page.cjs
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'shared');
const seg = fs.readFileSync(path.join(ROOT, 'observers', 'day', 'segment.mjs'), 'utf8')
  .replace(/^export /gm, '');

// 服务渲染时替换掉的占位符（见 server.mjs 的 buildPage / buildStatsPage …）。
// 检查语法时换成同样"合法"的东西就行 —— 我们只在乎它**解析得过去**。
const PLACEHOLDERS = [
  ['__SEGMENT__', seg],      // 时间线那页会把切块那一段源码拼进去
  ['__DATA__', '[]'],
  ['__BUILT__', 'check'],
  ['__VERSIONS__', 'v'],
];

const files = fs.readdirSync(DIR).filter(f => f.endsWith('.template.html')).sort();
if (!files.length) {
  console.error('✗ shared/ 下一个 *.template.html 都没有，路径对吗');
  process.exit(1);
}

let bad = 0;
for (const f of files) {
  let html = fs.readFileSync(path.join(DIR, f), 'utf8');
  for (const [k, v] of PLACEHOLDERS) html = html.split(k).join(v);

  // ⚠ 用 matchAll 而不是 match：一个模板里可能不止一段 <script>
  const segs = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  if (!segs.length) {
    console.log('· ' + f + ' —— 没有内联脚本，跳过');
    continue;
  }
  let ok = true;
  for (let i = 0; i < segs.length; i++) {
    const tmp = path.join(os.tmpdir(), 'focus-page-check-' + i + '.js');
    fs.writeFileSync(tmp, segs[i], 'utf8');
    try {
      execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
    } catch (e) {
      ok = false; bad++;
      console.error('✗ ' + f + '　第 ' + (i + 1) + ' 段脚本有语法错误 —— **这一页会整个白屏**：');
      console.error(String((e.stderr && e.stderr.toString()) || e.message)
        .split('\n').slice(0, 12).join('\n'));
    }
  }
  if (ok) {
    const n = segs.reduce((a, s) => a + s.length, 0);
    console.log('✅ ' + f + '（' + segs.length + ' 段，共 ' + n + ' 字节）');
  }
}

// 2026-11-29：页面主脚本已从模板外置到 `shared/js/` —— 它同样在浏览器里跑，
// 语法错一样整页白屏，所以一并查。
const jsDir = path.join(DIR, 'js');
for (const f of fs.readdirSync(jsDir).filter(x => x.endsWith('.js')).sort()) {
  const tmp = path.join(os.tmpdir(), 'focus-js-check-' + f);
  fs.writeFileSync(tmp, fs.readFileSync(path.join(jsDir, f), 'utf8'), 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
    console.log('✅ js/' + f);
  } catch (e) {
    bad++;
    console.error('✗ js/' + f + ' 有语法错误 —— **引用它的页面会整个白屏**：');
    console.error(String((e.stderr && e.stderr.toString()) || e.message)
      .split('\n').slice(0, 12).join('\n'));
  }
}

if (bad) {
  console.error('\n共 ' + bad + ' 段有语法错误 —— 改完再跑一遍。');
  process.exit(1);
}
console.log('\n全部模板的脚本都能解析。');
