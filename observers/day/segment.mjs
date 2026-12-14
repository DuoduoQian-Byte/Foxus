// ============================================================================
//  切块逻辑
//
//  命令行版本（blocks.mjs）与网页版本（timeline.html）共用本模块。
//  纯函数：不读文件、不操作 DOM、不联网。
//
//  ── 术语（全软件统一）──────────────────────────────────
//  记录    采集器每 500 毫秒检查一次窗口，变化时写入一行      ← jsonl 中的一行
//  时间片  相邻两条记录之间的区间（扣除离开时间）           ← 两条记录之间
//  段      相邻且目标相同的片（同程序 + 同清洗标题）        ← 若干片组成一段
//  块      其他目标连续停留达到 keepS 秒时切分              ← 若干段组成一块
//  项      块内按「程序 + 标题」聚合的条目                  ← 发送给 AI 时列出
//
//  判断单位为块。代码注释、界面文字与提示词中表示该单位时统一写「块」，
//  不得写成「段」，段为其下一层。
//  界面上的「3 段」写法正确（块由 3 段组成，见 block.parts）。
//
//  ── 切分方式 ─────────────────────────────────────────────
//  原先按 10 分钟整点切分再按相似度合并，边界固定于钟表时刻，
//  同一事项可能被拆分到两个块中。
//
//  现在边界依据内容确定，分四步：
//    ① 时间片  每条记录的时长（扣除离开时间）
//    ② 段      相邻且目标相同的内容合并（同程序 + 同清洗标题）
//    ③ 块      其他目标连续停留达到 keepS（默认 120 秒）时视为切换；
//              未达到的作为插曲并入当前块，计为成分
//    ④ 一瞥    短于 glanceS（默认 10 秒）的段单独标记
//
//  两条时间线之间的断开阈值为 breakS（默认 10 分钟）。
// ============================================================================

import { normApp } from '../../shared/app-name.mjs';

export const DEFAULTS = {
  // 单条记录的最大时长：休眠或卡顿会使相邻记录相隔数小时，
  // 不设上限时该时长会全部计入当时的窗口。
  // 必须大于 collect.mjs 的 AWAY_BEAT_S（无输入时的心跳间隔，180 秒）：
  // 否则无输入期间的心跳片会被判定为断档，导致「无输入」被统计为「无记录」。
  // 实际睡眠时长（数小时）远超该值，仍按断档处理。
  maxSliceS: 200,
  joinGapS:  90,    // 同一目标间隔超过该值时视为两段
  glanceS:   10,    // 短于该值的段记为一瞥
  keepS:     120,   // 目标连续停留达到该值时才视为切换事项
  breakS:    600,   // 空档超过该值时时间线断开
  holeS:     60,    // 无记录超过该值时在图上标记「无记录」

  awaySec:   60,    // 空闲超过该值视为无输入状态。
                    // 键盘、鼠标与滚轮均计为输入，60 秒无输入即为实际离开。
                    // 该值依据实测确定：按 60 秒计算时，「在电脑前」与 Timeslicer 的
                    // WORK HOURS 逐分钟一致；按 120 秒计算会多出约 33 分钟，
                    // 对应接水、看手机等短暂离开。修改该值前需按同一方法核对。
  minCover:  0.1,   // 窗口占屏比低于该值时视为短暂浮层，不计入
  ignoreApps: ['LockApp', 'LogonUI', 'SearchHost', 'SearchApp',
               'ShellExperienceHost', 'ShellHost', 'StartMenuExperienceHost'],
};

// 合并参数时跳过 undefined：否则 { keepS: undefined } 会将默认值覆盖为 undefined，
// 比较结果恒为 false，表现为单日仅切出一个块。
// 该类错误不会报错，仅在结果上体现，因此在源头处理。
function withDefaults(opts) {
  const o = { ...DEFAULTS };
  for (const [k, v] of Object.entries(opts || {})) if (v !== undefined) o[k] = v;
  return o;
}

