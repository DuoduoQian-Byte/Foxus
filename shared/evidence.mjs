// ============================================================================
//  已产生的判定结论：为 Day 判块提供补充证据
//
//  三个 Observer 均判断「是否为工作活动」，但彼此不可见。
//  桌面端已将某窗口判为分心时，Day 判块仍会把同一批窗口记录交给模型重新判断，
//  可能得到相反结论。本模块提取桌面端与浏览器端的既有结论，作为判块证据。
//
//  必须读取流水（历史事实），不能查询缓存（当前状态）。
//  判块常为补作业，处理数小时甚至数天前的块，而桌面窗口结论
//  （window-cache.json 的 fine）仅保留 24 小时。查询缓存会导致今天有证据、
//  前天没有证据。流水在判定当时写入，不会变化。
//
//  数据文件位于 observers/desktop/（由该模块产出），Day 同样需要读取，
//  因此本文件位于 shared/。本模块只读，不写入任何数据。
//
//  归并与筛选为必需步骤：单日判定流水可达数百条，一个 45 分钟的块可包含 67 条，
//  原样写入提示词会使内容失去重点。筛选逻辑见下方 reviewFor()，
//  该函数生成对照表，只读、不落盘、不影响判定。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { normApp } from './app-name.mjs';
import { mappingOf } from './mapping-layer.mjs';
import { dataPath } from './paths.mjs';

const DESKTOP_DIR = dataPath('observers/desktop');

const dayKey = ts => {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};
const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
/** 数字或 null。分数 0 为合法值，不能使用 || null。 */
const numOr = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;

// 动作取值中视为拦截结论的项（mask-release 与 mask-off 均表示结论为拦截）。
export const IS_MASK = a => a === 'mask' || a === 'mask-release' || a === 'mask-off';

/* ── 站点性质（只读，3 秒缓存）：低把握的网页判定依赖该数据兜底 ──────────────
 * 口径必须与 observers/browser/site-kind.js 的 kindOf() 一致：先去除 www.，
 * 未命中时逐级去除最左段（父子域匹配）。该文件为 UMD 包装的 .js，
 * 无法在当前 ESM 文件中导入，因此此处保留一份查询逻辑，修改时需同步。
 * 3 秒缓存用于判块过程：单次判块会连续查询多个块，逐块读盘无实际收益；
 * 3 秒延迟可使站点性质修改后及时生效。
 */
const BROWSER_FILE = dataPath('shared/browser-settings.json');
let _skAt = 0, _skKinds = null, _skTools = null;

function siteTables() {
  const now = Date.now();
  if (_skKinds && now - _skAt < 3000) return { kinds: _skKinds, tools: _skTools };
  try {
    const o = JSON.parse(fs.readFileSync(BROWSER_FILE, 'utf8'));
    const s = (o && o.settings) || {};
    _skKinds = (s.siteKinds && typeof s.siteKinds === 'object') ? s.siteKinds : {};
    _skTools = (s.toolSites && typeof s.toolSites === 'object') ? s.toolSites : {};
  } catch { _skKinds = {}; _skTools = {}; }
  _skAt = now;
  return { kinds: _skKinds, tools: _skTools };
}

/**
 * host → 站点性质。tool 表示工具站名单中的整站或路径免判。
 * 未收录时返回空串。
 */export function siteKindOf(host) {
  if (!host) return '';
  const { kinds, tools } = siteTables();
  const raw = String(host).trim().toLowerCase();
  const h = raw.replace(/^www\./, '');
  if (tools[raw] || tools[h]) return 'tool';
  let cur = h;
  for (;;) {
    const v = kinds[cur];
    if (v) return String(v.kind || v.category || '');
    const i = cur.indexOf('.');
    if (i < 0) return '';
    cur = cur.slice(i + 1);
  }
}

/* ── 软件类别兜底（只读，3 秒缓存）────────────────────────────────────
 * 用途：判定行未携带 catSeen 时（旧数据、白名单与内置规则早退路径）
 * 由此补充类别，否则低置信度兜底逻辑无法执行。
 * 判定行携带 catSeen 时使用快照，不查询此处，保证修改类别不影响历史数据。
 */
const COARSE_FILE = dataPath('observers/desktop/window-cache.json');
let _cAt = 0, _coarse = null;

function coarseEntryOf(app) {
  const a = normApp(app);
  if (!a) return null;
  const now = Date.now();
  if (!_coarse || now - _cAt > 3000) {
    try {
      const o = JSON.parse(fs.readFileSync(COARSE_FILE, 'utf8'));
      _coarse = (o && o.coarse && typeof o.coarse === 'object') ? o.coarse : {};
    } catch { _coarse = {}; }
    _cAt = now;
  }
  return _coarse[a] || null;
}

