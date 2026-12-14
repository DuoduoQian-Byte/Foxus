// ============================================================================
//  V2 的块级提示词与解析（生产版）
//
//  与 V1 的区别：V1 为每条情节生成名称；V2 为每个块生成名称，并判断相邻块是否为同一件事。
//  成分沿用 V1 的任务名，V2 不重新命名成分。
//
//  当前规则要点：
//    · 每轮最多 3 块，输出 {"blocks":[...]}；
//    · 覆盖门槛为 50%，与本地校验同步；
//    · 成分行附带类别（work、neutral、fun），避免将沟通计入工作概括；
//    · 已知块名附带主要成分，便于复用同一任务的名称；
//    · 宽度为 8 至 32 格，不允许使用程序名，要求 checking 与 hit；
//    · 覆盖采用允许编号制，与 checkV2Name 共用 dominantIds()。
//
//  修改提示词正文须同步 dev/prompts/ 的存档与 AI提示词汇总.md。
//  NAME_VERSION 仅作记录，不进入缓存键；修改提示词只影响新块。
// ============================================================================

/**
 * 返回主导集合的编号（从 1 起，对应提示词中的成分序号）。
 *
 * 成分表与规则名使用同一份数据：优先使用 blockInfoOf 计算的 groups，
 * 由 Activities.ruleDominant(groups, eff) 取集合；规则名、提示词与校验共用。
 * 无 groups 的旧调用方直接传入 tasks，使用同一函数，不保留第二套阈值。
 */
export function dominantIds(b) {
  const A = globalThis.Activities;
  const g = (b && Array.isArray(b.groups) && b.groups.length)
    ? b.groups
    : (b && Array.isArray(b.tasks) ? b.tasks : []);
  if (!A || typeof A.ruleDominant !== 'function' || !g.length || !(b && b.eff > 0)) return [];
  return A.ruleDominant(g, b.eff).ids;
}

/** 返回提示词中列出的成分：规范成分表排除「其他」，按秒数降序。 */
function mainComponentsOf(b) {
  const A = globalThis.Activities;
  if (A && typeof A.ruleDominant === 'function'
      && Array.isArray(b && b.groups) && b.groups.length) {
    return A.ruleDominant(b.groups, b.eff).main;
  }
  return (b && Array.isArray(b.tasks)) ? b.tasks : [];
}

export const SYSTEM = `你在给一个人电脑上一段已结束的活动起名，并判断它与相邻块是不是同一件事。
每次给你 1~3 个连续的块（编号 1、2、3），每块都要命名；块与块之间只判断相邻合并。
命名结果会直接显示在时间线上；本地会按「覆盖主导成分、不过度包含小细节」验收。

规则：
1. 每块的 name 概括这段时间主要在做什么，显示宽度 8~32 格（汉字 2 格，字母/数字/标点 1 格）。
   涉及多个任务时用「、」连接，顿号前后禁止使用空格，禁止用"并/与/和"这类连接字。
   再可以精简的前提下禁止使用某个任务的完整名字
2. 可以概括成更高一层的任务，必须有本块的活动成分和窗口标题作为证据。例如，成分是
   「搜索接口报错信息、查看API文档、修改接口请求代码」，窗口标题分别涉及同一个接口的
   报错、文档和代码，可以统一命名为「排查接口请求报错」。不得仅凭使用同一个程序就将
   不同任务合并概括
3. 每个块会给出「允许编号」，按主导集合算出：
   第一项 ≥70% 时只有 1；否则是 1、2；前两项合计 <50% 时是 1、2、3。
   名字只能体现这些编号对应的成分；不要写允许编号之外的成分，也不要为了凑覆盖率硬加。
4. 不许用程序名或空泛对象充数：操作命令行终端、浏览网页、整理项目文件。
5. 块与块之间只用于判断合并，不能拿来当彼此的命名依据。
6. merge_prev / merge_next：相隔 >5 分钟一律 false；3~5 分钟要有证据才 true；
   只用了同一个程序、处理的是不同任务，判 false。没有相邻块的一侧给 false。
7. 在输出每块 name 前，必须先在 checking 中完成宽度计算：
   分别统计汉字、字母、数字、符号、空格的数量。汉字每个 2 格，其余字符和空格每个 1 格；
   顿号「、」是中文标点，算 2 格。明确列出计算式及总格数。
   如果初始名称超出 8~32 格：只做**一次**缩短尝试（删除冗余表达，保留核心动作和对象），
   然后直接输出缩短后的名字，不要再计算第二轮。checking 总共不超过 50 字。
8. hit **必填，不能为空**：必须**恰好等于该块的「允许编号」**，按从小到大写。
   少写一项、多写一项都会被系统丢弃、改用规则名。每块的编号各自从 1 起。
只输出 JSON，格式：
{"blocks":[{"id":1,"name":"…","hit":[1,2],"checking":"…","merge_prev":false,"merge_next":true,"evidence":"…"}]}`;

