import { build, computeAway, isNoise, cleanBrowserTitle } from '../observers/day/segment.mjs';
import { classifyEpisodes } from '../observers/day/episode-classify.mjs';
import { episodesToResult, unknownReason } from '../observers/day/ai.mjs';
import { mappingOf } from '../shared/mapping-layer.mjs';

// 判定事件按 `reviewFor()` 的真实形状造（2026-11-23）：`mappingOut` 16 字段。
const EV = (raw = {}) => mappingOf({ ...raw, writtenAt: raw.writtenAt ?? raw.ts });

// 造一条时间线：[程序, 标题, 这一条持续多少秒]
// 真实采集器每 25~30 秒会补一条心跳，所以这里也按 25 秒一条铺，
// 否则一条记录跨 300 秒会超过"单段封顶"，被当成断档 —— 那是测试数据不对，不是算法不对。
// 程序写成 'GAP' = 这段没记录。
const STEP = 25;
function mk(segs) {
  const recs = [];
  let t = 0;
  for (const [app, title, sec] of segs) {
    if (app === 'GAP') {
      recs.push({ scrapeAt: t * 1000, app: 'GAP', desc: null, title: 'gap', idle_s: 0, cover: 1 });
    } else {
      for (let e = 0; e < sec; e += STEP) {
        recs.push({ scrapeAt: (t + e) * 1000, app, desc: null, title, idle_s: 0, cover: 1 });
      }
    }
    t += sec;
  }
  recs.push({ scrapeAt: t * 1000, app: 'END', desc: null, title: 'end', idle_s: 0, cover: 1 });
  return recs;
}

const show = bs => bs.map(b =>
  Math.round(b.startTs / 1000) + '~' + Math.round(b.endTs / 1000) + 's '
  + b.mainApp + '(' + Math.round(b.span) + 's)').join('   ');

let pass = 0, fail = 0;
function check(name, segs, want) {
  const r = build(mk(segs), {});
  const got = { n: r.blocks.length, main: r.blocks.map(b => b.mainApp).join('|') };
  const ok = got.n === want.n && got.main === want.main;
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  console.log('      ' + (r.blocks.length ? show(r.blocks) : '（没有块）'));
  if (!ok) console.log('      期望 ' + want.n + ' 块，主线 ' + want.main);
}

console.log('\n【一】切分规则');

check('一件事里穿插 30 秒的别的 → 不切',
  [['Code', 'main', 300], ['Weixin', 'chat', 30], ['Code', 'main', 300]],
  { n: 1, main: 'Code' });

check('连着干 10 分钟的别的 → 切',
  [['Code', 'main', 300], ['Weixin', 'chat', 600], ['Code', 'main', 300]],
  { n: 3, main: 'Code|Weixin|Code' });

check('频繁来回跳，每次都很短 → 不切',
  [['Code', 'main', 300], ['Weixin', 'chat', 20], ['Code', 'main', 300],
   ['Weixin', 'chat', 20], ['Code', 'main', 300]],
  { n: 1, main: 'Code' });

check('刚好差一点（119 秒）→ 不切',
  [['Code', 'main', 300], ['Weixin', 'chat', 119], ['Code', 'main', 300]],
  { n: 1, main: 'Code' });

check('刚过一点（121 秒）→ 切',
  [['Code', 'main', 300], ['Weixin', 'chat', 121], ['Code', 'main', 300]],
  { n: 3, main: 'Code|Weixin|Code' });

check('中间空档 700 秒（超过 10 分钟）→ 断开',
  [['Code', 'main', 300], ['GAP', 'gap', 700], ['Code', 'main', 300]],
  { n: 2, main: 'Code|Code' });

check('中间空档 300 秒（不到 10 分钟）→ 不断开',
  [['Code', 'main', 300], ['GAP', 'gap', 300], ['Code', 'main', 300]],
  { n: 1, main: 'Code' });

