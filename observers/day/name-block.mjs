// V2 的生产实现：为块生成概括名，并判断与相邻块是否为同一件事。
//
// 输入为已命名情节（V1 的产物），V2 不重新命名情节。
// 输出写入块标签：blockName（块名）、nameFrom 与 nameWhy（来源与驳回原因）、
// mergePrev 与 mergeNext（生成活动时据此合并相邻块）、nameShare（名称覆盖占比）。
//
// 调用计入 V2 日限额（settings.v2DailyCap），与 V1 分开统计。
// 达到上限、调用失败或校验不通过时退回规则名，块仍照常产出结论。
// 被驳回的块可单独重试一次，由 RETRY_ON 控制，默认关闭。

import { callModel } from '../../shared/ai-client.mjs';
import { usageKindsToday } from '../../shared/settings.mjs';
import { buildBlockMessages, parseBlocks, dominantIds } from './block-prompt.mjs';
// 规则名的页面口径：shared/activities.js 为 IIFE，import 一次后挂到 globalThis.Activities
// （依赖 activity-grouping.js 的分词，须先加载）。
// 标签中的规则名必须与页面显示使用同一算法，否则两处名称不一致。
import '../../shared/activity-grouping.js';
import '../../shared/activities.js';

const TIMEOUT_MS = 60000;

/* ── V2 定向重试 ───────────────────────────────────
 *
 * 对被驳回的块单独发起一次请求，在 user 消息中追加上次驳回原因与本块允许编号。
 * 仅重试可通过局部修改修正的类别：多写或漏写编号、未写编号、未体现第二成分。
 * width、top1 与 cover 不重试：长度与遗漏最大成分通常不是措辞问题，重试只会增加调用。
 *
 * 重试仍不合格时沿用第一轮结果，规则以 pickBlockName 为准
 * （hit 不正确时使用规则名；hit 正确但宽度或覆盖不合格时取较短者）。
 * RETRY_ON 当前关闭，观察自然判块结果后再启用。
 */
const RETRY_ON = false;
const RETRYABLE = new Set(['extra', 'miss', 'top2', 'nohit']);

// 主导集合的唯一实现位于 block-prompt，此处转出以保持既有 import 可用。
export { dominantIds };

// ── 显示宽度（汉字与全角字符计 2 格，其余计 1 格，与限额管理口径一致）─────────
const charWidth = ch => {
  const cp = ch.codePointAt(0);
  return ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF)
    || (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF)
    || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFF60)
    || (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x1F300 && cp <= 0x1FAFF)) ? 2 : 1;
};
const displayWidth = s => [...String(s || '')].reduce((a, ch) => a + charWidth(ch), 0);

/**
 * 生成 V2 的规则名（沿用 dev 的 ruleName 算法）：
 * 分母为块的在电脑前秒数 eff；第一成分占比达到 70% 时仅写第一，否则取前二；
 * 前二累计低于 50% 时补充第三。
 * 返回名称及其覆盖占比。退回规则名时须使用该覆盖占比，
 * 不能沿用被驳回模型名的覆盖值。
 */
export function coverageOf(b) {
  const t = (b && b.tasks) || [];
  const eff = b && b.eff > 0 ? b.eff : 0;
  if (!t.length || !eff) return { name: '', share: 0, covers: [] };
  const p = i => (t[i] ? t[i].sec / eff : 0);
  if (!t[1] || p(0) >= 0.7) return { name: t[0].name, share: p(0), covers: [t[0].name] };
  const parts = [t[0].name, t[1].name];
  let share = p(0) + p(1);
  if (share < 0.5 && t[2]) { parts.push(t[2].name); share += p(2); }
  return { name: parts.join('、'), share, covers: parts };
}

/** 规则名由覆盖率计算得出，此处保留旧接口供调用方使用。 */
export function ruleNameOf(b) {
  return coverageOf(b);
}

/**
 * 生成规则名的页面口径（存储值与页面显示同源）。
 *
 * 页面显示使用 shared/activities.js 的 consolidate 与 ruleNameEx：
 * 先按身份或主题词归并成分，再取主导集合拼接名称。
 * 判块与合并写标签时使用该实现，保证存储值与页面一致。
 *
 * 输入优先使用 b.parts（episodesToResult 的成分表，与标签同一份）；
 * 缺失时退回 b.tasks（已经归并，无法区分同名不同类别，仅为近似）。
 * @returns {{name:string, share:number, covers:string[]}|null} null 表示无成分
 */
