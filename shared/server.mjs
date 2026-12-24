// ============================================================================
//  本地服务
//
//  该常驻进程的职责：浏览器扩展无法读写本地文件，只能向网址发送数据；
//  API 密钥也不能存放在网页中。因此启动仅监听本机的服务，负责：
//    · 页面下发（时间线 + 设置）        GET  /
//    · 接收浏览器扩展上报的网页访问段    POST /api/web-visit
//    · 代理 AI 调用（密钥不离开本进程）  POST /api/label
//    · 设置与用量读写                    GET/POST /api/settings, GET /api/usage
//    · 接收浏览器扩展上报的 AI 账        POST /api/usage（合并后回全量）
//  服务同时启动采集器，因此只需一个窗口。
//  仅监听 127.0.0.1；并校验 Host 头，防止域名重绑定攻击。
// ============================================================================

import http from 'node:http';
import { normApp } from './app-name.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

// 目录归属：
//   shared/   两个 Observer 共用 —— 本文件位于此处，是两个 Observer 共用的本地服务；
//   desktop/  Desktop Observer —— 非浏览器窗口的会话监督判断；
//   day/      Day Observer —— 整天的工作时间线。
import { build, summarize, summarizeRealtime } from '../observers/day/segment.mjs';
import { isSealed, sealedDays } from './seal.mjs';
import { DATA_ROOT, DATA_SOURCE, dataPath } from './paths.mjs';
import { dataRootId, writeUiState, uiBootState } from './ui-state.mjs';
import { buildDayEpisodes } from '../observers/day/dev-chain.mjs';
import {
  readDaySnapshot, snapshotDays, snapshotRecCount,
  writeDaySnapshot, validateDaySnapshot, compressPlainSnapshotsBefore
}
  from '../observers/day/day-snapshot.mjs';
import { startScheduler } from '../observers/day/scheduler.mjs';
import {
  labelsForDay, recalcAllLabels, needsJudge, uncoveredSec,
  labelFitsBlock, labelsSignature
} from '../observers/day/labels.mjs';
// 数据保留 / 归档：超过保留期的日期冻结，保留结论、删除原始数据。
import {
  retentionDays, cutoffDay, archiveStatus, updateArchiveDay, readArchive,
  isArchived
}
  from './archive.mjs';
import zlib from 'node:zlib';
import { appendVisits, readVisits, normalizeVisit } from '../observers/day/visits.mjs';
import { listInstalledApps } from '../observers/day/installed-apps.mjs';
import {
  readSettings, writeSettings, publicSettings, readUsage, mergeUsage,
  readBrowserSettings, writeBrowserSettings, publicBrowserSettings,
  touchBrowserPull, parseNameList, findDuplicateModel, modelConfigIssue,
  setBrowserLastPush,
  resetBrowserPanelDev,
  ensurePricingModelRules, clearSlotLegacyConfig,
  pruneExpiredPricingExceptions,
  usageKindsToday
} from './settings.mjs';
import { readPass, usePass, mergePass, readPassState, resetPass, passKinds } from './pass-state.mjs';
import { useUtf8Console } from './console-utf8.mjs';
import {
  lookupWindows, pickToJudge, judgeCoarse, deepenWindows, takeDueAdRetries,
  correctWindow, windowKey,
  coarseKey, cacheInfo, recent, tableDump, coarseDump,
  listCache, listCoarse, pinCache, deleteCache, deleteCoarse, confirmCoarse, rejectCoarse,
  BUILTINS, neverJudge, underCap, exemptGate, pruneWindowCache,
  DEFAULT_PROMPTS as WJ_PROMPTS
}   // 提示词面板要用它显示"默认原文"
  from '../observers/desktop/window-judge.mjs';
import { noContentList } from '../observers/desktop/no-content.mjs';
// 常驻抓屏宿主：服务启动时预热，抓屏优先使用它（不可用时自动回退）。
import { startGrabHost } from '../observers/desktop/grab-host.mjs';
// 网页申诉裁决。属于浏览器模块（修改被申诉页面的放行状态，键为页面、七天有效），
// 但运行在本进程中；桌面申诉位于 window-judge.mjs，为另一套实现。
import { correctPage, DEFAULT_PROMPTS as PA_PROMPTS } from '../observers/browser/page-appeal.mjs';
// 站点性质申诉：修改 siteKinds 中该域名的默认用途，
// 与网页申诉（修改某一页的七天放行）不同；同样运行在服务进程。
import { correctSite, DEFAULT_PROMPTS as SA_PROMPTS } from '../observers/browser/site-appeal.mjs';
// 工具站复核：调用模型判定站点性质，并按近 7 天的路径分布计算建议范围。
import { classifyToolSite, suggestScope, normalizeAiScope, TOOL_SITE_PROMPT }
  from '../observers/browser/tool-site.mjs';
// 最近几次模型调用（仅内存保存，重启清空），供「运行日志」顶部的排查入口使用。
import { recentAiCalls, callModel, extractJson } from './ai-client.mjs';
// 域名归一：与扩展共用同一实现（domain.js），本文件用于归一工具站名单的键。
import { normHost } from './domain.mjs';
import { kindOf as siteKindHitOf, labelOf as siteKindLabel, KEYS as SITE_KIND_KEYS }
  from './site-kind.mjs';
import {
  plan as planWebList, sweep as sweepWebList, same as sameWebHost,
  covers as listCovers, WHITE_DELAY_MS, BLACK_DELAY_MS
} from './list-meta.mjs';
// 申诉额度预检：点击「申诉」时先查询额度，耗尽时不打开表单。
import { appealCapResponse } from './appeal-cap.mjs';
// 活动生成：实时 / 块 / 七天共用同一份归并与命名。
// 两个文件均为 IIFE，import 后挂载到 globalThis；页面侧由 buildPage 内联。
import './activity-grouping.js';
import './activities.js';
// V1 / V2 提示词正文（面板 /prompts 使用）。
import { SYSTEM as WINDOW_NAME_SYSTEM } from '../observers/day/window-prompt.mjs';
import { SYSTEM as BLOCK_NAME_SYSTEM } from '../observers/day/block-prompt.mjs';
// V2 的块级合并结果：按天存储，生成活动时据此将成员块合并为一个合并组。
import { readMerges } from '../observers/day/merge-day.mjs';
// dev 链路验证日：这些日期的块由 dev-chain 产出，页面据此绘制。
import {
  readDevBlocks, toSnapshotBlocks,
  readDevState
} from '../observers/day/dev-chain.mjs';
// 窗口名缓存：保留 7 天，启动与定期维护时清理。
import { pruneWindowNames } from '../observers/day/window-names.mjs';
// 生命周期口径复算：历史日缺少块快照时，服务端现算一份供页面使用（纯计算、不调模型）。
import { replayDay, tailBlocksAfter } from '../observers/day/lifecycle-blocks.mjs';
// 主导集合与占比的唯一实现（规则第 0 节），页面与活动生成只读服务端结果。
import { ruleNameOf } from '../observers/day/name-block.mjs';
import { buildLiveBlocks, liveStartOf, tailLagOf } from '../observers/day/live-blocks.mjs';
const Activities = globalThis.Activities;
// 身份复用账：缓存结论被复用后是否被推翻，仅作观察。
import { readSamplesOfDay, sampleDays, pruneSamples }
  from '../observers/desktop/sample-log.mjs';
// 遮罩渲染耗时账：外壳上报窗口显示至页面绘制完成的时间，
// 判定详情页用于展示判定至用户可见链路的末段。
import { readRenderOfDay, recordRender, pruneRender }
  from '../observers/desktop/render-log.mjs';
// 异常流水：每次未获得可用结论的模型调用连同提示词落盘，「异常记录」面板的数据源。
import { readErrorsOfDay, errorDays, pruneErrors, recordError } from './error-log.mjs';
// 申诉流水：桌面与浏览器两端的申诉合并记录，成功、驳回、未受理均记录。
import { pruneAppeals, readAppealsOfDay, appealDays }
  from './appeal-log.mjs';
// 台账登记表与落档自检：各账本的位置、写入者与保留期，判定详情页顶部的数据源。
import { ledgerStatus } from './ledgers.mjs';
// 显示层快照：日视图与周视图读取快照，不现场切块套标签。
import {
  VIEW_CACHE_VERSION, readViewCache, writeViewCache, withViewLock, isViewLocked,
  viewCachePath, pruneViewCache
} from './view-cache.mjs';
import { visitMapping } from './mapping-layer.mjs';
// basisTrace 的唯一构造与计算入口。请求体必须携带 basisTrace；缺失时依据留空。
import { buildBasisTrace, BASIS_WHY_TEXT } from './basis-trace.mjs';

import { storageStatus } from './storage.mjs';
import { resolveExtensionDir } from './extension-dir.mjs';
import { checkInstallRoots } from './install-roots.mjs';
// 限额登记表：可修改的限额、所在设置、范围与后果，「限额管理」页的数据源。
import { LIMIT_REG, BROWSER_KEYS, LIMIT_USAGE_KEY, LIMIT_GROUPS, LIMIT_ALERT_ORDER } from './limits.mjs';
import { adv } from './advanced.mjs';
import { varsSnapshot } from './vars.mjs';
// AI 总账：每次 AI 调用的完整往来与结论，判定详情查询工具的数据源。
import {
  recordAiCall, recordAiVerdict, newCid,
  readAiCallsOfDay, aiCallDays, pruneAiCalls
} from './ai-call-log.mjs';
// 提示词账：九份提示词正文从源文件现取，面板仅负责展示。
import { listPrompts, backgroundDefaults, changedSince } from './prompts.mjs';
// 「某时段当时的判定结果」，用于时间线块详情对照，属于 evidence.mjs 中面向人工查看的实现。
import { reviewFor, appCategoryDetail } from './evidence.mjs';
// 块证据快照：流水超过保留期后，块详情仍可读取当时的判定明细。
import { rangeOf as snapshotRange, markDirty as markEvidenceDirty } from './evidence-blocks.mjs';
import { stamp as ledgerStamp } from './stamp.mjs';

// 内容抽样需要 koffi 读取前台窗口（与采集器同一套只读系统调用）。
// 加载失败仅影响该档，标题判定、时间线与设置页照常，因此动态引入并捕获异常。
// 只读的前台窗口读取，用于核对「网页那一行是否记录」。
// 与内容抽样共用同一后端（shared/backends/win32.mjs，只读、不写、不联网）；
// 加载失败时不核对。
let fgSample = null;
try {
  fgSample = (await import('./backends/win32.mjs')).sample;
} catch { /* 不可用时跳过核对 */ }

let sampling = null;
try {
  sampling = await import('../observers/desktop/sampling.mjs');
} catch (e) {
  console.log('  ⚠ 内容抽样这一档没起来（' + ((e && e.message) || e) + '）—— 其它功能照常。');
}

// 服务可能被单独启动，因此自行设置一次；被 Electron 拉起时重复设置是幂等的。
useUtf8Console();

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = dataPath('observers/day/data');

// 安装态标志由外壳传入（app/main.mjs 拉起服务时按 app.isPackaged 设置）。
// 单独启动（开发态）时没有该变量，扩展目录直接用源码目录。
const PACKAGED = process.env.FOXUS_PACKAGED === '1';
// 扩展源码位置：安装态为 <安装目录>\resources\observers\browser。
const EXT_SRC_DIR = path.resolve(DIR, '..', 'observers', 'browser');
// 界面展示、用户加载扩展所用的目录：安装态为固定副本 %LOCALAPPDATA%\Foxus\extension，
// 开发态为源码目录。同步只做一次，启动耗时在扩展目录规模内可忽略（2026-12-14）。
const EXT_DIR = resolveExtensionDir(EXT_SRC_DIR, PACKAGED);
// 安装根：安装态为 Foxus.exe 所在目录（resources 的上一级）。
// 旧安装目录只在安装态记录与提示，开发态不写记录文件。
const INSTALL_ROOT = path.resolve(DIR, '..', '..');
const STALE_INSTALLS = checkInstallRoots(INSTALL_ROOT, PACKAGED);

const argVal = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d;
};
const PORT = Number(argVal('port', 8080));

/* ── 判定行的小工具（字段口径见 dev/数据字段总表.md）────────
 * t 统一由服务端按 ts 生成：外壳与扩展各算一份必然不一致，且格式变更需改动两处。
 */
const _p2 = n => String(n).padStart(2, '0');
function fmtTs(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + _p2(d.getMonth() + 1) + '-' + _p2(d.getDate())
    + ' ' + _p2(d.getHours()) + ':' + _p2(d.getMinutes()) + ':' + _p2(d.getSeconds());
}
/** 数字或 null。分数 0 为合法值，不能使用 || null。 */
const numOr = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
// 服务启动时刻：「提示词」面板据此判断哪些源文件在启动后被修改，这些改动需重启服务生效。
const STARTED_AT = Date.now();

// ── 三个编号 ─────────────────────────────────────────────
// Foxus 由三个 Observer 组成，各自有编号。修改哪一部分就 +1（只 +1，不跳号）：
//   · fN   外壳（app/，Electron）
//   · bN   Browser Observer（observers/browser/）
//   · dsN  Desktop Observer（observers/desktop/）
//   · doN  Day Observer（observers/day/）
// f 与 b 不在此处手写，启动时从各自源文件读取（见 peekBuild）。
// ds / do 位于同一进程，只能写在此处：
//   修改桌面部分（window-judge / sampling）→ ds +1；
//   修改时间线部分（segment / ai / scheduler / labels / collect）→ do +1；
//   修改共用文件（server / settings / ai-client / pass-state / backends/win32）→ 两者均 +1。
// 归属清单见 CLAUDE.md。
const DESKTOP_BUILD = 'ds884';
const DAY_BUILD = 'do974';

/** 从其他部件的源文件读取版本号。读取失败（打包后无源码）时返回问号，不影响运行。
 *  该函数仅在服务启动时执行一次：修改 content.js 的 BUILD 或 app/main.mjs 的 VERSION 后
 *  必须重启服务，页面上的编号才会更新。
 *  显示的是文件中的值，不是扩展实际运行的代码版本；扩展需重载后才会生效。
 */
function peekBuild(file, re) {
  try {
    const m = fs.readFileSync(file, 'utf8').match(re);
    return m ? m[1] : '?';
  } catch { return '?'; }
}
const CORE_VERSION = peekBuild(path.join(DIR, '..', 'app', 'main.mjs'), /const VERSION = '([^']+)'/);
const BROWSER_BUILD = peekBuild(path.join(DIR, '..', 'observers', 'browser', 'content.js'), /const BUILD = '([^']+)'/);
// 页面版本标识，形如：f25： b60 / ds1 / do1（不带 Foxus 前缀）。
// 内部四号只在开发者维护模式显示，用于排查与对应源码。
const VERSION_LINE = `${CORE_VERSION}： ${BROWSER_BUILD} / ${DESKTOP_BUILD} / ${DAY_BUILD}`;
/** 普通用户看到的版本：语义版本，与更新检查同源（app/package.json 的 version）。 */
const VERSION_PUBLIC = 'v ' + (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, '..', 'app', 'package.json'), 'utf8')).version || '0.0.0';
  } catch { return '0.0.0'; }
})();
const NO_COLLECT = process.argv.includes('--no-collect');
const NO_OPEN = process.argv.includes('--no-open');
// --no-proxy：不启动网页模型代理（127.0.0.1:8091）。
// 用于同一台机器运行第二个实例：8091 已被主实例占用，后启动的实例会持续 EADDRINUSE。
const NO_PROXY = process.argv.includes('--no-proxy');

// 采集器由服务启动，因此其参数需从此处透传：
//   node server.mjs --poll 200
const COLLECT_ARGS = ['poll', 'heartbeat', 'away', 'away-beat', 'warmup'];
const collectArgs = COLLECT_ARGS.flatMap(n => {
  const v = argVal(n, undefined);
  return v === undefined ? [] : ['--' + n, String(v)];
});

// 服务启动后自动打开浏览器。
function openBrowser(url) {
  try {
    const opts = { detached: true, stdio: 'ignore' };
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], opts).unref();
    else if (process.platform === 'darwin') spawn('open', [url], opts).unref();
    else spawn('xdg-open', [url], opts).unref();
  } catch { /* 打开失败时忽略 */ }
}

// ---------------------------------------------------------------------------
// 原始采样（按文件修改时间缓存，避免每次刷新页面重复读取数 MB）
// ---------------------------------------------------------------------------
let cache = { records: [] };   // 上一次全量结果（合并后的数组）
// /api/week 的 5 秒结果缓存
let weekCache = { key: '', at: 0, out: null };
// /api/week-view 的缓存：页面每 10 秒刷新，缺少缓存时每次需现算今天那一列。
// 与 weekCache 分开存储，互不覆盖。
let weekViewCache = { key: '', at: 0, out: null };
// 周视图「今天那一列」的 5 秒缓存，仅服务 /api/week-view。
let todayWeekCache = { key: '', at: 0, out: null };

/** 采集记录文件名（即日期）列表，升序，仅读取目录。 */
function recordFiles() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR)
    // 文件名格式本身排除带后缀的文件（-web-spans / -web-visits）。
    .filter(f => f.endsWith('.jsonl') && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort();
}

/**
 * 全量记录（服务内部使用）。
 * ① 按文件分片解析，每处理完一个文件让出事件循环，避免阻塞 HTTP 请求。
 * ② 按文件缓存并只读取新增字节：未变化的文件复用上次结果；
 *    纯追加的文件从上次换行位置继续读取；新增、重写或变小的文件整份重读。
 *    写入未完成的行不解析，只推进到最后一个换行。
 */
const _fileCache = new Map();   // 文件名 → { size, mtimeMs, recs }
let loading = null;             // 正在解析的那一份（并发调用共享）

function parseLines(text, out) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      out.push(r);
    } catch { /* 跳过无效行 */ }
  }
}

async function loadRecords() {
  if (loading) return loading;
  const job = (async () => {
    const files = recordFiles();
    const out = [];
    for (const f of files) {
      const p = path.join(DATA_DIR, f);
      let st = null;
      try { st = fs.statSync(p); } catch { continue; }
      const hit = _fileCache.get(f);
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
        for (const r of hit.recs) out.push(r);
        continue;
      }
      // 纯追加：只读新增字节，解析到最后一个换行为止
      if (hit && st.size > hit.size) {
        let fd = null;
        try {
          fd = fs.openSync(p, 'r');
          const buf = Buffer.alloc(st.size - hit.size);
          const n = fs.readSync(fd, buf, 0, buf.length, hit.size);
          const text = buf.subarray(0, n).toString('utf8');
          const cut = text.lastIndexOf('\n');
          const head = cut >= 0 ? text.slice(0, cut + 1) : '';
          const recs = hit.recs.slice();
          if (head) parseLines(head, recs);
          _fileCache.set(f, {
            size: hit.size + Buffer.byteLength(head, 'utf8'),
            mtimeMs: st.mtimeMs, recs,
          });
          for (const r of recs) out.push(r);
          await new Promise(res => setImmediate(res));
          continue;
        } catch { /* 读取失败：走整份重读 */ }
        finally { if (fd != null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } } }
      }
      // 首次 / 被重写 / 变小：整份重读
      let text = '';
      try { text = fs.readFileSync(p, 'utf8'); } catch { text = ''; }
      const recs = [];
      parseLines(text, recs);
      const cut = text.lastIndexOf('\n');
      const consumed = cut >= 0 ? Buffer.byteLength(text.slice(0, cut + 1), 'utf8') : 0;
      _fileCache.set(f, { size: consumed, mtimeMs: st.mtimeMs, recs });
      for (const r of recs) out.push(r);
      await new Promise(res => setImmediate(res));
    }
    // 文件按日期有序、文件内按写入顺序，通常已有序；乱序时才整份排序。
    let sorted = true;
    for (let i = 1; i < out.length; i++) {
      if (out[i - 1].scrapeAt > out[i].scrapeAt) { sorted = false; break; }
    }
    if (!sorted) out.sort((a, b) => a.scrapeAt - b.scrapeAt);
    cache = { records: out };
    return out;
  })();
  loading = job;
  try { return await job; }
  finally { if (loading === job) loading = null; }
}

/**
 * 只读某一天的采集记录。
 * 文件名即日期，直接读取单个文件，避免全量解析后再筛选。
 */
/* 按天读取原始记录。热天为 .jsonl，冷天（满 30 天）为 .jsonl.gz；
 * 解压结果按文件 mtime 缓存，避免页面每 10 秒刷新时重复解压。 */
const _dayRecs = new Map();      // day → { key, recs }
function loadRecordsForDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const plain = path.join(DATA_DIR, day + '.jsonl');
  const gz = path.join(DATA_DIR, day + '.jsonl.gz');
  let text = '';
  let key = '';
  try {
    if (fs.existsSync(plain)) {
      key = plain + ':' + fs.statSync(plain).mtimeMs;
      const hit = _dayRecs.get(day);
      if (hit && hit.key === key) return hit.recs;
      text = fs.readFileSync(plain, 'utf8');
    } else if (fs.existsSync(gz)) {
      key = gz + ':' + fs.statSync(gz).mtimeMs;
      const hit = _dayRecs.get(day);
      if (hit && hit.key === key) return hit.recs;
      text = zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8');
    } else {
      return [];
    }
  } catch { return []; }

  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      out.push(r);
    } catch { /* 跳过无效行 */ }
  }
  out.sort((a, b) => a.scrapeAt - b.scrapeAt);
  if (_dayRecs.size > 3) _dayRecs.clear();   // 仅查看当前日期，限制缓存大小
  _dayRecs.set(day, { key, recs: out });
  return out;
}

/**
 * 页面用的 dev 块：/api/labels 在没有块快照时现算一份。
 * 仅读取窗口名缓存与本地兜底，不调用模型（页面每 10 秒刷新）。
 * 调度器会持续写入 dev-blocks 快照；此处补足尚未写入的日期。
 */
const _devView = new Map();            // day → { key, blocks }
const _devViewBusy = new Map();        // day → Promise（并发请求避免重复计算）
async function devViewBlocks(day) {
  // devChainOn 开关已删除，该链路固定开启。
  // 历史日同样现算：统一由服务端按生命周期口径计算（纯计算、零调用），
  // 避免同一时段在不同日期呈现不同切块。
  const isToday = day === dayKeyOf(Date.now());
  const recs = loadRecordsForDay(day);
  if (recs.length < 2) return null;
  const key = recs.length + ':' + (recs[recs.length - 1].scrapeAt || 0);
  const hit = _devView.get(day);
  if (hit && hit.key === key) return hit.blocks;
  // 历史日记录不再增长，仅需计算一次；今天节流 15 秒。
  if (hit && !isToday && hit.blocks) return hit.blocks;
  if (hit && Date.now() - hit.at < 15000) return hit.blocks;
  if (!_devViewBusy.has(day)) {
    _devViewBusy.set(day, (async () => {
      try {
        const s = readSettings();
        const { blocks } = await replayDay({ day, recs, s, stepS: 60, maxMin: 60 });
        const out = toSnapshotBlocks(blocks);
        _devView.set(day, { key, blocks: out, at: Date.now() });
        if (_devView.size > 60) _devView.delete(_devView.keys().next().value);
        return out;
      } catch { return null; }
      finally { _devViewBusy.delete(day); }
    })());
  }
  return _devViewBusy.get(day);
}

/** 块尾落后判据：块尾落后于最后一次输入超过该阈值时记录异常。 */
const LIVE_TAIL_LAG_WARN_MS = 5 * 60 * 1000;
// 同一落后状态每 10 分钟记录一次，避免异常流水过多。
const LIVE_TAIL_LAG_LOG_MS = 10 * 60 * 1000;
const _liveLagLogged = new Map();     // day → 上次记账时刻

/**
 * 某一天的视图数据，日视图与七天视图共用。
 * 两个视图共用「读快照 → 补尾块 → 读标签 → 终点校验 → 读合并」流程，
 * 避免同一时段在不同视图呈现不同结论。
 * @param live 今天是否追加「进行中」段；仅日视图需要。
 * @returns {{ blocks: Array|null, labels: object, merges: Array }}
 */
async function dayView(day, { seg = null, live = false } = {}) {
  if (!day) return { blocks: null, labels: {}, merges: [] };
  const s = readSettings();
  const sg = seg || { keepS: s.keepS, glanceS: s.glanceS };
  const snapBlocks = readDevBlocks(day);
  let blocks = snapBlocks || await devViewBlocks(day);
  if (!blocks) return { blocks: null, labels: {}, merges: [] };

  // 快照之后仍有记录（进程在块进行中退出）时补出尾块，避免时间线停在最后一个定稿块。
  if (snapBlocks && day !== dayKeyOf(Date.now())) {
    try { blocks = await tailBlocksAfter(snapBlocks, loadRecordsForDay(day), s, day); }
    catch { blocks = snapBlocks; }
  }

  // 两次定稿之间绘制「进行中」段（仅日视图）。
  // 在线层返回全部未定稿区间：仅绘制最后一段会导致中途离开超过 10 分钟时，
  // 离开前的工作从时间线消失，直到下次定稿才出现。
  if (live && day === dayKeyOf(Date.now())) {
    try {
      const state = readDevState(day) || { settledUntil: 0 };
      // 在线层起点与已定稿块对齐：仅依据 settledUntil 时，
      // 快照块可能更晚，导致首段被重影过滤整段丢弃。
      // 反向同样存在缺口：settledUntil 晚于快照块时，从 settledUntil 起绘制会漏掉中间记录。
      // 起点一律取块尾；无块时退回 settledUntil，重叠段由下方过滤。
      const lastEnd0 = blocks.reduce((a, b) => Math.max(a, Number(b.endTs) || 0), 0);
      const liveFrom = liveStartOf(lastEnd0, state.settledUntil);
      const liveRecs = loadRecordsForDay(day);
      const lv = buildLiveBlocks(liveRecs, s, { settledUntil: liveFrom });
      // 重影修正：已被块覆盖的时段不再叠加，避免同位置绘制两层。
      // 正常路径不应触发；触发时记录流水，避免静默丢弃。
      let lastEnd = lastEnd0;
      const segs = [];
      for (const seg of (lv.opens || (lv.open ? [lv.open] : []))) {
        if (Number(seg.startTs) < lastEnd) {
          try {
            recordError('block', 'live', [], null, {
              note: '在线层的段与已定稿块重叠，已跳过',
              err: 'day=' + day
                + ' seg=' + new Date(Number(seg.startTs)).toISOString()
                + '~' + new Date(Number(seg.endTs)).toISOString()
                + ' lastEnd=' + new Date(lastEnd).toISOString(),
            });
          } catch { /* 记录失败不影响接口 */ }
          continue;
        }
        segs.push(seg);
        lastEnd = Math.max(lastEnd, Number(seg.endTs) || 0);
      }
      if (segs.length) {
        // 成分类别：未定稿段没有标签，类别来自情节继承（与「实时推算」同一份 episodes）。
        // 按「成分名 + 情节起点落在段内」累计，取秒数最多的类别；无匹配时保留 unknown。
        let eps = [];
        try { eps = await episodesOf(day); } catch { eps = []; }
        const kindsOf = (seg) => (seg.components || []).map(c => {
          const acc = { work: 0, neutral: 0, fun: 0 };
          for (const e of eps) {
            const ts = Number(e.startTs);
            if (!(ts >= seg.startTs && ts < seg.endTs)) continue;
            if (String(e.epName || '') !== String(c.name || '')) continue;
            if (e.epKind === 'work' || e.epKind === 'neutral' || e.epKind === 'fun') acc[e.epKind] += Number(e.epSec) || 0;
          }
          const best = Object.entries(acc).sort((a, b) => b[1] - a[1])[0];
          return best && best[1] > 0 ? { ...c, kind: best[0] } : c;
        });
        // open: true 标记该段尚未定稿、没有标签。
        // 七天视图据此显示「待判定」，日视图绘制为「进行中」，且不计入顶部统计。
        // 其余段按 closed 返回：页面显示为普通「待处理」，定稿后被正式块替换。
        blocks = [...blocks, ...segs.map((seg, i) => {
          const isLast = i === segs.length - 1;
          const one = openBlockOf({ ...seg, components: kindsOf(seg) });
          if (isLast) return { ...one, open: true };
          return {
            ...one, open: false, state: 'closed',
            mainTitle: (one.tasks[0] && one.tasks[0].name) || ''
          };
        })];
      }

      // 块尾落后自检：在线层拼接完成后，块尾应跟随最后一次能形成块的活动。
      // 使用 build() 过滤后的 spans，不使用原始记录的最后输入时刻：
      // Foxus 自身窗口、桌面与锁屏同样会刷新 idle_s，但不形成块。
      // 落后超过阈值时记录异常，判据见 live-blocks.mjs 的 tailLagOf。
      let lastActiveTs = 0;
      try {
        const built = builtOf(day, sg);
        const lastSpan = built && built.spans && built.spans[built.spans.length - 1];
        if (lastSpan) lastActiveTs = Number(lastSpan.endTs) || 0;
      } catch { /* 无法计算时跳过自检 */ }
      const { tailEnd, lagMs } = tailLagOf(blocks, lastActiveTs);
      if (lastActiveTs && lagMs > LIVE_TAIL_LAG_WARN_MS) {
        const loggedAt = Number(_liveLagLogged.get(day)) || 0;
        if (Date.now() - loggedAt > LIVE_TAIL_LAG_LOG_MS) {
          _liveLagLogged.set(day, Date.now());
          if (_liveLagLogged.size > 10) _liveLagLogged.delete(_liveLagLogged.keys().next().value);
          try {
            recordError('block', 'live', [], null, {
              note: '块尾落后 ' + Math.round(lagMs / 60000) + ' 分钟',
              err: 'day=' + day
                + ' lastActive=' + new Date(lastActiveTs).toISOString()
                + ' tailEnd=' + new Date(tailEnd).toISOString()
                + ' liveFrom=' + new Date(liveFrom).toISOString()
                + ' blocks=' + blocks.length + ' liveRecs=' + liveRecs.length,
            });
          } catch { /* 记录失败不影响接口 */ }
        }
      } else if (_liveLagLogged.has(day)) {
        _liveLagLogged.delete(day);   // 已追上：下次落后立即记录
      }
    } catch (e) {
      // 绘制失败不影响接口，但需记录：表现为时间线缺少一段。
      try {
        recordError('block', 'live', [], null, {
          note: '在线层计算失败，这一轮没有画进行中的段',
          err: day + ': ' + String((e && e.message) || e),
        });
      } catch { /* 记录失败不影响接口 */ }
    }
  }

  // 仅在有块快照的日期沿用标签：无快照时块边界属于另一套切法，不得沿用旧标签。
  let labels = (snapBlocks && snapBlocks.length) ? labelsForDay(day, sg) : {};
  // 终点校验：起点相同不等于同一块。判据仅一份（labels.mjs 的 labelFitsBlock）。
  if (Array.isArray(blocks) && blocks.length && Object.keys(labels).length) {
    const byStart = new Map(blocks.map(b => [String(b.startTs), b]));
    labels = Object.fromEntries(Object.entries(labels)
      .filter(([k, v]) => labelFitsBlock(v, byStart.get(String(k)))));
  }

  const merges = (snapBlocks && snapBlocks.length) ? readMerges(day) : [];
  return { blocks, labels, merges };
}

// ── 两套汇总口径 ──────────────────────────────────────────
//   · 模型口径：仅使用已判结论，未标签块记为「待处理」或「进行中」；
//   · 实时口径：未标签块按情节继承类别折算，数字更满，但包含推算。
//   两套均在服务端计算后下发：页面无法获得 evidence，自算会导致漂移。
const _builtCache = new Map();          // day|keep|glance → {sig, value}
const _epsCache = new Map();            // day → {sig, at, eps}

/** build() 的结果（totals 来源），按「当天文件 mtime + 门槛」缓存。 */
function builtOf(day, seg) {
  const f = path.join(DATA_DIR, day + '.jsonl');
  const gz = f + '.gz';
  const dataSig = fs.existsSync(f) ? mtimeOf(f) : (fs.existsSync(gz) ? 'gz' + mtimeOf(gz) : 'none');
  const key = day + '|' + seg.keepS + '|' + seg.glanceS;
  const hit = _builtCache.get(key);
  const fresh = hit && hit.sig === dataSig
    && !(day === dayKeyOf(Date.now()) && Date.now() - hit.at > 15000);   // 今天 15 秒内复用
  if (fresh) return hit.value;
  let value = null;
  try {
    const recs = loadRecordsForDay(day);
    if (recs.length >= 2) value = build(recs, seg);
  } catch { value = null; }
  _builtCache.set(key, { sig: dataSig, at: Date.now(), value });
  if (_builtCache.size > 30) _builtCache.delete(_builtCache.keys().next().value);
  return value;
}

/** 当天情节（含继承类别），30 秒内复用。 */
// ── 情节按块缓存 ──────────────────────────────────────
// 使用块级 tempCacheSig 判断某块的情节是否可复用：
//   块区间内的记录条数、判定行条数、访问段条数、浏览器名单与结构版本。
// 不使用整个文件的 mtime：判定与访问段持续追加，文件级签名会使所有块失效；
// 新行落入其他区间，不影响本块。
const _epBlock = new Map();           // day|块起点 → { tempCacheSig, eps }
const EP_BLOCK_VERSION = 1;
const _rowCache = new Map();          // 文件 → { mtime, rows }

