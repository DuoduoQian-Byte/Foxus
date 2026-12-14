#!/usr/bin/env node
// ============================================================================
//  前台窗口采集器
//
//  每 500 毫秒读取一次系统的最前台窗口，并将结果按天追加到 data/YYYY-MM-DD.jsonl。
//  仅读取系统信息，不写入其他位置，不联网。
//
//  不逐次写入的原因：
//    500 毫秒写一条会产生大量重复记录。采集器仅在内容变化时写入，
//    并每 30 秒补充一条心跳记录，否则用户离开电脑期间没有记录，无法计算空闲时间。
//
//  用法：node collect.mjs [--poll 500] [--heartbeat 30] [--out data]
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
// 标题清洗与切块层使用同一实现：终端转圈字符每秒变化，
// 使用原始标题判断内容变化会每秒写入一条记录；清洗后比较可排除动画带来的变化。
import { cleanTitle, cleanBrowserTitle } from './segment.mjs';
// 休眠（判定引擎关闭）时不采集前台：开关从设置现读（自带 1 秒缓存），
// 用户切换运行模式后 1 秒内生效，无需重启采集器。
import { readSettings } from '../../shared/settings.mjs';

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv;
const argVal = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};

const POLL_MS      = Number(argVal('poll', 500));        // 系统轮询间隔
const HEARTBEAT_S  = Number(argVal('heartbeat', 30));    // 无变化时的最小记录间隔
const AWAY_S       = Number(argVal('away', 60));         // 空闲达到该值时视为人不在工作，须与 segment.mjs 的 awaySec 一致
const AWAY_BEAT_S  = Number(argVal('away-beat', 180));   // 人不在时的心跳间隔
const DEBOUNCE_MS  = 100;                                // 标题变化后的稳定等待时间
const FLUSH_MS     = 1000;                               // 写盘间隔
const WARMUP_S     = Number(argVal('warmup', 3));        // 启动后的等待时间，使启动窗口退到后台

const OUT_DIR = String(argVal('out', '') || '').trim()
  ? (path.isAbsolute(argVal('out', '')) ? argVal('out', '')
    : path.join(import.meta.dirname, argVal('out', '')))
  : dataPath('observers/day/data');