export function pageRuleNameOf(b) {
  const A = globalThis.Activities;
  if (!A) return null;
  // 优先使用 blockInfoOf 已计算的规范成分表，与 V2 提示词及模型允许编号同一份。
  if (Array.isArray(b && b.groups) && b.groups.length) {
    return A.ruleNameEx(b.groups, undefined, {}, b.eff);
  }
  const parts = (Array.isArray(b && b.parts) && b.parts.length) ? b.parts
    : (b && Array.isArray(b.tasks) ? b.tasks : []).map(t => ({
        name: t.name, sec: t.sec, kind: t.kind, items: t.items || [] }));
  const total = parts.reduce((a, p) => a + (Number(p.sec) || 0), 0);
  if (!parts.length || !(total > 0)) return null;
  const eff = b && b.eff > 0 ? b.eff : total;
  const { groups } = A.consolidate(parts, eff);
  if (!groups || !groups.length) return null;
  return A.ruleNameEx(groups, undefined, {}, eff);
}

/**
 * 将一批情节汇总为 V2 的输入结构。
 * @param parts 可选：episodesToResult 计算的成分表（界面显示使用的表），优先使用
 */
export function blockInfoOf(block, eps, parts) {
  const m = new Map();
  const kindSec = { work: 0, neutral: 0, fun: 0, unknown: 0 };
  let total = 0;
  const add = (name, sec, kind, item) => {
    if (!(sec > 0)) return;
    total += sec;
    const x = m.get(name) || { name, sec: 0, items: [] };
    x.sec += sec;
    if (item && (item.app || item.title)) x.items.push({ app: item.app, title: item.title });
    m.set(name, x);
    const k = kind || 'unknown';
    kindSec[k] = (kindSec[k] || 0) + sec;
  };
  // 优先使用 episodesToResult 计算的成分表（parts）：界面显示即为该表，
  // V2 的覆盖占比必须与其同一口径。
  if (Array.isArray(parts) && parts.length) {
    for (const p of parts) {
      // 「其他」为碎片合成的桶，名称中不得出现。
      // 该桶作为成分存在于 parts 中；写入编号表会使后续编号错位，
      // 并可能被计入主导集合。此处不写入 V2 的表。
      if (!p || p.name === '其他') continue;
      add(p.name, Number(p.sec) || 0, p.kind, null);
    }
  } else {
    // 无 parts 时按情节自身秒数计算。
    for (const e of eps) {
      const host = String(e.epName || e.title || '').trim() || '未命名';
      const hostKind = e.epKind || 'unknown';
      add(host, Number(e.epSec) || 0, hostKind, e);
    }
  }
  const tasks = [...m.values()].sort((a, b) => b.sec - a.sec);
  const span = Math.max(1, Math.round((block.endTs - block.startTs) / 1000));
  const eff = block.eff > 0 ? Math.round(block.eff) : span;
  // 规范成分表：V2 提示词、规则名与模型允许编号共用。
  // 存在 parts 时使用 parts（与标签及界面同一张表），否则退回上文聚合的 tasks。
  const A = globalThis.Activities;
  const groups = (A && typeof A.consolidate === 'function')
    ? A.consolidate((Array.isArray(parts) && parts.length) ? parts : tasks, eff).groups
    : [];
  const mainG = groups.filter(g => g && g.name !== '其他').sort((a, b) => b.sec - a.sec);
  const top2 = (mainG[0] ? mainG[0].sec : 0) + (mainG[1] ? mainG[1].sec : 0);
  return {
    startTs: block.startTs, endTs: block.endTs, span, eff, n: eps.length,
    kindSec, tasks, groups, share: Math.min(1, top2 / Math.max(1, eff)),
    // 原始成分表（与标签的 parts 同一份）：pageRuleNameOf 使用该表，
    // 不使用上文归并过的 tasks，后者会合并同名不同类别的成分。
    parts: Array.isArray(parts) && parts.length ? parts : null,
  };
}

/** 返回规范成分表中参与命名的部分（排除「其他」，按秒数降序）。 */
function mainComponentsOf(b) {
  const A = globalThis.Activities;
  if (A && Array.isArray(b && b.groups) && b.groups.length) return A.ruleDominant(b.groups, b.eff).main;
  return (b && Array.isArray(b.tasks)) ? b.tasks : [];
}

