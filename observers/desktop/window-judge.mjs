// ============================================================================
//  窗口判定：将进程名、类名与标题交由 AI，判断窗口的分心程度
//
//  桌面端遮罩的第三档判据：
//    ① 内置规则与用户名单（本地判断）；
//    ② 本模块：AI 判定的结论（仅查询缓存，不发起请求）；
//    ③ 均无结论时放行。
//
//  约束：
//    1. 拦截路径仅查询缓存，不发起请求：桌面端每 400 毫秒判定一轮，
//       等待 AI 响应会导致遮罩延迟，且 AI 不可用时遮罩失效。
//       本模块仅负责后台判定并保存结论。
//    2. 同一窗口仅调用一次模型，后续通过缓存命中。标题变化视为新窗口。
//    3. 判定标准：分心分与把握均须高于设置中的门槛（默认 0.6）。
//
//  模型调用使用 ai-client.mjs，用量记录在 usage.json，密钥与模型读取设置，
//  不另行实现。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import os from 'node:os';
import { execFile } from 'node:child_process';

import { windowId, sameWindow } from '../../shared/backends/win32.mjs';
import { normApp } from '../../shared/app-name.mjs';
import { readPass } from '../../shared/pass-state.mjs';

import { readSettings, readDesktopLists, parseNameList, recordOcr,
         kindCallsToday, DEFAULT_FOCUS_GOAL, DEFAULT_USER_CONTEXT } from '../../shared/settings.mjs';
import { callModel, extractJson, shortHash, imageDataUri, visionContent,
         modelCanSeeImages } from '../../shared/ai-client.mjs';
// 标题归一化仅使用 identify.mjs 中的实现，临时放行的 targetKey 同样使用；
// 多处实现会产生偏差。
import { isWxMainWindow, isWxToolWindow, isTimelyWindow, isWxMiniProgram,
         targetKey, releaseKey, guardedApps } from './identify.mjs';
// 模型可见正文的截取与指纹：提示词与跳过判据共用同一份逻辑。
import { modelContentLines, modelTextFingerprint } from './model-text.mjs';
// 缓存键的标题归一与 Day 的窗口名缓存共用；展示用途使用 identify.mjs 的 normalizeTitle。
import { keyTitle } from '../../shared/title-key.mjs';
import { appealCapResult, appealCapState } from '../../shared/appeal-cap.mjs';
// 重新导出及时判定窗口判据，供 server.mjs 使用；实现位于 identify.mjs。
export { isTimelyWindow };
// 覆盖缓存前比较新旧结论，仅记录不改变行为。
// 读不出内容账本：深挖无法抓取内容时记录。
import { recordNoContent } from './no-content.mjs';
// 小程序开屏广告命中账：仅在抓到广告时写入一行，保留 30 天；
// 仅记录元信息，不记录原文。
import { logGrab } from './grab-diag.mjs';

// 常驻抓屏宿主：优先使用，不可用时回退到本文件的原有路径。
import { grabViaHost } from './grab-host.mjs';
// 异常流水：模型有返回但解析失败时保存提示词与原始回复，供「异常记录」面板使用。
import { recordError } from '../../shared/error-log.mjs';

/**
 * 返回窗口判定、申诉与抽样使用的模型配置。
 * desktopModelOff 为 true（用户解绑 Desktop Observer 或删除其绑定的模型）时，
 * 不回退主 AI，返回空配置使各入口按未配置模型处理。
 * 从未绑定的安装该标记为 false，独立模型为空时使用主 AI。
 */
function desktopJudgeConf(s){
  if (s.desktopModelOff === true) return { aiBaseUrl: '', aiModel: '', aiKey: '' };
  return { aiBaseUrl: s.winBaseUrl || s.aiBaseUrl, aiModel: s.winModel || s.aiModel, aiKey: s.winKey || s.aiKey };
}
// 申诉流水：成功、驳回与未裁决三种情况均记录，包含提示词全文与模型原始回复，
// 与网页申诉共用同一份账（见 shared/appeal-log.mjs）。
import { recordAppeal, appealResult, noteAppealVerdict } from '../../shared/appeal-log.mjs';
// 提示词正文来源为 DEFAULT_PROMPTS；面板（/prompts）仅作只读展示。
// renderPrompt 会替换 {{占位符}}。
import { renderPrompt, promptMemo } from '../../shared/prompts.mjs';

const FILE = dataPath('observers/desktop/window-cache.json');
const CACHE_MAX = 4000;
const BATCH_MAX = 12;            // 一次最多判几条（每条就一行字，可以多带）
const TIMEOUT_MS = 20000;

/**
 * 返回窗口级判定结论的下场，供 AI 总账使用。
 *
 * 判据须与遮罩决策一致：c 不低于 windowConfFloor 且 d 不低于 windowScoreFloor
 * （见 app/main.mjs 与 sampling.mjs），两项门槛默认均为 0.6。
 * 未拦截分为两种：把握达到门槛但分数不足（pass），或把握不足（unc）。
 */
function outcomeOf(d, c, s) {
  const cc = Number(s.windowConfFloor) || 0.6;
  const sc = Number(s.windowScoreFloor) || 0.6;
  if ((Number(c) || 0) < cc) return 'unc';
  return (Number(d) || 0) >= sc ? 'mask' : 'pass';
}

// 浏览器不归本模块处理：页面判定与拦截由浏览器扩展负责，扩展可获取域名与正文，
// 精度高于窗口标题；桌面端判定浏览器会覆盖整个浏览器窗口并与扩展冲突。
// lookup、judge 与 deepen 均绕过浏览器，缓存中不保存浏览器记录。
//
// 出厂名单仅包含 Edge：扩展仅安装在 Edge 中，识别其他浏览器会导致放行后无人判定。
// 使用其他浏览器时需在设置页添加。
const BROWSER_PROCS = new Set(['msedge']);

/**
 * 可选的浏览器标准进程名，供设置页按钮使用。
 *
 * 扩展仅支持 Edge 与 Chrome；未接管的浏览器不得列入名单，否则会出现放行后无判定。
 * 字段为进程名（小写、不含扩展名），不是产品名。
 * 该表仅为建议值，实际生效的是用户在设置页填写的名单（见 isBrowserApp）。
 */
export const BROWSER_PRESETS = [
  { name: 'Edge', app: 'msedge' },
  { name: 'Chrome', app: 'chrome' },
];

/** 判断进程是否为浏览器，桌面端使用同一实现。 */
export function isBrowserApp(app) {
  const a = normApp(app);
  if (BROWSER_PROCS.has(a)) return true;
  // 用户在设置页追加的浏览器（设置按修改时间缓存）
  try { return readDesktopLists().browsers.includes(a); } catch { return false; }
}

/* ── 窗口判定的三项日限额 ─────────────────────────────
 * 三条路径分别计数，互不影响：
 *   coarse 类别判定（按进程名）、title 标题判定（按窗口）、deepen 内容判定（抓屏后）。
 */
const CAP_KEY = { coarse: 'capCoarse', title: 'capTitle', deepen: 'capDeepen' };
const CAP_DEFAULT = { coarse: 30, title: 60, deepen: 30 };

/**
 * 判断该档位当天是否可执行。
 * 值为 0 表示当天完全停止该档位，不能使用 Number(x) 或默认值，`0 || 30` 会得到 30。
 */
export function underCap(kind) {
  const key = CAP_KEY[kind];
  if (!key) return true;
  const s = readSettings();
  const raw = s[key];
  const cap = (raw === undefined || raw === null || raw === '')
    ? CAP_DEFAULT[kind] : Number(raw);
  if (!Number.isFinite(cap)) return true;      // 值无效时放行，避免功能停用
  return kindCallsToday(kind) < cap;
}

/**
 * 判断窗口是否永不判定：不查询缓存、不入队列、不抓屏、不写缓存。
 * 判据仅使用进程名与类名，包含三类：
 *   · 浏览器：页面由扩展处理；
 *   · 微信主窗口：聊天与支付界面，内容不出本地（见 identify.mjs）；
 *   · 微信主窗口基础功能浮层（搜索框、添加面板）：同上。
 * 抽样、深挖与手动抽样均使用该函数。
 */
export function neverJudge(app, cls) {
  return isBrowserApp(app) || isWxMainWindow({ app, cls }) || isWxToolWindow({ app, cls });
}

/**
 * 判断窗口是否处于定时放行期内（按进程计算）。
 * 深挖队列同样需要判断，放行期内抓屏与模型调用不会产生拦截效果。
 * 配额状态读取失败时按未放行处理。
 */
function inTempRelease(app, title, now = Date.now()) {
  try {
    const left = readPass(releaseKey({ app }), now).tempLeftMs
      || readPass(targetKey({ app, title }), now).tempLeftMs;   // 旧数据仍存于窗口键
    return left > 0;
  } catch { return false; }
}

/* ── 安装器与卸载器 ──────────────────────────────
 * 安装包解出的临时 exe 名称随机，标题包含进度信息；身份键由进程、类名与标题组成，
 * 每个阶段都会被视为新窗口并各自执行类别判定与内容判定，消耗日限额。
 *
 * 安装与卸载过程一律按中性处理，不调用模型。
 *
 * 该规则基于形状判断：随机临时名、setup 类进程名，或标准对话框（#32770）
 * 配合安装卸载字样，任一命中即成立；普通文件标题不会被命中。
 */
// 判据调整为：以 2 至 6 位数字开头，后跟至少三段 1 至 20 位数字，
// 使临时名中的月份等短段也能命中；日期形式（如 2026-11-24）仅两段，不受影响。
// 该判据基于形状，不识别软件名。
const INSTALLER_TMP = /^(?:\d{2,6}(?:-\d{1,20}){3,}|.+\.tmp)$/i;
const INSTALLER_NAME = /setup|install|uninst|unins\d*|unpack/i;
const INSTALLER_WORD = /安装|卸载|setup|installer|uninstall|verifying installer|安装向导|修复安装|升级程序/i;

export function isInstallerWindow(app, cls, title) {
  const a = String(app || ''), c = String(cls || ''), t = String(title || '');
  if (INSTALLER_TMP.test(a) || INSTALLER_NAME.test(a)) return true;
  return c === '#32770' && INSTALLER_WORD.test(t);
}

/* ── 微信身份基线 ────────────────────────────────
 * 部分软件的身份可由属性直接确定，无需调用模型，也避免类别在有效期内反复变化：
 *
 *   微信内置浏览器（进程名 WechatAppEx）的身份为中性。
 *
 * 该规则挂在进程名上（粗缓存粒度），不针对具体标题。
 * 中性为基线而非固定值：
 *   · 无内容证据时记为中性并放行；
 *   · 内容抽样分数较高（视频号、小游戏）时写入细缓存并拦截；
 *   · 实际办公（公众号文章）时分数较低，放行。
 * 拦截与否由细缓存的分数决定，类别仅决定程序归属与遮罩解除方式。
 * 该规则不写入缓存文件，在内存中现算，保证一致性；
 * 其优先级高于粗缓存，用户申诉写入的条目除外（by 为 user）。
 */
export const BUILTINS = [
  {
    id: 'wx-appex',
    app: 'wechatappex',
    name: '微信内置浏览器',
    cat: 'neutral',
    // 字段名使用 conf，不使用 c：细缓存的 c 表示分数的把握，此处表示类别的把握。
    conf: 0.8,
    r: '微信内置浏览器（视频号／小程序／小游戏／搜一搜／公众号文章共用这个进程），'
     + '身份按中性，分不分心由内容取证决定',
    // 申诉时禁止设置的类别及拒绝理由，界面直接显示。
    // 仅允许改为娱乐类：改为办公学习会一并放行视频号与小游戏，改为中性则不产生变化。
    // 仅修改单条窗口内容时使用申诉中的「保持当前类别」，不写入粗缓存；
    // 以下为程序级修改，两者相互独立。
    denyCats: {
      work: '「办公学习」不可选：该进程同时承载视频号、小游戏等应拦截内容，设为办公学习会一并放行。',
      neutral: '「中性」不可选：该进程的身份基线即为中性，程序级无需调整。',
    },
    // 申诉时**允许、但要先提醒**的类别：键 → 提醒正文
    warnCats: {
      entertainment: '这个进程下混着好几样东西：视频号（该拦）、小游戏（该拦）、'
        + '小程序和搜一搜（可拦可不拦）、公众号文章（要按抽查到的内容决定，'
        + '没有内容支撑不能拦）。设成娱乐类会让公众号文章一并被遮住、看不了。'
        + '确定要设成娱乐类吗？',
    },
  },
];

/**
 * 判断程序是否可以一键免判，即写入「一律放行的程序」名单。
 *
 * 免判后该程序不判定标题、不抽样、不抓屏（见 classify 的 ALLOW_RULE 与 sampling 开头的判断），
 * 本函数为唯一入口，以下条件须同时满足：
 *   ① 类别为办公学习：中性表示一半一半，0 次拦截不代表不会分心；
 *   ② 不受内置规则管理：放行名单优先于内置规则，放行 weixin 会关闭朋友圈规则；
 *   ③ 非宿主进程；
 *   ④ 非浏览器。
 * 另需满足样本量门槛：判定不少于 20 次且 0 次拦截，或判定不少于 30 次且拦截不超过 1 次。
 * 门槛值为固定常量，修改需调整代码并重启。
 *
 * @param app   进程名（内部归一化）
 * @param cat   程序类别（来自粗缓存）
 * @param n     最近 flowStatDays 天的判定次数
 * @param maskN 其中拦截次数
 * @returns {{ ok: boolean, why: string }} why 为不能免判的原因，界面直接显示
 */