// ---------------------------------------------------------------------------
// 标题归一化：标题变化不应视为目标切换
// ---------------------------------------------------------------------------
export function cleanTitle(title, desc) {
  let t = title || '';
  t = t.replace(/\s*和另外\s*\d+\s*个页面/g, '');        // Edge：标签页数量变化
  t = t.replace(/\s*-\s*[^-]{1,24}\s*-\s*(Microsoft\s*Edge|Google\s*Chrome|Mozilla\s*Firefox)\s*$/i, '');
  if (desc) {
    const suf = ' - ' + desc;
    if (t.endsWith(suf)) t = t.slice(0, -suf.length);    // 去除「xxx - Visual Studio Code」后缀
  }
  // 开头的装饰字符必须去除（终端转圈符 ◐◑✳、记事本未保存圆点）。
  // 这些字符持续变化，不去除会导致同一窗口每秒生成新段，且会占用
  // 发送给 AI 的成分名额。
  // desktop/window-judge.mjs 的 windowKey 已执行该处理。
  t = t.replace(/^[^\p{L}\p{N}]+/u, '');
  return t.trim() || '(无标题)';
}

/**
 * 判断浏览器情节的标题是否为空，为空时一律记为中性。
 *
 * 空标题记录集中于新建标签页、页面加载中与标签页切换瞬间，通常持续数秒。
 * 无法识别页面时，不推断为工作或分心。
 * 该规则仅适用于浏览器进程；桌面窗口的空标题由进程类别兜底。
 */
export function isBlankBrowserTitle(title) {
  const t = String(title == null ? '' : title).trim();
  // cleanTitle 会去除开头的括号字符，因此此处使用正则匹配而非整串相等判断。
  return !t || /^[（(]?(无标题|未知)[）)]?$/.test(t);
}

/**
 * 浏览器窗口标题归一：去除「和另外 N 个页面」「- 个人 - Microsoft Edge」与首尾空格。
 *
 * 仅用于采集落盘的原始标题，由 collect.mjs 在写盘前调用。
 * 与 cleanTitle 分开：后者还处理装饰字符并将空标题写为「(无标题)」，
 * 属于切块与判定口径，不修改原始记录内容；此处仅清理用户可见的后缀。
 * 非浏览器进程原样返回。
 */
export function cleanBrowserTitle(app, title) {
  const a = normApp(app);
  const t = String(title == null ? '' : title);
  if (!/^(msedge|chrome|firefox|brave|opera)$/.test(a)) return t;
  return t
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s*和另外\s*\d+\s*个页面/g, '')
    .replace(/\s*-\s*[^-]{1,24}\s*-\s*(Microsoft\s*Edge|Google\s*Chrome|Mozilla\s*Firefox|Brave)\s*$/i, '')
    .replace(/\s*-\s*(Microsoft\s*Edge|Google\s*Chrome|Mozilla\s*Firefox|Brave)\s*$/i, '')
    .trim();
}

function overlapSec(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)) / 1000;
}

// ---------------------------------------------------------------------------
// 计算无输入区间
//
//  区间起点由最后一次真实输入时刻倒推确定，而非直接取 idle 较大的采样点。
//  检测存在延迟，离开后的这段时间未产生输入，不应计入使用时长。
//
//  阈值为 awaySec（默认 60 秒）。该方法仅判断键盘与鼠标输入，
//  无法判断用户是否在观看屏幕。
// ---------------------------------------------------------------------------
export function computeAway(recs, opts = {}) {
  const { awaySec } = withDefaults(opts);
  const away = [];
  let open = null;

  for (const r of recs) {
    const idle = typeof r.idle_s === 'number' ? r.idle_s : 0;
    const lastInputAt = r.scrapeAt - idle * 1000;      // 最后一次实际输入的时刻
    const isAway = idle >= awaySec;

    if (isAway && open === null) {
      open = { start: lastInputAt, end: null };
    } else if (!isAway && open !== null) {
      open.end = lastInputAt;
      if (open.end > open.start) away.push(open);
      open = null;
    }
  }
  if (open) {                                     // 离开状态持续至记录结束
    open.end = recs[recs.length - 1].scrapeAt;
    if (open.end > open.start) away.push(open);
  }

  away.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const a of away) {
    const last = merged[merged.length - 1];
    if (last && a.start <= last.end) last.end = Math.max(last.end, a.end);
    else merged.push({ start: a.start, end: a.end });
  }
  return merged;
}