/**
 * 本地校验 V2 名称，按以下顺序检查，命中首条即停止：
 *   none 无输出；nohit 未提供成分编号；top1 未包含第一成分；
 *   top2 第一成分低于 70% 时未包含第二；miss 漏写主导集合中的成分；
 *   extra 写入主导集合之外的成分；width 宽度不在 8 至 42 格；cover 覆盖不足。
 *
 * hit 为资格线，先判断 hit 再判断宽度：名称过长且漏写成分时记为漏写。
 * 仅 hit 正确的名称可与规则名比较长度（见 pickBlockName）。
 *
 * 成分编号为必填项，不使用文字匹配：编号是名称与成分之间的唯一可靠对应。
 * 名称仅可包含主导集合中的成分，写入集合外成分时一律退回规则名，
 * 否则会出现主导占比与名称描述不一致的情况。
 * 未提供编号或写入集合外成分视为本次命名不合格，调用方直接使用规则名。
 */
export function checkV2Name(b, nm, hit) {
  if (!nm) return { ok: false, reject: 'none', cover: 0, usedHit: false };
  if (!Array.isArray(hit) || !hit.length) return { ok: false, reject: 'nohit', cover: 0, usedHit: false };
  const nw = displayWidth(nm);
  const main = mainComponentsOf(b);
  const t1 = main[0];
  const p = t => (b.eff && t ? t.sec / b.eff : 0);
  const p1 = p(t1);
  const hitOf = i => hit.includes(i + 1);
  const cover = hit.reduce((a, i) => a + p(main[i - 1] || {}), 0);
  // 覆盖门槛为 50%
  const coverNeed = Math.min(0.5, b.share || 0);
  const allow = dominantIds(b);
  const extra = hit.filter(i => !allow.includes(i));
  // 要求主导集合中的每一项均写入名称，漏写会使名称与占比不一致。
  const miss = allow.filter(i => !hit.includes(i));
  let reject = '';
  // hit 为资格线，先判断 hit 再判断宽度：名称过长且漏写成分时记为漏写，
  // 避免统计中无法反映实际问题。
  if (!hitOf(0)) reject = 'top1';
  else if (p1 < 0.7 && !hitOf(1)) reject = 'top2';
  else if (miss.length) reject = 'miss';
  else if (extra.length) reject = 'extra';
  // 提示词规定 8 至 32 格，此处放宽至 42：提示词引导模型写短，
  // 校验器保留与被驳回名称比较长度的余地。修改此处须同步检查
  // block-prompt.mjs 的规则 1、规则 7 与 mustLine。
  else if (nw < 8 || nw > 42) reject = 'width';
  else if (cover < coverNeed) reject = 'cover';
  return { ok: !reject, reject, cover, usedHit: true, extra };
}

/**
 * 确定落名（全局统一规则）：
 *   · 仅 hit 正确的名称参与比较：hit 必须恰好等于允许编号集合
 *     （少写、多写、未写或遗漏首项均视为错误），错误时直接退回规则名；
 *   · 模型名与规则名的 hit 均正确时，取显示宽度较短者，等长时取模型名；
 *   · 校验通过时使用模型名。
 *   占比跟随所选名称；hit 恒等于允许编号集合，写入标签的 nameHit。
 */
export function pickBlockName(b, nm, hit) {
  const chk = checkV2Name(b, nm, hit);
  // 规则名使用页面口径：标签中的名称与页面显示必须一致。
  const rn = pageRuleNameOf(b) || ruleNameOf(b);
  const ruleChoice = { task: rn.name, from: 'rule', why: chk.reject || 'none',
    share: rn.share, reject: chk.reject,
    // 定向重试需告知模型上一次的名称
    rejectedName: nm };
  const modelChoice = { task: nm, from: 'model', why: chk.reject || '', share: chk.cover,
    reject: chk.reject || '', rejectedName: nm };
  // 资格线：hit 必须恰好等于允许编号集合。
  const allow = dominantIds(b);
  const hitOk = Array.isArray(hit) && hit.length > 0
    && allow.every(i => hit.includes(i))
    && hit.every(i => allow.includes(i));
  if (!hitOk || !nm) return ruleChoice;
  if (chk.ok) return { ...modelChoice, why: '', reject: '' };
  // 两者 hit 均正确时仅按长度取舍，等长取模型名。
  return displayWidth(nm) <= displayWidth(rn.name) ? modelChoice : ruleChoice;
}

