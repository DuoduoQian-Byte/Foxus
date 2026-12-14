// ============================================================================
//  在线层：未定稿区间
//
//  功能：从最后一个已定稿块的结束时刻到当前时刻，计算正在累积的区间，
//  供页面实时显示。不切块、不命名、不调用模型。
//
//  不执行切块的原因：对尾部应用切块算法会使起点频繁变化。
//  在线层将整段显示为进行中的区间，起点固定，终点跟随最后一条记录；
//  切块与定稿由离线层负责。
//
//  代价：块名需等待定稿（最长 60 分钟）；定稿时页面由一段变为若干块，
//  这是唯一一次跳变。
//
//  三条边界：
//    · 只读：不修改标签、不写缓存、不涉及合并；
//    · 不调用模型：窗口名仅查询缓存，缺失时使用本地兜底名；
//    · 仅计算尾部：从 settledUntil 开始，已定稿区域不处理。
// ============================================================================

import { build } from './segment.mjs';
import { windowNameDay, lookupWindowName } from './window-names.mjs';
import { fallbackTask } from './name-window.mjs';
import { NAME_VERSION } from './window-prompt.mjs';

/**
 * 将段内的窗口（程序与标题）聚合为成分名。
 *
 * 名称为页面显示用的临时名：存在缓存时使用缓存，否则使用标题兜底。
 * 不参与判定，不写入磁盘；正式名称由 V1 在定稿时给出。
 */
export function componentsOf(parts, day, eff) {
  const m = new Map();
  for (const p of parts || []) {
    // 双键查询：进程名归一切换后，旧缓存仍可命中并迁移。
    const w = lookupWindowName(day, p.app, p.title, NAME_VERSION);
    const name = (w && (w.name ?? w.task)) || fallbackTask(p.app, p.title).name;
    const x = m.get(name) || { name, sec: 0 };
    x.sec += Number(p.sec) || 0;
    m.set(name, x);
  }
  const list = [...m.values()].sort((a, b) => b.sec - a.sec);
  const top2 = list.slice(0, 2).reduce((a, x) => a + x.sec, 0);
  return { list, share: eff > 0 ? top2 / eff : 0 };
}

/**
 * 计算段内的程序明细，供未判定块详情显示各程序占用时长。
 * 按程序与标题聚合秒数，与块快照 segs 的口径一致。
 */
function itemsOfSpans(spans) {
  const m = new Map();
  for (const sp of spans || []) {
    const app = String(sp.app || '');
    const title = String(sp.title || '');
    const k = app + '\u0000' + title;
    const x = m.get(k) || { app, title, sec: 0 };
    x.sec += Number(sp.sec) || 0;
    m.set(k, x);
  }
  return [...m.values()].filter(x => x.sec > 0).sort((a, b) => b.sec - a.sec);
}

/**
 * 计算尚未定稿的区间。
 *
 * @param recs           当天的记录（按 ts 升序）
 * @param s              设置（仅使用 keepS 与 glanceS）
 * @param o.settledUntil 最后一个已定稿块的结束时刻（毫秒，缺省为 0）
 * @returns {{
 *   open: object|null,   // 进行中的区间（起点固定，终点跟随）
 *   spans: Array,        // 该段包含的全部时间片（离线定稿使用）
 *   tailRecords: number, // 在线层处理的记录条数
 * }}
 */
