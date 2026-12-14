// ============================================================================
//  遮罩渲染耗时账：记录窗口显示到页面绘制完成的耗时。
//
//  该账补齐判定链路的最后一环：此前等待门槛、抓屏与模型三环已有统计，
//  缺少判定为拦截到遮罩实际显示的耗时。原记录仅写临时诊断文件，页面无法读取。
//
//  写入方为外壳（app/main.mjs）：渲染在 Electron 侧完成（窗口显示与页面绘制），
//  外壳计算后通过 POST 请求提交（见 /api/mask-render）。
//
//  存储为按天的 JSONL（mask-render/YYYY-MM-DD.jsonl），保留 RENDER_KEEP_DAYS 天。
//  记录不包含屏幕内容，仅含时间戳与毫秒数。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { stamp } from '../../shared/stamp.mjs';

const DIR = dataPath('observers/desktop/mask-render');
export const RENDER_KEEP_DAYS = 30;

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/** 记录一条渲染耗时；写入失败时仅输出日志，不影响遮罩。 */
export function recordRender(ts, ms) {
  try {
    const t = Number(ts) || Date.now();
    const row = { t: stamp(t), ts: t, ms: Math.max(0, Math.round(Number(ms) || 0)) };
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(path.join(DIR, dayOf(t) + '.jsonl'), JSON.stringify(row) + '\n', 'utf8');
    return row;
  } catch (e) {
    console.log('  [渲染账] 这一条没记上：' + ((e && e.message) || e));
    return null;
  }
}

/** 读取指定日期的记录，按时间正序排列。 */
export function readRenderOfDay(day) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return [];
    const f = path.join(DIR, day + '.jsonl');
    return fs.readFileSync(f, 'utf8').split('\n')
      .filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  } catch { return []; }
}

/** 删除超过保留期的文件，启动时执行一次。 */
export function pruneRender(keepDays = RENDER_KEEP_DAYS) {
  try {
    const cutoff = Date.now() - keepDays * 86400000;
    for (const f of fs.readdirSync(DIR)) {
      if (!f.endsWith('.jsonl')) continue;
      const t = Date.parse(f.slice(0, -6) + 'T00:00:00');
      if (Number.isFinite(t) && t < cutoff) fs.unlinkSync(path.join(DIR, f));
    }
  } catch { /* 目录不存在或删除失败时跳过 */ }
}