function rowsOfCached(p) {
  let mtime = 0;
  try { mtime = fs.statSync(p).mtimeMs; } catch { return []; }
  const hit = _rowCache.get(p);
  if (hit && hit.mtime === mtime) return hit.rows;
  let rows = [];
  try {
    rows = fs.readFileSync(p, 'utf8').split('\n').filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { rows = []; }
  _rowCache.set(p, { mtime, rows });
  if (_rowCache.size > 80) _rowCache.delete(_rowCache.keys().next().value);
  return rows;
}

function epBlockSig(day, b, segKey = '-') {
  const t0 = Number(b.startTs) || 0, t1 = Number(b.endTs) || 0;
  const recs = loadRecordsForDay(day);
  let recN = 0;
  for (const r of recs) if (r.scrapeAt >= t0 && r.scrapeAt < t1) recN++;
  const dec = rowsOfCached(path.join(DEC_DIR, day + '.jsonl'));
  let decN = 0;
  for (const r of dec) { const t = r.writtenAt || r.fgAt; if (t >= t0 && t < t1) decN++; }
  const vis = rowsOfCached(path.join(DATA_DIR, day + '-web-visits.jsonl'));
  let visN = 0;
  for (const v of vis) { const a = v.startAt; if (a >= t0 && a < t1) visN++; }
  const s = readSettings();
  return [EP_BLOCK_VERSION, recN, decN, visN, String(s.browserApps || ''), segKey].join(';');
}

function epBlockCacheFor(day, segKey = '-') {
  const keyOf = b => day + '|' + segKey + '|' + b.startTs;
  return {
    get(b) {
      const hit = _epBlock.get(keyOf(b));
      if (!hit) return null;
      try { return hit.tempCacheSig === epBlockSig(day, b, segKey) ? hit.eps : null; } catch { return null; }
    },
    set(b, eps) {
      try { _epBlock.set(keyOf(b), { tempCacheSig: epBlockSig(day, b, segKey), eps }); } catch { /* 无法计算时不缓存 */ }
      if (_epBlock.size > 3000) _epBlock.delete(_epBlock.keys().next().value);
    },
  };
}

async function episodesOf(day, seg = null) {
  const sig = mtimeOf(path.join(DATA_DIR, day + '.jsonl'));
  // 缓存键包含切块门槛：快照生成使用该日标签中的门槛，与今天的现算门槛可能不同。
  const segKey = seg ? seg.keepS + '/' + seg.glanceS : '-';
  const ck = day + '|' + segKey;
  const hit = _epsCache.get(ck);
  if (hit && hit.sig === sig && Date.now() - hit.at < 30000) return hit.eps;
  let eps = [];
  try {
    const recs = loadRecordsForDay(day);
    const s0 = readSettings();
    const s = seg ? { ...s0, keepS: seg.keepS, glanceS: seg.glanceS } : s0;
    const r = await buildDayEpisodes(day, recs, s, {
      nameWindows: false,
      // 块级情节缓存（2b）：已定稿块直接取缓存，只重算新块/变化的块
      blockCache: epBlockCacheFor(day, segKey),
    });
    eps = (r && r.eps) || [];
  } catch { eps = []; }
  _epsCache.set(ck, { sig, at: Date.now(), eps });
  return eps;
}

/** 未判块中的实时情节：与「实时推算」同一类别口径。
 *  仅返回未标签块内的情节，字段精简后随 /api/labels 下发。 */
async function liveEpisodesOf(day, blocks, labels) {
  const noLab = (blocks || []).filter(b => !labels[String(b.startTs)]);
  if (!noLab.length) return [];
  try {
    const eps = await episodesOf(day);
    const inNoLab = e => {
      const ts = Number(e.startTs) || 0;
      return noLab.some(b => ts >= (Number(b.startTs) || 0) && ts < (Number(b.endTs) || 0));
    };
    return eps.filter(inNoLab).slice(0, 3000).map(e => ({
      s: Number(e.startTs) || 0,
      e: Number(e.endTs) || 0,
      app: String(e.app || ''),
      title: String(e.title || ''),
      kind: String(e.epKind || 'unknown'),
      name: String(e.epName || ''),
      sec: Number(e.epSec) || 0,
    }));
  } catch { return []; }
}

/** 一个块里的情节按类别秒数（按情节起点落区间，和判块的取法一致）。 */
function kindSecOfBlock(b, eps) {
  const t0 = Number(b.startTs) || 0, t1 = Number(b.endTs) || 0;
  const out = { work: 0, neutral: 0, fun: 0 };
  for (const e of eps) {
    const ts = Number(e.startTs);
    if (!(ts >= t0 && ts < t1)) continue;
    if (e.epKind === 'work' || e.epKind === 'neutral' || e.epKind === 'fun') {
      out[e.epKind] += Number(e.epSec) || 0;
    }
  }
  return out;
}

/** 两套汇总与待处理 / 进行中的块数（供 /api/labels）。 */
async function summariesOf(day, blocks, labels, seg) {
  const built = builtOf(day, seg);
  if (!built || !Array.isArray(blocks) || !blocks.length) return null;
  const rnd = x => Math.round(Number(x) || 0);
  const closed = blocks.filter(b => !b.open);
  const model = summarize(closed, b => labels[String(b.startTs)], built);

  // 待判定 = 已定稿且没有标签；采集中 = 未定稿；其余已定稿块 = 已判定。
  // 三段一律按 eff（块内「在电脑前」时间）计算：
  // 该口径回答「还有多少内容需要送模型判定」，空闲、锁屏与浮层没有内容，不送判定。
  // 块的墙钟跨度（span）大于 eff，差额为块内累计不在电脑前的时间。
  const durOf = b => Number(b.eff) || Number(b.span) || 0;
  let pendingSec = 0, pendingN = 0, growingSec = 0, growingN = 0;
  for (const b of blocks) {
    const d = durOf(b);
    if (b.open) { growingSec += d; growingN++; continue; }
    if (!labels[String(b.startTs)]) { pendingSec += d; pendingN++; }
  }

  const eps = (pendingN || growingN) ? await episodesOf(day, seg) : [];
  const rt = summarizeRealtime(blocks, b => {
    const l = labels[String(b.startTs)];
    const eff = Number(b.eff) || 0;
    if (l && l.workShare != null) {
      return {
        work: eff * (Number(l.workShare) || 0), neutral: eff * (Number(l.neutralShare) || 0),
        fun: eff * (Number(l.funShare) || 0), unknown: eff * (Number(l.unknownShare) || 0)
      };
    }
    const ks = kindSecOfBlock(b, eps);
    const known = ks.work + ks.neutral + ks.fun;
    // 未判块的缺口保留为未分类，不摊回三类。
    // 当天判定是实时的，只有少量内容进入未分类；次日补判后块有标签，
    // 走已判块分支（unknownShare 写盘时已摊平），未分类归零。
    // 无任何情节时整块记未分类，不冒充「沟通 / 等待」。
    const unknown = Math.max(0, eff - known);
    if (known <= 0) {
      return { work: 0, neutral: 0, fun: 0, unknown: eff };
    }
    return { work: ks.work, neutral: ks.neutral, fun: ks.fun, unknown };
  }, built);

  return {
    model: {
      work: rnd(model.work), neutral: rnd(model.neutral), fun: rnd(model.fun),
      // 未分类 = 已判定但未覆盖的部分（不含待判定 / 采集中整块）
      unclassified: Math.max(0, rnd(model.unknown - pendingSec)),
      // 已判定 = 在电脑前的时间减去待判定与采集中：三状态之和等于 eff，
      // 模型判定视图的百分比才能铺满 100%。
      // 因此包含 Foxus 自身用时（selfSec）与少量未成块的零碎时间。
      judged: Math.max(0, rnd(model.effSec - pendingSec - growingSec)),
      pending: rnd(pendingSec), pendingN,
      growing: rnd(growingSec), growingN,
      eff: rnd(model.effSec),
    },
    realtime: {
      work: rnd(rt.work), neutral: rnd(rt.neutral), fun: rnd(rt.fun),
      unclassified: rnd(rt.unclassified), eff: rnd(rt.effSec),
    },
  };
}

// ── 显示层快照：签名与组装 ──────────────────────────────
// 设计见 dev/2026-11-28-显示层快照设计.md 第二、五节。
function viewSigOf(day, seg) {
  const m = p => { try { return String(Math.round(fs.statSync(p).mtimeMs)); } catch { return '-'; } };
  const dayDir = path.join(DATA_DIR, '..');
  const parts = [String(VIEW_CACHE_VERSION)];
  const plain = path.join(DATA_DIR, day + '.jsonl');
  const gz = plain + '.gz';
  parts.push(fs.existsSync(plain) ? m(plain) : (fs.existsSync(gz) ? m(gz) : '-'));
  parts.push(m(path.join(dayDir, 'labels', day + '.json')));
  parts.push(m(path.join(dayDir, 'merges', day + '.json')));
  parts.push(m(path.join(DATA_DIR, day + '-web-visits.jsonl')));
  parts.push('k' + (seg ? seg.keepS : '-') + '|g' + (seg ? seg.glanceS : '-'));
  // 封存 / 归档状态变化时重建一次；重建后锁定，不再变化。
  parts.push(isSealed(day) || isArchived(day) ? 'L' : '-');
  return parts.join(';');
}

/** 现场组装快照（与 /api/labels 同源，附加 holes / stats / apps）。 */
async function composeView(day, seg, opts = {}) {
  const ds = readSettings();
  const sg = seg || { keepS: ds.keepS, glanceS: ds.glanceS };
  const v = await dayView(day, { seg: sg, live: true });
  const built = builtOf(day, sg);
  const today = day === dayKeyOf(Date.now());
  // 今天的未定稿段不进入快照：该段持续变化，进入快照会导致每次重建。
  const blocks = (v.blocks || []).filter(b => !(today && b.open));
  const rnd = x => Math.round(Number(x) || 0);
  // 条数与首末时刻：历史日页面不拉取原始记录，统计条与「程序启动 …」行依赖该数据。
  const recs0 = loadRecordsForDay(day);
  const stats = built ? {
    spanSec: rnd(built.spanSec), wallSec: rnd(built.wallSec), effSec: rnd(built.effSec),
    notHereSec: rnd(built.notHereSec), awaySec: rnd(built.awaySec),
    lockSec: rnd(built.lockSec), popupSec: rnd(built.popupSec),
    popupOnlySec: rnd(built.popupOnlySec), overlaySec: rnd(built.overlaySec),
    sleepSec: rnd(built.sleepSec), selfSec: rnd(built.selfSec),
    gapCount: rnd(built.gapCount), blockCount: (v.blocks || []).length,
    recCount: recs0.length,
    firstTs: recs0.length ? rnd(recs0[0].scrapeAt) : 0,
    lastTs: recs0.length ? rnd(recs0[recs0.length - 1].scrapeAt) : 0,
  } : null;
  const holes = (built && Array.isArray(built.holes) ? built.holes : [])
    .map(h => ({ start: rnd(h.start), end: rnd(h.end), kind: String(h.kind || '') }));
  const appMap = new Map();
  for (const sl of (built && built.slices) || []) {
    appMap.set(sl.app, (appMap.get(sl.app) || 0) + (Number(sl.sec) || 0));
  }
  const apps = [...appMap].map(([app, sec]) => [app, rnd(sec)])
    .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 40);
  // 逐片明细：「时间去向 → 程序明细」按 ts 定位块与情节，聚合数据无法提供时间。
  // 原样存储，单日约 2000 片。
  const slices = (built && Array.isArray(built.slices) ? built.slices : [])
    .map(s => ({ ts: s.ts, app: s.app, title: s.title, sec: s.sec, real: s.real }));
  let summary = null;
  try { summary = await summariesOf(day, v.blocks || [], v.labels || {}, sg); } catch { summary = null; }
  // 周视图精简块（与 computeWeekDay 格式一致）：s/e/sec/task/kind/parts。
  // 存入快照后，/api/week-view 无需读取标签文件。
  const labs0 = v.labels || {};
  // 周视图活动合并与扁平汇总：与 computeWeekDay 同一实现，
  // 存入快照后 /api/week-view 不再重算。
  // 必须先计算 acts：最近一块未定稿时，周视图标题需与日视图一致使用活动名。
  const sName = readSettings();
  const acts = Activities.activitiesOfDay(v.blocks || [], v.labels || {},
    { minW: sName.ruleNameMinW, maxW: sName.ruleNameMaxW }, v.merges || [], { group: false })
    .map(a => Activities.publicActivity(a));
  const actByStart = new Map(acts.map(a => [a.s, a]));
  const weekBlocks = (v.blocks || []).map(b => {
    if (b.open) {
      const a = actByStart.get(b.startTs);
      const parts = (a && Array.isArray(a.parts) ? a.parts : []).map(p => ({
        name: String(p.name || '').slice(0, 40),
        share: Number(p.share) || 0,
        kind: p.kind || 'unknown',
      }));
      return {
        s: b.startTs, e: b.endTs, sec: rnd(b.eff || b.span),
        task: String((a && a.activityName) || b.mainTitle || b.mainApp || '未知').slice(0, 40),
        kind: (a && a.kind) || 'unknown', parts
      };
    }
    const l = labs0[String(b.startTs)];
    const parts = (l && Array.isArray(l.parts) ? l.parts : []).map(p => ({
      name: String(p.name || '').slice(0, 40),
      share: Number(p.share) || 0,
      kind: p.kind || 'unknown',
    }));
    let kind = 'unknown';
    if (l && l.workShare != null) {
      kind = [['work', +l.workShare || 0], ['neutral', +l.neutralShare || 0],
      ['fun', +l.funShare || 0], ['unknown', +l.unknownShare || 0]]
        .sort((a, b) => b[1] - a[1])[0][0];
    }
    return {
      s: b.startTs, e: b.endTs, sec: rnd(b.eff || b.span),
      task: String((l && l.blockName) || b.mainTitle || b.mainApp || '未知').slice(0, 40),
      kind, parts,
    };
  });
  // 周视图日汇总：未锁定日期（今天、刚过零点尚未封存）使用实时推算值，
  // 与日视图「实时推算」同一口径；已封存 / 已归档日期保持锁定值。
  let weekSummary = null;
  if (built) {
    const lockedDay = isSealed(day) || isArchived(day) || opts.assumeLocked === true;
    try {
      if (lockedDay) {
        const sumBlocks0 = (v.blocks || []).filter(b => !b.open);
        const sum0 = summarize(sumBlocks0.length ? sumBlocks0 : (v.blocks || []),
          b => labs0[String(b.startTs)], built);
        weekSummary = {
          work: rnd(sum0.work), neutral: rnd(sum0.neutral), fun: rnd(sum0.fun),
          unknown: rnd(sum0.unknown), eff: rnd(sum0.effSec)
        };
      } else {
        const rt0 = summary && summary.realtime;
        weekSummary = rt0
          ? {
            work: rnd(rt0.work), neutral: rnd(rt0.neutral), fun: rnd(rt0.fun),
            unknown: rnd(rt0.unclassified), eff: rnd(rt0.eff)
          }
          : null;
      }
    } catch { weekSummary = null; }
  }
  return {
    day,
    viewCacheVersion: VIEW_CACHE_VERSION,
    ViewCacheSig: viewSigOf(day, sg),
    builtAt: Date.now(),
    judgeOn: readSettings().observeOn !== false,
    sealed: isSealed(day),
    archived: isArchived(day),
    blocks, merges: v.merges || [], summary, stats, holes, apps, slices, weekBlocks, acts, weekSummary,
    // 封存 / 归档后永久锁定，扫描与失效检查均跳过
    locked: isSealed(day) || isArchived(day),
  };
}

/** 取快照：命中（或已锁定）直接返回；否则按天加锁生成一次并落盘。 */
async function getView(day, seg, force) {
  // 今天不进入快照层：直接现算返回，不读写快照文件、不加锁。
  // 今天的加速由情节按块缓存负责。
  if (day === dayKeyOf(Date.now())) return composeView(day, seg);
  const hit = readViewCache(day);
  const sig = viewSigOf(day, seg);
  if (!force && hit && (isViewLocked(hit) || hit.ViewCacheSig === sig)) return hit;
  return withViewLock(day, async () => {
    const again = readViewCache(day);
    const sig2 = viewSigOf(day, seg);
    if (!force && again && (isViewLocked(again) || again.ViewCacheSig === sig2)) return again;
    const out = await composeView(day, seg);
    writeViewCache(day, out);
    return out;
  });
}

// ── 历史日永久显示快照：读路径 ──────────────────────────
// 有快照的历史日直接读取 observers/day/day-snapshots/<日>.json；
// 缺失、损坏或版本不符时回退到现算路径。快照只读，请求中不重建。
// 路径、缓存与版本校验位于 observers/day/day-snapshot.mjs（读写同一实现）。
// 状态（封存 / 归档 / 判定开关）不进入快照，按请求现取。

/** 快照 + 实时状态：状态字段不进快照，按当前封存 / 归档 / 判定开关现取。 */
function viewFromSnapshot(day, snap) {
  const sealed = isSealed(day), archived = isArchived(day);
  return {
    ...snap,
    sealed, archived,
    judgeOn: readSettings().observeOn !== false,
    locked: sealed || archived,
  };
}

/**
 * 为已锁定 / 已归档的日期生成永久显示快照。
 * 触发点：
 *   · 调度器准备锁定该日时（onDaySealed，传入 beforeSeal）：
 *     先生成并通过校验，调度器才写入锁定状态；
 *   · 服务启动后补足最近一段时间内已锁定但缺少快照的日期。
 * 今天与未定稿日不生成；已有快照不覆盖；校验失败不落盘并记录异常。
 */
const snapshotJobs = new Map();      // day → Promise（避免并发重复生成）

/** 同一个日子的生成任务只跑一遍；并发调用复用同一个 Promise。 */
function makeDaySnapshot(day, opts = {}) {
  const k = String(day || '');
  if (!k) return Promise.resolve({ ok: false, skipped: true, reason: 'bad-day' });
  if (snapshotJobs.has(k)) return snapshotJobs.get(k);
  const job = makeDaySnapshotOnce(k, opts).finally(() => snapshotJobs.delete(k));
  snapshotJobs.set(k, job);
  return job;
}

/**
 * 快照生成用：取该日标签中出现最多的切块门槛组合。
 * 快照固化为用户当天看到的内容，生成时不读取当前设置，
 * 避免用户在生成前修改 keepS / glanceS 导致快照变化。
 * 标签记录写标签时的门槛；无标签（无记录日）时使用 fallback。
 */
function segOfDay(day, fallback) {
  const labs = labelsForDay(day);
  const counts = new Map();
  for (const v of Object.values(labs)) {
    const k = Number(v.keepS), g = Number(v.glanceS);
    if (!(k > 0) || !(g > 0)) continue;
    const key = k + '/' + g;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = '', n = 0;
  for (const [key, c] of counts) if (c > n) { n = c; best = key; }
  if (!best) return fallback;
  const [k, g] = best.split('/').map(Number);
  return { keepS: k, glanceS: g };
}

async function makeDaySnapshotOnce(day, { beforeSeal = false } = {}) {
  if (!day || day >= dayKeyOf(Date.now())) {
    return { ok: false, skipped: true, reason: 'today' };
  }
  if (!beforeSeal && !isSealed(day) && !isArchived(day)) {
    return { ok: false, skipped: true, reason: 'not-final' };
  }
  const existing = readDaySnapshot(day);
  if (existing) {
    if (!beforeSeal) return { ok: true, skipped: true, reason: 'exists' };
    // 锁定前已有快照：先校验；不合法则不锁定，交由人工处理
    const vv = validateDaySnapshot(day, existing);
    if (vv.ok) return { ok: true, skipped: true, reason: 'exists' };
    return { ok: false, errors: vv.errors };
  }
  try {
    const s = readSettings();
    // 使用该日标签中的门槛（非当前设置），快照复现当天内容。
    const seg = segOfDay(day, { keepS: s.keepS, glanceS: s.glanceS });
    // beforeSeal：周汇总按「即将锁定」的口径算，不依赖 isSealed 的时序
    const view = await composeView(day, seg, { assumeLocked: beforeSeal });
    const lv = await dayView(day, { seg, live: true });
    const r = writeDaySnapshot(day, view, lv.labels, { beforeSeal });
    if (r.ok && !r.skipped) {
      // 写后回读并再次校验：锁定前必须确认文件合法。
      const back = readDaySnapshot(day);
      const vv = back ? validateDaySnapshot(day, back)
        : { ok: false, errors: ['回读不到快照'] };
      if (!vv.ok) {
        try {
          recordError('day-snapshot', 'check', [], null, {
            source: 'day', err: '回读校验失败：' + vv.errors.join('；'), note: day,
          });
        } catch { /* 写入失败同样返回失败结果 */ }
        console.log('  快照：' + day + ' 回读校验失败 —— ' + vv.errors.join('；'));
        return { ok: false, errors: vv.errors };
      }
      console.log('  快照：' + day + ' 已生成（' + r.blocks + ' 块 / ' + r.labels + ' 份标签）');
    } else if (!r.ok) {
      console.log('  快照：' + day + ' 生成失败，原始数据保留 —— ' + (r.errors || []).join('；'));
    }
    return r;
  } catch (e) {
    const msg = String((e && e.message) || e);
    try {
      recordError('day-snapshot', 'build', [], null, { source: 'day', err: msg, note: day });
    } catch { /* 写入失败同样返回 */ }
    console.log('  快照：' + day + ' 生成失败，原始数据保留 —— ' + msg);
    return { ok: false, errors: [msg] };
  }
}

/** 启动后补足最近 30 天内已封存但缺少快照的日期（最多 5 个，避免拖慢启动）。 */
async function ensureRecentDaySnapshots() {
  const today = dayKeyOf(Date.now());
  const cut = dayKeyOf(Date.now() - 30 * 86400000);
  let n = 0;
  for (const d of sealedDays()) {
    if (d < cut || d >= today) continue;
    if (readDaySnapshot(d)) continue;
    await makeDaySnapshot(d);
    if (++n >= 5) break;
  }
}

/**
 * 每天有多少条采集记录（时间线日期下拉使用）。
 * 仅统计行数、不解析 JSON：解析 56 MB 需要一秒以上，数行仅需数十毫秒。
 * 按文件分别缓存：今天的文件持续写入，整个签名每分钟变化；
 * 按文件缓存时仅该文件重算，其余文件沿用上次结果。
 */
// 后台扫描：仅扫描「昨天及以前、未锁定」的日期，签名变化时重建；
// 每轮最多重建 3 天，避免启动时长时间占用 CPU；今天不进入快照层。
// 使用「上一轮已验证」表：一轮扫描涉及 80 多个日期，
// 此前需逐个读取快照并解析才能判断是否重建；
// 记录「输入签名 + 快照文件 mtime/大小」，两者均未变化时跳过。
const viewScanSeen = new Map();     // day → { inputs, file }
let viewWarmQueue = [];
async function warmViewCache() {
  try {
    const today = dayKeyOf(Date.now());
    const s0 = readSettings();
    const seg0 = { keepS: s0.keepS, glanceS: s0.glanceS };
    const seenKey = day => {
      const p = viewCachePath(day);
      let file = 'none';
      try { const st = fs.statSync(p); file = st.mtimeMs + ':' + st.size; } catch { /* 无快照 */ }
      return { inputs: viewSigOf(day, seg0), file };
    };
    if (!viewWarmQueue.length) {
      const days = new Set([
        ...recordFiles().map(f => f.slice(0, 10)),
        ...Object.keys(readArchive().days || {}),
      ]);
      const need = [];
      let n = 0;
      // 封存 / 归档日期的快照已锁定、不重建，无需读取文件；
      // 扫描成本不随使用天数增长，通常仅需检查「昨天」。
      const sealedSet = new Set(sealedDays());
      const archDays = readArchive().days || {};
      for (const day of days) {
        if (day >= today) continue;
        if (sealedSet.has(day) || archDays[day]) continue;
        const k = seenKey(day);
        const seen = viewScanSeen.get(day);
        if (seen && seen.inputs === k.inputs && seen.file === k.file) continue;  // 上一轮已验证
        // 首轮无该表，每个日期均需解析快照；每 10 天让出一次事件循环
        if (++n % 10 === 0) await new Promise(res => setImmediate(res));
        const c = readViewCache(day);
        if (c && (isViewLocked(c) || c.ViewCacheSig === k.inputs)) {
          viewScanSeen.set(day, k);
          continue;
        }
        need.push(day);
      }
      if (viewScanSeen.size > 400) viewScanSeen.clear();   // 防止无限长
      need.sort();
      viewWarmQueue = need.slice(0, 3);
    }
    while (viewWarmQueue.length) {
      const day = viewWarmQueue.shift();
      const c = readViewCache(day);
      const k0 = seenKey(day);
      if (c && (isViewLocked(c) || c.ViewCacheSig === k0.inputs)) {
        viewScanSeen.set(day, k0);
        continue;
      }
      writeViewCache(day, await composeView(day, seg0));
      try { viewScanSeen.set(day, seenKey(day)); } catch { /* 记录失败不影响功能 */ }
      // 每个日期之间让出一次事件循环：composeView 为同步 CPU 计算，
      // 连续计算 3 天会阻塞 HTTP 请求。
      await new Promise(res => setImmediate(res));
    }
  } catch { /* 扫描失败不影响功能 */ }
}
setInterval(() => { warmViewCache(); }, 30 * 60 * 1000);
setTimeout(() => { warmViewCache(); }, 60 * 1000);

const _dayCounts = new Map();          // 文件名 → { mtime, n }
function recordCounts() {
  const counts = {};
  for (const f of recordFiles()) {
    const p = path.join(DATA_DIR, f);
    let mtime = 0;
    try { mtime = fs.statSync(p).mtimeMs; } catch { continue; }
    const hit = _dayCounts.get(f);
    let n;
    if (hit && hit.mtime === mtime) {
      n = hit.n;
    } else {
      n = 0;
      for (const line of fs.readFileSync(p, 'utf8').split('\n')) if (line.trim()) n++;
      _dayCounts.set(f, { mtime, n });
    }
    counts[f.slice(0, -6)] = n;        // 去除 .jsonl
  }
  // 冷天（已压缩）：条数在压缩时写入 archive.json，不再解压统计。
  for (const [day, e] of Object.entries(readArchive().days || {})) {
    if (counts[day] == null && e && e.records != null) counts[day] = e.records;
  }
  return counts;
}

/**
 * 进行中的段 → 页面可绘制的块。
 * 不写快照、不参与判定；仅让时间线在两次定稿之间保持内容。
 */
function openBlockOf(o) {
  const eff = Math.max(1, Number(o.eff) || Number(o.span) || 1);
  // 成分类别：未定稿段没有标签，类别来自情节继承
  //（调用方通过 episodesOf 按成分名与时间段补写 c.kind）；无匹配时记 unknown。
  const okKind = k => (k === 'work' || k === 'neutral' || k === 'fun') ? k : 'unknown';
  const tasks = (o.components || []).map(c => ({ name: c.name, sec: Number(c.sec) || 0, kind: okKind(c.kind) }));
  return {
    startTs: o.startTs, endTs: o.endTs, span: o.span, eff,
    state: 'open',
    tasks,
    parts: tasks.map(t => ({ name: t.name, sec: t.sec, kind: t.kind, share: t.sec / eff })),
    share: o.share, top1Share: tasks[0] ? tasks[0].sec / eff : 0,
    mainApp: '', mainTitle: '', mainKey: '', segs: [],
    // 程序明细：未判定块详情需显示「各程序占了多久」，
    // 由 live-blocks 从窗口段聚合；快照块在 /api/labels 中按 segs 补同一字段。
    items: Array.isArray(o.items) ? o.items : [],
  };
}

/**
 * 块内程序明细：从快照块的 segs 按 app + title 聚合。
 * 仅服务「没有标签的块」的详情，最多 40 条；已判定块使用标签中的成分明细。
 */
function itemsOfSegs(segs) {
  const m = new Map();
  for (const s of (Array.isArray(segs) ? segs : [])) {
    if (!s) continue;
    const app = String(s.app || '');
    const title = String(s.title || '');
    const k = app + '\u0000' + title;
    const x = m.get(k) || { app, title, sec: 0 };
    x.sec += Number(s.sec) || 0;
    m.set(k, x);
  }
  return [...m.values()].filter(x => x.sec > 0).sort((a, b) => b.sec - a.sec).slice(0, 40);
}

const pad2 = n => String(n).padStart(2, '0');
const dayKey = ts => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };

// ---------------------------------------------------------------------------
// 页面：将 segment.mjs 内联进模板（数据由页面自行请求 /api/records）
//
// 缓存键使用模板与 segment.mjs 的修改时间，否则服务运行期间修改模板不会生效。
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 模板片段
// 语法：{{include partials/xxx.html}} —— 服务端读取模板时展开一次，
// 浏览器收到的是拼接完成的整页，不额外发起请求。片段保持独立文件，修改后刷新生效。
// 缓存签名必须包含被包含文件的 mtime，否则修改片段而模板未动时页面不会更新。
// ---------------------------------------------------------------------------
const INCLUDE_RE = /\{\{include\s+([\w./-]+)\}\}/g;

function tplSig(file) {
  let sig = String(fs.statSync(file).mtimeMs);
  const txt = fs.readFileSync(file, 'utf8');
  for (const m of txt.matchAll(INCLUDE_RE)) {
    try { sig += '|' + fs.statSync(path.join(DIR, m[1])).mtimeMs; }
    catch { sig += '|missing:' + m[1]; }
  }
  return sig;
}

function readTpl(file) {
  return fs.readFileSync(file, 'utf8').replace(INCLUDE_RE, (_, rel) => {
    const abs = path.join(DIR, rel);
    // 仅允许 shared/ 内的相对路径，拒绝 ..
    if (!abs.startsWith(DIR + path.sep)) return '<!-- include 越界：' + rel + ' -->';
    try { return fs.readFileSync(abs, 'utf8'); }
    catch { return '<!-- include 缺失：' + rel + ' -->'; }
  });
}

let pageCache = { sig: '', html: null };

// 传输压缩：页面 HTML 与前端脚本经由本机 HTTP 传输，内容不变时无需重复计算 gzip。
// gzKey 包含文件修改时间与页面签名，变化时自动更换。
const _gzCache = new Map();
function sendText(req, res, code, body, type, cache = 'no-store', gzKey = '') {
  const text = String(body);
  // gzKey：字符串表示压缩并缓存；空串表示压缩但不缓存（每次都变的 JSON）；null 表示不压缩
  if (gzKey != null && Buffer.byteLength(text) >= 1024
    && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    let gz = gzKey ? _gzCache.get(gzKey) : null;
    if (!gz) {
      gz = zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 6 });
      if (gzKey) {
        if (_gzCache.size > 48) _gzCache.clear();
        _gzCache.set(gzKey, gz);
      }
    }
    res.writeHead(code, {
      'Content-Type': type, 'Content-Length': gz.length,
      'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Cache-Control': cache
    });
    return res.end(gz);
  }
  return send(res, code, text, type, cache);
}

/**
 * JSON 响应：大响应同样使用 gzip（records 单次 1.1 MB、labels 375 KB），
 * 页面每次打开与 10 秒自动刷新均需拉取。小响应（<1 KB）跳过压缩。
 * 仅用于大接口；其余仍走 send()，不改变缓存头与行为。
 */
function sendJson(req, res, code, obj, cache = 'no-store') {
  return sendText(req, res, code, JSON.stringify(obj),
    'application/json; charset=utf-8', cache, '');
}

// 首屏三份库：此前内联在页面脚本中，每次打开需解析约 300 KB。
// 现改为独立文件，URL 携带 ?v=修改时间，内容变化时 URL 变化，可长期缓存。
// 内容与内联时一致：移除 import/export（页面为普通脚本，无模块系统）。
const PAGE_LIBS = {
  '/js/activity-grouping.js': [['activity-grouping.js']],
  '/js/activities.js': [['activities.js']],
  // segment 依赖 app-name 的 normApp（内联时位于其前）
  '/js/segment.js': [['app-name.mjs'], ['..', 'observers', 'day', 'segment.mjs']],
};
const _libCache = new Map();        // url → { sig, body }
function pageLibFiles(url) {
  const spec = PAGE_LIBS[url];
  if (!spec) return null;
  return spec.map(parts => path.join(DIR, ...parts));
}
function pageLibBody(url) {
  const files = pageLibFiles(url);
  if (!files) return null;
  let sig = '';
  try { sig = files.map(f => fs.statSync(f).mtimeMs).join('|'); } catch { return null; }
  const hit = _libCache.get(url);
  if (hit && hit.sig === sig) return hit.body;
  const body = files.map(f => fs.readFileSync(f, 'utf8')
    .replace(/^import[^;]*;/gm, '')
    .replace(/^export /gm, '')).join('\n');
  _libCache.set(url, { sig, body });
  return body;
}

/** 库文件的版本签名（用作 gzip 缓存键）。 */
function pageLibSig(url) {
  const files = pageLibFiles(url);
  if (!files) return '';
  try { return files.map(f => fs.statSync(f).mtimeMs).join('|'); } catch { return ''; }
}

function buildPage() {
  const tplFile = path.join(DIR, 'timeline.template.html');
  const mainFile = path.join(DIR, 'js', 'page-main.js');
  const segFile = path.join(DIR, '..', 'observers', 'day', 'segment.mjs');
  const appNameFile = path.join(DIR, 'app-name.mjs');
  const actFile = path.join(DIR, 'activity-grouping.js');
  const actsFile = path.join(DIR, 'activities.js');
  const mt = f => String(fs.statSync(f).mtimeMs);
  const sig = tplSig(tplFile) + ':' + mt(mainFile) + ':' + mt(segFile)
    + ':' + mt(appNameFile)
    + ':' + mt(actFile) + ':' + mt(actsFile);
  if (pageCache.html && pageCache.sig === sig) return pageCache.html;

  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  pageCache = {
    sig,
    html: tpl
      // 三份库与主脚本的版本号：任一源文件变化时 URL 变化，浏览器重新获取
      .split('__V_MAIN__').join(mt(mainFile))
      .split('__V_ACTG__').join(mt(actFile))
      .split('__V_ACTS__').join(mt(actsFile))
      .split('__V_SEG__').join(mt(segFile) + '-' + mt(appNameFile))
      .split('__BUILT__').join(built)
      .split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC)
      .split('__DATA__').join('[]'),
  };
  return pageCache.html;
}

/**
 * 首页 HTML：在缓存的模板上注入数据根身份与界面偏好（2026-12-12）。
 *
 * 注入点在页面最前面的脚本里，早于任何读取 localStorage 的代码：
 *   · 数据根更换 → 页面清空旧缓存，首帧即按首态渲染；
 *   · 换机器 / 清过用户态 → 页面写回数据根里的界面偏好，首帧即正确。
 * 模板本身仍按修改时间缓存；这里每次请求只做一次字符串替换。
 */
function pageHtml() {
  const boot = uiBootState();
  // 扩展的实际加载目录（安装态为固定副本，见文件头的 EXT_DIR）。
  // 新手引导第 3 步直接显示这个绝对路径，避免用户按“安装目录\observers”找错。
  boot.extensionDir = EXT_DIR;
  const json = JSON.stringify(boot).replace(/</g, '\\u003c');
  return {
    html: buildPage().replace('__UI_BOOT__', () => json),
    sig: pageCache.sig + ':' + boot.rootId + ':' + boot.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// 「开发者模式」门禁已退役（devGateHtml / devGate 已删除）。
// 原判据为设置中的 devMode，允许任何人自助开启，无法起到限制作用。
// 当前访问控制：
//   · 判定详情 / 异常记录 / 存储与台账 → 公开，位于「高级」页；
//   · 提示词 / 变量总表 → 界面不提供入口，仅通过 URL 访问。
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 异常记录（/errors）：记录未产生结论的模型调用及其请求与响应。
// 该页回答「哪里出错」，内容包含提示词原文与模型原话，因此独立成页。
// 缓存按 mtime，形态与 buildStatsPage 一致。
// ---------------------------------------------------------------------------
let errorsCache = { sig: '', html: null };
function buildErrorsPage() {
  const tplFile = path.join(DIR, 'errors.template.html');
  const sig = tplSig(tplFile);
  if (errorsCache.html && errorsCache.sig === sig) return errorsCache.html;
  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  errorsCache = {
    sig,
    html: tpl.split('__BUILT__').join(built).split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC),
  };
  return errorsCache.html;
}

// ---------------------------------------------------------------------------
// 存储与台账（/storage）：按功能归属展示本地持久化数据。
//   数据由 storage.mjs 现扫磁盘（大小 / 最后写入），保留期从各模块常量现取。
// ---------------------------------------------------------------------------
let storageCache = { sig: '', html: null };
function buildStoragePage() {
  const tplFile = path.join(DIR, 'storage.template.html');
  const sig = tplSig(tplFile);
  if (storageCache.html && storageCache.sig === sig) return storageCache.html;
  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  storageCache = {
    sig,
    html: tpl.split('__BUILT__').join(built).split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC),
  };
  return storageCache.html;
}

// ---------------------------------------------------------------------------
// 判定详情（/judgement）：记录单次判定的完整依据。
// 数据来自 AI 总账（shared/ai-calls/），每次调用的完整往来均落盘。
// 该页同时是全项目账本的总目录（「落档自检」一节）。
// 缓存按 mtime，形态与 buildErrorsPage 一致。
// ---------------------------------------------------------------------------
let judgementCache = { sig: '', html: null };
function buildJudgementPage() {
  const tplFile = path.join(DIR, 'judgement.template.html');
  const sig = tplSig(tplFile);
  if (judgementCache.html && judgementCache.sig === sig) return judgementCache.html;
  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  judgementCache = {
    sig,
    html: tpl.split('__BUILT__').join(built).split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC),
  };
  return judgementCache.html;
}