// Foxus 自身窗口：计为工作并计入在电脑前时间。
// 该窗口不进入 slices/spans/blocks（避免影响判定与标签），仅单独统计时长，
// 由 build() 计入 effSec 与工作时长，并在时间线中绘制「Foxus 自己」条带。
function selfWindowStats(recs, o, away) {
  let real = 0, sec = 0;
  const bands = [];
  for (let i = 0; i < recs.length - 1; i++) {
    const cur = recs[i], nxt = recs[i + 1];
    if (!isSelfWindow(cur)) continue;
    const d = (nxt.scrapeAt - cur.scrapeAt) / 1000;
    if (d <= 0 || d > o.maxSliceS) continue;
    // 已按占屏比或锁屏程序判定为噪音时不重复计算
    if (o.ignoreApps.includes(cur.app)) continue;
    if (typeof cur.cover === 'number' && cur.cover < o.minCover) continue;
    real += d;
    let sub = 0;
    for (const a of away) sub += overlapSec(cur.scrapeAt, nxt.scrapeAt, a.start, a.end);
    sub = Math.min(sub, d);
    sec += d - sub;
    const last = bands[bands.length - 1];
    if (last && cur.scrapeAt - last.end <= o.joinGapS * 1000) last.end = nxt.scrapeAt;
    else bands.push({ start: cur.scrapeAt, end: nxt.scrapeAt });
  }
  return { real, sec, bands };
}

// 判断记录是否为噪音（系统浮层、隐藏窗口、外壳或自身窗口等）
export function isNoise(rec, opts = {}) {
  const o = withDefaults(opts);
  if (o.ignoreApps.includes(rec.app)) return true;
  if (typeof rec.cover === 'number' && rec.cover < o.minCover) return true;
  if (isShellOrSelf(rec)) return true;
  return false;
}

/**
 * 判断是否为桌面外壳、Alt-Tab 或 Foxus 自身窗口，这些窗口不计入 Day。
 *
 * 该判断属于 Day 的统计噪音过滤，不是拦截规则；拦截侧的权威判据为
 * observers/desktop/identify.mjs 的 isSelfWindow（同时比较可执行文件路径）。
 * 此处仅使用记录中的 app 与 title 字段，避免将工具界面计入工作。
 * 不能整体排除 explorer：文件资源管理器属于正常窗口，仅排除
 * 无标题的 explorer（桌面）、Program Manager（桌面）与「任务切换」（Alt-Tab）；
 * 这些窗口占屏比可达 1，无法由 cover 过滤识别。
 */
/**
 * 仅判断是否为 Foxus 自身窗口。
 *
 * 与 isShellOrSelf 分开：外壳与桌面的时间计入系统浮层，
 * Foxus 自身的时间计为工作并计入在电脑前时间（见 build() 的 selfSec）。
 * 该函数不参与 SEG_FP（仅 makeSlices、makeSpans、makeBlocks 的源码进入指纹），
 * 修改后不会使历史标签失效。
 */
function isSelfWindow(rec) {
  const app = normApp(rec.app);
  const title = String(rec.title || '').trim();
  // 兼容旧名称窗口，相关历史记录已过保留期。
  return (app === 'electron' || app === 'foxus' || app === 'foxus-desktop')
    && (title === 'foxus-desktop' || /^Foxus($|[：: ])/.test(title));
}

function isShellOrSelf(rec) {
  const app = normApp(rec.app);
  const title = String(rec.title || '').trim();
  if (app === 'explorer'
      && (!title || title === 'Program Manager' || title === '任务切换')) return true;
  return isSelfWindow(rec);
}