function coarseCatOf(app) {
  const v = coarseEntryOf(app);
  return v ? String(v.cat || '') : '';
}

/**
 * 程序 → 粗类别明细：白名单准入使用 cat 判断娱乐软件，
 * 使用 what 与 r 作为驳回弹窗的说明。只读 coarse 表，不调用 AI。
 * @returns {{cat:string, what:string, reason:string}|null}
 */
export function appCategoryDetail(app) {
  const v = coarseEntryOf(app);
  if (!v) return null;
  return { cat: String(v.cat || ''), what: String(v.what || ''), reason: String(v.r || '') };
}

/**
 * 程序 → 粗类别（work / neutral / system / entertainment / 空串）。
 *
 * 用途：情节没有判定行时按程序类别兜底。
 * 只读 observers/desktop/window-cache.json 的 coarse 表（3 秒缓存），
 * 不判定内容、不调用 AI。类别为当前值而非判定时的快照，
 * 与 coarseCatOf 存在同一已知缺口（见 dev/判定字段规范.md 第九节）。
 */
export function appCategoryOf(app) {
  return coarseCatOf(app);
}

/* ── 按天读取 JSONL（按文件大小与修改时间缓存；判块过程会连续查询多个块）────── */
const fileCache = new Map();     // 路径 → { sig, rows }

