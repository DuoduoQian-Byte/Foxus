// ============================================================================
//  活动归并：仅用于旧响应兜底与 dev demo
//
//  生产页面传入 group:false，主题合并不生效。
//  纯函数：不读文件、不操作 DOM。
//
//  ── 合并规则 ────────────────────────────────────────────
//  1. 相邻块（间隔不超过 15 分钟）先比较主题：
//       将任务名按「与 / 和 / 及 / 、」拆分，去除通用词（终端 / 调试 / 计划 /
//       查 / 看 / 写 / 记录 / 切换 / 任务 / 处理 / 编辑 / 修改 / 资料等），
//       剩余中文取二元组、英文取整词，作为该块的主题词集合。
//       与当前活动至少共享一个主题词时才合并。
//     · 示例：08:01「终端跑Claude Code与复核」与 08:15「终端调试与复核计划」
//       共享「复核」，合并；
//       08:24「查北外专英学院信息与终端调试」仅剩「北外/专英/学院/信息」，
//       与前段无交集，在此断开；
//       08:24 与 08:33、08:55 两块共享「学院」等，合并为第二段。
//  2. 长度：名称相近时最长 70 分钟；任务名相同时最长 180 分钟。
//  3. 最短：合并后不足 20 分钟的活动并入相邻活动（优先主题词共享最多者，
//     相同时并入前一块），并入后不得超过 70 分钟。
//  4. 名称：取组内秒数最多的任务名。
// ============================================================================
(function (root) {
  'use strict';

  const GAP_MIN = 15;        // 相邻块的合并间隔上限（分钟）
  const MIN_ACT_MIN = 20;    // 活动最短时长（分钟），不足时并入相邻活动
  const MAX_MIN = 70;        // 名称相近活动的长度上限（分钟）
  const MAX_SAME_MIN = 180;  // 任务名相同活动的长度上限（分钟）

  // 通用词仅表达操作动作，不表达具体内容；去除后避免常见词将不相关事项错误合并。
  const STOP = [
    '终端', '调试', '计划', '记录', '切换', '短切换', '任务', '处理', '编辑',
    '修改', '工作', '其他', '资料', '查', '看', '写', '做', '跑', '用',
    '与', '和', '及', '的', '了', '在', '到', '把', '给', '跟', '后', '前',
  ];

  function stripStop(s) {
    let t = String(s || '');
    for (const w of STOP) t = t.split(w).join('');
    return t;
  }

  /** 返回块的主题词集合。英文取整词，中文取二元组。 */
  function tokensOf(block) {
    const out = new Set();
    const text = String((block && (block.topic ?? block.task ?? block.title ?? block.app)) || '');
    // 按「与」「和」「及」「、」「，」「,」「+」「/」切分，逐段去除通用词
    for (const piece of text.split(/[与和及、，,+\/]+/)) {
      const p = stripStop(piece).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      if (!p) continue;
      for (const w of p.split(/\s+/)) {
        if (!w) continue;
        if (/^[\x00-\x7F]+$/.test(w)) {          // 英文与数字：取整词
          if (w.length >= 2) out.add(w.toLowerCase());
          continue;
        }
        if (w.length === 1) { out.add(w); continue; }
        for (let i = 0; i < w.length - 1; i++) out.add(w.slice(i, i + 2));
      }
    }
    return out;
  }

  const wallSec = a => Math.max(0, (a.e - a.s) / 1000);
  const dominant = map => [...map.entries()].sort((x, y) => y[1] - x[1])[0] || ['', 0];

  /** 将一条活动并入另一条，就地修改 target。 */
  function mergeInto(target, a) {
    target.s = Math.min(target.s, a.s);
    target.e = Math.max(target.e, a.e);
    target.rawE = Math.max(target.rawE || target.e, a.rawE || a.e);
    target.sec += a.sec;
    target.items = target.items.concat(a.items);
    for (const t of a.theme) target.theme.add(t);
    for (const [k, v] of a.domSec) target.domSec.set(k, (target.domSec.get(k) || 0) + v);
    for (const [k, v] of a.kinds) target.kinds.set(k, (target.kinds.get(k) || 0) + v);
    target.task = dominant(target.domSec)[0] || target.task;
    target.kind = dominant(target.kinds)[0] || target.kind;
  }

  function newAct(b) {
    return {
      s: b.s, e: b.e, rawE: b.rawE == null ? b.e : b.rawE,
      sec: b.sec, task: b.topic ?? b.task, kind: b.kind,
      items: [b], theme: tokensOf(b),
      domSec: new Map([[b.topic ?? b.task, b.sec]]),
      kinds: new Map([[b.kind, b.sec]]),
    };
  }

  /**
   * @param blocks 块：{s,e,sec,task,kind,rawE?}
   * @param opts   {gapMin, minMin, maxMin, maxSameMin}
   * @returns 活动：{s,e,rawE,sec,task,kind,items,theme,domSec,kinds}
   */
  function group(blocks, opts = {}) {
    const gap = (opts.gapMin == null ? GAP_MIN : opts.gapMin) * 60000;
    const minSec = (opts.minMin == null ? MIN_ACT_MIN : opts.minMin) * 60;
    const maxSec = (opts.maxMin == null ? MAX_MIN : opts.maxMin) * 60;
    const maxSame = (opts.maxSameMin == null ? MAX_SAME_MIN : opts.maxSameMin) * 60;
    const list = (blocks || []).slice().sort((a, b) => a.s - b.s);
    const acts = [];

    // ① 主题合并与长度上限
    for (const b of list) {
      const last = acts[acts.length - 1];
      if (last && b.s - last.e <= gap) {
        const bt = tokensOf(b);
        const shared = [...bt].some(t => last.theme.has(t));
        const same = last.task === (b.topic ?? b.task);
        const mergedWall = (Math.max(last.e, b.e) - last.s) / 1000;
        if (shared && mergedWall <= (same ? maxSame : maxSec)) {
          mergeInto(last, newAct(b));
          continue;
        }
      }
      acts.push(newAct(b));
    }

    // ② 最短时长：将不足 20 分钟的活动并入相邻活动（优先主题词共享最多者，相同时并入前一块）
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (wallSec(a) >= minSec) continue;
        const cand = [];
        const prev = acts[i - 1], next = acts[i + 1];
        if (prev && a.s - prev.e <= gap) cand.push(prev);
        if (next && next.s - a.e <= gap) cand.push(next);
        let best = null, bestScore = -1;
        for (const t of cand) {
          if ((Math.max(t.e, a.e) - Math.min(t.s, a.s)) / 1000 > maxSec) continue;
          let score = 0;
          for (const x of a.theme) if (t.theme.has(x)) score++;
          if (score > bestScore) { bestScore = score; best = t; }
        }
        if (!best) continue;
        mergeInto(best, a);
        acts.splice(i, 1);
        changed = true;
        break;
      }
    }

    return acts;
  }

  // 导出 stripStop 与 STOP：活动规则名按同一停用词表拆分可读片段，
  // 两份表分开维护会产生不一致。
  root.ActivityGrouping = { group, tokensOf, stripStop, STOP,
                            GAP_MIN, MIN_ACT_MIN, MAX_MIN, MAX_SAME_MIN };
})(typeof window !== 'undefined' ? window : globalThis);
