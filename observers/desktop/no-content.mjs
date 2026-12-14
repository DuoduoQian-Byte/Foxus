// ============================================================================
//  读不出内容账本：避免对同一程序反复抓屏
//
//  部分窗口（自绘界面、Flutter 或 Qt 类应用）抓屏后无法读出文字，读图亦无法得到结论，
//  而抽样在每个检查点都会重试，单次耗时 1 至 3 秒并产生一次模型调用。
//  会话内的计数器（sampling.mjs 的 fails 与 halted）无法覆盖该情况：
//  离开 8 秒后即为新会话，计数归零，会再次抓屏。
//
//  记录条件：已抓到屏幕，但无文字且读图无结论，即本次抓屏无效。
//  不记录以下情况（属于状态而非程序属性）：
//    · 抓屏脚本执行失败（窗口已关闭、最小化或锁屏）；
//    · 有文字但模型无返回，属于模型或网络问题；
//    · 当天读图配额用尽，属于当天停止读图而非无法读取。
//
//  有效期为 24 小时，过期后重新尝试。
//  该账本不参与类别判断与拦截决策，仅用于决定是否再次抓屏；
//  读不出内容不影响该程序的类别判定结果。
//
//  文件仅存储进程名与类名，不包含窗口标题与屏幕内容。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../shared/paths.mjs';
import { normApp } from '../../shared/app-name.mjs';

const FILE = dataPath('observers/desktop/no-content.json');
const TTL_MS = 24 * 3600 * 1000;   // 有效期 24 小时
const MAX_ROWS = 200;              // 条数上限，超出时删除最旧记录

/**
 * 账本键为进程名与类名的组合，与该程序能否读出内容的粒度一致。
 * 进程名统一转小写并去除扩展名：采集侧名称不含扩展名，
 * 缓存键与用户填写的名单可能包含，未归一化会使同一程序产生两条记录。
 */
export function ledgerKey(app, cls) {
  return normApp(app)
    + '\u0000' + String(cls || '').trim();
}

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return o && typeof o === 'object' && o.m && typeof o.m === 'object' ? o.m : {};
  } catch {
    return {};                      // 文件不存在或损坏时视为空账本
  }
}

function save(m) {
  try {
    fs.writeFileSync(FILE, JSON.stringify({ m }), 'utf8');
    return true;
  } catch (e) {
    // 写入失败仅输出日志，记账失败不影响抽样
    console.log('  [账本] 写不进去：' + ((e && e.message) || e));
    return false;
  }
}

/** 清理过期记录，每次写入前执行，条数较少。 */
function prune(m, now) {
  for (const [k, v] of Object.entries(m)) {
    if (!v || now - (v.at || 0) > TTL_MS) delete m[k];
  }
  const keys = Object.keys(m);
  if (keys.length > MAX_ROWS) {
    keys.sort((a, b) => (m[a].at || 0) - (m[b].at || 0));
    for (const k of keys.slice(0, keys.length - MAX_ROWS)) delete m[k];
  }
  return m;
}

/**
 * 返回该程序当前读不出内容的累计次数。
 * @returns { n, at, why } 无记录时返回 { n: 0, at: 0, why: '' }
 */
export function readNoContent(app, cls, now = Date.now()) {
  const m = load();
  const v = m[ledgerKey(app, cls)];
  if (!v || now - (v.at || 0) > TTL_MS) return { n: 0, at: 0, why: '' };
  return { n: v.n || 0, at: v.at || 0, why: v.why || '' };
}

/** 记录一次无效抓屏（已抓到屏幕但未读出可用内容）。 */
export function recordNoContent(app, cls, why = '', now = Date.now()) {
  const m = prune(load(), now);
  const k = ledgerKey(app, cls);
  const v = m[k];
  m[k] = {
    n: ((v && now - (v.at || 0) <= TTL_MS) ? (v.n || 0) : 0) + 1,
    at: now,
    why: String(why || '').slice(0, 60),
  };
  save(m);
  return m[k];
}

/**
 * 该程序恢复可读后清除记录；判据为本次实际读到内容（读出文字或读图得到结论）。
 */
export function clearNoContent(app, cls) {
  const m = load();
  const k = ledgerKey(app, cls);
  if (!(k in m)) return false;
  delete m[k];
  save(m);
  return true;
}

/** 列出全部有效记录，供「内容抽样」面板显示读不出内容的程序。 */
export function noContentList(now = Date.now()) {
  const m = load();
  return Object.entries(m)
    .filter(([, v]) => v && now - (v.at || 0) <= TTL_MS)
    .map(([k, v]) => {
      const [app, cls] = k.split('\u0000');
      return { app, cls, n: v.n || 0, at: v.at || 0, why: v.why || '' };
    })
    .sort((a, b) => b.n - a.n || b.at - a.at);
}