check('换的是同一个程序里的另一个窗口 → 也算换事',
  [['Code', 'a.mjs', 300], ['Code', 'b.mjs', 400], ['Code', 'a.mjs', 300]],
  { n: 3, main: 'Code|Code|Code' });

console.log('\n【二】一瞥');

{
  const r = build(mk([['Code', 'main', 300], ['Weixin', 'chat', 5], ['Code', 'main', 300]]), {});
  const b = r.blocks[0];
  const ok = r.blocks.length === 1 && b.glanceEff > 0 && b.glanceEff <= 5.01;
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + '5 秒的那条被标成"一瞥"（合计 ' + b.glanceEff.toFixed(1) + ' 秒）');
  console.log('      ' + b.parts.map(p => p.app + (p.glance ? '(一瞥)' : '') + Math.round(p.real) + 's').join(' '));
}

console.log('\n【三】单段封顶');

{
  const r = build(mk([['Code', 'main', 25], ['GAP', 'gap', 7200], ['Code', 'other', 300]]), {});
  const eff = r.slices.reduce((a, s) => a + s.sec, 0);
  const ok = eff < 400;
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + '一条记录之后隔了 2 小时，没被算成 2 小时');
  console.log('      有效时长 ' + Math.round(eff) + ' 秒（那 7200 秒当断档丢掉了）');
}

// ---------------------------------------------------------------------------
// 【四】没在工作的时间区间 —— 这是准确度的核心，之前一项测试都没有
//
//  规则：空闲到 awaySec(60) 就算"人没在工作"，区间**从最后一次真实输入那一刻算起**，
//  不送任何宽限。（原来定 300 秒 + 60 秒宽限，结果是走开 1~5 分钟一分不扣。）
// ---------------------------------------------------------------------------
console.log('\n【四】没在工作的区间');

const T = 1_700_000_000_000;   // 基准时刻，避免用负数看不出对错

function checkEq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (!ok) console.log('      得到 ' + JSON.stringify(got) + '\n      期望 ' + JSON.stringify(want));
}
const rel = a => a.map(x => ({ start: x.start - T, end: x.end - T }));   // 换成相对秒，好读

checkEq('起点 = 最后一次输入那一刻（不送宽限）',
  rel(computeAway([
    { scrapeAt: T,           idle_s: 0 },
    { scrapeAt: T + 60_000,  idle_s: 60 },
    { scrapeAt: T + 130_000, idle_s: 130 },     // 最后输入还在 T，起点就该是 T
    { scrapeAt: T + 200_000, idle_s: 0 },       // 回来
  ])),
  [{ start: 0, end: 200_000 }]);

checkEq('人回来了 → 区间结束于回来的那一刻',
  rel(computeAway([
    { scrapeAt: T,           idle_s: 0 },
    { scrapeAt: T + 400_000, idle_s: 400 },
    { scrapeAt: T + 700_000, idle_s: 0 },       // 回来
  ])),
  [{ start: 0, end: 700_000 }]);

checkEq('中间真干了一会儿活 → 断成两条',
  rel(computeAway([
    { scrapeAt: T,             idle_s: 0 },
    { scrapeAt: T + 400_000,   idle_s: 400 },   // 走开，起点 T
    { scrapeAt: T + 500_000,   idle_s: 0 },     // 回来
    { scrapeAt: T + 530_000,   idle_s: 0 },     // 还在电脑前
    { scrapeAt: T + 900_000,   idle_s: 370 },   // 又走了 —— 最后输入是 T+530_000
  ])),
  [{ start: 0, end: 500_000 }, { start: 530_000, end: 900_000 }]);

checkEq('一直没回来 → 区间收在最后一条记录',
  rel(computeAway([
    { scrapeAt: T,           idle_s: 0 },
    { scrapeAt: T + 400_000, idle_s: 400 },
  ])),
  [{ start: 0, end: 400_000 }]);