export function buildLiveBlocks(recs, s, o = {}) {
  const settledUntil = Number(o.settledUntil) || 0;
  const tail = settledUntil ? recs.filter(r => r.scrapeAt >= settledUntil) : recs;
  if (!tail.length) return { open: null, spans: [], tailRecords: 0 };

  // 仅有一条记录时无法切分时间片。为避免页面启动初期无内容，
  // 直接返回最小区间，成分名取当前窗口的兜底名；秒数记 1 表示有记录但尚未量出时长。
  if (tail.length === 1) {
    const r = tail[0];
    const name = fallbackTask(r.app, r.title).name;
    const one = {
      startTs: r.scrapeAt, endTs: r.scrapeAt + 1000, span: 1, eff: 1,
      components: [{ name, sec: 1 }], share: 1, state: 'open',
      items: [{ app: String(r.app || ''), title: String(r.title || ''), sec: 1 }],
    };
    return {
      open: one,
      opens: [one],
      spans: [],
      tailRecords: 1,
    };
  }

  const { spans } = build(tail, { keepS: s.keepS, glanceS: s.glanceS });
  if (!spans.length) return { open: null, opens: [], spans: [], tailRecords: tail.length };

  // 按 breakS 切出全部活动岛：最后一段为 open（使用中），此前的段标记为 closed，
  // 页面统一按「待处理」显示，不引入额外状态。定稿后整段由正式块替换。
  // 仅返回最后一块会使离开前未定稿的段从时间线上消失。
  const breakMs = (Number(s.breakS) || 600) * 1000;
  const groups = [];
  let cur = [];
  for (const sp of spans) {
    if (cur.length && sp.startTs - cur[cur.length - 1].endTs > breakMs) { groups.push(cur); cur = []; }
    cur.push(sp);
  }
  if (cur.length) groups.push(cur);

  const opens = groups.map((island, idx) => {
    const startTs = Math.max(settledUntil || tail[0].scrapeAt, island[0].startTs);
    // 终点取最后一段有效活动的结束时刻，不取最后一条记录的时刻：
    // 采集器在离开期间持续写入心跳，其 sec 为 0，
    // 以心跳作为终点会使「停止满 10 分钟」永远不成立。
    const lastSpan = island[island.length - 1];
    const endTs = lastSpan ? lastSpan.endTs : tail[tail.length - 1].scrapeAt;
    const eff = island.reduce((a, sp) => a + (Number(sp.sec) || 0), 0);
    const day = windowNameDay(startTs);
    const parts = island.map(sp => ({ app: sp.app, title: sp.title, sec: sp.sec }));
    const comps = componentsOf(parts, day, eff);
    return {
      startTs,
      endTs,
      span: Math.round((endTs - startTs) / 1000),
      eff: Math.round(eff),
      components: comps.list,
      items: itemsOfSpans(island),
      share: comps.share,
      state: idx === groups.length - 1 ? 'open' : 'closed',
    };
  });

  const open = opens.length ? opens[opens.length - 1] : null;
  return {
    open,
    opens,
    spans,
    tailRecords: tail.length,
  };
}

/**
 * 计算在线层起点：优先使用块尾，无块时退回 settledUntil。
 *
 * 不能取两者最大值：settledUntil 晚于快照块时（定稿已推进、快照尚未写入），
 * 从 settledUntil 起算会遗漏块尾到 settledUntil 之间的记录。
 * 重叠段由调用方过滤。
 */
export function liveStartOf(lastBlockEnd, settledUntil) {
  return Number(lastBlockEnd) || Number(settledUntil) || 0;
}

/**
 * 块尾落后自检：块尾应跟到最后一次能形成块的活动。
 *
 * 不能使用原始记录的最后输入时刻：Foxus 自身窗口、桌面与锁屏同样会刷新 idle_s，
 * 但不形成块，用于比较会产生误报。调用方传入 build() 过滤后的 spans 末端
 * （见 server 的 dayView）。
 *
 * @param lastActiveTs 最后一次能形成块的活动结束时刻（毫秒，0 表示未知）
 * @returns {{ lastActiveTs: number, tailEnd: number, lagMs: number }}
 *          lagMs 大于 0 表示块尾落后。
 */
export function tailLagOf(blocks, lastActiveTs) {
  const active = Number(lastActiveTs) || 0;
  const tailEnd = (blocks || []).reduce((a, b) => Math.max(a, Number(b.endTs) || 0), 0);
  return { lastActiveTs: active, tailEnd, lagMs: active - tailEnd };
}
