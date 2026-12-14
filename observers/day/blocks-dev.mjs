// ============================================================================
//  dev 的块构建（移植自 dev/probe-task-level.mjs，常量与判据不变）
//
//  处理步骤：
//    runs    同一任务名的连续情节，间隔不足 10 分钟时连接
//    regions 按 10 分钟空档切分；小于 120 秒的 run 或与 region 主导同名的 run 并入
//    种子    从 run 起头，同类累计、块内主导不低于 50%、吸收短段（不足 90 秒且间隔不超过时长加 300 秒）
//    时长    常态不超过 70 分钟；70 至 180 分钟要求覆盖率不低于 60%；
//            180 至 240 分钟不低于 70%；超过 240 分钟禁止
//    短块    不足 20 分钟时并入邻居（同任务优先，其次最近）：间隔不足 10 分钟且合并后满足时长表；
//            无法合并时保留，不设数量配额
//
//  输入：情节列表（t0、t1、sec、app、title、task（V1 名称）、kind、src）
//  输出：块列表，字段与生产块同构（startTs、endTs、span、eff、tasks、parts 等）
//
//  纯函数：不读取文件、不调用模型、不操作 DOM。
// ============================================================================

import { coverageOf } from './name-block.mjs';

const MIN_SEC = 20 * 60;          // 常规块时长下限
const MAX_SEC = 70 * 60;          // 不超过 70 分钟时，合并后覆盖率要求 50%
// 时长与主导占比表，仅用于合并许可：
// 不超过 70 分钟要求 50%；70 至 180 分钟要求 60%；180 至 240 分钟要求 70%；超过 240 分钟不允许。
const BASE_SHARE = 0.5;
const EXTEND_SHARE = 0.6;
const LONG_SHARE = 0.7;
const MID_SEC = 180 * 60;
const HARD_SEC = 240 * 60;
const GAP_MS = 10 * 60 * 1000;    // 短块合并可用最大间隔，须小于 10 分钟
const IDLE_GAP_MS = 10 * 60 * 1000;   // 达到 10 分钟视为空档，合并不得跨越
const WRITE_MIN_SEC = 120;

const KIND_ORDER = ['fun', 'work', 'neutral', 'unknown'];
const domKind = k => KIND_ORDER.find(x => (k[x] || 0) > 0) || 'work';
const spanOf = b => (b.end - b.start) / 1000;

/** 将一组 run 构建为块（沿用 dev 的 makeBlock 实现）。 */
function makeBlock(rs) {
  const byTask = new Map();
  const firstSeen = new Map();
  let effSum = 0;
  for (const r of rs) {
    for (const e of r.eps) {
      effSum += e.sec;
      if (!firstSeen.has(e.task) || e.startTs < firstSeen.get(e.task)) firstSeen.set(e.task, e.startTs);
      const t = byTask.get(e.task) || { sec: 0, kinds: {}, items: new Map() };
      t.sec += e.sec;
      t.kinds[e.kind2] = (t.kinds[e.kind2] || 0) + e.sec;
      const ik = (e.app || '') + '|' + (e.title || '');
      const it = t.items.get(ik) || { app: e.app, title: e.title, sec: 0, kinds: {}, src: {} };
      it.sec += e.sec;
      it.kinds[e.kind2] = (it.kinds[e.kind2] || 0) + e.sec;
      t.items.set(ik, it);
      byTask.set(e.task, t);
    }
  }
  const ranked = [...byTask.entries()].sort((a, b) =>
    (b[1].sec - a[1].sec) || (firstSeen.get(a[0]) - firstSeen.get(b[0])));
  const tasks = ranked.map(([name, v]) => ({
    name, sec: v.sec, kinds: v.kinds, kind: domKind(v.kinds),
    items: [...v.items.values()]
      .map(it => ({ app: it.app, title: it.title, sec: it.sec, kinds: it.kinds, kind: domKind(it.kinds) }))
      .sort((a, b) => b.sec - a.sec),
  }));
  const top1 = ranked[0] ? ranked[0][1].sec : 0;
  const kinds = { work: 0, neutral: 0, fun: 0, unknown: 0 };
  for (const r of rs) for (const e of r.eps) kinds[e.kind2] = (kinds[e.kind2] || 0) + e.sec;
  // 主导口径与页面及 V2 规则名使用同一实现，不再单独计算 (top1+top2)/eff。
  const cover = coverageOf({ tasks, eff: effSum });
  return {
    start: rs[0].start,
    end: Math.max(...rs.map(r => r.end)),
    eff: effSum,
    task: ranked[0] ? ranked[0][0] : '',
    share: cover.share,
    top1Share: effSum ? top1 / effSum : 0,
    groups: ranked.slice(0, 5).map(([n, v]) => [n, v.sec]),
    ranked: ranked.map(([n, v]) => [n, v.sec]),
    tasks, runs: rs, kinds,
    n: rs.reduce((a, r) => a + r.eps.length, 0),
  };
}