export const EXEMPT_MIN_ROWS = 20;    // 门槛一：判定不少于 20 次且 0 次拦截
export const EXEMPT_MIN_ROWS2 = 30;   // 门槛二：判定不少于 30 次且拦截不超过 1 次
export const EXEMPT_MAX_MASK = 1;
export function exemptGate(app, cat, n = 0, maskN = 0, s = null) {
  const st = s || readSettings();
  const a = coarseKey(app);
  if (!a) return { ok: false, why: '没有进程名' };
  if (isBrowserApp(a)) return { ok: false, why: '浏览器归扩展管，桌面端本来就不判它' };
  if (isHostProc(a)) return { ok: false, why: '宿主进程：一个进程名下装着好几个程序，放行等于全放行' };
  if (guardedApps().has(a)) {
    return { ok: false, why: '这个进程有内置规则管着（朋友圈 / 校园集市小程序）——'
                           + '放行会连那条规则一起关掉' };
  }
  if (cat === 'entertainment') return { ok: false, why: '类别是娱乐，正是最该拦的那一类' };
  if (cat === 'system') return { ok: false, why: '系统软件本来就不判、不抽，免判没有意义' };
  if (cat !== 'work') return { ok: false, why: '类别是中性（一半一半），得靠抽样看着' };

  // 门槛使用固定常量，不从设置读取
  const num = (v, d) => {
    if (v === undefined || v === null || v === '') return d;
    const x = Number(v);
    return Number.isFinite(x) ? x : d;
  };
  const pct = n > 0 ? (maskN / n * 100) : 0;
  if (n >= EXEMPT_MIN_ROWS2 && maskN <= EXEMPT_MAX_MASK) return { ok: true, why: '' };
  if (n >= EXEMPT_MIN_ROWS && maskN === 0) return { ok: true, why: '' };
  return { ok: false,
           why: '样本还不够：最近 ' + num(st.flowStatDays, 7) + ' 天判定 ' + n + ' 次、拦截 ' + maskN
              + ' 次（' + pct.toFixed(1) + '%）—— 要「判定 ≥ ' + EXEMPT_MIN_ROWS + ' 次且 0 拦截」'
              + '或者「判定 ≥ ' + EXEMPT_MIN_ROWS2 + ' 次且拦截 ≤ ' + EXEMPT_MAX_MASK + ' 次」' };
}

/** 返回程序的身份基线，不存在时返回 null。 */
export function builtinOf(app) {
  const k = coarseKey(app);
  return BUILTINS.find(b => b.app === k) || null;
}

// ── 内容取证：标题判定把握不足时读取窗口内容再判定一次 ──
// 两条路径：优先 UIA，失败时使用截图与 OCR（见 grab-text.ps1）。
// OCR 路径较慢，不在拦截路径执行，仅在后台补充结论。
const GRAB_PS = path.join(import.meta.dirname, 'grab-text.ps1');
import { adv } from '../../shared/advanced.mjs';
const GRAB_TIMEOUT_MS = 20000;

/**
 * 调用 PowerShell 抓取窗口内容。
 *
 * @param keepImage 是否将截图保留在磁盘（供读图模型使用）；否则用后即删。
 * @returns {{ text, image, ok, via }}
 *   ok 为脚本回执是否读到内容；
 *   via 为 uia、ocr 或空串，表示抓取路径，用于界面显示与读屏计数。
 */
/**
 * 小程序开屏广告命中账（observers/desktop/grab-diag.jsonl，保留 30 天）。
 *
 * 仅在 ad 为 1 时写入一行，正常抓屏不写入。
 * 抓取文字记录在 AI 总账中，此账仅记录元信息（路径、耗时、字数与回执）。
 * 实现与保留期清理位于 ./grab-diag.mjs。
 */

/**
 * 调用抓屏脚本读取窗口内容。
 *
 * 提供 hwnd 时按句柄抓屏（见 grab-text.ps1 的 -Hwnd）：
 * 默认路径遍历顶层窗口清单，部分窗口不在清单中，按句柄可避免该问题。
 * 按句柄抓屏不执行身份校验，句柄回收后可能抓到其他窗口，调用方须复核。
 */
/**
 * 执行一次窗口内容抓取：优先使用常驻宿主，宿主不可用、超时或出错时
 * 回退到 legacyGrabText，两条路径返回结构一致。
 */
async function grabText(app, title, keepImage = false, hwnd = 0) {
  try {
    const r = await grabViaHost({ app, title, keepImage, hwnd });
    if (r) {
      const receipt = r.ok ? 'grab: ok via=' + (r.via || '?') + ' ad=' + (r.ad || 0)
                           : 'grab: fail ' + r.whyCode;
      logGrab(app, title, receipt, String(r.text || '').length, r.ok, r.via,
              { ad: r.ad, adContent: r.adContent, ms: r.ms, uiaMs: r.uiaMs,
                shotMs: r.shotMs, ocrMs: r.ocrMs });
      // 与原有路径口径一致：仅实际执行截图与 OCR 时计入本机读屏
      if (r.ok && r.via !== 'uia') recordOcr();
      return { text: r.text, image: r.image, ok: r.ok, via: r.via, ad: r.ad || 0,
               adContent: r.adContent || '',
               why: grabWhy(receipt),
               ms: r.ms, innerMs: r.innerMs, uiaMs: r.uiaMs, shotMs: r.shotMs, ocrMs: r.ocrMs };
    }
  } catch { /* 宿主异常时回退原有路径 */ }
  return legacyGrabText(app, title, keepImage, hwnd);
}

function legacyGrabText(app, title, keepImage = false, hwnd = 0) {
  return new Promise(resolve => {
    // 抓屏耗时计时：抽样流水原本仅有完成时刻，无法区分抓屏与模型耗时。
    const t0 = Date.now();
    const stamp = Date.now() + '-' + Math.random().toString(36).slice(2);
    const out = path.join(os.tmpdir(), 'focus-grab-' + stamp + '.txt');
    const img = keepImage ? path.join(os.tmpdir(), 'focus-grab-' + stamp + '.png') : '';
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', GRAB_PS,
      '-App', String(app || ''), '-Title', String(title || ''), '-Out', out];
    if (img) args.push('-ImageOut', img);
    if (hwnd) args.push('-Hwnd', String(hwnd));

    execFile('powershell', args, { timeout: GRAB_TIMEOUT_MS, windowsHide: true }, (_err, stdout) => {
      let text = '';
      try { text = fs.readFileSync(out, 'utf8'); } catch { /* 无输出文件表示未取到内容 */ }
      try { fs.unlinkSync(out); } catch { /* 删除失败时保留 */ }
      // 依据脚本回执判断是否读到内容，而非依据是否取得文字：
      // 有画面但无文字时视为已读取（交由读图模型处理）；未找到窗口或缺少 OCR 语言视为未读取。
      // 变量名不得使用 out，与上方文件路径变量同名会触发 TDZ。
      const receipt = String(stdout || '');
      const ok = /grab:\s*ok/i.test(receipt);
      const via = /via=uia/i.test(receipt) ? 'uia' : (ok ? 'ocr' : '');
      // 脚本自报的分段耗时：Node 侧计时包含 PowerShell 进程启停，
      // 此处为脚本内部耗时，两者之差即启停开销，用于区分抓屏各阶段耗时。
      const num = re => { const m = re.exec(receipt); return m ? Number(m[1]) : null; };
      const innerMs = num(/\bms=(\d+)/);
      const uiaMs = num(/\buia=(\d+)/);
      const shotMs = num(/\bshot=(\d+)/);
      const ocrMs = num(/\bocr=(\d+)/);
      // 广告标志：回执中的 ad 字段，来自 UIA 遍历的广告判据。
      const ad = num(/(?:^|\s)ad=(\d+)/) || 0;
      // 广告文案摘要（字段名 AdContent）：回执中的 adt 字段，中文经 base64 编码传输，避免乱码。
      let adContent = '';
      try {
        const m = /(?:^|\s)adt=([A-Za-z0-9+/=]+)/.exec(receipt);
        if (m && ad) adContent = Buffer.from(m[1], 'base64').toString('utf8');
      } catch { /* 解码失败时视为无摘要 */ }
      // 保存回执，供后续排查抓取范围；仅记录元信息，见 logGrab。
      logGrab(app, title, receipt, text.length, ok, via,
              { ad, adContent, ms: Date.now() - t0, uiaMs, shotMs, ocrMs });
      // 仅实际执行截图与 OCR 时计入本机读屏：UIA 路径读取控件树，不产生截图，
      // 计入会使本机读屏次数偏高。判据为 via 不等于 uia，回执格式异常时宁可多记一次。
      if (ok && via !== 'uia') recordOcr();
      // 抓取失败时脚本不生成图片，避免调用方使用不存在的路径
      const hasImg = !!img && fs.existsSync(img);
      // 同时返回 why：脚本可提供失败原因（无可见窗口、缺少 OCR 或执行异常），
      // 调用方无需使用笼统的失败描述。
      resolve({ text, image: hasImg ? img : '', ok, via, ad, adContent, why: grabWhy(receipt),
                ms: Date.now() - t0,
                // 脚本自报的分段耗时（不含 PowerShell 启停）；旧回执缺少这些字段时为 null
                innerMs, uiaMs, shotMs, ocrMs });
    });
  });
}

/**
 * 将抓屏脚本回执转换为可读说明（grab: fail 后的 code）。
 *
 * 使用代码转换而非回执中的中文：PowerShell 控制台输出按 UTF-8 读取会产生乱码，
 * 代码为 ASCII，跨编码稳定。无法识别的代码原样保留。
 */
const GRAB_WHY = {
  'no-window': '这个进程现在没有"系统说可见"的顶层窗口（窗口多半是被藏起来了，不是关掉了）',
  'no-ocr': 'UIA 没读到，系统里也没有可用的 OCR 语言',
  'no-capture': '截不到这个窗口的画面（PrintWindow 没拿到内容，UIA 也没读到够用的字）',
  'grab-error': '抓或读的时候出错了',
};
function grabWhy(receipt) {
  const m = String(receipt || '').match(/grab:\s*fail\s+([a-z0-9-]+)/i);
  if (!m) return '抓屏脚本没给原因（回执：' + clean(String(receipt || '')).slice(0, 60) + '）';
  const code = m[1].toLowerCase();
  // grab-error 后附异常类型与 HRESULT，原样保留供排查使用
  const base = code.startsWith('grab-error') ? 'grab-error' : code;
  const detail = code !== base ? '（' + code.slice(base.length + 1) + '）' : '';
  return GRAB_WHY[base] ? GRAB_WHY[base] + detail : ('抓屏脚本报的未知原因：' + code);
}
const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/**
 * 判断程序是否允许抓屏。
 *
 * 禁止截图名单中的程序（银行、支付与密码管理器等）不抓屏。
 * 名单仅控制抓屏，不影响拦截判断：名单中的程序仍按标题判定。
 * 如需禁止某程序抓屏，在设置页的 captureDeny 名单中配置。
 */
export function captureAllowed(app, s = null) {
  const st = s || readSettings();
  // 内容取证为基础能力，不设总开关，仅保留名单判断
  const a = normApp(app);
  return !parseNameList(st.captureDeny).includes(a);
}



/* ── 缓存结构 ────────────────────────────────────
 * 形状：{ v, fp, fine: {…}, cfp, coarse: {…} }
 *
 *   粗缓存 coarse：键为进程名（小写、去除扩展名），
 *       值为 { cat, c, r, at, by, pending?, n, lastUsed }，记录程序级类别，
 *       有效期为 ttlCoarseDays 天。由 judgeCoarse 调用模型得出；
 *       类别仅初次判定与用户申诉可修改，内容抽样只写入细缓存分数。
 *       判定为娱乐类前须经抓屏确认；判定为 system 时先记待确认，确认前按 work 处理。
 *       宿主进程不写粗缓存。
 *
 *   细缓存 fine：键为进程、类名与归一化标题，值为 { d, c, r, at, day, by, text? }，
 *       记录内容级分数，有效期为 ttlFineHours 小时，仅保存分数不保存类别。
 *
 * 两层分别维护指纹：fp 对应提示词核心段，cfp 对应类别段。
 * 顶层 v 为结构版本，键或字段变化时递增，旧文件整份作废；
 * 粗缓存不从旧缓存回填。
 */
const CACHE_VERSION = 2;
const COARSE_MAX = 500;          // 粗缓存条数上限，仅作兜底

// ── 存储保留期 ──────────────────────────────────
//   · fine.text：2 天后清空；
//   · fine 与 coarse 自动结论：90 天；
//   · 用户申诉（by 为 user）、内置规则（by 为 builtin）与手动永久（pin）：永久保留。
export const WINDOW_CACHE_KEEP_DAYS = 90;
const WINDOW_CACHE_TEXT_DAYS = 2;

const manualEntry = v => !!(v && (v.pin || v.by === 'user' || v.by === 'builtin'
  || v.writtenBy === 'user' || v.writtenBy === 'builtin'));

/** 按存储保留期清理缓存条目，使用内部字段 at 与 by。 */
function pruneStorage(o, now = Date.now()) {
  const keepCut = now - WINDOW_CACHE_KEEP_DAYS * 86400000;
  const textCut = now - WINDOW_CACHE_TEXT_DAYS * 86400000;
  for (const [k, v] of Object.entries(o.fine || {})) {
    if (!v || typeof v !== 'object') { delete o.fine[k]; continue; }
    const at = Number(v.at ?? v.writtenAt) || 0;
    if (!manualEntry(v) && at && at < keepCut) { delete o.fine[k]; continue; }
    if (v.text && at && at < textCut) delete v.text;
  }
  for (const [k, v] of Object.entries(o.coarse || {})) {
    if (!v || typeof v !== 'object') { delete o.coarse[k]; continue; }
    const at = Number(v.at ?? v.writtenAt) || 0;
    if (!manualEntry(v) && at && at < keepCut) delete o.coarse[k];
  }
}

/** 启动或定期执行一次清理，仅处理存储，不影响当前有效结论。 */
export function pruneWindowCache(now = Date.now()) {
  try {
    const o = readCache();
    pruneStorage(o, now);
    return writeCache(o);
  } catch { return false; }
}