checkEq('59 秒还不到 60 → 不算',
  rel(computeAway([
    { scrapeAt: T,           idle_s: 0 },
    { scrapeAt: T + 59_000,  idle_s: 59 },
    { scrapeAt: T + 70_000,  idle_s: 0 },
  ])),
  []);

// 宽限是 0 之后，两次离开会首尾相接（回来那一刻就是下一段的起点），合并成一条。
// 这是对的：中间那一下点击本身没有时长，合不合并不影响扣多少。
checkEq('连着两次离开首尾相接 → 合并成一条',
  rel(computeAway([
    { scrapeAt: T,             idle_s: 0 },
    { scrapeAt: T + 400_000,   idle_s: 400 },
    { scrapeAt: T + 500_000,   idle_s: 0 },     // 回来
    { scrapeAt: T + 900_000,   idle_s: 400 },   // 又走了 —— 最后输入还是 T+500_000
    { scrapeAt: T + 1_000_000, idle_s: 0 },     // 又回来
  ])),
  [{ start: 0, end: 1_000_000 }]);

// ---------------------------------------------------------------------------
// 【五】噪音过滤
// ---------------------------------------------------------------------------
console.log('\n【五】噪音');

checkEq('系统界面（锁屏）算噪音', isNoise({ app: 'LockApp', cover: 1 }), true);
checkEq('小浮层（占屏 5%）算噪音', isNoise({ app: 'Code', cover: 0.05 }), true);
checkEq('正常窗口不算噪音', isNoise({ app: 'Code', cover: 0.5 }), false);
checkEq('没有 cover 字段时不按浮层处理', isNoise({ app: 'Code' }), false);

// ---------------------------------------------------------------------------
// 【六】参数防护
// ---------------------------------------------------------------------------
console.log('\n【六】参数防护');

{
  // 这条锁的是一个**不报错的**坑：undefined 参与比较恒为假，
  // 表现是"一整天只切出一块"，看数的人根本不会往参数上想。
  const segs = [['Code', 'main', 300], ['Weixin', 'chat', 600], ['Code', 'main', 300]];
  const withDefault = build(mk(segs), {}).blocks.length;
  const withUndef   = build(mk(segs), { keepS: undefined, glanceS: undefined }).blocks.length;
  checkEq('传 undefined 不能覆盖默认值', withUndef, withDefault);

  const r = build(mk([['Code', 'main', 600], ['Weixin', 'chat', 30], ['Code', 'main', 600]]), {});
  const b = r.blocks[0];
  const ok = r.blocks.length === 1 && b.dominantShare > 0.9;
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + '主目标占比被算出来了（一块里 Code 占绝大多数 → ' +
    (b.dominantShare * 100).toFixed(0) + '%）');
  if (!ok) console.log('      期望 1 块且占比 > 90%，得到 ' + r.blocks.length + ' 块、' +
    (b.dominantShare * 100).toFixed(0) + '%');
}

// ---------------------------------------------------------------------------
// 【七】「人不在」的账 —— 几样东西必须加起来等于「跨度 − 在电脑前」
//
//  这一项是用户直接看的数，最容易悄悄漏：原来只报"键鼠没动"那一项，
//  电脑睡了 3 小时在页面上完全不出现（09-24 人真走开 1 小时 05 分，显示"人不在 0 秒"）。
// ---------------------------------------------------------------------------
console.log('\n【七】人不在的账');

