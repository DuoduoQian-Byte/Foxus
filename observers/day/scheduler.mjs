// ============================================================================
//  模型调用调度：攒批
//
//  不采用逐块调用，每 30 秒检查一次是否满足触发条件。
//
//  五种触发条件：
//    · 单块时长   未判定的单独块达到 singleBlockSeconds（默认 10 分钟）
//    · 块数       攒够 triggerBlocks 块
//    · 累计时长   合计达到 triggerSeconds
//    · 碎片累积   多个短块合计时长达到门槛
//    · 离开       空闲时间足够，清空待判队列
//
//  三项限制：
//    · 每日上限   作为保护上限，不作为预算
//    · 失败退避   60 秒、2 分钟、4 分钟递增，上限 15 分钟，
//                 避免网络中断时反复重试消耗额度
//    · 进行中的块不判定：边界仍在变化，判定结果无效
// ============================================================================

import { episodesToResult, alignEpisodesToEff } from './ai.mjs';
import { adv } from '../../shared/advanced.mjs';
import { isSealed, canSeal, sealDay } from '../../shared/seal.mjs';
// 块证据快照：块转为 judged 或补判后标脏，封存前同步写入。
import { markDirty as markEvidenceDirty, flushNow as flushEvidenceNow } from '../../shared/evidence-blocks.mjs';
import { readSettings, usageKindsToday } from '../../shared/settings.mjs';
import { labelsForDay, saveLabels, isStaleLabel, labelFitsBlock,
         needsEvidenceRecheck, pruneDay, backupLabelsOnce,
         needsJudge, recalcAllLabels } from './labels.mjs';
// V2 块级合并：判完一批后重建当天的合并结果
import { rebuildMerges, planMergeGroups } from './merge-day.mjs';
// V2 命名：每轮处理 1 至 3 块
import { nameBlocks, blockInfoOf } from './name-block.mjs';
// 判定层纯函数：触发、分批与转 judged 的判定
import { v2ShouldRun, batchesOf, decideJudged, bucketEps, CALL_FAILS, applyV2Result } from './lifecycle-judge.mjs';
// dev 链路：生产切块使用 blocks-dev
import { saveDevBlocks, readDevBlocks,
         buildDayEpisodes, readDevState, saveSnapshots, toSnapshotBlock } from './dev-chain.mjs';
// 块生命周期：在线层与离线定稿
import { buildLiveBlocks } from './live-blocks.mjs';
import { tiersOf } from './blocks-dev.mjs';
// 切块算法的唯一实现位于 lifecycle-blocks.mjs
import { settleOnce, mergeAcrossBatch, finalizeBlocks, tailBlocksAfter, replayDay } from './lifecycle-blocks.mjs';
// V1 攒批：定稿后入队并按批发送；额度、兜底与定稿规则位于 name-window 与 window-names
import { nameWindows, finalFallbackName } from './name-window.mjs';
import { putWindowName, putFallbackName, getWindowEntry, listTasks } from './window-names.mjs';
import { NAME_VERSION } from './window-prompt.mjs';
import { isArchived } from '../../shared/archive.mjs';

const TICK_MS = 30000;
// V1 攒批：每批最多 20 个窗口，距上次调用至少 5 分钟。
// 发批条件：队列满 20 个、存在窗口时长达到 180 秒或累计时长达到 240 秒；跨日收尾时强制发送。
// 每个窗口每天最多判定两次；两次均未通过名称校验时直接定稿，不再入队。
export const V1_BATCH = 20;
export const V1_MIN_GAP = 5 * 60_000;
// 时长门槛：合计为 240 秒以减少小批调用；单窗口保持 180 秒，
// 长窗口无需等待合计即可及时命名。
const V1_SINGLE_SEC = 180;
const V1_TOTAL_SEC = 240;
const V1_TRIES_MAX = 2;

/**
 * 判断 V1 是否应发送一批（纯函数，便于单独验证规则）。
 * @param {Array<{sec:number}>} items 当日队列中的窗口
 * @param {number} now                当前时刻
 * @param {number} lastAt             上次发批时刻
 * @param {boolean} force             跨日收尾或强制发送
 */
export function v1ShouldFlush(items, now, lastAt, force = false) {
  if (!items || !items.length) return false;
  if (force) return true;
  if (now - lastAt < V1_MIN_GAP) return false;
  const total = items.reduce((a, x) => a + (Number(x.sec) || 0), 0);
  return items.length >= V1_BATCH
    || items.some(x => (Number(x.sec) || 0) >= V1_SINGLE_SEC)
    || total >= V1_TOTAL_SEC;
}
const BACKOFF_START = 60_000;
const BACKOFF_MAX = 15 * 60_000;
// 补作业最大轮数（每轮为每个未判定完成的日期各补一批）。
// 正常情况下最后一轮无判定即结束，该上限用于防止模型持续无法返回结论。
export const CATCHUP_MAX_ROUNDS = 10;
// 自动补判的调用预算：预计不超过该值时直接补判；
// 中途用满仍有剩余任务时暂停，并向用户确认是否继续及预计次数。
export const AUTO_CALL_BUDGET = 15;
// 补作业仅检查最近若干天，不遍历全部历史。
// 更早的日期通常已有标签或已归档，未被检查的日期在打开时自动清算。
export const CATCHUP_DAYS = 7;
// 单日清算最大轮数。每轮为一次 V2 调用（最多 3 块），通常 3 至 8 轮完成。
// 该上限用于防止模型持续漏答导致无限循环。
export const SWEEP_MAX_ROUNDS = 12;

