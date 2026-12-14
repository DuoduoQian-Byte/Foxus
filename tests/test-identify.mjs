// ============================================================================
//  识别规则的回归测试，用例来自真实记录中的窗口。
//
//  运行：node test-identify.mjs
// ============================================================================

import { classify, targetKey, RULES, ENABLED, isTimelyWindow, guardedApps,
         isSelfWindow } from '../observers/desktop/identify.mjs';
import { parseNameList } from '../shared/settings.mjs';

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '　得到 ' + got + '，期望 ' + want));
}

const id = rec => (classify(rec) || {}).id || null;

console.log('\n【一】小程序：只遮名单里的，别的照放');
check('校园集市APP → 遮', id({ app: 'WeChatAppEx', title: '校园集市APP' }), 'wx-mp');
check('校园集市跑腿 → 遮', id({ app: 'WeChatAppEx', title: '校园集市跑腿' }), 'wx-mp');
check('柚子记账 → 放（是工具，不是分心源）', id({ app: 'WeChatAppEx', title: '柚子记账' }), null);
check('音乐和音频 → 放', id({ app: 'WeChatAppEx', title: '音乐和音频' }), null);

console.log('\n【二】朋友圈');
check('Weixin + 朋友圈 → 遮', id({ app: 'Weixin', title: '朋友圈' }), 'wx-moments');
check('Weixin + 图片和视频 → 放', id({ app: 'Weixin', title: '图片和视频' }), null);
check('Weixin + 通知 → 放', id({ app: 'Weixin', title: '通知' }), null);

console.log('\n【三】微信聊天一律放');
check('聊天对象名 → 放', id({ app: 'Weixin', title: '不要和我一块吃饭' }), null);
check('公众号列表 → 放', id({ app: 'Weixin', title: '公众号' }), null);
check('分不清那种（公众号名 vs 群名）→ 放', id({ app: 'Weixin', title: '北京外国语大学图书馆' }), null);
check('企业微信 → 放', id({ app: 'WXWork', title: '企业微信' }), null);
// 主窗口（Weixin 与 Qt51514QWindowIcon）由单独的放行规则处理（见【三·二】）。
// 此用例不带类名，用于验证判据必须包含类名：仅进程名匹配的记录不受规则表处理。
check('没带类名的微信窗口 → 规则表不管它', id({ app: 'Weixin', title: '微信' }), null);
check('规则表里已经没有 wx-chat 了', RULES.some(r => r.id === 'wx-chat'), false);
// 判据必须为 Weixin；内嵌浏览器（WeChatAppEx）的「微信」不适用该规则
check('内嵌浏览器不算主窗口（不能误伤）', id({ app: 'WeChatAppEx', title: '微信' }), null);
check('别的进程叫「微信」也不算', id({ app: 'WXWork', title: '微信' }), null);

console.log('\n【四】公众号文章：不拦（判不准就放行）');
// 标题为「微信」的内嵌浏览器可能对应文章、搜一搜或视频号，窗口属性无法区分。
// 按停留时长判断的规则已撤销，当前不拦截：宁可漏拦，也不依据停留时长推断。
check('标题为「微信」的内嵌浏览器 → 放', id({ app: 'WeChatAppEx', title: '微信' }), null);
check('规则表里已经没有 wx-article 了', RULES.some(r => r.id === 'wx-article'), false);

console.log('\n【五】别的程序一律放');
check('VS Code → 放', id({ app: 'Code', title: 'main.mjs' }), null);
check('浏览器 → 放（那是插件那边管的）', id({ app: 'msedge', title: 'B站' }), null);

console.log('\n【六】坏数据不能炸');
check('没有标题 → 放', id({ app: 'WeChatAppEx', title: '' }), null);
check('标题是 null → 放', id({ app: 'WeChatAppEx', title: null }), null);
check('空记录 → 放', id(null), null);
check('没有 app → 放', id({ title: '校园集市APP' }), null);

console.log('\n【七】目标标识要能分开不同窗口');
check('小程序与朋友圈是两个目标',
  targetKey({ app: 'WeChatAppEx', title: '校园集市APP' }) !==
  targetKey({ app: 'Weixin', title: '朋友圈' }), true);