// ---------------------------------------------------------------------------
// ① 时间片：每条记录的时长 = 它到下一条之间，再扣掉落在离开区间里的部分
//
//  同时将未计入「在电脑前」的时间按原因分类累加：人不在合计需要由多项组成，
//  缺少任一项都无法准确表达（见 build()）。
// ---------------------------------------------------------------------------
function makeSlices(recs, o, away) {
  const slices = [];
  let noiseCount = 0, gapCount = 0;
  let lockSec = 0, popupSec = 0, gapSec = 0;

  for (let i = 0; i < recs.length - 1; i++) {
    const cur = recs[i], nxt = recs[i + 1];
    const real = (nxt.scrapeAt - cur.scrapeAt) / 1000;
    if (real <= 0) continue;
    if (real > o.maxSliceS) { gapCount++; gapSec += real; continue; }   // 断档：不计入任何目标
    if (isNoise(cur, o)) {
      noiseCount++;
      // 锁屏与系统界面、短暂浮层需分别统计：前者表示用户不在，
      // 后者可能用户仍在，仅焦点被抢占；合并会高估无输入时长。
      if (o.ignoreApps.includes(cur.app)) lockSec += real;
      else popupSec += real;
      continue;
    }

    let sub = 0;
    for (const a of away) sub += overlapSec(cur.scrapeAt, nxt.scrapeAt, a.start, a.end);
    sub = Math.min(sub, real);

    slices.push({
      // slice 为内存派生对象，字段名为 ts，取值来自采集记录的 scrapeAt。
      ts: cur.scrapeAt,
      real,                                     // 壁钟时长（用于绘图定位）
      sec: real - sub,                          // 有效时长（用于统计）
      app: cur.app || '(未知)',
      title: cleanTitle(cur.title, cur.desc),
    });
  }
  return { slices, noiseCount, gapCount, lockSec, popupSec, gapSec };
}

// ---------------------------------------------------------------------------
// ② 段：相邻的同目标合并
// ---------------------------------------------------------------------------
export function makeSpans(slices, o) {
  const spans = [];
  for (const s of slices) {
    const key = s.app + '\u0000' + s.title;
    const last = spans[spans.length - 1];
    const gapMs = last ? s.ts - last.endTs : Infinity;

    if (last && last.key === key && gapMs <= o.joinGapS * 1000) {
      last.endTs = s.ts + s.real * 1000;
      last.sec  += s.sec;
      last.real += s.real;
      last.n++;
    } else {
      spans.push({ key, app: s.app, title: s.title,
                   startTs: s.ts, endTs: s.ts + s.real * 1000,
                   sec: s.sec, real: s.real, n: 1 });
    }
  }
  // 两点注意：
  //   ① 按整段时长计算，不能仅按第一片：首片可能仅数秒，整段可达十余分钟。
  //   ② 使用 sec（在电脑前时间）而非 real（壁钟时长）：12 秒的段中若 11 秒无输入，
  //      按 real 判断不构成一瞥，但实际有效时间仅 1 秒。
  for (const sp of spans) sp.glance = sp.sec < o.glanceS;
  return spans;
}

