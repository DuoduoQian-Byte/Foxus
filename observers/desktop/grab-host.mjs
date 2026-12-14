// ============================================================================
//  抓屏宿主的 Node 侧管理
//
//  抓屏总耗时中约 64% 为 PowerShell 进程启停开销（见 perf.jsonl）。
//  本模块维护常驻宿主（grab-host.ps1），抓屏请求按行写入并按行读取结果。
//
//  约定：
//    1. 宿主不可用、超时或出错时返回 null，调用方（window-judge.mjs）
//       回退到每次新建进程的路径；判定结果不受影响。
//    2. 重建采用蓝绿方式：先启动新宿主，就绪后切换，再终止旧宿主；
//       切换期间请求由旧或新宿主处理，不存在无可用宿主的窗口。
//    3. 健康回收：内存超过阈值、连续超时、运行满 24 小时或休眠唤醒。
//       内存阈值 200 MB 由 host-memory.jsonl 的实测数据确定
//       （空载中位 87 MB，7 天峰值 148 MB）；该数据不含屏幕内容。
//
//  关闭常驻：环境变量 FOCUS_GRAB_HOST 设为 0。
//  调整健康阈值：环境变量 FOCUS_GRAB_RSS_MB，默认 200。
// ============================================================================

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { stamp } from '../../shared/stamp.mjs';

const PS1 = path.join(import.meta.dirname, 'grab-host.ps1');
const MEMLOG = dataPath('observers/desktop/host-memory.jsonl');

const READY_MS = 15000;             // 宿主启动时限（PowerShell 与 UIA 程序集加载较慢）
const REQ_MS = 20000 + 3000;        // 与 window-judge 的 GRAB_TIMEOUT_MS 对齐并额外保留 3 秒
const RSS_LIMIT_MB = Number(process.env.FOCUS_GRAB_RSS_MB) || 200;   // 实测空载 87 MB、峰值 148 MB；环境变量仅供调试
const MAX_AGE_MS = 24 * 3600 * 1000;
export const MEM_KEEP_DAYS = 30;    // 内存账保留期（ledgers.mjs 读取此值）
const WATCH_MS = 10 * 1000;
const RESUME_GAP_MS = 60 * 1000;    // 看门狗间隔超过该值表示刚经历休眠

let host = null;
let seq = 0;
let recycling = false;
let watchdog = null;
let lastWatch = Date.now();

const enabled = () => process.env.FOCUS_GRAB_HOST !== '0';

function logMem(row) {
  try {
    fs.appendFileSync(MEMLOG, JSON.stringify({ t: stamp(row.ts || Date.now()), ts: row.ts || Date.now(), ...row }) + '\n');
  } catch { /* 记账失败不影响抓屏 */ }
}

/** 启动时清理超过保留期的记录；文件较小，可整份读写。 */
function pruneMemLog() {
  try {
    if (!fs.existsSync(MEMLOG)) return;
    const cut = Date.now() - MEM_KEEP_DAYS * 86400000;
    const keep = fs.readFileSync(MEMLOG, 'utf8').split('\n').filter(l => {
      if (!l.trim()) return false;
      try { return (JSON.parse(l).ts || 0) >= cut; } catch { return false; }
    });
    fs.writeFileSync(MEMLOG, keep.length ? keep.join('\n') + '\n' : '');
  } catch { /* 清理失败时跳过 */ }
}
pruneMemLog();

function spawnHost() {
  const proc = spawn('powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const h = {
    proc, ready: false, pending: new Map(), inflight: 0,
    bornAt: Date.now(), lastRss: 0, calls: 0, fails: 0,
    closing: false, buf: '', pid: 0,
  };
  h.readyPromise = new Promise(res => { h.markReady = res; });

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    h.buf += chunk;
    let i;
    while ((i = h.buf.indexOf('\n')) >= 0) {
      const line = h.buf.slice(0, i).trim();
      h.buf = h.buf.slice(i + 1);
      if (line) onLine(h, line);
    }
  });
  // 必须读取 stderr：管道缓冲写满会使宿主阻塞在日志输出上
  proc.stderr.on('data', () => { /* 宿主不向 stderr 写入内容 */ });
  proc.stdin.on('error', () => { /* 宿主已退出，由 exit 事件处理 */ });

  proc.on('exit', () => {
    if (host === h) host = null;
    for (const p of h.pending.values()) p.resolve(null);
    h.pending.clear();
    if (!host) schedulePrewarm();
  });
  return h;
}

function onLine(h, line) {
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg && msg.ready) {
    h.ready = true;
    h.pid = Number(msg.pid) || 0;
    h.lastRss = Number(msg.rss) || 0;
    logMem({ ev: 'ready', pid: h.pid, rss: h.lastRss, calls: 0 });
    h.markReady(true);
    return;
  }
  const p = h.pending.get(String(msg.id));
  if (!p) return;
  h.pending.delete(msg.id);
  h.inflight = Math.max(0, h.inflight - 1);
  h.fails = 0;
  h.calls++;
  if (Number(msg.rss)) h.lastRss = Number(msg.rss);
  p.resolve(msg);
}

function schedulePrewarm() {
  setTimeout(() => { if (!host) { void startGrabHost(); } }, 1000).unref();
}

/** 启动或等待常驻宿主，服务启动时调用一次；失败时不抛出异常。 */
export async function startGrabHost() {
  if (!enabled()) return false;
  if (host && host.ready) return true;
  if (!host) host = spawnHost();
  const h = host;
  const ok = await Promise.race([h.readyPromise, new Promise(r => setTimeout(() => r(false), READY_MS))]);
  if (!ok) {
    logMem({ ev: 'start-fail', reason: 'ready-timeout' });
    try { h.proc.kill(); } catch { /* 进程已退出 */ }
    if (host === h) host = null;
    return false;
  }
  startWatchdog();
  return true;
}

function startWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    const now = Date.now();
    const gap = now - lastWatch;
    lastWatch = now;
    if (!host) return;
    // 休眠唤醒：定时器实际间隔远大于 10 秒表示期间被挂起
    if (gap > RESUME_GAP_MS) { void recycle('resume'); return; }
    if (now - host.bornAt > MAX_AGE_MS) { void recycle('24h'); return; }
    if (host.lastRss > RSS_LIMIT_MB) { void recycle('rss'); return; }
  }, WATCH_MS);
  watchdog.unref();
}

/**
 * 执行蓝绿重建：先启动新宿主，就绪后终止旧宿主。
 * 新宿主启动失败时保留旧宿主继续使用。
 */
async function recycle(reason) {
  if (recycling || !enabled()) return;
  recycling = true;
  const old = host;
  try {
    const fresh = spawnHost();
    const ok = await Promise.race([fresh.readyPromise, new Promise(r => setTimeout(() => r(false), READY_MS))]);
    if (!ok) {
      try { fresh.proc.kill(); } catch { /* 进程已退出 */ }
      logMem({ ev: 'recycle-fail', reason, oldRss: old ? old.lastRss : 0 });
      return;
    }
    host = fresh;                 // 切换：后续请求由新宿主处理
    logMem({ ev: 'recycle', reason, rss: fresh.lastRss, oldRss: old ? old.lastRss : 0 });
    if (old) {
      old.closing = true;
      // 等待在途请求完成后再终止（最多 3 秒）；无在途请求时立即终止
      const wait = old.inflight > 0 ? 3000 : 0;
      setTimeout(() => { try { old.proc.kill(); } catch { /* 进程已退出 */ } }, wait).unref();
    }
  } finally {
    recycling = false;
  }
}

/**
 * 通过宿主执行一次抓屏，返回结构与 window-judge 的 grabText 一致。
 * 宿主不可用时返回 null，由调用方回退到每次新建进程的路径。
 */
export async function grabViaHost({ app, title, keepImage = false, hwnd = 0 } = {}) {
  if (!enabled()) return null;
  const h = host;
  if (!h || !h.ready || h.closing) return null;

  const id = 'g' + (++seq);
  const tok = Date.now() + '-' + Math.random().toString(36).slice(2);
  const out = path.join(os.tmpdir(), 'focus-grab-' + tok + '.txt');
  const img = keepImage ? path.join(os.tmpdir(), 'focus-grab-' + tok + '.png') : '';
  const msg = {
    id, app: String(app || ''),
    // 标题使用 base64 传输：控制台输入编码不可靠，中文标题直接传递会产生乱码
    titleB64: Buffer.from(String(title || ''), 'utf8').toString('base64'),
    out, imageOut: img, maxChars: 1500, minUia: 80, hwnd: Number(hwnd) || 0,
  };
  h.inflight++;
  const reply = await new Promise(resolve => {
    const timer = setTimeout(() => {
      if (h.pending.has(id)) {
        h.pending.delete(id);
        h.inflight = Math.max(0, h.inflight - 1);
        h.fails++;
        logMem({ ev: 'timeout', pid: h.pid, rss: h.lastRss, calls: h.calls });
        resolve(null);
        if (h.fails >= 2) void recycle('timeout');
      }
    }, REQ_MS);
    h.pending.set(id, { resolve: m => { clearTimeout(timer); resolve(m); } });
    try { h.proc.stdin.write(JSON.stringify(msg) + '\n'); }
    catch { clearTimeout(timer); h.pending.delete(id); h.inflight = Math.max(0, h.inflight - 1); resolve(null); }
  });
  if (!reply) return null;

  let text = '';
  try { text = fs.readFileSync(out, 'utf8'); } catch { /* 无输出文件表示未取到内容 */ }
  try { fs.unlinkSync(out); } catch { /* 删除失败时保留 */ }
  const hasImg = !!img && fs.existsSync(img);
  const ok = !!reply.ok;
  const via = ok ? (reply.via || '') : '';
  const ms = Number(reply.ms) || 0;
  logMem({ ev: 'grab', pid: h.pid, rss: Number(reply.rss) || h.lastRss, calls: h.calls,
           ok, via, ms, uia: Number(reply.uia) || 0, ocr: Number(reply.ocr) || 0 });
  return {
    text, image: hasImg ? img : '', ok, via,
    // 广告标志（0 或 1），来自宿主 UIA 遍历的广告判据，
    // 仅用于微信小程序的开屏广告延后重抓，不影响正文。
    ad: Number(reply.ad) || 0,
    // 广告文案摘要（前 60 字），仅在命中广告时有值。
    adContent: String(reply.adTextB64 || '')
      ? Buffer.from(String(reply.adTextB64), 'base64').toString('utf8') : '',
    whyCode: ok ? '' : String(reply.why || 'grab-error-host'),
    ms, innerMs: ms,
    uiaMs: Number(reply.uia) || 0, shotMs: Number(reply.shot) || 0, ocrMs: Number(reply.ocr) || 0,
    rss: Number(reply.rss) || 0,
  };
}

// 服务退出时终止宿主，避免残留孤儿 PowerShell 进程
process.on('exit', () => { try { host && host.proc.kill(); } catch { /* 进程已退出 */ } });