function readDay(dir, day) {
  const f = path.join(dir, day + '.jsonl');
  let sig = '';
  try { const st = fs.statSync(f); sig = st.size + ':' + st.mtimeMs; } catch { return []; }
  const hit = fileCache.get(f);
  if (hit && hit.sig === sig) return hit.rows;
  let rows = [];
  try {
    rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { rows = []; }
  // 上限 24 条：超出时淘汰最早写入的条目，不清空整表。
  // 整表清空会使按天交替查询的判块过程反复重读重解析。
  while (fileCache.size >= 24) fileCache.delete(fileCache.keys().next().value);
  fileCache.set(f, { sig, rows });
  return rows;
}

/* ── 「该时间段的历史判定」对照表 ───────────────────
 *
 * 仅用于展示：数据完整（不丢弃记录）、统计准确（判定次数、拦截次数、放行次数、
 * 无分数次数全部列出）。
 *
 * 用途：Day 生成的成分与桌面端、扩展的判定结论可能不一致，且无法追溯原因。
 * 判块时的证据只存在于提示词与 AI 总账中，时间线无法查看。
 * 本模块将该时段的判定流水汇总为一张对照表。
 *
 * 只读、不落盘、不影响任何判定。
 */
const GROUP_MAX = 300;      // 单个块最多输出的目标数，避免过长块导致页面数据量过大

/**
 * @returns {{from, to, total, win, page, groups}}，groups 按严重程度排序。
 * 每个 group 为一个窗口（进程 + 类名 + 标题）或一个网页（域名 + 标题）：
 *   kind  'win' / 'page'
 *   n     该时段判定次数        mask 其中拦截次数
 *   hi    d ≥ 0.7 次数          lo   d ≤ 0.3 次数      none 无分数次数
 *   d/c   最严重一次的分数与把握（null 表示该次无分数）
 *   cat/by/r  最严重一次的类别、判据来源与理由
 *   t0/t1 该目标在时段内的首次与末次判定时刻
 *   stamps 该目标每次判定的时刻（升序），界面据此跳回运行日志对应条目
 * events 为逐条判定（mappingOut 的 16 个字段，按时刻升序），供逐段对照与情节继承使用：
 *   groups 每组仅保留最严重一次，无法反映各时段的判定结论；
 *   按段切分时间轴需要每次判定的时刻与结论。条目数为块内判定条数，通常数百条。
 *   站点性质位于 siteKind 字段（work、life、mixed、tool 等），低把握时据此分流。
 * alarms 为该时段内所有判定为消遣的时刻（已拦截，或达到拦截门槛 d≥0.6 且 c≥0.6，升序）。
 */
export function reviewFor(fromTs, toTs) {
  const out = { from: fromTs, to: toTs, total: 0, win: 0, page: 0, alarms: [], events: [], groups: [] };
  if (!(toTs > fromTs)) return out;

  const days = [...new Set([dayKey(fromTs), dayKey(toTs - 1)])];
  const g = new Map();
  const events = [];

  for (const day of days) {
    for (const d of readDay(path.join(DESKTOP_DIR, 'decisions'), day)) {
      const writtenAt = Number(d.writtenAt) || 0;
      if (writtenAt < fromTs || writtenAt >= toTs) continue;

      const isPage = String(d.evSide) === 'page';
      out.total++;
      if (isPage) out.page++; else out.win++;

      const app = clean(d.app, 40), cls = clean(d.cls, 40);
      const title = clean(d.title, 60), host = clean(d.host, 80);
      // 窗口按「进程 + 类名 + 标题」分组，网页按「域名 + 标题」分组，
      // 与判定流水表一致（网页行的 app 与 cls 为空，不能作为键）。
      const k = isPage ? 'p\u0000' + host + '\u0000' + title
                       : 'w\u0000' + app + '\u0000' + cls + '\u0000' + title;

      let e = g.get(k);
      if (!e) {
        e = { evSide: isPage ? 'page' : 'win', app, cls, title, host,
              n: 0, mask: 0, hi: 0, lo: 0, none: 0, rank: -1,
              d: null, c: null, cat: '', evBy: '', r: '', t0: writtenAt, t1: writtenAt,
              // stamps 为该目标在块内的每次判定时刻，是跳回运行日志的唯一依据：
              // 界面仅识别时刻，不识别键，避免页面与服务端各自拼接窗口键产生漂移。
              stamps: [] };
        g.set(k, e);
      }
      e.n++;
      e.stamps.push(writtenAt);
      if (writtenAt < e.t0) e.t0 = writtenAt;
      if (writtenAt > e.t1) e.t1 = writtenAt;
      if (IS_MASK(d.action)) e.mask++;

      const dd = numOr(d.dSeen);
      if (dd == null) e.none++;
      else if (dd >= 0.7) e.hi++;
      else if (dd <= 0.3) e.lo++;

      // 逐条保留一份（见函数头的 events 说明），仅包含界面与继承所需字段。
      // 字段口径见 dev/数据字段总表.md：带 Seen 后缀的字段为判定时刻的快照，
      // 当前值位于 window-cache.json。旧数据缺少新字段名，两种格式均需处理。
      // label 与 siteKind 供情节继承使用：label 标识「系统软件、站点类别免判、
      // 工具站免判、临时放行」等有结论但无分数的行；siteKind 优先使用判定行的快照，
      // 缺失时现查，使站点性质修改对历史数据的影响可追溯。
      const cc = numOr(d.cSeen);
      // 记录类别来源：快照来自判定行本身（修改程序类别不影响历史）；
      // 兜底值来自当前 coarse 表（修改后所有无快照的历史行随之变化）。
      // 两者分开记录，便于区分来源。
      const catSnap = clean(d.catSeen, 16);
      const catFall = catSnap ? '' : coarseCatOf(app);
      // 逐条事件通过新转译层生成：mappingOut 的 16 个字段，字段拼装仅有此一处实现。
      events.push(mappingOf(d, {
        catSeen: catFall,
        siteKind: isPage ? siteKindOf(host) : '',
      }));
      // 记录判定为消遣的时刻（已拦截或达到拦截门槛）。
      // 门槛必须与实际拦截判据一致（d≥0.6 且 c≥0.6）：
      // 否则 d=0.65、c=0.8 等实际已拦截的判定不会进入 alarms。
      // action === 'mask' 已覆盖实际拦截的情况，分数分支用于覆盖
      // 冷静期、临时放行等未产生 mask 动作的高分判定。
      if (IS_MASK(d.action) || (dd != null && dd >= 0.6 && cc != null && cc >= 0.6)) {
        out.alarms.push(writtenAt);
      }

      // 保留严重程度最高的一次（已拦截优先，其次按分数）。
      // 次数分布另行展示，保留最严重一次不会造成误导。
      const rank = (IS_MASK(d.action) ? 2 : 0) + (dd == null ? -1 : dd);
      if (rank > e.rank) {
        e.rank = rank;
        e.d = dd;
        e.c = cc;
        e.cat = clean(d.catSeen, 16) || coarseCatOf(app);
        e.evBy = clean(d.basisWhy, 16);
        e.r = clean(d.r, 90);
      }
    }
  }

  out.alarms.sort((a, b) => a - b);
  out.events = events.sort((a, b) => a.writtenAt - b.writtenAt);
  out.groups = [...g.values()]
    .sort((a, b) => (b.rank - a.rank) || (b.t1 - a.t1))
    .slice(0, GROUP_MAX)
    .map(({ rank, stamps, ...rest }) => ({ ...rest, stamps: stamps.sort((a, b) => a - b) }));
  return out;
}