// ---------------------------------------------------------------------------
// ③ 块
//
//  规则：新目标后续连续停留达到 keepS 秒时才切分；
//  未达到的作为插曲并入当前块，计为成分。
//
//  该规则同时处理两种情况：
//    · 同一任务内在多个程序间切换时不会被切碎
//    · 实际切换事项且持续数分钟时正常切分
// ---------------------------------------------------------------------------
export function makeBlocks(spans, o) {
  const blocks = [];
  let cur = null;

  const blank = sp => ({
    key: sp.key, app: sp.app, title: sp.title,
    startTs: sp.startTs, endTs: sp.endTs,
    parts: [], items: new Map(), appSec: new Map(),
    real: 0, eff: 0, glanceEff: 0,
  });

  const absorb = (b, sp) => {
    b.parts.push(sp);
    b.startTs = Math.min(b.startTs, sp.startTs);
    b.endTs   = Math.max(b.endTs,   sp.endTs);
    b.real += sp.real;
    b.eff  += sp.sec;
    if (sp.glance) b.glanceEff += sp.sec;

    const k = sp.app + '\u0000' + sp.title;
    const it = b.items.get(k) || { app: sp.app, title: sp.title, sec: 0, glance: true };
    it.sec += sp.sec;
    if (!sp.glance) it.glance = false;   // 任一段非一瞥时，该项不计为一瞥
    b.items.set(k, it);
    b.appSec.set(sp.app, (b.appSec.get(sp.app) || 0) + sp.sec);
  };

  // 块的主导目标：停留时间最长的目标
  const dominant = b => {
    let best = null, bestSec = -1;
    for (const [k, v] of b.items) if (v.sec > bestSec) { bestSec = v.sec; best = k; }
    return best;
  };

  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i];

    if (cur && sp.startTs - cur.endTs > o.breakS * 1000) {   // 空档超过阈值：断开
      blocks.push(cur);
      cur = null;
    }
    if (!cur) { cur = blank(sp); absorb(cur, sp); continue; }

    if (sp.key === dominant(cur)) { absorb(cur, sp); continue; }

    // 新目标：计算其后续连续停留时长。
    // 使用 sec（在电脑前时间）而非 real（壁钟时长）：
    // 否则无输入期间也会累计达到门槛，产生无效块。
    let run = sp.sec;
    for (let j = i + 1; j < spans.length && spans[j].key === sp.key; j++) {
      if (spans[j].startTs - spans[j - 1].endTs > o.breakS * 1000) break;
      run += spans[j].sec;
    }

    if (run >= o.keepS) {                                    // 达到门槛：切分
      blocks.push(cur);
      cur = blank(sp);
      absorb(cur, sp);
    } else {                                                 // 未达到门槛：并入当前块作为成分
      absorb(cur, sp);
    }
  }
  if (cur) blocks.push(cur);

  for (const b of blocks) {
    const k = dominant(b);
    const it = k ? b.items.get(k) : null;
    b.mainApp   = it ? it.app : '(无)';
    b.mainTitle = it ? it.title : '';
    // 主目标键（app + 标题），延续机制据此判断是否属于同一事项；
    // 直接导出，避免调用方重复遍历 items。
    b.mainKey   = k;
    b.span = (b.endTs - b.startTs) / 1000;
    // 主目标在块内的占比。
    // 占比较低表示块内包含多项活动，单一名称无法覆盖全部内容，界面可据此标记为混合。
    b.dominantShare = (b.eff > 0 && it) ? it.sec / b.eff : 1;
  }
  return blocks;
}

/* ── 切块逻辑的指纹 ────────────────────────────────────────────────────
 *
 * 用于标签有效性判断（labels.mjs 的 sameSeg 比对）。
 *
 * 标签按块开始时刻索引。切块逻辑变更（清洗规则、时间片上限、合并门槛等）
 * 会改变块边界，新块开始时刻可能与旧标签键相同，导致旧标签关联到内容不同的块，
 * 且因其带有标签而不再重判。该错误不会显式报错。
 *
 * 指纹计算源码文本（fn.toString()），修改注释同样会使其变化；
 * 宁可多作废一次，也不遗漏。
 * 该指纹当前仅作记录（sameSeg 恒为真），新规则只作用于新数据；
 * 标签与块的对应关系由 /api/labels 的起点与终点校验保证。
 * 不能导入 shared/ai-client.mjs 的 shortHash：本文件会被 server.mjs 内联进网页
 * （__SEGMENT__），该导入链会将 fs 引入浏览器环境并导致页面异常。
 * 因此此处自带哈希实现，保持纯函数。
 */
function fpHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export const SEG_FP = fpHash([
  JSON.stringify(DEFAULTS),
  cleanTitle.toString(),
  makeSlices.toString(),
  makeSpans.toString(),
  makeBlocks.toString(),
].join('|'));

