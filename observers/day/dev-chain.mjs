// ============================================================================
//  dev 链路
//
//  串联记录、情节、V1 窗口名与 dev 块构建。
//
//  产物为页面快照 observers/day/dev-blocks/<day>.json，由 /api/labels 返回，
//  页面据此绘制块，不自行切块。
//
//  调度器同样使用该链路的块构建：今天与已有快照的日期使用 dev 块，
//  其他历史日期使用补历史流程切块。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { build } from './segment.mjs';
import { classifyEpisodes } from './episode-classify.mjs';
import { readVisits } from './visits.mjs';
import { reviewFor, appCategoryOf } from '../../shared/evidence.mjs';
import { evidenceState } from './ai.mjs';
import { getWindowEntry, putWindowName, putFallbackName,
         windowNameKey, lookupWindowName,
         forceWindowKind, windowNameDay, clearWindowNames } from './window-names.mjs';
import { nameWindows, fallbackTask } from './name-window.mjs';
import { isSealed } from '../../shared/seal.mjs';
import { NAME_VERSION } from './window-prompt.mjs';
import { labelsForDay } from './labels.mjs';

const DIR = dataPath('observers/day/dev-blocks');
const fileOf = day => path.join(DIR, `${day}.json`);

// 快照解析缓存：每轮 tick 内同一天的快照会被多次读取（封存扫描、V2、定稿），
// 单份 0.5 至 1 MB。按修改时间与大小判断命中，写入时失效，上限 12 份。
const _snapCache = new Map();   // day → { key, j }
function readSnapshotJ(day) {
  let key = '';
  try { const st = fs.statSync(fileOf(day)); key = st.mtimeMs + ':' + st.size; } catch { key = ''; }
  if (key) {
    const hit = _snapCache.get(day);
    if (hit && hit.key === key) return hit.j;
  }
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(day), 'utf8'));
    if (key) {
      if (_snapCache.size >= 12) _snapCache.delete(_snapCache.keys().next().value);
      _snapCache.set(day, { key, j });
    }
    return j;
  } catch { return null; }
}

const isBrowserProc = app => /msedge|chrome|firefox|brave|opera|safari/i.test(app || '');
const hm = t => new Date(t).toTimeString().slice(0, 5);

/**
 * 将一段记录转换为带 V1 名称的情节。该函数为 dev 链路的前半段，
 * 单独导出供离线定稿（settle.mjs）使用，后者需要情节而非块。
 *
 * @returns {Promise<{eps:Array, dayKey:string}>}
 */