/* ── 定向重试的补充说明 ────────────────────────────────
 *
 * 仅追加在 user 消息末尾，不修改 SYSTEM：重试与首次调用使用同一份提示词，
 * 区别仅为上一次的驳回原因。
 * 原因码与 name-block.mjs 的 checkV2Name 保持一致，新增原因码时两处同步。
 */
const RETRY_WHY = {
  none: '没有输出名字',
  nohit: '没有给成分编号 hit',
  width: '名字显示宽度不在 8~32 格',
  top1: '没有体现第一成分',
  top2: '没有体现第二成分',
  miss: '漏写了允许编号里的成分',
  extra: '写了允许编号之外的成分',
  cover: '覆盖占比不足',
};

function retryLine(rt, b) {
  const allow = Array.isArray(rt && rt.allow) ? rt.allow : dominantIds(b);
  const why = RETRY_WHY[rt && rt.why] || String((rt && rt.why) || '不合格');
  const old = String((rt && rt.rejected) || '').trim();
  return [
    `【重试】上一次输出${old ? '「' + old + '」' : ''}不合格：${why}。`,
    `本块允许编号只有 [${allow.join(',')}]；hit 必须恰好是这组编号。`,
    '请只输出这一块，格式仍是 {"blocks":[{...}]}。',
  ].join('\n');
}

/** 提示词指纹，仅用于记录，不进入缓存键。 */
export const NAME_VERSION = (() => {
  let h = 2166136261;
  for (const c of SYSTEM) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
})();

const hm = t => new Date(t).toTimeString().slice(0, 5);
const dur = s => {
  const m = Math.round(s / 60);
  return m >= 60 ? Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm' : m + 'm';
};
const pct = (a, b) => Math.round(a / Math.max(1, b) * 100) + '%';
const KIND_CN = { work: 'work', neutral: 'neutral', fun: 'fun', unknown: 'unknown' };

function compLines(b) {
  const total = b.eff || 1;
  return mainComponentsOf(b).slice(0, 5).map((t, i) => {
    const wins = (t.items || []).slice(0, 2)
      .map(x => `${x.app}｜${String(x.title || '').slice(0, 30)}`).join(' / ');
    const k = KIND_CN[t.kind] || 'unknown';
    // 编号从 1 起，与模型返回的 hit 对应
    return `${i + 1}. ${pct(t.sec, total)} ${t.name} ${dur(t.sec)} ${k}`
      + (wins ? `｜代表窗口：${wins}` : '');
  }).join('\n');
}

/** 将本地校验条件写入用户消息，模型无需自行计算占比。 */
function mustLine(b) {
  const allow = dominantIds(b);
  const main = mainComponentsOf(b);
  const total = b.eff || 1;
  const must = allow.map(i => `${i}. ${main[i - 1].name} ${pct(main[i - 1].sec, total)}`);
  const no = main.map((t, i) => ({ t, i: i + 1 }))
    .filter(x => !allow.includes(x.i))
    .map(x => `${x.i}. ${x.t.name} ${pct(x.t.sec, total)}`)
    .slice(0, 4);
  return '（提示词要求）名字 8~32 格｜hit 恰好是 [' + allow.join(',') + ']'
    + (must.length ? '｜必须体现：' + must.join('、') : '')
    + (no.length ? '｜不得写进：' + no.join('、') : '');
}

