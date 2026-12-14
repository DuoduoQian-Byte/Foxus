// ============================================================================
//  异常流水：记录每次未获得可用结论的模型调用及其提示词。
//
//  现有账本无法回答「当时具体哪里出错」：
//    · shared/usage.json 仅记录当天失败次数与一条 lastNote，
//      该字段每次失败覆盖上一次，一天多次失败时只能看到最后一次；
//    · observers/desktop/samples/ 仅记录内容抽样档位的原因。
//    此外，「模型返回内容但不符合要求」不计为失败：
//    callModel 在接口返回 200 时记为成功，解析由调用方执行，解析失败不计入用量账。
//    因此复盘页的失败次数仅反映连接失败。
//
//  记录内容：时间、档位、失败类型、模型名、错误原文、提示词全文与模型原话。
//  与另外两本账仅记录 60 字屏幕文字的取舍不同，本账本按单独要求记录提示词全文。
//  提示词包含窗口标题与 OCR 文字，因此该目录必须位于 .gitignore 中（见 shared/.gitignore）。
//  截图仍不落盘：base64 数据单次数 MB 且最为敏感，
//  在提示词中以占位行替代。
//
//  形态为按天一个 JSONL（shared/errors/YYYY-MM-DD.jsonl），一行一次失败，
//  保留 ERROR_KEEP_DAYS 天，超期文件在启动时删除。
//
//  失败类型（stage，面板按此分组）：
//    net      请求未发出（网络中断或超时）
//    http     接口返回错误状态码，或返回内容不是 JSON
//    empty    接口返回 200，但模型未返回任何内容
//    parse    模型返回内容，但无法解析所需结构
//    partial  结构解析成功，但存在空条目（模型漏答）
//    live     非模型失败：在线层装配或裁剪异常，表现为时间线缺少一段
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { stamp } from './stamp.mjs';
import { dataPath } from './paths.mjs';

const DIR = dataPath('shared/errors');
export const ERROR_KEEP_DAYS = 30;
const DAY_MAX = 200;             // 单日记录上限（网络中断时的兜底，超出后记一行汇总）
const MSG_MAX = 8000;            // 单条消息保留长度上限
const TOTAL_MAX = 16000;         // 单条记录的提示词总量上限（超出时从后往前截断并标注）
const REPLY_MAX = 8000;          // 模型原话保留长度上限
const THINK_MAX = 2000;          // 思维链保留长度（仅保留开头，用于确认是否仅输出思考）
const ERR_MAX = 500;             // 错误原文长度上限

function dayOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

const clean = (s, n) => String(s == null ? '' : s).replace(/\r/g, '').trim().slice(0, n);

/**
 * 将一次调用的 messages 转换为可落盘的形态。
 *
 * 图片一律不落盘：data URL 单次数 MB 且为屏幕内容本身，仅保留一行占位，
 * 用于说明该次调用包含截图。
 * ai-client 的内存缓冲直接导入该函数，两者使用同一口径。
 */
export function slimMessages(messages = []) {
  const out = [];
  let budget = TOTAL_MAX;
  for (const m of messages) {
    if (!m) continue;
    let text;
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.map(part => {
        if (!part) return '';
        if (part.type === 'text') return String(part.text || '');
        if (part.type === 'image_url') return '（这里是一张截图，没存进来）';
        return '';
      }).join('\n');
    } else text = String(m.content || '');

    text = String(text).replace(/\r/g, '');
    if (text.length > MSG_MAX || text.length > budget) {
      const keep = Math.max(0, Math.min(MSG_MAX, budget));
      const cut = text.length - keep;
      text = text.slice(0, keep) + '\n…（后面还有 ' + cut + ' 字没存）';
    }
    budget -= Math.min(text.length, MSG_MAX);
    out.push({ role: clean(m.role, 16), text });
    if (budget <= 0) { out.push({ role: '', text: '…（这条记录里的提示词已达上限，其余消息没存）' }); break; }
  }
  return out;
}

