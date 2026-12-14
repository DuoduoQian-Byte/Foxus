// ============================================================================
//  内容抽样流水：记录每次抓屏或读屏。
//
//  抽样记录此前不落盘，页面仅显示内存会话表（最多 8 行，每行显示最近一次），
//  会话 15 分钟未出现即丢弃，服务重启后清空，无法用于复盘。
//
//  存储内容：
//    · 不保存屏幕原文，仅保存前 60 字（text），可辨认当时内容且限制留存范围；
//    · 保存结论句（r），用于复盘判定依据。
//
//  存储形态为按天的 JSONL（samples/YYYY-MM-DD.jsonl），每行一次抽样。
//  保留期跟随明细证据保留期（retentionDays），超期文件在启动时删除。
//  两份流水分别存放，互不混合。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { stamp } from '../../shared/stamp.mjs';

const DIR = dataPath('observers/desktop/samples');
// 抽样流水跟随明细证据保留期；此值仅为无参调用时的兜底。
export const SAMPLE_KEEP_DAYS = 30;
const TEXT_MAX = 60;             // 保存内容的长度上限

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

// 资格门的跳过不记录，此处为写入端兜底：不满足抽样条件的未执行记录不会写入。
// skip-cap 不在此列：读图额度用尽属于已进入抽样后取消，需要记录。
const GATE_SKIP_CODES = new Set(['skip-self', 'skip-browser', 'skip-wechat', 'skip-rule', 'skip-pass']);

/**
 * 记录一条抽样。
 *
 * @param row.status  VALID、INVALID 或 NOT_RUN（结果仅三值）
 *                    资格门的跳过不记录（自身、浏览器、微信、命中规则、配额、临时放行）。
 *                    NOT_RUN 表示已进入抽样但当场取消
 *                    （禁止截图名单、窗口已切换、开屏广告、读图配额用尽）。
 *                    EVENT（会话起点）已停止写入，历史行已清理，读取端保留映射作为兜底。
 *                    历史行的 CHECK_SUCCESS、CHECK_NO_TEXT、CHECK_FAILED、
 *                    CHECK_CANCEL、CHECK_SKIP 与 SESSION_START 由读取端映射，
 *                    本文件不修改旧行。
 * @param row.code    原因代码键，界面 REASON_CODES 为唯一文案表；有效行为空串。
 *                    写入端仅写键，不写中文。
 * @param row.detail  原因细节，仅用于 tooltip，不参与聚合；缺失时写空串。
 * @param row.manual  历史字段：手动抽样已删除，新记录不再写入；
 *                    旧记录中 true 表示手动抽一次，读取端仍识别。
 * 写入失败时仅输出日志，记账失败不影响抽样。
 */