// ---------------------------------------------------------------------------
// 全流程
// ---------------------------------------------------------------------------
export function build(recs, opts = {}) {
  const o = withDefaults(opts);
  const away = computeAway(recs, o);
  const { slices, noiseCount, gapCount, lockSec, popupSec, gapSec } = makeSlices(recs, o, away);
  const self = selfWindowStats(recs, o, away);
  // 有效时长为 0 的切片不进入段（在调用处过滤，不写入 makeSpans）。
  // 无输入期间采集器仍会定期写入记录（app 为空、idle 增长、real 为 180 秒、sec 为 0），
  // 合并后会形成较长的未知程序段并将块 endTs 延长至离开之后。
  // 必须在此处过滤而非修改 makeSpans：其源码参与 SEG_FP 指纹，
  // 修改会使全部标签失效并触发全量重判。
  const spans  = makeSpans(slices.filter(s => s.sec > 0), o);
  const blocks = makeBlocks(spans, o);

  // 图上标记区域：无输入与无记录
  const holes = [];
  for (const a of away) holes.push({ start: a.start, end: a.end, kind: 'away' });
  // 「无记录」必须基于原始记录计算，不能使用过滤后的 slices：
  // 被跳过的噪音会在 slices 中形成空档，连续浮层累计超过 holeS 时会被误标为无记录。
  // 同时扣除无输入区间，避免重复标记。
  for (let i = 0; i < recs.length - 1; i++) {
    let segs = [{ start: recs[i].scrapeAt, end: recs[i + 1].scrapeAt }];
    for (const a of away) {
      const next = [];
      for (const g of segs) {
        if (a.end <= g.start || a.start >= g.end) { next.push(g); continue; }
        if (a.start > g.start) next.push({ start: g.start, end: a.start });
        if (a.end < g.end) next.push({ start: a.end, end: g.end });
      }
      segs = next;
    }
    for (const g of segs) {
      if (g.end - g.start >= o.holeS * 1000) holes.push({ start: g.start, end: g.end, kind: 'gap' });
    }
  }
  // Foxus 自身条带：与无输入、无记录区域区分显示。
  for (const b of self.bands) holes.push({ start: b.start, end: b.end, kind: 'self' });
  holes.sort((a, b) => a.start - b.start);

  // Foxus 自身窗口计入在电脑前时间与工作时长。
  // 该窗口不在 slices 中，此处单独累加；popupOnlySec 用于区分实际浮层。
  const wallSec = slices.reduce((a, s) => a + s.real, 0) + self.real;
  const effSec  = slices.reduce((a, s) => a + s.sec, 0) + self.sec;

  // -------------------------------------------------------------------------
  // 「人不在」= 无输入 + 锁屏 + 无记录 + 抢焦点浮层
  //
  //  各项需累加统计，单独使用任一项都会遗漏：仅使用 wallSec - effSec
  //  只覆盖无输入部分，会使休眠时段在界面上不显示。
  //
  //  各项合计等于当天跨度，因此也可表示为：人不在 = 跨度 − 在电脑前。
  //  spanSec 为当天首条记录至末条记录的时长，不是 24 小时；
  //  电脑整夜未关时，该时段同样计入跨度与人不在。
  // -------------------------------------------------------------------------
  const spanSec = recs.length > 1 ? (recs[recs.length - 1].scrapeAt - recs[0].scrapeAt) / 1000 : 0;
  const awaySec = wallSec - effSec;          // 有记录但无输入
  const notHereSec = spanSec - effSec;       // 人不在合计（等于以下各项之和）
  // 系统浮层 = 锁屏 + 抢焦点浮层 + 未归类余量。
  // 使用差值计算，确保无输入、系统浮层、断档三项之和等于人不在合计。
  const overlaySec = Math.max(0, notHereSec - awaySec - gapSec);

  return { opts: o, away, holes, slices, spans, blocks,
           wallSec, effSec, spanSec, notHereSec, noiseCount, gapCount,
           awaySec, overlaySec, lockSec, popupSec,
           popupOnlySec: Math.max(0, popupSec - self.real),
           selfSec: self.sec, selfRealSec: self.real, selfBands: self.bands,
           sleepSec: gapSec };
}