/** 时长分档默认值，生产环境使用 settings，此处供 dev 脚本使用。 */
const TIERS0 = { base: BASE_SHARE, ext: EXTEND_SHARE, long: LONG_SHARE, mid: MID_SEC, hard: HARD_SEC };

/** 从设置读取时长分档（份额与秒数）。 */
export function tiersOf(s = {}) {
  return {
    base: Number.isFinite(s.baseShare) ? s.baseShare : BASE_SHARE,
    ext: Number.isFinite(s.extendShare) ? s.extendShare : EXTEND_SHARE,
    long: Number.isFinite(s.longShare) ? s.longShare : LONG_SHARE,
    mid: Number.isFinite(s.midSec) ? s.midSec : MID_SEC,
    hard: Number.isFinite(s.hardSec) ? s.hardSec : HARD_SEC,
  };
}

/** 时长分档的统一判定（span 单位为秒，与 spanOf 一致），仅用于合并许可。 */
export function fitsTiers(spanSec, share, t) {
  const tr = t || TIERS0;
  if (spanSec > tr.hard) return false;              // 超过 240 分钟：禁止合并
  if (spanSec > tr.mid) return share >= tr.long;    // 180 至 240 分钟：主导不低于 70%
  if (spanSec > MAX_SEC) return share >= tr.ext;    // 70 至 180 分钟：主导不低于 60%
  return share >= (Number.isFinite(tr.base) ? tr.base : BASE_SHARE);  // 不超过 70 分钟：50%
}

function tryMerge(a, b, t) {
  if (!a || !b) return null;
  const tr = t || TIERS0;
  const rs = [...a.runs, ...b.runs].sort((x, y) => x.start - y.start);
  const nb = makeBlock(rs);
  if (!fitsTiers(spanOf(nb), nb.share, tr)) return null;
  return nb;
}

/**
 * 将情节构建为块（dev 的 V1 块构建）。
 * @param eps  {startTs,endTs,sec,app,title,task,kind|kind2,src}[]
 */