/** 返回单块的后备结果（额度用尽、缺少密钥、调用失败或模型无返回）。 */
function ruleOnly(b, why) {
  const rn = pageRuleNameOf(b) || ruleNameOf(b);
  return { name: rn.name, nameFrom: 'rule', nameWhy: why, why,
    nameShare: rn.share, nameHit: dominantIds(b),
    mergePrev: false, mergeNext: false, evidence: '', checking: '' };
}

/**
 * 定向重试：对单块再次请求，并携带第一轮的驳回原因。
 * @returns {{picked:object, raw:object}|null} null 表示调用失败或未解析出结果，调用方沿用第一轮
 */
async function retryOne(b, known, first, o) {
  const s = o.settings || {};
  const hint = { why: first.nameWhy, rejected: first.rejectedName || '', allow: dominantIds(b) };
  const called = await callModel(s, buildBlockMessages([b], known, { retry: hint }),
    2048, TIMEOUT_MS, o.noCap ? 'v2-rerun' : 'block-name',
    { target: { src: 'day', n: 1, ranges: [[b.startTs, b.endTs]] }, noLedger: o.noLedger === true, noUsage: o.noUsage === true });
  if (!called || called.error) return null;
  const r = parseBlocks(called.text)[0];
  if (!r) return null;
  return { picked: pickBlockName(b, String(r.name || '').trim(), r.hit), raw: r };
}

/**
 * 为一批连续块命名并判断合并（每轮 1 至 3 块）。
 *
 * @param {Array} batch   blockInfoOf() 的结果（每块可附加 _eps）
 * @param {Array} known   当天已有块名，字符串或 {name, comps}
 * @param {object} o      { settings, noCap, onLog, prev, next }；prev 与 next 仅用于单块调用，
 *                        retry 仅用于验证脚本启用重试分支，生产由 RETRY_ON 控制
 * @returns {Promise<Array<{name,nameFrom,nameWhy,nameShare,nameHit,mergePrev,mergeNext,evidence,checking}>>}
 */