function blockLines(b, idx, batchLen, ext) {
  const ks = b.kindSec || {};
  const total = (ks.work || 0) + (ks.neutral || 0) + (ks.fun || 0) + (ks.unknown || 0) || 1;
  const kinds = `工作 ${pct(ks.work || 0, total)} / 沟通 ${pct(ks.neutral || 0, total)} / 分心 ${pct(ks.fun || 0, total)}`
    + (ks.unknown ? ` / 未判 ${pct(ks.unknown, total)}` : '');
  // 相邻说明：批内使用相邻块；单块调用使用外部前后块（合并组重命名使用该分支）
  let rel;
  if (batchLen > 1) {
    const before = idx === 0 ? '本块之前没有需要判断合并的块' : `前一块为本批第 ${idx} 块`;
    const after = idx === batchLen - 1 ? '本块之后暂无块' : `后一块为本批第 ${idx + 2} 块`;
    rel = `相邻：${before}；${after}`;
  } else {
    rel = `相邻：${neighbour(ext && ext.prev, b, '前')}；${neighbour(ext && ext.next, b, '后')}`;
  }
  return [
    `【块 ${idx + 1}】${hm(b.startTs)}–${hm(b.endTs)}　跨度 ${dur(b.span)}　在电脑前 ${dur(b.eff)}　${b.n || 1} 条情节`,
    `类别：${kinds}　同一类任务合计 ${Math.round((b.share || 0) * 100)}%（切块门槛 ≥50%）`,
    '成分（归并后的任务名）：',
    compLines(b),
    mustLine(b),
    rel,
  ].join('\n');
}

function neighbour(b, self, label) {
  if (!b) return `没有${label}块`;
  const gapMin = label === '前'
    ? Math.round((self.startTs - b.endTs) / 60000)
    : Math.round((b.startTs - self.endTs) / 60000);
  const comp = mainComponentsOf(b).slice(0, 2).map(t => t.name + ' ' + dur(t.sec)).join('、');
  return `${label}一块：${hm(b.startTs)}–${hm(b.endTs)}「${b.name || (mainComponentsOf(b)[0] && mainComponentsOf(b)[0].name) || ''}」`
    + `（相隔 ${Math.max(0, gapMin)} 分钟），成分：${comp}`;
}

/**
 * 构造一次调用的消息（每轮 1 至 3 块）。
 * @param {Array} batch  块信息数组 [{startTs,endTs,span,eff,n,kindSec,tasks,share}]
 * @param {Array} known  已有块名：字符串或 {name, comps:[...]}
 * @param {object} ext   单块调用的外部前后块 {prev, next}；
 *                       定向重试时传入 {retry: {why, rejected, allow}}（仅发送单块）
 */
export function buildBlockMessages(batch, known, ext = {}) {
  const list = Array.isArray(batch) ? batch : [batch];
  const knownList = (known || [])
    .map(k => (typeof k === 'string' ? { name: k, comps: [] } : (k && k.name ? k : null)))
    .filter(Boolean);
  const byName = new Map(knownList.map(k => [k.name, k]));
  const knownLines = [...byName.values()].map(k => {
    const comps = k.comps && k.comps.length ? `（成分：${k.comps.slice(0, 3).join('、')}）` : '';
    return '- ' + k.name + comps;
  });
  const head = [
    '当天已有块名（括号里是它的主要成分；能归入就复用原名）：',
    knownLines.length ? knownLines.join('\n') : '（还没有）',
    '',
  ];
  if (list.length > 1) {
    head.push(`本次共 ${list.length} 块，按时间顺序连续排列；第 1 块之前没有需要判断合并的块，`
      + `第 ${list.length} 块之后暂无块。`, '');
  }
  const body = list.map((b, i) => blockLines(b, i, list.length, ext));
  const lines = [...head, body.join('\n\n')];
  if (ext && ext.retry) lines.push('', retryLine(ext.retry, list[0]));
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * 解析回复，兼容 {blocks:[...]}、数组与单对象三种形式。
 * @returns {Array<{id:number,name:string,hit:number[],merge_prev:boolean,merge_next:boolean,checking:string,evidence:string}>}
 */
export function parseBlocks(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), z = s.lastIndexOf('}');
  let raw = null;
  if (a >= 0 && z > a) {
    try { raw = JSON.parse(s.slice(a, z + 1)); } catch { raw = null; }
  }
  if (!raw) {
    const x = s.indexOf('['), y = s.lastIndexOf(']');
    if (x >= 0 && y > x) { try { raw = JSON.parse(s.slice(x, y + 1)); } catch { raw = null; } }
  }
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw.blocks) ? raw.blocks : [raw]);
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (!it || typeof it !== 'object') continue;
    const name = String(it.name || '').trim().slice(0, 60);
    if (!name) continue;
    out.push({
      id: Number(it.id) || i + 1,
      name,
      hit: Array.isArray(it.hit) ? it.hit.map(Number).filter(n => Number.isInteger(n) && n > 0) : [],
      merge_prev: it.merge_prev === true,
      merge_next: it.merge_next === true,
      checking: String(it.checking || '').slice(0, 60),
      evidence: String(it.evidence || '').slice(0, 80),
    });
  }
  return out;
}
