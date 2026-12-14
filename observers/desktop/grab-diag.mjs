// ============================================================================
//  小程序开屏广告命中账
//
//  仅记录小程序窗口捕获开屏广告的事件（ad 为 1），每次命中一行，
//  包含小程序名称、抓屏路径、读取字数与耗时分段。
//  正常抓屏不记录，也不包含屏幕原文；正常抓屏的排查见抽样流水与 AI 总账。
//
//  广告命中是本次不判定、稍后重抓的起点，问题复盘依赖该账
//  （该重抓未重抓、广告持续命中、判定延迟）。
//
//  字段规范（dev/数据字段总表.md 第 0.2 节）：行写入时刻使用 writtenAt 与 t，
//  不使用 ts；其余字段恒写，无值时写空值。
//
//  保留期为 30 天，启动时清理一次；文件较小，可整份读写。
//  每次广告命中一行，每天数条。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';

export const GRAB_DIAG_FILE = dataPath('observers/desktop/grab-diag.jsonl');
export const GRAB_DIAG_KEEP_DAYS = 30;

/** 返回本地时间字符串（YYYY-MM-DD HH:mm:ss），清理时按 writtenAt 判断。 */
function stamp(ms) {
  const d = new Date(Number(ms) || Date.now());
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/**
 * 记录一行小程序开屏广告命中。
 * @param app/title  窗口所属程序与标题
 * @param receipt    抓屏脚本的控制台回执（包含分段信息）
 * @param textLen    本次读取的字数
 * @param ok/via     脚本上报的成功状态与抓屏路径（uia 或 ocr）
 * @param extra      { ad, ms, uiaMs, shotMs, ocrMs }
 *
 * 仅在 ad 为 1 时写入，正常抓屏不记入本账。
 */
export function logGrab(app, title, receipt, textLen, ok, via, extra = {}) {
  try {
    if (!(Number(extra.ad) > 0)) return;
    const now = Date.now();
    const row = {
      t: stamp(now), writtenAt: now,
      app: String(app || ''), title: String(title || '').slice(0, 60),
      ok: !!ok, via: String(via || ''), chars: Number(textLen) || 0,
      ad: 1,
      // 广告文案摘要（字段名 AdContent）：命中标志附近的文本，最多 60 字。
      // 恒写，无摘要时写空串（见 dev/数据字段总表.md 第 0.1 节）。
      AdContent: String(extra.adContent || '').slice(0, 60),
      ms: Number(extra.ms) || 0, uia: Number(extra.uiaMs) || 0,
      shot: Number(extra.shotMs) || 0, ocr: Number(extra.ocrMs) || 0,
      // 回执原文（最多 180 字）：分段与失败原因均在其中，便于排查。
      receipt: String(receipt || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    };
    fs.appendFileSync(GRAB_DIAG_FILE, JSON.stringify(row) + '\n');
  } catch { /* 记账失败不影响判定 */ }
}

/** 启动时清理超过保留期的记录。 */
export function pruneGrabDiag() {
  try {
    if (!fs.existsSync(GRAB_DIAG_FILE)) return;
    const cut = Date.now() - GRAB_DIAG_KEEP_DAYS * 86400000;
    const keep = fs.readFileSync(GRAB_DIAG_FILE, 'utf8').split('\n').filter(l => {
      if (!l.trim()) return false;
      try {
        const r = JSON.parse(l);
        return (Number(r.writtenAt) || 0) >= cut;
      } catch { return false; }
    });
    fs.writeFileSync(GRAB_DIAG_FILE, keep.length ? keep.join('\n') + '\n' : '');
  } catch { /* 清理失败时跳过 */ }
}

// 服务启动（模块加载）时清理一次，与 grab-host.mjs 的内存账口径一致。
pruneGrabDiag();