// ---------------------------------------------------------------------------
// 找出这台机器能用的后端
// ---------------------------------------------------------------------------
let backend;
try {
  backend = await import(`../../shared/backends/${process.platform}.mjs`);
} catch (e) {
  console.error('');
  console.error('  这个系统还没有采集后端：' + process.platform);
  console.error('  （目前只写了 Windows 的 backends/win32.mjs。）');
  console.error('');
  process.exit(1);
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
const utf8 = 'utf8';

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 内容变化的判据不包含 idle_s：该值持续增长，纳入后每次采样都会视为变化。
// 标题使用清洗后的值：终端转圈与未保存标记等装饰字符每秒变化，
// 使用原始标题会使采集器每秒写入。此类记录还会持续推进块的 endTs，
// 导致「90 秒无新记录」无法成立，块无法按 settleSeconds 结束。
// 清洗规则与切块层共用。
function identity(s) {
  return [s.app, cleanTitle(s.title, s.desc), s.cls, s.hwnd, s.min, s.max, s.cover,
          s.x, s.y, s.w, s.h, s.mon_x, s.mon_w].join('\u0000');
}

let buffer = [];
let written = 0;
let lastWritten = null;
let lastWriteAt = 0;
let lastAway = false;
let lastFile = '';
let stopping = false;

function toLine(s, now) {
  const d = new Date(now);
  const p = n => String(n).padStart(2, '0');
  const o = {
    t: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
       + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`,
    // 采集时刻字段名为 scrapeAt，旧字段别名已移除。
    scrapeAt: now,
    ...s,
  };
  // 零宽字符在采集阶段即去除：Edge 会在「Microsoft」与「Edge」之间插入 U+200B，
  // 而 cleanTitle 的浏览器后缀正则使用 Microsoft\s*Edge，\s 不匹配零宽字符，
  // 导致规则无法命中。
  // 不修改 cleanTitle 的原因：SEG_FP（切块指纹）包含 cleanTitle 的源码文本，
  // 修改会使历史标签全部失效并触发全量重判。
  // 在此处理仅影响新采集的记录，历史数据保持不变。
  if (typeof o.title === 'string') {
    o.title = o.title.replace(/[\u200B-\u200D\uFEFF]/g, '');
    // 浏览器窗口标题落盘前去除「和另外 N 个页面」「- 个人 - Microsoft Edge」及首尾空格，
    // 仅影响新采集的记录，历史记录保持不变。
    o.title = cleanBrowserTitle(o.app, o.title);
  }
  return JSON.stringify(o);
}

function push(s, now) {
  buffer.push(toLine(s, now));
  lastWritten = s;
  lastWriteAt = now;
}

// 写盘失败时的最大缓存条数，防止磁盘故障导致内存占用过高
const MAX_BUFFER_LINES = 20000;

function flush() {
  if (!buffer.length) return;
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const file = path.join(OUT_DIR, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`);
  try {
    fs.appendFileSync(file, buffer.join('\n') + '\n', utf8);
    written += buffer.length;
    if (file !== lastFile) { console.log('  → 写入 ' + file); lastFile = file; }
    buffer = [];
  } catch (e) {
    // 写盘失败时不得清空缓存：清空后采集器继续运行但该段记录永久丢失。
    // 保留缓存，等待下次 flush 重试。
    console.error('  写盘失败（' + buffer.length + ' 条暂存着，下次重试）：' + e.message);
    if (buffer.length > MAX_BUFFER_LINES) {
      const dropped = buffer.length - MAX_BUFFER_LINES;
      buffer = buffer.slice(-MAX_BUFFER_LINES);
      console.error('  暂存条数超过上限，丢弃最旧的 ' + dropped + ' 条');
    }
  }
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  flush();
  console.log('');
  console.log('  已停止，本次共记录 ' + written + ' 条。');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------
console.log('');
console.log('  前台窗口采集器（' + backend.name + ' 后端）');
console.log('  每 ' + POLL_MS + ' 毫秒看一次，内容变了才记，没变每 ' + HEARTBEAT_S + ' 秒补一条');
console.log('  →  ' + OUT_DIR);
console.log('  关掉这个窗口即停止。可以最小化，不影响记录。');
console.log('');
console.log('  等待 ' + WARMUP_S + ' 秒后开始记录……');
await sleep(WARMUP_S * 1000);

const flushTimer = setInterval(flush, FLUSH_MS);

let errors = 0;
// 休眠期间不读前台、不写记录、不发心跳；恢复后从当前窗口重新记录。
let dormant = false;
while (!stopping) {
  const t0 = Date.now();
  if (readSettings().observeOn === false) {
    if (!dormant) {
      dormant = true;
      flush();                 // 已缓冲的记录先落盘
      lastWritten = null;      // 恢复后的第一条立即写入
      lastAway = false;
      console.log('  休眠中：暂停前台采集，恢复运行模式后继续');
    }
    await sleep(POLL_MS);
    continue;
  }
  if (dormant) {
    dormant = false;
    console.log('  已恢复运行模式：继续采集前台窗口');
  }
  let s;
  try {
    s = backend.sample();
    errors = 0;
  } catch (e) {
    if (++errors <= 3) console.error('  采这一条失败了，跳过：' + e.message);
    await sleep(POLL_MS);
    continue;
  }

  const away = (s.idle_s ?? 0) >= AWAY_S;
  const backAgain = lastAway && !away;                  // 状态由人不在变为人在
  const changed = !lastWritten || identity(lastWritten) !== identity(s);

  if (changed) {
    // 标题可能频繁变化，等待后再确认是否稳定
    await sleep(DEBOUNCE_MS);
    let s2;
    try { s2 = backend.sample(); } catch { s2 = s; }
    if (identity(s2) !== identity(s)) {
      await sleep(Math.max(0, POLL_MS - DEBOUNCE_MS));
      continue;                                          // 仍在变化，等待下一轮
    }
    push(s2, Date.now());
  } else if (backAgain) {
    push(s, t0);                                         // 人已回来，立即记录，离开区间结束
  } else {
    const beatMs = (away ? AWAY_BEAT_S : HEARTBEAT_S) * 1000;
    if (t0 - lastWriteAt >= beatMs) push(s, t0);
  }

  lastAway = away;
  await sleep(Math.max(0, POLL_MS - (Date.now() - t0)));
}

clearInterval(flushTimer);
shutdown();