function dayKey(t = Date.now()) {
  const d = new Date(t);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
/** 将毫秒时间转换为 YYYY-MM-DD HH:mm:ss 格式，用于生成缓存条目的 t 字段。 */
function fmtTs(ms) {
  const d = new Date(Number(ms) || 0);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function readCache() {
  // 指纹每次现算：提示词可在面板修改，使用加载时常量会导致修改不生效。
  const fp = WINDOW_RULES_FP(), cfp = COARSE_FP();
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (o && o.v === CACHE_VERSION && o.fine && typeof o.fine === 'object') {
      const allCoarse = (o.coarse && typeof o.coarse === 'object') ? o.coarse : {};
      // ── 字段归一化 ────────────────────────────────
      // 文件中使用 writtenAt 与 writtenBy，模块内部仍读取 at 与 by，
      // 此处补齐别名使两套名称同时可用；写入时仅写新名称（见 writeCache）。
      const norm = obj => {
        for (const v of Object.values(obj || {})) {
          if (!v || typeof v !== 'object') continue;
          // 内存别名：模块内部读取 at 与 by，文件仅写新名称
          v.at = v.writtenAt;
          v.by = v.writtenBy;
        }
      };
      norm(o.fine); norm(allCoarse);
      return {
        v: CACHE_VERSION,
        fp,
        // 修改提示词不作废旧缓存：新提示词仅作用于之后判定的条目，
        // fp 仍写入文件用于追溯判定版本。
        fine: o.fine,
        cfp,
        // 类别段修改同样不作废旧缓存：旧程序保留原类别，新提示词仅作用于未判定的程序，
        // cfp 写入文件仅用于追溯。
        coarse: allCoarse,
      };
    }
  } catch { /* 文件不存在、损坏或结构版本不符时视为无缓存 */ }
  return { v: CACHE_VERSION, fp, fine: {}, cfp, coarse: {} };
}

// 旧字段名写入的诊断按缓存键去重，只输出一次。
const warnedLegacyAt = new Set();

function writeCache(o) {
  try {
    const keys = Object.keys(o.fine);
    if (keys.length > CACHE_MAX) {
      keys.sort((a, b) => (Number(o.fine[a].at ?? o.fine[a].writtenAt) || 0)
                        - (Number(o.fine[b].at ?? o.fine[b].writtenAt) || 0));   // 旧条目在前
      for (const k of keys.slice(0, keys.length - CACHE_MAX)) delete o.fine[k];
    }
    // 存储保留期：细缓存有效期由 TTL 判断，此处仅按保留期删除过期条目并清理旧屏幕文本。
    pruneStorage(o);
    const ck = Object.keys(o.coarse);
    if (ck.length > COARSE_MAX) {
      ck.sort((a, b) => (Number(o.coarse[a].at ?? o.coarse[a].writtenAt) || 0)
                      - (Number(o.coarse[b].at ?? o.coarse[b].writtenAt) || 0));
      for (const k of ck.slice(0, ck.length - COARSE_MAX)) delete o.coarse[k];
    }
    // ── 仅写入新名称 ────────────────────────────────
    // 文件字段为 writtenAt 与 writtenBy，读取时由 readCache 补回 at / by 别名。
    // 约束：写入端仍使用旧名 at / by 时必须在此兼容。直接丢弃旧名会使 writtenAt 为 0，
    // 读取端将其判为已过期，窗口结论全部失效。兼容生效时输出一次诊断，提示未迁移的写入端。
    const toNew = (v, k) => {
      if (!v || typeof v !== 'object') return;
      const legacyAt = Number(v.writtenAt ?? v.at) || 0;
      if (!v.writtenAt && legacyAt && !warnedLegacyAt.has(k)) {
        warnedLegacyAt.add(k);
        console.error('  [window] 有写入端仍在使用旧字段名 at（已按旧名写入，请改为 writtenAt）：'
          + String(k).replace(/\u0000/g, ' · '));
      }
      if (!v.writtenAt) v.writtenAt = legacyAt;
      v.writtenBy = String(v.writtenBy ?? v.by ?? '');
      v.t = fmtTs(v.writtenAt);
      delete v.at;
      delete v.by;
    };
    for (const [k, v] of Object.entries(o.fine)) toNew(v, k);
    for (const [k, v] of Object.entries(o.coarse)) toNew(v, k);
    fs.writeFileSync(FILE, JSON.stringify(o), 'utf8');
    return true;
  } catch (e) {
    // 写入失败需记录：否则会表现为同一条反复调用模型
    console.error('  [window] 缓存写不进去：' + ((e && e.message) || e));
    return false;
  }
}

/* ── 粗缓存：程序级类别 ─────────────────────────────── */

/**
 * 粗缓存键为进程名（小写、去除扩展名），不包含类名与标题。
 * 微信系列存在多个类名，纳入键会拆分记录；桌面端使用同一函数计算键。
 */
export function coarseKey(app) {
  return normApp(app);
}

// 宿主进程：一个进程名下对应多个程序，粗缓存不适用。
// 当前名单为空，由 AI 判定类别；机制保留，新增条目判据为
// 一个进程名下包含多个不相关程序。判据不明确时不添加。
const HOST_PROCS = new Set();
export function isHostProc(app) { return HOST_PROCS.has(coarseKey(app)); }

/**
 * 返回粗缓存有效期（毫秒）。
 * ttlCoarseDays 为 0 时表示永久有效，不能使用 Number(x) 或默认值，`0 || 30` 会得到 30。
 */
function coarseTtlMs(s) {
  const d = Number(s.ttlCoarseDays);
  if (d === 0) return Infinity;
  return Math.max(1, d || 90) * 86400000;
}
function fineTtlMs(s) { return Math.max(1, Number(s.ttlFineHours) || 24) * 3600000; }

function isExpiredCoarse(v, s) {
  // 判定为娱乐但未经抓屏确认的条目仅保留一天（见 judgeCoarse），次日重新判定。
  if (v.unconfirmed && Date.now() - (v.at || 0) > 86400000) return true;
  // 判定为 system 但待确认的条目同样仅保留一天，未确认时每天重新判定。
  if (v.pending && Date.now() - (v.at || 0) > 86400000) return true;
  return Date.now() - (v.at || 0) > coarseTtlMs(s);
}

/**
 * 判断细条目是否过期，判据为自然时间（默认 24 小时），不按午夜清空。
 */
function isExpiredFine(v, s) {
  // 条目自带的有限期优先于其他判据：及时判定窗口的分数有效期为 5 分钟，
  // 由 askAbout 写入 ttlMs（见 identify.mjs 的 isTimelyWindow），其优先级高于 pin。
  if (v.ttlMs > 0) return Date.now() - (v.at || 0) > v.ttlMs;
  if (v.pin) return false;            // 固定条目不随时间过期
  return Date.now() - (v.at || 0) > fineTtlMs(s);
}

/**
 * 返回程序的当前类别，为粗层唯一对外接口。
 * 微信身份基线优先于粗缓存，用户申诉写入的条目（by 为 user）除外。
 * @returns { cat, c, r, at, by, pending?, n?, lastUsed? }，无结果时返回 null
 */
function coarseOf(cache, app, s) {
  const k = coarseKey(app);
  if (!k || isHostProc(k)) return null;
  const v = cache.coarse[k];
  const b = builtinOf(k);
  if (b && !(v && v.by === 'user')) {
    return { cat: b.cat, conf: b.conf, r: b.r, at: 0, by: 'builtin', builtin: b.id };
  }
  if (!v || isExpiredCoarse(v, s)) return null;
  return v;
}

/**
 * 生成窗口缓存键：进程名转小写并去除扩展名，类名保持原样，标题使用
 * shared/title-key.mjs 的 keyTitle（与 Day 的窗口名缓存共用）。
 *
 * 与 identify.mjs 的 normalizeTitle 用途不同：后者用于用户可见的 targetKey，
 * 本函数仅用于缓存键，不可合并。修改本函数即更换键，旧键条目由 readCache 迁移。
 */
export function windowKey(app, cls, title, inst = '') {
  const a = normApp(app);
  const c = String(cls || '').trim();
  const base = a + '\u0000' + c + '\u0000' + keyTitle(title);
  // 及时判定窗口（微信内置浏览器，各文章窗口标题恒为「微信」）附加窗口实例段：
  // 同一键下的不同文章窗口（不同句柄 / 窗口自留指针）必须各自独立缓存、抽样与申诉。
  return inst ? base + '\u0000' + String(inst) : base;
}

/** 窗口实例标识：进程号 + 窗口自留指针（GWLP_USERDATA）；句柄失效时退回句柄串。 */
export function windowInstance(hwnd) {
  if (!hwnd) return '';
  const w = windowId(hwnd);
  if (w) return 'i' + w.pid + ':' + w.ud;
  return 'h' + hwnd;
}

/** 取记录的窗口键：及时判定窗口附带实例段，其余窗口与 windowKey 完全一致。 */
export function windowKeyOf(rec) {
  if (!rec) return '';
  const inst = isTimelyWindow(rec) ? windowInstance(rec.hwnd) : '';
  return windowKey(rec.app, rec.cls, rec.title, inst);
}

/**
 * 仅查询缓存并返回 { [窗口键]: 结论 }。
 *
 * 默认合并两层：
 *   · d 与 c（分数）来自细缓存，缺失时为 undefined；
 *   · cat、pending、catAt 与 catBy（类别）来自粗缓存；
 *   · 两层均无结果时该键不出现在返回值中。
 * opts.mergeCat 为 false（发送至桌面端）时仅返回细层，类别由 /api/window-lookup 单独发送；
 * 内部调用方保持默认值。
 * 宿主进程没有粗层，仅有细层。
 */
export function lookupWindows(items = [], opts = {}) {
  const mergeCat = opts.mergeCat !== false;
  const cache = readCache();
  const s = readSettings();               // 整批共用一次设置读取
  const out = {};
  const coCache = {};                     // 同一批内同一进程仅计算一次粗层
  for (const it of items) {
    if (neverJudge(it.app, it.cls)) continue;   // 浏览器与微信主窗口，见 neverJudge
    const k = windowKeyOf(it);
    const raw = cache.fine[k];
    const fine = (raw && !isExpiredFine(raw, s)) ? raw : null;
    let co = null;
    if (mergeCat) {
      const ck = coarseKey(it.app);
      if (!(ck in coCache)) coCache[ck] = coarseOf(cache, it.app, s);
      co = coCache[ck];
    }
    // mergeCat 为 false 时仅使用细层，类别由调用方从 coarse 按进程名读取
    if (!fine && !co) continue;
    const row = {
      // 分数来自细层，缺失时为 undefined，不使用 0 代替
      d: fine ? fine.d : undefined,
      c: fine ? fine.c : undefined,
      r: (fine && fine.r) || (co && co.r) || '',
      by: fine ? (fine.by || '') : 'coarse',
      // 依据：申诉采纳条目为 user 与 user-appeal，其余为空串
      basis: fine ? (fine.basis || '') : (co ? (co.basis || '') : ''),
      basisWhy: fine ? (fine.basisWhy || '') : (co ? (co.basisWhy || '') : ''),
      at: fine ? (fine.at || 0) : (co ? (co.at || 0) : 0),
      text: fine ? (fine.text || '') : '',
      pin: !!(fine && fine.pin),
    };
    if (mergeCat) {
      // 类别来自粗层；以下四个字段为读时副本，仅提供给内部调用方
      row.cat = co ? co.cat : '';
      row.pending = !!(co && co.pending);
      row.catAt = co ? (co.at || 0) : 0;
      row.catBy = co ? (co.by || '') : '';
    }
    out[k] = row;
  }
  return out;
}

/** 返回缓存条目数量与最近判定时刻，供界面显示。 */
export function cacheInfo() {
  const cache = readCache();
  const at = Object.values(cache.fine).map(v => v.at || 0);
  return {
    count: Object.keys(cache.fine).length,
    coarseCount: Object.keys(cache.coarse).length,
    newestAt: at.length ? Math.max(...at) : 0,
  };
}

/** 返回最近判定的若干条，新的在前，供运行面板显示。 */
export function recent(n = 20) {
  const cache = readCache();
  const s = readSettings();
  return Object.entries(cache.fine)
    .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
    .slice(0, n)
    .map(([k, v]) => {
      const [app, cls, title] = k.split('\u0000');
      const co = coarseOf(cache, app, s);
      // 同时返回 by 与 text，供界面显示来源与内容预览；
      // ttlMs 用于及时判定窗口的勾选框置灰，该类有效期固定为 5 分钟。
      return { app, cls, title, d: v.d, c: v.c, r: v.r, at: v.at, ttlMs: Number(v.ttlMs) || 0,
               by: v.by || 'title', text: v.text || '', cat: co ? co.cat : '' };
    });
}

/**
 * 导出两张表，桌面端启动时拉取一次，之后每 30 秒刷新。
 *
 * 该表为实时结论来源：已判定窗口出现时即可查到结论，无需再次上报判定。
 *
 * @returns {{ fine: {...}, coarse: {...} }}
 *   · fine 按窗口键（进程、类名与标题）索引，包含粗层类别；
 *   · coarse 按进程名索引，用于娱乐类的粗层直接拦截，避免标题变化时的放行空窗。
 * @param minConf 细层仅导出把握不低于该值的条目（0 表示全部）
 */
/**
 * 导出粗缓存（按进程名索引）：桌面端用于娱乐类的粗层直接拦截，
 * 使遮罩在窗口出现时即可显示；包含微信身份基线（规则现算，不存于缓存文件）。
 */
export function coarseDump() {
  const cache = readCache();
  const s = readSettings();
  const coarse = {};
  for (const b of BUILTINS) {
    coarse[b.app] = { cat: b.cat, conf: b.conf, r: b.r, at: 0, by: 'builtin',
                      basis: '', basisWhy: '' };
  }
  for (const [a, v] of Object.entries(cache.coarse)) {
    if (isExpiredCoarse(v, s)) continue;
    coarse[a] = { cat: v.cat, conf: v.conf || 0, r: v.r || '', at: v.at || 0,
                  by: v.by || 'coarse',
                  basis: v.basis || '', basisWhy: v.basisWhy || '',
                  pending: !!v.pending, unconfirmed: !!v.unconfirmed,
                  what: v.what || '', slack: v.slack || '' };
  }
  return coarse;
}

export function tableDump(minConf = 0) {
  const cache = readCache();
  const s = readSettings();
  const fine = {};

  for (const [k, v] of Object.entries(cache.fine)) {
    if (isExpiredFine(v, s)) continue;
    if ((v.c || 0) < minConf) continue;
    // 仅导出窗口自身字段（分数、来源、理由与结论时刻）；类别由 coarse 单独导出。
    fine[k] = {
      d: v.d, c: v.c, by: v.by || '', r: v.r || '', at: v.at || 0,
      basis: v.basis || '', basisWhy: v.basisWhy || '',
    };
  }
  return { fine, coarse: coarseDump() };
}

/**
 * 删除一条细缓存结论，粗缓存不变。
 *
 * 删除后桌面端下一轮无法查到分数，按放行处理；类别仍保留在粗缓存中。
 * 该操作不构成永久放行：内容抽样会重新判定该窗口。
 *
 * @param key windowKey 生成的键
 * @returns 是否实际删除
 */
export function clearVerdict(key, force = false) {
  const cache = readCache();
  const v = cache.fine[key];
  if (!v) return false;
  // 固定条目（pin）不因冷静期清除，删除须经界面操作（删除按钮或申诉改判），并传入 force。
  if (v.pin && !force) return false;
  // 娱乐类结论不因冷静期清除：该类别属于程序属性，清除会使遮罩自动撤除。
  // 娱乐类保存于粗缓存，按进程名查询，不读取细条目的 cat。
  const [app] = String(key).split('\u0000');
  const co = coarseOf(cache, app, readSettings());
  if (co && co.cat === 'entertainment' && !force) return false;
  delete cache.fine[key];
  writeCache(cache);
  return true;
}

/**
 * 列出全部细缓存，供「缓存管理」页使用。
 * 与 tableDump 不同：此处返回原始字段，包括 at、day、pin、by、r 与内容预览；
 * 类别从粗缓存取得，细条目不保存类别。
 */
export function listCache(textMax = 200) {
  const cache = readCache();
  const s = readSettings();
  const out = [];
  for (const [k, v] of Object.entries(cache.fine)) {
    const [app, cls, title] = k.split('\u0000');
    const co = coarseOf(cache, app, s);
    out.push({
      key: k, app, cls, title,
      cat: co ? co.cat : '', d: (v.d == null ? null : v.d), c: (v.c == null ? null : v.c),
      r: v.r || '', at: v.at || 0, day: v.day || '', by: v.by || '',
      pin: !!v.pin, text: String(v.text || '').slice(0, textMax),
      // 同时导出 ttlMs：及时判定窗口的分数有效期为 5 分钟，
      // 缺少该字段会使界面按默认有效期显示。
      ttlMs: v.ttlMs || 0,
      // 标注永不判定的窗口类型（微信主窗口及其基础功能浮层），在「系统干预」列显示。
      never: isWxMainWindow({ app, cls })
        ? '微信主窗口：永不判定、不抓屏（内容不出本地）'
        : (isWxToolWindow({ app, cls })
            ? '微信主窗口的基础功能浮层：永不判定、不抓屏（内容不出本地）'
            : undefined),
    });
  }
  return out;
}

/** 逐条列出粗缓存，供「缓存管理」页显示；微信身份基线标记为 builtin。 */
export function listCoarse() {
  const cache = readCache();
  const s = readSettings();
  const out = [];
  const push = (app, v, extra = {}) => {
    const b = builtinOf(app);
    out.push({
      app, cat: v.cat || '', conf: (v.conf == null ? null : v.conf), r: v.r || '',
      // 同时导出 what（模型对该软件的描述），作为待确认条目的判定依据。
      what: v.what || '', slack: v.slack || '',
      at: v.at || 0, by: v.by || '',
      // 依据：申诉采纳写入的条目为 user 与 user-appeal
      basis: v.basis || '', basisWhy: v.basisWhy || '',
      pending: !!v.pending,
      n: v.n || 0, lastUsed: v.lastUsed || 0,
      builtin: b ? b.id : undefined,
      host: isHostProc(app) ? '宿主进程：一个进程名下装着多个程序，不写粗缓存' : undefined,
      ...extra,
    });
  };
  for (const [app, v] of Object.entries(cache.coarse)) {
    // 存在身份基线的程序显示实际生效的规则结果，不显示缓存中的旧类别。
    const b = builtinOf(app);
    push(app, b ? coarseOf(cache, app, s) : v);
  }
  // 列出缓存文件中不存在的身份基线程序
  for (const b of BUILTINS) {
    if (!(b.app in cache.coarse)) push(b.app, coarseOf(cache, b.app, s));
  }
  return out;
}

/**
 * 为若干细缓存结论设置或取消永久有效（pin）。
 *
 * 永久有效表示结论不过期且不因冷静期清除（见 isExpiredFine 与 clearVerdict）。
 * 以下情况无法设置，须返回原因：
 *   · 细条目已不在缓存中（过期或已被清理）；
 *   · 条目属于及时判定窗口，其有效期固定为 5 分钟，优先级高于永久有效。
 *
 * @returns {{ n:number, skipped:{key:string, why:string}[] }} n 为实际修改条数
 */
export function pinCache(keys = [], pin = true) {
  const cache = readCache();
  let n = 0;
  const skipped = [];
  for (const k of keys) {
    const v = cache.fine[k];
    if (!v) { skipped.push({ key: k, why: '这条结论已经不在缓存里了（过期了、或者被冷静期清掉）' }); continue; }
    if (pin && v.ttlMs > 0) {
      skipped.push({ key: k, why: '这是「及时判定窗口」——那类结论的有效期写死 5 分钟，'
        + '永久有效在它上面不生效（那条键的内容随时会换）' });
      continue;
    }
    if (pin) { v.pin = true; v.pinAt = Date.now(); }
    else { delete v.pin; delete v.pinAt; }
    n++;
  }
  if (n) writeCache(cache);
  return { n, skipped };
}

/** 删除若干细缓存结论（界面已有确认框），返回删除条数。 */
export function deleteCache(keys = []) {
  const cache = readCache();
  let n = 0;
  for (const k of keys) {
    if (!cache.fine[k]) continue;
    delete cache.fine[k];
    n++;
  }
  if (n) writeCache(cache);
  return n;
}

/**
 * 确认 AI 判定为 system 的类别。
 *
 * 该确认是 system 类别的唯一生效方式：确认后移除 pending 标记，有效期恢复为常规值，
 * 并将 by 记为 user。
 * @returns 修改条数（0 表示条目不存在或非待确认状态）
 */
export function confirmCoarse(app) {
  const cache = readCache();
  const k = coarseKey(app);
  const v = cache.coarse[k];
  if (!v || !v.pending) return 0;
  delete v.pending;
  v.by = 'user';
  v.at = Date.now();          // 有效期自确认时刻重新计算
  v.r = (v.r || '') + '（你确认过：按系统软件处理，不再问 AI）';
  writeCache(cache);
  return 1;
}

/**
 * 拒绝 AI 判定为 system 的类别，按中性处理：
 *   · 与未经抓屏确认的娱乐类使用同一兜底；
 *   · 窗口内容照常判定，分心分达到门槛时仍拦截；
 *   · 指定为娱乐或办公学习通过申诉完成。
 * by 记为 user。
 * @returns 修改条数（0 表示条目不存在或非待确认状态）
 */
export function rejectCoarse(app) {
  const cache = readCache();
  const k = coarseKey(app);
  const v = cache.coarse[k];
  if (!v || !v.pending) return 0;
  delete v.pending;
  v.cat = 'neutral';
  v.by = 'user';
  v.at = Date.now();          // 有效期自拒绝时刻重新计算
  v.r = '你说它不是系统软件 —— 按中性处理（窗口内容照常判，分心分够了照样拦）';
  writeCache(cache);
  return 1;
}

/** 按进程名删除若干粗缓存条目（界面已有确认框），返回删除条数。 */
export function deleteCoarse(apps = []) {
  const cache = readCache();
  let n = 0;
  for (const a of apps) {
    const k = coarseKey(a);
    if (!k || !cache.coarse[k]) continue;
    delete cache.coarse[k];
    n++;
  }
  if (n) writeCache(cache);
  return n;
}

/* ── 提示词 ─────────────────────────────────────── */

/**
 * 窗口内容判定的提示词，用于判断窗口当前内容是否分心。
 *
 * 该提示词为唯一的窗口级判定，同时处理有 OCR 文字与仅有标题两种情况，
 * 由信息可信度优先级决定把握。
 * 其文本即 WINDOW_RULES_FP 的内容，仅作追溯，修改不使旧缓存失效。
 * 末尾要求逐条作答，为解析器要求（normalize 按 i 取值）。
 */
/**
 * 各提示词的默认原文，为默认值的唯一来源（覆盖层已移除，面板只读）。
 *
 * {{名字}} 为占位符，运行时填充（见 shared/prompts.mjs 的 fillPlaceholders）。
 * 值为空时，仅含占位符的整行被删除。
 * 该文本同时是 WINDOW_RULES_FP 与 COARSE_FP 的内容，仅写入缓存文件作追溯，
 * 不参与命中；整份作废需修改 CACHE_VERSION。
 */
export const DEFAULT_PROMPTS = {
  fine: `## 任务
判断这些窗口是否会让用户偏离目标，只输出一个 JSON 对象。不要 Markdown 代码块，不要任何解释文字。

##用户背景：
-用户近期目标：
{{focusGoal}}
-用户希望自己的专注状态：
{{userContext}}


## 输入
 i.　进程名（process）、窗口类名（class）、窗口标题（title）、
屏幕 OCR 文字（ocr，可能为空，可能存在识别错误）

##输出
{"items":[{"i":0,"distraction_score":0.2,"confidence":0.8,"reason":"一句话理由"}]}
每个窗口都要返回，i 用输入编号，一条不能少。

## 输出字段
1. distraction_score
- 0.75 ~ 1.00：明确是娱乐/无目的消遣与信息流刷取
- 0.60 ~ 0.74：主要目的是娱乐，可能混杂看似正式的信息，但与学习工作关系不强
- 0.31 ~ 0.59：不确定/娱乐和工作均有很大可能
- 0.00 ~ 0.30：明确是工作/学习/教程/工具/精准搜索参考

2. confidence
0~0.59：信息不足，此结论不确定
0.6~0.79：此结论通常成立
0.8~1：这个结论很少会被推翻

3. reason：中文，不超过 30 个字符，须较准确地体现用户当前消费的具体内容，不要照抄窗口标题
正确示范：
"阅读美国政府时政新闻"
"阅读减肥/穿搭休闲资讯"
"操作原神游戏内界面"
错误示范：
"新闻阅读"
"娱乐内容消费"

##给分原则
命中用户「不看」清单时distraction_score ≥ 0.8；命中「要看」时≤0.35；两边都不命中，按内容本质判定。这条优先于所有其他规则
用户专注时需要消费的内容通常指向性与知识性明确，标题和语言正式/包含明显的学术/技术知识/工具类倾向；要判断用户目的，而不是单凭借页面上有的个别词汇去套用分心常见场景


##证据优先级
OCR 有效内容 > 窗口标题 > 进程名/类名（不要单凭“软件是否容易让人摸鱼”判定，要看“窗口实际展示的内容”）

##特殊规则
跟人聊天、回复消息，不算娱乐 默认 distraction 取 0.2~0.3。
##进程类别和搜索词都不能单独决定用户行为，要结合二者。比如在微信搜索双十一可能是分心，但在素材库搜索双十一就是在做设计

## 兜底规则
当有效信息严重不足以判定时，可适当参考进程性质调整distraction_score ，confidence 要低于 0.6，并在 reason 中说明信息不足。
confidence 与分数联动,把握低于 0.6 时，不要把分数给到两端（≥0.8 或 ≤0.15）。
OCR 为空、标题也看不出内容时，distraction_score给   0.31–0.59 且 confidence < 0.6`,

  coarse: `类别判定：判断电脑上的程序属于什么风险类别。不判软件技术属性，只判：
【默认打开时，是否大概率需要进一步检查用户在做什么】

输入：i + 进程名 + 窗口类名。看不到标题与页面内容。

## 分类（四选一）
| category | 定义 | 含 | 例 |
|---|---|---|---|
| entertainment | 主要用途是娱乐/游戏/消磨时间，绝大多数用户打开即为娱乐 | 游戏客户端/启动器/平台/加速器、直播、短视频、影音娱乐 | Steam、网易游戏平台、原神加速器、腾讯视频 |
| work | 绝大多数用户打开是完成生产/学习/开发任务 | 编程工具、终端、Office、设计生产工具、专业软件 | VS Code、Word、Excel、Terminal |
| neutral | 仅凭程序名几乎无法判断当前行为，须结合标题/内容 | 即时通讯、浏览器、通用编辑器、通用/网络/社交工具 | 微信、QQ、Chrome、记事本 |
| system | 系统运行所需，用户通常不主动用它完成任务 | explorer.exe、Windows 设置、输入法、任务栏、窗口管理、后台驱动/更新 | — |

⚠ neutral 不代表娱乐和办公各占一半，而是代表：「仅凭程序名几乎无法判断当前行为」。
⚠ 不要因为程序存在少量工作用途就降为 neutral。

## 原则
1. 看"大多数人的主要使用场景"，不看理论用途。
   错："YY能开会所以不是娱乐"；对："YY主要是游戏语音社交→entertainment"。
   错："加速器本质是网络工具"；对："加速器主要服务游戏→entertainment"。
2. 选 neutral 当且仅当：用途高度依赖当前场景，或仅凭进程名无法推断行为。
3. 不轻易选 system（最高信任类别）。
4. cat_confidence：分类确定程度（0,1）。
5. slack 只描述默认场景的摸鱼倾向，不改变 category。

## 输出
{"items":[{"i":0,"what":"≤12字","slack":"默认场景是否易摸鱼，一句话","category":"entertainment/work/neutral/system","cat_confidence":0.9,"reason":"归类依据，≤25字"}]}
i 用输入编号，每条都答，一条都不能少。仅输出合法 JSON，禁止 Markdown 或附加字符。`,

  appealWin: `有人对你之前做过的一个判断提出申诉，你要裁决：**该不该改**。

{{old}}
{{want}}
他给的理由：{{note}}

他**可能**还会给你一张截图（选填，没给就只看文字）。
⚠ 你要**看证据说话**，不许因为"他坚持"就改：
  · 截图和他说得上、而且确实不支持原来的判断 → accept: true，并给出新的分数；
  · 截图说明不了问题、和他说的对不上、他只是在辩解 → accept: false；
  · 截图看不清内容（模糊、空白、拍的是别的东西）→ 也是 accept: false；
  · 没给截图时：他的理由本身站得住、和这个窗口的身份对得上 → 可以 accept；
    只是空口说一句"这是正事"、看不出依据 → accept: false。

⚠ 窗口类别（娱乐 / 办公学习 / 中性）**不归你判** —— 那是申诉人自己选的，采纳就照他选的记。
  你只判分心分和把握：
  0.9 = 明显在消遣（游戏、短视频、信息流、无目的乱逛）；
  0.1 = 明显在办正事（写代码、写文档、看资料、做表格）；
  跟人聊天、回消息不算消遣，给 0.3~0.5。
  把握 confidence：看不清、认不出这个程序就给 0.4 以下。
{{noContentNote}}

用户给自己定的目标是：{{focusGoal}}

只输出一个 JSON 对象，不要任何其它文字：
{"accept":false,"distraction":0.9,"confidence":0.8,"reason":"一句话说明为什么，中文，不超过30字"}
distraction / confidence 是你**最终**的分数（accept 为 false 时按你原来的判断给）。`,
};

function systemPrompt(s) {
  return renderPrompt('fine', DEFAULT_PROMPTS.fine, {
    focusGoal: s.focusGoal || DEFAULT_FOCUS_GOAL,
    // 连小标题一并传入，空值时整行删除；用户未填写时使用默认内容，避免整段被删除
    userContext: s.userContext || DEFAULT_USER_CONTEXT,
  });
}

/**
 * 申诉提示词。
 *
 * AI 在申诉中为裁决者，须依据截图判断，驳回时说明原因并保持原结论不变。
 */
/** 三个类别的中文名（entertainment 为娱乐，work 为办公学习，neutral 为中性）。 */
const CAT_ZH = { entertainment: '娱乐', work: '办公学习', neutral: '中性' };

function appealPrompt(s, { old, want, wantCat, note }) {
  return renderPrompt('appealWin', DEFAULT_PROMPTS.appealWin, {
    // 从粗缓存表发起的申诉没有内容分数（old.d 为 null），
    // 此时仅说明判定类别，并注明分数不会写入缓存。
    old: old.d == null
      ? '你当时给这个**程序**定的类别是「' + (CAT_ZH[old.cat] || '没定')
        + '」，理由：' + (old.r || '（没写）')
      : '你当时的判断：分心分 ' + old.d + '，把握 ' + old.c
        + '，窗口类别「' + (CAT_ZH[old.cat] || '没定') + '」，理由：' + (old.r || '（没写）'),
    want: wantCat === 'keep'
      ? '他的申诉：**不改程序类别**（保持「' + (CAT_ZH[old.cat] || '没定') + '」），'
        + '只把这一条窗口的内容改判成「' + want + '」'
      : '他的申诉：窗口类别该算「' + CAT_ZH[wantCat] + '」'
        + (old.d == null ? '（针对的是**这个程序**，不是某一次的内容）' : '，内容是「' + want + '」'),
    note: note || '（没写）',
    noContentNote: old.d == null
      ? '⚠ 这一趟**没有内容**（申诉针对的是程序级的类别），那两个分数在这里没有意义 —— '
        + '照样按下面的格式给，但它们**不会**被写进缓存，只有"采纳 / 驳回"和理由作数。'
      : '',
    focusGoal: s.focusGoal || '产出logo设计稿，专注工作与学习，处理必要事务，获取有价值的信息',
  });
}

function buildUserMessage(items) {
  const lines = ['下面有 ' + items.length + ' 个窗口，逐个判断：', ''];
  items.forEach((it, i) => {
    lines.push('  ' + i + '.　进程=' + (it.app || '（没有）')
      + '　类名=' + (it.cls || '（没有）')
      + '　标题=' + (it.title ? JSON.stringify(String(it.title).slice(0, 120)) : '（没有）'));
    // 取证内容仅来自深挖与抽样路径，缩进显示以区别于字段
    if (it.content) {
      lines.push('     屏幕上的文字（OCR，可能有错字）：');
      for (const s of modelContentLines(it.content)) lines.push('       ' + s);
    }
  });
  return lines.join('\n');
}

// 提示词指纹，用于追溯缓存条目的判定版本。
// 仅写入缓存文件作追溯，不参与命中；整份作废需修改 CACHE_VERSION。
// 指纹为函数而非常量，因提示词可在面板修改；
// 使用空设置计算，未修改提示词时结果不变；通过 promptMemo 按提示词版本缓存。
export function WINDOW_RULES_FP() {
  return promptMemo('fine', () => shortHash(systemPrompt({})));
}

const clamp01 = v => Math.max(0, Math.min(1, Number(v) || 0));

/**
 * 申诉中用户可选择的三个类别，不包含 system：该类仅能由 AI 判定后经用户确认。
 * 判定路径使用 COARSE_CATS。
 */
const CATS = new Set(['entertainment', 'work', 'neutral']);

/** 粗层的四个类别，包含 system。 */
const COARSE_CATS = new Set(['entertainment', 'work', 'neutral', 'system']);

/**
 * 粗缓存提示词：判断程序的性质，而非窗口当前活动。
 *
 * 输入仅包含进程名与类名，不包含标题，避免以内容级别的标题判断程序。
 * 判定分两步：先判断该软件是什么（what），再判断是否存在被用于消遣的可能（slack），
 * 最后给出类别。
 *
 * 提示词要点：
 *   · neutral 定义为仅凭程序名难以判断当前行为；
 *   · 明确不因少量工作用途降级、不轻易选择 neutral 或 system；
 *   · 类别把握字段名为 cat_confidence，与内容判定的 confidence 区分；
 *   · 不传入 focusGoal，类别判断与用户目标无关。
 *
 * 正文保持原文，仅调整排版与末尾的逐条作答要求。
 */
function coarsePrompt() {
  return renderPrompt('coarse', DEFAULT_PROMPTS.coarse);
}

// 粗层指纹：类别段变化对应粗缓存，细层不受影响
export function COARSE_FP() {
  return promptMemo('coarse', () => shortHash(coarsePrompt()));
}

function normalize(parsed, count) {
  const list = Array.isArray(parsed) ? parsed
             : Array.isArray(parsed && parsed.items) ? parsed.items
             : null;
  if (!list) return null;
  const byIdx = new Map();
  list.forEach((raw, n) => {
    if (!raw) return;
    const i = Number.isFinite(Number(raw.i)) ? Number(raw.i) : n;
    byIdx.set(i, raw);
  });
  const out = [];
  for (let i = 0; i < count; i++) {
    const raw = byIdx.get(i);
    if (!raw) { out.push(null); continue; }
    out.push({
      // 字段名为 distraction_score，同时兼容旧字段 distraction，
      // 仅识别新名会使旧格式回答被解析为 0 分
      d: clamp01(raw.distraction_score !== undefined ? raw.distraction_score : raw.distraction),
      c: clamp01(raw.confidence),
      r: String(raw.reason || '').slice(0, 80),
      // 此处不解析 category，类别解析位于 normalizeCoarse
    });
  }
  return out;
}

/** 解析粗层回答，提取类别、把握与理由。 */
function normalizeCoarse(parsed, count) {
  const list = Array.isArray(parsed) ? parsed
             : Array.isArray(parsed && parsed.items) ? parsed.items
             : null;
  if (!list) return null;
  const byIdx = new Map();
  list.forEach((raw, n) => {
    if (!raw) return;
    const i = Number.isFinite(Number(raw.i)) ? Number(raw.i) : n;
    byIdx.set(i, raw);
  });
  const out = [];
  for (let i = 0; i < count; i++) {
    const raw = byIdx.get(i);
    if (!raw) { out.push(null); continue; }
    const cat = String(raw.category || '').trim().toLowerCase();
    const what = String(raw.what || '').slice(0, 40);
    const slack = String(raw.slack || '').slice(0, 60);
    out.push({
      // 无法识别的类别按中性处理，中性仅增加抽查，不会造成误拦
      cat: COARSE_CATS.has(cat) ? cat : 'neutral',
      // 类别把握读取 cat_confidence，缺失时兼容 confidence；两者均缺失才视为无把握
      conf: clamp01(raw.cat_confidence !== undefined ? raw.cat_confidence : raw.confidence),
      // 保留 what 与 slack，供粗缓存表显示判定依据
      what, slack,
      r: String(raw.reason || slack || what || '').slice(0, 80),
    });
  }
  return out;
}

/* ── 判定 ──────────────────────────────────────── */

let busy = false;               // 同一时刻仅执行一批，避免定时与手动触发并发

/**
 * 筛选本批需要判定的窗口，不调用模型。
 *
 * 窗口级判定仅有内容判定（见 deepenWindows），本函数仅筛选尚未判定的窗口。
 *
 * 排除两类窗口：neverJudge（浏览器、微信主窗口及其浮层）；
 * 粗层已定性且再判不改变动作的窗口（entertainment 与 system）。
 * 及时判定窗口不再跳过，该类窗口同样需要抓屏判定内容。
 *
 * @returns [{ app, cls, title }]，最多 BATCH_MAX 条
 */
export function pickToJudge(items = []) {
  const cache = readCache();
  const s = readSettings();
  const out = [];
  const seen = new Set();

  for (const it of items) {
    if (neverJudge(it.app, it.cls)) continue;
    // 安装与卸载程序不判定内容（见 isInstallerWindow），类别已按规则记为中性
    if (isInstallerWindow(it.app, it.cls, it.title)) continue;
    const k = windowKey(it.app, it.cls, it.title);
    const co = coarseOf(cache, it.app, s);
    if (co && (co.cat === 'entertainment' || co.cat === 'system')) continue;
    // 已判定指细层存在未过期分数（见 isExpiredFine）；过期条目重新判定。
    // 小程序开屏广告延后期内不重复入队，否则 AD_RETRY_MS 等待无法生效。
    if (isAdDeferred(k)) continue;
    const hit = cache.fine[k];
    if (hit && !isExpiredFine(hit, s)) continue;
    if (seen.has(k)) continue;              // 同一批内重复项仅计一次
    seen.add(k);
    out.push(it);
    if (out.length >= BATCH_MAX) break;
  }
  return out;
}

/* ── 粗缓存：程序级类别判定 ───────────────────────────── */

/**
 * 执行粗层判定：判断窗口所属程序及其类别，仅按进程名查询与写入。
 *
 * 与细层的区别：
 *   1. 娱乐类须经抓屏确认后写入；AI 判定为 entertainment 时先抓屏并判定分数，
 *      两者均通过门槛才采纳，否则按中性写入；
 *   2. system 先记为待确认，确认前按 work 处理；
 *   3. 宿主进程不写入；
 *   4. 类别仅能由初次判定与用户申诉修改。
 *
 * 该次调用计入「标题判定」日限额。
 * @param items [{ app, cls, title }]
 * @returns {{ coarse: { [进程名]: 结论 }, judged, error }}
 */
export async function judgeCoarse(items = []) {
  const cache = readCache();
  const s = readSettings();
  const coarse = {};
  const todo = [];
  const seen = new Set();
  const ruleWrote = [];        // 按规则写入的安装与卸载程序，不产生调用

  for (const it of items) {
    if (neverJudge(it.app, it.cls)) continue;      // 浏览器与微信主窗口不归本档处理
    // 安装与卸载程序按规则记为中性，不调用模型；写入粗缓存供 Day 继承类别。
    if (isInstallerWindow(it.app, it.cls, it.title)) {
      const ki = coarseKey(it.app);
      if (ki && !isHostProc(ki) && !seen.has(ki)) {
        seen.add(ki);
        const v = {
          cat: 'neutral', conf: 0.6,
          what: '安装/卸载程序', slack: '',
          r: '安装/卸载程序：按规则记中性，不判内容', writtenAt: Date.now(), writtenBy: 'rule',
          basis: '', basisWhy: '',
          n: 0, lastUsed: 0,
        };
        coarse[ki] = v;
        ruleWrote.push([ki, v]);
      }
      continue;
    }
    const k = coarseKey(it.app);
    if (!k || isHostProc(k)) continue;             // 宿主进程不写粗缓存
    const co = coarseOf(cache, it.app, s);         // 含身份基线，存在基线时不调用模型
    if (co) { coarse[k] = co; continue; }
    if (seen.has(k)) continue;                     // 同一程序在本批仅请求一次
    seen.add(k);
    if (todo.length < BATCH_MAX) todo.push({ key: k, item: it });
  }
  if (ruleWrote.length) {
    try {
      const f0 = readCache();
      for (const [k, v] of ruleWrote) f0.coarse[k] = v;
      writeCache(f0);
    } catch { /* 写入失败不影响本轮 */ }
  }
  if (!todo.length) return { coarse, judged: 0, ruled: ruleWrote.length };
  // 类别判定额度用尽时停止本档，新程序类别暂缺，窗口依靠细层分数判定
  if (!underCap('coarse')) {
    return { coarse, judged: 0, capped: true };
  }
  if (busy) {
    return { coarse, judged: 0, error: '上一批还在跑' };
  }

  const conf = desktopJudgeConf(s);
  if (!conf.aiKey) {
    return { coarse, judged: 0, error: s.desktopModelOff === true
      ? '桌面判定已停用（未绑定 Desktop Observer 模型）'
      : '还没有填 API 密钥 —— 去「设置 › API 密钥」填一下' };
  }

  busy = true;
  try {
    const got = await callCoarse(conf, s, todo.map(t => t.item), '');
    if (got.error) {
      return { coarse, judged: 0, error: got.error };
    }
    const list = got.list;

    const now = Date.now();
    const wrote = [];
    let n = 0;
    for (let i = 0; i < todo.length; i++) {
      const r = list[i];
      if (!r) continue;
      const { key, item } = todo[i];
      let cat = r.cat;
      let cconf = r.conf;                 // 类别判断的把握（不是分数那个 c）
      let what = r.what;
      let slack = r.slack;
      let reason = r.r;
      let unconfirmed = false;
      if (cat === 'entertainment') {
        // 抓屏确认：内容作为补充证据而非否决依据。
        // 将屏幕文字连同软件性质与消遣可能一并重新询问，以看过内容后的判断为准；
        // 无法抓屏时退回按把握采信。
        const again = await confirmByScreen(conf, s, item);
        if (again) {
          cat = again.cat;
          cconf = again.conf;
          what = again.what || what;
          slack = again.slack || slack;
          reason = (again.r || reason);
        } else if (r.conf >= 0.85) {
          // 无法抓屏但类别把握不低于 0.85 时采信 AI 判断，条目仅保留一天。
          // 无法抓屏的原因包括禁止截图名单或无法识别文字。
          unconfirmed = true;
          reason = '没能抓到屏幕内容（内容取证关着／这个程序不让截图／这一屏读不出字），'
                 + '但 AI 对类别的把握有 ' + r.conf + ' —— 先按娱乐类算，一天后重判';
        } else {
          cat = 'neutral';
          unconfirmed = true;
          reason = 'AI 认为是娱乐类，但没能抓屏确认，把握也只有 ' + r.conf
                 + ' —— 先按中性处理，一天后重判';
        }
      }
      // conf 为类别判断的把握，与分数 c 不同
      const v = { cat, conf: cconf, what, slack,
                  r: String(reason).slice(0, 80), writtenAt: now, writtenBy: 'coarse',
                  basis: '', basisWhy: '', n: 0, lastUsed: 0 };
      if (unconfirmed) v.unconfirmed = true;
      // system 先记为待确认，确认前按 work 处理
      if (cat === 'system') v.pending = true;
      wrote.push([key, v]);
      coarse[key] = v;
      n++;
    }
    // 写入前重新读取缓存：抓屏期间其他路径可能已写入缓存，
    // 使用旧副本会覆盖该期间的写入
    const fresh = readCache();
    for (const [k, v] of wrote) fresh.coarse[k] = v;
    if (wrote.length) writeCache(fresh);
    return { coarse, judged: n };
  } finally {
    busy = false;
  }
}

/**
 * 执行一次粗层请求，返回 { list } 或 { error }。
 * 该请求用于两次场景：首次仅提供进程名与类名；判定为娱乐类时携带抓屏内容重试。
 * 调用记录计入 coarse 档位。
 */
async function callCoarse(conf, s, items, content = '') {
  const msgs = [
    { role: 'system', content: coarsePrompt() },
    { role: 'user', content: buildCoarseMessage(items, content) },
  ];
  const called = await callModel(conf, msgs, (content ? 400 : 100) + 60 * items.length, TIMEOUT_MS, 'coarse',
    // AI 总账记录：本趟判定多个程序，记录首个程序与条数
    { target: { src: 'desktop', n: items.length,
                app: coarseKey(items[0] && items[0].app),
                cls: (items[0] && items[0].cls) || '' } });
  if (called.error) return { error: called.error };
  const parsed = extractJson(called.text) || extractJson(called.thinking);
  const list = parsed ? normalizeCoarse(parsed, items.length) : null;
  if (!list) {
    recordError('coarse', 'parse', msgs, called, {
      model: conf.aiModel,
      err: '没看懂模型的回答：' + String(called.text).slice(0, 200),
    });
    return { error: '没看懂模型的回答：' + String(called.text).slice(0, 200) };
  }
  // AI 总账：把这一趟的结论补上（一次判多个程序，每个的下场进 items）
  called.call.done({
    by: 'coarse',
    cat: (list[0] && list[0].cat) || '',
    c: (list[0] && typeof list[0].conf === 'number') ? list[0].conf : null,
    r: (list[0] && list[0].r) || '',
    items: list.map((x, i) => ({ k: coarseKey(items[i] && items[i].app),
                                 cat: x ? x.cat : '', c: x ? x.conf : null })),
  });
  return { list };
}

/** 构造粗层用户消息：仅包含进程名与类名（见 coarsePrompt）。 */
function buildCoarseMessage(items, content = '') {
  const lines = ['下面有 ' + items.length + ' 个程序，逐个判断：', ''];
  items.forEach((it, i) => {
    lines.push('  ' + i + '.　进程=' + (coarseKey(it.app) || '（没有）')
      + '　类名=' + (it.cls || '（没有）'));
  });
  // 抓屏内容仅用于娱乐类复核，缩进显示以区别于字段
  if (content) {
    lines.push('', '另外，这个人**此刻屏幕上**的文字是这样的（这个程序的一个窗口，OCR 可能有错字）：');
    for (const ln of String(content).split('\n').slice(0, 25)) {
      if (ln.trim()) lines.push('   ' + ln.trim().slice(0, 100));
    }
    lines.push('', '⚠ 上面的内容只当**补充证据**：它说明这个人此刻拿这个程序在干什么，'
      + '但类别问的是这个程序**本身**是什么、以及他**有没有可能**拿它摸鱼 —— '
      + '别因为某一屏正好在干正事，就把一个明显的消遣软件判成办公学习。');
  }
  return lines.join('\n');
}

/**
 * 娱乐类抓屏复核：抓取该窗口屏幕，将内容与两个问题重新询问模型。
 * 内容仅作补充证据，不用于否决程序级判断。
 * 抓屏受禁止截图名单限制，无法抓取时返回 null，调用方退回按把握采信。
 * @returns 判定结果（{cat, conf, what, slack, r}）或 null
 */
async function confirmByScreen(conf, s, item) {
  try {
    if (!captureAllowed(item.app, s)) return null;  // 名单里的程序：永不抓屏
    const g = await grabText(item.app, item.title, false);
    const text = String((g && g.text) || '').trim();
    // 无法识别文字时视为未抓取，本档不执行读图，
    // 退回按把握不低于 0.85 采信
    if (!g || !g.ok || !text) return null;
    const got = await callCoarse(conf, s, [item], text.slice(0, adv('grabMax')));
    return (got.list && got.list[0]) || null;
  } catch (e) {
    console.log('  [window] 抓屏复核出错：' + ((e && e.message) || e));
    return null;
  }
}

/**
 * 人工申诉：根据 OCR 文本与用户选择的标签再次请求 AI，覆盖缓存。
 *
 * 通过 AI 转换可使结论的分数与理由与其他路径一致，避免同类事件出现两个来源。
 * 提示词要求模型据实判断，不迎合用户。
 *
 * @param key     缓存键（由界面传入）
 * @param verdict 'focus' 表示认为是正事，'distract' 表示认为是分心
 * @param note    用户填写的理由（可为空）
 */
export async function correctWindow(args = {}) {
  // 申诉流水在包装层统一记录，避免逐个返回分支遗漏；
  // trace 保存本次上下文，由内层函数补充提示词与模型回复。
  // 窗口键按进程、类名与标题拆分后保存，供表格分列显示。
  const [app0, cls0, title0] = String(args.key || '').split('\u0000');
  const trace = {
    src: 'desktop', t0: Date.now(),
    key: args.key, app: app0, cls: cls0, title: title0,
    note: args.note, image: args.image ? 1 : 0,
    cat: String(args.cat || ''),
  };
  let r;
  try {
    r = await correctWindowInner(args, trace);
  } catch (e) {
    recordAppeal({ ...trace, ts: trace.t0, result: 'error',
                   err: '抛异常：' + ((e && e.message) || e) });
    throw e;
  }
  const v = (r && r.verdict) || {};
  recordAppeal({ ...trace, ts: trace.t0,
    kind: trace.kind || (trace.image ? 'apx-img' : 'appeal'),
    d: (typeof v.d === 'number') ? v.d : null,
    c: (typeof v.c === 'number') ? v.c : null,
    result: appealResult(r, trace), why: r && r.why, err: r && r.error });
  // AI 总账：把这次裁决的结论补上（提示词那一半在 callModel 里已经落了）
  noteAppealVerdict(trace, r, appealResult(r, trace));
  return r;
}

async function correctWindowInner({ key = '', verdict = '', cat = '', note = '', image = '' } = {}, trace) {
  const cache = readCache();
  const s = readSettings();
  const [app, cls, title] = String(key).split('\u0000');
  const b = builtinOf(app);
  // 当前结论由两层组成：类别来自粗缓存，分数来自细缓存。
  // 存在身份基线的程序使用规则现算结果，不使用缓存中的旧类别。
  const co = coarseOf(cache, app, s);
  const fine = cache.fine[key];
  // 两层均无结果表示该窗口未经判定，通常为被内置规则或名单直接拦截的窗口。
  // 此类情况须说明原因，修改应通过名单或规则进行。
  if (!co && !fine) {
    return { error: '这个窗口没有判定结论可改 —— 它多半是被**内置规则或你的名单**直接拦下的'
      + '（朋友圈、小程序、你填的黑名单），压根没进过判定。这一类要改的是那份名单或规则，'
      + '不是申诉。' };
  }
  const old = {
    d: fine ? fine.d : null,
    c: fine ? fine.c : (co ? co.c : null),
    cat: co ? co.cat : '',
    r: (fine && fine.r) ? fine.r : ((co && co.r) || ''),
    text: (fine && fine.text) || '',
  };
  // 记录申诉前类别，供判定详情显示；仅随本次记账，不修改缓存
  trace.oldCat = String(old.cat || '');

  const want = verdict === 'focus' ? '这是正事，不该拦' : '这是分心，该拦';
  // 窗口类别三选一：类别写入粗缓存（程序级），影响该程序全部窗口；
  // 分数写入细缓存（当前内容）
  const wantCat = String(cat || '').trim().toLowerCase();
  let keepCat = wantCat === 'keep';
  if (!keepCat && !CATS.has(wantCat)) {
    return { error: '得先选一个窗口类别（娱乐 / 办公学习 / 中性），或者选「保持当前类别」' };
  }
  // 存在身份基线的程序不允许修改类别，强制按保持当前类别处理；
  // 分数可修改。该判断须位于 denyCats 校验之前。
  if (b && !keepCat) keepCat = true;
  // 内置规则禁止的类别在服务端同样拦截，兼容直接请求；keep 不修改类别，不经过该判断
  if (!keepCat && b && b.denyCats && b.denyCats[wantCat]) return { error: b.denyCats[wantCat] };
  // 记录用户申诉选择的类别，供判定详情显示；keep 原样记录
  trace.wantCat = keepCat ? 'keep' : wantCat;
  // 保持当前类别仅修改当前窗口分数；无细缓存分数时须修改程序类别
  if (keepCat && old.d == null) {
    return { error: '这一条没有内容分数（只按程序类别判过）—— 「保持当前类别」没有可改的分数；'
      + '要改程序类别就选上面那三个。' };
  }
  if (!String(note).trim()) return { error: '得写一句"为什么你觉得判错了" —— 这是申诉的依据' };
  // 申诉理由上限为 200 字
  if (String(note).trim().length > 200) return { error: '申诉理由最多 200 字，把话缩短一点' };

  // 申诉日限额在理由校验之后判断；使用 Number() 而非默认值兜底，
  // 保证填写 0 时当天完全禁止申诉
  const { used: appealUsed, cap: appealCap, exhausted: appealExhausted } = appealCapState();
  if (appealExhausted) return appealCapResult(appealUsed, appealCap);
  // 申诉次数为两次档位之和：不带截图记为 appeal，带截图记为 apx-img，由 appealCapState 计算

  // 附带截图时使用读图模型裁决；未配置读图模型时直接报错，不降级为仅依据文字
  const hasImage = !!String(image).trim();
  if (hasImage && !(s.mlBaseUrl && s.mlModel)) {
    return { error: '已附带截图，但尚未配置「读图模型」。请在设置中配置支持图像的模型，或移除截图后提交。' };
  }
  const conf = hasImage
    ? { aiBaseUrl: s.mlBaseUrl, aiModel: s.mlModel, aiKey: s.mlKey || s.winKey || s.aiKey }
    : desktopJudgeConf(s);
  if (!conf.aiKey) {
    return { error: s.desktopModelOff === true
      ? '桌面判定已停用（未绑定 Desktop Observer 模型）'
      : '还没有填 API 密钥' };
  }

  // 配置读图模型不代表其支持图像输入，须先检测模型能力，不支持时明确报错
  if (hasImage) {
    const sees = await modelCanSeeImages(conf);
    if (sees === false) {
      return { error: '当前「读图模型」（' + conf.aiModel + '）不支持图像输入。'
        + '请更换支持图像的模型，或移除截图后重新提交。' };
    }
  }

  let imgPath = '';
  try {
    const head = buildUserMessage([{ app, cls, title, content: old.text || '' }]);
    const ask = appealPrompt(s, { old, want, wantCat, note });
    let msgs;
    if (hasImage) {
      imgPath = writeDataUrl(image);
      if (!imgPath) return { error: '无法读取该图片，请重新选择png/jpg格式文件' };
      let uri;
      try { uri = imageDataUri(imgPath); } catch { return { error: '无法读取该图片，请重新选择png/jpg格式文件' }; }
      msgs = [
        { role: 'system', content: ask },
        { role: 'user', content: visionContent(head + '\n\n（下面这张就是提出申诉的人给的截图）', uri) },
      ];
    } else {
      msgs = [
        { role: 'system', content: ask },
        { role: 'user', content: head + '\n\n（这次没给截图）' },
      ];
    }
    // 保存本次发送内容供留档，截图以占位文本记录
    trace.msgs = msgs;
    trace.head = head;

    // ── 调用记账 ──────────────────────────────────
    //   · 带截图申诉记为 apx-img，按读图计费，仅计入申诉额度；
    //   · 不带截图申诉记为 appeal；
    //   · 两种申诉分别记账，不重复记录
    const called = await callModel(conf, msgs, 500, TIMEOUT_MS, hasImage ? 'apx-img' : 'appeal',
      // AI 总账记录：从 trace 读取进程、类名、标题与窗口键
      { target: { app: trace.app, cls: trace.cls, title: trace.title, key: trace.key, src: 'desktop' } });
    trace.called = called;
    trace.kind = hasImage ? 'apx-img' : 'appeal';
    trace.model = conf.aiModel;
    if (called.error) return { error: called.error };

    const parsed = extractJson(called.text) || extractJson(called.thinking);
    if (!parsed) return { error: '没看懂模型的回答：' + String(called.text).slice(0, 200) };

    const why = String(parsed.reason || '').slice(0, 120);
    // 申诉被驳回时保持原结论，仅返回驳回原因
    if (parsed.accept === false) {
      return {
        ok: true, accepted: false, why, verdict: old,
        // 截图为选填项；未提供截图时提示补充截图后可重新申诉
        hint: hasImage ? '' : '这次没传截图。补一张当时的屏幕截图再试一次，AI 有证据才好改判。',
      };
    }
    if (typeof parsed.distraction === 'undefined') {
      return { error: '模型没给出分数：' + String(called.text).slice(0, 200) };
    }

    const now = Date.now();
    // 申诉采纳后写入两处：类别写入粗缓存（程序级，by 为 user），
    // 分数写入细缓存。娱乐类由粗层直接拦截，仅修改分数不会生效。
    const ck = coarseKey(app);
    // 保持当前类别时仅写细缓存，程序类别不变
    if (!keepCat && ck && !isHostProc(ck)) {
      cache.coarse[ck] = {
        cat: wantCat,
        conf: clamp01(parsed.confidence),
        r: why.slice(0, 80),
        writtenAt: now,
        writtenBy: 'user',
        // 依据：申诉采纳写入的结论，判定行据此输出 user-appeal
        basis: 'user', basisWhy: 'user-appeal',
        n: (co && co.n) || 0,
        lastUsed: now,
      };
    }
    const v = {
      d: clamp01(parsed.distraction),
      c: clamp01(parsed.confidence),
      r: why.slice(0, 80),
      writtenAt: now,
      day: dayKey(now),              // 写入日期，仅记录；有效期由 24 小时 TTL 判断
      writtenBy: 'user',             // 来源为用户申诉（经 AI 裁定采纳）
      basis: 'user', basisWhy: 'user-appeal',   // 判定行据此输出 user-appeal
      text: old.text || '',          // 保留原 OCR 文字，供界面预览
    };
    // 仅在窗口键完整（进程、类名与标题）时写入细缓存；
    // 从粗缓存表发起的申诉不包含窗口内容，不写入细缓存
    const hasWindow = !!(String(cls).trim() && String(title).trim());
    if (hasWindow) cache.fine[key] = v;
    writeCache(cache);
    return { ok: true, accepted: true, why, kept: keepCat,
             verdict: { ...v, cat: keepCat ? (old.cat || '') : wantCat },
             cat: keepCat ? (old.cat || '') : wantCat };
  } finally {
    // 申诉上传的截图在判定完成后立即删除
    if (imgPath) { try { fs.unlinkSync(imgPath); } catch { /* 删除失败时保留 */ } }
  }
}

/** 将前端传入的 data URL 写入临时图片文件并返回路径；无法识别时返回空串。 */
function writeDataUrl(dataUrl) {
  const m = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl).trim());
  if (!m) return '';
  const ext = /jpe?g/i.test(m[1]) ? '.jpg' : (/webp/i.test(m[1]) ? '.webp' : '.png');
  const p = path.join(os.tmpdir(),
    'focus-appeal-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ext);
  try {
    fs.writeFileSync(p, Buffer.from(m[2].replace(/\s/g, ''), 'base64'));
    return p;
  } catch {
    return '';
  }
}
/* ── 近期读取记录 ────────────────────────────────
 * 深挖与抽样读取同一屏幕：窗口出现时深挖抓屏判定，抽样的首个检查点间隔较短，
 * 会导致短时间内重复抓屏与模型调用。
 * 抽样通过 wasJustDeepened 将首个检查点视为已抽样并前移一档（见 sampling.mjs），
 * 不改变判定标准。该记录仅存内存。
 */
