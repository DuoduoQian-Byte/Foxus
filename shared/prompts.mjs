// ============================================================================
//  提示词登记表，为「提示词」面板（/prompts）提供数据，只读。
//
//  该面板用于查看，不提供修改功能：跟踪全部 AI 提示词的当前内容，
//  以及修改某一份会影响哪一层缓存。修改提示词需变更其源文件（每项由 where 字段标注）。
//
//  默认值仅存在于源文件中。本模块不复制也不存放默认原文，
//  where 字段仅指示位置，实际文本由调用方（server.mjs 的 promptsCatalog）现取。
//  复制默认值会导致源码修改后两处不一致。
//
//  shared/prompts.json 覆盖层已移除（文件、读取分支、面板「被覆盖」标记与
//  向扩展下发提示词的通道一并删除）。提示词仅保留源文件一个来源；
//  修改后按各份的 store 字段重启服务或重载扩展。
//
//  占位符：部分提示词包含运行时确定的値（专注目标、窗口标题等），
//  写作 {{名字}}。规则如下：
//    · {{名字}} 替换为当次的值；
//    · 整行仅包含占位符且值为空时，删除该行。
//  因此 {{userContext}} 这类可选段落，调用方传入完整文本块（含自身标题），
//  值为空时整块消失。
//
//  必填字段（need）：每份提示词列出解析器必须读取的字段名。
//  字段名不一致时不会报错，但解析会失败，结论变为「没把握」。
//  面板展示该清单供人工核对。
//  该清单来源为解析函数，修改解析器时需同步更新。
//
//  cache 与 cost 字段保留，作为「修改该份提示词的影响」的权威说明，
//  详情页仅显示原文、变量与占位符。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * 全部提示词的登记表，顺序即面板显示顺序。
 *
 * 字段：
 *   id      内部键，调用方据此获取默认原文
 *   name    面板显示名称
 *   owner   归属（Browser / Desktop / Day），与 CLAUDE.md 的模块表一致
 *   where   默认值所在的文件与常量名
 *   store   'node' 表示保存后即生效；'browser' 表示需重载扩展
 *   cache   修改该份提示词会导致哪一层缓存失效
 *   cost    缓存失效后需重新判定的范围
 *   need    解析器必须读取的字段名
 *   vars    占位符：名称与替换内容
 */