export async function buildDayEpisodes(day, recs, s, o = {}) {
  const { blocks: segBlocks } = build(recs, { keepS: s.keepS, glanceS: s.glanceS });
  const dayKey = windowNameDay(new Date(day + 'T00:00:00').getTime());
  if (o.fresh) clearWindowNames(dayKey);      // 验证用：清除当日窗口名，整批重新命名
  // 网页访问段用于为情节关联 URL，不并入证据。
  // web-spans 已退役，此处不读取 -web-spans.jsonl，URL 仅来自访问段。
  let dayVisits = [];
  try { dayVisits = readVisits(dataPath('observers/day/data'), day) || []; }
  catch { dayVisits = []; }
  const raw = [];                       // { e, key }
  for (const b of segBlocks) {
    let events = [];
    try { events = reviewFor(b.startTs - 2000, b.endTs).events || []; } catch { events = []; }
    // 块级情节缓存：调用方提供 blockCache 时优先查询。
    // 缓存内容为 classifyEpisodes 的原始输出；events 与 epEv 每次重新计算，
    // 因为 epEv 依赖证据等级，不能与情节一同缓存。
    let epList = null;
    if (o.blockCache && typeof o.blockCache.get === 'function') {
      try { epList = o.blockCache.get(b) || null; } catch { epList = null; }
    }
    if (!epList) {
      epList = classifyEpisodes(b, events, isBrowserProc, appCategoryOf, dayVisits);
      if (o.blockCache && typeof o.blockCache.set === 'function') {
        try { o.blockCache.set(b, epList); } catch { /* 缓存写入失败不影响本轮 */ }
      }
    }
    for (const e of epList) {
      // 证据等级：判块调用点上 episodesToResult 不传入 ctx，
      // compactEpisodes 无法自行计算；此处预先计算，否则落盘的 epEv 恒为 null。
      e.epEv = evidenceState(e, { events, spans: [], dgs: [], seen: [] });
      // 键为进程名归一结果与清洗标题的组合，大小写变化不影响旧名称的命中。
      raw.push({ e, key: windowNameKey(e.app, e.title) });
    }
  }

  // ① 窗口命名：
  //    · 正式模型名与已定稿的兜底名（final）直接使用；
  //    · 其余视为待命名，可再次请求；两次均不合格的不再入队（tries 不少于 2）；
  //    · mode 为 queue 时不在此处调用模型，将待命名窗口交由调用方攒批，
  //      本次显示先使用缓存中的兜底名，缺失时即时计算（纯函数，不产生调用）。
  const have = new Map();      // key 到名称条目（正式名或已定稿兜底名）的映射
  const miss = new Map();      // key 到待命名窗口的映射
  for (const { e, key } of raw) {
    if (have.has(key) || miss.has(key)) continue;
    // 双键查询：新键缺失时使用旧键，命中后迁移到新键（见 lookupWindowName）。
    const ent = lookupWindowName(dayKey, e.app, e.title, NAME_VERSION);
    const hasName = !!(ent && (ent.name ?? ent.task));
    // 同时读取 from 与 nameFrom：仅读取 from 会使已命名窗口每轮被视为缺少名称并重新入队。
    // 兜底条目使用 nameFrom 为 fallback 及 final，两种字段均需识别。
    const from = ent && (ent.from ?? ent.nameFrom);
    // 补判次数用尽仍无类别的条目记为中性。
    // 该判断须置于「有正式名或已定稿时直接使用」之前：定稿的兜底名条目同样有名称，
    // 后置会使该分支无法执行，对应时间的 unknown 无法清除。
    if (ent && !ent.kind && (ent.final || Number(ent.tries) >= 2)) {
      try { forceWindowKind(dayKey, key, 'neutral', '补判用尽仍无类别', NAME_VERSION); }
      catch { /* 写入失败不影响本轮 */ }
      ent.kind = 'neutral'; ent.kindFrom = 'giveup';
      have.set(key, ent); continue;
    }
    if (hasName && (from === 'model' || ent.final)) { have.set(key, ent); continue; }
    if (ent && Number(ent.tries) >= 2) { have.set(key, ent); continue; }
    // 非攒批路径：存在任意缓存（名称或类别）时不再请求。
    if (o.mode !== 'queue' && (hasName || (ent && ent.kind))) { have.set(key, ent); continue; }
    miss.set(key, {
      key, app: e.app, title: e.title, sec: 0, segs: 0, startTs: e.startTs, endTs: e.endTs,
      entry: ent || null, tries: (ent && Number(ent.tries)) || 0,
    });
  }
  for (const { e, key } of raw) {
    const m = miss.get(key);
    if (!m) continue;
    m.sec += Number(e.epSec) || 0; m.segs++;
    m.startTs = Math.min(m.startTs, e.startTs); m.endTs = Math.max(m.endTs, e.endTs);
  }
  if (o.mode !== 'queue' && miss.size && o.nameWindows !== false) {
    // 将当天已有任务名作为 known 传给 V1：缺少 known 时同一任务在不同窗口会各自命名，
    // 导致块的主导占比分散。
    const known = [];
    for (const w of have.values()) { const n = w && (w.name ?? w.task); if (n && !known.includes(n)) known.push(n); }
    try {
      const labs = labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS });
      for (const l of Object.values(labs)) {
        for (const e of (l.episodes || [])) {
          if (e.name && !known.includes(e.name)) known.push(e.name);
        }
      }
    } catch { /* 无旧标签时跳过 */ }
    const named = await nameWindows([...miss.values()], {
      settings: s, known, cap: Math.max(20, Number(s.windowNameCap) || 200), noCap: o.noCap !== false,
    });
    for (const w of miss.values()) {
      const nm = named.get(w.key);
      if (!nm) continue;
      // 兜底名同样落盘：调度器每 30 秒重建块，不落盘会反复调用模型。
      // nameWindows 返回字段为 nameFrom 而非 from；读取错误会使兜底名进入 putWindowName
      // 而被拒绝（该函数仅接受正式名），下一轮重新入队。
      if ((nm.nameFrom ?? nm.from) === 'fallback') {
        // 调用层面失败不计入重试次数（与 scheduler.flushV1 一致），
        // 否则一次 API 故障会使当天全部窗口定稿为兜底名。
        const callFail = ['调用失败', '额度用完', '模型没返回'].includes(nm.nameWhy);
        putFallbackName(dayKey, w.key, {
          ...nm,
          tries: Math.max(0, Number(w.tries) || 0) + (callFail ? 0 : 1),
        }, NAME_VERSION);
      } else putWindowName(dayKey, w.key, nm, NAME_VERSION);
      have.set(w.key, nm);
    }
  }

  // ② 使用名称与类别生成情节
  const eps = [];
  for (const { e, key } of raw) {
    const w = have.get(key) || (miss.has(key) ? miss.get(key).entry : null)
      || getWindowEntry(dayKey, key, NAME_VERSION);
    // 缺少名称时，攒批模式与页面预览使用本地兜底名（确定且无调用），不以完整标题作为任务名。
    const task = (w && (w.name ?? w.task))
      || ((o.mode === 'queue' || o.nameWindows === false) ? fallbackTask(e.app, e.title).name : e.title)
      || '未命名';
    // 须读取改名后的情节字段，否则 sec 全为 0，无法切块。
    const kind = e.epKind || (w && w.kind) || 'unknown';
    eps.push({
      startTs: e.startTs, endTs: e.endTs, epSec: Number(e.epSec) || 0, app: e.app || '', title: e.title || '',
      epName: task, epKind: kind,
      // 归属与来源字段必须透传，否则压缩后会丢失：
      //   · epBy 丢失时 compactEpisodes 兜底为 inherit，无证据兜底会被显示为继承判定；
      //   · epUrl 丢失时落盘 URL 恒为空，URL 唯一键无法生效，重算退回标题匹配；
      //   · epRanges 丢失时多区间情节被压缩为包络，重算归属范围扩大。
      // 字段以显式列表传递，不展开整个情节；epEvents 为判定行对象，进入块会增加内存占用。
      epBy: e.epBy ?? '',
      epUrl: e.epUrl ?? '',
      epSide: e.epSide ?? '',
      epInheritWhy: e.epInheritWhy ?? '',
      epEv: e.epEv,
      epUnkWhy: e.epUnkWhy ?? '',
      epN: e.epN ?? 1,
      epRanges: e.epRanges,
    });
  }
  eps.sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
  return { eps, dayKey, misses: [...miss.values()] };
}