const deepenedAt = new Map();          // 窗口键到最近一次深挖读取到内容的时刻
function markDeepened(key) {
  const k = String(key || '');
  if (!k) return;
  deepenedAt.set(k, Date.now());
  if (deepenedAt.size > 500) {         // 超过上限时清理过期记录
    const cut = Date.now() - 10 * 60000;
    for (const [k2, t] of deepenedAt) if (t < cut) deepenedAt.delete(k2);
  }
}
/** 判断该键是否在指定时间内被深挖读取过内容（默认 60 秒）。 */
export function wasJustDeepened(key, withinMs = 60000) {
  const k = String(key || '');
  const t = deepenedAt.get(k);
  if (!t) return false;
  return Date.now() - t <= (Number(withinMs) || 60000);
}

/* ── 微信小程序开屏广告：延后重抓 ────────────────────────
 *
 * 小程序窗口打开后立即抓屏会读到全屏开屏广告，模型按广告内容判定，
 * 导致工具类小程序被拦截。广告层可通过 UIA 树中的广告标志识别。
 *
 * 规则：
 *   · 仅对微信小程序窗口生效；
 *   · 抓到广告时不判定、不写结论，AD_RETRY_MS 后重新抓取；
 *   · 最多重抓 AD_MAX_RETRIES 次，仍为广告时按判据不明确放行处理。
 *
 * 间隔为 1 秒，实际周期为抓屏耗时加 1 秒。抓屏使用 UIA 控件树，
 * 不截图、不调用模型。
 * 重试记录仅存内存，服务重启后清除。
 * 延后期间 pickToJudge 与 deepenWindows 均跳过该窗口。
 */