const pad2 = n => String(n).padStart(2, '0');
const dayKey = ts => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`; };

export function startScheduler({ getRecords, log = console.log, onDaySealed = null }) {
  let backoff = 0;
  let nextAllowedAt = 0;
  let busy = false;
  let catchupDone = false;
  // 隔夜补作业需用户确认：同一进程内同意后不再询问；catchupWaitAt 用于 60 秒节流
  let catchupApproved = false;
  // 预算用尽后置为 true，阻止 60 秒后自动重跑，等待用户确认继续
  let catchupHold = false;
  let catchupWaitAt = 0;
  let catchupRound = 0;
  // 跨日与清算状态：
  //   lastDay  上一轮看到的日期，变化表示跨过零点，需收尾前一天
  //   sweeping 当前清算进度，供界面显示清算块数
  //   sweptDays 本进程已收尾的日期，避免每 30 秒重复清算
  let lastDay = null;
  let sweeping = null;
  const sweptDays = new Set();
  // 封存前按天重算：记录本进程已重算的日期，
  // 避免封存扫描每 30 秒重复读取同一日期。
  const recalcTried = new Set();
  // 封存扫描的候选日期列表：同一天内不变，按天计算一次，
  // 避免每轮 tick 遍历全部记录。
  let candCache = { day: '', list: [] };
  // 记录本进程内已尝试清算但复判后仍超过门槛的块（day|startTs），
  // 避免每轮清算重复调用。
  const sweepTried = new Set();
  // V1 待命名队列（仅存内存）：重启丢失不影响结果，下一次定稿会重新入队，
  // 已获得正式名称的窗口不再入队。
  const v1Queue = new Map();     // `${day}|${key}` -> {day,key,app,title,sec,segs,t0,t1,tries}
  let v1LastAt = 0;
  let v1Busy = false;
  let v1Bootstrapped = false;
  // V2：按天记录每轮时刻，并设置并发锁
  const v2LastAt = new Map();     // day -> ts（按天，前一天收尾不会挡住今天）
  let v2Busy = false;

  // 供界面显示的状态
  //
  // pending* 仅统计已定稿的块（进行中的块边界仍在变化）。
  // 界面「未判」包含进行中的块，因此另设 growing* 与 waitText，
  // 供顶栏说明当前未判原因与预计等待时间。
  const status = {
    pendingBlocks: 0, pendingSeconds: 0, wouldTrigger: null,
    growingBlocks: 0, growingSeconds: 0, waitText: '', nextEtaAt: 0,
    running: false, lastRunAt: 0, lastRunBlocks: 0, lastError: '', backoffUntil: 0,
    staleBlocks: 0, tailBlocks: 0,
    // 补作业状态：最近一次扫描天数、判定块数与失败情况。
    // 失败必须在界面可见，静默跳过会导致该日数据无法补全。
    catchupDays: 0, catchupJudged: 0, catchupBuilt: 0, catchupNoop: 0, catchupError: '',
    // 隔夜补作业确认清单：非空表示等待用户确认补判
    catchupWait: null,
  };
  const getStatus = () => ({ ...status, backoffMs: backoff,
    // 清算进度（未清算时为 null），页面据此显示当前进度。
    sweep: sweeping ? { ...sweeping } : null });

  /**
   * 判断该日是否使用 dev 切块。该链路固定开启，devChainOn 开关已删除。
   *   · 今天：使用，新数据按 dev 块判定
   *   · 已有 dev 块快照的日期：使用
   *   · 其他历史日期：回退至 segment，仅作为既无快照又非今天的兜底路径；
   *     正常通过 rerun-day --chain lifecycle 补快照
   */
  function devModeDay(day) {
    return day === dayKey(Date.now()) || !!readDevBlocks(day);
  }

  async function blocksOf(day, dayRecs, s, o = {}) {
    // 快照为块的唯一身份（起点与终点）：有快照的日期一律使用快照，不重新切块，
    // 否则判定与显示使用不同块集合，仅能按起点推断判定状态，起点相同时会错误关联。
    // 判块需要逐段窗口区间（segs → eps），快照中的 parts 为成分表，不可混用。
    const snap = readDevBlocks(day);
    // 仅使用包含逐段区间的快照；旧快照缺少 segs，无法生成情节，回退重新切块
    if (Array.isArray(snap) && snap.length && snap.every(b => Array.isArray(b.segs) && b.segs.length)) {
      // 历史日快照可能缺少尾部（进程在块进行中退出，该段不会定稿）。
      // 不补齐时清算仅在已有块中查找，尾部无法判定。
      let src = snap;
      if (day !== dayKey(Date.now())) {
        try { src = await tailBlocksAfter(snap, dayRecs, s, day); } catch { src = snap; }
      }
      const blocks = src.map(b => ({
        ...b,
        eps: (Array.isArray(b.segs) ? b.segs : []).map(x => ({
          app: x.app, title: x.title, startTs: x.startTs, endTs: x.endTs, sec: x.sec,
        })),
        dominantShare: b.dominantShare != null ? b.dominantShare : (b.top1Share || 0),
      }));
      return { blocks, dev: true };
    }
    // 统一使用 replayDay（纯计算，不调用模型、不写盘），避免与显示层切块规则不一致。
    // 今天无快照时同样使用 replayDay，实时、历史与当天现算三条路径采用同一套规则。
    const r = await replayDay({ day, recs: dayRecs, s });
    const blocks = (r.blocks || []).map(b => ({
      ...b, dominantShare: b.dominantShare != null ? b.dominantShare : (b.top1Share || 0),
    }));
    return { blocks, dev: true };
  }

  /**
   * 返回该日仍需判定的块，用于清算进度与跨日清算的分母。
   * 历史 dev 日：
   *   · 无标签时判定；
   *   · 有标签但未覆盖秒数达到 max(30 秒, 3%×eff) 时判定；
   *   · 低于门槛的取整误差不判定，也不提示。
   * 当天使用原有口径（过期与复核），与实时链路一致。
   */
  async function pendingList(recs, day, s) {
    if (isArchived(day) || isSealed(day)) return [];   // 归档或封存的日期不再判定
    const dayRecs = recs.filter(r => dayKey(r.scrapeAt) === day);
    if (dayRecs.length < 2) return [];
    const seg = { keepS: s.keepS, glanceS: s.glanceS };
    let blocks;
    try { blocks = (await blocksOf(day, dayRecs, s)).blocks; } catch { return []; }
    const histDev = devModeDay(day) && day !== dayKey(Date.now());
    const recheckOn = !histDev;
    const labs = labelsForDay(day, seg);
    return blocks.filter(b => {
      if (sweepTried.has(day + '|' + b.startTs)) return false;
      const l = labs[String(b.startTs)];
      // 起点相同但终点相差超过 1 分钟时视为未判定：页面同样不显示该名称，
      // 两处必须使用同一口径（见 labels.mjs 的 labelFitsBlock）。
      if (l && !labelFitsBlock(l, b)) return true;
      if (histDev) return !l || needsJudge(l, b.eff);
      return !l || (recheckOn && needsEvidenceRecheck(b.startTs, seg)
                    || isStaleLabel(b.startTs, seg));
    });
  }

  async function pendingCount(recs, day, s) {
    return (await pendingList(recs, day, s)).length;
  }

  /**
   * 判断该日判定是否明显异常，用于阻止封存异常数据。
   * 判据：无见证类原因（窗口未知、判定关闭、原因缺失）的秒数超过当天 eff 的一半。
   */
  function degradedOf(day, blocks, s) {
    if (!Array.isArray(blocks) || !blocks.length) return false;
    const eff = blocks.reduce((a, b) => a + (Number(b && b.eff) || 0), 0);
    if (eff <= 0) return false;
    let bad = 0;
    try {
      const labs = labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS });
      for (const l of Object.values(labs)) {
        const u = l && l.unknownBy;
        if (!u) continue;
        bad += (Number(u.nowin) || 0) + (Number(u.off) || 0) + (Number(u.legacy) || 0);
      }
    } catch { return false; }
    return bad / eff > 0.5;
  }

  /**
   * 返回隔夜待补判清单与调用次数区间（只读，不调用模型、不写盘）。
   * 范围：早于今天、有记录且未归档的日期中，快照块缺少有效标签的块；
   * 无快照的日期按 3 块估算。已归档日期不参与。
   */
  async function overnightPending(s) {
    const today0 = dayKey(Date.now());
    const days = [...new Set((await getRecords()).map(r => dayKey(r.scrapeAt)))].sort()
      .filter(d => d && d < today0 && !isArchived(d) && !isSealed(d))
      .slice(-CATCHUP_DAYS);
    const list = [];
    let blocks = 0;
    for (const d of days) {
      let n = 0;
      const snap = readDevBlocks(d);
      if (Array.isArray(snap) && snap.length) {
        const labs = labelsForDay(d, { keepS: s.keepS, glanceS: s.glanceS });
        n = snap.filter(b => b && b.state !== 'judged' && !labs[String(b.startTs)]).length;
      } else {
        n = 3;                    // 无快照：至少回放一次，按一批估算
      }
      if (n) { list.push({ day: d, blocks: n }); blocks += n; }
    }
    if (!list.length) return null;
    // V2 每批最多 3 块：最少 ceil(n/3) 次，最多按每批判定 1 块估算为两倍
    const batches = Math.ceil(blocks / 3);
    return { days: list, blocks, callsMin: Math.max(1, batches),
             callsMax: Math.max(1, batches * 2) };
  }

  async function tick() {
    if (busy || (sweeping && sweeping.running)) return;
    if (Date.now() < nextAllowedAt) return;
    // 总开关：判定引擎关闭时停止判块。
    const s = readSettings();
    if (s.observeOn === false) return;

    const recs = await getRecords();
    if (!recs.length) return;

    // ── 隔夜补作业需用户确认 ────────────────────────────
    //   启动补作业会扫描最近 7 天的判块，产生调用费用。跨夜后若历史日期仍有
    //   未判块，不自动执行，先在界面展示补判天数与预计调用次数等待确认。
    //   此处仅读取快照与标签（60 秒节流），不调用模型；用户确认后才执行。
    if (catchupApproved) {
      status.catchupWait = null;
    } else if (!catchupHold && Date.now() - catchupWaitAt > 60000) {
      catchupWaitAt = Date.now();
      try {
        const est = await overnightPending(s);
        // 预计调用在预算内时直接执行；预计超出时展示范围等待确认
        status.catchupWait = (est && est.callsMin > AUTO_CALL_BUDGET) ? est : null;
      } catch { status.catchupWait = null; }
    }
    // 存在隔夜待补任务时，补作业与启动清零暂停，当天实时判块照常
    const catchupGated = !!status.catchupWait;

    // 补作业：处理此前未判定完成的日期。
    //
    // 每轮 V2 最多判定 3 块，单日数十块需多轮完成，因此本轮有进展时
    // 下一轮 tick 继续处理，直至某轮无判定。
    // 修改提示词不会使旧标签失效（见 labels.mjs 的 isStaleLabel），
    // 补作业仅处理真正未判定的块。
    if (!catchupDone && !status.catchupWait) {
      // 仅补最近 CATCHUP_DAYS 个有记录的日期；已归档日期跳过，
      // 其原始记录已删除，补判无意义。
      const days = [...new Set(recs.map(r => dayKey(r.scrapeAt)))].sort().slice(0, -1)
        .filter(d => !isArchived(d))
        .slice(-CATCHUP_DAYS);
      let judged = 0;
      status.catchupDays = days.length;
      status.catchupJudged = 0; status.catchupBuilt = 0;
      status.catchupNoop = 0; status.catchupError = '';
      // 预算按当天 V2 调用增量计算，与清算及用量账同一口径
      const v2calls = () => {
        try { const k = usageKindsToday(); return (k['block-name'] || 0) + (k['v2-rerun'] || 0); }
        catch { return 0; }
      };
      const calls0 = v2calls();
      for (const d of days) {
        const r = await runOne(recs, d, s);
        if (r === 'stop') return;                 // 达到上限或失败：下一轮重试
        if (r === 'judged') judged++;
        // 每个日期之间让出事件循环：补作业的切块与重放为同步 CPU 计算，
        // 连续处理 7 天会阻塞 HTTP 请求。
        await new Promise(res => setImmediate(res));
        // 用户已确认继续时不再限制预算；否则用尽后暂停并询问
        if (!catchupApproved) {
          const spent = Math.max(0, v2calls() - calls0);
          if (spent >= AUTO_CALL_BUDGET) {
            const left = await overnightPending(s);
            if (left) {
              catchupHold = true;
              status.catchupWait = { ...left, spent };
              log('  补作业已用 ' + spent + ' 次，停下等确认（还有 ' + left.blocks + ' 块）');
            }
            return;
          }
        }
      }
      if (!judged) {
        catchupDone = true;
      } else if (++catchupRound >= CATCHUP_MAX_ROUNDS) {
        // 兜底：防止模型持续无法返回结论导致无限重试
        catchupDone = true;
        log('  补作业做了 ' + catchupRound + ' 轮，剩下的下次启动继续');
      }
    }

    // ── 封存 ────────────────────────────────────────────────
    //   已过申诉窗口（早于昨天）且判定完成的日期进入锁定状态：
    //   标签、块快照与合并结果拒绝写入。未判定完成的日期不锁定，页面显示「未锁定」，
    //   由补作业补全。
    try {
      const td0 = dayKey(Date.now());
      // 申诉窗口截止日：日期早于昨天才可能封存（与 canSeal 同一口径）。
      const cut = (() => {
        const y = new Date(td0 + 'T00:00:00');
        y.setDate(y.getDate() - 1);
        const p = n => String(n).padStart(2, '0');
        return y.getFullYear() + '-' + p(y.getMonth() + 1) + '-' + p(y.getDate());
      })();
      if (candCache.day !== td0) {
        candCache = { day: td0, list: [...new Set(recs.map(r => dayKey(r.scrapeAt)))]
          .sort().filter(d => d && d < td0).slice(-60) };
      }
      for (const d of candCache.list) {
        if (isSealed(d)) continue;
        // 没过申诉窗口的日子不可能封（`canSeal` 第一条就是它）—— 连快照都不读
        if (d >= cut) continue;
        // 封存前按天重算一次（不产生 AI 调用）：迟到判定与后续补充的记录
        // 仅在重算时生效；未重算直接判定 canSeal 会使用旧快照。
        // 仅对已过申诉窗口的日期执行。
        if (d < cut && !recalcTried.has(d)) {
          recalcTried.add(d);
          try { recalcAllLabels({ days: new Set([d]) }); } catch { /* 重算失败仍按现有标签判 */ }
        }
        const blocks = readDevBlocks(d);
        const bad = degradedOf(d, blocks, s);
        // 未分类占比超过阈值的日期不封存，保持「未锁定」，由重算或补判补全。
        let unkSec = 0;
        try {
          const effT = (blocks || []).reduce((a, b) => a + (Number(b && b.eff) || 0), 0);
          if (effT > 0) {
            const labs = labelsForDay(d, { keepS: s.keepS, glanceS: s.glanceS });
            let unk = 0;
            for (const b of blocks) {
              const l = labs[String(b.startTs)];
              if (l) unk += (Number(l.unknownShare) || 0) * (Number(b.eff) || 0);
            }
            unkSec = unk;   // 单位为秒，非占比（见 seal.mjs 的说明）
          }
        } catch { unkSec = 1e9; }
        if (canSeal(d, { records: true, blocks, degraded: bad, unknownSec: unkSec })) {
          // 锁定前补全证据快照：锁定后不再重建，遗漏将无法补回。
          flushEvidenceNow(d);
          // 顺序：先生成并校验显示快照，通过后写入锁定状态；
          // 失败时不锁定，下一轮扫描重试。
          let snapOk = true, snapWhy = '';
          if (onDaySealed) {
            try {
              const r = await onDaySealed(d);
              snapOk = !!(r && r.ok);
              if (!snapOk) {
                snapWhy = (r && Array.isArray(r.errors) && r.errors.length)
                  ? r.errors.join('；') : ((r && r.reason) || '未知原因');
              }
            } catch (e) {
              snapOk = false;
              snapWhy = (e && e.message) || String(e);
            }
          }
          if (!snapOk) {
            log('  ' + d + ' 快照未通过校验，暂不锁定：' + snapWhy);
            continue;
          }
          sealDay(d, '已判完且过了申诉期');
        }
      }
    } catch { /* 封存失败不影响判定 */ }

    const today = dayKey(recs[recs.length - 1].scrapeAt);
    // ── 收尾：每天不得遗留未判块 ────────────────
    //   ① 启动后首轮清理昨天，覆盖服务未在午夜运行的情况。
    //   ② 跨过零点后清理昨天，此时所有块均已结束。
    //   清算使用 sweepDay（强制判定，复判仍无结论时转为中性），不使用普通 runOne。
    //   已收尾的日期记录在 sweptDays 中，避免每 30 秒重复执行。
    if (lastDay === null && !catchupGated) {
      lastDay = today;
      const prev = dayKey(Date.now() - 86400000);
      if (prev !== today && !isArchived(prev) && !sweptDays.has(prev)
          && recs.some(r => dayKey(r.scrapeAt) === prev)) {
        sweptDays.add(prev);
        // 跨日收尾：发送昨天队列中剩余的窗口，避免其缺少正式名称。
        await flushV1(prev, s, { force: true, known: listTasks(prev, NAME_VERSION) });
        // 生命周期模式：日终判定剩余 closed 块，并确定组合并名单。
        await runV2Round(prev, s, {
          recs: recs.filter(r => dayKey(r.scrapeAt) === prev), force: true, dayEnd: true,
        });
        await sweepDay(prev, recs);
      }
    } else if (lastDay !== today && !catchupGated) {
      const prev = lastDay;
      lastDay = today;
      if (!sweptDays.has(prev)) {
        sweptDays.add(prev);
        // 跨日收尾：发送昨天队列中剩余的窗口，避免其缺少正式名称。
        await flushV1(prev, s, { force: true, known: listTasks(prev, NAME_VERSION) });
        // 生命周期模式：日终判定剩余 closed 块，并确定组合并名单。
        await runV2Round(prev, s, {
          recs: recs.filter(r => dayKey(r.scrapeAt) === prev), force: true, dayEnd: true,
        });
        await sweepDay(prev, recs);
      }
    }
    await runOne(recs, today, s, null);
  }

  // ── V1 攒批 ──────────────────────────────────────────────
  //  逐次定稿仅携带本段新出现的少量窗口，调用次数较多；
  //  按 20 个一批发送可显著减少调用次数。
  //  短窗口随大窗口一批发送，不增加调用费用，且名称与类别更准确。

  /** 定稿时将缺少正式模型名的窗口加入队列，同一窗口仅更新累计时长。 */
  function enqueueV1(day, misses) {
    for (const m of misses || []) {
      if (!m || !m.key || (m.tries || 0) >= V1_TRIES_MAX) continue;
      const id = day + '|' + m.key;
      const old = v1Queue.get(id);
      if (old) {
        // 同一定稿段重试时 startTs 与 endTs 相同，不重复累加秒数；
        // 不同段出现时才累加，形成当日累计。
        const dup = m.startTs === old.lastStartTs && m.endTs === old.lastEndTs;
        if (!dup) old.sec += m.sec || 0;
        old.segs += dup ? 0 : (m.segs || 0);
        old.lastStartTs = m.startTs;
        old.lastEndTs = m.endTs;
        old.startTs = Math.min(old.startTs, m.startTs);
        old.endTs = Math.max(old.endTs, m.endTs);
      } else {
        v1Queue.set(id, {
          day, key: m.key, app: m.app, title: m.title,
          sec: m.sec || 0, segs: m.segs || 0, startTs: m.startTs, endTs: m.endTs,
          lastStartTs: m.startTs, lastEndTs: m.endTs, tries: m.tries || 0,
        });
      }
    }
  }

  /**
   * 判断是否应发送一批，o.force 仅用于跨日收尾。
   * @returns {Promise<number>} 本批发送的窗口数
   */
  async function flushV1(day, s, o = {}) {
    if (v1Busy) return 0;
    const items = [...v1Queue.values()].filter(x => x.day === day);
    if (!v1ShouldFlush(items, Date.now(), v1LastAt, o.force === true)) return 0;
    items.sort((a, b) => b.sec - a.sec);
    const batch = items.slice(0, V1_BATCH);
    v1Busy = true;
    try {
      const known = o.known || listTasks(day, NAME_VERSION);
      let named;
      try {
        named = await nameWindows(
          batch.map(x => ({ key: x.key, app: x.app, title: x.title, sec: x.sec, segs: x.segs, startTs: x.startTs, endTs: x.endTs })),
          { settings: s, known, cap: Math.max(20, Number(s.windowNameCap) || 200) });
      } catch (e) {
        // 调用失败：不移出队列、不推进 v1LastAt，下一轮重试。
        log('  V1 攒批调用失败：' + ((e && e.message) || e));
        return 0;
      }
      for (const w of batch) {
        v1Queue.delete(day + '|' + w.key);
        const nm = named.get(w.key);
        if (!nm) continue;
        if (nm.nameFrom === 'model') {
          putWindowName(day, w.key, nm, NAME_VERSION);
          continue;
        }
        // 兜底：tries 加一。两次均未通过名称校验时定稿，
        // 取兜底名与模型返回的最短无效名中较短者（CJK 计 2 宽）。
        const prev = getWindowEntry(day, w.key, NAME_VERSION) || {};
        // 调用层面失败（额度用尽、网络失败、模型漏答）不计入重试次数：
        // 否则一次 API 故障会使当天所有窗口定稿为兜底名，影响全天判定结果。
        const callFail = ['调用失败', '额度用完', '模型没返回'].includes(nm.nameWhy);
        const tries = callFail ? (w.tries || 0) : (w.tries || 0) + 1;
        const final = tries >= V1_TRIES_MAX;
        const picked = final
          ? finalFallbackName(nm.name, [nm.alt, prev.alt])
          : { task: nm.name, alt: [nm.alt, prev.alt].filter(Boolean)[0] || '' };
        putFallbackName(day, w.key, { ...nm, name: picked.name ?? picked.task, tries, alt: picked.alt, final }, NAME_VERSION);
      }
      v1LastAt = Date.now();
      log('  V1 攒批：' + batch.length + ' 个窗口（' + batch.filter(x => x.sec >= 180).length + ' 个 ≥180 秒）');
      return batch.length;
    } finally {
      v1Busy = false;
    }
  }

  // ── V2：closed → judged ──────────────────────────
  //  每轮最多 3 块；命名结果写回快照（closed 同样保存），同一块不重复请求。
  //  分组使用 merge-day 的 planMergeGroups，护栏规则一致；仅 judged 写标签。
  async function runV2Round(day, s, o = {}) {
    if (v2Busy) return 0;
    const st = readDevState(day);
    if (!st || !Array.isArray(st.blocks) || !st.blocks.length) return 0;
    const blocks = st.blocks.slice().sort((a, b) => a.startTs - b.startTs);
    // 无生命周期状态的块（旧路径快照）不处理。
    if (!blocks.some(b => b.state === 'closed' || b.state === 'judged')) return 0;
    const pending = blocks.filter(b => b.state === 'closed');
    if (!pending.length) return 0;
    const labs = labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS });
    // 已有有效标签的块直接沿用，不重复调用。
    for (const b of pending) {
      const l = labs[String(b.startTs)];
      const ln = l && l.blockName;
      // 仅比较名称不足：块被重切（起点相同、终点相差超过 1 分钟）时，
      // 旧名称可能仅描述前半段。判据与显示层、未判统计一致（labels.mjs 的 labelFitsBlock）。
      if (b.v2Done || !l || !ln || !labelFitsBlock(l, b)) continue;
      b.blockName = ln;
      b.nameFrom = l.nameFrom || 'model';
      b.nameWhy = l.nameWhy ?? '';
      b.blockNameShare = l.nameShare || 0;
      b.blockNameHit = l.nameHit || [];
      b.mergePrev = l.mergePrev === true; b.mergeNext = l.mergeNext === true;
      b.v2Done = true;
    }
    const toName = pending.filter(b => !b.v2Done
      || (CALL_FAILS.has(b.v2Why) && (b.v2Fails || 0) < 2));
    const now = Date.now();
    const last = blocks[blocks.length - 1];
    // 「停止满 10 分钟」按最后一次有效活动计算：
    // 仅比较最后一个块的 endTs 会在连续工作但未满 60 分钟定稿时误判为空闲。
    let lastActiveEnd = last ? last.endTs : 0;
    try {
      const live = buildLiveBlocks(o.recs || [], s, { settledUntil: st.settledUntil });
      if (live.open) lastActiveEnd = Math.max(lastActiveEnd, live.open.endTs);
    } catch { /* 无法计算时使用块尾 */ }
    const gapEnded = lastActiveEnd > 0 && now - lastActiveEnd >= adv('v2IdleMs');
    if (!v2ShouldRun({ pending, toName, now, lastAt: v2LastAt.get(day) || 0,
      force: o.force === true, gapEnded })) return 0;

    v2Busy = true;
    try {
      // ① 按块区间重建情节（使用最新窗口名，不调用模型）
      let epsAll = [];
      try {
        const r = await buildDayEpisodes(day, o.recs || [], s, { nameWindows: false });
        epsAll = r.eps || [];
      } catch { epsAll = []; }
      const byBlock = bucketEps(blocks, epsAll);
      const epsOf = b => alignEpisodesToEff(
        (byBlock.get(b.startTs) || []), b.eff);
      const infoOf = b => {
        const eps = epsOf(b);
        // V2 需使用归并后的成分（与标签、界面同一张表）；
        // 传入空 parts 时会回退至按情节名聚合的细表，编号与界面不一致。
        const preview = episodesToResult(b, eps, null, null);
        const info = blockInfoOf(b, eps, preview && preview.parts);
        info._eps = eps;
        return info;
      };

      // ② 命名：仅发送尚无名称的 closed 块
      const known = Object.values(labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS }))
        .filter(l => l && l.blockName)
        .map(l => ({ name: l.blockName, comps: (l.parts || []).slice(0, 3).map(p => p.name) }));
      let named = 0;
      for (const batch of batchesOf(toName, 3)) {
        const res = await nameBlocks(batch.map(infoOf), known, { settings: s, onLog: log });
        batch.forEach((b, i) => applyV2Result(b, res[i]));
        named += batch.length;
      }

      // ③ 分组 + 决定哪些组转 judged
      const byTs = new Map(blocks.map(b => [b.startTs, b]));
      const getLab = ts => {
        const lab = labs[String(ts)];
        if (lab) return lab;
        const b = byTs.get(ts);
        if (!b) return null;
        return { parts: b.parts || [], mergePrev: b.mergePrev === true,
          mergeNext: b.mergeNext === true, episodes: null };
      };
      const { items: groups } = planMergeGroups(blocks, getLab, tiersOf(s));
      const gi = decideJudged(groups, { gapEnded, dayEnd: o.dayEnd === true });
      const judge = new Set();
      for (const i of gi) for (const m of groups[i].members) {
        if (m.state === 'closed' && m.v2Done) judge.add(m.startTs);
      }

      // ④ 写标签 + 改状态
      const pairs = [];
      for (const b of blocks) {
        if (!judge.has(b.startTs)) continue;
        // neutralFill：块转 judged 时将其余无依据部分并入中性，
        // 避免界面保留「未分类」项。
        const result = episodesToResult(b, epsOf(b), null, null, { neutralFill: true });
        result.blockName = b.blockName;
        result.nameFrom = b.nameFrom;
        result.nameWhy = b.nameWhy ?? '';
        result.nameShare = b.blockNameShare ?? 0;
        result.nameHit = b.blockNameHit ?? [];
        result.mergePrev = b.mergePrev === true; result.mergeNext = b.mergeNext === true;
        pairs.push({ block: b, result });
        b.state = 'judged';
        delete b.v2FailAt; delete b.v2Why; delete b.v2Fails;
      }
      if (pairs.length) {
        backupLabelsOnce(day);
        saveLabels(pairs, { keepS: s.keepS, glanceS: s.glanceS });
      }

      // ⑤ 快照：命名结果需落盘，否则下一轮重复请求
      saveSnapshots(day, blocks, { settledUntil: st.settledUntil });
      // 块转 judged 后标记证据快照需重建（合并为一次整份重写）
      if (pairs.length) markEvidenceDirty(day);
      if (pairs.length) {
        const fresh = labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS });
        await rebuildMerges(day, blocks, ts => fresh[String(ts)] || null, s);
      }
      if (named || pairs.length) {
        log('  V2：命名 ' + named + ' 块，转 judged ' + pairs.length + ' 块'
          + (named ? '（' + toName.slice(0, 3).map(b => b.blockName || '—').join('、') + '）' : ''));
      }
      v2LastAt.set(day, Date.now());
      return pairs.length;
    } catch (e) {
      log('  V2 一轮出错：' + ((e && e.message) || e));
      return 0;
    } finally {
      v2Busy = false;
    }
  }

  /**
   * 块生命周期模式。
   *
   * 与 runOne 的区别：不每 30 秒重切整天，仅执行两项操作：
   *   ① 检查当前未定稿段是否结束（静默 10 分钟或满 60 分钟）；
   *   ② 结束后调用 V1、切块、写快照，并推进 settledUntil。
   * 已定稿的块不再参与重算。
   *
   * 仅处理今天。历史日期仍使用原有路径。
   * reasonForced 非空（清算）时跳过结束判断，直接定稿。
   */
  /**
   * 计算顶栏「待处理 N 分钟」状态，为该数值的唯一来源。
   *
   * 统计快照中 state 为 closed 的块（已定稿、尚未判定）。
   * 每次提前返回时均重新统计，判定完成后数值归零。
   *
   * 时间线还会显示已结束但未定稿的段（live.opens 中除最后一段外的项，
   * 由 live-blocks.mjs 作为「待处理」返回），这些段不在快照中。
   * 调用方传入 live 时一并统计，保证顶栏与页面、右侧汇总一致。
   */
  function syncQueueStatus(day, live) {
    try {
      const st = readDevState(day);
      const closed = (st && Array.isArray(st.blocks) ? st.blocks : [])
        .filter(b => b && b.state === 'closed');
      // 使用块的 eff（在电脑前时间）：
      // 该值表示仍需送模型判定的内容量；空闲、锁屏与浮层没有内容。
      // 页面按 span 绘制块，数值较大，差额在悬停说明中显示。
      const durOf = b => Number(b.eff) || Number(b.span) || 0;
      let n = closed.length;
      let sec = closed.reduce((a, b) => a + durOf(b), 0);
      if (live && Array.isArray(live.opens) && live.opens.length) {
        const extra = (live.open ? live.opens.slice(0, -1) : live.opens)
          .filter(o => o && o.state === 'closed');
        n += extra.length;
        sec += extra.reduce((a, o) => a + durOf(o), 0);
      }
      status.pendingBlocks = n;
      status.pendingSeconds = Math.round(sec);
      if (!n) { status.waitText = ''; status.wouldTrigger = null; }
    } catch { /* 无法读取快照时保持原状态 */ }
  }

  async function runLifecycle(recs, day, s, reasonForced) {
    // V1 攒批：每轮先看队列该不该发一批（不受"这段结束没结束"影响）。
    await flushV1(day, s, { known: listTasks(day, NAME_VERSION) });
    const st = readDevState(day) || { blocks: [], settledUntil: 0 };
    // 仅使用当天的记录：runOne 传入全部日期的记录，
    // 直接切块会将多日数据写入当天快照。
    const dayRecs = recs.filter(r => dayKey(r.scrapeAt) === day);
    // 进程启动时补一次：队列仅存内存，重启后丢失。将当天全部未命名窗口
    // 重新入队（含已定稿项），否则这些窗口不会再被请求。
    if (!v1Bootstrapped) {
      v1Bootstrapped = true;
      try {
        const { misses } = await buildDayEpisodes(day, dayRecs, s, { nameWindows: true, mode: 'queue' });
        enqueueV1(day, misses);
      } catch { /* 补入失败时等待下次定稿 */ }
    }
    // V2：判断 closed 块是否应判定（每轮最多 3 块，同一块不重复请求）
    await runV2Round(day, s, { recs: dayRecs });
    // growing* 每轮重算：仅「仍在累积」分支置 1，其他出口保持 0，
    // 避免定稿后仍显示进行中的块。
    status.growingBlocks = 0;
    status.growingSeconds = 0;
    const tail = dayRecs.filter(r => r.scrapeAt >= st.settledUntil);
    if (tail.length < 2) { syncQueueStatus(day); return 'ok'; }

    const live = buildLiveBlocks(dayRecs, s, { settledUntil: st.settledUntil });
    if (!live.open) { syncQueueStatus(day, live); return 'ok'; }

    const now = Date.now();
    const breakMs = (Number(s.breakS) || 600) * 1000;
    const idleEnded = now - live.open.endTs >= breakMs;
    const longEnded = now - live.open.startTs >= 60 * 60 * 1000;
    const ended = idleEnded || longEnded;
    if (!ended && !reasonForced) {
      // 尚未结束：仅更新「正在累积」状态，不产生调用。
      // 该段属于 growing*，不计入 pending*；
      // pending 不得清零：已定稿未判定块与进行中段可同时存在，
      // 需按实际数量统计后再写入 growing。
      status.running = false;
      syncQueueStatus(day, live);
      status.growingBlocks = 1;
      status.growingSeconds = Math.max(1, Math.round(live.open.eff || live.open.span || 0));
      status.wouldTrigger = null;
      status.waitText = '正在累积：已进行 ' + Math.round((live.open.span || 0) / 60)
        + ' 分钟（停止输入满 10 分钟或满 60 分钟时定稿）';
      return 'ok';
    }
    // 满 60 分钟为强制切分，并非该段实际结束；此时保留最后一块不写入，
    // 下次定稿时与新段一并重新划分，避免每小时在边界产生短块。
    // 静默结束时同样保留最后一块：下一段首块可能需要与其合并。
    // 仅当整段只切出一块时直接写入，否则 settledUntil 不推进会导致循环。

    busy = true;
    status.running = true;
    try {
      // 定稿时仅将缺少名称的窗口入队，不立即调用模型（攒批）。
      // 切块规则全部位于 lifecycle-blocks.mjs，此处仅负责入队、写快照与推进状态。
      const once = await settleOnce({ day, recs: tail, s, nameWindows: true });
      enqueueV1(day, once.misses);
      if (!once.closed.length) { syncQueueStatus(day); return 'ok'; }
      const { write, settledUntil, pending } = once;

      // 跨批次合并：与已定稿的最后一块（规则 ④-2，三个条件同时成立才并）
      const blocksAll = st.blocks.slice();
      const writeArr = write.slice();
      if (writeArr.length) {
        const prevB = blocksAll[blocksAll.length - 1];
        const nb = mergeAcrossBatch({ prev: prevB, cur: writeArr[0], s });
        if (nb) {
          blocksAll[blocksAll.length - 1] = nb;
          writeArr.shift();
        }
      }

      // 已定稿块原样写回，新块追加在其后。
      // 最后一次短块处理的范围为全天，而非单次定稿段。
      const merged = finalizeBlocks([...blocksAll, ...writeArr.map(toSnapshotBlock)], s);
      saveSnapshots(day, merged, { settledUntil });

      status.lastRunAt = Date.now();
      status.lastRunBlocks = write.length;
      status.lastError = '';
      // 「等判」数值按快照实际统计，避免固定值在判定完成后仍持续显示（见 syncQueueStatus）。
      syncQueueStatus(day);
      status.wouldTrigger = null;
      status.waitText = '';
      log('  定稿一段：' + write.length + ' 块（' + (idleEnded ? '段已结束' : '满 60 分钟') + '）→ '
        + write.map(b => b.ruleName || b.blockName || '—').join('、')
        + (pending ? '　最后一块留待下次' : ''));
      return 'settled';
    } catch (e) {
      backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX) : BACKOFF_START;
      nextAllowedAt = Date.now() + backoff;
      status.lastError = String(e.message || e);
      status.backoffUntil = nextAllowedAt;
      log('  定稿出错：' + e.message + '　→　' + Math.round(backoff / 1000) + ' 秒内不再试');
      return 'stop';
    } finally {
      busy = false;
      status.running = false;
    }
  }

  // 判定某日待判块：今天使用实时链路，其他日期使用补作业或清算（同一 V2 链路）。
  // 返回 'stop' 表示应停止本轮（失败退避）。
  async function runOne(recs, day, s, reasonForced) {
    const dayRecs = recs.filter(r => dayKey(r.scrapeAt) === day);
    if (dayRecs.length < 2) return 'ok';
    if (day === dayKey(Date.now())) return runLifecycle(recs, day, s, reasonForced);
    return runCatchupDay(recs, day, s);
  }

  /**
   * 补作业与清算：将存在未判定块的日期通过当天使用的 V2 链路判定完成。
   *
   * 无快照时先回放切分（纯计算，不调用模型），然后交由 runV2Round 处理，
   * 与当天判块使用同一链路、提示词与额度。
   * 失败必须记录（status.catchupError 与运行日志）：静默跳过会导致该日期
   * 无法补全，而界面仍显示正常。
   */
  async function runCatchupDay(recs, day, s) {
    if (isSealed(day)) return 'ok';      // 封存日期不补判
    const dayRecs = recs.filter(r => dayKey(r.scrapeAt) === day);
    if (dayRecs.length < 2) return 'ok';

    // ① 无块快照：回放该日，将切分结果写入快照
    const st = readDevState(day);
    if (!st || !Array.isArray(st.blocks) || !st.blocks.length) {
      let blocks = [];
      try {
        const r = await replayDay({ day, recs: dayRecs, s });
        blocks = (r && r.blocks) || [];
      } catch (e) {
        status.catchupError = day + '：回放切块失败（' + ((e && e.message) || e) + '）';
        log('  补作业 ' + day + '：回放切块失败 —— ' + ((e && e.message) || e));
        return 'ok';
      }
      if (!blocks.length) {
        status.catchupError = day + '：有记录但切不出块';
        log('  补作业 ' + day + '：有记录但切不出块');
        return 'ok';
      }
      saveSnapshots(day, blocks.map(toSnapshotBlock), { settledUntil: 0 });
      status.catchupBuilt = (status.catchupBuilt || 0) + 1;
      log('  补作业 ' + day + '：没有块快照，已回放切出 ' + blocks.length + ' 块');
    }

    // ② 快照之后可能存在未定稿尾部（进程在块进行中退出）。
    // 不补入时该段仅在页面可见（dayView 使用 tailBlocksAfter 现算），
    // 判块读取快照，该段不会被判定。
    const snap = readDevBlocks(day) || [];
    if (snap.length) {
      try {
        const withTail = await tailBlocksAfter(snap, dayRecs, s, day);
        if (withTail.length > snap.length) {
          const stNow = readDevState(day);
          // 已有块原样保留，仅转换新增尾部块：
          // 对整份快照重新执行 toSnapshotBlock 会清除 v2Done、blockName 等字段。
          const add = withTail.slice(snap.length).map(toSnapshotBlock);
          saveSnapshots(day, [...snap, ...add],
            { settledUntil: (stNow && stNow.settledUntil) || 0 });
          status.catchupBuilt = (status.catchupBuilt || 0) + 1;
          log('  补作业 ' + day + '：快照后还有 ' + (withTail.length - snap.length) + ' 块尾巴，已补进快照');
        }
      } catch { /* 无法补出尾部时按原快照判定 */ }
    }

    // ③ 交由 V2：force 与 dayEnd（该日已结束，所有分组转为 judged）
    const n = await runV2Round(day, s, { recs: dayRecs, force: true, dayEnd: true });
    if (n) {
      status.catchupJudged = (status.catchupJudged || 0) + n;
      log('  补作业 ' + day + '：V2 判了 ' + n + ' 块');
    } else {
      status.catchupNoop = (status.catchupNoop || 0) + 1;
    }
    return n ? 'judged' : 'ok';
  }

  /**
   * 清算指定日期：判定该日无标签或含 unknown 的块。
   *
   * 当前不存在「复判仍 unknown 时归入中性」的步骤；仅将 closed 块送入 V2 命名链路，
   * 类别依据继承，判定完成后标记为 judged。
   *
   * 使用 V2 链路（runCatchupDay），不设块数或时长门槛，存在未判块即执行。
   * 每轮最多 3 块；完成后重新统计剩余，直至清零或无进展。
   * 额度用尽时 runOne 返回 stop，并记录至 sweeping.error。
   */
  async function sweepDay(day, recsArg) {
    if (sweeping && sweeping.running) return sweeping;
    if (isArchived(day) || isSealed(day)) {
      sweeping = { day, total: 0, done: 0, calls: 0, running: false, startedAt: Date.now(),
                   finishedAt: Date.now(), error: '' };
      return sweeping;
    }
    const recs = recsArg || await getRecords();
    const s = readSettings();
    const total = await pendingCount(recs, day, s);
    sweeping = { day, total, done: 0, calls: 0, running: true, startedAt: Date.now(),
                 finishedAt: 0, error: '' };
    // 调用次数按当天 usage 增量计算（页面触发的清算记入今天）。
    // 仅统计 V2 档位；历史日期不调用 V1。
    const v2Calls = () => {
      try { const k = usageKindsToday(); return (k['block-name'] || 0) + (k['v2-rerun'] || 0); }
      catch { return 0; }
    };
    if (!total) {
      sweeping.running = false;
      sweeping.finishedAt = Date.now();
      await finalizeDay(day, recs, s);
      return sweeping;
    }
    log('  开始清算 ' + day + '：' + total + ' 块待判');
    try {
      for (let round = 0; round < SWEEP_MAX_ROUNDS; round++) {
        const pend = await pendingList(recs, day, s);
        if (!pend.length) break;
        const before = v2Calls();
        const r = await runOne(recs, day, s, '清算 ' + day);
        sweeping.calls += Math.max(0, v2Calls() - before);
        // 记录本轮已尝试且复判后仍超过门槛的块，同一进程内不重复调用。
        const fresh = labelsForDay(day, { keepS: s.keepS, glanceS: s.glanceS });
        for (const b of pend) {
          const l = fresh[String(b.startTs)];
          if (l && Number(l.savedAt) >= sweeping.startedAt && needsJudge(l, b.eff)) {
            sweepTried.add(day + '|' + b.startTs);
          }
        }
        const left = await pendingCount(recs, day, s);
        sweeping.done = Math.max(0, Math.min(total, total - left));
        if (r !== 'judged') {
          if (left && r === 'stop') sweeping.error = '额度用完或调用失败';
          break;
        }
      }
    } catch (e) {
      sweeping.error = String(e && e.message || e);
    } finally {
      sweeping.running = false;
      sweeping.finishedAt = Date.now();
      const left = await pendingCount(recs, day, s);
      // 清算完成后定稿：清除块起点变化后失效的旧标签，并写入最终快照。
      if (!left) await finalizeDay(day, recs, s);
      log('  清算结束 ' + day + '：剩 ' + left + ' 块'
        + (sweeping.error ? '（' + sweeping.error + '）' : ''));
    }
    return sweeping;
  }

  /**
   * 单日定稿：dev 切块日内块起点可能变化，导致旧起点标签失效。
   * 清算完成后按最终块表清理，并写入最终快照。
   * 仅适用于 dev 链路，且仅处理该日。
   */
  async function finalizeDay(day, recs, s) {
    try {
      const dayRecs = recs.filter(r => dayKey(r.scrapeAt) === day);
      if (dayRecs.length < 2) return;
      // 生命周期模式下块快照为实时定稿累积的结果，具有权威性。
      // 有快照时仅清理失效标签，不重新切块，避免清算后块集合变化。
      const snap = readDevBlocks(day);
      if (Array.isArray(snap) && snap.length) {
        const removed = pruneDay(day, new Set(snap.map(b => String(b.startTs))));
        if (removed) log(`  ${day} 定稿：清掉 ${removed} 条悬空标签（保留生命周期快照）`);
        return;
      }
      const { blocks, dev } = await blocksOf(day, dayRecs, s);
      if (!dev) return;
      const removed = pruneDay(day, new Set(blocks.map(b => String(b.startTs))));
      saveDevBlocks(day, blocks);
      if (removed) log(`  ${day} 定稿：清掉 ${removed} 条旧块起点的标签`);
    } catch (e) {
      log('  定稿失败：' + (e && e.message || e));
    }
  }

  log('  调度已启动：每 30 秒看一次该不该调 AI（攒批，不是一块一调）');
  const timer = setInterval(tick, TICK_MS);
  setTimeout(tick, 5000);          // 启动 5 秒后执行一次（补作业）

  return { stop: () => clearInterval(timer), getStatus,
    // 用户确认「补判」后放行隔夜补作业，下一轮执行，无需重启
    approveCatchup: () => { catchupApproved = true; catchupHold = false; status.catchupWait = null; nextAllowedAt = 0; return true; },
  };
}
