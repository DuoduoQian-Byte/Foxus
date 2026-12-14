// ============================================================================
//  网页访问段（web visit）
//
//  每行为一次连续前台网页访问的一段，由扩展的 500 毫秒状态机产生：
//    · 进入前台（可见且有焦点）时开始一段；
//    · 离开前台、切换 URL 或心跳（60 秒）时结算一段；
//    · 同一次访问被心跳切分的多行共用 visitId，seq 递增，final 为 1 表示实际结束。
//
//  与 web-spans.jsonl 的区别：
//    · 网页片段为页面可见期间的行为证据（停留、滚动、搜索），由页面自行计时；
//    · 网页访问段为前台页面区间，供 Day 归属情节使用，不记录滚动与搜索。
//
//  本文件仅负责采集：时间、身份、切段信息、结论快照与站点类别快照（siteKind）。
//  其余派生字段在 Day 消费时计算（见 dev/archive/2026-11-15-计划.md）。
//
//  字段命名见 dev/数据字段总表.md；startAt 与 leaveTs 为 Unix 毫秒，t 为格式化后的 startAt。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

export const VISIT_FILE = 'web-visits.jsonl';


// 浏览器进程名与原始记录的 app 字段口径一致：仅进程名，不含扩展名，全部小写。
// 旧记录缺少该字段时，读写两侧补充默认值。
// 默认值仅适用于旧记录；新记录由扩展后台根据 navigator.userAgent 识别并上报
// （见 background.js 的 browserProcName）。
export const DEFAULT_VISIT_APP = 'msedge';

const dayOf = ts => {
  const d = new Date(Number(ts) || 0);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const fmtTime = ts => {
  const d = new Date(Number(ts) || 0);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

/** 将扩展上报的访问段整理为落盘格式；字段缺失或时间不合法时拒绝。 */
export function normalizeVisit(raw) {
  if (!raw || typeof raw !== 'object') return { error: '不是一个对象' };
  // startAt 为段起点；writtenAt 为行写入时刻。
  const startAt = Number(raw.startAt);
  const leaveTs = Number(raw.leaveTs);
  if (!Number.isFinite(startAt) || !Number.isFinite(leaveTs)) {
    return { error: 'startAt / leaveTs 必须是数字（Unix 毫秒）' };
  }
  if (leaveTs <= startAt) return { error: 'leaveTs 必须晚于 startAt' };
  // 新客户端提供 writtenAt；旧客户端缺失时与段起点相同。
  const writtenAt = Number(raw.writtenAt) || startAt;
  const url = clean(raw.url, 300);
  const host = clean(raw.host, 200).toLowerCase()
    || (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
  // host 允许为空：file:// 的 URL 没有 hostname，chrome:// 与 edge:// 的 hostname
  // 也不是普通域名。匹配以 url 为主，host 仅作辅助。
  if (!url) return { error: 'url 不能为空' };
  const visitId = clean(raw.visitId, 80);
  if (!visitId) return { error: 'visitId 不能为空' };
  const seq = Math.max(0, Math.floor(Number(raw.seq) || 0));
  if (seq < 1) return { error: 'seq 必须从 1 起' };
  const visit = {
    t: fmtTime(writtenAt),
    // startAt 为该段进入前台的时刻；writtenAt 为该行写入文件的时刻。
    startAt,
    writtenAt,
    leaveTs,
    visitId,
    seq,
    app: clean(raw.app, 40) || DEFAULT_VISIT_APP,
    title: clean(raw.title, 500),
    // 站点类别快照；缺失时留空，不做回推。
    siteKind: clean(raw.siteKind, 16),
    url,
    host,
    final: raw.final === 1 || raw.final === true ? 1 : 0,
    // 结论快照；扩展未提供时留空，由服务端补充 none、no-verdict 或 neutral。
    pageAction: ['pass', 'mask', 'mask-release'].includes(raw.pageAction) ? raw.pageAction : '',
    // 需先判断 null：Number(null) 为 0，否则没有分数会被写成 0。
    pageD: raw.pageD == null || raw.pageD === '' ? null
      : (Number.isFinite(Number(raw.pageD)) ? Math.max(0, Math.min(1, Number(raw.pageD))) : null),
    pageC: raw.pageC == null || raw.pageC === '' ? null
      : (Number.isFinite(Number(raw.pageC)) ? Math.max(0, Math.min(1, Number(raw.pageC))) : null),
    pageWhy: clean(raw.pageWhy, 30),
    // 本次结论生效的时刻。
    decidedAt: Math.max(0, Number(raw.decidedAt) || 0),
    // 转译结果：由 enrichVisit 计算，appendVisits 再次执行 normalize 时须一并传入，
    // 否则会重新推导为不同值（无结论会被误算为无内容）。
    basis: clean(raw.basis, 20),
    basisWhy: clean(raw.basisWhy, 40),
    // 依据事实：扩展提供时原样透传，enrichVisit 据此重新构造并计算。
    // 缺少 basisTrace 时写 null，字段恒写。
    basisTrace: (raw.basisTrace && typeof raw.basisTrace === 'object' && !Array.isArray(raw.basisTrace))
      ? raw.basisTrace : null,
  };
  return { visit };
}

function fileFor(dir, day) {
  return path.join(dir, day + '-' + VISIT_FILE);
}

// 去重：扩展重试与后台重发会导致同一段重复上报。
const recentKeys = new Set();
const RECENT_MAX = 5000;
const keyOf = v => v.visitId + '|' + v.seq;

export function appendVisits(dir, list) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const byDay = new Map();
  let skipped = 0;
  for (const raw of list || []) {
    const { visit, error } = normalizeVisit(raw);
    if (error) { skipped++; continue; }
    const k = keyOf(visit);
    if (recentKeys.has(k)) { skipped++; continue; }
    recentKeys.add(k);
    while (recentKeys.size > RECENT_MAX) recentKeys.delete(recentKeys.values().next().value);
    // pageWhy 仅为转译输入，不落盘；存储层仅保存 basis 与 basisWhy，与判定行口径一致。
    const { pageWhy, ...out } = visit;
    // 入库前 enrichVisit 已计算 basis；直接写盘的开发工具缺少该步骤，依据留空。
    out.basis = visit.basis || ''; out.basisWhy = visit.basisWhy || '';
    const day = dayOf(out.startAt);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(JSON.stringify(out));
  }
  let written = 0;
  for (const [day, lines] of byDay) {
    fs.appendFileSync(fileFor(dir, day), lines.join('\n') + '\n', 'utf8');
    written += lines.length;
  }
  return { written, skipped };
}

// 读取：按文件修改时间缓存。
let readCache = { sig: '', byDay: new Map() };
export function readVisits(dir, day) {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => f.endsWith(VISIT_FILE)).sort();
  const sig = files.map(f => f + ':' + fs.statSync(path.join(dir, f)).mtimeMs).join(',');
  if (sig !== readCache.sig) {
    const byDay = new Map();
    for (const f of files) {
      const dayKey = f.slice(0, 10);
      const rows = [];
      for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          rows.push(r);
        } catch { /* 解析失败的行跳过 */ }
      }
      byDay.set(dayKey, rows);
    }
    readCache = { sig, byDay };
  }
  return readCache.byDay.get(day) || [];
}