function loadDay(day) {
  try {
    const f = path.join(DIR, day + '.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/**
 * 记录一次失败。
 *
 * @param kind  调用档位，与用量账使用同一套值：block / coarse / deepen / sample /
 *              vision / appeal / apx-img / page
 * @param stage 失败类型：'net' | 'http' | 'empty' | 'parse' | 'partial'（见文件头）
 * @param msgs  本次发送的 messages（原样传入，压缩与去图在此处执行）
 * @param called callModel 的返回对象（需包含 text / thinking / error / finishReason）
 * @param o      { model, ms, err, note }，err 缺省时取 called.error
 * @returns 落盘记录，写入失败时返回 null
 *
 * 写入失败仅记录日志，不影响判定本身（同 recordSample）。
 */
export function recordError(kind, stage, msgs = [], called = null, o = {}) {
  try {
    const ts = Number(o.ts) || Date.now();
    // 按调用发生的日期分文件：重判历史日时记入今天。
    const day = dayOf(ts);
    fs.mkdirSync(DIR, { recursive: true });
    const file = path.join(DIR, day + '.jsonl');

    // 单日条数上限：网络中断时窗口判定单日可能失败数百次，逐条记录会使文件过大。
    // 超出后仅记录一行汇总，发生次数保留在该行中。
    let prior = 0;
    try { prior = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).length; } catch { /* 文件尚不存在 */ }
    if (prior >= DAY_MAX) {
      if (prior === DAY_MAX) {
        const rec = { ts, kind: '', stage: 'muted', err: '今天的异常已达上限（' + DAY_MAX
          + ' 条），后面的不再逐条记。上面那些足以看出问题。' };
        fs.appendFileSync(file, JSON.stringify({ t: stamp(rec.ts), ...rec }) + '\n', 'utf8');
      }
      return null;
    }

    const c = called || {};
    const rec = {
      ts,
      kind: clean(kind, 16),
      // 来源：异常记录页按 桌面 / 浏览器 / Day / 申诉 筛选。
      // 调用方未传时按 kind 计算后落盘（恒写，读端不再回退）。
      source: clean(o.source || '', 16) || sourceOfKind(kind),
      // 关联的 AI 总账调用 id，用于跳转至当时的提示词与模型原话。
      cid: clean(o.cid || '', 40),
      stage: clean(stage, 16),
      model: clean(o.model || '', 80),
      ms: (typeof o.ms === 'number' && Number.isFinite(o.ms)) ? Math.round(o.ms) : null,
      err: clean(o.err || c.error || '', ERR_MAX),
      note: clean(o.note, 300),
      finish: clean(c.finishReason, 40),
      reply: clean(c.text, REPLY_MAX),
      thinking: clean(c.thinking, THINK_MAX),
      messages: slimMessages(msgs),
    };
    fs.appendFileSync(file, JSON.stringify({ t: stamp(rec.ts), ...rec }) + '\n', 'utf8');
    return rec;
  } catch (e) {
    console.log('  [异常流水] 这一条没记上：' + ((e && e.message) || e));
    return null;
  }
}

/** 读取某日异常流水（按时间倒序），文件不存在时返回空数组。 */
export function readErrorsOfDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return [];
  return loadDay(day)
    .map(r => ({ ...r }))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

/**
 * 返回档位对应的来源，异常记录页据此筛选。
 * 写入时用于补写 source，读端不再按 kind 计算。
 */
export function sourceOfKind(kind) {
  const k = String(kind || '');
  if (k === 'appeal' || k === 'apx-img') return '申诉';
  if (['coarse', 'title', 'deepen', 'sample', 'vision', 'window'].includes(k)) return '桌面';
  if (['page', 'site', 'site-kind', 'tool-site'].includes(k)) return '浏览器';
  // block / block-name / activity-name / window-name / v2-rerun 属于 Day 判块链路
  return 'Day';
}

/** 返回存在异常记录的日期（倒序），供面板「查看日期」下拉使用。
 * 判据为可读取到记录，而非文件名或文件大小：空文件与仅含空行的文件不计入，
 * 日历与前后按钮仅跳转至有记录的日期。 */
export function errorDays() {
  try {
    return fs.readdirSync(DIR)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => f.slice(0, -6))
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && loadDay(d).length > 0)
      .sort()
      .reverse();
  } catch { return []; }
}

/** 删除超期文件，启动时执行一次。 */
export function pruneErrors(keepDays = ERROR_KEEP_DAYS) {
  try {
    const cutoff = Date.now() - keepDays * 86400000;
    for (const f of fs.readdirSync(DIR)) {
      if (!f.endsWith('.jsonl')) continue;
      const t = Date.parse(f.slice(0, -6) + 'T00:00:00');
      if (Number.isFinite(t) && t < cutoff) fs.unlinkSync(path.join(DIR, f));
    }
  } catch { /* 目录不存在或删除失败时忽略 */ }
}