export function recordSample(row = {}) {
  try {
    // 资格门跳过不记录（见 GATE_SKIP_CODES 的说明）。
    if (row.status === 'NOT_RUN' && GATE_SKIP_CODES.has(String(row.code || ''))) return null;
    const rec = {
      t: stamp(row.ts),   // 本地可读时间（见 shared/stamp.mjs）
      ts: Number(row.ts) || Date.now(),
      app: clean(row.app, 40),
      cls: clean(row.cls, 80),
      title: clean(row.title, 80),
      key: String(row.key || '').slice(0, 300),   // 细缓存键，界面据此回查缓存
      status: clean(row.status, 24),
      by: clean(row.by, 16),        // sample 表示读到文字，vision 表示读图
      via: clean(row.via, 8),       // uia 表示读控件树，ocr 表示截图与本机 OCR
      d: (typeof row.d === 'number') ? row.d : null,
      c: (typeof row.c === 'number') ? row.c : null,
      r: clean(row.r, 120),         // 模型给出的理由，仅有效行有值
      text: clean(row.text, TEXT_MAX),   // 读取内容的前 60 字，不保存原文
      // 原因使用代码键（写入端仅写键，中文位于界面唯一文案表）；
      // 阈值、配额计数与 HRESULT 等细节写入 detail，仅用于 tooltip，不参与聚合。
      // 旧字段 why 已停止写入，历史记录仍可读取。
      code: clean(row.code, 32),
      detail: clean(row.detail, 160),
      // ── 失败现场 ──────────────────────────────────
      // 三个字段分别记录窗口句柄、抓屏后的前台窗口与窗口状态，用于复盘失败原因。
      // 成功与失败均记录，便于对比差异。
      hwnd: Math.max(0, Math.round(Number(row.hwnd) || 0)),   // 被抽样窗口的句柄，仅用于诊断
      fg: Math.max(0, Math.round(Number(row.fg) || 0)),       // 抓屏后的前台窗口
      seen: clean(row.seen, 120),   // 被抽样窗口的状态：可见、最小化、矩形或无法查询
      // 抓屏时该进程下的全部顶层窗口（可见窗口在前），排除输入法助手进程。
      // 用于核对脚本报告的「没有可见窗口」，无需停机运行探针。
      wins: clean(row.wins, 500),
      // 按句柄抓屏的试运行结果：默认路径遍历顶层窗口清单，部分窗口不在清单中；
      // 本字段记录改为按句柄抓屏的结果。当前仅记录，判定仍使用原路径。
      byHwnd: clean(row.byHwnd, 160),
      // 抓屏阶段耗时（毫秒）。
      // 按句柄抓屏失败后重试按清单抓屏时，两次耗时均计入该值。
      grabMs: Math.max(0, Math.round(Number(row.grabMs) || 0)),
      // 抓屏阶段分段记录：
      //     · innerMs 脚本内部总耗时（以下三项之和及少量开销）；脚本外耗时即 PowerShell 启停，
      //       等于 grabMs 减 innerMs；
      //     · uiaMs 读取控件树耗时（UIA 路径）；
      //     · shotMs 窗口截图耗时；
      //     · ocrMs 本机文字识别耗时（OCR 路径）。
      // 旧回执缺少这些字段时读为 0，页面显示为占位符。
      innerMs: Math.max(0, Math.round(Number(row.innerMs) || 0)),
      uiaMs: Math.max(0, Math.round(Number(row.uiaMs) || 0)),
      shotMs: Math.max(0, Math.round(Number(row.shotMs) || 0)),
      ocrMs: Math.max(0, Math.round(Number(row.ocrMs) || 0)),
      // 单独记录本次失败是否用尽配额：配额用尽后不再产生新记录，
      // 需要该字段说明后续停止抽样的原因。
      halt: !!row.halt,
      activeS: Math.max(0, Math.round(Number(row.activeS) || 0)),  // 抽样时的连续活跃秒数（按进度计算）
      // 本次连续停留时长，以及其中承接上次进度的部分（会话重置时累计活跃不从 0 起算）
      ownS: Math.max(0, Math.round(Number(row.ownS) || 0)),
      carriedS: Math.max(0, Math.round(Number(row.carriedS) || 0)),
      nth: Math.max(0, Math.round(Number(row.nth) || 0)),          // 该窗口本轮会话中的抽样序号
      // ── 诊断行专用：记录本次采样的实际前台窗口 ──────────────────
      // CHECK_SKIP 记录此前仅保存跟踪会话（app、cls 与 title），而微信主窗口、
      // 无前台窗口与 Foxus 自身的提前返回发生在会话更新之前，
      // 导致记录中出现会话与原因不一致。当前分别记录会话与实际前台窗口，
      // 未采集到时写空串。
      nowApp: clean(row.nowApp, 40),
      nowCls: clean(row.nowCls, 80),
      nowTitle: clean(row.nowTitle, 80),
    };
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(path.join(DIR, dayOf(rec.ts) + '.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  } catch (e) {
    console.log('  [抽样] 这一条没记上：' + ((e && e.message) || e));
    return null;
  }
}

/** 读取指定日期的抽样流水，按时间倒序；文件不存在时返回空数组。 */
export function readSamplesOfDay(day) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return [];
    const f = path.join(DIR, day + '.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n')
      .filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  } catch { return []; }
}

/**
 * 返回存在抽样流水的日期，按倒序排列。
 * 供界面日期下拉使用，仅列出有记录的日期，不固定为最近七天。
 */
export function sampleDays() {
  try {
    return fs.readdirSync(DIR)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => f.slice(0, -6))
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse();
  } catch { return []; }
}

/** 删除超过保留期的抽样流水文件，启动时执行一次。 */
export function pruneSamples(keepDays = SAMPLE_KEEP_DAYS) {
  try {
    const cutoff = Date.now() - keepDays * 86400000;
    for (const f of fs.readdirSync(DIR)) {
      if (!f.endsWith('.jsonl')) continue;
      const t = Date.parse(f.slice(0, -6) + 'T00:00:00');
      if (Number.isFinite(t) && t < cutoff) fs.unlinkSync(path.join(DIR, f));
    }
  } catch { /* 目录不存在或删除失败时跳过 */ }
}