// ---------------------------------------------------------------------------
// 四分类汇总：工作 / 分心 / 休息 / 断档（含未判）
//
//  供时间线右侧「合计」卡使用。页面与测试均调用该实现，不另行实现。
//
//  输入：
//    blocks  build().blocks
//    labelOf (block) => 标签对象或 null（使用 workShare / neutralShare）
//    totals  build() 的返回值（使用 effSec / spanSec / awaySec / lockSec / popupSec / sleepSec）
//
//  口径：
//    工作 = Σ 块.eff × workShare
//    中性 = Σ 块.eff × neutralShare
//    分心 = 有成分部分中工作和中性之外的时长
//    休息 = 无输入 + 锁屏 + 浮层              ← 人不在中不含断档
//    断档 = 相邻片间隔过久（休眠或采集器停止），该时段没有记录
//    未判 = 尚未判定的块，以及不含成分字段的旧格式标签
//
//  workAll = 工作 + 中性，表示旧口径的工作时长。
//  五项之和等于当天跨度（spanSec），保证色条完整。
//  「分心」的基数仅为有成分的块（covered），否则未判块会整体计入分心。
//  该函数为独立实现，不得并入 cleanTitle / makeSlices / makeSpans / makeBlocks：
//  上述函数的源码参与 SEG_FP 指纹，修改会使全部标签失效并触发全量重判。
// ---------------------------------------------------------------------------
export function summarize(blocks, labelOf, totals) {
  let work = 0, neutral = 0, fun = 0, covered = 0, unknown = 0;
  for (const b of blocks) {
    const l = labelOf ? labelOf(b) : null;
    if (!l || l.workShare == null) { unknown += b.eff; continue; }   // 无成分：未判
    covered += b.eff;
    const w = b.eff * (Number(l.workShare) || 0);
    const n = b.eff * (Number(l.neutralShare) || 0);
    work += w;
    neutral += n;
    // 新标签可能包含 funShare 与 unknownShare（按秒数计算），
    // 可明确未分类时长。旧标签缺少这两个字段，按剩余时长计为分心。
    if (l.funShare != null) {
      fun += b.eff * (Number(l.funShare) || 0);
      unknown += b.eff * (Number(l.unknownShare) || 0);
    } else {
      fun += Math.max(0, b.eff - w - n);
    }
  }
  const effSec = totals && typeof totals.effSec === 'number'
    ? totals.effSec : covered + unknown;
  // Foxus 自身时间计入工作。该时长不在 blocks 中，
  // 单独累加至 work，累加后各项之和仍等于跨度。
  const selfSec = (totals && Number(totals.selfSec)) || 0;
  work += selfSec;
  const workAll = work + neutral;          // 工作与中性之和，对应旧口径的工作时间
  return {
    // covered 为有类别的时长（工作、中性、分心），unknown 单独统计
    work, neutral, covered: work + neutral + fun, unknown, workAll, fun,
    // 断档（休眠或采集器停止）计入休息，不单独成档。
    // 色条分为三段：工作、分心、休息，另有未判。
    // gap 单独返回，仅用于提示文字说明无记录时长，不占独立档位。
    // 休息 = 人不在合计（无输入、系统浮层、断档），不含 Foxus 自身时间。
    // 使用 build 计算的 notHereSec，保证其与在电脑前时间之和等于跨度。
    rest: (totals.notHereSec != null)
        ? totals.notHereSec
        : ((totals.awaySec || 0) + (totals.lockSec || 0)
           + (totals.popupSec || 0) + (totals.sleepSec || 0)),
    gap:  totals.sleepSec || 0,
    effSec,
    spanSec: totals.spanSec || 0,
  };
}

/**
 * 实时口径汇总。
 *
 * 与 summarize 的区别：无标签的块不再整体计为未分类，
 * 而是按情节继承的类别折算（resolve() 返回每块各类秒数）。
 * 同一时段由此得到两种数值：
 *   · 模型口径（summarize）：仅使用已判定结论，权威但未判块为空；
 *   · 实时口径（本函数）：未判块按已知类别折算，数值更完整但包含推算。
 *
 * 两种口径的分母均取自 totals（休息、离开、跨度同一套），不另行计算，
 * 否则切换视图时数值会变化。
 * 该函数与 summarize 相同，不参与 SEG_FP 源码指纹。
 *
 * @param blocks   块（可包含 open 段）
 * @param resolve  (block) => {work,neutral,fun,unknown}（秒）；返回 null 表示无依据
 * @param totals   build() 的 totals（使用 selfSec 与 effSec）
 */
export function summarizeRealtime(blocks, resolve, totals) {
  let work = 0, neutral = 0, fun = 0, unclassified = 0;
  for (const b of blocks) {
    const eff = Math.max(0, Number(b && b.eff) || 0);
    const k = resolve ? resolve(b) : null;
    if (!k) { unclassified += eff; continue; }
    const w = Number(k.work) || 0, n = Number(k.neutral) || 0, f = Number(k.fun) || 0;
    work += w; neutral += n; fun += f;
    const u = Number(k.unknown);
    unclassified += Number.isFinite(u) ? Math.max(0, u) : Math.max(0, eff - w - n - f);
  }
  // Foxus 自身时间计入工作（与 summarize 一致）
  const selfSec = (totals && Number(totals.selfSec)) || 0;
  work += selfSec;
  const effSec = (totals && typeof totals.effSec === 'number')
    ? totals.effSec : (work + neutral + fun + unclassified);
  return { work, neutral, fun, unclassified, covered: work + neutral + fun, effSec,
           spanSec: (totals && totals.spanSec) || 0 };
}

