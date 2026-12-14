// ============================================================================
//  台账登记表与落档自检
//
//  用于保证各账本持续写入，不因迭代遗漏。
//
//  此前账本缺少检查机制：
//    · 各账本仅在调用时写入，停止写入无法察觉；
//    · 多数账本没有页面入口，只能直接查看文件；
//    · 问题定位困难的原因之一，是所查账本可能从未被写入。
//
//  实现方式：
//    · 登记表一份，每本账一行：位置、写入方、保留期、稠密或稀疏；
//    · 自检时现读各目录的最后写入时刻，展示在「判定详情」页顶部。
//    · 新增账本必须在此登记，否则自检中显示为未登记。
//
//  dense 表示稠密账：电脑使用且判定运行时应有持续写入（判定流水、总账、抽样等）。
//  稀疏账（申诉、异常、复用）整天无记录属于正常，仅报告最后写入时刻，不报警，
//  避免长期报警导致提示失效。
//
//  witness 表示该账本由哪些 AI 调用档位触发，取值为 usage.json 中 kinds 的原始键名。
//  自检仅在「这些档位当天有调用而本账本未写入」时报警。
//  此前所有账本共用当天全部 AI 调用数作为判据，导致桌面端未发生判定时
//  抽样流水等账本误报。未声明 witness 时，任一档位调用均计入。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { ERROR_KEEP_DAYS } from './error-log.mjs';
import { APPEAL_KEEP_DAYS } from './appeal-log.mjs';
import { AI_CALL_KEEP_DAYS } from './ai-call-log.mjs';
import { SAMPLE_KEEP_DAYS } from '../observers/desktop/sample-log.mjs';
import { RENDER_KEEP_DAYS } from '../observers/desktop/render-log.mjs';
import { MEM_KEEP_DAYS } from '../observers/desktop/grab-host.mjs';
import { GRAB_DIAG_KEEP_DAYS } from '../observers/desktop/grab-diag.mjs';
import { WINDOW_NAME_KEEP_DAYS } from '../observers/day/window-names.mjs';

import { dataPath } from './paths.mjs';

/**
 * 每本账一项。
 *
 * keepDays 一律从各模块导出的常量读取，不在此写死数值，避免清理逻辑与展示不一致。
 * decisions 除外：其常量位于 server.mjs，由调用方通过 overrides 传入。
 */