const AD_RETRY_MS = 1000;
// 导出供抽样使用：窗口判定与内容抽样命中广告后使用同一重抓间隔
export { AD_RETRY_MS };
const AD_MAX_RETRIES = 2;
const adRetry = new Map();      // 窗口键到 { e: {app,cls,title}, at: 到期时刻, tries: 已重抓次数 } 的映射

/** 返回到期的重抓项（最多 3 个），由 server.mjs 的 pumpDeepen 每轮调用。 */
export function takeDueAdRetries(now = Date.now()) {
  const due = [];
  for (const [k, v] of adRetry) {
    if (v.at > now) continue;
    // 取出后即从 Map 删除，避免 deepenWindows 将该窗口过滤；
    // tries 随返回项传递，命中广告时继续计数，抓到正常内容后结束
    adRetry.delete(k);
    due.push({ ...v.e, adTries: v.tries });
    if (due.length >= 3) break;
  }
  return due;
}

/** 判断窗口是否处于开屏广告延后期。 */
export function isAdDeferred(key, now = Date.now()) {
  const v = adRetry.get(String(key || ''));
  return !!(v && v.at > now);
}

/**
 * 窗口内容判定：抓取窗口屏幕文字，结合进程名、类名与标题交由模型判断分心程度。
 *
 * 该判定为唯一的窗口级判定，每个新窗口首次判定均从此处执行；标题作为辅助证据。
 *
 * 仅在后台执行，单次取证耗时 1 至 3 秒，不在拦截路径调用。
 * 无法抓屏的两种情形（禁止截图名单、自绘窗口无法识别文字）仍执行模型判定。
 *
 * @param entries [{ app, cls, title }]
 * @returns {{ n, gotContent?, skipped?, error? }}
 */