// ---------------------------------------------------------------------------
// 变量总表（/limits）：只读，集中展示全项目可调数值。
// 原为「限额管理」页；可改项已陆续迁移，当前没有可改项，仅保留变量总表。
// 数据来自 /api/vars，每次打开现拉。缓存按 mtime。
// ---------------------------------------------------------------------------
let limitsCache = { sig: '', html: null };
function buildLimitsPage() {
  const tplFile = path.join(DIR, 'limits.template.html');
  const sig = tplSig(tplFile);
  if (limitsCache.html && limitsCache.sig === sig) return limitsCache.html;
  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  limitsCache = {
    sig,
    html: tpl.split('__BUILT__').join(built).split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC),
  };
  return limitsCache.html;
}

// ---------------------------------------------------------------------------
// 限额提醒窗口页（/limit-alert）：外壳的独立置顶窗口加载该页。
// 是否弹出不在本页判断：外壳依据 /api/limit-alerts 记录状态。
// 本页负责绘制并向外壳发回三个出口（关闭 / 暂不处理 / 打开限额管理）。
// ---------------------------------------------------------------------------
let limitAlertCache = { sig: '', html: null };
function buildLimitAlertPage() {
  const tplFile = path.join(DIR, 'limit-alert.template.html');
  const sig = tplSig(tplFile);
  if (limitAlertCache.html && limitAlertCache.sig === sig) return limitAlertCache.html;
  limitAlertCache = { sig, html: readTpl(tplFile) };
  return limitAlertCache.html;
}

// ---------------------------------------------------------------------------
// 提示词面板（/prompts）：九份 AI 提示词，只读展示。
// 默认值不在此复制：九份默认原文位于各自源文件（登记表在 shared/prompts.mjs），
// 此处仅汇总展示；复制默认值会导致两处漂移。
// ---------------------------------------------------------------------------
let promptsCache = { sig: '', html: null };
function buildPromptsPage() {
  const tplFile = path.join(DIR, 'prompts.template.html');
  const sig = tplSig(tplFile);
  if (promptsCache.html && promptsCache.sig === sig) return promptsCache.html;
  const tpl = readTpl(tplFile);
  const d = new Date();
  const built = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  promptsCache = {
    sig,
    html: tpl.split('__BUILT__').join(built).split('__VERSIONS__').join(VERSION_LINE).split('__VERSION_PUBLIC__').join(VERSION_PUBLIC),
  };
  return promptsCache.html;
}