console.log('\n【八】默认开启的规则集合');
check('默认开四条', ENABLED.size, 4);
// 规则表仅收录判据明确、标题可直接说明身份的规则。
// 判据不明确的不写入，规则表中不应存在弱判据或默认关闭的规则。
check('没有弱判据留在规则表里', RULES.every(r => !r.weak), true);
check('写进来的都会生效', RULES.every(r => ENABLED.has(r.id)), true);

// ── 用户自定义名单（存储于 settings.json，界面在设置页）──
const L = (block, allow) => ({ block: block || [], allow: allow || [] });
const idL = (rec, lists) => (classify(rec, undefined, lists) || {}).id || null;

console.log('\n【九】要拦的程序名单');
check('名单里的程序 → 遮', idL({ app: 'Douyin', title: '抖音' }, L(['douyin'])), 'user-list');
// 用户输入为原始文本，进入 classify 前由 parseNameList 规范化（转小写、去除扩展名）。
// 这两个用例按真实链路测试：文本、parseNameList、classify。
check('用户写了 .exe 也认', idL({ app: 'Douyin', title: '抖音' }, L(parseNameList('Douyin.exe'))), 'user-list');
check('大小写不敏感', idL({ app: 'Steam', title: 'Steam' }, L(parseNameList('STEAM'))), 'user-list');
check('名单外的照旧放行', idL({ app: 'Code', title: 'main.mjs' }, L(['douyin'])), null);
// 匹配对象为进程名，不匹配窗口标题；浏览器标题包含「抖音」时不命中
check('只认进程名，不看标题', idL({ app: 'msedge', title: '抖音' }, L(['douyin'])), null);

console.log('\n【十】放行名单优先，用来开例外');
// 放行命中必须返回 user-allow 而非 null：返回 null 与规则表未命中无法区分，
// 调用方会继续进入 AI 判定，放行名单失效。以下断言用于验证该行为。
check('同时在两份里 → 放行优先', idL({ app: 'Douyin', title: '抖音' }, L(['douyin'], ['douyin'])), 'user-allow');
check('放行名单能盖住内置规则', idL({ app: 'Weixin', title: '朋友圈' }, L([], ['weixin'])), 'user-allow');
check('放行命中和没命中要分得开', idL({ app: 'Code', title: 'main.mjs' }, L([], ['weixin'])), null);
check('名单里有别人，不影响内置规则', idL({ app: 'Weixin', title: '朋友圈' }, L(['douyin'], [])), 'wx-moments');
// 用户拦截名单优先于内置放行规则（微信主窗口）
check('用户把微信写进拦截名单 → 照拦', idL({ app: 'Weixin', title: '微信' }, L(['weixin'])), 'user-list');

console.log('\n【十·二】微信主窗口：进程名 + 类名 一律放行');// 该规则为硬性要求，与判据是否充分无关：窗口内为聊天与支付记录，
// 一律放行，且不抓屏、不进入判定队列（相关逻辑位于 window-judge 与 sampling）。
const WXM = { app: 'Weixin', cls: 'Qt51514QWindowIcon' };
check('主窗口（聊天）→ wx-main', id({ ...WXM, title: '微信' }), 'wx-main');
// 规则必须携带 allow 标记：缺少该标记时 app/main.mjs 会将其视为需遮罩的窗口。
// 判据为规则自身的 allow 字段，不使用 id（见 ALLOW_RULE 的说明）。
check('这条规则带着 allow 标记', (classify({ ...WXM, title: '微信' }) || {}).allow, true);
// 同一类名下的窗口不限于聊天窗口，这些窗口同样放行。
check('微信支付窗口 → 也放行', id({ ...WXM, title: '微信支付' }), 'wx-main');
check('收藏 → 也放行', id({ ...WXM, title: '收藏' }), 'wx-main');
check('乱码标题 → 也放行（判据不看标题）', id({ ...WXM, title: 'Weixin' }), 'wx-main');
check('进程名小写也认', id({ app: 'weixin', cls: 'Qt51514QWindowIcon', title: '微信' }), 'wx-main');
// 规则顺序为业务约束：先拦截校园集市，再拦截朋友圈，最后统一放行。
// 顺序颠倒会导致朋友圈窗口因类名相同而无法拦截。
check('朋友圈优先于主窗口放行', id({ ...WXM, title: '朋友圈' }), 'wx-moments');
check('小程序优先于主窗口放行', id({ app: 'WeChatAppEx', cls: 'Chrome_WidgetWin_0', title: '校园集市APP' }), 'wx-mp');
check('类名是朋友圈那种别的窗口 → 不受 wx-main 影响', id({ ...WXM, cls: 'Qt51514QWindowToolSaveBits', title: '预览' }), 'wx-toolwin');
check('别的程序用同一个类名不受影响', id({ app: 'Code', cls: 'Qt51514QWindowIcon', title: 'x' }), null);
// 名单优先于内置规则：用户写入拦截名单的程序按名单拦截
check('用户写了拦截名单 → 仍然优先', idL({ ...WXM, title: '微信' }, L(['weixin'])), 'user-list');

