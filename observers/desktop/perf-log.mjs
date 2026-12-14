// ============================================================================
//  性能账：按天汇总耗时，永久保留。
//
//  判定链路拆分为等待门槛、抓屏、模型与渲染四段并分别计时。
//  明细记录保存在 samples 中，仅保留 30 天；跨月趋势与改动效果需要长期数据，
//  因此另设本账。
//
//  分工：
//    · samples：逐次明细（含屏幕文字前 60 字），保留 30 天，用于单次排查；
//    · perf.jsonl：逐天汇总（不含屏幕内容），永久保留，用于查看趋势。
//    单文件、每天一行、追加写入，每天数十至数百字节。
//
//  该账仅保存数字（次数、耗时与原因标签），不含屏幕内容，因此可永久保留。
//
//  存储为单文件 JSONL（observers/desktop/perf.jsonl），不按天分文件：
//  每天仅一行，分文件会使趋势数据碎片化。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { readSamplesOfDay } from './sample-log.mjs';

const FILE = dataPath('observers/desktop/perf.jsonl');

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/** 计算分位数；数组无需预先排序，空数组返回 null。 */
function pct(list, p) {
  const a = list.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  // 使用最近秩取法，不做插值：耗时数据插入小数没有实际意义，
  // 需要的是最慢若干次的实际值。
  const i = Math.min(a.length - 1, Math.max(0, Math.ceil(p / 100 * a.length) - 1));
  return a[i];
}

/** 返回一组耗时的统计值（数量、p50、p90 与最大值），无数据时为 null。 */
function spread(list) {
  const a = list.filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!a.length) return { n: 0, p50: null, p90: null, max: null };
  return { n: a.length, p50: pct(a, 50), p90: pct(a, 90), max: Math.max(...a) };
}

/**
 * 将指定日期的抽样流水聚合为一行。
 *
 * 仅聚合实际执行抓屏的记录（CHECK_SUCCESS、CHECK_NO_TEXT 与 CHECK_FAILED）；
 * CHECK_SKIP 与 SESSION_START 为诊断行，耗时字段为 0，计入会拉低中位数。
 */
export function summarizeDay(day) {
  const all = readSamplesOfDay(day);
  // 同时识别新旧两套状态，历史记录照常统计。
  const ran = all.filter(r => r.status === 'VALID' || r.status === 'INVALID'
                           || r.status === 'CHECK_SUCCESS' || r.status === 'CHECK_NO_TEXT'
                           || r.status === 'CHECK_FAILED');
  const skipped = all.filter(r => r.status === 'NOT_RUN' || r.status === 'CHECK_SKIP');

  // 未执行记录按代码键分组；历史记录缺少键时退回按 why 中括号前的内容分组。
  // 阈值与计数等细节不参与分组，否则同一原因会被拆分为多个组。
  const byReason = {};
  for (const r of skipped) {
    const k = r.code || String(r.why || '?').split('（')[0].slice(0, 40);
    byReason[k] = (byReason[k] || 0) + 1;
  }

  // grabMs 与 innerMs 之差为 PowerShell 启停耗时；逐条计算后再取分位数，
  // 不能直接用两个分位数相减，二者并非同一组样本。
  const psList = ran.filter(r => r.grabMs > 0 && r.innerMs > 0).map(r => r.grabMs - r.innerMs);

  return {
    day,
    // 汇总对应日期与计算时刻
    ts: Date.now(),
    n: { total: all.length, ran: ran.length, skipped: skipped.length },
    status: {
      ok: all.filter(r => r.status === 'CHECK_SUCCESS'
                       || (r.status === 'VALID' && r.by !== 'vision')).length,
      vision: all.filter(r => r.status === 'CHECK_NO_TEXT'
                          || (r.status === 'VALID' && r.by === 'vision')).length,
      fail: all.filter(r => r.status === 'CHECK_FAILED' || r.status === 'INVALID').length,
    },
    // 抓屏阶段：总时长与三段耗时（UIA 控件树、截图、本机 OCR）及启停耗时
    grab: spread(ran.map(r => r.grabMs)),
    grabUia: spread(ran.map(r => r.uiaMs)),
    grabShot: spread(ran.map(r => r.shotMs)),
    grabOcr: spread(ran.map(r => r.ocrMs)),
    grabPs: spread(psList),
    // 模型阶段
    model: spread(ran.map(r => r.ms)),
    // 未执行的抽样按原因分组，用于说明耗时构成
    skippedBy: byReason,
  };
}

/** 返回已记录的日期集合。 */
function recordedDays() {
  try {
    return new Set(fs.readFileSync(FILE, 'utf8').split('\n')
      .filter(l => l.trim())
      .map(l => { try { return JSON.parse(l).day; } catch { return null; } })
      .filter(Boolean));
  } catch { return new Set(); }
}

/**
 * 将已结束日期的数据汇总为一行写入；重复调用不会重复写入。
 *
 * 调用时机为每轮采样 tick，内部判断日期是否变化，避免额外的跨天定时器，
 * 服务重启后同样能够补记。
 * 仅记录昨天：当天数据尚未完整，次日会再次计算。
 * @returns {object|null} 写入成功时返回该行，未写入时返回 null
 */
export function rollPerf(now = Date.now()) {
  try {
    const y = new Date(now - 86400000);
    const day = dayOf(y.getTime());
    if (recordedDays().has(day)) return null;
    const row = summarizeDay(day);
    // 无记录日期不写入，避免在趋势图上形成无效数据点。
    if (!row.n.total) return null;
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(row) + '\n', 'utf8');
    console.log('  [性能账] ' + day + '　抽样 ' + row.n.ran + ' 次　抓屏 p50 '
      + (row.grab.p50 == null ? '—' : row.grab.p50 + 'ms') + '　模型 p50 '
      + (row.model.p50 == null ? '—' : row.model.p50 + 'ms'));
    return row;
  } catch (e) {
    console.log('  [性能账] 这一天的汇总没记上：' + ((e && e.message) || e));
    return null;
  }
}