export const REG = [
  {
    id: 'page', name: '页判定', owner: 'Browser Observer',
    where: 'observers/browser/background.js 的 SYSTEM_PROMPT',
    store: 'browser',
    cache: '不作废（2026-10-24 用户定）：改提示词只作用于之后新判的页面，已有结论保留到 24 小时自然过期',
    cost: '下次每个走过的页面重判一次',
    need: ['distraction_score', 'confidence', 'reason'],                      // 由 classify() 读取
    vars: {
      focusGoal: '用户设定的专注目标，未填写时使用系统默认值',
      userContext: '用户设定的专注边界，未填写时使用系统默认边界',
    },
  },
  {
    id: 'site', name: '站点性质', owner: 'Browser Observer',
    where: 'observers/browser/background.js 的 SITE_PROMPT',
    store: 'browser',
    cache: '没有 —— 判过的域名存在 siteKinds 里，不会因为改提示词而重判',
    cost: '不花。一个域名一辈子只判一次',
    need: ['kind', 'scope', 'confidence', 'reason'],                           // 由 classifySite() 读取
    vars: {},
  },
  {
    id: 'toolSite', name: '工具站复核', owner: 'Browser Observer',
    where: 'observers/browser/tool-site.mjs 的 TOOL_SITE_PROMPT',
    store: 'browser',
    cache: '没有 —— 结果写进 toolSiteProposals（同一域名 24 小时只复核一次）',
    cost: '很低。一个域名一天最多问一次，输入只有域名、标题和几行统计',
    need: ['kind', 'confidence', 'reason', 'scopeOk'],                         // 由 classifyToolSite() 读取
    vars: {},
  },
  {
    id: 'appealPage', name: '网页申诉', owner: 'Browser Observer',
    where: 'observers/browser/page-appeal.mjs 的 DEFAULT_PROMPTS.appealPage',
    store: 'node',
    cache: '没有 —— 每次申诉都真调一次，不缓存',
    cost: '不花',
    need: ['accept', 'reason'],                                                // 由 correctPage() 读取
    vars: {
      host: '被拦截域名',
      title: '页面标题',
      url: '完整 URL',
      note: '用户申诉理由',
    },
  },
  {
    id: 'appealSite', name: '站点性质申诉', owner: 'Browser Observer',
    where: 'observers/browser/site-appeal.mjs 的 DEFAULT_PROMPTS.appealSite',
    store: 'node',
    cache: '没有 —— 每次申诉都真调一次，不缓存',
    cost: '不花',
    need: ['accept', 'kind', 'reason'],                                        // 由 correctSite() 读取
    vars: {
      siteHost: '被申诉域名',
      kindNow: '当前站点类别',
      reasonNow: '原分类依据',
      kindWant: '申请调整的目标类别',
      note: '用户申诉理由',
    },
  },
  {
    id: 'coarse', name: '类别判定', owner: 'Desktop Observer',
    where: 'observers/desktop/window-judge.mjs 的 DEFAULT_PROMPTS.coarse',
    store: 'node',
    cache: '不作废（2026-10-24 用户定）：旧程序保留原类别，新提示词只对还没判过的程序生效。⚠ 你自己确认过或申诉改过的那几条'
         + '（`by=\'user\'`）**跨得过去，不会被抹掉**',
    cost: '下次每个程序重判一次',
    need: ['category', 'cat_confidence', 'what', 'slack', 'reason'],          // 由 normalizeCoarse() 读取
    vars: {},
  },
  {
    id: 'fine', name: '内容判定（新窗口）', owner: 'Desktop Observer',
    where: 'observers/desktop/window-judge.mjs 的 DEFAULT_PROMPTS.fine',
    store: 'node',
    cache: '不作废（2026-10-24 用户定）：旧窗口保留原分数，新提示词只对之后新抓的窗口生效',
    cost: '下次每个窗口重判一次',
    // 该份与内容抽样使用同一段文字，但为两个独立键：
    // 变量不同（抽样多一个「已连续停留时长」输入），修改时需同时检查两处。
    need: ['distraction_score', 'confidence', 'reason'],                       // 由 normalize() 读取
    vars: {
      focusGoal: '用户设定的专注目标，未填写时使用系统默认值',
      userContext: '用户设定的专注边界，未填写时使用系统默认边界',
    },
  },
  {
    id: 'appealWin', name: '窗口申诉', owner: 'Desktop Observer',
    where: 'observers/desktop/window-judge.mjs 的 DEFAULT_PROMPTS.appealWin',
    store: 'node',
    cache: '没有 —— 每次申诉都真调一次，不缓存',
    cost: '不花',
    need: ['accept', 'reason'],                                                // 由 correctWindow() 读取
    vars: {
      old: '原判定与把握，包含分心分、置信度、窗口类别及判定理由',
      want: '用户申请的类别及申诉内容',
      note: '用户申诉理由',
    },
  },
  {
    id: 'windowName', name: '窗口命名（V1）', owner: 'Day Observer',
    where: 'observers/day/window-prompt.mjs 的 SYSTEM',
    store: 'node',
    cache: '窗口名缓存按天（observers/day/window-names/<day>.json）；改提示词后 `NAME_VERSION` 不一致即未命中，'
         + '块缓存与标签不作废',
    cost: '之后新判的块里，窗口名重新问一次（一天几十个窗口，按 20 个一批）',
    need: ['i', 'task', 'kind', 'checking', 'evidence'],
    vars: {
      known: '当日已有任务名称，匹配时优先复用',
    },
  },
  {
    id: 'blockName', name: '块命名与合并（V2）', owner: 'Day Observer',
    where: 'observers/day/block-prompt.mjs 的 SYSTEM',
    store: 'node',
    cache: '结果写进时间线标签（块缓存已于 2026-11-27 删除；`ai-cache.json` 一并停用）；改提示词不作废，只影响之后新判的块',
    cost: '之后每个新块问一次（一次一块）',
    need: ['name', 'hit', 'checking', 'merge_prev', 'merge_next', 'evidence'],
    vars: {
      prev: '前一时间块的起止时间、名称及前两项成分，用于合并判断',
      next: '后一时间块的起止时间、名称及前两项成分，用于合并判断',
    },
  },
];

export const REG_BY_ID = Object.fromEntries(REG.map(r => [r.id, r]));

/**
 * 存放默认原文且在进程启动时导入的文件，用于判断服务启动后源码是否被修改。
 *
 * observers/browser/background.js 不在此列表中：其两份提示词由 backgroundDefaults()
 * 按 mtime 缓存现读文件，列入会产生误报（修改后刷新面板即可看到，无需重启服务）。
 */
const SOURCE_FILES = [
  'observers/browser/page-appeal.mjs',
  'observers/desktop/window-judge.mjs',
  'observers/day/window-prompt.mjs',
  'observers/day/block-prompt.mjs',
  'observers/browser/tool-site.mjs',
].map(p => path.join(import.meta.dirname, '..', p));

/**
 * 返回在 since 之后被修改过的源文件。
 *
 * Node 侧提示词的默认原文为进程启动时导入的常量，修改源码后必须重启服务，
 * 面板才会显示新内容。缺少该提示时，面板显示的是启动时刻的快照，
 * 会被误认为当前源码。扩展侧两份提示词每次现读文件，不受此限制。
 */
export function changedSince(since) {
  const out = [];
  for (const f of SOURCE_FILES) {
    try {
      if (fs.statSync(f).mtimeMs > since) out.push(path.relative(path.join(import.meta.dirname, '..'), f));
    } catch { /* 文件不存在时忽略 */ }
  }
  return out;
}