console.log('\n【十·三】微信基础功能浮层：进程名 + 类名 一律放行');
// 搜索框与添加面板使用另一个类名，wx-main 无法识别；缺少该规则时这些窗口会进入 AI 判定。
// 浮层内为搜索记录与联系人名单，内容不出本地。
const WXT = { app: 'Weixin', cls: 'Qt51514QWindowToolSaveBits' };
check('搜索框／加号面板 → wx-toolwin', id({ ...WXT, title: 'Weixin' }), 'wx-toolwin');
check('这条规则也带着 allow 标记', (classify({ ...WXT, title: 'Weixin' }) || {}).allow, true);
check('判据不看标题', id({ ...WXT, title: '朋友权限' }), 'wx-toolwin');
check('进程名小写也认', id({ app: 'weixin', cls: 'Qt51514QWindowToolSaveBits', title: '' }), 'wx-toolwin');
check('主窗口那一条不受影响', id({ ...WXM, title: '微信' }), 'wx-main');
// 判据须同时校验进程名与类名，任一条件放宽都会引入其他程序
check('别的程序用同一个类名不受影响', id({ app: 'Code', cls: 'Qt51514QWindowToolSaveBits', title: 'x' }), null);
check('进程名对、类名是别的 → 不认', id({ app: 'Weixin', cls: 'Qt51514QWindowIconPlus', title: 'x' }), null);
// 用户拦截名单优先（与 wx-main 一致）
check('用户写了拦截名单 → 仍然优先', idL({ ...WXT, title: 'Weixin' }, L(['weixin'])), 'user-list');

console.log('\n【十一】两份都空 = 和没有这个功能时一样');
check('空名单 → 内置规则照常', idL({ app: 'Weixin', title: '朋友圈' }, L()), 'wx-moments');
check('完全不传名单 → 内置规则照常', idL({ app: 'Weixin', title: '朋友圈' }, null), 'wx-moments');
check('空名单不会误拦', idL({ app: 'Code', title: 'main.mjs' }, L()), null);

console.log('\n【十二】名单文本怎么解析');
check('按行拆、去空白、转小写',
  JSON.stringify(parseNameList('Douyin\n\n  Steam  \n')), JSON.stringify(['douyin', 'steam']));
check('去掉 .exe 后缀', JSON.stringify(parseNameList('Douyin.exe')), JSON.stringify(['douyin']));
check('空文本 → 空名单', parseNameList('').length, 0);
check('null 也不炸', parseNameList(null).length, 0);