{
  // 造一天：干活 300 秒 → 走开 400 秒（键鼠没动）→ 采集器断了 700 秒 → 回来干活 300 秒
  const R = [];
  const add = (tSec, idle) => R.push(
    { scrapeAt: T + tSec * 1000, app: 'Code', desc: null, title: 'main', idle_s: idle, cover: 1 });
  for (let t = 0; t <= 300; t += 25) add(t, 0);              // 在电脑前
  for (let t = 325; t <= 425; t += 25) add(t, t - 300);      // 走开：最后输入停在 300 秒
  add(700, 0);                                              // 回来了
  for (let t = 1400; t <= 1700; t += 25) add(t, 0);          // 断档之后又干活

  const r = build(R, {});
  const near = (a, b) => Math.abs(a - b) < 0.01;

  checkEq('在电脑前 = 两段干活的 600 秒',
    Math.round(r.effSec), 600);
  checkEq('人不在 = 跨度 − 在电脑前（1700 − 600）',
    Math.round(r.notHereSec), 1100);
  checkEq('几样加起来正好等于人不在（账要平）',
    near(r.awaySec + r.lockSec + r.sleepSec + r.popupSec, r.notHereSec), true);
  checkEq('键鼠没动 125 秒（离开区间里被采到的那部分）',
    Math.round(r.awaySec), 125);
  checkEq('没记录 975 秒（采集器断掉的那段，原来整个不显示）',
    Math.round(r.sleepSec), 975);
}

// ---------------------------------------------------------------------------
console.log('\n【八】情节（段 → 情节）');

{
  const r = build(mk([['Code', 'main', 300], ['Weixin', 'chat', 30], ['Code', 'main', 300]]), {});
  const b = r.blocks[0];
  const base = classifyEpisodes(b, [], () => false);
  const sum = Math.round(base.reduce((s, e) => s + (e.epSec ?? e.sec), 0));
  checkEq('情节秒数合计 = 块的在电脑前时长', sum, Math.round(b.eff));
}

// ---------------------------------------------------------------------------
// 【九】判定与情节的时间容差（2026-10-19）
//
//  采集层和判定层是两个独立采样器，时间戳会差几百毫秒、顺序不固定。
//  情节起点往前放宽 2 秒；超出容差的判定不能挂到这条情节上（那是上一段的结论）。
// ---------------------------------------------------------------------------
console.log('\n【九】判定的时间容差');

{
  const r = build(mk([['Code', 'main', 300], ['Code', 'other', 300]]), {});
  const b = r.blocks[0];
  const base = classifyEpisodes(b, [], () => false);
  const ep = base[0];
  const mkEv = (ts, action = 'mask', d = 0.8) =>
    EV({ ts, evSide: 'win', app: 'Code', title: 'main', action, d, c: 0.8, cat: '', evSrc: 'rule' });

  const near = classifyEpisodes(b, [mkEv(ep.startTs - 400)], () => false)[0];
  checkEq('判定比情节起点早 0.4 秒 → 挂上并继承', (near.epKind ?? near.kind), 'fun');

  const far = classifyEpisodes(b, [mkEv(ep.startTs - 3000)], () => false)[0];
  checkEq('判定比情节起点早 3 秒 → 不挂（上一段的结论）', far.epBy, 'fallback');

  const after = classifyEpisodes(b, [mkEv(ep.endTs + 500)], () => false)[0];
  checkEq('判定落在情节终点之后 → 不挂（那是下一个窗口）', after.epBy, 'fallback');
}

// ---------------------------------------------------------------------------
// 【十】长时微信主窗口无记录（用户 2026-10-19 定）
// ---------------------------------------------------------------------------
console.log('\n【十】长时微信无记录');

{
  const r = build(mk([['Weixin', '微信', 600]]), {});
  const b = r.blocks[0];
  const ep = classifyEpisodes(b, [], () => false)[0];
  checkEq('微信主窗口停了 10 分钟、一条判定都没有 → 沟通/等待', (ep.epKind ?? ep.kind), 'neutral');
  checkEq('不是模型判的', ep.epBy !== 'model', true);

  const short = build(mk([['Weixin', '微信', 60]]), {}).blocks[0];
  const sep = classifyEpisodes(short, [], () => false)[0];
  checkEq('只停 1 分钟 → 不走长时规则（落最后一级兜底）', sep.epBy, 'fallback');

  const funcPage = build(mk([['Weixin', '朋友圈', 600]]), {}).blocks[0];
  const fep = classifyEpisodes(funcPage, [], () => false)[0];
  checkEq('标题不是「微信」的功能页 → 不走长时规则', fep.epBy, 'fallback');
}