// ---------------------------------------------------------------------------
//  情节（episode）：判定与展示使用的分组，不是新增的采集层
//
//  情节由段派生，规则为：同一目标（程序 + 清洗标题）间隔不超过 5 分钟时
//  属于同一情节。
//
//  情节保留自身目标与秒数，不做折叠。
//  情节不替代「段、块、项」术语：块仍由段组成，项仍是发送至 AI 的聚合。
//  情节是「连续时间内的同一事项」的最小分组，用于逐条定类别。
//  所有情节秒数之和等于 block.eff。验收脚本见 dev/episodes.mjs。
//  纯函数：不读文件、不操作 DOM。
// ---------------------------------------------------------------------------
export const EP_GAP_S = 300;     // 同目标隔开多久以内算同一个情节（秒）
// 判定归属情节时起点前移的容差（毫秒）。
// 采集层与判定层为独立采样器：Day 与桌面端时间戳相差数百毫秒且顺序不固定，
// 严格区间 [startTs, endTs) 会丢弃早于 Day 起点的判定。
// 2 秒大于两个采样间隔（500 毫秒与 1 秒），且小于窗口切换的时间尺度。
export const EP_EV_TOL_MS = 2000;

/**
 * 反向回填的时间窗。
 *
 * 扩展在首页或信息流上常写入「暂不判断（no-topic）」，没有分数与结论；
 * 同一站点稍后阅读的文章可能产生明确结论。
 * 允许使用同一 host、稍后 30 分钟内的结论回填前面的记录。
 * 时间窗取 30 分钟，更长时不再视为同一次站点访问。
 */







/**
 * 浏览器窗口标题 → 当前标签页标题。
 *
 * Edge 与 Chrome 在存在多个标签页时将窗口标题写成
 * 「DeepSeek 开放平台 和另外 10 个页面 - 个人 - Microsoft Edge」，
 * 扩展上报的页面标题仅为「DeepSeek 开放平台」。
 * 归属比较前需去除「和另外 N 个页面」与「- 个人 - 浏览器名」后缀。
 * 网页归属使用 URL 与标题两项依据（见 link.mjs 的 linkPage），标题归一为第二项。
 */
export function pageTitleKey(t) {
  let s = String(t == null ? '' : t).replace(/[​-‍﻿]/g, '');
  s = s.replace(/\s*(?:和另外|and)\s*\d+\s*(?:个页面|more\s+pages?)\s*/i, ' ');
  s = s.replace(/\s*[-–—]\s*[^-–—]{1,24}\s*[-–—]\s*(Microsoft\s*Edge|Google\s*Chrome|Mozilla\s*Firefox|Brave)\s*$/i, '');
  s = s.replace(/\s*[-–—]\s*(Microsoft\s*Edge|Google\s*Chrome|Mozilla\s*Firefox|Brave)\s*$/i, '');
  return cleanTitle(s).trim().toLowerCase();
}









/**
 * 可见会话 ±2 分钟补漏。
 *
 * 情节窗口内没有可继承的网页判定时，使用可见片段匹配同一页面
 * 稍早或稍晚的判定。约束如下，需同时满足：
 *   · 片段标题归一后与情节标题相同；标题不匹配时，仅在情节自身区间
 *     （ranges；单段情节使用 startTs 至 endTs）内查找重叠片段，不使用合并后的包络；
 *   · 判定域名必须匹配这些片段的域名；
 *   · 判定时刻位于该片段的 [start − 2 分钟, end + 2 分钟] 内。
 * 不满足时返回 null，交由后续处理。
 */
export const EP_VIS_TOL_MS = 2 * 60 * 1000;




// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
// 域名与地址归一（网页归属共用）
export const urlKey = u => String(u || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