export const LEDGER_REG = [
  { id: 'ai-calls', name: 'AI 总账', rel: 'shared/ai-calls', kind: 'dir',
    keepDays: AI_CALL_KEEP_DAYS, dense: true, panel: '/judgement',
    writer: 'ai-client.mjs 的 callModel（九处调用点）+ 扩展 POST /api/ai-calls',
    what: '每一次 AI 调用的完整往来（提示词 + 模型原话）与结论。**判定详情页的数据源**' },

  { id: 'decisions', name: '判定流水', rel: 'observers/desktop/decisions', kind: 'dir',
    keepDays: null, dense: true, panel: '/v2',
    writer: 'server.mjs 的 /api/decisions（桌面端 + 扩展都报这个口）',
    what: '每一次**判定**（走 AI 的、缓存命中的、规则放行的）' },

  // 本账本此前仅在「存储与台账」中登记，导致「今天应写未写」检查遗漏判块主要产出。
  { id: 'ai-labels', name: '判块标签', rel: 'observers/day/labels', kind: 'dir',
    keepDays: null, dense: true, panel: '/v2',
    witness: ['block-name', 'v2-rerun', 'block'],
    writer: 'labels.mjs 的 saveLabels（V2 判完后写；按天分文件，2026-11-15）',
    what: '每块的结论、成分与任务名。**时间线判断的核心** —— 它丢了等于历史全部变成未判' },

  // 历史日永久显示快照：稀疏账，仅在封存或归档后生成一次，之后不再写入。
  { id: 'day-snapshots', name: '历史日显示快照', rel: 'observers/day/day-snapshots', kind: 'dir',
    keepDays: null, dense: false, panel: '/',
    writer: 'day-snapshot.mjs 的 writeDaySnapshot（调度器封存后生成；启动补最近缺失）',
    what: '封存 / 归档后固化的日视图、周视图与块详情标签。原始明细删除后页面仍靠它渲染' },

  // 块证据快照：稀疏账，仅在块判定完成、申诉改判、迟到行或封存时写入，
  // 不参与「应写未写」报警。
  { id: 'evidence-blocks', name: '块证据快照', rel: 'observers/day/evidence-blocks', kind: 'dir',
    keepDays: null, dense: false, panel: '/v2',
    writer: 'evidence-blocks.mjs 的 rebuildDay（块转 judged / 申诉改判 / 迟到行 / 封存前）',
    what: '块内每条判定与网页访问段的转译结果（16 字段）。判定流水过期后块详情的唯一依据' },

  { id: 'samples', name: '抽样流水', rel: 'observers/desktop/samples', kind: 'dir',
    keepDays: SAMPLE_KEEP_DAYS, dense: true, panel: '/v2',
    witness: ['sample', 'vision'],
    writer: 'sample-log.mjs 的 recordSample',
    what: '每一次真去抓屏 / 读屏（成功、走读图、失败、取消都记）' },

  // keepDays 为 null 表示永久保留：逐次明细在「抽样流水」中仅保留 90 天，
  // 性能对比需要长期数据；该账本每天一行、数十字节，长期占用有限。
  // 永久保留的前提是不含屏幕内容，仅记录次数、耗时与拦截原因标签；
  // 包含屏幕文字明细的抽样流水仍按保留期过期。
  { id: 'perf', name: '性能账', rel: 'observers/desktop/perf.jsonl', kind: 'file',
    keepDays: null, dense: false, panel: '/judgement',
    writer: 'perf-log.mjs 的 rollPerf（每天跨零点时把前一天汇总成一行）',
    what: '**一天一行**的耗时汇总：抽样次数、抓屏总时长与分段（UIA / 截图 / OCR / PowerShell 启停）、模型耗时、以及"该抽却没抽"被哪一条挡回去的计数' },

  // 常驻抓屏宿主的内存与调用轨迹，用于确定重建阈值。
  // 仅记录数值（RSS、耗时、重建原因），不含屏幕内容。
  { id: 'host', name: '抓屏宿主内存账', rel: 'observers/desktop/host-memory.jsonl', kind: 'file',
    keepDays: MEM_KEEP_DAYS, dense: false, panel: '/judgement',
    writer: 'grab-host.mjs 的 logMem（宿主就绪 / 每次抓屏 / 重建 / 超时 / 启动失败）',
    what: '常驻抓屏宿主的基线内存、每次抓屏后的 RSS 与耗时、重建原因。用来给健康阈值定数据口径，不含屏幕内容' },

  // 小程序开屏广告命中账，保留期 30 天。
  { id: 'grab-diag', name: '小程序开屏广告命中账', rel: 'observers/desktop/grab-diag.jsonl', kind: 'file',
    keepDays: GRAB_DIAG_KEEP_DAYS, dense: false, panel: '/judgement',
    writer: 'window-judge.mjs 的 logGrab（只在抓到开屏广告、ad=1 时写一行）',
    what: '小程序窗口抓到开屏广告的那一次：小程序名、抓屏走的哪条腿、读到多少字、耗时分段、广告文案前 60 字（AdContent）；用来复盘"广告命中后有没有重抓、抓到了什么广告"' },

  { id: 'mask-render', name: '遮罩渲染耗时', rel: 'observers/desktop/mask-render', kind: 'dir',
    keepDays: RENDER_KEEP_DAYS, dense: false, panel: '/judgement',
    writer: '外壳（app/main.mjs）算完 POST 到 /api/mask-render，由 render-log.mjs 落盘',
    what: '每一次遮罩「窗口显示出来 → 页面把布画完」花了多久 —— "判定 → 用户看见"这条链的最后一棒' },

  { id: 'appeals', name: '申诉流水', rel: 'shared/appeals', kind: 'dir',
    keepDays: APPEAL_KEEP_DAYS, dense: false, panel: '/judgement',
    writer: 'appeal-log.mjs 的 recordAppeal（两端申诉各一处）',
    what: '每一次申诉 —— 采纳 / 驳回 / 没受理三种都记，含提示词全文' },

  { id: 'errors', name: '异常流水', rel: 'shared/errors', kind: 'dir',
    keepDays: ERROR_KEEP_DAYS, dense: false, panel: '/errors',
    writer: 'error-log.mjs 的 recordError（callModel + 五处解析失败）',
    what: '每一次"没拿到可用结论"的模型调用：错误原文 + 提示词 + 模型原话' },

  { id: 'usage', name: '用量账', rel: 'shared/usage.json', kind: 'file',
    keepDays: null, dense: true, panel: '/v2',
    writer: 'settings.mjs 的 recordUsage（所有调用点）',
    what: '每天每档调了几次、花了多少 token。⚠ 只记次数，**不记内容**' },

  // 首装首次对接的整包备份：稀疏账，只在全新数据根收到扩展第一次推送时写一次，
  // 之后不再写入；不含屏幕内容，但含旧名单、站点表与浏览器侧模型配置。
  { id: 'browser-seed-backup', name: '扩展设置种子备份',
    rel: 'shared/browser-settings.seed-backup.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'server.mjs 的 /api/browser-settings（rev=0 时整包备份，不导入）',
    what: '新装首次对接时扩展推上来的旧设置快照（名单、站点表、页面结论、浏览器侧模型配置）。**不参与运行**，仅供人工恢复' },

  // 界面偏好：页面在每次用户改动后防抖写入，通常一天只有几次；稀疏账。
  { id: 'ui-state', name: '界面偏好',
    rel: 'shared/ui-state.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'server.mjs 的 POST /api/ui-state（页面镜像：引导、主题、字号、密度、浮窗位置）',
    what: '界面偏好的权威副本，随数据根迁移；localStorage 只作即时缓存。删除等于界面回到默认值' },

  { id: 'window-cache', name: '判定缓存', rel: 'observers/desktop/window-cache.json', kind: 'file',
    keepDays: null, dense: false, panel: '/',
    writer: 'window-judge.mjs 的 writeCache',
    what: '判过的结论（快照，不是历史）。带提示词指纹，改了规则整份作废' },

  // 归档索引永久保留：原始记录、判定流水与抽样等按天文件在归档时删除，
  // 该日仅保留此处的一行日汇总与 ai-labels 中的结论。
  // dense 为 false：仅在跨过保留期时写入。
  { id: 'archive', name: '归档索引', rel: 'shared/archive.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'server.mjs 的 archiveOldDays',
    what: '已归档的日期与每日汇总（工作 / 沟通 / 分心 / 休息 / 未判秒数、程序前 8、释放字节数）。⚠ 不含屏幕文字' },

  // V1（窗口级命名）的结果仅当天复用（见模块头），一天一个文件；
  // 标题相同不代表同一事项，因此不跨天读取。
  // 兜底名在调度器路径同样落盘（putFallbackName）。
  { id: 'window-names', name: '窗口名缓存', rel: 'observers/day/window-names', kind: 'dir',
    keepDays: WINDOW_NAME_KEEP_DAYS, dense: false, panel: null,
    witness: ['window-name'],
    writer: 'window-names.mjs 的 putWindowName（scheduler.mjs 的 flushV1 调完 nameWindows 后写）',
    what: 'V1 给窗口起的任务名（app|title → 名字 + 类别），只当天复用；超期文件自动清理' },

  // V2 块级合并结果（相邻块是否属于同一事项及合并后名称）。
  // 可由标签与 V2 提示词重建；单日数 KB，永久保留，历史时间线据此折叠合并块。
  { id: 'merges', name: '块级合并结果', rel: 'observers/day/merges', kind: 'dir',
    keepDays: null, dense: false, panel: null,
    witness: ['block-name'],
    writer: 'merge-day.mjs 的 rebuildMerges（调度器判完一批、重跑脚本判完一天后写）',
    what: '每组合并块的成员、起止、间隔，以及**合并组重新命名**的结果' },

  { id: 'no-content', name: '无内容账本', rel: 'observers/desktop/no-content.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'no-content.mjs 的 recordNoContent',
    what: '「这个程序抓了也读不出内容」白抓了几次，24 小时内不再反复抓屏' },

  // 判定模式总开关的切换时刻，仅追加写入，每次实际切换写一行。
  // Day 判块据此区分「该时段无法判定」与「该时段判定已关闭」。
  // 稀疏账：整天不切换时无写入，不报警。
  { id: 'observe-log', name: '判定开关流水', rel: 'shared/observe-log.jsonl', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'settings.mjs 的 writeSettings（observeOn 真的变了才写）',
    what: '「判定模式」每次开/关的时刻与来源；Day 据此把未分类归到 off，而不是"原因没记"' },

  // 锁定清单：记录已锁定的日期。锁定后标签、块快照与合并结果一律拒绝写入，
  // 保证历史数据在修改代码之外不会被改动。
  // 对外名称统一为「锁定」，代码标识符仍为 sealed。
  { id: 'sealed', name: '锁定清单', rel: 'shared/sealed.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'scheduler.mjs 的锁定扫描（解锁只走 dev/unseal.mjs）',
    what: '已锁死的日期、锁定时刻与原因；锁定后一切写入被拒绝，读不受影响' },

  // 解封审计：每次解封记录一条，同时记录历史字段迁移（action=migrate）。
  // 缺少审计记录会使历史修改无法追溯。
  { id: 'seal-audit', name: '解封与迁移审计', rel: 'shared/seal-audit.jsonl', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'shared/seal.mjs 的 unsealDay（dev/unseal.mjs 调用）；历史字段清理脚本已于 2026-12-04 删除',
    what: '每次解封与历史字段迁移的日期、时间、原因、执行者 —— 用来证明历史没有被悄悄改过' },

  // 更新检查状态：每次自动或手动检查后覆盖写入；稀疏账，不含使用数据。
  { id: 'update-state', name: '更新检查状态', rel: 'shared/update-state.json', kind: 'file',
    keepDays: null, dense: false, panel: null,
    writer: 'app/main.mjs 的 runUpdateCheck（外壳进程）',
    what: '上次成功检查与尝试时间、当日尝试次数、已提示过的版本号与上次查到的版本信息；只记录与官网版本号比对的结果' },

];