// ---------------------------------------------------------------------------
// 【十一】未判原因五类
// ---------------------------------------------------------------------------
console.log('\n【十一】未判原因');

{
  const T0 = 1_700_000_000_000;
  const ep = (sec, app = 'Code', title = 'main') =>
    ({ startTs: T0, endTs: T0 + sec * 1000, epRanges: [[T0, T0 + sec * 1000]],
       app, title, epSec: sec, epKind: 'unknown', epBy: 'unknown' });
  const ev = (ts, d = null, action = 'pass', app = 'Code', title = 'main') =>
    ({ writtenAt: ts, ts, evSide: 'win', app, title, action, dSeen: d, cSeen: d == null ? null : 0.8,
       cat: '', evSrc: 'rule' });
  const ctx = events => ({ dgs: [], seen: [], spans: [], events });
  // 运行时 ep.epEvents 由 classifyEpisodes 挂好；这里手动照做（evidenceState 读它）。
  const why = (ep0, events) => { ep0.epEvents = events; return unknownReason(ep0, ctx(events)); };

  checkEq('只有放行结论 → 名单放行', why(ep(300), [ev(T0 + 1000)]), 'policy');
  checkEq('有分数但不够门槛 → 低置信度', why(ep(300), [ev(T0 + 1000, 0.5)]), 'lowconf');
  // 回归：`reviewFor` 只产 `dSeen`（2026-11-20 起），以前这里读 `e.d` 恒为空，
  // "判过、有分数、没到门槛"被记成名单放行。混一条放行 + 一条带分数必须是低置信度。
  checkEq('有分数的行与纯放行行混在一起 → 低置信度',
    why(ep(300), [ev(T0 + 1000), ev(T0 + 2000, 0.2)]), 'lowconf');
  checkEq('起点前 3 秒有同目标判定 → 边界外判定', why(ep(300), [ev(T0 - 3000)]), 'boundary');
  checkEq('从未判过、只停 10 秒 → 停留不足', why(ep(10), []), 'short');
  checkEq('从未判过、停了 5 分钟 → 窗口未知', why(ep(300), []), 'nowin');
  checkEq('窗口认不出来（app 为空）也是窗口未知', why(ep(300, '', ''), []), 'nowin');

  // 汇总也要按新键记：两条未判（policy + short）→ unknownBy 各记各的秒数。
  const eps = [ep(300), ep(10)];
  eps[0].epEvents = [ev(T0 + 1000)];
  eps[1].epEvents = [];
  const res = episodesToResult({ eff: 310 }, eps, null, ctx([ev(T0 + 1000)]));
  checkEq('unknownBy 按新五类记秒数', [res.unknownBy.policy, res.unknownBy.short], [300, 10]);
}

// ---------------------------------------------------------------------------
// 【十一·二】放行口径（2026-10-19 用户定）
// ---------------------------------------------------------------------------
console.log('\n【十一·二】放行口径');