/** 读取页面使用的块快照，不存在时返回 null。 */
/** 旧快照中块字段为 task、taskFrom 等，内存中补充新键，不修改文件。 */
function withBlockAliases(b) {
  if (!b || typeof b !== 'object') return b;
  if (b.blockName == null && b.task != null) b.blockName = b.task;
  if (b.nameFrom == null && b.taskFrom != null) b.nameFrom = b.taskFrom;
  if (b.nameWhy == null && b.taskWhy != null) b.nameWhy = b.taskWhy;
  if (b.blockNameShare == null && b.nameShare != null) b.blockNameShare = b.nameShare;
  if (b.blockNameHit == null && b.nameHit != null) b.blockNameHit = b.nameHit;
  // 内存中仅保留新字段；文件在下次写入快照时更新。
  delete b.task; delete b.taskFrom; delete b.taskWhy;
  delete b.nameShare; delete b.nameCovers; delete b.nameHit; delete b.blockNameCovers;
  return b;
}

export function readDevBlocks(day) {
  const j = readSnapshotJ(day);
  // 返回浅拷贝：withBlockAliases 会就地修改对象，调用方还会修改 state，
  // 直接返回缓存对象会使修改写入缓存。浅拷贝仅保护块级字段，
  // 嵌套结构（parts 与 segs）仍为共享的只读视图。
  return j && Array.isArray(j.blocks) ? j.blocks.map(b => withBlockAliases({ ...b })) : null;
}