export async function nameBlocks(batch, known = [], o = {}) {
  const log = typeof o.onLog === 'function' ? o.onLog : () => {};
  const s = o.settings || {};
  const list = Array.isArray(batch) ? batch : [batch];

  // 历史重跑（dev/rerun-day.mjs）传入 noCap：一次判定多天数据，
  // 按当天日限额限制会使后续日期全部退回规则名。正常判块不经过该分支。
  const dailyCap = o.noCap ? 0 : Math.max(0, Number(s.v2DailyCap) || 0);
  if (dailyCap > 0) {
    const used = usageKindsToday()['block-name'] || 0;
    if (used >= dailyCap) {
      log(`今日 V2 命名额度已用完（${used}/${dailyCap}），退回规则名`);
      return list.map(b => ruleOnly(b, '额度用完'));
    }
  }
  if (!s.aiKey) return list.map(b => ruleOnly(b, '没有密钥'));

  const maxTokens = list.length > 1 ? 4096 : 2048;
  let out = [];
  let calledRef = null;
  try {
    // 历史重跑记为 v2-rerun：费用照常入账，但不计入当天 V2 日限额，
    // 否则一次重跑会用尽当天额度。
    // ranges 记录本批判定的块区间，判定详情页据此显示日期、时段与块数。
    const called = await callModel(s, buildBlockMessages(list, known, { prev: o.prev, next: o.next }),
      maxTokens, TIMEOUT_MS, o.noCap ? 'v2-rerun' : 'block-name',
      { target: { src: 'day', n: list.length, ranges: list.map(b => [b.startTs, b.endTs]) }, noLedger: o.noLedger === true, noUsage: o.noUsage === true });
    if (called && called.error) throw new Error(called.error);
    calledRef = called;
    out = parseBlocks(called && called.text);
  } catch (e) {
    log('V2 块命名调用失败：' + ((e && e.message) || e));
    return list.map(b => ruleOnly(b, '调用失败'));
  }
  if (!out.length) return list.map(b => ruleOnly(b, '模型没返回'));

  const byId = new Map(out.map(x => [x.id, x]));
  const results = list.map((b, i) => {
    const r = byId.get(i + 1) || out[i];
    if (!r) return ruleOnly(b, '模型没返回');
    const picked = pickBlockName(b, String(r.name || '').trim(), r.hit);
    if (picked.from === 'rule') {
      log(`V2 驳回（${picked.why}）：「${r.name}」→ 规则名「${picked.task}」`);
    }
    return {
      why: picked.why,
      name: picked.task,
      nameFrom: picked.from,
      nameWhy: picked.why || '',
      nameShare: picked.share,
      // 名称涉及的成分以编号存储：成分名会被归并或改写，无法用于匹配；
      // 编号为 blockInfoOf 排序后的成分序号，结合成分秒数可计算名称覆盖率。
      nameHit: dominantIds(b),
      rejectedName: picked.rejectedName || '',
      mergePrev: !!r.merge_prev,
      mergeNext: !!r.merge_next,
      evidence: r.evidence || '',
      checking: r.checking || '',
    };
  });

  // ── 定向重试（RETRY_ON 关闭时整段不执行）──────────────────────────
  // 合并标志沿用第一轮：重试仅发送单块且不携带相邻块，模型的 merge_prev 与 merge_next 恒为 false。
  // o.retry 为 true 时仅供 dev/verify-names.mjs 启用该分支。
  const retryOn = o.retry === true || RETRY_ON;
  if (retryOn) {
    for (let i = 0; i < results.length; i++) {
      const first = results[i];
      if (!RETRYABLE.has(first.nameWhy)) continue;
      if (!o.noCap && dailyCap > 0 && (usageKindsToday()['block-name'] || 0) >= dailyCap) {
        log('今日 V2 命名额度已用完，停止重试');
        break;
      }
      const got = await retryOne(list[i], known, first, o);
      if (!got) {
        log(`V2 重试（${first.nameWhy}）调用失败，沿用第一轮结果`);
        continue;
      }
      const p = got.picked;
      const ok = !p.why;
      results[i] = {
        ...first,
        name: p.task, nameFrom: p.from, nameWhy: p.why || '',
        nameShare: p.share, nameHit: dominantIds(list[i]), rejectedName: p.rejectedName || '',
        ...(ok ? { evidence: got.raw.evidence || '', checking: got.raw.checking || '' } : {}),
      };
      log(ok
        ? `V2 重试（${first.nameWhy}）：「${first.rejectedName}」→「${p.task}」合格`
        : `V2 重试（${first.nameWhy}）仍不合格：「${p.rejectedName}」→「${p.task}」`);
    }
  }

  // 业务结论：本批全部使用模型名时记为通过，存在退回规则名的块时记为驳回。
  // 接口失败在调用记录中已标记 ok=false，此处不重复处理。
  try {
    if (calledRef && calledRef.call && typeof calledRef.call.done === 'function') {
      const modelN = results.filter(r => r.nameFrom === 'model').length;
      const rules = results.filter(r => r.nameFrom === 'rule').map(r => r.name).filter(Boolean);
      calledRef.call.done({
        ok: modelN === results.length,
        rule: rules.join('、').slice(0, 120),
        r: '模型名 ' + modelN + '/' + results.length
          + (rules.length ? '；规则名：' + rules.slice(0, 3).join('、') : ''),
        // 逐块记录模型名与规则名，用于对比弹窗，说明该块最终采用规则名的原因。
        // used 表示最终采用的来源。
        items: list.map((b, i) => {
          const got = byId.get(i + 1) || out[i];
          return {
            ts: b.startTs, end: b.endTs,
            model: got ? String(got.name || '').trim() : '',
            rule: (pageRuleNameOf(b) || {}).name || '',
            used: (results[i] && results[i].nameFrom === 'model') ? 'model' : 'rule',
          };
        }),
      });
    }
  } catch { /* 记账失败不影响主流程 */ }

  return results;
}

/**
 * 单块调用（合并组重新命名同样使用该接口）。
 * @param {object} b      blockInfoOf() 的结果（附加 _eps 供规则名使用）
 * @param {object|null} prev / next  相邻块（blockInfoOf 的结果，无相邻块时为 null）
 * @param {string[]} known 当天已有块名
 * @param {object} o     { settings, cap, onLog }
 */
export async function nameBlock(b, prev, next, known = [], o = {}) {
  const r = await nameBlocks([b], known, { ...o, prev, next });
  return r[0] || ruleOnly(b, '调用失败');
}