/** 九份提示词的默认原文，从各自源文件现取（扩展三份从 background.js 提取）。 */
function promptsCatalog() {
  return {
    ...backgroundDefaults(),                       // page / site
    coarse: WJ_PROMPTS.coarse,
    fine: WJ_PROMPTS.fine,
    appealWin: WJ_PROMPTS.appealWin,
    windowName: WINDOW_NAME_SYSTEM,
    blockName: BLOCK_NAME_SYSTEM,
    appealPage: PA_PROMPTS.appealPage,
    appealSite: SA_PROMPTS.appealSite,
    toolSite: TOOL_SITE_PROMPT,
  };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
/**
 * 为网页访问段补写 basis / basisWhy。
 * 访问段是原料：仅记录「当时判成了什么」（action / 分数 / 依据），
 * 不写入「归成了什么类别」；类别由 Day 在归属后从情节计算。
 */
function enrichVisit(v) {
  // 依据：扩展携带 basisTrace 时使用新入口；未携带时依据留空。
  // buildBasisTrace 按优先级匹配且不抛出异常：无法识别的层跳过，全部未命中时使用兜底。
  if (v.basisTrace) {
    const r = buildBasisTrace({
      side: v.basisTrace.btSide, hits: v.basisTrace.hits,
      call: v.basisTrace.call, reuse: v.basisTrace.reuse, subject: v.basisTrace.subject,
    });
    v.basis = r.basis;
    v.basisWhy = r.basisWhy;
    v.basisTrace = r.basisTrace;
  } else {
    v.basisTrace = null;
  }

  // 转译统一走新转译层：优先使用落盘值，缺失时依据留空。
  // 必须在补写 pageAction='pass' 之前计算，否则会把「没有结论」误判为「有结论、放行」，
  // 记为 fallback-no-content。
  const m = visitMapping(v);
  v.basis = m.basis;
  v.basisWhy = m.basisWhy;

  // 没有结论的段：证据层保留原始事实，不推断类别。
  if (!v.pageAction) {
    v.pageAction = 'pass';
    v.pageWhy = 'no-verdict';
  }
  return v;
}

function send(res, code, body, type = 'application/json; charset=utf-8', cache = 'no-store') {
  const buf = Buffer.isBuffer(body) ? body
    : typeof body === 'string' ? Buffer.from(body, 'utf8')
      : Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': cache });
  res.end(buf);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > limit) { reject(new Error('请求体太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

// 仅接受本机请求。检查 Host 头：若不是 localhost 或 127.0.0.1 而是域名，
// 说明存在 DNS 重绑定（把外网域名解析到本机），直接拒绝。
function hostOk(req) {
  const h = String(req.headers.host || '').split(':')[0].toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------
let sched = null;      // 攒批调度器，监听端口后启动

// ── 窗口判定：桌面端仅查询缓存，未判过的进入队列，攒批后调用 AI ──
// 桌面端每 400 毫秒判定一轮，不能每轮调用 AI；此处是唯一消耗 AI 额度的窗口判定入口。
// 产出为「窗口 → 判定」表，桌面端将其作为第三档判据（前两档为内置规则与用户名单）。
// ── 判定流水：桌面端每次判定上报一条，无论是否调用 AI ──
//
// 仅查看「判过的窗口」表不够：该表按窗口去重，每个窗口只保留最后一条，
// 无法反映当前实际使用的结论。
// 流水每次都记录：主体、时刻、结论、依据与是否遮罩。
//
// 内存副本在重启后清空，用于回答「刚刚发生了什么」，不作为历史账。
// ── 判定流水落盘 ────────────────────────────────────────
// 按天写入 JSONL，保留期跟随 retentionDays（启动清理时传入），超期自动删除。
// 内存副本保留（界面每 3 秒刷新，读取文件过慢）；
// 按天查阅历史读取文件，不受内存条数上限影响。
const DEC_DIR = dataPath('observers/desktop/decisions');
// 两个数值含义不同，不可合并：
//   · KEEP 表示文件在磁盘上保留的天数（默认 DEC_KEEP_DAYS，实际跟随 retentionDays）；
//   · LOAD 表示启动时读回内存的天数。内存副本供「今天的实时视图」与
//     粗缓存表的「使用次数」使用；按天查阅历史直接读取文件，不受这两个数值约束。
//   LOAD 随 KEEP 一起增大会延长启动解析时间并改变统计口径。
const DEC_KEEP_DAYS = 30;
const DEC_LOAD_DAYS = 3;

/** 明细证据的保留天数：所有按天落盘的账本共用该口径。 */
const detailKeepDays = () => retentionDays(readSettings().retentionDays);

/**
 * 读取当前前台窗口，读取一次即可（耗时数毫秒）；无法读取时返回 null。
 * 只读调用，与采集器、内容抽样使用同一后端。
 */
let pageRowLastFg = null;     // 上次核对时读取的前台窗口（供调用方回显，便于排查）

/**
 * 扩展最后一次推送设置的时刻与内容（诊断用，仅存内存）。
 *
 * 仅凭 browser-settings.json 的 lastPull（扩展拉取的时刻）无法判断推送方向：
 * 该字段只能证明扩展存活、GET 请求正常，无法证明 POST 请求正常。
 * 两个方向分别记录，可区分「未推送」「推送失败」与「已接收但未写入」。
 * 页面的同步状态条同时显示这两个数值。
 */
function readLastPush() { return readBrowserSettings().lastPush; }

/**
 * 浏览器进程是否在运行（只用于页面提示，不参与判定）。
 *
 * 扩展失联时，浏览器关着属于正常状态，不应提示；浏览器开着却没有上报，
 * 才说明扩展被禁用、移除或页面未重载。服务端不能主动询问扩展，但可以查
 * 顶层窗口里是否存在浏览器进程。窗口枚举包含最小化窗口，不区分可见性。
 *
 * 结果缓存 10 秒：页面每 10 秒轮询一次，重复枚举窗口没有必要。
 * 浏览器无窗口驻留（关闭全部窗口但后台进程仍在）时判为未运行，按保守处理。
 */
let _browserRunAt = 0, _browserRunMap = { edge: false, chrome: false }, _browserRunSince = 0;
async function browserRunningCached() {
  const now = Date.now();
  if (now - _browserRunAt < 10000) return _browserRunMap;
  _browserRunAt = now;
  try {
    const w = await import('./backends/win32.mjs');
    if (typeof w.listWindows !== 'function') { _browserRunMap = { edge: false, chrome: false }; return _browserRunMap; }
    // 只统计可见（或最小化）窗口：浏览器关闭后进程可能短期驻留，
    // 仍带隐藏的顶层窗口；按 app 集合判断会把已关闭的浏览器算作运行中。
    // 最小化窗口仍算运行（用户还在用它）。
    const apps = new Set(w.listWindows()
      .filter(x => x.vis || x.min)
      .map(x => String(x.app || '').toLowerCase()));
    // 按浏览器分别判断（2026-12-14）：同步条与引导需要区分「Edge 在跑、Chrome 没开」。
    _browserRunMap = { edge: apps.has('msedge'), chrome: apps.has('chrome') };
  } catch { _browserRunMap = { edge: false, chrome: false }; }
  // 记录浏览器本次「首次被观察到在运行」的时刻：字段保留供诊断
  // （页面已改为按浏览器判断失联，不再使用该值做宽限）。
  if (_browserRunMap.edge || _browserRunMap.chrome) {
    if (!_browserRunSince) _browserRunSince = now;
  } else {
    _browserRunSince = 0;
  }
  return _browserRunMap;
}

/**
 * 根据 User-Agent 识别浏览器家族。
 * Edge 的 UA 同时包含 Chrome/，必须先判断 Edg/；Opera 与 Brave 同理。
 */
function uaFamily(ua) {
  const s = String(ua || '');
  if (/(?:^|\s)Edg(?:e)?\//.test(s)) return 'edge';
  if (/(?:^|\s)OPR\//.test(s)) return 'opera';
  if (/(?:^|\s)Brave\//.test(s)) return 'brave';
  if (/(?:^|\s)Chrome\//.test(s)) return 'chrome';
  return 'other';
}

function foregroundNow() {
  if (!fgSample) return null;
  try { return fgSample(); } catch { return null; }
}

/**
 * 判断该网页判定是否值得记入流水：用户此刻是否确实在该页面。
 *
 * 扩展判断「用户是否在查看该页」依据的是页面可见性（document.hidden），
 * 该信号只知道标签页是否切到后台，不知道系统前台窗口。
 * 浏览器窗口被其他程序遮盖时扩展仍会上报，运行日志因此出现用户未查看的页面。
 * 此处使用采集器的只读调用核对前台窗口是否为该浏览器。
 *
 * 标题比对已删除：原判据「前台窗口标题是否包含该页」会误伤 Gemini 对话页，
 * 判定行标题为页面结构标题，窗口标题与之不一致，比对必然失败。
 * 后台标签页已由页面侧的「后台不判」拦截，标题判据属于冗余启发式。
 *
 * 无法判断时一律记录（返回 true）：无法读取前台窗口或进程名为空时同样记录。
 * 流水的价值在于记录发生的事实，宁可多记一条也不遗漏。
 */
// 判定发起时的占位行：key → 发起时刻。
// 结论返回时用户已切走，据此证明发起时正在查看该页，并让事件落在发起时刻。
const pagePendingRecent = new Map();
const PAGE_PENDING_TTL_MS = 120000;

function pageRowWorthLogging(app, _title) {
  const fg = foregroundNow();
  pageRowLastFg = fg ? { app: String(fg.app || ''), title: String(fg.title || '').slice(0, 40) } : null;
  if (!fg) return true;                       // 无法读取前台窗口：不拦截
  const norm = x => String(x || '').toLowerCase().replace(/\s+/g, '');
  const fgApp = norm(fg.app).replace(/\.exe$/, '');
  const wantApp = norm(app).replace(/\.exe$/, '');
  if (!fgApp || !wantApp) return true;
  if (fgApp !== wantApp) return false;        // 前台窗口不是该浏览器
  return true;
}

function dayKeyOf(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 当天各项限额的用量（/api/limits 与 /api/limit-alerts 共用）。
 * 键名见 limits.mjs 的 LIMIT_USAGE_KEY。
 */
function limitUsageToday() {
  const today = readUsage().days.find(d => d.day === dayKeyOf(Date.now())) || null;
  const used = k => (today && today[k] && today[k].calls) || 0;
  return {
    v1: used('windowNameCap'), v2: used('blockNameCap'),
    coarse: used('coarse'), deepen: used('deepen'),
    sample: used('sample'), vision: used('vision'),
    appeal: used('appealT') + used('apxImg'),
    page: used('page'), siteKind: used('siteKind'), site: used('toolSite'),
  };
}

/**
 * 某域名近 7 天的判定统计，供工具站复核使用。
 *
 * 仅统计网页行（src='page'，含 host），有效判定指实际调用 AI 而非缓存命中
 * （by='page-ai' 且 cached=0）。规则命中、工具站免判与后台丢弃的记录不计入样本。
 *
 * 返回 { calls, blocks, days, segs:[{seg,n}], title }：
 *   · segs  按 URL 路径第一段聚合（'/' 单独成段）
 *   · title 最近一条非空标题，供模型判断站点用途
 */
function siteStats7d(host) {
  const now = Date.now();
  let calls = 0, blocks = 0;
  const daySet = new Set();
  const gmap = new Map();          // prefix → { total, allowed, blocked, aTitles, bTitles }
  let title = '';
  const pushTitle = (arr, t) => {
    const v = String(t || '').trim().slice(0, 40);
    if (v && arr.length < 3 && !arr.includes(v)) arr.push(v);
  };
  for (let i = 0; i < 7; i++) {
    const d = new Date(now - i * 86400000);
    const day = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    const f = path.join(DEC_DIR, day + '.jsonl');
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      // 流水可能包含 www. 前缀（网页上报使用 location.hostname），统一去除后比较
      if (String(o.host || '').replace(/^www[.]/, '') !== host) continue;
      if (o.basisWhy !== 'ai-page-content' || o.cached) continue;   // 仅统计实际调用 AI 的判定
      calls++;
      daySet.add(day);
      const blocked = IS_MASK(o.action);
      if (blocked) blocks++;
      let seg = '/';
      try {
        const u = new URL(String(o.url || ''));
        seg = '/' + (u.pathname.split('/')[1] || '');
      } catch { /* 地址无效时归入首页段 */ }
      const g = gmap.get(seg) || { prefix: seg, total: 0, allowed: 0, blocked: 0, aTitles: [], bTitles: [] };
      g.total++;
      if (blocked) g.blocked++; else g.allowed++;
      if (blocked) pushTitle(g.bTitles, o.title); else pushTitle(g.aTitles, o.title);
      gmap.set(seg, g);
      if (!title && o.title) title = String(o.title).slice(0, 80);
    }
  }
  const groups = [...gmap.values()].sort((a, b) => b.total - a.total);
  // segs 仅供 suggestScope / normalizeAiScope 使用（仅关心段与次数）
  const segs = groups.map(g => ({ seg: g.prefix, n: g.total }));
  return { calls, blocks, days: daySet.size, segs, groups, title };
}

/**
 * 免判前缀的规范写法：空或 / 表示整站，其余补前导斜杠、去尾部斜杠。
 * 与 observers/browser/content.js 的 toolSiteHit 口径一致：那边用于匹配，
 * 此处用于比较范围宽窄，写法必须一致，否则同一段会被识别为两段。
 */
function normPrefix(p) {
  let s = String(p || '').trim().replace(/[?#].*$/, '');
  if (!s) return '/';
  if (s[0] !== '/') s = '/' + s;
  s = s.replace(/\/+$/, '');
  return s || '/';
}

/** 判断前缀 a 是否覆盖 b（/ 覆盖全部；前缀后必须为 / 或已结束）。 */
function prefixCovers(a, b) {
  const A = normPrefix(a), B = normPrefix(b);
  if (A === '/') return true;
  return B === A || B.indexOf(A + '/') === 0;
}

/**
 * 判断新范围是否宽于现有范围。
 * 判据：覆盖现有每一段且确实新增内容（新增前缀或放宽某段）。
 * 现有范围已是整站时不视为更宽；新范围未覆盖旧范围（变窄或平移）时同样不视为更宽。
 */
function scopeWider(next, cur) {
  const N = (Array.isArray(next) ? next : []).map(normPrefix);
  const C = (Array.isArray(cur) ? cur : []).map(normPrefix);
  const isWhole = (arr) => !arr.length || arr.indexOf('/') >= 0;
  if (isWhole(C)) return false;
  if (isWhole(N)) return true;
  if (!C.every(c => N.some(n => prefixCovers(n, c)))) return false;
  return !(N.length === C.length && C.every(c => N.some(n => n === c)));
}

// 动作取值中视为拦截结论的项（送继承时 mask-release / mask-off 归入 mask）。
const IS_MASK = a => a === 'mask' || a === 'mask-release' || a === 'mask-off';

function appendDecision(rec) {
  try {
    fs.mkdirSync(DEC_DIR, { recursive: true });
    fs.appendFileSync(path.join(DEC_DIR, dayKeyOf(rec.writtenAt) + '.jsonl'),
      JSON.stringify({ t: ledgerStamp(rec.writtenAt), ...rec }) + '\n', 'utf8');
  } catch { /* 写入失败不影响判定本身 */ }
}

/**
 * 构造判定行的依据。
 * 请求体携带 basisTrace 时由 buildBasisTrace 重新构造并计算，不采信写端结论。
 * 未携带时依据留空（旧译码器已删除，当前写端均携带 basisTrace）。
 * 携带但内容不合格时抛出异常，不退回旧译码器。
 */
function decisionBasis(d = {}) {
  const bt = d.basisTrace;
  if (!bt) {
    return {
      side: String(d.evSide || '') === 'page' ? 'page' : 'win',
      basis: '', basisWhy: '', basisTrace: null,
    };
  }
  const r = buildBasisTrace({
    side: bt.btSide, hits: bt.hits, call: bt.call, reuse: bt.reuse, subject: bt.subject,
  });
  return { side: r.basisTrace.btSide, ...r };
}

/**
 * 组装判定行字段（从 /api/decisions 中抽出）。
 * 客户端上报的行与服务端补写的迟到结论行均使用该函数，避免两份拼装逻辑漂移。
 * 字段口径见 dev/数据字段总表.md 第二节。
 */
function buildDecisionRec(d, writtenAt, detached = 0) {
  // 依据：携带 basisTrace 时走新入口，不保留旧译码器回退。
  // buildBasisTrace 不抛出异常：无法识别的层跳过，全部未命中时记 fallback-no-content。
  const basisInfo = decisionBasis(d);
  const isPageRow = basisInfo.side === 'page';
  const rec = {
    // 该行写入文件的时刻。
    writtenAt,
    // t 为 writtenAt 的格式化版本，由服务端统一补写，避免写入方各算一份产生差异。
    t: fmtTs(writtenAt),
    app: String(d.app).slice(0, 40),
    title: String(d.title || '').slice(0, 80),
    key: String(d.key || '').slice(0, 300),   // 界面据此在缓存中定位该行详情
    cls: String(d.cls || '').slice(0, 80),       // 窗口 key 的第二段，表头需显示完整 key
    // 判定行字段统一使用 ev 前缀，避免与情节、缓存、块标签的同名字段冲突
    //（见 dev/数据字段总表.md 的「同名清单」）。落盘只写新名，请求体按新名接收。
    // 侧别：与判定条目对齐；evSrc 已停止写入。
    evSide: isPageRow ? 'page' : 'win',
    // 展示文本：携带 basisTrace 的行由 basisWhy 映射，写端不再发送 label。
    // evLabel 仅供服务端补写的行（迟到结论）使用，网络请求不识别该键。
    evLabel: basisInfo.basisTrace
      ? String(d.evLabel || BASIS_WHY_TEXT[basisInfo.basisWhy] || basisInfo.basisWhy).slice(0, 40)
      : String(d.evLabel || '').slice(0, 40),
    action: IS_MASK(d.action) ? d.action : 'pass',
    // 带 Seen 后缀的字段为判定时刻的快照，不是当前值（当前值在 window-cache.json）。
    dSeen: numOr(d.dSeen),
    cSeen: numOr(d.cSeen),
    catSeen: String(d.catSeen || '').slice(0, 16),
    catSeenBy: String(d.catSeenBy || '').slice(0, 16),
    // 站点类别快照。
    siteKind: String(d.siteKind || '').slice(0, 16),
    // 1 表示该结论来自内容身份仓库（24 小时内已判，未调用模型）。
    cached: d.cached ? 1 : 0,
    r: String(d.r || '').slice(0, 80),          // 一句话理由
    // 本次结论生效的时刻。缓存沿用与规则放行均记本次；缺失时等于写入时刻。
    decidedAt: Number(d.decidedAt) || writtenAt,
    // 仅「AI 判为 system、未经用户确认」的行为 1。
    sysPending: d.sysPending ? 1 : 0,
    // 表示该行仅为占位，结论尚未返回，判据为 basisTrace.subject。
    // 该标记同时决定判块签名是否跳过该行，遗漏时占位行会进入签名。
    rowQueued: (basisInfo.basisTrace && basisInfo.basisTrace.subject === 'queued') ? 1 : 0,
    // 判定条目来源，由 shared/basis-trace.mjs 计算，不参与判块签名。
    basis: basisInfo.basis,
    basisWhy: basisInfo.basisWhy,
    // 判定发起时用户正在查看，结论返回前已切走。
    detached: detached ? 1 : 0,
    // ── 仅扩展上报的网页行存在（src = page）──────────────────
    host: String(d.host || '').slice(0, 120),
    url: String(d.url || '').slice(0, 300),
    // 判定发起时页面处于前台：1 表示内容脚本判定那一刻可见且有焦点。
    // 恒写 0/1，旧扩展与历史行为 0。该字段是没有占位行时的前台证据，
    // 与 detached（占位行证据）并列，见 /api/decisions 的丢弃分支。
    fgSeen: d.fgSeen ? 1 : 0,
    // 判定当时自动拦截遮罩是否关闭（仅记录模式）。恒写 0/1，由服务端按当前总开关写入；
    // 运行日志据此显示「拦截·仅记录」/「放行·仅记录」。历史行无该字段，按 action=mask-off 识别。
    maskOffSeen: getControls().maskOn ? 0 : 1,
  };
  // ── 该段连续前台会话的起点 ──────────
  // 恒写，不允许条件字段。缺失或非法值写 0，表示本次上报未携带会话起点。
  rec.fgAt = Number(d.fgAt) || 0;
  // 依据事实。恒写：未携带 basisTrace 的行写 null，不省略键。
  rec.basisTrace = basisInfo.basisTrace || null;
  // 1 表示服务端补写的迟到结论行：结论产生时窗口已不在前台，该行只记录结论，
  // 不是拦放动作。恒写 0/1：缺失与 0 语义相同，缺省会使读端多出一个分支。
  rec.verdictOnly = d.verdictOnly ? 1 : 0;
  return rec;
}

/**
 * 运行日志中哪些档位的结论由 AI 产生（按 basisWhy 识别）。
 *
 * 判定详情页补历史时仅识别这些档位：规则、名单与放行出口的记录
 * 并非 AI 判定，混入会导致调用次数统计偏高。
 */
const WHY_KIND = {
  'ai-win-coarse': 'coarse', 'ai-win-title': 'title',
  'ai-win-content': 'deepen', 'ai-win-sample': 'sample',
  'ai-win-vision': 'vision', 'user-appeal': 'appeal',
  'ai-page-content': 'page'
};

/**
 * 将运行日志的一行转换为判定详情页所需形状。
 *
 * 这是拼合结果，不是等价转换，两处差异需在页面上说明：
 *   1. 没有 AI 往来（提示词与模型原话），运行日志不存储这两项，
 *      这正是 AI 总账存在的原因。fromLog: true 是供界面识别的标记。
 *   2. 运行日志记录判定事件而非调用：src: 'cache' 的记录使用已有结论，本次未调用模型。
 *      因此条数与总账不一致，不能据此统计调用次数。
 */
function decisionAsCall(d) {
  const side = d.evSide === 'page' ? 'page' : 'win';
  return {
    // 判定详情页按 AI 调用的统一形状读取 ts；判定行的落盘字段名为 writtenAt。
    ts: d.writtenAt || 0,
    cid: '',                       // 无 cid 时无法打开 AI 往来（由 fromLog 告知界面）
    kind: WHY_KIND[d.basisWhy] || (d.basis === 'ai' ? 'ai' : ''),
    model: '', ms: null, ok: true, fail: '', err: '',
    target: {
      app: d.app || '', cls: d.cls || '', title: d.title || '',
      key: d.key || '', host: d.host || '', url: d.url || '',
      n: null, src: side === 'page' ? 'browser' : 'desktop'
    },
    action: IS_MASK(d.action) ? d.action : 'pass',
    cat: d.catSeen || '',
    d: (typeof d.dSeen === 'number') ? d.dSeen : null,
    c: (typeof d.cSeen === 'number') ? d.cSeen : null,
    by: d.evLabel || '', src: side, r: d.r || '',
    // 本次依据：新判定行自带 basis / basisWhy，页面优先使用；
    // src 由 evSide 得出，仅作展示。
    basis: d.basis || '', basisWhy: d.basisWhy || '',
    vat: d.decidedAt || null, items: null,
    fromLog: true,
    prompt: [], reply: '', thinking: '',
  };
}

/**
 * 旧记录的站点性质 / 工具站复核没有 verdict 字段：
 * 类别、把握与理由仅存在于模型的 JSON 回答中。读取时解析供列表使用，
 * 不写回账本（账本只追加，不补写历史）。
 */
function verdictFromReply(kind, reply) {
  if (!reply) return null;
  const o = extractJson(reply);
  if (!o || !o.kind) return null;
  const conf = Number(o.confidence);
  const c = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : null;
  if (kind === 'site-kind') {
    // 与两个写入端同一门槛：把握低于 0.6 时按 mixed 展示。
    const k = (c != null && c < 0.6) ? 'mixed' : String(o.kind);
    return { cat: k, c, r: String(o.reason || '') };
  }
  if (kind === 'tool-site') {
    return { cat: String(o.kind), c, r: String(o.reason || '') };
  }
  return null;
}

/** 从提示词的「域名：xxx」提取域名：旧记录 target 没有 host，目标列依赖该字段（读取时使用）。 */
function hostFromPrompt(prompt) {
  for (const m of prompt || []) {
    const s = String((m && m.text) || '');
    const k = s.search(/域名[：:]/);
    if (k < 0) continue;
    const line = s.slice(k).split('\n')[0].replace(/^域名[：:]/, '').trim();
    if (line && line.length <= 200) return line;
  }
  return '';
}

/**
 * AI 总账列表接口返回给界面的形状：移除提示词与模型原话，仅保留长度。
 * 该两项单日合计数兆，列表一屏数百行，随列表传输会导致每次翻页重复传输全文。
 * 查看正文时点击该行，通过 /api/ai-call?cid= 单独获取。
 */
function slimAiCall(r) {
  const { prompt, reply, thinking, ...rest } = r;
  if (!rest.cat && (rest.kind === 'site-kind' || rest.kind === 'tool-site')) {
    const fb = verdictFromReply(rest.kind, reply);
    if (fb) Object.assign(rest, fb);
  }
  // 读取时补目标域名：旧记录 target 为空，目标列会退化为行名。
  if (rest.target && !rest.target.host
    && (rest.kind === 'site-kind' || rest.kind === 'tool-site')) {
    const h = hostFromPrompt(prompt);
    if (h) rest.target = { ...rest.target, host: h };
  }
  return {
    ...rest,
    promptLen: (prompt || []).length,
    // 提示词正文与回答的字数，供表格显示条目长度
    charLen: (prompt || []).reduce((n, m) => n + String(m.text || '').length, 0)
      + String(reply || '').length,
  };
}

function readDecisionsOfDay(day) {
  try {
    const f = path.join(DEC_DIR, day + '.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n')
      .filter(l => l.trim())
      .map(l => {
        try {
          const r = JSON.parse(l);
          return r;
        } catch { return null; }
      })
      .filter(Boolean);
  } catch { return []; }
}

/** 删除超过保留天数的旧文件。启动时执行一次即可。 */
function pruneDecisions(keepDays = DEC_KEEP_DAYS) {
  try {
    if (!fs.existsSync(DEC_DIR)) return;
    const cutoff = Date.now() - keepDays * 86400000;
    for (const f of fs.readdirSync(DEC_DIR)) {
      if (!f.endsWith('.jsonl')) continue;
      const t = Date.parse(f.slice(0, -6) + 'T00:00:00');
      if (Number.isFinite(t) && t < cutoff) fs.unlinkSync(path.join(DEC_DIR, f));
    }
  } catch { /* 删除失败时忽略 */ }
}

/** 启动时将最近几天的流水读回内存，服务刚启动时界面即有数据。 */
function loadRecentDecisions() {
  const out = [];
  for (let i = 0; i < DEC_LOAD_DAYS; i++) {
    out.push(...readDecisionsOfDay(dayKeyOf(Date.now() - i * 86400000)));
  }
  out.sort((a, b) => (b.writtenAt || 0) - (a.writtenAt || 0));
  decisions.length = 0;
  for (const d of out.slice(0, DEC_MAX)) decisions.push(d);
}

/* ── 归档 ────────────────────────────
 * 两件事分开：
 *   ① 仍需保留的热记录满 COMPRESS_AFTER_DAYS 天后 gzip 为 .jsonl.gz。
 *   ② 明细到达「明细证据保留期」（retentionDays）后删除原始采集、标签、
 *      块边界表、块证据、合并、访问段、判定流水、抽样、遮罩耗时。
 *      删除前必须确认当天永久显示快照存在且校验通过。
 * 启动时执行一次，之后每 6 小时执行一次。保留期只存于隐藏层（advanced.json）。
 * 先计算日汇总再删除原始记录：汇总需要读取原始记录与标签。
 */
const DESKTOP_DIR = dataPath('observers/desktop');
const COMPRESS_AFTER_DAYS = 30;     // 热记录转为冷记录（压缩）的天数
let archiving = false;

/** 明细证据保留期需要扫描的按天目录；删除目录内所有以 <day>. 开头的文件（含备份）。 */
function retentionDayDirs() {
  const dayDir = dataPath('observers/day');
  return [
    DATA_DIR,
    path.join(dayDir, 'labels'),
    path.join(dayDir, 'evidence-blocks'),
    path.join(dayDir, 'merges'),
    path.join(dayDir, 'dev-blocks'),
    path.join(DESKTOP_DIR, 'decisions'),
    path.join(DESKTOP_DIR, 'samples'),
    path.join(DESKTOP_DIR, 'mask-render'),
  ];
}

/** 压缩前计算该日汇总（数据来源为原始记录与标签）。 */
function daySummary(day, s) {
  const recs = loadRecordsForDay(day);
  if (recs.length < 2) return null;
  const seg = { keepS: s.keepS, glanceS: s.glanceS };
  let res;
  try { res = build(recs, seg); } catch { return null; }
  const labs = labelsForDay(day, seg);
  const sum = summarize(res.blocks, b => labs[String(b.startTs)], res);
  const byApp = new Map();
  for (const sl of res.slices) byApp.set(sl.app, (byApp.get(sl.app) || 0) + sl.sec);
  const rnd = x => Math.round(Number(x) || 0);
  return {
    spanSec: rnd(res.spanSec), effSec: rnd(res.effSec),
    work: rnd(sum.work), neutral: rnd(sum.neutral), fun: rnd(sum.fun),
    rest: rnd(sum.rest), unknown: rnd(sum.unknown),
    blocks: res.blocks.length,
    labels: Object.keys(labs).length,
    apps: [...byApp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([app, sec]) => [app, rnd(sec)]),
  };
}

/** 所有存在数据的日期：热记录、冷记录与归档索引。 */
function allDayKeys() {
  const set = new Set(recordFiles().map(f => f.slice(0, 10)));
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (/^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/.test(f)) set.add(f.slice(0, 10));
    }
  } catch { /* 目录没了就算了 */ }
  for (const d of Object.keys(readArchive().days || {})) set.add(d);
  // 部分日期的原始记录与归档索引已移出，但块边界表、合并、标签备份仍存在；
  // 仅检查前两者会遗漏，按永久显示快照的日期补齐。
  for (const d of snapshotDays()) set.add(d);
  return [...set].sort();
}

/**
 * 将一天的原始记录压缩为 .jsonl.gz。顺序为先写临时文件、再改名、最后删除原文件：
 * 任何一步失败均保留原文件，不会出现压缩失败且原文件丢失的情况。
 */
function compressDay(day, s) {
  const src = path.join(DATA_DIR, day + '.jsonl');
  if (!fs.existsSync(src)) return false;
  const ent = readArchive().days[day] || {};
  try {
    const text = fs.readFileSync(src, 'utf8');
    const lines = text.split('\n').filter(l => l.trim()).length;
    const summary = ent.summary || daySummary(day, s);
    const gz = zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 });
    const dst = src + '.gz';
    const tmp = dst + '.tmp';
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, dst);
    fs.unlinkSync(src);
    updateArchiveDay(day, {
      compressedAt: Date.now(), gz: true, records: lines,
      summary: summary || null,
      rawBytes: Buffer.byteLength(text, 'utf8'), gzBytes: gz.length,
    }, Math.max(0, Buffer.byteLength(text, 'utf8') - gz.length));
    return true;
  } catch (e) {
    try { fs.unlinkSync(src + '.gz.tmp'); } catch { /* 清理未完成的临时文件 */ }
    console.log('  ⚠ 压缩 ' + day + ' 失败，保留原文件：' + ((e && e.message) || e));
    return false;
  }
}

/**
 * 明细到达保留期时删除该日数据。
 * 调用前必须确认当天永久显示快照存在且校验通过（见 archiveOldDays）。
 * evidencePrunedAt 沿用旧字段名，表示该日明细已清理。
 */
function pruneRetention(day) {
  let bytes = 0;
  const del = p => {
    try { bytes += fs.statSync(p).size; fs.unlinkSync(p); } catch { /* 文件不存在 */ }
  };
  for (const d of retentionDayDirs()) {
    try {
      for (const f of fs.readdirSync(d)) {
        if (f.startsWith(day + '.')) del(path.join(d, f));
      }
    } catch { /* 目录不存在时忽略 */ }
  }
  updateArchiveDay(day, { evidencePrunedAt: Date.now(), prunedSweepAt: Date.now() }, bytes);
  return bytes;
}

/**
 * 维护所有日期的存储：压缩需保留的热记录，再删除到期明细。
 * 启动时与每 6 小时各执行一次；retentionDays 由隐藏层维护，此处负责落地。
 */
function archiveOldDays(now = Date.now()) {
  if (archiving) return 0;
  archiving = true;
  let compressed = 0, pruned = 0;
  try {
    const s = readSettings();
    const days = retentionDays(s.retentionDays);
    const evCut = cutoffDay(days, now);

    // ① 压缩：热记录满 COMPRESS_AFTER_DAYS 天后转冷；即将删除的日期不再压缩
    const compCut = dayKeyOf(now - COMPRESS_AFTER_DAYS * 86400000);
    for (const f of recordFiles()) {
      const day = f.slice(0, 10);
      if (!(day < compCut)) continue;
      if (day < evCut) continue;
      const ent = readArchive().days[day];
      if (ent && ent.compressedAt) continue;
      if (compressDay(day, s)) compressed++;
    }

    // ② 明细：到达保留期即删除（显示依赖永久快照，不受影响）
    let blocked = 0;
    for (const day of allDayKeys()) {
      const ent = readArchive().days[day];
      if (ent && ent.evidencePrunedAt) {
        // 旧版本仅按精确文件名删除，遗留了 .bak-* 等同日前缀文件。
        // 每个已清理日期补扫一次，之后不再重复。
        if (!ent.prunedSweepAt) pruneRetention(day);
        continue;
      }
      if (!(day < evCut)) continue;
      // 删除前置条件：永久显示快照必须存在且结构校验通过。
      // 不满足时保留该日全部明细，原始数据是快照生成失败后的唯一退路。
      const snap = readDaySnapshot(day);
      const ok = snap && validateDaySnapshot(day, snap, { strictShares: false }).ok;
      if (!ok) { blocked++; continue; }
      // 删除原始记录前先保存日汇总：日历仍依赖该数据。
      if (!(ent && ent.summary)) {
        const sum = daySummary(day, s);
        if (sum) updateArchiveDay(day, { summary: sum });
      }
      pruneRetention(day);
      pruned++;
    }

    // ③ 块快照：保留由明细证据保留期统一负责，不再单独压缩。

    // ④ 全局账本与短缓存：明细证据保留期变更后最多 6 小时内落地
    const keep = days;
    // 日快照明文为过渡形态：超过明细保留期后压缩为 .json.gz（压缩件永久保留）。
    const plainCut = dayKeyOf(now - keep * 86400000);
    const dsN = compressPlainSnapshotsBefore(plainCut);
    pruneAiCalls(keep);
    pruneErrors(keep);
    pruneAppeals(keep);
    pruneWindowCache(now);
    pruneWindowNames();
    const viewN = pruneViewCache(undefined, now);

    if (compressed || pruned || blocked || viewN || dsN) {
      console.log('  归档：压缩原始记录 ' + compressed + ' 天，清理明细 ' + pruned + ' 天，'
        + '压缩日快照 ' + dsN + ' 天，清理显示缓存 ' + viewN + ' 天'
        + (blocked ? '，因快照缺失或校验未通过保留明细 ' + blocked + ' 天' : '')
        + '（明细证据保留 ' + months + ' 个月，截止 ' + evCut + '）');
    }
  } catch (e) {
    console.log('  ⚠ 归档没做完：' + ((e && e.message) || e));
  } finally {
    archiving = false;
  }
  return compressed + pruned;
}

/* ── 判定流水的按天统计（「窗口缓存管理」页「判定次数 / 拦截次数」两列的数据源）──
 * 单独统计的原因：两列原从内存流水统计（见 /api/window-coarse），
 * 内存条数受 DEC_MAX（800 条）限制，当天流水超过 800 条后最早记录被挤出，
 * 统计值随当日推移下降，重启后还会跳变。
 * 现直接读取落盘 JSONL（保留期跟随 retentionDays），仅统计最近 flowStatDays 天。
 * 缓存 60 秒：当天文件持续追加，mtime 每次都变化，仅按 mtime 缓存无效；
 * 该页刷新频率较低，但单次重算需解析数 MB JSONL。
 * @returns Map<小写进程名, {n, mask, lastAt}>
 */
const FLOW_STAT_TTL_MS = 60000;
let flowStatCache = { at: 0, days: 0, map: new Map() };

function flowStat(days = 0) {
  const n = Math.max(1, Number(days) || Number(readSettings().flowStatDays) || 7);
  if (flowStatCache.days === n && Date.now() - flowStatCache.at < FLOW_STAT_TTL_MS) {
    return flowStatCache.map;
  }
  const map = new Map();
  for (let i = 0; i < n; i++) {
    for (const d of readDecisionsOfDay(dayKeyOf(Date.now() - i * 86400000))) {
      const a = normApp(d.app);
      if (!a) continue;
      const g = map.get(a) || { n: 0, mask: 0, lastAt: 0 };
      g.n++;
      if (IS_MASK(d.action)) g.mask++;
      const at = d.writtenAt || 0;
      if (at > g.lastAt) g.lastAt = at;
      map.set(a, g);
    }
  }
  flowStatCache = { at: Date.now(), days: n, map };
  return map;
}

/** 名单比较使用的键：转小写并去除 .exe（与 identify.mjs 的 parseNameList 同一规则）。 */
function asKeyOf(x) { return normApp(x); }

/**
 * 在「一律放行的程序」名单中新增或删除一行，仅返回新名单，不写盘。
 * 仅在原文本上增删该行，不使用 parseNameList 的结果整份重写：
 * 该函数会将每项转为小写，用户手写的 JianyingPro 会被改写为 jianyingpro。
 * 比对本不区分大小写，行为不变，但会改变用户写入的原文。
 */
function editAllowList(s, app, on) {
  const list = String(s.desktopAllow || '').split('\n').filter(x => x.trim());
  if (!on) return list.filter(x => asKeyOf(x) !== app);
  return list.some(x => asKeyOf(x) === app) ? list : [...list, app];
}

/** 存在判定流水的日期（倒序），供界面「查看日期」下拉使用。 */
function decisionDays() {
  try {
    return fs.readdirSync(DEC_DIR)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => f.slice(0, -6))
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse();
  } catch { return []; }
}

// ── 用量账每天提交一次 git ─────────────────────
// 用量账为本机文件，重启与更新后不应丢失；在开发仓库中每日提交一次，便于回溯。
// 仅 add 该文件：工作区可能包含其他未完成的修改，
// 直接执行 git add -A 会提交未完成的代码。
// 仅当数据根为代码目录且存在 .git 时执行：安装版没有仓库，外置数据也不在仓库内。
const REPO_DIR = path.join(DIR, '..');

function hasUsageChange() {
  try {
    execFileSync('git', ['diff', '--quiet', '--', 'shared/usage.json'],
      { cwd: REPO_DIR, stdio: 'ignore' });
    return false;                       // 退出码 0 表示无变化
  } catch (e) {
    return e.status === 1;              // 1 表示有变化；其他退出码表示 git 不可用
  }
}

function usageArchivedToday(day) {
  try {
    const s = execFileSync('git', ['log', '-1', '--format=%s', '--', 'shared/usage.json'],
      { cwd: REPO_DIR, encoding: 'utf8' }).trim();
    return s.includes(day);
  } catch { return false; }
}

function archiveUsage() {
  if (DATA_SOURCE !== 'legacy' || !fs.existsSync(path.join(REPO_DIR, '.git'))) return;
  const day = dayKeyOf(Date.now());
  try {
    if (!hasUsageChange()) return;              // 无变化时不提交，避免产生空 commit
    if (usageArchivedToday(day)) return;        // 当天已提交（服务重启后同样适用）
    execFileSync('git', ['add', '--', 'shared/usage.json'], { cwd: REPO_DIR, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m',
      '用量账自动存档 ' + day + '（每天一次；这份账重启和更新都不会清）',
      '--', 'shared/usage.json'], { cwd: REPO_DIR, stdio: 'ignore' });
    console.log('  用量账已存档    ' + day);
  } catch { /* 提交失败不影响其他流程 */ }
}

const decisions = [];
const DEC_MAX = 800;
// 外壳（Electron）最后一次心跳的时刻。仅存内存：服务重启后归零，
// 表示当前没有外壳在运行（见 /api/app-alive）。
let appAliveAt = 0;
// 系统中开机自启的实际状态（外壳每 5 秒上报一次，见 /api/app-autostart）。
// 服务与界面只能读取该值：它与设置中的配置是两件事，页面需分开显示，
// 才能反映与系统的实际同步状态（设置已开启但系统中未生效，多为安全软件拦截）。
let appSystemAutostart = null;
// 用户在设置页点击「去系统里看看」后写入此处，等待外壳领取（5 秒内）。
let wantOpenStartupSettings = false;
// 外壳上一次写入系统失败的原因（空串表示无错误），显示在设置页。
// 写入失败仅外壳可知，不转出到页面时只能显示「尚未同步」。
let appAutostartErr = '';

let windowQueue = new Map();     // key → { app, cls, title, at, fgAt }
let windowLast = null;           // 上一批结果，供界面显示
let windowLastAt = 0;            // 上一次实际调用 AI 的时刻（用于限流）
let capWarnedDay = '';           // 已提示达到上限的日期；记录日期而非布尔值，跨天后重新提示

/**
 * 当天窗口判定各档的用量细分。
 * 各档分别统计：类别判定、标题判定、内容判定、内容抽样、其中读图、本机 OCR。
 * 本机 OCR 不产生费用、不计入 AI 调用，但需要抓屏，同样向用户报告。
 * legacy 为旧的合并计数（历史数据无法拆分，且仍接收无图申诉的调用）。
 */
/**
 * 两个总开关的当前值。
 * 带 2 秒缓存：/api/pass 由外壳每数百毫秒调用一次，
 * 每次读取设置会持续读盘。关闭引擎后最多 2 秒生效。
 */
let _ctlAt = 0, _ctl = { observeOn: true, maskOn: true };
function getControls() {
  if (Date.now() - _ctlAt < 2000) return _ctl;
  const s = readSettings();
  _ctl = { observeOn: s.observeOn !== false, maskOn: s.maskOn !== false };
  _ctlAt = Date.now();
  return _ctl;
}

/**
 * 下发给扩展与页面的浏览器设置。
 * 总开关「判定引擎」关闭时强制将 focusOn 下发为 false，网页判定随之休眠。
 * 该覆盖仅作用于下发，磁盘上的 focusOn 不变；扩展推回该字段时同样丢弃
 *（见 POST /api/browser-settings 中的 delete）。
 */
function browserSettingsOut(extra = {}) {
  const b = { ...publicBrowserSettings(), ...extra };
  // 专注目标只存一份：settings.json 的 focusGoal。
  // 浏览器设置文件不再存储该字段（见 settings.mjs 的 writeBrowserSettings），
  // 因此每条下发路径在此处注入，扩展与控制台浏览器页读取的均为同一份。
  // userContext 同样只有一处编辑入口，浏览器设置文件不存储该字段。
  const st = readSettings();
  b.focusGoal = st.focusGoal || '';
  b.userContext = st.userContext || '';
  const c = getControls();
  if (!c.observeOn) b.focusOn = false;
  // 两个总开关的只读副本：扩展面板据此显示「判定模式」，
  // 并按 maskOn 决定是否弹拦截层。扩展推上来的这两个键一律丢弃（见 POST 处理）。
  b.judgeOn = c.observeOn;
  b.maskOn = c.maskOn;
  // 数据根标识：扩展据此判断服务端是否换了一份数据（首装 / 数据根重置），
  // 换了就丢弃本地旧副本，避免旧名单与旧站点表回流。
  b.brEpoch = readBrowserSettings().epoch || 0;
  // 两个网页门槛位于隐藏层（advanced.json）。扩展从 chrome.storage 读取
  // settings.distractionFloor，因此每次下发均以隐藏层为准，文件中的旧值不再生效。
  b.distractionFloor = adv('distractionFloor');
  b.confidenceFloor = adv('confidenceFloor');
  // 同站采样两项同样位于隐藏层，扩展从 chrome.storage 读取，
  // 每条下发路径均以隐藏层为准。
  b.siteSampleTrigger = adv('siteSampleTrigger');
  b.siteSampleEvery = adv('siteSampleEvery');
  return b;
}

/* ── 网页黑白名单的准入 ──────────────────────────────────
 *
 *  白名单：5 分钟冷静期；娱乐站（kind=entertain）驳回。
 *  黑名单：立即加入；删除经历 24 小时冷静期，到期由服务端清扫定时器落地。
 *  父子域冲突：同一域名只能存在于一个名单；覆盖关系需显式确认后再联动清理。
 *
 *  关系判断只有一份实现：observers/browser/list-meta.js（扩展使用同一份）。
 *  名单条目保留用户原始写法（可能包含端口），元数据键为该原始字符串。
 */
const LISTENTRY_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?$/;
function normListEntry(raw) {
  return String(raw || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
}

let webListChain = Promise.resolve();
function withWebListLock(fn) {
  const run = webListChain.then(fn, fn);
  webListChain = run.catch(() => { });
  return run;
}

/** 只读查询站点性质缓存，不调用模型。 */
function siteKindLookup(host) {
  const bs = readBrowserSettings().settings;
  const hit = siteKindHitOf(host, bs, bs.siteTtlDays);
  if (!hit) return { cached: false };
  const e = hit.entry;
  return {
    cached: true, kind: e.kind, label: siteKindLabel(e.kind),
    reason: e.reason || '', confidence: e.confidence, at: e.at, feed: e.feed === true,
  };
}

/** 写回站点性质缓存（siteKinds 为唯一权威，不再镜像旧布尔表）。 */
function saveSiteKindCache(host, entry) {
  const cur = readBrowserSettings().settings;
  const kinds = { ...(cur.siteKinds || {}) };
  const at = Date.now();
  const h = normHost(host) || host;
  kinds[h] = {
    kind: entry.kind, scope: entry.scope || 'entry', by: 'ai', at,
    reason: String(entry.reason || '').slice(0, 80),
    confidence: Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : null,
    feed: entry.feed === true,
  };
  writeBrowserSettings({ siteKinds: kinds });
}

/** 缓存未命中时执行一次站点性质判定。失败返回 { error }，调用方按「判不准放行」处理。 */
async function classifySiteKind(host) {
  const hit = siteKindLookup(host);
  if (hit.cached) return hit;
  const s = readSettings();
  const bs = readBrowserSettings().settings;
  // 站点性质判定消耗调用额度：自动判定与白名单审核共用同一日限额。
  // 超限时不调用模型，调用方按「未判定」处理（白名单准入直接失败，见 webListOp）。
  const cap = Number(bs.siteKindDailyCap);
  if (Number.isFinite(cap)) {
    const today = dayKeyOf(Date.now());
    const row = readUsage().days.find(d => d.day === today) || null;
    const used = (row && row.siteKind && row.siteKind.calls) || 0;
    if (used >= cap) {
      return {
        capped: 'site-kind', used, cap,
        error: '今日站点性质判定额度已耗尽，本次未审核'
      };
    }
  }
  const conf = {
    ...s,
    aiKey: bs.aiKey || s.aiKey,
    aiBaseUrl: bs.aiBaseUrl || s.aiBaseUrl,
    aiModel: bs.aiModel || s.aiModel,
  };
  if (!conf.aiKey) return { error: '还没有填 API 密钥，去 Foxus 主界面 › 设置 › API 密钥里填一下' };
  const sys = backgroundDefaults().site || '';
  let title = '';
  try { title = (siteStats7d(normHost(host) || host) || {}).title || ''; } catch { /* 无记录时不附带标题 */ }
  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: '域名：' + (normHost(host) || host) + '\n首页标题：' + (title || '（未提供）') },
  ];
  const called = await callModel(conf, messages, 400, 60000, 'site-kind',
    {
      host: normHost(host) || host, url: '', title, usageKind: 'site-kind-srv',
      // AI 总账需要的判定对象。此前仅传 host 而未按 target 结构传入，
      // 导致记账中 target 为空，判定详情将这些行归入「app 与 host 均为空」。
      target: { app: '', host: normHost(host) || host, url: '', title, src: 'server' }
    });
  if (called.error) return { error: called.error };
  const parsed = extractJson(called.text) || extractJson(called.thinking);
  if (!parsed) {
    return { error: '没看懂模型的回答：' + String(called.text || called.thinking || '').slice(0, 150) };
  }
  let kind = SITE_KIND_KEYS.includes(String(parsed.kind || '')) ? String(parsed.kind) : '';
  if (!kind) return { error: '模型没给类别：' + String(called.text || '').slice(0, 150) };
  if (kind === 'unknown') kind = 'mixed';
  const rawConf = Number(parsed.confidence);
  const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : null;
  // 与扩展 classifySite 同一门槛：把握低于 0.6 时记为 mixed，页面判定照常执行。
  if (confidence != null && confidence < 0.6) kind = 'mixed';
  const scope = (parsed.scope === 'site' && confidence != null && confidence >= 0.6) ? 'site' : 'entry';
  const feed = parsed.feed === true;
  const reason = String(parsed.reason || '').slice(0, 80);
  // AI 总账：站点性质判定同样写入结论（类别、把握、理由）。
  // 此前仅记录往来、verdict 为空，判定详情中该档各列为空。
  if (called.call && typeof called.call.done === 'function') {
    called.call.done({ cat: kind, c: confidence, by: 'site-kind', r: reason });
  }
  saveSiteKindCache(host, { kind, scope, confidence, reason, feed });
  return { cached: false, kind, label: siteKindLabel(kind), reason, confidence, at: Date.now(), feed };
}

/** 名单接口仅返回四项：完整浏览器设置包含 siteKinds 等大表，每次操作不整体回传。 */
function webListsOut() {
  const s = readBrowserSettings().settings;
  return {
    whitelist: Array.isArray(s.whitelist) ? s.whitelist : [],
    blacklist: Array.isArray(s.blacklist) ? s.blacklist : [],
    whitelistMeta: s.whitelistMeta || {},
    blacklistMeta: s.blacklistMeta || {},
  };
}

/** 将 plan() 的结果转换为页面直接使用的冲突形状。 */
function webPlanOut(p) {
  if (p.exactTarget) {
    if (p.list === 'black' && p.targetRemoving) {
      return { ok: true, code: 'restore', list: p.list, host: p.exactTarget };
    }
    return { ok: false, code: 'already', list: p.list, host: p.host };
  }
  if (p.exactOther) {
    return { ok: false, code: 'exact-other', list: p.list, host: p.host, other: p.exactOther };
  }
  // 同一名单已存在覆盖目标的父域：新增无效，直接拒绝。
  if (p.sameCovering.length) {
    return { ok: false, code: 'same-covering', list: p.list, host: p.host, by: p.sameCovering };
  }
  // 跨名单覆盖：需显式确认后再联动清理。
  if (p.otherCovering.length || p.otherCovered.length) {
    return {
      ok: false, code: 'cross', list: p.list, host: p.host,
      covering: p.otherCovering, covered: p.otherCovered,
    };
  }
  // 同一名单内被目标覆盖的子域：新增父域时一并清理（不降低拦截或放行强度）。
  return { ok: true, code: 'run', list: p.list, host: p.host, cleaned: p.sameCovered };
}

/**
 * 名单变动后清除被这些条目覆盖的页面申诉结论。
 *
 * 申诉结论表示「该页面七天内放行」，记录某个域名下的页面键。
 * 名单变动时不清理会导致结论失效后仍然生效：典型过程为申诉通过、域名被加入黑名单、
 * 24 小时删除落地后旧结论恢复，该页面继续放行至期满。
 *
 * 仅在名单写入时执行，不修改历史判定记录。
 * 覆盖关系按 list-meta 的 covers 计算：新增或删除父域时连带清除子域下的结论。
 */
function purgePageVerdictsFor(entries) {
  const list = (entries || []).map(normHost).filter(Boolean);
  if (!list.length) return 0;
  const pv = readBrowserSettings().settings.pageVerdicts || {};
  const next = {};
  let n = 0;
  for (const [k, v] of Object.entries(pv)) {
    const h = normHost(v && v.host);
    if (h && list.some(e => listCovers(e, h))) { n++; continue; }
    next[k] = v;
  }
  if (n) {
    writeBrowserSettings({ pageVerdicts: next });
    console.log('  [名单] 已作废 ' + n + ' 条页面申诉结论（涉及：' + list.join('、') + '）');
  }
  return n;
}

/**
 * 执行一次网页名单操作。返回 { status, out }；out.settings 为写入后的下发形状。
 * op: check | add | remove | restore
 */
function webListOp(body) {
  const op = String((body && body.op) || '');
  const list = body && body.list === 'black' ? 'black' : 'white';
  const entry = normListEntry(body && body.host);
  if (!entry) return { status: 400, out: { ok: false, error: '没有域名' } };
  if (!LISTENTRY_RE.test(entry) && entry !== 'localhost') {
    return { status: 200, out: { ok: false, code: 'bad-host', host: entry } };
  }
  const now = Date.now();
  const cur = readBrowserSettings().settings;
  const p = planWebList(entry, list, cur, now);
  const pre = webPlanOut(p);

  if (op === 'check') {
    if (!pre.ok) return { status: 200, out: pre };
    const look = list === 'white' ? siteKindLookup(entry) : { cached: true };
    return { status: 200, out: { ...pre, ...look } };
  }

  if (op === 'remove') {
    return withWebListLock(() => {
      const s = readBrowserSettings().settings;
      const W = (s.whitelist || []), B = (s.blacklist || []);
      // 先按原始字符串查找，未命中时按归一域名查找：名单可能同时包含
      // gocn.dg6.top 与 gocn.dg6.top:8443，删除只能作用于用户选择的那一条。
      const pick = (arr) => arr.find(x => x === entry) || arr.find(x => sameWebHost(x, entry)) || '';
      if (list === 'white') {
        const hit = pick(W);
        const next = hit ? W.filter(e => e !== hit) : W;
        const WM = { ...(s.whitelistMeta || {}) };
        if (hit) delete WM[hit];
        delete WM[entry];
        for (const k of Object.keys(WM)) if (!next.includes(k)) delete WM[k];
        writeBrowserSettings({ whitelist: next, whitelistMeta: WM });
        // 白名单移除后该域名重新进入判定，此前申诉通过的页面不能继续放行。
        if (hit) purgePageVerdictsFor([hit]);
        return {
          status: 200, out: {
            ok: true, code: 'removed', list, host: hit || entry,
            settings: webListsOut()
          }
        };
      }
      // 黑名单删除：不立即移除，进入 24 小时冷静期，由清扫定时器到期执行。
      const hit = pick(B);
      if (!hit) return { status: 200, out: { ok: false, code: 'missing', list, host: entry } };
      const BM = { ...(s.blacklistMeta || {}) };
      // 重复删除不重置倒计时。
      const cur = Number((BM[hit] || {}).removeAt) || 0;
      if (cur > Date.now()) {
        return {
          status: 200, out: {
            ok: true, code: 'removing', list, host: hit,
            removeAt: cur, settings: webListsOut()
          }
        };
      }
      BM[hit] = { removeAt: Date.now() + BLACK_DELAY_MS, at: Date.now() };
      writeBrowserSettings({ blacklistMeta: BM });
      return {
        status: 200, out: {
          ok: true, code: 'removing', list, host: hit,
          removeAt: BM[hit].removeAt, settings: webListsOut()
        }
      };
    });
  }

  if (op === 'restore') {
    return withWebListLock(() => {
      const s = readBrowserSettings().settings;
      const B = (s.blacklist || []);
      const hit = B.find(x => x === entry) || B.find(x => sameWebHost(x, entry)) || '';
      if (!hit) return { status: 200, out: { ok: false, code: 'missing', list, host: entry } };
      const BM = { ...(s.blacklistMeta || {}) };
      delete BM[hit];
      writeBrowserSettings({ blacklistMeta: BM });
      return {
        status: 200, out: {
          ok: true, code: 'restored', list, host: hit,
          settings: webListsOut()
        }
      };
    });
  }

  if (op !== 'add') return { status: 400, out: { ok: false, error: '不认识的 op：' + op } };

  return withWebListLock(async () => {
    const s = readBrowserSettings().settings;
    const now2 = Date.now();
    const p2 = planWebList(entry, list, s, now2);
    const pre2 = webPlanOut(p2);

    if (pre2.code === 'restore') {
      const BM = { ...(s.blacklistMeta || {}) };
      delete BM[pre2.host];
      for (const k of Object.keys(BM)) if (sameWebHost(k, pre2.host)) delete BM[k];
      writeBrowserSettings({ blacklistMeta: BM });
      return {
        status: 200, out: {
          ok: true, code: 'restored', list, host: pre2.host,
          settings: webListsOut()
        }
      };
    }
    if (!pre2.ok && !(pre2.code === 'cross' && body && body.accept)) {
      return { status: 200, out: pre2 };
    }

    const WM = { ...(s.whitelistMeta || {}) };
    const BM = { ...(s.blacklistMeta || {}) };
    let W = (s.whitelist || []).slice();
    let B = (s.blacklist || []).slice();
    const cleaned = (pre2.cleaned || []).slice();
    const removingBlack = [];
    const removedWhite = [];

    if (pre2.code === 'cross') {
      const hit = [...(pre2.covering || []), ...(pre2.covered || [])];
      if (list === 'white') {
        // 加入白名单：黑名单中的冲突条目转入 24 小时删除流程，倒计时结束前仍然拦截。
        // 已在删除倒计时中的条目保持原时刻，不重新起算：
        // 否则用户已等待的时长会被清零。
        for (const e of hit) {
          const cur = Number((BM[e] || {}).removeAt) || 0;
          if (cur > now2) { removingBlack.push(e); continue; }
          BM[e] = { removeAt: now2 + BLACK_DELAY_MS, at: now2 };
          removingBlack.push(e);
        }
      } else {
        // 加入黑名单：白名单中的冲突条目立即移除（白名单删除无冷静期）。
        for (const e of hit) { removedWhite.push(e); delete WM[e]; }
        W = W.filter(e => !hit.includes(e));
      }
    }

    let look = { cached: true };
    if (list === 'white') {
      try { look = await classifySiteKind(entry); }
      catch (e) { look = { error: String((e && e.message) || e) }; }
      // 额度耗尽时不调用模型，也不放行。前端弹出「额度耗尽，加入失败」，
      // 并提供跳转到限额配置的入口。
      if (look.capped) {
        // 不修改任何状态：白名单未加入时，黑名单删除倒计时也不启动。
        return {
          status: 200, out: {
            ok: false, code: 'site-kind-cap', list, host: entry,
            used: look.used, cap: look.cap, settings: webListsOut(),
          }
        };
      }
      if (look.error) {
        // 判不准一律放行：判定失败时仅返回错误提示，不做专门处理。
        look = {
          cached: false, kind: 'mixed', label: siteKindLabel('mixed'),
          reason: '站点性质判定失败，按放行处理', confidence: null, at: Date.now(),
          classifyError: look.error
        };
      }
      if (look.kind === 'entertain' && !(body && body.forced)) {
        if (removingBlack.length) writeBrowserSettings({ blacklistMeta: BM });
        return {
          status: 200, out: {
            ok: false, code: 'rejected', list, host: entry,
            kind: look.kind, label: look.label, reason: look.reason || '',
            cached: !!look.cached, classifyError: look.classifyError || '',
            removingBlack, settings: webListsOut(),
          }
        };
      }
    }

    // 同一名单内被目标覆盖的子域：黑名单父域立即覆盖拦截，一并清理；
    // 白名单父域存在 5 分钟冷静期，不能立即清理（会出现无人放行的空档），
    // 待服务端清扫定时器在父域生效后清理（见 list-meta.js 的 sweep / sweepWebLists）。
    const drop = new Set(cleaned);
    if (list === 'white') {
      if (!W.includes(entry)) W.unshift(entry);
      WM[entry] = {
        effectiveAt: Date.now() + WHITE_DELAY_MS, at: Date.now(),
        forced: !!(body && body.forced), ackedAt: body && body.forced ? Date.now() : 0,
        kind: look.kind || '', reason: String(look.reason || '').slice(0, 80),
      };
      writeBrowserSettings({ whitelist: W, whitelistMeta: WM, blacklistMeta: BM });
      // 名单关系变化：该域名及被清理子域的页面申诉结论一并作废。
      purgePageVerdictsFor([entry, ...removingBlack, ...cleaned]);
      return {
        status: 200, out: {
          ok: true, code: 'added', list, host: entry,
          kind: look.kind || '', label: look.label || '', reason: look.reason || '',
          cached: !!look.cached, classifyError: look.classifyError || '',
          effectiveAt: WM[entry].effectiveAt, cleaned,
          removingBlack, removedWhite, settings: webListsOut(),
        }
      };
    }

    B = B.filter(e => !drop.has(e));
    for (const e of cleaned) delete BM[e];
    if (!B.includes(entry)) B.unshift(entry);
    delete BM[entry];
    writeBrowserSettings({ blacklist: B, blacklistMeta: BM, whitelist: W, whitelistMeta: WM });
    purgePageVerdictsFor([entry, ...cleaned, ...removedWhite]);
    return {
      status: 200, out: {
        ok: true, code: 'added', list, host: entry,
        cleaned, removedWhite,
        settings: webListsOut(),
      }
    };
  });
}

/** 到期黑名单删除落地，由 30 秒定时器调用（见启动处）。 */
function sweepWebLists() {
  return withWebListLock(() => {
    try {
      const cur = readBrowserSettings().settings;
      const r = sweepWebList(cur, Date.now());
      if (!r.changed) return;
      writeBrowserSettings({
        whitelist: r.settings.whitelist,
        blacklist: r.settings.blacklist,
        whitelistMeta: r.settings.whitelistMeta,
        blacklistMeta: r.settings.blacklistMeta,
      });
      // 24 小时删除到期执行后，该域名重新进入判定，旧页面结论不得恢复。
      const gone = [];
      for (const e of cur.blacklist || []) if (!(r.settings.blacklist || []).includes(e)) gone.push(e);
      for (const e of cur.whitelist || []) if (!(r.settings.whitelist || []).includes(e)) gone.push(e);
      purgePageVerdictsFor(gone);
    } catch (e) {
      console.log('  [名单] 清扫出错（下一轮照常）：' + ((e && e.message) || e));
    }
  });
}

/**
 * 执行一次桌面进程名单操作，与网页白名单共用同一套冷静期规则。
 * op: check | add | remove | restore；list: allow | block。
 */
function desktopListsOut() {
  const s = readSettings();
  const raw = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);
  return {
    desktopAllow: raw(s.desktopAllow),
    desktopBlock: raw(s.desktopBlock),
    desktopAllowMeta: s.desktopAllowMeta || {},
    desktopBlockMeta: s.desktopBlockMeta || {},
  };
}

function desktopListOp(body) {
  const op = String((body && body.op) || '');
  const list = body && body.list === 'block' ? 'block' : 'allow';
  const name = normApp(body && body.name);
  const rawName = String((body && body.name) || '').trim();
  if (!name) return { status: 400, out: { ok: false, error: '没有进程名' } };
  const raw = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);

  if (op === 'check') {
    const d = appCategoryDetail(name);
    return {
      status: 200, out: {
        ok: true, list, name,
        cached: !!d, cat: d ? d.cat : '', what: d ? d.what : '', reason: d ? d.reason : '',
      }
    };
  }

  return withWebListLock(() => {
    const cur = readSettings();
    const A = raw(cur.desktopAllow);
    const B = raw(cur.desktopBlock);
    const AM2 = { ...(cur.desktopAllowMeta || {}) };
    const BM2 = { ...(cur.desktopBlockMeta || {}) };
    const now2 = Date.now();
    const aSet = new Set(A.map(normApp));
    const bSet = new Set(B.map(normApp));

    if (op === 'remove') {
      if (list === 'allow') {
        const next = A.filter(x => normApp(x) !== name);
        delete AM2[name];
        writeSettings({ desktopAllow: next.join('\n'), desktopAllowMeta: AM2 });
        return { status: 200, out: { ok: true, code: 'removed', list, name, settings: desktopListsOut() } };
      }
      const hit = B.find(x => normApp(x) === name) || '';
      if (!hit) return { status: 200, out: { ok: false, code: 'missing', list, name } };
      // 重复删除不重置倒计时。
      const cur = Number((BM2[name] || {}).removeAt) || 0;
      if (cur > now2) {
        return {
          status: 200, out: {
            ok: true, code: 'removing', list, name: hit,
            removeAt: cur, settings: desktopListsOut()
          }
        };
      }
      BM2[name] = { removeAt: now2 + BLACK_DELAY_MS, at: now2 };
      writeSettings({ desktopBlockMeta: BM2 });
      return {
        status: 200, out: {
          ok: true, code: 'removing', list, name: hit,
          removeAt: BM2[name].removeAt, settings: desktopListsOut()
        }
      };
    }

    if (op === 'restore') {
      const hit = B.find(x => normApp(x) === name) || '';
      if (!hit) return { status: 200, out: { ok: false, code: 'missing', list, name } };
      delete BM2[name];
      writeSettings({ desktopBlockMeta: BM2 });
      return { status: 200, out: { ok: true, code: 'restored', list, name: hit, settings: desktopListsOut() } };
    }

    if (op !== 'add') return { status: 400, out: { ok: false, error: '不认识的 op：' + op } };

    if (list === 'allow') {
      if (aSet.has(name)) {
        const at = Number((AM2[name] || {}).effectiveAt) || 0;
        return { status: 200, out: { ok: false, code: 'already', list, name, pending: at > now2 } };
      }
      if (bSet.has(name)) {
        const other = B.find(x => normApp(x) === name) || name;
        return {
          status: 200, out: {
            ok: false, code: 'exact-other', list, name, other,
            otherRemoving: Number((BM2[name] || {}).removeAt) > now2
          }
        };
      }
      const d = appCategoryDetail(name);
      if (d && d.cat === 'entertainment' && !(body && body.forced)) {
        return {
          status: 200, out: {
            ok: false, code: 'rejected', list, name,
            cat: d.cat, what: d.what, reason: d.reason
          }
        };
      }
      const next = A.filter(x => normApp(x) !== name);
      next.unshift(rawName || name);
      AM2[name] = {
        effectiveAt: now2 + WHITE_DELAY_MS, at: now2,
        forced: !!(body && body.forced), ackedAt: body && body.forced ? now2 : 0,
        cat: d ? d.cat : '', what: d ? d.what : '', reason: d ? d.reason : '',
      };
      writeSettings({ desktopAllow: next.join('\n'), desktopAllowMeta: AM2 });
      return {
        status: 200, out: {
          ok: true, code: 'added', list, name,
          effectiveAt: AM2[name].effectiveAt, cat: d ? d.cat : '', what: d ? d.what : '',
          reason: d ? d.reason : '', settings: desktopListsOut()
        }
      };
    }

    if (bSet.has(name)) {
      if (Number((BM2[name] || {}).removeAt) > now2) {
        delete BM2[name];
        writeSettings({ desktopBlockMeta: BM2 });
        return { status: 200, out: { ok: true, code: 'restored', list, name, settings: desktopListsOut() } };
      }
      return { status: 200, out: { ok: false, code: 'already', list, name } };
    }
    if (aSet.has(name)) {
      const other = A.find(x => normApp(x) === name) || name;
      return { status: 200, out: { ok: false, code: 'exact-other', list, name, other } };
    }
    const next = B.filter(x => normApp(x) !== name);
    next.unshift(rawName || name);
    delete BM2[name];
    writeSettings({ desktopBlock: next.join('\n'), desktopBlockMeta: BM2 });
    return { status: 200, out: { ok: true, code: 'added', list, name, settings: desktopListsOut() } };
  });
}

/** 桌面名单的 24 小时删除到期落地，与网页名单共用 30 秒定时器。 */
function sweepDesktopLists() {
  return withWebListLock(() => {
    try {
      const s = readSettings();
      const now = Date.now();
      const raw = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);
      const A = raw(s.desktopAllow);
      const B = raw(s.desktopBlock);
      const AM = { ...(s.desktopAllowMeta || {}) };
      const BM = { ...(s.desktopBlockMeta || {}) };
      let changed = false;
      const nextB = B.filter(n => {
        const at = Number((BM[normApp(n)] || {}).removeAt) || 0;
        if (!at || at > now) return true;
        changed = true;
        return false;
      });
      for (const n of B) if (!nextB.includes(n)) delete BM[normApp(n)];
      const aSet = new Set(A.map(normApp)), bSet = new Set(nextB.map(normApp));
      for (const k of Object.keys(AM)) if (!aSet.has(normApp(k))) { delete AM[k]; changed = true; }
      for (const k of Object.keys(BM)) if (!bSet.has(normApp(k))) { delete BM[k]; changed = true; }
      if (!changed) return;
      writeSettings({
        desktopBlock: nextB.join('\n'),
        desktopAllowMeta: AM,
        desktopBlockMeta: BM,
      });
    } catch (e) {
      console.log('  [桌面名单] 清扫出错（下一轮照常）：' + ((e && e.message) || e));
    }
  });
}

/**
 * 将「模型池 → 槽位」的绑定写入各模块的实际配置。
 *
 * 判定链路读取 ai* / win* / ml* 等既有键，扩展读取 browser-settings.json。
 * 该层只负责填充这些键，判定代码与扩展均无需感知模型池。
 *
 * 各槽位的解绑语义不同，不可统一处理：
 *   · summarizer 解绑不清空（主 AI 是唯一的判块模型，清空后整套链路停止）；
 *   · desktop / judge 解绑时清空地址与型号（关闭该档或沿用主 AI）；
 *   · browser 解绑时不清空扩展配置（清空后扩展无法判定网页）。
 */
function applyModelSlots() {
  const s = readSettings();
  const pool = new Map((s.modelPool || []).map(m => [m.id, m]));
  const slots = s.modelSlots || {};
  const patch = {};
  const take = (slot, urlK, modelK, keyK, clearOnEmpty) => {
    const id = slots[slot] || '';
    const m = id ? pool.get(id) : null;
    if (m) {
      patch[urlK] = m.url || '';
      patch[modelK] = m.name || '';
      if (m.key) patch[keyK] = m.key;
    } else if (clearOnEmpty && id === '') {
      patch[urlK] = '';
      patch[modelK] = '';
    }
  };
  take('summarizer', 'aiBaseUrl', 'aiModel', 'aiKey', false);
  take('desktop', 'winBaseUrl', 'winModel', 'winKey', true);
  take('judge', 'mlBaseUrl', 'mlModel', 'mlKey', true);
  if (Object.keys(patch).length) writeSettings(patch);

  const b = slots.browser ? pool.get(slots.browser) : null;
  if (b) {
    writeBrowserSettings({
      aiBaseUrl: b.url || '',
      aiModel: b.name || '',
      ...(b.key ? { aiKey: b.key } : {}),
    });
  }
}

function windowUsageToday() {
  const u = readUsage();
  const d = new Date();
  const k = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const row = (u.days || []).find(x => x.day === k);
  const s = readSettings();
  const c = x => (x && x.calls) || 0;
  // 限额数值不能写作 Number(x) || 默认：填 0 表示当天不执行该档，
  // 而 0 || 30 会得到 30，导致界面显示 30、实际按 0 执行。
  // underCap() 使用同一判法，两处必须一致。
  const capOf = (key, def) => {
    const raw = s[key];
    if (raw === undefined || raw === null || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  };
  const vision = c(row && row.vision);
  return {
    day: k,                                       // 记账日期（提示判断按该值比较，跨天重置）
    coarse: c(row && row.coarse),                 // 类别判定：按进程名判定软件类别
    title: c(row && row.title),                  // 标题判定：按窗口判定当前活动
    deepen: c(row && row.deepen),                 // 内容判定：抓屏或读取控件树后判定
    legacy: c(row && row.legacy),                 // 旧版三档合并计数（无法拆分）
    sample: c(row && row.sample) + vision,        // 内容抽样总次数（文字读取与读图）
    vision,                                       // 其中有画面但无法读取文字、改走读图模型的次数
    // 申诉分两档：文字申诉与带截图的申诉。
    // 字段名使用 row.apxImg / row.appealT，为 settings.mjs 聚合后的形状，
    // 不是 usage.json 中 kinds 的原始键（原始键为 apx-img，含连字符）。
    appealText: c(row && row.appealT),
    appealImg: c(row && row.apxImg),
    ocr: (row && row.ocr) || 0,                // 本机 OCR 次数（不产生费用、不计入 AI 调用）
    capCoarse: capOf('capCoarse', 30),
    capTitle: capOf('capTitle', 60),
    capDeepen: capOf('capDeepen', 30),
    sampleCap: Number(s.windowSampleCap) || 30,
    appealCap: Number(s.appealCap),
    visionCap: Number(s.visionCap),
    // appeal 为两档之和，界面限额判断读取该值（按数字使用，不改为对象）。
    // 此处为唯一赋值处，上面不得再次为同名键赋值（会被本行覆盖）。
    appeal: (row && row.appeal) || 0,          // 当天申诉次数
  };
}

// 深挖待办队列：因 busy 被挡回的任务，下一轮重试。
const deepenQueue = [];
let deepenBusy = false;

function queueDeepen(list) {
  const have = new Set(deepenQueue.map(x => windowKey(x.app, x.cls, x.title)));
  for (const it of list) {
    const k = windowKey(it.app, it.cls, it.title);
    if (have.has(k)) continue;
    deepenQueue.push(it);
    have.add(k);
  }
  // 限制长度：超出时丢弃最旧项（这些窗口多已不在前台）
  if (deepenQueue.length > 30) deepenQueue.splice(0, deepenQueue.length - 30);
}

function pumpDeepen() {
  if (deepenBusy) return;
  // 小程序开屏广告的延后重抓：到期窗口重新入队，由下方照常判定。
  // 必须位于 !deepenQueue.length 提前返回之前，否则队列为空时，
  // 等待广告结束的窗口无法进入重抓。
  try {
    const due = takeDueAdRetries();
    if (due.length) queueDeepen(due);
  } catch { /* 重试表异常不影响正常判定 */ }
  if (!deepenQueue.length) return;
  const batch = deepenQueue.splice(0, 3);
  deepenBusy = true;
  const startedAt = Date.now();
  deepenWindows(batch).then(dr => {
    if (dr && dr.skipped === 'busy') { deepenQueue.unshift(...batch); return; }   // 仍忙：放回队列
    if (dr && dr.n) console.log('  [window] 判了 ' + dr.n + ' 个窗口（抓屏看内容之后）');
    // 迟到结论：该批判定完成时窗口已不在前台的，由服务端补写一行，
    // 将结论记回原会话（正常判定行仅在前台时写入）。
    try { writeLateVerdicts(batch, startedAt); } catch { /* 补记录失败不影响判定 */ }
  }).catch(() => { /* 判定失败不影响已有结论 */ })
    .finally(() => { deepenBusy = false; });
}

/**
 * 补写迟到结论行。
 *
 * 结论在模型返回时产生；桌面端仅在其采样到的前台窗口上写入流水，
 * 窗口切走后结论需等待用户切回才记录，且会被记到切回后的会话。
 * 原会话的 fgAt 仅在入队时可知（保存在 windowQueue），因此该行只能由服务端写入。
 *
 * 仍在前台时不写入：正常判定行由桌面端写入，再写一条会重复。
 * 仅认可本次新写入的结论（at >= startedAt）：缓存中的旧结论由正常行负责，
 * 被旧结论压住的条目不会在此出现。
 * action 按分数还原（超过门槛记 mask，否则记 pass）：该行不是拦放动作，
 * 只表示该会话的判定结论；verdictOnly=1 用于区分。
 * 无法读取前台窗口（锁屏或 koffi 未启动）时按不在前台处理：
 * 宁可多记一行也不丢失结论；同窗口重复行通过 verdictOnly=1 识别。
 */
function writeLateVerdicts(batch, startedAt) {
  if (!batch.length) return;
  const fg = foregroundNow();
  const fgKey = fg && fg.app ? windowKey(fg.app, fg.cls, fg.title) : '';
  const v = lookupWindows(batch);            // 合并粗层结果，包含类别
  const now = Date.now();
  // 门槛与写端使用同一份配置，读取当时设置而非字面量。
  // 写端出口 3 使用 advanced 层的 windowScoreFloor / windowConfFloor。
  const s = readSettings();
  const scoreFloor = Number(s.windowScoreFloor) || 0.6;
  const confFloor = Number(s.windowConfFloor) || 0.6;
  const CATS = ['work', 'neutral', 'entertainment', 'system'];
  const lateDays = new Set();
  for (const it of batch) {
    const k = windowKey(it.app, it.cls, it.title);
    const r = v[k];
    // 无分数表示本次未产生内容结论（被跳过、被旧结论压住或模型回答无效）
    if (!r || r.d == null) continue;
    if (!(Number(r.at) >= startedAt)) continue;       // 非本次写入
    if (fgKey && fgKey === k) continue;               // 仍在前台：交由正常判定行
    // 结论动作按分数还原：迟到行未实际拦放，但 action 必须与判定结论一致。
    // verdictOnly=1 表示该行未执行拦放；判断是否实际拦截需同时查看该标记。
    const d = Number(r.d), c = Number(r.c);
    const lateMask = d >= scoreFloor && c >= confFloor;
    // 依据：本次结论由内容判定产生，调用方式沿用 r.by。
    const lateCall = ['coarse', 'title', 'sample', 'content', 'vision'].includes(r.by)
      ? r.by : 'content';
    // 依据还原：与写端出口 3（app/main.mjs 的 dWhy 分支）同一口径。
    // 缺少该层时，低分放行会被记为 ai / ai-win-*，而正常行为 fallback / fallback-low-conf。
    // low-conf 仅表示「把握低于门槛」；分数不足但把握达标时按结论记录。
    const lateTrace = (c < confFloor)
      ? {
        btSide: 'win', hits: { user: null, builtin: null, rule: null },
        call: lateCall, reuse: 'none', subject: 'low-conf'
      }
      : (CATS.includes(String(r.cat || ''))
        ? {
          btSide: 'win', hits: {
            user: null, builtin: null,
            rule: { ruleId: 'cat-rule', value: String(r.cat) }
          },
          call: lateCall, reuse: 'none', subject: ''
        }
        : {
          btSide: 'win', hits: { user: null, builtin: null, rule: null },
          call: lateCall, reuse: 'none', subject: ''
        });
    const rec = buildDecisionRec({
      app: it.app, cls: it.cls, title: it.title, key: k,
      evLabel: '判定完成时你已切走 —— 记结论；当时未实际拦截',
      action: lateMask ? 'mask' : 'pass',
      dSeen: r.d, cSeen: r.c, r: r.r,
      catSeen: r.cat || '', catSeenBy: '',
      basisTrace: lateTrace,
      // 迟到行沿用原会话的 fgAt，无需单独的 queuedAt
      fgAt: Number(it.fgAt) || Number(it.at) || 0,
      verdictOnly: 1,
    }, now);
    appendDecision(rec);
    // 同步写入内存副本：运行日志读取内存，仅落盘不写内存时，
    // 该行需等到下次重启或查询历史才可见。
    decisions.unshift(rec);
    lateDays.add(dayKey(Number(it.fgAt) || now));
  }
  while (decisions.length > DEC_MAX) decisions.pop();
  // 证据快照：迟到行影响的是原会话所属日期的块（按 fgAt），而非写入日期。
  // 重建读取前后各一天，覆盖 writtenAt 跨天的情况。
  for (const d of lateDays) markEvidenceDirty(d);
}

function windowFlush() {
  if (!windowQueue.size) return;
  const s = readSettings();

  // 限流：两次调用之间至少间隔该时长，避免快速切换窗口时连续调用
  const gap = adv('windowMinGapMs');   // 位于隐藏层（advanced.json）
  if (Date.now() - windowLastAt < gap) return;

  // 日限额为保护上限而非预算，共两条且相互独立：
  //   类别判定与内容判定，分别计数、分别封顶。
  // 「标题判定」已随标题判定整级取消（见 pickToJudge 的说明），不再参与。
  // 仅在两条均达到上限时清空队列并停止；仅一条到顶时由该趟自行跳过
  //（见 judgeCoarse / deepenWindows 中的 underCap），另一趟照常执行。
  const used = windowUsageToday();
  const canCoarse = underCap('coarse');
  const canJudge = underCap('deepen');
  if (!canCoarse && !canJudge) {
    if (capWarnedDay !== used.day) {
      capWarnedDay = used.day;
      console.log('  [window] 今天类别判定和内容判定都到上限了 —— 今天不再判新窗口（已有的结论照常生效）');
    }
    windowQueue.clear();          // 清空队列，避免延后到次日判定（届时多已不在前台）
    return;
  }

  const items = [...windowQueue.values()].slice(0, 12);
  for (const it of items) windowQueue.delete(windowKey(it.app, it.cls, it.title));
  windowLastAt = Date.now();

  // 先粗后细，分为两层：
  //   ① 粗缓存判定程序类别（按进程名，同一程序通常每月仅一次）；
  //   ② 细缓存判定窗口当前活动（按进程、类名与标题），依据抓屏内容。
  //   粗层判为 entertainment / system 的，细层自行跳过（再次判定不改变动作），
  //   两趟紧接执行不产生额外开销：仅当本批存在未判定程序时才多一次调用。
  //   细层仅有该路径：原「仅看标题」的判定已取消，
  //   候选窗口进入深挖队列，由 pumpDeepen 逐个抓屏判定。
  judgeCoarse(items).then(cr => {
    if (cr.judged) {
      console.log('  [window] 判了 ' + cr.judged + ' 个程序的类别（粗缓存）'
        + (cr.coarse ? '：' + Object.entries(cr.coarse).map(([a, v]) => a + '=' + v.cat).join(' ') : ''));
    }
    // 粗层报错（未填密钥或上一批仍在执行）不影响细层：两层独立执行。
    if (cr.error && cr.judged === 0) console.log('  [window] 粗缓存：' + cr.error);
    // 类别判定刚写入缓存，因此在其之后筛选未判定窗口；
    // 顺序相反时，刚判为 entertainment 的程序仍会执行无意义的抓屏。
    const todo = pickToJudge(items);
    if (todo.length) queueDeepen(todo);
    return todo.length;
  }).then(n => {
    windowLast = { at: Date.now(), judged: n, error: '' };
    if (n) console.log('  [window] ' + n + ' 个新窗口排进内容判定（抓屏 + 模型）');
  }).catch(e => {
    windowLast = { at: Date.now(), judged: 0, error: String((e && e.message) || e) };
    console.log('  [window] 出错：' + windowLast.error);
  });
}


// ── 周视图的按天缓存 ────────────────────────────────────
//
//  /api/week 每次需将 7 天原始记录重新切块并套用标签，实测耗时 1.25 秒，
//  是进入时间线等待时间的主要来源。历史日期跨过后不再变化：
//  原始记录不再追加，标签不重判则不变；仅当天持续写入。
//
//  失效条件共四项，缺一即会使用过期结果：
//    · 该日原始记录文件的 mtime（追加窗口记录）
//    · 标签文件的 mtime（重判标签）
//    · 门槛（keepS / glanceS）与 NAME_VERSION
//
//  键为日期，值为最后一次计算结果；容量 40 天，超出时丢弃最早项。
const weekDayCache = new Map();

function mtimeOf(f) {
  try { return String(fs.statSync(f).mtimeMs); } catch { return '0'; }
}

// 标签与活动名文件的 mtime 不能每次请求都读取：
// ai-labels.json 每判定一批块就重写一次（数秒一次），以其真实 mtime 作为失效条件
// 会导致历史 6 天每 5 秒作废一次，按天缓存失效。
// 改为最多每 30 秒读取一次：重判后约半分钟内周视图更新，期间可能显示旧标签。
let auxSigCache = { at: 0, sig: '' };
function auxSig() {
  const now = Date.now();
  if (now - auxSigCache.at < 30000) return auxSigCache.sig;
  auxSigCache = {
    at: now,
    // 标签按天分文件：签名由标签目录计算（文件名、mtime 与 size），
    // 不再读取单个 ai-labels.json 的 mtime。
    sig: labelsSignature(),
  };
  return auxSigCache.sig;
}

function weekDaySig(day, seg) {
  const d = path.join(DATA_DIR, day + '.jsonl');
  const gz = d + '.gz';
  const dataSig = fs.existsSync(d) ? mtimeOf(d) : (fs.existsSync(gz) ? 'gz' + mtimeOf(gz) : 'none');
  // 提示词不进入缓存键：修改提示词不使已有名字失效。
  // 名字只与日期、切块参数和数据绑定。
  // 活动规则名的宽度范围可配置，必须进入缓存键，
  // 否则修改后已有结果不会重算。
  const s = readSettings();
  // 合并结果同样进入签名：--merges-only 仅修改 merges、不修改标签，
  // 不计入签名时七天视图会持续显示旧合并组，直到进程重启或缓存被挤出。
  // 每个日期一次 statSync，开销可忽略。
  const mrg = dataPath('observers/day/merges/' + day + '.json');
  return [day, seg.keepS, seg.glanceS, dataSig, auxSig(), mtimeOf(mrg),
    s.ruleNameMinW ?? 4, s.ruleNameMaxW ?? 32].join('|');
}

async function weekDayOf(day, seg) {
  const sig = weekDaySig(day, seg);
  const hit = weekDayCache.get(day);
  if (hit && hit.sig === sig) return hit.value;
  const value = await computeWeekDay(day, seg);
  weekDayCache.set(day, { sig, value });
  if (weekDayCache.size > 40) {
    const oldest = weekDayCache.keys().next().value;
    weekDayCache.delete(oldest);
  }
  return value;
}

/** 单日切块、标签与活动合并。纯计算，结果由 weekDayOf 缓存。 */
async function computeWeekDay(day, seg) {
  const recs = loadRecordsForDay(day);
  if (recs.length < 2) return { day, blocks: [], summary: null };
  let built;
  try { built = build(recs, seg); } catch { return { day, blocks: [], summary: null }; }
  // 块、标签、终点校验与合并组统一由 dayView 提供：
  // 与日视图使用同一份数据，七天视图不再单独读取。
  // live: true 时绘制当天最后一段未定稿块（标题为「待判定」，不计入统计）。
  const v = await dayView(day, { seg, live: true });
  const srcBlocks = (v.blocks && v.blocks.length) ? v.blocks : built.blocks;
  const labs = v.labels;
  // 顶部统计仅计算定稿块：未定稿段没有结论，计入会使「专注 X」随刷新变化。
  const sumBlocks = srcBlocks.filter(b => !b.open);
  const sum = summarize(sumBlocks.length ? sumBlocks : srcBlocks,
    b => labs[String(b.startTs)], built);
  const rnd = x => Math.round(Number(x) || 0);
  const blocks = srcBlocks.map(b => {
    const l = labs[String(b.startTs)];
    // 未定稿段没有标签，标题固定为「待判定」，成分留空，
    // 避免依据块自身成分生成规则名。
    if (b.open) {
      return {
        s: b.startTs, e: b.endTs, sec: rnd(b.eff || b.span),
        task: '待判定', kind: 'unknown', parts: []
      };
    }
    const parts = (l && Array.isArray(l.parts) ? l.parts : []).map(p => ({
      name: String(p.name || '').slice(0, 40),
      share: Number(p.share) || 0,
      kind: p.kind || 'unknown',
    }));
    let kind = 'unknown';
    if (l && l.workShare != null) {
      kind = [['work', +l.workShare || 0], ['neutral', +l.neutralShare || 0],
      ['fun', +l.funShare || 0], ['unknown', +l.unknownShare || 0]]
        .sort((a, b) => b[1] - a[1])[0][0];
    }
    return {
      s: b.startTs, e: b.endTs, sec: rnd(b.eff || b.span),
      task: String((l && l.blockName) || b.mainTitle || b.mainApp || '未知').slice(0, 40),
      kind, parts,
    };
  });
  // 七天视图与日视图使用同一 activitiesOfDay：名字、成分与合并结果一致。
  const sName = readSettings();
  const openStarts = new Set(srcBlocks.filter(b => b.open).map(b => b.startTs));
  const acts = Activities.activitiesOfDay(srcBlocks, labs,
    { minW: sName.ruleNameMinW, maxW: sName.ruleNameMaxW }, v.merges, { group: false }).map(a => {
      const pub = Activities.publicActivity(a);
      // 未定稿段的活动名固定为「待判定」。
      if (openStarts.has(pub.s)) {
        pub.activityName = '待判定'; pub.nameFrom = 'rule';
        pub.kind = 'unknown'; pub.mainKind = 'unknown';
        return pub;
      }
      return pub;
    });
  return {
    day, blocks, acts,
    summary: {
      work: rnd(sum.work), neutral: rnd(sum.neutral), fun: rnd(sum.fun),
      unknown: rnd(sum.unknown), eff: rnd(sum.effSec)
    },
  };
}

/** 服务启动时刻，/api/health 据此返回运行时长。 */
const SERVER_STARTED_AT = Date.now();

const server = http.createServer(async (req, res) => {
  if (!hostOk(req)) return send(res, 403, { error: '只接受本机访问' });

  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  try {
    // 存活探针：扩展后台每 60 秒、遮罩期间每 2 秒调用一次。
    // 外壳启动时也用它判断 8080 上是不是自己的服务：app / coreVersion / rootId
    // 三者都对上才复用，避免连到旧版本或别的数据根。
    if (req.method === 'GET' && p === '/api/health') {
      return send(res, 200, {
        ok: true,
        app: 'foxus',
        pid: process.pid,
        startedAt: SERVER_STARTED_AT,
        coreVersion: CORE_VERSION,
        rootId: dataRootId(),
      });
    }

    // 数据根身份：扩展启动时、每次对账前拿它判断自己是否还连在同一个数据根上。
    // 变了就丢掉扩展本地缓存，再从当前数据根重拉，避免旧账与旧设置跨根回流。
    if (req.method === 'GET' && p === '/api/identity') {
      return send(res, 200, { rootId: dataRootId() });
    }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const pg = pageHtml();
      return sendText(req, res, 200, pg.html, 'text/html; charset=utf-8', 'no-store',
        'page:' + pg.sig);
    }

    // 新外壳：同一份模板，客户端按路径切换为侧边栏布局。
    // 旧四页签与 /stats 已删除，对应 302 重定向一并移除。
    if (req.method === 'GET' && (p === '/v2' || p === '/v2/')) {
      const pg = pageHtml();
      return sendText(req, res, 200, pg.html, 'text/html; charset=utf-8', 'no-store',
        'page:' + pg.sig);
    }


    // ── 异常记录：记录未产生结论的调用及其请求内容。
    //   独立成页，理由见 buildErrorsPage 上方的说明。
    if (req.method === 'GET' && (p === '/errors' || p === '/errors/')) {
      return send(res, 200, buildErrorsPage(), 'text/html; charset=utf-8');
    }

    // 某日异常流水（倒序）。未指定 day 时为今天。仅保留 detailKeepDays() 天内的文件。
    if (req.method === 'GET' && p === '/api/errors') {
      const day = url.searchParams.get('day') || dayKeyOf(Date.now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要是 YYYY-MM-DD' });
      const items = readErrorsOfDay(day);
      return send(res, 200, {
        day, items, total: items.length,
        keepDays: detailKeepDays(), days: errorDays()
      });
    }

    // 扩展上报的失败：页面判定在扩展内调用模型，服务端 callModel 的异常记录
    // 无法覆盖。缺少该入口时「异常记录」将遗漏调用量最大的一档。
    // 仅接收失败记录，与服务端同一文件、同一上限与保留期。
    if (req.method === 'POST' && p === '/api/errors/report') {
      const body = await readBody(req);
      const pg = body.page || {};
      const note = String(body.note || [pg.host, pg.title].filter(Boolean).join(' · ')).slice(0, 300);
      const rec = recordError(
        String(body.kind || 'page'), String(body.stage || 'http'),
        Array.isArray(body.messages) ? body.messages : [],
        {
          text: body.reply || '', thinking: body.thinking || '',
          error: body.err || '', finishReason: body.finish || ''
        },
        {
          model: body.model, ms: body.ms, err: body.err, note,
          // 来源由调用方指定：页面侧自动刷新失败同样经过该接口，
          // 固定写为「浏览器」会将 Day 的问题记入扩展。
          source: String(body.source || '浏览器').slice(0, 16),
          cid: body.cid, ts: body.ts
        });
      return send(res, rec ? 200 : 500, { ok: !!rec });
    }

    // ── 存储与台账 ──────────────────────────────────
    if (req.method === 'GET' && (p === '/storage' || p === '/storage/')) {
      return send(res, 200, buildStoragePage(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && p === '/api/storage') {
      // 台账自检在本页展示：需一并传递「今天各档调用次数」，
      // missing 的判据依赖该数据。
      const u0 = readUsage();
      const today0 = dayKeyOf(Date.now());
      const d0 = (u0.days || []).find(x => x.day === today0) || null;
      return send(res, 200, {
        ...storageStatus({
          todayCalls: (d0 && d0.calls) || 0,
          todayKinds: usageKindsToday(),
        }),
        // 外壳心跳：外壳停止后窗口判定、遮罩与上报全部停止，而抽样仍在运行，
        // 该状态难以察觉，因此在本页顶部展示。
        appAliveAt,
        // 改目录安装后残留的旧安装目录（启动时算一次，只提示不删除）。
        staleInstalls: STALE_INSTALLS,
      });
    }

    // 时间线页的原始采样。该路由曾被误删，表现为页面可打开但无数据。
    // 修改该区域代码后必须实际打开时间线页与复盘页，不能仅验证 HTTP 200。
    if (req.method === 'GET' && p === '/api/records') {
      // 日期列表由文件名得出，每日条数仅统计行数，两者均不解析内容。
      // 归档日同样保留在日期列表中：原始记录已删除但汇总保留在
      // archive.json，不列出时用户无法在时间线中选择该日期。
      const arch = readArchive();
      let gzDays = [];
      try {
        gzDays = fs.readdirSync(DATA_DIR)
          .filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/.test(f))
          .map(f => f.slice(0, 10));
      } catch { /* 目录不存在时忽略 */ }
      const snapDays = snapshotDays();
      const days = [...new Set([
        ...recordFiles().map(f => f.slice(0, -6)),
        ...gzDays,
        ...Object.keys(arch.days || {}),
        // 永久显示快照同样占一天：原始记录删除后，日期下拉不得缺少该日期。
        ...snapDays,
      ])].sort();
      const want = url.searchParams.get('day');
      // 条数：优先使用原始文件；无原始文件的快照日读取快照中的 stats.recCount。
      const counts = recordCounts();
      for (const d of snapDays) {
        if (counts[d] == null) counts[d] = snapshotRecCount(d);
      }
      return sendJson(req, res, 200, {
        // 携带 ?day= 时仅返回该日（时间线页始终携带）；未携带时返回全部。
        records: want ? loadRecordsForDay(want) : await loadRecords(),
        days, counts, today: days[days.length - 1] || null,
        // 归档日：日期列表与当日汇总（无原始记录时页面据此渲染）
        archiveDays: Object.keys(arch.days || {}),
        archive: want ? (arch.days[want] || null) : null,
      });
    }

    // 七天视图数据：按天返回块（非原始记录），
    // 页面使用 ActivityGrouping 合并为活动。单次返回 7 天，数据量较小。
    if (req.method === 'GET' && p === '/api/week') {
      const end = url.searchParams.get('end') || dayKeyOf(Date.now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return send(res, 400, { error: 'end 要 YYYY-MM-DD' });
      const n = Math.max(1, Math.min(14, Number(url.searchParams.get('days')) || 7));
      const s = readSettings();
      const seg = { keepS: s.keepS, glanceS: s.glanceS };
      // 缓存 30 秒：该接口需将 7 天原始记录重新切块并套用标签，
      // 缓存过期时单次实测 0.8~1 秒；页面每 10 秒刷新一次，
      // 5 秒缓存会导致每两次刷新重算一次。
      const wkey = end + '|' + n + '|' + seg.keepS + '|' + seg.glanceS;
      if (weekCache.key === wkey && Date.now() - weekCache.at < 30000) {
        return send(res, 200, weekCache.out);
      }
      const endTs = Date.parse(end + 'T00:00:00');
      const days = [];
      for (let i = n - 1; i >= 0; i--) {
        const day = dayKeyOf(endTs - i * 86400000);
        days.push(await weekDayOf(day, seg));
      }
      weekCache = { key: wkey, at: Date.now(), out: { end, days } };
      return send(res, 200, weekCache.out);
    }

    if (req.method === 'GET' && p === '/api/settings') {
      try { pruneExpiredPricingExceptions(); } catch { /* 清理失败不影响读取 */ }
      return send(res, 200, publicSettings());
    }

    // ── 已安装程序列表 ──
    // 供设置页「从已安装的程序里选」使用：显示名称（如「抖音」）与进程名（如 Douyin）。
    // PowerShell 单次执行需一至两秒，模块内部缓存 5 分钟。
    if (req.method === 'GET' && p === '/api/installed-apps') {
      return send(res, 200, { apps: await listInstalledApps() });
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readBody(req);
      // ── 模型库的三条约束 ──────────────
      //   · 昵称必填：同一型号可能配置多个密钥，依赖昵称区分；
      //   · 型号与密钥相同视为同一模型，模型库中不得重复；
      //   · 新增或修改的条目：型号与密钥须为非空可见 ASCII，地址须以 http(s) 开头。
      //     未修改的存量条目放行，避免无法删除旧的无效配置。
      const MODEL_INVALID_MSG = '模型型号和密钥须为非空 ASCII 字符，接口地址须以 http:// 或 https:// 开头。请检查配置后重试。';
      if (body && Array.isArray(body.modelPool)) {
        const cur = readSettings().modelPool || [];
        const old = new Map(cur.map(m => [m.id, m]));
        for (const m of body.modelPool) {
          if (!m || typeof m !== 'object') continue;
          if (!String(m.nick || '').trim()) {
            return send(res, 400, { error: '模型昵称必填（用于区分同型号的不同密钥）' });
          }
          const prev = old.get(m.id);
          const effKey = String(m.key || (prev && prev.key) || '');
          const eff = {
            name: String(m.name || '').trim(),
            url: String(m.url || '').trim(),
            key: effKey,
          };
          const changed = !prev
            || String(m.nick || '').trim() !== String(prev.nick || '')
            || (m.type === 'vision' ? 'vision' : 'text') !== (prev.type === 'vision' ? 'vision' : 'text')
            || eff.name !== String(prev.name || '').trim()
            || eff.url !== String(prev.url || '').trim()
            || eff.key !== String(prev.key || '');
          if (changed && modelConfigIssue(eff)) {
            return send(res, 400, { error: MODEL_INVALID_MSG });
          }
          const dup = findDuplicateModel(cur, {
            id: m.id,
            type: m.type,
            name: eff.name,
            key: effKey,
          });
          if (dup) {
            return send(res, 400, {
              error: '模型重复：型号「' + String(m.name || '') + '」与相同密钥的模型已存在（'
                + (dup.nick || dup.name) + '）',
            });
          }
        }
      }
      // 槽位只能绑定有效模型，配置无效的条目禁止绑定到节点。
      // 使用「本次提交的模型池 + 旧池回填密钥」合成，key 为空表示沿用旧值。
      // 仅校验本次改动的槽位：前端每次提交完整槽位表，逐个校验时
      // 一条历史无效绑定会导致换绑与删除全部失败。
      if (body && body.modelSlots && typeof body.modelSlots === 'object') {
        const cur = readSettings().modelPool || [];
        const curSlots = readSettings().modelSlots || {};
        const byId = new Map(cur.map(m => [m.id, m]));
        if (Array.isArray(body.modelPool)) {
          for (const m of body.modelPool) {
            if (!m || typeof m !== 'object' || !m.id) continue;
            const prev = byId.get(m.id);
            byId.set(m.id, { ...m, key: String(m.key || (prev && prev.key) || '') });
          }
        }
        for (const [slot, id] of Object.entries(body.modelSlots)) {
          if (!id) continue;
          if (String(id) === String(curSlots[slot] || '')) continue;
          const m = byId.get(String(id));
          if (m && modelConfigIssue(m)) {
            return send(res, 400, { error: MODEL_INVALID_MSG });
          }
        }
      }
      // 密钥为空表示不修改，避免每次保存重新填写
      const prevGoal = readSettings().focusGoal;
      const prevCtx = readSettings().userContext;
      const prevSlots = { ...(readSettings().modelSlots || {}) };
      const next = writeSettings(body);
      // 保存定价后清理已过期的例外日期（历史金额已固化，不受清理影响）。
      if (body && body.pricing !== undefined) {
        try { pruneExpiredPricingExceptions(); } catch { /* 清理失败不影响保存 */ }
      }
      // 目标变化时需推进浏览器设置的 rev：目标本身不存于浏览器设置，
      // 扩展在 rev 未变化时不重新拉取，不推进时仍按旧目标判定。
      // 辅助背景同理：它参与页面判定提示词，不推进 rev 时仍使用旧值。
      if (body && ((body.focusGoal !== undefined && String(next.focusGoal) !== String(prevGoal))
        || (body.userContext !== undefined && String(next.userContext) !== String(prevCtx)))) {
        writeBrowserSettings({});
      }
      // 开关变更立即生效（getControls 有 2 秒缓存，此处直接使其过期）
      if (body && (body.observeOn !== undefined || body.maskOn !== undefined)) _ctlAt = 0;
      // 槽位变更处理如下：
      //   · 删除模型时清空地址、型号与密钥（删除后不可再使用）；
      //   · 手动解绑任一节点时同样清空（解绑即停用；密钥仍保留在模型库中，
      //     重新绑定时会写回，无需依靠残留字段保留）。
      // 必须在 applyModelSlots 之前执行：该函数按新槽位写入，
      // summarizer 与 browser 解绑时不会清空。
      if (body && (body.modelPool !== undefined || body.modelSlots !== undefined)) {
        const newIds = new Set((next.modelPool || []).map(m => m && m.id).filter(Boolean));
        const newSlots = next.modelSlots || {};
        const removed = [], unbound = [];
        for (const [slot, id] of Object.entries(prevSlots)) {
          if (!id) continue;
          if (!newIds.has(id)) removed.push(slot);
          else if (!newSlots[slot]) unbound.push(slot);
        }
        const clearAll = removed.concat(unbound);
        if (clearAll.length) {
          clearSlotLegacyConfig(clearAll.filter(s => s !== 'browser'));
          if (clearAll.includes('browser')) {
            writeBrowserSettings({ aiBaseUrl: '', aiModel: '', aiKey: '__CLEAR__' });
          }
        }
        // Desktop Observer 解绑或模型被删除时，窗口判定不再回退主 AI。
        // 仅在绑定状态变化时修改标记：从未绑定过的安装（空到空）保持 false。
        const prevDesktop = prevSlots.desktop || '';
        const nextDesktop = newSlots.desktop || '';
        if (prevDesktop !== nextDesktop) writeSettings({ desktopModelOff: !nextDesktop });
      }
      // 模型池变动时，将绑定写入各模块的实际配置
      if (body && (body.modelPool !== undefined || body.modelSlots !== undefined)) applyModelSlots();
      // 保留期仅存于隐藏层（advanced.json），界面没有修改入口；变更后由定期归档生效。
      return send(res, 200, {
        ...publicSettings(), saved: true, aiKeySet: !!next.aiKey,
        archive: archiveStatus()
      });
    }

    // 归档状态，供设置页「数据与隐私」显示已归档天数。
    if (req.method === 'GET' && p === '/api/archive') {
      const s = readSettings();
      const days = retentionDays(s.retentionDays);
      return send(res, 200, { days, cutoff: cutoffDay(days), ...archiveStatus() });
    }

    // ── 缓存视图的两端共用实现 ────────────────────────────
    // 页面与扩展必须使用同一份计数与合并规则，否则数值不一致。
    // 扩展通过 manifest 直接加载该文件；页面由服务端把文件发送给浏览器。
    // ── 首屏外置库 ────────────────────────────────────────
    // 三份原内联于页面的脚本：URL 携带 ?v=修改时间，内容变化时 URL 才变化，
    // 因此可长期缓存（immutable）。命中时节省约 300 KB 的下载与解析。
    if (req.method === 'GET' && PAGE_LIBS[p]) {
      const body = pageLibBody(p);
      if (body == null) return send(res, 404, '// 没有这个文件', 'text/javascript; charset=utf-8');
      return sendText(req, res, 200, body, 'text/javascript; charset=utf-8',
        'public, max-age=31536000, immutable', p + ':' + pageLibSig(p));
    }

    // ── 静态资源 ─────────────────────────────────────
    // 仅开放 shared/styles/ 与 shared/js/ 两个目录，文件名另受白名单限制：
    // 路径包含 .. 会使整个仓库暴露于 HTTP，必须拦截。
    // 不带 ?v= 时每次现读并返回 no-store，修改样式后刷新页面即生效；
    // 带 ?v=（页面拼入文件修改时间）时可长期缓存，内容变化时 URL 才变化。
    if (req.method === 'GET' && /^\/(styles|js)\/[\w.-]+\.(css|js)$/.test(p)) {
      try {
        const file = path.join(DIR, p);
        const st = fs.statSync(file);
        const body = fs.readFileSync(file, 'utf8');
        const type = p.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
        const cache = url.searchParams.has('v')
          ? 'public, max-age=31536000, immutable' : 'no-store';
        return sendText(req, res, 200, body, type, cache,
          p + ':' + st.mtimeMs + ':' + st.size);
      } catch {
        return send(res, 404, '/* 没有这个文件 */', 'text/plain; charset=utf-8');
      }
    }

    // 图片静态资源，如浏览器图标。仅接受 /img/ 下一层的图片文件名。
    if (req.method === 'GET' && /^\/img\/[\w.-]+\.(png|jpe?g|webp|svg)$/.test(p)) {
      try {
        const file = path.join(DIR, 'img', path.basename(p));
        const body = fs.readFileSync(file);
        const type = /\.svg$/.test(p) ? 'image/svg+xml'
          : /\.jpe?g$/.test(p) ? 'image/jpeg'
            : /\.webp$/.test(p) ? 'image/webp' : 'image/png';
        return send(res, 200, body, type, 'no-store');
      } catch {
        return send(res, 404, '/* 没有这个图片 */', 'text/plain; charset=utf-8');
      }
    }

    if (req.method === 'GET' && p === '/cache-view.js') {
      try {
        const f = path.join(DIR, '..', 'observers', 'browser', 'cache-view.js');
        const st = fs.statSync(f);
        const js = fs.readFileSync(f, 'utf8');
        return sendText(req, res, 200, js, 'text/javascript; charset=utf-8', 'no-store',
          p + ':' + st.mtimeMs);
      } catch {
        return send(res, 404, '// cache-view.js 不存在', 'text/javascript; charset=utf-8');
      }
    }

    // ── 扩展同步状态：供设置页运行模式条使用，轻量接口，不返回完整名单 ──
    // browserRunning 用于区分「浏览器没开」与「浏览器开着但扩展失联」：
    // 前者的「扩展未连接」是正常状态，不需要提示用户；后者才是故障。
    // 服务端无法主动询问扩展（扩展没有监听端口），只能查浏览器进程是否存在。
    if (req.method === 'GET' && p === '/api/browser-status') {
      const b = readBrowserSettings();
      const runMap = await browserRunningCached();
      return send(res, 200, {
        lastPull: b.lastPull || 0, lastPush: b.lastPush || null,
        pullers: b.pullers || {},
        browserRunning: runMap.edge || runMap.chrome,
        // 按浏览器分开的运行状态（2026-12-14）：同步条与引导分色显示用。
        browsers: runMap,
        // 浏览器本次首次被观察到在运行的时刻；0 表示未运行或已关闭。
        // 页面据此在浏览器刚打开时同样给 60 秒宽限。
        browserRunningSince: _browserRunSince,
        // 本次服务启动后是否收到过扩展拉取：服务刚启动时磁盘上的 lastPull 是旧值，
        // 直接按它判会误报「扩展失联」（等扩展下一拍心跳才恢复）。
        // startedAt 供页面计算启动宽限期：从未连接过时，等宽限期过后仍无心跳再提示。
        pulledSinceStart: (b.lastPull || 0) >= STARTED_AT,
        startedAt: STARTED_AT,
      });
    }

    // ── Browser Observer 设置（控制台与扩展读写同一份）───────────────
    // 扩展轮询时携带 ?rev=N：版本未变化时仅返回精简包，
    // 避免每次传输完整设置（含名单与站点表）。
    if (req.method === 'GET' && p === '/api/browser-settings') {
      // 携带 rev 表示扩展对账（控制台不携带）。记录该时刻，供控制台显示
      // 扩展最后一次连接的时刻，便于判断扩展是否已同步。
      const isExt = url.searchParams.has('rev');
      const want = Number(url.searchParams.get('rev') ?? -1);
      if (isExt) touchBrowserPull(uaFamily(req.headers['user-agent']));
      const cur = readBrowserSettings();
      if (want === cur.rev) {
        // 两个总开关的只读副本必须每次携带：它们位于 settings.json，
        // 修改不会推进 browser-settings 的 rev，仅在 rev 变化时下发会导致扩展收不到开关变化。
        const c = getControls();
        // rev 未变化时同样携带这两个门槛：它们位于 advanced.json，
        // 修改不会推进 browser-settings 的 rev，不携带时扩展收不到新值。
        return send(res, 200, {
          rev: cur.rev, unchanged: true, judgeOn: c.observeOn, maskOn: c.maskOn,
          distractionFloor: adv('distractionFloor'), confidenceFloor: adv('confidenceFloor'),
          siteSampleTrigger: adv('siteSampleTrigger'), siteSampleEvery: adv('siteSampleEvery'),
          // 新增的限额项：旧版扩展本地存储中没有该键，默认值不会推进 rev，
          // 不携带时升级后无法收到，限额不生效。
          siteKindDailyCap: cur.settings.siteKindDailyCap
        });
      }
      return sendJson(req, res, 200, { ...browserSettingsOut({ lastPush: readLastPush() }) });
    }

    // ── 工具站复核 ────────────────────────────────
    // 扩展在某域名 24 小时真实调用超过 10 次、拦截占比不超过 10% 时发起一次：
    //   ① 本地计算近 7 天统计 → ② 调用模型判定站点性质 → ③ 判为工具站时写入候选并返回范围。
    // 同一域名 24 小时内仅复核一次，避免重复调用。
    if (req.method === 'POST' && p === '/api/tool-site-propose') {
      const body = await readBody(req);
      const host = normHost((body && body.host) || '');
      if (!host) return send(res, 400, { ok: false, why: '没有域名' });
      const bs0 = readBrowserSettings().settings;
      const old = (bs0.toolSiteProposals || {})[host] || {};
      if (Number(old.declined) >= 2) return send(res, 200, { ok: false, why: '已经拒绝过两次' });
      // 已在工具站名单中：整站免判时无需提名；仅部分前缀免判时，
      // 需判断重算范围是否更宽（合并提示，见下方 scopeWider）。
      const exist = (bs0.toolSites || {})[host];
      const existPaths = exist ? (Array.isArray(exist.paths) ? exist.paths : []) : [];
      const existWhole = !!exist && !existPaths.map(normPrefix).filter(x => x !== '/').length;
      if (existWhole) return send(res, 200, { ok: false, why: '已在工具站名单里（整站免判）' });
      if (old.at && Date.now() - Number(old.at) < 86400000) {
        // 24 小时内已复核：直接返回上次结果，避免重复调用
        return send(res, 200, old.ok
          ? {
            ok: true, paths: old.paths || [], scope: old.scope || '', kind: old.kind,
            confidence: old.confidence, reason: old.reason, cached: true,
            merge: !!old.merge, oldPaths: old.oldPaths || []
          }
          : { ok: false, why: old.why || '上次复核没通过' });
      }
      const s0 = readSettings();
      // 日限额：工具站复核消耗调用额度，每天最多 siteDailyCap 次。
      // 位于 24 小时缓存检查之后：已复核的站点直接返回旧结论，不占用当日次数。
      // 额度用尽后仅停止发起新复核，降频与拦截行为不变。
      const siteCap = Number(readBrowserSettings().settings.siteDailyCap);
      if (Number.isFinite(siteCap)) {
        const todayRow = readUsage().days.find(d => d.day === dayKeyOf(Date.now())) || null;
        const usedSite = (todayRow && todayRow.toolSite && todayRow.toolSite.calls) || 0;
        if (usedSite >= siteCap) {
          return send(res, 200, {
            ok: false, capped: 'site',
            why: `今日工具站复核已达限额（${usedSite}/${siteCap} 次）`
          });
        }
      }
      const stats = siteStats7d(host);
      if (stats.calls < 5) {
        return send(res, 200, { ok: false, why: '近 7 天有效判定只有 ' + stats.calls + ' 次' });
      }
      // 工具站复核属于浏览器模块：必须使用浏览器槽位配置的模型，
      // 计价同样按 browser 槽位（readUsage 的 BROWSER_KINDS）。
      // 两处共用同一份配置，更换浏览器模型时按同一型号单价计费。
      const conf = {
        aiBaseUrl: bs0.aiBaseUrl || s0.aiBaseUrl,
        aiModel: bs0.aiModel || s0.aiModel,
        aiKey: bs0.aiKey || s0.aiKey,
      };
      const rulePaths = suggestScope(stats.segs);
      if (rulePaths === null) {
        // 路径均为零散的一次性路径，无法给出建议范围，无可审核内容
        return send(res, 200, { ok: false, why: '记录里没有可用的路径段' });
      }
      // 提供给模型的输入为一段 JSON（见 TOOL_SITE_PROMPT 第三节）。
      const payload = {
        domain: host,
        pathGroups: stats.groups.map(g => ({
          prefix: g.prefix,
          total: g.total,
          allowed: g.allowed,
          blocked: g.blocked,
          allowedSampleTitles: g.aTitles,
          blockedSampleTitles: g.bTitles,
        })),
        proposedScope: {
          type: rulePaths.length ? 'prefix' : 'site',
          paths: rulePaths.length ? rulePaths : ['/'],
        },
      };
      const cls = await classifyToolSite(conf, payload, { host, title: stats.title });
      const aiPaths = normalizeAiScope(cls.aiPaths, stats.segs);
      const paths = aiPaths !== null ? aiPaths : rulePaths;
      const scopeFrom = aiPaths !== null ? 'ai' : 'rule';
      const scope = !paths ? '' : (paths.length ? paths.join(' ') : '整站');
      // 未通过时说明具体原因：模型判为娱乐站时此前返回空的 why，
      // 界面仅显示「未通过」，无法判断具体条件。
      // 把握门槛为 0.6：0.8 会排除功能明确但模型把握略低（如 72%）的站点，
      // 而工具站免判另有用户确认环节。
      const why = !cls.ok ? (cls.error || '模型没给结论')
        : cls.kind !== '工具站' ? ('模型判成' + cls.kind + (cls.reason ? '：' + cls.reason : ''))
          : cls.confidence < 0.6 ? ('把握只有 ' + Math.round(cls.confidence * 100) + '%')
            : cls.scopeOk === false ? ('范围不合适：' + (cls.scopeWhy || '模型认为范围不对'))
              : paths === null ? '记录里没有可用的路径段'
                : '';
      const ok = !why;
      // 名单已有该站（仅部分前缀免判）：仅当范围变宽时再次提名；
      // 范围未变宽时继续逐页判定，不提示用户。
      const merge = !!exist && ok && scopeWider(paths, existPaths);
      const rec = {
        at: Date.now(), ok, kind: cls.kind || '',
        confidence: cls.confidence || 0,
        reason: cls.reason || cls.error || '',
        scopeOk: cls.scopeOk !== false,
        scopeWhy: cls.scopeWhy || '',
        scopeFrom,
        why,
        paths: paths || [], scope,
        calls: stats.calls, blocks: stats.blocks,
        declined: Number(old.declined) || 0,
        // 合并提示：记录旧范围，确认卡片显示「从 X 扩到 Y」
        ...(merge ? { merge: true, oldPaths: existPaths } : {}),
      };
      if (exist && ok && !merge) {
        // 已在名单且范围未变宽：不提名，仅记录供 24 小时冷却，避免重复复核
        const skip = { ...rec, ok: false, why: '现有免判范围已经够用' };
        writeBrowserSettings({ toolSiteProposals: { ...(bs0.toolSiteProposals || {}), [host]: skip } });
        console.log('  工具站复核 ' + host + '：范围没变宽（现有 '
          + (existPaths.join(' ') || '整站') + '）');
        return send(res, 200, { ok: false, why: skip.why });
      }
      // 仅通过的条目进入候选表（界面显示提示）；未通过同样记录，供 24 小时冷却
      const props = { ...(bs0.toolSiteProposals || {}), [host]: rec };
      writeBrowserSettings({ toolSiteProposals: props });
      console.log('  工具站复核 ' + host + '：' + (ok
        ? (merge ? '范围可扩大（' + (existPaths.join(' ') || '整站') + ' → '
          + (paths.length ? paths.join(' ') : '整站') + '）' : '')
        + '通过（' + cls.kind + ' ' + Math.round(cls.confidence * 100) + '% · ' + scope + '）'
        : '没通过（' + why + '）'));
      return send(res, 200, ok
        ? {
          ok: true, paths: paths || [], scope, kind: cls.kind,
          confidence: cls.confidence, reason: cls.reason,
          merge, oldPaths: merge ? existPaths : []
        }
        : { ok: false, why: rec.why });
    }

    // 候选的确认与拒绝（由「规则配置 › 站点名单」发起）
    //   accept=true  → 写入工具站名单（by='user'），此后永久免判
    //   accept=false → declined 加一，记录时刻（界面 24 小时内不再提示）
    // 拒绝两次不删除记录：次数保留，扩展与接口据此判断不再提名。
    if (req.method === 'POST' && p === '/api/tool-site-decide') {
      const body = await readBody(req);
      const host = normHost((body && body.host) || '');
      const accept = !!(body && body.accept);
      if (!host) return send(res, 400, { ok: false, error: '没有域名' });
      const bs = readBrowserSettings().settings;
      const props = { ...(bs.toolSiteProposals || {}) };
      const p0 = props[host];
      if (!p0 || !p0.ok) return send(res, 200, { ok: false, error: '这个候选已经不在了' });
      if (accept) {
        const sites = { ...(bs.toolSites || {}) };
        const prev = (bs.toolSites || {})[host] || {};
        sites[host] = {
          paths: Array.isArray(p0.paths) ? p0.paths : [],
          by: 'user',
          // 合并时沿用旧条目理由；新加入的按复核理由写入
          reason: String(p0.merge
            ? (prev.reason || p0.reason || '用户确认扩大免判范围')
            : (p0.reason || 'AI 复核确认')).slice(0, 60),
          at: Date.now(),
        };
        delete props[host];
        writeBrowserSettings({ toolSites: sites, toolSiteProposals: props });
        console.log((p0.merge ? '  工具站范围已合并：' : '  工具站已加入：') + host
          + '（' + (sites[host].paths.join(' ') || '整站') + '）');
      } else {
        const n = (Number(p0.declined) || 0) + 1;
        props[host] = { ...p0, declined: n, declinedAt: Date.now() };
        writeBrowserSettings({ toolSiteProposals: props });
        console.log('  工具站候选暂不加入：' + host + '（第 ' + n + ' 次）');
      }
      return send(res, 200, { ok: true });
    }

    // 候选作废：扩展发现该站出现拦截、累积数据清零时删除候选。
    // 仅删除候选，不修改工具站名单：名单中的条目经用户确认，移出需用户操作。
    if (req.method === 'POST' && p === '/api/tool-site-drop') {
      const body = await readBody(req);
      const host = normHost((body && body.host) || '');
      if (!host) return send(res, 400, { ok: false, error: '没有域名' });
      const props = { ...(readBrowserSettings().settings.toolSiteProposals || {}) };
      if (!props[host]) return send(res, 200, { ok: true, removed: 0 });
      delete props[host];
      writeBrowserSettings({ toolSiteProposals: props });
      console.log('  工具站候选作废（该站出现拦截，累积数据已清零）：' + host);
      return send(res, 200, { ok: true, removed: 1 });
    }

    // ── 网页名单准入 ────────────────────────────────────
    // op: check / add / remove / restore；白名单 5 分钟冷静期，黑名单删除 24 小时冷静期。
    if (req.method === 'POST' && p === '/api/web-list') {
      const body = await readBody(req);
      const r = await webListOp(body || {});
      return send(res, r.status, r.out);
    }

    // 桌面进程名单准入，与网页名单共用 5 分钟 / 24 小时冷静期。
    if (req.method === 'POST' && p === '/api/desktop-list') {
      const body = await readBody(req);
      const r = await desktopListOp(body || {});
      return send(res, r.status, r.out);
    }

    // 站点性质：只读查询（不调用模型）与实时判定（缓存未命中时才调用）。
    // 路径与设置页检查弹窗的文案对应，文案保持不变。
    if (req.method === 'GET' && p === '/api/v1/sitekind/readonly') {
      const host = normHost(url.searchParams.get('domain') || url.searchParams.get('host') || '');
      if (!host) return send(res, 400, { ok: false, error: '没有域名' });
      return send(res, 200, { ok: true, ...siteKindLookup(host) });
    }
    if (req.method === 'POST' && p === '/api/v1/sitekind/classify') {
      const body = await readBody(req);
      const host = normHost((body && (body.domain || body.host)) || '');
      if (!host) return send(res, 400, { ok: false, error: '没有域名' });
      const look = await withWebListLock(() => classifySiteKind(host));
      if (look.error) return send(res, 200, { ok: false, error: look.error });
      return send(res, 200, { ok: true, ...look });
    }

    if (req.method === 'POST' && p === '/api/browser-settings') {
      const body = await readBody(req);
      // 首装（数据根即身份）：rev=0 表示这份数据根从未接收过浏览器设置。
      // 扩展此时推上来的整包都是旧机器的数据（名单、站点表、页面结论、模型配置），
      // 不能落地，否则新装用户会看到旧数据。整包先备份，供人工恢复；只备份一次。
      // 老用户的迁移方式：升级前退出 Foxus，把旧数据根的 shared/ 与 observers/
      // 拷进新数据根，rev>0 即按正常合并处理（见 CLAUDE.md）。
      if (body && readBrowserSettings().rev === 0) {
        try {
          const seedFile = dataPath('shared/browser-settings.seed-backup.json');
          if (!fs.existsSync(seedFile)) {
            fs.writeFileSync(seedFile, JSON.stringify({ at: Date.now(), settings: body }, null, 2));
            console.log('  [首装] 扩展首次对接：旧设置已整包备份，未导入（' + seedFile + '）');
          }
        } catch (e) {
          console.error('  [首装] 备份扩展设置失败：' + e.message);
        }
        for (const k of Object.keys(body)) delete body[k];
        // 数据根标识：扩展收到后与本地存的值比对；第一次必然不同，
        // 于是丢掉本地旧副本、改以服务端（默认值）为准。
        body.brEpoch = Date.now();
      }
      // 数据根标识（首装后为当前数据根的建立时刻）。所有带 at 的扩展数据
      // 早于它的都属于旧副本：后续推送里一律丢弃，防止旧名单、旧站点表回流。
      const brEpochNow = readBrowserSettings().epoch || 0;
      // 总开关关闭时，下发给扩展的 focusOn 为强制 false（见 browserSettingsOut）。
      // 扩展会原样推回，此处必须丢弃，否则引擎重新开启后
      // 用户的「网页拦截」配置被永久改为关闭。
      if (body && !getControls().observeOn) delete body.focusOn;
      // judgeOn / maskOn 同理：它们是只读副本（由 browserSettingsOut 注入），
      // 扩展对账时整包推回，必须丢弃，否则总开关的当前值会写入浏览器设置文件。
      if (body) delete body.judgeOn;
      if (body) delete body.maskOn;
      // 名单时间元数据由服务端写入：扩展对账时整包推回，
      // 此处必须丢弃，否则旧副本会覆盖刚计算的冷静期时间。
      if (body) { delete body.whitelistMeta; delete body.blacklistMeta; }
      // 名单仅由 /api/web-list 写入：扩展只读名单，
      // 对账时整包推回的 whitelist / blacklist 一律丢弃。
      // pageVerdicts（页面申诉结论）同理：由服务端裁决后写入，扩展副本仅用于当场生效；
      // 允许推回会使刚被名单变动作废的结论重新生效。
      // 唯一例外是首次对接（服务端 rev=0）：以扩展数据为初始值，
      // 否则全新安装会清空用户已有名单。
      // 名单修改入口仅一处：主界面 › 规则配置 › 黑白名单（遮罩使用同一接口）。
      if (body && (body.whitelist !== undefined || body.blacklist !== undefined
        || body.pageVerdicts !== undefined)) {
        const curB = readBrowserSettings();
        if (Number(curB.rev) > 0) {
          const sameList = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
          const differs = (body.whitelist !== undefined
            && !sameList(body.whitelist, curB.settings.whitelist))
            || (body.blacklist !== undefined
              && !sameList(body.blacklist, curB.settings.blacklist));
          if (differs) {
            console.log('  [名单] 忽略扩展推上来的黑白名单 —— 改为在 主界面 › 规则配置 › 黑白名单 修改');
          }
          delete body.whitelist;
          delete body.blacklist;
          delete body.pageVerdicts;
        }
      }
      // focusGoal 的编辑入口仅有「规则配置 › 专注目标」一处，
      // 扩展与控制台的输入框均为只读，因此丢弃推上来的值，不写入浏览器设置文件。
      // 不回写的原因：扩展在任意设置变动时推送整包 BR_FIELDS，
      // 而拉取新目标最多需等待一分钟，期间的推送会把主界面刚修改的目标改回旧值。
      if (body) delete body.focusGoal;
      // 同上：userContext 同样不接受扩展推上来的值（与 focusGoal 属于同一份设置）。
      if (body) delete body.userContext;
      // 工具站候选由服务端写入：扩展对账时原样推回，
      // 此处必须丢弃，否则旧副本会覆盖刚生成的候选。
      if (body) delete body.toolSiteProposals;
      // 旧布尔站点表已删除，旧版扩展仍可能推送该字段，直接丢弃。
      if (body) delete body.feedSites;
      // 站点类别表支持增量新增与删除：页面持有渲染时刻的副本，
      // 直接推送整表会覆盖期间 AI 新判的站点。新增通过 siteKindsPatch，
      // 删除通过 siteKindsDelete，由服务端在当前数据上合并。
      const deletedSiteKinds = new Set();
      let siteKindTomb = null;
      if (body && (body.siteKindsPatch || body.siteKindsDelete
        || body.toolSitesDelete)) {
        const curS = readBrowserSettings().settings || {};
        siteKindTomb = { ...(curS.siteKindsTomb || {}) };
        if (body.siteKindsPatch) {
          body.siteKinds = { ...(curS.siteKinds || {}), ...body.siteKindsPatch };
        }
        if (body.siteKindsDelete) {
          const m = { ...(body.siteKinds || curS.siteKinds || {}) };
          for (const h of body.siteKindsDelete) {
            const n = normHost(h);
            for (const k of Object.keys(m)) {
              if (k === h || (n && normHost(k) === n)) { delete m[k]; deletedSiteKinds.add(k); }
            }
            deletedSiteKinds.add(String(h));
            // 墓碑：扩展会推回完整副本，缺少该标记时已删除项会重新出现。
            siteKindTomb[n || String(h)] = Date.now();
          }
          body.siteKinds = m;
        }
        // 工具站条目可从缓存页删除：该条目仅为授权，删除后恢复逐页判定。
        // 删除按归一后的域名匹配，历史 www. 写法同样可以删除。
        if (body.toolSitesDelete) {
          const m = { ...((body.toolSites) || curS.toolSites || {}) };
          for (const h of body.toolSitesDelete) {
            const n = normHost(h);
            for (const k of Object.keys(m)) {
              if (k === h || (n && normHost(k) === n)) delete m[k];
            }
          }
          body.toolSites = m;
        }
        delete body.siteKindsPatch;
        delete body.siteKindsDelete;
        delete body.toolSitesDelete;
      }
      // 站点类别表按每条 at 合并：服务端同样会判定站点性质并写入该表
      //（白名单准入），而扩展推送的是自身完整副本。直接覆盖会冲掉刚判出的条目；
      // 逐条取 at 较新的版本，两边数据均保留。
      if (body && body.siteKinds && typeof body.siteKinds === 'object' && !Array.isArray(body.siteKinds)) {
        const curK = readBrowserSettings().settings.siteKinds || {};
        if (!siteKindTomb) siteKindTomb = { ...(readBrowserSettings().settings.siteKindsTomb || {}) };
        const merged = { ...curK };
        for (const [h, v] of Object.entries(body.siteKinds)) {
          // 首次对接之前的条目属于旧副本：不再落地（新判的条目 at 晚于该时刻）。
          if (brEpochNow && (Number(v && v.at) || 0) < brEpochNow) continue;
          // 本次请求要删除的键不得从旧表补回：删除分支已计算一份结果，
          // 此处再次合并会使刚删除的条目重新出现。
          if (deletedSiteKinds.has(h) || deletedSiteKinds.has(normHost(h))) continue;
          // 墓碑：扩展完整副本仍包含该域名，其 at 早于删除时刻，此处拒绝写入。
          // 服务端重新判定（at 更新）或用户重新添加时，以新数据为准。
          const nk = normHost(h) || h;
          const tombAt = siteKindTomb[nk] || 0;
          if (tombAt && (Number(v && v.at) || 0) <= tombAt) continue;
          if (tombAt) delete siteKindTomb[nk];
          const old = merged[h];
          if (!old || (Number(v && v.at) || 0) >= (Number(old && old.at) || 0)) merged[h] = v;
        }
        // 以上为「以旧表为基础、逐条覆盖」，旧表中被删除的键不会因不在新表中而消失，
        // 必须从合并结果中显式移除。
        for (const h of deletedSiteKinds) {
          delete merged[h];
          const n = normHost(h);
          if (n) for (const k of Object.keys(merged)) if (normHost(k) === n) delete merged[k];
        }
        // 墓碑保留 30 天，避免无限增长。
        const cut = Date.now() - 30 * 86400000;
        for (const [k, t] of Object.entries(siteKindTomb)) if (!(Number(t) > cut)) delete siteKindTomb[k];
        body.siteKinds = merged;
        body.siteKindsTomb = siteKindTomb;
      }
      // 工具站名单的键统一归一：与扩展查询口径一致
      //（转小写、去除协议、路径、端口与 www.）。扩展读取时还会按原键再次查询，
      // 历史 www. 写法不会因归一失效。
      if (body && body.toolSites && typeof body.toolSites === 'object' && !Array.isArray(body.toolSites)) {
        const m = {};
        for (const [k, v] of Object.entries(body.toolSites)) {
          const h = normHost(k);
          if (!h) continue;
          if (brEpochNow && (Number(v && v.at) || 0) < brEpochNow) continue;
          m[h] = v;
        }
        body.toolSites = m;
      }
      // 页面结论缓存 / 申诉结论：同样丢弃首次对接之前的旧条目。
      if (brEpochNow && body) {
        for (const key of ['pageVerdictCache', 'pageVerdicts']) {
          const src = body[key];
          if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
          const kept = {};
          for (const [k, v] of Object.entries(src)) {
            if ((Number(v && v.at) || 0) >= brEpochNow) kept[k] = v;
          }
          body[key] = kept;
        }
      }
      // 缓存有效期由系统固定，扩展推上来的旧值一律覆盖。
      if (body) { body.verdictTtlDays = 1; body.siteTtlDays = 90; }
      const out = writeBrowserSettings(body || {});
      // 诊断：记录扩展本次推送的内容（供页面同步状态条显示）。
      // 仅记录键名与条数，不记录值：其中包含 API 密钥，不应写入日志。
      // 该记录落盘：仅存内存时服务重启后会显示从未推送，
      // 而该数据用于判断重启前的推送是否成功。
      setBrowserLastPush({
        at: Date.now(), rev: out.rev,
        n: Object.keys(body || {}).length,
        keys: Object.keys(body || {}).slice(0, 14)
      });
      // 同时返回该数据：页面保存经过此 POST，直接使用返回值重绘状态条
      return send(res, 200, { ...browserSettingsOut({ lastPush: readLastPush() }) });
    }


    // ── 提示词面板 ──────────────────────────────
    // 只读：集中展示九份提示词，修改需变更各自源文件（见 shared/prompts.mjs）。
    if (req.method === 'GET' && (p === '/prompts' || p === '/prompts/')) {
      return send(res, 200, buildPromptsPage(), 'text/html; charset=utf-8');
    }

    // 判定详情：单次判定的完整依据与全项目账本的落档自检
    if (req.method === 'GET' && (p === '/judgement' || p === '/judgement/')) {
      return send(res, 200, buildJudgementPage(), 'text/html; charset=utf-8');
    }

    // 变量总表（/limits）：只读，集中展示全项目可调数值
    if (req.method === 'GET' && (p === '/limits' || p === '/limits/')) {
      return send(res, 200, buildLimitsPage(), 'text/html; charset=utf-8');
    }

    // 限额提醒窗口页：仅由外壳置顶窗口打开，界面不提供入口
    if (req.method === 'GET' && (p === '/limit-alert' || p === '/limit-alert/')) {
      return send(res, 200, buildLimitAlertPage(), 'text/html; charset=utf-8');
    }

    // 台账自检：每本账本各自最后写入的时刻。明细证据保留天数由设置决定
    //（retentionDays），由此处逐本传入，不在 ledgers.mjs 中复制常量。
    if (req.method === 'GET' && p === '/api/ledgers') {
      // 同时返回 appAliveAt：判定详情页需显示外壳是否在运行。
      // 该状态比台账自检更关键：外壳停止后桌面端判定完全失效，界面上无法察觉。
      // 还需返回「今天总调用次数与各档次数」：自检判断是否应写依赖该数据
      //（见 ledgers.mjs 的 witness），仅传总数会导致判定偏差。
      const today = dayKeyOf(Date.now());
      const u = readUsage();
      const todayCalls = ((u.days || []).find(x => x.day === today) || {}).calls || 0;
      const todayKinds = usageKindsToday();
      const keep = retentionDays(readSettings().retentionDays);
      return send(res, 200, {
        items: ledgerStatus({
          decisions: keep, samples: keep, 'mask-render': keep,
          'ai-calls': keep, errors: keep,
          appeals: keep, 'ai-labels': keep, 'evidence-blocks': keep, merges: keep,
        }, { calls: todayCalls, kinds: todayKinds }),
        appAliveAt, todayCalls,
      });
    }

    // 外壳心跳（见 app/main.mjs 的说明）。
    // 仅存内存：服务重启后归零，表示当前没有外壳在运行。
    if (req.method === 'POST' && p === '/api/app-alive') {
      appAliveAt = Date.now();
      return send(res, 200, { ok: true });
    }

    // ── 遮罩渲染耗时 ──────────────────────────────
    // 该数据仅外壳可知：「窗口显示」与「页面绘制完成」均发生在 Electron 侧
    //（见 app/main.mjs 的 maskShownAt）。外壳计算后 POST 上报，服务仅负责落盘，
    // 判定详情页以单独一列展示。
    // 该耗时是「判定 → 用户可见」链路的最末环节，前三个环节（等待门槛、抓屏、模型）
    // 已有独立统计。
    if (req.method === 'POST' && p === '/api/mask-render') {
      const body = await readBody(req, 64 * 1024);
      const row = recordRender(body.ts, body.ms);
      return send(res, 200, { ok: !!row });
    }
    if (req.method === 'GET' && p === '/api/mask-render') {
      const day = url.searchParams.get('day') || dayKeyOf(Date.now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要是 YYYY-MM-DD' });
      return send(res, 200, { items: readRenderOfDay(day), keepDays: detailKeepDays() });
    }

    // ── 限额管理 ────────────────────────────────
    // 集中展示三类限额：设置中可修改的、位于浏览器设置中的、以及代码中固定的
    //（后者只读，见 limits.mjs 的 FIXED_LIMITS 说明）。
    // 变量总表：集中展示可调数值的位置、当前值与默认值。
    // 只读：不写盘、不修改设置。
    if (req.method === 'GET' && p === '/api/vars') {
      try { return send(res, 200, varsSnapshot()); }
      catch (e) { return send(res, 500, { error: String((e && e.message) || e) }); }
    }

    if (req.method === 'GET' && p === '/api/limits') {
      const s = readSettings();
      const bs = readBrowserSettings().settings;
      const items = LIMIT_REG.filter(L => !L.readonly).map(L => ({
        ...L,
        now: BROWSER_KEYS.has(L.id) ? bs[L.id] : s[L.id],
      }));
      // 当天浏览器限额用量，供用量页显示「已用 / 上限」。
      // page 档由扩展汇总上报，仍包含站点性质（历史口径）；
      // siteKind 档由扩展按档上报、服务端合并统计。
      // 工具站复核由服务端单独记账（tool-site），数据准确。
      return send(res, 200, {
        items,
        // 限额配置页每张卡片显示「今日已用」，因此一次返回全部档位。
        // appeal 为文字申诉与图片申诉两档之和（与 appealCap 口径一致）。
        usageToday: limitUsageToday()
      });
    }

    // ── 限额提醒 ────────────────────────────────────
    // 供外壳提醒窗口使用：仅返回已达到 80% 或耗尽的项，不返回可编辑值。
    // 判定口径与页面一致（cap ≥ 1，达到 80% 记 80，达到 100% 记 100，同时满足时仅报 100）。
    if (req.method === 'GET' && p === '/api/limit-alerts') {
      const s = readSettings();
      const bs = readBrowserSettings().settings;
      const ut = limitUsageToday();
      const items = LIMIT_REG
        .filter(L => LIMIT_USAGE_KEY[L.id])
        .map(L => {
          const cap = Math.max(1, Number(BROWSER_KEYS.has(L.id) ? bs[L.id] : s[L.id]) || 0);
          const used = Number(ut[LIMIT_USAGE_KEY[L.id]]) || 0;
          return {
            id: L.id, name: L.name, group: L.group || '', impact: L.impact || '',
            used, cap, level: used >= cap ? 100 : (used / cap >= 0.8 ? 80 : 0)
          };
        })
        .sort((a, b) => {
          const d = LIMIT_GROUPS.indexOf(a.group) - LIMIT_GROUPS.indexOf(b.group);
          return d || LIMIT_ALERT_ORDER.indexOf(a.id) - LIMIT_ALERT_ORDER.indexOf(b.id);
        });
      return send(res, 200, { items });
    }

    if (req.method === 'POST' && p === '/api/limits') {
      const body = await readBody(req);
      const values = body && body.values;
      if (!values || typeof values !== 'object') return send(res, 400, { error: '没带要改的值' });
      const desk = {}, br = {}, changed = [], rejected = [];
      for (const L of LIMIT_REG) {
        if (L.readonly) continue;        // 只读项（mainTextMax）没有编辑入口，POST 不接受
        if (!(L.id in values)) continue;
        const v = Number(values[L.id]);
        // 范围校验在服务端执行：界面的 min/max 仅为提示，直接 POST 可绕过。
        // 越界值（如 dailyCap = 0）会导致判定完全停止，且无显式报错。
        if (!Number.isFinite(v) || v < L.min || v > L.max) { rejected.push(L.name); continue; }
        if (BROWSER_KEYS.has(L.id)) br[L.id] = v; else desk[L.id] = v;
        changed.push(L.id);
      }
      if (rejected.length) {
        return send(res, 400, { error: '这些值超出允许范围，一个都没改：' + rejected.join('、') });
      }
      // 分两路写入：readSettings() 每次现读磁盘，桌面侧修改在下次判定时生效；
      // 浏览器设置依靠 rev 对账，扩展最多一分钟后拉取。
      if (Object.keys(desk).length) writeSettings(desk);
      if (Object.keys(br).length) writeBrowserSettings(br);
      console.log('  [限额] 改了 ' + changed.length + ' 项：' + changed.join('、'));
      return send(res, 200, { ok: true, changed });
    }

    if (req.method === 'GET' && p === '/api/prompts') {
      // 每次现读，修改源码后刷新页面即为最新；唯一例外为
      // Node 侧五份提示词的默认原文是进程启动时导入的常量。
      // 因此同时返回「服务启动后修改过的源文件」，面板据此提示需要重启。
      // 缺少该提示时，页面显示的是启动时刻的快照，会被误认为当前源码。
      return send(res, 200, {
        items: listPrompts(promptsCatalog()),
        startedAt: STARTED_AT,
        stale: changedSince(STARTED_AT),
      });
    }

    if (req.method === 'GET' && p === '/api/usage') {
      try { pruneExpiredPricingExceptions(); } catch { /* 清理失败不影响读取 */ }
      return sendJson(req, res, 200, readUsage());
    }

    // ── 外部端（浏览器扩展）上报 AI 账 ──
    //  单次请求完成两步：合并上报数据，并返回合并后的全量数据（扩展作为历史拉取）。
    //  扩展重装或更换目录后调用一次该接口即可恢复历史数据。
    //  合并为单调操作（逐字段取最大值），重复上报不会重复计数，与放行配额机制一致。
    if (req.method === 'POST' && p === '/api/usage') {
      const body = await readBody(req);
      const kind = String(body.kind || '').trim();
      if (!/^[a-z][a-z0-9_-]{0,15}$/.test(kind)) return send(res, 400, { error: 'kind 不合法' });
      const days = mergeUsage(kind, body.days || {});
      return sendJson(req, res, 200, { kind, days });
    }

    // ── 浏览器扩展上报的网页访问段 ──
    // 仅采集：时间、身份、切段与结论快照，不写入类别。
    if (req.method === 'POST' && p === '/api/web-visit') {
      const body = await readBody(req);
      const list = Array.isArray(body) ? body : [body];
      const ok = [], bad = [];
      for (const raw of list) {
        const { visit, error } = normalizeVisit(raw);
        if (error) { bad.push({ error }); continue; }
        ok.push(enrichVisit(visit));
      }
      const r = ok.length ? appendVisits(DATA_DIR, ok) : { written: 0, skipped: 0 };
      return send(res, bad.length && !ok.length ? 400 : 200,
        { ok: true, accepted: r.written, duplicated: r.skipped, rejected: bad.length });
    }
    if (req.method === 'GET' && p === '/api/web-visits') {
      const day = url.searchParams.get('day');
      return send(res, 200, { visits: readVisits(DATA_DIR, day) });
    }

    // ── 放行配额（四个出口的共享状态）──
    // 浏览器扩展与桌面端读取同一份数据：任一端使用一次，另一端相应减少。
    // 目标参数仅限定临时放行的作用范围（网页传域名、桌面传窗口标识），配额本身为全局。
    if (req.method === 'GET' && p === '/api/pass') {
      // 同时下发两个总开关：外壳与扩展据此决定是否判定、是否遮罩
      return send(res, 200, { ...readPass(url.searchParams.get('target') || ''), ...getControls() });
    }
    // 两个总开关的独立入口，供页面右上角状态条使用
    if (req.method === 'GET' && p === '/api/controls') {
      return send(res, 200, getControls());
    }
    // 界面偏好：数据根身份 + 权威副本（2026-12-12）。
    // 页面首帧由 HTML 内联完成校正；该接口供镜像写入与排障读取。
    if (req.method === 'GET' && p === '/api/ui-state') {
      return send(res, 200, uiBootState());
    }
    if (req.method === 'POST' && p === '/api/ui-state') {
      const body = await readBody(req);
      if (String(body.rootId || '') !== dataRootId()) {
        return send(res, 409, { error: '数据根已更换', rootId: dataRootId() });
      }
      try {
        const r = writeUiState(body.patch || {});
        return send(res, 200, { ok: true, updatedAt: r.updatedAt });
      } catch (e) {
        return send(res, 500, { error: String((e && e.message) || e) });
      }
    }
    // 前台窗口变化的长轮询：「本次放行」需在离开该窗口时作废，
    // 浏览器无法获取其他应用是否在前台，只能查询采集器。
    // 挂起至前台变化（app、hwnd 或标题任一变化）或超时；客户端获取结果后立即重新挂起。
    if (req.method === 'GET' && p === '/api/foreground-watch') {
      const timeout = Math.min(30000, Math.max(1000, Number(url.searchParams.get('timeout')) || 25000));
      const pick = f => f ? {
        app: String(f.app || ''), title: String(f.title || '').slice(0, 120),
        hwnd: Number(f.hwnd) || 0, at: Date.now()
      } : null;
      const keyOf = f => f ? String(f.hwnd || '') + '|' + String(f.app || '') + '|' + String(f.title || '') : '';
      const first = foregroundNow();
      const k0 = keyOf(first);
      const t0 = Date.now();
      let done = false;
      const finish = (out) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        send(res, 200, out);
      };
      const timer = setInterval(() => {
        const f = foregroundNow();
        if (keyOf(f) !== k0) return finish({ changed: true, fg: pick(f), ms: Date.now() - t0 });
        if (Date.now() - t0 >= timeout) return finish({ changed: false, fg: pick(f), ms: Date.now() - t0 });
      }, 500);
      req.on('close', () => { done = true; clearInterval(timer); });
      return;
    }
    if (req.method === 'POST' && p === '/api/pass') {
      const body = await readBody(req);
      // 时长不由调用方传入，由共用规则中的出口定义（5/15/30 分钟）。
      // 允许客户端指定时，可自行设置为 999 分钟，限额失效。
      const r = usePass(String(body.kind || ''), String(body.target || ''));
      return send(res, r.error ? 409 : 200, r);
    }
    if (req.method === 'POST' && p === '/api/pass/merge') {
      const body = await readBody(req);
      // 携带 target：同时返回该目标的临时放行状态，扩展仅需一次往返。
      // 携带 resetAt：客户端最后一次看到的「重置」时刻；早于服务端重置时，
      // 其本地 used 为重置前的残留数据，不得合并（见 pass-state.mjs 的 mergePass）。
      return send(res, 200, mergePass(body.used || {}, String(body.target || ''),
        Date.now(), Number(body.resetAt) || 0));
    }
    // 控制台 › 遮罩层与放行：读取全量状态，或将当天放行配额填满。
    // 仅供开发者排查，用户侧放行规则不变（仍为四种出口、每天各一次）。
    if (req.method === 'GET' && p === '/api/pass/state') {
      return send(res, 200, { ...readPassState(), kinds: passKinds() });
    }
    if (req.method === 'POST' && p === '/api/pass/reset') {
      const r = resetPass();
      return send(res, r.ok ? 200 : 500, { ...r, kinds: passKinds() });
    }

    // ── 判断结果 ──
    // 攒批调度在后台执行，此处仅负责向页面返回结果。
    // ── 周视图 ────────────────────────────────────
    // 历史 6 天读取日快照（weekBlocks），当天数据现算。
    // 响应结构与 /api/week 一致：{ end, days: [{ day, blocks, summary }] }。
    if (req.method === 'GET' && p === '/api/week-view') {
      const end = url.searchParams.get('end') || dayKeyOf(Date.now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return send(res, 400, { error: 'end 要 YYYY-MM-DD' });
      const n = Math.max(1, Math.min(14, Number(url.searchParams.get('days')) || 7));
      const s0 = readSettings();
      const seg0 = { keepS: s0.keepS, glanceS: s0.glanceS };
      const endTs = Date.parse(end + 'T00:00:00');
      const today = dayKeyOf(Date.now());
      const wkey = end + '|' + n + '|' + seg0.keepS + '|' + seg0.glanceS;
      if (weekViewCache.key === wkey && Date.now() - weekViewCache.at < 30000) {
        return sendJson(req, res, 200, weekViewCache.out);
      }
      const days = [];
      for (let i = n - 1; i >= 0; i--) {
        const day = dayKeyOf(endTs - i * 86400000);
        let v;
        if (day === today) {
          // 当天数据现算，缓存 5 秒：页面每 10 秒请求一次，
          // 5 秒内的重复请求（刷新页面、日视图与周视图同时请求）不再重复计算。
          // 仅服务周视图，/api/view?day=今天 不使用该缓存。
          const tk = today + '|' + seg0.keepS + '|' + seg0.glanceS;
          if (todayWeekCache.key === tk && Date.now() - todayWeekCache.at < 5000) {
            v = todayWeekCache.out;
          } else {
            v = await composeView(day, seg0);
            todayWeekCache = { key: tk, at: Date.now(), out: v };
          }
        } else {
          // 历史日优先读取永久快照中的周视图字段；缺少快照时回退现算。
          const snap = readDaySnapshot(day);
          if (snap) {
            v = {
              weekBlocks: snap.weekBlocks || [], acts: snap.acts || [],
              weekSummary: snap.weekSummary || null
            };
          } else {
            v = await getView(day, seg0);
          }
        }
        days.push({ day, blocks: v.weekBlocks || [], acts: v.acts || [], summary: v.weekSummary || null });
        // 每个日期之间让出事件循环：快照解析为同步操作，连续读取 6 份会阻塞请求。
        await new Promise(res2 => setImmediate(res2));
      }
      weekViewCache = { key: wkey, at: Date.now(), out: { end, days } };
      return send(res, 200, weekViewCache.out);
    }

    // ── 显示层快照 ────────────────────────────────────
    // 设计见 dev/2026-11-28-显示层快照设计.md。仅服务页面渲染：判定层不读取，
    // 不作为数据备份。快照缺失或签名过期时现场生成并落盘。
    // force=1 强制重建（用于修复问题）；已锁定（封存、归档）的快照不受影响。
    if (req.method === 'GET' && p === '/api/view') {
      const day = url.searchParams.get('day') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要 YYYY-MM-DD' });
      const k = Number(url.searchParams.get('keepS'));
      const g = Number(url.searchParams.get('glanceS'));
      const seg = (Number.isFinite(k) && Number.isFinite(g)) ? { keepS: k, glanceS: g } : null;
      const force = url.searchParams.get('force') === '1';
      try {
        // 历史日优先读取永久快照；force=1 时仍现算（快照生成器据此重建）。
        if (!force && day !== dayKeyOf(Date.now())) {
          const snap = readDaySnapshot(day);
          if (snap) return sendJson(req, res, 200, viewFromSnapshot(day, snap));
        }
        const v = await getView(day, seg, force);
        return sendJson(req, res, 200, v);
      } catch (e) {
        // 快照异常时一律回退现算（composeView 即现算），避免页面空白
        try {
          const v = await composeView(day, seg);
          return sendJson(req, res, 200, { ...v, fallback: true });
        } catch (e2) {
          return send(res, 500, { error: String((e2 && e2.message) || e2) });
        }
      }
    }

    if (req.method === 'GET' && p === '/api/labels') {
      const day = url.searchParams.get('day');
      // 门槛参数仍然传递，但不再据此作废标签（sameSeg 恒为真）；
      // 参数仅为接口兼容与记录保留，标签与块的对应关系由下方终点校验保证。
      const k = Number(url.searchParams.get('keepS'));
      const g = Number(url.searchParams.get('glanceS'));
      const seg = (Number.isFinite(k) && Number.isFinite(g)) ? { keepS: k, glanceS: g } : null;
      // 历史日轻量标签优先读取永久快照；force=1 时现算（快照生成器据此获取当前标签）。
      const lite = url.searchParams.get('lite') === '1';
      const force = url.searchParams.get('force') === '1';
      if (lite && !force && day && day !== dayKeyOf(Date.now())) {
        const snap = readDaySnapshot(day);
        if (snap) {
          return sendJson(req, res, 200, {
            day, seg,
            judgeOn: readSettings().observeOn !== false,
            sealed: isSealed(day), archived: isArchived(day),
            labels: snap.labels, merges: snap.merges,
          });
        }
      }
      // 日视图与七天视图共用 dayView：块、标签、终点校验与合并组
      // 仅在该处读取一次，两个视图不再各自读取。
      const v = await dayView(day, { seg, live: true });
      let blocks = v.blocks;
      let labels = v.labels;
      // 轻量模式：历史日已有显示层快照，仅需标签与合并组渲染块详情；
      // 不再加工 blocks，也不再计算 summary（由快照提供）。
      if (url.searchParams.get('lite') === '1') {
        return sendJson(req, res, 200, {
          day, seg,
          judgeOn: readSettings().observeOn !== false,
          sealed: isSealed(day), archived: isArchived(day),
          labels, merges: v.merges,
          liveEpisodes: await liveEpisodesOf(day, v.blocks, labels),
        });
      }
      // 主导集合与占比由服务端计算一次（唯一实现 ruleNameOf），
      // 页面与活动生成只读取结果，避免多处实现产生不一致。
      // 未判块的情节：明细按真实 kind 列行使用，与卡片折算共用
      // episodesOf 的同一份结果（30 秒缓存）。
      let epsAll = [];
      if (Array.isArray(blocks) && blocks.some(b => !labels[String(b.startTs)])) {
        try { epsAll = await episodesOf(day); } catch { epsAll = []; }
      }
      if (Array.isArray(blocks) && blocks.length) {
        blocks = blocks.map(b => {
          const l = labels[String(b.startTs)];
          // 「是否需要重判」由服务端判断：页面、手动清算与跨日清算
          // 共用同一口径（无标签，或未覆盖秒数 ≥ max(30 秒, 3%×eff)）。
          const beff = Number(b.eff) || 0;
          const judgeFlags = {
            hasLabel: !!l,
            unkSec: l ? Math.round(uncoveredSec(l, beff)) : null,
            needsJudge: !l ? true : needsJudge(l, beff),
          };
          // 程序明细：无标签块详情显示「各程序占了多久」。
          // 已判定块使用标签中的成分明细；未定稿块已由在线层带上 items，不覆盖。
          const detail = (!l && !Array.isArray(b.items)) ? { items: itemsOfSegs(b.segs) } : {};
          // 未判块的情节：明细按真实 kind 与秒数列行。
          // 仅取起点落在块内的条目，字段与页面 catRowsFor 对齐。
          if (!l && epsAll.length) {
            const t0 = Number(b.startTs) || 0, t1 = Number(b.endTs) || 0;
            const eps = [];
            for (const e of epsAll) {
              const ts = Number(e.startTs);
              if (!(ts >= t0 && ts < t1)) continue;
              const sec = Number(e.epSec) || 0;
              if (!(sec > 0)) continue;
              eps.push({
                name: String(e.epName || e.title || ''), app: String(e.app || ''),
                title: String(e.title || ''), sec, kind: String(e.epKind || '')
              });
            }
            if (eps.length) detail.episodes = eps;
          }
          // 标签中的 parts 为占比（0~1），块自身的 tasks 为秒数，两种格式均需处理。
          let tasks, eff;
          if (l && Array.isArray(l.parts) && l.parts.length) {
            tasks = l.parts.map(p => ({ name: p.name, sec: Number(p.share) || 0 }));
            eff = 1;
          } else {
            tasks = (b.tasks || []).map(x => ({ name: x.name, sec: Number(x.sec) || 0 }));
            eff = Number(b.eff) || tasks.reduce((a, x) => a + x.sec, 0) || 1;
          }
          tasks.sort((x, y) => y.sec - x.sec);
          if (!tasks.length) return { ...b, ...judgeFlags, ...detail };
          const rn = ruleNameOf({ tasks, eff });
          return { ...b, ...judgeFlags, ...detail, dom: { share: rn.share, covers: rn.covers } };
        });
      }
      // 接口仅返回新字段名。
      // 两套汇总由服务端计算：页面切换「模型判定 / 实时推算」直接读取，
      // 页面无法计算未判块按情节折算的部分。
      let summary = null;
      try {
        const ds = readSettings();
        summary = await summariesOf(day, blocks, labels, seg || { keepS: ds.keepS, glanceS: ds.glanceS });
      } catch { summary = null; }
      // 显示层离开区间：块与空档由服务端提供，「块内离开 / 自窗口带子」
      // 同样由此下发，页面不使用本地 build 结果，显示层只保留一个数据源。
      let holes = null;
      try {
        const ds = readSettings();
        const b = builtOf(day, seg || { keepS: ds.keepS, glanceS: ds.glanceS });
        if (b && Array.isArray(b.holes)) {
          holes = b.holes.map(h => ({
            start: Math.round(h.start), end: Math.round(h.end), kind: String(h.kind || ''),
          }));
        }
      } catch { holes = null; }
      // 未判块的情节：程序面板圆环与「实时推算」使用同一类别口径。
      // 仅下发无标签块内的情节；已判块页面直接使用标签。
      const liveEpisodes = await liveEpisodesOf(day, blocks, labels);
      return sendJson(req, res, 200, {
        day, seg,
        // 「判定模式」总开关：关闭时当天全部为无标签块，
        // 页面据此将图例显示为「判定已关闭」而非「未分类」，两者归因不同。
        judgeOn: readSettings().observeOn !== false,
        // 封存状态：页面据此在日期旁显示「未锁定」或锁标记
        sealed: isSealed(day),
        // 归档状态：原始记录已压缩为 .jsonl.gz 的日期，页面在锁标记右侧显示「已归档」。
        archived: isArchived(day),
        labels,
        // V2 块级合并结果：页面据此把成员块合并为一个合并组。
        // 仅快照日使用（dayView 已按该口径返回）。
        merges: v.merges,
        blocks,
        // 离开区间（start / end / kind）：供当天页面的块内覆盖层与自窗口带子使用。
        holes,
        summary,
        liveEpisodes,
      });
    }

    // ── 按当前规则重算历史标签 ────────────────────
    // 继承规则（inheritOf）修改后，已判定的块仍保留旧规则的结果。
    // 该接口将「修改规则 → 重算历史」实现为界面按钮。
    // 不调用模型、不修改名字，仅按秒数重新汇总类别，但会写入 ai-labels.json：
    // dry=1 时仅计算不写入（供页面预览影响范围），写入前自动备份。
    // 同步执行（1,400 余个块，约 1 至 3 秒），无并发保护，不应同时触发。
    if (req.method === 'POST' && p === '/api/recalc-labels') {
      const body = await readBody(req).catch(() => ({}));
      try {
        const r = recalcAllLabels({ dry: !!(body && body.dry) });
        return send(res, 200, { ok: true, ...r });
      } catch (e) {
        return send(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    }

    // ── 窗口判定（桌面端遮罩的第三档判据）──
    // 仅查询缓存，不在此处调用 AI：单次调用需一秒以上，桌面端每 400 毫秒轮询无法等待，
    // 且 AI 故障会导致遮罩失效。未判定的窗口进入队列，后台判定，下一轮即可查询。
    if (req.method === 'POST' && p === '/api/window-lookup') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
      // 发给桌面端时不合并类别：类别由下方 coarse 单独下发，
      // 窗口结论中不再复制 cat / pending / catAt / catBy，避免同一事实存在两份副本。
      const verdicts = lookupWindows(items, { mergeCat: false });
      // 达到当日限额时不再入队。仅在 windowFlush 中拦截不足：
      // 桌面端每 400 毫秒上报一次，队列会被反复填满并清空，界面「待判」数值随之波动。
      // 入口处拦截才能根本解决。
      // 限额分为两条（类别判定与内容判定），分别拦截各自部分；
      // 原「标题判定」已整级取消。
      const coarse = coarseDump();
      const canCoarse = underCap('coarse');
      const canJudge = underCap('deepen');
      let queued = 0;
      if (canCoarse || canJudge) {
        for (const it of items) {
          if (!it || !it.app) continue;
          // 永不判定的窗口（浏览器、微信主窗口及其浮层）不入队：
          // 这些窗口查询缓存始终为空，不拦截时会反复入队并执行无效判定。
          if (neverJudge(it.app, it.cls)) continue;
          const k = windowKey(it.app, it.cls, it.title);
          // 两种情况均需入队：
          //   ① 细层尚无分数（d 有值才算有）：不能以「能查到数据」为判据，
          //      粗层判定完成后该窗口始终可查，将无法进入细层队列。
          //   ② 粗层缺失或已过期：类别为程序级、一个月一档，过期后桌面端不再持有；
          //      仅等待细层失效时，娱乐类将失去「直接拦截」的依据。
          //   「及时判定窗口（标题恒为「微信」的一族）」同样入队：
          //      原跳过该档是因为仅看标题无法得出结论；当前窗口层需抓屏看内容，
          //      视频号与公众号文章正属于需要判定的类型。
          //   两处判断必须一致：桌面端每 400 毫秒上报一次，
          //   仅在出队侧拦截会反复填满并清空队列，界面「待判」数值随之波动。
          const hit = verdicts[k];
          const needFine = !(hit && hit.d != null) && canJudge;
          const needCoarse = !coarse[coarseKey(it.app)] && canCoarse;
          if (!needFine && !needCoarse) continue;
          if (windowQueue.has(k)) continue;                  // 已在队列中，不重复入队
          // fgAt 为该段连续前台会话的开始时刻（由桌面端上报）。
          // 迟到结论行据此将结论记回原会话；旧客户端未携带时使用入队时刻。
          const nowQ = Date.now();
          windowQueue.set(k, {
            app: it.app, cls: it.cls, title: it.title,
            at: nowQ, fgAt: Number(it.fgAt) || nowQ
          });
          queued++;
        }
      }
      // 粗层结果同时返回桌面端（理由同 /api/window-table）：
      // 桌面端据此判断「程序为娱乐类 → 直接遮罩」，无需等待该窗口单独判定。
      // capped 表示两条限额均已达到上限。桌面端暂未读取，
      // 界面查看限额使用 /api/window-status 的 today。
      return send(res, 200, {
        verdicts, coarse, queued,
        pending: windowQueue.size, capped: !canCoarse && !canJudge
      });
    }

    // 判定流水：桌面端与浏览器扩展上报的每次判断（含调用 AI 与命中缓存）。
    // 两个来源通过 src 区分：桌面端上报窗口（src = rule/list/ai/cache/none），
    // 扩展上报网页（src = page，字段见下方 host 段）。
    if (req.method === 'POST' && p === '/api/decisions') {
      const body = await readBody(req);
      const list = Array.isArray(body.items) ? body.items : [body];
      let droppedPage = 0;                 // 本批中被丢弃的「未在查看该网页」行数
      const userDays = new Set();          // 申诉改判（basis=user）影响的日期，用于标记证据快照不可用
      for (const d of list) {
        if (!d || !d.app) continue;
        // 侧别：新写端仅发送 basisTrace，行内使用 evSide 表示侧别。
        const isPageRow = d.basisTrace
          ? d.basisTrace.btSide === 'page'
          : String(d.evSide || '') === 'page';
        const rowKey = isPageRow ? String(d.key || '') : '';
        const rowPending = !!(d.basisTrace && d.basisTrace.subject === 'queued');
        // 记录该页刚发起判定（占位行仅在前台发送，见 content.js）。
        if (isPageRow && rowPending && rowKey) {
          pagePendingRecent.set(rowKey, Number(d.writtenAt) || Date.now());
          const cut = Date.now() - PAGE_PENDING_TTL_MS;
          for (const [k, v] of pagePendingRecent) if (v < cut) pagePendingRecent.delete(k);
        }
        // 网页行先核对用户此刻是否正在查看该页（见 pageRowWorthLogging）。
        // 核对失败时有两种前台证据可保留该行：
        //   ① 同一页 2 分钟内发送过占位行（AI 判定发起时的凭据），保留并标记 detached；
        //   ② 行自带 fgSeen（内容脚本判定起手时的前台快照），保留且不写 detached，
        //      因为并非「已切走」。两种证据通过 fgSeen / detached 区分。
        // 两者均不存在时丢弃（后台标签页或被其他程序遮盖）。
        // writtenAt 恒为写入时刻，不改为占位行时刻；
        // 该行所属会话由 fgAt 定位。
        let detached = 0;
        if (isPageRow && !pageRowWorthLogging(d.app, d.title)) {
          if (!rowPending) {
            const pAt = pagePendingRecent.get(rowKey) || 0;
            if (pAt && Date.now() - pAt < PAGE_PENDING_TTL_MS) detached = 1;
          }
          if (!detached && !d.fgSeen) {
            // 临时诊断：确认「规则 / 缓存结论被前台核对误伤」的实际规模。
            // 确认后删除该日志，当前每丢弃一行记录一条。
            console.log('  [流水·临时] 丢掉网页判定 ' + JSON.stringify({
              title: String(d.title || '').slice(0, 30),
              key: String(d.key || '').slice(0, 80),
              subject: (d.basisTrace && d.basisTrace.subject) || '',
              pendingAt: Number(pagePendingRecent.get(rowKey) || 0) || 0,
              fg: pageRowLastFg,
            }));
            droppedPage++;
            continue;
          }
        }
        const writtenAt = Number(d.writtenAt) || Date.now();
        const rec = buildDecisionRec(d, writtenAt, detached);
        decisions.unshift(rec);
        appendDecision(rec);              // 同时落盘，重启后可查询
        // 申诉改判会改变已有块的结论，该日证据快照需要重建。
        // 普通判定行不在此标记：当天块判定完成时统一标记一次。
        if (rec.basis === 'user') userDays.add(dayKey(Number(rec.fgAt) || writtenAt));
        // 桌面端已遮罩时，通知抽样模块为该键启动 3 分钟冷静计时。
        // 遮罩卡片倒计时与期满后清除结论均依赖该计时（见 sampling.mjs 的 markMasked）。
        // 缺少该步骤时，由规则遮罩的窗口（朋友圈、小程序、用户名单）不会启动倒计时：
        // 这些窗口没有「分数达到屏蔽阈值」的结论，抽样模块的冷静表不会为其计时。
        // 扩展上报的网页（src=page）不在此列：其键为网页地址，
        // 抽样会话表中不存在该键，记录后仅在冷静期满时输出无效日志。
        if (rec.action === 'mask' && rec.key
          && (rec.evSide || 'win') !== 'page' && sampling) {
          sampling.markMasked(rec.key);
        }
      }
      if (droppedPage) {
        console.log('  [流水] 丢掉了 ' + droppedPage + ' 条网页判定 —— 此刻前台不是那个页面'
          + '（浏览器窗口被盖住、或者后台标签页自己在动）');
      }
      while (decisions.length > DEC_MAX) decisions.pop();
      for (const d of userDays) markEvidenceDirty(d);
      // fg 仅在发生丢弃时返回，用于排查前台窗口（仅本机调用方可获取）
      return send(res, 200, {
        ok: true, n: decisions.length, dropped: droppedPage,
        ...(droppedPage ? { fg: pageRowLastFg } : {})
      });
    }

    if (req.method === 'GET' && p === '/api/decisions') {
      // 携带 day=YYYY-MM-DD 时按日期查询历史，直接读取文件，不受内存 DEC_MAX 限制
      const day = url.searchParams.get('day');
      // 排队占位行（结论尚未返回）不展示：该行仅表示已发起判定，
      // 不是结论，混入运行日志会被误认为无依据的判定。
      // 仅影响读接口：落盘与判块归属不变（reviewFor 自行跳过）。
      const isQueuedRow = d => !!(d && (d.rowQueued === 1 || d.basis === 'pending'));
      if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        const items = readDecisionsOfDay(day)
          .filter(d => !isQueuedRow(d))
          .sort((a, b) => (b.writtenAt || 0) - (a.writtenAt || 0));
        // 判定明细是否已按保留期删除：归档索引中的 evidencePrunedAt 为唯一依据；
        // 文件缺失但无该标记时，表示该日原本没有记录，不能报告为已删除。
        const pruned = !!((readArchive().days || {})[day] || {}).evidencePrunedAt;
        return send(res, 200, { items, total: items.length, day, pruned });
      }
      const n = Number(url.searchParams.get('n')) || 100;
      // 未携带 day 时返回今天的实时流水，因此按今天日期过滤。
      // 内存副本包含最近三天（启动时 loadRecentDecisions 读入），
      // 直接截取前 n 条会混入昨日记录；且时间仅显示时分秒，难以分辨。
      // 按日期查询走上方 day 分支，该分支数据不含其他日期。
      const today = dayKeyOf(Date.now());
      const items = decisions.filter(d => dayKeyOf(d.writtenAt) === today
        && !isQueuedRow(d));
      return send(res, 200, { items: items.slice(0, n), total: items.length });
    }

    // 申诉流水，供「规则与记录 › 申诉记录」使用，只读。
    // 未携带 day 时返回最近有记录的日期，无记录时返回今天。
    if (req.method === 'GET' && p === '/api/appeals') {
      const want = url.searchParams.get('day');
      const days = appealDays();                    // 倒序
      const archived = new Set(Object.keys(readArchive().days || {}));
      let day = (want && /^\d{4}-\d{2}-\d{2}$/.test(want)) ? want
        : (days[0] || dayKeyOf(Date.now()));
      // 归档日明细已删除，不允许停留在该日期。
      if (archived.has(day)) day = days[0] || dayKeyOf(Date.now());
      const items = readAppealsOfDay(day);
      // 日期下拉同样不列出归档日。
      const known = [...new Set([...snapshotDays(),
      ...Object.keys(readArchive().days || {})])].filter(d => !archived.has(d));
      const pickDays = [...new Set([...days, ...known])]
        .filter(d => !archived.has(d)).sort().reverse();
      // 申诉文件是否已过保留期删除：保留期跟随 retentionDays，
      // 与启动清理 pruneAppeals(evidenceKeepDays) 同一口径。
      // 历史记录没有删除标记，只能按「日期已过期且文件不存在」判断；
      // 该日原本没有申诉时旧日期同样满足该判据，属于已知近似。
      const keep = detailKeepDays();
      const appealCut = dayKeyOf(Date.now() - keep * 86400000);
      const pruned = !items.length && day < appealCut;
      return send(res, 200, { days: pickDays, day, items, pruned, keepDays: keep });
    }

    // 「该时间段当时的判定」数据源，供时间线块详情中的「当时的既有判定」使用。
    // 读取落盘流水文件而非内存副本（内存仅保留最近三天且受 DEC_MAX 截断），
    // 该查询通常涉及数天前的块。口径见 shared/evidence.mjs 的 reviewFor。
    if (req.method === 'GET' && p === '/api/evidence-range') {
      const from = Number(url.searchParams.get('from')) || 0;
      const to = Number(url.searchParams.get('to')) || 0;
      if (!(to > from)) return send(res, 400, { error: 'from / to 要成一对毫秒时刻' });
      // 快照优先、现算兜底：区间与某个块对应时读取快照，
      // 跨块或任意区间时走 reviewFor；两条路径输出结构一致，页面无需调整。
      const snap = snapshotRange(from, to);
      if (snap) return sendJson(req, res, 200, snap);
      const rev = reviewFor(from, to);
      // 判定明细是否已按保留期删除：块证据快照优先；无快照时，
      // 归档索引中存在 evidencePrunedAt 才视为已删除，文件为空但无标记表示原本无数据。
      const day = dayKeyOf(from);
      const pruned = !!((readArchive().days || {})[day] || {}).evidencePrunedAt;
      return sendJson(req, res, 200, { ...rev, pruned });
    }

    // 「缓存管理」页使用：逐条列出完整缓存（含有效期时刻与永久有效标记）。
    // 与 /api/window-table 不同：后者供桌面端判定遮罩，仅包含 d/c/cat。
    if (req.method === 'GET' && p === '/api/window-cache') {
      const items = listCache();
      return send(res, 200, {
        items, floors: {
          score: readSettings().windowScoreFloor, conf: readSettings().windowConfFloor
        }
      });
    }

    // 「缓存管理」页的粗缓存表：程序级（按进程名）的类别结论。
    if (req.method === 'GET' && p === '/api/window-coarse') {
      const items = listCoarse();
      const s = readSettings();
      // 「判定次数 / 拦截次数 / 最近使用」从落盘判定流水统计最近 N 天。
      // 不使用内存副本（受 800 条上限限制，统计值会偏低）。
      // 流水本身有节流（同一结论 5 分钟内仅记一条，窗口未变化不重复记录），
      // 因此统计值为下界，页面已注明。
      const stat = flowStat(s.flowStatDays);
      const allow = parseNameList(s.desktopAllow);
      for (const it of items) {
        const a = normApp(it.app);
        const g = stat.get(a);
        it.n = g ? g.n : 0;
        it.maskN = g ? g.mask : 0;
        it.pct = it.n ? (it.maskN / it.n * 100) : 0;
        it.useAt = g ? g.lastAt : 0;
        // 「已免判」按放行名单实时计算，不在其他位置存储状态：
        // 手动删除该行即撤销，两处存储必然导致不一致。
        it.inAllow = allow.includes(a);
        const gate = exemptGate(it.app, it.cat, it.n, it.maskN, s);
        it.exempt = gate.ok && !it.inAllow;   // 当前是否允许执行免判
        it.exemptWhy = gate.why;              // 不能免判的原因（可免判时为空串）
      }
      return send(res, 200, {
        items, days: s.flowStatDays,
        floors: { score: s.windowScoreFloor, conf: s.windowConfFloor }
      });
    }

    // ── 一键免判：将程序加入「一律放行的程序」名单，或从名单撤销 ──
    // 免判表示此后不再判定该程序：不判标题、不抽样、不抓屏（见 classify 的 ALLOW_RULE）。
    // 该名单为纯文本、每行一个进程名，是免判状态的唯一权威；
    // 界面的「已免判」标记按当前名单实时计算（见 /api/window-coarse 的 inAllow）。
    // 服务端另行校验闸门：界面按钮置灰仅为提示，
    // 直接 POST 同样需要拦截。
    if (req.method === 'POST' && p === '/api/exempt-allow') {
      const body = await readBody(req);
      const a = normApp(body.app);
      const on = body.on !== false;
      if (!a || !/^[a-z0-9._-]+$/.test(a)) return send(res, 400, { error: '进程名不合法：' + body.app });
      const s = readSettings();
      if (on) {
        // 免判门槛（四道闸门见 window-judge 的 exemptGate），仅该路径需要校验。
        const it = listCoarse().find(x => asKeyOf(x.app) === a);
        if (!it) return send(res, 400, { error: '这个程序不在粗缓存表里，先让它出现一次再免判' });
        const g = flowStat(s.flowStatDays).get(a) || { n: 0, mask: 0 };
        const gate = exemptGate(a, it.cat, g.n, g.mask, s);
        if (!gate.ok) return send(res, 400, { error: gate.why });
      }
      const list = editAllowList(s, a, on);
      writeSettings({ desktopAllow: list.join('\n') });
      console.log('  [免判] ' + a + (on ? ' → 已加进放行名单（以后一次也不看它）' : ' → 已从放行名单撤掉'));
      // 返回完整设置（与 POST /api/settings 同形），不仅返回三个字段。
      // 「黑白名单」页使用内存中的 SETTINGS 渲染，不返回时该页仍显示旧名单。
      // 两处为同一条链的两端，一端变更后另一端必须同步。
      return send(res, 200, { ...publicSettings(), ok: true, on, allow: list });
    }

    // /api/allow-app 已删除：该接口直接将程序加入放行名单，
    // 不校验娱乐类别与拦截名单，也不写入 5 分钟生效时刻，构成绕过名单准入的入口。
    // 遮罩与设置页统一使用 POST /api/desktop-list（见 desktopListOp 的说明）。
    // /api/exempt-allow 不属于同一路径：它由系统判定、需通过四道闸门，
    // 且仅能从粗缓存的「免判」按钮触发，遮罩无法调用。

    // 用户确认程序为系统软件，是 system 类的唯一生效方式。
    if (req.method === 'POST' && p === '/api/coarse-confirm') {
      const body = await readBody(req);
      const n = confirmCoarse(String(body.app || ''));
      if (!n) return send(res, 400, { error: '这条不在缓存里、或者它不是待确认的' });
      console.log('  [粗缓存] 你确认了 ' + body.app + ' 是系统软件（以后不再问 AI、也不拦）');
      return send(res, 200, { ok: true, n });
    }

    // 用户拒绝 AI 判出的 system 类。
    // 拒绝表示不按系统软件处理，类别降为中性、窗口内容照常判定，不删除条目。
    if (req.method === 'POST' && p === '/api/coarse-reject') {
      const body = await readBody(req);
      const n = rejectCoarse(String(body.app || ''));
      if (!n) return send(res, 400, { error: '这条不在缓存里、或者它不是待确认的' });
      console.log('  [粗缓存] 你拒绝了 ' + body.app + ' 的系统软件归类（改按中性，窗口内容照常判）');
      return send(res, 200, { ok: true, n });
    }

    // 删除若干粗缓存条目（界面有确认框保护）
    if (req.method === 'POST' && p === '/api/coarse-delete') {
      const body = await readBody(req);
      const apps = Array.isArray(body.apps) ? body.apps.slice(0, 500) : [];
      const n = deleteCoarse(apps);
      return send(res, 200, { ok: true, n });
    }

    // 设置或取消「永久有效」（运行日志与窗口缓存管理两处均可操作）
    if (req.method === 'POST' && p === '/api/cache-pin') {
      const body = await readBody(req);
      const keys = Array.isArray(body.keys) ? body.keys.slice(0, 500) : [];
      // 返回 { n, skipped } 而非仅返回条数：pinCache 会跳过两类条目
      //（已不在缓存中、及时判定窗口），界面需说明哪几条未设置成功及原因；
      // 仅返回条数时无法区分「全部失败」与「全部成功」。
      const r = pinCache(keys, body.pin !== false);
      return send(res, 200, { ok: true, n: r.n, skipped: r.skipped });
    }

    // 删除若干结论（界面有确认框保护），删除后下次将重新判定。
    if (req.method === 'POST' && p === '/api/cache-delete') {
      const body = await readBody(req);
      const keys = Array.isArray(body.keys) ? body.keys.slice(0, 500) : [];
      const n = deleteCache(keys);
      return send(res, 200, { ok: true, n });
    }

    // 完整「判过的窗口」表：桌面端启动时拉取一次，之后定期刷新。
    // 这是实时结论的来源：已判定的窗口一出现即可查询（读取内存），
    // 无需经过「上报 → 判定 → 重查」流程（该流程需 4 至 6 秒）。
    if (req.method === 'GET' && p === '/api/window-table') {
      const minConf = Number(url.searchParams.get('minConf'));
      const t = tableDump(Number.isFinite(minConf) ? minConf : 0);
      // 两张表同时返回：table 为细层（按窗口键），
      // coarse 为粗层（按进程名）。桌面端需要两者：细层提供分数，
      // 粗层使娱乐类程序在窗口出现的首帧即可遮罩，避免标题变化时出现放行空窗。
      return send(res, 200, { table: t.fine, coarse: t.coarse });
    }

    // 人工申诉：提交理由与截图，由 AI 裁决是否放行。
    // 请求体上限放宽至 8MB：截图以 base64 编码写入 JSON，
    // 1080p PNG 转换后可达 2 至 3 MB，默认 2MB 上限会直接拒绝并返回「请求体太大」。
    if (req.method === 'POST' && p === '/api/window-correct') {
      const body = await readBody(req, 8 * 1024 * 1024);
      // 申诉窗口：仅受理今天与昨天的记录。
      // 时间由页面携带（该记录自身时刻）；未携带（程序级申诉）时不校验。
      const apTs = Number(body.ts) || 0;
      if (apTs > 0 && dayKeyOf(apTs) < dayKeyOf(Date.now() - 86400000)) {
        return send(res, 409, {
          error: '只能申诉今天和昨天的记录（' + dayKeyOf(apTs) + ' 已超出申诉窗口）。'
        });
      }
      const r = await correctWindow({
        key: String(body.key || ''),
        verdict: String(body.verdict || ''),
        // 窗口类别（娱乐 / 办公学习 / 中性），与内容类别在同一弹窗中填写。
        cat: String(body.cat || ''),
        note: String(body.note || ''),
        image: typeof body.image === 'string' ? body.image : '',
      });
      // 采纳后立即清除冷却计时：结论已被用户改判，
      // 卡片上的冷静期倒计时不再有效（见 sampling.dropCooling）。
      if (r && r.accepted) {
        try { sampling && sampling.dropCooling(String(body.key || '')); } catch { /* 不影响裁决 */ }
      }
      return send(res, r.error ? 400 : 200, r);
    }

    // 申诉面板打开时清除该窗口的遮罩冷静期起点。
    // 面板打开期间桌面端主循环暂停、不再上报 mask，但冷静计时仍在运行：
    // 不清除时，用户申诉数分钟后取消，结论已被清除，遮罩直接放行。
    // 清除后，面板关闭的首轮 tick 重新上报 mask，从该时刻重新计时。
    if (req.method === 'POST' && p === '/api/window-cool-reset') {
      const body = await readBody(req);
      try { sampling && sampling.resetMaskCooling(String(body.key || '')); } catch { /* 不影响面板 */ }
      return send(res, 200, { ok: true });
    }

    // 运行面板数据：缓存规模、队列积压与最近判定记录。
    // 待确认条数：供侧栏提示使用，页面每分钟轮询一次。
    // 仅返回「应用级缓存」部分；工具站候选条数由页面按 browser-settings 计算
    //（规则位于 page-main.js 的 pendingSiteCount），不在此复制判据。
    if (req.method === 'GET' && p === '/api/pending-counts') {
      return send(res, 200, {
        coarseCache: listCoarse().filter(x => x.pending || x.unconfirmed).length,
      });
    }

    if (req.method === 'GET' && p === '/api/window-status') {
      const s = readSettings();
      return send(res, 200, {
        cache: cacheInfo(),
        // 等待用户确认的程序类别数量，供侧栏提示使用。
        coarsePending: listCoarse().filter(x => x.pending || x.unconfirmed).length,
        pending: windowQueue.size,
        last: windowLast,
        floors: { score: s.windowScoreFloor, conf: s.windowConfFloor },
        // 调度器的补作业状态：运行日志页据此显示最近 7 天待补任务、完成块数与失败情况。
        // 失败必须可见，静默跳过会导致该日数据无法补全。
        ai: sched ? sched.getStatus() : null,
        // 当天各档用量细分（标题判定、抽样、读图、本机 OCR 与两条限额）。
        // 页面据此显示当天判定、抽样与读屏次数，数据必须与限额一致。
        today: windowUsageToday(),
        recent: recent(Number(url.searchParams.get('n')) || 15),
        // 「程序无法读取内容」账本（no-content.mjs，保留 24 小时），供「内容抽样」面板显示：
        // 用户可见哪些程序抓屏后无法读取内容及其次数。
        noContent: noContentList(),
        // 申诉弹窗使用的两条限制，由服务端统一下发，界面显示与服务端校验共用同一份规则。
        //   ① builtinRules：具有微信身份基线的键，包含禁止申诉的目标类别与需提醒的类别
        builtinRules: BUILTINS.map(b => ({
          app: b.app, name: b.name,
          denyCats: b.denyCats || {}, warnCats: b.warnCats || {},
        })),
        //   ② neverJudge：永不判定、也永不抓屏的窗口（按进程名与类名识别，
        //      判据与 identify.mjs 的 wx-main / wx-toolwin 一致）。这类窗口不提供申诉：
        //      其内容不离开本机，没有可供判定的数据。
        neverJudge: [
          {
            app: 'Weixin', cls: 'Qt51514QWindowIcon',
            why: '微信主窗口，包含聊天、微信支付、收藏等界面。该窗口始终放行，不执行屏幕截图或 AI 判定，窗口内容仅在本地处理。'
              + '如需拦截，可在「规则配置 › 黑白名单 › 拦截黑名单」中添加 weixin。该设置将同时作用于微信的所有窗口。',
          },
          // 微信主窗口的基础功能浮层，包含搜索框与「+」菜单中的添加、发起面板。
          // 该浮层使用独立窗口类名，不在 wx-main 识别范围内，需单独配置免判规则。
          // 浮层可能包含搜索记录与聊天对象信息，不应提交 AI 判定。
          {
            app: 'Weixin', cls: 'Qt51514QWindowToolSaveBits',
            why: '微信基础功能浮层，包含搜索框及「+」菜单中的添加、发起面板。该窗口始终放行，不执行屏幕截图或 AI 判定，窗口内容仅在本地处理。'
              + '如需拦截，可在「规则配置 › 黑白名单 › 拦截黑名单」中添加 weixin。该设置将同时作用于微信的所有窗口。',
          },
        ],
      });
    }

    // 申诉额度预检：三个申诉入口在打开表单前调用。
    if (req.method === 'GET' && p === '/api/appeal-cap') {
      return send(res, 200, appealCapResponse());
    }

      if (req.method === 'POST' && p === '/api/page-correct') {
        // 网页遮罩的「申诉」接口：提交理由与可选截图，由 AI 裁决；
        // 采纳后把「该页七天内放行」写入浏览器设置（pageVerdicts）。
        // 请求体上限同样为 8MB（base64 编码增加约三分之一）。
        // key 为扩展计算的页面键（pageKey()），服务端不重新计算，见 page-appeal.mjs。
        const body = await readBody(req, 8 * 1024 * 1024);
        // 申诉窗口：网页申诉同样仅受理今天与昨天的记录。
        // 扩展携带被申诉判定时刻；未携带（旧版扩展）时按当前时间计算。
        const apTs = Number(body.ts) || Date.now();
        if (dayKeyOf(apTs) < dayKeyOf(Date.now() - 86400000)) {
          return send(res, 409, {
            error: '只能申诉今天和昨天的记录（' + dayKeyOf(apTs) + ' 已超出申诉窗口）。'
          });
        }
        const r = await correctPage({
          host: String(body.host || ''),
          url: String(body.url || ''),
          title: String(body.title || ''),
          note: String(body.note || ''),
          image: typeof body.image === 'string' ? body.image : '',
          key: String(body.key || ''),
          oldCat: String(body.oldCat || ''),
          wantCat: String(body.wantCat || ''),
        });
        return send(res, r.error ? 400 : 200, r);
      }

      // 站点性质申诉（缓存管理 › 站点属性 › 申诉）。
      // 修改该域名默认打开时的用途（siteKinds），长期有效；
      // 与网页申诉（单页七天放行）不同。请求体上限同样为 8MB。
      if (req.method === 'POST' && p === '/api/site-correct') {
        const body = await readBody(req, 8 * 1024 * 1024);
        const r = await correctSite({
          host: String(body.host || ''),
          kind: String(body.kind || ''),
          note: String(body.note || ''),
          image: typeof body.image === 'string' ? body.image : '',
        });
        return send(res, r.error ? 400 : 200, r);
      }

      if (req.method === 'GET' && p === '/api/sampling') {
        return send(res, 200, sampling ? sampling.status() : { error: '抽样这一档没起来' });
      }

      // 外壳每 5 秒调用一次：上报系统状态、查询设置需求、领取待办。
      // 两个状态变量位于模块级（appSystemAutostart / wantOpenStartupSettings），
      // 不能在此声明，否则每次请求都会重新初始化。
      if (req.method === 'GET' && p === '/api/app-autostart') {
        const on = url.searchParams.get('systemOn');
        if (on === '0' || on === '1') appSystemAutostart = (on === '1');
        const err = url.searchParams.get('err');
        if (err !== null) appAutostartErr = String(err).slice(0, 200);
        const want = !!readSettings().autostart;
        const openSettings = wantOpenStartupSettings;
        // 同时返回 aliveAt（外壳心跳）：仅依据 systemOn 是否为 null 无法区分
        // 「外壳未运行」与「外壳运行但尚未上报」，后者最多相差 5 秒，
        // 页面会错误显示「外壳未运行」。
        return send(res, 200, {
          want, systemOn: appSystemAutostart, openSettings,
          aliveAt: appAliveAt, err: appAutostartErr
        });
      }
      if (req.method === 'POST' && p === '/api/app-autostart') {
        const body = await readBody(req, 64 * 1024);
        // 页面请求打开系统设置；外壳领取后清除
        if (body && body.openSettings) wantOpenStartupSettings = true;
        if (body && body.done === 'openSettings') wantOpenStartupSettings = false;
        return send(res, 200, { ok: true });
      }
      // 桌面各档（coarse / deepen / sample / vision / appeal×2 / block）在
      // callModel 中统一记录（唯一出口）。页面判定档不经过该进程：
      // 它运行在扩展内、由扩展调用模型，因此由扩展 POST 上报。
      if (req.method === 'POST' && p === '/api/ai-calls') {
        const body = await readBody(req, 2 * 1024 * 1024);
        // cid 优先使用扩展提供的值：判定完成后页面还会补写「最终是否拦截」
        //（见 /api/ai-calls/verdict），两处必须使用同一 id。
        // 扩展未提供时新建（旧版扩展或其他调用方）。
        const cid = String(body.cid || '') || newCid();
        // 扩展上报格式为 [{role, text}]，转换为 callModel 使用的 content，
        // 再由 slimMessages 压缩，压缩口径仅有 error-log.mjs 一处。
        const msgs = (Array.isArray(body.prompt) ? body.prompt : []).map(m => ({
          role: String((m && m.role) || ''),
          content: String((m && (m.text || m.content)) || ''),
        }));
        recordAiCall({
          cid, ts: Number(body.ts) || Date.now(),
          // 判定档位：扩展携带 kind（page / site-kind 等）。
          // 仅接受白名单内的值，其余按 page 归档，避免任意字符串写入账本。
          kind: ['page', 'site-kind'].includes(String(body.kind || '')) ? String(body.kind) : 'page',
          model: String(body.model || ''), ms: Number(body.ms) || null, msgs,
          result: {
            text: String(body.reply || ''), thinking: String(body.thinking || ''),
            error: String(body.err || ''), fail: String(body.fail || '')
          },
          target: { ...(body.target || {}), src: 'browser' },
        });
        // 补写行的 ts 沿用调用时刻，不使用当前时间：跨午夜时
        // 会与调用行写入不同文件，导致该次调用无法关联。理由同 ai-client 中的说明。
        if (body.verdict && typeof body.verdict === 'object') {
          recordAiVerdict(cid, { ...body.verdict, ts: Number(body.ts) || Date.now() });
        }
        return send(res, 200, { ok: true, cid });
      }

      // 补写结论：页面判定档的放行或拦截由页面按门槛决定，
      // AI 调用仅提供分数；页面判定完成后调用此接口补写，使用同一 cid 关联。
      // ts 必须使用调用时刻，不使用当前时间：跨午夜时两行会写入不同日期的文件，
      // 该次调用将无法在界面中显示（见 ai-client.mjs 中的说明）。
      if (req.method === 'POST' && p === '/api/ai-calls/verdict') {
        const body = await readBody(req, 64 * 1024);
        const cid = String(body.cid || '');
        if (!cid) return send(res, 400, { error: '没带上 cid，不知道补到哪一条上' });
        // 本次依据：页面携带当次 basisTrace，此处按全项目统一规则
        // 计算 basis / basisWhy 并记账（旧字段 src 已停用）。
        const bt = body.basisTrace && typeof body.basisTrace === 'object' ? body.basisTrace : null;
        const bs = bt ? buildBasisTrace({
          side: bt.btSide, hits: bt.hits,
          call: bt.call, reuse: bt.reuse, subject: bt.subject
        }) : null;
        recordAiVerdict(cid, {
          ts: Number(body.ts) || Date.now(),
          action: IS_MASK(body.action) ? body.action : (body.action === 'pass' ? 'pass' : ''),
          cat: String(body.cat || ''), d: body.d, c: body.c,
          // 申诉前后类别：桌面申诉补写时携带，判定详情分两列显示。
          oldCat: String(body.oldCat || ''), wantCat: String(body.wantCat || ''),
          by: String(body.by || ''),
          basis: bs ? bs.basis : '', basisWhy: bs ? bs.basisWhy : '',
          r: String(body.r || ''),
        });
        return send(res, 200, { ok: true });
      }

      // 某日调用摘要（不含提示词正文）：表格仅需数百行，正文按需获取。
      // 正文单条可达数 KB，全量返回会导致每次翻页传输数 MB。
      if (req.method === 'GET' && p === '/api/ai-calls') {
        // 未携带 day 时返回「最近几次模型调用」，读取内存缓冲，
        // 包含提示词原文与模型原话；携带 day 时返回判定详情页的当日总账摘要。
        // 两个用途曾各注册相同路由，后者被前者拦截，导致界面缺少 at/reply，
        // 显示 Invalid Date 且模型回答为空。
        const dayParam = url.searchParams.get('day');
        if (!dayParam) return send(res, 200, { items: recentAiCalls() });
        let day = dayParam;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要是 YYYY-MM-DD' });
        // 归档日明细已删除，判定详情不可访问：
        // 请求归档日时回退到最近可用日期，日期列表中不包含归档日。
        const archived = new Set(Object.keys(readArchive().days || {}));
        const callDays = aiCallDays();
        if (archived.has(day)) day = callDays.find(d => !archived.has(d)) || dayKeyOf(Date.now());
        // 运行日志中该日「结论由 AI 产生」的行：用于回退时的数据源，
        // 并始终返回条数，供界面说明总账缺口。
        const logRows = readDecisionsOfDay(day).filter(x => WHY_KIND[x.basisWhy] || x.basis === 'ai');
        let items = readAiCallsOfDay(day);
        let source = 'ledger';
        // 回退：AI 总账建立之前的日期没有账本数据，
        // 而运行日志（decisions，保留期跟随 retentionDays）记录了哪些窗口的结论由 AI 判定。
        // 这些行可提供时间、目标、类别、分数、判定、依据、来源与理由，
        // 但不包含 AI 往来，差异见 decisionAsCall。
        if (!items.length) { items = logRows.map(decisionAsCall); source = 'decisions'; }
        // 判定明细是否已按保留期删除：总账与运行日志均为空且归档索引存在
        // evidencePrunedAt 时才算已删除；仅一处为空表示该日没有调用。
        const pruned = !items.length
          && !!((readArchive().days || {})[day] || {}).evidencePrunedAt;
        return send(res, 200, {
          day, source, logCount: logRows.length,
          items: items.map(slimAiCall), total: items.length,
          keepDays: detailKeepDays(),
          days: callDays.filter(d => !archived.has(d)),
          archived: [...archived], pruned
        });
      }

      // 单条完整往来（提示词、模型原话与思维链），表格中点击查看时获取。
      if (req.method === 'GET' && p === '/api/ai-call') {
        const day = url.searchParams.get('day') || dayKeyOf(Date.now());
        const cid = String(url.searchParams.get('cid') || '');
        const one = readAiCallsOfDay(day).find(x => x.cid === cid);
        if (!one) return send(res, 404, { error: '没有这一条（可能是它那天的文件已经过期清掉了）' });
        return send(res, 200, one);
      }

      // ── 抽样流水 ──
      // 每次抓屏或读屏记录一条，按天落盘（observers/desktop/samples/，保留期跟随 retentionDays）。
      //   · 未携带 day 时返回今天；
      //   · 携带 day=YYYY-MM-DD 时返回该日数据（单日最多数十条）。
      // 与 /api/sampling 不同：后者为当前正在跟踪的窗口与各自进度（内存会话表），
      // 此处记录已发生的事件；此前仅有前者，服务重启后记录丢失。
      if (req.method === 'GET' && p === '/api/samples') {
        const day = url.searchParams.get('day') || dayKeyOf(Date.now());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要是 YYYY-MM-DD' });
        const items = readSamplesOfDay(day);
        const pruned = !items.length
          && !!((readArchive().days || {})[day] || {}).evidencePrunedAt;
        return sendJson(req, res, 200, {
          day, items, total: items.length,
          keepDays: detailKeepDays(), pruned
        });
      }

      // 三张运行记录表各自存在记录的日期（倒序），供界面「查看日期」下拉使用。
      // 仅列出有记录的日期，不使用固定时间范围，避免无数据日期。
      if (req.method === 'GET' && p === '/api/log-days') {
        const today = dayKeyOf(Date.now());
        const merge = (a, b) => [...new Set([today, ...a, ...b])].sort().reverse();
        // 归档日明细已删除且页面不可访问：
        // 日期下拉不包含归档日；未归档日期（有快照且明细保留）照常列出。
        const archived = new Set(Object.keys(readArchive().days || {}));
        const known = [...new Set([...snapshotDays(), ...archived])].filter(d => !archived.has(d));
        const live = a => a.filter(d => !archived.has(d));
        const all = live([known, decisionDays(), sampleDays(), errorDays()].reduce(merge, []));
        const keep = detailKeepDays();
        return send(res, 200, {
          today,
          decisions: live(merge(decisionDays(), known)),
          samples: live(merge(sampleDays(), known)),
          errors: errorDays(),
          all,
          keepDays: { decisions: keep, samples: keep, errors: keep },
        });
      }

      if (req.method === 'GET' && p === '/api/ai-status') {
        const s = publicSettings();
        const u = readUsage();
        // 按页面当前查看的日期返回数据（?day=）；未携带时返回今天。
        // 此前固定读取今天，切换到历史日期时右上角仍显示今天的调用次数。
        const q = url.searchParams.get('day') || '';
        const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : dayKeyOf(Date.now());
        const d = (u.days || []).find(x => x.day === day) || null;
        const pk = x => (x || { calls: 0, failed: 0 });
        const set = readSettings();
        // 判块额度：V1（窗口命名）与 V2（块命名与合并）各有一条日限额，分别计数。
        // 旧 block 档不再产生调用，仅保留历史数据。
        // 历史重跑（kind v1-rerun / v2-rerun）仅计算花费，不占用当日限额，
        // 否则一次多日重跑会使当日额度立即耗尽。
        const blockCalls = pk(d && d.block).calls;
        const windowNameAll = pk(d && d.windowName).calls;
        const blockNameAll = pk(d && d.blockName).calls;
        const windowNameCalls = pk(d && d.windowNameCap).calls;
        const blockNameCalls = pk(d && d.blockNameCap).calls;
        return send(res, 200, {
          keySet: s.aiKeySet,
          todayCalls: blockCalls + windowNameAll + blockNameAll,
          // 拆分后的两个数值：界面据此注明窗口命名次数，便于排查。
          todayBlockCalls: blockCalls,
          // 限额口径：仅统计正式调用，重跑单独记录
          todayWindowNameCalls: windowNameCalls,
          todayBlockNameCalls: blockNameCalls,
          todayWindowNameRerun: windowNameAll - windowNameCalls,
          todayBlockNameRerun: blockNameAll - blockNameCalls,
          v1DailyCap: set.v1DailyCap,
          v2DailyCap: set.v2DailyCap,
          // ── 窗口判定各档用量与限额（分别计算，界面分开显示）──
          // 「窗口判定」拆分为三档（类别判定、标题判定、内容判定），各有一条限额；
          // window 为拆分前的合并计数（历史数据，无法拆分）。
          todayCoarseCalls: pk(d && d.coarse).calls,     // 类别判定（按进程名）
          todayTitleCalls: pk(d && d.title).calls,       // 标题判定（按窗口）
          todayDeepenCalls: pk(d && d.deepen).calls,     // 内容判定（抓过屏）
          todayWindowCalls: pk(d && d.legacy).calls,     // 旧合计数与无图申诉
          todaySampleCalls: pk(d && d.sample).calls,     // 内容抽样（读出了文字）
          todayVisionCalls: pk(d && d.vision).calls,     // 内容抽样（无文字，交由读图模型）
          // 本机 OCR 次数：不产生费用、不计入 AI 调用，但需要抓屏，单独统计
          todayOcr: (d && d.ocr) || 0,
          capCoarse: set.capCoarse,
          capTitle: set.capTitle,
          capDeepen: set.capDeepen,
          windowSampleCap: set.windowSampleCap,
          todayAll: d ? d.calls : 0,
          // 统计对应的日期，页面右上角按该日期显示
          usageDay: day,
          ...(sched ? sched.getStatus() : {}),
        });
      }

      // 隔夜补作业确认：页面展示待补天数与预计调用次数，
      // 用户确认后执行；放行后下一轮 tick 自动运行，无需重启。
      if (req.method === 'POST' && p === '/api/catchup-run') {
        if (!sched || typeof sched.approveCatchup !== 'function') {
          return send(res, 200, { error: '调度没启动' });
        }
        sched.approveCatchup();
        return send(res, 200, { ok: true, started: true });
      }

      send(res, 404, { error: '没有这个接口：' + p });
    } catch (e) {
      send(res, 500, { error: String(e && e.message || e) });
    }
  });

// 明细证据保留期由设置 retentionDays 统一决定：
// 判定流水、抽样、台账、遮罩耗时、网页摘要、AI 总账与异常均按该值清理。
const evidenceKeepDays = retentionDays(readSettings().retentionDays);
// 判定流水：清理过期文件，并将最近几天数据读回内存
pruneDecisions(evidenceKeepDays);
loadRecentDecisions();
// 抽样流水（含屏幕文字）
pruneSamples(evidenceKeepDays);
// 遮罩渲染耗时
pruneRender(evidenceKeepDays);
// 异常流水
pruneErrors(evidenceKeepDays);
// 申诉流水：跟随明细证据保留期
pruneAppeals(evidenceKeepDays);
// AI 总账：跟随明细证据保留期（数据量最大，直接决定磁盘占用）
pruneAiCalls(evidenceKeepDays);
// 归档：压缩满 30 天的原始记录，删除到期证据，位于所有清理操作之后。
archiveOldDays();
// 显示层预热：服务重启后的首个请求需现算 4 至 6 秒
//（当天块、情节、摘要、七天周视图与记录条数均为冷缓存）。启动稳定后异步执行一次，
// 用户打开页面时直接命中。仅读计算，不写入数据，失败不影响功能。
setTimeout(() => {
  try {
    const s0 = readSettings();
    const seg0 = { keepS: s0.keepS, glanceS: s0.glanceS };
    const d0 = dayKeyOf(Date.now());
    recordCounts();
    Promise.allSettled([
      dayView(d0, { seg: seg0, live: true }),
      weekDayOf(d0, seg0),
    ]).then(() => console.log('  显示层预热完成（' + d0 + '）'));
  } catch { /* 预热失败不影响启动 */ }
}, 2500);
// 面板开发者开关：开发者模式为主界面的内存态，服务重启后不存在活跃会话，
// 上次异常退出遗留的 panelDev: true 不应恢复。
try {
  if (resetBrowserPanelDev()) console.log('  面板开发者开关已复位（上次未正常收回）');
} catch { /* 复位失败不影响启动 */ }
// 用量账：启动时提交一次，之后每小时检查一次
archiveUsage();
// 定价规则按型号：首次启动将全局规则复制到现有型号；之后新增模型保持为空。
try {
  if (ensurePricingModelRules()) console.log('  定价规则已迁移到各型号（新模型三项留空）');
} catch (e) { console.log('  定价规则迁移失败：' + (e && e.message || e)); }
// 启动时清理已过期的例外日期（历史高峰与金额已固化，清理不影响历史）。
try {
  if (pruneExpiredPricingExceptions()) console.log('  已清理过期的定价例外日期');
} catch (e) { console.log('  例外日期清理失败：' + (e && e.message || e)); }

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  ' + VERSION_LINE);
  console.log('  ───────────────────────────────────────────');
  console.log('  时间线 + 设置   http://127.0.0.1:' + PORT + '/');
  console.log('  异常记录        http://127.0.0.1:' + PORT + '/errors');
  console.log('  提示词          http://127.0.0.1:' + PORT + '/prompts');
  console.log('  数据根          ' + DATA_ROOT
    + '（' + ({ env: '环境变量 FOXUS_DATA_DIR', legacy: '代码目录旧数据', default: '默认目录' })[DATA_SOURCE] + '）');
  console.log('  扩展加载目录    ' + EXT_DIR + (PACKAGED ? '（固定副本）' : '（源码目录）'));
  if (STALE_INSTALLS.length) {
    console.log('  ⚠ 发现旧安装目录（新版本已从 ' + INSTALL_ROOT + ' 运行）：');
    for (const d of STALE_INSTALLS) console.log('      ' + d);
    console.log('    该目录可手动删除；此提示同时显示在「高级 › 存储与台账」。');
  }
  console.log('  只监听本机，外界连不上。关掉这个窗口即停止。');
  console.log('');

  // 攒批调度：后台每 30 秒判断是否需要调用 AI
  sched = startScheduler({
    getRecords: loadRecords,
    // 封存后立即生成永久显示快照；失败不影响封存，原始数据保留。
    onDaySealed: day => makeDaySnapshot(day, { beforeSeal: true }),
  });
  // 上次生成失败或服务在封存后退出时，启动后补足最近 30 天缺失的快照。
  setTimeout(() => { ensureRecentDaySnapshots().catch(() => { }); }, 10000).unref();

  // 用量账：每小时检查一次是否需要提交（实际每天仅提交一次，见 archiveUsage）
  const usageTimer = setInterval(archiveUsage, 3600 * 1000);
  usageTimer.unref();
  // 归档：每 6 小时检查一次到期日期。
  // 启动时已执行一次；该定时器用于覆盖服务长期未重启的情况。
  const archiveTimer = setInterval(() => archiveOldDays(), 6 * 3600 * 1000);
  archiveTimer.unref();

  // 网页与桌面名单的 24 小时删除冷静期：每 30 秒检查到期条目。
  // 清理由服务端负责，不依赖扩展或外壳。
  const webListTimer = setInterval(() => { sweepWebLists(); sweepDesktopLists(); }, 30 * 1000);
  webListTimer.unref();

  // 窗口判定攒批，与上方调度相互独立。
  // 深挖使用独立通道：其执行较慢（串行抓屏，每条 1 至 3 秒），
  // 且 deepenWindows 开头有 if (busy) return，遇到正在执行的判定批次时静默放弃，
  // 该窗口将不会再被重判。因此单独入队，每秒推进一步。
  setInterval(pumpDeepen, 1000);
  const windowTimer = setInterval(windowFlush, 1000);
  windowTimer.unref();      // 避免定时器阻止进程退出

  // 常驻抓屏宿主：启动时预热，首次抓屏无需承担 PowerShell 启动开销。
  // 不等待其就绪：启动失败时仍按每次新建进程执行（window-judge 的 grabText 自动回退）。
  void startGrabHost();

  // 内容抽样：每 POLL_MS 检查前台窗口，到达检查点时取一次内容。
  // 节流由抽样模块自身负责（同一时刻仅抽取一个，连续失败时停止），此处仅按周期触发。
  if (sampling) {
    const t = setInterval(() => {
      try { sampling.tick(); } catch (e) {
        console.log('  [抽样] 这一轮出错（后面照常）：' + ((e && e.message) || e));
      }
    }, sampling.POLL_MS);
    t.unref();
    console.log('  内容抽样    每 ' + sampling.POLL_MS / 1000 + ' 秒看一次前台；'
      + '检查点（累计活跃间隔）中性窗口 ' + sampling.INTERVALS_NEUTRAL_S.join('/')
      + ' 秒，及时判定窗口 ' + sampling.INTERVALS_TIMELY_S.join('/') + ' 秒');
  }

  if (!NO_OPEN) openBrowser('http://127.0.0.1:' + PORT + '/');
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.error('');
    console.error('  端口 ' + PORT + ' 被占用了 —— 可能已经开着一个了。');
    console.error('  关掉那个窗口，或者用别的端口：node server.mjs --port 8081');
    console.error('');
  } else {
    console.error('  启动失败：' + e.message);
  }
  process.exit(1);
});

// ---------------------------------------------------------------------------
// 启动采集器（同一台机器启动一个服务实例即可）
// ---------------------------------------------------------------------------
// 两个声明必须位于创建子进程之前：exit 回调引用 shuttingDown，
// 声明在后会触发 TDZ。spawn 为异步调用，实践中不会触发，但该写法缺乏保障。
let shuttingDown = false;
let child = null;

if (!NO_COLLECT) {
  child = spawn(process.execPath, [path.join(DIR, '..', 'observers', 'day', 'collect.mjs'), ...collectArgs], { stdio: 'inherit' });
  child.on('exit', code => {
    if (!shuttingDown) {
      console.log('  采集器退出了（代码 ' + code + '），服务继续跑着。');
    }
  });
}

// 网页判定的模型代理：独立 worker 线程，拥有独立事件循环。
// 主线程的切块与快照等同步计算不会阻塞它；扩展不再持有模型密钥。
// 不应改为主线程监听，否则会产生需要避免的排队。
let proxyWorker = null;
function startProxyWorker() {
  try {
    proxyWorker = new Worker(new URL('./browser-ai-proxy.mjs', import.meta.url));
    proxyWorker.on('error', (e) => {
      console.log('  ⚠ 网页模型代理出错：' + ((e && e.message) || e));
    });
    proxyWorker.on('exit', (code) => {
      proxyWorker = null;
      if (!shuttingDown) {
        console.log('  ⚠ 网页模型代理退出（代码 ' + code + '），3 秒后重建');
        setTimeout(startProxyWorker, 3000);
      }
    });
  } catch (e) {
    console.log('  ⚠ 网页模型代理启动失败：' + ((e && e.message) || e));
  }
}
if (!NO_PROXY) startProxyWorker();

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (child && !child.killed) { try { child.kill(); } catch { } }
  if (proxyWorker) { try { proxyWorker.terminate(); } catch { } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800);   // 兜底退出，避免进程挂起
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
