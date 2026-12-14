// ═══════════════════════════════════════════════════════════════════════
//  数据（生成器塞进来的）
// ═══════════════════════════════════════════════════════════════════════
// 数据由本地服务提供，页面实时更新：设置改动后刷新即生效，无需重新生成。
// 以下字段名沿用采集格式的短名，与网页访问段、片段无关。
let RECS = [];
let ALL = [], DAYS = [];
// 每天的采集记录数（日期下拉显示）。由服务端按文件行数统计。
// 不能从 ALL 现数：ALL 只包含当前查看的那一天。
let COUNTS = {};

// ═══════════════════════════════════════════════════════════════════════
//  界面
// ═══════════════════════════════════════════════════════════════════════
const $ = id => document.getElementById(id);
const PALETTE = ['#3b82f6','#8b5cf6','#10b981','#f59e0b','var(--bad-text)','#06b6d4',
                 '#ec4899','#84cc16','#6366f1','#f97316','#14b8a6','#a855f7'];
const _cc = new Map();
function colorOf(app){
  if(!_cc.has(app)){
    let h = 2166136261;
    for(const c of app){ h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
    _cc.set(app, PALETTE[(h>>>0) % PALETTE.length]);
  }
  return _cc.get(app);
}
const pad2 = n => String(n).padStart(2,'0');

// ═══════════════════════════════════════════════════════════════════════
//  数据根身份与界面偏好（2026-12-12）
//
//  服务端在页面最前面注入 window.__FOXUS_UI_BOOT__ = {rootId, state, updatedAt}。
//  这里只做两件事：
//    1. 首帧前用数据根里的值校正 localStorage：root-id 不同 = 换了数据根，清空
//       （回到首态）；root-id 缺失 = 新机器 / 清过用户态，从数据根恢复。
//    2. 之后每次界面偏好变化，先写 localStorage（即时），再防抖镜像到数据根。
//  因此正常启动零额外开销；只有换数据根或换机器时才触发一次校正。
// ═══════════════════════════════════════════════════════════════════════
const UI_BOOT = (typeof window !== 'undefined' && window.__FOXUS_UI_BOOT__) || null;
const UI_ROOT_KEY = 'fc-root-id';
const UI_DIRTY_KEY = 'fc-ui-dirty';
// 与 shared/ui-state.mjs 的 UI_STATE_KEYS 必须一致。
const UI_MIRROR_KEYS = [
  'fc-guide-done2', 'fc-guide-open', 'fc-guide-pos2',
  'fc-light', 'focusFontScale', 'focusFontBase',
  'fc-day-density', 'fc-week-density', 'foxus-sum-mode',
];
const UI_PENDING = Object.create(null);
// 只在本机有效、不镜像，但换数据根时同样要清掉的键。
const UI_LOCAL_ONLY_CLEAR = ['fc-guide-skip', 'fc-sleep-resume'];
let UI_TIMER = 0;
let UI_NEED_PUSH = false;

function uiLocalGet(k){ try{ return localStorage.getItem(k); }catch{ return null; } }
function uiLocalSet(k, v){ try{ localStorage.setItem(k, v); }catch{ /* 存储不可用：忽略 */ } }
function uiLocalDel(k){ try{ localStorage.removeItem(k); }catch{ /* 存储不可用：忽略 */ } }

// 首态清理：当天额度提醒的去重键不属于用户配置，换数据根时一并清掉。
function uiClearEphemeral(){
  try{
    const drop = [];
    for(let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i);
      if(k && k.indexOf('fcLimWarn:') === 0) drop.push(k);
    }
    for(const k of drop) localStorage.removeItem(k);
  }catch{ /* 存储不可用：忽略 */ }
}

function uiAdoptServer(){
  const st = (UI_BOOT && UI_BOOT.state) || {};
  for(const k of UI_MIRROR_KEYS){
    if(typeof st[k] === 'string') uiLocalSet(k, st[k]);
    else uiLocalDel(k);
  }
}

(function uiBootApply(){
  if(!UI_BOOT || !UI_BOOT.rootId) return;   // 数据根不可写：退回纯 localStorage
  const root = UI_BOOT.rootId;
  const cur = uiLocalGet(UI_ROOT_KEY);
  const hasServer = !!(UI_BOOT.state && Object.keys(UI_BOOT.state).length);
  if(cur && cur !== root){
    // 数据根换了：旧缓存作废，采用新根的值（通常为空 = 首态）。
    for(const k of UI_MIRROR_KEYS) uiLocalDel(k);
    for(const k of UI_LOCAL_ONLY_CLEAR) uiLocalDel(k);
    uiClearEphemeral();
    uiLocalDel(UI_DIRTY_KEY);
    uiAdoptServer();
  } else if(!cur){
    if(hasServer){
      // 新机器或清过用户态：从数据根恢复全部界面偏好。
      uiAdoptServer();
    } else {
      // 老用户升级或全新安装：本机值有效，稍后写入新数据根。
      UI_NEED_PUSH = true;
      uiLocalSet(UI_DIRTY_KEY, '1');
    }
  } else if(uiLocalGet(UI_DIRTY_KEY) === '1'){
    UI_NEED_PUSH = true;                    // 上次镜像未确认成功：重推
  }
  uiLocalSet(UI_ROOT_KEY, root);
})();

function uiMirror(key, val){
  if(!UI_BOOT || !UI_BOOT.rootId) return;
  UI_PENDING[key] = val;
  uiLocalSet(UI_DIRTY_KEY, '1');
  if(!UI_TIMER) UI_TIMER = setTimeout(() => uiFlush({ keepalive: false, beacon: false }), 500);
}

/**
 * 发送镜像。失败时把未确认的键放回队列（不覆盖期间产生的更新值）。
 * beacon 仅用于页面卸载：不保证回执，保留 dirty，下次启动重推（写入幂等）。
 */
function uiFlush(opt){
  opt = opt || {};
  if(UI_TIMER){ clearTimeout(UI_TIMER); UI_TIMER = 0; }
  const keys = Object.keys(UI_PENDING);
  if(!keys.length) return;
  const patch = {};
  for(const k of keys){ patch[k] = UI_PENDING[k]; delete UI_PENDING[k]; }
  const body = JSON.stringify({ rootId: UI_BOOT.rootId, patch });
  if(opt.beacon && navigator.sendBeacon){
    try{
      if(navigator.sendBeacon('/api/ui-state', new Blob([body], { type: 'application/json' }))) return;
    }catch{ /* 回退到 fetch */ }
  }
  const restore = () => {
    for(const k of Object.keys(patch)) if(!(k in UI_PENDING)) UI_PENDING[k] = patch[k];
    uiLocalSet(UI_DIRTY_KEY, '1');
  };
  try{
    fetch('/api/ui-state', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body, keepalive: !!opt.keepalive,
    }).then(r => {
      if(!r.ok) throw new Error('HTTP ' + r.status);
      if(!Object.keys(UI_PENDING).length) uiLocalDel(UI_DIRTY_KEY);
    }).catch(restore);
  }catch{
    restore();
  }
}

function uiPushAll(opt){
  if(!UI_BOOT || !UI_BOOT.rootId) return;
  for(const k of UI_MIRROR_KEYS){
    const v = uiLocalGet(k);
    UI_PENDING[k] = (v === null ? null : v);
  }
  uiLocalSet(UI_DIRTY_KEY, '1');
  uiFlush(opt);
}

function uiFlushDirty(){
  if(!UI_BOOT || !UI_BOOT.rootId) return;
  const unloading = document.visibilityState === 'hidden' || !!window.__FOXUS_UNLOADING__;
  const opt = { keepalive: true, beacon: unloading };
  if(Object.keys(UI_PENDING).length) uiFlush(opt);
  else if(uiLocalGet(UI_DIRTY_KEY) === '1') uiPushAll(opt);
}

/** 写界面偏好：localStorage 即时生效，再异步镜像。immediate 用于引导完成、主题切换。 */
function uiSet(key, val, immediate){
  const s = String(val);
  const old = uiLocalGet(key);
  uiLocalSet(key, s);
  if(old === s) return;                     // 值未变：不产生镜像写入
  uiMirror(key, s);
  if(immediate) uiFlush({ keepalive: true, beacon: false });
}

/** 删界面偏好键（用于镜像删除）。 */
function uiDel(key, immediate){
  uiLocalDel(key);
  if(UI_MIRROR_KEYS.indexOf(key) < 0) return;
  uiMirror(key, null);
  if(immediate) uiFlush({ keepalive: true, beacon: false });
}

window.addEventListener('pagehide', () => { window.__FOXUS_UNLOADING__ = true; uiFlushDirty(); });
document.addEventListener('visibilitychange', () => {
  if(document.visibilityState === 'hidden') uiFlushDirty();
});
setTimeout(() => { if(UI_NEED_PUSH) uiPushAll({ keepalive: true, beacon: false }); }, 0);

// ── 「正事 / 中性 / 消遣」三档的配色和叫法 ─────────────────────────────
// 中性表示既不属于正事也不属于消遣（沟通、事务性操作），不能并入任一类别：
// 并入正事会高估工时，并入消遣会把沟通视为摸鱼。
// 页面上有四处使用：块的成分条、卡片占比条、悬停提示、判定文字。
const KIND_COLOR = { work: '#16CB81', neutral: '#79828E', fun: '#FC432C' };
// fun 的显示名为「分心」，与申诉按钮的用词一致；kind 的值仍为 'fun'。
const KIND_NAME  = { work: '正事',   neutral: '沟通/等待',     fun: '分心', unknown: '未分类',
                     pending: '待判定', growing: '采集中' };

// ── 「合计」卡色条的配色 ─────────────────────────────────────────────
// 与 KIND_COLOR 共用同一套色号：同一概念在页面上只有一种颜色。
// 修改此处会同时影响成分条与判定文字。
// neutral 单独显示为灰色段，色号取 KIND_COLOR.neutral。
const SUM_COLOR = { work: 'var(--sum-work)', neutral: 'var(--sum-neutral)', fun: 'var(--sum-fun)',
                    rest: 'var(--faint)', unknown: 'var(--sum-unknown)',
                    // 「模型判定」视图专用：已定稿待模型的块与未定稿区间。
                    // 颜色取自 tokens.css，浅色模式下自动切换。
                    // 该视图按三个处理状态显示：已判定 / 待判定 / 采集中。
                    judged: 'var(--ok)',
                    pending: 'var(--sum-pending)', growing: 'var(--sum-growing)' };

// 时长统一写成 2h03m / 40m，不使用「小时」「分钟」；不足 1 分钟写成 40s，
// 避免显示为 0h00m。
const hmDur = s => {
  const mins = Math.max(0, Math.round(Number(s) || 0) / 60);
  if (mins < 1) return Math.max(0, Math.round(Number(s) || 0)) + 's';
  const t = Math.floor(mins), hh = Math.floor(t / 60);
  return hh ? hh + 'h' + String(t % 60).padStart(2, '0') + 'm' : t + 'm';
};
const kindColor = k => (k === 'unknown' || k === 'pending' || k === 'growing')
  ? (SUM_COLOR[k] || SUM_COLOR.unknown) : (KIND_COLOR[k] || KIND_COLOR.neutral);
const kindName  = k => KIND_NAME[k] || '';

// 未判原因分类。不使用笼统表述，每一类在悬停时给出成因（见 UNK_TIP）。
// queued / recording 表示尚未轮到判定，由页面根据标签有无推出。
const UNK_NAME = { boundary:'边界外判定', policy:'名单放行', short:'停留不足',
                   nowin:'窗口未知', lowconf:'低置信度',
                   legacy:'原因没记', off:'判定已关闭',
                   queued:'排队中', recording:'正在记录' };
const UNK_TIP = {
  boundary: '判定记录的时刻落在情节开始之前、超出 2 秒容差 —— 采集层和判定层两套采样器的时钟没对上。正常情况下应为 0；再出现说明两边又漂了。',
  policy:   '判过，但只有放行结论（名单、规则、缓存），没有对内容下过判断。',
  short:    '在前台停留不足 30 秒，桌面端还没轮到第一次抽查。',
  nowin:    '停留够久却一条判定都没有 —— 窗口没认出来，或者桌面端根本没判。',
  lowconf:  '看过内容，但结论不够门槛（分数在中间、判定把握不足），不硬归类。',
  legacy:   '旧标签没有记录原因；把这个块重算一次即可补上。',
  off:      '这段时间「判定模式」是关着的 —— 不是判不出来，是没让它判。重新打开后，服务启动时会自动补最近 7 天。',
};
// 显示顺序：legacy 排在最后。
const UNK_KEYS = ['boundary', 'policy', 'short', 'nowin', 'lowconf', 'legacy', 'off'];
// 百分比：0 < v < 1% 显示为 <1%；真正的 0 显示为 0%。
const pctText = v => (v > 0 && v < 0.01) ? '<1%' : Math.round(v * 100) + '%';

// 删除提示：正文位于 shared/js/copy.js，此处按当前保留期取值。
// retentionDays 存于隐藏层，由 /api/settings 下发；缺省为 15。
function ttlDays(){
  const n = Math.round(Number(SETTINGS && SETTINGS.retentionDays));
  return n > 0 ? n : 15;
}
function deletedCopy(kind){
  return FOCUS_COPY.deleted[kind](ttlDays());
}

// 上机时长 = workShare + neutralShare（沟通与等待同样计入）。
// 合计卡色条不再使用该合并值：「工作」段只计 workShare。
// 该值仅用于点击「分心」段时计算份额（见 jumpToKind）。
const labWorkShare = lab => (lab.workShare || 0) + (lab.neutralShare || 0);
const hm   = ts => { const d = new Date(ts); return pad2(d.getHours())+':'+pad2(d.getMinutes()); };
const dayKey = ts => { const d = new Date(ts); return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate()); };

const state = { tab: 'day',
                usageRange: '90d', usageFrom: '', usageTo: '',     // 默认显示全部时段
                day: null, keepS: 120, glanceS: 10,
                // 两条纵向密度相互独立：日视图按 24 小时、周视图按当周范围计算高度。
                // 均存于 localStorage，刷新后沿用。
                density: 60,          // 日视图：每小时像素（20～120）
                weekDensity: 40,      // 周视图：每小时像素（20～150）
                // 首页视图：day = 逐块时间线，week = 最近 7 天活动概览。
                // 默认打开日视图；「实时」视图已删除。
                view: 'day',
                // 周视图窗口的最后一天。空串表示跟随今天：每次进入时今天位于最右列。
                weekEnd: '',
                // 用户是否在本页手动选择过日期。
                //   false = 日期跟随今天：每天首次打开显示当天，跨零点后的下一次刷新自动切换；
                //   true  = 用户点击过前一天/后一天、在下拉中选择、或 URL 带 ?day=，
                //           此后固定显示该日期，自动刷新不再修改日期。
                dayPinned: false,
                // 「合计」卡上点了哪一段（work/neutral/fun/unknown）；null = 默认「专注工作」。
                // 放 state 里是为了每 10 秒自动重绘之后选择还在。
                focusKind: null,
                // 两张运行记录表各自查看的日期：
                //   · flowDay   = 运行日志（判定流水）
                //   · sampleDay = 抽样记录
                // 空串表示跟随今天。不能写入当天日期：跨零点后会变成昨天。
                flowDay: '', sampleDay: '',
                // 「内容抽样」的两个横向页签：live = 实时状态，log = 抽样记录。
                smpTab: 'live' };
// 判断结果：键为块的开始时刻（毫秒），与服务端一致。
// 判定由后台调度批量执行，此处只读取并显示结果。
let aiLabels = new Map();
// 未判块的情节：程序面板圆环与「实时推算」使用同一类别口径。
// 服务端仅下发无标签块内的情节；已判块读取标签。
let aiLiveEps = [];
// V2 块级合并结果：[{start,end,members[],mergeName,nameShare,gaps}]。
// 生成活动时据此将成员块合并为一组；无该数据的日子按未合并渲染。
let aiMerges = [];
// dev 链路验证日（阶段 A2）：服务端直接给块，页面不再自己 segment 切块。
let aiDevBlocks = null;
// 显示层的离开区间：今天的块内离开与窗口带子直接使用该数据，页面仅保留统计。
// 历史日使用显示层快照中的对应数据。
let aiHoles = null;
// 显示层快照：历史日直接使用，页面不再本地构建。
let aiView = null;
// 上一次绘制的历史日快照身份（日期|builtAt）：自动刷新时若为同一份，
// 直接跳过 render()。
let RENDER_VIEW_KEY = '';
// 判定模式总开关（服务端随 /api/labels 下发）。关闭时该日没有标签，
// 摘要卡显示「判定已关闭」，不显示「未分类」。
let aiJudgeOn = true;
// 两套汇总口径（服务端在 /api/labels 中计算并下发，页面只负责渲染）：
//   model    = 模型判定（权威）：无标签的块不计入工作，单列「待判定 / 采集中」；
//   realtime = 实时推算：无标签的块按情节继承的类别折算，数字更满，含推算成分。
// 页面不得自行重算实时口径：页面没有 evidence，无法得到继承结果。
let aiSummary = null;
// 当日是否已封存：过期未判完的日子标记「未锁定」。
let aiSealed = false;
// 当日是否已归档（原始记录压缩为 .jsonl.gz）。标记在锁定标记右侧。
// 归档（满 30 天）晚于锁定（今天 − 1），正常使用下两者不会倒挂。
let aiArchived = false;
const SUM_MODE_KEY = 'foxus-sum-mode';
// 用户手动选择的口径（存于 localStorage，刷新后保留）。
let sumMode = (() => {
  try { const v = localStorage.getItem(SUM_MODE_KEY); return (v === 'model' || v === 'realtime') ? v : ''; }
  catch { return ''; }
})();
function uncertainOf(s, mode){
  if(!s) return Infinity;
  const un = mode === 'model'
    ? (Number(s.unclassified) || 0) + (Number(s.pending) || 0) + (Number(s.growing) || 0)
    : (Number(s.unclassified) || 0);
  const tot = (Number(s.work) || 0) + (Number(s.neutral) || 0) + (Number(s.fun) || 0) + un;
  return tot > 0 ? un / tot : 0;
}
/** 未手动选择时，显示不确定成分更少的口径。 */
function pickSumMode(sum){
  if(sumMode) return sumMode;
  if(!sum) return 'model';
  return uncertainOf(sum.realtime, 'realtime') <= uncertainOf(sum.model, 'model') ? 'realtime' : 'model';
}
// 标签与合并结果至少成功获取一次后才允许锁定活动。
// 启动时 render() 先于首次 loadLabels：此时标签与合并为空，若提前锁定，
// 得到的是「每块各算一个活动」的快照，后续合并无法生效。
let LABELS_READY = false;

// 「合计」卡四分类色条的数据：由 buildSide() 填充、mountSummary() 读取。
// 两次调用在 render() 中顺序固定；置于模块级以避免参数传递。
let sumCtx = null;
let aiStatus = {};

// 历史日期的用量：顶栏两行随当前查看日期变化。
// /api/ai-status 只包含今天（待判、额度、退避均为今天的运行时状态），
// 历史日使用 /api/usage 中对应日期的行，其中已包含历史重跑（v1-rerun / v2-rerun）。
// 缓存 60 秒：翻日期不会重复请求，当天账目也不会缓存过久。
const USAGE_DAY_CACHE = new Map();
async function usageRowOf(day){
  const hit = USAGE_DAY_CACHE.get(day);
  if(hit && Date.now() - hit.at < 60000) return hit.row;
  try{
    const j = await getJson('/api/usage');
    const row = (j.days || []).find(x => x.day === day) || null;
    USAGE_DAY_CACHE.set(day, { row, at: Date.now() });
    if(USAGE_DAY_CACHE.size > 40) USAGE_DAY_CACHE.delete(USAGE_DAY_CACHE.keys().next().value);
    return row;
  }catch{ return hit ? hit.row : null; }
}

/**
 * 显示层快照 → render 所需的 res 结构。
 * 只做字段改名与默认值处理，不重算任何数据；计算由服务端完成。
 * 字段来源见 dev/2026-11-28-显示层快照设计.md §二。
 */
function viewToRes(v){
  const st = v.stats || {};
  return {
    blocks: v.blocks || [],
    holes: (v.holes || []).map(h => ({ start: h.start, end: h.end, kind: h.kind })),
    slices: v.slices || [],
    spanSec: st.spanSec || 0, wallSec: st.wallSec || 0, effSec: st.effSec || 0,
    notHereSec: st.notHereSec || 0, awaySec: st.awaySec || 0,
    lockSec: st.lockSec || 0, popupSec: st.popupSec || 0,
    popupOnlySec: st.popupOnlySec || 0, overlaySec: st.overlaySec || 0,
    sleepSec: st.sleepSec || 0, selfSec: st.selfSec || 0,
    gapCount: st.gapCount || 0,
    // 历史日不拉取原始记录：条数与首末时刻取自快照。
    recCount: st.recCount || 0, firstTs: st.firstTs || 0, lastTs: st.lastTs || 0,
  };
}

async function loadLabels(){
  aiView = null;
  aiHoles = null;
  if(!state.day){ aiLabels = new Map(); aiLiveEps = []; aiMerges = []; aiDevBlocks = null; aiSummary = null; aiSealed = false; aiArchived = false; return; }
  try{
    // 上报当前门槛（接口兼容）；标签不因门槛变化作废，防错配由服务端的起点与终点校验负责。
    const qs = 'day=' + encodeURIComponent(state.day)
      + '&keepS=' + state.keepS + '&glanceS=' + state.glanceS;
    // 历史日同时拉取显示层快照：块、统计、斜纹、程序明细直接使用，页面不再现算。
    // 今天不使用快照：未定稿段持续变化，仍走 build 与 /api/records。
    const isToday = state.day === dayKey(Date.now());
    // 历史日：labels 使用轻量模式（只取标签/合并/状态），块与统计读取显示层快照。
    const [j, view] = await Promise.all([
      getJson('/api/labels?' + qs + (isToday ? '' : '&lite=1')),
      isToday ? Promise.resolve(null) : getJson('/api/view?' + qs).catch(() => null),
    ]);
    aiView = view || null;
    aiLabels = new Map(Object.entries(j.labels || {}));
    aiLiveEps = Array.isArray(j.liveEpisodes) ? j.liveEpisodes : [];
    // 判定关闭时该日没有标签，摘要卡显示「判定已关闭」，与「未分类」区分：
    // 前者表示未执行判定，后者表示无法判定。
    aiJudgeOn = j.judgeOn !== false;
    // 历史日 lite 模式不返回 summary —— 用显示层快照里的那份（同一份计算）。
    aiSummary = (j.summary && typeof j.summary === 'object') ? j.summary
      : (aiView && aiView.summary && typeof aiView.summary === 'object' ? aiView.summary : null);
    aiSealed = j.sealed === true;
    aiArchived = j.archived === true;
    const mk = JSON.stringify(j.merges || []);
    // 合并结果变化时释放已锁定活动并重算：锁定依据标签签名，不感知合并；
    // 仅修改合并结果时会保留旧的未合并快照。
    if (mk !== ACT_MERGE_KEY) {
      ACT_MERGE_KEY = mk;
      ACT_LOCK = { day: null, locked: [], keys: new Set() };
    }
    aiMerges = Array.isArray(j.merges) ? j.merges : [];
    // dev 链路验证日：服务端下发块，页面直接使用。
    aiDevBlocks = Array.isArray(j.blocks) && j.blocks.length ? j.blocks : null;
    // 服务端下发的离开区间：仅今天的非 lite 响应包含。
    aiHoles = Array.isArray(j.holes) ? j.holes : null;
    LABELS_READY = true;
  }catch{ aiLabels = new Map(); aiLiveEps = []; aiMerges = []; aiDevBlocks = null; aiHoles = null; aiSummary = null; aiSealed = false; aiArchived = false; }
}

// 切换日期或门槛后重新获取标签并渲染。
function rerender(){ loadLabels().then(render); }

// ── 画一整天 ────────────────────────────────────────────────────────

// ── 首页视图：日视图 / 周视图 ────────────────────────────────────
// 七个晶透色：相邻块不重复，按活动顺序轮换，出现次数基本均匀。
const CRYSTAL = [
  'rgba(37,99,235,.45)',   // 晶透蓝
  'rgba(16,185,129,.42)',  // 晶透绿
  'rgba(124,58,237,.45)',  // 晶透紫
  'rgba(2,132,199,.45)',   // 晶透青
  'rgba(217,119,6,.42)',   // 晶透琥珀
  'rgba(225,29,72,.42)',   // 晶透红粉
  'rgba(79,70,229,.45)',   // 晶透靛蓝
];
// ── 空档三档（两个视图共用）──────────────────────────────────
// ≤5 分钟不绘制（两块视为相连）；5–30 分钟绘制虚线并标注「短暂离开」；
// >30 分钟绘制斑马条并标注「人不在」。两个视图共用以下阈值。
const GAP_SILENT_MIN = 5;
const GAP_ZEBRA_MIN = 30;
let ACT_LOCK = { day: null, locked: [], keys: new Set() };
// 上一次拿到的合并结果的快照（JSON 串）：变了就放掉锁定重算（见 loadLabels）。
let ACT_MERGE_KEY = '';
let WEEK_TOKEN = 0;
let WEEK_CACHE = { end: '', at: 0, data: null };
// 周视图的滚动位置：在周视图内保持当前位置，切回日视图时清零。
// 存于变量而非 DOM：缓存过期时 DOM 会被加载态替换，无法读取旧 scrollTop。
let WEEK_SCROLL = 0;
// 周视图本次停留期间的纵轴范围 {minH,maxH}。
// 进入时按当周数据确定；停留期间换周只扩不缩；离开周视图时清空。
let WEEK_RANGE = null;
// 切周后超过该时间仍未取到数据，显示加载态。本地接口通常 ≤0.4 秒，
// 此阈值用于服务忙或冷启动等情况，避免每次切周闪一下加载。
const WEEK_SLOW_MS = 250;
const WEEK_CN = ['周日','周一','周二','周三','周四','周五','周六'];

// ── 活动名精修 ───────────────────────────────────────────────
// 仅在活动锁定后、且块名或规则名未通过本地校验时请求一次；模型只输出候选，
// 是否采用由服务端 validateName 决定。结果按活动签名缓存。

function syncViewTabs(){
  document.querySelectorAll('#viewTabs .vt').forEach(b =>
    b.classList.toggle('on', b.dataset.view === state.view));
  const week = state.view === 'week';
  // 两条纵向密度与两套日期控件按视图二选一：
  // 日视图显示「日纵向密度」与当天日历；周视图显示「周纵向密度」与七天范围。
  // 两者为独立控件，数值互不影响，不合并为一个滑块。
  const show = (id, on) => { const el = $(id); if(el) el.style.display = on ? '' : 'none'; };
  show('dayDensityCtl', !week);
  show('weekDensityCtl', week);
  // 周视图不显示 AI 任务命名：该信息仅对日视图有意义。
  const at = $('aiTag');
  if(at && at.parentNode) at.parentNode.style.display = week ? 'none' : '';
}

/** 该活动所在合并组的指纹：合并结果变化时失效锁定。 */
function mergeSigOf(a){
  const hit = (aiMerges || []).find(g => g && g.start === a.s
    || (a.subs || []).some(s => Array.isArray(g.members) && g.members.includes(s.startTs)));
  return hit ? hit.start + '>' + hit.end + ':' + hit.members.length + ':' + (hit.mergeName || '') : '';
}

/** 这个活动的子块标签指纹 —— 标签一变（改判 / 重判）或块起止变了就失效锁定。 */
function activityLabelSig(a){
  // 起止时刻纳入签名：进行中的块 endTs 会随新记录前移。仅按标签签名时，
  // 一旦锁定，终点会停留在锁定时刻（13:28 锁定后活动已恢复，页面仍显示离开区间）。
  return (a.subs || []).map(s => {
    const l = aiLabels.get(String(s.startTs));
    const span = s.startTs + '-' + (s.endTs || s.e || 0);
    if (!l) return span + ':none';
    const ps = Array.isArray(l.parts)
      ? l.parts.map(p => p.name + '/' + (p.share || 0) + '/' + p.kind).join(',') : '';
    return span + ':' + (l.savedAt || 0) + ':' + (l.blockName || '') + ':'
      + (l.workShare || 0) + ':' + (l.funShare || 0) + ':' + ps;
  }).join('|') + '#m:' + mergeSigOf(a)
    + '#w:' + Number(SETTINGS.ruleNameMinW) + '/' + Number(SETTINGS.ruleNameMaxW);
}

/**
 * 当天活动：结束超过 10 分钟的活动锁定，仅最后一段随新块调整。
 * 锁定活动按快照保留；仅当自身标签变化（改判 / 重判）时失效，
 * 其它块的新判定不影响已稳定的分组。
 */
function activitiesForDay(buildBlocks){
  // 标签与合并结果尚未成功获取：只计算一次用于显示，不锁定。
  // 启动时 render() 先于首次 loadLabels，锁定会得到「每块各算一个活动」的旧快照。
  if (!LABELS_READY) {
    const acts = Activities.activitiesOfDay(buildBlocks, aiLabels,
      { minW: SETTINGS.ruleNameMinW, maxW: SETTINGS.ruleNameMaxW }, aiMerges, { group: false });
    return { all: acts, active: acts };
  }
  if (ACT_LOCK.day !== state.day) ACT_LOCK = { day: state.day, locked: [], keys: new Set() };
  // 标签变过的锁定活动放回去重算
  ACT_LOCK.locked = ACT_LOCK.locked.filter(a => activityLabelSig(a) === a._labelSig);
  ACT_LOCK.keys = new Set();
  for (const a of ACT_LOCK.locked) for (const s of a.subs) ACT_LOCK.keys.add(s.startTs);

  const isToday = state.day === dayKey(Date.now());
  const cut = isToday ? Date.now() - 10 * 60000 : Infinity;
  const activeBlocks = buildBlocks.filter(b => !ACT_LOCK.keys.has(b.startTs));
  let acts = Activities.activitiesOfDay(activeBlocks, aiLabels,
    { minW: SETTINGS.ruleNameMinW, maxW: SETTINGS.ruleNameMaxW }, aiMerges, { group: false });
  // 进行中的活动（open）永不锁定：其 endTs 会随记录前移。
  // 仅按 rawE <= cut 判断时，中途停顿 10 分钟以上（离开、锁屏）的活动会被误判为已结束；
  // 恢复后 endTs 继续增长，但该段已被过滤，页面停留在锁定时刻。
  const newly = acts.filter(a => a.rawE <= cut && !a.open);
  for (const a of newly) {
    a._labelSig = activityLabelSig(a);
    ACT_LOCK.locked.push(a);
    for (const s of a.subs) ACT_LOCK.keys.add(s.startTs);
  }
  acts = acts.filter(a => !(a.rawE <= cut));
  return { all: [...ACT_LOCK.locked, ...acts].sort((a, b) => a.s - b.s), active: acts };
}

// ── 周视图 ──────────────────────────────────────────────────────
// 数据分两层：历史 6 天读取日快照（不再变化），今天那一列现算。
// 渲染分两层：
//   · 结构（.wkview / .weekgrid / 纵轴 / 列头）由 data-shape 记录当前七天与纵轴范围；
//   · 列内容（.wkbody）可随时替换。
// 自动刷新只替换今天那一列的列体，结构不变，避免整块重建造成的闪烁。

/** 七天数据 → 页面结构（旧响应缺少 acts 时按活动合并兜底）。 */
function weekDaysOf(data){
  return (data && Array.isArray(data.days) ? data.days : []).map(d => ({
    ...d,
    // 服务端已用 activitiesOfDay 计算；旧响应缺少 acts 时兜底。
    acts: Array.isArray(d.acts) ? d.acts
      : ActivityGrouping.group(d.blocks || [], { gapMin: 15, minMin: 20, maxMin: 70 }),
  }));
}

/**
 * 七天纵轴范围：有记录时固定 00:00–23:59 全天，不按数据推导。
 * 今天已经开始：即使整周尚无记录，也按「今天正在记录」画框架（2026-12-12 用户定）；
 * 只有整周都已过去且无记录时才显示「本周无记录」。
 */
function weekNaturalRangeOf(days){
  const today0 = dayKey(Date.now());
  const hasToday = days.some(d => d.day === today0);
  const hasAny = days.some(d => Array.isArray(d.acts) && d.acts.length);
  return (hasAny || hasToday) ? { minH: 0, maxH: 24 } : null;
}

/** 本周最早一块所在的小时（向下取整），用于确定进入周视图时的默认滚动位置。
 *  本周尚无记录但含今天时，停在当前小时前 3 小时，避免落到 24:00 或 00:00。 */
function weekFirstHourOf(days){
  let minH = 24;
  for (const d of days) {
    const ds = Date.parse(d.day + 'T00:00:00');
    for (const a of (d.acts || [])) {
      minH = Math.min(minH, Math.floor((a.s - ds) / 3600000));
    }
  }
  if (minH === 24) {
    const today0 = dayKey(Date.now());
    if (days.some(d => d.day === today0)) return Math.max(0, new Date().getHours() - 3);
    return 0;
  }
  return Math.max(0, minH);
}

/**
 * 「今天在最右列」那一周的纵轴范围，从已取周数据读取；取不到返回 null。
 * 周视图的纵轴基准以该周为准。
 */
function defaultWeekRangeOf(){
  const today = dayKey(Date.now());
  if (!WEEK_CACHE.data || WEEK_CACHE.end !== today) return null;
  return weekNaturalRangeOf(weekDaysOf(WEEK_CACHE.data));
}

/** 纵轴范围 → 像素换算（按一天内的钟点，不按绝对时间戳）。 */
function weekCtxOf(range){
  const { minH, maxH } = range;
  // 周视图纵向密度：每小时像素由「周纵向密度」滑块控制，与日视图独立
  //（state.weekDensity，默认 40；13 小时约 520px）。下限保证块可见。
  const hours = Math.max(1, maxH - minH);
  const H = Math.max(160, Math.round(hours * (Number(state.weekDensity) || 40)));
  // 列头（44）＋ 列头下边距（6）。修改时需同步 .weekgrid{--wkh}。
  const WKH = 50;
  const spanMin = (maxH - minH) * 60;
  const pxMin = m => (m - minH * 60) / spanMin * H;
  // 每小时像素数：横线网格间距，写入每列。
  const hourPx = H / (maxH - minH);
  const nowMs = Date.now();
  return { minH, maxH, H, WKH, pxMin, hourPx, nowMs, nowDay: dayKey(nowMs) };
}

/**
 * 一天一列：列头副标题 + 列体节点（块 / 空档 / 当前时刻线）。
 * 返回 { sub, items: [{key, el}] }；列体采用增量渲染：
 * key 在同一天内稳定（b@起点-终点 / g@空档起点 / now），未变化的节点保留。
 */
function weekColOf(d, ctx){
  const { minH, maxH, pxMin, nowMs, nowDay } = ctx;
  const dt = new Date(d.day + 'T00:00:00');
  const ds = dt.getTime();
  const isToday = d.day === nowDay;
  const sub = d.summary ? '专注 ' + hmDur(d.summary.work) : '无记录';
  const items = [];
  // 空档三档（阈值与日视图共用）：
  // ≤5 分钟不绘制；5–30 分钟绘制虚线并标注「短暂离开 Xm」；>30 分钟绘制斑马条并标注「人不在 Xh Ym」。
  // 周视图每小时约 39px，放不下文字时只绘制线。
  let prevEnd = null;
  d.acts.forEach((a, i) => {
    const sm = (a.s - ds) / 60000;
    const em = (a.e - ds) / 60000;
    // sm/em 为从当天 0 点起的分钟数，上限为 maxH*60，而非 spanMin
    //（spanMin 已减去 minH，使用它比较会丢弃下午与晚上的块）。
    if (em <= 0 || sm >= maxH * 60) return;
    const top = Math.max(0, pxMin(sm));
    // 块之间保留 2px 间隙，避免相邻块粘连。
    const hgt = Math.max(4, pxMin(Math.min(em, maxH * 60)) - top - 2);
    // ── 和上一块之间的空档 ──
    if (prevEnd != null) {
      const pm = (prevEnd - ds) / 60000;
      const gapMin = sm - pm;
      if (gapMin > GAP_SILENT_MIN) {
        const gTop = pxMin(pm);
        const gH = Math.max(2, pxMin(sm) - gTop - 2);
        const dur = hmDur(Math.round(gapMin * 60));
        const zebra = gapMin > GAP_ZEBRA_MIN;
        const g = document.createElement('div');
        g.className = 'wkgap ' + (zebra ? 'zebra' : 'mid');
        g.style.top = gTop.toFixed(1) + 'px';
        g.style.height = gH.toFixed(1) + 'px';
        if (zebra ? gH >= 18 : gH >= 13) {
          const t = document.createElement('span');
          t.className = 't';
          t.textContent = (zebra ? '人不在 ' : '短暂离开 ') + dur;
          g.appendChild(t);
        }
        items.push({ key: 'g@' + prevEnd, el: g });
      }
    }
    prevEnd = a.e;
    const c = CRYSTAL[i % CRYSTAL.length];
    // 名字最多显示行数：按块高估算（11px 字 × 1.15 行高 ≈ 13px，上下内边距 8px）。
    // 矮块同样显示文字，超出部分由 overflow 裁切。
    const lines = Math.min(4, Math.max(1, Math.floor((hgt - 10) / 13)));
    const b = document.createElement('div');
    b.className = 'wkb' + (hgt < 22 ? ' mini' : '');
    b.dataset.weekday = d.day;
    b.style.top = top.toFixed(1) + 'px';
    b.style.height = hgt.toFixed(1) + 'px';
    b.style.background = c;
    b.style.borderLeftColor = c;
    b.title = hm(a.s) + '–' + hm(a.e) + ' · ' + hmDur((a.e - a.s) / 1000) + '　' + a.activityName;
    const nb = document.createElement('b');
    nb.style.setProperty('-webkit-line-clamp', String(lines));
    nb.textContent = String(a.activityName || '');
    b.appendChild(nb);
    items.push({ key: 'b@' + a.s + '-' + a.e, el: b });
  });
  // 当前时刻线：仅今天那一列、且落在纵轴范围内时绘制。
  if (isToday) {
    const nm = (nowMs - ds) / 60000;
    if (nm >= minH * 60 && nm <= maxH * 60) {
      const nl = document.createElement('div');
      nl.className = 'nowline';
      nl.style.top = pxMin(nm).toFixed(1) + 'px';
      const nb = document.createElement('b');
      nb.textContent = hm(nowMs);
      nl.appendChild(nb);
      items.push({ key: 'now', el: nl });
    }
  }
  return { sub, items };
}

/** 一整列（列头 + 列体）；节点登记到 col.__wnodes 供下次比对。 */
function weekColEl(d, ctx){
  const { sub, items } = weekColOf(d, ctx);
  const dt = new Date(d.day + 'T00:00:00');
  const col = document.createElement('div');
  col.className = 'wkcol' + (d.day === ctx.nowDay ? ' is-today' : '');
  col.dataset.day = d.day;
  col.style.setProperty('--wkhpx', ctx.hourPx.toFixed(2) + 'px');
  const hdr = document.createElement('div');
  hdr.className = 'wkh';
  hdr.dataset.weekday = d.day;
  hdr.style.cursor = 'pointer';
  const row = document.createElement('div');
  const bEl = document.createElement('b');
  bEl.textContent = WEEK_CN[dt.getDay()];
  const spEl = document.createElement('span');
  spEl.textContent = d.day.slice(5);
  row.appendChild(bEl); row.appendChild(spEl);
  const subEl = document.createElement('div');
  subEl.className = 'sub';
  subEl.textContent = sub;
  hdr.appendChild(row); hdr.appendChild(subEl);
  const body = document.createElement('div');
  body.className = 'wkbody';
  col.__wnodes = new Map();
  for (const it of items) {
    it.el.dataset.key = it.key;
    body.appendChild(it.el);
    col.__wnodes.set(it.key, { el: it.el, html: it.el.outerHTML });
  }
  col.appendChild(hdr);
  col.appendChild(body);
  return col;
}

/** 周视图纵轴刻度 HTML（整块重建与原地刷新共用，变化时才写入）。 */
function weekAxisHtml(ctx){
  let s = '';
  for (let h = ctx.minH; h <= ctx.maxH; h++) {
    // 最下方标注 23:59（一天结束），不写 24:00。
    const label = h === 24 ? '23:59' : String(h).padStart(2, '0') + ':00';
    s += '<div style="top:' + ctx.pxMin(h * 60).toFixed(1) + 'px">' + label + '</div>';
  }
  return s;
}

/**
 * 将七天数据绘制到 wrap。骨架只建一次：纵轴、列头、7 个列容器创建后，
 * 换周、自动刷新、纵轴变化时只更新文字与列体，不重建结构。
 */
function paintWeek(wrap, days){
  const nat = weekNaturalRangeOf(days);
  if (!nat) {
    wrap.innerHTML = '<div class="empty">本周无记录</div>';
    delete wrap.dataset.weekEnd;
    return;
  }
  // 纵轴范围以「今天在最右列」那一周为基准：进入周视图时确定，
  // 停留期间换周只扩不缩；离开周视图时 WEEK_RANGE 清空，下次重新确定。
  // 基准必须取默认周，不能取先画出的旧周，否则返回今天所在周时纵轴会跳动。
  const today0 = dayKey(Date.now());
  const isDefaultWeek = days.length > 0 && days[days.length - 1].day === today0;
  const firstEnter = !WEEK_RANGE;
  if (!WEEK_RANGE) {
    WEEK_RANGE = isDefaultWeek ? nat : (defaultWeekRangeOf() || null);
  }
  WEEK_RANGE = WEEK_RANGE
    ? { minH: Math.min(WEEK_RANGE.minH, nat.minH), maxH: Math.max(WEEK_RANGE.maxH, nat.maxH) }
    : nat;
  const ctx = weekCtxOf(WEEK_RANGE);
  // 纵轴固定 00:00–23:59 后，进入周视图时默认滚动到本周第一块所在的小时。
  if (firstEnter) {
    WEEK_SCROLL = Math.max(0, Math.round(weekFirstHourOf(days) * ctx.hourPx));
  }
  document.documentElement.style.setProperty('--wh', (ctx.H + ctx.WKH) + 'px');
  // 周视图密度读数：按实际换算后的每小时像素显示。
  const wd = $('weekDenTag');
  if (wd) wd.textContent = Math.round(ctx.hourPx) + 'px/h';
  const grid = wrap.querySelector('.weekgrid');
  const cols = grid ? [...grid.querySelectorAll('.wkcol')] : [];
  // 骨架不存在（首次进入或从日视图切换）或列数不一致时重建。
  if (!grid || cols.length !== days.length) {
    // 卡片结构：.wkview 为外壳，滚动交给 .wkscroll，列头在滚动容器内吸顶。
    // 重建时手动保留滚动位置；仅更新内容时 DOM 不变，滚动位置自然保持。
    const scPrev = wrap.querySelector('.wkscroll');
    if (scPrev) WEEK_SCROLL = scPrev.scrollTop;
    const axisEl = document.createElement('div');
    axisEl.className = 'wkaxis';
    axisEl.__html = weekAxisHtml(ctx);
    axisEl.innerHTML = axisEl.__html;
    const gridEl = document.createElement('div');
    gridEl.className = 'weekgrid';
    gridEl.appendChild(axisEl);
    for (const d of days) gridEl.appendChild(weekColEl(d, ctx));
    const scroller = document.createElement('div');
    scroller.className = 'wkscroll';
    scroller.appendChild(gridEl);
    const card = document.createElement('div');
    card.className = 'wkcard';
    card.appendChild(scroller);
    const view = document.createElement('div');
    view.className = 'wkview';
    view.appendChild(card);
    wrap.innerHTML = '';
    wrap.appendChild(view);
    const sc = wrap.querySelector('.wkscroll');
    if (sc && WEEK_SCROLL) sc.scrollTop = WEEK_SCROLL;
    // 点击列头或块跳转到对应日期；事件委托在 .weekgrid 上，列体替换后仍有效。
    gridEl.addEventListener('click', ev => {
      const el = ev.target.closest && ev.target.closest('[data-weekday]');
      if (!el) return;
      const d = el.dataset.weekday;
      if (!DAYS.includes(d)) return;
      pickDay(d);
      state.view = 'day';
      syncViewTabs();
      // 明确打开该日期：对齐当天最早块所在整点。
      enterDayView('day');
    });
    // 结构重建后 .wkview 为新节点：同步补挂休眠卡片与扩展横幅，不等下一轮状态轮询。
    paintDormantCard();
    paintExtLost();
    return;
  }
  // ── 骨架存在：只更新文字与列体 ──
  // 纵轴刻度：换周或今天新增块导致范围变化时更新位置与文字。
  const axisEl = grid.querySelector('.wkaxis');
  if (axisEl) {
    const axis = weekAxisHtml(ctx);
    // 仅在内容变化时写入，避免每 10 秒重写刻度节点。
    if (axisEl.__html !== axis) { axisEl.innerHTML = axis; axisEl.__html = axis; }
  }
  days.forEach((d, i) => {
    const col = cols[i];
    const built = weekColOf(d, ctx);
    const hdr = col.querySelector('.wkh');
    // 列头：星期、日期、专注胶囊；值未变化时不更新。
    if (hdr) {
      hdr.dataset.weekday = d.day;
      const b = hdr.querySelector('b'), sp = hdr.querySelector('span');
      const dt = new Date(d.day + 'T00:00:00');
      const wd = WEEK_CN[dt.getDay()], md = d.day.slice(5);
      if (b && b.textContent !== wd) b.textContent = wd;
      if (sp && sp.textContent !== md) sp.textContent = md;
      const sub = hdr.querySelector('.sub');
      if (sub && sub.textContent !== built.sub) sub.textContent = built.sub;
    }
    col.dataset.day = d.day;
    col.style.setProperty('--wkhpx', ctx.hourPx.toFixed(2) + 'px');
    col.classList.toggle('is-today', d.day === ctx.nowDay);
    const body = col.querySelector('.wkbody');
    if (body) {
      // 列体增量更新：未变化的块保留原节点，避免悬停被打断。
      if (!col.__wnodes) col.__wnodes = new Map();
      reconcileKeyed(body, built.items, col.__wnodes);
    }
  });
  // 视图容器重建后重新挂载休眠卡片，避免切换时闪烁。
  paintDormantCard();
}

async function renderWeekView(wrap){
  syncViewTabs();
  // 周窗口最后一天默认为今天：进入周视图时今天位于最右列，
  // 左侧补满六天；左右箭头按整周翻页。
  const end = state.weekEnd || dayKey(Date.now());
  const token = ++WEEK_TOKEN;
  let data = null;
  if (WEEK_CACHE.data && WEEK_CACHE.end === end && Date.now() - WEEK_CACHE.at < 30000) {
    data = WEEK_CACHE.data;
  } else {
    // 加载期间不清屏：本地接口通常几十毫秒返回，直接替换数据，无过渡。
    // 超过 WEEK_SLOW_MS 才提示，且保留骨架：压暗数据区并覆盖「正在切换…」。
    let slowTimer = null;
    const showLoad = () => {
      if (token !== WEEK_TOKEN) return;
      const grid0 = wrap.querySelector('.weekgrid');
      if (!grid0) {                     // 连骨架都没有（首次进入）：只能显示加载态
        wrap.innerHTML = '<div class="wkload"><i></i>正在加载…</div>';
        // 休眠卡片挂在视图容器内，加载态也需保留挂载点，避免切换闪烁。
        paintDormantCard();
        return;
      }
      grid0.classList.add('is-loading');
      const view = wrap.querySelector('.wkview');
      if (view && !view.querySelector('.wkload-ov')) {
        const ov = document.createElement('div');
        ov.className = 'wkload-ov';
        ov.innerHTML = '<span><i></i>正在切换…</span>';
        view.appendChild(ov);
      }
    };
    const hideLoad = () => {
      if (token !== WEEK_TOKEN) return;
      const g = wrap.querySelector('.weekgrid');
      if (g) g.classList.remove('is-loading');
      const ov = wrap.querySelector('.wkload-ov');
      if (ov) ov.remove();
    };
    if (wrap.querySelector('.weekgrid')) slowTimer = setTimeout(showLoad, WEEK_SLOW_MS);
    else showLoad();                      // 从未绘制过（首次进入）：立即显示加载态
    try {
      data = await getJson('/api/week-view?end=' + end + '&days=7');
      WEEK_CACHE = { end, at: Date.now(), data };
    } catch (e) {
      clearTimeout(slowTimer);
      hideLoad();
      wrap.innerHTML = '<div class="empty">本地服务未连接</div>';
      return;
    }
    clearTimeout(slowTimer);
    hideLoad();
  }
  if (token !== WEEK_TOKEN) return;
  const days = weekDaysOf(data);
  // 先画的不是默认周、而默认周数据尚未取到：补取一次后再确定纵轴基准。
  // 快速翻周时先到达的是旧周，不补取会导致纵轴按旧周确定，返回今天所在周时跳动。
  if (!WEEK_RANGE && end !== dayKey(Date.now()) && !defaultWeekRangeOf()) {
    try {
      const j0 = await getJson('/api/week-view?end=' + dayKey(Date.now()) + '&days=7');
      const r0 = weekNaturalRangeOf(weekDaysOf(j0));
      if (r0) WEEK_RANGE = r0;
    } catch { /* 取不到就按本周的范围定 */ }
    if (token !== WEEK_TOKEN) return;
  }
  paintWeekNav(days);
  paintWeek(wrap, days);
  wrap.dataset.weekEnd = end;
}

// 周视图自动刷新：历史 6 天读取日快照、不再变化，只重算今天那一列。
// 窗口最后一天不是今天时不执行。
let WEEK_LIVE_BUSY = false;
async function refreshWeekLive(){
  // 与日视图 10 秒刷新策略一致：页面在后台仍刷新，切回时即为最新。
  if (WEEK_LIVE_BUSY) return;
  if (state.view !== 'week') return;
  const today = dayKey(Date.now());
  const end = state.weekEnd || today;
  if (end !== today) return;                       // 窗口不含今天
  WEEK_LIVE_BUSY = true;
  try {
    if (!WEEK_CACHE.data || WEEK_CACHE.end !== end) {
      // 跨零点或结构尚未建立：整块重建一次，之后恢复单列刷新。
      await renderWeekView($('wrap'));
      return;
    }
    const j = await getJson('/api/week-view?end=' + end + '&days=1');
    if (state.view !== 'week' || state.tab !== 'day') return;
    const d = j && Array.isArray(j.days) ? j.days.find(x => x && x.day === today) : null;
    if (!d) return;
    // 合并回七天缓存：下次整块重画使用同一份数据。
    WEEK_CACHE.data = { ...WEEK_CACHE.data,
      days: (WEEK_CACHE.data.days || []).map(x => x.day === today
        ? { ...x, blocks: d.blocks || [], acts: Array.isArray(d.acts) ? d.acts : [], summary: d.summary || null }
        : x) };
    WEEK_CACHE.at = Date.now();
    paintWeek($('wrap'), weekDaysOf(WEEK_CACHE.data));
  } catch { /* 单列刷新失败就保持原样，下一轮再试 */ }
  finally { WEEK_LIVE_BUSY = false; }
}

/** 周视图七天窗口标签与左右箭头状态。 */
function paintWeekNav(days){
  const rng = $('weekRange'), next = $('weekNext'), prev = $('weekPrev');
  const first = days.length ? days[0].day : '';
  const last = days.length ? days[days.length - 1].day : '';
  const fmt = d => d ? (Number(d.slice(5, 7)) + '/' + d.slice(8)) : '';
  if(rng) rng.textContent = first ? fmt(first) + ' ~ ' + fmt(last) : '—';
  const today = dayKey(Date.now());
  if(next) next.disabled = !last || last >= today;
  if(prev) prev.disabled = !first || (DAYS.length > 0 && first <= DAYS[0]);
}

/** 整周前后翻：不越过今天，也不早于最早有记录的日期。 */
function stepWeek(delta){
  const today = dayKey(Date.now());
  const base = state.weekEnd || today;
  const d = new Date(base + 'T00:00:00');
  d.setDate(d.getDate() + delta);
  let next = dayKey(d);
  if(next > today) next = today;
  if(DAYS.length && next < DAYS[0]) next = DAYS[0];
  state.weekEnd = next;
  render();
}

// ── 日视图增量渲染 ───────────────────────────────────────────────
// 每 10 秒刷新时只替换内容变化的节点；已定稿活动、未变化的空档条与横线保留在 DOM 中，
// 悬停、选中、块详情与滚动位置不被打断。
// 结构（轴 / 横线 / 列容器）按「日期 + 密度」建立一次；换天或拖动密度时重建。
let DAY_DOM = null;   // { day, H, grid, col, side, sideHtml, nodes: Map(key → {el, html}) }
// 当前屏幕的数据。交互回调在点击时从此处读取：复用旧节点时，
// 闭包捕获的渲染期对象会过期。
let DAY_CTX = { res: null, merged: [], col: null, dayRecs: [], t0: 0, pxOf: null };

/** 活动块 → DOM 元素。 */
function dayBlockEl(b, i, t0, pxOf){
  const hpx = Math.max(3, pxOf(b.endTs - b.startTs) - 3);
  const top  = b.mainApp || '(无)';
  // 采集中段：虚线框与「采集中」标识，时间与名字为临时值。
  // 界面统一使用「采集中」，不使用「进行中」。
  const isOpen = b.open === true;
  // 所有时间块统一用七色晶透盘：按块顺序轮换，相邻不同色、整体均衡。
  const c    = CRYSTAL[i % CRYSTAL.length];

  // 高度分三档：常规 / 单行 / 仅色带。
  // 块内只显示任务名，不显示时间行；twoLine 仅决定内边距版式。
  const twoLine = hpx >= 38;
  const el = document.createElement('div');
  el.className = 'block' + (twoLine ? '' : ' one') + (hpx < 17 ? ' tiny' : '')
               + (b.span < 120 ? ' sliver' : '') + (isOpen ? ' is-open' : '');
  el.style.top = pxOf(b.startTs - t0) + 'px';
  el.style.height = hpx + 'px';
  el.style.background = c;
  el.style.borderLeftColor = c;
  el.dataset.i = i;
  // 记录时间区间：拖动密度时按新比例更新几何，不重建节点。
  el.__span = [b.startTs, b.endTs];
  el.__kind = 'block';

  // 合并块用合成的那条（各子块成分按时长加权）；activities.js 保证每条活动都有。
  const lab = b.mixLabel;
  const name = b.activityName || (lab && lab.activityName) || top;

  // ── 卡面：完整块名 + 右侧「主导占比」──
  // 名字整条显示，不按顿号拆分：V2 名与规则名均为完整过审名称，截断会改变语义。
  // 次成分不显示在卡面，完整名称与其余成分在悬停提示中。
  // 悬停中的「＋X% 成分」使用归并后的数据（activity.mixLabel.parts），与卡面口径一致。
  let parts = (lab && Array.isArray(lab.parts) && lab.parts.length)
    ? lab.parts.map(p => ({ ...p, share: (p.shareEff != null ? p.shareEff : p.share) }))
    : devPartsOf(b.subs, ts => aiLabels.get(String(ts)), b.eff);
  const title = String(name || '');
  // 「主导占比」按规则第 0 节计算：
  // 第一大 ≥70% 取第一大；否则取前二；前二合计 <50% 再加第三。
  // 全站统一一个数（分母为 eff）：优先使用活动层的 activityShare，
  // 卡面、悬停、块详情、接口均读取它，避免不同位置出现不同数值。
  const dom = parts[0] || null;
  const nameShare = (b.activityShare != null) ? Number(b.activityShare)
    : (b.dom && b.dom.share != null) ? Number(b.dom.share)
    : (ruleShareOf(parts) != null ? ruleShareOf(parts)
    : (b.cover != null ? Number(b.cover)
    : (dom ? Number(dom.share) : null)));
  // 悬停提示：只写状态与时段，例如「已判定·14:18-15:17」。
  const stText = isOpen ? '采集中' : (b.state === 'judged' ? '已判定' : '待判定');
  const hover = stText + '·' + hm(b.startTs) + '-' + hm(b.endTs);
  el.dataset.tip = hover;      // 即时悬停提示（见下面的 initBlockTip）

  // 矮块同样渲染名字，接受半截显示。
  // 高度不足时由 .block 的 overflow:hidden 裁切，保证至少露出名称。
  {
    const nEl = document.createElement('div');
    nEl.className = 'n';
    const bt = document.createElement('span');
    bt.className = 'bt';
    bt.textContent = title;
    if (isOpen || b.state === 'closed' || b.state === 'judged') {
      const dot = document.createElement('span');
      dot.className = 'sdot ' + (isOpen ? 'is-open' : b.state === 'closed' ? 'is-closed' : 'is-judged');
      dot.title = isOpen ? '采集中' : b.state === 'closed' ? '待判定' : '已判定';
      nEl.appendChild(dot);
    }
    nEl.appendChild(bt);
    if(isOpen){
      const bs = document.createElement('span');
      bs.className = 'bs';
      bs.textContent = '采集中';
      nEl.appendChild(bs);
    } else if(b.state === 'closed'){
      const bs = document.createElement('span');
      bs.className = 'bs';
      bs.textContent = b.v2Fail ? '命名失败' : '待判定';
      nEl.appendChild(bs);
    } else if(nameShare != null){
      const bs = document.createElement('span');
      bs.className = 'bs' + (nameShare < 0.5 ? ' low' : '');
      // <50% 是规则允许的低主导块（不拆不并），标明"偏低"让它一眼可辨
      bs.textContent = nameShare < 0.5
        ? '主导 ' + Math.round(nameShare * 100) + '%（偏低）'
        : '主导占比 ' + pctText(nameShare);
      nEl.appendChild(bs);
    }
    el.appendChild(nEl);
  }

  // 块内不绘制时间行；时间、时长与在位状态均在块悬停提示中显示。

  // 成分条：块内包含多种成分时，用细色带表示占比，配色与「合计」卡一致。
  // 只有一种成分时不绘制。
  if(lab && Array.isArray(lab.parts) && lab.parts.length >= 2 && hpx >= 24){
    const bar = document.createElement('div');
    bar.className = 'pbar';
    let acc = 0;
    for(const p of lab.parts){
      const seg = document.createElement('i');
      seg.style.left  = (acc * 100) + '%';
      seg.style.width = (p.share * 100) + '%';
      seg.style.background = kindColor(p.kind);
      bar.appendChild(seg);
      acc += p.share;
    }
    el.appendChild(bar);
  }
  return el;
}

/** 时间线可变节点，按 DOM 顺序返回 [key, el]；key 在同一天内稳定。 */
function dayItemsOf(res, merged, t0, pxOf, dayRecs){
  const items = [];
  const blockRanges = merged.map((b, i) => [b.startTs, b.endTs, i]).sort((x, y) => x[0] - y[0]);
  const clipByBlocks = (s, e) => {
    let out = [[s, e]];
    for(const [bs, be] of blockRanges){
      const next = [];
      for(const [a, z] of out){
        if(be <= a || bs >= z){ next.push([a, z]); continue; }
        if(bs > a) next.push([a, bs]);
        if(be < z) next.push([be, z]);
      }
      out = next;
      if(!out.length) break;
    }
    return out;
  };
  // 人不在 / 无记录不再按 segment 的 holes 绘制，改为块与块之间的间隔三档渲染；
  // holes 仅保留 self（Foxus 自身的时间带）。
  for(const h of (res.holes || [])){
    if(h.kind !== 'self') continue;
    const s = Math.max(h.start, t0), e = Math.min(h.end, t0 + 24 * 3600 * 1000);
    if(e - s < 60000) continue;
    const segs = clipByBlocks(s, e).filter(([a, z]) => z - a >= 60000);
    if(!segs.length) continue;
    const kept = segs.reduce((a, [x, y]) => a + (y - x), 0);
    const hidden = (e - s) - kept;
    const tail = hidden >= 60000 ? '（块内还有 ' + hmDur(hidden / 1000) + '）' : '';
    segs.forEach(([ss, se], si) => {
      const hp = pxOf(se - ss);
      if(hp < 8) return;         // 太薄的带子看着像渲染错误，不是信息
      const d = document.createElement('div');
      d.className = 'away' + (h.kind === 'self' ? ' self' : '');
      d.style.top = pxOf(ss - t0) + 'px';
      d.style.height = hp + 'px';
      d.__span = [ss, se]; d.__kind = 'self';
      // 复用“工作”那个绿色，不新造颜色；Foxus 自己的时间算工作。
      d.style.background = 'repeating-linear-gradient(45deg,' + SUM_COLOR.work + '22 0 7px,'
        + SUM_COLOR.work + '10 7px 14px)';
      d.style.borderTopColor = SUM_COLOR.work + '55';
      d.style.borderBottomColor = SUM_COLOR.work + '55';
      // 文字仅在最后一段写一次，内容为真实总时长（含被块覆盖的部分）。
      if(hp >= 34 && si === segs.length - 1){
        const sp = document.createElement('span');
        sp.textContent = 'Foxus 自己 ' + hmDur((e - s) / 1000) + tail;
        sp.style.color = SUM_COLOR.work;
        d.appendChild(sp);
      }
      items.push({ key: 'self@' + ss, el: d });
    });
  }

  // ── 块间空档：与周视图共用三档阈值 ──
  const acts = merged.slice().sort((a, b) => a.startTs - b.startTs);
  const pushGap = (gs, ge) => {
    const gapMin = (ge - gs) / 60000;
    if (!(gapMin > GAP_SILENT_MIN)) return;
    const hp = pxOf(ge - gs);
    if (hp < 2) return;
    const zebra = gapMin > GAP_ZEBRA_MIN;
    const d = document.createElement('div');
    // 斑马条复用 .away；5–30 分钟添加 .mid 改为虚线（样式见 timeline.css）。
    d.className = 'away' + (zebra ? '' : ' mid');
    d.style.top = pxOf(gs - t0) + 'px';
    d.style.height = hp + 'px';
    d.__span = [gs, ge]; d.__kind = 'gap';
    // 文字一律绘制，条带过薄时允许溢出或被相邻块遮挡。
    // 不按高度决定是否绘制，保证 5–10 分钟的空档仍可识别离开时长。
    const sp = document.createElement('span');
    sp.textContent = (zebra ? '人不在 ' : '短暂离开 ') + hmDur((ge - gs) / 1000);
    d.appendChild(sp);
    items.push({ key: 'gap@' + gs, el: d });
  };
  for (let i = 1; i < acts.length; i++) {
    const gs = Number(acts[i - 1].endTs) || 0;
    const ge = Number(acts[i].startTs) || 0;
    pushGap(gs, ge);
  }
  // ── 最后一块之后到当前时刻的空档 ──
  // 仅补充块与块之间的空档时，最后一块结束至今的部分不会绘制，表现为「数据消失」。
  // 仅在今天补充，历史日最后一块之后为正常空白。
  const nowMsForGap = Date.now();
  const isTodayForGap = dayKey(nowMsForGap) === state.day;
  if (isTodayForGap && acts.length) {
    const blockEnd = Number(acts[acts.length - 1].endTs) || 0;
    // 块层可能落后于记录（页面持有上一轮块快照）。块尾之后可能仍在记录，
    // 从块尾绘制「人不在」会把有记录的时间段标记为离开。
    // 记录离开期间也照常写入（心跳 3 分钟一条），因此不能用最后一条记录的时刻作为结束；
    // 使用 idle_s 反推最后一次输入时刻，空档从块尾与最后活动时刻中较晚者开始。
    let lastActiveTs = 0;
    for (const r of (dayRecs || [])) {
      const t = Number(r.ts) || 0;
      const idle = Number(r.idle_s);
      const active = t - (Number.isFinite(idle) ? Math.max(0, idle) : 0) * 1000;
      if (active > lastActiveTs) lastActiveTs = active;
    }
    const gs = Math.max(blockEnd, lastActiveTs);
    const ge = Math.min(nowMsForGap, t0 + 24 * 3600 * 1000);
    pushGap(gs, ge);
  }

  const blockEls = [];
  merged.forEach((b, i) => {
    const el = dayBlockEl(b, i, t0, pxOf);
    blockEls.push(el);
    items.push({ key: 'b@' + b.startTs, el });
  });

  // ── 块内部的短暂离开与人不在 ──
  // 改为只绘制块间空档后，落在块内部的离开不可见。
  // 短暂离开不绘制覆盖浮层（浮层会遮挡右上角主导占比），改为块内底部右对齐灰字（虚线分隔）。
  // 超过 30 分钟的「人不在」仍使用斜纹覆盖层。
  const blockAway = {};
  for (const h of (res.holes || [])) {
    if (h.kind !== 'away') continue;
    const s = Math.max(h.start, t0), e = Math.min(h.end, t0 + 24 * 3600 * 1000);
    if (e - s < GAP_SILENT_MIN * 60000) continue;
    for (const [bs, be, bi] of blockRanges) {
      const a = Math.max(s, bs), z = Math.min(e, be);
      if (z - a < GAP_SILENT_MIN * 60000) continue;
      const zebra = (z - a) / 60000 > GAP_ZEBRA_MIN;
      if (!zebra) {
        blockAway[bi] = (blockAway[bi] || 0) + (z - a);
        continue;
      }
      const hp = pxOf(z - a);
      if (hp < 8) continue;
      const d = document.createElement('div');
      d.className = 'away inside';
      d.style.top = pxOf(a - t0) + 'px';
      d.style.height = hp + 'px';
      d.__span = [a, z]; d.__kind = 'gap';
      const sp = document.createElement('span');
      sp.textContent = '人不在 ' + hmDur((z - a) / 1000);
      d.appendChild(sp);
      items.push({ key: 'inaway@' + a, el: d });
    }
  }
  for (const [bi, ms] of Object.entries(blockAway)) {
    const el = blockEls[Number(bi)];
    if (!el) continue;
    // 过矮的块放不下第二行，不绘制文字，避免遮挡主导占比。
    if ((parseFloat(el.style.height) || 0) < 38) continue;
    const row = document.createElement('div');
    row.className = 'block-away-row';
    row.textContent = '短暂离开 ' + hmDur(ms / 1000);
    el.appendChild(row);
  }

  // ── 当前时刻标记线 ──
  const nowMs = Date.now();
  const isToday = dayKey(nowMs) === state.day;
  if (isToday && nowMs >= t0 && nowMs < t0 + 24 * 3600 * 1000){
    const nl = document.createElement('div');
    nl.className = 'nowline';
    nl.style.top = pxOf(nowMs - t0) + 'px';
    nl.__span = [nowMs, nowMs]; nl.__kind = 'now';
    const nb = document.createElement('b');
    nb.textContent = '现在 ' + hm(nowMs);
    nl.appendChild(nb);
    items.push({ key: 'now', el: nl });
  }
  return items;
}

/**
 * 仅更新纵向比例：将已有轴刻度、横线、块、空档、现在线按新比例重新定位。
 * 拖动密度滑块时替代整块重建，节点、悬停、选中与滚动位置保持不变。
 * 依赖节点上的 __span（[起, 止] 毫秒）与 __kind（block / self / gap / now）。
 * 高度算法需与 dayBlockEl / dayItemsOf 保持一致（块高度减 3）。
 */
function refreshDayGeometry(grid, col, t0, pxOf, ticks){
  const axis = grid.querySelector('.axis');
  if(axis){
    [...axis.children].forEach((el, i) => {
      if(ticks[i] != null) el.style.top = pxOf(ticks[i] - t0) + 'px';
    });
  }
  let hi = 0;
  for(const el of col.children){
    if(el.__span){
      el.style.top = pxOf(el.__span[0] - t0) + 'px';
      const h = pxOf(el.__span[1] - el.__span[0]);
      if(el.__kind === 'block') el.style.height = Math.max(3, h - 3) + 'px';
      else if(el.__kind === 'self' || el.__kind === 'gap') el.style.height = h + 'px';
    } else if(el.classList && el.classList.contains('hline')){
      const t = ticks[hi++];
      if(t != null) el.style.top = pxOf(t - t0) + 'px';
    }
  }
}

/**
 * 将 items 对齐进 col：内容与顺序未变化的节点保持原样，
 * 仅替换 HTML 变化、删除不再存在、插入新增的节点。
 */
function reconcileKeyed(col, items, nodes){
  const want = new Set(items.map(it => it.key));
  for (const [k, rec] of [...nodes]) {
    if (want.has(k)) continue;
    if (rec.el.parentNode === col) rec.el.remove();
    nodes.delete(k);
  }
  let prev = null;
  for (const it of items) {
    it.el.dataset.key = it.key;
    const html = it.el.outerHTML;
    const rec = nodes.get(it.key);
    let el;
    if (rec && rec.html === html && rec.el.parentNode === col) {
      el = rec.el;                       // 未变化：继续使用旧节点，悬停、选中与详情不受影响
    } else {
      el = it.el;
      if (rec && rec.el.parentNode === col) rec.el.replaceWith(el);
      else if (prev) prev.after(el);
      else col.appendChild(el);          // 第一个节点就是新的：先挂上去，顺序由下面那行兜
      nodes.set(it.key, { el, html });
    }
    // 保证顺序（新插入或错位时挪一下；已在位就不动）
    if (prev && prev.nextElementSibling !== el) prev.after(el);
    prev = el;
  }
}

// ── 日视图进入方式 ──────────────────────────────────────────────
//   'start' 软件启动自动打开 → 定位今天并对齐最早块整点
//   'back'  从其它页或周视图切回 → 定位今天，按「现在线」位置决定对齐方式：
//           位于可见时间线上五分之三时对齐最早块整点，否则放到 3/5 处
//   'day'   明确打开某一天（周视图点块或 URL 带 ?day=）→ 对齐当天最早块整点
//   null    日视图内部切天 → 保持当前时间范围
let DAY_ENTER = 'start';
let DAY_RENDERED_ONCE = false;
// 离开日视图时的滚动位置：切页时文档高度变化、滚动被浏览器夹回，
// 返回时判断「现在线原在视口何处」需要使用该值（back 分支）。
let DAY_LAST_SCROLL = null;

/** 进入日视图时的定位入口（分支判据见上方注释）。 */
function enterDayView(mode){
  // URL 指定过日期（`?day=`）当作"明确打开某一天"：不强制今天。
  if (mode === 'start' && state.dayPinned) mode = 'day';
  DAY_ENTER = mode;
  if (mode === 'back' || mode === 'start') {
    const today = dayKey(Date.now());
    if (state.day !== today) {
      state.day = today;
      state.dayPinned = false;
      // 首次加载仍在执行（启动即此分支）：不再发起第二次请求。
      // 它读取当前 state.day 的标签并在末尾 render（DAY_ENTER 已设置）。
      if (!(mode === 'start' && REFRESHING)) refresh();
      return;
    }
  }
  render();                      // 没换天：立刻按决策树定位（DAY_ENTER 在 render 里消费）
  // 切回时间线时立即补刷：仅 render() 会使用内存中的旧数据，最坏等待 10 秒。
  // 复用 refreshOnReturn 的 200ms 去抖与「刚刷过」去重，连续切页不叠加请求。
  // 仅 back 分支调用：start 时首屏 refresh() 已在执行，day 分支不进入此处。
  if (mode === 'back') refreshOnReturn();
}

/** 右侧面板为 fixed：按占位块计算横向位置（窗口尺寸或布局变化后重新计算）。 */
function placeDaySide(){
  const side = DAY_DOM && DAY_DOM.side;
  const hold = document.querySelector('#wrap .side-hold');
  if(!side || !hold || !side.isConnected) return;
  side.style.left = Math.round(hold.getBoundingClientRect().left) + 'px';
  side.style.visibility = 'visible';
}

function render(){
  const wrap = $('wrap');
  // ── 拖动密度滑块的快速通道 ──
  // 只按新比例更新几何，不执行 syncViewTabs / fitHeader / 记录切块 / 侧栏与统计。
  // 完整 render 一次约 17–33ms，此处少于 1ms，是拖动跟随的关键。
  if(DENS_DRAG && state.view === 'day' && DAY_DOM && DAY_DOM.day === state.day
     && DAY_DOM.grid && DAY_DOM.grid.isConnected
     && DAY_DOM.col && DAY_DOM.col.isConnected){
    const t0d = new Date(state.day + 'T00:00:00').getTime();
    const t1d = t0d + 24 * 3600 * 1000;
    const perMin = state.density / 60;
    const H = Math.max(240, Math.round(24 * 60 * perMin));
    document.documentElement.style.setProperty('--plotH', H + 'px');
    const pxOf = ms => ms * (H / Math.max(1, t1d - t0d));
    const ticks = [];
    for(let t = t0d; t < t1d; t += 3600 * 1000) ticks.push(t);
    refreshDayGeometry(DAY_DOM.grid, DAY_DOM.col, t0d, pxOf, ticks);
    DAY_DOM.H = H;
    DAY_CTX = { ...DAY_CTX, t0: t0d, pxOf };
    $('dayDenTag').textContent = Math.round(perMin * 60) + 'px/h';
    return;
  }
  syncViewTabs();
  // 周视图使用专用的七天翻页，顶部日期控件在该页隐藏。
  const isWeek = state.view === 'week';
  // 离开周视图时丢弃滚动位置与纵轴范围：再次进入时从默认状态开始。
  if(!isWeek) { WEEK_SCROLL = 0; WEEK_RANGE = null; }
  const dn = $('daynav'), wn = $('weekNav');
  if(dn) dn.hidden = isWeek;
  if(wn) wn.hidden = !isWeek;
  // 周视图多出「七天翻页」一行，顶栏高度变化，需重新计算，否则会遮挡列头。
  fitHeader();
  const dayRecs = ALL.filter(r => dayKey(r.ts) === state.day);

  // 七天视图：不依赖当天记录，优先执行。
  if(isWeek){
    // 缓存新鲜时直接按列更新，避免结构重建与闪烁；数据过期时重新拉取。
    const end0 = state.weekEnd || dayKey(Date.now());
    const fresh = WEEK_CACHE.data && WEEK_CACHE.end === end0
      && Date.now() - WEEK_CACHE.at < 30000;
    if (fresh && wrap.dataset.weekEnd === end0) {
      paintWeek(wrap, weekDaysOf(WEEK_CACHE.data));
      return;
    }
    renderWeekView(wrap);
    return;
  }

  // 「今天」不提前返回：今天刚开始、无记录时，24 小时轴与「现在」线仍需绘制，
  // 右栏与顶部统计为 0 也照常渲染。
  // 查看过去某天时提前返回：无记录时不绘制空轴。
  // 判据使用日期（state.day 是否为今天），不使用记录数量。
  const isTodayDay = state.day === dayKey(Date.now());
  if(!state.day || (!isTodayDay && dayRecs.length < 2
      && !(aiView && Array.isArray(aiView.blocks) && aiView.blocks.length))){
    wrap.innerHTML = '<div class="empty">今日暂无记录</div>';
    return;
  }

  const opts = {
    keepS: state.keepS,
    glanceS: state.glanceS,
    // 系统浮层与隐藏窗口过滤固定开启，不提供开关。
    minCover: DEFAULTS.minCover,
    ignoreApps: DEFAULTS.ignoreApps,
  };
  // 今天没有记录时同样调用 build（0 条或 1 条均可处理：块与时间片为空，统计为 0）。
  // 不在此处另拼假结果，避免出现第二份实现。
  // 内联的 segment.mjs 读取 scrapeAt，页面记录使用 ts（见 /api/records 映射）；
  // 不补这层映射时，页面内 build 的时间计算全部为 0。块不受影响（来自 /api/labels 快照）。
  // 历史日直接使用显示层快照：块、统计、斜纹、逐片明细由服务端按天计算并落盘。
  // 今天仍走 build：未定稿段持续变化，快照不包含。
  const isTodayView = state.day === dayKey(Date.now());
  let res;
  if (!isTodayView && aiView && Array.isArray(aiView.blocks) && aiView.blocks.length) {
    res = viewToRes(aiView);
  } else {
    const segRecs = dayRecs.map(r => (r.scrapeAt === r.ts ? r : { ...r, scrapeAt: r.ts }));
    res = build(segRecs, opts);
    // dev 链路验证日：块来自服务端快照（dev 块构建），
    // 「人不在 / 断档」仍使用上方 segment 计算的 holes 与切片。
    if (Array.isArray(aiDevBlocks) && aiDevBlocks.length) {
      res.blocks = aiDevBlocks.map(b => {
        // 程序明细：服务端仅对无标签块下发 items（数组）；
        // 活动生成与块详情读取 Map；已判定块无此字段，保持空表。
        const list = Array.isArray(b.items) ? b.items : [];
        const items = new Map(list.map(it => [it.app + '\u0000' + it.title, { ...it }]));
        const appSec = new Map();
        for (const it of list) appSec.set(it.app, (appSec.get(it.app) || 0) + (Number(it.sec) || 0));
        return { ...b, items, appSec, real: 0, glanceEff: 0 };
      });
    }
  }
  // 显示层的离开区间：今天使用服务端下发的 holes，与块同源；
  // 接口未返回（旧服务或请求失败）时保留本地 build 结果。
  if (isTodayView && Array.isArray(aiHoles)) res.holes = aiHoles;
  const { blocks, holes, slices } = res;
  // 绘制使用按活动合并后的大板块，统计仍使用未合并的 blocks（理由见 activities.js）。
  const { all: merged } = activitiesForDay(blocks);

  // ── 横向范围：固定为当天 00:00 – 次日 00:00 ──
  // 固定 24 小时、每小时一个刻度，便于看出当天忙碌与空闲区段。
  // 起点按 state.day 的本地 0 点计算，不按第一条记录的时刻：
  // 今天无记录时 dayRecs[0] 不存在，按它计算无法绘制时间轴。
  const t0 = new Date(state.day + 'T00:00:00').getTime();
  const t1 = t0 + 24 * 3600 * 1000;
  const spanMin = 24 * 60;

  // ── 纵向密度 ──
  // 滑块单位直接为像素/时（20～120，默认 60）。
  // 不使用「活跃时段一屏装下」的自动算法：同一天不同时段打开比例不同，块高无法横向比较。
  const headH = document.querySelector('header').offsetHeight || 0;
  const perMin = state.density / 60;
  const H = Math.max(240, Math.round(spanMin * perMin));
  document.documentElement.style.setProperty('--plotH', H + 'px');
  const pxOf = ms => ms * (H / Math.max(1, t1 - t0));

  // 密度读数：显示当前每小时像素数。
  const pxPerHour = Math.round(perMin * 60);
  $('dayDenTag').textContent = pxPerHour + 'px/h';

  // ── 刻度 / 轴 / 列：按天建立一次 ──
  // 每 10 秒刷新只替换列内节点（见 dayItemsOf / reconcileKeyed）；
  // 换天或拖动密度滑块时重建该层。
  const canDiff = !!(DAY_DOM && DAY_DOM.day === state.day && DAY_DOM.H === H
    && DAY_DOM.grid && DAY_DOM.grid.isConnected
    && DAY_DOM.col && DAY_DOM.col.isConnected);
  const stepMs = 3600 * 1000;
  const ticks = [];
  for(let t = t0; t < t1; t += stepMs) ticks.push(t);
  // 最下方纵坐标标注 23:59（一天结束），替代 23:00。
  ticks.push(t1 - 60000);
  // ── 仅纵向比例变化（拖动密度滑块）──
  // 结构与日期未变：只按新比例重新定位节点，不重建 DOM、不重算侧栏。
  const densOnly = !canDiff && DAY_DOM && DAY_DOM.day === state.day
    && DAY_DOM.grid && DAY_DOM.grid.isConnected
    && DAY_DOM.col && DAY_DOM.col.isConnected;
  if (densOnly) {
    refreshDayGeometry(DAY_DOM.grid, DAY_DOM.col, t0, pxOf, ticks);
    DAY_DOM.H = H;
    DAY_CTX = { ...DAY_CTX, res, merged, dayRecs, t0, pxOf };
    return;
  }
  let grid, col;
  if (canDiff) {
    grid = DAY_DOM.grid;
    col = DAY_DOM.col;
  } else {
    grid = document.createElement('div');
    grid.className = 'grid';
    const axis = document.createElement('div');
    axis.className = 'axis';
    for(const t of ticks){
      const el = document.createElement('div');
      el.style.top = pxOf(t - t0) + 'px';
      el.textContent = hm(t);
      axis.appendChild(el);
    }
    grid.appendChild(axis);
    // ── 时间线本体 ──
    col = document.createElement('div');
    col.className = 'col';
    // 刻度对应的横线。先添加线再添加块：DOM 顺序决定叠放，线位于底层。
    for(const t of ticks){
      const ln = document.createElement('div');
      ln.className = 'hline';
      ln.style.top = pxOf(t - t0) + 'px';
      col.appendChild(ln);
    }
  }

  // ── 列内节点：空档带 / 活动块 / 当前时刻线 ──
  // 顺序固定：带子位于块下方（DOM 顺序决定叠放，块为半透明）。
  // 带子裁剪与文字口径位于 dayItemsOf。
  const items = dayItemsOf(res, merged, t0, pxOf, dayRecs);
  if (canDiff) {
    reconcileKeyed(col, items, DAY_DOM.nodes);
  } else {
    for (const it of items) {
      it.el.dataset.key = it.key;
      col.appendChild(it.el);
    }
    grid.appendChild(col);
  }

  // ── 右侧面板：内容未变化时不重建，保留选中态与滚动位置 ──
  // buildSide 每次调用：它同时回填 sumCtx（合计卡当前口径），增量路径也需要。
  const sideHtml = buildSide(res, dayRecs, merged);
  let side;
  if (canDiff && DAY_DOM.side && DAY_DOM.side.isConnected) {
    side = DAY_DOM.side;
    if (sideHtml !== DAY_DOM.sideHtml) {
      side.innerHTML = sideHtml;
      DAY_DOM.sideHtml = sideHtml;
    }
  } else {
    side = document.createElement('aside');
    side.className = 'side';
    side.innerHTML = sideHtml;
  }

  if (!canDiff) {
    // 结构重建：记录当前屏幕标识与各节点 HTML，供下次刷新比对。
    DAY_DOM = {
      day: state.day, H, grid, col, side, sideHtml,
      nodes: new Map(items.map(it => [it.key, { el: it.el, html: it.el.outerHTML }])),
    };
    wrap.innerHTML = '';
    const tl = document.createElement('div');
    tl.className = 'tl';
    tl.appendChild(grid);
    wrap.appendChild(tl);
    // 右侧面板为 fixed（滚动页面时不随之移动），使用等宽占位块保持原位置。
    const hold = document.createElement('div');
    hold.className = 'side-hold';
    hold.appendChild(side);
    wrap.appendChild(hold);
  }
  placeDaySide();

  $('prev').disabled = DAYS.indexOf(state.day) <= 0;
  $('next').disabled = DAYS.indexOf(state.day) >= DAYS.length - 1;
  updateDateBtn();

  // 交互回调在点击时从 DAY_CTX 读取数据（节点会被复用，闭包中的旧对象会过期）。
  DAY_CTX = { res, merged, col, dayRecs, t0, pxOf };
  mountBlockDetail(merged);
  mountSummary(side, res, merged, col);

  // ── 进入日视图时的纵轴定位（见 enterDayView）──
  //   start（今天）：现在线位于可见时间线上五分之三内 → 对齐最早块整点；
  //                  否则放到 3/5 处
  //   start（非今天）/ day：对齐最早一块所在整点（7:50 → 07:00）
  //   back：同 start（今天）
  //   null（日视图内部切天）：保持当前时间范围
  // 顶栏为 fixed，刻度文字垂直居中：对齐时向下保留 12px，避免顶栏遮挡半行。
  const nowMs = Date.now();
  const isToday = dayKey(nowMs) === state.day;
  if (DAY_ENTER != null) {
    const mode = DAY_ENTER;
    DAY_ENTER = null;
    DAY_RENDERED_ONCE = true;
    const colTop = col.getBoundingClientRect().top + window.scrollY;
    const firstStart = merged.reduce((m, b) => (m == null || b.startTs < m) ? b.startTs : m, null);
    let align = null;
    if (firstStart != null) {
      const h0 = new Date(firstStart);
      h0.setMinutes(0, 0, 0);                      // 向下取整到整点
      align = colTop + pxOf(h0.getTime() - t0) - headH - 12;
    }
    let target = null;
    const vTop = headH, vH = Math.max(1, window.innerHeight - headH);
    // 刷新（start，今天）与切回（back）使用同一「现在线规则」：
    //   现在线位于可见时间线上五分之三内 → 对齐最早块整点；否则放到 3/5 处。
    //   启动视图仅在满足该规则时生效。
    const nowRule = mode === 'back' || (mode === 'start' && isToday);
    if (nowRule) {
      // 切页时使用离开时的滚动位置（切页会把滚动夹回，读取当前 scrollY 不正确）；
      // 刷新后没有离开记录，使用浏览器恢复的当前滚动位置。
      const base = DAY_LAST_SCROLL != null ? DAY_LAST_SCROLL : window.scrollY;
      const nowY = colTop + pxOf(nowMs - t0) - base;   // 现在线原来在视口里的位置
      const band = vTop + vH * 0.6;
      const upperMid = nowY >= vTop && nowY <= band;
      target = (upperMid && align != null)
        ? align
        : colTop + pxOf(nowMs - t0) - band;
    } else {
      target = align != null ? align
        : (isToday ? colTop + pxOf(nowMs - t0) - (vTop + vH * 0.6) : null);
    }
    DAY_LAST_SCROLL = null;
    if (target != null) window.scrollTo(0, Math.max(0, target));
  }
  // 日视图结构重建会清除休眠卡片与扩展横幅，此处同步补挂，避免切换视图时闪烁。
  paintDormantCard();
  paintExtLost();
}

// ── 右侧面板 ────────────────────────────────────────────────────────
// ── 「未判」按原因拆分 ──────────────────────────────────────────
// 数据来源：排队 / 正在记录由块是否有标签推出；
// 其余取自标签中的 unknownBy（判块时按情节计算的秒数），不在此处重算。
// 合并块的 sub 可能部分有标签：按 sub 逐个计算，不使用 mixLabel 替代。
// 一行说明片段：名单放行 8m（3 条）· 窗口未知 4m（2 条）
// 时间写法遵循全页规则：h/m/s，不使用「小时」「分钟」。
function unkPartText(k, u){
  return UNK_NAME[k] + ' ' + hmDur(u[k])
    + (u[k + 'N'] ? '（' + u[k + 'N'] + ' 条）' : '');
}
function unkParts(u, withQueue = false){
  const ks = withQueue ? ['recording', 'queued'] : [];
  ks.push(...UNK_KEYS);
  const out = [];
  for(const k of ks) if(u[k] >= 1) out.push(unkPartText(k, u));
  return out;
}
/** 同上，每段附带成因说明，用于块详情悬停提示。 */
function unkPartsHtml(u, withQueue = false){
  const ks = withQueue ? ['recording', 'queued'] : [];
  ks.push(...UNK_KEYS);
  const out = [];
  for(const k of ks){
    if(!(u[k] >= 1)) continue;
    const tip = UNK_TIP[k] ? ' title="' + esc(UNK_TIP[k]) + '"' : '';
    out.push('<span' + tip + '>' + esc(unkPartText(k, u)) + '</span>');
  }
  return out;
}

function buildSide(res, dayRecs, merged){
  const { blocks, slices, effSec: effAll } = res;

  // 时间去向仅统计落在判定块内的时间片（与程序详情、summary 使用同一算法）。
  // 块外时间片不属于任何块，summary 同样不计入；按全部时间片计算会使行时长偏大。
  const inBlocks = slicesInBlocks(blocks, slices);
  const byApp = new Map();
  for(const s of inBlocks) byApp.set(s.app, (byApp.get(s.app)||0) + s.sec);
  // Foxus 自身计入工作与在电脑前时间：时间去向中一并列出，
  // 否则「工作」与程序明细合计不一致。
  if((res.selfSec || 0) > 0){
    const k = 'Foxus（本软件）';
    byApp.set(k, (byApp.get(k) || 0) + res.selfSec);
  }
  // 百分比分母同样仅使用块内时间（+ 本软件），保证各行合计为 100%。
  const effSec = inBlocks.reduce((a, s) => a + (Number(s.sec) || 0), 0)
    + (Number(res.selfSec) || 0) || effAll;
  const apps = [...byApp.entries()].filter(x=>x[1] > 5).sort((a,b)=>b[1]-a[1]);
  const appTop = apps.length ? apps[0][1] : 1;

  // ── 分类：工作 / 中性 / 分心 / 休息（+ 未判）────────────────────
  // 算法位于 segment.mjs 的 summarize()，页面与测试共用同一实现，不另行实现。
  // 口径：工作只计 workShare，中性单列；「分心」基数为有成分的已判块。
  // ── 两套口径 ────────────────────────────────────────────────
  //   · 模型判定：按处理进度分为「已判定 / 待判定 / 采集中」，秒数使用块内
  //     「在电脑前」时间（eff）；空闲不送判定，不计入待判。
  //   · 实时推算：按内容类别分为工作 / 中性 / 分心 / 未分类，无标签的块按情节折算。
  // 两套均由服务端计算下发（/api/labels 的 summary）：页面没有 evidence，
  // 无法得到继承结果，页面自算会导致漂移。服务端未返回时退回页面自算的旧口径。
  const sumLocal = summarize(blocks, b => aiLabels.get(String(b.startTs)), res);
  const sumKind = pickSumMode(aiSummary);
  const proj = aiSummary ? aiSummary[sumKind] : null;
  const sum = proj ? {
    work: Number(proj.work) || 0, neutral: Number(proj.neutral) || 0, fun: Number(proj.fun) || 0,
    unclassified: Number(proj.unclassified) || 0,
    pending: Number(proj.pending) || 0, pendingN: Number(proj.pendingN) || 0,
    growing: Number(proj.growing) || 0, growingN: Number(proj.growingN) || 0,
    // 模型视图三状态按块内「在电脑前」的时间（eff）计算：
    // 空闲不送判定，不计入待判。服务端未返回 judged（旧缓存）时以 eff 差值计算。
    judged: proj.judged != null
      ? Number(proj.judged) || 0
      : Math.max(0, (Number(proj.eff) || 0) - (Number(proj.pending) || 0) - (Number(proj.growing) || 0)),
    // 「未分类」在模型口径里 = 判过但没覆盖的部分；待判定 / 采集中另算两段
    unknown: (Number(proj.unclassified) || 0) + (sumKind === 'model'
      ? (Number(proj.pending) || 0) + (Number(proj.growing) || 0) : 0),
    effSec: Number(proj.eff) || sumLocal.effSec,
    covered: (Number(proj.work) || 0) + (Number(proj.neutral) || 0) + (Number(proj.fun) || 0),
  } : { ...sumLocal, pending: 0, growing: 0, pendingN: 0, growingN: 0, judged: 0,
        unclassified: Number(sumLocal.unknown) || 0 };
  // 色条顺序固定：实时推算 → 工作 / 中性 / 分心 / 未分类；
  // 模型判定 → 已判定 / 待判定 / 采集中（处理状态，非内容类别）。
  // 「中性」独立于「工作」：两者合并会高估工时。
  // 「休息」不显示在色条上：休息 = 人不在（键鼠未动 + 锁屏 + 浮层 + 无记录），
  // 数据保留，但不绘制。因此百分比分母为条上各段之和，不是当天跨度，
  // 否则图例与色条宽度不一致。
  // 「未分类」在 ≥60 秒时绘制；「待判定 / 采集中」非零即绘制，属于状态而非误差。
  // 每一项固定显示，成分为 0 也显示「0%」，位置不跳：切换口径时图例不会少项。
  // 模型判定视图为三状态：已判定 / 待判定 / 采集中。
  // 原「工作 / 中性 / 分心 / 待处理 / 进行中」混合了内容类别与处理进度两层语义，
  // 同一色条上两种口径不自洽；内容类别查看「实时推算」页。
  const SEG = (sumKind === 'model' && proj
    ? [
        { k:'judged',  name:'已判定',  color: SUM_COLOR.judged  },
        { k:'pending', name:'待判定',  color: SUM_COLOR.pending },
        { k:'growing', name:'采集中',  color: SUM_COLOR.growing },
      ]
    : [
        { k:'work',    name:'工作',       color: SUM_COLOR.work    },
        { k:'neutral', name:'沟通/等待',  color: SUM_COLOR.neutral },
        { k:'fun',     name:'分心',       color: SUM_COLOR.fun     },
        { k:'unknown', name:(aiJudgeOn ? '未分类' : '判定关闭'), color: SUM_COLOR.unknown },
      ]).map(d => ({ ...d, sec: sum[d.k] || 0 }));

  const segTot = SEG.reduce((a, d) => a + d.sec, 0) || 1;
  const segName = k => (SEG.find(d => d.k === k) || {}).name || '';

  const tipRow = (color, main, rest) =>
    '<div class="r"><span class="dot" style="background:' + color + '"></span>'
    + '<b>' + main + '</b><em>' + rest + '</em></div>';
  const segTip = {
    work: () => tipRow(SUM_COLOR.work, hmDur(sum.work),
              '工作（写代码、查资料、处理文档这类只在办正事的时间）'
              + (sumKind === 'realtime' ? '　含按已知类别折算进来的部分' : '')),
    neutral: () => tipRow(SUM_COLOR.neutral, hmDur(sum.neutral),
              '沟通/等待（跟人聊天、回消息、纯等待）—— 算上机时间，但不并进工作'),
    fun:  () => tipRow(SUM_COLOR.fun, hmDur(sum.fun),
              '分心（刷视频、看公众号推文、无目的乱逛）'),
    unknown: () => tipRow(SUM_COLOR.unknown, hmDur(sum.unclassified || 0),
              aiJudgeOn === false
                ? '判定已关闭 —— 这段时间没有分类。打开「判定模式」后，服务启动时会自动补最近 7 天'
                // 此处仅列出已判块的原因（名单放行 / 窗口未知 / 低置信度等）；
                // 「正在记录」「排队中」属于待判定 / 采集中。
                : (unkParts(unk, false).length
                    ? '未分类 —— ' + unkPartsHtml(unk, false).join(' · ')
                    : '未分类 —— 判过、但这段内容还是认不出来')),
    judged: () => tipRow(SUM_COLOR.judged, hmDur(sum.judged || 0),
              aiJudgeOn === false
                ? '判定已关闭 —— 这些时间没有模型结论'
                : '已判定 —— 模型已经给出结果的时间（含判过但结论不明的部分）'),
    pending: () => tipRow(SUM_COLOR.pending, hmDur(sum.pending || 0),
              (aiJudgeOn === false ? '判定已关闭 —— 这些块还没处理。重新打开后，服务启动时会自动补最近 7 天'
                                   : '待判定 —— ' + (sum.pendingN || 0) + ' 块已切好，在排队等模型')),
    growing: () => tipRow(SUM_COLOR.growing, hmDur(sum.growing || 0),
              '采集中 —— 当前时段还在记录，块未闭合（停止操作满 10 分钟或满 60 分钟才定稿）'),
  };

  // 核心数字默认显示「专注工作」，点击某段后切换为该段。
  // 「电脑使用时长」是上界而非工时，默认显示会高估；仅在尚无任何判定块时作为默认值。
  // 「专注工作」不包含中性（中性已单列一段）。
  //
  //  版式：左上日期、右上两个数、中间大数字、一段色条、底部图例（彩点、名称、占比）。
  //  色条上方不放置任何文字，大数字为唯一主体；各段说明位于悬停提示。
  //  卡片本身不设置 title：原生提示会从子元素冒泡，覆盖色条与图例。
  let h = '';
  const noJudge = sum.covered <= 1;
  // 只有色条上真的存在的那几档能选中（防止 state 里留着已经不存在的档位）
  const focus   = ['work','neutral','fun','unknown','pending','growing','judged'].includes(state.focusKind) ? state.focusKind : null;
  // 未选中任何段时的默认数字：实时推算页为「专注工作」，
  // 模型判定页为「已判定」。
  const baseKind  = noJudge ? null : (sumKind === 'model' && proj ? 'judged' : 'work');
  const baseSec   = baseKind ? (sum[baseKind] || 0) : sum.effSec;
  const baseLabel = baseKind === 'work' ? '专注工作' : baseKind === 'judged' ? '已判定' : '电脑使用时长';
  const baseColor = baseKind === 'judged' ? SUM_COLOR.judged : SUM_COLOR.work;
  const bigSec   = focus ? sum[focus] : baseSec;
  const bigLabel = focus ? (focus === 'work' ? '专注工作' : segName(focus)) : baseLabel;
  const bigColor = (focus && (SEG.find(d => d.k === focus) || {}).color) || baseColor;

  const dObj = new Date(state.day + 'T00:00:00');
  const WEEK = ['周日','周一','周二','周三','周四','周五','周六'];
  const dateStr = (dObj.getMonth() + 1) + '月' + dObj.getDate() + '日 · ' + WEEK[dObj.getDay()];
  // 封存标记：仅对早于「今天 − 1」的日期显示；此前日期已过申诉期。
  const lockTag = (state.day && state.day < dayKey(Date.now() - 86400000))
    ? (aiSealed ? '<span class="sumlock on" title="已超出申诉受理周期">已锁定</span>'
                : '<span class="sumlock bad" title="无法锁定">异常</span>')
    : '';
  // 归档标记：原始记录已压缩的日期，显示于锁标右侧。
  // 归档（满 30 天）晚于锁定（今天 − 1），两者顺序固定。
  const arcTag = aiArchived ? '<span class="sumlock on" title="底层数据已过期清理">已归档</span>' : '';

  const pctOf = s => pctText(segTot ? s / segTot : 0);

  // 右上角第一个数：当天第一个程序启动时刻至现在（查看历史日期时为最后一条记录）。
  // 用于直接看出当天的起止时间。
  const isToday = state.day === dayKey(Date.now());
  const firstTs = dayRecs.length ? dayRecs[0].ts : (res.firstTs || 0);
  const lastTs  = isToday ? Date.now()
                : (dayRecs.length ? dayRecs[dayRecs.length - 1].ts : (res.lastTs || 0));
  // 今天无记录时不得使用 hm(0)：该值为 1970 年，按本地时区显示为 08:00。
  const started = firstTs ? (hm(firstTs) + '–' + hm(lastTs)) : '—';

  // 由 mountSummary() 处理悬停说明与点击切换；下方为右上角两个数的说明文案。
  const sumTips = {
    on: () => tipRow('var(--dim2)', started,
          '程序启动至今 = 当天第一个程序启动的时刻 → 现在'
          + '（看过去某天时，右端取那天最后一条记录）'),
    eff: () => tipRow('var(--dim2)', hmDur(sum.effSec),
          '电脑使用时长 = 程序启动那段里扣掉人不在的时间'
          + '（键鼠没动 + 锁屏 + 浮层 + 没记录）。模型判定页三段之和比它略少，'
          + '差在块与块之间的空档（断档不计入任何一块）'),
    // 核心数字后面那个口径徽标（照参考稿）：说清这一页的数字是怎么算的
    mode: () => tipRow('var(--info)', sumKind === 'realtime' ? '实时推算' : '模型判定',
          sumKind === 'realtime'
            ? '实时推算：把还没判的块按已知类别折算进去 —— 数字更满，含推算成分'
            : '模型判定：按处理进度分「已判定 / 待判定 / 采集中」三段'),
  };

  sumCtx = { tips: { ...segTip, ...sumTips }, segs: SEG, noJudge,
             work: sum.work, effSec: sum.effSec,
             // 不选中任何一段时的大数字（模型判定页是「已判定」）—— paint 取消选中要用
             baseSec, baseLabel, baseColor };

  // 分段切换按钮与悬停浮层（文案照参考稿，不得修改）。
  const tabHtml = (k, label, tipColor, tipText) =>
      '<div class="sumtabwrap">'
    +   '<div class="sumtip"><b style="color:' + tipColor + '">' + label + ' ⓘ</b>' + tipText + '</div>'
    +   '<button class="sumtab' + (sumKind === k ? ' on' : '') + '" data-sum="' + k + '">'
    +     '<span>' + label + '</span><span class="i">ⓘ</span></button>'
    + '</div>';

  h += '<div class="card" id="sumcard">'
     // ① 标题行：两行两列 —— 左列日期与切换按钮，右列两个时长（照参考稿对齐）。
     + '<div class="sumtop">'
     +   '<div class="sumdate">' + dateStr + lockTag + arcTag + '</div>'
     +   '<div class="sumline"><span class="k">' + (isToday ? '程序启动至今' : '程序启动') + '</span>'
     +     '<b>' + started + '</b></div>'
     +   '<div class="sumtabs">'
     +     tabHtml('realtime', '实时推算', 'var(--sum-work)',
               '结合本地规则与缓存折算，未分类时长占比较低，便于观察各类时长增长')
     +     tabHtml('model', '模型判定', 'var(--sum-growing)',
               '按模型的处理进度分三段：已判定 / 待判定 / 采集中，无实时折算成分')
     +   '</div>'
     +   '<div class="sumline"><span class="k">电脑使用时长</span><b>' + hmDur(sum.effSec) + '</b></div>'
     + '</div>'
     // ② 核心数字与名称胶囊（颜色跟随选中段）。
     + '<div class="summain">'
     +   '<h1 class="sumbig" id="sumbig">' + hmDur(bigSec) + '</h1>'
     +   '<span class="sumpill" id="sumpill" style="color:' + bigColor + '">' + bigLabel + '</span>'
     + '</div>'
     // ③ 分段进度条（每段带原生 title，照参考稿）。
     + '<div class="sumbar">'
     +   SEG.map(d => '<i class="sumseg" data-k="' + d.k + '" style="width:'
                    + (d.sec/segTot*100).toFixed(2) + '%;background:' + d.color
                    + '" title="' + d.name + ': ' + pctOf(d.sec) + '"></i>').join('')
     + '</div>'
     // ④ 三列图例：彩点、名称与右对齐百分比。
     + '<div class="sumlegend">'
     +   SEG.map(d => '<div class="sumitem" data-k="' + d.k + '">'
                    + '<i class="dot" style="background:' + d.color + '"></i>'
                    + '<span class="n">' + d.name + '</span>'
                    + '<b>' + pctOf(d.sec) + '</b></div>').join('')
     + '</div>'
     + '</div>';

  // 标题固定在卡片顶部；程序列表放入 .app-scroll 独立滚动。
  h += '<div class="card sideapps"><h3>时间去向</h3><div class="app-scroll">';
  if(!apps.length) h += '<div class="sub">今日暂无记录</div>';
  for(const [app, sec] of apps.slice(0, 9)){
    const pct = sec/effSec*100;
    h += '<div class="row" data-app="' + esc(app) + '"><span class="dot" style="background:' + colorOf(app) + '"></span>'
       + '<span class="nm">' + esc(app) + '</span>'
       + '<span class="vl">' + hmDur(sec) + '</span>'
       + '<span class="pc">' + pctText(pct / 100) + '</span></div>'
       + '<div class="mbar"><i style="width:' + (sec/appTop*100).toFixed(1) + '%;background:'
       + colorOf(app) + '"></i></div>';
  }
  if(apps.length > 9) h += '<div class="sub" style="margin-top:6px">另有 ' + (apps.length-9) + ' 个程序</div>';
  h += '</div></div>';

  return h;
}

function esc(s){
  return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}

/**
 * 超长数据格：单行省略 + 悬停显示全文（表格规则第 ③ 条）。
 * @param text 原文（内部转义）
 * @param ch   最大显示宽度（ch 单位）
 */
function cellCut(text, ch){
  const s = String(text == null ? '' : text);
  if(!s) return '';
  return '<span class="cellcut" style="max-width:' + (ch || 24) + 'ch" title="' + esc(s) + '">'
    + esc(s) + '</span>';
}

/**
 * 表格自适应（所有表格共用）：不使用横向滚动即可查看全部字段。
 *   ① 列头长文字通过换行处理（CSS 已允许 th 换行）；
 *   ② 换行仍不足 → 该列字号降至下限（12px，即当前默认字号）；
 *   ③ 仍不足 → 省略号截断，全文放入 title。
 *   数据格被截断时补充 title（仅添加属性，不修改内容）。
 * 必须在 innerHTML 写入后调用：需要测量真实宽度（读取 scrollWidth 会强制排版）。
 * 列头包含控件的列（复选框列）不处理：宽度由控件决定。
 */
function fitTables(root){
  if(!root || !root.querySelectorAll) return;
  for(const th of root.querySelectorAll('table th')){
    if(th.querySelector('input,button,select')) continue;
    const txt = th.textContent.trim();
    if(!txt) continue;
    th.classList.remove('cut');
    th.removeAttribute('title');
    th.style.fontSize = '';                       // 复位成 CSS 那个字号（12px = 下限）
    if(th.scrollWidth > th.clientWidth + 2){      // 装不下：先试下限字号，再退到省略号
      th.style.fontSize = '12px';
      if(th.scrollWidth > th.clientWidth + 2){
        th.classList.add('cut');
        th.title = txt;
      }
    }
  }
  for(const td of root.querySelectorAll('table td')){
    if(td.title) continue;
    if(td.scrollWidth > td.clientWidth + 2){
      const t = td.innerText.replace(/\s+/g, ' ').trim();
      if(t) td.title = t.slice(0, 300);
    }
  }
}

// ── 点击时间线方块 → 在方块旁弹出详情框 ──────────────────────────
// 详情框贴着方块显示，不覆盖整页、不压暗界面；按 Esc 或点击别处关闭。
// 内容包含判定成分、分心分与把握、原因、各程序时长。
// 位置计算一次后固定，不跟随鼠标。
// 块悬停提示即时显示：原生 title 约 1 秒后出现，响应过慢。
// 使用事件委托：块每次重画都会重建，绑定在块上会丢失。
(function initBlockTip(){
  const tip = $('blocktip');
  if(!tip) return;
  const place = (x, y) => {
    const r = tip.getBoundingClientRect();
    let left = x + 14, top = y + 16;
    if(left + r.width > innerWidth - 8) left = x - r.width - 14;
    if(top + r.height > innerHeight - 8) top = Math.max(8, y - r.height - 14);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  };
  const hide = () => { tip.style.display = 'none'; };
  document.addEventListener('mouseover', e => {
    const el = e.target.closest && e.target.closest('.block[data-tip]');
    if(!el){ hide(); return; }
    tip.textContent = el.dataset.tip;
    tip.style.display = 'block';
    place(e.clientX, e.clientY);
  });
  document.addEventListener('mousemove', e => {
    if(tip.style.display === 'block') place(e.clientX, e.clientY);
  });
  document.addEventListener('click', hide);
  addEventListener('scroll', hide, true);
})();

/** 采集中块的详情内容（10 秒刷新时原地更新）。 */
function openDetailHtml(b){
  const parts = (b.parts || []).filter(p => Number(p.sec) > 0);
  const total = parts.reduce((a, p) => a + (Number(p.sec) || 0), 0) || (Number(b.eff) || 0);
  let h = '<div class="bdhead"><h4>采集中 ' + esc(hm(b.startTs) + '–' + hm(b.endTs)) + '</h4>'
    + '<span class="bdname">' + esc(b.activityName || '') + '</span></div>';
  if(!parts.length) return h + '<div class="bdwait">这一段还没有可显示的任务。</div>';
  // 仅保留「任务占比圆环 + 右侧任务占比」。
  // 未定稿没有类别，圆环按任务划分（颜色使用任务色），不冒用工作 / 分心配色。
  let rows = '';
  for(const p of parts.slice().sort((a, b) => b.sec - a.sec)){
    const share = p.share != null ? Number(p.share) : (total > 0 ? p.sec / total : 0);
    rows += '<div class="bdpart">'
      + '<span class="dot" style="background:' + colorOf(String(p.name || '')) + '"></span>'
      + '<b class="pct">' + pctText(share) + '</b>'
      + '<span class="nm">' + esc(p.name || '') + '</span>'
      + '<span class="sec">' + esc(hmDur(p.sec)) + '</span></div>';
  }
  return h + '<div class="bdtop">' + taskRingHtml(parts, total)
    + '<div class="bdparts withring">' + rows + '</div></div>';
}

/**
 * 采集中块的任务占比圆环。
 * 颜色按任务名取值（与右侧行共用 colorOf），不使用工作 / 分心类别色：
 * 该段尚未判定，没有类别。
 */
function taskRingHtml(parts, total){
  let list = parts.slice().sort((a, b) => b.sec - a.sec);
  if(list.length > 6){
    const rest = list.slice(6).reduce((a, p) => a + p.sec, 0);
    list = list.slice(0, 6);
    if(rest > 0) list.push({ name: '其他', sec: rest });
  }
  const R = 64, CX = 88, CY = 88, C = 2 * Math.PI * R;
  const lens = ringArcLens(list.map(p => p.sec), total);
  let acc = 0, arcs = '';
  list.forEach((p, i) => {
    const len = lens[i];
    arcs += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="'
      + colorOf(String(p.name || '')) + '"'
      + ' stroke-width="22" stroke-dasharray="' + Math.max(0, len - 4).toFixed(1)
      + ' ' + C.toFixed(1) + '" stroke-dashoffset="' + (-acc).toFixed(1)
      + '" transform="rotate(-90 ' + CX + ' ' + CY + ')"/>';
    acc += len;
  });
  return '<div class="bdringcol"><div class="bdring">'
    + '<svg width="176" height="176" viewBox="0 0 176 176" aria-label="按任务分的时间占比">'
    + '<circle cx="' + CX + '" cy="' + CY + '" r="' + R
    + '" fill="none" stroke="var(--line)" stroke-width="22"/>'
    + arcs + '</svg>'
    + '<span class="bdringctr">' + esc(hmDur(total)) + '</span></div>'
    + '<div class="bdappleg">'
    + list.map(p => '<span><i style="background:' + colorOf(String(p.name || '')) + '"></i><b>'
        + esc(p.name || '') + '</b><em>' + esc(hmDur(p.sec)) + '</em></span>').join('')
    + '</div></div>';
}

function mountBlockDetail(blocks){
  BLK_LIST = blocks || [];
  wireBlkbox();
  document.querySelectorAll('.block').forEach(el => {
    // 节点会被增量渲染复用：已挂载的节点不再挂载，否则单击会触发两次开关。
    if (el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('click', e => {
      e.stopPropagation();              // 阻止冒泡，避免「点击别处关闭」立即关闭详情框
      const box = $('blkbox');
      if(box.dataset.i === el.dataset.i){ closeBlockDetail(); return; }   // 点击同一块时收起
      // 读取点击时的 BLK_LIST，不闭包捕获渲染时的数组：复用节点时闭包中的数组会过期。
      const b = BLK_LIST[+el.dataset.i];
      if(!b) return;
      // 采集中段没有标签，不显示「当时的既有判定」部分。
      if(b.open){
        box.innerHTML = openDetailHtml(b);
        box.dataset.i = el.dataset.i;
        box.dataset.openKey = String(b.startTs);
        box.dataset.evKey = '';
        box.style.display = 'block';
        placeBlockDetail(box, el, true);
        return;
      }
      box.dataset.openKey = '';
      box.dataset.evKey = String(b.startTs);
      box.innerHTML = blockDetailHtml(b, el.offsetHeight);
      box.dataset.i = el.dataset.i;
      box.style.display = 'block';
      placeBlockDetail(box, el, true);
      loadBlockEvidence(b);      // 异步填充「当时的既有判定」部分
    });
  });

  // 采集中块的详情处于打开状态时，每 10 秒原地更新时间与成分。
  const box = $('blkbox');
  if(box && box.style.display === 'block' && box.dataset.openKey){
    const b = BLK_LIST.find(x => String(x.startTs) === box.dataset.openKey);
    const el = b ? document.querySelector('.block[data-i="' + box.dataset.i + '"]') : null;
    if(b && b.open && el){
      box.innerHTML = openDetailHtml(b);
      placeBlockDetail(box, el, true);
    }
  }
}

// 当前渲染的块列表：详情框按 data-i 回查对应块。
let BLK_LIST = [];

/**
 * 详情框内的点击通过一次事件委托绑定在 #blkbox 上处理。
 * 只能委托在 #blkbox 上且只绑定一次：框内内容每次打开时重建（box.innerHTML = …），
 * 绑定在内容上的监听器会随下一次重画丢失；#blkbox 元素本身不重建，是唯一稳定的落点。
 * 两类操作：
 *   [data-bdpart] 成分行 → 展开 / 收起程序明细（不跳转）
 *   [data-evall]  表头链接 → 高亮整块对应时段
 */
function wireBlkbox(){
  const box = $('blkbox');
  if(!box || box.dataset.wired) return;
  box.dataset.wired = '1';
  box.addEventListener('click', async e => {
    const t = e.target;

    // ① 成分行：仅负责展开 / 收起。跳转位于展开区底部按钮，
    //    同一行处理两件事会导致展开时必然跳转。
    const part = t.closest && t.closest('[data-bdpart]');
    if(part){
      const kids = box.querySelector('[data-bdkids="' + part.dataset.bdpart + '"]');
      if(!kids) return;
      const open = kids.style.display !== 'none';
      kids.style.display = open ? 'none' : 'block';
      part.classList.toggle('open', !open);
      const cv = part.querySelector('.cv');
      if(cv) cv.textContent = open ? '▸' : '▾';
      // 展开「其余 N 项」时子成分一并展开，直接显示窗口明细；收起时一并收回。
      if(part.dataset.bdpart === 'other'){
        kids.querySelectorAll('.bdpart').forEach(sub => {
          const sk = box.querySelector('[data-bdkids="' + sub.dataset.bdpart + '"]');
          if(sk) sk.style.display = open ? 'none' : 'block';
          const scv = sub.querySelector('.cv');
          if(scv) scv.textContent = open ? '▸' : '▾';
          sub.classList.toggle('open', !open);
        });
      }
      return;
    }

    // ② 表头「运行日志 N 条 →」：高亮整块对应时段。
    const all = t.closest && t.closest('[data-evall]');
    if(!all) return;
    const b = BLK_LIST[+box.dataset.i];
    if(!b) return;
    return gotoFlow(b, {});
  });
}

// 贴着方块放置：优先放右侧，放不下时翻到左侧；上下超出视口时向内收回。
// 使用 getBoundingClientRect（视口坐标），因为详情框为 position:fixed。
// 高度上限分两步处理：先按 78vh 测量位置（与 CSS 一致），
// 确定 top 后再按剩余空间设置 max-height，保证详情框整体位于视口内、内容在框内滚动。
function placeBlockDetail(box, blockEl, resetScroll){
  const r = blockEl.getBoundingClientRect();
  // 先按 78vh 测量位置（与 CSS 一致），避免内容过长时面板被顶到视口顶部。
  box.style.maxHeight = Math.max(200, Math.round(innerHeight * 0.78)) + 'px';
  const br = box.getBoundingClientRect();
  let x = r.right + 12;
  if(x + br.width > innerWidth - 12) x = r.left - br.width - 12;
  const top = Math.max(12, Math.min(r.top - 30, innerHeight - br.height - 12));
  box.style.left = Math.max(12, Math.round(x)) + 'px';
  box.style.top  = Math.round(top) + 'px';
  // 确定位置后按剩余空间设置上限，保证详情框整体位于视口内。
  box.style.maxHeight = Math.max(160, innerHeight - top - 12) + 'px';
  // 更换面板时从头显示，不沿用上一个面板的滚动位置；
  // 证据异步返回后的重新定位（loadBlockEvidence）不重置滚动位置。
  if(resetScroll) box.scrollTop = 0;
}

function closeBlockDetail(){
  const box = $('blkbox');
  if(!box) return;
  box.style.display = 'none';
  box.dataset.i = '';
  box.dataset.evKey = '';
}

// 关闭方式：点击框外或按 Esc。点击框内不关闭，便于滚动查看长内容。
// 点击方块由 mountBlockDetail 处理（已阻止冒泡，不会到达此处）。
// 点击汇总卡片图例（.kitem / 色条段）或「时间去向」程序行（[data-app]）属于打开明细，
// 不算「点击框外」，否则面板刚打开就会被关闭。
// 覆盖在块详情之上的弹窗自行管理关闭：点击其按钮或按 Esc 时，
// 不应连带关闭底层的块详情（用户点「取消」应返回上一级）。
// 当前仅剩限额提醒弹窗。
const isModalOnTop = () => !!$('limitAlertBox');
document.addEventListener('click', e => {
  const box = $('blkbox');
  if(!box || box.style.display !== 'block') return;
  if(isModalOnTop()) return;
  if(box.contains(e.target) || (e.target.closest && e.target.closest('.block, .kitem, .kbar i, .sumitem, .sumseg, [data-app]'))) return;
  closeBlockDetail();
});
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape' || isModalOnTop()) return;
  closeBlockDetail();
});

/* ══════════════════════════════════════════════════════════════════════
 *  「当时的既有判定」—— 该时段内桌面端与插件当时的判定结果
 *  仅保留「时段 / 目标 / 分类」三列。
 *  数据来自 /api/evidence-range（shared/evidence.mjs 的 reviewFor）：
 *  total / win / page 与消遣时刻 alarms。
 *  按需请求：点开方块时才发起（单块可能有数百条流水，预拉全天浪费）。
 *  同一天同一块重复点开使用 EV_CACHE，不重复请求。
 * ══════════════════════════════════════════════════════════════════════ */
const EV_CACHE = new Map();          // 键为 startTs|endTs

async function loadBlockEvidence(b){
  const key = b.startTs + '|' + b.endTs;
  let rev = EV_CACHE.get(key);
  if(!rev){
    try{
      rev = await getJson('/api/evidence-range?from=' + b.startTs + '&to=' + b.endTs);
      // 仅缓存成功的响应：缓存失败响应会导致服务恢复后仍显示「取不到」。
      EV_CACHE.set(key, rev);
    }catch(e){
      return;   // 对照表已删除，获取失败时不写入提示
    }
  }
  // 请求返回时用户可能已打开其他块（详情框会整体重建）；
  // 通过 evKey 判断是否仍为同一块（打开其他详情框时会清空该值）。
  const cur = $('blkbox');
  if(!cur || cur.dataset.evKey !== String(b.startTs)) return;
  // 表头「运行日志 N 条 →」的条数仅在此时已知，取回后填入。
  const nEl = document.querySelector('#blkbox [data-flow-n]');
  if(nEl) nEl.textContent = rev.total;
  // 判定明细已按保留期删除：入口保留、置灰、不可点，悬停说明原因。
  if(rev.pruned){
    const a = document.querySelector('#blkbox .bdflow');
    if(a){
      a.removeAttribute('data-evall');
      a.classList.add('off');
      a.setAttribute('aria-disabled', 'true');
      a.title = deletedCopy('flow');
    }
  }
}

/** 进程名归一：小写、去除 .exe（与桌面端 parseNameList 同一口径）。 */
function normProc(s){
  return String(s || '').trim().toLowerCase().replace(/\.exe$/, '');
}

/**
 * 跳转到「运行日志」并高亮命中的行。
 * @param opt.stamps 要高亮的时刻（毫秒数组）。未提供时高亮整块对应时段。
 *                   提供 stamps 时仅按时刻匹配，不按时间范围筛选：
 *                   单次判定的时刻是其唯一身份，比页面拼接的窗口键更稳定。
 * @param opt.label  表头高亮说明，未提供时使用时间范围。
 * 不复用 data-anchor：该机制用于还原滚动位置，此处是直接定位到某一段。
 */
function gotoFlow(b, opt){
  opt = opt || {};
  const stamps = (Array.isArray(opt.stamps) && opt.stamps.length) ? new Set(opt.stamps) : null;
  // 默认高亮整块；提供 from/to 时仅高亮该区间。
  const from = Number.isFinite(opt.from) ? opt.from : b.startTs;
  const to   = Number.isFinite(opt.to)   ? opt.to   : b.endTs;
  // pending 表示尚未滚动：仅在跳转后的首次重画时滚动，
  // 后续每 5 秒的自动刷新不再滚动回高亮处，便于继续向下查看。
  FLOW_FOCUS = {
    from, to, stamps,
    label: opt.label || (hm(from) + '–' + hm(to) + ' 这一段'),
    pending: true,
  };
  state.flowDay = ymd(new Date(from));
  FLOW_SIG = '';                        // 强制重画：数据未变化时会跳过重画，高亮无法生效
  closeBlockDetail();
  // 跳转到「日志与记录 › 运行日志」，与旧页面使用同一张流水表（loadWindowPanel）
  // 与同一套高亮机制（FLOW_FOCUS）。
  JRN_TAB = 'logs';
  v2Go('journal');
}

// 块详情内容；数据来源与卡片一致，不另行计算。
/* ── 块详情 ─────────────────────────────────────────────────────
 *  版式：标题（时段 / 任务名 / 运行日志入口）→ 跨度行 → 主要任务 →
 *  左圆环 + 右成分拆解（默认全部收起）→ 逐段对照表。
 *  成分行仅负责展开 / 收起；跳转位于展开区底部按钮与表头链接。
 *  「各程序占了多久」不作为独立总表：成分有归属时并入成分，
 *  未归属部分单独列出并说明原因（见 unattributedHtml）。
 */
function blockDetailHtml(b, hpx){
  const raw = aiLabels.get(String(b.startTs));
  const lab = b.mixLabel || raw;    // 合并块用按时长加权合成的那份成分

  // 未定稿的块没有段，不显示段数。
  // 跨度 / 在电脑前 / 中间离开不显示：块卡面已体现长度与颜色。
  let sub = '';
  // 矮块（hpx < 17）在卡面无法显示「主导占比」，在详情中补充；
  // 低主导（<50%）的块在详情中标注。
  // 与卡面读取同一数值（activityShare，分母为 eff），不从原始片段现算。
  let dparts = devPartsOf(b.subs, ts => aiLabels.get(String(ts)), b.eff);
  if(!dparts.length && lab && Array.isArray(lab.parts)) dparts = lab.parts;
  const ns = (b.activityShare != null) ? Number(b.activityShare)
    : (b.dom && b.dom.share != null) ? Number(b.dom.share)
    : (ruleShareOf(dparts) != null ? ruleShareOf(dparts)
    : (b.cover != null ? Number(b.cover)
    : (lab && lab.nameShare != null ? Number(lab.nameShare) : null)));
  if(ns != null && ((hpx != null && hpx < 17) || ns < 0.5)){
    sub = '主导占比 ' + pctText(ns) + (ns < 0.5 ? '（偏低）' : '');
  }

  let h = '<div class="bdhead"><h4>' + esc(hm(b.startTs) + '–' + hm(b.endTs)) + '</h4>'
        // lab 为活动的 mixLabel（合并块）或标签本身：活动名称位于 activityName，
        // 标签名称位于 blockName。两者需同时检查，否则详情头会退回程序名。
        + '<span class="bdname">' + esc((lab && (lab.activityName || lab.blockName)) || b.mainApp || '')
        + '</span>'
        + ((aiArchived ? '' :
            // 已归档日期明细已删除，不绘制入口。
            '<a class="bdflow" data-evall="1">运行日志 <b data-flow-n>…</b> 条 →</a>'))
        + '</div>';
  if(sub) h += '<div class="bdsub">' + esc(sub) + '</div>';

  // 块生命周期状态：已定稿但未判定，或 V2 命名失败。
  const FAIL_CN = { '调用失败': '调用失败', '模型没返回': '模型没返回',
                    '额度用完': '额度用完', '没有密钥': '没有密钥' };
  if (b.state === 'closed') {
    h += '<div class="bdnote">等待分组判定（每 3 块或停手 10 分钟判一次）</div>';
  }
  if (b.v2Fail) {
    h += '<div class="bdnote">命名失败：' + esc(FAIL_CN[b.v2Fail.why] || b.v2Fail.why)
      + (b.v2Fail.count ? '，已重试 ' + b.v2Fail.count + ' 次' : '')
      + (b.v2Fail.why === '额度用完' ? '，等额度恢复或跨日重试' : '') + '</div>';
  }

  if(lab && Array.isArray(lab.parts) && lab.parts.length){
    const ring = ringHtml(lab);
    h += '<div class="bdtop">' + ring
       + '<div class="bdparts' + (ring ? ' withring' : '') + '">'
       + partsHtml(b, lab) + '</div></div>';
    h += unattributedHtml(b, lab);
  } else {
    // 排队中可能包含三种情况：仍在队列、今日额度用完、刚结束尚未稳定；
    // 此处仅能区分额度用完。
    const v1Full = aiStatus && aiStatus.v1DailyCap > 0
      && (aiStatus.todayWindowNameCalls || 0) >= aiStatus.v1DailyCap;
    const v2Full = aiStatus && aiStatus.v2DailyCap > 0
      && (aiStatus.todayBlockNameCalls || 0) >= aiStatus.v2DailyCap;
    const full = !!(v1Full || v2Full);
    h += '<div class="bdwait">'
       + (full
           ? '排队中 —— ' + quotaText(aiStatus, true).replace('⚠ ', '') + '，明天才轮到全新的名字。'
           : '排队中，待 AI 判定。')
       + '</div>';
    h += appsHtml(b);
  }

  // 「未判」构成不显示在块详情中。

  // ── 当时的既有判定 ───────────────────────────────────────────
  // 对照表已删除，证据请求仅用于头部「运行日志 N 条」与成分跳转。
  // 此处为空壳，内容由 loadBlockEvidence 异步填充：单块可能有数百条流水，
  // 同步计算会导致每次打开块详情都需等待一次往返。
  return h;
}

/**
 * 时间占比圆环。百分比标在对应分段上，图例位于下方。
 * 仅在 workShare 与 neutralShare 均有数值时绘制；旧标签缺少这两个数值时不绘制，
 * 成分拆解占满整行。
 */
function ringHtml(lab){
  const work = Number(lab.workShare), neu = Number(lab.neutralShare);
  if(!Number.isFinite(work) || !Number.isFinite(neu)) return '';
  // 新标签包含 funShare / unknownShare（占比由情节秒数计算）；
  // 旧标签缺少这两个字段时，剩余部分计为分心。
  const fun = lab.funShare != null
    ? Number(lab.funShare) : Math.max(0, 1 - work - neu);
  const unk = lab.unknownShare != null ? Number(lab.unknownShare) : 0;
  // 圆环按四段之和归一化。
  // 各段直接使用标签占比（分母为块的 eff）时，合并块的情节秒数超过 eff 会导致合计大于 100%。
  // 圆环仅表达相对比例，归一化后恒为 100%；标签与快照中的原值不变。
  const rawSegs = [
    { v: work, color: KIND_COLOR.work },
    { v: neu,  color: KIND_COLOR.neutral },
    { v: fun,  color: KIND_COLOR.fun },
    { v: unk,  color: SUM_COLOR.unknown },
  ].filter(s => s.v > 0);
  const sum = rawSegs.reduce((a, s) => a + s.v, 0) || 1;
  const segs = rawSegs.map(s => ({ ...s, v: s.v / sum }));

  const R = 64, CX = 88, CY = 88, C = 2 * Math.PI * R;
  // 任何非零类别都必须可绘制：
  // 按真实占比计算弧长时，占比极低的段长度不足 4px，会被段间缺口完全覆盖。
  // 每个大于 0 的段至少分配 MIN_LEN，剩余弧长按真实占比分配给大段。
  const MIN_LEN = 12;
  const plans = segs.map(s => ({ ...s, raw: s.v * C, len: 0 }));
  const small = plans.filter(p => p.raw < MIN_LEN);
  const large = plans.filter(p => p.raw >= MIN_LEN);
  const rem = C - small.length * MIN_LEN;
  if (large.length && rem > 0) {
    const rawSum = large.reduce((a, p) => a + p.raw, 0) || 1;
    small.forEach(p => { p.len = MIN_LEN; });
    large.forEach(p => { p.len = rem * p.raw / rawSum; });
  } else {
    plans.forEach(p => { p.len = C / plans.length; });
  }

  let acc = 0, arcs = '';
  const inside = [], outside = [];
  for(const p of plans){
    const len = p.len;
    // 段间保留 4px 缺口：相邻两段颜色接近时需要缺口区分。
    arcs += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="' + p.color + '"'
      + ' stroke-width="22" stroke-dasharray="' + Math.max(0, len - 4).toFixed(1)
      + ' ' + C.toFixed(1) + '" stroke-dashoffset="' + (-acc).toFixed(1)
      + '" transform="rotate(-90 ' + CX + ' ' + CY + ')"/>';
    // 标注位于实际绘制分段的中点（自 12 点顺时针）。≥5% 标注在环带内；
    // 更小的移至环外并绘制引线，避免文字覆盖相邻段。
    const mid = ((acc + len / 2) / C) * Math.PI * 2;
    const txt = (p.v > 0 && p.v < 0.01) ? '&lt;1%' : Math.round(p.v * 100) + '%';
    if(p.v >= 0.05) inside.push({ mid, txt });
    else outside.push({ mid, txt });
    acc += len;
  }

  // 环外标签去重叠：按真实角度排序，相邻至少间隔 MIN（22°）；
  // 起点选在最大空档之后，避免整组标签绕回起点。
  // 标签移动后，引线从真实分段中点斜向引出；引线角度可以较大，
  // 以保证每个标注可读。
  const MIN = 22 * Math.PI / 180;
  let outs = outside.slice().sort((a, b) => a.mid - b.mid)
    .map(o => ({ ...o, place: o.mid }));
  if(outs.length > 1){
    let start = 0, gap = -1;
    for(let i = 0; i < outs.length; i++){
      const next = i + 1 < outs.length ? outs[i + 1].mid : outs[0].mid + Math.PI * 2;
      if(next - outs[i].mid > gap){ gap = next - outs[i].mid; start = (i + 1) % outs.length; }
    }
    outs = outs.slice(start).concat(outs.slice(0, start));
    for(let i = 1; i < outs.length; i++)
      if(outs[i].place < outs[i - 1].place + MIN)
        outs[i].place = outs[i - 1].place + MIN;
  }

  let labels = '', leaders = '';
  for(const l of inside){
    const x = CX + R * Math.sin(l.mid), y = CY - R * Math.cos(l.mid);
    labels += '<span class="bdplabel" style="left:' + x.toFixed(1) + 'px; top:'
      + y.toFixed(1) + 'px">' + l.txt + '</span>';
  }
  for(const l of outs){
    // 引线：真实中点（半径 77）→ 标签锚点（半径 84），两端角度可不同。
    const x1 = CX + 77 * Math.sin(l.mid),  y1 = CY - 77 * Math.cos(l.mid);
    const x2 = CX + 84 * Math.sin(l.place), y2 = CY - 84 * Math.cos(l.place);
    leaders += '<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1)
      + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1)
      + '" stroke="var(--faint)" stroke-width="1"/>';
    const x = CX + 88 * Math.sin(l.place), y = CY - 88 * Math.cos(l.place);
    labels += '<span class="bdplabel out" style="left:' + x.toFixed(1) + 'px; top:'
      + y.toFixed(1) + 'px">' + l.txt + '</span>';
  }

  return '<div class="bdringcol"><div class="bdring">'
    + '<svg width="176" height="176" viewBox="0 0 176 176" aria-label="时间占比圆环">'
    + '<circle cx="' + CX + '" cy="' + CY + '" r="' + R
    + '" fill="none" stroke="var(--line)" stroke-width="22"/>'
    + arcs + leaders + '</svg>' + labels + '</div>'
    + '<div class="bdleg">'
    + '<span><i style="background:' + KIND_COLOR.work + '"></i>正事</span>'
    + '<span title="沟通/等待（跟人聊天、回消息、纯等待）">'
    + '<i style="background:' + KIND_COLOR.neutral + '"></i>沟通</span>'
    + '<span><i style="background:' + KIND_COLOR.fun + '"></i>分心</span>'
    + (unk > 0.0005
        ? '<span><i style="background:' + SUM_COLOR.unknown + '"></i>未分类</span>' : '')
    + '</div></div>';
}

/**
 * dev 口径的成分表：按 V1 任务名聚合活动的所有情节。
 *   · 不截断；
 *   · 不按主题词重新聚类（生产传 group:false）；
 *   · 同名情节即使类别不同也归入一行，颜色可呈双色。
 * @param subs   活动的成员块（合并组为其成员块，带 startTs）
 * @param getLab startTs → 标签
 */
function devPartsOf(subs, getLab, eff){
  const m = new Map();
  for(const b of (subs || [])){
    const l = getLab(b.startTs);
    for(const e of (l && Array.isArray(l.episodes) ? l.episodes : [])){
      const name = epField(e,'name') || titleShort(e.title) || '未命名';
      const sec = Number(epField(e,'sec')) || 0;
      if(sec <= 0) continue;
      const kd = epField(e,'kind') || 'unknown';
      const r = m.get(name) || { name, sec: 0, kinds: new Map(), items: new Map() };
      r.sec += sec;
      r.kinds.set(kd, (r.kinds.get(kd) || 0) + sec);
      const ik = (e.app || '') + '|' + (e.title || '');
      const it = r.items.get(ik) || { app: e.app || '—', title: e.title || '(无标题)',
                                      sec: 0, kinds: new Map(), src: '', srcSec: -1 };
      it.sec += sec;
      it.kinds.set(kd, (it.kinds.get(kd) || 0) + sec);
      if(sec > it.srcSec){ it.srcSec = sec; it.src = epSrcText(e); }
      r.items.set(ik, it);
      m.set(name, r);
    }
  }
  const list = [...m.values()].sort((a, b) => b.sec - a.sec);
  const total = list.reduce((a, r) => a + r.sec, 0) || 1;
  // 分母优先使用 eff（与卡片「主导占比」同一口径）。
  // 使用「已知成分合计」时，块存在未覆盖秒数会导致成分百分比偏大。
  const base = (Number(eff) > 0) ? Number(eff) : total;
  for(const r of list) r.share = Math.min(1, r.sec / base);
  return list;
}

/** 成分拆解：每条成分一行，展开后显示归属程序 / 标题 / 秒数。默认全部收起。 */
function partsHtml(b, lab){
  // dev 口径：成分来自成员块的 V1 情节（不截断、不重新聚类）。
  // 成分行使用归并后的成分（activity.mixLabel.parts），与卡片「主导占比」同一份数据；
  // 原始情节名与归并后的主导占比口径不同，同时显示会产生两个数值。
  const rawRows = devPartsOf(b.subs, ts => aiLabels.get(String(ts)), b.eff);
  const srcOf = new Map();
  for(const r of rawRows) for(const [k, it] of r.items) if(it.src) srcOf.set(k, it.src);
  let rows = [];
  if(b.mixLabel && Array.isArray(b.mixLabel.parts) && b.mixLabel.parts.length){
    rows = b.mixLabel.parts.map(p => {
      const its = new Map();
      for(const it of (p.items || [])){
        const k = (it.app || '') + '|' + (it.title || '');
        its.set(k, { app: it.app || '—', title: it.title || '(无标题)',
          sec: Number(it.sec) || 0,
          kinds: new Map([[it.kind || p.kind || 'unknown', Number(it.sec) || 0]]),
          src: srcOf.get(k) || '' });
      }
      return {
        name: p.name, sec: Number(p.sec) || 0,
        share: (p.shareEff != null ? p.shareEff : p.share),
        kinds: new Map(Array.isArray(p.kinds) ? p.kinds : [[p.kind || 'unknown', p.sec]]),
        items: its,
      };
    });
  }
  if(!rows.length) rows = rawRows;
  if(!rows.length){
    // 无标签（排队中）时退回块自带的成分表，避免界面为空。
    const all = Array.isArray(lab.parts) ? lab.parts : [];
    const tot = all.reduce((a, p) => a + (Number(p.sec) || 0), 0) || 1;
    // 分母与卡片「主导占比」一致：优先使用 eff。
    const base = (Number(b.eff) > 0) ? Number(b.eff) : tot;
    rows = all.map(p => ({
      name: p.name, sec: Number(p.sec) || 0,
      share: Math.min(1, (Number(p.sec) || 0) / base),
      kinds: new Map([[p.kind || 'unknown', Number(p.sec) || 0]]),
      items: new Map((p.items || []).map(it => [
        (it.app || '') + '|' + (it.title || ''),
        { app: it.app, title: it.title, sec: it.sec,
          kinds: new Map([[p.kind || 'unknown', Number(it.sec) || 0]]), src: '' },
      ])),
    }));
  }
  // 成分行百分比按成分秒数之和归一化，与圆环同一口径。
  // 直接使用标签中的 share（分母为块的 eff）时，成分秒数之和超过 eff 会导致合计大于 100%。
  // 标签与快照中的原值不变。
  const sumSec = rows.reduce((a, r) => a + (Number(r.sec) || 0), 0) || 1;
  let h = '';
  /** 一行成分及其展开后的窗口明细。id 同时用于行与明细区（嵌套行使用 o0/o1…）。 */
  const rowHtml = (r, id, cls) => {
    const items = [...r.items.values()].sort((a, b) => b.sec - a.sec);
    let s = '<div class="bdpart' + (cls ? ' ' + cls : '') + '" data-bdpart="' + id + '">'
      + '<span class="dot" style="' + dotStyle(r.kinds) + '"></span>'
      + '<b class="pct">' + pctText((Number(r.sec) || 0) / sumSec) + '</b>'
      + '<span class="nm">' + esc(r.name) + '</span>'
      // 百分比之外同时显示该成分的时长。
      + '<span class="sec">' + esc(hmDur(r.sec)) + '</span>'
      + '<span class="cv">▸</span></div>'
      + '<div class="bdkids" data-bdkids="' + id + '" style="display:none">';
    for(const it of items) s += kidRow(it, it.src, it.kinds);
    return s + '</div>';
  };

  // 折叠：≥30 秒的前 5 项正常列出，其余（第 6 项起以及所有不足 30 秒的）合并为「其余 N 项」；
  // 展开后先显示各项的细任务，再次展开显示窗口。
  // 数据中的「其他」（由 <3% 零散段合成的桶）同样并入折叠行，避免出现两个「其他」；
  // 折叠行命名为「其余 N 项」，与数据中的「其他」区分。
  const tailRow = rows.filter(r => r.name === '其他');
  const restRows = rows.filter(r => r.name !== '其他');
  const visible = restRows.filter(r => Math.round(r.sec) >= 30);
  const tiny = restRows.filter(r => Math.round(r.sec) < 30);
  const shown = visible.slice(0, 5);
  const rest = [...visible.slice(5), ...tiny, ...tailRow];
  shown.forEach((r, i) => { h += rowHtml(r, i); });
  if(rest.length){
    const kk = new Map();
    for(const r of rest) for(const [k, v] of r.kinds) kk.set(k, (kk.get(k) || 0) + v);
    const restSec = rest.reduce((a, r) => a + (Number(r.sec) || 0), 0);
    h += '<div class="bdpart bdfold" data-bdpart="other">'
      + '<span class="dot" style="' + dotStyle(kk) + '"></span>'
      + '<b class="pct">' + pctText(restSec / sumSec) + '</b>'
      + '<span class="nm">其余 ' + rest.length + ' 项</span>'
      + '<span class="sec">' + esc(hmDur(restSec)) + '</span>'
      + '<span class="cv">▸</span></div>'
      + '<div class="bdkids" data-bdkids="other" style="display:none">';
    rest.forEach((r, j) => { h += rowHtml(r, 'o' + j, 'bdsub'); });
    h += '</div>';
  }
  return h;
}

function kidRow(it, src, kinds){
  // 判定来源仅在开发者模式显示：「继承桌面判定 / 身份规则」等内部术语对普通用户无帮助。
  return '<div class="bdkid"><i class="wd" style="' + dotStyle(kinds) + '"></i>'
    + '<span class="app">' + esc(it.app) + '</span>'
    + '<span class="ttl">' + esc(it.title || '(无标题)') + '</span>'
    + (DEV_MODE && src ? '<span class="src">' + esc(src) + '</span>' : '')
    + '<span class="sec">' + esc(hmDur(it.sec)) + '</span></div>';
}

/* ══════════════════════════════════════════════════════════════════════
 *  类别明细
 *  点击汇总卡片上「工作 / 沟通等待 / 分心 / 未判」→ 展开该类别明细：
 *  圆环按程序划分，右侧按细任务列出，点击细任务显示程序、标题与时长。
 *  口径必须与卡片百分比一致：将块标签成分（lab.parts）按 kind 聚合，
 *  无标签的块整段计为未判（与 segment.summarize 同一套）。
 *  Foxus 自身时间计为工作（同 summarize 的 selfSec），否则「工作」与明细不一致。
 *  复用块详情框（#blkbox）及其 bdpart / bdkids 行样式，
 *  展开收起走 wireBlkbox 的事件委托，不另绑监听器。
 * ══════════════════════════════════════════════════════════════════════ */

/** 按类别聚：细任务 → 程序 / 标题 / 时长。 */
function catRowsFor(kind, blocks, selfSec){
  const rows = new Map();
  const add = (name, sec, item) => {
    const s = Number(sec) || 0;
    if(s <= 0) return;
    const r = rows.get(name) || { name, sec: 0, items: new Map() };
    r.sec += s;
    if(item){
      const k = (item.app || '') + '|' + (item.title || '');
      const x = r.items.get(k) || { app: item.app || '—', title: item.title || '(无标题)', sec: 0, src: '' };
      x.sec += s;
      if(!x.src) x.src = item.src || '';
      r.items.set(k, x);
    }
    rows.set(name, r);
  };
  for(const b of (blocks || [])){
    const l = aiLabels.get(String(b.startTs));
    if(!l || l.workShare == null){
      // 未判块：服务端下发块内情节时按真实 kind 与秒数列行；
      // 未下发时沿用旧口径（整段计为未判）。未判块不产生 unknown 类别：
      // 卡片按已知比例将这部分摊入三类，明细同样只列三类。
      if(Array.isArray(b.episodes) && b.episodes.length){
        if(kind !== 'work' && kind !== 'neutral' && kind !== 'fun') continue;
        for(const e of b.episodes){
          const sec = Number(e.sec) || 0;
          if(sec <= 0 || e.kind !== kind) continue;
          add(e.name || e.title || '未命名', sec,
            { app: e.app || '—', title: e.title || '', src: '' });
        }
      } else if(kind === 'unknown'){
        add('未识别的时段', b.eff, { app: b.mainApp || '—', title: b.mainTitle || '', sec: b.eff, src: '' });
      } else {
        // 未判块的时间按实时推算分配到确定类别，不保留「未归类时段（按比例暂估）」。
        // 与 summarizeRealtime 同一口径：块内已知类别秒数按 eff / known 放大，
        // 缺口摊入三类（无任何成分时整块计为中性）。
        const ks = { work: 0, neutral: 0, fun: 0 };
        const entries = [];
        for(const p of (Array.isArray(b.parts) ? b.parts : [])){
          for(const it of (p.items || [])){
            const ik = (it.kinds && typeof it.kinds === 'object') ? it.kinds : {};
            for(const k of ['work', 'neutral', 'fun']) ks[k] += Number(ik[k]) || 0;
            entries.push({ name: p.name || it.title || '未命名', it, ik });
          }
        }
        const known = ks.work + ks.neutral + ks.fun;
        const eff = Number(b.eff) || 0;
        const scale = known > 0 ? Math.max(1, eff / known) : 0;
        if(scale <= 0){
          // 无法折算：与写标签的兜底规则一致，整块计为中性。
          if(kind === 'neutral'){
            add('按程序类别推算', eff,
              { app: b.mainApp || '—', title: b.mainTitle || '', sec: eff, src: '' });
          }
        } else {
          let got = 0;
          for(const { name, it, ik } of entries){
            const sec = (Number(ik[kind]) || 0) * scale;
            if(sec <= 0) continue;
            add(name, sec, { app: it.app || '—', title: it.title || '', src: '' });
            got += sec;
          }
          const want = (Number(b.kinds && b.kinds[kind]) || 0) * scale;
          if(want - got > 1){
            add('按程序类别推算', want - got,
              { app: b.mainApp || '—', title: b.mainTitle || '', sec: want - got, src: '' });
          }
        }
      }
      continue;
    }
    // 旧标签没有 funShare：卡片将工作与中性以外的部分计为分心。
    const old = l.funShare == null;
    // 使用情节而非截断过的 parts（不丢秒、不重新聚类）。
    // 每类秒数以块级占比 eff × share 为准（实时推算同口径）；
    // 情节合计与其不等时按比例缩放，不保留「未归类时段」。
    const eff = Number(b.eff) || 0;
    const want = eff * (Number(l[kind + 'Share']) || 0);
    const picked = [];
    let sum = 0;
    for(const e of (Array.isArray(l.episodes) ? l.episodes : [])){
      const sec = Number(epField(e,'sec')) || 0;
      if(sec <= 0) continue;
      const raw = epField(e,'kind') || 'unknown';
      const k = (old && raw !== 'work' && raw !== 'neutral') ? 'fun' : raw;
      if(k !== kind) continue;
      picked.push({ name: epField(e,'name') || titleShort(e.title) || '未命名', sec,
        item: { app: e.app || '—', title: e.title || '', sec, src: epSrcText(e) } });
      sum += sec;
    }
    if(sum > 0){
      const scale = want / sum;
      for(const r of picked) add(r.name, r.sec * scale, { ...r.item, sec: r.sec * scale });
    } else {
      // 情节秒数合计为 0：退回实时推算的成分分配，与未判块同一口径。
      const ks = { work: 0, neutral: 0, fun: 0 };
      const entries = [];
      for(const p of (Array.isArray(b.parts) ? b.parts : [])){
        for(const it of (p.items || [])){
          const ik = (it.kinds && typeof it.kinds === 'object') ? it.kinds : {};
          for(const k of ['work', 'neutral', 'fun']) ks[k] += Number(ik[k]) || 0;
          entries.push({ name: p.name || it.title || '未命名', it, ik });
        }
      }
      const known = ks.work + ks.neutral + ks.fun;
      const scale2 = known > 0 ? eff / known : 0;
      if(scale2 > 0){
        for(const { name, it, ik } of entries){
          const sec = (Number(ik[kind]) || 0) * scale2;
          if(sec > 0) add(name, sec, { app: it.app || '—', title: it.title || '', src: '' });
        }
      } else if(kind === 'neutral' && eff > 0){
        // 无成分：按块的 parts 明细（程序 + 标题）摊到该类整块时长；
        // 无法分摊时记录一条块级推算。
        const parts = Array.isArray(b.parts) ? b.parts : [];
        const totalSec = parts.reduce((a, p) => a + (Number(p.sec) || 0), 0);
        if(totalSec > 0){
          const kk = eff / totalSec;
          for(const p of parts){
            for(const it of (p.items || [])){
              const sec = (Number(it.sec) || 0) * kk;
              if(sec > 0) add(p.name || it.title || '未命名', sec,
                { app: it.app || '—', title: it.title || '', src: '' });
            }
          }
        } else {
          add('按程序类别推算', eff,
            { app: b.mainApp || '—', title: b.mainTitle || '', sec: eff, src: '' });
        }
      }
    }
  }
  if(kind === 'work' && selfSec > 0){
    add('Foxus（本软件）', selfSec,
      { app: 'Foxus（本软件）', title: '本软件自己占用的时间', sec: selfSec, src: '' });
  }
  return [...rows.values()];
}

/** 类别明细圆环：按程序划分，最多 6 项，其余合并为「其他」。 */
function catRingHtml(rows, total){
  const byApp = new Map();
  for(const r of rows) for(const it of r.items.values()){
    const sec = Number(it.sec) || 0;
    if(sec > 0) byApp.set(it.app, (byApp.get(it.app) || 0) + sec);
  }
  let host = [...byApp.entries()].sort((a, b) => b[1] - a[1]);
  if(host.length > 6){
    const rest = host.slice(6).reduce((a, x) => a + x[1], 0);
    host = host.slice(0, 6);
    if(rest > 0) host.push(['其他', rest]);
  }
  const R = 64, CX = 88, CY = 88, C = 2 * Math.PI * R;
  const lens = ringArcLens(host.map(x => x[1]), total);
  let acc = 0, arcs = '';
  host.forEach(([app, sec], i) => {
    const len = lens[i];
    arcs += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="' + colorOf(app) + '"'
      + ' stroke-width="22" stroke-dasharray="' + Math.max(0, len - 4).toFixed(1) + ' ' + C.toFixed(1) + '"'
      + ' stroke-dashoffset="' + (-acc).toFixed(1) + '" transform="rotate(-90 ' + CX + ' ' + CY + ')"/>';
    acc += len;
  });
  return '<div class="bdringcol"><div class="bdring">'
    + '<svg width="176" height="176" viewBox="0 0 176 176" aria-label="按程序分的时间占比">'
    + '<circle cx="' + CX + '" cy="' + CY + '" r="' + R
    + '" fill="none" stroke="var(--line)" stroke-width="22"/>'
    + arcs + '</svg>'
    + '<span class="bdringctr">' + esc(hmDur(total)) + '</span></div>'
    + '<div class="bdappleg">'
    + host.map(([app, sec]) => '<span><i style="background:' + colorOf(app) + '"></i><b>'
        + esc(app) + '</b><em>' + esc(hmDur(sec)) + '</em></span>').join('')
    + '</div></div>';
}

/** 类别明细框内容（填入 #blkbox）。 */
function catDetailHtml(kind, res){
  const seg = sumCtx.segs.find(d => d.k === kind) || null;
  const label = (seg && seg.name) || kindName(kind);
  const rows = catRowsFor(kind, res.blocks || [], Number(res.selfSec) || 0);
  let total = rows.reduce((a, r) => a + r.sec, 0);
  const cardSec = seg ? seg.sec : null;
  // 与卡片对齐：
  //   · 情节合计多于卡片 → 按比例缩放（标签情节可能略超 eff）；
  //   · 情节合计少于卡片 → 差额来自块内未被情节覆盖的秒数，补一行
  //     「未归类时段（按比例暂估）」，保证当日合计等于卡片数值。
  if(cardSec != null && total > 0 && total - cardSec > 1){
    const k = cardSec / total;
    for(const r of rows){
      r.sec *= k;
      for(const it of r.items.values()) it.sec *= k;
    }
    total = cardSec;
  }
  let est = (cardSec != null && cardSec - total > 1) ? cardSec - total : 0;
  // 差额不单列「未归类时段（按比例暂估）」，按已有成分的比例摊回；
  // 仅在无比例可依（total = 0）时保留暂估。
  if(est > 0 && total > 0){
    const k = (total + est) / total;
    for(const r of rows){
      r.sec *= k;
      for(const it of r.items.values()) it.sec *= k;
    }
    total += est;
    est = 0;
  }
  rows.sort((a, b) => b.sec - a.sec);
  let h = '<div class="bdhead"><h4>类别 ' + esc(label) + '</h4>'
        + '<span class="bdname">当日合计 ' + esc(hmDur(total + est)) + '</span></div>';
  if(!rows.length && !est){
    return h + '<div class="bdwait">今日暂无记录</div>';
  }
  const MAX = 40;
  const color = SUM_COLOR[kind] || KIND_COLOR[kind] || 'var(--dim2)';
  let parts = '';
  rows.slice(0, MAX).forEach((r, i) => {
    const items = [...r.items.values()].sort((a, b) => b.sec - a.sec);
    parts += '<div class="bdpart" data-bdpart="' + i + '">'
      + '<span class="dot" style="background:' + color + '"></span>'
      + '<b class="pct">' + pctText(r.sec / Math.max(1, total + est)) + '</b>'
      + '<span class="nm">' + esc(r.name) + '</span>'
      + '<span class="kd">' + esc(hmDur(r.sec)) + '</span>'
      + '<span class="cv">' + (items.length ? '▸' : '') + '</span></div>'
      + '<div class="bdkids" data-bdkids="' + i + '" style="display:none">'
      + (items.length ? items.map(it => kidRow(it, it.src, new Map([[kind, it.sec]]))).join('')
                      : '<div class="bdnote">本成分没有程序归属。</div>')
      + '</div>';
  });
  if(rows.length > MAX){
    parts += '<div class="bdnote" style="margin-left:0">另有 ' + (rows.length - MAX)
      + ' 项较小成分未单列（已计入上面的总数）。</div>';
  }
  if(est){
    // 差额单独成行，不并入已判内容：该段无块内明细，程序分布未知（圆环不绘制）。
    parts += '<div class="bdpart" data-bdpart="est">'
      + '<span class="dot" style="background:var(--line)"></span>'
      + '<b class="pct">' + pctText(est / Math.max(1, total + est)) + '</b>'
      + '<span class="nm">未归类时段（按比例暂估）</span>'
      + '<span class="kd">' + esc(hmDur(est)) + '</span>'
      + '<span class="cv"></span></div>';
  }
  return h + '<div class="bdtop">' + catRingHtml(rows, total + est)
    + '<div class="bdparts withring">' + parts + '</div></div>';
}

/** 打开某一类明细，位置贴合被点击的图例；再次点击同一类时收起。 */
function openCatDetail(kind, el, res){
  const box = $('blkbox');
  if(!box) return;
  const key = 'cat:' + kind;
  if(box.dataset.i === key && box.style.display === 'block'){ closeBlockDetail(); return; }
  box.innerHTML = catDetailHtml(kind, res);
  box.dataset.i = key;
  box.dataset.evKey = '';
  box.style.display = 'block';
  placeBlockDetail(box, el, true);
}

/* ── 判定来源与程序明细 ──────────────────────────────────────── */

/**
 * 情节的结论来源文字。
 * by 表示结论的产生方式，epSide 表示由哪一侧判定（写入标签，原字段 evKind）：
 * 'win' 为桌面端，'page' 为网页扩展。旧标签缺少这两项时只显示「继承判定」，
 * 不推测判定侧。
 */
function epSrcText(e){
  if(!e) return '';
  // 情节的 by 字段已改名为 epBy（旧标签仍为 by）。
  // fallback 表示「没有证据、兜底为中性」，不属于命名层取值，不使用「规则名」。
  const by = epField(e, 'by');
  if(by === 'inherit'){
    // 现行标签与快照仅包含 epSide。
    const side = e.epSide;
    if(side === 'page') return '继承网页判定';
    if(side === 'win') return '继承桌面判定';
    return '继承判定';
  }
  if(by === 'backfill') return '回填判定';
  // 可见会话 ±2 分钟补漏；浏览器自带页按身份规则判定。
  if(by === 'visible') return '可见片段判定';
  if(by === 'identity') return '身份规则';
  if(by === 'cat') return '按程序类别兜底';
  if(by === 'model') return 'Day 判定';
  if(by === 'fallback') return '无证据兜底';
  if(by === 'unknown') return '旧标签（来源未记）';
  return '';
}

/**
 * 圆点颜色（多色分段）。
 *   · 小方点仅按四类内容类别划分颜色：分心（红）、正事（绿）、
 *     沟通 / 等待（灰）、未分类（灰）；按该优先级从左到右分段；
 *   · 「待判定 / 采集中」是处理状态而非内容类别，不参与小方点
 *     （图例中仍单列，见程序详情圆环）；
 *   · 每段等宽，不按占比，保证短暂分心仍可见。
 */
const DOT_ORDER = ['fun', 'work', 'neutral', 'unknown'];
function dotStyle(kinds){
  const seq = [];
  for(const k of DOT_ORDER){
    const v = kinds ? (Number(kinds.get ? kinds.get(k) : kinds[k]) || 0) : 0;
    if(v > 0) seq.push(kindColor(k));
  }
  // 仅有待判定 / 采集中（无内容类别）时使用「未分类」灰色。
  if(!seq.length) seq.push(kindColor('unknown'));
  if(seq.length === 1) return 'background:' + seq[0];
  const n = seq.length;
  const stops = seq.map((c, i) =>
    c + ' ' + (i / n * 100).toFixed(1) + '% ' + ((i + 1) / n * 100).toFixed(1) + '%').join(',');
  return 'background:linear-gradient(90deg,' + stops + ')';
}

/**
 * 某个程序当天的明细：细任务 → 窗口标题 → 结论来源。
 * 秒数一律取时间片（res.slices），与「时间去向」该行同一份数据，
 * 点开后的「当日合计」必须等于行上数值。标签中的情节仅用于为时间片
 * 命名、定类别、说明来源，并要求 app 与时间均匹配；不匹配时（标签早于记录）
 * 只显示标题、类别记为未判，不按时间套用其他程序的剧情。
 */
function appRowsFor(app, res){
  const rows = new Map();
  const kinds = new Map();
  const add = (name, sec, kind, item) => {
    const s = Number(sec) || 0;
    if(s <= 0) return;
    const kd = kind || 'unknown';
    const r = rows.get(name) || { name, sec: 0, kinds: new Map(), items: new Map() };
    r.sec += s;
    r.kinds.set(kd, (r.kinds.get(kd) || 0) + s);
    kinds.set(kd, (kinds.get(kd) || 0) + s);
    if(item){
      const k = (item.app || '') + '|' + (item.title || '');
      const x = r.items.get(k) || { app: item.app || '—', title: item.title || '(无标题)',
                                    sec: 0, kinds: new Map(), src: item.src || '' };
      x.sec += s;
      // 窗口行自己的类别（以前整行借父任务的 r.kinds，窗口点会和自己的类别对不上）
      x.kinds.set(kd, (x.kinds.get(kd) || 0) + s);
      r.items.set(k, x);
    }
    rows.set(name, r);
  };
  // Foxus 自身时间不在时间片中（记录于 selfSec），单独补一行。
  if(app === 'Foxus（本软件）'){
    add('本软件自己占用的时间', Number(res.selfSec) || 0, 'work',
      { app, title: '本软件自己占用的时间', src: '' });
    const list0 = [...rows.values()];
    return { rows: list0, kinds, total: list0.reduce((a, r) => a + r.sec, 0) };
  }
  const blocks = (res.blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
  // 仅使用块内时间片（与时间去向、summary 同一口径，见 slicesInBlocks）。
  for(const s of slicesInBlocks(blocks, res.slices)){
    if((s.app || '') !== app) continue;
    const sec = Number(s.sec) || 0;
    if(sec <= 0) continue;
    const b = blockAt(blocks, s.ts);
    if(!b) continue;
    const l = aiLabels.get(String(b.startTs));
    // 按时间查找覆盖该时刻的情节（不要求同一程序）：数十秒的切走会被折叠进
    // 相邻情节，其秒数计入宿主，类别也沿用宿主。
    // 未判块：使用服务端下发的实时情节，与「实时推算」同一类别口径；
    // 无实时情节时退回「待判定 / 采集中」。
    const e = l ? episodeAt(l, s.ts) : liveEpisodeAt(s);
    const sameApp = e && (e.app || '') === app;
    const old = l && l.funShare == null;
    // 采集中 / 待判定块无标签即无类别，单列这两种状态，
    // 不计入「未分类」，与 summary 口径一致。
    let kind;
    if(!l) kind = e ? (e.kind || 'unknown') : (b.open ? 'growing' : 'pending');
    else {
      const rawKind = e ? (epField(e,'kind') || 'unknown') : 'unknown';
      kind = (old && rawKind !== 'work' && rawKind !== 'neutral') ? 'fun' : rawKind;
    }
    // 名称：同一程序使用情节名；被折叠进来的短暂切走使用其自身窗口标题，
    // 避免在本程序面板中显示其他程序的任务名。
    const name = sameApp
      ? (e.name || titleShort(e.title) || '未命名')
      : (titleShort(s.title) || (e ? '未命名' : '未识别的时段'));
    add(name, sec, kind, { app, title: s.title || '', sec, src: l ? epSrcText(e) : '' });
  }
  const list = [...rows.values()].sort((a, b) => b.sec - a.sec);
  return { rows: list, kinds, total: list.reduce((a, r) => a + r.sec, 0) };
}

/** 时间片所属的块（块区间为半开区间）。 */
function blockAt(list, ts){
  let lo = 0, hi = list.length - 1;
  while(lo <= hi){
    const i = (lo + hi) >> 1, b = list[i];
    if(ts < b.startTs) hi = i - 1;
    else if(ts >= b.endTs) lo = i + 1;
    else return b;
  }
  return null;
}

/**
 * 落在判定块内的时间片（时间去向、程序详情、summary 使用同一口径）。
 * 块外时间片不属于任何块，没有类别可归，三处均不统计。
 */
function slicesInBlocks(blocks, slices){
  const list = (blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
  if(!list.length) return [];
  const out = [];
  for(const s of (slices || [])){
    if(blockAt(list, Number(s.ts) || 0)) out.push(s);
  }
  return out;
}

/** 标签中覆盖该时刻的情节（取最晚开始者）；无则返回 null。 */
function episodeAt(l, ts){
  if(!l || !Array.isArray(l.episodes)) return null;
  let best = null;
  for(const e of l.episodes){
    const s = Number(e.startTs) || 0, z = Number(e.endTs) || 0;
    if(ts >= s && ts < z && (!best || s > (Number(best.startTs) || 0))) best = e;
  }
  return best;
}

/** 未判块的实时情节（服务端 liveEpisodes）：同程序优先，否则取最晚开始者。 */
function liveEpisodeAt(s){
  const ts = Number(s.ts) || 0;
  let best = null;
  for(const e of aiLiveEps){
    if(!(ts >= (Number(e.s) || 0) && ts < (Number(e.e) || 0))) continue;
    if((e.app || '') === (s.app || '')) return e;
    if(!best || (Number(e.s) || 0) > (Number(best.s) || 0)) best = e;
  }
  return best;
}

/** 窗口标题裁成行名：去除前缀装饰，取「 - 」之前的主标题。 */
function titleShort(t){
  const s = String(t || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  const base = s.split(/\s+-\s+/)[0].trim() || s;
  return base.slice(0, 24);
}

/** 按类别绘制圆环（程序明细用）并附图例。 */
/**
 * 圆环各段弧长（任何非 0 成分都必须可见）。
 *   · 每段至少 MIN_LEN 像素，剩余弧长按真实占比分配给大段；
 *   · 全部为小段时均分，保证每段均可绘制。
 * @param secs 各段秒数（与返回的 lens 同下标）
 */
function ringArcLens(secs, total){
  const C = 2 * Math.PI * 64;
  const raw = secs.map(v => (Number(v) || 0) / Math.max(1, total) * C);
  const MIN_LEN = 12;
  const small = [], large = [];
  raw.forEach((r, i) => (r < MIN_LEN ? small : large).push(i));
  const lens = raw.slice();
  const rem = C - small.length * MIN_LEN;
  if(large.length && rem > 0){
    const rawSum = large.reduce((a, i) => a + raw[i], 0) || 1;
    small.forEach(i => { lens[i] = MIN_LEN; });
    large.forEach(i => { lens[i] = rem * raw[i] / rawSum; });
  } else if(!large.length && raw.length){
    raw.forEach((r, i) => { lens[i] = C / raw.length; });
  }
  return lens;
}

function kindRingHtml(kinds, total){
  // 待判定 / 采集中：未定稿块的时间单列，不并入「未分类」。
  const ORDER = ['work', 'neutral', 'fun', 'unknown', 'pending', 'growing'];
  const color = k => k === 'unknown' ? SUM_COLOR.unknown
    : (SUM_COLOR[k] || KIND_COLOR[k] || 'var(--dim2)');
  const label = k => k === 'work' ? '工作' : (kindName(k) || k);
  const R = 64, CX = 88, CY = 88, C = 2 * Math.PI * R;
  const shown = ORDER.filter(k => (Number(kinds.get(k)) || 0) > 0);
  const lens = ringArcLens(shown.map(k => Number(kinds.get(k)) || 0), total);
  let acc = 0, arcs = '';
  shown.forEach((k, i) => {
    const len = lens[i];
    arcs += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="none" stroke="' + color(k) + '"'
      + ' stroke-width="22" stroke-dasharray="' + Math.max(0, len - 4).toFixed(1) + ' ' + C.toFixed(1) + '"'
      + ' stroke-dashoffset="' + (-acc).toFixed(1) + '" transform="rotate(-90 ' + CX + ' ' + CY + ')"/>';
    acc += len;
  });
  return '<div class="bdringcol"><div class="bdring">'
    + '<svg width="176" height="176" viewBox="0 0 176 176" aria-label="按类别分的时间占比">'
    + '<circle cx="' + CX + '" cy="' + CY + '" r="' + R
    + '" fill="none" stroke="var(--line)" stroke-width="22"/>'
    + arcs + '</svg>'
    + '<span class="bdringctr">' + esc(hmDur(total)) + '</span></div>'
    + '<div class="bdappleg">'
    + shown.map(k =>
        '<span><i style="background:' + color(k) + '"></i><b>' + esc(label(k)) + '</b><em>'
        + pctText((Number(kinds.get(k)) || 0) / Math.max(1, total)) + '</em></span>').join('')
    + '</div></div>';
}

/** 程序明细框内容（填入 #blkbox）。 */
function appDetailHtml(app, res){
  const { rows, kinds, total } = appRowsFor(app, res);
  let h = '<div class="bdhead"><h4>程序 ' + esc(app) + '</h4></div>';
  if(!rows.length) return h + '<div class="bdwait">这一天没有这个程序的记录。</div>';
  const MAX = 40;
  let parts = '';
  rows.slice(0, MAX).forEach((r, i) => {
    const items = [...r.items.values()].sort((a, b) => b.sec - a.sec);
    parts += '<div class="bdpart" data-bdpart="' + i + '">'
      + '<span class="dot" style="' + dotStyle(r.kinds) + '"></span>'
      + '<b class="pct">' + pctText(r.sec / Math.max(1, total)) + '</b>'
      + '<span class="nm">' + esc(r.name) + '</span>'
      + '<span class="kd">' + esc(hmDur(r.sec)) + '</span>'
      + '<span class="cv">' + (items.length ? '▸' : '') + '</span></div>'
      + '<div class="bdkids" data-bdkids="' + i + '" style="display:none">'
      + (items.length ? items.map(it => kidRow(it, it.src, it.kinds || r.kinds)).join('')
                      : '<div class="bdnote">没有更细的记录。</div>')
      + '</div>';
  });
  if(rows.length > MAX){
    parts += '<div class="bdnote" style="margin-left:0">另有 ' + (rows.length - MAX)
      + ' 项较小任务未单列（已计入上面的总数）。</div>';
  }
  return h + '<div class="bdtop">' + kindRingHtml(kinds, total)
    + '<div class="bdparts withring">' + parts + '</div></div>';
}

/** 打开某个程序的明细，位置贴合被点击的行；再次点击同一程序时收起。 */
function openAppDetail(app, el, res){
  const box = $('blkbox');
  if(!box) return;
  const key = 'app:' + app;
  if(box.dataset.i === key && box.style.display === 'block'){ closeBlockDetail(); return; }
  box.innerHTML = appDetailHtml(app, res);
  box.dataset.i = key;
  box.dataset.evKey = '';
  box.style.display = 'block';
  placeBlockDetail(box, el, true);
}

/**
 * 未归入任何成分的程序。
 * 两种情形分别说明：
 *   · 旧标签（提示词调整前判定）没有归属数据，整块均为「无此数据」，
 *     而非「模型未归好」；此时给出原有程序总表。
 *   · 新标签中未被任何成分引用的条目（模型仅接收时长最长的 8 项）：
 *     属于「未归属到具体程序」，需给出时长并说明原因。
 */
function unattributedHtml(b, lab){
  const used = new Set();
  for(const p of lab.parts)
    for(const it of (p.items || [])) used.add(it.app + '\u0000' + it.title);
  const rest = [...b.items.values()]
    .filter(it => !used.has(it.app + '\u0000' + it.title))
    .sort((x, y) => y.sec - x.sec);
  if(!rest.length) return '';

  const anyItems = lab.parts.some(p => (p.items || []).length);
  // 明细默认收起：上方说明已解释未归属原因，
  // 下方程序名属于追查细节，不需要每次打开详情都占用屏幕。
  const more = n => rest.length > n
    ? '<div class="bdnote">另有 ' + (rest.length - n) + ' 项未列出。</div>' : '';
  if(!anyItems){
    return '<div class="bdsec">各程序占了多久</div>'
      + '<div class="bdnote" style="margin-left:0">该成分无程序归属（提示词调整前判定），'
      + '以下为原有程序总表。</div>'
      + '<details class="bdmore"><summary>展开程序明细（' + rest.length + ' 项）</summary>'
      + rest.slice(0, 10).map(it => kidRow(it)).join('') + more(10) + '</details>';
  }
  const sec = rest.reduce((s, x) => s + x.sec, 0);
  // 「未进成分」的原因随阶段变化：模型接收全部情节，成分列表仅合并前 8 条。
  // 不得写成「模型仅接收最长的 8 项」，该说法不再成立。
  const isEp = Array.isArray(lab.episodes) && lab.episodes.length;
  const why = isEp
    ? '未单列进上面的成分（成分列表只列占比较大的几条，秒数仍计入占比）。'
    : '未归属到具体程序。判定模型仅接收本时段时长最长的 8 项，较短记录未纳入分析。';
  return '<div class="bdnote" style="margin-left:0">本时段有 <b>' + esc(hmDur(sec))
    + '</b> ' + why + '</div>'
    + '<details class="bdmore"><summary>'
    + (isEp ? '查看未单列进成分的 ' : '查看未归属的 ') + rest.length + ' 项程序（共 '
    + esc(hmDur(sec)) + '）</summary>'
    + rest.slice(0, 8).map(it => kidRow(it)).join('') + more(8) + '</details>';
}

/** 未判定的块：程序总表（无成分可挂）。 */
function appsHtml(b){
  const items = [...b.items.values()].sort((x, y) => y.sec - x.sec).slice(0, 10);
  if(!items.length) return '';
  // 不能直接使用 map(kidRow)：map 会将下标作为第二个参数传入 src，
  // 每行右侧因此多出一列数字。
  return '<div class="bdsec">各程序占了多久</div>' + items.map(it => kidRow(it)).join('');
}

// ── 「合计」卡色条：悬停说明、点击切换大数字，并跳转时间线 ──────────
// 色条宽度表示占比，不映射时刻（与时间线横轴不是同一坐标系），
// 因此「跳到某一段」为近似：跳到该类别占时最长的块。
// 色条仅包含工作 / 分心（+ 未判），不包含「休息」；
// 原按 holes（人不在 / 断档区间）精确跳转的分支一并删除。
function jumpToKind(kind, res, merged, col){
  let ts = null;
  if(kind === 'work' || kind === 'neutral' || kind === 'fun'){
    let best = null, bestSec = 0;
    for(const b of merged){
      const lab = b.mixLabel || aiLabels.get(String(b.startTs));
      if(!lab || lab.workShare == null) continue;
      const w = labWorkShare(lab);              // 正事 + 中性
      // 三个类别分别按各自占比计算，点击某个色段时跳转到该类占时最长的块。
      // 新标签包含 funShare（分心不再等于剩余全部），存在时优先使用。
      const funShare = lab.funShare != null ? (Number(lab.funShare) || 0) : (1 - w);
      const sec = kind === 'work'    ? b.eff * (Number(lab.workShare) || 0)
                : kind === 'neutral' ? b.eff * (Number(lab.neutralShare) || 0)
                :                      b.eff * funShare;
      if(sec > bestSec){ bestSec = sec; best = b; }
    }
    if(best) ts = best.startTs;
  }
  if(ts == null) return;

  const marks = [...col.querySelectorAll('.block')];
  let hit = null;
  for(const m of marks){
    const b = merged[+m.dataset.i];
    if(!b) continue;
    if(ts >= b.startTs && ts < b.endTs){ hit = m; break; }
    if(!hit && b.startTs > ts) hit = m;      // 落在空档中：退到其后一块
  }
  if(!hit) return;
  marks.forEach(x => x.classList.remove('on'));
  hit.classList.add('on');                   // 标记目标块，避免滚动后无法辨认位置
  scrollTo({ top: hit.offsetTop + col.offsetTop - 160, behavior:'smooth' });
}

function mountSummary(side, res, merged, col){
  if(!sumCtx) return;

  // 大数字按当前选中重画（不整页重绘，避免视口被拉回）。
  // sumCtx 每次 buildSide 都会替换，点击时现取，不闭包捕获旧值。
  const paint = k => {
    const ctx = sumCtx;
    const byKind = new Map(ctx.segs.map(d => [d.k, d]));
    const d = k ? byKind.get(k) : null;
    const sec   = d ? d.sec : ctx.baseSec;
    const label = d ? (k === 'work' ? '专注工作' : d.name) : ctx.baseLabel;
    const col   = (d && d.color) || ctx.baseColor;
    const big = $('sumbig'), pill = $('sumpill');
    if(big) big.textContent = hmDur(sec);
    if(pill){ pill.textContent = label; pill.style.color = col; }
    side.querySelectorAll('.sumseg, .sumitem')
        .forEach(el => el.classList.toggle('on', !!k && el.dataset.k === k));
  };

  // 悬停说明按参考稿：色条每段使用原生 title，图例不设置提示。

  // 点击：切换大数字并跳转时间线，同时展开该类明细。
  side.querySelectorAll('.sumseg, .sumitem').forEach(el => {
    if (el.dataset.wired) return;      // 节点会被复用：已挂载的节点不再挂载
    el.dataset.wired = '1';
    const k = el.dataset.k;
    // 「已判定 / 待判定 / 采集中」是处理状态而非内容类别，无类别明细；
    // 仅切换大数字，不跳转时间线、不展开明细。
    const soft = (k === 'pending' || k === 'growing' || k === 'judged');
    el.addEventListener('click', () => {
      const next = (state.focusKind === k) ? null : k;   // 点击同一段时取消选中
      state.focusKind = next;
      paint(next);
      if(soft) return;
      // 点击时现取数据（复用节点时闭包中的 res/merged/col 会过期）
      if(next) jumpToKind(next, DAY_CTX.res, DAY_CTX.merged, DAY_CTX.col);
      openCatDetail(k, el, DAY_CTX.res);
    });
  });

  // 「时间去向」程序行：点击打开该程序当天明细。
  // 再次点击同一行时收起（由 openAppDetail 判断）。
  side.querySelectorAll('[data-app]').forEach(el => {
    if (el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('click', () => openAppDetail(el.dataset.app, el, DAY_CTX.res));
  });
}

// ── 日期按钮与日历弹层 ──────────────────────────────────────
// 仅 DAYS 中的日期可点击（有记录 / 已归档 / 今天）；无记录的日期置灰且不可点。
const CAL = { open: false, y: 0, m: 0 };
function updateDateBtn(){
  const el = $('dateText');
  if(el) el.textContent = (state.day || '—').replace(/-/g, '/');
}
function calBounds(){
  const keys = DAYS.slice().sort();
  const min = keys[0] || state.day || dayKey(Date.now());
  const max = keys[keys.length - 1] || state.day || dayKey(Date.now());
  return { min: new Date(min + 'T00:00:00'), max: new Date(max + 'T00:00:00') };
}
// 月份以 1 起存储（CAL.m = 1~12）；仅在 new Date(y, m-1, d) 处转换为 0 起。
const calMonthIndex = (y, m) => y * 12 + (m - 1);

/**
 * 单日日历的唯一绘制实现，位于 shared/js/ui-kit.js 的 UIK.calPopHtml。
 * 此处仅保留引用，调用方式不变。
 */
const calPopHtml = UIK.calPopHtml;

function renderCalendar(dir = 0){
  const pop = $('calPop');
  if(!pop || pop.hidden) return;
  const { min, max } = calBounds();
  const ymOf = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1);
  const minI = calMonthIndex(min.getFullYear(), min.getMonth() + 1);
  const maxI = calMonthIndex(max.getFullYear(), max.getMonth() + 1);
  let i = Math.max(minI, Math.min(maxI, calMonthIndex(CAL.y, CAL.m)));
  CAL.y = Math.floor(i / 12);
  CAL.m = (i % 12) + 1;
  pop.innerHTML = calPopHtml({
    y: CAL.y, m: CAL.m, selected: state.day || '',
    allow: new Set(DAYS), minMonth: ymOf(min), maxMonth: ymOf(max),
    hint: '当前：' + (state.day || dayKey(Date.now())) ,
    dayAttr: 'day', actAttr: 'cal',
  });
  if(dir){
    const grid = pop.querySelector('.calgrid');
    if(grid){
      grid.classList.add('slide');
      requestAnimationFrame(() => requestAnimationFrame(() => grid.classList.remove('slide')));
    }
  }
}
function openCalendar(){
  const pop = $('calPop');
  if(!pop) return;
  const day = state.day || dayKey(Date.now());
  const d = new Date(day + 'T00:00:00');
  CAL.y = d.getFullYear(); CAL.m = d.getMonth() + 1;
  pop.hidden = false;
  CAL.open = true;
  renderCalendar(0);
}
function closeCalendar(){
  const pop = $('calPop');
  if(pop) pop.hidden = true;
  CAL.open = false;
}
function shiftCalendarMonth(delta){
  const d = new Date(CAL.y, CAL.m - 1 + delta, 1);
  CAL.y = d.getFullYear(); CAL.m = d.getMonth() + 1;
  renderCalendar(delta);
}

// 顶栏为 fixed，页面内容需向下留出其高度。
function fitHeader(){
  const h = document.querySelector('header');
  const m = document.querySelector('main');
  if(h && m) m.style.paddingTop = ((h.offsetHeight || 0) + 18) + 'px';
  // 统计区 sticky 顶边需要顶栏高度，否则会被顶栏遮挡。
  document.documentElement.style.setProperty('--headH', (h ? h.offsetHeight || 0 : 0) + 'px');
}
// 顶栏高度随换行变化，纵向密度按可用高度计算；
// 窗口尺寸变化时两者均需重新计算，否则「适应屏幕」不准确。
let rszT;
addEventListener('resize', () => {
  fitHeader();
  placeDaySide();               // 右栏是 fixed，窗口一变重算横向位置
  clearTimeout(rszT);
  rszT = setTimeout(() => { if(state.tab === 'day') rerender(); }, 200);
});

// ═══════════════════════════════════════════════════════════════════════
//  和本地服务说话
// ═══════════════════════════════════════════════════════════════════════
async function getJson(url, opts){
  const r = await fetch(url, opts);
  const j = await r.json().catch(() => ({}));
  // 接口以 {error} 表达失败（部分响应状态为 200），必须抛出：
  // 仅判断 !r.ok && !j.error 时，500 且带 error 的响应会被当作正常数据，
  // 页面表现为「未找到 / 空列表」而非「读取失败」。
  if(j && j.error) throw new Error(String(j.error));
  if(!r.ok) throw new Error('HTTP ' + r.status);
  return j;
}

async function loadRecords(dayWant){
  try{
    // 仅获取正在查看的那一天。此前不带 day、拉取全量：
    // 22 个文件 56 MB，服务端每次全量解析并序列化 58 MB，耗时 1.4~3.3 秒，
    // 而该页每 10 秒请求一次，服务端判定循环、抽样调度、AI 调用均被阻塞。
    // 改为按天获取后，耗时与数据量显著降低。
    // 日期列表（DAYS）与每日条数（COUNTS）由服务端按文件名给出。
    const todayKey = dayKey(Date.now());
    // 目标日由调用方传入：跨午夜时 refresh() 已将目标日计算为今天，
    // 但 state.day 需在取数完成后才修改（避免覆盖取数期间用户手动选择的日期）。
    // 按旧 state.day 取数会将今天绘制为空，下一轮（10 秒）才恢复。
    const want = (dayWant && /^\d{4}-\d{2}-\d{2}$/.test(dayWant)) ? dayWant
      : (state.day && /^\d{4}-\d{2}-\d{2}$/.test(state.day)) ? state.day : todayKey;
    const j = await getJson('/api/records?day=' + want);
    // 采集记录的时刻字段为 scrapeAt；页面内部仍使用 ts。
    ALL  = (j.records || []).map(x => ({ ts: x.scrapeAt, app:x.app, desc:x.desc,
                                         title:x.title, idle_s:x.idle_s, cover:x.cover }))
                            .sort((a,b)=>a.ts-b.ts);
    RECS = ALL;
    DAYS = j.days || [];
    COUNTS = j.counts || {};
    // 今天始终包含在日期列表中，即使当天没有任何记录。
    // 否则默认值会落到最后一个有记录的日期（昨天），每天首次打开都停在昨天。
    if(!DAYS.includes(todayKey)){ DAYS.push(todayKey); DAYS.sort(); }
    if(!state.day || !DAYS.includes(state.day)) state.day = DAYS[DAYS.length-1] || null;
    // 日历打开期间数据变化（新的一天）时重绘可选范围。
    if(CAL.open) renderCalendar(0);
    
    return true;
  }catch(e){
    RECS = []; ALL = []; DAYS = []; COUNTS = {};
    $('wrap').innerHTML = '<div class="empty">本地服务未连接</div>';
    
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  设置页
// ═══════════════════════════════════════════════════════════════════════
let SETTINGS = {}, USAGE = { days: [], total: {} };

/**
 * 确保 USAGE 中包含用量数据。
 * 原本仅在 loadSettings()（Day 设置页）中拉取一次，直接打开 Desktop 或 Browser 页时
 * USAGE 为空，用量表显示为「尚未调用」。
 * maxAgeMs：此前为「拉取一次后永不重拉」，页面停留越久用量数据越旧，
 * 运行日志表上方统计与实时状态因此不一致。
 * 该请求为本机请求（不足 20KB），允许最多旧 maxAgeMs。
 */
let _usageAt = 0;               // 最近一次实际拉取用量数据的时刻
async function ensureUsage(maxAgeMs = 15000) {
  if (USAGE && USAGE.days && USAGE.days.length
      && (Date.now() - _usageAt) < maxAgeMs) return USAGE;
  try { USAGE = await getJson('/api/usage'); _usageAt = Date.now(); }
  catch { /* 连接失败时保留上一次数据 */ }
  return USAGE;
}
let _settingsApplied = false;   // 仅在首次读取设置时对齐页面门槛一次

/** 本地日期串 YYYY-MM-DD。不使用 toISOString：该值为 UTC，晚间会相差一天。 */
function ymd(d){
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

/** 按跨度筛选要显示的日期。服务端返回全量，在前端筛选。 */
function pickDays(days, range, from, to){
  const now = new Date();
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const back = k => ymd(new Date(t.getFullYear(), t.getMonth(), t.getDate() - k));
  if(range === 'today')     return days.filter(d => d.day === ymd(t));
  if(range === 'yesterday') return days.filter(d => d.day === back(1));
  if(range === '7d')        return days.filter(d => d.day >= back(6));
  if(range === '30d')       return days.filter(d => d.day >= back(29));
  if(range === '90d')       return days.filter(d => d.day >= back(89));
  if(range === 'month'){
    const m = ymd(t).slice(0, 7);
    return days.filter(d => String(d.day).startsWith(m));
  }
  if(range === 'last'){
    const m = ymd(new Date(t.getFullYear(), t.getMonth() - 1, 1)).slice(0, 7);
    return days.filter(d => String(d.day).startsWith(m));
  }
  if(range === 'custom'){
    return days.filter(d => (!from || d.day >= from) && (!to || d.day <= to));
  }
  return days;
}

// ═══════════════════════════════════════════════════════════════════════
//  Desktop observer 的三块设置
//  这三块均属于桌面端自身：使用自身的模型、消耗自身的额度、管理自身的窗口。
//  三个 Observer 各自拥有独立的 AI 配置与限额，互不依赖。
// ═══════════════════════════════════════════════════════════════════════

// 区域 · 规则配置 › 黑白名单
// 三个输入框各自带一个「从已安装的程序里选…」按钮，按钮位于各自框下方，
// 填充目标为其上方输入框。

/* ── 「规则配置 › 黑白名单」三栏 ─────────────────────────────
 * 顺序即优先级，从左到右依次降低：白名单（放行）→ 黑名单（拦截）→ 浏览器名单。
 * 三栏对应 settings 中的三行文本（desktopAllow / desktopBlock / browserApps，一行一个进程名）；
 * 界面标签只是同一份数据的另一种呈现，不另存一份。
 * 改动先写入 listBuf，点击「保存设置」后才写入文件；点击「取消」退回上次保存值。
 * 判定不区分大小写、不区分是否带 .exe（parseNameList 统一转换）；
 * 界面按原样显示，不修改用户填写的内容。
 */
/* ── 黑白名单的数据与界面 ──────────────────────────────────
 * 版式：双栏卡片、胶囊标签、双列布局、进程选取弹窗。
 * 数据来自 settings 的三行文本（desktopAllow / desktopBlock / browserApps）
 * 与 browser-settings 中的 whitelist / blacklist，仅改变呈现方式。
 * 颜色取自 :root 变量，不写死色值。
 */
const LIST_COLS = [
  { id: 's_allow',    key: 'desktopAllow', name: '放行白名单' },
  { id: 's_block',    key: 'desktopBlock', name: '拦截黑名单' },
  { id: 's_browsers', key: 'browserApps' },
];
let listBuf = null;        // 三栏当前内容（修改仅影响界面，保存后才写入文件）
let listGate = null;
// 网页黑白名单：操作即时提交，不走底部「保存配置」。
// 该对象为服务端返回的镜像，渲染只读取它。
let WEB_LISTS = { white: [], black: [], whiteMeta: {}, blackMeta: {} };
let WEB_TICK = null;       // 倒计时刷新定时器（500ms）
let WEB_DONE = new Set();  // 已从黑名单彻底移除且提示过的域名
let WEB_REFRESH_AT = 0;    // 黑名单 24 小时到期后重新拉取的节流时间
// 桌面进程名单：与网页名单同一套 5 分钟 / 24 小时冷静期。
// 操作即时提交，不走底部「保存配置」（该按钮仅保存浏览器插件托管）。
let PROC_LISTS = { allow: [], block: [], allowMeta: {}, blockMeta: {} };
let PROC_DONE = new Set();
let PROC_REFRESH_AT = 0;
let cfgGate = null;
let LIST_BASE = '';

/** 单栏默认最多条数：超出时按版式将最后 2 条分流到右列。 */
const RL_MAX_SINGLE = 5;

/** 从设置对象读取三栏内容（一行一个，保留大小写）。 */
function listBufFromSettings(s){
  const out = {};
  for(const c of LIST_COLS){
    out[c.id] = String((s && s[c.key]) || '').split('\n').map(x => x.trim()).filter(Boolean);
  }
  return out;
}

/** 判断栏内是否包含该名称，使用与判定一致的口径：小写、去除 .exe。 */
function hasName(arr, name){
  const k = String(name || '').trim().toLowerCase().replace(/\.exe$/, '');
  return !!k && (arr || []).some(x => String(x).trim().toLowerCase().replace(/\.exe$/, '') === k);
}

/** 底部保存按钮的脏检查：进程名单即时提交，仅浏览器插件托管走批量保存。 */
function listView(){
  if(!listBuf) return '{}';
  return JSON.stringify({ br: listBuf.s_browsers || [] });
}
/** 底部保存按钮：仅浏览器插件托管参与。 */
function syncCfgGate(){
  if(!cfgGate) return;
  const dirty = listView() !== LIST_BASE;
  if(dirty) cfgGate.touch(); else cfgGate.idle();
  const c = $('cfgCancel');
  if(c) c.disabled = !dirty;
}

function markListsDirty(){
  if(listGate) listGate.touch();
  syncCfgGate();
}

/* ── HTML 片段 ───────────────────────────────────────────────────── */
function rlSectionHtml(n, title, sub, badge, body){
  return '<section class="rl-card">'
    + '<div class="rl-hd"><span class="rl-num">' + n + '</span>'
    +   '<div class="rl-ht"><h2>' + esc(title) + '</h2>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>'
    +   (badge ? '<span class="rl-badge">' + esc(badge) + '</span>' : '')
    + '</div><div class="rl-body">' + body + '</div></section>';
}

/** 一栏（进程或域名）：标题行、添加按钮、仅纵向滚动的双列容器。 */
function rlListCol(id, name, sub, tone){
  return '<div class="rl-col">'
    + '<div class="rl-colhd"><span class="rl-dot ' + tone + '"></span><b>' + esc(name) + '</b>'
    +   '<span class="rl-sub">' + esc(sub) + '</span>'
    +   '<span class="rl-count" id="cnt_' + id + '"></span></div>'
    + '<button type="button" class="rl-addbtn" id="add_' + id + '">+ 添加</button>'
    + '<div class="rl-scroll"><div class="rl-grid">'
    +   '<div class="rl-items" id="col_' + id + '_l"></div>'
    +   '<div class="rl-items" id="col_' + id + '_r"></div>'
    + '</div></div></div>';
}

/* ── 渲染 ───────────────────────────────────────────────────────── */
function renderAllListUi(){
  renderProcLists();
  renderBrowserCards();
}

function renderBrowserCards(){
  const arr = (listBuf && listBuf.s_browsers) || [];
  let n = 0;
  for(const b of document.querySelectorAll('[data-brsel]')){
    const on = hasName(arr, b.dataset.brsel);
    if(on) n++;
    b.classList.toggle('on', on);
    const badge = b.querySelector('.rl-brbadge');
    if(badge) badge.innerHTML = on ? '<span class="on">✓ 当前托管</span>'
                                   : '<span class="off">未托管</span>';
  }
  const c = $('brCount');
  if(c) c.textContent = String(n);
}

/* ── 系统已安装进程弹窗 ─────────────────────────────────────────── */
function procModalHtml(){
  return '<div class="rl-mask" id="procModal" hidden><div class="rl-dialog">'
    + '<div class="rl-dlghd"><h3>选择系统进程</h3>'
    +   '<button class="rl-x" type="button" data-procclose>✕</button></div>'
    + '<div class="rl-dlgq"><input id="procSearch" spellcheck="false"'
    +   ' placeholder="搜索英文进程名或中文名称..."></div>'
    + '<div class="rl-dlglist" id="procList"></div>'
    + '<div class="rl-dlgfoot"><button class="ghost" type="button" data-procclose>关闭</button></div>'
    + '</div></div>';
}

/** 弹窗仅在首次打开时挂载到 body；两个入口（黑白名单 / 内容取证）共用同一份。 */
function ensureProcModal(){
  if($('procModal')) return;
  document.body.insertAdjacentHTML('beforeend', procModalHtml());
  const q = $('procSearch');
  if(q) q.addEventListener('input', renderProcList);
  for(const b of document.querySelectorAll('[data-procclose]')) b.onclick = closeProcModal;
}

/**
 * 打开「系统已安装进程」弹窗。
 *
 * @param {{mode?:'lists'|'capture', selected?:Set<string>, onPick?:Function}} opts
 *   lists   = 黑白名单页：每行「+ 白名单 / + 黑名单」（默认）
 *   capture = 内容取证页：每行「+ 永不截图」，选中项由 selected 标出
 */
function openProcModal(opts){
  const o = (opts && !(opts instanceof Event)) ? opts : {};
  pickApps.mode = o.mode || 'lists';
  pickApps.selected = o.selected || new Set();
  pickApps.onPick = o.onPick || null;
  ensureProcModal();
  const m = $('procModal');
  if(!m) return;
  m.hidden = false;
  const q = $('procSearch');
  if(q) q.value = '';
  const paint = () => { renderProcList(); if(q) q.focus(); };
  if(pickApps.list) return paint();
  const box = $('procList');
  if(box) box.textContent = '搜索中…请耐心等待1~3秒';
  ensureAppList().then(() => paint())
    .catch(e => { if(box) box.innerHTML = '<span class="hint" style="color:var(--bad)">读取失败：' + esc(e.message) + '</span>'; });
}

function closeProcModal(){
  const m = $('procModal');
  if(m) m.hidden = true;
}

/** 进程名 / 中文名命中高亮：子串命中包裹 .hl；
 * 模糊命中（同 appMatches 容错规则）高亮整串或最相似片段。 */
function appHl(raw, q){
  const s = String(raw || '');
  if(!q) return esc(s);
  const low = s.toLowerCase();
  let out = '', i = 0, hit = false;
  while(i <= s.length){
    const k = low.indexOf(q, i);
    if(k < 0){ out += esc(s.slice(i)); break; }
    hit = true;
    out += esc(s.slice(i, k)) + '<span class="hl">' + esc(s.slice(k, k + q.length)) + '</span>';
    i = k + q.length;
  }
  if(hit) return out;
  if(!fuzzyOk(q) || !s || s.length > 60 || !isAscii(s)) return out;
  const tol = q.length >= 6 ? 2 : 1;
  if(Math.abs(s.length - q.length) <= tol && editDist(low, q) <= tol)
    return '<span class="hl">' + esc(s) + '</span>';
  if(s.length > q.length){
    let best = -1, bd = tol + 1;
    for(let j = 0; j + q.length <= s.length; j++){
      const d = editDist(low.slice(j, j + q.length), q);
      if(d < bd){ bd = d; best = j; }
    }
    if(best >= 0)
      return esc(s.slice(0, best)) + '<span class="hl">'
        + esc(s.slice(best, best + q.length)) + '</span>' + esc(s.slice(best + q.length));
  }
  return out;
}

function renderProcList(){
  const box = $('procList');
  if(!box) return;
  const q = String(($('procSearch') && $('procSearch').value) || '').trim().toLowerCase();
  const all = pickApps.list || [];
  const list = (q ? all.filter(a => appMatches(a, q)) : all.slice())
    .sort((a, b) => String(a.app || '').toLowerCase().localeCompare(String(b.app || '').toLowerCase()));
  box.innerHTML = '';
  if(!list.length){
    box.innerHTML = '<span class="hint" style="margin:8px">没找到 —— 直接在输入框里手打进程名也行</span>';
    return;
  }
  for(const a of list){
    const exec = String(a.app || '');
    const row = document.createElement('div');
    const mode = pickApps.mode || 'lists';
    const inW = hasName(PROC_LISTS.allow, exec);
    const inB = hasName(PROC_LISTS.block, exec);
    const inCap = mode === 'capture' && pickApps.selected && pickApps.selected.has(capNorm(exec));
    // 已在名单中的行使用底色标记：黑白名单页绿 / 红，内容取证页蓝。
    row.className = 'rl-approw' + (mode === 'capture'
      ? (inCap ? ' in-cap' : '')
      : (inW ? ' in-white' : inB ? ' in-black' : ''));
    const ava = document.createElement('span');
    ava.className = 'rl-appava';
    ava.textContent = (exec.charAt(0) || '?').toUpperCase();
    const main = document.createElement('span');
    main.className = 'rl-appmain';
    const b = document.createElement('b');
    b.innerHTML = appHl(exec, q);
    const sm = document.createElement('small');
    sm.innerHTML = appHl(String(a.name || ''), q);
    main.append(b, sm);
    const btns = document.createElement('span');
    btns.className = 'rl-appbtns';
    if(mode === 'capture'){
      const k = document.createElement('button');
      k.type = 'button'; k.className = 'rl-addc';
      k.textContent = inCap ? '已加入' : '+ 永不截图';
      k.disabled = !!inCap;
      k.onclick = () => {
        if(!pickApps.selected) pickApps.selected = new Set();
        pickApps.selected.add(capNorm(exec));
        if(pickApps.onPick) pickApps.onPick(capNorm(exec), String(a.name || ''));
        renderProcList();
      };
      btns.append(k);
    }else{
      const w = document.createElement('button');
      w.type = 'button'; w.className = 'rl-addw'; w.textContent = '+ 白名单';
      w.onclick = () => addProcFromModal(exec, 'allow');
      const k = document.createElement('button');
      k.type = 'button'; k.className = 'rl-addb'; k.textContent = '+ 黑名单';
      k.onclick = () => addProcFromModal(exec, 'block');
      btns.append(w, k);
    }
    row.append(ava, main, btns);
    box.appendChild(row);
  }
}

function addProcFromModal(name, which){
  // 走与输入框相同的准入流程：娱乐类软件驳回、5 分钟冷静期、
  // 黑白名单互斥均由服务端判断，此处仅发起请求。
  void addProc(name, which);
}

/* ── 域名名单（操作即时提交，5 分钟 / 24 小时冷静期）────────────
 * 数据与界面：
 *   · 服务端返回 whitelist / blacklist 与两张时间元数据表；
 *   · 白名单条目带 effectiveAt →「加入中」，黑名单条目带 removeAt →「删除中」；
 *   · 每次操作请求 /api/web-list，取回整份设置后重绘。
 * 父子域冲突判定在服务端（observers/browser/list-meta.js），
 * 此处仅将冲突类型转换为文案，不另实现后缀匹配。
 */
function applyWebSettings(settings){
  const s = settings || {};
  WEB_LISTS = {
    white: Array.isArray(s.whitelist) ? s.whitelist.slice() : [],
    black: Array.isArray(s.blacklist) ? s.blacklist.slice() : [],
    whiteMeta: (s.whitelistMeta && typeof s.whitelistMeta === 'object') ? { ...s.whitelistMeta } : {},
    blackMeta: (s.blacklistMeta && typeof s.blacklistMeta === 'object') ? { ...s.blacklistMeta } : {},
  };
}

function webMetaOf(entry, list){
  const meta = list === 'white' ? WEB_LISTS.whiteMeta : WEB_LISTS.blackMeta;
  return meta[entry] || meta[normSiteHost(entry)] || null;
}

function webPendingOf(entry, list){
  const m = webMetaOf(entry, list);
  const at = Number(m && (list === 'white' ? m.effectiveAt : m.removeAt)) || 0;
  return at > Date.now() ? at : 0;
}

function fmtLeft(ms){
  if(ms <= 0) return '00:00';
  const total = Math.ceil(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? p(h) + ':' + p(m) + ':' + p(s) : p(m) + ':' + p(s);
}

function webTagHtml(entry, list){
  const now = Date.now();
  const m = webMetaOf(entry, list);
  const at = Number(m && (list === 'white' ? m.effectiveAt : m.removeAt)) || 0;
  const pending = at > now;
  const av = (String(entry).replace(/^www\./, '').charAt(0) || 'W').toUpperCase();
  const status = pending
    ? '<div class="wl-status"><span class="wl-pulse ' + (list === 'white' ? 'add' : 'rem') + '"></span>'
      + '<span>' + (list === 'white' ? '加入中 · ' : '删除中 · ')
      + '<span class="wl-cd" data-list="' + list + '" data-host="' + esc(entry) + '" data-end="' + at + '">'
      + fmtLeft(at - now) + '</span></span></div>'
    : '';
  const action = pending
    ? '<button type="button" class="wl-mini" data-wl-act="' + (list === 'white' ? 'cancel' : 'restore') + '"'
      + ' data-wl-list="' + list + '" data-wl-host="' + esc(entry) + '"'
      + ' title="' + (list === 'white' ? '取消加入' : '恢复拦截') + '">'
      + (list === 'white' ? '撤销' : '恢复') + '</button>'
    : '<button type="button" class="wl-x" data-wl-act="remove" data-wl-list="' + list + '"'
      + ' data-wl-host="' + esc(entry) + '"'
      + ' title="' + (list === 'white' ? '移除白名单' : '申请移除黑名单（需等待24小时）') + '">×</button>';
  return '<div class="wl-tag' + (pending ? ' pending' : '') + '">'
    + '<div class="wl-tl"><span class="wl-ava">' + esc(av) + '</span>'
    + '<div class="wl-info"><span class="wl-domain" title="' + esc(entry) + '">' + esc(entry) + '</span>'
    + status + '</div></div>'
    + '<div class="wl-ta">' + action + '</div></div>';
}

function renderWebLists(){
  const w = $('wlWhite'), b = $('wlBlack');
  if(!w || !b) return;
  const cw = $('wlCountWhite'), cb = $('wlCountBlack');
  if(cw) cw.textContent = WEB_LISTS.white.length + ' 个域名';
  if(cb) cb.textContent = WEB_LISTS.black.length + ' 个域名';
  w.className = 'wl-box' + (WEB_LISTS.white.length ? '' : ' wl-empty');
  w.innerHTML = WEB_LISTS.white.length
    ? WEB_LISTS.white.map(e => webTagHtml(e, 'white')).join('')
    : '暂无白名单域名';
  b.className = 'wl-box' + (WEB_LISTS.black.length ? '' : ' wl-empty');
  b.innerHTML = WEB_LISTS.black.length
    ? WEB_LISTS.black.map(e => webTagHtml(e, 'black')).join('')
    : '暂无黑名单域名';
  if(document.querySelector('.wl-cd, .pl-cd')) startWebTicker(); else stopWebTicker();
}

function startWebTicker(){
  if(WEB_TICK) return;
  WEB_TICK = setInterval(tickWeb, 500);
}
function stopWebTicker(){
  if(WEB_TICK){ clearInterval(WEB_TICK); WEB_TICK = null; }
}
function tickWeb(){
  if(!$('wlWhite') && !$('col_allow_l')){ stopWebTicker(); return; }
  const now = Date.now();
  let any = false;
  document.querySelectorAll('.wl-cd').forEach(el => {
    any = true;
    const end = Number(el.dataset.end) || 0;
    el.textContent = fmtLeft(end - now);
    if(end && end <= now){
      if(el.dataset.list === 'white'){
        if(el.dataset.done !== '1'){
          el.dataset.done = '1';
          wlToast('已正式放行：' + el.dataset.host);
          // 父域生效后，服务端清扫定时器会在 30 秒内清除被覆盖的子域；
          // 此处多次拉取，使列表与服务端权威状态一致。
          setTimeout(renderWebLists, 700);
          pollWebLists(8);
        }
      }else if(now - WEB_REFRESH_AT > 5000){
        // 黑名单 24 小时到期后需等待服务端清扫（30 秒一轮），此处限流重拉。
        WEB_REFRESH_AT = now;
        refreshWebLists();
      }
    }
  });
  document.querySelectorAll('.pl-cd').forEach(el => {
    any = true;
    const end = Number(el.dataset.end) || 0;
    el.textContent = fmtLeft(end - now);
    if(end && end <= now){
      if(el.dataset.list === 'allow'){
        if(el.dataset.done !== '1'){
          el.dataset.done = '1';
          wlToast('已正式放行：' + el.dataset.name);
          setTimeout(renderProcLists, 700);
        }
      }else if(now - PROC_REFRESH_AT > 5000){
        PROC_REFRESH_AT = now;
        refreshProcLists();
      }
    }
  });
  if(!any) stopWebTicker();
}

async function refreshWebLists(){
  try{
    const before = new Set(WEB_LISTS.black.filter(e => webPendingOf(e, 'black') > 0));
    const b = await getJson('/api/browser-settings');
    applyWebSettings(b);
    renderWebLists();
    for(const h of before){
      if(!WEB_LISTS.black.includes(h) && !WEB_DONE.has(h)){
        WEB_DONE.add(h);
        wlToast('24小时冷静期已满，' + h + ' 已彻底移出黑名单');
      }
    }
  }catch(e){ /* 下一轮重试 */ }
}

/** 白名单到期后多次拉取，等待服务端清除被父域覆盖的子域。 */
function pollWebLists(times){
  let n = 0;
  const t = setInterval(() => {
    n++;
    refreshWebLists();
    if(n >= times) clearInterval(t);
  }, 5000);
}

async function webPost(payload){
  return await getJson('/api/web-list', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/* ── 弹窗 ───────────────────────────────────────────────────────── */
function wlDialog({ icon = '', tone = '', title = '', body = '', footer = [], dismissible = true, bare = false, wide = false, onClose }){
  const mask = document.createElement('div');
  mask.className = 'wl-mask';
  mask.innerHTML = bare
    ? '<div class="wl-dialog wl-bare">' + body + '</div>'
    : '<div class="wl-dialog' + (wide ? ' wl-wide' : '') + '">'
      + '<div class="wl-dlg-hd"><div class="wl-dlg-tg">'
      + (icon ? '<span class="wl-dlg-ic ' + tone + '">' + icon + '</span>' : '')
      + '<h3 class="wl-dlg-title">' + esc(title) + '</h3></div>'
      + (dismissible ? '<button type="button" class="wl-dlg-x" data-wl-close>×</button>' : '')
      + '</div><div class="wl-dlg-bd">' + body + '</div>'
      + '<div class="wl-dlg-ft"></div></div>';
  document.body.appendChild(mask);
  const onKey = e => { if(e.key === 'Escape' && dismissible) close(); };
  const close = () => {
    mask.remove();
    document.removeEventListener('keydown', onKey);
    if(onClose) onClose();
  };
  document.addEventListener('keydown', onKey);
  mask.addEventListener('click', e => { if(e.target === mask && dismissible) close(); });
  const x = mask.querySelector('[data-wl-close]');
  if(x) x.onclick = close;
  const ft = mask.querySelector('.wl-dlg-ft');
  for(const b of footer){
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wl-btn' + (b.cls ? ' ' + b.cls : '');
    btn.textContent = b.label;
    btn.disabled = !!b.disabled;
    btn.onclick = b.onClick || close;
    ft.appendChild(btn);
  }
  return { root: mask, close, body: mask.querySelector('.wl-dlg-bd'), footer: ft };
}

function showChecking(host, cached){
  return wlDialog({
    bare: true, dismissible: false,
    body: '<div class="wl-checking"><div class="wl-spin"></div>'
      + '<div class="wl-check-tt">'
      + (cached ? '正在校验站点准入规则...' : '本地无记录，正在调用【站点性质】引擎分析...')
      + '</div><div class="wl-trace">'
      + (cached
        ? 'GET /api/v1/sitekind/readonly?domain=' + esc(host) + ' (命中本地缓存)'
        : 'POST /api/v1/sitekind/classify → 判定完成后将自动写入浏览器缓存')
      + '</div></div>',
  });
}

function showReject(host, res, retry){
  const label = res.reason || res.label || '娱乐 / 消遣';
  const trace = res.cached
    ? '命中本地缓存 · 服务端只读接口校验'
    : 'AI【站点性质】实时判定完成 · 已同步写入浏览器缓存';
  const d = wlDialog({
    icon: '✕', tone: 'danger', title: '白名单准入已驳回',
    body: '检测到 <span class="wl-code">' + esc(host) + '</span> 属于娱乐类站点（'
      + '<code>sitekind=entertain</code> · ' + esc(label) + '），根据专注防沉迷规则，'
      + '<strong>禁止娱乐站加入白名单</strong>。'
      + '<div class="wl-rule"><div>判定依据：' + esc(trace) + '</div>'
      + '<div class="wl-rule-2">如需访问该站点的特定学习资料，建议仅在休息时段浏览，避免全局放行破坏专注节奏。</div></div>'
      + '<div class="wl-subtle-row" data-appeal-row>'
      + '<button type="button" class="wl-subtle" data-appeal>误判或确有特殊用途？发起申诉</button></div>'
      + '<div class="wl-appeal" data-appeal-panel hidden>'
      + '<div class="wl-appeal-tt">强制申诉放行风险提示</div>'
      + '<div>将该娱乐站强行加入白名单后，Foxus 专注审计引擎将不再对该域名进行任何时长限制与分心拦截，可能导致专注计划失效。</div>'
      + '<label class="wl-check"><input type="checkbox" data-appeal-ack>'
      + '<span>我已知晓上述专注失控风险与后果，确认仍要将其加入白名单</span></label></div>',
    footer: [
      { label: '放弃添加', cls: 'primary' },
      { label: '确认仍要加入', cls: 'danger', hidden: true },
    ],
  });
  const no = d.footer.children[0];
  const yes = d.footer.children[1];
  yes.style.display = 'none';
  yes.disabled = true;
  const ack = d.root.querySelector('[data-appeal-ack]');
  ack.addEventListener('change', () => { yes.disabled = !ack.checked; });
  d.root.querySelector('[data-appeal]').onclick = () => {
    d.root.querySelector('[data-appeal-row]').style.display = 'none';
    d.root.querySelector('[data-appeal-panel]').hidden = false;
    yes.style.display = '';
    no.classList.remove('primary');
    no.textContent = '取消';
  };
  yes.onclick = async () => {
    yes.disabled = true;
    d.close();
    await retry(true);
  };
}

function showSameCovering(host, list, res){
  const by = (res.by || []).join('、');
  wlDialog({
    icon: '!', tone: 'neutral', title: '已被父域覆盖',
    body: list === 'white'
      ? esc(host) + ' 已受白名单父域 ' + esc(by) + ' 覆盖，当前已直接放行，无需重复添加。'
      : esc(host) + ' 已受黑名单父域 ' + esc(by) + ' 覆盖，当前已直接拦截，无需重复添加。',
    footer: [{ label: '我知道了', cls: 'primary' }],
  });
}

function showExactOther(host, list, res){
  if(list === 'white'){
    const m = webMetaOf(res.other, 'black');
    const removing = !!(m && Number(m.removeAt) > Date.now());
    wlDialog({
      icon: '!', tone: 'danger', title: '不可加入白名单',
      body: '目标域名 <span class="wl-code">' + esc(host) + '</span> '
        + (removing ? '当前正处于 24 小时删除倒计时中（尚未彻底移除）' : '当前正处于域名黑名单中') + '。'
        + '<div class="wl-rule"><strong>跨名单冲突约束：</strong><ul>'
        + '<li>同一网址只能出现在一个名单中，不可直接加入白名单。</li>'
        + '<li>请先从右侧「域名黑名单」中完成删除（等待 24h 冷静期彻底结束）。</li>'
        + '<li>彻底移除后，且经检测该站点<strong>不为娱乐站（sitekind ≠ entertain）</strong>，方可重新操作加入白名单。</li>'
        + '</ul></div>',
      footer: [{ label: '我知道了', cls: 'primary' }],
    });
    return;
  }
  wlDialog({
    icon: '!', tone: 'warn', title: '域名归属冲突',
    body: '<span class="wl-code">' + esc(host) + '</span> 当前已存在于<strong>域名白名单</strong>中，'
      + '无法直接加入<strong>域名黑名单</strong>。'
      + '<div class="wl-rule">同一网址只能存在于一个名单中。若需将此域名拉黑，请先将其从左侧「域名白名单」中移除。</div>',
    footer: [{ label: '我知道了', cls: 'primary' }],
  });
}

function showCrossDialog(host, list, res, retry){
  const covering = res.covering || [];
  const covered = res.covered || [];
  const all = covering.concat(covered);
  let body = '', ok = '', note = '';
  if(list === 'black'){
    if(covering.length){
      body = esc(host) + ' 已被「域名白名单」中的 ' + esc(covering.join('、'))
        + ' 覆盖。直接加入黑名单会导致白名单规则先命中，黑名单不会生效。';
      note = '移除后，原父域下的其他子域将不再直接放行。';
    }else if(covered.length){
      body = '「域名白名单」中已存在子域 ' + esc(covered.join('、')) + ' 被 ' + esc(host)
        + ' 覆盖。加入黑名单后白名单子域仍会优先放行 ' + esc(covered.join('、')) + '。';
    }
    ok = '移除白名单中的 ' + all.join('、') + ' 并加入黑名单';
  }else{
    if(covered.length){
      body = '「域名黑名单」中已存在子域 ' + esc(covered.join('、'))
        + '。同一域名只能存在于一个名单中，且加入白名单前需先解除黑名单关联。';
    }else if(covering.length){
      body = esc(host) + ' 已被「域名黑名单」中的 ' + esc(covering.join('、'))
        + ' 覆盖。加入白名单会使 ' + esc(host) + ' 绕过该黑名单（倒计时结束前拦截仍生效）。';
    }
    if(covering.length && covered.length){
      body += ' 另有父域 ' + esc(covering.join('、')) + ' 覆盖该域名，将一并转入 24 小时删除流程。';
    }
    if(covering.length) note = '该黑名单是父域，倒计时结束后其下其他子域也会一并解除拦截。';
    ok = '将 ' + all.join('、') + ' 转入 24 小时删除流程并继续白名单审核';
  }
  let d = null;
  d = wlDialog({
    icon: '!', tone: 'warn', title: '名单归属冲突', wide: true,
    body: body + (note ? '<div class="wl-rule">' + esc(note) + '</div>' : ''),
    footer: [
      { label: '取消加入' },
      { label: ok, cls: 'primary', onClick: async () => { d.close(); await retry(); } },
    ],
  });
}

function confirmWhiteRemove(host){
  let d = null;
  d = wlDialog({
    icon: '!', tone: 'warn', title: '确认移除域名白名单？',
    body: esc(host) + ' 将从白名单移除，之后此域名（含子域）会重新进入判定与拦截。',
    footer: [
      { label: '取消' },
      { label: '确认移除', cls: 'primary', onClick: async () => {
        d.close();
        try{
          const r = await webPost({ op: 'remove', list: 'white', host });
          applyWebSettings(r.settings); renderWebLists();
          wlToast('已从白名单移除：' + host);
        }catch(e){ wlToast('移除失败：' + e.message, 'err'); }
      } },
    ],
  });
}

function confirmBlackRemove(host){
  let d = null;
  d = wlDialog({
    icon: '⏳', tone: 'warn', title: '确认移出域名黑名单？',
    body: '你正在申请将 <span class="wl-code">' + esc(host) + '</span> 从黑名单中移除。'
      + '<div class="wl-rule"><strong>防冲动延迟移除规则：</strong><ul>'
      + '<li>提交移除后，站点将进入 <strong>24 小时「删除中」冷静期</strong>（呈现灰色状态并显示倒计时）。</li>'
      + '<li>在倒计时结束前，拦截规则依然有效，你随时可以点击「恢复」撤销操作。</li>'
      + '<li>24 小时后站点才会正式从黑名单彻底移除。</li></ul></div>',
    footer: [
      { label: '暂不移除' },
      { label: '开始 24h 删除倒计时', cls: 'primary', onClick: async () => {
        d.close();
        try{
          const r = await webPost({ op: 'remove', list: 'black', host });
          if(r && r.ok){ applyWebSettings(r.settings); renderWebLists(); }
          wlToast(host + ' 已进入 24 小时删除倒计时');
        }catch(e){ wlToast('提交失败：' + e.message, 'err'); }
      } },
    ],
  });
}

function webHostValid(host){
  return host === 'localhost' || VALID_HOST.test(host);
}

function whiteToast(res){
  let msg = '审核通过（' + (res.reason || res.label || '未判定') + '），已进入 5 分钟生效倒计时';
  if(res.classifyError) msg += '（站点性质判定失败，按放行处理）';
  if(res.cleaned && res.cleaned.length) msg += '；父域生效后将自动清理被覆盖的子域：' + res.cleaned.join('、');
  if(res.removingBlack && res.removingBlack.length) msg += '；' + res.removingBlack.join('、') + ' 已进入 24 小时删除流程';
  wlToast(msg);
}
function blackToast(res){
  let msg = '已立刻加入黑名单并生效拦截：' + res.host;
  if(res.cleaned && res.cleaned.length) msg += '；已自动清理被覆盖的子域：' + res.cleaned.join('、');
  if(res.removedWhite && res.removedWhite.length) msg += '；已移除白名单中的 ' + res.removedWhite.join('、');
  wlToast(msg);
}

/** 站点性质判定额度耗尽：加入失败，提供前往限额配置的入口。 */
function showSiteKindCap(){
  let d = null;
  d = wlDialog({
    icon: '!', tone: 'warn', title: '额度耗尽，加入失败',
    body: '今日站点性质判定额度已耗尽，本次未审核。请前往“AI调用限额配置”页面调整限额',
    footer: [{
      label: '跳转【AI调用限额配置】', cls: 'primary',
      onClick: () => { d.close(); gotoUsageLimits(); },
    }],
  });
}

/** 申诉额度耗尽：弹窗与限额配置入口（文案由服务端统一给出）。 */
function showAppealCap(dialog, after){
  const dlg = dialog || {};
  let d = null;
  d = wlDialog({
    icon: '!', tone: 'warn', title: dlg.title || '', body: esc(dlg.body || ''),
    footer: [{
      label: dlg.button || '', cls: 'primary',
      onClick: () => { d.close(); if(after) after(); gotoUsageLimits(); },
    }],
  });
}

function gotoUsageLimits(){
  // 不使用 setTimeout 延时切换视图：enterUsagePage 内还有一次异步拉取限额，
  // 执行顺序不确定。改为设置一次性标记，由 enterUsagePage 在 render 之前消费。
  VU_FORCE_LIMIT = true;
  if(typeof v2Go === 'function') v2Go('usage');
  else if(typeof renderV2Usage === 'function') renderV2Usage();
}

async function handleWhiteResult(res, host){
  if(res && res.settings) applyWebSettings(res.settings);
  renderWebLists();
  if(res && res.ok && res.code === 'added'){
    whiteToast(res);
    return;
  }
  if(res && res.code === 'site-kind-cap'){ showSiteKindCap(); return; }
  if(res && res.code === 'rejected'){
    showReject(host, res, async forced => {
      const r = await webPost({ op: 'add', list: 'white', host, forced: true });
      await handleWhiteResult(r, host);
    });
    return;
  }
  if(res && res.code === 'already'){
    const at = webPendingOf(host, 'white');
    wlToast(at ? host + ' 正在 5 分钟加入审核冷静期中' : host + ' 已在域名白名单中');
    return;
  }
  if(res && res.code === 'same-covering'){ showSameCovering(host, 'white', res); return; }
  if(res && res.code === 'exact-other'){ showExactOther(host, 'white', res); return; }
  if(res && res.code === 'cross'){
    showCrossDialog(host, 'white', res, async () => {
      const r = await webPost({ op: 'add', list: 'white', host, accept: true });
      await handleWhiteResult(r, host);
    });
    return;
  }
  wlToast((res && (res.error || res.code)) || '提交失败', 'err');
}

async function addWhite(host){
  if(!webHostValid(host)){ wlToast('请输入有效的域名格式，例如 github.com'); return; }
  try{
    const chk = await webPost({ op: 'check', list: 'white', host });
    if(!chk || !chk.ok){ await handleWhiteResult(chk, host); return; }
    if(chk.cached && chk.kind === 'entertain'){
      // 缓存已判定为娱乐站：直接驳回，不再显示检查弹窗。
      showReject(host, chk, async forced => {
        const r = await webPost({ op: 'add', list: 'white', host, forced: true });
        await handleWhiteResult(r, host);
      });
      return;
    }
    const d = showChecking(host, !!chk.cached);
    try{
      if(!chk.cached){
        // 检查弹窗文案对应 POST classify，此处实际执行一次并将结果写入缓存。
        // 该请求失败（含额度耗尽）不得在此抛出：getJson 遇到 error 即抛出，
        // 会跳过后续 add 请求，导致额度弹窗无法出现。
        // 正式结论由下方 add 返回（额度耗尽返回 site-kind-cap）。
        try{
          await getJson('/api/v1/sitekind/classify', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ domain: host }),
          });
        }catch{ /* 由 add 请求判定 */ }
      }
      const r = await webPost({ op: 'add', list: 'white', host });
      d.close();
      await handleWhiteResult(r, host);
    }catch(e){
      d.close();
      wlToast('提交失败：' + e.message, 'err');
    }
  }catch(e){ wlToast('提交失败：' + e.message, 'err'); }
}

async function handleBlackResult(res, host){
  if(res && res.settings) applyWebSettings(res.settings);
  renderWebLists();
  if(res && res.ok && res.code === 'added'){ blackToast(res); return; }
  if(res && res.code === 'restored'){
    wlToast(host + ' 已取消删除倒计时，恢复即时拦截');
    return;
  }
  if(res && res.code === 'already'){ wlToast(host + ' 已在域名黑名单中'); return; }
  if(res && res.code === 'same-covering'){ showSameCovering(host, 'black', res); return; }
  if(res && res.code === 'exact-other'){ showExactOther(host, 'black', res); return; }
  if(res && res.code === 'cross'){
    showCrossDialog(host, 'black', res, async () => {
      const r = await webPost({ op: 'add', list: 'black', host, accept: true });
      await handleBlackResult(r, host);
    });
    return;
  }
  wlToast((res && (res.error || res.code)) || '提交失败', 'err');
}

async function addBlack(host){
  if(!webHostValid(host)){ wlToast('请输入有效的域名格式，例如 github.com'); return; }
  try{
    const r = await webPost({ op: 'add', list: 'black', host });
    await handleBlackResult(r, host);
  }catch(e){ wlToast('提交失败：' + e.message, 'err'); }
}

/* ── 桌面进程名单（与网页白名单同一套冷静期）──────────────────
 * 放行名单：5 分钟生效；娱乐类软件（coarse 类别 = entertainment）驳回。
 * 拦截名单：立即加入；删除需 24 小时冷静期，期间仍然拦截。
 * 操作即时提交（/api/desktop-list），底部「保存配置」仅负责浏览器插件托管。
 */
function applyProcSettings(s){
  s = s || {};
  const arr = v => Array.isArray(v) ? v.slice()
    : String(v || '').split('\n').map(x => x.trim()).filter(Boolean);
  PROC_LISTS = {
    allow: arr(s.desktopAllow),
    block: arr(s.desktopBlock),
    allowMeta: (s.desktopAllowMeta && typeof s.desktopAllowMeta === 'object') ? { ...s.desktopAllowMeta } : {},
    blockMeta: (s.desktopBlockMeta && typeof s.desktopBlockMeta === 'object') ? { ...s.desktopBlockMeta } : {},
  };
  if(SETTINGS){
    SETTINGS.desktopAllow = PROC_LISTS.allow.join('\n');
    SETTINGS.desktopBlock = PROC_LISTS.block.join('\n');
    SETTINGS.desktopAllowMeta = PROC_LISTS.allowMeta;
    SETTINGS.desktopBlockMeta = PROC_LISTS.blockMeta;
  }
}

function procMetaOf(name, list){
  const m = list === 'allow' ? PROC_LISTS.allowMeta : PROC_LISTS.blockMeta;
  return m[normProc(name)] || null;
}
function procPendingOf(name, list){
  const m = procMetaOf(name, list);
  const at = Number(m && (list === 'allow' ? m.effectiveAt : m.removeAt)) || 0;
  return at > Date.now() ? at : 0;
}

function procTagEl(name, list){
  const now = Date.now();
  const m = procMetaOf(name, list);
  const at = Number(m && (list === 'allow' ? m.effectiveAt : m.removeAt)) || 0;
  const pending = at > now;
  const d = document.createElement('div');
  d.className = 'rl-tagitem pl-tag' + (pending ? ' pl-pending' : '');
  const row = document.createElement('div');
  row.className = 'pl-tagrow';
  const ava = document.createElement('span');
  ava.className = 'rl-ava';
  ava.textContent = (String(name).charAt(0) || '?').toUpperCase();
  const txt = document.createElement('span');
  txt.className = 'rl-tagtext';
  txt.textContent = name;
  txt.title = name;
  const act = document.createElement('button');
  act.type = 'button';
  act.dataset.plList = list;
  act.dataset.plName = name;
  if(pending){
    act.className = 'wl-mini';
    act.dataset.plAct = list === 'allow' ? 'cancel' : 'restore';
    act.title = list === 'allow' ? '取消加入' : '恢复拦截';
    act.textContent = list === 'allow' ? '撤销' : '恢复';
  }else{
    act.className = 'rl-x';
    act.dataset.plAct = 'remove';
    act.title = list === 'allow' ? '移除放行名单' : '申请移除拦截名单（需等待24小时）';
    act.textContent = '×';
  }
  row.append(ava, txt, act);
  d.appendChild(row);
  if(pending){
    const st = document.createElement('div');
    st.className = 'pl-status';
    st.innerHTML = '<span class="wl-pulse ' + (list === 'allow' ? 'add' : 'rem') + '"></span>'
      + '<span>' + (list === 'allow' ? '加入中 · ' : '删除中 · ')
      + '<span class="pl-cd" data-list="' + list + '" data-name="' + esc(name)
      + '" data-end="' + at + '">' + fmtLeft(at - now) + '</span></span>';
    d.appendChild(st);
  }
  return d;
}

function renderProcPair(id, arr){
  const L = $('col_' + id + '_l'), R = $('col_' + id + '_r');
  if(!L || !R) return;
  const list = (arr || []).slice()
    .sort((a, b) => String(a).toLowerCase().localeCompare(String(b).toLowerCase()));
  L.innerHTML = '';
  R.innerHTML = '';
  if(!list.length){
    L.innerHTML = '<div class="rl-empty">暂无进程规则</div>';
  } else {
    const cut = list.length > RL_MAX_SINGLE ? list.length - 2 : list.length;
    list.forEach((name, i) => (i < cut ? L : R).appendChild(procTagEl(name, id)));
  }
  const c = $('cnt_' + id);
  if(c) c.textContent = list.length + ' 个进程';
}

function renderProcLists(){
  renderProcPair('allow', PROC_LISTS.allow);
  renderProcPair('block', PROC_LISTS.block);
  if(document.querySelector('.wl-cd, .pl-cd')) startWebTicker(); else stopWebTicker();
}

async function procPost(payload){
  return await getJson('/api/desktop-list', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function refreshProcLists(){
  try{
    const before = new Set(PROC_LISTS.block.filter(n => procPendingOf(n, 'block') > 0));
    SETTINGS = await getJson('/api/settings');
    applyProcSettings(SETTINGS);
    renderProcLists();
    const nowNames = new Set(PROC_LISTS.block.map(normProc));
    for(const n of before){
      if(!nowNames.has(normProc(n)) && !PROC_DONE.has(normProc(n))){
        PROC_DONE.add(normProc(n));
        wlToast('24小时冷静期已满，' + n + ' 已彻底移出拦截名单');
      }
    }
  }catch(e){ /* 下一轮重试 */ }
}

function showProcReject(name, res, retry){
  const label = res.what || res.cat || '娱乐类软件';
  const d = wlDialog({
    icon: '✕', tone: 'danger', title: '放行名单准入已驳回',
    body: '检测到「' + esc(name) + '」属于娱乐类软件（类别：entertainment · ' + esc(label) + '），'
      + '根据专注防沉迷规则，<strong>禁止娱乐类软件加入放行名单</strong>。'
      + '<div class="wl-rule"><div>判定依据：软件类别缓存（window-cache.json 的 coarse 表）</div>'
      + '<div class="wl-rule-2">如需使用该软件的特定功能，建议仅在休息时段使用，避免全局放行破坏专注节奏。</div></div>'
      + '<div class="wl-subtle-row" data-appeal-row>'
      + '<button type="button" class="wl-subtle" data-appeal>误判或确有特殊用途？发起申诉</button></div>'
      + '<div class="wl-appeal" data-appeal-panel hidden>'
      + '<div class="wl-appeal-tt">强制申诉放行风险提示</div>'
      + '<div>将该娱乐软件强行加入放行名单后，Foxus 专注审计引擎将不再对该程序进行任何时长限制与分心拦截，可能导致专注计划失效。</div>'
      + '<label class="wl-check"><input type="checkbox" data-appeal-ack>'
      + '<span>我已知晓上述专注失控风险与后果，确认仍要将其加入放行名单</span></label></div>',
    footer: [{ label: '放弃添加', cls: 'primary' }, { label: '确认仍要加入', cls: 'danger' }],
  });
  const no = d.footer.children[0], yes = d.footer.children[1];
  yes.style.display = 'none';
  yes.disabled = true;
  const ack = d.root.querySelector('[data-appeal-ack]');
  ack.addEventListener('change', () => { yes.disabled = !ack.checked; });
  d.root.querySelector('[data-appeal]').onclick = () => {
    d.root.querySelector('[data-appeal-row]').style.display = 'none';
    d.root.querySelector('[data-appeal-panel]').hidden = false;
    yes.style.display = '';
    no.classList.remove('primary');
    no.textContent = '取消';
  };
  yes.onclick = async () => { yes.disabled = true; d.close(); await retry(true); };
}

function showProcExactOther(name, list, res){
  if(list === 'allow'){
    wlDialog({
      icon: '!', tone: 'danger', title: '不可加入放行名单',
      body: '目标程序「' + esc(name) + '」'
        + (res.otherRemoving ? '当前正处于 24 小时删除倒计时中（尚未彻底移除）' : '当前正处于拦截名单中') + '。'
        + '<div class="wl-rule"><strong>跨名单冲突约束：</strong><ul>'
        + '<li>同一程序只能出现在一个名单中，不可直接加入放行名单。</li>'
        + '<li>请先从右侧「拦截黑名单」中完成删除（等待 24h 冷静期彻底结束）。</li>'
        + '<li>彻底移除后，方可重新操作加入放行名单。</li></ul></div>',
      footer: [{ label: '我知道了', cls: 'primary' }],
    });
    return;
  }
  wlDialog({
    icon: '!', tone: 'warn', title: '名单归属冲突',
    body: '「' + esc(name) + '」当前已存在于<strong>放行名单</strong>中，无法直接加入<strong>拦截名单</strong>。'
      + '<div class="wl-rule">同一程序只能存在于一个名单中。若需拦截此程序，请先将其从左侧「放行白名单」中移除。</div>',
    footer: [{ label: '我知道了', cls: 'primary' }],
  });
}

function confirmProcAllowRemove(name){
  let d = null;
  d = wlDialog({
    icon: '!', tone: 'warn', title: '确认移除放行名单？',
    body: '「' + esc(name) + '」将从放行名单移除，之后这个程序的窗口会重新进入判定与拦截。',
    footer: [
      { label: '取消' },
      { label: '确认移除', cls: 'primary', onClick: async () => {
        d.close();
        try{
          const r = await procPost({ op: 'remove', list: 'allow', name });
          if(r && r.settings){ applyProcSettings(r.settings); renderProcLists(); }
          wlToast('已从放行名单移除：' + name);
        }catch(e){ wlToast('移除失败：' + e.message, 'err'); }
      } },
    ],
  });
}

function confirmProcBlockRemove(name){
  let d = null;
  d = wlDialog({
    icon: '⏳', tone: 'warn', title: '确认移出拦截名单？',
    body: '你正在申请将「' + esc(name) + '」从拦截名单中移除。'
      + '<div class="wl-rule"><strong>防冲动延迟移除规则：</strong><ul>'
      + '<li>提交移除后，程序将进入 <strong>24 小时「删除中」冷静期</strong>（呈现灰色状态并显示倒计时）。</li>'
      + '<li>在倒计时结束前，拦截规则依然有效，你随时可以点击「恢复」撤销操作。</li>'
      + '<li>24 小时后程序才会正式从拦截名单彻底移除。</li></ul></div>',
    footer: [
      { label: '暂不移除' },
      { label: '开始 24h 删除倒计时', cls: 'primary', onClick: async () => {
        d.close();
        try{
          const r = await procPost({ op: 'remove', list: 'block', name });
          if(r && r.settings){ applyProcSettings(r.settings); renderProcLists(); }
          wlToast(name + ' 已进入 24 小时删除倒计时');
        }catch(e){ wlToast('提交失败：' + e.message, 'err'); }
      } },
    ],
  });
}

async function handleProcResult(res, name, list, forced){
  if(res && res.settings){ applyProcSettings(res.settings); renderProcLists(); }
  if(res && res.ok && res.code === 'added'){
    if(list === 'allow'){
      const label = res.what || res.cat || '未判定';
      wlToast(forced
        ? '申诉已受理，' + name + ' 进入 5 分钟加入倒计时'
        : '审核通过（' + label + '），已进入 5 分钟生效倒计时');
    }else{
      wlToast('已立刻加入拦截名单并生效拦截：' + name);
    }
    return;
  }
  if(res && res.code === 'rejected'){
    showProcReject(name, res, async f => {
      const r = await procPost({ op: 'add', list: 'allow', name, forced: true });
      await handleProcResult(r, name, 'allow', true);
    });
    return;
  }
  if(res && res.code === 'already'){
    if(list === 'allow'){
      const at = procPendingOf(name, 'allow');
      wlToast(at ? name + ' 正在 5 分钟加入审核冷静期中' : name + ' 已在放行名单中');
    }else{
      wlToast(name + ' 已在拦截名单中');
    }
    return;
  }
  if(res && res.code === 'exact-other'){ showProcExactOther(name, list, res); return; }
  if(res && res.code === 'restored'){
    wlToast(name + ' 已取消删除倒计时，恢复即时拦截');
    return;
  }
  wlToast((res && (res.error || res.code)) || '提交失败', 'err');
}

async function addProc(name, list, forced){
  const n = String(name || '').trim();
  if(!n) return;
  try{
    const r = await procPost({ op: 'add', list, name: n, forced: !!forced });
    await handleProcResult(r, n, list, !!forced);
    const m = $('procModal');
    if(m && !m.hidden) renderProcList();
  }catch(e){ wlToast('提交失败：' + e.message, 'err'); }
}

/* ── 绑定 ───────────────────────────────────────────────────────── */
function wireLists(){
  const listBtn = $('saveLists'), listMsg = $('listMsg');
  if(!listBtn || !listMsg) return;
  listGate = saveGate(listBtn, listMsg);
  listBuf = listBufFromSettings(SETTINGS);
  applyProcSettings(SETTINGS);
  LIST_BASE = listView();
  renderAllListUi();

  // 两个名单各有一个「+ 添加」：打开系统已安装进程弹窗，在行内选择
  // 「+ 白名单 / + 黑名单」。原手打进程名输入框已删除。
  for(const id of ['allow', 'block']){
    const b = $('add_' + id);
    if(b) b.onclick = () => openProcModal();
  }

  // 进程标签上的操作（移除 / 撤销 / 恢复）：使用事件委托，重绘后无需重新绑定。
  for(const id of ['allow', 'block']){
    for(const col of ['col_' + id + '_l', 'col_' + id + '_r']){
      const el = $(col);
      if(!el) continue;
      el.addEventListener('click', e => {
        const b = e.target.closest('[data-pl-act]');
        if(!b) return;
        const name = b.dataset.plName;
        const act = b.dataset.plAct;
        if(!name) return;
        if(act === 'remove'){
          if(id === 'allow') confirmProcAllowRemove(name);
          else confirmProcBlockRemove(name);
        }else if(act === 'cancel'){
          void procPost({ op: 'remove', list: 'allow', name }).then(r => {
            if(r && r.settings){ applyProcSettings(r.settings); renderProcLists(); }
            wlToast('已撤销加入：' + name);
          }).catch(err => wlToast('取消失败：' + err.message, 'err'));
        }else if(act === 'restore'){
          void procPost({ op: 'restore', list: 'block', name }).then(r => {
            if(r && r.settings){ applyProcSettings(r.settings); renderProcLists(); }
            wlToast('已撤销删除，' + name + ' 保持拦截');
          }).catch(err => wlToast('恢复失败：' + err.message, 'err'));
        }
      });
    }
  }

  // 浏览器插件托管：多选（选中即接管，取消即不接管）
  const brName = k => (k === 'msedge' ? 'Edge' : 'Chrome');
  for(const b of document.querySelectorAll('[data-brsel]')){
    b.onclick = () => {
      const key = b.dataset.brsel;
      const arr = listBuf.s_browsers || (listBuf.s_browsers = []);
      if(hasName(arr, key)){
        if(arr.length <= 1){ v2Toast('至少保留一个浏览器，否则没有任何浏览器由插件接管', 'off'); return; }
        listBuf.s_browsers = arr.filter(x =>
          String(x).trim().toLowerCase().replace(/\.exe$/, '') !== key);
        v2Toast('已停止对 ' + brName(key) + ' 的插件托管', 'off');
      }else{
        arr.push(key);
        listBuf.s_browsers = arr;
        v2Toast('已开启对 ' + brName(key) + ' 的插件托管', 'on');
      }
      renderBrowserCards();
      markListsDirty();
    };
  }
  listBtn.onclick = async () => {
    listBtn.disabled = true;
    try{
      SETTINGS = await getJson('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // 进程名单为即时提交；此处仅保存浏览器插件托管。
        body: JSON.stringify({
          browserApps: (listBuf.s_browsers || []).join('\n'),
        }),
      });
      listBuf = listBufFromSettings(SETTINGS);
      applyProcSettings(SETTINGS);
      renderAllListUi();
      listGate.done('已保存');
    }catch(e){
      listGate.fail('保存失败：' + e.message);
    }
  };

  const cancel = $('cancelLists');
  if(cancel){
    cancel.onclick = () => {
      listBuf = listBufFromSettings(SETTINGS);
      renderAllListUi();
      listGate.done('已退回上次保存的名单');
    };
  }
}

const pickApps = { list: null, pending: null, mode: 'lists', selected: null, onPick: null };

/** 进程名比较键（与 shared/app-name.mjs 的 normApp 同口径）。 */
function capNorm(v){
  return String(v == null ? '' : v).trim().toLowerCase().replace(/\.exe$/, '');
}

/** 已安装进程列表只拉一次，两个入口共用。 */
function ensureAppList(){
  if(pickApps.list) return Promise.resolve(pickApps.list);
  if(pickApps.pending) return pickApps.pending;
  pickApps.pending = getJson('/api/installed-apps')
    .then(r => { pickApps.list = (r && r.apps) || []; return pickApps.list; })
    .catch(() => { pickApps.list = pickApps.list || []; return pickApps.list; })
    .finally(() => { pickApps.pending = null; });
  return pickApps.pending;
}

/** 两串的 Levenshtein 编辑距离（适用于短串）。 */
function editDist(a, b){
  const m = a.length, n = b.length;
  if(!m) return n;
  if(!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for(let i = 1; i <= m; i++){
    const cur = [i];
    for(let j = 1; j <= n; j++){
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** 单字符查询不进行模糊匹配；模糊匹配仅在纯 ASCII 查询与纯 ASCII 字段之间进行。 */
function fuzzyOk(q){ return q.length >= 2 && isAscii(q); }
function isAscii(s){
  for(let i = 0; i < s.length; i++) if(s.charCodeAt(i) > 127) return false;
  return true;
}

/** 判断程序条目是否匹配查询串。 */
function appMatches(a, q){
  const hay = [a.name, a.app, a.desc].map(x => String(x || '').toLowerCase()).filter(Boolean);
  if(hay.some(h => h.includes(q))) return true;             // 子串命中
  if(!fuzzyOk(q)) return false;
  const tol = q.length >= 6 ? 2 : 1;
  return hay.some(h => {
    if(!h || h.length > 60 || !isAscii(h)) return false;
    // 整串近似匹配
    if(Math.abs(h.length - q.length) <= tol && editDist(h, q) <= tol) return true;
    // 在长字段中取最相似片段
    if(h.length > q.length){
      for(let i = 0; i + q.length <= h.length; i++){
        if(editDist(h.slice(i, i + q.length), q) <= tol) return true;
      }
    }
    return false;
  });
}

/**
 * /v2「设置 › API 密钥」主卡片。
 * 仅保留连接相关字段：单价位于「用量 › 模型定价规则」，判块参数（攒批 / 限额 /
 * 分心分门槛）位于隐藏层（shared/advanced.json），专注目标位于「规则配置」。
 */
// ═══════════════════════════════════════════════════════════════════════
//  /v2「设置 › API 密钥」：模型路由
//  版式：左侧槽位、右侧模型库、拖拽绑定。
//  绑定会写入各模块配置（server.mjs 的 applyModelSlots）：
//  summarizer → ai*，desktop → win*，judge → ml*，browser → 扩展设置。
//  判定代码读取原字段，此处仅负责填写地址、型号与密钥。
// ═══════════════════════════════════════════════════════════════════════

const AM_SLOTS = [
  { key: 'browser',    name: 'Browser Observer', sub: '浏览器分析', type: 'text',   ic: '◐' },
  { key: 'desktop',    name: 'Desktop Observer', sub: '桌面分析',   type: 'text',   ic: '▣' },
  { key: 'summarizer', name: 'Day Summarizer',   sub: '每日汇总',     type: 'text',   ic: '▤' },
  { key: 'judge',      name: 'Judge',            sub: '申诉审核', type: 'vision', ic: '◉' },
];

function amToast(text, kind){
  let el = $('amToast');
  if(!el){
    el = document.createElement('div');
    el.id = 'amToast';
    el.className = 'am-toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.className = 'am-toast on' + (kind === 'err' ? ' err' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = 'am-toast'; }, 2600);
}

/** 当前时刻（HH:MM），用于刷新提示。 */
const hhmm = () => {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' +
         String(d.getMinutes()).padStart(2, '0');
};

/** 网页名单专用的居中提示条，与全局右下角 amToast 分开。 */
function wlToast(text){
  let el = $('wlToast');
  if(!el){
    el = document.createElement('div');
    el.id = 'wlToast';
    el.className = 'wl-toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('on'), 2600);
}

function amSlotHtml(slot, pool, slots){
  const m = pool.find(x => x.id === slots[slot.key]);
  return '<div class="am-slot">'
  + '<div class="am-slot-head"><span class="nm">' + slot.name + '</span>'
  +   '<span class="sub">' + slot.sub + '</span>'
  +   '<span class="am-tag' + (slot.type === 'vision' ? ' vision' : '') + '">'
  +     (slot.type === 'vision' ? '识图模型' : '文本/识图模型') + '</span></div>'
  + '<div class="am-drop' + (m ? ' on' : '') + '" data-slot="' + slot.key + '" data-type="' + slot.type + '">'
  +   (m
      ? '<div class="am-bound"><span class="ok">✓</span>'
        + '<div><span class="nm2">' + esc(m.nick || m.name || '未命名') + '</span>'
        + '<span class="url">' + esc(m.name || '') + ' · ' + esc(m.url || '') + '</span></div>'
        + '<button class="vp-btn mini unbind" data-unbind="' + slot.key + '">解绑</button></div>'
      : '<span class="ph">拖放模型至此，或点此选择模型</span>')
  + '</div></div>';
}

function amPoolHtml(pool, type){
  const list = pool.filter(m => m.type === type);
  const vision = type === 'vision';
  return '<div class="am-pool"><div class="am-pool-head">'
  + '<b>' + (vision ? '识图模型' : '文本模型') + '</b>'
  + '<button class="am-plus" data-add="' + type + '" title="添加' + (vision ? '识图' : '文本') + '模型">+</button>'
  + '</div>'
  + (list.length
      ? '<div class="am-list">' + list.map(m => amCardHtml(m)).join('') + '</div>'
      : '<div class="am-empty">暂无' + (vision ? '识图' : '文本') + '模型配置。点击右上角「+」添加</div>')
  + '</div>';
}

// 模型字段校验失败的提示文案。服务端 400 时返回同一句，
// 页面仅在前方拼接「保存失败：」或「绑定失败：」。
const AM_MODEL_INVALID_MSG = '模型型号和密钥须为非空 ASCII 字符，接口地址须以 http:// 或 https:// 开头。请检查配置后重试。';
function amCardHtml(m){
  const sub = (m.name || '') + '　Key: ' + (m.keyMasked || '未配置');
  // 无效配置（型号 / 密钥非 ASCII、地址非 http(s)）标记为「配置无效」，
  // 悬停复用保存失败提示；无效条目不参与未定价统计与定价下拉，也不能绑定到节点。
  const bad = m.invalid === true;
  const badTip = '保存失败：' + AM_MODEL_INVALID_MSG;
  return '<div class="am-card' + (bad ? ' invalid' : '') + '" draggable="' + (bad ? 'false' : 'true') + '" data-model="' + esc(m.id)
  + '" data-type="' + m.type + '"' + (bad ? ' title="' + esc(badTip) + '"' : '') + '>'
  + '<span class="ic">' + (m.type === 'vision' ? '◉' : '◐') + '</span>'
  + '<div class="body"><b>' + esc(m.nick || m.name || '未命名') + '</b>'
  +   '<span>' + esc(sub) + '</span></div>'
  + (bad ? '<span class="am-badge-bad">配置无效</span>' : '')
  + '<div class="acts">'
  +   '<button data-edit="' + esc(m.id) + '" title="编辑">✎</button>'
  +   '<button data-delmodel="' + esc(m.id) + '" title="删除">×</button>'
  + '</div></div>';
}

/** 设置页各子页共用的卡片底盘：卡头（标题 / 英文名 / 说明）、卡体与可选卡脚。
 * cls 为 'l0' 时作为页面底盘（18px 圆角，内含 L1 分区）。 */
function setShellHtml(title, en, desc, body, cls, foot, headRight){
  return '<div class="set-shell' + (cls ? ' ' + cls : '') + '">'
  + '<div class="set-shell-hd"><div>'
  +   '<div class="set-shell-title">' + title
  +     (en ? ' <span class="set-shell-en">' + en + '</span>' : '') + '</div>'
  +   (desc ? '<p class="set-shell-desc">' + desc + '</p>' : '')
  + '</div>' + (headRight || '') + '</div>'
  + '<div class="set-shell-body">' + body + '</div>'
  + (foot ? '<div class="set-shell-foot">' + foot + '</div>' : '')
  + '</div>';
}

/* 规则配置三页的页头文案：骨架与成品共用这一份，修改文案仅需改此处。 */
const CFG_SHELL = {
  target:  ['专注目标', '定义近期专注目标与辅助背景，作为 AI 判定桌面应用与网页浏览行为的依据'],
  lists:   ['黑白名单', '配置应用与网页的放行、拦截名单，按匹配优先级生效'],
  privacy: ['隐私保护', '了解内容读取与数据传输范围，并管理不参与截图与内容读取的桌面程序'],
};
function cfgShell(key, body, foot){
  const [title, desc] = CFG_SHELL[key];
  return setShellHtml(title, '', desc, body, 'l0', foot);
}

/** API 页完整 HTML（槽位与模型库，底盘与「运行模式」页一致）。 */
function apiModelsHtml(s){
  s = s || {};
  const pool = s.modelPool || [];
  const slots = s.modelSlots || {};
  const byId = new Map(pool.map(m => [m.id, m]));
  const bound = AM_SLOTS.filter(x => byId.has(slots[x.key])).length;
  // 新模型未定价的提醒条：复用限额页红横幅的样式与交互。
  const missing = pricingMissingModels().length;
  const alert = missing
    ? '<div class="vul2-alert ap-price-alert" data-go-pricing="1"><i></i>'
      + '<span>有 ' + missing + ' 个模型尚未配置定价规则。点击前往「模型定价规则」配置。</span></div>'
    : '';
  return setShellHtml('API 密钥', '',
    '在模型库中点击「+」添加模型，并拖入左侧节点完成绑定；也可点击左侧区域从模型库中选择',
    alert + '<div class="am-grid">'
  +   '<div class="am-col">'
  +     '<div class="am-colhead"><h3>业务模块模型配置（模型处理节点）</h3>'
  +       '<span class="cnt">已配置：' + bound + '/' + AM_SLOTS.length + '</span></div>'
  +     AM_SLOTS.map(x => amSlotHtml(x, pool, slots)).join('')
  +   '</div>'
  +   '<div class="am-col">'
  +     '<div class="am-colhead"><h3>我的模型库</h3><span class="cnt">支持拖拽绑定</span></div>'
  +     amPoolHtml(pool, 'text')
  +     amPoolHtml(pool, 'vision')
  +   '</div>'
  + '</div>', 'l0');
}

/**
 * 规则配置 › 隐私保护
 * 文案来自设计稿。总开关已删除：内容取证是基础能力，仅保留「永不截图的程序」名单。
 */
function privacyCardHtml(){
  return cfgShell('privacy', '<div class="pv-cards">'
  + '<section class="pv-card">'
  +   '<h2><span class="pv-info">i</span>内容读取与数据说明</h2>'
  +   '<ol class="pv-ol">'
  +     '<li>Foxus 需要读取窗口内容，以识别仅凭进程名称和窗口标题无法确定的使用场景；这是保证内容判定正常运行的必要能力，不提供关闭选项。</li>'
  +     '<li>读取的内容仅在本机与用户配置的 AI 模型服务之间传输。</li>'
  +     '<li>对于银行客户端、支付工具、密码管理器及其他包含个人敏感信息的程序，可将其加入下方「永不截图的程序」名单。</li>'
  +     '<li>启动时及定期执行更新检查时，Foxus 会读取官网公开的版本号。该请求不包含使用记录、配置信息或 API 密钥。</li>'
  +   '</ol>'
  + '</section>'
  + '<section class="pv-card">'
  +   '<div class="pv-cardhd">'
  +     '<div><h2>永不截图的程序</h2>'
  +       '<p class="pv-desc">名单中的程序将仅依据进程名称和窗口标题进行判定；此设置可能降低名单内程序的判定准确度；仅适用于桌面程序，不影响浏览器扩展对网页内容的读取。</p></div>'
  +     '<button type="button" class="pv-add" id="pvAddBtn">+ 添加</button>'
  +   '</div>'
  +   '<div class="pv-listbox">'
  +     '<div class="pv-empty" id="pvEmpty">'
  +       '<span class="pv-emptyico"><svg class="icon lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M8 10h8M8 14h5"></path></svg></span>'
  +       '<div class="pv-emptyt">暂无排除程序</div>'
  +       '<div class="pv-emptyd">添加程序后，将排除其屏幕截图及窗口内容读取</div>'
  +     '</div>'
  +     '<ul class="pv-rows" id="pvRows" hidden></ul>'
  +   '</div>'
  +   '</section>'
  + '</div>',
      '<div class="pv-foot">'
  +     '<div class="pv-status" id="pvStatus" role="status" aria-live="polite">已保存排除程序：0</div>'
  +     '<div class="pv-actions">'
  +       '<button type="button" class="pv-discard" id="pvDiscard" hidden>取消</button>'
  +       '<button type="button" class="pv-save" id="pvSave">保存</button>'
  +     '</div>'
  +   '</div>');
}

// ── 交互 ─────────────────────────────────────────────────────────────
// wireModelPage 由 API 密钥页调用，缺失时切换页面会报 ReferenceError。
function wireModelPage(){
  const box = $('v2setApi');
  if(!box) return;

  box.onclick = async e => {
    // 未定价提醒条 → 用量与限额 › 模型定价规则
    const gp = e.target.closest('[data-go-pricing]');
    if(gp){
      VU_PRICING_MODE = true;
      VU_LIMIT_MODE = false;
      VU_PRICING_READY = false;
      v2Go('usage');
      return;
    }
    const add = e.target.closest('[data-add]');
    if(add){ openModelDialog(add.dataset.add); return; }
    const ed = e.target.closest('[data-edit]');
    if(ed){ openModelDialog(null, ed.dataset.edit); return; }
    const del = e.target.closest('[data-delmodel]');
    if(del){ await deleteModel(del.dataset.delmodel); return; }
    const ub = e.target.closest('[data-unbind]');
    if(ub){ await unbindSlot(ub.dataset.unbind); return; }
    const drop = e.target.closest('[data-slot]');
    if(drop){ openQuickAssign(drop.dataset.slot); return; }
  };

  // 拖拽绑定
  for(const card of box.querySelectorAll('.am-card')){
    card.addEventListener('dragstart', ev => {
      // 无效模型禁止拖到节点上。
      if(card.classList.contains('invalid')){ ev.preventDefault(); return; }
      ev.dataTransfer.setData('text/plain', card.dataset.model);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
  }
  for(const zone of box.querySelectorAll('[data-slot]')){
    zone.addEventListener('dragover', ev => { ev.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', async ev => {
      ev.preventDefault();
      zone.classList.remove('over');
      await bindModel(zone.dataset.slot, ev.dataTransfer.getData('text/plain'));
    });
  }

  // 「清空 AI 缓存」按钮与其接口已下线。要强制重命名请手动删除
  // observers/day/window-names/<日期>.json。
}

// ── 状态与渲染 ───────────────────────────────────────────────────────
let PV_DRAFT = [];
let PV_SAVED = [];

function pvNorm(v){ return String(v == null ? '' : v).trim().toLowerCase().replace(/\.exe$/, ''); }

function pvStatus(text, tone){
  const el = $('pvStatus');
  if(!el) return;
  el.textContent = text;
  el.className = 'pv-status' + (tone ? ' ' + tone : '');
}

function pvDirty(){
  if(PV_DRAFT.length !== PV_SAVED.length) return true;
  const a = PV_DRAFT.map(x => pvNorm(x.processName)).sort().join('\n');
  const b = PV_SAVED.map(x => pvNorm(x.processName)).sort().join('\n');
  return a !== b;
}

function pvRefreshStatus(){
  if(pvDirty()){
    pvStatus('有未保存的修改（当前名单 ' + PV_DRAFT.length + ' 项）', 'warn');
  }else if(PV_SAVED.length === 0){
    pvStatus('已保存排除程序：0', '');
  }else{
    pvStatus('当前已保存：共 ' + PV_SAVED.length + ' 个排除程序', 'ok');
  }
  const d = $('pvDiscard');
  if(d) d.hidden = !pvDirty();
  // 无改动时「保存」置灰，与全站 saveGate 约定一致。
  const s = $('pvSave');
  if(s) s.disabled = !pvDirty();
}

function pvRender(){
  const rows = $('pvRows'), empty = $('pvEmpty');
  if(!rows || !empty) return;
  empty.hidden = PV_DRAFT.length > 0;
  rows.hidden = PV_DRAFT.length === 0;
  rows.innerHTML = PV_DRAFT.map((x, i) =>
      '<li><div class="pv-rowl"><span class="pv-proc">' + esc(x.processName) + '</span>'
    +   '<span class="pv-badge">' + esc(x.sourceLabel || '桌面进程') + '</span></div>'
    +   '<button type="button" class="pv-remove" data-pvrm="' + i + '">移除</button></li>'
  ).join('');
  for(const b of rows.querySelectorAll('[data-pvrm]')){
    b.onclick = () => { PV_DRAFT.splice(Number(b.dataset.pvrm), 1); pvRender(); };
  }
  pvRefreshStatus();
}

function pvAppend(name, sourceLabel){
  const raw = String(name || '').trim();
  if(!raw) return false;
  if(PV_DRAFT.some(x => pvNorm(x.processName) === pvNorm(raw))) return false;
  PV_DRAFT.push({ processName: raw, sourceLabel: sourceLabel || '桌面进程' });
  return true;
}

function pvOpenPicker(){
  openProcModal({
    mode: 'capture',
    selected: new Set(PV_DRAFT.map(x => pvNorm(x.processName))),
    onPick(app){
      if(pvAppend(app, '桌面进程')) pvRender();
    },
  });
}

// ── 接线 ─────────────────────────────────────────────────────────────
function wirePrivacyPage(root){
  const scope = root || document;
  if(!scope.querySelector || !scope.querySelector('#pvSave')) return;

  PV_SAVED = String((SETTINGS && SETTINGS.captureDeny) || '')
    .split('\n').map(x => String(x || '').trim()).filter(Boolean)
    .map(name => ({ processName: name, sourceLabel: '桌面进程' }));
  PV_DRAFT = PV_SAVED.map(x => ({ ...x }));
  pvRender();

  $('pvAddBtn').onclick = pvOpenPicker;

  $('pvDiscard').onclick = () => {
    PV_DRAFT = PV_SAVED.map(x => ({ ...x }));
    pvRender();
    pvStatus('已放弃未保存的修改', '');
  };

  $('pvSave').onclick = async () => {
    const btn = $('pvSave');
    btn.disabled = true;
    try{
      SETTINGS = await getJson('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captureDeny: PV_DRAFT.map(x => x.processName).join('\n') }),
      });
      PV_SAVED = PV_DRAFT.map(x => ({ ...x }));
      pvRender();
      pvStatus(PV_SAVED.length === 0
        ? '保存成功：当前无排除程序'
        : '保存成功：已生效 ' + PV_SAVED.length + ' 个排除程序', 'ok');
    }catch(e){
      pvStatus(e.message, 'err');
    }
    btn.disabled = !pvDirty();
  };
}

/** 保存模型池 / 槽位，然后重画这一页。 */
async function amSaveSettings(patch){
  const j = await getJson('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  // 后端对模型库有两条约束（昵称必填、型号与密钥不可重复），违反时返回 400 与 error。
  if(j && j.error) throw new Error(j.error);
  SETTINGS = j;
  await renderV2Settings('api');
  // 立即重算引导状态，不等下一轮 1 秒轮询。
  if(typeof guideTick === 'function') guideTick();
}

async function bindModel(slotKey, modelId){
  const slot = AM_SLOTS.find(x => x.key === slotKey);
  const m = (SETTINGS.modelPool || []).find(x => x.id === modelId);
  if(!slot || !m) return;
  // 无效模型禁止绑定到节点。
  if(m.invalid === true){
    amToast('绑定失败：' + AM_MODEL_INVALID_MSG, 'err');
    return;
  }
  if(slot.type === 'vision' && m.type !== 'vision'){
    amToast('「读图」节点仅支持识图模型', 'err');
    return;
  }
  const slots = { ...(SETTINGS.modelSlots || {}), [slotKey]: modelId };
  try{
    await amSaveSettings({ modelSlots: slots });
    amToast('已将「' + (m.nick || m.name) + '」绑定至 ' + slot.name);
  }catch(e){ amToast('绑定失败：' + e.message, 'err'); }
}

async function unbindSlot(slotKey){
  const slot = AM_SLOTS.find(x => x.key === slotKey);
  if(!slot) return;
  const ok = await askDanger({
    title: '解除「' + slot.name + '」的绑定？', ok: '解除绑定',
    body: slotKey === 'summarizer'
      ? '解除后，判块停止运行，地址、型号及密钥均被清空，直至重新绑定模型。模型库条目不受影响。'
      : slotKey === 'browser'
        ? '解除后，浏览器扩展停止使用该模型，扩展中的地址、型号及密钥均被清空。模型库条目不受影响。'
        : slotKey === 'desktop'
          ? '解除后，窗口判定停止运行，地址、型号及密钥均被清空。模型库条目不受影响。'
          : '解除后，读图节点停止使用独立模型，地址、型号及密钥均被清空。模型库条目不受影响。',
  });
  if(!ok) return;
  const slots = { ...(SETTINGS.modelSlots || {}), [slotKey]: '' };
  try{ await amSaveSettings({ modelSlots: slots }); amToast('已解除绑定'); }
  catch(e){ amToast('解绑失败：' + e.message, 'err'); }
}

async function deleteModel(id){
  const m = (SETTINGS.modelPool || []).find(x => x.id === id);
  if(!m) return;
  const ok = await askDanger({
    title: '确认删除模型「' + (m.nick || m.name || '未命名') + '」？', ok: '删除',
    body: '删除后，该模型将从模型库中移除，<b>关联槽位将同步解绑</b>。'
      + '相关地址、型号与密钥一并清空，之后不再使用。',
  });
  if(!ok) return;
  const pool = (SETTINGS.modelPool || []).filter(x => x.id !== id);
  const slots = { ...(SETTINGS.modelSlots || {}) };
  for(const k of Object.keys(slots)) if(slots[k] === id) slots[k] = '';
  try{
    await amSaveSettings({ modelPool: pool, modelSlots: slots });
    amToast('已删除模型');
  }catch(e){ amToast('删除失败：' + e.message, 'err'); }
}

/** 新增 / 编辑模型的弹窗。 */
function openModelDialog(type, editId){
  const list = (SETTINGS && SETTINGS.modelPool) || [];
  const editing = !!editId;
  const m = editing ? list.find(x => x.id === editId) : null;
  const t = editing ? m.type : (type === 'vision' ? 'vision' : 'text');
  $('amModal') && $('amModal').remove();
  const el = document.createElement('div');
  el.className = 'vp-mask';
  el.id = 'amModal';
  el.innerHTML = '<div class="vp-dlg" style="width:min(470px,100%)">'
    + '<div class="vp-top"><div><h3>' + (editing ? '编辑' : '配置') + (t === 'vision' ? '识图' : '文本') + '模型</h3>'
    +   '<p>此处配置的接口地址与模型型号将应用于当前绑定的处理节点。</p></div></div>'
    + '<div class="vp-body">'
    +   '<div class="vp-sec"><h4>连接信息</h4>'
    +     '<div class="vp-fld"><label>模型昵称<span class="req">*</span></label>'
    +       '<input id="amNick" placeholder="例如：主模型、桌面专用、备用模型"'
    +       ' value="' + esc(m ? (m.nick || '') : '') + '">'
    +       '<span class="vp-err" id="amErrNick" hidden></span>'
    +       '<span class="hint">同一模型可配置多个密钥，以昵称区分；模型库不允许重复配置</span></div>'
    +     '<div class="vp-fld" style="margin-top:10px"><label>接口地址（Base URL）<span class="req">*</span></label>'
    +       '<input id="amUrl" placeholder="例如：https://api.deepseek.com" value="' + esc(m ? m.url : '') + '">'
    +       '<span class="vp-err" id="amErrUrl" hidden></span></div>'
    +     '<div class="vp-fld" style="margin-top:10px"><label>模型型号（Model Version）<span class="req">*</span></label>'
    +       '<input id="amName" placeholder="例如：deepseek-flash" value="' + esc(m ? m.name : '') + '">'
    +       '<span class="vp-err" id="amErrName" hidden></span></div>'
    +     '<div class="vp-fld" style="margin-top:10px"><label>API 密钥<span class="req">*</span></label>'
    +       '<div style="display:flex;gap:8px;align-items:stretch">'
    +         '<input type="text" id="amKey" autocomplete="off" spellcheck="false"'
    +           (m && m.keyMasked
                  ? ' value="' + esc(m.keyMasked) + '" readonly'
                  : ' placeholder="例如：sk-..."')
    +         ' style="flex:1">'
    +         (m && m.keyMasked ? '<button class="vp-btn mini" id="amKeyChange">更换</button>' : '')
    +       '</div>'
    +       '<span class="vp-err" id="amErrKey" hidden></span>'
    +       '<span class="hint" id="amKeyMsg">'
    +         (m && m.keyMasked ? '已配置的密钥仅显示首尾，不可复制；如需更换请点「换」' : '') + '</span></div>'
    +   '</div>'
    + '</div>'
    + '<div class="vp-foot">'
    +   '<button class="vp-btn" id="amCancel">取消</button>'
    +   '<button class="vp-btn primary" id="amSave">保存</button></div>'
    + '</div>';
  document.body.appendChild(el);
  const close = () => el.remove();
  const initial = { amNick: $('amNick').value, amUrl: $('amUrl').value,
    amName: $('amName').value, amKey: $('amKey').value };
  const amComplete = () => !!($('amNick').value.trim() && $('amUrl').value.trim()
    && $('amName').value.trim() && $('amKey').value.trim());
  const amDirty = () => ['amNick', 'amUrl', 'amName', 'amKey']
    .some(id => $(id).value !== initial[id]);
  let tipTimer = 0;
  const amTip = (text, ms = 2000) => {
    const dlg = el.querySelector('.vp-dlg');
    if(!dlg) return;
    let tip = dlg.querySelector('.vp-tip');
    if(!tip){ tip = document.createElement('div'); tip.className = 'vp-tip'; dlg.appendChild(tip); }
    tip.textContent = text;
    tip.classList.add('on');
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => tip.classList.remove('on'), ms);
  };
  // 未修改时直接关闭；已修改时弹出二次确认。
  // 边框闪烁与「更改尚未保存」气泡作为确认框背后的状态提示。
  let closeAsk = false;
  const tryClose = async () => {
    if(closeAsk) return;
    if(!amDirty()){ close(); return; }
    const dlg = el.querySelector('.vp-dlg');
    if(dlg){
      dlg.classList.remove('vp-flash');
      void dlg.offsetWidth;
      dlg.classList.add('vp-flash');
      dlg.addEventListener('animationend', () => dlg.classList.remove('vp-flash'), { once: true });
    }
    amTip(amComplete() ? '更改尚未保存' : '尚未完成所有必填字段');
    closeAsk = true;
    const leave = await askDanger({
      title: '放弃未保存的更改？',
      body: '当前修改尚未保存，关闭后将丢失本次更改。',
      ok: '放弃更改', cancel: '继续编辑', danger: true,
    });
    closeAsk = false;
    if(leave) close();
  };
  el.addEventListener('click', e => { if(e.target === el) tryClose(); });
  $('amCancel').onclick = tryClose;
  // 必填项未填齐时「保存」保持置灰。
  const AM_FIELD_ASCII = /^[\x21-\x7E]+$/;
  const amIsHttpUrl = v => {
    try{ const u = new URL(String(v || '')); return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname; }
    catch{ return false; }
  };
  const AM_ERR_OF = { amNick: 'amErrNick', amUrl: 'amErrUrl', amName: 'amErrName', amKey: 'amErrKey' };
  const amFieldErr = (id, errId, msg) => {
    const inp = $(id), box = $(errId);
    if(inp) inp.classList.toggle('err', !!msg);
    if(box){ box.textContent = msg || ''; box.hidden = !msg; }
  };
  const amClearField = id => {
    const inp = $(id);
    if(inp) inp.classList.remove('err');
    const box = $(AM_ERR_OF[id]);
    if(box){ box.textContent = ''; box.hidden = true; }
  };
  /** 逐字段校验；返回 false 时错误已写在各自输入框下方。规则与服务端 modelConfigIssue 一致。 */
  const amValidate = () => {
    const nick = $('amNick').value.trim();
    const url = $('amUrl').value.trim();
    const name = $('amName').value.trim();
    const key = $('amKey').readOnly ? '' : $('amKey').value.trim();
    const errs = {
      amNick: nick ? '' : '模型昵称必填（用于区分同型号的不同密钥）',
      amUrl: amIsHttpUrl(url) ? '' : '接口地址须以 http:// 或 https:// 开头。',
      amName: (name && AM_FIELD_ASCII.test(name)) ? '' : '模型型号须为非空 ASCII 字符。',
      amKey: $('amKey').readOnly ? '' : ((!editing && !key) || (key && !AM_FIELD_ASCII.test(key))
        ? 'API 密钥不能为空，且仅支持 ASCII 可打印字符。' : ''),
    };
    let ok = true;
    for(const id of Object.keys(AM_ERR_OF)){
      if(errs[id]) ok = false;
      amFieldErr(id, AM_ERR_OF[id], errs[id]);
    }
    return ok;
  };
  const amRefresh = () => { $('amSave').disabled = !amComplete(); };
  for(const id of ['amNick', 'amUrl', 'amName', 'amKey']){
    $(id).addEventListener('input', () => { amRefresh(); amClearField(id); });
  }
  amRefresh();
  // 密钥栏：已配置时将掩码填入输入框作为默认值，避免误认为未配置。
  // 掩码不是真实密钥，但仍拦截复制操作。
  const keyEl = $('amKey');
  if(keyEl){
    const sayNo = e => {
      e.preventDefault();
      const msg = $('amKeyMsg');
      if(!msg) return;
      msg.textContent = '密钥不可复制';
      msg.style.color = 'var(--bad)';
      setTimeout(() => {
        if(msg.textContent !== '密钥不可复制') return;
        msg.textContent = keyEl.readOnly ? '已配置的密钥仅显示首尾，不可复制；如需更换请点「换」' : '';
        msg.style.color = '';
      }, 2000);
    };
    for(const ev of ['copy', 'cut', 'contextmenu']) keyEl.addEventListener(ev, sayNo);
    const ch = $('amKeyChange');
    if(ch) ch.onclick = () => {
      keyEl.readOnly = false;
      keyEl.type = 'password';
      keyEl.value = '';
      keyEl.placeholder = '例如：sk-...';
      const msg = $('amKeyMsg');
      if(msg) { msg.textContent = ''; msg.style.color = ''; }
      amRefresh();
      keyEl.focus();
    };
  }
  $('amSave').onclick = async () => {
    const nick = $('amNick').value.trim();
    const url = $('amUrl').value.trim();
    const name = $('amName').value.trim();
    // 只读状态表示输入框内容为掩码、不修改密钥；点击「更换」后变为可编辑。
    const key = $('amKey').readOnly ? '' : $('amKey').value.trim();
    if(!amValidate()) return;
    const pool = ((SETTINGS && SETTINGS.modelPool) || []).slice();
    const modelId = editing ? editId : ('m-' + Date.now());
    if(editing){
      const i = pool.findIndex(x => x.id === editId);
      if(i < 0){ amTip('该模型已不存在，请刷新页面', 6000); return; }
      pool[i] = { ...pool[i], nick, name, url, key };      // key 为空表示保留旧值
    } else {
      pool.push({ id: modelId, type: t, nick, name, url, key });
    }
    try{
      await amSaveSettings({ modelPool: pool });
      close();
      amToast(editing ? '已更新模型' : '已添加模型');
    }catch(e){ amTip('保存失败：' + e.message, 6000); }
  };
}

/** 点一个空槽位：从库里挑一个同类型的模型。 */
function openQuickAssign(slotKey){
  const slot = AM_SLOTS.find(x => x.key === slotKey);
  if(!slot) return;
  const list = ((SETTINGS && SETTINGS.modelPool) || [])
    .filter(m => (slot.type === 'vision' ? m.type === 'vision' : true) && !m.invalid);
  $('amPick') && $('amPick').remove();
  const el = document.createElement('div');
  el.className = 'vp-mask';
  el.id = 'amPick';
  el.innerHTML = '<div class="vp-dlg" style="width:min(400px,100%)">'
    + '<div class="vp-top"><div><h3>为「' + slot.name + '」选择模型</h3>'
    +   '<p>' + (slot.type === 'vision' ? '该节点仅支持识图模型。' : '该节点支持全部文本模型。') + '</p></div>'
    +   '<button class="vp-btn" id="pkClose">关闭</button></div>'
    + '<div class="vp-body">'
    + (list.length
        ? '<div class="am-list">' + list.map(m =>
            '<div class="am-pick" data-pick="' + esc(m.id) + '">'
            + '<span class="ic" style="width:24px;text-align:center">' + (m.type === 'vision' ? '◉' : '◐') + '</span>'
            + '<div style="min-width:0"><b>' + esc(m.nick || m.name) + '</b>'
            + '<span>' + esc(m.name) + ' · ' + esc(m.url) + '</span></div></div>').join('')
          + '</div>'
        : '<div class="am-empty">暂无可绑定的' + (slot.type === 'vision' ? '识图' : '文本') + '模型，请点「+」添加</div>')
    + '</div></div>';
  document.body.appendChild(el);
  const close = () => el.remove();
  el.addEventListener('click', e => { if(e.target === el) close(); });
  $('pkClose').onclick = close;
  const add = $('pkAdd');
  if(add) add.onclick = () => { close(); openModelDialog(slot.type); };
  el.addEventListener('click', async e => {
    const p = e.target.closest('[data-pick]');
    if(!p) return;
    close();
    await bindModel(slotKey, p.dataset.pick);
  });
}

// 窗口判定的用量明细：与记录端用量表同一套样式与列，仅统计 window 用途。
// 三档分别列出：
//   类别判定 = 按进程名查询软件类别（每个程序每月一次，调用量最小）
//   标题判定 = 仅依据标题调用模型（成本低、调用量大）
//   内容判定 = 标题判定不确定时补充证据（抓屏或读取控件树）后再次判定
//   历史未拆分 = 早期三档合并记录的数值，无法拆分，且不再增长
//   申诉·文字 / 申诉·图片 = 两种申诉各自调用模型的次数（带图按图片计费）
//   抽样·文字 = 抽样判定中读出文字的调用（抓屏或读屏后交由普通模型）
//   抽样·图片 = 抽样判定中无文字的调用（整图交由读图模型，成本最高）
// 四列两两配对、互不重叠：申诉两列为人工申诉，抽样两列为系统主动抽样。
// 读图日限额按跨列之和计算：抽样·图片 + 申诉·图片，两处均按图片计费。
// OCR 为本机操作（不产生费用、不计入 AI 调用），单独一列记录抓屏次数。
function winUsageHtml(){
  const days = (USAGE && USAGE.days) || [];
  // 不过滤当日未调用的行，保留完整历史天数，避免误认为未记录。
  const rows = days;
  if(!rows.length){
    return '<div class="hint" style="margin:10px 0">'
      + '这一档还没调用过。'
      + '（按用途分开记账是 2026-09-28 才开始的，之前那些混在总数里，看不出归属。）'
      + '</div>';
  }
  // 失败次数仅在存在失败时附加显示。
  const cell = (c, f) => c + (f ? ' <span style="color:#c0392b">失败 ' + f + '</span>' : '');
  const sum = { coarse: 0, title: 0, deepen: 0, appealT: 0, apxImg: 0,
                sample: 0, vision: 0, cost: 0 };
  const th = 'padding:4px 0';
  let h = '<div class="hint" style="margin:14px 0 6px">'
    + '只记次数和 token 数，不记内容、不记窗口标题 —— 统计本身不该变成一个隐私问题。'
    + '「估算花费」只算 Desktop Observer 这一摊（不含 Day 的判块和浏览器扩展的网页判定）。'
    + '</div>'
    + '<table style="width:100%; border-collapse:collapse; font-size:var(--t-3)">'
    + '<tr style="text-align:left; color:var(--dim2)">'
    + '<th style="' + th + '">日期</th>'
    + '<th>类别判定</th><th>标题判定</th><th>内容判定</th>'
    + '<th>申诉·文字</th><th>申诉·图片</th>'
    + '<th>抽样·文字</th><th>抽样·图片</th>'
    + '<th>估算花费</th></tr>';
  for(const d of rows){
    const sample = d.sample.calls + d.vision.calls;      // 抽样判定的总次数
    const sFail  = d.sample.failed + d.vision.failed;
    // 该花费仅计算 Desktop Observer 的六项：类别判定、标题判定、内容判定、
    // 历史未拆分、抽样、读图。Day 判块与网页判定分别独立记账，不并入。
    const cost = d.coarse.cost + d.title.cost + d.deepen.cost + d.legacy.cost
               + d.sample.cost + d.vision.cost;
    sum.coarse += d.coarse.calls; sum.title += d.title.calls; sum.deepen += d.deepen.calls;
    sum.appealT += (d.appealT ? d.appealT.calls : 0);
    sum.apxImg  += (d.apxImg ? d.apxImg.calls : 0);
    sum.sample += sample; sum.vision += d.vision.calls;
    sum.cost += cost;
    h += '<tr style="border-top:1px solid var(--line)">'
      + '<td style="padding:5px 0">' + esc(d.day) + '</td>'
      + '<td>' + cell(d.coarse.calls, d.coarse.failed) + '</td>'
      + '<td>' + cell(d.title.calls, d.title.failed) + '</td>'
      + '<td>' + cell(d.deepen.calls, d.deepen.failed) + '</td>'
      + '<td>' + (d.appealT && d.appealT.calls
          ? d.appealT.calls + ' 次' : '<span class="hint">—</span>') + '</td>'
      + '<td>' + (d.apxImg && d.apxImg.calls
          ? d.apxImg.calls + ' 次' : '<span class="hint">—</span>') + '</td>'
      + '<td>' + cell(sample, sFail) + '</td>'
      + '<td>' + d.vision.calls + '</td>'
      + '<td>¥' + cost.toFixed(4) + '</td></tr>';
  }
  h += '<tr style="border-top:1px solid var(--line); font-weight:600">'
    + '<td style="padding:5px 0">合计（最近 ' + rows.length + ' 天）</td>'
    + '<td>' + sum.coarse + '</td><td>' + sum.title + '</td><td>' + sum.deepen + '</td>'
    + '<td>' + sum.appealT + '</td><td>' + sum.apxImg + '</td>'
    + '<td>' + sum.sample + '</td><td>' + sum.vision + '</td>'
    + '<td>¥' + sum.cost.toFixed(4) + '</td></tr></table>';
  h += '<div class="hint" style="margin-top:6px">'
    + '<b>「申诉·文字」和「申诉·图片」</b>是两种申诉各调了几次模型；'
    + '两条「申诉限额」的判据是这两列之和。<br>'
    + '<b>「抽样·文字」和「抽样·图片」</b>是抽样判定那一趟的两条腿：'
    + '读出了文字走普通模型，一个字都没读出来（自绘窗口）才把整张图交给读图模型。<br>'
    + '<b>「读图日限额」管的是跨列之和</b>：抽样读图（「抽样·图片」）＋ '
    + '带截图的申诉（「申诉·图片」）—— 两处都按图片计费。'
    + '所以「抽样·图片」这一列只显示抽样那一半，它不等于读图限额已经用掉多少。'
    + '</div>';
  return h;
}

// 历史缓存表：整表与勾选操作（永久有效 / 删除）。
// 内容异议仅在拦截遮罩上发起，不在此处处理。
// 一条结论的来源分类：界面按该分类显示来源与颜色。
// 抽样（sample / vision）与深挖（content）均在看屏后判定，触发方式不同：
//   content = 新窗口判定不确定时补充内容；sample = 到点主动抽样一次；
//   vision = 抽样时未读出文字，使用读图模型。
// 网页判定（page 系列）由浏览器扩展上报：
//   规则 = 域名白名单 / 黑名单 / 实时流名单；AI = 将页面内容交由模型判定。
// 名称中的「判定 / 判断」两套词分别对应：判据来源列表示结论来自何处，
// 用量账列表示对应的调用路径。
/**
 * 「本次依据 / 判据来源」列各取值的含义，仅此一份。
 * 表头问号弹窗与单元格悬停提示共用该表，避免两处文案漂移。
 */
const SRC_HELP = [
  // 一个概念只出现一次，多个旧码共用同一显示名。
  // 新行写入 basis 七组（user / builtin / rule / cache / ai / fallback / pending）。
  { vs: ['user', 'allow', 'block', 'release'], name: '用户设定',
    why: '用户名单配置、主动放行及申诉采纳' },
  { vs: ['builtin'], name: '内置规则',
    why: 'Foxus 自身、微信主窗口及浮层、朋友圈、小程序、安装卸载、休眠、本地文件' },
  { vs: ['rule'], name: '站点与程序规则',
    why: '站点类别、程序类别、工具站、直播、无目的信息流浏览' },
  { vs: ['cache'], name: '缓存结论',
    why: '复用已有 AI 分数或程序类别结果，包括系统软件、微信身份基线' },
  { vs: ['ai'], name: '模型判定',
    why: '本次调用模型并获得有效结论' },
  { vs: ['fallback'], name: '无结论',
    why: '判定结果不可用，包括置信度不足、无内容、无主题、模型调用失败' },
  { vs: ['pending', 'none'], name: '等待结论',
    why: '判定请求已提交，尚未获得结果；等待期间按放行处理' },
  { vs: ['page'], name: '网页判定（插件）',
    why: '浏览器扩展上报的网页判定结果' },
];
/** 记录的决策依据：新行取 basis，缺失时返回空串。 */
function basisOf(d){
  return String((d && d.basis) || '');
}
const BY_HELP = [
  { vs: ['title'], name: '标题判定',
    why: '仅依据窗口标题调用模型判定' },
  { vs: ['content'], name: '内容判定',
    why: '标题判定置信度不足，补充截图或控件树信息后重新判定' },
  { vs: ['sample'], name: '抽样判定·文字',
    why: '主动抽样，将截图识别出的文字提交普通模型判定' },
  { vs: ['vision'], name: '抽样判定·读图',
    why: '未识别到有效屏幕文字，将完整截图提交读图模型判定' },
  { vs: ['coarse'], name: '程序类别判定',
    why: '根据进程名识别程序类别' },
  { vs: ['user'], name: '申诉裁决',
    why: '经用户申诉及模型裁决采纳后形成' },
  { vs: ['page-rule', 'whitelist'], name: '网页名单命中',
    why: '命中网页白名单、黑名单或实时流名单' },
  { vs: ['page-ai'], name: '网页模型判定',
    why: '浏览器扩展提取网页内容并提交模型判定' },
  { vs: ['tool-site'], name: '工具站免判',
    why: '命中已确认的工具站名单，免于正文提取及模型调用' },
  { vs: ['site-reuse'], name: '同站降频复用',
    why: '同站连续低分放行时，每 5 次调用 1 次模型，其余复用已有结论' },
];
/** 取某一档（`v` 或 `vs` 里的任一个码）。 */
function helpEntry(list, v){
  return list.find(x => x.v === v || (Array.isArray(x.vs) && x.vs.includes(v))) || null;
}
/** 取某一档的中文名，无匹配时返回空串。 */
function helpName(list, v){ const h = helpEntry(list, v); return h ? h.name : ''; }
/** 取某一档的说明（悬停提示与问号弹窗共用）。 */
function helpWhy(list, v){ const h = helpEntry(list, v); return h ? h.why : ''; }

// basisWhy（细码）→ 结论来源的 10 档之一；无法识别时返回空，界面显示「—」。
// 白 / 黑名单、内置规则、缓存沿用属于决策依据而非结论来源，返回空。
const BY_WHY_OF = {
  'ai-win-title': 'title', 'ai-win-content': 'content', 'ai-win-sample': 'sample',
  'ai-win-vision': 'vision', 'ai-win-coarse': 'coarse',
  'user-appeal': 'user', 'ai-page-content': 'page-ai',
  'rule-tool-site': 'tool-site', 'cache-site-revisit-throttle': 'site-reuse',
};
function byLabelOf(d, by){
  const bw = String((d && d.basisWhy) || '');
  const side = String((d && (d.evSide || d.evSrc)) || '');
  if (bw === 'user-whitelist' || bw === 'user-blacklist'
      || (bw === 'rule-live-stream' && side === 'page')) {
    if (side === 'page') return helpName(BY_HELP, 'page-rule');
    return String(by || '');        // 桌面白 / 黑名单：保留修改前的显示
  }
  const code = BY_WHY_OF[bw];
  if (code) return helpName(BY_HELP, code);
  // 其余旧取值（内置规则 / 站点类别 / 缓存沿用 / 无结论等）：
  // 新行 by 为中文细标签，旧行 by 为英文码；可识别时使用新表，否则原样显示。
  const named = helpName(BY_HELP, by);
  if (named) return named;
  return String(by || '');
}
// 「本次依据」= 本次拦截或放行由哪一档决定。
// 与「判据来源」列不同：
//   · 本次依据看 src —— 本次动作采用的档位（内置规则 / 用户名单 / 缓存结论 / 无结论）；
//   · 判据来源看 by —— 该结论本身的建立方式（标题判断 / 内容判定 / 抽样等）。
// 两列合并会导致同一行表达两件事，翻查历史时难以分辨。
function basisLabel(src){
  const n = helpName(SRC_HELP, src);
  return n || '<span class="hint">—</span>';
}

/** 列头问号按钮：点击打开说明弹窗（与悬停提示使用同一份内容）。 */
function qh(which){
  return ' <button class="qh" data-help="' + which + '"'
    + ' title="点开看这一列每个取值是什么意思">?</button>';
}
/** 问号弹窗内的说明表。先转义再还原加粗，顺序不可颠倒。 */
function helpBoxBody(list, intro){
  const em = t => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  return '<div class="hint" style="margin:0 0 8px">' + em(intro) + '</div>'
    + '<table style="width:100%; border-collapse:collapse; font-size:var(--t-3)">'
    + list.map(x => '<tr style="border-top:1px solid var(--line)">'
        + '<td style="padding:6px 10px 6px 0; vertical-align:top; white-space:nowrap; color:var(--fg)">'
        + esc(x.name) + '</td>'
        + '<td style="padding:6px 0; color:var(--dim)">' + em(x.why) + '</td></tr>').join('')
    + '</table>';
}
function basisColorOf(src){
  if(src === 'user') return 'var(--ok-text)';       // 用户意志：绿色（与放行同色）
  if(src === 'builtin') return 'var(--text2)';      // 内置身份规则
  if(src === 'ai') return 'var(--info)';            // 模型判定：蓝色（与「读过内容」同色）
  if(src === 'fallback') return 'var(--dim)';       // 无结论
  if(src === 'pending') return 'var(--dim)';        // 排队中
  if(src === 'allow') return 'var(--ok-text)';     // 白名单：绿色（放行）
  if(src === 'block') return 'var(--bad-text)';     // 黑名单：红色（拦截）
  if(src === 'cache') return 'var(--info)';     // 缓存命中：蓝色（与「读过内容」同档）
  if(src === 'release') return 'var(--warn-text)';   // 用户放行：黄色（与「用户申诉」同色，均为人工作出）
  if(src === 'rule')  return 'var(--text2)';
  if(src === 'page')  return 'var(--info)';
  return 'var(--dim)';
}
/** 该档位的具体含义，用于悬停提示（表头问号弹窗使用同一份内容）。 */
function basisTitle(src){
  return helpWhy(SRC_HELP, src);
}
function srcColorOf(by){
  if(by === 'content' || by === 'sample' || by === 'page-ai') return 'var(--info)'; // 读过内容：蓝色
  if(by === 'tool-site') return 'var(--ok-text)';
  if(by === 'site-reuse') return 'var(--ok-text)';                      // 同站采样复用：绿色（沿用放行结论，未调用 AI）
  if(by === 'user') return 'var(--warn-text)';                          // 人工纠错：黄色
  if(by === 'vision') return '#b06ce0';                        // 读图模型：紫色
  return 'var(--dim)';
}

// 类别（Identity 层：这是什么软件，来自粗缓存，粒度为进程名）。
// 决定策略：
//   娱乐 → 直接拦截（不看分数，且没有冷静期）
//   system → 永不拦截（用户已确认）
//   work / neutral → 均看 d/c 两道门槛（办公学习类同样会被拦截：
//     除白名单外，无论类别，判定 d/c 超标一律拦截）
// 三个中文名以术语表.md 为准：entertainment=娱乐 / work=办公学习 / neutral=中性软件。
// 不得写作「非娱乐」：该叫法与 Day Observer 的「工作（work）」易混
// （后者表示该时段从事正事，与软件类别不同）。
// 插件上报的网页行类别故意留空：该列表示软件类别，网页不是软件，
// 类别仅有「网页」一种，填入无额外信息。网页是否拦截由「判定」与「理由」列决定。
// @param pend 仅 system 使用：AI 判定为系统软件但未经用户确认。
//   两种状态行为相同（均不拦截），区别在责任归属：一种由用户确认，
//   一种为 AI 推测尚未复核。不标记时流水仅能从理由中分辨。
// 缓存管理 › 桌面缓存：类别列仅输出文字（catCellHtml），无 title 提示。
function catLabel(cat, pend, catBy){  // 在类别名后附加来源：
  // 「微信身份基线」由规则现算，「人工确认」由用户申诉确定，两者均不应显示为 AI 判定。
  const note = catBy === 'builtin' ? ' <span class="hint" style="font-size:var(--t-3)">（微信身份基线）</span>'
             : catBy === 'user'    ? ' <span class="hint" style="font-size:var(--t-3)">（人工确认）</span>'
             : '';
  if(cat === 'entertainment') return '<span style="color:var(--bad-text)">娱乐</span>' + note;
  if(cat === 'work') return '<span style="color:var(--ok-text)">办公学习</span>' + note;
  if(cat === 'system') return '<span style="color:var(--info)">系统'
    + (pend ? '（未确认）' : '') + '</span>' + note;
  if(cat === 'neutral') return '中性软件' + note;
  return '<span class="hint">—</span>';
}

/**
 * 运行日志「软件类别」单元格。
 * 两件事：
 *  ① 浏览器没有软件类别：其走网页判定，类别不适用。
 *     显示灰字「网页」，比一列「—」更易读。
 *  ② 该行当时未存类别（白名单 / 内置规则早退路径、旧数据）时，
 *     使用当前粗缓存兜底。
 */
function catCellHtml(d, cat, catBy){
  const app = String(d.app || '').toLowerCase().replace(/\.exe$/, '');
  if(/^(msedge|chrome|firefox|brave|opera|safari|360se|360chrome|qqbrowser|edge|chromium)$/.test(app)){
    return '<span class="hint">浏览器</span>';
  }
  // 该列仅保留四类：办公学习 / 娱乐 / 中性 / 浏览器。
  // 系统软件并入「中性」；未记录类别时按当前粗缓存归类。
  let c = cat;
  if(!c){
    const cur = (COARSE_LIST || []).find(x =>
      String(x.app || '').toLowerCase().replace(/\.exe$/, '') === app);
    c = cur && cur.cat ? cur.cat : '';
  }
  if(c === 'work') return '<span style="color:var(--ok-text)">办公学习</span>';
  if(c === 'entertainment') return '<span style="color:var(--bad-text)">娱乐</span>';
  if(c === 'neutral' || c === 'system') return '中性';
  return '<span class="hint">—</span>';
}

// 「缓存管理」页顶部的两层缓存有效期：
//   粗缓存（软件类别，按进程名）→ 自然时间，3 个月；
//   细缓存（当前活动，按窗口）→ 自然时间，24 小时，不按午夜清空。
/**
 * 读取数值设置，空值或非法值退回默认。
 * 不能写作 Number(v) || d：0 是合法值（不设门槛），0 || 20 会得到 20。
 */
const numOr = (v, d) => {
  if(v === undefined || v === null || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

// 「缓存管理」页交互：子 tab、勾选、永久有效 / 删除。
// 统一委托在 #dsPane 上：该区域每次切换都会重建，绑定内部元素会丢失。
/**
 * 一键免判 / 撤销免判。
 * 免判落点为设置页白名单（settings.json 的 desktopAllow），
 * 「已免判」状态按服务端返回的 inAllow 现算，不另存一份。
 * 结果消息存入 state.coarseMsg 而非直接写 DOM：表格整块重建，直接写入会丢失。
 */
async function exemptAllow(app, on){
  const say = (text, kind) => { state.coarseMsg = { text, kind: kind || '' }; };
  say(on ? '正在把「' + esc(app) + '」加进放行名单…' : '正在撤掉「' + esc(app) + '」的免判…');
  renderCachePage();
  try{
    const j = await getJson('/api/exempt-allow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app, on }),
    });
    if(j.error) throw new Error(j.error);
    // 必须接回服务端返回的整份设置：免判修改的是「黑白名单」页使用的 SETTINGS.desktopAllow。
    // 不接回时白名单页会显示旧快照。
    SETTINGS = j;
    // 不另写结果提示：确认弹窗已说明后果，操作完成以表格刷新为准。
  }catch(e){
    say('没成功：' + esc(e.message), 'err');
  }
  await loadWindowCache();
}

// root 可选：传入时委托挂载到该容器；缺省使用 Desktop 页的 #dsPane。同一容器仅绑定一次。
async function askCacheDelete(name){
  const safe = esc(name);
  return askDanger({
    title: '确认删除「' + name + '」？',
    body: '将移除「' + safe + '」对应的缓存记录，删除后不可恢复。',
    ok: '确认删除',
  });
}
async function askCacheDeleteBatch(n){
  return askDanger({
    title: '确认删除选中的 ' + n + ' 条缓存？',
    body: '将移除已选中的 ' + n + ' 条缓存记录，删除后不可恢复。',
    ok: '确认删除',
  });
}
function wireCachePage(root){
  const pane = root || $('dsPane');
  if(!pane || pane.dataset.ckWired) return;
  pane.dataset.ckWired = '1';

  pane.addEventListener('click', async e => {
    const t = e.target;

    // 「免判设置」入口已删除：门槛固定于 window-judge.mjs。

    // ── 缓存管理：桌面 / 浏览器两个顶层 tab ──
    const cv = t.closest && t.closest('[data-cview]');
    if(cv){
      state.cacheView = cv.dataset.cview;
      state.cacheQ = '';
      state.ck2Match = '';
      state.bSel = new Set();
      await rulesCache(pane);
      return;
    }
    // 浏览器缓存的两个子 tab
    const bt = t.closest && t.closest('[data-bctab]');
    if(bt){
      state.bcacheTab = bt.dataset.bctab;
      state.cacheQ = '';
      state.ck2Match = '';
      const bb = $('browserCache');
      if(bb) bb.innerHTML = browserCacheHtml();
      return;
    }
    // 浏览器缓存的勾选与删除
    if(t.classList && t.classList.contains('bcpick')){
      if(!state.bSel) state.bSel = new Set();
      const id = t.dataset.bid || '';
      if(t.checked) state.bSel.add(id); else state.bSel.delete(id);
      const which = id.startsWith('v|') ? 'verdict' : 'site';
      const btn = pane.querySelector('[data-bcdel="' + which + '"]');
      if(btn){
        const n = [...state.bSel].filter(x => x.startsWith(which === 'verdict' ? 'v|' : 's|')).length;
        btn.textContent = '批量删除' + (n ? ' (' + n + ')' : '');
        btn.disabled = !n;
      }
      return;
    }
    const bd = t.closest && t.closest('[data-bcdel]');
    if(bd){ await bcDeleteSelected(bd.dataset.bcdel); return; }
    // 单条删除（页面结论 / 站点属性）
    const bs = t.closest && t.closest('[data-bcsingle]');
    if(bs){ await bcDeleteSingle(bs.dataset.bcsingle); return; }
    // 浏览器缓存的全选（只看这一屏）
    if(t.id === 'bcAll'){
      if(!state.bSel) state.bSel = new Set();
      const vis = (state.bcacheTab || 'site') === 'verdict' ? BC_VERDICT_VISIBLE : BC_SITE_VISIBLE;
      for(const id of vis){ if(t.checked) state.bSel.add(id); else state.bSel.delete(id); }
      const bb = $('browserCache');
      if(bb) bb.innerHTML = browserCacheHtml();
      return;
    }
    // 应用级缓存：勾选 / 全选 / 批量删除
    if(t.classList && t.classList.contains('ck2app')){
      if(!state.coarseSel) state.coarseSel = new Set();
      const app = t.dataset.app || '';
      if(t.checked) state.coarseSel.add(app); else state.coarseSel.delete(app);
      const b = $('ck2DelCoarse');
      if(b){
        b.textContent = '批量删除' + (state.coarseSel.size ? ' (' + state.coarseSel.size + ')' : '');
        b.disabled = !state.coarseSel.size;
      }
      return;
    }
    if(t.id === 'ck2AllCoarse'){
      if(!state.coarseSel) state.coarseSel = new Set();
      for(const app of COARSE_VISIBLE){
        if(t.checked) state.coarseSel.add(app); else state.coarseSel.delete(app);
      }
      renderCachePage();
      return;
    }
    if(t.id === 'ck2DelCoarse'){
      const apps = [...(state.coarseSel || [])];
      if(!apps.length) return;
      if(!await askCacheDeleteBatch(apps.length)) return;
      await postJson('/api/coarse-delete', { apps });
      state.coarseSel.clear();
      await loadWindowCache();
      return;
    }
    // 内容级缓存：单条永久有效 / 删除（两个方向均先确认）。
    if(t.classList && (t.classList.contains('ck2pin') || t.classList.contains('ck2unpin'))){
      const x = (FINE_ROWS || [])[Number(t.dataset.i)];
      if(!x || !x.key) return;
      const pin = t.classList.contains('ck2pin');
      const name = x.title || x.app || '';
      const ok = await askDanger(pin ? {
        title: '将「' + name + '」设置为永久有效？',
        body: '此窗口将不再调用模型。可随时取消。',
        ok: '设置为永久有效',
      } : {
        title: '取消「' + name + '」的永久有效？',
        body: '恢复系统有效期管理，到期后窗口将被重新判定。',
        ok: '取消永久有效',
      });
      if(!ok) return;
      await postKeys('/api/cache-pin', [x.key], { pin });
      await loadWindowCache();
      return;
    }
    if(t.classList && t.classList.contains('ck2del')){
      const x = (FINE_ROWS || [])[Number(t.dataset.i)];
      if(!x || !x.key) return;
      if(!await askCacheDelete(x.title || x.app || '')) return;
      await postKeys('/api/cache-delete', [x.key]);
      await loadWindowCache();
      return;
    }
    // 工具站候选提示条（规则配置与缓存管理 › 站点属性两处共用）。
    const tso = t.closest && t.closest('[data-tsopen]');
    if(tso){ openToolSiteDialog(tso.dataset.tsopen); return; }

    // 两个水平 tab（粗缓存 / 细缓存）
    const tabBtn = t.closest && t.closest('[data-ck]');
    if(tabBtn){ state.cacheTab = tabBtn.dataset.ck; state.cacheQ = ''; state.ck2Match = ''; renderCachePage(); return; }

    // ── 粗缓存表行内按钮 ──
    // 确认 = 认定为系统软件：该类别不再送 AI 判定，且永不拦截。操作前弹出确认框说明后果。
    const conf = t.closest && t.closest('.ckConfirm');
    if(conf){
      const app = conf.dataset.app;
      const ok = await askDanger({
        title: '将「' + app + '」确认为系统软件？',
body: '确认后：<br>'
    + '· 该程序的窗口不再提交 AI 判定，不产生模型调用费用；<br>'
    + '· 该程序的窗口始终允许，不予拦截。<br>'
    + '如需撤销，可删除该条目。',
ok: '确认',
      });
      if(!ok) return;
      await postJson('/api/coarse-confirm', { app });
      await loadWindowCache();
      return;
    }
    // 拒绝 = 不接受系统软件归类。不删除条目（删除后下次仍需重新调用模型），
    // 而是降为中性，恢复常规内容判定。
    const rej = t.closest && t.closest('.ckReject');
    if(rej){
      const app = rej.dataset.app;
      const ok = await askDanger({
        title: '拒绝将「' + app + '」归类为系统软件？',
body: '拒绝后：<br>'
    + '· 该程序不再适用系统软件规则；<br>'
    + '· 类别调整为<b>中性软件</b>，后续窗口恢复正常内容判定，达到分心拦截条件时仍会拦截；<br>'
    + '· 如需指定为娱乐或办公学习类别，可通过同排「申诉」操作。',
ok: '拒绝系统软件归类',
      });
      if(!ok) return;
      await postJson('/api/coarse-reject', { app });
      await loadWindowCache();
      return;
    }
    const delOne = t.closest && t.closest('.ckDelOne');
    if(delOne){
      const app = delOne.dataset.app;
      if(!await askCacheDelete(app)) return;
      await postJson('/api/coarse-delete', { apps: [app] });
      await loadWindowCache();
      return;
    }

    // ── 一键免判 / 撤销 ──
    // 免判 = 写入白名单，此后不再判定该程序。
    const ex = t.closest && t.closest('.ckExempt');
    if(ex){
      const app = ex.dataset.app;
      const ok = await askDanger({
        title: '将「' + app + '」设置为永久免判？',
        body: '该程序将不再进行标题判定、内容判定、内容抽样及屏幕捕获，自动加入白名单，不再触发模型调用与拦截。可随时撤销免判。',
        ok: '设置为永久免判',
      });
      if(!ok) return;
      await exemptAllow(app, true);
      return;
    }
    const un = t.closest && t.closest('.ckUnExempt');
    if(un){
      const app = un.dataset.app;
      const ok = await askDanger({
        title: '撤销「' + app + '」的永久免判？',
        body: '从白名单中移除该程序，后续窗口将恢复正常判定。',
        ok: '撤销永久免判',
      });
      if(!ok) return;
      await exemptAllow(app, false);
      return;
    }

    // ── 粗缓存表发起的申诉：仅修改类别 ──
    // 与流水表申诉不同：此处没有具体窗口内容，键仅填进程名（cls / title 留空）。
    // 服务端识别该形状时仅写入粗缓存（见 window-judge.mjs 的 correctWindow 中 hasWindow 分支），
    // 不会向细缓存写入空标题条目。
    const cf = t.closest && t.closest('.ckFix');
    if(cf){
      const app = cf.dataset.app;
      const x = (COARSE_LIST || []).find(i => String(i.app || '').toLowerCase() === app.toLowerCase());
      if(!x) return;
      showCacheAppeal('cat', x);
      return;
    }
    // ── 站点属性 › 申诉：仅修改站点性质 ──
    const sf = t.closest && t.closest('.ckSiteFix');
    if(sf){
      const e = BC_SITE_MAP.get(sf.dataset.host);
      if(e) showCacheAppeal('site', e);
      return;
    }

    // 设为 / 取消「永久有效」。结果以服务端返回的 { n, skipped } 为准，
    // 不以勾选数量作为结果。
    if(t.id === 'ckPin' || t.id === 'ckUnpin'){
      const keys = [...state.cacheSel];
      if(!keys.length) return;
      const pin = t.id === 'ckPin', n = keys.length;
      const ok = await askDanger(pin ? {
        title: '将选中的' + n + ' 条缓存设置为永久有效？',
        body: '此窗口将不再调用模型。可随时取消。',
        ok: '设置为永久有效',
      } : {
        title: '取消选中' + n + '条缓存的永久有效？',
        body: '恢复系统有效期管理，到期后窗口将被重新判定。',
        ok: '取消永久有效',
      });
      if(!ok) return;
      await postKeys('/api/cache-pin', keys, { pin });
      state.cacheSel.clear();
      await loadWindowCache();
      return;
    }

    if(t.id === 'ckDel'){
      const keys = [...state.cacheSel];
      if(!keys.length) return;
      // 删除类操作一律先弹确认框。
      if(!await askCacheDeleteBatch(keys.length)) return;
      await postKeys('/api/cache-delete', keys);
      state.cacheSel.clear();
      await loadWindowCache();
      return;
    }

    const ck = t.closest && t.closest('.ckrow');
    if(ck){
      const k = ((FINE_ROWS || [])[Number(ck.dataset.i)] || {}).key;
      if(!k) return;
      if(ck.checked) state.cacheSel.add(k);
      else state.cacheSel.delete(k);
      const n = state.cacheSel.size;
      for(const id of ['ckPin', 'ckUnpin', 'ckDel']){
        const b = $(id);
        if(!b) continue;
        b.textContent = (id === 'ckPin' ? '设置为永久有效' : id === 'ckUnpin' ? '取消永久有效'
                       : '批量删除' + (n ? ' (' + n + ')' : ''));
        b.disabled = !n;
      }
      return;
    }

    if(t.id === 'ckAll'){
      // 全选 / 全不选仅作用于可见条目（该表仅列细缓存）。
      // 不可勾选的条目（及时判定窗口）不纳入，避免「设为永久有效」产生失败。
      for(const x of (FINE_ROWS || [])){
        if((x.ttlMs || 0) > 0) continue;
        if(t.checked) state.cacheSel.add(x.key); else state.cacheSel.delete(x.key);
      }
      renderCachePage();
    }
  });
}

async function postKeys(url, keys, extra){
  try{
    // 必须返回响应：部分接口返回内容需要展示（如永久有效返回未生效条目与原因）。
    // 吞掉响应会使调用方无法区分「全部生效」与「全部未生效」。
    return await getJson(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ keys }, extra || {})),
    });
  }catch(e){
    console.log('  ' + url + ' 没成功：' + e.message);
    return null;
  }
}

/** 按对象发一个 POST（粗缓存那两个接口不是"一组键"，单独一个）。 */
async function postJson(url, body){
  try{
    await getJson(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return true;
  }catch(e){
    console.log('  ' + url + ' 没成功：' + e.message);
    return false;
  }
}

// ── 「缓存管理」页 ──────────────────────────────────────────
//   缓存有效期与免判门槛由系统固定（免判门槛固定于 window-judge.mjs）。
//   按有效期分三个子 tab，每个 tab 一张表。
//   列：窗口（进程 / 类名 / 标题）、类别、分心分、把握、有效期剩余、系统干预、操作。
//   排序：系统干预（拦截在前）→ 有效期剩余（少的在前）。
let CACHE_LIST = [];                      // /api/window-cache 返回的细缓存（窗口级）
let COARSE_LIST = [];                     // /api/window-coarse 返回的粗缓存（程序级）
// 「判定次数 / 拦截次数」的时间窗口由服务端按 flowStatDays 计算，
// 表头显示该天数，避免界面写死数值。
let COARSE_STAT_DAYS = 7;

/**
 * 类别待确认的程序数量（「日志与记录 › 缓存管理 › 应用级缓存」）。
 * 该数量并入侧栏待确认橙点（见 renderNavBadge），与「站点性质」工具站候选共用计数。
 */
let CACHE_PENDING_N = 0;

/**
 * 粗缓存（程序级）的剩余有效期。
 * 两条判据取先到者：自然时间，或仅保留一天（AI 判为 system 待确认、判为娱乐但未经抓屏确认）。
 * 与服务端 isExpiredCoarse 同一套规则。
 */
function coarseTtlLeftMs(row, s){
  const raw = s.ttlCoarseDays;
  // 0 表示永久，不能使用 || 30 兜底：0 || 30 会得到 30。
  const never = (raw !== undefined && raw !== null && raw !== '' && Number(raw) === 0);
  const days = never ? 0 : (Number(raw) || 30);
  const cap = (row.pending || row.unconfirmed) ? 86400000
            : (never ? Infinity : days * 86400000);
  return (row.at || 0) + cap - Date.now();
}

/**
 * 「有效至」的格式：统一为「月/日 时:分」；永久与过期单独表示。
 */
function untilText(ms){
  if(ms === Infinity) return '<span class="hint">永久</span>';
  if(ms <= 0) return '<span style="color:var(--bad-text)">已过期</span>';
  // 失效时刻 = 现在 + 剩余时长。传入的 ms 为剩余时长，不是有效期长度，
  // 使用 at + ms 会得到错误结果。
  // 始终包含日期（如 10/30 23:59）：仅写时刻无法区分跨午夜的条目。
  const t = new Date(Date.now() + ms);
  const p = n => String(n).padStart(2, '0');
  // 统一格式为「月/日 时:分」，避免「00:00」（次日零点）被误读为今天。
  return p(t.getMonth() + 1) + '/' + p(t.getDate()) + ' '
    + p(t.getHours()) + ':' + p(t.getMinutes());
}

/**
 * 细缓存的剩余有效期。
 * 判据仅为自然时间（默认 24 小时），不按午夜清空。
 * 设置未读取时按出厂默认 24 小时计算。
 */
function ttlLeftMs(item, s){
  // 条目自带的有限期优先于其他规则（与服务端 isExpiredFine 同一套）：
  // 及时判定窗口（微信内置浏览器、标题为「微信」的键）的分数仅有效 5 分钟，
  // 且优先于永久有效。
  if(item.ttlMs > 0) return (item.at || 0) + item.ttlMs - Date.now();
  if(item.pin) return Infinity;                       // 已标记永久：永不失效
  const num = (v, d) => (v === undefined || v === null || v === '' ? d : (Number(v) || 0));
  const hours = num(s.ttlFineHours, 24) || 24;
  return (item.at || 0) + hours * 3600000 - Date.now();
}

/**
 * 系统当前对该结论的处理方式（与桌面端判定同一套规则）。
 * 修改此处前先核对 app/main.mjs 的 aiVerdicts.get(...)：两处必须一致，
 * 否则页面显示与实际拦截行为不符。
 */
function cacheActOf(item, f){
  if(item.cat === 'entertainment') return 'block';   // 娱乐类：不看分数，无冷静期
  if(item.cat === 'system') return 'pass';           // 系统软件（用户已确认）：永不拦截
  // 其余类别（含办公学习）使用同一套规则：d 与 c 两道门槛均通过才拦截。
  if(item.d == null || item.c == null) return '';    // 尚未判定内容（仅有类别）
  // 使用大于等于，与 app/main.mjs / sampling.mjs 保持一致：
  // 该列显示「当前阈值裁定」，必须与实际拦截行为一致。
  return (item.d >= f.score && item.c >= f.conf) ? 'block' : 'pass';
}

/**
 * 细缓存表：窗口信息（进程 + 类名 + 标题）。
 * 表头：进程 / 类名 / 标题 / 分心分 / 把握 / 有效至 / 当前阈值裁定 /
 * 最近复用（累计）/ 复用次数（累计）。
 * 后两列为该键在身份复用账中的累计数，与左侧结论不属于同一区间。
 * 类别不在此表中：它属于程序级数据，位于粗缓存表。
 */
let FINE_ROWS = [];        // 这一屏真正画出来的细条目（"全选"用）

/**
 * 这一页整体重绘：
 * 顶部分段控件与搜索、子标签、批量操作与保留期、独立滚动的表格、页脚提示。
 * 文案来自设计稿；有效期与免判门槛由系统固定。
 * 页脚提示在四个缓存页（桌面应用级/内容级、浏览器站点属性/页面结论）统一显示。
 */
const CACHE_FOOT_COPY = '删除缓存仅触发重新判定，不改变原判定结果。如需纠正判定，请通过拦截遮罩提交申诉';
const ck2Q = () => String(state.cacheQ || '').trim().toLowerCase();
const ck2Hit = (q, ...xs) => !q || xs.some(v => String(v == null ? '' : v).toLowerCase().includes(q));
/** 命中高亮：命中文本包裹 .hl。 */
function ck2Hl(s){
  const raw = String(s == null ? '' : s);
  const q = String(state.cacheQ || '').trim();
  if(!q) return esc(raw);
  const low = raw.toLowerCase(), ql = q.toLowerCase();
  let out = '', i = 0;
  while(i <= raw.length){
    const k = low.indexOf(ql, i);
    if(k < 0){ out += esc(raw.slice(i)); break; }
    out += esc(raw.slice(i, k)) + '<span class="hl">' + esc(raw.slice(k, k + q.length)) + '</span>';
    i = k + q.length;
  }
  return out;
}
/** 搜索结果的「匹配 N / M 条」：由表体函数计算，壳子显示。 */
function ck2SetMatch(shown, total){
  const q = String(state.cacheQ || '').trim();
  state.ck2Match = q ? '匹配 ' + shown + ' / ' + total + ' 条' : '';
}
function ck2Fmt(ts){
  if(!ts) return '—';
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function ck2ShellHtml(view, tabs, alert, bulk, ttl, ph, table){
  return '<div class="ck2">'
    + '<div class="ck2-head">'
    +   '<div class="ck2-seg">'
    +     '<button type="button" data-cview="desk"' + (view === 'desk' ? ' class="on"' : '') + '>桌面缓存</button>'
    +     '<button type="button" data-cview="browser"' + (view === 'browser' ? ' class="on"' : '') + '>浏览器缓存</button>'
    +   '</div>'
    +   (alert || '')
    +   '<input type="text" class="ck2-search" id="ckSearch" placeholder="' + esc(ph) + '"'
    +     ' value="' + esc(state.cacheQ || '') + '">'
    + '</div>'
    + '<div class="ck2-cluster">'
    +   '<div class="ck2-tabs">' + tabs + '</div>'
    +   '<div class="ck2-right">'
    +     (state.ck2Match ? '<span class="ck2-match">' + esc(state.ck2Match) + '</span>' : '')
    +     bulk + '<span class="ck2-ttl">' + esc(ttl) + '</span></div>'
    + '</div>'
    + '<div class="ck2-scroll">' + table + '</div>'
    + '<div class="ck2-foot">' + CACHE_FOOT_COPY + '</div>'
    + '</div>';
}
/** 待确认程序横幅：四个缓存页（桌面应用级/内容级、浏览器站点属性/页面结论）统一显示。
 *  确认与拒绝的入口在桌面「应用级缓存」页的标红行，其余页面只提示。 */
function cachePendingAlertHtml(){
  const n = (COARSE_LIST || []).filter(x => x.pending).length;
  if(!n) return '';
  return '<div class="ap-price-alert ck2-alert"><i></i><span>有 ' + n
    + ' 个程序的类别待确认，请在下方标红记录点「确认」或「拒绝」</span></div>';
}
function ck2CatTag(cat, q){
  if(cat === 'work') return '<span class="ck2-tag okc">' + ck2Hl('办公学习') + '</span>';
  if(cat === 'entertainment') return '<span class="ck2-tag badc">' + ck2Hl('娱乐 / 消遣') + '</span>';
  if(cat === 'system') return '<span class="ck2-tag infoc">' + ck2Hl('系统组件') + '</span>';
  return '<span class="ck2-tag midc">' + ck2Hl('中性软件') + '</span>';
}
function ck2StrategyText(x){
  if(x.pending) return '待确认';
  if(x.inAllow) return '永久免判';
  if(x.cat === 'entertainment') return '拦截';
  if(x.cat === 'system') return '放行';
  if(x.cat === 'work') return '双阈值裁定';
  if(x.cat === 'neutral') return '内容判定';
  return '—';
}
function ck2Strategy(x){
  if(x.pending) return '<span class="ck2-tag midc">' + ck2Hl('待确认') + '</span>';
  if(x.inAllow) return '<span class="ck2-tag okc">' + ck2Hl('永久免判') + '</span>';
  return ck2Hl(ck2StrategyText(x));
}
function ck2BulkDesk(tab){
  if(tab === 'coarse'){
    const n = state.coarseSel ? state.coarseSel.size : 0;
    return '<button class="ck2-btn danger" id="ck2DelCoarse"' + (n ? '' : ' disabled') + '>'
      + '批量删除' + (n ? ' (' + n + ')' : '') + '</button>';
  }
  const n = state.cacheSel ? state.cacheSel.size : 0;
  return '<button class="ck2-btn" id="ckPin"' + (n ? '' : ' disabled') + '>设置为永久有效</button>'
    + '<button class="ck2-btn" id="ckUnpin"' + (n ? '' : ' disabled') + '>取消永久有效</button>'
    + '<button class="ck2-btn danger" id="ckDel"' + (n ? '' : ' disabled') + '>'
    + '批量删除' + (n ? ' (' + n + ')' : '') + '</button>';
}
let COARSE_VISIBLE = [];      // 当前屏幕绘制的应用级条目（用于全选）

function coarseTable2Html(s){
  const q = ck2Q();
  const all = COARSE_LIST
    .map(x => ({ x, ms: coarseTtlLeftMs(x, s) }))
    .filter(r => r.ms > 0 || r.x.pending || r.x.unconfirmed);
  const rows = all
    .filter(r => ck2Hit(q, r.x.app, r.x.what, r.x.r, catLabel(r.x.cat)))
    .sort((a, b) => {
      const pa = (a.x.pending || a.x.unconfirmed) ? 0 : 1;
      const pb = (b.x.pending || b.x.unconfirmed) ? 0 : 1;
      return (pa - pb) || String(a.x.app || '').localeCompare(String(b.x.app || ''), 'en', { numeric: true });
    });
  COARSE_VISIBLE = rows.map(r => r.x.app);
  ck2SetMatch(rows.length, all.length);
  if(!rows.length){
    return '<div class="ck2-empty">' + (q ? '未找到匹配「' + esc(String(state.cacheQ || '').trim()) + '」的缓存条目' : '暂无缓存记录') + '</div>';
  }
  let h = '<table><colgroup><col style="width:34px"><col><col style="width:96px">'
    + '<col style="width:108px"><col style="width:108px"><col style="width:72px">'
    + '<col style="width:104px"><col style="width:196px"></colgroup>'
    + '<thead><tr><th><input type="checkbox" id="ck2AllCoarse"></th><th>进程与依据</th>'
    + '<th>分类</th><th>创建时间</th><th>过期时间</th><th>命中</th><th>当前策略</th>'
    + '<th class="col-actions">操作</th></tr></thead><tbody>';
  for(const { x, ms } of rows){
    const app = String(x.app || '');
    const sel = state.coarseSel && state.coarseSel.has(app);
    h += '<tr' + (x.pending ? ' class="ck2-row-warn"' : '') + '>'
      + '<td><input type="checkbox" class="ck2app" data-app="' + esc(app) + '"' + (sel ? ' checked' : '') + '></td>'
      + '<td><div class="title-main mono truncate">' + ck2Hl(app) + '</div>'
      +   (x.what || x.r ? '<div class="title-sub truncate" title="' + esc(x.what || x.r) + '">'
            + ck2Hl(x.what || x.r) + '</div>' : '') + '</td>'
      + '<td>' + ck2CatTag(x.cat, q)
      +   (x.pending ? '<div class="title-sub">待确认</div>' : '') + '</td>'
      + '<td class="mono">' + ck2Fmt(x.at) + '</td>'
      + '<td class="mono">' + (x.inAllow ? '永久' : untilText(ms)) + '</td>'
      + '<td>' + (x.n ? x.n + ' 次' : '—') + '</td>'
      + '<td>' + ck2Strategy(x) + '</td>'
      + '<td class="col-actions"><div class="action-group">'
      +   (x.pending
            ? '<button class="ck2-btn ckConfirm" data-app="' + esc(app) + '">确认</button>'
              + '<button class="ck2-btn ckReject" data-app="' + esc(app) + '">拒绝</button>'
            : '')
      +   '<button class="ck2-btn ckFix" data-app="' + esc(app) + '">申诉</button>'
      +   (x.inAllow
            ? '<button class="ck2-btn ckUnExempt" data-app="' + esc(app) + '">撤销免判</button>'
            : '<button class="ck2-btn ckExempt" data-app="' + esc(app) + '"'
              + (x.exempt ? '' : ' disabled title="' + esc(x.exemptWhy || '') + '"')
              + '>永久免判</button>')
      +   '<button class="ck2-btn danger ckDelOne" data-app="' + esc(app) + '">删除</button>'
      + '</div></td></tr>';
  }
  return h + '</tbody></table>';
}

function fineTable2Html(s, f){
  const q = ck2Q();
  const all = CACHE_LIST
    .map(x => ({ x, ms: ttlLeftMs(x, s) }))
    .filter(r => r.ms > 0);
  const rows = all
    .filter(r => ck2Hit(q, r.x.app, r.x.cls, r.x.title, r.x.r))
    .sort((a, b) => String(a.x.app || '').localeCompare(String(b.x.app || ''), 'en', { numeric: true })
      || String(a.x.title || '').localeCompare(String(b.x.title || ''), 'en', { numeric: true }));
  FINE_ROWS = rows.map(r => r.x);
  ck2SetMatch(rows.length, all.length);
  if(!rows.length){
    return '<div class="ck2-empty">' + (q ? '未找到匹配「' + esc(String(state.cacheQ || '').trim()) + '」的缓存条目' : '暂无缓存记录') + '</div>';
  }
  let h = '<table><colgroup><col style="width:34px"><col style="width:130px">'
    + '<col style="width:146px"><col><col style="width:96px"><col style="width:104px">'
    + '<col style="width:104px"><col style="width:72px"><col style="width:162px"></colgroup>'
    + '<thead><tr><th><input type="checkbox" id="ckAll"></th><th>进程</th><th>窗口类名</th>'
    + '<th>窗口标题与摘要</th><th>倾向 / 置信</th><th>创建时间</th><th>过期时间</th>'
    + '<th>裁定</th><th class="col-actions">操作</th></tr></thead><tbody>';
  rows.forEach(({ x, ms }, i) => {
    const act = cacheActOf(x, f);
    const blocked = (x.ttlMs || 0) > 0;
    h += '<tr>'
      + '<td><input type="checkbox" class="ckrow" data-i="' + i + '"'
      +   (state.cacheSel && state.cacheSel.has(x.key) ? ' checked' : '')
      +   (blocked ? ' disabled title="即时判定类窗口（如微信内置浏览器）不支持设为永久有效，其缓存有效期固定为 5 分钟。"' : '')
      +   '></td>'
      + '<td class="mono title-main truncate">' + ck2Hl(x.app || '') + '</td>'
      + '<td class="mono truncate">' + ck2Hl(x.cls || '—') + '</td>'
      + '<td><div class="title-main truncate" title="' + esc(x.title || '') + '">'
      +   ck2Hl(x.title || '—') + '</div>'
      +   (x.r ? '<div class="title-sub truncate" title="' + esc(x.r) + '">' + ck2Hl(x.r) + '</div>' : '')
      + '</td>'
      + '<td class="mono">' + (x.d == null ? '—' : x.d) + ' / ' + (x.c == null ? '—' : x.c) + '</td>'
      + '<td class="mono">' + ck2Fmt(x.at) + '</td>'
      + '<td class="mono">' + (x.pin ? '永久' : untilText(ms)) + '</td>'
      + '<td>' + (act === 'block' ? '<span class="ck2-tag badc">拦截</span>'
                 : act === 'pass' ? '<span class="ck2-tag okc">放行</span>' : '—') + '</td>'
      + '<td class="col-actions"><div class="action-group">'
      +   (x.pin
            ? '<button class="ck2-btn ck2unpin" data-i="' + i + '"' + (blocked ? ' disabled' : '') + '>取消永久有效</button>'
            : '<button class="ck2-btn ck2pin" data-i="' + i + '"' + (blocked ? ' disabled' : '') + '>设置为永久有效</button>')
      +   '<button class="ck2-btn danger ck2del" data-i="' + i + '">删除</button>'
      + '</div></td></tr>';
  });
  return h + '</tbody></table>';
}

function renderCachePage(){
  const box = $('winCache');
  if(!box) return;
  const s = SETTINGS || {};
  const f = window.FLOORS || { score: 0.6, conf: 0.6 };
  const tab = state.cacheTab || 'coarse';
  const coarseN = COARSE_LIST.filter(x =>
    coarseTtlLeftMs(x, s) > 0 || x.pending || x.unconfirmed).length;
  const fineN = CACHE_LIST.filter(x => ttlLeftMs(x, s) > 0).length;
  const tabs = '<button class="ck2-tab' + (tab === 'coarse' ? ' on' : '') + '" data-ck="coarse">'
      + '应用级缓存 · ' + coarseN + '</button>'
    + '<button class="ck2-tab' + (tab === 'fine' ? ' on' : '') + '" data-ck="fine">'
      + '内容级缓存 · ' + fineN + '</button>';
  const days = Number(s.ttlCoarseDays);
  const ttl = tab === 'coarse'
    ? '保留 ' + (days > 0 ? days : 90) + ' 天'
    : '保留 ' + ((Number(s.ttlFineHours) || 24)) + ' 小时';
  const ph = tab === 'coarse' ? '搜索进程、分类或依据...' : '搜索进程、窗口类名或标题...';
  // 待确认横幅：四个缓存页统一显示，桌面应用级页的下方有标红行可确认。
  const alert = cachePendingAlertHtml();
  const table = tab === 'coarse' ? coarseTable2Html(s) : fineTable2Html(s, f);
  box.innerHTML = ck2ShellHtml('desk', tabs, alert, ck2BulkDesk(tab), ttl, ph, table);
}

async function loadWindowCache(){
  const box = $('winCache');
  if(!box) return;
  try{
    // 同时拉取两张表（粗缓存与细缓存）：两者同属一页，分开拉取会造成数据不一致。
    const [jf, jc] = await Promise.all([
      getJson('/api/window-cache'),
      getJson('/api/window-coarse'),
    ]);
    CACHE_LIST = jf.items || [];
    COARSE_LIST = jc.items || [];
    COARSE_STAT_DAYS = Number(jc.days) || 7;
    window.FLOORS = jf.floors || { score: 0.6, conf: 0.6 };
    if(!state.cacheSel) state.cacheSel = new Set();
    if(!state.coarseSel) state.coarseSel = new Set();
    if(state.cacheQ == null) state.cacheQ = '';
    renderCachePage();
    CACHE_PENDING_N = COARSE_LIST.filter(x => x.pending || x.unconfirmed).length;
    renderNavBadge();
  }catch(e){
    box.innerHTML = '<div class="msg err">连不上本地服务：' + esc(e.message) + '</div>';
  }
}

async function fetchWinStatus(){
  return await getJson('/api/window-status?n=80');
}

// 运行状况栏每 3 秒自动刷新，仅更新该栏，不重建缓存表。
// ── 「看哪天」：三张运行记录表共用 ────────────────────────────
// 判定流水 / 抽样记录 / 身份复用账均可按天翻查。
// 判定流水与抽样流水按天存储为 JSONL 文件，翻历史直接读取文件，
// 不受内存中「最近三天」上限影响；身份复用账为单文件，读取时按天过滤。
// 选项来自 /api/log-days 的真实文件列表，不硬编码「近七天」；
// 今天始终包含在列表中。
let LOG_DAYS = { today: '', decisions: [], samples: [] };

/**
 * 「看哪天」下拉。
 * @param allLabel 提供时额外包含「全部」选项（身份复用账为累计账，默认查看全部）
 * @param current  空串表示跟随今天（allLabel 为空）或表示「全部」（allLabel 有值）
 */

/** 下拉实际选中的日期：空串一律视为今天。 */
function effDay(v){ return v || ymd(new Date()); }

// ═══════════════════════════════════════════════════════════════════════
//  单日选择：按钮 + 日历
//  运行日志、申诉记录、判定详情统一使用：
//  按钮仅显示日期，点击打开日历，仅可选有记录的日期。
//  三处选中后的行为不同，由 DAYPICK_APPLY 分别登记。
// ═══════════════════════════════════════════════════════════════════════
const DAYPICK = { lists: {}, open: '' };

const DAYPICK_APPLY = {
  flow:   d => { state.flowDay = d; FLOW_FOCUS = null; loadWindowPanel(); },
  sample: d => { state.sampleDay = d; loadWindowPanel(); },
  appeal: d => { RS_APPEAL_DAY = d; setRulesTab('appeals'); },
};

/**
 * 绘制日期控件（与时间线顶栏一致）：
 *   ‹  2026/11/09 ▾  ›     左右箭头各翻一天，中间按钮打开日历。
 * 不显示「今天 / 昨天」等文字。
 * 箭头基于有记录的日期（days），不是自然日。
 */
function dayPickHtml(kind, days, current){
  // 今天始终可选，即使没有记录。
  const today = ymd(new Date());
  const list = [...new Set(((days && days.length) ? days.slice() : []).concat(today))].sort();
  DAYPICK.lists[kind] = list;
  const cur = effDay(current);
  const i = list.indexOf(cur);
  const at = j => i >= 0 && j >= 0 && j < list.length ? '' : ' disabled';
  return '<span class="daynav daypick" data-daypick="' + kind + '">'
    + '<button class="datefield-step" type="button" data-dpstep="-1" title="前一天"' + at(i - 1) + '>‹</button>'
    + '<button class="datefield datebtn daybtn" type="button" title="选择日期">'
    +   '<span class="dptext">' + esc(cur.replace(/-/g, '/')) + '</span>'
    +   '<svg class="icon sm" viewBox="0 0 20 20" fill="currentColor" opacity=".8">'
    +     '<path d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4z"/>'
    +   '</svg>'
    + '</button>'
    + '<button class="datefield-step" type="button" data-dpstep="1" title="后一天"' + at(i + 1) + '>›</button>'
    + '<span class="calpop daypop" hidden></span></span>';
}

/** 当前日期控件选中的日期（三种控件共用同一取值规则）。 */
function dayPickCur(kind){
  return kind === 'flow' ? effDay(state.flowDay)
       : kind === 'sample' ? effDay(state.sampleDay)
       : kind === 'appeal' ? effDay(RS_APPEAL_DAY)
       : effDay('');
}

function openDayPick(wrap){
  const pop = wrap.querySelector('.daypop');
  if(!pop) return;
  if(!pop.hidden){ pop.hidden = true; DAYPICK.open = ''; return; }
  // 关闭其他弹层
  document.querySelectorAll('.daypop').forEach(p => { p.hidden = true; });
  const kind = wrap.dataset.daypick;
  DAYPICK.open = kind;
  DAYPICK.cur = dayPickCur(kind);
  DAYPICK.month = DAYPICK.cur.slice(0, 7);
  pop.hidden = false;
  renderDayPick(pop, kind);
}

/**
 * 单日日历弹层：运行日志 / 内容抽样 / 申诉记录与「模型定价规则 › 例外日期」共用，
 * 绘制实现与时间线顶栏相同（calPopHtml）。
 */
function renderDayPick(pop, kind){
  const [y, m] = DAYPICK.month.split('-').map(Number);
  pop.innerHTML = calPopHtml({
    y, m, selected: DAYPICK.cur, allow: new Set(DAYPICK.lists[kind] || []),
    // 不显示「今天」按钮：日期处不出现「今天 / 昨天」。
    noToday: true,
    dayAttr: 'daypick-day', actAttr: 'dp',
    foot: '<button data-dp="cancel">关闭</button>',
  });
}

// 左右箭头：在有记录的日期中前后翻一天（绘制见 dayPickHtml）。
document.addEventListener('click', e => {
  const step = e.target.closest('[data-dpstep]');
  if(!step || step.disabled) return;
  const wrap = step.closest('.daypick');
  if(!wrap) return;
  const kind = wrap.dataset.daypick;
  const list = DAYPICK.lists[kind] || [];
  const i = list.indexOf(dayPickCur(kind));
  const j = i + Number(step.dataset.dpstep);
  if(i < 0 || j < 0 || j >= list.length) return;
  const fn = DAYPICK_APPLY[kind];
  if(fn) fn(list[j]);
});

// 事件委托：按钮、日历翻月与选日。日历会整块重绘，必须使用委托。
document.addEventListener('click', e => {
  const btn = e.target.closest('.daybtn');
  if(btn){ openDayPick(btn.closest('.daypick')); return; }
  const day = e.target.closest('[data-daypick-day]');
  if(day && !day.classList.contains('disabled')){
    const kind = DAYPICK.open;
    const ds = day.dataset.daypickDay;
    document.querySelectorAll('.daypop').forEach(p => { p.hidden = true; });
    DAYPICK.open = '';
    const fn = DAYPICK_APPLY[kind];
    if(fn) fn(ds);
    return;
  }
  const act = e.target.closest('[data-dp]');
  if(!act) return;
  const pop = act.closest('.daypop');
  if(!pop) return;
  const kind = pop.parentElement.dataset.daypick;
  const a = act.dataset.dp;
  if(a === 'prev' || a === 'next'){
    let [y2, m2] = DAYPICK.month.split('-').map(Number);
    m2 += a === 'next' ? 1 : -1;
    if(m2 === 0){ m2 = 12; y2--; } else if(m2 === 13){ m2 = 1; y2++; }
    DAYPICK.month = y2 + '-' + pad2(m2) + '-01';
    renderDayPick(pop, kind);
  } else if(a === 'today'){
    // 今天始终在列表中，可直接选中。
    const t = ymd(new Date());
    if((DAYPICK.lists[kind] || []).includes(t)){
      pop.hidden = true;
      DAYPICK.open = '';
      const fn = DAYPICK_APPLY[kind];
      if(fn) fn(t);
    }
  } else if(a === 'cancel' || a === 'close'){
    pop.hidden = true;
    DAYPICK.open = '';
  }
});

// 判定流水：每一行是一次判定，包含走 AI、缓存命中与规则放行，按时间倒序。
// 走 AI 的行从缓存补充分数、理由与内容预览；未走 AI 的行整行标灰。
/* ── 运行日志表上方的调用统计 ──────────────────────────────
 * 展示各档今日调用次数与限额剩余，无需切换页面。
 * 数字来自用量账（USAGE.days 中当日数据），不是下方流水表：
 * 流水记录判定事件，一档的条数不等于模型调用次数。
 * 因此该排数字与下方表格不一致属正常现象。
 * 日期与「看哪天」下拉一致。
 */

/**
 * 表格下方统计行：仅统计条数。
 * 各档调用次数 chips 已删除，与「用量」「限额管理」数据重复；
 * 判定阈值 / 缓存窗口 / 等待队列行同理删除。
 * 「其中 N 次无结论」与「补作业」段已删除。
 */
function flowStatHtml(list){
  return '<div class="flowstat"><div class="foot">'
    + '<span>内容异议请通过拦截遮罩提交申诉。本页仅提供记录查询</span>'
    + '<span>共<b>' + list.length + '</b>条</span></div></div>';
}

/**
 * 该行的结论状态。
 * 旧记录（缺少 cls 字段）需回查当前缓存表补充详情，不能只读该行自身字段。
 */
/* 判定行快照字段带 Seen 后缀，只读现行字段。 */
const decD = o => (typeof (o && o.dSeen) === 'number' ? o.dSeen : null);
const decC = o => (typeof (o && o.cSeen) === 'number' ? o.cSeen : null);
const decCat = o => (o && o.catSeen) || '';
const decCatBy = o => (o && o.catSeenBy) || '';
/* 判定行字段带 ev 前缀，只读现行字段。 */
function evField(o, k){
  if(!o) return '';
  const v = o['ev' + k[0].toUpperCase() + k.slice(1)];
  return v ?? '';
}
/* 情节字段带 ep 前缀，只读现行字段。 */
function epField(o, k){
  if(!o) return '';
  const v = o['ep' + k[0].toUpperCase() + k.slice(1)];
  return v ?? '';
}
const decAt = o => Number((o && o.decidedAt) || 0) || 0;

function flowRowVerdict(d){
  const cat = decCat(d);
  // 新行不再发送 by，服务端将 basisWhy 映射后的中文写入 evLabel。
  const by  = evField(d, 'by') || d.evLabel || d.basisWhy || '';
  const vat = decAt(d);
  // 「有无结论」= 是否存在任一结论数据（判据来源 / 结论时刻 / 类别）。
  // 「还没有结论」仅用于完全没有判定数据的情况。
  const hasVerdict = !!by || vat > 0 || !!cat;
  const src = evField(d, 'src') || d.evSide || '';
  return { cat, by, vat,
           noVerdict: !hasVerdict && (!src || src === 'none') };
}

// 判定流水表。列与颜色：
//   时间 / 窗口（进程 + 类名 + 标题）/ 类别 / 分心分 / 把握 / 判定 /
//   本次依据 / 判据来源 / 理由
// 「本次依据」与「判据来源」是两列不同含义：
//   · 本次依据（src）= 本次拦截或放行由哪一档决定：
//     内置规则 / 白名单 / 黑名单 / 缓存命中 / 用户放行 / 无结论 / 插件
//     有类别或分数即为缓存命中；完全没有判定数据才是无结论。
//     系统软件（永不拦截）属于缓存命中，依据为粗缓存中的类别结论。
//   · 判据来源（by）= 该结论本身的建立方式：标题判断 / 内容判定 / 抽样·文字 /
//     抽样·读图 / 程序类别 / 用户申诉 / 插件规则 / 插件 AI
// 「微信身份基线」跟随类别显示在「软件类别」列，不在判据来源列。
// 三档颜色：
//   · 蓝 = 结论刚产生（结论时刻距本次判定不足 30 秒）
//   · 灰 = 使用缓存中的旧结论，格内显示缓存建立时间
//   · 红 = 尚未产生结论
// 「新 / 旧」依据结论自身的时刻（vat），不是该行时间。
/**
 * 将「判定中」行与其紧随的结论行合并显示。
 * 新窗口出现时先上报一条「判定中」，AI 返回后再上报一条带分数的记录；
 * 落盘为两条真实上报，显示时合并为一行：
 * 时间取较早者，其余字段取最后一条。
 * 仅合并连续的、同一窗口键的行；中间出现其他窗口则不合并。
 */
function mergePendingRows(list){
  const rev = list.slice().reverse();   // 旧的在前
  const out = [];
  let i = 0;
  while(i < rev.length){
    const start = rev[i];
    if(isPendingRow(start)){
      let j = i + 1, last = start;
      while(j < rev.length && rev[j].key && rev[j].key === start.key){ last = rev[j]; j++; }
      if(j > i + 1){                     // 后续存在结论行：合并为一条
        out.push({ ...last, ts: start.ts });
        i = j;
        continue;
      }
    }
    out.push(start); i++;
  }
  return out.reverse();                  // 恢复「新的在前」
}
/** 该行尚未获得结论（无任何结论数据）。 */
function isPendingRow(d){
  const src = evField(d, 'src') || d.evSide || '';
  return !!d && (!src || src === 'none') && !evField(d, 'by') && !d.basisWhy && !(decAt(d) > 0) && !decCat(d);
}

/**
 * 自动刷新表格的重绘锚点：记录当前视口最上方一行，重绘后恢复位置。
 * 仅当滚动位置在顶部时，允许新数据将内容下推；
 * 查看历史内容时保持屏幕内容不动。
 * 位置使用 getBoundingClientRect 的视口坐标差计算，不使用 offsetTop。
 */
function scrollAnchor(wrap){
  if(!wrap || wrap.scrollTop <= 2) return null;      // 位于顶部：允许新数据下推
  const wr = wrap.getBoundingClientRect();
  for(const tr of wrap.querySelectorAll('tbody tr[data-anchor]')){
    const r = tr.getBoundingClientRect();
    if(r.bottom > wr.top) return { a: tr.dataset.anchor, off: r.top - wr.top };
  }
  return null;
}
function restoreAnchor(wrap, anch){
  if(!wrap) return;
  if(!anch) return;
  const tr = wrap.querySelector('tbody tr[data-anchor="' + anch.a + '"]');
  if(!tr) return;                                    // 该行已超出保留范围：不调整
  const wr = wrap.getBoundingClientRect(), r = tr.getBoundingClientRect();
  wrap.scrollTop = Math.max(0, wrap.scrollTop + (r.top - wr.top) - anch.off);
}

function flowHtml(st, dec){
  const f = st.floors || { score: 0.6, conf: 0.6 };
  // 先合并「判定中」与紧随的结论行，再绘制。
  const list = mergePendingRows((dec && dec.items) || []);
  FLOW_TOTAL = list.length;
  const shown = list.slice(0, FLOW_SHOWN);
  // 日期栏必须在提前返回之前构建：否则今天无记录时日期控件同时消失，无法翻回昨天。
  const day = effDay(state.flowDay);
  // 三张表（运行日志 / 内容抽样 / 申诉记录）统一复用缓存管理的表格 UI。
  const cols = DEV_MODE ? 9 : 7;
  // 横向空间用满：时间 / 状态类列仅保留表头所需宽度，其余分配给「窗口」；
  // 「理由」使用固定宽度，避免右侧留出空白带。
  // 类别 / 判定 / 依据列的最小宽度需容纳 4 个汉字与左右 12px 内边距，
  // 避免「办公学习」折成两行。
  const colgroup = DEV_MODE
    ? '<colgroup><col style="width:96px"><col><col style="width:84px"><col style="width:80px">'
      + '<col style="width:80px"><col style="width:56px"><col style="width:96px">'
      + '<col style="width:96px"><col style="width:240px"></colgroup>'
    : '<colgroup><col style="width:96px"><col><col style="width:84px"><col style="width:80px">'
      + '<col style="width:80px"><col style="width:56px"><col style="width:240px"></colgroup>';
  const head = '<table>' + colgroup + '<thead><tr>'
    + '<th>时间</th><th>窗口<br><span class="hint">进程 / 类名 / 标题</span></th>'
    + '<th>软件类别</th><th>分心倾向</th><th>判定把握</th><th>判定</th>'
    + (DEV_MODE ? '<th>决策依据' + qh('src') + '</th><th>结论来源' + qh('by') + '</th>' : '')
    + '<th>理由</th>'
    + '</tr></thead><tbody>';
  const dayBar = '<div class="ck2-cluster">'
    + dayPickHtml('flow', LOG_DAYS.decisions, day)
    + '<div class="ck2-right">'
    // 从方块详情跳转时说明高亮时段与清除方式。
    // 该日无判定记录时不显示：表格为空时提示「已高亮某一段」会误导。
    + (FLOW_FOCUS && list.length
        ? '<span class="hint" style="margin:0">'
          + '<span style="color:var(--accent)">▎</span>已高亮 <b style="color:var(--text2)">'
          + esc(FLOW_FOCUS.label) + '</b>'
          + '<button class="ghost mini" data-act="flowfocusx"'
          + ' style="height:18px; padding:0 6px; font-size:var(--t-3); margin-left:6px">'
          + '清除高亮</button></span>'
        : '')
    + '<span class="hint" style="margin:0; display:inline-flex; align-items:center; gap:8px">'
    +   (LOG_DAYS.keepDays && LOG_DAYS.keepDays.decisions
          ? '日志保存期限：' + LOG_DAYS.keepDays.decisions + ' 天' : '')
    +   '<button class="refresh-ico" type="button" data-act="flowrefresh"'
    +     ' title="每 5 秒自动刷新">↻</button>'
    + '</span>'
    + '</div></div>'
    ;
  const foot = '<div class="ck2-foot">' + flowStatHtml(list) + '</div>';
  // 统计行位于表格下方；提前返回分支同样输出统计行。
  if(!list.length){
    return '<div class="ck2">' + dayBar + '<div class="ck2-scroll">' + head
      + '<tr><td colspan="' + cols + '" class="ck2-emptytd">'
      + (dec.pruned ? esc(deletedCopy('flow'))
        : '今日暂无判定记录') + '</td></tr>'
      + '</tbody></table></div>' + foot + '</div>';
  }
  // 「批量设置为永久有效」整块与行首勾选列已删除。
  let h = '<div class="ck2">' + dayBar + '<div class="ck2-scroll">' + head;

  shown.forEach(d => {
    const [kApp, kCls, kTitle] = String(d.key || '').split('\u0000');
    const app = d.app || kApp || '';
    const cls = d.cls || kCls || '';
    const title = d.title || kTitle || '';
    const t = new Date((d.writtenAt)).toLocaleTimeString('zh-CN',
      { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    // 详情仅使用流水自带字段，不回查当前缓存表：
    // 回查会将两个时刻的数据混在同一行，产生自相矛盾。
    // 结论判据见 flowRowVerdict。
    const { cat, by, vat, noVerdict } = flowRowVerdict(d);
    // 类别来源（微信身份基线 / AI 判定 / 用户确认）跟随类别列显示。
    const catBy = decCatBy(d);
    // 本次拦截 / 放行的决定来源
    const basis = basisOf(d);
    const why = d.r || '';
    const dv = decD(d);
    const cv = decC(d);

    const masked = d.action === 'mask';
    // 「有无结论」依据该行是否存在任一结论数据（判据来源 by、结论时刻 vat 或类别），
    // 不以「类别列是否为空」判断：类别为空不代表未判定。
    // 规则放行行（Foxus 自身、朋友圈）与插件上报的网页行均无类别，结论位于判定与理由列。
    // 系统软件、微信身份基线的结论来自粗缓存或规则，本身没有分数与结论时刻。
    // 不使用理由文本作为判据。
    // 时间列：仅显示时刻；无结论时加感叹号（「判定中」由本次依据列表示）。
    const when = noVerdict
      ? '<span style="color:var(--bad-text)"'
        + ' title="这一行还没有结论 —— 规则和名单都没命中，也还没判过它"><b>!</b> '
        + t + '</span>'
      : '<span class="hint">' + t + '</span>';

    // 从方块详情跳转的行添加高亮（见 FLOW_FOCUS / gotoFlow）。
    // stamps 优先：提供时仅按时刻匹配，未提供时按时间段匹配。
    // 使用 class 而非内联样式：高亮定义在样式表中，与其他颜色规则统一。
    const lit = FLOW_FOCUS && (FLOW_FOCUS.stamps
      ? FLOW_FOCUS.stamps.has((d.writtenAt))
      : ((d.writtenAt) >= FLOW_FOCUS.from && (d.writtenAt) < FLOW_FOCUS.to));
    h += '<tr data-anchor="' + (d.writtenAt) + '"' + (lit ? ' class="flowhit"' : '')
      + (noVerdict ? ' style="opacity:.75"' : '') + '>'
      + '<td>' + when + '</td>'
      // 窗口列占用剩余宽度，限宽仅作兜底。
      + '<td>' + cellCut(app, 40)
      +   '<br><span class="hint">' + cellCut(cls || '—', 48) + '</span>'
      +   '<br><span class="hint">' + cellCut(title || '—', 60) + '</span>'
      // 域名单独一行：网页标题不具区分度，域名可区分。
      +   (d.host ? '<br><span class="hint">' + cellCut(d.host, 48) + '</span>' : '')
      + '</td>'
      + '<td>' + catCellHtml(d, cat, catBy) + '</td>'
      + '<td>' + (dv == null ? '<span class="hint">—</span>' : dv) + '</td>'
      + '<td>' + (cv == null ? '<span class="hint">—</span>' : cv) + '</td>'
      + '<td style="' + (masked ? 'color:var(--bad-text); font-weight:600' : '') + '">'
      +   (masked ? '拦' : '放') + '</td>'
      // 「本次依据」「判据来源」仅在开发者模式显示。
      + (DEV_MODE
          ? '<td><span style="color:' + basisColorOf(basis) + '"'
            + (basisTitle(basis) ? ' title="' + esc(basisTitle(basis)) + '"' : '') + '>'
            + basisLabel(basis) + '</span></td>'
            // 结论来源列仅显示结论的产生方式；决策依据（名单 / 内置规则 / 缓存）
            // 不属于结论来源，显示「—」。
            + '<td><span style="color:' + srcColorOf(by) + '">'
            + (byLabelOf(d, by) || '<span class="hint">—</span>') + '</span></td>'
          : '')
      // 理由列内容较长，统一使用 cellCut：单行省略，悬停显示全文。
      + '<td>' + (why ? '<span style="color:var(--text2)">' + cellCut(why, 40) + '</span>' : '')
      +   (evField(d, 'label') ? (why ? '<br>' : '') + '<span class="hint">' + cellCut(evField(d, 'label'), 40) + '</span>' : '')
      +   (!why && !evField(d, 'label') ? '<span class="hint">—</span>' : '') + '</td>'
      + '</tr>';
  });
  if (list.length > shown.length) {
    h += '<tr><td colspan="' + cols + '" class="hint" style="text-align:center; padding:10px 0">'
      + '已显示 ' + shown.length + ' / ' + list.length + ' 条 —— 继续向下滚动加载更多</td></tr>';
  }
  return h + '</tbody></table></div>' + foot + '</div>';
}

// 从方块详情跳转时高亮的时段（{from, to} 毫秒，左闭右开）。
// 与滚动位置机制（data-anchor）无关，两者各自独立。
// 清除方式：换日期、点击「清除高亮」、从其他块重新跳转（覆盖）。
let FLOW_FOCUS = null;
// 上次绘制的流水指纹：一致时跳过重绘。
let FLOW_SIG = '';
// 运行日志默认绘制行数：先绘制 200 行，滚动到底部再追加 200。
let FLOW_SHOWN = 200;
const FLOW_PAGE = 200;
let FLOW_TOTAL = 0;
// 内容抽样指纹（两个 tab 各自一份），一致时跳过重绘。
let SMP_SIG = '';

// 三个板块共用一次拉取；不在当前页面的板块跳过（切页时容器会重建）。
async function loadWindowPanel(force){
  const logBox = $('winPanel'), smpBox = $('smpPanel'), sumBox = $('sumPanel');
  if(!logBox && !smpBox && !sumBox) return;
  let st, dec = { items: [] }, smp = null, smpLog = null;
  try {
    // 各项请求互不依赖，并行发起；串行时首屏需等待全部完成。
    const coarseP = (logBox && !(COARSE_LIST && COARSE_LIST.length))
      ? getJson('/api/window-coarse').then(j => j.items || []).catch(() => null)
      : null;
    const daysP = getJson('/api/log-days').catch(() => null);
    st = await fetchWinStatus();
    // 流水表「软件类别」列使用粗缓存兜底（catCellHtml）：
    // 拉取一次后复用；获取失败时显示「—」。
    if(coarseP){
      const c = await coarseP;
      if(c) COARSE_LIST = c;
    }
    // 侧栏待确认橙点。
    CACHE_PENDING_N = Number(st.coarsePending) || 0;
    renderNavBadge();
    // 三张表「看哪天」下拉的选项：各自有记录的日期列表。
    const days = await daysP;
    if(days) LOG_DAYS = days;
    // 已归档日期的明细已删除且无法进入：
    // 当前停留在该日期（页面未刷新）时，退回列表中的最近日期。
    for(const [key, list] of [['flowDay', LOG_DAYS.decisions], ['sampleDay', LOG_DAYS.samples]]){
      if(state[key] && Array.isArray(list) && list.length && !list.includes(state[key])) state[key] = list[0];
    }
    if(logBox){
      const day = effDay(state.flowDay), today = ymd(new Date());
      // 今天读取内存数据（刷新频繁）；历史日期读取落盘文件。
      // 从方块详情跳转时一律读取落盘文件：内存数据上限为 DEC_MAX（800 条），
      // 超过后早期记录不在其中，无法定位高亮行。
      const fromFile = (day !== today) || !!FLOW_FOCUS;
      dec = fromFile
        ? await getJson('/api/decisions?day=' + day)
        : await getJson('/api/decisions?n=800');
      // past 表示查看的不是今天，控制「运行状况只反映当前」提示与自动刷新，
      // 不能用 fromFile 替代。
      dec.past = (day !== today);
    }
    // 抽样两个接口：当前会话（内存）与当日抽样记录（落盘）。
    // 获取失败时该板块不显示，不影响其他板块。
    if(smpBox){
      try { smp = await getJson('/api/sampling'); } catch { smp = null; }
      try { smpLog = await getJson('/api/samples?day=' + effDay(state.sampleDay)); }
      catch { smpLog = null; }
    }
  } catch(e){
    (logBox || smpBox || sumBox).innerHTML =
      '<div class="msg err">连不上本地服务：' + esc(e.message) + '</div>';
    return false;
  }
  if(logBox){
    // 重绘前记录滚动位置：整块 innerHTML 替换后 scrollTop 归零，
    // 不恢复会导致每 5 秒将内容顶回顶部。
    const oldWrap = logBox.querySelector('.ck2-scroll');
    const keepTop = oldWrap ? oldWrap.scrollTop : 0;
    const anch = scrollAnchor(oldWrap);      // 有锚点时按锚点还原，否则恢复 scrollTop
    // 数据未变化时跳过重绘：避免每 5 秒重建 DOM 并打断悬停与文本选中状态。
    // 指纹由最新记录时刻、条数、缓存条数与当前日期组成。
    // force 用于手动刷新（如申诉改变结论但条数未变）。
    const items = (dec && dec.items) || [];
    // 开发者模式会增减「决策依据 / 结论来源」两列，指纹必须包含 DEV_MODE，
    // 否则切换后不会重绘。
    const sig = [dec.past ? 'past' : 'now', items.length, items[0] ? items[0].ts : 0,
                 (st && st.cache && st.cache.count) || 0, effDay(state.flowDay),
                 DEV_MODE ? 'dev' : 'user'].join('|');
    // 表格不存在（切页后容器重建）时必须重绘，否则显示空白。
    const hasTable = !!logBox.querySelector('.ck2-scroll');
    if(force || !hasTable || sig !== FLOW_SIG){
      FLOW_SIG = sig;
      // 查看历史日期时，「运行状况」为当前状态，与所选日期无关。
      logBox.innerHTML = flowHtml(st, dec);
      const nw = logBox.querySelector('.ck2-scroll');
      if(nw){
        if(anch) restoreAnchor(nw, anch); else nw.scrollTop = keepTop;
        // 滚动到底部附近时追加 200 行。每次重绘都会重建节点，
        // 因此监听器需在每次重绘后重新绑定。
        nw.onscroll = () => {
          if(nw.scrollTop + nw.clientHeight < nw.scrollHeight - 120) return;
          if(FLOW_SHOWN >= FLOW_TOTAL) return;
          FLOW_SHOWN += FLOW_PAGE;
          FLOW_SIG = '';
          loadWindowPanel(true);
        };
      }
      // 从方块详情跳转时滚动到高亮段，须位于恢复滚动位置之后执行。
      // 仅在 pending 为真时滚动一次，后续自动刷新不再滚动。
      if(nw && FLOW_FOCUS && FLOW_FOCUS.pending){
        FLOW_FOCUS.pending = false;
        const lit = nw.querySelector('tr.flowhit');
        if(lit){
          const wr = nw.getBoundingClientRect(), r = lit.getBoundingClientRect();
          nw.scrollTop = Math.max(0, nw.scrollTop + (r.top - wr.top) - nw.clientHeight / 4);
        }
      }
    }
  }
  // ── 内容抽样：两个 tab，各自一份指纹 ──────────────────────────────
  // 指纹与滚动保留的作用：面板每 5 秒整块替换，新表格 scrollTop 归零，
  // 不保留会周期性地将内容顶回顶部。
  if(smpBox){
    const ss = (smp && smp.sessions) || [];
    const si = (smpLog && smpLog.items) || [];
    const sig = [state.smpTab || 'live', effDay(state.sampleDay),
                 ss.map(s => [s.key, s.activeS, s.nextS, s.checks, s.coolingS,
                              s.last ? s.last.at : 0].join(':')).join(','),
                 si.length, si[0] ? si[0].ts : 0,
                 JSON.stringify(st.noContent || [])].join('|');
    // 以 .ck2 判断表格是否存在：两张表复用缓存管理的外壳，空表同样渲染。
    const has = !!smpBox.querySelector('.ck2');
    if(force || !has || sig !== SMP_SIG){
      SMP_SIG = sig;
      const keepTops = [...smpBox.querySelectorAll('.ck2-scroll')].map(e => e.scrollTop);
      const sameTab = smpBox.dataset.smpTab === (state.smpTab || 'live');
      smpBox.innerHTML = samplingHtml(smp, smpLog);
      // 切换 tab 时不恢复滚动位置：两个 tab 的表格不同。
      if(sameTab) [...smpBox.querySelectorAll('.ck2-scroll')]
        .forEach((e, i) => { if(keepTops[i]) e.scrollTop = keepTops[i]; });
      smpBox.dataset.smpTab = state.smpTab || 'live';
    }
  }
  if(sumBox) sumBox.innerHTML = winUsageHtml();
  // 四张表绘制完成后统一执行自适应（列头换行 → 缩小字号 → 省略号 + title）。
  fitTables(document);
  return true;
}

// 类别的中文短名，缓存表、申诉回执与判定提示共用。
function catShort(c){
  if(c === 'entertainment') return '娱乐';
  if(c === 'work') return '办公学习';
  if(c === 'neutral') return '中性软件';
  return '（没有）';
}

// 抽样最近一次结果：失败行标红，并保留当时截图。
/**
 * 落盘的抽样流水 → 与内存记录同一形状（sampleCell 仅接受该形状）。
 * 字段名两套：流水中为 ts / r，内存中为 at / reason；此处仅做翻译。
 */
function logRowOf(x){
  return { at: x.ts, status: x.status, code: x.code, detail: x.detail, by: x.by, via: x.via, why: x.why,
           d: x.d, c: x.c, reason: x.r,
           activeS: x.activeS, ownS: x.ownS, carriedS: x.carriedS,
           nowApp: x.nowApp || '', nowCls: x.nowCls || '', nowTitle: x.nowTitle || '',
           manual: !!x.manual };
}

function sampleCell(l){
  const t = new Date(l.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const st = resultStateOf(l);
  const rc = reasonOf(l);
  // 无效 / 未执行：说明就是代码键文案；旧行没有键，退回当时的 `why`。
  const memo = rc ? '<span class="hint" title="' + esc(rc.d) + '">' + esc(rc.t) + '</span>'
                  : (l.why ? '<span class="hint">' + esc(l.why) + '</span>' : '');
  if(st === 'INVALID'){
    return '<span style="color:var(--bad-text)">✕ 无效</span>　' + t + (memo ? '<br>' + memo : '');
  }
  if(st === 'NOT_RUN'){
    return '<span style="color:var(--dim2)">未执行</span>　' + t + (memo ? '<br>' + memo : '');
  }
  // 门槛判据与判定其他位置保持一致（使用大于等于）。
  const hit = l.d != null && l.d >= 0.6 && l.c >= 0.6;
  // 仅输出三行：时间 + 判定结果 + 分数 / 取证 / 理由。
  return t + '　'
    + (hit ? '<span style="color:var(--bad-text)">分心</span>' : '<span style="color:var(--ok-text)">非分心</span>')
    + (l.d != null ? '　' + l.d + ' / ' + l.c : '')
    + '<br><span class="hint">取证：<b>' + (l.via === 'uia' ? 'UIA' : '截图+OCR') + '</b>'
    + (l.by === 'vision' ? '（走读图）' : '') + '</span>'
    + (l.reason ? '<br><span class="hint">' + esc(l.reason) + '</span>' : '');
}

// ── 抽样记录 ──────────────────────────────────────────────
// 记录当天每一次实际抓屏 / 读屏，四种结果全部记录（成功 / 无文字走读图 / 失败 / 取消）。
// 单独成表的原因：实时表为内存会话表（最多 8 行、仅保留最近一次，重启即清空），
// 无法反映全天抽样次数。
// 隐私：不存储屏幕原文，仅存储读到的前 60 字。
// 结果只有三值（有效 / 无效 / 未执行）；原因使用代码键，文案仅在本表中定义。
const RESULT_STATES = {
  VALID:   { t: '有效',   c: 'var(--ok-text)',  d: '到点抽样并拿到结论（含走读图）' },
  INVALID: { t: '无效',   c: 'var(--bad-text)', d: '到点抽样，没有可用结论' },
  NOT_RUN: { t: '未执行', c: 'var(--dim2)',     d: '到点没有发生抽样' },
};
const REASON_CODES = {
  'grab-failed':         { t: '屏幕捕获失败',     d: '细分原因：窗口不可见、本机未配置 OCR、无法获取画面、脚本异常（HRESULT）、窗口已切换' },
  'grab-ad':             { t: '开屏广告',         d: '检测到微信小程序开屏广告，该画面不参与内容判定，稍后重新抽样' },
  'model-no-key':        { t: '未配置密钥',       d: '配置入口：设置 › API 密钥' },
  'model-no-vision':     { t: '不支持图像输入',   d: '未配置读图模型，或当前模型不支持图像输入' },
  'model-no-answer':     { t: '无有效结论',       d: '模型未返回可解析的判定结果' },
  'skip-browser':        { t: '浏览器窗口跳过',   d: '浏览器窗口不参与桌面抽样' },
  'skip-self':           { t: '程序自身窗口跳过', d: '当前窗口属于本程序，不参与自身内容抽样' },
  'skip-wechat':         { t: '微信窗口跳过',     d: '检测到微信窗口，跳过本次抽样' },
  'skip-rule':           { t: '命中规则名单',     d: '当前窗口命中跳过抽样的规则名单' },
  'skip-cap':            { t: '抽样配额已用尽',   d: '当日抽样配额或读图配额均已用尽' },
  'skip-pass':           { t: '临时放行中',       d: '当前窗口处于临时放行期限内' },
  'skip-capture-denied': { t: '命中禁止截图名单', d: '当前程序命中禁止截图名单，跳过本次抽样' },
};
/** 结果三值。旧行 CHECK_* 在此映射；实时状态的会话结论同样经过此函数。 */
function resultStateOf(x){
  if(x.status === 'VALID' || x.status === 'INVALID' || x.status === 'NOT_RUN') return x.status;
  if(x.status === 'CHECK_SUCCESS' || x.status === 'CHECK_NO_TEXT') return 'VALID';
  if(x.status === 'CHECK_FAILED') return 'INVALID';
  return 'NOT_RUN';
}
/** 原因码 → 文案（细节写入 title）。旧行无代码键时返回 null，由调用方退回 why。 */
function reasonOf(x){
  const c = x.code && REASON_CODES[x.code];
  if(!c) return null;
  return { t: c.t, d: c.d + (x.detail ? '（' + x.detail + '）' : '') };
}

function sampleLogHtml(log){
  const day = effDay(state.sampleDay);
  const items = (log && log.items) || [];
  const head = '<table><colgroup><col style="width:88px"><col>'
    + '<col style="width:100px"><col style="width:84px"><col style="width:84px">'
    + '<col style="width:104px"><col style="width:104px"><col style="width:220px"></colgroup>'
    + '<thead><tr>'
    + '<th>时间</th><th><span title="上面是当时正在跟踪的那个会话；「当时前台」是这一拍真正站在前台的窗口 —— 两者不同，说明是前台切走造成的跳过">窗口</span><br><span class="hint">进程 / 类名 / 标题</span></th>'
    + '<th>结果</th><th>分心倾向</th><th>判定把握</th><th>取证</th><th>活跃</th>'
    + '<th>说明</th></tr></thead><tbody>';
  if(!items.length){
    return head + '<tr><td colspan="8" class="ck2-emptytd">'
      + ((log && log.pruned) ? esc(deletedCopy('samples'))
        : '今日暂无抽样记录')
      + '</td></tr></tbody></table>';
  }
  let h = head;
  for(const x of items){
    const st = resultStateOf(x);
    const s = RESULT_STATES[st] || { t: '—', c: 'var(--dim2)', d: '' };
    const rc = reasonOf(x);
    const bad = st === 'INVALID';
    const t = new Date(x.ts).toLocaleTimeString('zh-CN',
      { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    // 「判作分心 / 非分心」按当时两道门槛计算（使用大于等于）。
    const hit = x.d != null && x.c != null && x.d >= 0.6 && x.c >= 0.6;
    h += '<tr' + (bad ? ' style="background:var(--row-bad)"' : '') + '>'
      + '<td>' + t + (x.manual ? '<br><span style="color:var(--warn-text)">手动</span>' : '') + '</td>'
      + '<td>' + cellCut(x.app, 40)
      +   '<br><span class="hint">' + cellCut(x.cls || '—', 48) + '</span>'
      +   '<br><span class="hint">' + cellCut(x.title || '—', 60) + '</span>'
      // 诊断行专用：显示该采样时刻的实际前台窗口。
      // 与会话窗口不同时显示，用于区分「窗口自身等待」与「前台已切走」。
      +   (x.status === 'CHECK_SKIP' && x.nowApp !== undefined
            ? (x.nowApp
                ? (x.nowApp !== x.app
                    ? '<br><span class="hint">当时前台：' + cellCut(x.nowApp, 14) + ' / '
                      + cellCut(x.nowCls || '—', 12) + ' / ' + cellCut(x.nowTitle || '—', 16) + '</span>'
                    : '')
                : '<br><span class="hint">当时前台：没有（最小化 / 锁屏 / 切走）</span>')
            : '')
      + '</td>'
      + '<td><span style="color:' + s.c + '" title="' + esc(s.d) + '">' + esc(s.t) + '</span></td>'
      + '<td>' + (x.d == null ? '<span class="hint">—</span>'
          : '<span style="color:' + (hit ? 'var(--bad-text)' : 'var(--text2)') + '">' + x.d + '</span>') + '</td>'
      + '<td>' + (x.c == null ? '<span class="hint">—</span>' : x.c) + '</td>'
      + '<td>' + (x.via ? (x.via === 'uia' ? 'UIA' : '截图+OCR') : '<span class="hint">—</span>')
      +   (x.by === 'vision' ? '<br><span class="hint">读图</span>' : '') + '</td>'
      + '<td style="white-space:nowrap">'
      +   (st === 'NOT_RUN' ? '<span class="hint">—</span>'
          : x.manual ? '<span class="hint">—</span>'
          : (x.ownS != null ? x.ownS : x.activeS) + 's'
            + '<br><span class="hint">第 ' + (x.nth || 0) + ' 次</span>') + '</td>'
      + '<td>' + (st === 'VALID'
          ? ((x.r ? '<span style="color:var(--text2)">' + cellCut(x.r, 40) + '</span>' : '')
             + (x.text ? (x.r ? '<br>' : '') + '<span class="hint">原文「' + cellCut(x.text, 26) + '」</span>' : '')
             || '<span class="hint">—</span>')
          : rc
            ? '<span title="' + esc(rc.d) + '">' + esc(rc.t) + '</span>'
            // 旧行无代码键：显示原有 why，不翻译。
            : (x.why ? '<span class="hint">' + cellCut(x.why, 40) + '</span>' : '<span class="hint">—</span>'))
      + '</td>'
      + '</tr>';
  }
  return h + '</tbody></table>';
}

// 内容抽样分两个横向 tab：
//   · 实时状态 —— 当前跟踪的窗口及其进度（内存会话表，重启后清空）
//   · 抽样记录 —— 已发生的抽样流水（落盘，按天翻阅）
// 两个 tab 各自独立，不合并到同一张表。
function samplingHtml(st, log){
  if(!st) return '';
  const tab = state.smpTab === 'log' ? 'log' : 'live';
  const rows = st.sessions || [];
  const items = (log && log.items) || [];
  // 两张表复用缓存管理的表格 UI；无数据时同样渲染表格框架，
  // 避免空态与有数据之间切换时布局跳动。
  const tabs = '<div class="ck2-tabs">'
    + '<button type="button" class="ck2-tab' + (tab === 'live' ? ' on' : '') + '" data-smptab="live">'
    +   '实时状态 · ' + rows.length + '</button>'
    + '<button type="button" class="ck2-tab' + (tab === 'log' ? ' on' : '') + '" data-smptab="log">'
    +   '抽样流水 · ' + items.length + '</button>'
    + '</div>';
  // 日期控件固定于左侧，两个 tab 紧随其后，使三页的日期控件 x 坐标一致。
  // 「实时状态」仅显示今天且不可改；「抽样记录」支持按天翻阅。
  const dayBar = tab === 'live'
    ? '<span class="daynav daypick">'
      + '<button class="datefield-step" type="button" disabled title="实时状态只看今天">‹</button>'
      + '<button class="datefield datebtn daybtn" type="button" disabled title="实时状态只看今天">'
      +   '<span class="dptext">' + ymd(new Date()).replace(/-/g, '/') + '</span>'
      +   '<svg class="icon sm" viewBox="0 0 20 20" fill="currentColor" opacity=".8">'
      +     '<path d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4z"/>'
      +   '</svg></button>'
      + '<button class="datefield-step" type="button" disabled title="实时状态只看今天">›</button></span>'
    : dayPickHtml('sample', LOG_DAYS.samples, effDay(state.sampleDay));
  const right = tab === 'live'
    ? '<span class="hint" style="margin:0; display:inline-flex; align-items:center; gap:8px">'
      + '<span class="ck2-ttl">今日成功抽样 <b>' + (st.today || 0) + '</b> 次</span>'
      + (st.running ? '<span class="ck2-tag infoc">正在抽样…</span>' : '')
      + '<button class="refresh-ico" type="button" data-act="flowrefresh"'
      +   ' title="每 5 秒自动刷新">↻</button>'
      + '</span>'
    : '';
  // 说明位于表格下方；「抽样记录」页脚显示当天统计。
  const note = tab === 'live'
    ? '<div class="smpnote" style="margin:0">'
      + '抽样机制：系统按分类周期触发截图与文字识别；敏感应用可在「规则配置 › 隐私保护」中配置防截屏进程白名单。'
      + '</div>'
    : sampleLogStatsHtml(log);
  return '<div class="ck2">'
    + '<div class="ck2-cluster">'
    +   '<div style="display:flex; align-items:center; gap:14px; min-width:0">' + dayBar + tabs + '</div>'
    +   '<div class="ck2-right">' + right + '</div></div>'
    + '<div class="ck2-scroll">'
    +   (tab === 'log' ? sampleLogHtml(log) : samplingLiveHtml(st, log))
    + '</div>'
    + '<div class="ck2-foot">' + note + '</div>'
    + '</div>';
}

/** 「抽样记录」页脚统计（同一日期、同一口径）。 */
function sampleLogStatsHtml(log){
  const items = (log && log.items) || [];
  const n = s => items.filter(x => resultStateOf(x) === s).length;
  const manual = items.filter(x => x.manual).length;
  return '<div class="smpnote" style="margin:0">今日流水 <b>' + items.length + '</b> 次'
    + '　·　有效 <b>' + n('VALID') + '</b>'
    + '　·　无效 <b>' + n('INVALID') + '</b>'
    + '　·　未执行 <b>' + n('NOT_RUN') + '</b>'
    + (manual ? '　·　其中手动按的 ' + manual + ' 次' : '')
    + '</div>';
}

// 「实时状态」tab：当前跟踪的窗口及其进度（内存会话表）。
function samplingLiveHtml(st, log){
  const rows = st.sessions || [];

  // 「最近一次」从当天抽样流水中读取，不从内存会话对象读取。
  // 会话为一次连续停留，窗口关闭重开会新建会话，lastCheck 随之丢失，
  // 会出现「已抽 2 次」与「最近一次：还没抽过」并存的情况。
  // 流水落盘、按窗口键索引、重启后仍在，与「已抽」口径一致。
  const lastByKey = new Map();
  for(const x of ((log && log.items) || [])){
    if(!x.key) continue;
    const cur = lastByKey.get(x.key);
    if(!cur || (x.ts || 0) > (cur.ts || 0)) lastByKey.set(x.key, x);
  }

  let h = '<table><colgroup><col><col style="width:110px"><col style="width:120px">'
    + '<col style="width:130px"><col style="width:110px"><col></colgroup>'
    + '<thead><tr>'
    + '<th>窗口</th><th>类别</th>'
    + '<th title="当前处于前台，时长持续累计（离开时暂停，返回后继续）">连续活跃时长</th>'
    + '<th title="下一检查点阈值：累计活跃达该秒数时触发抽样">下一检查点阈值</th>'
    + '<th>成功抽样次数</th><th>最近一次记录状态</th></tr></thead><tbody>';
  if(st.error){
    h += '<tr><td colspan="6" class="ck2-emptytd">抽样这一档没起来：' + esc(st.error) + '</td></tr>';
  } else if(!rows.length){
    h += '<tr><td colspan="6" class="ck2-emptytd">'
      + '当前无跟踪窗口'
      + '</td></tr>';
  } else {
    for(const s of rows){
      // 会话记录可能带有失败截图，流水记录跨会话保留；取时间较新者，
      // 保证截图可打开且会话已结束的窗口仍有记录。
      const lg = lastByKey.get(s.key);
      const useLog = !!lg && !(s.last && (s.last.at || 0) >= (lg.ts || 0));
      const last = useLog ? logRowOf(lg) : (s.last || null);
      const red = !!(last && resultStateOf(last) === 'INVALID');
      const cooling = (s.coolingS || 0) > 0;
      // 失败行标红，冷静期行标黄。
      const bg = red ? '; background:var(--row-bad)' : (cooling ? '; background:var(--row-warn)' : '');
      h += '<tr style="' + bg.replace(/^; /, '') + '">'
        + '<td style="max-width:220px">'
        + (s.current ? '<b>' + esc(s.app) + ' ←</b>' : esc(s.app))
        + '<br><span class="hint">' + esc(s.title) + '</span></td>'
        + '<td>' + catLabel(s.cat, s.catPending) + '</td>'
        // 「连续活跃时长」为该窗口在前台的累计时长，只增不减。
        // 切走时数值冻结，不归零。
        + '<td title="' + esc(s.current
              ? '当前处于前台，时长持续累计（离开时暂停，返回后继续）'
              : '当前不在前台（已离开 ' + (s.awayS >= 60 ? Math.round(s.awayS / 60) + ' 分钟' : s.awayS + ' 秒')
                + '），时长累计已暂停') + '">'
        + s.activeS + 's'
        // 冷静期：累计时长暂停，不随遮罩下的停留增长。
        + (cooling ? '<br><span style="color:var(--warn-text)">冷静中 ' + s.coolingS + 's</span>' : '')
        + '</td>'
        // 「下一检查点阈值」为下一个检查点的门槛值（累计活跃秒数）。
        // 不显示倒计时。
        + '<td title="下一检查点阈值：累计活跃达 ' + (s.nextThrS || 0) + ' 秒时触发抽样'
              + (s.current ? '（还差 ' + (s.nextS || 0) + ' 秒）' : '') + '">'
        + (s.nextThrS || 0) + 's</td>'
        + '<td>' + s.checks
        + (s.fails ? '　<span style="color:var(--bad-text)">失败 ' + s.fails + '</span>' : '')
        + (s.halted ? '<br><span style="color:var(--bad-text)">已停手</span>' : '') + '</td>'
        + '<td>' + (last ? sampleCell(last) : '<span class="hint">尚未抽样</span>') + '</td>'
        + '</tr>';
    }
  }
  h += '</tbody></table>';
  if(rows.some(s => s.halted)){
    h += '<div class="smpnote" style="margin:8px 0 0; color:var(--bad-text)">'
      + '窗口连续失败到上限后，本轮会话不再抽取 —— 待该窗口重新打开，或切走后重新进入。'
      + '</div>';
  }
  return h;
}

/**
 * 申诉面板：填写理由并上传截图，交由 AI 裁决。
 * 两者均为必需：理由用于确定核查方向；截图避免仅依据单方陈述，
 * 否则申诉将失去门槛。
 * 服务端同样校验（理由为空或未配置读图模型时直接拒绝）。
 */
// ── 危险操作确认 ──────────────────────────────────────────
// 规则：所有用户可触发的删除 / 清空 / 重置操作，一律先弹确认框。
// 新增此类按钮时调用该函数，不直接执行。
// 返回 Promise<boolean>：确认 true，取消 false。
// Esc / 点击遮罩 = 取消，Enter = 确认。
// 该弹窗为全屏遮罩样式，仅用于危险操作确认；
// 方块详情等贴合内容的小框使用 #blkbox，两者不可混用。
// cancel 传空串时不显示取消按钮，仅作为通知使用。
function showBox({ title, body, ok = '确定', cancel = '取消', danger = false }){
  return new Promise(resolve => {
    const old = $('modalBox');
    if(old) old.remove();
    const box = document.createElement('div');
    box.id = 'modalBox';
    box.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,.62); z-index:99;'
      + 'display:flex; align-items:center; justify-content:center';
    box.innerHTML =
        '<div style="background:var(--panel); border:1px solid var(--line); border-radius:10px;'
      + ' width:460px; max-width:92vw; max-height:86vh; overflow:auto; scrollbar-gutter:stable;'
      + ' padding:18px 20px; color:var(--text2)">'
      + '<div style="font-size:var(--t-4); font-weight:600; color:var(--fg); margin-bottom:10px">'
      +   esc(title) + '</div>'
      + '<div style="font-size:var(--t-3); line-height:1.75">' + body + '</div>'
      + '<div style="display:flex; gap:10px; justify-content:flex-end; margin-top:18px">'
      +   (cancel ? '<button class="ghost" id="boxNo">' + esc(cancel) + '</button>' : '')
      +   '<button class="' + (danger ? 'danger-solid' : 'primary') + '" id="boxYes">' + esc(ok) + '</button>'
      + '</div></div>';
    document.body.appendChild(box);

    const done = v => {
      document.removeEventListener('keydown', onKey);
      box.remove();
      resolve(v);
    };
    const onKey = e => {
      if(e.key === 'Escape') done(false);
      else if(e.key === 'Enter') done(true);
    };
    const no = box.querySelector('#boxNo');
    if(no) no.addEventListener('click', () => done(false));
    box.querySelector('#boxYes').addEventListener('click', () => done(true));
    box.addEventListener('click', e => { if(e.target === box) done(false); });   // 点遮罩 = 关掉
    document.addEventListener('keydown', onKey);
    // 焦点落在取消按钮；无取消按钮时落在确认按钮。
    (no || box.querySelector('#boxYes')).focus();
  });
}

// 危险操作统一入口（删除类操作必须先弹确认框）。
const askDanger = opts => showBox(opts);

/**
 * 保存按钮的统一状态（全站所有保存按钮共用）。
 *   无改动 → 按钮置灰不可点，不显示提示；
 *   有改动 → 按钮高亮，显示「尚未保存更改」；
 *   成功   → 红字消失，按钮置灰，「已保存」三秒后淡出；
 *   失败   → 保持高亮与提示文字。
 * 用法：
 *   const gate = saveGate($('xxSave'), $('xxMsg'));   // 第三个参数可替换提示样式前缀（默认 hint）
 *   gate.touch();  gate.done('已保存');  gate.fail('保存失败：…');  gate.idle();
 * 按钮文字固定为「保存」，状态仅通过灰 / 亮表示。
 * 第四个参数 quiet=true：改动时不显示「尚未保存更改」（仅用于「AI 调用限额配置」页），
 * 失败提示照常显示。
 */
function saveGate(btn, msg, baseCls, quiet){
  const cls = baseCls || 'hint';
  let tFade = 0, tClear = 0;
  const paint = (text, kind) => {
    if(!msg) return;
    clearTimeout(tFade); clearTimeout(tClear);
    msg.className = cls + (kind ? ' ' + kind : '');
    msg.textContent = text || '';
    msg.style.transition = 'none';
    msg.style.opacity = text ? '1' : '0';
  };
  const idle = () => {
    btn.disabled = true;
    btn.classList.remove('dirty');
    btn.classList.remove('saved');
    paint('', '');          // 无改动时不显示提示文字
  };
  idle();
  return {
    btn,
    touch(){
      btn.disabled = false;
      btn.classList.add('dirty');
      btn.classList.remove('saved');
      paint(quiet ? '' : '尚未保存更改', 'pending');
    },
    done(text){
      idle();
      paint(text || '已保存', 'ok');
      if(!msg) return;
      tFade = setTimeout(() => {
        msg.style.transition = 'opacity .5s';
        msg.style.opacity = '0';
        tClear = setTimeout(() => { msg.textContent = ''; msg.className = cls; }, 520);
      }, 3000);
    },
    fail(text){
      btn.disabled = false;
      btn.classList.add('dirty');
      paint(text || '保存失败', 'pending');
    },
    idle,
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  缓存管理 › 申诉面板
//  两种申诉共用一套布局：
//    · 软件类别：应用级缓存行「申诉」→ 修改程序类别；
//    · 站点性质：站点属性行「申诉」→ 修改域名类别。
//  内容级缓存与页面结论没有申诉入口。
//  文案来自用户确认稿；截图仅允许本地文件，不自动截屏。
// ═══════════════════════════════════════════════════════════════════════
async function showCacheAppeal(kind, item){
  const old = $('cacheAppealBox');
  if(old) old.remove();
  if(!item) return;
  // 额度预检：点击「申诉」时先查询，额度耗尽时不打开表单。
  let capState = null;
  try{ capState = await getJson('/api/appeal-cap'); }
  catch(e){ /* 服务不可用时照常打开表单，提交时再提示 */ }
  if(capState && capState.exhausted){ showAppealCap(capState.dialog); return; }
  const isSite = kind === 'site';
  const scopeText = e => e.scope === 'entry' ? '仅默认入口'
    : e.scope === 'path' ? '指定路径' : '全站生效';
  const CATS = [['entertainment', '娱乐'], ['work', '办公学习'], ['neutral', '中性软件']];
  const KINDS = ['work', 'life', 'trade', 'mixed', 'entertain']
    .map(k => [k, SITE_KIND_NAME[k]]);
  const opts = isSite ? KINDS : CATS;

  // 诊断块：仅显示该条目自身信息。
  const diag = isSite
    ? '<div><span class="k">域名：</span>' + esc(item.host) + '</div>'
      + '<div><span class="k">当前性质：</span>' + esc(SITE_KIND_NAME[item.kind] || '未判定') + '</div>'
      + '<div><span class="k">生效范围：</span>' + esc(scopeText(item)) + '</div>'
      + '<div><span class="k">分类依据：</span>' + esc(item.reason || '—') + '</div>'
    : '<div><span class="k">进程：</span>' + esc(item.app) + '</div>'
      + '<div><span class="k">当前类别：</span>' + esc(catShort(item.cat) || '未定') + '</div>'
      + '<div><span class="k">当前策略：</span>' + esc(ck2StrategyText(item)) + '</div>';

  const box = document.createElement('div');
  box.id = 'cacheAppealBox';
  box.className = 'ap2-mask';
  box.innerHTML =
      '<div class="ap2-card">'
    +   '<div class="ap2-hd"><span class="ap2-dot"></span>'
    +     '<h2 class="ap2-title">申诉：纠正当前判定</h2>'
    +     '<span class="ap2-badge">FOXUS</span></div>'
    +   '<div class="ap2-diag">' + diag + '</div>'
    +   '<div class="ap2-body">'
    +     '<div class="ap2-field">'
    +       '<span class="ap2-label">① ' + (isSite ? '更正站点性质' : '更正软件类别')
    +         '<span class="ap2-req">*</span></span>'
    +       '<div class="ap2-pills">'
    +         opts.map(([v, name]) => '<button type="button" class="ap2-pill" data-k="' + v + '">'
              + esc(name) + '</button>').join('')
    +       '</div>'
    +       '<div class="ap2-note">' + (isSite
              ? '采纳后，该域名的所有页面均按该性质计。'
              : '采纳后，该程序的所有窗口均按此类别计。') + '</div>'
    +     '</div>'
    +     '<div class="ap2-field">'
    +       '<span class="ap2-label">② 申诉理由<span class="ap2-req">*</span></span>'
    +       '<textarea class="ap2-textarea" id="ap2Note" rows="3" maxlength="200" spellcheck="false"'
    +         ' placeholder="' + (isSite
              ? '例如：该站点用于检索学术论文，非娱乐信息流'
              : '例如：该程序只用于课程学习与论文阅读，不属于娱乐消遣') + '"></textarea>'
    +       '<div class="ap2-count" id="ap2Count">0 / 200</div>'
    +     '</div>'
    +     '<div class="ap2-field">'
    +       '<span class="ap2-label">③ 证据截图</span>'
    +       '<div class="ap2-shot">'
    +         '<button type="button" class="ap2-btn" id="ap2Pick">本地图片</button>'
    +         '<span class="ap2-note">仅支持本地上传，图片不超过 6MB。</span>'
    +         '<input type="file" id="ap2File" accept="image/png,image/jpeg,image/webp" style="display:none">'
    +       '</div>'
    +       '<div class="ap2-thumb" id="ap2Thumb"><img id="ap2Img" alt=""><span id="ap2ThumbName"></span>'
    +         '<span class="ap2-thumb-del" id="ap2Clear">移除</span></div>'
    +     '</div>'
    +     '<div class="ap2-act">'
    +       '<button type="button" class="ap2-btn primary" id="ap2Send">提交</button>'
    +       '<button type="button" class="ap2-btn" id="ap2Cancel">取消</button>'
    +     '</div>'
    +     '<div class="ap2-msg" id="ap2Msg"></div>'
    +     '<div class="ap2-reject" id="ap2Reject">'
    +       '<div class="ap2-reject-why" id="ap2RejectWhy"></div>'
    +       '<div id="ap2RejectShot" hidden>补充截图后重试更利于裁决。</div>'
    +     '</div>'
    +   '</div>'
        + '</div>';
  document.body.appendChild(box);

  let picked = '';
  let imgData = '', imgName = '';
  const msg = $('ap2Msg');
  const say = (text, cls) => { msg.className = 'ap2-msg' + (cls ? ' ' + cls : ''); msg.textContent = text || ''; };
  const showThumb = () => {
    const t = $('ap2Thumb');
    t.classList.toggle('on', !!imgData);
    if(imgData){ $('ap2Img').src = imgData; $('ap2ThumbName').textContent = imgName; }
  };
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if(e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  box.addEventListener('click', e => { if(e.target === box) close(); });
  // 必填项未齐或所选站点性质与当前一致时，「提交」保持置灰。
  const refreshSend = () => {
    const same = isSite && item.kind && picked === item.kind;
    $('ap2Send').disabled = !picked || !$('ap2Note').value.trim() || same;
  };

  for(const b of box.querySelectorAll('.ap2-pill')){
    b.addEventListener('click', () => {
      picked = b.dataset.k;
      for(const x of box.querySelectorAll('.ap2-pill')){
        x.classList.toggle('on', x === b);
      }
      // 站点性质申诉：所选与当前一致时提示并禁用提交。
      const SAME_KIND_MSG = '申诉站点性质不得与已有判定结论相同。';
      if(isSite && item.kind && picked === item.kind){
        say(SAME_KIND_MSG, 'err');
      }else if(msg.textContent.startsWith(SAME_KIND_MSG)){
        say('');
      }
      refreshSend();
    });
  }
  $('ap2Note').addEventListener('input', () => {
    $('ap2Count').textContent = $('ap2Note').value.length + ' / 200';
    refreshSend();
  });
  $('ap2Pick').addEventListener('click', () => $('ap2File').click());
  $('ap2File').addEventListener('change', () => {
    const f = $('ap2File').files && $('ap2File').files[0];
    if(!f) return;
    if(f.size > 6 * 1024 * 1024){ say('图片大小不得超过 6MB，请更换较小图片。', 'err'); return; }
    const fr = new FileReader();
    fr.onload = () => { imgData = String(fr.result); imgName = f.name || '本地图片'; showThumb(); say(''); };
    fr.onerror = () => say('无法读取该图片，请重新选择。', 'err');
    fr.readAsDataURL(f);
  });
  $('ap2Clear').addEventListener('click', () => {
    imgData = ''; imgName = '';
    $('ap2File').value = '';
    $('ap2Img').removeAttribute('src');
    showThumb();
  });
  $('ap2Cancel').addEventListener('click', close);

  $('ap2Send').addEventListener('click', async () => {
    const note = $('ap2Note').value.trim();
    if(!picked) return say(isSite ? '请选择更正后的站点性质。' : '请选择更正后的软件类别。', 'err');
    if(!note) return say('请填写申诉理由。', 'err');
    if(note.length > 200) return say('申诉理由不超过 200 字。', 'err');
    $('ap2Reject').classList.remove('on');
    say(imgData ? '正在读图并提交 AI 裁决…' : '正在提交 AI 裁决…');
    $('ap2Send').disabled = true;
    try{
      // 不能使用 getJson：它遇到 error 即抛出，会将「额度用完 / 黑名单」
      // 误报为「无法连接本地服务」。此处需获取原始 JSON 自行分辨。
      const rsp = await fetch(isSite ? '/api/site-correct' : '/api/window-correct', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isSite
          ? { host: item.host, kind: picked, note, image: imgData }
          : { key: String(item.app || '').toLowerCase() + '\u0000\u0000',
              verdict: '', cat: picked, note, image: imgData }),
      });
      const j = await rsp.json().catch(() => ({}));
      if(j.code === 'appeal-cap'){
        say('');
        showAppealCap(j.dialog, close);
        $('ap2Send').disabled = false;
        return;
      }
      // 服务端的语义错误原样显示；catch 只接网络与技术故障。
      if(j.error){
        say(j.error, 'err');
        $('ap2Send').disabled = false;
        return;
      }
      if(j.accepted){
        const name = isSite ? (SITE_KIND_NAME[picked] || picked) : catShort(picked);
        say(isSite
          ? 'AI 已采纳：该域名从现在起按「' + name + '」计。'
          : 'AI 已采纳：该程序从现在起按「' + name + '」计。', 'ok');
        if(isSite) await loadBrowserCache();
        else await loadWindowCache();
        setTimeout(close, 2500);
        return;
      }
      // 驳回：原因与后续操作显示在驳回块中。
      say('');
      $('ap2RejectWhy').textContent = j.why
        ? 'AI 未采纳：' + j.why
        : 'AI 未采纳，申诉理由与当前判定依据不符';
      $('ap2RejectShot').hidden = !!imgData;
      $('ap2Reject').classList.add('on');
      $('ap2Send').disabled = false;
    }catch(e){
      say('无法连接 Foxus 本地服务，请确认 Foxus 正在运行后重试。', 'err');
      $('ap2Send').disabled = false;
    }
  });

  refreshSend();
  $('ap2Note').focus();
}

// ═══════════════════════════════════════════════════════════════════════
//  Browser observer 页
//
//  设置与扩展读写同一份数据（本地服务的 browser-settings.json）。
//  扩展运行时读取 chrome.storage；由 background.js 定时带 rev 与服务端对账，
//  有变化才回写，因此此处修改最多 30 秒后同步到扩展。
// ═══════════════════════════════════════════════════════════════════════
let BR_SETTINGS = null;

/* ═══════════════════════════════════════════════════════════════════════
 * Setting 页 —— 仅包含「启动方式」。
 * 该页显示系统的实际状态，而非设置文件中的值：
 * 设置表示开启而系统未生效，通常是被安全软件拦截，该失败无法从设置文件中体现。
 * 系统实况由外壳每 5 秒上报（/api/app-autostart）。
 * 该页是唯一入口，托盘菜单中的勾选项已移除。
 * ═══════════════════════════════════════════════════════════════════════ */
let setState = { want: false, systemOn: null, appAliveAt: 0, err: '',
                 pending: null, attemptFailed: false };

const ICON_CLOCK = '<svg class="icon lg" viewBox="0 0 24 24" fill="none"'
  + ' stroke="currentColor" stroke-width="1.7" stroke-linecap="round">'
  + '<circle cx="12" cy="12" r="8.8"/><path d="M12 7.4V12l3 1.9"/></svg>';
const ICON_HAND = '<svg class="icon lg" viewBox="0 0 24 24" fill="none"'
  + ' stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M9 11.2V5.6a1.6 1.6 0 0 1 3.2 0v5.4"/>'
  + '<path d="M12.2 10.6V4.8a1.6 1.6 0 0 1 3.2 0v5.8"/>'
  + '<path d="M15.4 11V7.4a1.6 1.6 0 0 1 3.2 0V14c0 4-2.6 7-6.6 7s-6.4-2.4-6.4-6.4V10a1.6 1.6 0 0 1 3.2 0"/></svg>';

/** 仅拉取「启动」卡片所需状态，不绘制。 */
async function loadSettingData(){
  try{
    const s = await (await fetch('/api/settings')).json();
    setState.want = !!s.autostart;
  }catch(e){ /* 服务不可用时仍绘制，状态为未知 */ }
  try{
    const a = await (await fetch('/api/app-autostart')).json();
    setState.systemOn = (a && typeof a.systemOn === 'boolean') ? a.systemOn : null;
    // 外壳存活判断依据心跳，而非是否上报过自启状态：
    // 外壳启动初期尚未上报，但已处于运行状态。
    setState.appAliveAt = (a && a.aliveAt) || 0;
    setState.err = (a && a.err) || '';
  }catch(e){ setState.systemOn = null; setState.appAliveAt = 0; setState.err = ''; }
}

/** 系统实况行：一致时不显示；设置中不显示；不一致时显示一条提示。 */
function sysLineHtml(want, sys) {
  // 设置中：等待外壳写入，不显示任何警告（2026-12-12 用户定）。
  if (setState.pending) return '';

  if (sys == null) {
    const alive = setState.appAliveAt
      && (Date.now() - setState.appAliveAt) < 90000;
    if (!alive) {
      return '<div class="sysnote warn">Foxus 外壳未运行，无法读取系统启动项状态。'
        + '如需查看或修改，请前往 Windows「设置 › 应用 › 启动」。</div>';
    }
    return '<div class="sysnote warn">系统启动项状态读取失败。请稍后重试，'
      + '或前往 Windows「设置 › 应用 › 启动」。</div>';
  }

  // 本次尝试失败后已把设置回写到系统当前状态；即使两者一致也要保留失败提示，
  // 直到用户再次操作或刷新页面（2026-12-12 用户定）。
  if (setState.attemptFailed) {
    return '<div class="sysnote err">⚠ 本次更改失败，'
      + '请通过系统「设置> 应用› 启动」中手动调整。</div>';
  }

  if (sys === want) return '';

  return '<div class="sysnote warn">⚠ 系统启动项与当前设置不一致，'
    + '请通过系统「设置> 应用› 启动」中手动调整。</div>';
}

/** 「启动方式」卡片，用于 /v2 设置页的 startup 子页。
 *  选中态表达**系统实际状态**（systemOn），不是设置里的目标值：
 *  失败时卡片回到系统当前状态，提示条说明原因（2026-12-12 用户定）。 */
function startupCardHtml(want, sys){
  const sel = (sys === null) ? want : sys;   // 系统状态未知时退回设置值
  const RING_C = 2 * Math.PI * 8;            // 半径 8 的圆周长
  const ring = '<svg width="18" height="18" viewBox="0 0 22 22">'
    + '<circle class="ring-bg" cx="11" cy="11" r="8" fill="none" stroke-width="2.4"/>'
    + '<circle class="ring-fg" cx="11" cy="11" r="8" fill="none" stroke-width="2.4"'
    + ' stroke-linecap="round" stroke-dasharray="' + RING_C.toFixed(3) + '"'
    + ' stroke-dashoffset="' + RING_C.toFixed(3) + '"/></svg>';
  const card = (on, pick, icon, title, desc, fit) => {
    const pending = !!(setState.pending && ((pick === 'on') === setState.pending.want));
    const mark = pending ? ring : (on ? '✓' : '<span class="dot"></span>');
    return '<div class="opt' + (on ? ' on' : '') + (pending ? ' is-pending' : '')
    + '" data-pick="' + pick + '">'
    + '<div class="opthead"><span class="ico">' + icon + '</span>'
    +   '<h3>' + title + '</h3></div>'
    + '<span class="mark">' + mark + '</span>'
    + '<p>' + desc + '</p>'
    + '<div class="fit">' + fit + '</div></div>';
  };

  return setShellHtml('系统启动', '', '选择软件的启动方式，设置后自动生效',
    '<div class="opts">'
    +   card(sel, 'on', ICON_CLOCK, '开机自启',
           '开机自启Foxus 后，执行判定、拦截和记录。软件未运行期间不进行监督。',
           '适用场景：希望持续监督并自动记录使用情况')
    +   card(!sel, 'off', ICON_HAND, '手动开启',
           '仅在手动启动 Foxus 后执行判定、拦截和记录。软件未运行期间不进行监督。',
           '适用场景：需要自主控制软件运行时间')
    + '</div>'
    + sysLineHtml(want, sys),
    'l0',
    '<div class="optbar">'
    +   '<span>当前选择：<b>' + (sel ? '开机自启' : '手动开启') + '</b></span>'
    +   '<span class="sp"></span>'
    +   '<button class="ghost" id="sysBtn">前往系统「启动应用」查看</button>'
    + '</div>');
}

/** 切换启动方式：进入「设置中」状态，轮询外壳写入结果，结束再显示提示。 */
const SYS_ATTEMPT_MS = 15000;             // 超时：视为本次更改失败
let sysRingRaf = 0;

function sysRingStart(){
  cancelAnimationFrame(sysRingRaf);
  const C = 2 * Math.PI * 8;
  const step = () => {
    const p = setState.pending;
    if(!p){ sysRingRaf = 0; return; }
    const el = document.querySelector('#v2setStartup .opt.is-pending .ring-fg');
    if(el){
      // 等待期间最多推进到 90%，确认成功后才补满，避免提前给出成功假象。
      const frac = Math.min(0.9, (Date.now() - p.startedAt) / 4500 * 0.9);
      el.style.strokeDashoffset = (C * (1 - frac)).toFixed(3);
    }
    sysRingRaf = requestAnimationFrame(step);
  };
  sysRingRaf = requestAnimationFrame(step);
}

async function sysAttemptEnd(ok){
  const p = setState.pending;
  cancelAnimationFrame(sysRingRaf);
  sysRingRaf = 0;
  setState.pending = null;
  if(ok){
    setState.attemptFailed = false;
  } else {
    // 卡片表达系统实际状态：失败后设置在系统侧未被应用，
    // 把设置回写到系统当前值，停止外壳每 5 秒的重试。
    setState.attemptFailed = true;
    const rollback = (setState.systemOn !== null)
      ? setState.systemOn
      : (p ? p.prevWant : setState.want);
    setState.want = rollback;
    try{
      await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autostart: rollback }),
      });
    }catch(e){ /* 服务不可达：保留已保存的目标值 */ }
  }
  drawV2SetTab();
  // 与设置、系统实况对齐；失败回写后两者应一致，但失败提示保留到再次操作。
  loadSettingData().then(() => {
    if(V2_SET_TAB.cur === 'startup') drawV2SetTab();
  });
}

async function sysAttemptPoll(){
  const p = setState.pending;
  if(!p) return;
  try{
    const a = await (await fetch('/api/app-autostart')).json();
    setState.systemOn = (a && typeof a.systemOn === 'boolean') ? a.systemOn : null;
    setState.appAliveAt = (a && a.aliveAt) || 0;
    setState.err = (a && a.err) || '';
  }catch(e){ /* 服务暂时不可达：继续等到超时 */ }
  if(!setState.pending) return;
  if(setState.systemOn === p.want) return sysAttemptEnd(true);
  const errNow = setState.err || '';
  if(errNow && errNow !== p.baselineErr) return sysAttemptEnd(false);
  if(Date.now() - p.startedAt >= SYS_ATTEMPT_MS) return sysAttemptEnd(false);
  setTimeout(sysAttemptPoll, 400);
}

async function pickAutostart(on){
  if(setState.pending) return;                      // 设置中：忽略重复点击
  const actual = (setState.systemOn !== null) ? setState.systemOn : setState.want;
  // 已选中且系统状态与设置一致：无需操作。不一致时允许点击把设置对齐到系统状态。
  if(on === actual && setState.want === actual) return;

  setState.pending = { want: on, prevWant: setState.want,
                       startedAt: Date.now(), baselineErr: setState.err || '' };
  setState.attemptFailed = false;
  setState.want = on;                               // 目标值先写入设置，由外壳应用到系统
  drawV2SetTab();
  sysRingStart();
  try{
    const r = await fetch('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autostart: on }),
    });
    if(!r.ok) throw new Error('HTTP ' + r.status);
  }catch(e){
    sysAttemptEnd(false);                           // 服务不可达：直接判失败
    return;
  }
  // 外壳每 5 秒轮询一次；页面每 400 毫秒查一次结果，最长等 15 秒。
  setTimeout(sysAttemptPoll, 300);
}

// 停留在「系统启动」页时每 10 秒与系统状态对账：
// 用户在 Windows 设置里改动自启项后，卡片（系统实际状态）与提示条需要跟着变。
setInterval(async () => {
  if(V2_SET_TAB.cur !== 'startup' || setState.pending
     || document.visibilityState === 'hidden') return;
  await loadSettingData();
  if(V2_SET_TAB.cur === 'startup' && !setState.pending) drawV2SetTab();
}, 10000);

/** 请求外壳打开 Windows「启动应用」设置页（浏览器无法直接打开 ms-settings:）。 */
async function openStartupSettings(){
  try{
    await fetch('/api/app-autostart', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openSettings: true }),
    });
  }catch(e){ /* 服务不可用时忽略 */ }
}

// 「启动」卡片位于 /v2 设置 › 系统启动（#v2setStartup）；
// 委托绑定在 document 上，仅处理该容器内的元素。
const setCardRoot = el => el && el.closest && el.closest('#v2setStartup');

document.addEventListener('click', e => {
  if(!setCardRoot(e.target)) return;
  const o = e.target.closest('.opt');
  if(o){ pickAutostart(o.dataset.pick === 'on'); return; }
  if(e.target.closest('#sysBtn')) openStartupSettings();
});

// 设置页已停止绘制，仅读取数据；SETTINGS / USAGE 仍在此读取，
// 时间线的活动归并需要使用 SETTINGS.ruleNameMinW。
async function loadSettings(){
  try{
    SETTINGS = await getJson('/api/settings');
    USAGE = await getJson('/api/usage');
    syncPendingBadge(); setInterval(syncPendingBadge, 60000);
  }catch(e){
    console.warn('设置没读进来：' + ((e && e.message) || e));
  }
  refreshAiTag();
  // wireLists 由「规则配置 › 黑白名单」自行绑定，不在此调用。

  // 首次读取设置时，将页面的两个门槛与设置值对齐：
  // 不对齐会导致页面切块与调度器切块不一致，标签无法对应。
  if(!_settingsApplied){
    _settingsApplied = true;
    let changed = false;
    // 仅对齐 state（值来自设置，设置又被隐藏层覆盖）。
    if(SETTINGS.keepS && SETTINGS.keepS !== state.keepS){
      state.keepS = SETTINGS.keepS; changed = true;
    }
    if(SETTINGS.glanceS && SETTINGS.glanceS !== state.glanceS){
      state.glanceS = SETTINGS.glanceS; changed = true;
    }
    if(changed) rerender();
  }
  // 刚读取过设置并对齐门槛，下一次 pollAi 的阈值核对无需立即重新拉取。
  _v2SyncAt = Date.now();
}

// ── 顶栏 AI 状态行 ──────────────────────────────────────
// 用量表不足以直观反映 AI 工作状态，需要即时可见。
// /v2 将其拆为两处：
//   · quota（已调用次数）→ 顶栏，与命名额度并列；
//   · status（未判时长 / 预计判定时间 / 错误）→ 接在「实时　每 10 秒自动刷新」行后。
// / 仍在一行内显示（quota + status）。
/**
 * 任务命名额度文案。
 * V1（窗口命名）与 V2（块命名与合并）各有一条日限额，分开记录、分开限制。
 * 此处同时输出两条额度。
 */
function quotaText(st, warn){
  const v1 = Number(st && st.todayWindowNameCalls) || 0;
  const v1c = Number(st && st.v1DailyCap) || 0;
  const v2 = Number(st && st.todayBlockNameCalls) || 0;
  const v2c = Number(st && st.v2DailyCap) || 0;
  // 括号内为今日历史重跑次数：重跑照实记账，但不占限额
  //（限额口径为今日正常命名次数）。
  const r1 = Number(st && st.todayWindowNameRerun) || 0;
  const r2 = Number(st && st.todayBlockNameRerun) || 0;
  const body = 'V1：' + v1 + '/' + v1c + ' 次　V2：' + v2 + '/' + v2c + ' 次'
    + ((r1 || r2) ? '（另重跑 V1 ' + r1 + ' 次 / V2 ' + r2 + ' 次，不计限额）' : '');
  return warn ? '⚠ 额度用完（' + body + '）' : body;
}

function setAiTag(quota, kind, hint){
  const el = $('aiTag');
  if(!el) return;
  el.textContent = quota ? 'AI任务命名：' + quota : '';
  // 悬停显示完整原因；hint 为空时清空，避免残留上一次的提示。
  el.title = hint || '';
  el.style.cursor = hint ? 'help' : '';
  el.style.color = kind === 'err' ? 'var(--bad-text)' : kind === 'ok' ? 'var(--ok-text)' : 'var(--dim2)';
}

async function refreshAiTag(){ pollAi(); }

// ═══════════════════════════════════════════════════════════════════════
//  页签
// ═══════════════════════════════════════════════════════════════════════
// 一级页面与页签容器。页签 on 状态需单独列出，不能仅按 t 判断。
// 当前仅保留时间线一个页面；/v2 其余一级页为独立容器，不走 setTab。
const PAGES = { 'day': { el: 'pageDay' } };

function setTab(t, opts){
  if(!PAGES[t]) t = 'day';
  state.tab = t;
  // 过渡页不在 PAGES 中，切换时必须收起其 .on 状态，避免与新页面叠加。
  document.querySelectorAll('#pageConfig,#pageJournal,#pageUsage,#pageV2Settings,#pageDev')
    .forEach(el => el.classList.remove('on'));
  document.body.dataset.page = t;
  for(const k in PAGES){ const el = $(PAGES[k].el); if(el) el.classList.toggle('on', k === t); }
  // 待确认橙点随当前页重绘（数量未变时不产生变化）
  renderNavBadge();
  // 通过 hash 在刷新后回到同一页；replaceState 失败时忽略。
  try{ history.replaceState(null, '', '#' + t); }catch(e){ /* 忽略 */ }
  v2Mark('timeline');
  fitHeader();
  // Day 首页定位（决策树见 enterDayView）：软件启动打开为 start，从其他页切回为 back。
  // 必须位于 fitHeader 之后：该函数会为 main 添加等于顶栏高度的 paddingTop，
  // 提前测量会导致位置偏移。
  if(t === 'day') enterDayView(opts && opts.back ? 'back' : 'start');
}

// ═══════════════════════════════════════════════════════════════════════
//  AI 工作状态
//  判定由后台攒批调度执行（每 30 秒检查一次），此处仅负责显示状态。
// ═══════════════════════════════════════════════════════════════════════
/**
 * 隔夜补作业确认：跨夜之后不自动补判，先展示范围并请求确认。
 * 确认框说明三项：补判天数、块数与预计调用次数区间。
 */
async function runCatchup(){
  const w = aiStatus && aiStatus.catchupWait;
  if(!w || !Array.isArray(w.days) || !w.days.length) return;
  const days = w.days.slice(0, 8).map(x => x.day + '（' + x.blocks + ' 块）').join('、');
  const spent = Number(w.spent) || 0;
  const yes = await askDanger({
    title: spent ? '继续补判？' : '补判隔夜记录？',
    ok: '补判（会花钱）',
    body: (spent ? '已自动补了 <b>' + spent + ' 次</b>调用。' : '')
      + '<b>还有 ' + w.days.length + ' 天的记录没判完，共约 ' + (w.blocks || 0) + ' 块。</b><br>'
      + days + (w.days.length > 8 ? ' 等' : '') + '<br><br>'
      + '预计还需要：<b>' + w.callsMin + '–' + w.callsMax + ' 次 V2</b>（每批最多 3 块，'
      + '模型漏答会重试，所以是一个区间）；另可能有少量窗口命名调用。<br><br>'
      + '不补也不影响今天：今天的实时判块照常走，只是这几天的时间线保持现状。',
  });
  if(!yes) return;
  try{
    await getJson('/api/catchup-run', { method: 'POST' });
    setAiTag('');
    setTimeout(pollAi, 2000);
  }catch{ setAiTag('', 'err'); }
}

// 历史日由「补作业」在服务启动时处理（最多 7 天）；更早的日期不提供补判入口。

async function pollAi(){
  try{
    // 带上当前查看的日期：右上角显示该日期的调用次数。
    const st = await getJson('/api/ai-status'
      + (state.day ? '?day=' + encodeURIComponent(state.day) : ''));
    aiStatus = st;
    // 换事门槛 / 一瞥门槛仅在隐藏层（shared/advanced.json）中修改，无需刷新页面。
    v2SyncThresholds();
    // 隔夜补作业需用户确认：此处展示天数、块数与调用次数区间，
    // 点击「补判」后进入确认框。
    const ch = $('catchupHint');
    if(ch){
      const w = st.catchupWait;
      if(w && Array.isArray(w.days) && w.days.length){
        ch.hidden = false;
        const spent = Number(w.spent) || 0;
        ch.innerHTML = '<span class="tx">'
          + (spent ? '已自动补 ' + spent + ' 次，还有 ' : '隔夜记录待补判 ')
          + '<b>' + w.days.length + '</b> 天（' + (w.blocks || 0) + ' 块，约 '
          + w.callsMin + '–' + w.callsMax + ' 次 V2 调用）</span>　'
          + '<a class="bdlink" data-catchup="1">' + (spent ? '继续' : '补判') + '</a>';
      } else { ch.hidden = true; ch.innerHTML = ''; }
    }
    // 清算进行中：优先显示进度。
    if(st.sweep && st.sweep.running){ setAiTag(''); return; }
    if(!st.keySet){ setAiTag('', 'err'); return; }
    if(st.running){ setAiTag(''); return; }
    if(st.backoffUntil && st.backoffUntil > Date.now()){ setAiTag('', 'err'); return; }
    if(st.lastError){ setAiTag('', 'err'); return; }
    // 历史日期：顶栏仅显示该日期用量，不显示今日待判与额度状态。
    if(state.day && state.day !== dayKey(Date.now())){
      const row = await usageRowOf(state.day);
      const n1 = (row && row.windowName && row.windowName.calls) || 0;
      const n2 = (row && row.blockName && row.blockName.calls) || 0;
      setAiTag(row ? ('V1：' + n1 + ' 次　V2：' + n2 + ' 次') : 'V1：—　V2：—',
        '', 'V1： 窗口命名；V2： 活动块命名');
      return;
    }

    // V1 / V2 达到额度后仅降级命名（本地兜底 / 规则名），判定与判块照常继续。
    const v1Full = (st.v1DailyCap > 0) && (st.todayWindowNameCalls || 0) >= st.v1DailyCap;
    const v2Full = (st.v2DailyCap > 0) && (st.todayBlockNameCalls || 0) >= st.v2DailyCap;
    const quotaTxt = quotaText(st, v1Full || v2Full);
    // 悬停说明 V1 / V2 含义；存在未判原因时追加显示。
    const hint = 'V1： 窗口命名；V2： 活动块命名' + (st.waitText ? '\n' + st.waitText : '');
    setAiTag(quotaTxt, (v1Full || v2Full) ? 'err' : '', hint);
  }catch{ setAiTag(''); }
}

/**
 * 块的「主导占比」——规则第 0 节的唯一定义。
 * 第一大成分 ≥70% 只取第一大；否则取前二；前二合计 <50% 再加第三。
 * 与 observers/day/name-block.mjs 的 ruleNameOf 同一口径；页面为支持合并组计算而重复实现，
 * 成分来自成员块的点数并已按占比归一。
 * 不得使用名字覆盖率（标签中的 nameShare）替代主导占比：模型缩短名称后覆盖率会下降。
 */
function ruleShareOf(parts){
  const ps = (parts || []).map(p => Number(p && p.share) || 0).filter(x => x > 0).sort((a, b) => b - a);
  if (!ps.length) return null;
  if (ps[0] >= 0.7) return ps[0];
  const two = ps[0] + (ps[1] || 0);
  if (two < 0.5) return two + (ps[2] || 0);
  return two;
}

/** 今天已判块中「未判出」的时长与原因，用于与排队状态区分。 */

// ── 事件 ──────────────────────────────────────────
// 换事门槛 / 一瞥门槛已移至隐藏层（advanced.json），对应下拉已删除。
// 「过滤系统浮层与隐藏窗口」开关已删除，事件绑定一并移除。
// 纵向密度：日视图与周视图相互独立，各自存 localStorage，刷新后沿用。
// 拖动需连续响应：
//   ① 使用 rAF 合并同一帧内的多次 input，每帧最多重绘一次；
//   ② 仅调用 render()，不重新拉取标签（密度只影响布局）。
let denRaf = 0;
// 拖动密度期间为真：render() 走「仅更新几何」的快速通道（见 render 开头）
let DENS_DRAG = false;
const DENS_KEY = { day: 'fc-day-density', week: 'fc-week-density' };
function readDensity(key, def, min, max){
  let v = NaN;
  try { v = Number(localStorage.getItem(key)); } catch { /* 读取失败时使用默认值 */ }
  return Number.isFinite(v) && v > 0 ? Math.min(max, Math.max(min, v)) : def;
}
function saveDensity(key, v){
  uiSet(key, v);                            // localStorage 即时 + 异步镜像到数据根
}
function redrawForDensity(){
  if(denRaf) return;
  denRaf = requestAnimationFrame(()=>{
    denRaf = 0;
    DENS_DRAG = true;
    try { render(); } finally { DENS_DRAG = false; }
  });
}
/** 密度滑条的已填充段：CSS 通过 --dens-pct 绘制深浅两段。 */
function paintDensity(el){
  const min = Number(el.min) || 0, max = Number(el.max) || 100;
  const v = Number(el.value);
  const pct = max > min ? (v - min) / (max - min) * 100 : 0;
  el.style.setProperty('--dens-pct', pct.toFixed(2) + '%');
}
$('dayDensity').addEventListener('input', e=>{
  state.density = +e.target.value;
  $('dayDenTag').textContent = state.density + 'px/h';
  saveDensity(DENS_KEY.day, state.density);
  paintDensity(e.target);
  redrawForDensity();
});
$('weekDensity').addEventListener('input', e=>{
  state.weekDensity = +e.target.value;
  $('weekDenTag').textContent = state.weekDensity + 'px/h';
  saveDensity(DENS_KEY.week, state.weekDensity);
  paintDensity(e.target);
  redrawForDensity();
});
// 汇总卡两种口径：选择结果持久化，刷新与换天后沿用。
// 使用事件委托：卡片每次重绘重建，直接绑定会丢失。
document.addEventListener('click', e => {
  const btn = e.target.closest && e.target.closest('[data-sum]');
  if(!btn) return;
  const v = btn.getAttribute('data-sum');
  if(v !== 'model' && v !== 'realtime') return;
  if(sumMode === v) return;
  sumMode = v;
  uiSet(SUM_MODE_KEY, v);
  state.focusKind = null;      // 切换口径后清除选中段
  rerender();
});
// 「补判」链接：先经确认框说明范围与花费。
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('[data-catchup]');
  if(!a) return;
  e.preventDefault();
  runCatchup();
});
// 日期选择均为「用户手动选择某一天」，交由 pickDay 决定是否锁定。
/**
 * 手动切换到某一天。
 * 选择今天不视为锁定（dayPinned 保持假，继续跟随今天），
 * 否则零点后页面会停留在前一天。
 */
function pickDay(d){
  if(!d || !DAYS.includes(d)) return;
  state.day = d;
  state.dayPinned = d !== dayKey(Date.now());
  // 日期按钮立即更新：拉取记录需要时间，等待 render 会觉得操作无响应。
  updateDateBtn();
  // 记录按天获取，仅重绘不够：ALL 仍为前一天数据，需按新 state.day 重新拉取。
  refresh();
}
// ── 日期按钮 / 日历弹层 ──────────────────────────────────────────
// 日历每次翻月整块重绘（见 calPopHtml），按钮事件使用委托。
$('dateBtn').addEventListener('click', e => {
  e.stopPropagation();
  CAL.open ? closeCalendar() : openCalendar();
});
$('calPop').addEventListener('click', e => {
  const cell = e.target.closest('.calcell');
  if(cell && !cell.classList.contains('disabled')){
    pickDay(cell.dataset.day);
    closeCalendar();
    return;
  }
  const act = e.target.closest('[data-cal]');
  if(!act || act.disabled) return;
  const a = act.dataset.cal;
  if(a === 'prev' || a === 'next') shiftCalendarMonth(a === 'next' ? 1 : -1);
  else if(a === 'today'){
    const t = dayKey(Date.now());
    if(DAYS.includes(t)) pickDay(t);
    closeCalendar();
  } else if(a === 'close') closeCalendar();
});
document.addEventListener('click', e => {
  if(!CAL.open) return;
  // 使用 composedPath()，不使用 e.target.closest('#calPop')：
  // 翻月时 #calPop 会先整块重绘，事件到达 document 监听器时
  // e.target 已脱离 DOM，closest() 返回 null，导致日历自动关闭。
  //   事件路径在派发时就固定了，重绘不影响它。
  const pop = $('calPop');
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  if((pop && path.includes(pop)) || (e.target.closest && e.target.closest('#dateBtn'))) return;
  closeCalendar();
});
document.addEventListener('keydown', e => { if(e.key === 'Escape') closeCalendar(); });

// 首页视图切换：日视图 / 周视图。
$('viewTabs').addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('button[data-view]');
  if(!b || b.dataset.view === state.view) return;
  state.view = b.dataset.view;
  // 每次进入周视图都回到「今天在最右列」的七天窗口。
  if(state.view === 'week') { state.weekEnd = ''; DAY_LAST_SCROLL = window.scrollY; }
  syncViewTabs();
  // 周视图 → 日视图按「从其他视图切回」处理：定位今天并交由 enterDayView 决定对齐方式。
  if(state.view === 'day') enterDayView('back');
  else render();
});

$('prev').addEventListener('click', ()=>{
  const i = DAYS.indexOf(state.day);
  if(i > 0) pickDay(DAYS[i-1]);
});
$('next').addEventListener('click', ()=>{
  const i = DAYS.indexOf(state.day);
  if(i >= 0 && i < DAYS.length-1) pickDay(DAYS[i+1]);
});
// 周视图整周翻页
$('weekPrev').addEventListener('click', ()=> stepWeek(-7));
$('weekNext').addEventListener('click', ()=> stepWeek(7));

// 三张运行记录表的「看哪天」。
// 使用事件委托绑定在 document 上：下拉随表格重建，直接绑定会在重绘后失效。
// data-dayfor = flow / sample，对应 state 中的 flowDay / sampleDay。
document.addEventListener('change', e=>{
  const t = e.target;
  const forWhat = t && t.dataset && t.dataset.dayfor;
  if(!forWhat || !['flow', 'sample'].includes(forWhat)) return;
  state[forWhat + 'Day'] = t.value;
  if(forWhat === 'flow') FLOW_SHOWN = FLOW_PAGE;   // 换日期时从第一屏重新开始
  // 换日期后清除高亮：原高亮段通常不在新日期内。
  if(forWhat === 'flow') FLOW_FOCUS = null;
  loadWindowPanel();
});
// Desktop 页菜单与页签动态构建，使用一次事件委托：
//   左菜单五项 → 切换本页主内容；
//   顶部三个页签 → 切换「今日运行状况」下三个板块。
document.addEventListener('click', e => {
  const t = e.target;
  // 「↻」：运行日志刷新按钮，样式与时间线顶栏 ↻ 一致。
  const rf = t.closest && t.closest('[data-act="flowrefresh"]');
  if(rf){
    rf.disabled = true;
    // 按钮在「运行日志」与「内容抽样 › 实时状态」两处共用，提示按当前板块区分。
    const onSmp = !!document.getElementById('smpPanel');
    Promise.resolve(loadWindowPanel(true))
      .then(ok => {
        if(ok === false) amToast('刷新异常，请稍后再试', 'err');
        else amToast((onSmp ? '内容抽样已刷新' : '运行日志已刷新') + ' · ' + hhmm());
      })
      .catch(() => amToast('刷新异常，请稍后再试', 'err'))
      .finally(() => { rf.disabled = false; });
    return;
  }
  // 「清除高亮」：清除从方块详情跳转时的时段高亮（见 FLOW_FOCUS / gotoFlow）。
  // 必须传 force：数据未变化时 loadWindowPanel 会跳过重绘，高亮无法清除。
  const fx = t.closest && t.closest('[data-act="flowfocusx"]');
  if(fx){ FLOW_FOCUS = null; loadWindowPanel(true); return; }
  // 「内容抽样」两个横向 tab（实时状态 / 抽样记录）。
  // 使用事件委托：面板每 5 秒重绘一次。
  const sm = t.closest && t.closest('[data-smptab]');
  if(sm && sm.dataset.smptab){ state.smpTab = sm.dataset.smptab; loadWindowPanel(true); return; }
});

// 子 tab 使用事件委托且仅绑定一次，不写在 loadSettings 中：
// loadSettings 在 DOM 重建之后执行，若其前面任一句抛错，后续绑定不会执行。
// 绑定在 document 上而非 settingsPane：需要处理的小问号位于动态重建的表格中，
// settingsPane 接收不到事件。
document.addEventListener('click', e => {
  const t = e.target;

  // 表头问号：点击查看该列各取值的含义。
  const qhBtn = t.closest && t.closest('.qh');
  if(qhBtn){
    const which = qhBtn.dataset.help;
    showBox(which === 'src'
      ? { title: '「决策依据」这一列', ok: '知道了', cancel: '',
          body: helpBoxBody(SRC_HELP, '这一列回答的是：**这一次遮或放，是谁定的**。') }
      : { title: '「结论来源」这一列', ok: '知道了', cancel: '',
          body: helpBoxBody(BY_HELP, '这一列回答的是：**手上那条结论本身是怎么建立的**（谁判的、看的是什么）。') });
    return;
  }
});

// 不在时间线页时按低频保活刷新：离开判定门槛为 5 分钟（GAP_SILENT_MIN），
// 数据不超过该阈值时切回不会出现虚假的「短暂离开 / 人不在」。
// 间隔取 4 分钟：恰好 5 分钟会压线，第 5 分钟切回时会被判为「短暂离开 5m」。
// 窗口最小化到托盘时 Electron 会节流定时器；此处保证的是软件内切页场景。
const BG_REFRESH_MS = 4 * 60 * 1000;
let LAST_BG_AT = 0;

// 采集器与调度在后台运行，页面每 10 秒自动刷新一次。
// 回到前台时该定时器会补跑一次，与 focus / visibilitychange 的补刷同时触发，
// 导致两次绘制。此处先阻止「正在刷新」，并由 refreshOnReturn 跳过「刚刷过」的情况。
setInterval(() => {
  if(REFRESHING) return;
  if(LAST_REFRESH_OK && Date.now() - LAST_REFRESH_OK < 1500) return;
  if(state.tab !== 'day'){
    // 不在时间线页：4 分钟一轮，失败按同样间隔重试。
    if(Date.now() - LAST_BG_AT < BG_REFRESH_MS) return;
    LAST_BG_AT = Date.now();
  }
  // 周视图仅刷今天一列：历史 6 天读取日快照，不再变化。
  if(state.view === 'week'){ refreshWeekLive(); return; }
  // 已锁定（封存 / 归档）的历史日期不自动刷新：日快照数据不再变化。
  if(state.day && (aiSealed || aiArchived || (aiView && aiView.locked === true))) return;
  refresh();
}, 10000);

// 回到页面时立即补刷：后台标签页的定时器会被节流或冻结，切回时可能仍显示旧帧。
// 去抖 200 毫秒；正在刷新时不重入；刚刷过 3 秒内不重复刷新，避免与定时器补跑叠加。
let RETURN_REFRESH_T = 0;
function refreshOnReturn(){
  if(state.tab !== 'day') return;
  if(state.view === 'week'){ refreshWeekLive(); return; }
  if(state.day && (aiSealed || aiArchived || (aiView && aiView.locked === true))) return;
  clearTimeout(RETURN_REFRESH_T);
  RETURN_REFRESH_T = setTimeout(() => {
    if(REFRESHING) return;
    if(LAST_REFRESH_OK && Date.now() - LAST_REFRESH_OK < 3000) return;
    refresh();
  }, 200);
}
document.addEventListener('visibilitychange', () => {
  if(!document.hidden) refreshOnReturn();
});
window.addEventListener('focus', refreshOnReturn);
setInterval(pollAi, 6000);
// 手动刷新：顶栏 🔄，无需等待自动刷新周期。
// 提示形态统一：成功带时刻，失败为红字。
$('refreshBtn')?.addEventListener('click', async () => {
  if(REFRESHING) return;                 // 已有刷新在执行：不重复触发
  const btn = $('refreshBtn');
  if(btn) btn.disabled = true;
  try{
    if(state.view === 'week'){
      // 必须重置为对象而非 null：renderWeekView 首行读取 WEEK_CACHE.data，
      // 设为 null 会抛出 TypeError。
      WEEK_CACHE = {};
      await renderWeekView($('wrap'));
      amToast('周视图已刷新 · ' + hhmm());
    }else{
      const ok = await refresh();
      if(ok) amToast('时间线已刷新 · ' + hhmm());
      else amToast('刷新异常，请稍后再试', 'err');
    }
  }catch(e){
    amToast('刷新异常，请稍后再试', 'err');
  }finally{
    if(btn) btn.disabled = false;
  }
});

// 判定流水与内容抽样每 5 秒自动刷新。
// 已解决两个问题：
//   · 滚动位置：重绘前后保留 .ck2-scroll 的 scrollTop（见 loadWindowPanel）；
//   · 数据未变时不重绘：指纹一致则保持原样，避免无谓 CPU 开销并保留悬停与选中状态。
const FLOW_REFRESH_MS = 5000;
setInterval(() => {
  // /v2「日志与记录」的两个页签共用本定时器：运行日志使用 #winPanel，
  // 内容抽样使用 #smpPanel，两者不会同时存在，判定条件需分别覆盖。
  if(state.v2page !== 'journal' || document.hidden) return;
  const today = ymd(new Date());
  const onFlow = !!$('winPanel')
    && !(state.flowDay && state.flowDay !== today) && !FLOW_FOCUS;
  const onSmp = !!$('smpPanel')
    && (state.smpTab !== 'log' || effDay(state.sampleDay) === today);
  if(!onFlow && !onSmp) return;
  loadWindowPanel();
}, FLOW_REFRESH_MS);

// 首次加载进行中标记：启动时 refresh() 需等待 loadRecords，
// 期间 v2Go('timeline') 进入 enterDayView 时 state.day 仍为 null，
// 不加标记会再次发起请求。
let REFRESHING = false;
let LAST_REFRESH_OK = 0;       // 最近一次成功刷新的时刻（用于回前台补刷去重）
// 自动刷新连续失败计数：连续两次同因失败才上报一次。
let REFRESH_FAILS = 0;
let REFRESH_FAIL_SIG = '';

/**
 * 页面自动刷新失败上报。
 * 失败时页面停留在上一帧，外观与正常状态相同。
 * 异常写入异常流水（/api/errors/report，来源 Day、阶段 live），可在「高级 › 异常记录」查看。
 * 连续两次同因失败才上报；恢复后计数清零。上报失败不影响渲染。
 */
function reportRefreshError(msg, where){
  try{
    fetch('/api/errors/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'page', stage: 'live', source: 'Day',
        err: String(msg || '').slice(0, 500),
        note: String(where || ''),
        ts: Date.now(),
      }),
    }).catch(() => {});
  }catch{ /* 上报失败时忽略 */ }
}

async function refresh(){
  REFRESHING = true;
  let step = 'records';
  try{
  const keepDay = state.day;
  // 历史日期渲染使用显示层快照，不拉取原始记录。
  // 仍需拉取的两种情况：首次加载（DAYS 为空）与今天（未定稿段现算）。
  // 跨午夜时按新日期取数：否则本轮会拉取昨日记录并渲染为空的一天，下一轮才恢复。
  const todayKey = dayKey(Date.now());
  const wantDay = (!state.day || (!state.dayPinned && state.day !== todayKey))
    ? todayKey : state.day;
  // 归档日同样读取显示层快照：原始记录已归档，快照完整可用。
  const needRecs = !DAYS.length
    || wantDay === todayKey;
  if(needRecs && !await loadRecords(wantDay)) return false;
  // 日期默认跟随今天，两种情形共用一份代码：
  //   · 未手动选择（dayPinned 为假）→ 显示当天，零点后首次刷新自动切换；
  //   · 手动选择某天 → 固定在该日期，不被自动刷新打断。
  // loadRecords() 保证今天一定在 DAYS 中，因此不会切换到无法绘制的日期。
  // 仅在 state.day 未被修改时更新：上面 await 期间用户可能已切换日期，
  // 用进入函数时的旧值覆盖会撤销用户操作。
  if(state.day === keepDay && !state.dayPinned) state.day = dayKey(Date.now());
  step = 'labels';
  await loadLabels();
  // 历史日期：快照未变化时不重绘。builtAt 为服务端生成快照的时刻，
  // 任一数据变化都会更新该值；今天不走此分支。
  const viewKey = (state.day && state.day !== dayKey(Date.now()) && aiView && aiView.builtAt)
    ? state.day + '|' + aiView.builtAt : '';
  if (viewKey && viewKey === RENDER_VIEW_KEY) { LAST_REFRESH_OK = Date.now(); pollAi(); return true; }
  step = 'render';
  render();
  RENDER_VIEW_KEY = viewKey;
  LAST_REFRESH_OK = Date.now();
  pollAi();
  REFRESH_FAILS = 0;
  REFRESH_FAIL_SIG = '';
  return true;
  } catch(e) {
    // 刷新失败：页面保持上一帧；连续两次同因失败才上报。
    REFRESH_FAILS++;
    const msg = String((e && e.message) || e);
    const sig = msg + '@' + step;
    if (REFRESH_FAILS >= 2 && sig !== REFRESH_FAIL_SIG) {
      REFRESH_FAIL_SIG = sig;
      reportRefreshError(msg, 'refresh:' + step);
    }
    return false;
  } finally { REFRESHING = false; }
}

// ═══════════════════════════════════════════════════════════════════════
//  新外壳 /v2
//  仅在 /v2 路径下生效；/ 的导航、CSS 与启动流程不受影响。
//  日志与记录 / 用量 / 高级为过渡页，暂用现有板块与数据。
// ═══════════════════════════════════════════════════════════════════════
const V2_TITLES = { timeline: '时间线', config: '规则配置', journal: '日志与记录',
                    usage: '用量与限额', settings: '设置', dev: '开发者维护' };

function v2Title(t){
  const el = $('v2title');
  if(el) el.textContent = t || '';
}
function v2Mark(page){
  for(const b of document.querySelectorAll('#v2nav button[data-v2]')){
    b.classList.toggle('on', b.dataset.v2 === page);
  }
}

// ── 开发者维护模式 ──
// 界面状态仅保存在内存：刷新或退出即回到普通界面。
// 面板使用的 panelDev 另存于 browser-settings（进入 true / 退出 false），
// 界面状态仍不落盘，扩展面板据此决定显示哪些诊断功能。
let DEV_MODE = false;
let V2_DEV_TAB = 'limits';

/** 右下角提示。kind：'on'（进入，黄点）/ 'off'（退出，红点）。 */
function v2Toast(msg, kind){
  const box = $('v2toasts');
  if(!box) return;
  const el = document.createElement('div');
  el.className = 'v2toast' + (kind ? ' ' + kind : '');
  el.appendChild(document.createElement('i'));
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  box.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 220);
  }, 2400);
}

/** 徽标 / 侧栏入口 / 退出按钮 / 顶栏横幅：一起显或一起收。 */
function setDevChrome(on){
  document.body.classList.toggle('devmode', !!on);
  for(const id of ['v2devBadge', 'v2navDev', 'v2exitDev', 'v2devBanner']){
    const el = $(id);
    if(el) el.hidden = !on;
  }
  // 普通用户只看语义版本；内部四号只在开发者维护模式显示，便于对应源码与排查。
  // 普通模式：左「Version」右版本值，两端对齐；开发者模式：只显示四号，保持原设计。
  const verWrap = $('v2ver');
  if(verWrap) verWrap.classList.toggle('dev', !!on);
  const ver = $('v2verVal');
  if(ver) ver.textContent = on ? (ver.dataset.dev || '') : (ver.dataset.pub || '');
}

/**
 * 面板开发者功能开关：写入 browser-settings.json 的 panelDev，扩展只读。
 * 服务未运行时忽略（扩展此时也无法接收设置）。
 * keepalive 用于 pagehide：刷新或关闭页面时尽量送达 false。
 */
function setPanelDev(on, keepalive){
  try{
    fetch('/api/browser-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panelDev: !!on }),
      keepalive: !!keepalive,
    }).then(() => {
      // 主界面是本地页面，内容脚本听得见这条消息，会立刻叫后台对账。
      try{ window.postMessage({ channel: 'focus-demo', type: 'settings-changed' }, location.origin); }catch(e){ /* 忽略 */ }
    }).catch(() => {});
  }catch(e){ /* 服务未运行时忽略 */ }
}

function enterDevMode(){
  if(DEV_MODE) return;
  DEV_MODE = true;
  setPanelDev(true);
  setDevChrome(true);
  closeBlockDetail();   // 详情中的「判定来源」按模式渲染，需重新打开
  v2Toast('已进入开发者模式', 'on');
  v2Go('dev');
}

function exitDevMode(){
  if(!DEV_MODE) return;
  DEV_MODE = false;
  setPanelDev(false);
  setDevChrome(false);
  closeBlockDetail();
  // DEV_MODE 会改变当前页版式（运行日志两列、用量页失败次数），必须重绘。
  if(state.v2page === 'dev') v2Go('timeline');
  else if(state.v2page !== 'timeline') v2Go(state.v2page);
  v2Toast('已退出开发者模式', 'off');
}
// 刷新 / 关闭页面时收回面板开关：界面刷新即退出开发者模式。
// keepalive 保证请求在页面卸载时发出。
window.addEventListener('pagehide', () => { if(DEV_MODE) setPanelDev(false, true); });

/**
 * 开发者维护页：变量总表 / 提示词 / 判定详情 / 异常记录 / 存储与台账，
 * 与独立地址同一份实现（iframe 载入，加 embed=1 收起各自的标题）。
 */
function v2GoDev(name){
  const NAME = { limits: '变量总表', prompts: '提示词库', judgement: '判定详情',
                 errors: '异常记录', storage: '存储与台账' };
  V2_DEV_TAB = NAME[name] ? name : 'limits';
  const tabs = $('v2dtabs');
  if(tabs) for(const b of tabs.querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.d === V2_DEV_TAB);
  }
  const f = $('v2dframe');
  if(f){
    const base = { limits: '/limits', prompts: '/prompts', judgement: '/judgement',
                   errors: '/errors', storage: '/storage' }[V2_DEV_TAB];
    const src = base + '?embed=1' + (document.body.classList.contains('light') ? '&light=1' : '');
    // 每次进入都重新载入：这些页面的数值在打开时读取，不重载会停留在旧状态。
    if(f.getAttribute('src') !== src) f.setAttribute('src', src);
    else { try { f.contentWindow.location.reload(); } catch { f.setAttribute('src', src); } }
  }
  // 页头标题固定为「开发者维护」，切换子页签仅更换内容。
  v2Title('开发者维护');
}
/** 侧栏切页。旧页面走 setTab，过渡页自己显隐。 */
function v2Go(page){
  if(page !== 'usage'){ vuTipHide(); vuCloseTimePick(); }
  // 开发者维护不是常驻页：地址栏可能保留 #dev，未进入开发者模式时回到时间线。
  if(page === 'dev' && !DEV_MODE) page = 'timeline';
  const from = state.v2page;                 // 上一个 v2 页面：用于判断是否切回时间线
  // 缓存管理的搜索只在当页有效：离开日志页就清空。
  if(from === 'journal' && page !== 'journal'){ state.cacheQ = ''; state.ck2Match = ''; }
  // 离开日视图前记录滚动位置（back 分支使用）
  if(from === 'timeline' && page !== 'timeline') DAY_LAST_SCROLL = window.scrollY;
  state.v2page = page;
  v2Mark(page);
  v2Title(V2_TITLES[page] || '');
  try{ history.replaceState(null, '', '#' + page); }catch(e){ /* file:// 下不给用就跳过 */ }

  if(page === 'timeline'){
    document.body.classList.remove('mini');
    setTab('day', { back: !!from && from !== 'timeline' });
    // 切回时间线时立即补绘休眠状态，不等下一轮 tick，
    // 避免先显示正常时间线与胶囊后再被卡片覆盖。
    // 必须 try/catch：页面初始化时会调用一次 v2Go('timeline')，
    // 此时 GUIDE_STATE / readResumeMode 尚未初始化（TDZ），直接调用会中断脚本。
    try{
      paintGuideChrome();
      paintDormantCard();
      paintTimelineDormantDot();
      paintExtLost();          // 进入时间线时按当前状态补绘失联横幅
    }catch{ /* 初始化早期尚未就绪；首轮 guideTick 会补上 */ }
    return;
  }
  if(page === 'settings'){
    // /v2 设置为独立页面（三个子页签）。
    document.body.classList.add('mini');
    document.querySelectorAll('.page').forEach(el => el.classList.remove('on'));
    $('pageV2Settings').classList.add('on');
    document.body.dataset.page = 'settings';
    state.tab = 'settings';
    fitHeader();
    renderV2Settings();
    return;
  }
  // 过渡页：先收起所有 .page，再显示当前页
  document.querySelectorAll('.page').forEach(el => el.classList.remove('on'));
  const el = $('page' + page.charAt(0).toUpperCase() + page.slice(1));
  if(el) el.classList.add('on');
  document.body.classList.add('mini');
  document.body.dataset.page = page;
  state.tab = page;
  fitHeader();
  if(page === 'config'){
    // 规则配置：专注目标与黑白名单。
    clearLegacyDsPane();
    renderConfigPage();
  }
  if(page === 'journal'){
    // 日志与记录：运行日志、缓存管理、内容抽样与申诉。
    clearLegacyDsPane();
    renderJournalPage();
  }
  if(page === 'usage'){
    // 有超限项时直接进入「AI 调用限额配置」。
    // 进页时现拉一次限额再决定；仅依赖 60 秒同步的 LIMIT_ALERT 会在刚打开或刚跨档时判断错误。
    // 先绘制骨架，避免静态的「读取中…」闪烁；骨架在超过阈值后才显示（skHold）。
    const ubox = $('v2usage');
    if(ubox && !ubox.querySelector('.card')){ ubox.innerHTML = skUsageHtml(); skHold(ubox); }
    enterUsagePage();
  }
  // 异常记录与存储台账由开发者维护页承载。
  if(page === 'dev') v2GoDev(V2_DEV_TAB);
}

/**
 * 进入「用量与限额」：现拉一次限额后决定落地视图。
 * 任一项 ≥80% → 「AI 调用限额配置」；否则停留在「用量统计与图表」。
 * 现拉为本地请求（几毫秒），保证侧栏红点与落地页一致。
 */
async function enterUsagePage(){
  let lim = null;
  try{
    const d = await getJson('/api/limits');
    if(d && Array.isArray(d.items) && d.usageToday){ lim = d; LAST_LIMITS = d; paintLimitDot(d); }
  }catch{ /* 服务不可用：按现有状态决定 */ }
  if(LIMIT_ALERT || VU_FORCE_LIMIT){
    if(!VU_PRICING_MODE){
      VU_FORCE_LIMIT = false;
      VU_LIMIT_MODE = true;
      VU_PRICING_MODE = false;
      VU_LIM = lim;            // 复用刚拉取的限额，避免重复请求
    }
  }
  renderV2Usage();
}

/**
 * 换事门槛 / 一瞥门槛仅在隐藏层修改（shared/advanced.json 的 keepS / glanceS），无需刷新页面。
 * 跟随 AI 状态轮询（10 秒）同步，变化时重算时间片。
 */
let _v2SyncAt = 0;
async function v2SyncThresholds(){
  if(Date.now() - _v2SyncAt < 10000) return;
  _v2SyncAt = Date.now();
  try{
    const s = await getJson('/api/settings');
    let changed = false;
    if(s.keepS && s.keepS !== state.keepS){ state.keepS = s.keepS; changed = true; }
    if(s.glanceS && s.glanceS !== state.glanceS){ state.glanceS = s.glanceS; changed = true; }
    // 规则名宽度同样位于隐藏层：变化时清空锁定，下一次渲染整体重算，
    // 避免同一天出现两套规则名。
    if(Number(s.ruleNameMinW) && Number(s.ruleNameMinW) !== Number(SETTINGS.ruleNameMinW)){
      SETTINGS.ruleNameMinW = s.ruleNameMinW; changed = true;
    }
    if(Number(s.ruleNameMaxW) && Number(s.ruleNameMaxW) !== Number(SETTINGS.ruleNameMaxW)){
      SETTINGS.ruleNameMaxW = s.ruleNameMaxW; changed = true;
    }
    if(changed){
      ACT_LOCK = { day: null, locked: [], keys: new Set() };
      rerender();
    }
  }catch{ /* 服务不可用：下一轮再同步 */ }
}

// ═══════════════════════════════════════════════════════════════════════
//  /v2「日志与记录」：五个子页签，使用真实数据：
//    · 专注目标   → settings.json 的 focusGoal / userContext；
//    · 黑白名单   → 复用桌面三栏（dsListCards + wireLists）；
//    · 缓存管理   → 复用两张缓存表（#winCache）；
//    · 运行日志   → 复用判定流水（#winPanel）；
//    · 申诉记录   → /api/appeals（读取 shared/appeals/ 流水）。
//  各块直接调用现有渲染函数，不另写实现。
// ═══════════════════════════════════════════════════════════════════════
let RS_APPEAL_DAY = '';
let CFG_TAB = 'target';      // 规则配置页当前子 tab
let JRN_TAB = 'logs';        // 日志与记录页当前子 tab

/** 清空旧 Desktop 页容器（#winPanel / #winCache 会重名）。 */
function clearLegacyDsPane(){
  const ds = $('dsPane');
  if(ds) ds.innerHTML = '';
}

// ═══════════════════════════════════════════════════════════════════════
//  首屏骨架：规则配置 / 日志与记录 / 用量与限额
//  打开即渲染骨架，数据返回后填充；骨架期间不可点击。
// ═══════════════════════════════════════════════════════════════════════
const SKB = w => '<span class="skb" style="width:' + w + '"></span>';
const skRow = cells => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>';

// 骨架防闪：数据在 SK_DELAY 内返回时不显示灰条，超过阈值才显示。
// 骨架预先摆放（布局稳定），通过 class 隐藏（见 timeline.css 的 .sk-wait）。
const SK_DELAY = 1000;
const SK_TIMERS = new WeakMap();
function skHold(box){
  if(!box) return;
  const old = SK_TIMERS.get(box);
  if(old) clearTimeout(old);
  box.classList.add('sk-wait');
  SK_TIMERS.set(box, setTimeout(() => {
    SK_TIMERS.delete(box);
    box.classList.remove('sk-wait');   // 超时仍为骨架：显示
  }, SK_DELAY));
}
function skDone(box){
  if(!box) return;
  const t = SK_TIMERS.get(box);
  if(t){ clearTimeout(t); SK_TIMERS.delete(box); }
  box.classList.remove('sk-wait');
}

function skTableHtml(colgroup, headers, rows, widths){
  const tr = skRow(headers.map((_, i) =>
    SKB(widths && widths[i] ? widths[i] : (i === 1 ? '72%' : '52px'))));
  return '<table>' + (colgroup || '')
    + '<thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('') + '</tr></thead>'
    + '<tbody>' + tr.repeat(rows) + '</tbody></table>';
}

function skDayNav(){
  return '<span class="daynav daypick">'
    + '<button class="datefield-step" type="button" disabled>‹</button>'
    + '<button class="datefield datebtn daybtn" type="button" disabled><span class="dptext">'
      + SKB('72px') + '</span></button>'
    + '<button class="datefield-step" type="button" disabled>›</button></span>';
}

function skCk2Shell(head, cols, headers, rows, foot){
  // foot 为 null 时不绘制页脚（申诉记录页），否则底边高度不一致。
  return '<div class="ck2">' + (head || '')
    + '<div class="ck2-scroll">' + skTableHtml(cols, headers, rows) + '</div>'
    + (foot === null ? '' : '<div class="ck2-foot">' + (foot || '') + '</div>') + '</div>';
}

/* ── 规则配置 ────────────────────────────────────────────────────────── */
function skTargetHtml(){
  const field = (title, code, hint, tall) =>
      '<div class="rsg-field"><div class="rsg-head"><div class="rsg-meta">'
      + '<span class="rsg-title">' + title + '</span><span class="rsg-code">' + code + '</span>'
      + '<span class="rsg-hint">' + hint + '</span></div>'
      + '<span class="rsg-count"></span></div>'
      + '<div class="skel-area' + (tall ? ' tall' : '') + '"></div></div>';
  return cfgShell('target',
    '<div class="rsg-body">'
    + field('近期专注目标', 'focusGoal', '（AI 将依据此目标对桌面应用与网页浏览行为进行匹配分类）')
    + '<div class="rsg-divider"></div>'
    + field('辅助背景', 'userContext', '（希望自己做与不做的事情，帮助 AI 识别边界模糊的活动）', true)
    + '</div>',
    '<span class="hint"></span>'
    + '<button class="ghost" disabled>取消</button>'
    + '<button class="primary" disabled>保存</button>');
}

function skListCol(){
  const item = '<div class="rl-tagitem">' + SKB('70%') + '</div>';
  return '<div class="rl-col"><div class="rl-colhd"><span class="rl-dot ok"></span>'
    + '<b>' + SKB('56px') + '</b><span class="rl-sub">' + SKB('70px') + '</span>'
    + '<span class="rl-count"></span></div>'
    + '<button type="button" class="rl-addbtn" disabled>+ 添加</button>'
    + '<div class="rl-scroll"><div class="rl-grid">'
    + '<div class="rl-items">' + item.repeat(6) + '</div>'
    + '<div class="rl-items">' + item.repeat(6) + '</div>'
    + '</div></div></div>';
}

function skWebDuoHtml(){
  const panel = (tone, title, sub) => '<div class="wl-panel"><div class="wl-hd">'
    + '<span class="wl-dot ' + tone + '"></span><b class="wl-title">' + title + '</b>'
    + '<span class="wl-sub">' + sub + '</span></div>'
    + '<input class="wl-input" disabled placeholder="输入域名，按 Enter 添加">'
    + '<div class="wl-box">'
    + [0, 1, 2, 3].map(() => '<span class="skb" style="width:80%"></span>').join('')
    + '</div></div>';
  return '<div class="wl-duo">' + panel('ok', '域名白名单', '（直接放行）')
    + panel('bad', '域名黑名单', '（直接拦截）') + '</div>';
}

function skListsHtml(){
  return cfgShell('lists',
      rlSectionHtml(1, '客户端进程规则', '控制本地应用程序的防护与拦截行为',
        '匹配优先级：放行名单 > 拦截名单',
        '<div class="rl-duo">' + skListCol() + skListCol() + '</div>'
        + '<div class="rl-foot"><p class="rl-tip">提示：所有输入的进程名均不区分大小写，'
        + '且支持省略 <code>.exe</code> 后缀。</p></div>')
    + rlSectionHtml(2, '网页规则与站点归属引擎', '', '',
        '<div class="skel">' + browserCardHtml() + skWebDuoHtml() + '</div>'),
    '<span class="hint"></span>'
    + '<button class="ghost" disabled>取消</button>'
    + '<button class="primary" disabled>保存配置</button>');
}

function skPrivacyHtml(){
  const h = privacyCardHtml();
  // privacyCardHtml 中与数据相关的仅有名单行，骨架先绘制 4 行灰条。
  // 空态使用 style 而非 hidden：.pv-empty 的 display 会覆盖 [hidden]。
  const rows = Array.from({ length: 4 }, () =>
    '<li><div class="pv-rowl">'
    + '<span class="skb" style="width:140px;height:1.6em"></span>'
    + '<span class="pv-badge">' + SKB('56px') + '</span></div>'
    + '<button type="button" class="pv-remove" disabled>'
    + '<span class="skb" style="width:28px;height:1.5em"></span></button></li>').join('');
  return h.replace('<ul class="pv-rows" id="pvRows" hidden></ul>',
      '<ul class="pv-rows" id="pvRows">' + rows + '</ul>')
    .replace(/<div class="pv-empty" id="pvEmpty">[\s\S]*?<\/div>\s*<\/div>/,
      '<div class="pv-empty" id="pvEmpty" style="display:none"></div>');
}

function configSkeletonHtml(tab){
  if(tab === 'target') return skTargetHtml();
  if(tab === 'lists')  return skListsHtml();
  return skPrivacyHtml();
}

/* ── 日志与记录 ──────────────────────────────────────────────────────── */
function skFlowHtml(){
  const cols = '<colgroup><col style="width:92px"><col><col style="width:92px">'
    + '<col style="width:64px"><col style="width:64px"><col style="width:48px"><col></colgroup>';
  const head = '<div class="ck2-cluster">' + skDayNav()
    + '<div class="ck2-right">' + SKB('80px') + '</div></div>';
  return skCk2Shell(head, cols,
    ['时间', '窗口 / 进程', '软件类别', '分心倾向', '判定把握', '判定', '理由'], 8);
}

function skCacheHtml(){
  const cols = '<colgroup><col style="width:34px"><col><col style="width:96px">'
    + '<col style="width:108px"><col style="width:108px"><col style="width:72px">'
    + '<col style="width:104px"><col style="width:196px"></colgroup>';
  const head = '<div class="ck2-head"><div class="ck2-seg">'
    + '<button type="button" class="on" disabled>桌面缓存</button>'
    + '<button type="button" disabled>浏览器缓存</button></div>'
    + '<input type="text" class="ck2-search" disabled></div>'
    + '<div class="ck2-cluster"><div class="ck2-tabs">'
    + '<button class="ck2-tab on" disabled>' + SKB('132px') + '</button>'
    + '<button class="ck2-tab" disabled>' + SKB('132px') + '</button></div>'
    + '<div class="ck2-right">' + SKB('92px') + '</div></div>';
  return skCk2Shell(head, cols,
    ['<input type="checkbox" disabled>', '进程与依据', '分类', '创建时间', '过期时间', '命中', '当前策略', '操作'], 8);
}

function skBrowserCacheHtml(){
  const cols = '<colgroup><col style="width:34px"><col><col style="width:120px">'
    + '<col style="width:108px"><col style="width:108px"><col style="width:80px">'
    + '<col style="width:120px"></colgroup>';
  // 浏览器缓存与桌面缓存共用同一套头部：分段控件、搜索、子页签与右侧批量 / 保留期。
  const head = '<div class="ck2-head"><div class="ck2-seg">'
    + '<button type="button" disabled>桌面缓存</button>'
    + '<button type="button" class="on" disabled>浏览器缓存</button></div>'
    + '<input type="text" class="ck2-search" disabled></div>'
    + '<div class="ck2-cluster"><div class="ck2-tabs">'
    + '<button class="ck2-tab on" disabled>' + SKB('116px') + '</button>'
    + '<button class="ck2-tab" disabled>' + SKB('104px') + '</button></div>'
    + '<div class="ck2-right"><button class="ck2-btn danger" disabled>批量删除</button>'
    + '<span class="ck2-ttl">' + SKB('56px') + '</span></div></div>';
  return skCk2Shell(head, cols,
    ['<input type="checkbox" disabled>', '页面 / 站点', '类别', '创建时间', '过期时间', '命中', '当前策略'], 8);
}

function skSamplesHtml(){
  const cols = '<colgroup><col><col style="width:110px"><col style="width:120px">'
    + '<col style="width:130px"><col style="width:110px"><col></colgroup>';
  // 与 samplingHtml 同结构：日期控件在左，两个 tab 紧随其后。
  // 骨架缺少日期占位时，数据返回会导致 tab 位移。
  const head = '<div class="ck2-cluster">'
    + '<div style="display:flex; align-items:center; gap:14px; min-width:0">'
    +   skDayNav()
    +   '<div class="ck2-tabs">'
    +     '<button class="ck2-tab on" disabled>' + SKB('116px') + '</button>'
    +     '<button class="ck2-tab" disabled>' + SKB('116px') + '</button></div></div>'
    + '<div class="ck2-right">' + SKB('180px') + '</div></div>';
  return skCk2Shell(head, cols,
    ['窗口', '类别', '连续活跃时长', '下一检查点阈值', '成功抽样次数', '最近一次记录状态'], 6);
}

function skAppealsHtml(){
  const cols = '<colgroup><col style="width:96px"><col style="width:90px"><col><col>'
    + '<col style="width:120px"><col></colgroup>';
  const head = '<div class="ck2-cluster">' + skDayNav()
    + '<div class="ck2-right">' + SKB('90px') + '</div></div>';
  return skCk2Shell(head, cols,
    ['时间', '来源', '对象', '申诉理由', '结果', 'AI 判定依据'], 6, null);
}

function journalSkeletonHtml(tab){
  // 外层 .rs-maincard.vp 与成品一致：内边距与高度由它提供，
  // 缺少时骨架高度不足，数据返回会导致整页跳动。
  if(tab === 'logs')    return '<div class="rs-maincard vp">' + skFlowHtml() + '</div>';
  if(tab === 'cache'){
    const desk = state.cacheView !== 'browser';
    return '<div class="rs-maincard vp"><div id="' + (desk ? 'winCache' : 'browserCache') + '">'
      + (desk ? skCacheHtml() : skBrowserCacheHtml()) + '</div></div>';
  }
  if(tab === 'samples') return '<div class="rs-maincard vp"><div id="smpPanel">' + skSamplesHtml() + '</div></div>';
  return '<div class="rs-maincard vp">' + skAppealsHtml() + '</div>';
}

/* ── 用量与限额 ──────────────────────────────────────────────────────── */
// 使用与成品相同的类名与结构绘制骨架：padding、KPI 高度与图表间距由 CSS 提供，
// 灰条仅替换可变内容，数据返回时布局不变。
function skUsageHtml(){
  const vuBtn = (t, on) => '<button type="button"' + (on ? ' class="on"' : '') + ' disabled>' + t + '</button>';
  const bar = '<div class="vu2"><div class="card vul2-bar">'
    + '<div class="vul2-vtabs"><div class="seg vul2-views">'
    + vuBtn('用量统计与图表', true) + vuBtn('AI 调用限额配置') + vuBtn('模型定价规则')
    + '</div><div class="vul2-range"><div class="seg">'
    + ['今天', '近 7 天', '近 30 天', '本月', '上月'].map(t => vuBtn(t)).join('')
    + vuBtn('近三个月', true) + '</div>'
    + '<div class="vul2-date"><button class="datefield-step vu-step" disabled>‹</button>'
    + '<button class="datefield vu-datebtn" disabled><span>' + vuRangeLabel('90d') + '</span></button>'
    + '<button class="datefield-step vu-step" disabled>›</button></div>'
    + '</div></div></div>';

  const kpis = '<div class="kpis three">'
    + [['API 调用次数', '56px'], ['Tokens', '56px'], ['估计花费', '56px']]
      .map(([k, w], i) => '<div class="kpi' + (i === 2 ? ' money' : '') + '">'
        + '<div class="k">' + k + '</div>'
        + '<div class="v"><b>' + SKB(w) + '</b></div>'
        + '<div class="s">' + SKB('96px') + '</div></div>').join('')
    + '</div>';

  const bars = [40, 65, 52, 78, 60, 70, 55, 80, 48, 66, 58, 74]
    .map(h => '<span class="skbar" style="flex:1;height:' + h + '%;border-radius:4px 4px 0 0;'
      + 'background:var(--line-strong)"></span>').join('');
  const lbox = '<div class="lbox"><div class="lt"><i></i>'
    + '<span class="skb" style="width:64px;height:1.6em"></span></div><div class="li">'
    + [0, 1, 2].map(() => '<button class="litem" disabled><i></i>'
        + '<span class="skb" style="width:52px;height:1.3em"></span></button>').join('')
    + '</div></div>';
  const chart = '<div class="card">'
    + '<div class="chartbar"><div class="dropwrap">'
    +   '<button class="dropbtn" disabled><span>按模块/用途筛选：</span><b>' + SKB('110px')
      + '</b><span class="ddcaret" style="color:var(--u2-400)">▾</span></button></div>'
    +   '<div class="seg">' + vuBtn('金额 (CNY)', true) + vuBtn('调用次数') + vuBtn('Tokens') + '</div></div>'
    + '<div class="chartbox" style="height:280px;display:flex;align-items:flex-end;gap:10px;padding:14px 8px">'
    + bars + '</div>'
    + '<div class="legends">' + lbox + lbox + lbox + '</div></div>';

  const treeRow = cells => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>';
  const tree = '<div class="card"><div class="vu-tree">'
    + '<div class="vu-treehead"><div><h2>业务模块 → 判定去向 → 每日记录</h2>'
    + '<p>' + SKB('70px') + '</p></div><button class="btn" disabled>展开详情</button></div>'
    + '<table><tbody><tr><th>层级结构</th><th>对应模型</th><th class="num">调用</th>'
    + '<th class="num">Tokens</th><th class="num">金额</th></tr>'
    + treeRow([SKB('120px'), SKB('70px'), SKB('40px'), SKB('48px'), SKB('44px')])
    + treeRow([SKB('96px'), SKB('60px'), SKB('36px'), SKB('44px'), SKB('40px')])
    + treeRow([SKB('104px'), SKB('64px'), SKB('36px'), SKB('44px'), SKB('40px')])
    + treeRow([SKB('90px'), SKB('56px'), SKB('36px'), SKB('44px'), SKB('40px')])
    + treeRow([SKB('86px'), SKB('52px'), SKB('36px'), SKB('44px'), SKB('40px')])
    + '</tbody></table></div></div>';

  return bar + kpis + chart + tree + '</div>';
}

/** 规则配置页：左侧子导航（专注目标 / 黑白名单 / 隐私保护），右侧内容。 */
async function renderConfigPage(){
  const box = $('cfgBody');
  if(!box) return;
  const tabs = $('cfgTabs');
  if(tabs) for(const b of tabs.querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.ct === CFG_TAB);
  }
  // 从同页切回时不重放骨架：保留上次内容，数据返回后原地替换；
  // 仅首次进入或切换子页签时绘制。
  const same = box.dataset.tab === CFG_TAB && !box.querySelector('.skb');
  if(!same){ box.innerHTML = configSkeletonHtml(CFG_TAB); skHold(box); }
  try{
    if(CFG_TAB === 'target')       await rulesTarget(box);
    else if(CFG_TAB === 'lists')   await rulesLists(box);
    else                           await rulesPrivacy(box);
    box.dataset.tab = CFG_TAB;
  }catch(e){
    delete box.dataset.tab;
    box.innerHTML = '<div class="msg err">读不到数据：' + esc(e.message) + '</div>';
  }finally{
    skDone(box);
  }
}

/** 日志与记录页：左侧子导航（运行日志 / 缓存管理 / 抽样 / 申诉），右侧内容。 */
async function renderJournalPage(){
  const box = $('jrnBody');
  if(!box) return;
  const tabs = $('jrnTabs');
  if(tabs) for(const b of tabs.querySelectorAll('button')){
    b.classList.toggle('on', b.dataset.jt === JRN_TAB);
  }
  // 从同页切回时不重放骨架：保留上次内容，数据返回后原地替换；
  // 仅首次进入或切换子页签时绘制。
  const same = box.dataset.tab === JRN_TAB && !box.querySelector('.skb');
  if(!same){ box.innerHTML = journalSkeletonHtml(JRN_TAB); skHold(box); }
  try{
    if(JRN_TAB === 'logs')         await rulesLogs(box);
    else if(JRN_TAB === 'cache')   await rulesCache(box);
    else if(JRN_TAB === 'samples') await rulesSamples(box);
    else                           await rulesAppeals(box);
    box.dataset.tab = JRN_TAB;
  }catch(e){
    delete box.dataset.tab;
    box.innerHTML = '<div class="msg err">读不到数据：' + esc(e.message) + '</div>';
  }finally{
    skDone(box);
  }
}

/** 切换到某个子 tab 并重绘（申诉换日期、缓存删除条目后调用）。 */
async function setRulesTab(name){
  if(name === 'target' || name === 'lists' || name === 'privacy'){
    CFG_TAB = name;
    await renderConfigPage();
    return;
  }
  if(['logs', 'cache', 'samples', 'appeals'].includes(name)){
    JRN_TAB = name;
    await renderJournalPage();
  }
}

// ── ① 专注目标 ─────────────────────────────────────────────────
// 版式：卡片、分隔线、底部操作条；字段头一行包含标题、代码名与说明，右端为字数计数。
// 文案与占位符逐字采用用户提供的稿件。
async function rulesTarget(box){
  const s = await getJson('/api/settings');
  SETTINGS = s;
  box.innerHTML = cfgShell('target',
      '<div class="rsg-body">'
    +   '<div class="rsg-field" id="rsGoalField">'
    +     '<div class="rsg-head">'
    +       '<div class="rsg-meta">'
    +         '<span class="rsg-title">近期专注目标</span>'
    +         '<span class="rsg-code">focusGoal</span>'
    +         '<span class="rsg-hint">（AI 将依据此目标对桌面应用与网页浏览行为进行匹配分类）</span>'
    +       '</div>'
    +       '<span class="rsg-count" id="rsGoalCount"></span>'
    +     '</div>'
    +     '<textarea class="rsg-area" id="rsGoal" rows="3" spellcheck="false" maxlength="50"'
    +       ' placeholder="示例：产出logo设计稿，专注工作与学习，处理必要事务，获取有价值的信息">'
    +       esc(s.focusGoal || '') + '</textarea>'
    +   '</div>'
    +   '<div class="rsg-divider"></div>'
    +   '<div class="rsg-field" id="rsCtxField">'
    +     '<div class="rsg-head">'
    +       '<div class="rsg-meta">'
    +         '<span class="rsg-title">辅助背景</span>'
    +         '<span class="rsg-code">userContext</span>'
    +         '<span class="rsg-hint">（希望自己做与不做的事情，帮助 AI 识别边界模糊的活动）</span>'
    +       '</div>'
    +       '<span class="rsg-count" id="rsCtxCount"></span>'
    +     '</div>'
    +     '<textarea class="rsg-area" id="rsCtx" rows="4" spellcheck="false" maxlength="120"'
    +       ' placeholder="示例：允许：官方渠道发布的国际政治新闻、实用工具教程及必要信息检索；禁止：短视频、娱乐八卦、心灵鸡汤、网络争论、猎奇内容、社会新闻及无目的浏览">'
    +       esc(s.userContext || '') + '</textarea>'
    +   '</div>'
    + '</div>',
    '<span class="hint" id="rsGoalMsg"></span>'
    + '<button class="ghost" id="rsCancelGoal" disabled>取消</button>'
    + '<button class="primary" id="rsSaveGoal" disabled>保存</button>');
  wireRulesTarget();
}

function wireRulesTarget(){
  // 字数上限：目标 50 字、背景 120 字。maxlength 限制输入，
  // 此处显示已用字数，达到上限时使用告警色。
  const bindCount = (id, cap) => {
    const el = $(id), tag = $(id + 'Count');
    if(!el || !tag) return;
    const upd = () => {
      const n = el.value.length;
      tag.textContent = n + '/' + cap;
      tag.classList.toggle('max', n >= cap);
    };
    el.addEventListener('input', upd);
    upd();
  };
  bindCount('rsGoal', 50);
  bindCount('rsCtx', 120);

  // 保存交互统一使用 saveGate（与限额管理页同一套）：
  //   无改动 → 按钮置灰、无提示；
  //   有改动 → 按钮高亮 + 「尚未保存更改」，改动面板底色标红；
  //   成功   → 绿字三秒后淡出，面板与按钮恢复；
  //   失败   → 保持高亮 + 提示。
  const btn = $('rsSaveGoal'), cancel = $('rsCancelGoal'), msg = $('rsGoalMsg');
  const gate = saveGate(btn, msg);
  const fields = { goal: $('rsGoalField'), ctx: $('rsCtxField') };
  const els = { goal: $('rsGoal'), ctx: $('rsCtx') };
  const base = { goal: '', ctx: '' };
  const snap = () => {
    for(const k of Object.keys(els)) base[k] = els[k].value;
  };
  snap();
  const refresh = () => {
    let dirty = false;
    for(const k of Object.keys(els)){
      const ch = els[k].value !== base[k];
      if(fields[k]) fields[k].classList.toggle('changed', ch);
      if(ch) dirty = true;
    }
    if(dirty) gate.touch(); else gate.idle();
    if(cancel) cancel.disabled = !dirty;
  };
  ['rsGoal', 'rsCtx'].forEach(id => $(id).addEventListener('input', refresh));

  // 取消：恢复到上次保存的值，不重新请求接口。
  if(cancel) cancel.onclick = () => {
    for(const k of Object.keys(els)){
      els[k].value = base[k];
      if(fields[k]) fields[k].classList.remove('changed');
      els[k].dispatchEvent(new Event('input'));
    }
    gate.idle();
    amToast('已放弃未保存的改动');
  };

  btn.addEventListener('click', async () => {
    try{
      SETTINGS = await getJson('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // 空值原样提交表示未填写；判定侧（window-judge / background.js）自行回退默认值。
          focusGoal: $('rsGoal').value.trim().slice(0, 50),
          userContext: $('rsCtx').value.trim().slice(0, 120),
        }),
      });
      // 以服务端实际存储值为新基线：避免截断后仍显示「尚未保存更改」。
      $('rsGoal').value = SETTINGS.focusGoal || '';
      $('rsCtx').value = SETTINGS.userContext || '';
      snap();
      for(const k of ['goal', 'ctx']) if(fields[k]) fields[k].classList.remove('changed');
      gate.done();
      if(typeof guideTick === 'function') guideTick();
      // 根据回显后的值重新计算字数
      $('rsGoal').dispatchEvent(new Event('input'));
      $('rsCtx').dispatchEvent(new Event('input'));
      // 设置页卡片中保存同一份值：不同步会导致该处保存时写回旧值。
      if($('s_goal')) $('s_goal').value = SETTINGS.focusGoal || '';
      if($('s_ctx'))  $('s_ctx').value  = SETTINGS.userContext || '';
    }catch(e){
      gate.fail('保存失败：' + e.message);
    }
  });
}

// ── ② 黑白名单 ─────────────────────────────────────────────
//  两个编号模块：1 客户端进程规则（放行 / 拦截双栏 + 系统进程弹窗）；
//  2 网页规则与站点归属引擎（浏览器接管二选一 + 域名黑白双栏）。
//  数据仍为 settings 的三行文本与 browser-settings 的两份名单，不新增存储。
// ── ③ 隐私保护：内容取证（从设置 › API 密钥迁入规则配置）──
async function rulesPrivacy(box){
  SETTINGS = await getJson('/api/settings');
  box.innerHTML = privacyCardHtml();
  wirePrivacyPage(box);
}

async function rulesLists(box){
  SETTINGS = await getJson('/api/settings');
  BR_SETTINGS = await getJson('/api/browser-settings');
  box.innerHTML = cfgShell('lists',
      rlSectionHtml(1, '客户端进程规则', '控制本地应用程序的防护与拦截行为',
        '匹配优先级：放行名单 > 拦截名单', procCardHtml())
    + rlSectionHtml(2, '网页规则与站点归属引擎', '', '',
        browserCardHtml() + webCardHtml(BR_SETTINGS)),
    '<span class="hint" id="cfgMsg"></span>'
    + '<button class="ghost" id="cfgCancel">取消</button>'
    + '<button class="primary" id="cfgSave">保存配置</button>');
  wireLists();
  wireWebLists(box);
  wireCfgBar(box);
}

/**
 * 底部统一的「保存配置 / 取消」。
 * 三块名单各有自己的保存接口（settings / browser-settings ×2），按顺序调用；
 * 后两个使用同一接口，必须等前一个完成再发送，避免字段覆盖。
 * 各块原有保存按钮保留（隐藏），其校验与 saveGate 状态照常生效。
 */
function wireCfgBar(box){
  const save = $('cfgSave'), cancel = $('cfgCancel'), msg = $('cfgMsg');
  if(!save) return;
  // 与全站保存按钮同一套状态规则。
  cfgGate = saveGate(save, msg);
  syncCfgGate();
  const waitSaved = async (btn, el) => {
    if(!btn || btn.disabled) return true;      // 无改动则跳过
    if(el) el.textContent = '';
    btn.click();
    for(let i = 0; i < 60; i++){
      await new Promise(r => setTimeout(r, 100));
      const t = el ? String(el.textContent || '') : '';
      if(t.includes('已保存')) return true;
      if(t.includes('失败')) return false;
    }
    return false;
  };
  save.onclick = async () => {
    save.disabled = true;
    if(msg){ msg.className = 'hint'; msg.textContent = '正在保存…'; }
    const ok1 = await waitSaved($('saveLists'), $('listMsg'));
    if(ok1){
      // 以服务端存储值为新基线：改回原样后恢复置灰。
      // 网页名单为即时提交，不参与此处。
      LIST_BASE = listView();
      cfgGate.done('已保存 · 浏览器扩展 30 秒内自动同步，无需重载');
      amToast('已保存配置');
      if(typeof guideTick === 'function') guideTick();
    }else{
      cfgGate.fail('保存失败，看对应栏的提示');
    }
  };
  if(cancel) cancel.onclick = async () => {
    await rulesLists(box);
    amToast('已放弃未保存的改动');
  };
}

// ── 顶部：运行模式（三选一）──
// 三档为 observeOn / maskOn 两个布尔的组合，存储格式不变：
//   full     observeOn ✓ maskOn ✓   全功能
//   logonly  observeOn ✓ maskOn ✗   仅记录
//   dormant  observeOn ✗ maskOn ✗   休眠
let obModeCur = 'full';
const OBSERVE_MODES = [
  { k: 'full', cn: '全功能', en: 'Full Protection',
    card: '实时捕获活跃窗口与网页，执行 AI 意图判定、记录活动日志并触发拦截遮罩。',
    mech: '捕获 · 判定 · 拦截', api: '正常消耗 API', apiKind: 'warn' },
  { k: 'logonly', cn: '仅记录', en: 'Log Only',
    card: '持续捕获活动并执行 AI 判定与日志记录，禁用全屏拦截遮罩。',
    mech: '捕获 · 判定 · 静默', api: '正常消耗 API', apiKind: 'warn' },
  { k: 'dormant', cn: '休眠', en: 'Dormant',
    card: '不采集前台窗口、不生成时间线、不执行 AI 判定，不弹出拦截遮罩。',
    mech: '全部功能暂停', api: '不消耗 API', apiKind: 'off' },
];
const ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>';
const ICON_SHIELD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>';

function observeModeOf(s){
  const on = !(s && s.observeOn === false), mask = !(s && s.maskOn === false);
  return !on ? 'dormant' : (mask ? 'full' : 'logonly');
}

function switchesHtml(s){
  obModeCur = observeModeOf(s);
  return setShellHtml('运行模式', '',
    '定义桌面端与浏览器扩展的活动采集深度、AI 意图判定策略及拦截交互行为。',
    '<div class="setmode-grid" role="radiogroup" aria-label="选择 Foxus 运行模式">'
  +   OBSERVE_MODES.map(x =>
        '<button type="button" role="radio" aria-checked="' + (x.k === obModeCur ? 'true' : 'false') + '"'
      + ' class="setmode-opt' + (x.k === obModeCur ? ' on' : '')
      + (x.k === 'full' && x.k !== obModeCur && guideGapInfo() ? ' is-locked' : '')
      + (x.k === 'logonly' && x.k !== obModeCur && !guideDoneOnce() ? ' is-locked' : '')
      + '" data-obmode="' + x.k + '">'
      + '<div class="setmode-opt-top"><div>'
      +   '<div class="setmode-name">' + x.cn + '</div>'
      +   '<div class="setmode-opt-en">' + x.en + '</div>'
      + '</div><span class="setmode-mark" aria-hidden="true"><i class="setmode-dot"></i>'
      +   '<svg class="setmode-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">'
      +   '<path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg></span></div>'
      + '<p class="setmode-opt-desc">' + x.card + '</p>'
      + '<div class="setmode-opt-foot"><span class="setmode-mech">' + x.mech + '</span>'
      +   '<span class="setmode-api ' + x.apiKind + '">' + x.api + '</span></div>'
      + '</button>').join('')
  + '</div>',
    'l0',
    '<div class="setmode-syncbar">'
  +     '<div class="setmode-syncbar-main"><div class="setmode-shield">' + ICON_SHIELD + '</div>'
  +       '<div><div class="setmode-syncbar-title">扩展同步与生效范围'
  +         '<span class="setmode-conn off" id="setmodeConn"><i></i>检查中…</span></div>'
  +         '<p class="setmode-syncbar-desc" id="setmodeSyncDesc">正在读取扩展同步状态…</p></div></div>'
  +     '<div class="setmode-syncbar-right">'
  +       '<span class="setmode-synctime" id="setmodeSyncTime">扩展最近上报：—</span>'
  +       '<button type="button" class="refresh-ico" id="setmodeRecheck"'
  +         ' title="每 30 秒自动刷新，检查浏览器扩展同步状态">'
  +         ICON_REFRESH + '</button>'
  +     '</div></div>');
}

/** 仅重绘选中态，不重新渲染整页（避免丢失焦点）。 */
function paintSwitchUI(){
  document.querySelectorAll('.setmode-opt').forEach(b => {
    const on = b.dataset.obmode === obModeCur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

/** 同步时间格式：当天显示时分秒，跨天补月日。 */
function fmtSyncAt(ts){
  if(!ts) return '—';
  const d = new Date(Number(ts)), n = new Date();
  const p = x => String(x).padStart(2, '0');
  const hm = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  return d.toDateString() === n.toDateString()
    ? hm : p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// 扩展心跳窗口（2026-12-14 用户定：60 秒 → 45 秒）：
// 扩展每 5 秒发一次心跳，45 秒等于连续丢 9 拍才判定断开；
// 页面每 10 秒轮询一次，从断开到界面变化最坏 45 + 10 ≈ 55 秒。
const EXT_WINDOW_MS = 45000;
/** 展示只保留 Chrome / Edge；其他内核浏览器（Opera 等）并入这两个名字。 */
const EXT_FAMILY_NAME = { chrome: 'Chrome', edge: 'Edge' };
/** 扩展连接状态：全局轮询结果，同步条、红点与时间线横幅共用。 */
const EXT_STAT = { last: 0, families: [], connected: false,
                   browserRunning: false, lost: false,
                   // 按浏览器分开的状态（2026-12-14）：{ edge: {last, connected, running, ever}, chrome: {...} }
                   byFamily: {}, lostByFamily: {} };

/** browserApps 的进程名 → 扩展上报的家族名。当前多选只有 Edge / Chrome 两项。 */
const APP_FAMILY = { msedge: 'edge', edge: 'edge', chrome: 'chrome', brave: 'brave', opera: 'opera' };

/**
 * 同步条与引导第 3 步显示哪些浏览器：取设置里勾选的（browserApps）。
 * 未勾选任何浏览器时退化为 Edge + Chrome，避免同步条空着。
 */
function enabledFamilies(){
  const apps = guideAppList((SETTINGS && SETTINGS.browserApps) || '');
  const list = [];
  for(const a of apps){
    const f = APP_FAMILY[a];
    if(f && !list.includes(f)) list.push(f);
  }
  return list.length ? list : ['edge', 'chrome'];
}

/** 任务栏闪烁：外壳不在（浏览器打开页面）时静默忽略。 */
function flashTaskbar(kind){
  try{ window.focusShell?.flashAttention?.(kind); }catch{ /* 浏览器环境 */ }
}

/** 本地服务意外停止：外壳通过 IPC 推送。横幅不可关闭，重启成功后自动消失并刷新。 */
function showServiceStopBanner(){
  if($('svcStopBanner')) return;
  const d = document.createElement('div');
  d.id = 'svcStopBanner';
  d.className = 'dormant-card svcstop';
  d.innerHTML = '<div class="dormant-tag"><span class="dormant-tag-dot"></span><span>服务已停止</span></div>'
    + '<h3 class="dormant-title">Foxus 服务已停止</h3>'
    + '<p class="dormant-desc">请在系统托盘右键 Foxus 图标，选择「退出 Foxus」后重新启动。关闭窗口不会退出程序。</p>'
    + '<div class="dormant-actions"><button type="button" class="btn primary" id="svcRestartBtn">重新启动 Foxus</button></div>';
  document.body.appendChild(d);
  const btn = $('svcRestartBtn');
  if(btn) btn.onclick = () => { try{ window.focusShell?.restartService?.(); }catch{ /* 浏览器环境 */ } };
}
function hideServiceStopBanner(){
  const el = $('svcStopBanner');
  if(el) el.remove();
}

/**
 * 拉取扩展同步状态并重绘提示。
 *
 * 失联 = 曾连接 + 无心跳 + 浏览器进程存在，三条同时成立。
 * 缺任一条都不提示用户：
 *   · 从未连过（新装、引导未完成）：由新手引导负责；
 *   · 浏览器没开：扩展未连接属于正常状态，不是故障。
 */
async function pollExtStatus(){
  let b;
  try{ b = await getJson('/api/browser-status'); }
  catch{ return false; }                      // 服务未连接：保持上一轮状态，不清红点
  const now = Date.now();
  const pull = Number(b && b.lastPull) || 0;
  const pushAt = Number(b && b.lastPush && b.lastPush.at) || 0;
  const pullers = (b && b.pullers && typeof b.pullers === 'object') ? b.pullers : {};
  const active = Object.keys(pullers).filter(k => now - (Number(pullers[k]) || 0) < EXT_WINDOW_MS);
  EXT_STAT.last = Math.max(pull, pushAt);
  EXT_STAT.families = active;
  EXT_STAT.connected = active.length > 0 || (pull > 0 && now - pull < EXT_WINDOW_MS);
  // 按浏览器分开计算（2026-12-14）：同步条与引导第 3 步需要分别显示 Edge / Chrome。
  // ever 取磁盘上的最后心跳（跨服务重启有效），用于区分「曾连接」与「从未连接」。
  const runMap = (b && b.browsers && typeof b.browsers === 'object') ? b.browsers : {};
  const byFamily = {};
  for(const k of ['edge', 'chrome']){
    const last = Number(pullers[k]) || 0;
    byFamily[k] = {
      last,
      connected: last > 0 && now - last < EXT_WINDOW_MS,
      running: runMap[k] === true,
      ever: last > 0,
    };
  }
  EXT_STAT.byFamily = byFamily;
  EXT_STAT.browserRunning = !!(b && b.browserRunning === true);
  // 按启用的浏览器判断失联（2026-12-14 用户定）：任一个托管的浏览器在运行、曾有心跳、
  // 现在超过 45 秒没有心跳，就算失联 —— 部分断开同样提示，不能因为另一个还连着就沉默。
  // 从未连接过的浏览器（新装、引导未完成）不报警；浏览器未运行不报警。
  const fams = enabledFamilies();
  const lostByFamily = {};
  let anyLost = false;
  for(const k of fams){
    const s = byFamily[k] || {};
    const lost = !s.connected && !!s.running && !!s.ever;
    lostByFamily[k] = lost;
    if(lost) anyLost = true;
  }
  EXT_STAT.lostByFamily = lostByFamily;
  const wasLost = EXT_STAT.lost;
  EXT_STAT.lost = anyLost;
  // 扩展从正常变为失联时闪任务栏；仍在失联的轮次不重复闪。
  if(!wasLost && EXT_STAT.lost) flashTaskbar('ext-lost');
  paintExtLost();
  refreshModeSync(false);
  return true;
}

/** 时间线横幅显示条件：失联、在时间线页、且未被休眠卡片覆盖（休眠时无判定，提示无意义）。 */
function extBannerVisible(){
  try{
    return state.v2page === 'timeline' && EXT_STAT.lost && !timelineDormantVisible();
  }catch{ return false; }
}

/** 时间线横幅：复用休眠卡片的视觉语言，不覆盖时间线，不阻断开滚动与查看。 */
function extBannerHtml(){
  return '<div class="dormant-card extbanner">'
    + '<div class="dormant-tag"><span class="dormant-tag-dot"></span>'
    +   '<span>浏览器扩展连接已断开</span></div>'
    + '<h3 class="dormant-title">网页判定与拦截已暂停</h3>'
    + '<p class="dormant-desc">Foxus 未收到浏览器扩展的上报。请确认扩展已启用，然后刷新当前网页；'
    +   '仍未恢复时，按「新手引导」第 3 步重新加载扩展。</p>'
    + '<div class="dormant-actions">'
    +   '<button type="button" class="btn primary" data-ext-mode>前往运行模式查看</button>'
    + '</div></div>';
}

/** 时间线横幅与两处红点（侧栏「设置」、设置页「运行模式」子页签），三处同一判据。 */
function paintExtLost(){
  const pageDay = $('pageDay');
  if(pageDay){
    // 挂在时间线列内：宽度与时间线一致，不压住右侧统计栏。
    // 周视图没有 .tl，改挂到页面容器顶部（非吸附），render() / 周视图重建末尾会补挂。
    const tl = pageDay.querySelector('.tl');
    const host = tl || pageDay;
    let zone = $('extLostBanner');
    if(zone && zone.parentElement !== host) { zone.remove(); zone = null; }
    if(!zone){
      zone = document.createElement('div');
      zone.id = 'extLostBanner';
      zone.innerHTML = extBannerHtml();
      zone.addEventListener('click', e => {
        if(!e.target.closest('[data-ext-mode]')) return;
        V2_SET_TAB.cur = 'switches';
        v2Go('settings');
        setTimeout(() => {
          const bar = document.querySelector('.setmode-syncbar');
          if(bar) bar.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 150);
      });
      host.insertBefore(zone, host.firstChild);
    }
    zone.className = 'extbanner-zone' + (tl ? '' : ' extbanner-page');
    zone.hidden = !extBannerVisible();
  }
  const on = EXT_STAT.lost;
  // 与未定价模型的红点共用 .navred 样式，用 data-why 区分，互不删除。
  for(const sel of ['#v2nav [data-v2="settings"]', '#setTabs [data-st="switches"]']){
    const btn = document.querySelector(sel);
    if(!btn) continue;
    let dot = btn.querySelector('.navred[data-why="ext"]');
    if(on && !dot){
      dot = document.createElement('span');
      dot.className = 'navred';
      dot.dataset.why = 'ext';
      btn.appendChild(dot);
    }else if(!on && dot) dot.remove();
  }
}

/**
 * 读取扩展同步状态（轻量接口，不拉取完整名单）。
 * 只绘制 EXT_STAT，不自行请求；数据由 pollExtStatus 每 10 秒更新。
 * 判据：扩展每 5 秒发一次心跳，45 秒内有请求视为已连接。
 * 显示 lastPull / lastPush 中较晚者：服务端仅记录扩展的请求。
 */
function refreshModeSync(manual){
  const conn = $('setmodeConn'), desc = $('setmodeSyncDesc'), time = $('setmodeSyncTime');
  if(!conn) return;
  if(manual){
    pollExtStatus().then(ok => amToast(ok ? '扩展状态已刷新' : '刷新异常，请稍后再试', ok ? '' : 'err'));
    return;
  }
  // 按启用的浏览器分别着色（2026-12-14 用户定，矩阵见交接文档）：
  //   有心跳 = 已连接（绿）；浏览器在运行但无心跳 = 未连接（红）；浏览器未运行（灰）。
  // 显示几个浏览器由设置里的多选决定；分隔符统一用 /。
  const parts = enabledFamilies().map(k => {
    const s = EXT_STAT.byFamily[k] || { connected: false, running: false };
    // 判断顺序：未运行优先（2026-12-14）。浏览器关闭后残留心跳最多还能算 45 秒，
    // 但窗口已经没了，不能继续显示「已连接」。
    const cls = !s.running ? 'off' : (s.connected ? 'ok' : 'bad');
    const word = !s.running ? '未运行' : (s.connected ? '已连接' : '未连接');
    return { cls, html: '<span class="st-' + cls + '">'
      + (EXT_FAMILY_NAME[k] || k) + ' ' + word + '</span>' };
  });
  const allOk = parts.length && parts.every(p => p.cls === 'ok');
  const anyBad = parts.some(p => p.cls === 'bad');
  const allOff = parts.length && parts.every(p => p.cls === 'off');
  // 混合状态用中性底 + 分色文字，避免红底上再写绿字。
  conn.className = 'setmode-conn ' + (allOk ? 'ok' : 'off');
  conn.innerHTML = '<i></i>' + parts.map(p => p.html).join(' / ');
  desc.className = 'setmode-syncbar-desc' + (anyBad ? ' bad' : '');
  // 「已连接 + 未运行」没有故障，按正常句；只有出现「未连接」才用失联说明。
  const healthy = allOk || (!anyBad && parts.some(p => p.cls === 'ok'));
  desc.textContent = healthy
    ? '本地服务已就绪；桌面端策略即时生效，浏览器扩展策略每 30 秒自动同步。'
    : (allOff
      ? '本地服务已就绪；浏览器未运行，打开浏览器后自动连接扩展。'
      : (anyBad
        ? 'Foxus 未收到浏览器扩展的上报。请确认扩展已启用，然后刷新当前网页；仍未恢复时，按「新手引导」第 3 步重新加载扩展。'
        : '本地服务已就绪；尚未检测到浏览器扩展，请确认扩展已安装并启用。'));
  time.textContent = '扩展最近上报：' + (EXT_STAT.last ? fmtSyncAt(EXT_STAT.last) : '—');
}

function wireSwitches(){
  document.querySelectorAll('.setmode-opt').forEach(b => {
    b.onclick = async () => {
      const k = b.dataset.obmode;
      if(k === obModeCur) return;
      // 引导未完成时只允许休眠：前四步有缺口时全功能禁用；
      // 未完成引导（从未启用过全功能）时「仅记录」同样禁用。
      if(k === 'full'){
        let g = null;
        try{ g = await guideState(); }catch{ /* 获取失败时使用当前缓存状态 */ }
        g = g || GUIDE_STATE;
        const blocked = !g || !g.items[0].done || !g.items[1].done || !g.items[2].done || !g.items[3].done;
        if(blocked){
          amToast('存在配置缺口，无法启用全功能模式。', 'err');
          return;
        }
      }
      if(k === 'logonly' && !guideDoneOnce()){
        amToast('存在配置缺口，完成新手引导前无法启用仅记录模式。', 'err');
        return;
      }
      obModeCur = k;
      paintSwitchUI();
      saveSwitches(k);
    };
  });
  const rc = $('setmodeRecheck');
  if(rc) rc.onclick = () => refreshModeSync(true);
  // 不再单独起定时器：全局 pollExtStatus 每 10 秒更新状态，这里立即拉一次。
  pollExtStatus();
}

// 外壳推送（仅在 Electron 主界面存在）：服务停止 / 恢复、点击任务栏图标后的跳转。
// 浏览器打开页面时 focusShell 不存在，全部跳过。
try{
  window.focusShell?.onServiceStopped?.(() => showServiceStopBanner());
  window.focusShell?.onServiceStarted?.(() => { hideServiceStopBanner(); location.reload(); });
  window.focusShell?.onAttentionOpen?.(kind => {
    if(kind === 'ext-lost'){
      V2_SET_TAB.cur = 'switches';
      v2Go('settings');
      setTimeout(() => {
        const bar = document.querySelector('.setmode-syncbar');
        if(bar) bar.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 180);
    } else if(kind === 'timeline-off'){
      v2Go('timeline');
      if(!guideDoneOnce()) openGuide(true);
    } else if(kind === 'service-stop'){
      v2Go('timeline');
    }
  });
  window.focusShell?.onUpdateAvailable?.(() => { refreshUpdateState(); });
}catch{ /* 浏览器环境无外壳 */ }

// 扩展状态全局轮询：10 秒一次，驱动同步条、红点与时间线横幅。
// 页面加载即拉一次；服务未连接时 pollExtStatus 静默返回，保留上一轮状态。
setInterval(pollExtStatus, 10000);
pollExtStatus();

async function saveSwitches(mode){
  const k = mode || obModeCur;
  const observeOn = k !== 'dormant';
  const maskOn = k === 'full';
  const m = OBSERVE_MODES.find(x => x.k === k) || OBSERVE_MODES[0];
  try{
    SETTINGS = await getJson('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // 手动切换视为用户选择：清除缺口休眠标记，缺口修复后不再自动切换模式。
      body: JSON.stringify({ observeOn, maskOn, sleepCause: '', sleepResumeMode: '' }),
    });
    setResumeMode('');
    await refreshGlobalState();
    amToast('已切换为「' + m.cn + '」，扩展将在 30 秒内同步');
    if(typeof guideTick === 'function') guideTick();
  }catch(e){ amToast('保存失败：' + e.message, 'err'); }
}

// ── 模块 1：客户端进程规则 ───────────────────────────────────────────
function procCardHtml(){
  return '<div class="rl-duo">'
    + rlListCol('allow', '放行白名单', '（直接放行）', 'ok')
    + rlListCol('block', '拦截黑名单', '（直接拦截）', 'bad')
    + '</div>'
    + '<div class="rl-foot">'
    +   '<p class="rl-tip">提示：所有输入的进程名均不区分大小写，且支持省略 <code>.exe</code> 后缀。</p>'
    + '</div>'
    // 保存 / 取消移至页面底部统一栏；此处保留按钮元素供原有逻辑调用。
    + '<div class="rs-btns" style="display:none"><button class="primary" id="saveLists">保存</button>'
    +   '<button class="ghost" id="cancelLists">取消</button>'
    +   '<span class="hint" id="listMsg"></span></div>';
}

// ── 模块 2A：浏览器插件接管（独占二选一）──
// 浏览器插件托管为多选：勾选当前使用的浏览器。
// 数据仍为 settings 的 browserApps（一行一个进程名），多选只是同一份数据的另一种呈现。
// 至少保留一个：全部取消时没有浏览器由插件接管，网页判定将失效。
function browserCardHtml(){
  const card = (key, img, cls, title, exe) =>
      '<button type="button" class="rl-brcard" data-brsel="' + key + '">'
    + '<span class="rl-brlogo ' + cls + '"><img src="' + img + '" alt=""></span>'
    + '<span class="rl-brmain"><b>' + title + '</b><small>进程名: ' + exe + '</small></span>'
    + '<span class="rl-brbadge"></span></button>';
  return '<div class="rl-browserbox">'
    + '<div class="rl-brhd">'
    +   '<div><h3>浏览器插件托管设置<span class="rl-brtag">多选托管模式</span></h3>'
    +   '<p>勾选正在使用的浏览器；选中后，Foxus 扩展将负责该浏览器的内容审计与拦截；未选中的浏览器不启用扩展接管</p></div>'
    +   '<div class="rl-brcount">已托管 <b id="brCount">0</b> / 2</div>'
    + '</div>'
    + '<div class="rl-brgrid">'
    +   card('msedge', '/img/edge.png', 'edge', 'Microsoft Edge', 'msedge.exe')
    +   card('chrome', '/img/chrome.png', 'chrome', 'Google Chrome', 'chrome.exe')
    + '</div></div>';
}

// ── 模块 2B：域名黑白名单 ────────────────────────────────
function webCardHtml(b){
  applyWebSettings(b || {});
  return '<div class="wl-duo">'
    + '<div class="wl-panel">'
    +   '<div class="wl-hd"><span class="wl-dot ok"></span><b class="wl-title">域名白名单</b>'
    +     '<span class="wl-sub">（直接放行）</span><span class="wl-count" id="wlCountWhite"></span></div>'
    +   '<input class="wl-input" id="in_webwhite" spellcheck="false" autocomplete="off"'
    +     ' placeholder="输入域名（如 github.com），按 Enter 添加">'
    +   '<div class="wl-box wl-empty" id="wlWhite"></div>'
    + '</div>'
    + '<div class="wl-panel">'
    +   '<div class="wl-hd"><span class="wl-dot bad"></span><b class="wl-title">域名黑名单</b>'
    +     '<span class="wl-sub">（直接拦截）</span><span class="wl-count" id="wlCountBlack"></span></div>'
    +   '<input class="wl-input" id="in_webblack" spellcheck="false" autocomplete="off"'
    +     ' placeholder="输入域名（如 bilibili.com），按 Enter 添加">'
    +   '<div class="wl-box wl-empty" id="wlBlack"></div>'
    + '</div>'
    + '</div>';
}

/**
 * 侧栏「日志与记录」与子页签「缓存管理」的带数字橙点。
 * 统计「待确认的工具站」（缓存管理 › 站点属性）与
 * 「待确认的程序类别」（缓存管理 › 应用级缓存）。
 * 一份数量、一份悬停提示；提示按来源写明路径。
 */
let PENDING_SITES = 0;

function pendingSiteCount(bs){
  const props = (bs && bs.toolSiteProposals) || {};
  const now = Date.now();
  return Object.values(props).filter(v => v && v.ok && Number(v.declined || 0) < 2
    && !(v.declinedAt && now - v.declinedAt < 86400000)).length;
}

function pendingDotTip(){
  const parts = [];
  if(CACHE_PENDING_N > 0)
    parts.push('「缓存管理 › 应用级缓存」有 ' + CACHE_PENDING_N + ' 个程序的类别待确认');
  if(PENDING_SITES > 0)
    parts.push('「缓存管理 › 站点属性」有 ' + PENDING_SITES + ' 个待确认的工具站');
  return parts.join('\n');
}

function renderNavBadge(){
  const tip = pendingDotTip();
  const count = CACHE_PENDING_N + PENDING_SITES;
  paintNavDot(document.querySelector('#v2nav [data-v2="journal"]'), tip, count);
  paintNavDot(document.querySelector('#jrnTabs [data-jt="cache"]'), tip, count);
  // 显式清除旧位置，避免切换或刷新后残留。
  paintNavDot(document.querySelector('#v2nav [data-v2="config"]'), '', 0);
  paintNavDot(document.querySelector('#cfgTabs [data-ct="lists"]'), '', 0);
  paintPricingBadges();
}

/** 绘制或清除导航按钮的橙点；count 为 0 时强制清除。 */
function paintNavDot(btn, tip, count){
  if(!btn) return;
  count = Number(count) || 0;
  let dot = btn.querySelector('.navdot');
  if(count > 0){
    if(!dot){ dot = document.createElement('span'); dot.className = 'navdot'; btn.appendChild(dot); }
    dot.textContent = String(count);
    btn.title = tip;
  }else{
    if(dot) dot.remove();
    btn.removeAttribute('title');
  }
}

/** 已达或超过上限的限额项（与 vuLimStatus 同一口径，上限按 1 起算）。 */
let LIMIT_ALERT = false;   // 任一限额接近或达到上限：侧栏红点 + 进入用量页时落在「限额配置」
let LAST_LIMITS = null;    // 最近一次 /api/limits 结果（侧栏红点与用量页横幅共用）
// Electron 中的弹窗由外壳置顶窗口负责（见 app/main.mjs），
// 页面内实现仅在纯浏览器中兜底，避免重复弹出。
const RUNS_IN_ELECTRON = /Electron\//.test(navigator.userAgent);

function exhaustedLimits(lim){
  if(!lim || !Array.isArray(lim.items) || !lim.usageToday) return [];
  return lim.items.filter(it => {
    const key = VU_USAGE_OF[it.id];
    if(!key) return false;
    const used = Number(lim.usageToday[key]) || 0;
    return used >= Math.max(1, Number(it.now) || 0);
  });
}

/** 接近上限（≥80%）的限额项，用于侧栏红点与「今日额度提醒」弹窗。 */
function alertLimits(lim){
  if(!lim || !Array.isArray(lim.items) || !lim.usageToday) return [];
  return lim.items.filter(it => {
    const key = VU_USAGE_OF[it.id];
    if(!key) return false;
    const used = Number(lim.usageToday[key]) || 0;
    const cap = Math.max(1, Number(it.now) || 0);
    return used / cap >= 0.8;
  });
}

/** 「用量与限额」侧栏红点：任一限额接近或达到上限时显示。
 *  限额数据获取失败时保持原状，不清红点也不修改 LIMIT_ALERT，
 *  避免一次请求失败导致红点闪烁。 */
function paintLimitDot(lim){
  if(!lim || !Array.isArray(lim.items) || !lim.usageToday) return;
  clearLimitWarn(lim);       // 低于 80% 的项撤销当日去重，再次达到时可再次提醒
  const btn = document.querySelector('#v2nav [data-v2="usage"]');
  if(!btn) return;
  const bad = alertLimits(lim);
  const done = exhaustedLimits(lim);
  LIMIT_ALERT = bad.length > 0;
  let dot = btn.querySelector('.navred');
  if(bad.length){
    if(!dot){ dot = document.createElement('span'); dot.className = 'navred'; btn.appendChild(dot); }
    const names = bad.map(it => String((VU_LIM_COPY[it.id] || {}).name || it.name || it.id)
      .replace(/限额$/, ''));
    btn.title = (done.length
      ? '有 ' + done.length + ' 项限额已达上限'
      : '有 ' + bad.length + ' 项限额接近上限')
      + '：' + names.join('、') + '。点击查看';
  } else {
    if(dot) dot.remove();
    btn.removeAttribute('title');
  }
}

/**
 * 限额配置视图顶部横幅文案（初始渲染与就地更新共用）。
 */
function limitBannerText(){
  const bad = alertLimits(LAST_LIMITS);
  const done = exhaustedLimits(LAST_LIMITS);
  const names = bad.map(it => String((VU_LIM_COPY[it.id] || {}).name || it.name || it.id)
    .replace(/限额$/, ''));
  return '有 ' + (bad.length || 1) + ' 项限额' + (done.length ? '已达上限' : '接近上限')
    + (names.length ? '（' + names.join('、') + '）' : '') + '。';
}

/**
 * 仅更新「AI 调用限额配置」标签红点与限额视图顶部横幅，不重建页面，
 * 保留输入焦点与未保存草稿。
 */
function paintLimitBadges(){
  const tab = document.querySelector('[data-vu-view="limits"]');
  if(tab){
    let dot = tab.querySelector('.navred');
    if(LIMIT_ALERT){
      if(!dot){ dot = document.createElement('span'); dot.className = 'navred'; tab.appendChild(dot); }
    }else if(dot) dot.remove();
  }
  const bar = document.querySelector('.vul2-alert');
  const anchor = document.querySelector('.vu2 .vul2-bar');
  if(!(LIMIT_ALERT && VU_LIMIT_MODE && anchor)){
    if(bar) bar.remove();
    return;
  }
  if(!bar){
    const el = document.createElement('div');
    el.className = 'vul2-alert';
    el.innerHTML = '<i></i><span></span>';
    anchor.after(el);
  }
  const span = document.querySelector('.vul2-alert span');
  if(span) span.textContent = limitBannerText();
}

async function syncPendingBadge(){
  try{
    // 先获取限额（数据量小）：红点需尽早显示；browser-settings 较大，不阻塞红点。
    const lim = await getJson('/api/limits').catch(() => null);
    const wasAlert = LIMIT_ALERT;
    LAST_LIMITS = lim;
    paintLimitDot(lim);
    // 状态变化且用户停留在用量页：仅就地更新红点与横幅
    if(wasAlert !== LIMIT_ALERT && state.v2page === 'usage') paintLimitBadges();
    warnLimitThresholds();     // ≥80% 时弹出「今日额度提醒」（每天每项每档一次）
    // 工具站候选数量基于 browser-settings 计算（与 toolSitePending 同一套规则）；
    // 程序类别数量使用独立小接口，避免重复解析设置文件。
    const [bs, pc] = await Promise.all([
      getJson('/api/browser-settings'),
      getJson('/api/pending-counts').catch(() => null),
    ]);
    PENDING_SITES = pendingSiteCount(bs);
    if(pc && pc.coarseCache != null) CACHE_PENDING_N = Number(pc.coarseCache) || 0;
    renderNavBadge();
  }catch(e){ /* 服务不可用时保持原状 */ }
}

/**
 * 待确认的工具站候选。
 * 规则：AI 复核通过且未被拒绝两次，距上次「暂不加入」已满 24 小时。
 */
function toolSitePending(){
  const props = (BR_SETTINGS && BR_SETTINGS.toolSiteProposals) || {};
  const now = Date.now();
  return Object.entries(props)
    .filter(([, v]) => v && v.ok && Number(v.declined || 0) < 2
      && !(v.declinedAt && now - v.declinedAt < 86400000))
    .map(([host, v]) => ({ host, ...v }))
    .sort((a, b) => (Number(b.calls) || 0) - (Number(a.calls) || 0));
}

function toolSiteNoticeHtml(){
  const pend = toolSitePending();
  if(!pend.length) return '';
  // 不设置 id：该提示有两个宿主（规则配置与缓存管理 › 站点属性），
  // 同一 id 会重复。点击通过 document 委托处理（data-tsopen）。
  return '<div class="ts-notice" data-tsopen="' + esc(pend[0].host) + '">'
    + '<span class="dot"></span>'
    + '发现 ' + pend.length + ' 个待确认的工具站：' + esc(pend.map(x => x.host).join('、'))
    + '<span class="go">查看</span></div>';
}

/** 建议范围的展示文本：整站或「域名 + 路径前缀」。 */
function toolSiteScopeText(p){
  const paths = (p && Array.isArray(p.paths)) ? p.paths.filter(Boolean) : [];
  if(!paths.length) return p.host + '（整站）';
  return p.host + '（' + paths.join(' ') + '）';
}

function openToolSiteDialog(host){
  const p = toolSitePending().find(x => x.host === host);
  if(!p) return;
  const old = $('tsModal');
  if(old) old.remove();
  const calls = Number(p.calls) || 0;
  const blocks = Number(p.blocks) || 0;
  // 合并候选：该站点已在名单中，新计算出的范围更宽。
  const merge = !!p.merge;
  const oldScope = merge ? toolSiteScopeText({ host: p.host, paths: p.oldPaths }) : '';
  const newScope = toolSiteScopeText(p);
  const box = document.createElement('div');
  box.className = 'ts-mask';
  box.id = 'tsModal';
  box.innerHTML =
      '<div class="ts-card">'
    +   '<div class="ts-head">'
    +     '<svg class="ts-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">'
    +       '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/>'
    +       '<path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5A2.5 2.5 0 0 1 4 20.5z"/></svg>'
    +     '<div class="ts-ttl"><b>' + (merge ? '免判范围可以扩大' : '发现高频工具类网站') + '</b>'
    +       '<span class="ts-host">' + esc(p.host) + '</span></div>'
    +     '<span class="ts-badge">' + (merge ? '待合并' : '待确认') + '</span>'
    +   '</div>'
    +   (merge
        ? '<p class="ts-p"><b>' + esc(p.host) + '</b> 已在工具站名单里，目前只免判 <b>'
          + esc(oldScope) + '</b>。近 7 天它在其他路径又判了 ' + calls + ' 次'
          + (!blocks ? '，没有一次被拦截' : '，其中拦截 ' + blocks + ' 次')
          + '。AI 建议把免判范围扩大到 <b>' + esc(newScope) + '</b>。</p>'
        : '<p class="ts-p">系统发现你频繁使用 <b>' + esc(p.host) + '</b>'
          + (calls ? '（近 7 天判定 ' + calls + ' 次，其中拦截 ' + blocks + ' 次）' : '')
          + '。AI 建议将该网站识别为工具站。</p>'
          + '<p class="ts-p">建议免判范围：<b>' + esc(newScope) + '</b>。</p>')
    +   (merge ? '<p class="ts-p">合并后旧前缀由新范围取代，该范围永久免判，不再调用 AI。</p>' : '')
    +   '<p class="ts-p dim">' + (merge
        ? '合并后的免判范围大于现有范围。请确认该站点的其他页面同样属于工作用途。'
        : '确认加入后，该范围将永久免判，不再调用 AI。') + '</p>'
    // 第二次提示时说明收益
    +   (merge && Number(p.declined) >= 1
        ? '<p class="ts-p dim">这是第二次建议合并免判规则。合并后可以减少规则匹配和 AI 判定，'
          + '降低额外开销。</p>' : '')
    +   '<div class="ts-btns">'
    +     '<button class="ts-ok" id="tsOk">' + (merge ? '合并范围' : '确认加入') + '</button>'
    +     '<button class="ts-no" id="tsNo">' + (merge ? '暂不合并' : '暂不加入') + '</button>'
    +   '</div>'
    + '</div>';
  document.body.appendChild(box);

  const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
  // Esc 或点击遮罩仅关闭，不算拒绝；拒绝需显式点击「暂不加入」。
  const onKey = e => { if(e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  box.addEventListener('click', e => { if(e.target === box) close(); });
  $('tsOk').onclick = () => { close(); decideToolSite(host, true); };
  $('tsNo').onclick = () => { close(); decideToolSite(host, false); };
}

/** 提交确认 / 拒绝，并重新绘制该卡片。 */
async function decideToolSite(host, accept){
  const p0 = ((BR_SETTINGS && BR_SETTINGS.toolSiteProposals) || {})[host] || {};
  const merge = !!p0.merge;
  try{
    const r = await getJson('/api/tool-site-decide', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host, accept: !!accept }),
    });
    if(r && r.ok === false){ amToast(r.error || '提交失败', 'err'); return; }
    BR_SETTINGS = await getJson('/api/browser-settings');
    PENDING_SITES = pendingSiteCount(BR_SETTINGS);
    renderNavBadge();
    // 缓存管理页整页重绘：提示条位于页面顶部（不在 #browserCache 内），
    // 仅刷新表格时提示条不会消失。
    if($('ckTop')) await renderJournalPage();
    else if($('browserCache')) await loadBrowserCache();
    amToast(accept
      ? ((merge ? '已合并免判范围：' : '已加入工具站名单：') + host)
      : (merge ? '已暂不合并，24 小时内不再提示' : '已暂不加入，24 小时内不再提示'));
  }catch(e){ amToast('提交失败：' + e.message, 'err'); }
}

/** 合法域名：字母数字与连字符，点分，允许端口；IP 地址同样适用。 */
const VALID_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?$/;

/** 输入归一为域名：去除协议、www、路径与查询参数。 */
function normSiteHost(raw){
  return String(raw || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
}

function wireWebLists(root){
  // 网页名单为即时提交，无 webGate / saveWeb。
  applyWebSettings(BR_SETTINGS || {});
  renderWebLists();
  for(const [id, list] of [['wlWhite', 'white'], ['wlBlack', 'black']]){
    const el = $(id);
    if(!el) continue;
    el.addEventListener('click', e => {
      const btn = e.target.closest('[data-wl-act]');
      if(!btn) return;
      const host = btn.dataset.wlHost;
      const act = btn.dataset.wlAct;
      if(!host) return;
      if(act === 'remove'){
        if(list === 'white') confirmWhiteRemove(host);
        else confirmBlackRemove(host);
      }else if(act === 'cancel'){
        // 撤销「加入中」：直接删除待生效条目，不再弹删除确认。
        void webPost({ op: 'remove', list: 'white', host }).then(r => {
          if(r && r.settings){ applyWebSettings(r.settings); renderWebLists(); }
          wlToast('已撤销加入：' + host);
        }).catch(err => wlToast('取消失败：' + err.message, 'err'));
      }else if(act === 'restore'){
        void webPost({ op: 'restore', list: 'black', host }).then(r => {
          if(r && r.settings){ applyWebSettings(r.settings); renderWebLists(); }
          wlToast('已撤销删除，' + host + ' 保持拦截');
        }).catch(err => wlToast('恢复失败：' + err.message, 'err'));
      }
    });
  }
  for(const [id, fn] of [['in_webwhite', addWhite], ['in_webblack', addBlack]]){
    const el = $(id);
    if(!el) continue;
    el.addEventListener('keydown', e => {
      if(e.key !== 'Enter') return;
      e.preventDefault();
      const v = normSiteHost(el.value);
      if(!v) return;
      el.value = '';
      void fn(v);
    });
  }
}
// ── ③ 缓存管理 ────────────────────────────────────────────
//  文案来自设计稿；有效期与免判门槛由系统固定，没有编辑入口。
async function rulesCache(box){
  SETTINGS = await getJson('/api/settings');
  // 工具站候选提示条位于页面顶部：确认入口在缓存管理，
  // 仅放在「站点属性」子页中用户不可见。
  try{ BR_SETTINGS = await getJson('/api/browser-settings'); }catch(e){ /* 保留已有数据 */ }
  const view = state.cacheView || 'desk';
  // 已有成品时保留：切页回来先显示上次的表格，数据返回后原地替换。
  const ready = view === 'desk'
    ? !!box.querySelector('#winCache') && !box.querySelector('#winCache .skb')
    : !!box.querySelector('#browserCache') && !box.querySelector('#browserCache .skb');
  if(!ready){
    box.innerHTML =
        '<div class="rs-maincard vp">'
      +   toolSiteNoticeHtml()
      +   (view === 'desk'
            ? '<div id="winCache">' + skCacheHtml() + '</div>'
            : '<div id="browserCache">' + skBrowserCacheHtml() + '</div>')
      + '</div>';
    wireCachePage(box);
  }else{
    // 保留上次的表格，仅更新顶部提示条。
    const notice = toolSiteNoticeHtml();
    const card = box.querySelector('.rs-maincard');
    const old = card && card.querySelector('.ts-notice');
    if(notice && old) old.outerHTML = notice;
    else if(notice && card) card.insertAdjacentHTML('afterbegin', notice);
    else if(!notice && old) old.remove();
  }
  if(view === 'desk') await loadWindowCache();
  else await loadBrowserCache();
}

// ═══════════════════════════════════════════════════════════════════════
//  浏览器缓存
//  数据不另存一份：browser-settings.json 中已有这两张表的副本
//  （pageVerdictCache / siteKinds，由扩展对账时上传）。此处只读写该文件。
//  删除条目会使文件 rev 递增，扩展下次对账时同步删除。
//  已打开的标签页需刷新才能清除内存中的旧条目（content.js 缓存在内存）。
// ═══════════════════════════════════════════════════════════════════════
let BCACHE = null;                     // { pv, sk, fs, tool, ttlDays }
// 页面结论一行 = 同一页的双键（id: / url:）合并；勾选以行为单位，删除时一并删除该行全部键。
// 渲染时重新填充：id 使用第一个键，值为该行全部键。
let BC_VERDICT_GROUPS = new Map();

async function loadBrowserCache(){
  const box = $('browserCache');
  if(!box) return;
  try{
    const b = await getJson('/api/browser-settings');
    // 工具站候选与名单同样包含在此响应中，缓存管理页据此显示待确认提示条。
    BR_SETTINGS = b;
    BCACHE = {
      pv: (b && b.pageVerdictCache) || {},
      sk: (b && b.siteKinds) || {},
      tool: (b && b.toolSites) || {},
      proposals: (b && b.toolSiteProposals) || {},
      ttlDays: Math.max(1, Number(b && b.verdictTtlDays) || 1),
    };
  }catch{
    if(!BCACHE) BCACHE = { pv: {}, sk: {}, tool: {}, proposals: {}, ttlDays: 1 };
  }
  // 待确认横幅四页统一：直接进入浏览器缓存时粗缓存可能尚未加载，补拉一次。
  if(!(COARSE_LIST && COARSE_LIST.length)){
    try{
      const jc = await getJson('/api/window-coarse');
      COARSE_LIST = jc.items || [];
      COARSE_STAT_DAYS = Number(jc.days) || COARSE_STAT_DAYS;
    }catch{ /* 拉取失败时不显示横幅 */ }
  }
  if(!state.bSel) state.bSel = new Set();
  box.innerHTML = browserCacheHtml();
}

/** 缓存计数与合并的唯一实现：与扩展共用 cache-view.js。 */
function cacheView(){
  return window.FocusCacheView;
}

function browserCacheHtml(){
  const t = state.bcacheTab || 'site';
  const q = ck2Q();
  // 页签数字与表体使用同一口径：
  //   页面结论 = 未过期且双键合并后的页面数；
  //   站点属性 = siteKinds 的域名数（工具站不在该表内）。
  const CV = cacheView();
  const ttlMs = Math.max(1, Number(BCACHE.ttlDays) || 1) * 86400000;
  const pvN = CV ? CV.verdictRows(BCACHE.pv, ttlMs, Date.now()).rows.length
                 : Object.keys(BCACHE.pv).length;
  const skN = CV ? CV.siteRows(BCACHE.sk, {}).kinds.length
                 : Object.keys(BCACHE.sk).length;
  const sel = [...(state.bSel || [])].filter(id => id.startsWith(t === 'verdict' ? 'v|' : 's|')).length;
  const bulk = '<button class="ck2-btn danger" data-bcdel="' + t + '"' + (sel ? '' : ' disabled') + '>'
    + '批量删除' + (sel ? ' (' + sel + ')' : '') + '</button>';
  const tabs = '<button class="ck2-tab' + (t === 'site' ? ' on' : '') + '" data-bctab="site">'
      + '站点属性 · ' + skN + '</button>'
    + '<button class="ck2-tab' + (t === 'verdict' ? ' on' : '') + '" data-bctab="verdict">'
      + '页面结论 · ' + pvN + '</button>';
  const ph = t === 'verdict' ? '搜索页面标题、URL 或缓存键...' : '搜索域名、属性或分类依据...';
  const siteDays = Number(BR_SETTINGS && BR_SETTINGS.siteTtlDays) || 90;
  const pageHours = Math.max(1, Number(BCACHE.ttlDays) || 1) * 24;
  const ttl = t === 'verdict' ? '保留 ' + pageHours + ' 小时' : '保留 ' + siteDays + ' 天';
  return ck2ShellHtml('browser', tabs, cachePendingAlertHtml(), bulk, ttl, ph,
    t === 'verdict' ? bcVerdictHtml(q) : bcSiteHtml(q));
}

let BC_VERDICT_VISIBLE = [];   // 当前屏幕的页面结论（用于全选）
let BC_SITE_VISIBLE = [];      // 当前屏幕的站点属性（用于全选）
let BC_SITE_MAP = new Map();   // 当前屏幕的 host → 条目（申诉面板使用原条目）

function bcVerdictHtml(q){
  // 口径与扩展面板一致：同一页面按 id: / url: 双键各存一份索引，
  // 表格按合并后的一行显示，页签与表体均统计页面数。
  const CV = cacheView();
  const ttlMs = Math.max(1, Number(BCACHE.ttlDays) || 1) * 86400000;
  const vv = CV ? CV.verdictRows(BCACHE.pv, ttlMs, Date.now())
                : { rows: Object.entries(BCACHE.pv).map(([k, e]) => ({ keys: [k], e: e || {} })),
                    indexes: Object.keys(BCACHE.pv).length, total: Object.keys(BCACHE.pv).length };
  const hit = e => !q || [e.url, e.title, e.ident,
    e.verdict === 'block' ? '拦截' : '放行'].some(x => String(x == null ? '' : x).toLowerCase().includes(q));
  // 键分组基于全部行构建，而非当前搜索结果：
  // 否则先选中再搜索隐藏其他行时，删除会遗留双键中的另一键。
  BC_VERDICT_GROUPS = new Map();
  for(const r of vv.rows) BC_VERDICT_GROUPS.set('v|' + r.keys[0], r.keys);
  const rows = vv.rows.filter(({ e }) => hit(e));
  BC_VERDICT_VISIBLE = rows.map(r => 'v|' + r.keys[0]);
  ck2SetMatch(rows.length, vv.rows.length);
  if(!rows.length){
    return '<div class="ck2-empty">' + (q ? '未找到匹配「' + esc(String(state.cacheQ || '').trim()) + '」的缓存条目' : '暂无缓存记录') + '</div>';
  }
  let h = '<table><colgroup><col style="width:34px"><col><col style="width:150px">'
    + '<col style="width:96px"><col style="width:104px"><col style="width:104px">'
    + '<col style="width:72px"><col style="width:76px"></colgroup>'
    + '<thead><tr><th><input type="checkbox" id="bcAll"></th><th>页面标题与 URL</th>'
    + '<th>缓存键</th><th>命中</th><th>创建时间</th><th>过期时间</th><th>裁定</th>'
    + '<th class="col-actions">操作</th></tr></thead><tbody>';
  for(const { keys, e, hits } of rows){
    const id = 'v|' + keys[0];
    const url = e.url || '';
    const n = Number(hits ?? e.hits) || 0;
    h += '<tr>'
      + '<td><input type="checkbox" class="bcpick" data-bid="' + esc(id) + '"'
      +   (state.bSel && state.bSel.has(id) ? ' checked' : '') + '></td>'
      + '<td><div class="title-main truncate" title="' + esc(e.title || '') + '">'
      +   ck2Hl(e.title || '—') + '</div>'
      +   (url ? '<div class="title-sub mono truncate" title="' + esc(url) + '">'
            + ck2Hl(url) + '</div>' : '') + '</td>'
      + '<td class="mono truncate">' + ck2Hl(e.ident || '—') + '</td>'
      + '<td>' + n + ' 次' + (keys.length > 1 ? ' · ' + keys.length + ' 键' : '') + '</td>'
      + '<td class="mono">' + ck2Fmt(e.at) + '</td>'
      + '<td class="mono">' + ck2Fmt((e.at || 0) + ttlMs) + '</td>'
      + '<td>' + (e.verdict === 'block'
            ? '<span class="ck2-tag badc">' + ck2Hl('拦截') + '</span>'
            : '<span class="ck2-tag okc">' + ck2Hl('放行') + '</span>') + '</td>'
      + '<td class="col-actions"><div class="action-group">'
      +   '<button class="ck2-btn danger" data-bcsingle="' + esc(id) + '">删除</button>'
      + '</div></td></tr>';
  }
  return h + '</tbody></table>';
}

// 站点类别中文名（与 observers/browser/site-kind.js 的 KINDS 一致）。
// 不能使用 FocusSiteKind：该脚本仅在扩展中加载。
const SITE_KIND_NAME = { work: '办公 / 学习', life: '生活 / 政务 / 金融', trade: '交易',
                         mixed: '混合', entertain: '娱乐 / 消遣', unknown: '未判定' };
const SITE_KIND_TAG = { work: 'okc', life: 'okc', trade: 'okc',
                        mixed: 'midc', entertain: 'badc', unknown: 'midc' };

function bcSiteHtml(q){
  // 合并规则与扩展共用 `cache-view.js`：以 siteKinds 为准。
  const CV = cacheView();
  const merged = CV ? CV.siteRows(BCACHE.sk, {}) : { kinds: [] };
  const all = merged.kinds;
  const siteTtlMs = (Number(BR_SETTINGS && BR_SETTINGS.siteTtlDays) || 90) * 86400000;
  const scopeText = e => e.scope === 'entry' ? '仅默认入口'
    : e.scope === 'path' ? '指定路径' : '全站生效';
  const rows = all
    .filter(e => ck2Hit(q, e.host, SITE_KIND_NAME[e.kind], e.reason, scopeText(e), (e.paths || []).join(' ')))
    .sort((a, b) => String(a.host || '').localeCompare(String(b.host || ''), 'en', { numeric: true }));
  BC_SITE_VISIBLE = rows.map(e => 's|' + e.host);
  BC_SITE_MAP = new Map(rows.map(e => [e.host, e]));
  ck2SetMatch(rows.length, all.length);
  if(!rows.length){
    return '<div class="ck2-empty">' + (q ? '未找到匹配「' + esc(String(state.cacheQ || '').trim()) + '」的缓存条目' : '暂无缓存记录') + '</div>';
  }
  let h = '<table><colgroup><col style="width:34px"><col style="width:180px">'
    + '<col style="width:136px"><col style="width:96px"><col style="width:104px">'
    + '<col><col style="width:112px"></colgroup>'
    + '<thead><tr><th><input type="checkbox" id="bcAll"></th><th>站点域名</th>'
    + '<th>站点属性</th><th>生效范围</th><th>过期时间</th><th>分类依据</th>'
    + '<th class="col-actions">操作</th></tr></thead><tbody>';
  for(const e of rows){
    const id = 's|' + e.host;
    h += '<tr>'
      + '<td><input type="checkbox" class="bcpick" data-bid="' + esc(id) + '"'
      +   (state.bSel && state.bSel.has(id) ? ' checked' : '') + '></td>'
      + '<td class="mono title-main truncate" title="' + esc(e.host) + '">' + ck2Hl(e.host) + '</td>'
      + '<td><span class="ck2-tag ' + (SITE_KIND_TAG[e.kind] || 'midc') + '">'
      +   ck2Hl(SITE_KIND_NAME[e.kind] || '未判定') + '</span></td>'
      + '<td>' + ck2Hl(scopeText(e)) + '</td>'
      + '<td class="mono">' + ck2Fmt((e.at || 0) + siteTtlMs) + '</td>'
      + '<td class="title-sub truncate" title="' + esc(e.reason || '') + '">'
      +   ck2Hl(e.reason || '—') + '</td>'
      + '<td class="col-actions"><div class="action-group">'
      +   '<button class="ck2-btn ckSiteFix" data-host="' + esc(e.host) + '">申诉</button>'
      +   '<button class="ck2-btn danger" data-bcsingle="' + esc(id) + '">删除</button>'
      + '</div></td></tr>';
  }
  return h + '</tbody></table>';
}

/**
 * 删除浏览器缓存中的选中项（写入服务端副本，扩展下次对账时同步删除）。
 */
async function bcDeleteSelected(which){
  const ids = [...state.bSel].filter(id => id.startsWith(which === 'verdict' ? 'v|' : 's|'));
  if(!ids.length) return;
  if(!await askCacheDeleteBatch(ids.length)) return;
  // pageVerdictCache（扩展中的结论仓库）与 pageVerdicts（申诉通过的七天放行名单）
  // 是两份不同数据。
  // 同一页按双键各存一份索引：删除时两个键一并删除，否则另一键仍会命中缓存。
  // 站点性质仅删除 siteKinds：删除后判定侧重新调用 AI。
  const patch = {};
  if(which === 'verdict'){
    const next = { ...BCACHE.pv };
    for(const id of ids) for(const k of (BC_VERDICT_GROUPS.get(id) || [id.slice(2)])) delete next[k];
    patch.pageVerdictCache = next;
  }else{
    // 增量删除（服务端在当前文件上合并）：整表提交会覆盖期间新判定的站点。
    patch.siteKindsDelete = ids.map(id => id.slice(2));
  }
  try{
    await getJson('/api/browser-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    ids.forEach(id => state.bSel.delete(id));
  }catch(e){ amToast('删除失败：' + e.message, 'err'); }
  await loadBrowserCache();
}

/** 单条删除：页面结论（双键一并删除）或站点属性。 */
async function bcDeleteSingle(id){
  if(!id) return;
  const isVerdict = id.startsWith('v|');
  const name = isVerdict
    ? (() => {
        const k = id.slice(2);
        const e = (BCACHE.pv || {})[k] || {};
        return e.title || e.url || k;
      })()
    : id.slice(2);
  if(!await askCacheDelete(name)) return;
  const patch = {};
  if(isVerdict){
    const next = { ...BCACHE.pv };
    for(const k of (BC_VERDICT_GROUPS.get(id) || [id.slice(2)])) delete next[k];
    patch.pageVerdictCache = next;
  }else{
    patch.siteKindsDelete = [id.slice(2)];
  }
  try{
    await getJson('/api/browser-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if(state.bSel) state.bSel.delete(id);
  }catch(e){ amToast('删除失败：' + e.message, 'err'); }
  await loadBrowserCache();
}

// 缓存管理的搜索框：输入即筛选（命中高亮）；重绘后恢复焦点与光标位置。
// 中文输入法组字期间不重绘。
let ckSearchComposing = false;
function ckApplySearch(el){
  const pos = el && typeof el.selectionStart === 'number' ? el.selectionStart : null;
  state.cacheQ = el ? el.value : String(state.cacheQ || '');
  if((state.cacheView || 'desk') === 'desk'){
    renderCachePage();
  }else{
    const bb = $('browserCache');
    if(bb) bb.innerHTML = browserCacheHtml();
  }
  const inp = $('ckSearch');
  if(inp){
    inp.focus();
    if(pos != null){
      try{ inp.setSelectionRange(pos, pos); }catch{ /* 非文本域时忽略 */ }
    }
  }
}
document.addEventListener('compositionstart', e => {
  if(e.target && e.target.id === 'ckSearch') ckSearchComposing = true;
});
document.addEventListener('compositionend', e => {
  if(e.target && e.target.id === 'ckSearch'){ ckSearchComposing = false; ckApplySearch(e.target); }
});
document.addEventListener('input', e => {
  if(!e.target || e.target.id !== 'ckSearch') return;
  if(ckSearchComposing) return;
  ckApplySearch(e.target);
});

// ── ④ 运行日志：判定流水（复用 Desktop 表格）──────────────
async function rulesLogs(box){
  // 已有成品时保留：切页回来不显示骨架，数据返回后原地替换。
  const ready = !!box.querySelector('#winPanel') && !box.querySelector('#winPanel .skb');
  if(!ready){
    box.innerHTML = '<div class="rs-maincard vp"><div id="winPanel">' + skFlowHtml() + '</div></div>';
    // 骨架中同样有 .ck2-scroll，若保留旧 FLOW_SIG，
    // loadWindowPanel 会认为表格已存在且数据未变，跳过重绘。
    FLOW_SIG = '';
  }
  wireCachePage(box);          // 表格勾选、申诉与永久有效均使用该委托
  await loadWindowPanel();
}

// ── ⑤ 内容抽样：复用 Desktop 抽样表（数据源 /api/samples）────
//  抽样为本机读屏的完整流水；此处放置 #smpPanel，由 loadWindowPanel 绘制。
async function rulesSamples(box){
  // 同 rulesLogs：已有成品时保留。
  const ready = !!box.querySelector('#smpPanel') && !box.querySelector('#smpPanel .skb');
  if(!ready){
    box.innerHTML = '<div class="rs-maincard vp"><div id="smpPanel">' + skSamplesHtml() + '</div></div>';
    SMP_SIG = '';   // 同 rulesLogs：骨架带 .ck2-scroll，旧指纹会使重绘被跳过
  }
  await loadWindowPanel();
}

// ── ⑥ 申诉记录：appeals/ 流水（采纳 / 驳回 / 未受理均记录）──
const APPEAL_RESULT_NAME = { accept: '采纳', reject: '驳回', blocked: '未受理',
                             error: '调用失败', parse: '模型未给出答案' };
// 申诉记录与判定详情的「申诉裁决」使用同一套列与类别写法。
const APPEAL_CAT_NAME = { work: '办公学习', neutral: '中性软件', entertainment: '娱乐',
                          system: '系统', keep: '保持当前类别',
                          life: '生活 / 政务 / 金融', trade: '交易', mixed: '混合',
                          entertain: '娱乐 / 消遣',
                          // 网页申诉：原判分心，申诉为非分心。
                          distract: '分心内容', ok: '非分心内容' };

function appealCatName(v){ return v ? (APPEAL_CAT_NAME[v] || v) : ''; }
function appealReasonOf(it){
  return (it.result === 'accept' || it.result === 'reject')
    ? (it.why || '') : (it.err || it.why || '');
}

async function rulesAppeals(box){
  // 默认打开今天（无记录时同样停在今天）。
  // 用户选择日期后 RS_APPEAL_DAY 非空并固定在该日期；
  // 空值表示跟随今天，跨零点后自动切换。
  const day = effDay(RS_APPEAL_DAY);
  const j = await getJson('/api/appeals?day=' + day);
  if(RS_APPEAL_DAY) RS_APPEAL_DAY = j.day || RS_APPEAL_DAY;
  const days = j.days || [];
  const opts = days.length ? days : (j.day ? [j.day] : []);
  const items = j.items || [];
  // 列与判定详情「申诉裁决」一致。
  const cols = [
    ['时间', 8], ['目标（进程 · 域名 · 标题）', 34], ['原类别', 12],
    ['用户申诉类别', 14], ['判定', 10], ['理由 / 失败原因', 22],
  ];
  let table = '<table><colgroup>'
    + cols.map(c => '<col style="width:' + c[1] + '%">').join('')
    + '</colgroup><thead><tr>'
    + cols.map(c => '<th>' + c[0] + '</th>').join('')
    + '</tr></thead><tbody>';
  if(!items.length){
    table += '<tr><td colspan="6" class="ck2-emptytd">'
      + (j.pruned
          ? esc(FOCUS_COPY.deleted.appeals(j.keepDays))
          : '今日暂无申诉记录') + '</td></tr>';
  } else {
    for(const it of items){
      const t = new Date(it.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const target = [it.app, it.host, it.title].filter(Boolean).join(' · ') || it.url || '—';
      table += '<tr>'
        + '<td style="white-space:nowrap">' + t + '</td>'
        + '<td>' + esc(target) + '</td>'
        + '<td>' + esc(appealCatName(it.oldCat) || '—') + '</td>'
        + '<td>' + esc(appealCatName(it.wantCat) || '—') + '</td>'
        + '<td>' + esc(APPEAL_RESULT_NAME[it.result] || it.result || '—') + '</td>'
        + '<td>' + esc(appealReasonOf(it) || '—') + '</td>'
        + '</tr>';
    }
  }
  table += '</tbody></table>';
  box.innerHTML = '<div class="rs-maincard vp"><div class="ck2">'
    + '<div class="ck2-cluster">' + dayPickHtml('appeal', opts, RS_APPEAL_DAY)
    +   '<div class="ck2-right">'
    +     '<span class="ck2-ttl">申诉记录保留： 30 天</span>'
    +   '</div></div>'
    + '<div class="ck2-scroll">' + table + '</div>'
    + '</div></div>';
  // 换日期使用 .daypick 委托（见 DAYPICK_APPLY.appeal）。
}

// ═══════════════════════════════════════════════════════════════════════
//  /v2「用量」
//  三部分：页头（时间范围 + 定价入口）、五张 KPI、三层树表。
//  树表三层：L1 = Observer（Day / Desktop / Browser）；
//           L2 = 判定用途；L3 = 每日调用数、token 与花费。
//  数据全部来自 /api/usage，不新增数据源。
// ═══════════════════════════════════════════════════════════════════════

const VU_MODULES = [
  { key: 'day',     name: 'Day Observer',     sub: 'V1/V2 命名',
    kinds: ['block', 'windowName', 'blockName', 'actName'] },
  { key: 'desktop', name: 'Desktop Observer', sub: '窗口判定、抽样与申诉',
    kinds: ['coarse', 'title', 'deepen', 'sample', 'vision', 'appealT', 'apxImg'] },
  { key: 'browser', name: 'Browser Observer', sub: '网页判定',
    // 站点性质单独成行：readUsage 已从扩展顶层合计中扣除该部分，三档互不重叠；
    // 不得再次并入 page（会重复计数）。
    kinds: ['page', 'siteKind', 'toolSite'] },
];
// 字段名 → 界面名称与计价档位。
// activity-name 在数据中为 activityName（连字符不可用）。
const VU_KINDS = {
  block:     { name: '判时间块',   tier: 'text',   field: 'block' },
  // 窗口命名（V1）：与判时间块共用 dailyCap，费用与 token 单独记账。
  windowName:{ name: 'V1窗口命名', tier: 'text',   field: 'windowName' },
  // 块命名与合并（V2）：按块计，独立日限额（v2DailyCap）。
  blockName: { name: 'V2块命名',   tier: 'text',   field: 'blockName' },
  actName:   { name: '活动命名',   tier: 'text',   field: 'activityName' },
  coarse:    { name: '类别判定',   tier: 'text',   field: 'coarse' },
  title:     { name: '标题判定',   tier: 'text',   field: 'title' },
  deepen:    { name: '内容判定',   tier: 'text',   field: 'deepen' },
  sample:    { name: '内容抽样',   tier: 'text',   field: 'sample' },
  vision:    { name: '抽样读图',   tier: 'vision', field: 'vision' },
  appealT:   { name: '文字申诉',   tier: 'text',   field: 'appealT' },
  apxImg:    { name: '图片申诉',   tier: 'vision', field: 'apxImg' },
  page:      { name: '网页判定',   tier: 'text',   field: 'page' },
  // 站点性质判定：服务端白名单审核与扩展判定，readUsage 已合并为这一档。
  siteKind:  { name: '站点性质判定', tier: 'text', field: 'siteKind' },
  // 工具站复核（扩展触发，服务端调用模型判定站点性质）；
  // 缺少该档会导致总调用次数与花费统计偏小。
  toolSite:  { name: '工具站复核', tier: 'text',   field: 'toolSite' },
  // 开发工具试运行（kind 以 proto- 开头）单独一档：
  // 不计入 AI 总账的判定统计，但产生实际费用。
};
// 模块使用树表键（见 VU_KINDS），不另建对照表，避免命名不一致导致漏行。

const vuNum   = n => Number(n || 0).toLocaleString('zh-CN');
const vuMoney = v => '¥' + (v > 0 && v < 0.0001 ? v.toFixed(6) : v.toFixed(4));
/**
 * 金额单元格的类名：仅明确不为零的金额使用强调色。
 * 未调用 AI、未填单价或旧档的 0 元使用正文灰。
 */
const vuMoneyCls = (v, priced) => 'num' + (priced && Number(v) > 0 ? ' money' : '');
const vuTok   = n => {
  n = Number(n || 0);
  return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : vuNum(n);
};
const vuPack = (row, kindKey) => {
  const k = VU_KINDS[kindKey];
  return (row && k && row[k.field]) || { calls: 0, failed: 0, promptTokens: 0,
    completionTokens: 0, cacheHitTokens: 0, cost: 0 };
};
const vuSum = (rows, kindKey) => rows.reduce((a, r) => {
  const x = vuPack(r, kindKey);
  a.calls += x.calls || 0; a.failed += x.failed || 0;
  a.promptTokens += x.promptTokens || 0; a.completionTokens += x.completionTokens || 0;
  a.cacheHitTokens += x.cacheHitTokens || 0; a.cost += x.cost || 0;
  return a;
}, { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cost: 0 });

/**
 * 当前时间范围的起止（纯函数，日历与页头文案共用）。
 * custom 使用传入的两个日期；其余按今天现算。
 */
function vuBoundsOf(range, from, to){
  const t = new Date();
  const back = k => ymd(new Date(t.getFullYear(), t.getMonth(), t.getDate() - k));
  if(range === 'today') return { from: ymd(t), to: ymd(t) };
  if(range === '7d')    return { from: back(6), to: ymd(t) };
  if(range === '30d')   return { from: back(29), to: ymd(t) };
  if(range === '90d')   return { from: back(89), to: ymd(t) };
  if(range === 'month') return { from: ymd(new Date(t.getFullYear(), t.getMonth(), 1)), to: ymd(t) };
  if(range === 'last')  return { from: ymd(new Date(t.getFullYear(), t.getMonth() - 1, 1)),
                                 to: ymd(new Date(t.getFullYear(), t.getMonth(), 0)) };
  if(range === 'all'){
    const ds = ((typeof USAGE !== 'undefined' && USAGE && USAGE.days) || [])
      .map(d => d.day).filter(Boolean).sort();
    return { from: ds[0] || '', to: ds[ds.length - 1] || '' };
  }
  return { from: from || '', to: to || '' };
}

function vuRangeLabel(range, from, to){
  const b = vuBoundsOf(range, from, to);
  if(!b.from) return '选择区间';
  if(range === 'all') return '全部日期';
  if(range === 'month' || range === 'last') return b.from.slice(0, 7).replace('-', '/') + ' 整月';
  const f = s => s.replace(/-/g, '/');
  // 单日仅写一个日期；跨天使用「至」。
  if(b.from === b.to) return f(b.from);
  return f(b.from) + ' 至 ' + f(b.to);
}

/**
 * 单日范围下按「有用量的日期」前后翻一天。
 * 与运行日志的日期控件同一规则：不落到没有用量的日期，也不越过今天。
 * 返回目标 YYYY-MM-DD；不可翻时返回空串。
 */
function vuStepTarget(range, from, to, dir){
  if(!dir) return '';
  const b = vuBoundsOf(range, from, to);
  if(!b.from || b.from !== b.to) return '';
  const today = ymd(new Date());
  const have = ((USAGE && USAGE.days) || []).map(d => d.day).filter(Boolean);
  const usable = [...new Set(have.concat(today))].sort();
  const i = usable.indexOf(b.from);
  if(i < 0) return '';
  const t = usable[i + (dir < 0 ? -1 : 1)];
  return t && t <= today ? t : '';
}

// ── 日历弹层：点击两天选择区间 ──────────────────────
// 无调用记录的日期置灰且不可点。
const VU_CAL = { month: '', start: '', end: '', step: 'start' };

function vuOpenCal(){
  const pop = $('vuCalPop');
  if(!pop) return;
  if(!pop.hidden){ pop.hidden = true; return; }
  const b = vuBoundsOf(state.usageRange || '90d', state.usageFrom, state.usageTo);
  VU_CAL.start = b.from; VU_CAL.end = b.to; VU_CAL.step = 'start';
  VU_CAL.month = (b.to || ymd(new Date())).slice(0, 7);
  pop.hidden = false;
  vuRenderCal();
}

function vuRenderCal(){
  const pop = $('vuCalPop');
  if(!pop) return;
  const have = new Set(((USAGE && USAGE.days) || []).map(d => d.day));
  const [y, m] = VU_CAL.month.split('-').map(Number);
  // 周一开头，与时间线日历一致。
  const firstDow = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const daysIn = new Date(y, m, 0).getDate();
  const todayStr = ymd(new Date());
  const start = VU_CAL.start, end = VU_CAL.end;
  let cells = '';
  for(let i = 0; i < firstDow; i++) cells += '<span></span>';
  for(let d = 1; d <= daysIn; d++){
    const ds = y + '-' + pad2(m) + '-' + pad2(d);
    const off = !have.has(ds);
    const cls = [ds === todayStr ? 'today' : '',
                 start && end && ds >= start && ds <= end ? 'sel' : '',
                 start && end && ds > start && ds < end ? 'inrange' : '',
                 off ? 'off' : ''].filter(Boolean).join(' ');
    cells += '<button data-vu-day="' + ds + '"' + (cls ? ' class="' + cls + '"' : '')
           + (off ? ' disabled' : '') + '>' + d + '</button>';
  }
  const hint = (start && end && start !== end)
    ? '已选 ' + start + ' 至 ' + end + '，点「确认选择」生效'
    : (VU_CAL.step === 'end' && start
        ? '已选 ' + start + '，请选择结束日期'
        : '请选择开始日期');
  pop.innerHTML =
      '<div class="vu-calhead"><button data-vu-cal="prev" title="上个月">‹</button>'
    + '<b>' + y + ' 年 ' + m + ' 月</b>'
    + '<button data-vu-cal="next" title="下个月">›</button></div>'
    + '<div class="vu-calhint">' + esc(hint) + '</div>'
    + '<div class="vu-calweek"><span>一</span><span>二</span><span>三</span><span>四</span>'
    + '<span>五</span><span>六</span><span>日</span></div>'
    + '<div class="vu-calgrid">' + cells + '</div>'
    + '<div class="vu-calfoot"><button class="l" data-vu-cal="reset">重置</button>'
    + '<div class="r"><button data-vu-cal="cancel">取消</button>'
    + '<button class="ok" data-vu-cal="ok">确认选择</button></div></div>';
  pop.onclick = e => {
    const day = e.target.closest('[data-vu-day]');
    if(day && !day.disabled){
      const ds = day.dataset.vuDay;
      if(VU_CAL.step === 'start'){
        VU_CAL.start = ds; VU_CAL.end = ds; VU_CAL.step = 'end';
      } else {
        if(ds < VU_CAL.start){ VU_CAL.start = ds; VU_CAL.end = ds; }
        else VU_CAL.end = ds;
        VU_CAL.step = 'start';
      }
      vuRenderCal();
      return;
    }
    const act = e.target.closest('[data-vu-cal]');
    if(!act) return;
    const a = act.dataset.vuCal;
    if(a === 'prev' || a === 'next'){
      let [y2, m2] = VU_CAL.month.split('-').map(Number);
      m2 += a === 'next' ? 1 : -1;
      if(m2 === 0){ m2 = 12; y2--; } else if(m2 === 13){ m2 = 1; y2++; }
      VU_CAL.month = y2 + '-' + pad2(m2) + '-01';
      vuRenderCal();
    } else if(a === 'reset'){
      VU_CAL.start = ''; VU_CAL.end = ''; VU_CAL.step = 'start';
      vuRenderCal();
    } else if(a === 'cancel'){
      pop.hidden = true;
    } else if(a === 'ok'){
      if(!VU_CAL.start){ $('vuCalPop') && ($('vuCalPop').hidden = true); return; }
      state.usageRange = 'custom';
      state.usageFrom = VU_CAL.start;
      state.usageTo = VU_CAL.end || VU_CAL.start;
      pop.hidden = true;
      renderV2Usage();
    }
  };
}

/** 某一档当前单价的一行文字（用于树表列）。 */
function vuPriceText(u, tier, kind){
  const pricing = (u && u.pricing) || {};
  const p = (pricing.kindPrices && kind && pricing.kindPrices[kind])
    || pricing[tier] || {};
  const text = v => Number(v || 0).toFixed(2);
  const base = text(p.missOff) + ' / ' + text(p.outOff);
  const peak = (pricing.peakRule && pricing.peakRule !== 'none')
    ? '（空闲，高峰 ' + text(p.missPeak) + ' / ' + text(p.outPeak) + '）' : '';
  return '<span class="tag">' + base + peak + '</span>';
}

// ═══════════════════════════════════════════════════════════════════════
//  用量控制台
//  指标卡 ×4 → 级联筛选、维度切换、堆叠柱状图、分组图例 → 下钻表。
//  数据仅使用 /api/usage 的每日行，不新增接口。
//  颜色仅引用 :root 的 --u2-* 变量。
// ═══════════════════════════════════════════════════════════════════════

const VU2_MODS = [
  { key: 'day',     label: 'Day Observer',     theme: 'blue',
    kinds: ['block', 'windowName', 'blockName', 'actName'] },
  { key: 'desktop', label: 'Desktop Observer', theme: 'green',
    kinds: ['coarse', 'title', 'deepen', 'sample', 'vision', 'appealT', 'apxImg'] },
  { key: 'browser', label: 'Browser Observer', theme: 'purple',
    kinds: ['page', 'siteKind', 'toolSite'] },
];
// 二级用途系列色：同一模块共用一个色系（蓝 / 绿 / 紫），变量定义于 :root。
const VU2_VARS = {
  block: '--u2-blue', windowName: '--u2-blue-400', blockName: '--u2-blue-200', actName: '--u2-blue-100',
  coarse: '--u2-emerald', title: '--u2-emerald-400', deepen: '--u2-emerald-600',
  sample: '--u2-emerald-700', vision: '--u2-emerald-200',
  appealT: '--u2-emerald-800', apxImg: '--u2-emerald-900',
  page: '--u2-purple', siteKind: '--u2-purple-700', toolSite: '--u2-purple-400',
};
const vu2Var = k => 'var(' + (VU2_VARS[k] || '--u2-500') + ')';

/**
 * 尚无有效定价的型号（未命中与输出单价均须大于 0）。
 * 定价页红点、型号下拉提示、侧栏红点与引导第 1 步共用同一判据。
 * 保存一个型号后，其余未填价型号仍须显示红点；留空保存视为未配置。
 */
function pricingModelList(){
  // 无效配置（invalid）不进入定价统计，避免提示为不可用配置定价。
  const pool = ((SETTINGS && SETTINGS.modelPool) || []).filter(m => m && m.name && !m.invalid);
  const out = new Map();
  for(const m of pool){
    const key = String(m.name) + '|' + String(m.url || '');
    if(!out.has(key)) out.set(key, String(m.name));
  }
  return out;
}
function pricingMissingKeys(){
  const all = pricingModelList();
  if(!all.size) return new Set();
  const saved = (((USAGE && USAGE.pricing) || (SETTINGS && SETTINGS.pricing) || {}).models) || {};
  const out = new Set();
  for(const key of all.keys()){
    const t = saved[key] || {};
    if(!(Number(t.missOff) > 0 && Number(t.outOff) > 0)) out.add(key);
  }
  return out;
}
function pricingMissingModels(){
  const all = pricingModelList();
  return [...pricingMissingKeys()].map(k => all.get(k)).filter(Boolean);
}

/** 定价页下拉框标红所用的型号键，与提示同一判据。 */
function pricingUnpricedKeys(){
  return pricingMissingKeys();
}

/** 设置页两处红点（侧栏「设置」与「API 密钥」子页签）：存在未定价模型时显示。 */
function paintPricingBadges(){
  const n = pricingMissingModels().length;
  const btns = [
    document.querySelector('#v2nav [data-v2="settings"]'),
    document.querySelector('#setTabs [data-st="api"]'),
  ];
  for(const btn of btns){
    if(!btn) continue;
    // 只处理未定价红点：扩展失联红点共用 .navred，用 data-why 区分，互不删除。
    let dot = btn.querySelector('.navred:not([data-why])');
    if(n){
      if(!dot){ dot = document.createElement('span'); dot.className = 'navred'; btn.appendChild(dot); }
      btn.title = '有 ' + n + ' 个模型尚未配置定价规则。点击查看';
    }else{
      if(dot) dot.remove();
      btn.removeAttribute('title');
    }
  }
}

/**
 * 当前页面显示的模块与用途。
 * 传入 rows 时，当前范围内未调用的用途不显示，避免新用户误认为软件异常；
 * 整个范围无数据时不筛选，保留完整结构。
 */
function vuMods(rows){
  const base = VU2_MODS;
  if(!rows || !rows.length) return base;
  const used = k => { const x = vuSum(rows, k); return (x.calls || 0) + (x.failed || 0) > 0; };
  if(!base.some(m => m.kinds.some(used))) return base;
  return base.map(m => ({ ...m, kinds: m.kinds.filter(used) })).filter(m => m.kinds.length);
}

const vu2Sel = () => (state.vuSel = state.vuSel || {});
const vu2Hid = () => (state.vuHide = state.vuHide || {});
const vu2On = k => vu2Sel()[k] !== false;            // 默认全选
const vu2Shown = k => vu2On(k) && !vu2Hid()[k];      // 图表中实际绘制
const vu2Open2 = () => (state.vuOpen2 = state.vuOpen2 || {});

const VU2_UNIT = { cost: '¥', calls: '次', tokens: 'Tokens' };
const vu2Val = (x, metric) => metric === 'cost' ? (Number(x.cost) || 0)
  : metric === 'calls' ? (Number(x.calls) || 0)
  : (Number(x.promptTokens) || 0) + (Number(x.completionTokens) || 0);
/**
 * 纵坐标刻度文字。
 * 金额带 ¥ 并去除多余 0；次数使用千分位；Tokens 使用 k / M。
 */
const vu2AxisFmt = (v, metric) => {
  const trim = s => s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  if(metric === 'cost') return '¥' + trim(Number(v).toFixed(4));
  if(metric === 'calls') return Math.round(v).toLocaleString('zh-CN');
  return v >= 1e6 ? trim((v / 1e6).toFixed(1)) + 'M'
       : v >= 1e3 ? trim((v / 1e3).toFixed(1)) + 'k'
       : String(Math.round(v));
};

/** 某个一级模块下已勾选的用途（树、图例与表格均以此为准）。 */
const vu2CheckedKids = mod => mod.kinds.filter(k => vu2On(k));

/** 图表 tooltip 的当日明细（渲染时填充，悬停时读取）。 */
let VU2_TIP = null;

function vu2ChartHtml(rows, priced){
  const vb = vuBoundsOf(state.usageRange || '90d', state.usageFrom, state.usageTo);
  if(!vb || !vb.from || !vb.to) return '';
  const t0 = new Date(vb.from + 'T00:00:00'), t1 = new Date(vb.to + 'T00:00:00');
  if(!(t0 <= t1)) return '';
  const days = [];
  for(let t = new Date(t0); t <= t1; t.setDate(t.getDate() + 1)) days.push(ymd(t));
  if(days.length > 120) days.splice(0, days.length - 120);

  const metric = priced ? (state.vuMetric || 'cost') : 'calls';
  const byDay = new Map((rows || []).map(r => [r.day, r]));
  const series = [];
  for(const m of vuMods(rows)) for(const k of m.kinds){
    if(!vu2Shown(k)) continue;
    if(!vu2Val(vuSum(rows || [], k), metric)) continue;
    series.push({ k, name: VU_KINDS[k].name, mod: m.key });
  }
  const daysVal = days.map(d => {
    const r = byDay.get(d) || null;
    return series.map(s => r ? vu2Val(vuPack(r, s.k), metric) : 0);
  });
  const totals = daysVal.map(v => v.reduce((a, b) => a + b, 0));
  const max = Math.max(0, ...totals);
  const unit = VU2_UNIT[metric];
  VU2_TIP = { days, series, daysVal, totals, metric, unit };

  const W = 1000, H = 280, L = 56, R = 16, T = 14, B = 30;
  const pw = W - L - R, ph = H - T - B;
  const nice = m => {
    if(!(m > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(m)));
    const n = m / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
  };
  const yMax = nice(max * 1.02);      // 顶部保留余量，避免柱子触及框线
  const ay = v => T + ph - (v / yMax) * ph;

  let svg = '<svg class="vs2" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">';
  for(let i = 0; i <= 4; i++){
    const v = yMax * i / 4, y = ay(v);
    svg += '<line class="grid" x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R)
      + '" y2="' + y.toFixed(1) + '"/>'
      + '<text x="' + (L - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">'
      + esc(vu2AxisFmt(v, metric)) + '</text>';
  }
  svg += '<line class="axis" x1="' + L + '" y1="' + (T + ph) + '" x2="' + (W - R)
    + '" y2="' + (T + ph) + '"/>';

  const n = days.length || 1;
  const step = pw / n;
  const bw = Math.max(4, Math.min(26, step * 0.62));
  daysVal.forEach((vals, i) => {
    const cx = L + step * (i + 0.5);
    let acc = 0;
    vals.forEach((v, si) => {
      if(!(v > 0)) return;
      const y = ay(acc + v), h = Math.max(1, (v / yMax) * ph);
      svg += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + y.toFixed(1)
        + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2"'
        + ' style="fill:' + vu2Var(series[si].k) + '"/>';
      acc += v;
    });
  });
  const labStep = Math.max(1, Math.ceil(n / 10));
  // 末尾强制显示的标签可能与前一标签距离过近；
  // 先收集待绘制索引，间距不足 64px 时舍弃前一个，保留末尾者。
  const labIdx = [];
  days.forEach((d, i) => {
    if(i % labStep && i !== n - 1) return;
    labIdx.push(i);
  });
  const keep = [];
  for(const i of labIdx){
    const x = L + step * (i + 0.5);
    const prev = keep[keep.length - 1];
    if(prev != null && x - (L + step * (prev + 0.5)) < 64){
      if(i === n - 1) keep[keep.length - 1] = i;
      continue;
    }
    keep.push(i);
  }
  for(const i of keep){
    svg += '<text x="' + (L + step * (i + 0.5)).toFixed(1) + '" y="' + (H - 8)
      + '" text-anchor="middle">' + esc(String(days[i]).slice(5)) + '</text>';
  }
  svg += '<line class="ptr" x1="0" y1="' + T + '" x2="0" y2="' + (T + ph) + '" visibility="hidden"/>';
  days.forEach((d, i) => {
    svg += '<rect class="hit" data-vu2-i="' + i + '" x="' + (L + step * i).toFixed(1)
      + '" y="' + T + '" width="' + step.toFixed(1) + '" height="' + ph + '"/>';
  });
  svg += '</svg>';
  return '<div class="chartbox">' + svg + '<div class="vtip" hidden></div></div>';
}

/** 指标卡、级联筛选、图表、图例与下钻表（整页）。 */
function vuHtml(u){
  const rows = pickDays(u.days || [], state.usageRange || '90d', state.usageFrom, state.usageTo);
  const MODS = vuMods(rows);   // 无数据的用途不显示
  const priced = !!u.priced;
  const metric = priced ? (state.vuMetric || 'cost') : 'calls';
  const money = v => priced ? vuMoney(v) : '—';
  const s = SETTINGS || {};
  const modelOf = tier => tier === 'vision' ? (s.mlModel || '未配置读图模型')
    : (s.aiModel || '未配置文字模型');

  // ── 选中项合计（指标卡与合计行共用）──
  const tot = { calls: 0, failed: 0, input: 0, output: 0, cache: 0, cost: 0, vision: 0 };
  // 与图表严格对应：图例中隐藏的用途同样不计入上方指标。
  // 仅考虑勾选状态而不考虑显隐会导致柱子与指标不一致。
  for(const m of MODS) for(const k of m.kinds.filter(k => vu2Shown(k))){
    const x = vuSum(rows, k);
    tot.calls += x.calls || 0; tot.failed += x.failed || 0;
    tot.input += x.promptTokens || 0; tot.output += x.completionTokens || 0;
    tot.cache += x.cacheHitTokens || 0; tot.cost += x.cost || 0;
    if(VU_KINDS[k].tier === 'vision'){
      // 仅统计次数：识图档的 token 已包含在 input / output 中，不再重复累加。
      tot.vision += x.calls || 0;
    }
  }

  const range = state.usageRange || '90d';
  // 底注用：当前范围的跨度天数（按起止日算，不按有记录的天数）；历史累计不受范围与图例筛选影响。
  const rb = vuBoundsOf(range, state.usageFrom, state.usageTo);
  const rangeDays = (rb.from && rb.to)
    ? Math.round((Date.parse(rb.to) - Date.parse(rb.from)) / 86400000) + 1 : 0;
  const allCost = (u.days || []).reduce((a, x) => a + (Number(x.cost) || 0), 0);
  const ranges = [['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天'],
                  ['month', '本月'], ['last', '上月'], ['90d', '近三个月']];
  const view = VU_PRICING_MODE ? 'pricing' : VU_LIMIT_MODE ? 'limits' : 'analytics';
  const tierMiss = view === 'pricing' ? pricingUnpricedKeys() : new Set();
  const tierNow = VU_TIERS.find(t => t.id === VU_PRICE_TIER) || VU_TIERS[0];
  // 存在未定价型号时，型号选择框整体标红。
  const tierWarn = tierMiss.size > 0;
  // 左右翻仅在有用量的日期之间，且不越过今天。
  const prevDay = vuStepTarget(range, state.usageFrom, state.usageTo, -1);
  const nextDay = vuStepTarget(range, state.usageFrom, state.usageTo, 1);

  const h = [];
  h.push('<div class="vu2">');
  // ── 顶部吸顶栏：三个一级视图与各视图操作 ──
  h.push('<div class="card vul2-bar">'
    + '<div class="vul2-vtabs">'
    +   '<div class="seg vul2-views">'
    +     '<button data-vu-view="analytics"' + (view === 'analytics' ? ' class="on"' : '') + '>用量统计与图表</button>'
    +     '<button data-vu-view="limits"' + (view === 'limits' ? ' class="on"' : '') + '>AI 调用限额配置'
    +       (LIMIT_ALERT ? '<span class="navred"></span>' : '') + '</button>'
    +     '<button data-vu-view="pricing"' + (view === 'pricing' ? ' class="on"' : '') + '>模型定价规则'
    +       (pricingMissingModels().length ? '<span class="navred"></span>' : '') + '</button>'
    +   '</div>'
    +   (view === 'limits' ? '<div class="vul2-actions">'
          + '<span class="vul2-unsaved" id="vulUnsaved" hidden><i></i><span id="vulUnsavedN">0 项待保存</span></span>'
          + '<span class="vp-msg" id="vulMsg"></span>'
          + '<button class="refresh-ico" id="vulRefresh" type="button" title="每 10 秒自动刷新" aria-label="刷新今日已用">↻</button>'
          + '<button class="btn" id="vulReset">恢复默认值</button>'
          + '<button class="btn" id="vulCancel" disabled>取消</button>'
          + '<button class="primary" id="vulSave" disabled>保存</button>'
          + '</div>'
      : view === 'pricing' ? '<div class="vul2-actions">'
          + '<span class="vp-msg" id="vpMsg"></span>'
          // 下拉按型号去重列出，仅显示型号名；
          // 原生 select 无法绘制红点，改自绘菜单（未定价型号右侧标红点）。
          + '<div class="vp-tierwrap" id="vpTierWrap">'
          // 空模型库：置灰按钮与默认展开的引导面板，链接跳转模型库。
          + (VU_TIER_EMPTY
            ? '<button class="vu-btn vp-tierbtn vp-tier-empty" id="vpTier" type="button" aria-haspopup="listbox" aria-expanded="true" title="点击查看配置引导">'
              + '<span>暂无已配置模型</span>'
              + '<svg class="icon sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>'
              + '</button>'
              + '<div class="vp-tiermenu vp-tier-empty" id="vpTierMenu" role="listbox">'
              +   '<div class="vp-emptyhint">模型库为空，请先添加模型，再配置对应定价规则。</div>'
              +   '<button type="button" class="vp-goto" id="vpGoModelPool">前往「我的模型库」添加模型</button>'
              + '</div>'
            : '<button class="vu-btn vp-tierbtn' + (tierWarn ? ' warn' : '')
                + '" id="vpTier" type="button" aria-haspopup="listbox" aria-expanded="false" title="'
                + (tierWarn ? '存在未配置定价规则的模型，点击查看。' : '选择型号') + '">'
              + '<span>' + esc(tierNow.model || tierNow.label) + '</span>'
              + (tierMiss.has(tierNow.priceKey) ? '<span class="navred" title="该模型尚未配置定价规则。"></span>' : '')
              + '<svg class="icon sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>'
              + '</button>'
              + '<div class="vp-tiermenu" id="vpTierMenu" role="listbox" hidden>'
              +   VU_TIERS.map(t => '<button type="button" class="vp-tieritem' + (t.id === VU_PRICE_TIER ? ' on' : '')
                    + '" role="option" data-vp-tier="' + esc(t.id) + '" aria-selected="' + (t.id === VU_PRICE_TIER) + '">'
                    + '<span>' + esc(t.model || t.label) + '</span>'
                    + (tierMiss.has(t.priceKey) ? '<span class="navred"></span>' : '')
                    + '</button>').join('')
              + '</div>')
          + '</div>'
          + '<button class="btn" id="vpCancel" disabled>取消</button>'
          + '<button class="primary" id="vpSave" disabled>保存</button>'
          + '</div>'
      : '<div class="vul2-range">'
          + '<div class="seg">' + ranges.map(([v, n]) => '<button data-vu-range="' + v + '"'
              + (v === range ? ' class="on"' : '') + '>' + n + '</button>').join('') + '</div>'
          + '<div class="vul2-date">'
          +   '<button class="datefield-step vu-step" data-vu-step="-1" title="上一天"' + (prevDay ? '' : ' disabled') + '>‹</button>'
          +   '<button class="datefield vu-datebtn" id="vuCalBtn" title="点开日历，选日期或区间">'
          +     '<span>' + esc(vuRangeLabel(range, state.usageFrom, state.usageTo)) + '</span>'
          +     '<svg class="icon sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
          +     'stroke-width="2"><path d="m6 9 6 6 6-6"/></svg></button>'
          +   '<button class="datefield-step vu-step" data-vu-step="1" title="下一天"' + (nextDay ? '' : ' disabled') + '>›</button>'
          + '</div>'
          + '</div>')
    + '</div>'
    + '<div class="vu-calpop" id="vuCalPop" hidden></div>'
    + '</div>');

  // 限额配置视图顶部横幅：任一项 ≥80% 时显示于顶栏与内容之间，
  // 调整并保存后随红点消失。
  if(LIMIT_ALERT && view === 'limits'){
    h.push('<div class="vul2-alert"><i></i><span>' + esc(limitBannerText()) + '</span></div>');
  }

  // ── AI 调用限额配置 ──
  //  仅绘制限额内容：日期、指标卡、图表与下钻表均不绘制。
  if(VU_LIMIT_MODE){
    h.push(vuLimitsHtml());
    h.push('</div>');
    return h.join('');
  }
  // ── 模型定价规则 ──
  if(VU_PRICING_MODE){
    h.push(vuPricingHtml());
    h.push('</div>');
    return h.join('');
  }

  // ── 指标卡 ──────────────────────────────────────────────────────────
  // 指标卡仅三张：调用次数、Tokens 与估计花费；
  // Tokens 包含读图模型的 token。
  h.push('<div class="kpis three">'
    + '<div class="kpi"><div class="k">API 调用次数</div><div class="v"><b>' + vuNum(tot.calls)
      + '</b><span>次</span></div><div class="s split"><span>当前范围 ' + rangeDays + ' 天</span>'
      // 失败明细仅在开发者模式显示
      + (DEV_MODE ? '<span class="err">' + (tot.failed ? tot.failed + ' 次失败（原因：开发者维护 › 判定详情）' : '没有失败') + '</span>' : '')
      + '</div></div>'
    + '<div class="kpi"><div class="k">Tokens</div><div class="v"><b>'
      + vuTok(tot.input + tot.output) + '</b><span>Tokens</span></div>'
      + '<div class="s">输入 + 输出，文字与识图合计</div></div>'
    + '<div class="kpi money"><div class="k">估计花费</div><div class="v"><b>' + money(tot.cost)
      + '</b><span>CNY</span></div><div class="s split"><span>'
      + (priced ? '按模型定价规则计算' : '未配置单价，无法计算费用')
      + '</span><span class="alltime">历史累计 <b>' + vuMoney(allCost) + '</b></span></div></div>'
    + '</div>');
  // 空状态：仅在完全没有调用记录时显示。
  if(!tot.calls){
    h.push('<div class="vublank">'
      + ((state.usageRange || '90d') === 'today' ? '今日暂无调用记录'
          : '所选时段暂无调用记录')
      + '</div>');
  }
  // 旧记录提示：早期未记录缓存命中 token，金额按全部未命中估算而偏高。
  // 仅在开发者模式显示。
  const oldDays = rows.filter(r => r.day < '2026-10-21').length;
  if(DEV_MODE && oldDays) h.push('<div class="oldnote">这段范围里有 ' + oldDays
    + ' 天的旧记录（2026-10-21 之前）：当时没记「缓存命中 token」，金额按全部未命中估算，会偏高。</div>');

  // ── 图表卡：级联筛选、维度、图表与分组图例 ──
  const selCount = MODS.reduce((a, m) => a + vu2CheckedKids(m).length, 0);
  const allCount = MODS.reduce((a, m) => a + m.kinds.length, 0);
  const summary = selCount === allCount ? '全部模块与用途'
    : selCount === 0 ? '未勾选任何用途' : '已选 ' + selCount + ' 项用途';

  const treeHtml = MODS.map(m => {
    const open = vu2Open2()[m.key] !== false;
    const picked = vu2CheckedKids(m).length;
    return '<div class="tnode">'
      + '<div class="nm"><button class="caret" data-vu2-pexp="' + m.key + '">'
        + (open ? '▾' : '▸') + '</button>'
        + '<input type="checkbox" class="ck" data-vu2-p="' + m.key + '"'
        + (picked === m.kinds.length ? ' checked' : '')
        + (picked > 0 && picked < m.kinds.length ? ' data-indet="1"' : '') + '>'
        + esc(m.label) + '</div>'
      + '<span class="cnt">' + m.kinds.length + ' 项</span></div>'
      + (open ? '<div class="tkids">' + m.kinds.map(k =>
          '<div class="tkid"><label><input type="checkbox" class="ck" data-vu2-k="' + k + '"'
          + (vu2On(k) ? ' checked' : '') + '>'
          + esc(VU_KINDS[k].name) + '</label>'
          + '<i style="background:' + vu2Var(k) + '"></i></div>').join('') + '</div>' : '');
  }).join('');

  h.push('<div class="card"><div class="chartbar">'
    + '<div class="dropwrap">'
    +   '<button class="dropbtn" data-vu2-drop="1"><span>按模块/用途筛选：</span>'
    +     '<b>' + esc(summary) + '</b><span class="ddcaret" style="color:var(--u2-400)">▾</span></button>'
    +   (state.vuDrop ? '<div class="drop"><div class="hd"><span>选择模块 / 级联子用途</span>'
        + '<div><button data-vu2-all="1">全选</button> <button data-vu2-all="0">清空</button></div>'
        + '</div><div class="tree">' + treeHtml + '</div></div>' : '')
    + '</div>'
    + '<div class="seg">'
    +   '<button data-vu2-metric="cost"' + (metric === 'cost' ? ' class="on"' : '')
        + (priced ? '' : ' disabled title="未配置单价，无法计算费用"') + '>金额 (CNY)</button>'
    +   '<button data-vu2-metric="calls"' + (metric === 'calls' ? ' class="on"' : '') + '>调用次数</button>'
    +   '<button data-vu2-metric="tokens"' + (metric === 'tokens' ? ' class="on"' : '') + '>Tokens</button>'
    + '</div></div>');

  h.push(vu2ChartHtml(rows, priced));

  // 分组图例：按一级模块分组的框，点击二级项切换显隐；
  // 整个模块无数据时不绘制图例框。
  const legend = MODS.map(m => {
    const kids = m.kinds.filter(k => vu2On(k));
    if(!kids.length) return '';
    const live = kids.filter(k => vu2Val(vuSum(rows, k), metric) > 0);
    if(!live.length) return '';
    return '<div class="lbox ' + m.theme + '">'
      + '<div class="lt"><i></i>' + esc(m.label) + '</div><div class="li">'
      + kids.map(k => '<button class="litem' + (vu2Hid()[k] ? ' off' : '') + '" data-vu2-lg="' + k + '">'
          + '<i style="background:' + vu2Var(k) + '"></i>'
          + esc(VU_KINDS[k].name) + '</button>').join('')
      + '</div></div>';
  }).join('');
  h.push('<div class="legends">' + (legend || '<span class="empty">暂无可展示的用途数据</span>') + '</div>');
  h.push('</div>');   // /图表卡

  // ── 下钻表 ──────────────────────────────────────────
  // 仅保留三层明细表；「按日汇总」视图与多余标题已删除。
  h.push('<div class="card">');
  // 「展开详情 / 折叠详情」为同一按钮的两种形态：全部模块打开时显示「折叠」。
  // 该按钮仅展开到用途层，不展开到日期；日期需单独点击某条用途行。
  const allOpen = VU_MODULES.every(m => state.vuOpen && state.vuOpen[m.key] === true);
  // 该表保留三层结构：模块 → 用途 → 每天。
  h.push('<div class="vu-tree"><div class="vu-treehead"><div>'
    + '<h2>业务模块 → 判定去向 → 每日记录</h2>'
    + '<p>' + (rows.length ? '当前范围 ' + rows.length + ' 天' : '所选时段暂无调用记录') + '</p></div>'
    + '<div><button class="btn" data-vu2-expand="1">' + (allOpen ? '折叠详情' : '展开详情') + '</button></div></div>');
  if(!rows.length){
    h.push('<div class="vu-empty">所选时段暂无调用记录</div></div>');
  } else {
  h.push('<table><tr><th>层级结构</th><th>对应模型</th><th class="num">调用</th>'
    + '<th class="num" title="调用没拿到结论的次数（网络断了 / 接口报错 / 模型没答上来）。原因去「开发者模式 › 判定详情」按天看，表格里打感叹号的那几行">失败</th>'
    + '<th class="num">输入 token</th><th class="num">输出 token</th>'
    + '<th class="num">命中缓存</th><th class="num">当前单价（未命中 / 输出）</th>'
    + '<th class="num">预估金额</th></tr>');
  // 当前范围内未调用的用途不显示（与图表同一判据）；
  // 历史范围中有实际调用的用途仍显示，合计不受影响。
  const used = new Set(vuMods(rows).flatMap(m => m.kinds));
  const mods = VU_MODULES.map(m => ({ ...m, kinds: (m.kinds || []).filter(k => used.has(k)) }))
    .filter(m => m.kinds.length);
  for(const mod of mods){
    const kinds = mod.kinds || [];
    const mk = kinds.reduce((a, k) => {
      const x = vuSum(rows, k);
      for(const f of Object.keys(a)) a[f] += x[f] || 0;
      return a;
    }, { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cost: 0 });
    const open = !!(state.vuOpen && state.vuOpen[mod.key]);
    h.push('<tr class="l1' + (open ? ' open' : '') + '" data-vu-toggle="' + mod.key + '">'
      + '<td><span class="nm"><span class="chev">▶</span>' + mod.name
        + ' <span class="sub">' + mod.sub + '</span></span></td>'
      + '<td>' + kinds.length + ' 项用途</td>'
      + '<td class="num">' + vuNum(mk.calls) + '</td>'
      + '<td class="num">' + vuNum(mk.failed) + '</td>'
      + '<td class="num">' + vuNum(mk.promptTokens) + '</td>'
      + '<td class="num">' + vuNum(mk.completionTokens) + '</td>'
      + '<td class="num">' + vuNum(mk.cacheHitTokens) + '</td>'
      + '<td class="num"><span class="tag">模块合计</span></td>'
      + '<td class="' + vuMoneyCls(mk.cost, priced) + '">' + money(mk.cost) + '</td></tr>');
    if(!open) continue;
    for(const k of kinds){
      const meta = VU_KINDS[k];
      if(!meta) continue;          // 防止键漂移：跳过 VU_KINDS 中不存在的键
      const sum = vuSum(rows, k);
      const key = mod.key + '/' + k;
      const kOpen = !!(state.vuOpen && state.vuOpen[key]);
      h.push('<tr class="l2" data-vu-toggle="' + key + '">'
        + '<td><span class="nm"><span class="chev">▶</span>' + meta.name + '</span></td>'
        + '<td><span class="tag">' + esc(modelOf(meta.tier)) + '</span></td>'
        + '<td class="num">' + vuNum(sum.calls) + '</td>'
        + '<td class="num">' + vuNum(sum.failed) + '</td>'
        + '<td class="num">' + vuNum(sum.promptTokens) + '</td>'
        + '<td class="num">' + vuNum(sum.completionTokens) + '</td>'
        + '<td class="num">' + vuNum(sum.cacheHitTokens) + '</td>'
        + '<td class="num">' + vuPriceText(u, meta.tier, k) + '</td>'
        + '<td class="' + vuMoneyCls(sum.cost, priced) + '">' + money(sum.cost) + '</td></tr>');
      if(!kOpen) continue;
      for(const r of rows){
        const x = vuPack(r, k);
        if(!x.calls) continue;
        h.push('<tr class="l3"><td>' + esc(r.day) + '</td>'
          + '<td><span class="tag">' + esc(modelOf(meta.tier)) + '</span></td>'
          + '<td class="num">' + vuNum(x.calls) + '</td>'
          + '<td class="num">' + vuNum(x.failed) + '</td>'
          + '<td class="num">' + vuNum(x.promptTokens) + '</td>'
          + '<td class="num">' + vuNum(x.completionTokens) + '</td>'
          + '<td class="num">' + vuNum(x.cacheHitTokens) + '</td>'
          + '<td class="num"><span class="tag">阶梯计费</span></td>'
          + '<td class="' + vuMoneyCls(x.cost, priced) + '">' + money(x.cost) + '</td></tr>');
      }
    }
  }
  // 合计行：使用与上方相同的档位集合求和。
  const tot = { calls: 0, failed: 0, promptTokens: 0, completionTokens: 0,
                cacheHitTokens: 0, cost: 0 };
  for(const mod of mods) for(const k of (mod.kinds || [])){
    const x = vuSum(rows, k);
    for(const f of Object.keys(tot)) tot[f] += x[f] || 0;
  }
  h.push('<tr class="total"><td>合计</td><td></td>'
    + '<td class="num">' + vuNum(tot.calls) + '</td>'
    + '<td class="num">' + vuNum(tot.failed) + '</td>'
    + '<td class="num">' + vuNum(tot.promptTokens) + '</td>'
    + '<td class="num">' + vuNum(tot.completionTokens) + '</td>'
    + '<td class="num">' + vuNum(tot.cacheHitTokens) + '</td>'
    + '<td class="num"><span class="tag">所有档合计</span></td>'
    + '<td class="' + vuMoneyCls(tot.cost, priced) + '">' + money(tot.cost) + '</td></tr>');
  h.push('</table>');
  if(!priced) h.push('<div class="vu-empty">配置入口：「模型定价规则」</div>');
  h.push('</div>');
  }
  h.push('</div></div>');
  return h.join('');
}

// ═══════════════════════════════════════════════════════════════════════
//  AI 调用限额配置
//  视图分三块：用量统计与图表 / AI 调用限额配置 / 模型定价规则。
//  限额视图分组：时间线端 / 桌面端 / 浏览器端 / 反馈。
//  值以 /api/limits 为准（登记表在 shared/limits.mjs 的 LIMIT_REG），
//  此页仅选择显示项与文案，不另存默认值与范围。
//  保存走 POST /api/limits，范围校验在服务端执行；保存后重新拉取。
// ═══════════════════════════════════════════════════════════════════════
let VU_LIMIT_MODE = false;     // 是否处于限额配置视图
let VU_FORCE_LIMIT = false;    // 一次性标记：下次进入用量页时强制落到限额视图（额度弹窗「跳转」使用）
let VU_PRICING_MODE = false;   // 是否处于定价规则视图
let VU_LIM = null;             // /api/limits 响应；切换视图与保存后作废并重新拉取
let VU_LIM_DRAFT = {};         // 未保存的输入值（重绘后保留）
let VU_LIM_GATE = null;        // 保存按钮的三态，见 saveGate
let VU_POLL = null;            // 限额视图的用量轮询（10 秒，仅更新「已用」数字）
let VU_SAVING = false;         // 保存进行中：暂停轮询

/** 四组与顺序（按项数 4 / 3 / 2 / 1 排列，双列时高度差最小）。
 *  限额配置视图与「今日额度提醒」弹窗共用该顺序。 */
const VU_LIM_SECS = [
  { name: '桌面端',   color: 'var(--u2-emerald)', ids: ['capCoarse', 'capDeepen', 'visionCap', 'windowSampleCap'] },
  { name: '浏览器端', color: 'var(--u2-purple)',  ids: ['pageDailyCap', 'siteKindDailyCap', 'siteDailyCap'] },
  { name: '时间线端', color: 'var(--u2-blue)',    ids: ['v1DailyCap', 'v2DailyCap'] },
  { name: '反馈',     color: 'var(--u2-rose)',    ids: ['appealCap'] },
];

/** 页面显示的名称与说明；默认值与范围仍取自登记表。 */
const VU_LIM_COPY = {
  v1DailyCap: { name: 'V1 窗口命名限额',
    desc: '窗口命名单日请求上限。单次最多处理 20 个窗口，同一窗口每日仅请求一次。额度耗尽后改用窗口标题。' },
  v2DailyCap: { name: 'V2 块命名限额',
    desc: '时间块合并命名单日请求上限。额度耗尽后改用本地命名。' },
  capCoarse: { name: '软件类别判定限额',
    desc: '基于进程名判定应用程序类别。' },
  capDeepen: { name: '窗口内容判定限额',
    desc: '判定置信度不足时，捕获屏幕并提取文本，提交模型进行二次判定。' },
  visionCap: { name: '内容抽样·识图限额',
    desc: '无法提取纯文本的自绘窗口（如微信系、Flutter 应用），截取完整窗口图像并提交视觉模型处理。' },
  windowSampleCap: { name: '内容抽样·文字限额',
    desc: '目标桌面窗口到达采样时间后，捕获屏幕、提取文本并提交判定。' },
  pageDailyCap: { name: '网页判定限额',
    desc: '网页内容模型判定的每日请求上限，不计缓存命中与本地规则。额度耗尽后，新页面默认放行。' },
  siteKindDailyCap: { name: '站点性质判定限额',
    desc: '新域名首次访问首页或无主题信息流页面时，判定站点类别。额度耗尽后不再判定新域名性质，网页仍按内容规则判定，无法确定时放行。' },
  siteDailyCap: { name: '工具站复核限额',
    desc: '工具站性质复核的每日请求上限。额度耗尽后停止复核，不影响降频与拦截规则。' },
  appealCap: { name: '申诉 AI 限额',
    desc: '桌面端与网页端申诉共用的模型请求总量，包含有截图与无截图申诉。' },
};

/** 页面显示的限额项（按 VU_LIM_SECS 顺序，缺项跳过）。 */
function vuLimItems(){
  if(!VU_LIM || !VU_LIM.items) return [];
  const map = new Map(VU_LIM.items.map(x => [x.id, x]));
  return VU_LIM_SECS.map(sec => ({ ...sec,
    list: sec.ids.map(id => map.get(id)).filter(Boolean) }));
}

/** 输入框显示值：有草稿使用草稿，否则使用已保存值。 */
function vuLimVal(it){
  const d = VU_LIM_DRAFT[it.id];
  return d == null || d === '' ? it.now : d;
}

/** 未保存的项数（草稿与已保存值不同即计入；输入为空同样计入）。 */
function vuLimDirtyCount(){
  let n = 0;
  for(const it of (VU_LIM && VU_LIM.items) || []){
    if(!(it.id in VU_LIM_DRAFT)) continue;
    const v = VU_LIM_DRAFT[it.id];
    if(v === '' || Number(v) !== Number(it.now)) n++;
  }
  return n;
}
function vuLimDirty(){ return vuLimDirtyCount() > 0; }
/** 草稿中是否存在偏离默认值的项（用于「恢复默认」按钮状态）。 */
function vuLimAnyDraftDefaultDiff(){
  for(const it of (VU_LIM && VU_LIM.items) || []){
    if(Number(vuLimVal(it)) !== Number(it.def)) return true;
  }
  return false;
}

/** 限额项 → /api/limits 中 usageToday 的字段名（仅次数类）。 */
const VU_USAGE_OF = {
  v1DailyCap: 'v1', v2DailyCap: 'v2',
  capCoarse: 'coarse', capDeepen: 'deepen',
  visionCap: 'vision', windowSampleCap: 'sample',
  pageDailyCap: 'page', siteKindDailyCap: 'siteKind', siteDailyCap: 'site',
  appealCap: 'appeal',
};

function vuLimUsed(it){
  const key = VU_USAGE_OF[it.id];
  if(!key) return null;
  const ut = (VU_LIM && VU_LIM.usageToday) || {};
  return Number(ut[key]) || 0;
}

/** 已用 / 已保存上限 → 行状态色。按已保存值判断，不按草稿。 */
function vuLimStatus(it, used){
  if(used == null) return { row: '', num: '' };
  const cap = Math.max(1, Number(it.now) || 0);
  if(used >= cap) return { row: 'is-exhaust', num: 'is-exhaust' };
  if(used / cap >= 0.8) return { row: 'is-warn', num: 'is-warn' };
  return { row: '', num: '' };
}

// 用量提醒去重：同一天、同一项、同一档仅提醒一次（localStorage 跨刷新保留）。
const LIMIT_WARNED = new Set();
function limitWarnKey(id, level){
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return 'fcLimWarn:' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ':' + id + ':' + level;
}
function limitWarnSeen(id, level){
  const key = limitWarnKey(id, level);
  if(LIMIT_WARNED.has(key)) return true;
  try{ return !!localStorage.getItem(key); }catch(e){ return false; }
}
function markLimitWarned(id, level){
  const key = limitWarnKey(id, level);
  LIMIT_WARNED.add(key);
  try{ localStorage.setItem(key, '1'); }catch(e){ /* 存储不可用：本次会话内仍去重 */ }
}
/**
 * 某一项已回到 80% 以下时，撤销其当天提醒记录。
 * 否则用户调高上限后再次调低，当天不会再次提醒。
 */
function clearLimitWarn(lim){
  if(!lim || !Array.isArray(lim.items) || !lim.usageToday) return;
  for(const it of lim.items){
    const key = VU_USAGE_OF[it.id];
    if(!key) continue;
    const used = Number(lim.usageToday[key]) || 0;
    if(used / Math.max(1, Number(it.now) || 0) >= 0.8) continue;
    for(const level of [80, 100]){
      const k = limitWarnKey(it.id, level);
      LIMIT_WARNED.delete(k);
      try{ localStorage.removeItem(k); }catch(e){ /* 存储不可用：内存中已撤销 */ }
    }
  }
}

/**
 * 「今日额度提醒」弹窗。
 * 上半：当前 ≥80% 的项及额度耗尽后的后果；下半：四组「已用 / 上限」。
 * 只读展示，编辑在「AI 调用限额配置」。
 */
function showLimitAlert(lim){
  const old = $('limitAlertBox');
  if(old) old.remove();
  const order = VU_LIM_SECS.flatMap(sec => sec.ids);
  const bad = alertLimits(lim)
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if(!bad.length) return;
  const usedOf = it => Number((lim.usageToday || {})[VU_USAGE_OF[it.id]]) || 0;
  const capOf = it => Math.max(1, Number(it.now) || 0);

  const trigHtml = bad.map(it => {
    const used = usedOf(it), cap = capOf(it);
    const done = used >= cap;
    const txt = done ? '已耗尽（' + used + '/' + cap + '）'
                     : '仅剩' + (cap - used) + '次（' + used + '/' + cap + '）';
    return '<div class="la-item ' + (done ? 'is-danger' : 'is-warn') + '">'
      + '<div class="la-top"><span class="la-name">' + esc(it.name) + '</span>'
      +   '<span class="la-status ' + (done ? 'is-danger' : 'is-warn') + '">' + esc(txt) + '</span></div>'
      + '<div class="la-impact">' + esc(it.impact || '') + '</div>'
      + '</div>';
  }).join('');

  const gridHtml = VU_LIM_SECS.map(sec => {
    const rows = sec.ids.map(id => (lim.items || []).find(x => x.id === id)).filter(Boolean).map(it => {
      const used = usedOf(it), cap = capOf(it);
      const trig = bad.some(x => x.id === it.id);
      const done = used >= cap;
      const tone = done ? ' is-danger' : ' is-warn';
      return '<div class="la-row' + (trig ? ' is-triggered' + tone : '') + '">'
        + '<span class="la-star' + (trig ? tone : '') + '">' + (trig ? '★' : '') + '</span>'
        + '<span class="la-rowname">' + esc(it.name) + '</span>'
        + '<span class="la-num">' + used + ' / ' + cap + '</span>'
        + '</div>';
    }).join('');
    if(!rows) return '';
    return '<div class="la-group"><div class="la-gtitle">' + esc(sec.name) + '</div>' + rows + '</div>';
  }).join('');

  const box = document.createElement('div');
  box.id = 'limitAlertBox';
  box.className = 'la-mask';
  // 点击弹窗外部不关闭，必须通过右上角 ✕ /「暂不处理」/「打开限额管理」关闭；
  // 无遮罩点击关闭，无 Esc 关闭。
  box.innerHTML = '<div class="la-dlg" role="dialog" aria-modal="true" aria-labelledby="laTitle">'
    + '<div class="la-hd"><div class="la-title" id="laTitle">今日额度提醒</div>'
    +   '<div class="la-meta">本次触发 ' + bad.length + ' 项</div>'
    +   '<button class="la-x" id="laClose" aria-label="关闭" title="关闭">'
    +     '<svg class="icon sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    +       'stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>'
    + '<div class="la-body">'
    +   '<div class="la-list">' + trigHtml + '</div>'
    +   '<div><div class="la-sec"><span>今日全局额度（★ 本次触发）</span><span>已用 / 上限</span></div>'
    +     '<div class="la-grid">' + gridHtml + '</div></div>'
    + '</div>'
    + '<div class="la-ft"><span class="la-note">每日 00:00 重置额度及提醒状态；额度使用率达到 80% 和 100% 时分别触发提醒</span>'
    +   '<div class="la-btns"><button class="ghost" id="laManage">打开限额管理</button>'
    +   '<button class="primary" id="laLater">暂不处理</button></div></div>'
    + '</div>';
  document.body.appendChild(box);

  const close = () => {
    box.remove();
  };
  $('laClose').addEventListener('click', close);
  $('laLater').addEventListener('click', close);
  $('laManage').addEventListener('click', () => {
    close();
    VU_LIMIT_MODE = true;
    VU_PRICING_MODE = false;
    VU_LIM = null;
    v2Go('usage');      // usage 分支不会重置该开关
  });
  $('laLater').focus();
}

/**
 * 80% 接近上限、100% 已达上限：弹出「今日额度提醒」。
 * 轮询、保存与进入用量页时调用；同一天、同一项、同一档仅弹一次。
 * 页面未打开时额度照常消耗，下次打开首次同步时补弹。
 * 同一项两档同时满足时仅按 100% 记录一次；
 * 弹窗已打开时不记录，关闭后下一次同步补弹。
 */
function warnLimitThresholds(){
  // 外壳运行时弹窗由置顶窗口负责，页面内不弹，避免重复。
  if(RUNS_IN_ELECTRON) return false;
  if(!LAST_LIMITS || !Array.isArray(LAST_LIMITS.items) || !LAST_LIMITS.usageToday) return false;
  const bad = alertLimits(LAST_LIMITS);
  if(!bad.length) return false;
  if($('limitAlertBox')) return false;
  let fresh = false;
  for(const it of bad){
    const used = Number(LAST_LIMITS.usageToday[VU_USAGE_OF[it.id]]) || 0;
    const cap = Math.max(1, Number(it.now) || 0);
    const level = used >= cap ? 100 : 80;
    if(!limitWarnSeen(it.id, level)){ markLimitWarned(it.id, level); fresh = true; }
  }
  if(fresh) showLimitAlert(LAST_LIMITS);
  return fresh;
}

/** 限额行：左侧标题与说明，右侧「已用 / 可编辑上限（默认 N）」。 */
function vuLimRowHtml(it){
  const c = VU_LIM_COPY[it.id] || {};
  const v = vuLimVal(it);
  const used = vuLimUsed(it);
  const isParam = !(it.id in VU_USAGE_OF);
  const st = vuLimStatus(it, used);
  const dirty = v === '' || Number(v) !== Number(it.now);
  const mod = Number(it.now) !== Number(it.def);
  const rowCls = 'vul2-row' + (dirty ? ' is-dirty' : mod ? ' is-mod' : '')
    + (st.row ? ' ' + st.row : '');
  const step = Number(it.step) || 1;
  return '<div class="' + rowCls + '" data-vul-row="' + it.id + '">'
    + '<div class="vul2-main">'
    +   '<div class="vul2-name">' + esc(c.name || it.name)
    +     (isParam ? '<span class="vul2-tag">单次阈值</span>' : '')
    +   '</div>'
    +   '<p class="vul2-desc">' + esc(c.desc || '') + '</p>'
    +   (isParam ? ''
        : '<p class="vul2-stop">' + esc((c.name || it.name || '').replace(/限额$/, ''))
          + '已达上限，今日后续判定已停用</p>')
    + '</div>'
    + '<div class="vul2-num">'
    +   (isParam ? ''
        : '<span class="vul2-used ' + st.num + '" data-vul-used="' + it.id + '">' + used + '</span>'
          + '<span class="vul2-slash">/</span>')
    +   '<span class="vul2-edit">'
    +     '<input type="number" data-lim="' + it.id + '"'
    +       ' min="' + it.min + '" max="' + it.max + '" step="' + step + '"'
    +       ' value="' + esc(String(v)) + '" aria-label="' + esc((c.name || it.name) + '上限') + '">'
    +     '<span class="vul2-steps">'
    +       '<button type="button" data-vul-step="' + it.id + '" data-dir="1" aria-label="增加">▲</button>'
    +       '<button type="button" data-vul-step="' + it.id + '" data-dir="-1" aria-label="减少">▼</button>'
    +     '</span>'
    +   '</span>'
    +   '<span class="vul2-def">(默认 ' + it.def + ' ' + esc(it.unit) + ')</span>'
    + '</div></div>';
}

/** 仅重绘一行状态（输入或步进时使用，避免输入框失焦）。 */
function vuLimPaintRow(id){
  const it = ((VU_LIM && VU_LIM.items) || []).find(x => x.id === id);
  const row = document.querySelector('[data-vul-row="' + id + '"]');
  if(!it || !row) return;
  const v = vuLimVal(it);
  const dirty = v === '' || Number(v) !== Number(it.now);
  const mod = Number(it.now) !== Number(it.def);
  const st = vuLimStatus(it, vuLimUsed(it));
  row.classList.toggle('is-dirty', dirty);
  row.classList.toggle('is-mod', !dirty && mod);
  row.classList.toggle('is-warn', st.row === 'is-warn');
  row.classList.toggle('is-exhaust', st.row === 'is-exhaust');
  const u = row.querySelector('[data-vul-used]');
  if(u){
    const used = vuLimUsed(it);
    if(used != null) u.textContent = String(used);
    u.classList.toggle('is-warn', st.num === 'is-warn');
    u.classList.toggle('is-exhaust', st.num === 'is-exhaust');
  }
}

/** 顶部「N 项待保存」与「恢复默认」按钮状态。 */
function vuLimPaintBar(){
  const n = vuLimDirtyCount();
  const badge = $('vulUnsaved');
  if(badge){
    badge.hidden = n === 0;
    const t = $('vulUnsavedN');
    if(t) t.textContent = n + ' 项待保存';
  }
  const reset = $('vulReset');
  if(reset) reset.disabled = !vuLimAnyDraftDefaultDiff();
  const cancel = $('vulCancel');
  if(cancel) cancel.disabled = n === 0;
}

/**
 * 限额视图的用量轮询：每 10 秒拉取 /api/limits 的 usageToday，
 * 仅更新「已用」数字与行状态色，不重建输入框；焦点在输入框时跳过该轮。
 * 分析视图不自动刷新。
 */
async function vuPollLimits(){
  if(!VU_LIMIT_MODE || VU_SAVING || document.hidden) return;
  if(state.v2page !== 'usage') return;
  const ae = document.activeElement;
  if(ae && ae.matches && ae.matches('#pageUsage [data-lim]')) return;
  try{
    const d = await getJson('/api/limits');
    if(!d || !d.usageToday || !VU_LIM) return;
    VU_LIM.usageToday = d.usageToday;
    for(const it of VU_LIM.items || []) vuLimPaintRow(it.id);
    LAST_LIMITS = VU_LIM;
    warnLimitThresholds();
    const wasAlert = LIMIT_ALERT;
    paintLimitDot(VU_LIM);
    // 跨越 80% 阈值时更新页内红点与横幅
    if(wasAlert !== LIMIT_ALERT) paintLimitBadges();
  }catch{ /* 服务不可用：下一轮重试 */ }
}
function ensureVuPoll(){
  if(VU_POLL) return;
  VU_POLL = setInterval(vuPollLimits, 10000);
}

/** 手动刷新「今日已用」：与 10 秒轮询同一数据源。 */
async function vuRefreshLimits(){
  if(!VU_LIM){ await renderV2Usage(); return; }
  try{
    const d = await getJson('/api/limits');
    if(d && d.usageToday){
      VU_LIM.usageToday = d.usageToday;
      for(const it of VU_LIM.items || []) vuLimPaintRow(it.id);
      LAST_LIMITS = VU_LIM;
      const wasAlert = LIMIT_ALERT;
      paintLimitDot(VU_LIM);
      if(wasAlert !== LIMIT_ALERT) paintLimitBadges();
    }
    if(!warnLimitThresholds()) amToast('今日已用已刷新 · ' + hhmm());
  }catch(e){
    amToast('刷新异常，请稍后再试', 'err');
  }
}

function vuLimitsHtml(){
  if(!VU_LIM || !VU_LIM.items){
    return '<div class="card"><div class="vu-empty">读不到限额配置'
      + (VU_LIM && VU_LIM.error ? '：' + esc(VU_LIM.error) : '（本地服务没连上）')
      + '</div></div>';
  }
  const h = ['<div class="vul2">'];
  for(const sec of vuLimItems()){
    if(!sec.list.length) continue;
    h.push('<section class="vul2-group">'
      + '<div class="vul2-ghd"><i style="background:' + sec.color + '"></i>'
      + '<h2>' + esc(sec.name) + '</h2>'
      + '</div><div class="vul2-rows">'
      + sec.list.map(vuLimRowHtml).join('')
      + '</div></section>');
  }
  h.push('</div>');
  return h.join('');
}

/** 保存：仅提交实际修改的项（服务端逐项校验范围）。 */
async function vuLimSave(){
  const vals = {};
  for(const it of (VU_LIM && VU_LIM.items) || []){
    if(!(it.id in VU_LIM_DRAFT)) continue;
    const v = VU_LIM_DRAFT[it.id];
    if(v === ''){
      if(VU_LIM_GATE) VU_LIM_GATE.fail('有输入框为空，先填一个数');
      return;
    }
    if(Number(v) === Number(it.now)) continue;
    vals[it.id] = Number(v);
  }
  const n = Object.keys(vals).length;
  if(!n) return;
  VU_SAVING = true;
  try{
    const r = await fetch('/api/limits', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: vals }) });
    const d = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    VU_LIM_DRAFT = {};
    VU_LIM = null;                       // 重新拉取，显示已保存值
    await renderV2Usage();
    // 立即通知外壳对账，提醒窗口开关无需等下一轮轮询。
    try{ if(window.focusShell) window.focusShell.limitsChanged(); }catch(e){ /* 纯浏览器环境中不存在 */ }
    // 保存提示统一为「1 分钟内同步」。
    if(VU_LIM_GATE) VU_LIM_GATE.done('已保存 ' + n + ' 项，1 分钟内同步');
    // 上限调整到接近或低于已用量时提醒一次（80% / 100%）。
    warnLimitThresholds();
    // 保存后通知扩展立即对账：限额在扩展中执行，延迟会导致刚修改后仍被判定。
    // 通过 content.js 的 window 消息传递（仅在扩展注入时生效）。
    try{ window.postMessage({ channel: 'focus-demo', type: 'settings-changed' }, location.origin); }catch(e){ /* 忽略 */ }
  }catch(err){
    if(VU_LIM_GATE) VU_LIM_GATE.fail('保存失败：' + err.message);
    else alert('保存失败：' + err.message);
  }finally{
    VU_SAVING = false;
  }
}

/** 恢复默认值：仅填充输入框，不保存；点击「保存」后生效。 */
async function vuLimReset(){
const ok = await askDanger({ title: '恢复默认限额？',
  body: '将所有限额恢复为默认值。<b>保存后生效</b>，不影响正在执行的判定。',
  ok: '恢复默认值' });
if(!ok) return;
  for(const it of (VU_LIM && VU_LIM.items) || []) VU_LIM_DRAFT[it.id] = Number(it.def);
  await renderV2Usage();
  amToast('已恢复默认值，点「保存」后生效');
}

/** 取消：丢弃未保存草稿，恢复已保存值。 */
async function vuLimCancel(){
  VU_LIM_DRAFT = {};
  VU_LIM = null;                       // 重新拉取登记表，按已保存值重绘输入框
  await renderV2Usage();
  amToast('已放弃未保存的改动');
}

async function renderV2Usage(force){
  const box = $('v2usage');
  if(!box) return;
  // 首次进入绘制骨架；后续刷新保留旧内容，新内容就绪后替换。
  // 骨架在超过阈值后才显示（skHold），成品写入后调用 skDone。
  if(!box.querySelector('.card')){ box.innerHTML = skUsageHtml(); skHold(box); }
  if(!SETTINGS) { try{ SETTINGS = await getJson('/api/settings'); }catch{ /* 使用空设置绘制 */ } }
  USAGE = await ensureUsage(force ? 0 : 15000);
  // 限额视图需现拉登记表（切换视图或保存后 VU_LIM 为 null）
  if(VU_LIMIT_MODE && !VU_LIM){
    try{ VU_LIM = await getJson('/api/limits'); }
    catch(e){ VU_LIM = { error: e.message }; }
  }
  // 基于限额表判断是否超限：首次同步前进入页面同样显示横幅。
  if(VU_LIM && Array.isArray(VU_LIM.items)){
    LAST_LIMITS = VU_LIM;
    LIMIT_ALERT = alertLimits(VU_LIM).length > 0;
    paintLimitDot(VU_LIM);      // 上限变化后立即更新红点
  }
  // 定价视图草稿按已保存值重建；模型库变化时同样重建：
  // 从「设置 › API 密钥」添加模型后切回时 VU_PRICING_READY 仍为 true。
  if(VU_PRICING_MODE && (!VU_PRICING_READY || vuPoolSig() !== VU_POOL_SIG)) vuPricingInit();
  box.innerHTML = vuHtml(USAGE || { days: [] });
  skDone(box);          // 已写入真实数据：作废骨架计时器
  ensureVuPoll();       // 限额视图每 10 秒刷新「已用」
  if(VU_LIMIT_MODE) warnLimitThresholds();

  // 「半选」需通过属性设置：HTML 中无对应属性。
  for(const el of box.querySelectorAll('input[data-indet]')) el.indeterminate = true;

  // 限额视图：输入框改动更新保存按钮状态
  box.oninput = null;
  if(box.querySelector('#vulSave')){
    VU_LIM_GATE = saveGate($('vulSave'), $('vulMsg'), 'vp-msg', true);
    if(vuLimDirty()) VU_LIM_GATE.touch();
    vuLimPaintBar();
    box.oninput = e => {
      const inp = e.target.closest('[data-lim]');
      if(!inp) return;
      VU_LIM_DRAFT[inp.dataset.lim] = inp.value === '' ? '' : Number(inp.value);
      if(vuLimDirty()) VU_LIM_GATE.touch(); else VU_LIM_GATE.idle();
      vuLimPaintRow(inp.dataset.lim);
      vuLimPaintBar();
    };
  }else{
    VU_LIM_GATE = null;
  }

  // 定价视图：先设置保存按钮状态，再绘制表单。
  if(box.querySelector('#vpSave')){
    VU_GATE = saveGate($('vpSave'), $('vpMsg'), 'vp-msg');
    if(VU_PRICING_READY && vuSig() !== VU_SNAP) VU_GATE.touch();
    vuPaintPricingCancel();
    vuRenderPricingBody();
    box.oninput = e => {
      if(e.target.closest && e.target.closest('#vpBody')) vuDirty();
    };
  }else{
    VU_GATE = null;
  }

  box.onclick = e => {
    const t = e.target;
    // 型号自绘下拉：点击外部收起，点击按钮开合，点击型号项切换；
    // 空模型库时引导面板常开。
    if(VU_PRICING_MODE && !VU_TIER_EMPTY && $('vpTierWrap') && !t.closest('#vpTierWrap')){
      const menu = $('vpTierMenu');
      if(menu && !menu.hidden){ menu.hidden = true; $('vpTier').setAttribute('aria-expanded', 'false'); }
    }
    if(t.closest('#vpTier')){
      const menu = $('vpTierMenu');
      if(menu && !VU_TIER_EMPTY){
        menu.hidden = !menu.hidden;
        t.closest('#vpTier').setAttribute('aria-expanded', String(!menu.hidden));
      }
      return;
    }
    // 空模型库引导：跳转至「设置 › API 密钥 › 我的模型库」。
    if(t.closest('#vpGoModelPool')){
      V2_SET_TAB.cur = 'api';
      v2Go('settings');
      return;
    }
    const tierItem = t.closest('[data-vp-tier]');
    if(tierItem){
      const key = tierItem.dataset.vpTier;
      const menu = $('vpTierMenu');
      const btn = $('vpTier');
      if(key && key !== VU_PRICE_TIER){
        vuStash();                       // 先暂存当前档位，避免切换后丢失
        VU_PRICE_TIER = key;
        vuRenderPricingBody();
        vuDirty();
        const sel = VU_TIERS.find(x => x.id === key);
        if(btn && sel) btn.querySelector('span').textContent = sel.model || sel.label;
        if(menu) for(const it of menu.querySelectorAll('[data-vp-tier]')){
          const on = it.dataset.vpTier === key;
          it.classList.toggle('on', on);
          it.setAttribute('aria-selected', String(on));
        }
      }
      if(menu) menu.hidden = true;
      if(btn) btn.setAttribute('aria-expanded', 'false');
      return;
    }
    // 下钻表：点击一级 / 二级行展开收起；「展开全部 / 折叠全部」
    const tg = t.closest('[data-vu-toggle]');
    if(tg){
      const key = tg.dataset.vuToggle;
      state.vuOpen = state.vuOpen || {};
      state.vuOpen[key] = !state.vuOpen[key];
      renderV2Usage(); return;
    }
    // 「展开详情 / 折叠详情」：仅展开到用途层。
    const ex = t.closest('[data-vu2-expand]');
    if(ex){
      const allOpen = VU_MODULES.every(m => state.vuOpen && state.vuOpen[m.key] === true);
      state.vuOpen = {};
      if(!allOpen) for(const m of VU_MODULES) state.vuOpen[m.key] = true;
      renderV2Usage(); return;
    }
    // 级联筛选：展开 / 收起、全选 / 清空
    if(t.closest('[data-vu2-drop]')){ state.vuDrop = !state.vuDrop; renderV2Usage(); return; }
    const va = t.closest('[data-vu2-all]');
    if(va){
      const on = va.dataset.vu2All === '1';
      for(const m of vuMods()) for(const k of m.kinds) vu2Sel()[k] = on;
      renderV2Usage(); return;
    }
    const pe = t.closest('[data-vu2-pexp]');
    if(pe){
      const k = pe.dataset.vu2Pexp;
      state.vuOpen2 = state.vuOpen2 || {};
      state.vuOpen2[k] = state.vuOpen2[k] === false;   // 默认为开：点击后关闭
      renderV2Usage(); return;
    }
    const te = t.closest('[data-vu2-texp]');
    if(te){
      const k = te.dataset.vu2Texp;
      state.vuOpen2 = state.vuOpen2 || {};
      state.vuOpen2[k] = state.vuOpen2[k] === false;
      renderV2Usage(); return;
    }
    const ta = t.closest('[data-vu2-teba]');
    if(ta){
      const on = ta.dataset.vu2Teba === '1';
      state.vuOpen2 = {};
      for(const m of vuMods()) state.vuOpen2[m.key] = on;
      renderV2Usage(); return;
    }
    // 一级 / 二级勾选（click 时 checked 已经切好）
    const pk = t.closest('input[data-vu2-p]');
    if(pk){
      const m = vuMods().find(x => x.key === pk.dataset.vu2P);
      if(m) for(const k of m.kinds) vu2Sel()[k] = pk.checked;
      renderV2Usage(); return;
    }
    const ck = t.closest('input[data-vu2-k]');
    if(ck){ vu2Sel()[ck.dataset.vu2K] = ck.checked; renderV2Usage(); return; }
    // 图例：点击切换该用途在图表中的显隐
    const lg = t.closest('[data-vu2-lg]');
    if(lg){
      const k = lg.dataset.vu2Lg;
      vu2Hid()[k] = !vu2Hid()[k];
      renderV2Usage(); return;
    }
    // 维度切换
    const mt = t.closest('[data-vu2-metric]');
    if(mt && !mt.disabled){
      state.vuMetric = mt.dataset.vu2Metric;
      renderV2Usage(); return;
    }
    // 时间范围
    const rb = t.closest('[data-vu-range]');
    if(rb){ state.usageRange = rb.dataset.vuRange; renderV2Usage(); return; }
    // 日历：仅响应按钮，不处理外部点击关闭（重绘后 target 会脱离 DOM）。
    if(t.closest('#vuCalBtn')){ vuOpenCal(); return; }
    // 上一天 / 下一天，限定在有用量的日期内。
    const step = t.closest('[data-vu-step]');
    if(step){
      const target = vuStepTarget(state.usageRange || '90d', state.usageFrom, state.usageTo,
                                  Number(step.dataset.vuStep || 0));
      if(!target) return;
      state.usageRange = 'custom';
      state.usageFrom = target; state.usageTo = target;
      renderV2Usage(); return;
    }
    // 一级视图：用量统计 / 限额配置 / 定价规则（共用同一视图区）
    const vw = t.closest('[data-vu-view]');
    if(vw){
      const v = vw.dataset.vuView;
      const nextLim = v === 'limits', nextPricing = v === 'pricing';
      if(nextLim !== VU_LIMIT_MODE || nextPricing !== VU_PRICING_MODE){
        VU_LIMIT_MODE = nextLim;
        VU_PRICING_MODE = nextPricing;
        if(nextLim) VU_LIM = null;      // 进入时重新拉取登记表；保留草稿
        else VU_LIM_GATE = null;
        // 定价视图草稿离开即作废，再次进入时按已保存值重建
        VU_PRICING_READY = false;
        // 不丢弃 VU_LIM_DRAFT：切走再切回时保留未保存改动。
      }
      renderV2Usage(); return;
    }
    // 限额行 ▲▼ 步进：仅修改该行草稿，不整页重建
    const stp = t.closest('[data-vul-step]');
    if(stp){
      const id = stp.dataset.vulStep;
      const it = ((VU_LIM && VU_LIM.items) || []).find(x => x.id === id);
      if(it){
        const cur = Number(vuLimVal(it)) || 0;
        const step = Number(it.step) || 1;
        const nv = Math.min(Number(it.max), Math.max(Number(it.min),
          cur + Number(stp.dataset.dir || 0) * step));
        VU_LIM_DRAFT[id] = nv;
        const inp = box.querySelector('[data-lim="' + id + '"]');
        if(inp) inp.value = String(nv);
        if(VU_LIM_GATE){ if(vuLimDirty()) VU_LIM_GATE.touch(); else VU_LIM_GATE.idle(); }
        vuLimPaintRow(id);
        vuLimPaintBar();
      }
      return;
    }
    if(t.closest('#vulRefresh')){ vuRefreshLimits(); return; }
    if(t.closest('#vulSave')){ vuLimSave(); return; }
    if(t.closest('#vulReset')){ vuLimReset(); return; }
    if(t.closest('#vulCancel')){ vuLimCancel(); return; }
    if(t.closest('#vpSave')){ vuSavePricing(); return; }
    if(t.closest('#vpCancel')){ vuPricingCancel(); return; }
    // 定价视图表单内点击（选日 / 翻月 / 关日历）
    if(VU_PRICING_MODE){
      vuPickClick(e);
      // 点击其他位置时关闭日历
      if(!(t.closest && t.closest('#vpCalPop')) && !(t.closest && t.closest('.daybtn'))) vuHidePick();
    }
  };

  // ── 图表悬停：贯穿虚线与自定义浮窗 ──
  const chart = box.querySelector('.chartbox');
  const T = VU2_TIP;
  if(chart && T && T.days.length){
    const svg = chart.querySelector('.vs2');
    const ptr = svg && svg.querySelector('.ptr');
    const tip = chart.querySelector('.vtip');
    const clear = () => {
      if(ptr) ptr.setAttribute('visibility', 'hidden');
      if(tip) tip.hidden = true;
    };
    box.onmousemove = e => {
      const hit = e.target.closest && e.target.closest('[data-vu2-i]');
      if(!hit || !ptr || !tip){ clear(); return; }
      const i = Number(hit.dataset.vu2I);
      if(!(i >= 0 && i < T.days.length)){ clear(); return; }
      const x = Number(hit.getAttribute('x')) + Number(hit.getAttribute('width')) / 2;
      ptr.setAttribute('x1', x.toFixed(1));
      ptr.setAttribute('x2', x.toFixed(1));
      ptr.setAttribute('visibility', 'visible');
      tip.innerHTML = vu2TipHtml(i);
      tip.hidden = false;
      const cr = chart.getBoundingClientRect();
      const tw = tip.offsetWidth;
      const px = e.clientX - cr.left;
      // 浮窗仅水平移动，垂直位置与尺寸固定（见 CSS）。
      tip.style.left = Math.min(Math.max(6, px + 14), Math.max(6, cr.width - tw - 6)) + 'px';
      tip.style.top = '10px';
    };
    box.onmouseleave = clear;
  } else {
    box.onmousemove = null;
    box.onmouseleave = null;
  }
}

/** 图表浮窗内容：仅显示「日期 + 合计」一行。
 * 版式固定，CSS 中已设定宽高，浮窗仅水平移动。
 */
function vu2TipHtml(i){
  const T = VU2_TIP;
  if(!T || !T.days[i]) return '';
  const v = T.totals[i];
  const num = T.metric === 'cost' ? Number(v.toFixed(3)).toString()
    : Math.round(v).toLocaleString('zh-CN');
  return '<span class="d">' + esc(String(T.days[i])) + '</span>'
    + '<span class="tot">' + esc(num) + ' ' + esc(T.unit) + '</span>';
}

// 筛选抽屉：点击外部收起。
// 仅依据 DOM 归属判断：重绘后旧节点已脱离文档，closest 仍可判断其原属位置。
document.addEventListener('click', e => {
  if(!state.vuDrop) return;
  const t = e.target;
  if(t && t.closest && (t.closest('.vu2 .drop') || t.closest('[data-vu2-drop]'))) return;
  state.vuDrop = false;
  const box = $('v2usage');
  if(box && box.querySelector('.vu2')) renderV2Usage();
});

// 日历弹层：点击外部或按 Esc 收起。
// 点击日历内的日期或翻月时会先整块重绘日历，e.target 已脱离文档，
// closest('#vuCalPop') 返回 null，导致选完第一天弹层关闭。
// 改用 composedPath()：在事件派发时确定，节点重绘后仍有效。
document.addEventListener('click', e => {
  const pop = $('vuCalPop');
  if(!pop || pop.hidden) return;
  const path = (e.composedPath && e.composedPath()) || [];
  if(path.includes(pop) || path.some(n => n && n.id === 'vuCalBtn')) return;
  pop.hidden = true;
});
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  const pop = $('vuCalPop');
  if(pop && !pop.hidden) pop.hidden = true;
  if(state.vuDrop){
    state.vuDrop = false;
    const box = $('v2usage');
    if(box && box.querySelector('.vu2')) renderV2Usage();
  }
});

// ── 模型定价规则 ──────────────────────────────────────────
//  档位 = 模型库中的型号：按「型号|地址」去重，每个型号一项，仅显示型号名。
//  「基础参数」仅显示当前型号的地址与型号，只读；修改在「设置 › API 密钥 › 我的模型库」。
let VU_PRICE_TIER = '';                            // 当前档位 = 型号|地址
// 定价档位 = 模型库去重后的型号；id / priceKey 均为 name|url。
let VU_TIERS = [];
let VU_TIER_EMPTY = false;                         // 模型库为空：顶栏下拉显示引导形态
let VU_POOL_SIG = '';                              // 建草稿时模型库的签名（变化时重建）
// 高峰规则、时段与例外日期按型号存储（每个档位一份）；新型号三项为空。
let VU_SLOTS_BY = {};                              // key -> [{ start, end }]
let VU_EXC_BY = {};                                // key -> [{ from, to, mode }]
let VU_RULE_BY = {};                               // key -> 'none' | 'workday' | 'all_days'
/** 当前档位的三份草稿（不存在时创建空数组）。 */
const vuSlots = () => VU_SLOTS_BY[VU_PRICE_TIER] || (VU_SLOTS_BY[VU_PRICE_TIER] = []);
const vuExcs  = () => VU_EXC_BY[VU_PRICE_TIER] || (VU_EXC_BY[VU_PRICE_TIER] = []);
const vuRule  = () => VU_RULE_BY[VU_PRICE_TIER] || 'none';
// 各档草稿分开存储：切换档位前后调用 vuStash()，避免修改被旧值覆盖。
// 各档草稿：价格按 型号|地址 存储（每个档位一份）；地址与型号只读，不进入草稿。
// 仅包含六个价格字段，与 vuStash 读取的形状一致（见 vuPricingInit）。
const VU_PRICE_KEYS = ['hitOff', 'hitPeak', 'missOff', 'missPeak', 'outOff', 'outPeak'];
let VU_PRICES = {};
// 旧的 text / vision 两档价格：保存时原样提交，作为未单列型号的兜底。
let VU_FALLBACK = { text: {}, vision: {} };
let VU_SNAP = '';                                  // 进入视图时的快照（用于判断是否有改动）
let VU_GATE = null;                                // 保存按钮的三态，见 saveGate
let VU_EXC_PICK = { i: -1, f: '', month: '' };     // 正在选择的例外日期单元格
let VU_PRICING_READY = false;                      // 定价草稿是否已建立（离开视图即作废）

/** 模型库签名：去重后的型号（name|url）；型号增删改时重建定价草稿。 */
function vuPoolSig(){
  const seen = new Set();
  for(const m of ((SETTINGS && SETTINGS.modelPool) || [])){
    if(m && m.name && !m.invalid) seen.add(String(m.name) + '|' + String(m.url || ''));
  }
  return JSON.stringify([...seen]);
}

/**
 * 按已保存设置重建定价草稿，并确定默认型号：
 * 取用户首个编辑过的型号（价格表中排在最前且至少有一项非零价）；均未填写时取第一个。
 */
function vuPricingInit(){
  const u = USAGE || {};
  const s = SETTINGS || {};
  // 下拉按型号去重（name|url），仅显示型号名；同型号多密钥仅计一项。
  const pool = (s.modelPool || []).filter(m => m && m.name && !m.invalid);
  const byKey = new Map();
  for(const m of pool){
    const key = String(m.name) + '|' + String(m.url || '');
    if(byKey.has(key)) continue;
    byKey.set(key, { id: key, priceKey: key, label: String(m.name),
      type: m.type === 'vision' ? 'vision' : 'text',
      url: String(m.url || ''), model: String(m.name) });
  }
  VU_TIERS = [...byKey.values()];
  // 模型库为空时，顶栏下拉改为置灰引导形态（默认展开）；
  // 正文仍按默认档渲染。
  VU_TIER_EMPTY = VU_TIERS.length === 0;
  if(!VU_TIERS.length) VU_TIERS = [{ id: 'text|', priceKey: 'text|', label: '默认文字模型',
    type: 'text', url: '', model: '' }];
  const p = u.pricing || s.pricing || {};
  VU_FALLBACK = { text: { ...(p.text || {}) }, vision: { ...(p.vision || {}) } };
  VU_PRICES = {};
  VU_SLOTS_BY = {};
  VU_EXC_BY = {};
  VU_RULE_BY = {};
  for(const t of VU_TIERS){
    const mp = (p.models && p.models[t.priceKey]) || null;
    // 新型号在 models 中无条目：价格与三项规则留空，由用户填写。
    // 仅取六个价格字段：mp 中还包含 peakRule / peakSlots / exceptions，
    // 整份复制会使初始快照与 vuStash 整理后的形状不同，切换型号时误报「尚未保存更改」。
    // 空值统一写 ''，与输入框读回口径一致。
    VU_PRICES[t.priceKey] = {};
    for(const k of VU_PRICE_KEYS){
      VU_PRICES[t.priceKey][k] = (mp && mp[k] !== undefined && mp[k] !== null)
        ? (Number(mp[k]) || 0) : '';
    }
    VU_RULE_BY[t.priceKey] = (mp && mp.peakRule) || 'none';
    VU_SLOTS_BY[t.priceKey] = (mp && Array.isArray(mp.peakSlots)) ? mp.peakSlots.map(x => ({ ...x })) : [];
    VU_EXC_BY[t.priceKey] = (mp && Array.isArray(mp.exceptions)) ? mp.exceptions.map(e => ({ ...e })) : [];
  }
  const saved = p.models || {};
  const first = VU_TIERS.find(t => {
    const x = saved[t.priceKey] || {};
    return Object.keys(x).some(f => Number(x[f]) > 0);
  });
  VU_PRICE_TIER = (first || VU_TIERS[0]).id;
  VU_EXC_PICK = { i: -1, f: '', month: '' };
  VU_SNAP = vuSig();
  VU_POOL_SIG = vuPoolSig();
  VU_PRICING_READY = true;
}

/** 定价视图骨架（表单由 vuRenderPricingBody 填充）。 */
function vuPricingHtml(){
  if(!VU_PRICING_READY){
    return '<div class="card"><div class="vu-empty">暂无可配置定价的模型。请先在「设置 › API 密钥」中配置模型</div></div>';
  }
  return '<div class="vul2" id="vpBody"></div>'
    // 例外日期选日弹层：与「运行日志」单日日历同一画法，
    // 使用 fixed 定位固定于日期按钮下方，避免被滚动区裁切。
    + '<div class="calpop" id="vpCalPop" hidden></div>';
}

/**
 * 将当前档位的输入框读回草稿（VU_PRICES / VU_RULE_BY 等）。
 * 切档、判断是否有改动、保存前都必须先调用：这些位置读取的是草稿而非 DOM。
 */
function vuStash(){
  const body = $('vpBody');
  if(!body) return;
  const tier = VU_TIERS.find(t => t.id === VU_PRICE_TIER);
  if(!tier) return;
  const pr = {};
  for(const el of body.querySelectorAll('[data-vp-price]')){
    const v = String(el.value).trim();
    pr[el.dataset.vpPrice] = v === '' ? '' : (Number(v) || 0);
  }
  if(Object.keys(pr).length) VU_PRICES[tier.priceKey] = pr;
  const rule = $('vpPeakRule');
  if(rule) VU_RULE_BY[VU_PRICE_TIER] = rule.value;
}

/** 当前草稿签名：与 VU_SNAP 相同表示已改回原样。 */
function vuSig(){
  return JSON.stringify({
    rule: VU_RULE_BY, slots: VU_SLOTS_BY, exc: VU_EXC_BY, prices: VU_PRICES,
  });
}

/** 「取消」按钮随改动状态亮 / 灰。 */
function vuPaintPricingCancel(){
  const c = $('vpCancel');
  if(c) c.disabled = vuSig() === VU_SNAP;
}

/** 某型号的六项价格是否全部为空或为 0。 */
function vuTierUnpriced(t){
  const pr = VU_PRICES[t.priceKey] || {};
  return !Object.values(pr).some(v => Number(v) > 0);
}

/** 下拉红点随草稿更新：未定价型号标红点，收起状态下当前型号同样在按钮上标记。 */
function vuPaintTierDots(){
  const miss = pricingMissingKeys();
  const menu = $('vpTierMenu');
  if(menu) for(const b of menu.querySelectorAll('[data-vp-tier]')){
    const t = VU_TIERS.find(x => x.id === b.dataset.vpTier);
    if(!t) continue;
    const unpriced = miss.has(t.priceKey) && vuTierUnpriced(t);
    const dot = b.querySelector('.navred');
    if(unpriced && !dot){
      const s = document.createElement('span');
      s.className = 'navred';
      b.appendChild(s);
    }else if(!unpriced && dot){
      dot.remove();
    }
  }
  // 收起状态下同样显示：存在未定价型号时整框标红；
  // 当前型号未定价时按钮上补充红点。
  const btn = $('vpTier');
  if(!btn) return;
  const anyWarn = miss.size > 0;
  btn.classList.toggle('warn', anyWarn);
  btn.title = anyWarn ? '存在未配置定价规则的模型，点击查看。' : '选择型号';
  const cur = VU_TIERS.find(x => x.id === VU_PRICE_TIER);
  const unpriced = !!cur && miss.has(cur.priceKey) && vuTierUnpriced(cur);
  const dot = btn.querySelector('.navred');
  if(unpriced && !dot){
    const s = document.createElement('span');
    s.className = 'navred';
    s.title = '该模型尚未配置定价规则。';
    btn.insertBefore(s, btn.querySelector('svg'));
  }else if(!unpriced && dot){
    dot.remove();
  }
}

/** 当前草稿不可保存的原因；空串表示可以保存。 */
function vuSaveIssue(){
  if(VU_TIER_EMPTY) return '模型库为空，无法保存定价规则。';
  const key = VU_PRICE_TIER;
  const rule = VU_RULE_BY[key] || 'none';
  const pr = VU_PRICES[key] || {};
  const need = ['hitOff', 'missOff', 'outOff'];
  if(rule !== 'none') need.push('hitPeak', 'missPeak', 'outPeak');
  for(const f of need){
    if(pr[f] === undefined || pr[f] === null || pr[f] === '') return '存在未填写的单价';
  }
  for(const f of need){ if(Number(pr[f]) === 0) return '单价不得为 0'; }
  if(rule !== 'none' && !(VU_SLOTS_BY[key] || []).length) return '未配置高峰时段';
  for(const e of (VU_EXC_BY[key] || [])){
    if(e && e.from && e.to && e.from > e.to) return '例外日期起始时间不得晚于结束时间';
  }
  return '';
}

let VU_TIP_TEXT = '';
/** 保存按钮下方的原因气泡（悬停时显示）。 */
function vuTipShow(text){
  const btn = $('vpSave');
  if(!btn || !text) return;
  if(text === VU_TIP_TEXT) return;
  let tip = $('vpSaveTip');
  if(!tip){
    tip = document.createElement('div');
    tip.id = 'vpSaveTip';
    tip.className = 'vp-savetip';
    document.body.appendChild(tip);
  }
  const r = btn.getBoundingClientRect();
  tip.style.right = Math.max(10, window.innerWidth - r.right) + 'px';
  tip.style.top = (r.bottom + 8) + 'px';
  tip.textContent = text;
  tip.classList.remove('on');
  VU_TIP_TEXT = text;
}
/** disabled 按钮不派发鼠标事件，因此在工具栏上按坐标判断悬停状态。 */
function vuTipHover(e){
  const tip = $('vpSaveTip'), btn = $('vpSave');
  if(!tip || !btn || !VU_TIP_TEXT) return;
  const r = btn.getBoundingClientRect();
  const on = e.clientX >= r.left && e.clientX <= r.right
    && e.clientY >= r.top && e.clientY <= r.bottom;
  tip.classList.toggle('on', on);
}
function vuTipHide(){
  const tip = $('vpSaveTip');
  if(tip) tip.classList.remove('on');
  VU_TIP_TEXT = '';
}

/** 任何改动后调用：有改动时按钮亮起并显示提示，改回原样时恢复置灰。 */
function vuDirty(){
  if(!VU_GATE) return;
  vuStash();
  vuPaintTierDots();
  const dirty = vuSig() !== VU_SNAP;
  if(dirty) VU_GATE.touch(); else VU_GATE.idle();
  // 有改动但必填项未齐：按钮置灰，气泡说明原因。
  const issue = dirty ? vuSaveIssue() : '';
  if(issue){
    VU_GATE.btn.disabled = true;
    VU_GATE.btn.classList.remove('dirty');
    vuTipShow(issue);
  }else{
    vuTipHide();
  }
  vuPaintPricingCancel();
}

// 三种规则的说明文案。
const VU_RULE_TEXT = {
  none:     '未启用高峰期计价，全天按统一单价计费。',
  workday:  '周一至周五按指定时段区分高峰与空闲，休息日全天空闲。',
  all_days: '每天按指定时段区分高峰与空闲。',
};

/** 按当前草稿更新 2 / 3 / 4 节的显隐与文案（不重绘输入框，避免失焦）。 */
function vuPaintPricingView(){
  const noModel = VU_TIER_EMPTY;
  const rule = vuRule();
  const peakOn = !noModel && rule !== 'none';
  const hint = $('vpRuleHint');
  if(hint) hint.textContent = noModel
    ? '添加模型后可配置高峰时段与计价规则。'
    : (VU_RULE_TEXT[rule] || VU_RULE_TEXT.none);
  const sel = $('vpPeakRule');
  if(sel) sel.disabled = noModel;
  const wrap = $('vpSlotWrap');
  if(wrap) wrap.hidden = !peakOn;
  const exc = $('vpExcWrap');
  if(exc) exc.hidden = !peakOn;
  const sh = $('vpSlotsHint');
  if(sh) sh.textContent = rule === 'workday'
    ? '工作日高峰时段（其余时间及休息日为空闲时段）：'
    : '每日高峰时段（其余时间为空闲时段）：';
  const title = $('vpPriceTitle');
  if(title) title.textContent = peakOn ? '4. 阶梯定价（元 / 百万 token）' : '4. 模型定价（元 / 百万 token）';
  const ph = $('vpPriceHint');
  if(ph) ph.textContent = noModel ? '当前暂无已配置模型，请先添加模型。' : '';
  const bodyEl = $('vpBody');
  if(bodyEl){
    bodyEl.querySelectorAll('.vp-base-label').forEach(el => {
      el.textContent = peakOn ? '空闲时段（元）' : '统一单价（元）';
    });
    bodyEl.querySelectorAll('.vp-peak').forEach(el => { el.hidden = !peakOn; });
    bodyEl.querySelectorAll('[data-vp-price]').forEach(el => { el.disabled = noModel; });
  }
  const add = $('vpAddSlot');
  if(add) add.disabled = noModel;
  vuRenderSlots();
  vuRenderExceptions();
}

function vuRenderPricingBody(){
  const body = $('vpBody');
  if(!body) return;
  vuCloseTimePick();
  const tier = VU_TIERS.find(t => t.id === VU_PRICE_TIER) || VU_TIERS[0];
  if(!tier) return;
  // 读取草稿（VU_*）而非已保存设置，避免切换档位时覆盖其他档位的输入。
  const price = VU_PRICES[tier.priceKey] || {};
  const base = { url: tier.url, model: tier.model };
  const rule = vuRule();
  const noModel = VU_TIER_EMPTY;
  const peakOn = !noModel && rule !== 'none';
  const dis = noModel ? ' disabled' : '';
  const nums = (k, label) => {
    // 新型号未填价时显示空输入框（非 0）。
    const cell = f => price[f] === undefined || price[f] === null ? '' : Number(price[f]) || 0;
    const vOff = cell(k + 'Off'), peak = cell(k + 'Peak');
    return '<div class="vp-price"><b>' + label + '</b><div class="pair">'
      + '<div class="vp-fld"><label class="vp-base-label">空闲时段（元）</label>'
      +   '<input type="number" step="0.0001" min="0" placeholder="未设置" data-vp-price="' + k + 'Off" value="' + vOff + '"' + dis + '></div>'
      + '<div class="vp-fld vp-peak"' + (peakOn ? '' : ' hidden') + '><label>高峰时段（元）</label>'
      +   '<input type="number" step="0.0001" min="0" placeholder="未设置" data-vp-price="' + k + 'Peak" value="' + peak + '"' + dis + '></div>'
      + '</div></div>';
  };
  body.innerHTML =
      '<div class="vp-sec"><h4>1. 基础参数与 API 配置</h4>'
    + '<div class="vp-grid two">'
    +   '<div class="vp-fld"><label>接口地址</label>'
    +     '<input type="text" id="vpBase" value="' + esc(base.url) + '" placeholder="例如：https://api.deepseek.com"' + (noModel ? ' disabled' : ' readonly') + '></div>'
    +   '<div class="vp-fld"><label>模型版本号</label>'
    +     '<input type="text" id="vpModel" value="' + esc(base.model) + '" placeholder="例如：deepseek-flash"' + (noModel ? ' disabled' : ' readonly') + '>'
    +     '<span class="hint" style="color:orange">接口地址与模型版本号请于 [设置 > API密钥 > 我的模型库] 修改</span></div>'
    + '</div></div>'
    + '<div class="vp-sec"><h4>2. 高峰时段与计价规则</h4>'
    + '<div class="vp-fld"><label>高峰计费规则</label>'
    +   '<select id="vpPeakRule"' + dis + '>'
    +     '<option value="none"' + (rule === 'none' ? ' selected' : '') + '>不启用高峰期计价</option>'
    +     '<option value="workday"' + (rule === 'workday' ? ' selected' : '') + '>工作日按时段计价（休息日全天空闲时段）</option>'
    +     '<option value="all_days"' + (rule === 'all_days' ? ' selected' : '') + '>每天按时段计价</option>'
    +   '</select>'
    +   '<span class="hint" id="vpRuleHint"></span></div>'
    + '<div id="vpSlotWrap"' + (peakOn ? '' : ' hidden') + '>'
    +   '<div class="hint" id="vpSlotsHint" style="margin:10px 0 0"></div>'
    +   '<div class="vp-slots" id="vpSlots"></div>'
    +   '<div style="margin-top:8px"><button class="vp-btn mini" id="vpAddSlot"' + dis + '>+ 添加高峰时段</button></div>'
    + '</div>'
    + '</div>'
    + '<div class="vp-sec" id="vpExcWrap"' + (peakOn ? '' : ' hidden') + '>'
    + '<h4>3. 例外日期</h4>'
    + '<p class="hint" style="margin:0 0 6px">例外日期按全天生效且高于常规星期规则：'
    +   '节假日放假选「全天空闲时段」，调休补班选「按工作日时段计费」。</p>'
    + '<div class="vp-slots" id="vpExcs"></div>'
    + '<div style="margin-top:8px"><button class="vp-btn mini" id="vpAddExc">+ 添加例外日期</button></div>'
    + '</div>'
    + '<div class="vp-sec"><h4 id="vpPriceTitle"></h4>'
    + '<div class="vp-grid">'
    +   nums('hit',  '输入 · 缓存命中')
    +   nums('miss', '输入 · 缓存未命中')
    +   nums('out',  '输出')
    + '</div>'
    + '<p class="hint" id="vpPriceHint" style="margin:10px 0 0"></p></div>';

  vuPaintPricingView();
  $('vpPeakRule').onchange = e => {
    VU_RULE_BY[VU_PRICE_TIER] = e.target.value;
    vuDirty();
    vuPaintPricingView();
  };
  $('vpAddSlot').onclick = () => {
    vuCloseTimePick();
    vuSlots().push({ start: '14:00', end: '18:00' });
    vuRenderSlots();
    vuDirty();
  };
  $('vpAddExc').onclick = () => {
    const d = new Date();
    const s = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
      + '-' + String(d.getDate()).padStart(2, '0');
    vuExcs().push({ from: s, to: s, mode: 'off' });
    vuRenderExceptions();
    vuDirty();
  };
  // 空模型库：保存按钮置灰，气泡说明原因。
  if(VU_TIER_EMPTY) vuTipShow('模型库为空，无法保存定价规则。'); else vuTipHide();
  // 气泡仅在悬停保存按钮时显示。
  const bar = $('vpSave') && $('vpSave').parentElement;
  if(bar){
    bar.onmousemove = vuTipHover;
    bar.onmouseleave = () => { const t = $('vpSaveTip'); if(t) t.classList.remove('on'); };
  }
}

// ── 高峰时段的时间选择（滚轮）─────────────────────────
//  同日不跨零点：0 ≤ start ≤ end ≤ 23:59；滚轮线性、不循环、越界钳制。
const VU_WHEEL_ITEM_H = 34;
let VU_TIME_PICK = null;          // { i, f:'start'|'end' }
let VU_TIME_POP = null;

const vuMinToHM = m => String(Math.floor(m / 60)).padStart(2, '0')
  + ':' + String(m % 60).padStart(2, '0');
const vuHMToMin = s => {
  const [h, m] = String(s || '00:00').split(':').map(Number);
  return Math.max(0, Math.min(23 * 60 + 59, (Number(h) || 0) * 60 + (Number(m) || 0)));
};

function vuCloseTimePick(){
  if(VU_TIME_POP) VU_TIME_POP.hidden = true;
  VU_TIME_PICK = null;
}

function vuBuildWheel(col, max){
  col.innerHTML = '<div class="vp-wheel-sp"></div>'
    + Array.from({ length: max + 1 }, (_, v) =>
        '<div class="vp-wheel-cell" data-v="' + v + '">' + String(v).padStart(2, '0') + '</div>').join('')
    + '<div class="vp-wheel-sp"></div>';
  for(const cell of col.querySelectorAll('.vp-wheel-cell')){
    cell.onclick = () => {
      if(cell.classList.contains('dis')) return;
      vuTimePick(col.dataset.role, Number(cell.dataset.v));
    };
  }
  // 滚动到 00 或 23 / 59 时停止，不循环、不越界。
  col.addEventListener('wheel', e => {
    const maxTop = max * VU_WHEEL_ITEM_H;
    if(col.scrollTop <= 0 && e.deltaY < 0){ e.preventDefault(); col.scrollTop = 0; }
    else if(col.scrollTop >= maxTop - 0.5 && e.deltaY > 0){ e.preventDefault(); col.scrollTop = maxTop; }
  }, { passive: false });
  col.addEventListener('scroll', () => {
    if(col.dataset.prog === '1') return;
    clearTimeout(col._t);
    col._t = setTimeout(() => {
      const v = Math.max(0, Math.min(max, Math.round(col.scrollTop / VU_WHEEL_ITEM_H)));
      vuTimePick(col.dataset.role, v);
    }, 80);
  }, { passive: true });
}

function vuTimePopEl(){
  if(VU_TIME_POP) return VU_TIME_POP;
  const el = document.createElement('div');
  el.className = 'vp-timepop';
  el.id = 'vpTimePop';
  el.hidden = true;
  el.innerHTML = '<div class="vp-timehead"><span>时</span><span>分</span></div>'
    + '<div class="vp-timecols">'
    +   '<div class="vp-wheel" id="vpTimeHour" data-role="h"></div>'
    +   '<div class="vp-wheel" id="vpTimeMinute" data-role="m"></div>'
    + '</div>';
  document.body.appendChild(el);
  vuBuildWheel(el.querySelector('#vpTimeHour'), 23);
  vuBuildWheel(el.querySelector('#vpTimeMinute'), 59);
  document.addEventListener('click', e => {
    if(el.hidden) return;
    if(e.target.closest('#vpTimePop') || e.target.closest('[data-vt-i]')) return;
    vuCloseTimePick();
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && !el.hidden) vuCloseTimePick();
  });
  VU_TIME_POP = el;
  return el;
}

/** 滚轮选中值：按当前端点钳制，保证 start ≤ end。 */
function vuTimePick(kind, v){
  if(!VU_TIME_PICK) return;
  const row = vuSlots()[VU_TIME_PICK.i];
  if(!row){ vuCloseTimePick(); return; }
  let s = vuHMToMin(row.start), e = vuHMToMin(row.end);
  if(VU_TIME_PICK.f === 'start'){
    const sm = s % 60;
    s = (kind === 'h' ? v : Math.floor(s / 60)) * 60 + (kind === 'm' ? v : sm);
    if(e < s) e = s;
  }else{
    const em = e % 60;
    e = (kind === 'h' ? v : Math.floor(e / 60)) * 60 + (kind === 'm' ? v : em);
    if(e < s) e = s;
  }
  row.start = vuMinToHM(s);
  row.end = vuMinToHM(e);
  vuRenderSlots();
  vuDirty();
  vuPaintTimePick();
}

function vuPaintTimePick(){
  if(!VU_TIME_PICK || !VU_TIME_POP) return;
  const row = vuSlots()[VU_TIME_PICK.i];
  if(!row){ vuCloseTimePick(); return; }
  const s = vuHMToMin(row.start), e = vuHMToMin(row.end);
  const startOn = VU_TIME_PICK.f === 'start';
  const cur = startOn ? [Math.floor(s / 60), s % 60] : [Math.floor(e / 60), e % 60];
  const endHour = Math.floor(e / 60);
  const disH = v => !startOn && v * 60 + 59 < s;
  const disM = v => !startOn && endHour * 60 + v < s;
  const paintCol = (col, sel, disFn) => {
    for(const cell of col.querySelectorAll('.vp-wheel-cell')){
      const v = Number(cell.dataset.v);
      cell.classList.toggle('dis', disFn(v));
      cell.classList.toggle('on', v === sel);
    }
    col.dataset.prog = '1';
    col.scrollTop = sel * VU_WHEEL_ITEM_H;
    setTimeout(() => { col.dataset.prog = '0'; }, 60);
  };
  paintCol($('vpTimeHour'), cur[0], disH);
  paintCol($('vpTimeMinute'), cur[1], disM);
}

function vuOpenTimePick(btn){
  const i = Number(btn.dataset.vtI), f = btn.dataset.vtF;
  const pop = vuTimePopEl();
  if(!pop.hidden && VU_TIME_PICK && VU_TIME_PICK.i === i && VU_TIME_PICK.f === f){
    vuCloseTimePick();
    return;
  }
  VU_TIME_PICK = { i, f };
  pop.hidden = false;
  const r = btn.getBoundingClientRect();
  const w = 168, h = 274;
  const left = Math.max(10, Math.min(r.left, window.innerWidth - w - 10));
  let top = r.bottom + 6;
  if(top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 6);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  vuPaintTimePick();
}

function vuRenderSlots(){
  const box = $('vpSlots');
  if(!box) return;
  const slots = vuSlots();
  const timeBtn = (i, f, val) =>
      '<button type="button" class="vp-timebtn" data-vt-i="' + i + '" data-vt-f="' + f + '">'
    + '<span>' + esc(val) + '</span>'
    + '<svg class="icon sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">'
    +   '<circle cx="12" cy="12" r="9"></circle>'
    +   '<path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2"></path></svg>'
    + '</button>';
  box.innerHTML = slots.map((s, i) =>
      '<div class="vp-slot"><span>时段 ' + (i + 1) + '</span>'
    + timeBtn(i, 'start', s.start)
    + '<span>至</span>'
    + timeBtn(i, 'end', s.end)
    + '<button class="del" data-vp-del="' + i + '" title="删除">✕</button></div>').join('');
  for(const b of box.querySelectorAll('[data-vt-i]')){
    b.onclick = () => vuOpenTimePick(b);
  }
  for(const b of box.querySelectorAll('[data-vp-del]')){
    b.onclick = () => {
      vuCloseTimePick();
      slots.splice(Number(b.dataset.vpDel), 1);
      vuRenderSlots();
      vuDirty();
    };
  }
}

function vuRenderExceptions(){
  const box = $('vpExcs');
  if(!box) return;
  vuHidePick();
  const excs = vuExcs();
  // 日期单元格使用项目自绘的单日日历（与「运行日志」同一画法），
  // 不使用原生 <input type="date">。
  // 「从」不得早于今天，「至」不得早于「从」与今天。
  const today = ymd(new Date());
  const dateCell = (i, f, val, row) => {
    const shift = dir => {
      const d = new Date(String(val || '') + 'T00:00:00');
      d.setDate(d.getDate() + dir);
      return ymd(d);
    };
    const lower = f === 'to' && row && row.from && row.from > today ? row.from : today;
    const noMinus = !!val && shift(-1) < lower;
    return '<span class="daynav daypick">'
      +   '<button class="datefield-step" type="button" data-vpstep="' + i + '" data-vpf="' + f + '" data-dir="-1" title="前一天"' + (noMinus ? ' disabled' : '') + '>‹</button>'
      +   '<button class="datefield daybtn" type="button" data-vpday="' + i + '" data-vpf="' + f + '">'
      +     esc(String(val || '').replace(/-/g, '/')) + '</button>'
      +   '<button class="datefield-step" type="button" data-vpstep="' + i + '" data-vpf="' + f + '" data-dir="1" title="后一天">›</button>'
      + '</span>';
  };
  box.innerHTML = excs.map((e, i) =>
      '<div class="vp-slot"><span>从</span>' + dateCell(i, 'from', e.from, e)
    + '<span>至</span>' + dateCell(i, 'to', e.to, e)
    + '<select data-vp-exc="' + i + '" data-f="mode">'
    +   '<option value="off"' + (e.mode !== 'peak' ? ' selected' : '') + '>全天空闲时段</option>'
    +   '<option value="peak"' + (e.mode === 'peak' ? ' selected' : '') + '>按工作日时段计费</option>'
    + '</select>'
    + '<button class="del" data-vp-excdel="' + i + '" title="删除">✕</button></div>').join('');
  for(const i of box.querySelectorAll('[data-vp-exc]')){
    i.onchange = () => { excs[Number(i.dataset.vpExc)][i.dataset.f] = i.value; vuDirty(); };
  }
  for(const b of box.querySelectorAll('[data-vp-excdel]')){
    b.onclick = () => { excs.splice(Number(b.dataset.vpExcdel), 1); vuRenderExceptions(); vuDirty(); };
  }
}

/* ── 例外日期选日 ──────────────────────────────────────
 * 与时间线顶栏同一画法（calPopHtml）。
 * 不限可选日期：节假日与调休日期通常没有任何记录。
 */
function vuHidePick(){
  const pop = $('vpCalPop');
  if(pop) pop.hidden = true;
  VU_EXC_PICK.i = -1;
}

function vuOpenExcPick(btn){
  const pop = $('vpCalPop');
  if(!pop) return;
  const i = Number(btn.dataset.vpday), f = btn.dataset.vpf;
  // 再次点击同一按钮时收起
  if(!pop.hidden && VU_EXC_PICK.i === i && VU_EXC_PICK.f === f){ vuHidePick(); return; }
  VU_EXC_PICK.i = i; VU_EXC_PICK.f = f;
  // 日历仅允许今天及以后；已有值在过去时打开停在今天所在月，
  // 避免整月不可选。「至」从「从」所在月开始。
  const today = ymd(new Date());
  const cur0 = (vuExcs()[i] || {})[f] || '';
  let anchor = cur0 && cur0 >= today ? cur0 : today;
  if(f === 'to'){
    const from = (vuExcs()[i] || {}).from || '';
    if(from > anchor) anchor = from;
  }
  VU_EXC_PICK.month = anchor.slice(0, 7) + '-01';
  pop.hidden = false;
  // 固定于按钮下方；空间不足时翻到上方（日历宽 302、高约 340）。
  const r = btn.getBoundingClientRect(), w = 302, h = 342;
  const left = Math.max(10, Math.min(r.left, window.innerWidth - w - 10));
  let top = r.bottom + 6;
  if(top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 6);
  pop.style.cssText = 'position:fixed; left:' + left + 'px; top:' + top + 'px; right:auto; z-index:130';
  vuRenderPick();
}

function vuRenderPick(){
  const pop = $('vpCalPop');
  if(!pop || VU_EXC_PICK.i < 0) return;
  const [y, m] = VU_EXC_PICK.month.split('-').map(Number);
  const cur = vuExcs()[VU_EXC_PICK.i] || {};
  const sel = cur[VU_EXC_PICK.f] || '';
  // 「从」可选今天及以后；「至」仅可选「从」及以后，且整体不早于今天。
  // from ≤ to 由 vuExcSet 在选定后自动纠正另一端。
  const today = ymd(new Date());
  const from = cur.from || '';
  const lower = VU_EXC_PICK.f === 'to' && from > today ? from : today;
  const allow = new Set();
  {
    const first = new Date(y, m - 1, 1);
    const start = new Date(first.getFullYear(), first.getMonth(),
      1 - ((first.getDay() + 6) % 7));
    for(let k = 0; k < 42; k++){
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + k);
      const ds = ymd(d);
      if(ds >= lower) allow.add(ds);
    }
  }
  pop.innerHTML = calPopHtml({
    y, m, selected: sel, allow,
    hint: sel && sel >= today ? '当前：' + sel + '　点一天替换' : '点一天选择',
    dayAttr: 'vpcalday', actAttr: 'vpcal',
    foot: '<button data-vpcal="cancel">关闭</button>',
  });
}

/**
 * 设置某一端为 v，并保证 from ≤ to。
 * 修改「从」超过「至」时，将「至」调整至同一天；修改「至」早于「从」时，将「从」调整至同一天。
 * 服务端会丢弃 from > to 的条目（settings.mjs 的 mergePricing），
 * 界面必须阻止该情况，否则保存后条目会静默消失。
 */
function vuExcSet(i, f, v){
  const row = vuExcs()[i];
  if(!row) return;
  row[f] = v;
  if(f === 'from' && row.to && row.from > row.to) row.to = v;
  if(f === 'to' && row.from && row.to < row.from) row.from = v;
}

/** 弹窗点击处理：打开日历、选择日期、翻月与关闭日历；其他点击不处理。 */
function vuPickClick(e){
  const step = e.target.closest('[data-vpstep]');
  if(step && !step.disabled){
    const i = Number(step.dataset.vpstep), f = step.dataset.vpf;
    const cur = (vuExcs()[i] || {})[f] || ymd(new Date());
    const t = new Date(cur + 'T00:00:00');
    t.setDate(t.getDate() + Number(step.dataset.dir));
    vuExcSet(i, f, ymd(t));
    vuHidePick();
    vuRenderExceptions();
    vuDirty();
    return;
  }
  const btn = e.target.closest('[data-vpday]');
  if(btn){ vuOpenExcPick(btn); return; }
  const day = e.target.closest('[data-vpcalday]');
  if(day && !day.classList.contains('disabled') && VU_EXC_PICK.i >= 0){
    vuExcSet(VU_EXC_PICK.i, VU_EXC_PICK.f, day.dataset.vpcalday);
    vuHidePick();
    vuRenderExceptions();          // 两端可能同时变化，整行重绘
    vuDirty();
    return;
  }
  const act = e.target.closest('[data-vpcal]');
  if(!act) return;
  const a = act.dataset.vpcal;
  if(a === 'prev' || a === 'next'){
    let [y2, m2] = VU_EXC_PICK.month.split('-').map(Number);
    m2 += a === 'next' ? 1 : -1;
    if(m2 === 0){ m2 = 12; y2--; } else if(m2 === 13){ m2 = 1; y2++; }
    VU_EXC_PICK.month = y2 + '-' + pad2(m2) + '-01';
    vuRenderPick();
  } else if(a === 'today'){
    if(VU_EXC_PICK.i >= 0){
      vuExcSet(VU_EXC_PICK.i, VU_EXC_PICK.f, ymd(new Date()));
      vuHidePick();
      vuRenderExceptions();
      vuDirty();
    }
  } else if(a === 'cancel' || a === 'close'){
    vuHidePick();
  }
}

/** 取消：丢弃未保存草稿，恢复已保存值。 */
async function vuPricingCancel(){
  VU_PRICING_READY = false;
  try{ SETTINGS = await getJson('/api/settings'); }catch{ /* 获取失败时按现有设置重建 */ }
  await renderV2Usage();
  amToast('已放弃未保存的改动');
}

async function vuSavePricing(){
  vuStash();
  // 模型库为空、单价未填或为 0、未配置时段、例外起止颠倒时不允许保存；
  // 按钮已在 vuDirty 中置灰，此处兜底并说明原因。
  const issue = vuSaveIssue();
  if(issue){ vuTipShow(issue); return; }
  const models = {};
  // 接口地址与版本号只读；规则与价格按型号键存储。
  for(const t of VU_TIERS){
    models[t.priceKey] = {
      ...(VU_PRICES[t.priceKey] || {}),
      peakRule: VU_RULE_BY[t.priceKey] || 'none',
      peakSlots: (VU_SLOTS_BY[t.priceKey] || []).slice(),
      exceptions: (VU_EXC_BY[t.priceKey] || [])
        .map(e => ({ from: e.from, to: e.to, mode: e.mode === 'peak' ? 'peak' : 'off' })),
    };
  }
  const pricing = {
    // 旧的 text / vision 两档价格原样保留，作为未单列型号的兜底。
    text:   { ...(VU_FALLBACK.text || {}) },
    vision: { ...(VU_FALLBACK.vision || {}) },
    // 按型号存储的价格与规则，key = name|url。
    models,
  };
  const body = { pricing };
  $('vpSave').disabled = true;             // 保存期间禁用，失败时由 gate.fail 恢复
  // 兜底校验：任何路径产生的非法区间都不得提交（服务端会静默丢弃该条目）。
  let badTier = null, badExc = -1;
  for(const t of VU_TIERS){
    const i = (VU_EXC_BY[t.priceKey] || []).findIndex(e => e && e.from && e.to && e.from > e.to);
    if(i >= 0){ badTier = t; badExc = i; break; }
  }
  if(badExc >= 0){
    VU_GATE.fail('「' + (badTier.model || badTier.label) + '」例外日期第 '
      + (badExc + 1) + ' 条的「从」晚于「至」，请改一下');
    return;
  }
  try{
    SETTINGS = await getJson('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    USAGE = await ensureUsage(0);
    VU_SNAP = vuSig();
    // 先重绘再显示「已保存」：重绘会替换提示节点。
    await renderV2Usage(true);
    // 保存后立即更新侧栏「设置」与「API 密钥」的红点。
    paintPricingBadges();
    if(VU_GATE) VU_GATE.done('已保存');
    if(typeof guideTick === 'function') guideTick();
  }catch(e){
    if(VU_GATE) VU_GATE.fail('保存失败：' + e.message);
    else alert('保存失败：' + e.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  全局状态条：两个总开关的状态，显示在每个页面右上角。
//  点击前往「规则配置 › 黑白名单」修改；每 10 秒同步一次。
// ═══════════════════════════════════════════════════════════════════════
let _gctl = { observeOn: true, maskOn: true };

async function refreshGlobalState(){
  const el = $('gstate');
  if(!el) return;
  try{
    const c = await getJson('/api/controls');
    if(c && typeof c.observeOn === 'boolean') _gctl = c;
  }catch{ /* 服务不可用：保持上次状态 */ }
  const { observeOn, maskOn } = _gctl;
  el.classList.remove('on', 'record', 'off');
  if(!observeOn){
    el.classList.add('off');
    el.querySelector('.txt').textContent = '休眠';
  } else if(!maskOn){
    el.classList.add('record');
    el.querySelector('.txt').textContent = '仅记录';
  } else {
    el.classList.add('on');
    el.querySelector('.txt').textContent = '全功能';
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  /v2「设置」，四个子页签：
//    · API 密钥   —— 模型路由与绑定；
//    · 运行模式   —— 全功能 / 仅记录 / 休眠；
//    · 系统启动   —— 开机自动运行 / 手动开启；
//    · 外观       —— 字号缩放。
//  判块参数位于隐藏层（shared/advanced.json），专注目标位于「规则配置 › 专注目标」。
// ═══════════════════════════════════════════════════════════════════════
const V2_SET_TAB = { cur: 'switches' };

/** 按现有状态绘制启动卡片（乐观更新使用，不重新拉取数据）。 */
function drawV2SetTab(){
  const cur = V2_SET_TAB.cur;
  if(cur === 'startup' && $('v2setStartup')){
    $('v2setStartup').innerHTML = startupCardHtml(setState.want, setState.systemOn);
    if(setState.pending) sysRingStart();   // 重绘后继续推进进度环
  }
}

async function renderV2Settings(tab){
  if(tab) V2_SET_TAB.cur = tab;
  paintPricingBadges();
  const cur = V2_SET_TAB.cur;
  const tabs = $('setTabs');
  if(tabs) for(const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.st === cur);
  for(const [k, id] of [['switches', 'v2setSwitches'], ['api', 'v2setApi'],
                        ['startup', 'v2setStartup'], ['appearance', 'v2setAppearance'],
                        ['about', 'v2setAbout']]){
    const el = $(id);
    if(el) el.hidden = k !== cur;
  }

  // 运行模式：三张模式卡与扩展同步条。
  if(cur === 'switches'){
    try{
      SETTINGS = await getJson('/api/settings');
      $('v2setSwitches').innerHTML = switchesHtml(SETTINGS);
      wireSwitches();
    }catch(e){
      $('v2setSwitches').innerHTML = '<div class="v2card"><div class="msg err">'
        + '连不上本地服务：' + esc(e.message) + '</div></div>';
    }
    return;
  }

  if(cur === 'api'){
    try{
      SETTINGS = await getJson('/api/settings');
      // 整页为模型路由：左槽位、右模型库、拖拽绑定。
      $('v2setApi').innerHTML = apiModelsHtml(SETTINGS);
      wireModelPage();
    }catch(e){
      $('v2setApi').innerHTML = '<div class="v2card"><div class="msg err">'
        + '连不上本地服务：' + esc(e.message) + '</div></div>';
    }
    return;
  }
  if(cur === 'appearance'){
    $('v2setAppearance').innerHTML = appearanceCardHtml();
    wireAppearance();
    return;
  }
  if(cur === 'about'){
    paintAbout();
    return;
  }
  await loadSettingData();
  drawV2SetTab();
}

// ── 关于 Foxus / 更新检查（F3 / F4，2026-12-14）──────────────────────
// 数据来自外壳（main.mjs 的 update:state）；页面在浏览器中打开时 focusShell 不存在，
// 页面按「尚未检查」显示，不发起任何网络请求。
const UPDATE_UI = { snap: null, checking: false };

function fmtUpdateTime(ts){
  if(!ts) return '暂无记录';
  const d = new Date(ts), n = new Date();
  const day0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if(ts >= day0) return '今天 ' + hm;
  if(ts >= day0 - 86400000) return '昨天 ' + hm;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-'
    + String(d.getDate()).padStart(2, '0') + ' ' + hm;
}
function cleanVer(s){ return String(s || '').replace(/^v\s*/i, '').trim(); }
function verGt(a, b){
  const pa = cleanVer(a).split('.').map(Number), pb = cleanVer(b).split('.').map(Number);
  if(pa.length !== 3 || pb.length !== 3 || pa.some(isNaN) || pb.some(isNaN)) return false;
  for(let i = 0; i < 3; i++){ if(pa[i] !== pb[i]) return pa[i] > pb[i]; }
  return false;
}
function updateHasNew(){
  const snap = UPDATE_UI.snap || {};
  const l = snap.last, m = (snap.state || {}).lastManifest;
  if(l && l.ok && l.hasUpdate) return true;
  return !!(m && m.version && verGt(m.version, snap.current));
}
function aboutCardHtml(){
  const snap = UPDATE_UI.snap || {};
  const state = snap.state || {};
  const last = snap.last || null;
  const man = state.lastManifest || null;
  const cur = cleanVer(snap.current) || cleanVer(($('v2verVal') || {}).dataset?.pub);
  let status;
  if(UPDATE_UI.checking) status = 'checking';
  else if(!last) status = 'idle';
  else if(!last.ok) status = 'error';
  else if(last.hasUpdate) status = 'available';
  else status = 'latest';
  const badge = { available: '发现新版本', latest: '已是最新', error: '检查失败',
                  idle: '尚未检查', checking: '检查中' }[status];
  const hasUpdate = status === 'available';
  const latestVal = status === 'latest' ? cur
    : ((last && last.ok && last.latest) || (man && man.version) || '—');
  const dateVal = (last && last.ok && last.date) || (man && man.date) || '—';
  const body = '<div class="abt-rows">'
    +   '<div class="abt-row"><span class="abt-key">当前版本</span><span class="abt-val mono">' + esc(cur || '—') + '</span></div>'
    +   '<div class="abt-row"><span class="abt-key">最新版本</span><span class="abt-val mono' + (hasUpdate ? ' hl' : '') + '">' + esc(latestVal) + '</span></div>'
    +   '<div class="abt-row"><span class="abt-key">发布日期</span><span class="abt-val mono">' + esc(dateVal) + '</span></div>'
    +   '<div class="abt-row"><span class="abt-key">上次检查</span><span class="abt-val">' + esc(fmtUpdateTime(state.lastSuccessAt)) + '</span></div>'
    + '</div>'
    + '<div class="abt-actions">'
    +   '<button type="button" class="' + (hasUpdate ? 'ghost' : 'primary') + '" id="abtCheck"' + (UPDATE_UI.checking ? ' disabled' : '') + '>'
    +     (UPDATE_UI.checking ? '检查中…' : '检查更新') + '</button>'
    +   (hasUpdate ? '<button type="button" class="primary" id="abtDownload">下载更新</button>' : '')
    + '</div>'
    + '<div class="abt-notes">'
    +   '<p>每日 12:00 自动执行版本检查，仅通知更新状态，不执行下载或安装。</p>'
    + '</div>';
  const headRight = '<span class="abt-status ' + status + '">' + badge + '</span>';
  return setShellHtml('关于 Foxus', '', '版本信息与更新检查', body, 'l0', '', headRight);
}
function wireAbout(){
  const ck = $('abtCheck');
  if(ck) ck.onclick = async () => {
    if(UPDATE_UI.checking) return;
    if(!window.focusShell || !window.focusShell.updateCheck){
      paintAbout();
      return;
    }
    UPDATE_UI.checking = true;
    paintAbout();
    try{ await window.focusShell.updateCheck(); }catch{ /* 失败静默，状态以下一次读取为准 */ }
    UPDATE_UI.checking = false;
    await refreshUpdateState();
  };
  const dl = $('abtDownload');
  if(dl) dl.onclick = () => { try{ window.focusShell?.openUpdateDownload?.(); }catch{ /* 忽略 */ } };
}
function paintAbout(){
  if(V2_SET_TAB.cur !== 'about') return;
  const box = $('v2setAbout');
  if(!box) return;
  box.innerHTML = aboutCardHtml();
  wireAbout();
}
function paintUpdateChrome(){
  const has = updateHasNew();
  const tag = $('v2verNew');
  if(tag) tag.hidden = !has;
  const tab = document.querySelector('#setTabs [data-st="about"]');
  if(tab) tab.classList.toggle('has-update', has);
  paintAbout();
  maybeUpdateToast();
}
async function refreshUpdateState(){
  if(!window.focusShell || !window.focusShell.updateState) return;
  try{ UPDATE_UI.snap = await window.focusShell.updateState(); }catch{ return; }
  paintUpdateChrome();
}
function markUpdatePrompted(){
  const latest = (UPDATE_UI.snap && UPDATE_UI.snap.last && UPDATE_UI.snap.last.latest) || '';
  const t = $('updateToast');
  if(t) t.hidden = true;
  if(!latest) return;
  if(UPDATE_UI.snap.state) UPDATE_UI.snap.state.lastPromptedVersion = latest;
  try{ window.focusShell?.updatePrompted?.(latest); }catch{ /* 忽略 */ }
}
function maybeUpdateToast(){
  const t = $('updateToast');
  if(!t) return;
  const snap = UPDATE_UI.snap || {};
  const last = snap.last, state = snap.state || {};
  const latest = (last && last.ok && last.hasUpdate) ? last.latest : '';
  const should = !!latest && !UPDATE_UI.checking && !document.hidden
    && state.lastPromptedVersion !== latest;
  if(should){
    const tx = $('updateToastText');
    if(tx) tx.textContent = '发现新版本 ' + latest;
    t.hidden = false;
  } else {
    t.hidden = true;
  }
}
function goAboutPage(){
  V2_SET_TAB.cur = 'about';
  v2Go('settings');
}

// ── 外观：全局字号 ──────────────────────────────────────
//  字号档位定义于 :root（--t-3/4/5/6/8/9，核心数字 --t-7），整体缩放修改 --t-scale。
//  控制台页面为独立文档（iframe），从同一 localStorage 读取缩放值（见各模板启动片段）；
//  此处修改后重设 iframe src 使其刷新。
const FS_KEY = 'focusFontScale';
// 八档缩放：显示百分比以 0.90 实际字号为 100% 基准，
// 八档为 90/95/100/105/110/115/120/125，
// 对应实际缩放 0.81 / 0.855 / 0.90 / 0.945 / 0.99 / 1.035 / 1.08 / 1.125。
// 读取旧值时吸附到最近档。
const FS_BASE = 0.90;   // 显示 100% 对应的实际缩放
const FS_STEPS = [0.81, 0.855, 0.90, 0.945, 0.99, 1.035, 1.08, 1.125];
const FS_DEFAULT_IDX = 2;
const fsPct = v => Math.round(v / FS_BASE * 100);
function fsIdxOf(v){
  const x = Math.min(FS_STEPS[FS_STEPS.length - 1], Math.max(FS_STEPS[0], Number(v) || FS_STEPS[FS_DEFAULT_IDX]));
  let best = 0;
  for(let i = 1; i < FS_STEPS.length; i++)
    if(Math.abs(FS_STEPS[i] - x) < Math.abs(FS_STEPS[best] - x)) best = i;
  return best;
}
const fsNow = () => {
  let raw = null;
  try { raw = localStorage.getItem(FS_KEY); } catch { /* 读取失败时忽略 */ }
  return FS_STEPS[raw === null ? FS_DEFAULT_IDX : fsIdxOf(raw)];
};
// 基准字号：--t-base 的绝对值，可在外观页修改，存储于本机。
// 缩放滑杆乘于其上；iframe 页面从同一 localStorage 读取（见 partials/font-scale.html）。
const FSB_KEY = 'focusFontBase';
const FSB_DEFAULT = 12;
const FSB_MIN = 10, FSB_MAX = 20;
function fsbNow(){
  let raw = null;
  try { raw = localStorage.getItem(FSB_KEY); } catch { /* 读取失败时忽略 */ }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.min(FSB_MAX, Math.max(FSB_MIN, v)) : FSB_DEFAULT;
}
function reloadIframes(){
  document.querySelectorAll('iframe').forEach(f => {
    const src = f.getAttribute('src');
    if(src) f.setAttribute('src', src);
  });
}
function applyFontBase(v){
  const x = Math.min(FSB_MAX, Math.max(FSB_MIN, Number(v) || FSB_DEFAULT));
  document.documentElement.style.setProperty('--t-base', x + 'px');
  uiSet(FSB_KEY, String(x));
  reloadIframes();
}
function applyFontScale(v){
  const x = Math.min(FS_STEPS[FS_STEPS.length - 1], Math.max(FS_STEPS[0], Number(v) || FS_STEPS[FS_DEFAULT_IDX]));
  document.documentElement.style.setProperty('--t-scale', String(x));
  uiSet(FS_KEY, String(x));
  reloadIframes();
}
function appearanceCardHtml(){
  const idx = fsIdxOf(fsNow());
  const ticks = FS_STEPS.map((v, i) =>
      '<button type="button" class="appear-tick' + (i === idx ? ' on' : '') + '"'
    + ' data-fsidx="' + i + '">' + fsPct(v) + '%</button>').join('');
  return '<div class="appear-col">' + setShellHtml('外观', '',
    '全局调节字号大小，变更即时生效并自动保存',
    '<div class="appear-scalebar"><span>基准字号</span>'
    +   '<span class="appear-basehint">自定义正文字号</span></div>'
    +   '<div class="appear-slot appear-baseslot">'
    +     '<input type="number" class="appear-baseinput" id="fsBaseInput" min="' + FSB_MIN
    +       '" max="' + FSB_MAX + '" step="0.25" value="' + fsbNow() + '" aria-label="基准字号（像素）">'
    +     '<span class="appear-basehint">px · 10–20</span>'
    +   '</div>'
    +   '<div class="appear-scalebar"><span>缩放比例</span></div>'
    +   '<div class="appear-slot">'
    +     '<input type="range" class="appear-range" id="fsSlider" min="0" max="' + (FS_STEPS.length - 1) + '"'
    +       ' step="1" value="' + idx + '" aria-label="界面缩放比例">'
    +     '<div class="appear-ticks" id="fsTicks">' + ticks + '</div>'
    +   '</div>'
    +   '<div class="appear-preview">'
    +     '<div class="appear-meta"><span>字号预览</span></div>'
    +     '<div class="appear-row"><span class="appear-key">核心数字</span><div class="appear-num">04h 32m</div></div>'
    +     '<div class="appear-row"><span class="appear-key">超大标题</span><div class="appear-2xl">今日专注概览</div></div>'
    +     '<div class="appear-row"><span class="appear-key">大标题</span><div class="appear-xl">专注记录与统计</div></div>'
    +     '<div class="appear-row"><span class="appear-key">指标数字</span><div class="appear-kpi">85.6%</div></div>'
    +     '<div class="appear-row"><span class="appear-key">页面标题</span><div class="appear-h1">运行日志 </div></div>'
    +     '<div class="appear-row"><span class="appear-key">小标题</span><div class="appear-h2">自动判定与拦截规则</div></div>'
    +     '<div class="appear-row"><span class="appear-key">正文</span><div class="appear-body">配置内容判定、程序管理及数据保留策略。</div></div>'
    +   '</div>', 'l0')
    + '</div>';
}
function wireAppearance(){
  const sl = $('fsSlider');
  if(!sl) return;
  const set = idx => {
    idx = Math.max(0, Math.min(FS_STEPS.length - 1, Number(idx) || 0));
    applyFontScale(FS_STEPS[idx]);
    sl.value = idx;
    document.querySelectorAll('#fsTicks .appear-tick').forEach(t =>
      t.classList.toggle('on', Number(t.dataset.fsidx) === idx));
  };
  sl.oninput = () => set(Number(sl.value));
  document.querySelectorAll('#fsTicks .appear-tick').forEach(t => {
    t.onclick = () => set(Number(t.dataset.fsidx));
  });
  // 基准字号：输入时即时生效，失焦时归一化并回填。
  const bi = $('fsBaseInput');
  if(bi){
    bi.oninput = () => { if(bi.value !== '') applyFontBase(bi.value); };
    bi.onchange = () => { const v = fsbNow(); applyFontBase(v); bi.value = String(v); };
  }
}

  document.body.classList.add('v2');
  // 启动时应用上次选择的缩放比例与基准字号（设置 › 外观）。
  try {
    document.documentElement.style.setProperty('--t-scale', String(fsNow()));
    document.documentElement.style.setProperty('--t-base', fsbNow() + 'px');
  } catch { /* 忽略 */ }

  // ── 将三项状态移入控制条行内（三行并为两行时移至行尾）
  // #v2status 左侧接「● 实时」，右侧为两条额度；刷新按钮位于整行最右。
  // `/` 不执行该步骤。
  {
    const ctl = $('controls'), quota = $('v2quota');
    const rb = $('refreshBtn');
    if(ctl && rb) ctl.appendChild(rb);
    if(quota) quota.append($('aiTag'));
  }
  // ── 日期控件直接写在控制栏模板中（日视图 / 周视图各一套，按视图显示）──
  // ── /v2「设置」：四个子页签 ──
  // 不再搬入 #settingsPane / #settingBox，该区域的判块参数已按归属拆分。
  $('v2nav').addEventListener('click', e => {
    const b = e.target.closest('button[data-v2]');
    if(b) v2Go(b.dataset.v2);
  });
  $('setTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-st]');
    if(b) renderV2Settings(b.dataset.st);
  });
  // 规则配置 / 日志与记录的子导航
  $('cfgTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-ct]');
    if(!b) return;
    CFG_TAB = b.dataset.ct;
    renderConfigPage();
  });
  $('jrnTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-jt]');
    if(!b) return;
    JRN_TAB = b.dataset.jt;
    // 搜索仅在当前页有效：切换子页时清空
    state.cacheQ = '';
    state.ck2Match = '';
    renderJournalPage();
  });
  // 浅色模式：仅作用于用户界面；控制台页面保持深色（见 CSS 中 body.light 的说明）。
  // 存储于 localStorage：属于显示偏好，不写入 settings.json。
  const applyLight = (on, persist = true) => {
    document.body.classList.toggle('light', !!on);
    const cb = $('v2light');
    if (cb) cb.checked = !!on;
    if (persist) uiSet('fc-light', on ? '1' : '0', true);
    // 开发者维护页打开时按新主题重载 iframe（读取 ?light=1）
    if (on !== undefined && state.v2page === 'dev') v2GoDev(V2_DEV_TAB);
  };
  try { applyLight(localStorage.getItem('fc-light') === '1', false); } catch { /* 读取失败时使用深色 */ }
  $('v2light').addEventListener('change', e => applyLight(e.target.checked));
  // ── 开发者维护模式 ──
  // 进入方式：侧栏底部版本号连续点击 5 次（间隔 <1.5 秒）。进入后：
  //   · 左上角显示 DEV MODE 徽标，侧栏增加「开发者维护」入口；
  //   · 侧栏底部显示「退出开发者模式」，顶栏显示「维护调试模式运行中」；
  //   · 右下角提示「已进入开发者模式」，退出时提示「已退出开发者模式」。
  // 界面状态不落盘：刷新或退出即回到普通界面。
  // 版本号不添加下划线、手型或悬停变色，普通用户仅看到版本文字。
  {
    const ver = $('v2ver');
    if(ver){
      let n = 0, last = 0;
      ver.addEventListener('click', () => {
        if(DEV_MODE) return;
        const now = Date.now();
        n = (now - last < 1500) ? n + 1 : 1;
        last = now;
        // 不提供任何可见反馈（不显示连击计数）。
        if(n >= 5){ n = 0; enterDevMode(); }
      });
      // 普通用户单击版本行进入「设置 › 关于」；连续点击 5 下仍进入开发者模式。
      ver.addEventListener('click', () => {
        if(DEV_MODE) return;
        goAboutPage();
      });
    }
    const ex = $('v2exitDev');
    if(ex) ex.addEventListener('click', exitDevMode);
    // 外壳收起主窗口时页面未卸载，DEV_MODE 仍在内存中：
    // 主动退出开发者模式并写入 panelDev = false。
    try{
      if(window.focusShell && window.focusShell.onHidden){
        window.focusShell.onHidden(() => { if(DEV_MODE) exitDevMode(); });
      }
    }catch(e){ /* 纯浏览器环境中不存在该桥 */ }
    const dtabs = $('v2dtabs');
    if(dtabs) dtabs.addEventListener('click', e => {
      const b = e.target.closest('button[data-d]');
      if(b) v2GoDev(b.dataset.d);
    });
  }

// ── 启动 ────────────────────────────────────────────────────────────
$('builtAt').textContent = '页面载入于 ' + window.__PAGE_BUILT__;

// URL 参数用于直接打开指定日期或密度：
//   ?day=2026-09-24&density=0.6
// 必须在 refresh() 之前设置 state.day。
const qs = new URLSearchParams(location.search);
// 带 ?day= 打开时将日期固定（dayPinned），避免跨零点后被自动切换。
if(qs.get('day')){ state.day = qs.get('day'); state.dayPinned = true; }
{
  // 两条密度分别从 localStorage 读取：有值则沿用，否则使用默认值。
  state.density = readDensity(DENS_KEY.day, 60, 20, 120);
  state.weekDensity = readDensity(DENS_KEY.week, 40, 20, 150);
  // URL 的 ?density= 优先于存储值（兼容旧链接）。
  const d = Number(qs.get('density'));
  if(Number.isFinite(d) && d > 0) state.density = d < 20 ? Math.round(d * 61) : Math.min(120, Math.max(20, d));
}

fitHeader();
render();
refresh();
loadSettings();     // 读取设置（门槛依赖该数据）
$('dayDensity').value = String(state.density);
$('weekDensity').value = String(state.weekDensity);
paintDensity($('dayDensity'));
paintDensity($('weekDensity'));
$('dayDenTag').textContent = state.density + 'px/h';
$('weekDenTag').textContent = state.weekDensity + 'px/h';
// 刷新后回到原页面；旧链接中的 #settings 同样识别。
{
  const h = location.hash.replace(/^#/, '');
  // 新外壳：hash 认得出就进那一页，否则默认时间线（状态也要走 v2Go 才完整）
  v2Go(V2_TITLES[h] ? h : 'timeline');
}
// 更新检查状态与首次提示（F3 / F4）
{
  const tv = $('updateToastView'), tc = $('updateToastClose');
  if(tv) tv.onclick = () => { markUpdatePrompted(); goAboutPage(); };
  if(tc) tc.onclick = () => { markUpdatePrompted(); };
  document.addEventListener('visibilitychange', maybeUpdateToast);
  refreshUpdateState();
}

// 全局状态条：每页右上角的总开关状态
refreshGlobalState();
setInterval(refreshGlobalState, 10000);
{
  const gs = $('gstate');
  if(gs) gs.onclick = () => {
    // 点击胶囊定位到「设置 › 运行模式」
    V2_SET_TAB.cur = 'switches';
    v2Go('settings');
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  新手引导（按设计稿 v10）
//  · 浮窗五步串行，状态仅取自系统数据（/api/settings、/api/browser-status）。
//  · 小手（白色黑边 SVG）指向当前步骤的控件；第 1 步绑定为拖拽轨迹动画。
//  · 未填输入框红框闪烁；定价页自动切到第一个未填价型号并标记「未填价」。
//  · 深浅两套外观均使用 tokens.css 变量。
// ═══════════════════════════════════════════════════════════════════════
const GUIDE_SLOTS = ['browser', 'desktop', 'summarizer', 'judge'];
const GUIDE_SLOT_NAME = {
  browser: 'Browser Observer', desktop: 'Desktop Observer',
  summarizer: 'Day Summarizer', judge: 'Judge',
};
let GUIDE_STATE = null;
let GUIDE_OPEN = false;          // 浮窗是否展开
// 未完成前刷新页面时浮窗保持展开（手动收起过则保持收起）。
const GUIDE_OPEN_KEY = 'fc-guide-open';
let GUIDE_ACTIVATED = false;     // 用户点击过入口：停止脉冲，小手开始工作
let GUIDE_PREV_ALL = null;       // 用于「刚完成」时弹出气泡
let _guideSig = '';
let _guideHlSig = '';             // 用于「状态有进展时撤销跳转高亮」
let _guideHandRaf = 0;

// 走完记录：用于判断是否「走过一遍」，控制指南针脉冲、顶栏胶囊与首次横幅；
// 完成气泡不受限制，每次走完均弹出。
const GUIDE_DONE_KEY = 'fc-guide-done2';
function guideDoneOnce(){
  try{ return localStorage.getItem(GUIDE_DONE_KEY) === '1'; }
  catch{ return false; }
}
function markGuideDoneOnce(){
  uiSet(GUIDE_DONE_KEY, '1', true);
}
// 预览放行：网址带 ?guideSkip=3 或 ?guideSkip=3,4 时，对应步骤视为已完成，
// 用于预览环境中扩展连接其他服务、第 3 步无法真实完成的场景。
// 参数写入 localStorage 后持续生效；?guideSkip=0 清除。
const GUIDE_SKIP_KEY = 'fc-guide-skip';
function guideSkipMap(){
  try{
    const a = JSON.parse(localStorage.getItem(GUIDE_SKIP_KEY) || '[]');
    const o = {};
    if(Array.isArray(a)) for(const n of a) o[Number(n)] = 1;
    return o;
  }catch{ return {}; }
}
/** 「一行一个进程名」→ 小写、去除 .exe（与 settings.mjs 的 parseNameList 同一口径）。 */
function guideAppList(text){
  return String(text || '').split(/[\s,，]+/).map(x => x.trim().toLowerCase()
    .replace(/\.exe$/, '')).filter(Boolean);
}
/** 型号是否已定价：未命中与输出单价均须大于 0。 */
function guideTierPriced(t){
  if(!t) return false;
  const p = (typeof VU_PRICES === 'object' && VU_PRICES[t.priceKey]) || {};
  return Number(p.missOff) > 0 && Number(p.outOff) > 0;
}

/**
 * 现算五步状态。数据获取失败时一律按未完成处理。
 */
async function guideState(){
  let s = null, b = null;
  try{ s = await getJson('/api/settings'); }catch{ /* 服务未运行 */ }
  try{ b = await getJson('/api/browser-status'); }catch{ /* 旧服务无此接口 */ }

  const pool = (s && s.modelPool) || [];
  const slots = (s && s.modelSlots) || {};
  const bound = GUIDE_SLOTS.map(k => pool.find(m => m && m.id === slots[k]) || null);
  const boundMap = {};
  GUIDE_SLOTS.forEach((k, i) => { boundMap[k] = !!(bound[i] && bound[i].keySet && !bound[i].invalid); });
  // 旧配置兼容：模型池为空但三套旧字段均有密钥时不要求重新绑定。
  const legacy = !pool.length && !!(s && s.aiKeySet && s.winKeySet && s.mlKeySet);
  const textModels = pool.filter(m => m && m.type !== 'vision');
  const visionModels = pool.filter(m => m && m.type === 'vision');
  const allBound = bound.every(m => m && m.keySet && !m.invalid);
  const allPriced = allBound && bound.every(m => {
    if(!m) return false;
    const t = ((s.pricing && s.pricing.models) || {})[(m.name || '') + '|' + (m.url || '')];
    return !!t && Number(t.missOff) > 0 && Number(t.outOff) > 0;
  });
  const subs = legacy
    ? { addText: true, addVision: true, bind: true, price: true }
    : {
        addText: textModels.length > 0,
        addVision: visionModels.length > 0,
        bind: allBound,
        price: allPriced,
      };
  const modelDone = subs.addText && subs.addVision && subs.bind && subs.price;

  const goalDone = !!(s && String(s.focusGoal || '').trim());

  const pullers = (b && b.pullers && typeof b.pullers === 'object') ? b.pullers : {};
  const families = Object.keys(pullers).filter(k => Number(pullers[k]) > 0);
  const SKIP = guideSkipMap();
  const extDone = !!SKIP[3] || families.length > 0 || Number(b && b.lastPull) > 0;

  const apps = guideAppList(s && s.browserApps);
  // 第 4 步只要求「托管了至少一个浏览器」：托管数量为 0 才算缺口（2026-12-14 用户定）。
  // 原判据要求「有心跳的家族都在托管列表里」，只托管一个浏览器时会误报缺口。
  const browserDone = !!SKIP[4] || (extDone && apps.length > 0);

  const fullDone = !!SKIP[5] || !!(s && s.observeOn !== false && s.maskOn !== false);

  const items = [
    { key: 'model',   n: 1, done: modelDone },
    { key: 'goal',    n: 2, done: goalDone },
    { key: 'ext',     n: 3, done: extDone },
    { key: 'browser', n: 4, done: browserDone },
    { key: 'full',    n: 5, done: fullDone },
  ];
  const active = !subs.addText ? 'apiAddText'
    : !subs.addVision ? 'apiAddVision'
    : !subs.bind ? 'apiBind'
    : !subs.price ? 'pricing'
    : !goalDone ? 'goal'
    : !extDone ? 'sync'
    : !browserDone ? 'lists'
    : !fullDone ? 'full' : '';
  // 计数仅统计从第 1 步起连续完成的前缀；未解锁步骤即使数据满足也不计入。
  let streak = 0;
  for(const it of items){ if(!it.done) break; streak++; }
  return { items, subs, boundMap, active, doneCount: streak,
           all: items.every(x => x.done),
           // 真实运行模式（不受 ?guideSkip 影响），用于缺口自动休眠
           observeOn: s ? s.observeOn !== false : null,
           maskOn: s ? s.maskOn !== false : null,
           // 缺口休眠的来源与恢复目标（服务端持久化）
           sleepCause: s ? String(s.sleepCause || '') : '',
           sleepResumeMode: s ? String(s.sleepResumeMode || '') : '' };
}

// ── 状态渲染（模板固定为五块，此处仅更新类名与胶囊文字）──
function guideSetSub(id, status){
  const el = $(id);
  if(el) el.className = 'sub-item ' + status;
}
function guideSetStep(n, status, pill){
  const block = $('stepBlock' + n);
  const p = $('stepPill' + n);
  if(block) block.className = 'step-block status-' + status;
  if(p){
    p.className = 'state-pill ' + (status === 'done' ? 'done'
      : status === 'warn' ? 'warn'
      : status === 'off' ? 'off'
      : status === 'locked' ? 'locked' : 'todo');
    p.textContent = pill;
  }
}

/**
 * 引导第 3 步的总体状态（2026-12-14 用户定）：
 *   全部启用浏览器有心跳 → 已连接；部分 → 部分未连接；全无心跳但浏览器在运行 → 未连接；
 *   全部未运行 → 浏览器未运行。颜色只表示当前状态，完成度另由 items[2].done 承担。
 */
function extOverallState(){
  const fams = enabledFamilies();
  // 每个浏览器的状态与同步条完全同源：未运行优先，其次已连接，最后未连接。
  // 胶囊由这些状态的组合推导，不单独定义（2026-12-14 用户定）。
  const states = fams.map(k => {
    const s = EXT_STAT.byFamily[k] || { connected: false, running: false };
    return !s.running ? 'off' : (s.connected ? 'ok' : 'bad');
  });
  if(states.every(x => x === 'off')) return { status: 'off', pill: '浏览器未运行' };
  if(states.every(x => x === 'ok')) return { status: 'done', pill: '✓ 已连接' };
  const hasBad = states.includes('bad');
  if(hasBad && states.includes('ok')) return { status: 'warn', pill: '部分未连接' };
  if(hasBad) return { status: 'todo', pill: '未连接' };
  // 只剩「已连接 + 未运行」：没有未连接，按已连接处理。
  return { status: 'done', pill: '✓ 已连接' };
}

/** 第 3 步子项里的按浏览器状态列表。 */
function extStatusListHtml(){
  return enabledFamilies().map(k => {
    const s = EXT_STAT.byFamily[k] || { connected: false, running: false, ever: false };
    const name = EXT_FAMILY_NAME[k] || k;
    // 与同步条同一顺序：未运行优先，避免关闭的浏览器仍显示「已连接」。
    if(!s.running) return '<span class="ext-st off">' + name + ' 未运行</span>';
    if(s.connected) return '<span class="ext-st ok">✓ ' + name + ' 已连接</span>';
    if(s.ever) return '<span class="ext-st warn">' + name + ' 当前未连接</span>';
    return '<span class="ext-st bad">' + name + ' 从未连接</span>';
  }).join('');
}

function renderGuide(){
  const S = GUIDE_STATE;
  if(!S) return;
  const d1 = S.subs.addText, d2 = S.subs.addVision, d3 = S.subs.bind, d4 = S.subs.price;
  guideSetSub('sub1_1', d1 ? 'done' : 'todo');
  guideSetSub('sub1_2', d2 ? 'done' : 'todo');
  guideSetSub('sub1_3', d3 ? 'done' : 'todo');
  guideSetSub('sub1_4', d4 ? 'done' : 'todo');

  const m = S.items[0].done, g = S.items[1].done, e = S.items[2].done,
        br = S.items[3].done, f = S.items[4].done;
  guideSetStep(1, m ? 'done' : 'todo', m ? '✓ 已完成' : '未完成');
  guideSetStep(2, !m ? 'locked' : (g ? 'done' : 'todo'), !m ? '未解锁' : (g ? '✓ 已保存' : '未完成'));
  guideSetSub('sub2_1', !m ? 'locked' : (g ? 'done' : 'todo'));
  // 第 3 步胶囊用总体态（2026-12-14 用户定）：已连接 / 部分未连接 / 未连接 / 浏览器未运行。
  // 完成度仍按「曾连接」计算；按浏览器的详细状态在子项列表里显示。
  const extSt = extOverallState();
  guideSetStep(3, !g ? 'locked' : extSt.status, !g ? '未解锁' : extSt.pill);
  guideSetSub('sub3_1', !g ? 'locked' : (e ? 'done' : 'todo'));
  guideSetStep(4, !e ? 'locked' : (br ? 'done' : 'todo'), !e ? '未解锁' : (br ? '✓ 已接管' : '未完成'));
  guideSetSub('sub4_1', !e ? 'locked' : (br ? 'done' : 'todo'));
  guideSetStep(5, !br ? 'locked' : (f ? 'done' : 'todo'), !br ? '未解锁' : (f ? '✓ 运行中' : '未完成'));
  guideSetSub('sub5_1', !br ? 'locked' : (f ? 'done' : 'todo'));
  paintGuideChrome();
}

/** 核心缺口：仅统计导致判定 / 拦截链路无法运行的配置缺失。
 * 第 5 步运行模式为用户主动选择，不计入缺口。 */
function guideGapInfo(){
  const S = GUIDE_STATE;
  if(!S) return null;
  if(!S.subs.addText) return { desc: '未添加文本模型', go: 'apiAddText' };
  if(!S.subs.addVision) return { desc: '未添加识图模型', go: 'apiAddVision' };
  if(!S.subs.bind) return { desc: '节点绑定未完成', go: 'apiBind' };
  if(!S.subs.price) return { desc: '存在未定价模型', go: 'pricing' };
  if(!S.items[1].done) return { desc: '未设置专注目标', go: 'goal' };
  if(!S.items[2].done) return { desc: '浏览器扩展未连接', go: 'sync' };
  if(!S.items[3].done) return { desc: '未设置浏览器接管选项', go: 'lists' };
  return null;
}

/** 顶栏缺口胶囊与首页横幅脉冲；侧栏指南针仅为入口，不承担缺口提醒。 */
function paintGuideChrome(){
  // 新手引导第 3 步：显示服务端算出的扩展真实目录，不再让用户自己拼安装路径。
  const extDirEl = $('extDirPath');
  const extDir = UI_BOOT && UI_BOOT.extensionDir;
  if(extDirEl && extDir) extDirEl.textContent = extDir;
  // 第 3 步子项：按启用浏览器分别显示连接状态（2026-12-14）。
  const extListEl = $('extStatusList');
  if(extListEl) extListEl.innerHTML = extStatusListHtml();
  const gap = guideGapInfo();
  const doneOnce = guideDoneOnce();
  const pill = $('guideGapPill'), txt = $('guideGapText');
  if(pill && txt){
    // 胶囊仅在走过一遍后显示；时间线页显示休眠卡片时隐藏（同一信息只保留一处）。
    pill.hidden = !gap || !doneOnce || timelineDormantVisible();
    if(gap) txt.textContent = '配置缺口：' + gap.desc;
  }
  const btn = $('v2guideBtn');
  if(btn) btn.classList.toggle('needs-attention', !doneOnce);
  // 全功能卡：前四步存在缺口且当前非全功能时置灰。
  const fullCard = document.querySelector('#v2setSwitches [data-obmode="full"]');
  if(fullCard){
    const locked = !!gap && obModeCur !== 'full';
    fullCard.classList.toggle('is-locked', locked);
    fullCard.setAttribute('aria-disabled', locked ? 'true' : 'false');
  }
}

function showGuideBubble(){
  const b = $('guideBubble');
  if(b) b.hidden = false;
}
function hideGuideBubble(){
  const b = $('guideBubble');
  if(b) b.hidden = true;
}

// ── 小手：tap 指向 / drag 沿贝塞尔轨迹拖拽 ─────────────────────
// syncHand 每 500 毫秒执行一轮。目标未变化时必须直接返回，
// 否则每轮都会取消上一个动画帧并重新开始，拖拽动画将停在起点。
let _guideTapEl = null, _guideDragFrom = null, _guideDragTo = null;
function stopHandAnim(){
  if(_guideHandRaf) cancelAnimationFrame(_guideHandRaf);
  _guideHandRaf = 0;
  _guideTapEl = null; _guideDragFrom = null; _guideDragTo = null;
  const t = $('guideTrack');
  if(t) t.classList.remove('visible');
  document.querySelectorAll('.target-focus-ring').forEach(x => x.classList.remove('target-focus-ring'));
}
function hideHand(){
  stopHandAnim();
  const h = $('guideHand');
  if(h) h.hidden = true;
}
/** 目标位于浮窗内部时先滚动至可视区。 */
function guideEnsureVisible(el){
  const body = $('guideBody'), float = $('guideFloat');
  if(!el || !body || !float || float.classList.contains('hidden')) return;
  if(!body.contains(el)) return;
  const br = body.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  if(er.top < br.top + 8) body.scrollTop += (er.top - br.top - 16);
  else if(er.bottom > br.bottom - 8) body.scrollTop += (er.bottom - br.bottom + 16);
}
function pointHandTap(el){
  const h = $('guideHand');
  if(!h) return;
  // 目标未变化时仅更新位置，不重置（否则高亮环每 500 毫秒闪烁一次）。
  if(el && el === _guideTapEl && !h.hidden && h.classList.contains('mode-tap')){
    if(!el.classList.contains('target-focus-ring')) el.classList.add('target-focus-ring');
    const r = el.getBoundingClientRect();
    h.style.transform = 'translate(' + (r.left + r.width * 0.55) + 'px,' + (r.top + r.height * 0.55) + 'px)';
    return;
  }
  stopHandAnim();
  if(!el){ h.hidden = true; return; }
  guideEnsureVisible(el);
  _guideTapEl = el;
  h.classList.remove('mode-drag');
  h.classList.add('mode-tap');
  h.hidden = false;
  el.classList.add('target-focus-ring');
  const r = el.getBoundingClientRect();
  h.style.transform = 'translate(' + (r.left + r.width * 0.55) + 'px,' + (r.top + r.height * 0.55) + 'px)';
}
function pointHandDrag(fromEl, toEl, label){
  const h = $('guideHand'), track = $('guideTrack'), path = $('guideTrackPath'), lb = $('guideHandLabel');
  if(!h || !track || !path) return;
  // 目标未变化时动画继续（每帧重新读取矩形，位置变化自动跟随）。
  if(fromEl && toEl && fromEl === _guideDragFrom && toEl === _guideDragTo
     && _guideHandRaf && !h.hidden && h.classList.contains('mode-drag')) return;
  stopHandAnim();
  if(!fromEl || !toEl){ h.hidden = true; return; }
  guideEnsureVisible(fromEl);
  guideEnsureVisible(toEl);
  fromEl.classList.add('target-focus-ring');
  toEl.classList.add('target-focus-ring');
  if(lb) lb.textContent = label || '将模型拖拽至此节点';
  h.classList.remove('mode-tap');
  h.classList.add('mode-drag');
  h.hidden = false;
  track.classList.add('visible');
  _guideDragFrom = fromEl; _guideDragTo = toEl;
  const cycle = 2200;
  let start = null;
  const step = ts => {
    if(!start) start = ts;
    const p = ((ts - start) % cycle) / cycle;
    const rf = fromEl.getBoundingClientRect();
    const rt = toEl.getBoundingClientRect();
    if(!rf.width || !rt.width){ _guideHandRaf = requestAnimationFrame(step); return; }
    const sx = rf.left + rf.width * 0.35, sy = rf.top + rf.height * 0.5;
    const ex = rt.left + rt.width * 0.65, ey = rt.top + rt.height * 0.55;
    const cx = (sx + ex) / 2, cy = Math.min(sy, ey) - 24;
    path.setAttribute('d', 'M ' + sx + ' ' + sy + ' Q ' + cx + ' ' + cy + ' ' + ex + ' ' + ey);
    let t = p < 0.15 ? 0 : p > 0.8 ? 1 : ((p - 0.15) / 0.65);
    t = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const inv = 1 - t;
    const x = inv * inv * sx + 2 * inv * t * cx + t * t * ex;
    const y = inv * inv * sy + 2 * inv * t * cy + t * t * ey;
    h.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    _guideHandRaf = requestAnimationFrame(step);
  };
  _guideHandRaf = requestAnimationFrame(step);
}

/** 定价页：切换至第一个未填价型号并展开下拉。 */
function guideUnpricedTier(){
  if(typeof VU_TIERS === 'undefined' || !Array.isArray(VU_TIERS) || !VU_TIERS.length) return null;
  return VU_TIERS.find(t => !guideTierPriced(t)) || null;
}

/** 红框仅做差异更新：全量清除后重新添加会重置闪烁动画。 */
function guidePaintBlinks(wanted){
  const want = wanted.filter(Boolean);
  document.querySelectorAll('.red-input-blink').forEach(el => {
    if(!want.includes(el)) el.classList.remove('red-input-blink');
  });
  for(const el of want){
    if(!el.classList.contains('red-input-blink')) el.classList.add('red-input-blink');
  }
}

/** 每轮根据当前状态确定小手指向。 */
function syncHand(){
  if(!GUIDE_ACTIVATED || !GUIDE_STATE){ guidePaintBlinks([]); return hideHand(); }
  // 走过一遍后浮窗关闭时不再显示小手，缺口仅通过顶栏胶囊提醒；
  // 用户主动打开浮窗时正常显示指引。
  if(guideDoneOnce() && !GUIDE_OPEN){ guidePaintBlinks([]); return hideHand(); }
  const S = GUIDE_STATE;
  const page = state.v2page;
  const subLink = id => {
    const el = $(id);
    const a = el ? el.querySelector('.serif-link') : null;
    // 浮窗关闭时链接不可见，小手改为指向侧栏指南针入口，
    // 避免指向页面左上角（元素 rect 为 0）。
    return (a && GUIDE_OPEN) ? a : $('v2guideBtn');
  };

  // 模型弹窗打开时：空必填框闪烁红框，小手指向「保存」。
  // 该规则与第 1 步完成状态无关。
  const amSave = document.querySelector('#amModal #amSave');
  if(amSave){
    const want = [];
    for(const id of ['amNick', 'amUrl', 'amName', 'amKey']){
      const el = document.getElementById(id);
      if(el && !el.readOnly && !String(el.value).trim()) want.push(el);
    }
    guidePaintBlinks(want);
    return pointHandTap(amSave);
  }
  if(S.all){ guidePaintBlinks([]); return hideHand(); }

  // ── 第 1 步 ──
  if(!S.items[0].done){
    if(page !== 'settings' && page !== 'usage'){
      guidePaintBlinks([]);
      if(!S.subs.addText) return pointHandTap(subLink('sub1_1'));
      if(!S.subs.addVision) return pointHandTap(subLink('sub1_2'));
      if(!S.subs.bind) return pointHandTap(subLink('sub1_3'));
      return pointHandTap(subLink('sub1_4'));
    }
    if(page === 'settings'){
      guidePaintBlinks([]);
      if(V2_SET_TAB.cur !== 'api') return pointHandTap(document.querySelector('#setTabs [data-st="api"]'));
      if(!S.subs.addText) return pointHandTap(document.querySelector('#v2setApi [data-add="text"]'));
      if(!S.subs.addVision) return pointHandTap(document.querySelector('#v2setApi [data-add="vision"]'));
      if(!S.subs.bind){
        for(const slot of GUIDE_SLOTS){
          if(S.boundMap[slot]) continue;
          const type = slot === 'judge' ? 'vision' : 'text';
          const card = document.querySelector('#v2setApi .am-card[data-type="' + type + '"]');
          const drop = document.querySelector('#v2setApi .am-drop[data-slot="' + slot + '"]');
          if(card && drop) return pointHandDrag(card, drop, '拖至 ' + GUIDE_SLOT_NAME[slot]);
        }
      }
      if(!S.subs.price) return pointHandTap(subLink('sub1_4'));
      return hideHand();
    }
    if(page === 'usage'){
      // 尚未切换到「模型定价规则」视图：指向该页签。
      if(!VU_PRICING_MODE){
        guidePaintBlinks([]);
        return pointHandTap(document.querySelector('[data-vu-view="pricing"]'));
      }
      if(!S.subs.price){
        const unpriced = guideUnpricedTier();
        const cur = typeof VU_TIERS !== 'undefined' ? VU_TIERS.find(t => t.id === VU_PRICE_TIER) : null;
        if(unpriced && (!cur || guideTierPriced(cur))){
          // 不自动切换型号，小手指向型号下拉。
          guidePaintBlinks([]);
          return pointHandTap($('vpTier'));
        }
        // 所有未填价格输入标红（命中 / 未命中 / 输出，启用高峰时含高峰列），
        // 高峰计费规则下拉同时标红。
        const want = [];
        document.querySelectorAll('#vpBody [data-vp-price]').forEach(el => {
          if(el.offsetParent === null) return;       // 隐藏的高峰列
          const v = String(el.value).trim();
          if(v === '' || Number(v) <= 0) want.push(el);
        });
        if(want.length){
          const rule = $('vpPeakRule');
          if(rule) want.push(rule);
        }
        guidePaintBlinks(want);
        if(want.length) return hideHand();
        return pointHandTap($('vpSave'));
      }
      guidePaintBlinks([]);
      return hideHand();
    }
    return hideHand();
  }

  // ── 第 2 步 ──
  if(!S.items[1].done){
    if(page !== 'config' || CFG_TAB !== 'target'){ guidePaintBlinks([]); return pointHandTap(subLink('sub2_1')); }
    const g = $('rsGoal'), c = $('rsCtx');
    const want = [];
    if(g && !g.value.trim()) want.push(g);
    if(c && !c.value.trim()) want.push(c);
    guidePaintBlinks(want);
    if(g && !g.value.trim()) return hideHand();
    return pointHandTap($('rsSaveGoal'));
  }

  // ── 第 3 步：真实连接判定，只指「查看连接状态」 ──
  if(!S.items[2].done){ guidePaintBlinks([]); return pointHandTap(subLink('sub3_1')); }

  // ── 第 4 步 ──
  if(!S.items[3].done){
    if(page !== 'config' || CFG_TAB !== 'lists'){ guidePaintBlinks([]); return pointHandTap(subLink('sub4_1')); }
    const picked = document.querySelectorAll('#cfgBody [data-brsel].on').length;
    if(!picked) return pointHandTap(document.querySelector('#cfgBody [data-brsel="msedge"]'));
    // 各名单的「保存」按钮隐藏，用户需点击底部统一保存按钮。
    return pointHandTap($('cfgSave') || $('saveLists'));
  }

  // ── 第 5 步 ──
  if(!S.items[4].done){
    if(page !== 'settings'){ guidePaintBlinks([]); return pointHandTap(subLink('sub5_1')); }
    if(V2_SET_TAB.cur !== 'switches') return pointHandTap(document.querySelector('#setTabs [data-st="switches"]'));
    return pointHandTap(document.querySelector('#v2setSwitches [data-obmode="full"]'));
  }
  guidePaintBlinks([]);
  hideHand();
}

// ── 引导轮询 ───────────────────────────────────────────────────────────
let _gapSleepAt = 0;
// 自动休眠前记录运行模式，缺口修复后恢复；首次引导期间不自动恢复。
// 标记存储于服务端 settings（sleepCause / sleepResumeMode），
// localStorage 仅用于旧版本兼容。
const GUIDE_RESUME_KEY = 'fc-sleep-resume';
const readResumeMode = () => {
  // 优先使用 GUIDE_STATE（每秒刷新），未就绪时使用全局 SETTINGS。
  const S = GUIDE_STATE;
  const cause = S && 'sleepCause' in S ? S.sleepCause
    : (SETTINGS && 'sleepCause' in SETTINGS ? SETTINGS.sleepCause : undefined);
  if(cause !== undefined){
    if(cause === 'gap'){
      const m = (S && 'sleepCause' in S) ? S.sleepResumeMode : SETTINGS.sleepResumeMode;
      return m === 'logonly' ? 'logonly' : 'full';
    }
    return '';   // 服务端明确非缺口休眠：不使用旧 localStorage 值，避免误唤醒
  }
  try{ const v = localStorage.getItem(GUIDE_RESUME_KEY); return (v === 'full' || v === 'logonly') ? v : ''; }
  catch{ return ''; }
};
const setResumeMode = v => {
  try{ v ? localStorage.setItem(GUIDE_RESUME_KEY, v) : localStorage.removeItem(GUIDE_RESUME_KEY); }
  catch{ /* 忽略 */ }
};
/** 仅当槽位有空（未添加文本 / 识图模型，或节点绑定未完成）时自动休眠：
 *  此时判定链路无法调用模型。其余缺口不改变运行模式，仅由顶栏胶囊提示。 */
function guideSleepGap(){
  const S = GUIDE_STATE;
  if(!S || !S.subs) return false;
  return !S.subs.addText || !S.subs.addVision || !S.subs.bind;
}
/** 缺口具体项，顺序与引导一致：文本模型 → 识图模型 → 节点绑定。 */
function dormantGapReason(){
  const S = GUIDE_STATE;
  if(!S || !S.subs) return '';
  if(!S.subs.addText) return '未添加文本模型';
  if(!S.subs.addVision) return '未添加识图模型';
  if(!S.subs.bind) return '节点绑定未完成';
  return '';
}
/** 时间线停用状态（不看当前页）：首次态或缺口休眠。侧栏红点用它，
 *  停在别的页面也要提示「时间线被停用了」；卡片本身仍只在时间线页出现。 */
function firstRunDormantState(){
  if(!GUIDE_STATE || GUIDE_STATE.observeOn !== false) return false;
  if(!guideDoneOnce()) return true;
  // localStorage 的完成标记跨数据根保留：数据根被重置、模型与绑定全空时，
  // 不能让它压住首次态提示（否则新装会只剩一条空时间线）。
  // 有恢复目标的缺口休眠属于已引导用户，由缺口卡片处理。
  return guideSleepGap() && !readResumeMode();
}
/** 缺口休眠状态（不看当前页）：已走过引导、因缺口自动休眠且缺口仍在。 */
function dormantSleepState(){
  return !!readResumeMode()
    && !!GUIDE_STATE
    && GUIDE_STATE.observeOn === false
    && !!dormantGapReason()
    && guideDoneOnce();
}
/** 时间线卡片显示条件（引导已完成）：因缺口自动休眠、缺口仍存在、当前位于时间线页。 */
function dormantCardVisible(){
  return state.v2page === 'timeline' && dormantSleepState();
}
/** 时间线卡片显示条件（首次态）：新手引导未完成、当前休眠、位于时间线页。
 *  与入口浮窗不同，该卡片不可关闭，引导完成后自动消失。 */
function firstRunDormantVisible(){
  return state.v2page === 'timeline' && firstRunDormantState();
}
/** 任一时间线停用卡片是否可见（页面相关）。 */
function timelineDormantVisible(){
  return firstRunDormantVisible() || dormantCardVisible();
}
/** 时间线停用状态本身（页面无关）：侧栏红点与卡片共用同一组条件。 */
function timelineDormantState(){
  return firstRunDormantState() || dormantSleepState();
}
/** 卡片种类：first = 首次态休眠；gap = 引导完成后的配置缺口休眠。 */
function dormantCardKind(){
  return firstRunDormantVisible() ? 'first' : (dormantCardVisible() ? 'gap' : '');
}
function dormantCardHtml(kind){
  if(kind === 'first'){
    return '<div class="dormant-card">'
      + '<div class="dormant-tag"><span class="dormant-tag-dot"></span>'
      +   '<span>Foxus 休眠中</span></div>'
      + '<h3 class="dormant-title">完成新手引导以启用记录</h3>'
      + '<p class="dormant-desc">当前尚未完成新手配置，前台窗口采集与活动时间线暂未启用。完成新手引导并启用全部功能后，Foxus 将开始正常运行，此处将显示当日活动记录及时间分布。</p>'
      + '<div class="dormant-actions">'
      +   '<button type="button" class="btn primary" data-dormant-guide>打开新手引导</button>'
      + '</div></div>';
  }
  return '<div class="dormant-card">'
    + '<div class="dormant-tag"><span class="dormant-tag-dot"></span>'
    +   '<span>休眠模式 · 时间线功能已停用</span></div>'
    + '<h3 class="dormant-title">存在配置缺口，当前无法采集与生成时间线</h3>'
    + '<p class="dormant-desc"></p>'
    + '<div class="dormant-actions">'
    +   '<button type="button" class="btn" data-dormant-recheck>重新检测</button>'
    +   '<button type="button" class="btn primary" data-dormant-config>立即去配置</button>'
    + '</div></div>';
}
/** 将卡片挂载到当前时间线容器（日视图 .tl、周视图 .wkview）。
 *  时间线重建会替换容器，因此每轮轮询均检查一次。 */
function mountDormantCard(kind){
  const wrap = $('wrap');
  if(!wrap) return;
  const host = wrap.querySelector('.tl') || wrap.querySelector('.wkview') || wrap.querySelector('.wkload');
  let zone = $('dormantZone');
  if(!host){ if(zone) zone.remove(); return; }
  // 卡片种类变化（首次态 ⇄ 配置缺口）时重建内容。
  if(zone && zone.parentElement === host && zone.dataset.kind === kind) return;
  if(zone) zone.remove();
  zone = document.createElement('div');
  zone.id = 'dormantZone';
  zone.className = 'dormant-zone';
  zone.dataset.kind = kind;
  zone.hidden = true;
  zone.innerHTML = dormantCardHtml(kind);
  zone.addEventListener('click', e => {
    if(e.target.closest('[data-dormant-guide]')){
      openGuide(true);
      return;
    }
    if(e.target.closest('[data-dormant-config]')){
      V2_SET_TAB.cur = 'api';
      v2Go('settings');
      paintGuideChrome();
      return;
    }
    if(e.target.closest('[data-dormant-recheck]')){
      amToast('正在重新检测配置状态……');
      guideTick().then(() => setTimeout(() => {
        if(dormantCardVisible()) amToast('检测完成，仍存在配置缺口：' + dormantGapReason());
        else amToast('配置已完整，Foxus 已自动恢复全功能模式');
      }, 600));
    }
  });
  host.appendChild(zone);
}
/** 卡片固定覆盖时间线列的**可视区**：横向取列的当前宽度，纵向从页头下沿到视口底部。
 *  时间线列本身高 24 小时（约 1440px），按列居中或吸顶都会让卡片落到视野之外。 */
function placeDormantZone(){
  const zone = $('dormantZone');
  const host = zone && zone.parentElement;
  if(!zone || !host) return;
  const r = host.getBoundingClientRect();
  zone.style.position = 'fixed';
  zone.style.left = Math.round(r.left) + 'px';
  zone.style.width = Math.round(r.width) + 'px';
  zone.style.right = 'auto';
  zone.style.top = 'var(--headH, 0px)';
  zone.style.height = 'calc(100vh - var(--headH, 0px))';
  zone.style.bottom = 'auto';
}
function paintDormantCard(){
  const kind = dormantCardKind();
  mountDormantCard(kind || 'gap');
  const zone = $('dormantZone');
  if(!zone) return;
  zone.hidden = !kind;
  if(!kind) return;
  placeDormantZone();
  if(kind !== 'gap') return;
  const desc = zone.querySelector('.dormant-desc');
  if(desc) desc.innerHTML = '检测到<strong>' + esc(dormantGapReason())
    + '</strong>，Foxus 已自动进入休眠模式，前台采集、时间线生成与判定均已暂停。请前往「设置 › API 密钥」完成相关配置，以恢复正常运行。';
}
/** 侧栏「时间线」红点：首次态或缺口休眠期间常亮，**不随当前页面消失** ——
 *  用户停在别的页面时仍要能看到「时间线被停用」的提示。
 *  卡片本身只在时间线页显示；引导完成后的手动休眠不显示红点。 */
let _prevGapDormant = null;   // 配置缺口休眠的上一轮状态：只在进入时闪一次任务栏
function paintTimelineDormantDot(){
  const btn = document.querySelector('#v2nav [data-v2="timeline"]');
  if(!btn) return;
  const on = timelineDormantState();
  // 配置缺口（引导完成后的自动休眠）从无到有时闪任务栏一次；
  // 首次态休眠不闪（用户就在窗口里，卡片已足够醒目），启动时已有的缺口也不补闪。
  const gap = dormantSleepState();
  if(gap && _prevGapDormant === false) flashTaskbar('timeline-off');
  _prevGapDormant = gap;
  // 同步任务栏角标：外壳在任务栏图标上叠红点（浏览器打开页面时该对象不存在）。
  try{ window.focusShell?.setAttention?.(on); }catch{ /* 外壳未连接：忽略 */ }
  let dot = btn.querySelector('.navred');
  if(on && !dot){
    dot = document.createElement('span');
    dot.className = 'navred';
    btn.appendChild(dot);
  }else if(!on && dot){
    dot.remove();
  }
}
/** 槽位有空且仍在判定（全功能或仅记录）时切换至休眠，并记录原模式。 */
async function sleepOnGap(){
  if(!GUIDE_STATE || GUIDE_STATE.observeOn !== true) return;
  if(!guideSleepGap()) return;
  const now = Date.now();
  if(now - _gapSleepAt < 10000) return;      // 失败时节流重试，避免每秒请求
  try{
    const resumeTo = GUIDE_STATE.maskOn === true ? 'full' : 'logonly';
    SETTINGS = await getJson('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observeOn: false, maskOn: false,
        sleepCause: 'gap', sleepResumeMode: resumeTo }),
    });
    // 乐观同步本轮绘制状态：卡片、红点与胶囊需同一轮出现。
    GUIDE_STATE.observeOn = false;
    GUIDE_STATE.maskOn = false;
    GUIDE_STATE.sleepCause = 'gap';
    GUIDE_STATE.sleepResumeMode = resumeTo;
    setResumeMode(resumeTo);
    _gapSleepAt = 0;                        // 成功时不节流：下次缺口立即休眠
    await refreshGlobalState();
    obModeCur = 'dormant';
    paintSwitchUI();
  }catch{ _gapSleepAt = now; /* 服务未连接：10 秒后重试 */ }
}
let _gapResumeBusy = false;
/** 缺口修复后恢复自动休眠前的模式；恢复完成后回到首页，恢复全功能时弹出气泡。
 *  首次引导期间不自动恢复。 */
async function resumeAfterGap(){
  const mode = readResumeMode();
  if(!mode || !GUIDE_STATE) return;
  // 已非休眠（用户自行切换）：标记作废。
  if(GUIDE_STATE.observeOn !== false){
    setResumeMode('');
    if(!_gapResumeBusy){
      _gapResumeBusy = true;
      try{
        SETTINGS = await getJson('/api/settings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sleepCause: '', sleepResumeMode: '' }),
        });
      }catch{ /* 下一轮再试 */ }
      finally{ _gapResumeBusy = false; }
    }
    return;
  }
  if(!guideDoneOnce()) return;               // 首次引导：交由引导处理
  if(guideSleepGap()) return;                // 缺口仍存在
  if(_gapResumeBusy) return;
  _gapResumeBusy = true;
  try{
    SETTINGS = await getJson('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observeOn: true, maskOn: mode === 'full',
        sleepCause: '', sleepResumeMode: '' }),
    });
    // 乐观同步：卡片与红点在恢复本轮消失。
    GUIDE_STATE.observeOn = true;
    GUIDE_STATE.maskOn = mode === 'full';
    GUIDE_STATE.sleepCause = '';
    GUIDE_STATE.sleepResumeMode = '';
    setResumeMode('');
    await refreshGlobalState();
    obModeCur = mode;
    paintSwitchUI();
    if(state.v2page !== 'timeline') v2Go('timeline');
    if(mode === 'full') showGuideBubble();
  }catch{ /* 下一轮再试 */ }
  finally{ _gapResumeBusy = false; }
}
async function guideTick(){
  try{ GUIDE_STATE = await guideState(); }catch{ return; }
  // 完成反馈：每次走完五步均跳转首页并弹出气泡，不限次数。
  // firstRunDone 用于页面加载时已齐全但未给过反馈的一次性补发。
  const firstRunDone = !guideDoneOnce();
  // 槽位有空时切换休眠；缺口修复后恢复原模式（首次引导除外）。
  // 先切换状态再绘制：卡片、红点与顶栏胶囊必须同一轮出现或消失。
  if(guideSleepGap()) await sleepOnGap(); else await resumeAfterGap();
  paintGuideChrome();
  paintDormantCard();
  paintTimelineDormantDot();
  // 完成气泡仅在全功能时显示；切换至休眠或仅记录时立即收起。
  if(!(GUIDE_STATE.observeOn === true && GUIDE_STATE.maskOn === true)) hideGuideBubble();
  // 首次使用由时间线卡片承担提示（2026-12-12 取代原顶部休眠横幅）。
  // 第 3 步的按浏览器状态参与签名：任一浏览器连接/断开或运行状态变化时立即重绘（2026-12-14）。
  const extSig = enabledFamilies().map(k => {
    const s = EXT_STAT.byFamily[k] || {};
    return (s.connected ? 1 : 0) + '' + (s.running ? 1 : 0) + '' + (s.ever ? 1 : 0);
  }).join(',');
  const sig = GUIDE_STATE.items.map(i => i.done ? 1 : 0).join('')
    + '|' + Object.values(GUIDE_STATE.subs || {}).map(v => v ? 1 : 0).join('')
    + '|' + extSig;
  // 状态进展时撤销上一次跳转的高亮。
  if(_guideHlSig !== sig){ _guideHlSig = sig; guideClearHighlight(); }
  if(GUIDE_OPEN && sig !== _guideSig){ _guideSig = sig; renderGuide(); }
  const was = GUIDE_PREV_ALL;
  GUIDE_PREV_ALL = GUIDE_STATE.all;
  // 每次从「未完成」变为「五项齐全」时跳转首页并弹出气泡，不限次数。
  // was 为 null 表示页面加载后的首轮，已齐全且未给过反馈时补发一次。
  const firstLoadRecovery = was === null && firstRunDone;
  if(GUIDE_STATE.all && (was === false || firstLoadRecovery)){
    // 完成动作可能发生在设置页，需返回时间线再显示气泡。
    if(state.v2page !== 'timeline') v2Go('timeline');
    showGuideBubble();
    markGuideDoneOnce();
  }
  if(GUIDE_ACTIVATED) syncHand();
}

// ── 浮窗开关、拖动、五向缩放 ──────────────────────────────────────────
// 2026-12-12 默认位置与尺寸改版，键名同步换新：旧版拖出来的像素坐标不再沿用，
// 让所有用户与新装用户看到同一份默认布局；之后的拖动与缩放仍会保存。
const GUIDE_POS_KEY = 'fc-guide-pos2';
function openGuide(activate){
  if(activate) GUIDE_ACTIVATED = true;
  GUIDE_OPEN = true;
  uiSet(GUIDE_OPEN_KEY, '1');
  const f = $('guideFloat');
  if(f) f.classList.remove('hidden');
  guidePlace();
  guideTick();
}
function closeGuide(){
  GUIDE_OPEN = false;
  uiSet(GUIDE_OPEN_KEY, '0');
  const f = $('guideFloat');
  if(f) f.classList.add('hidden');
  hideHand();
}

function guidePlace(){
  const panel = $('guideFloat');
  if(!panel) return;
  let pos = null;
  try{ pos = JSON.parse(localStorage.getItem(GUIDE_POS_KEY) || 'null'); }catch{ /* 读取失败时忽略 */ }
  if(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)){
    panel.style.left = pos.x + 'px';
    panel.style.top = pos.y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    if(Number.isFinite(pos.w)) panel.style.width = pos.w + 'px';
    if(Number.isFinite(pos.h)) panel.style.height = pos.h + 'px';
  }
  // 保存的位置可能来自更大的窗口或旧尺寸：不收紧会整块落到视口外（2026-12-12 用户报）。
  // 左边界只留 12px：默认布局允许浮窗压在侧栏下段的空白区（用户设计图）。
  const r = panel.getBoundingClientRect();
  if(!r.width || !r.height) return;
  const minX = 12;
  const maxX = Math.max(minX, window.innerWidth - r.width - 12);
  const maxY = Math.max(12, window.innerHeight - r.height - 12);
  const x = Math.round(Math.min(Math.max(r.left, minX), maxX));
  const y = Math.round(Math.min(Math.max(r.top, 12), maxY));
  if(x !== Math.round(r.left) || y !== Math.round(r.top)){
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }
}

function wireGuideDrag(){
  const panel = $('guideFloat'), head = $('guideHead');
  if(!panel || !head) return;

  head.addEventListener('mousedown', e => {
    if(e.target.closest('button')) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY, ol = r.left, ot = r.top;
    panel.style.left = ol + 'px';
    panel.style.top = ot + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    document.body.style.userSelect = 'none';
    const move = ev => {
      const left = Math.min(Math.max(-panel.offsetWidth + 80, ol + ev.clientX - sx), window.innerWidth - 80);
      const top = Math.min(Math.max(0, ot + ev.clientY - sy), window.innerHeight - 40);
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.style.userSelect = '';
      uiSet(GUIDE_POS_KEY, JSON.stringify({
        x: parseInt(panel.style.left) || 0, y: parseInt(panel.style.top) || 0,
        w: panel.offsetWidth, h: panel.offsetHeight,
      }));
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });

  let resizing = false, dir = '', rx = 0, ry = 0, sr = null;
  panel.querySelectorAll('.guide-rh').forEach(h => {
    h.addEventListener('mousedown', e => {
      e.stopPropagation();
      e.preventDefault();
      resizing = true;
      dir = h.dataset.dir;
      rx = e.clientX; ry = e.clientY;
      sr = panel.getBoundingClientRect();
      panel.style.left = sr.left + 'px';
      panel.style.top = sr.top + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      document.body.style.userSelect = 'none';
    });
  });
  document.addEventListener('mousemove', e => {
    if(!resizing) return;
    const dx = e.clientX - rx, dy = e.clientY - ry;
    const minW = 310, minH = 220;
    let l = sr.left, t = sr.top, w = sr.width, h = sr.height;
    if(dir.includes('r')) w = Math.max(minW, Math.min(sr.width + dx, window.innerWidth - sr.left - 8));
    if(dir.includes('b')) h = Math.max(minH, Math.min(sr.height + dy, window.innerHeight - sr.top - 8));
    if(dir.includes('l')) { l = Math.max(8, Math.min(sr.left + dx, sr.right - minW)); w = sr.right - l; }
    if(dir.includes('t')) { t = Math.max(8, Math.min(sr.top + dy, sr.bottom - minH)); h = sr.bottom - t; }
    panel.style.left = l + 'px';
    panel.style.top = t + 'px';
    panel.style.width = w + 'px';
    panel.style.height = h + 'px';
  });
  document.addEventListener('mouseup', () => {
    if(!resizing) return;
    resizing = false;
    document.body.style.userSelect = '';
    uiSet(GUIDE_POS_KEY, JSON.stringify({
      x: parseInt(panel.style.left) || 0, y: parseInt(panel.style.top) || 0,
      w: panel.offsetWidth, h: panel.offsetHeight,
    }));
  });
}

// ── 跳转 ──────────────────────────────────────────────────────────────
const GUIDE_HL = {
  apiAddText:   ['#v2setApi [data-add="text"]'],
  apiAddVision: ['#v2setApi [data-add="vision"]'],
  apiBind:      ['#v2setApi .am-drop'],
  pricing:      ['#vpTier', '[data-vp-price]', '#vpSave'],
  goal:         ['#rsGoal'],
  lists:        ['#cfgBody [data-brsel]', '#cfgSave'],
  sync:         ['.setmode-syncbar'],
  fullMode:     ['#v2setSwitches [data-obmode="full"]'],
};
let _guideHlWhere = '', _guideHlWatch = 0, _guideHlOff = null;
function guideClearHighlight(){
  _guideHlWhere = '';
  document.querySelectorAll('.guide-flash').forEach(el => el.classList.remove('guide-flash'));
  clearInterval(_guideHlWatch);
  if(_guideHlOff){
    document.removeEventListener('input', _guideHlOff, true);
    document.removeEventListener('change', _guideHlOff, true);
    document.removeEventListener('click', _guideHlOff, true);
    _guideHlOff = null;
  }
}
function guideHighlight(where){
  const sels = GUIDE_HL[where];
  if(!sels) return;
  guideClearHighlight();
  _guideHlWhere = where;
  const apply = () => {
    let first = null;
    for(const s of sels){
      document.querySelectorAll(s).forEach(el => { el.classList.add('guide-flash'); first = first || el; });
    }
    return first;
  };
  let tries = 0;
  const tick = () => {
    const first = apply();
    if(first && !first.closest('.guide-float')){
      first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else if(!first && ++tries < 24){
      setTimeout(tick, 150);
    }
  };
  tick();
  _guideHlWatch = setInterval(() => { apply(); }, 800);
  // 用户在被高亮区域输入、选择或点击时立即撤销高亮。
  _guideHlOff = ev => {
    const t = ev.target;
    if(t && t.closest && sels.some(s => t.closest(s))) guideClearHighlight();
  };
  document.addEventListener('input', _guideHlOff, true);
  document.addEventListener('change', _guideHlOff, true);
  document.addEventListener('click', _guideHlOff, true);
}

function guideGo(where){
  if(where === 'apiAddText' || where === 'apiAddVision' || where === 'apiBind'){
    V2_SET_TAB.cur = 'api'; v2Go('settings');
  }
  else if(where === 'goal'){ CFG_TAB = 'target'; v2Go('config'); }
  else if(where === 'lists'){ CFG_TAB = 'lists'; v2Go('config'); }
  else if(where === 'pricing'){
    VU_PRICING_MODE = true; VU_LIMIT_MODE = false; VU_PRICING_READY = false;
    v2Go('usage');
    // 页面加载时 hash 可能已为 #usage，启动时先绘制为分析视图；700 毫秒后校正。
    setTimeout(() => {
      if(state.v2page === 'usage' && !document.querySelector('#vpSave')){
        VU_PRICING_MODE = true; VU_LIMIT_MODE = false;
        if(typeof renderV2Usage === 'function') renderV2Usage();
      }
    }, 700);
  }
  else if(where === 'sync'){ V2_SET_TAB.cur = 'switches'; v2Go('settings'); }
  else if(where === 'fullMode'){ V2_SET_TAB.cur = 'switches'; v2Go('settings'); }
  guideHighlight(where);
  setTimeout(syncHand, 120);
}

// ── 接线 ──────────────────────────────────────────────────────────────
{
  // 预览放行：?guideSkip=3 / ?guideSkip=3,4 存一次即长期有效；?guideSkip=0 清除。
  {
    const q = new URLSearchParams(location.search).get('guideSkip');
    if(q !== null){
      const nums = q.split(',').map(Number).filter(n => n >= 3 && n <= 5);
      try{
        if(nums.length) localStorage.setItem(GUIDE_SKIP_KEY, JSON.stringify(nums));
        else localStorage.removeItem(GUIDE_SKIP_KEY);
      }catch{ /* 存储不可用：忽略 */ }
    }
  }
  const btn = $('v2guideBtn');
  if(btn) btn.addEventListener('click', () => {
    if(GUIDE_OPEN) closeGuide(); else openGuide(true);
  });
  // 顶栏缺口胶囊：跳转至缺口所在页面，不展开引导浮窗。
  const gapPill = $('guideGapPill');
  if(gapPill) gapPill.addEventListener('click', () => {
    const g = guideGapInfo();
    if(g) guideGo(g.go);
  });
  const collapse = $('guideCollapse');
  if(collapse) collapse.addEventListener('click', closeGuide);
  const bubbleClose = $('guideBubbleClose');
  if(bubbleClose) bubbleClose.addEventListener('click', () => {
    hideGuideBubble();
    // 五步全完成时关闭气泡即结束引导：停止高亮并收起浮窗。
    if(GUIDE_STATE && GUIDE_STATE.all){
      guideClearHighlight();
      closeGuide();
    }
  });

  // 子项链接：data-go 走统一跳转；浮窗不关闭，便于对照操作。
  const body = $('guideBody');
  if(body) body.addEventListener('click', e => {
    const go = e.target.closest('[data-go]');
    if(go){
      if(go.closest('.sub-item.locked') || go.closest('.step-block.status-locked')) return;
      guideGo(go.dataset.go);
    }
  });

  wireGuideDrag();
  document.addEventListener('keydown', e => { if(e.key === 'Escape' && GUIDE_OPEN) closeGuide(); });

  // 首次进入仅脉冲提示，不自动弹窗。
  guideTick().then(() => {
    paintGuideChrome();
    // 未完成前刷新页面时浮窗不收起：上次为展开状态且五项未走完时自动恢复展开。
    let wasOpen = false;
    try{ wasOpen = localStorage.getItem(GUIDE_OPEN_KEY) === '1'; }catch{ /* 读取失败时忽略 */ }
    if(wasOpen && GUIDE_STATE && !GUIDE_STATE.all) openGuide(true);
  });
  // 状态轮询：1 秒一轮。
  setInterval(guideTick, 1000);
  // 小手指向每 500 毫秒重新计算一次。
  setInterval(() => { if(GUIDE_ACTIVATED) syncHand(); }, 500);
  window.addEventListener('resize', () => {
    if(GUIDE_ACTIVATED) syncHand();
    const gf = $('guideFloat');
    if(gf && !gf.classList.contains('hidden')) guidePlace();
  });
}

// ── 联系开发者 ────────────────────────────────────────────
// 以下为设计稿示例值，上线前必须替换为真实联系方式。
const CONTACT_INFO = {
  email: 'duoduoqian_byte@163.com',
  site: 'https://foxus-lab.netlify.app',
  siteText: 'https://foxus-lab.netlify.app',
  github: 'https://github.com/DuoduoQian-Byte/Foxus',
  githubText: 'https://github.com/DuoduoQian-Byte/Foxus',
};
{
  const mask = $('contactMask');
  const openContact = () => { if(mask) mask.hidden = false; };
  const closeContact = () => {
    if(!mask) return;
    mask.hidden = true;
    const badge = $('contactCopied');
    if(badge) badge.hidden = true;
  };
  const emailEl = $('contactEmail');
  if(emailEl) emailEl.textContent = CONTACT_INFO.email;
  const siteLink = $('contactSite'), siteVisit = $('contactSiteVisit');
  if(siteLink){ siteLink.href = CONTACT_INFO.site; siteLink.textContent = CONTACT_INFO.siteText; }
  if(siteVisit) siteVisit.href = CONTACT_INFO.site;
  const ghLink = $('contactGithub'), visit = $('contactVisit');
  if(ghLink){ ghLink.href = CONTACT_INFO.github; ghLink.textContent = CONTACT_INFO.githubText; }
  if(visit) visit.href = CONTACT_INFO.github;

  const btn = $('v2contactBtn');
  if(btn) btn.addEventListener('click', openContact);
  const x = $('contactClose');
  if(x) x.addEventListener('click', closeContact);
  if(mask) mask.addEventListener('click', e => { if(e.target === mask) closeContact(); });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && mask && !mask.hidden) closeContact();
  });

  const copy = $('contactCopy');
  if(copy) copy.addEventListener('click', async () => {
    const text = CONTACT_INFO.email;
    let ok = false;
    try{
      if(navigator.clipboard && navigator.clipboard.writeText){
        await navigator.clipboard.writeText(text); ok = true;
      }
    }catch{ /* 使用下方回退方案 */ }
    if(!ok){
      try{
        const t = document.createElement('input');
        t.value = text;
        document.body.appendChild(t); t.select();
        document.execCommand('copy'); document.body.removeChild(t);
      }catch{ /* 复制失败：忽略 */ }
    }
    const badge = $('contactCopied');
    if(badge){
      badge.hidden = false;
      clearTimeout(copy._t);
      copy._t = setTimeout(() => { badge.hidden = true; }, 2000);
    }
  });
}