console.log('\n【十·四】及时判定窗口：微信内置浏览器');
// 该判定属于内容层的缓存策略，不是遮放规则：照常抽样，但其分数不可复用（有效期 5 分钟），
// 且不进入标题判定队列。因此不出现在 classify() 的结果中，此处直接测试判据函数。
const TW = { app: 'WeChatAppEx', cls: 'Chrome_WidgetWin_0', title: '微信' };
check('微信内置浏览器 → 是及时判定窗口', isTimelyWindow(TW), true);
check('进程名大小写不敏感', isTimelyWindow({ ...TW, app: 'wechatappex' }), true);
check('带上 .exe 也认', isTimelyWindow({ ...TW, app: 'WeChatAppEx.exe' }), true);
// 三类相似情况均须排除，任一条件放宽都会引入其他窗口
check('类名不对 → 不是', isTimelyWindow({ ...TW, cls: 'Chrome_WidgetWin_1' }), false);
check('小程序（标题是小程序名）→ 不是', isTimelyWindow({ ...TW, title: '校园集市APP' }), false);
check('别的程序同名同标题 → 不是', isTimelyWindow({ ...TW, app: 'Code' }), false);
check('空记录不炸', isTimelyWindow(null), false);
// 按归一化后的标题比较，包含计数括号的标题同样命中（与 windowKey 一致）
check('标题带计数括号也认（用归一化后的标题比）', isTimelyWindow({ ...TW, title: '微信(2)' }), true);
// 该规则不进入 classify 的规则表，因其既非拦截规则也非放行规则
check('它不在规则表里（不在 RULES 里）', RULES.some(r => r.id === 'timely'), false);

console.log('\n【十·五】内置规则管着哪些进程（一键免判的闸门使用）');
// 放行名单在 classify() 中优先于内置规则，写入免判名单等同于关闭对应规则。
// 因此被内置规则管理的进程清单须由 RULES 的 guards 声明推导，
// 不另行维护判据（此处验证声明完整性）。
const GA = guardedApps();
check('朋友圈那条管着 weixin', GA.has('weixin'), true);
check('校园集市那条管着 wechatappex', GA.has('wechatappex'), true);
check('别的进程没被管着（powershell 可以自由免判）', GA.has('powershell'), false);
check('清单全是小写（免判前要用小写比）',
      [...GA].every(a => a === a.toLowerCase()), true);
check('每条 allow 规则都声明了作用范围（防止新加规则时漏写）',
      RULES.filter(r => r.id.startsWith('wx-')).every(r => Array.isArray(r.guards) && r.guards.length),
      true);

console.log('\n【十·六】Foxus 自己的窗口（排在最前面，连用户名单都压得住）');
// 判据已收紧为「标题等于 Foxus，或其后紧跟冒号或空格」：
// 按标题前缀匹配会使标题以 Foxus 开头的其他程序窗口被误判为自身窗口。
// 以下用例用于验证该判据，不得改回前缀匹配。
check('主窗口 → 自己', id({ app: 'electron', title: 'Foxus' }), 'self');
check('限额提醒（全角冒号）→ 自己',
      id({ app: 'electron', title: 'Foxus：限额快用完了' }), 'self');
check('「还在后台」提示（空格）→ 自己',
      id({ app: 'electron', title: 'Foxus 还在后台' }), 'self');
check('Photoshop 打开那张 logo 图 → 不是自己',
      id({ app: 'Photoshop', title: 'Foxus字母F简约logo设计.png @ 135%(RGB/8#) *' }), null);
check('别的程序拿这两个字当前缀 → 不是自己',
      id({ app: 'Code', title: 'Foxus 笔记.md' }), null);
check('大小写不放过（判据是区分大小写的正则）',
      id({ app: 'electron', title: 'foxus' }), null);
// 进程名校验仅在能够取得进程名时执行；classify() 在缺少 app 时提前返回，
// 因此以下用例直接调用判据函数（抽样链路同样单独调用）。
check('拿不到进程名时退回只信标题（宁可放行，也不能认不出自己）',
      isSelfWindow({ title: 'Foxus' }), true);
check('没带进程名的外部窗口照样不算自己',
      isSelfWindow({ title: 'Foxus字母F简约logo设计.png @ 135%(RGB/8#) *' }), false);

console.log('\n' + (fail === 0 ? '全部通过（' + pass + ' 项）' : fail + ' 项没过'));
process.exit(fail ? 1 : 0);