/** 本地日期字符串。不能使用 toISOString（UTC），否则晚间会相差一天。 */
function dayOf(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/** 返回文件或目录最后一次写入的时间（文件系统 mtime），从未写入时返回 null。 */
function lastWrite(abs, kind) {
  try {
    if (kind === 'file') return fs.statSync(abs).mtimeMs;
    let last = 0, n = 0, bytes = 0;
    for (const f of fs.readdirSync(abs)) {
      let st;
      try { st = fs.statSync(path.join(abs, f)); } catch { continue; }
      if (!st.isFile()) continue;
      n++; bytes += st.size;
      if (st.mtimeMs > last) last = st.mtimeMs;
    }
    // 目录存在但没有文件时同样视为从未写入；
    // 返回 {last:0} 会使页面显示 1970 年，无法反映实际状态。
    if (!n) return null;
    return { last, n, bytes };
  } catch {
    return null;         // 文件或目录不存在：该账本从未写入
  }
}

/**
 * 返回各账本的当前状态。
 *
 * @param overrides { decisions: DEC_KEEP_DAYS }，该账本的常量位于 server.mjs，
 *                  由调用方传入（见 LEDGER_REG 的说明）。
 * @param todayUsage 当天调用次数与各档次数：{ calls, kinds }（kinds 来自
 *                  settings.mjs 的 usageKindsToday()，键名与 usage.json 一致）。
 *                  同时接受纯数字（旧调用方），此时所有账本按全部调用数计算。
 */
export function ledgerStatus(overrides = {}, todayUsage = {}) {
  const usage = typeof todayUsage === 'number' ? { calls: todayUsage, kinds: {} } : (todayUsage || {});
  const allCalls = Number(usage.calls) || 0;
  const kinds = usage.kinds || {};
  const today = (() => {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
         + '-' + String(d.getDate()).padStart(2, '0');
  })();
  return LEDGER_REG.map(L => {
    const abs = dataPath(L.rel);
    const got = lastWrite(abs, L.kind);
    const info = (L.kind === 'file')
      ? (got ? { last: got, n: 1, bytes: null } : null)
      : (got || null);
    // 目录账需要文件大小统计，单文件账直接读取文件大小
    let bytes = info ? info.bytes : 0;
    if (L.kind === 'file' && got) {
      try { bytes = fs.statSync(abs).size; } catch { bytes = 0; }
    }
    const last = info ? Math.round(info.last) : null;
    // 判据为「今天是否写入」，而非「距上次写入的时长」：
    // 抽样流水仅在调用 AI 时写入，多数窗口命中名单或规则后直接放行，长时间无记录属于正常。
    // 仅认该账本自身的触发档位（见 witness）：
    // 使用全部调用数会导致桌面端未发生判定时仍报警。
    const writtenToday = last != null && dayOf(last) === today;
    const dueCalls = (L.witness && L.witness.length)
      ? L.witness.reduce((a, k) => a + (Number(kinds[k]) || 0), 0)
      : allCalls;
    return {
      id: L.id, name: L.name, rel: L.rel, kind: L.kind,
      // 优先使用调用方传入的 overrides（明细证据保留期为设置项），
      // 缺失时退回模块常量。
      keepDays: overrides[L.id] != null ? overrides[L.id]
        : (L.keepDays != null ? L.keepDays : null),
      dense: !!L.dense, panel: L.panel || null,
      writer: L.writer, what: L.what,
      // never 表示该账本从未写入（目录或文件不存在）
      never: !info,
      last,
      writtenToday,
      // 该账本当天应写入的触发次数（声明 witness 时仅统计所列档位）
      dueCalls,
      // 应写未写：触发档位当天有调用，本账本没有写入
      missing: !!L.dense && !!info && !writtenToday && dueCalls > 0,
      files: info ? info.n : 0,
      bytes: bytes || 0,
    };
  });
}
