// ============================================================================
//  面板纯净性检查（2026-12-05）
//
//  用户定的规矩：面板的状态词与判定依据只能来自判定链路（verdict）的产出，
//  渲染阶段不得再旁路查询站点类别、名单、申诉、直播等判定事实来反推结论。
//  那次事故：面板写「工具站」（来自 toolSites），诊断行写「混合」（来自 siteKinds），
//  两句话都对，但看着打架 —— 根因就是渲染层分头查了两份名单。
//
//  这里不检查运行结果，只做源码扫描：面板区域出现下面这些调用/字段就报错。
//  允许的：运行态开关（judgeOn / maskOn / 默认展开）、诊断计数、页面事实
//  （标题、正文、标签、行为、采样计数）。
//
//  用法（仓库根）：node dev/check-panel-purity.cjs
// ============================================================================
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'observers', 'browser', 'content.js');
const src = fs.readFileSync(file, 'utf8');

const START = '面板模型与渲染';
const END = 'function buildAiOutput';
const a = src.indexOf(START);
const b = src.indexOf(END, a);
if (a < 0 || b < 0) {
  console.error('找不到面板代码段（START/END 标记变了？）');
  process.exit(2);
}
const region = src.slice(a, b);
const line0 = src.slice(0, a).split('\n').length;

const BANNED = [
  ['FocusSiteKind', '站点类别表'],
  ['kindOf(', '站点类别查询'],
  ['toolSiteHit(', '工具站名单查询'],
  ['toolEntryOf(', '工具站名单查询'],
  ['matchDomain(', '黑白名单匹配'],
  ['pageVerdictState(', '申诉放行查询'],
  ['liveEvidence(', '直播证据查询'],
  ['tempLeftMs(', '临时放行剩余时间查询'],
  ['tempPassActive(', '临时放行状态查询'],
  ['settings.whitelist', '白名单'],
  ['settings.blacklist', '黑名单'],
  ['settings.toolSites', '工具站名单'],
  ['settings.siteKinds', '站点类别表'],
  ['settings.pageVerdicts', '申诉放行结论'],
  ['whiteActive(', '白名单冷静期'],
  ['blackRemoveLeft(', '黑名单删除冷静期'],
];

let bad = 0;
for (const [needle, what] of BANNED) {
  let from = 0;
  for (;;) {
    const i = region.indexOf(needle, from);
    if (i < 0) break;
    const line = line0 + region.slice(0, i).split('\n').length - 1;
    const text = src.split('\n')[line - 1] || '';
    console.error(`✗ 第 ${line} 行出现 ${needle}（${what}）`);
    console.error(`  ${text.trim()}`);
    bad++;
    from = i + needle.length;
  }
}

if (bad) {
  console.error(`\n面板旁路查询：${bad} 处。判定事实必须在 verdict 里带出来，不能在渲染时再查。`);
  process.exit(1);
}
console.log('✅ 面板只吃 verdict，没有旁路查询');