export function buildDevBlocks(eps, o = {}) {
  const list = (eps || [])
    .filter(e => (Number(e.epSec) || 0) > 0)
    .map(e => ({
      startTs: Number(e.startTs) || 0, endTs: Number(e.endTs) || 0,
      sec: Number(e.epSec) || 0, app: e.app || '', title: e.title || '',
      task: String(e.epName || e.title || '未命名'),
      kind2: e.epKind || 'unknown',
      src: 'day',
    }))
    .sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
  if (!list.length) return [];

  // 时长分档：默认值即规则表，生产环境从 settings 传入。
  const tiers = tiersOf(o);

  // 构建 runs
  const runs = [];
  for (const e of list) {
    const last = runs[runs.length - 1];
    if (last && last.project === e.task && e.startTs - last.end < IDLE_GAP_MS) {
      last.end = Math.max(last.end, e.endTs); last.sec += e.sec; last.eps.push(e);
    } else {
      runs.push({ project: e.task, kind: e.kind2, start: e.startTs, end: e.endTs, sec: e.sec, eps: [e] });
    }
  }
  const domOf = arr => {
    const m = new Map();
    for (const e of arr) m.set(e.task, (m.get(e.task) || 0) + e.sec);
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  };
  // 构建 regions
  const regions = [];
  for (const r of runs) {
    const cur = regions[regions.length - 1];
    const contiguous = cur && r.start - cur.end < IDLE_GAP_MS;
    if (contiguous && (r.sec < WRITE_MIN_SEC || r.project === domOf(cur.runs.flatMap(x => x.eps)))) {
      cur.runs.push(r); cur.end = Math.max(cur.end, r.end);
    } else regions.push({ start: r.start, end: r.end, runs: [r] });
  }

  // 按种子构建块
  const blocks = [];
  for (const reg of regions) {
    const total = reg.runs.reduce((a, r) => a + r.sec, 0);
    if (total < WRITE_MIN_SEC) continue;
    const rs = reg.runs;
    let i = 0;
    while (i < rs.length) {
      const seed = rs[i];
      if (seed.kind === 'scroll') { blocks.push(makeBlock([seed])); i++; continue; }
      let own = seed.sec, foreign = 0, pending = 0, best = -1;
      if (own >= WRITE_MIN_SEC) best = i;
      for (let j = i + 1; j < rs.length; j++) {
        const r = rs[j];
        if (r.project === seed.project) {
          own += r.sec; foreign += pending; pending = 0;
          if (own >= WRITE_MIN_SEC && own >= 0.5 * (own + foreign)) best = j;
        } else if (r.sec < 90 && (r.end - r.start) <= (r.sec + 300) * 1000) {
          pending += r.sec;
        } else break;
      }
      if (best >= 0) { blocks.push(makeBlock(rs.slice(i, best + 1))); i = best + 1; }
      else { blocks.push(makeBlock([seed])); i++; }
    }
  }

  // 短块处理：不足 20 分钟、间隔不足 10 分钟且合并后满足时长表时合并，
  // 否则保留；不设保留数量配额，也不设 40% 覆盖下限。
  let fixed = blocks.slice();
  for (let pass = 0; pass < 10; pass++) {
    const shorts = fixed.filter(b => spanOf(b) < MIN_SEC).sort((a, b) => spanOf(a) - spanOf(b));
    if (!shorts.length) break;
    let changed = false;
    for (const b of shorts) {
      if (!fixed.includes(b)) continue;
      const idx = fixed.indexOf(b);
      const prev = fixed[idx - 1], next = fixed[idx + 1];
      const cands = [];
      if (prev && b.start - prev.end < GAP_MS) cands.push({ t: prev, same: prev.task === b.task, d: b.start - prev.end });
      if (next && next.start - b.end < GAP_MS) cands.push({ t: next, same: next.task === b.task, d: next.start - b.end });
      cands.sort((x, y) => (Number(y.same) - Number(x.same)) || (x.d - y.d));
      // 两侧均超出 10 分钟空档时无法合并，保留原样
      for (const c of cands) {
        const nb = tryMerge(c.t, b, tiers);
        if (!nb) continue;                            // 合并后不满足时长表，跳过
        const j = fixed.indexOf(c.t);
        fixed = fixed.filter(x => x !== b && x !== c.t);
        fixed.splice(Math.min(idx, j), 0, nb);
        fixed.sort((x, y) => x.start - y.start);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  // 低主导块不拆分、不合并，原样保留，由页面标注实际主导。
  return fixed.sort((a, b) => a.start - b.start).map(toProdBlock);
}

/** 将 dev 块转换为生产块结构（页面与调度使用的字段）。 */
function toProdBlock(b) {
  const eff = Math.max(1, b.eff);
  const parts = b.tasks.map(t => ({
    name: t.name, kind: t.kind, sec: t.sec,
    share: Math.round(t.sec / eff * 10000) / 10000,
    items: t.items,
  }));
  const main = b.tasks[0] || { name: '未知', items: [] };
  const mainItem = (main.items && main.items[0]) || {};
  const appSec = new Map();
  for (const t of b.tasks) for (const it of t.items || []) {
    appSec.set(it.app, (appSec.get(it.app) || 0) + (Number(it.sec) || 0));
  }
  return {
    startTs: b.start, endTs: b.end,
    span: Math.round(spanOf(b)), eff: Math.round(eff),
    parts,
    task: main.name,
    tasks: b.tasks,
    ranked: b.ranked, groups: b.groups,
    share: b.share, top1Share: b.top1Share, kinds: b.kinds, n: b.n,
    mainApp: mainItem.app || '', mainTitle: mainItem.title || main.name,
    mainKey: (mainItem.app || '') + '\u0000' + (mainItem.title || ''),
    items: new Map((main.items || []).map(it => [it.app + '|' + it.title, it])),
    appSec,
    real: 0, glanceEff: 0,
    // 组成该块的原始情节，供 V2 判定使用；页面快照不写入
    eps: b.runs.flatMap(r => r.eps),
    _dev: true,
  };
}