{
  const r = build(mk([['Code', 'main', 300], ['Weixin', '微信', 300]]), {});
  const b = r.blocks[0];
  const base = classifyEpisodes(b, [], () => false);
  const codeEp = base.find(e => e.app === 'Code');
  const wxEp = build(mk([['Weixin', '微信', 300]]), {}).blocks[0];
  const wx = classifyEpisodes(wxEp, [], () => false)[0];
  const ev = (src, action = 'pass', d = null, app = 'Code', title = 'main', label = '',
              basis = '', basisWhy = '') =>
    EV({ writtenAt: codeEp.startTs + 1000, evSide: 'win', app, title, action, d, c: null, cat: '',
         evSrc: src, label, basis, basisWhy });

  const allow = classifyEpisodes(b, [ev('allow', 'pass', null, 'Code', 'main', '',
                                        'user', 'user-whitelist')], () => false)
    .find(e => e.app === 'Code');
  checkEq('用户白名单放行 → 工作', (allow.epKind ?? allow.kind), 'work');

  // 内置放行规则：落盘依据是 builtin-foxus-self。
  const rule = classifyEpisodes(b, [ev('rule', 'pass', null, 'Code', 'main',
                                       'Foxus 自身（放行）', 'builtin', 'builtin-foxus-self')],
                                () => false).find(e => e.app === 'Code');
  checkEq('内置放行规则（非微信）→ 工作', (rule.epKind ?? rule.kind), 'work');

  const wxRule = classifyEpisodes(wxEp, [EV({ writtenAt: wx.startTs + 1000, evSide: 'win', app: 'Weixin',
    title: '微信', action: 'pass', d: null, c: null, cat: '', evSrc: 'rule' })], () => false)[0];
  checkEq('内置规则里的微信聊天 → 沟通/等待', (wxRule.epKind ?? wxRule.kind), 'neutral');
}

// ---------------------------------------------------------------------------
// 【十一·三】扫全列表的结论（2026-11-12）
// ---------------------------------------------------------------------------
console.log('\n【十一·三】扫描全列表');

{
  // ⚠ 2026-11-14：判定行字段统一加了 `ev` 前缀（`evSide`/`evSrc`/`evLabel`/`evWhy`/`evBy`），
  //   与情节的同名字段区分开。这里的调用点仍写旧名（src/label/why/by/kind），
  //   由下面的构造器映射成新字段 —— 新增用例请直接写 `ev*`。
  // 零行时按程序类别兜底（2026-11-12 用户定）
  const wt = build(mk([['WindowsTerminal', '终端里的活', 300]]), {}).blocks[0];
  const wtep = classifyEpisodes(wt, [], () => false,
    a => /windowsterminal/i.test(a) ? 'work' : '')[0];
  checkEq('零行的桌面情节 → 按程序类别兜底为工作', (wtep.epKind ?? wtep.kind), 'work');
  checkEq('来源标成 cat（程序类别兜底，不是继承、不是模型）', wtep.epBy, 'cat');
  const edge = build(mk([['msedge', '某页面', 300]]), {}).blocks[0];
  const edgeep = classifyEpisodes(edge, [], () => true, () => 'work')[0];
  checkEq('浏览器零行不按程序类别兜底（落 neutral）', edgeep.epBy, 'fallback');
  checkEq('浏览器零行不按程序类别兜底（不是 cat）', edgeep.epBy !== 'cat', true);
}

// ---------------------------------------------------------------------------
// 【十一·四】网页判定的归属（2026-11-12 定稿：片段 → 标题 → 不继承）
// ---------------------------------------------------------------------------
console.log('\n【十一·四】网页判定归属');

{
  const r = build(mk([['msedge', 'DeepSeek 开放平台 和另外 10 个页面 - 个人 - Microsoft Edge', 300]]), {});
  const b = r.blocks[0];
  const T = b.parts[0].startTs;
  const good = EV({ writtenAt: T + 1000, evSide: 'page', app: 'msedge', host: 'chat.deepseek.com',
                    title: 'DeepSeek 开放平台', action: 'pass', dSeen: 0.1, cSeen: 0.9,
                    evSrc: 'page', evLabel: '', evWhy: '' });
  const bad = EV({ writtenAt: T + 2000, evSide: 'page', app: 'msedge', host: 'x.com',
                   title: 'X', action: 'mask', dSeen: 0.9, cSeen: 0.9,
                   evSrc: 'page', evLabel: '', evWhy: '' });

  const ep = classifyEpisodes(b, [good, bad], () => true)[0];
  checkEq('只挂本页判定（x.com 的 mask 不串进来）', (ep.epKind ?? ep.kind), 'work');
  checkEq('串页判定没进事件列表', (ep.epEvents ?? ep.events).length, 1);

  const ep2 = classifyEpisodes(b, [good], () => true)[0];
  checkEq('无片段：按标题归属（剥掉「和另外 N 个页面」）', (ep2.epKind ?? ep2.kind), 'work');
  checkEq('无片段：标题对上也算归属', (ep2.epEvents ?? ep2.events).length, 1);

  const ep3 = classifyEpisodes(b, [bad], () => true)[0];
  checkEq('无片段：标题不同的判定不挂', (ep3.epEvents ?? ep3.events).length, 0);
  checkEq('无片段：没有可归属判定 → 最后一级兜底', ep3.epBy, 'fallback');
}