/**
 * 读取快照的完整状态：块表与已定稿时刻。
 * 旧快照缺少 settledUntil 字段时视为 0（尚未定稿）。
 */
export function readDevState(day) {
  const j = readSnapshotJ(day);
  if (!j || !Array.isArray(j.blocks)) return null;
  return {
    blocks: j.blocks.map(b => withBlockAliases({ ...b })),
    settledUntil: Number(j.settledUntil) || 0,
    updatedAt: Number(j.builtAt) || 0,
  };
}

/** 将块转换为页面快照使用的 JSON 结构，显示路径同样使用。 */
export function toSnapshotBlock(b) {
  return {
    startTs: b.startTs, endTs: b.endTs, eff: b.eff, span: b.span,
    mainApp: b.mainApp, mainTitle: b.mainTitle, mainKey: b.mainKey,
    parts: b.parts, kinds: b.kinds, share: b.share, top1Share: b.top1Share,
    // 逐段窗口区间：块详情按段对照判定，需要程序、标题与起止时刻。
    // 已定稿的快照块只有 segs，没有 eps；无条件使用 eps 生成会清空已定稿块的 segs。
    segs: (Array.isArray(b.segs) && b.segs.length) ? b.segs
      : (b.eps || []).map(e => ({
          app: e.app, title: e.title,
          startTs: e.startTs, endTs: e.endTs, sec: e.sec,
        })),
    tasks: (b.tasks || []).map(t => ({ name: t.name, sec: t.sec, kind: t.kind })),
    // 块生命周期状态（open、closed 或 judged）。
    // 落盘字段恒写，不设条件字段；缺省值为 falsy，与旧读取逻辑兼容。
    state: b.state || '',
    ruleName: b.ruleName || '',
    cover: Number.isFinite(b.cover) ? b.cover : null,
  };
}

export function toSnapshotBlocks(blocks) {
  return (blocks || []).map(toSnapshotBlock);
}

/**
 * 写快照前的 segs 断言。
 *
 * segs 为空不会导致程序报错，只会使页面按段对照时没有可用区间。
 * 判据覆盖全部块：有 eps 的新块必须能生成 segs，无 eps 的已定稿块必须保留原 segs。
 * 存在空值时拒绝整份写入并保留旧文件，避免写入空值。
 */
function segsOk(list, what) {
  const bad = (list || []).filter(b => b && (!Array.isArray(b.segs) || !b.segs.length));
  if (!bad.length) return true;
  console.error('[dev-blocks] 拒绝写快照（' + what + '）：' + bad.length + ' 个块的 segs 为空 —— '
    + bad.slice(0, 5).map(b => new Date(Number(b.startTs) || 0).toLocaleTimeString('zh-CN')).join('、')
    + (bad.length > 5 ? ' 等' : '') + '。检查 toSnapshotBlock() 与块构建是否丢掉了 eps。');
  return false;
}

export function saveDevBlocks(day, blocks, extra = null) {
  if (isSealed(day)) return;            // 封存日期拒绝写入
  try {
    const out = toSnapshotBlocks(blocks);
    if (!segsOk(out, 'saveDevBlocks')) return;
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = fileOf(day) + '.tmp';
    // extra 为附加字段（如 settledUntil），不传时保持原格式。
    const body = { day, builtAt: Date.now(), ...(extra || {}), blocks: out };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 1), 'utf8');
    fs.renameSync(tmp, fileOf(day));
    _snapCache.delete(day);
  } catch { /* 快照写入失败不影响判定 */ }
}

/**
 * 直接写入已是快照格式的块表。
 * 已定稿块不再重切，无需 eps，原样写回即可；
 * 不能再次执行 toSnapshotBlocks，否则会清空 segs。
 */
export function saveSnapshots(day, snapshotList, extra = null) {
  // 封存日期拒绝写入快照
  if (isSealed(day)) return;
  if (!segsOk(snapshotList, 'saveSnapshots')) return;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = fileOf(day) + '.tmp';
    const body = { day, builtAt: Date.now(), ...(extra || {}), blocks: snapshotList || [] };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 1), 'utf8');
    fs.renameSync(tmp, fileOf(day));
    _snapCache.delete(day);
  } catch { /* 快照写入失败不影响判定 */ }
}

export { hm };