/* ── 占位符 ─────────────────────────────────────────────────────────────── */
/**
 * 填充占位符。
 *
 * @param vars 占位符的值，可以为多行文本（如 userContext 包含自身标题）。
 *             值为空串或 undefined 时，仅包含占位符的行整行删除。
 */
export function fillPlaceholders(text, vars = {}) {
  const lines = String(text == null ? '' : text).split('\n');
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\{\{(\w+)\}\}$/);
    if (m) {
      const v = vars[m[1]];
      if (v == null || v === '') continue;      // 整行仅一个占位符且值为空：删除该行
      out.push(String(v));
      continue;
    }
    // 行尾占位符前仅有标签（如「用户近期目标为：{{focusGoal}}」）时，
    // 值为空则整行删除，避免残留不完整的标签。
    const tail = line.match(/^(.*[：:]\s*)\{\{(\w+)\}\}\s*$/);
    if (tail) {
      const v = vars[tail[2]];
      if (v == null || v === '') continue;
      out.push(tail[1] + String(v));
      continue;
    }
    out.push(line.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k]))));
  }
  return out.join('\n');
}

/** 获取原文并填充占位符，供调用方使用。 */
export function renderPrompt(id, def, vars = {}) {
  return fillPlaceholders(def == null ? '' : def, vars);
}

/**
 * 按 key 缓存计算结果。
 *
 * 指纹需要写入缓存键，而判定循环每数百毫秒执行一次，重复计算哈希开销较大。
 * 提示词原文为进程启动时读取的常量，进程内不会变化；重启服务后缓存重建。
 */
const memo = new Map();
export function promptMemo(key, compute) {
  if (memo.has(key)) return memo.get(key);
  const v = compute();
  if (memo.size > 64) memo.clear();          // 限制长度，避免长期运行持续增长
  memo.set(key, v);
  return v;
}

/* ── 面板用 ───────────────────────────────────────────────────────────── */

/** 返回该份提示词缺失的必填字段，无缺失时返回空数组。 */
export function missingFields(id, text) {
  const r = REG_BY_ID[id];
  if (!r) return [];
  const t = String(text || '');
  return r.need.filter(k => !t.includes(k));
}

/** 粗略估算 token 数，仅用于比较长度变化，不作为计费依据。 */
export function roughTokens(text) {
  const s = String(text == null ? '' : text);
  // 汉字（含中文标点、全角符号与中文引号）按 0.7 个 token 计算，其余按 0.3 个。
  const cjk = (s.match(/[⺀-鿿　-〿＀-￯‘’“”]/g) || []).length;
  return Math.round(cjk * 0.7 + (s.length - cjk) * 0.3);
}

/**
 * 返回全部提示词的当前状态，供面板首屏使用。
 * @param defaults { id: 默认文本 }，由调用方从各源文件读取，见 server.mjs 的 promptsCatalog()
 */
export function listPrompts(defaults = {}) {
  return REG.map(r => {
    const text = String(defaults[r.id] || '');
    return {
      id: r.id, name: r.name, owner: r.owner, where: r.where, store: r.store,
      cache: r.cache, cost: r.cost, need: r.need, vars: r.vars,
      text,
      chars: text.length,
      tokens: roughTokens(text),
      missing: missingFields(r.id, text),
    };
  });
}

/* ── 扩展那两份的默认原文 ───────────────────────────────────────────── */

/**
 * 从 observers/browser/background.js 中提取两份默认提示词。
 *
 * 采用读取文件提取字符串而非 import：该文件在顶层调用 chrome.*，Node 中导入会抛出异常。
 * 默认原文仅存于该文件（与其使用代码和注释位于同一处），另行存储会导致不一致。
 * 提取失败（常量改名或移动）时跳过，面板显示「读不到扩展里的默认值」，
 * 不将默认值显示为空。修改常量名时需同步此处。
 * 这两份每次现读文件（按 mtime 缓存），修改 background.js 后无需重启服务，
 * 刷新面板即可看到；Node 侧各份不同，见 changedSince。
 */
const BG_FILE = path.join(import.meta.dirname, '..', 'observers', 'browser', 'background.js');
const BG_CONSTS = { page: 'SYSTEM_PROMPT', site: 'SITE_PROMPT' };
let bgCache = { sig: '', out: null };

export function backgroundDefaults() {
  try {
    const st = fs.statSync(BG_FILE);
    const sig = String(st.mtimeMs) + ':' + st.size;
    if (bgCache.sig === sig && bgCache.out) return bgCache.out;
    const src = fs.readFileSync(BG_FILE, 'utf8');
    const out = {};
    const miss = [];
    for (const [id, name] of Object.entries(BG_CONSTS)) {
      const m = src.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'));
      if (m) out[id] = m[1];
      else miss.push(name);
    }
    if (miss.length) console.log('  [提示词] background.js 里读不到：' + miss.join('、')
      + ' —— 面板上那几份的"默认值"会是空的，改了那两个常量名就回来同步 shared/prompts.mjs');
    bgCache = { sig, out };
    return out;
  } catch (e) {
    console.log('  [提示词] 读不了 background.js：' + ((e && e.message) || e));
    return {};
  }
}