// ---------------------------------------------------------------------------
// 【十一·五】URL 是网页归属的唯一键（2026-11-15）
// ---------------------------------------------------------------------------
console.log('\n【十一·五】URL 归属');

{
  const r = build(mk([['msedge', 'DeepSeek 开放平台 和另外 10 个页面 - 个人 - Microsoft Edge', 300]]), {});
  const b = r.blocks[0];
  const T = b.parts[0].startTs;
  const urlA = 'https://chat.deepseek.com/a';
  const urlB = 'https://chat.deepseek.com/b';
  // 一段在本情节内（urlA），一段同名但在几小时前（urlOld）。只能选重叠的那段。
  // 2026-11-28：web-spans 退役后，URL 只来自**网页访问段（visits）**。
  const visits = [
    { startAt: T, leaveTs: T + 300_000, title: 'DeepSeek 开放平台', url: urlA },
    { startAt: T - 3_600_000, leaveTs: T - 3_500_000, title: 'DeepSeek 开放平台',
      url: 'https://chat.deepseek.com/old' },
  ];
  const ev = (ts, url, host = 'chat.deepseek.com', title = 'DeepSeek 开放平台') =>
    EV({ ts, evSide: 'page', app: 'msedge', host, url, title,
         action: 'pass', dSeen: 0.1, cSeen: 0.9, evSrc: 'page', evLabel: '', evWhy: '' });

  const same = ev(T + 1000, urlA);
  const other = ev(T + 2000, urlB);
  const far = ev(T + 3_600_000, urlA);
  const ep = classifyEpisodes(b, [same, other, far], () => true, null, visits)[0];

  checkEq('情节挂上重叠访问段的 URL', (ep.epUrl ?? ep.url), urlA);
  checkEq('只认同 URL 的判定（同 host 同标题、不同 URL 不挂）', (ep.epEvents ?? ep.events).length, 1);
  checkEq('只认同 URL 的判定（同 URL、几小时后的不挂）', (ep.epEvents ?? ep.events).length, 1);
  checkEq('命中后仍能继承类别', (ep.epKind ?? ep.kind), 'work');

  // 访问段没有 url：不附 URL，退回标题归属。
  const noUrlVisit = { startAt: T, leaveTs: T + 300_000, title: 'DeepSeek 开放平台' };
  const oldEp = classifyEpisodes(b, [same], () => true, null, [noUrlVisit])[0];
  checkEq('访问段没有 url → 不附 URL', oldEp.url, undefined);
  checkEq('访问段没有 url → 标题归属照旧', (oldEp.epKind ?? oldEp.kind), 'work');

  // 重叠但标题不同的访问段不能提供 URL（分屏/多标签的另一页）。
  const otherTitleVisit = { startAt: T, leaveTs: T + 300_000, title: 'X',
                            url: 'https://chat.deepseek.com/x' };
  const mixed = classifyEpisodes(b, [], () => true, null, [otherTitleVisit])[0];
  checkEq('标题不同的访问段 → 不给 URL', mixed.url, undefined);
}