export async function deepenWindows(entries = []) {
  // 返回对象用于区分未执行原因：skipped 为 busy 表示其他批次正在执行，可重试；
  // gotContent 为 false 表示未读取到内容，重试无效
  if (!entries.length) return { n: 0 };
  if (busy) {
    return { n: 0, skipped: 'busy' };
  }
  // 内容判定额度用尽时停止本档，返回 skipped 为 capped；
  // 该状态不重试，额度当日不会恢复
  if (!underCap('deepen')) {
    return { n: 0, skipped: 'capped' };
  }

  const s = readSettings();
  const conf = desktopJudgeConf(s);
  if (!conf.aiKey) {
    return { n: 0, skipped: 'nokey' };
  }

  // ── 筛选本批判定的窗口 ──────────────────────────────
  // 无法读取内容时仍执行判定：该级判定仅此一次，跳过会导致窗口无结论；
  // 证据不足时由提示词降低把握。
  // 禁止截图名单中的程序与自绘窗口均照常判定。
  let batch = entries.filter(x => !neverJudge(x.app, x.cls)
    && !isInstallerWindow(x.app, x.cls, x.title)
    // 定时放行期内不抓屏，作用范围为进程
    && !inTempRelease(x.app, x.title)
    // 延后期内的窗口不抓取，避免同窗口多批队列绕过等待
    && !isAdDeferred(windowKey(x.app, x.cls, x.title))).slice(0, 3);
  if (!batch.length) return { n: 0, skipped: 'nograb' };

  const gotText = new Map();          // 窗口键 → 屏幕上的文字（读到的才有）
  const noText = new Set();           // 这一批里"没有内容"的那些键
  const adDeferred = new Set();       // 这一批里命中开屏广告、等重抓的窗口键
  {
    // 内容抓取串行执行，避免并发竞争
    for (const e of batch) {
      const k = windowKey(e.app, e.cls, e.title);
      if (!captureAllowed(e.app, s)) { noText.add(k); adRetry.delete(k); continue; }   // 名单禁抓：不抓，但照判
      const { text, ok, ad } = await grabText(e.app, e.title);
      // ── 小程序开屏广告：本次不判定、不写结论，稍后重抓 ──
      // 仅对小程进程窗口生效，其他窗口的广告字样按正文处理
      if (ad && isWxMiniProgram(e)) {
        const cur = adRetry.get(k);
        // 到期项已从 Map 删除，tries 由 entry 传入
        const tries = (cur ? cur.tries : 0) || Number(e.adTries) || 0;
        adRetry.delete(k);
        if (tries < AD_MAX_RETRIES) {
          adRetry.set(k, { e: { app: e.app, cls: e.cls, title: e.title },
                           at: Date.now() + AD_RETRY_MS, tries: tries + 1 });
          console.log('  [小程序] ' + String(e.title || '').slice(0, 24)
            + ' 抓到开屏广告 → ' + (AD_RETRY_MS / 1000) + ' 秒后重新抓取（第 '
            + (tries + 1) + ' 次）');
        } else {
          console.log('  [小程序] ' + String(e.title || '').slice(0, 24)
            + ' 重抓 ' + tries + ' 次仍是广告 → 这一次不判（判不准放行）');
        }
        adDeferred.add(k);
        continue;
      }
      adRetry.delete(k);            // 内容正常或抓取失败，结束重试链
      if (text.trim()) {
        gotText.set(k, text.slice(0, adv('grabMax')));
        // 记录该键刚被读取，供抽样跳过首个检查点（见 wasJustDeepened）
        markDeepened(k);
      } else {
        noText.add(k);
        // 已抓到屏幕但无文字时计入读不出内容账本
        if (ok) recordNoContent(e.app, e.cls, '窗口判定：抓到了屏但读不出文字');
      }
    }
  }
  if (adDeferred.size) {
    batch = batch.filter(e => !adDeferred.has(windowKey(e.app, e.cls, e.title)));
    if (!batch.length) return { n: 0, deferred: adDeferred.size };
  }
  const withContent = batch.map(e => {
    const k = windowKey(e.app, e.cls, e.title);
    return { ...e, content: gotText.get(k) || '' };
  });

  busy = true;
  try {
    const msgs = [
      // 类别由粗缓存管理，此处仅请求分数
      { role: 'system', content: systemPrompt(s) },
      { role: 'user', content: buildUserMessage(withContent) },
    ];
    const called = await callModel(conf, msgs, 200 + 400 * withContent.length, TIMEOUT_MS, 'deepen',
      // AI 总账记录：本趟判定多个窗口，记录首个窗口与条数
      { target: { src: 'desktop', n: withContent.length,
                  app: (withContent[0] && withContent[0].app) || '',
                  cls: (withContent[0] && withContent[0].cls) || '',
                  title: (withContent[0] && withContent[0].title) || '',
                  key: withContent[0]
                    ? windowKey(withContent[0].app, withContent[0].cls, withContent[0].title) : '' } });
    if (called.error) {
      return { n: 0, gotContent: true, error: called.error };
    }

    const parsed = extractJson(called.text) || extractJson(called.thinking);
    const list = parsed ? normalize(parsed, withContent.length) : null;
    if (!list) {
      // 模型原始回复见「异常记录」面板
      recordError('deepen', 'parse', msgs, called, {
        model: conf.aiModel,
        err: '模型答了，但解析不出要的结构（' + withContent.length + ' 个窗口）',
      });
      return { n: 0, gotContent: true };
    }

    const cache = readCache();
    const now = Date.now();
    let n = 0;
    const log = [];
    list.forEach((r, i) => {
      const it = withContent[i];
      const k = windowKey(it.app, it.cls, it.title);
      // 记录是否读取到屏幕文字，供总账统计无内容判定的窗口数量
      const noc = noText.has(k) ? 1 : 0;
      if (!r) { log.push({ k, out: 'skip', noc }); return; }
      const old = cache.fine[k];
      // 仅在看过内容后把握更高时覆盖，避免内容不完整导致结论变差；
      // 被丢弃的结果记入总账
      if (old && (old.c || 0) > r.c) { log.push({ k, d: r.d, c: r.c, out: 'dropped', noc }); return; }
      // by 记为 content 表示基于屏幕文字判定；text 保存 OCR 原文供核对；
      // 仅写入 d、c 与 r，不写入 cat
      cache.fine[k] = {
        d: r.d, c: r.c, r: r.r, writtenAt: now, day: dayKey(now), writtenBy: 'content',
        basis: '', basisWhy: '',
        text: String(it.content || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      };
      // 总账记录：达到门槛为确切结论，把握不足时按放行处理
      log.push({ k, d: r.d, c: r.c, out: outcomeOf(r.d, r.c, s), noc });
      n++;
    });
    if (n) writeCache(cache);
    // AI 总账逐条记录结果；顶层 action 留空，因本趟判定多个窗口，不聚合成单一动作
    called.call.done({
      by: 'content',
      d: (list[0] && typeof list[0].d === 'number') ? list[0].d : null,
      c: (list[0] && typeof list[0].c === 'number') ? list[0].c : null,
      r: (list[0] && list[0].r) || '',
      items: log.map(x => ({ k: x.k, d: x.d, c: x.c, out: x.out, noc: x.noc })),
    });
    return { n, gotContent: true };
  } finally {
    busy = false;
  }
}

/* ── 内容抽样（中性窗口行为监控）────────────────────────
 *
 * 与 deepenWindows 的区别：
 *   · deepenWindows 为事件驱动：窗口刚出现时读取内容以确定身份；
 *   · judgeByContent 为时间驱动：窗口已判定且连续停留较久时读取内容以判断行为。
 *
 * 两者共用抓屏、提示词与缓存，抽样结论可被桌面端直接查询并据此拦截。
 *
 * 结果分为四类，调用方据此决定是否推进 check_index：
 *   CHECK_CANCEL  窗口已切换、禁止截图或总开关关闭，取消且不推进；
 *   CHECK_FAILED  抓屏失败、读图模型未配置或无返回，失败且不推进；
 *   CHECK_NO_TEXT 有画面但无文字，按成功处理并推进，使用读图路径；
 *   CHECK_SUCCESS 读取到文字并完成判定。
 */
export async function judgeByContent(entry = {}) {
  const s = readSettings();
  // 每个返回值包含代码键 code，流水按该键记录，界面据此查询文案；写入端仅写键
  if (neverJudge(entry.app, entry.cls)) {
    return { status: 'CHECK_CANCEL',
      code: (isWxMainWindow(entry) || isWxToolWindow(entry)) ? 'skip-wechat' : 'skip-browser',
      why: (isWxMainWindow(entry) || isWxToolWindow(entry))
        ? '微信主窗口／它的基础功能浮层，内容不出本地' : '浏览器归扩展管' };
  }
  if (!captureAllowed(entry.app, s)) {
    return { status: 'CHECK_CANCEL', code: 'skip-capture-denied',
      why: '在「禁止截图的程序」名单里' };
  }
  if (!(s.winKey || s.aiKey || s.mlKey)) {
    return { status: 'CHECK_FAILED', code: 'model-no-key', why: '还没填 API 密钥' };
  }

  // 仅在读图模型可用时保留截图，避免屏幕内容写入磁盘；
  // 配置模型不等于支持图像输入，须先检测能力（见 modelCanSeeImages）
  const mlConf = { aiBaseUrl: s.mlBaseUrl, aiModel: s.mlModel, aiKey: s.mlKey || s.winKey || s.aiKey };
  const mlConfigured = !!(s.mlBaseUrl && s.mlModel && mlConf.aiKey);
  const mlSees = mlConfigured ? await modelCanSeeImages(mlConf) : null;
  const mlReady = mlConfigured && mlSees !== false;
  // ── 抓屏：优先按句柄，失败时退回顶层窗口清单 ──────────────
  // 部分窗口不在顶层窗口清单中，按清单抓取会持续失败；按句柄抓取使用调用方正在判定的窗口，
  // 避免按标题匹配其他窗口。句柄可能被回收或调用方未提供，须保留退回路径。
  let g = await grabText(entry.app, entry.title, mlReady, entry.hwnd || 0);
  // 抓屏耗时与各分段耗时均累计两次尝试（按句柄失败后按清单重试）
  let grabMs = g.ms || 0;
  const grabSeg = { innerMs: g.innerMs || 0, uiaMs: g.uiaMs || 0,
                    shotMs: g.shotMs || 0, ocrMs: g.ocrMs || 0 };
  let grabPath = !entry.hwnd ? '没给句柄，走的是按清单挑'
    : (g.ok ? '按句柄抓到了 ' + String(g.text || '').trim().length + ' 字'
            : '按句柄没跑成：' + (g.why || '?'));
  if (!g.ok && entry.hwnd) {
    const g2 = await grabText(entry.app, entry.title, mlReady, 0);
    grabMs += (g2.ms || 0);
    grabSeg.innerMs += (g2.innerMs || 0);
    grabSeg.uiaMs += (g2.uiaMs || 0);
    grabSeg.shotMs += (g2.shotMs || 0);
    grabSeg.ocrMs += (g2.ocrMs || 0);
    grabPath += '；退回按清单' + (g2.ok ? '抓到了 ' + String(g2.text || '').trim().length + ' 字'
                                        : '也没跑成：' + (g2.why || '?'));
    g = g2;
  }
  const { text, image, ok, via, ad, why: grabFailWhy } = g;

  // 截图在判定完成后立即删除，仅交给读图模型时保留在磁盘
  const del = f => { if (f) { try { fs.unlinkSync(f); } catch { /* 删不掉就算了 */ } } };
  // noContent 表示已抓到屏幕但无文字且读图无结论，调用方据此记录读不出内容账本；
  // 抓屏失败属于状态，不计入该账本
  const fail = (why, noContent = false, byHwnd = '', code = 'model-no-answer', detail = '') => {
    del(image);
    return { status: 'CHECK_FAILED', code, detail, why, noContent, byHwnd, grabMs, ...grabSeg };
  };

  if (!ok) return fail('抓屏没跑成：' + grabFailWhy, false, grabPath, 'grab-failed', grabFailWhy);

  // 抓屏后校验窗口身份（类名、进程与指针），避免句柄回收后读取其他窗口内容并写入缓存；
  // 身份不符时返回 CHECK_CANCEL，不计入失败次数
  if (entry.winId && !sameWindow(windowId(entry.hwnd), entry.winId)) {
    del(image);
    return { status: 'CHECK_CANCEL', code: 'grab-failed', detail: '窗口已切换',
      byHwnd: grabPath, grabMs, ...grabSeg,
      why: '抓的过程中那个窗口换了身份（句柄被回收给了别的窗口）—— 这一次结果丢掉，下次到点再抽' };
  }

  // ── 微信小程序开屏广告：本次不判定、不写结论 ──
  // 与 deepenWindows 判据一致，抽样路径下窗口稳定后仍可能读到广告内容。
  // 返回 CHECK_CANCEL，不计入失败次数；调用方按 ad 字段调整等待时长
  if (ad && isWxMiniProgram(entry)) {
    del(image);
    return { status: 'CHECK_CANCEL', code: 'grab-ad', ad: 1, byHwnd: grabPath, grabMs, ...grabSeg,
      why: '抓到微信小程序的开屏广告，这一眼不算内容 —— 稍后再看' };
  }

  if (text.trim()) {
    const textForModel = text.slice(0, adv('grabMax'));
    // 模型可见正文与上次抽样一致时沿用结论：提示词与模型必须同时一致，
    // 否则旧结论不是当前判定口径下的结果。
    const fp = modelTextFingerprint(textForModel);
    const cache = readCache();
    const key = windowKeyOf(entry);
    const cached = cache.fine[key];
    if (cached && cached.writtenBy === 'sample'
        && cached.cmp && cached.cmpN === fp.n && cached.cmp === fp.h
        && cached.pfp === WINDOW_RULES_FP()
        && cached.cm === desktopJudgeConf(s).aiModel
        && typeof cached.d === 'number' && typeof cached.c === 'number') {
      cached.writtenAt = Date.now();
      cached.at = cached.writtenAt;
      cached.day = dayKey();
      if (isTimelyWindow(entry)) cached.ttlMs = (Number(s.coolMinutes) || 5) * 60000;
      cached.text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      writeCache(cache);
      del(image);
      return { status: 'CHECK_SUCCESS', by: 'cache', via,
               verdict: { d: cached.d, c: cached.c, r: cached.r },
               text, byHwnd: grabPath, grabMs, ...grabSeg };
    }
    const r = await askAbout(entry, textForModel, s, 'sample', '',
                             { ms: grabMs, ...grabSeg });
    del(image);
    if (!r) return fail('模型没给出能用的回答');     // 模型/网络的问题，不是"读不出来"
    // 同时返回 text，抽样流水保留前 60 字供复盘
    return { status: 'CHECK_SUCCESS', by: 'sample', via, verdict: r, text, byHwnd: grabPath, grabMs, ...grabSeg };
  }

  // 有画面但无文字时交由读图模型；成功时推进进度，失败时不推进
  if (!image) {
    return fail(mlSees === false
        ? ('读图模型「' + s.mlModel + '」不支持图片输入，这一档等于没配')
        : '没读出文字，也没留下图（读图模型没配？）', true, '', 'model-no-vision');
  }
  // 抽样读图使用独立日限额，达到上限时返回取消状态。
  // 计数仅包含 vision；带截图的申诉记入 apx-img，归属申诉额度。
  // 填写 0 表示当天完全禁止读图。
  const visionCap = Number(s.visionCap) >= 0 ? Number(s.visionCap) : 30;
  const visionUsed = kindCallsToday('vision');
  if (visionUsed >= visionCap) {
    del(image);
    return { status: 'CHECK_CANCEL', code: 'skip-cap', detail: '读图 ' + visionUsed + '/' + visionCap,
      grabMs, ...grabSeg,
      why: '今日读图额度已耗尽（' + visionUsed + '/' + visionCap + '），请在「AI调用与限额配置」中调整额度。' };
  }
  const r = await askAbout(entry, '', s, 'vision', image, { ms: grabMs, ...grabSeg });
  if (!r) return fail('读图模型没给出能用的回答', true);   // 白抓一次，记账
  del(image);
  return { status: 'CHECK_NO_TEXT', by: 'vision', via, verdict: r, byHwnd: grabPath, grabMs, ...grabSeg };
}

/**
 * 请求模型并将结论写入缓存，失败时返回 null。
 *
 * @param text       OCR 文字；空串表示走读图路径（使用 imagePath）
 * @param by         sample（有文字）或 vision（读图），同时决定使用的模型配置
 * @param imagePath  图片路径，仅在 by 为 vision 时存在
 *
 * 抽样结论无条件覆盖缓存：该结论来自最新的屏幕证据，且需要覆盖原有的分心结论以撤销遮罩。
 */
async function askAbout(entry, text, s, by, imagePath, grab = null) {
  const conf = by === 'vision'
    ? { aiBaseUrl: s.mlBaseUrl, aiModel: s.mlModel, aiKey: s.mlKey || s.winKey || s.aiKey }
    : desktopJudgeConf(s);
  if (!conf.aiKey || !conf.aiModel) return null;

  const userText = buildUserMessage([
    { app: entry.app, cls: entry.cls, title: entry.title, content: text || undefined },
  ]);

  let msgs;
  if (imagePath) {
    let uri;
    try { uri = imageDataUri(imagePath); } catch { return null; }
    msgs = [
      // 类别由粗缓存管理，两条路径均仅请求分数
      { role: 'system', content: systemPrompt(s) },
      { role: 'user', content: visionContent(
        userText + '\n\n（这个窗口**一个字都没读出文字**，所以你只能看图。'
        + '图就是它此刻的屏幕内容，以图为准判它在干什么。）', uri) },
    ];
  } else {
    msgs = [
      { role: 'system', content: systemPrompt(s) },
      { role: 'user', content: userText },
    ];
  }

  const called = await callModel(conf, msgs, 400, TIMEOUT_MS, by,
    // AI 总账记录：抽样每次判定一个窗口；同时传入抓屏耗时与分段，
    // callModel 的计时仅包含模型调用
    { target: { src: 'desktop', n: 1, app: entry.app, cls: entry.cls, title: entry.title,
                key: windowKeyOf(entry) },
      grabMs: (grab && grab.ms) || 0,
      innerMs: (grab && grab.innerMs) || 0,
      uiaMs: (grab && grab.uiaMs) || 0,
      shotMs: (grab && grab.shotMs) || 0,
      ocrMs: (grab && grab.ocrMs) || 0 });
  if (called.error) {
    console.log('  [window] ' + (by === 'vision' ? '读图' : '抽样') + '这一档出错：' + called.error);
    return null;
  }
  const parsed = extractJson(called.text) || extractJson(called.thinking);
  // 提示词要求 {items:[...]}，同时兼容直接返回单个对象
  const list = parsed ? normalize(Array.isArray(parsed.items) ? parsed : { items: [parsed] }, 1) : null;
  if (!list || !list[0]) {
    recordError(by, 'parse', msgs, called, {
      model: conf.aiModel,
      err: '抽样（' + (by === 'vision' ? '读图' : '读到文字') + '）的回答解析不出结论',
    });
    return null;
  }
  // AI 总账：本档输出分数，拦截由上层按门槛决定，action 留空
  called.call.done({ by, d: list[0].d, c: list[0].c, r: list[0].r });

  const cache = readCache();
  const k = windowKeyOf(entry);
  // 仅写入 d、c 与 r，不写入 cat；day 仅记录写入日期
  const v = {
    d: list[0].d, c: list[0].c, r: list[0].r,
    writtenAt: Date.now(),
    day: dayKey(),
    writtenBy: by,                        // sample 或 vision，界面据此显示判据来源
    basis: '', basisWhy: '',
    text: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600),
  };
  // ── 及时判定窗口：分数有效期为 5 分钟 ───────────────
  // 该键对应多种内容，结论不可复用；有效期与冷静期一致，避免遮罩与结论状态不一致。
  // 仅抽样路径设置该时限，申诉写入的分数按正常有效期计算。
  if (isTimelyWindow(entry)) v.ttlMs = (Number(s.coolMinutes) || 5) * 60000;
  // 模型可见正文的指纹只在抽样路径写入；提示词或模型变化后不复用结论。
  if (by === 'sample' && text) {
    const fp = modelTextFingerprint(text);
    v.cmp = fp.h;
    v.cmpN = fp.n;
    v.pfp = WINDOW_RULES_FP();
    v.cm = conf.aiModel;
  }
  // 身份复用账已停用，此处不记录复用样本；覆盖行为不变
  const co = coarseOf(cache, entry.app, s);
  cache.fine[k] = v;
  writeCache(cache);
  return { ...v, cat: co ? co.cat : '' };
}