// ---------------------------------------------------------------------------
// 【十一·六】浏览器标题清理（2026-11-15）
// ---------------------------------------------------------------------------
console.log('\n【十一·六】浏览器标题清理');

{
  const c = (app, t) => cleanBrowserTitle(app, t);
  checkEq('Edge：去掉「和另外 N 个页面」与浏览器后缀',
    c('msedge', '北京理工大学 和另外 3 个页面 - 个人 - Microsoft Edge'), '北京理工大学');
  checkEq('Chrome：无「个人」段也能去掉后缀',
    c('chrome', 'DeepSeek 开放平台 - Google Chrome'), 'DeepSeek 开放平台');
  checkEq('首尾空格被清掉', c('msedge', '  北京理工大学  '), '北京理工大学');
  checkEq('非浏览器进程原样返回', c('Code', 'main - 个人 - Microsoft Edge'),
    'main - 个人 - Microsoft Edge');
}

// ---------------------------------------------------------------------------
// 【十一·七】浏览器空标题一律中性（2026-11-15 用户定）
// ---------------------------------------------------------------------------
console.log('\n【十一·七】浏览器空标题');

{
  const r = build(mk([['msedge', '', 300]]), {});
  const b = r.blocks[0];
  const mask = EV({ writtenAt: b.parts[0].startTs + 1000, evSide: 'page', app: 'msedge',
                    host: 'x.com', title: '', action: 'mask', dSeen: 0.9, cSeen: 0.9,
                    evSrc: 'page', evLabel: '', evWhy: '' });
  const ep = classifyEpisodes(b, [mask], () => true)[0];
  checkEq('标题为空 → 中性', (ep.epKind ?? ep.kind), 'neutral');
  checkEq('即使有网页判定也不改', ep.epBy, 'identity');

  const noTitle = build(mk([['msedge', '(无标题)', 300]]), {}).blocks[0];
  const ep2 = classifyEpisodes(noTitle, [], () => true)[0];
  checkEq('「(无标题)」同样算空标题（identity 层）', ep2.epBy, 'identity');
}

// ---------------------------------------------------------------------------
// 【十三】排队占位行不算记录（2026-11-24 用户定）
//
//  占位行（basis='pending'）只说明"发起过判定"，不是结论。
//  它不能挡住"零行桌面情节按程序类别兜底"，也不能挡住"长时微信主窗口"的身份结论。
// ---------------------------------------------------------------------------
console.log('\n【十三】占位行不算记录');

{
  const r = build(mk([['Code', 'main', 300]]), {});
  const b = r.blocks[0];
  const ep0 = classifyEpisodes(b, [], () => false)[0];
  const pend = EV({ writtenAt: ep0.startTs + 1000, evSide: 'win', app: 'Code', title: 'main',
                    action: 'pass', basis: 'pending', basisWhy: 'win-queued' });
  const got = classifyEpisodes(b, [pend], () => false, () => 'work')[0];
  checkEq('只有排队占位行时仍按程序类别兜底', got.epKind, 'work');
  checkEq('来源记 cat，不是 fallback', got.epBy, 'cat');
}

{
  const r = build(mk([['Weixin', '微信', 600]]), {});
  const b = r.blocks[0];
  const ep0 = classifyEpisodes(b, [], () => false)[0];
  const pend = EV({ writtenAt: ep0.startTs + 1000, evSide: 'win', app: 'Weixin', title: '微信',
                    action: 'pass', basis: 'pending', basisWhy: 'win-queued' });
  const got = classifyEpisodes(b, [pend], () => false)[0];
  checkEq('占位行不挡「长时微信主窗口」的身份结论', got.epKind, 'neutral');
  checkEq('来源仍是继承（身份），不是兜底', got.epBy, 'inherit');
}

console.log('\n' + (fail === 0 ? '全部通过（' + pass + ' 项）' : fail + ' 项没过'));
process.exit(fail ? 1 : 0);
