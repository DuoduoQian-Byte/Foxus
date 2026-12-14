// ============================================================================
//  basisTrace 构造与 basis / basisWhy 计算。
//
//  全项目唯一入口：各写端的判定出口调用 buildBasisTrace 一次，
//  服务端将三个结果原样落盘，不再从 src / by / why / label 反推。
//
//  纯函数：不读盘、不读取时间、不联网、不调用模型。
//  仅按优先级匹配：按顺序判断，命中第一条即返回，后续逻辑不执行。
//     不做拒收处理：任何输入均会得到一个结果，无法识别的层直接跳过。
//  全部未命中时返回 fallback / fallback-no-content，不抛出异常。
//
//  规则顺序以本文件为准。
//
//  btVersion 为 2，形态为 hits 三槽对象、call 位于顶层，不含 provenance 与 state。
//  读端不检查版本号：两种版本形状相同，缺失字段一律按空值处理。
// ============================================================================

export const BASIS_TRACE_VERSION = 2;

/**
 * basisWhy → 界面显示文本。
 * 仅用于界面展示，不参与计算；计算仅使用下方映射表与优先级顺序。
 */
export const BASIS_WHY_TEXT = {
  'user-whitelist': '用户白名单',
  'user-blacklist': '用户黑名单',
  'user-temp-release': '用户临时放行',
  'user-appeal': '申诉采纳',
  'builtin-foxus-self': 'Foxus 自身',
  'builtin-wx-main': '微信主窗口',
  'builtin-wx-floating': '微信基础功能浮层',
  'builtin-wx-moments': '朋友圈',
  'builtin-wx-miniprogram': '小程序',
  'builtin-wx-appex': '微信内置浏览器身份基线',
  'builtin-installer': '安装/卸载程序',
  'builtin-mode-off': '休眠',
  'builtin-local-file': '本地文件 / 本地地址',
  'ai-page-content': '网页内容判定',
  'ai-win-coarse': '程序类别判定',
  'ai-win-title': '标题判定',
  'ai-win-sample': '抽样判定',
  'ai-win-content': '正文判定',
  'ai-win-vision': '读图判定',
  'rule-tool-site': '工具站',
  'rule-work-site': '工作类站点',
  'rule-life-site': '生活类站点',
  'rule-live-stream': '直播',
  'rule-entertain-site': '娱乐站',
  'rule-page-behavior': '信息流无目的浏览',
  'rule-work-app': '办公学习类程序',
  'rule-neutral-app': '中性程序',
  'rule-entertain-app': '娱乐类程序',
  'rule-system-app': '系统软件',
  'cache-window-content': '沿用桌面内容结论',
  'cache-page-content': '沿用网页内容结论',
  'cache-site-revisit-throttle': '同站降频',
  'cache-ai-session-reuse': '会话限频',
  'fallback-low-conf': '把握不足',
  'fallback-no-content': '无内容',
  'fallback-image-only': '以图片为主',
  'fallback-no-topic': '无主题',
  'fallback-no-verdict': '无结论',
  'fallback-ai-failed': '模型失败',
  'win-queued': '排队中',
  'page-queued': '排队中',
  'win-session': '会话开始',
  'page-session': '会话开始',
};

// ── 命中项 → basisWhy ──────────────────────────────────────────────
const BUILTIN_WHY = {
  'wx-moments': 'builtin-wx-moments',
  'wx-mp': 'builtin-wx-miniprogram',
  'wx-main': 'builtin-wx-main',
  'wx-toolwin': 'builtin-wx-floating',
  'wx-appex': 'builtin-wx-appex',
  self: 'builtin-foxus-self',
  installer: 'builtin-installer',
  'mode-off': 'builtin-mode-off',
  'local-file': 'builtin-local-file',
};

const USER_WHY = {
  'user-release': 'user-temp-release',
  'user-allow': 'user-whitelist',
  'page-whitelist': 'user-whitelist',
  'user-block': 'user-blacklist',
  'user-appeal': 'user-appeal',
};

const CAT_WHY = {
  work: 'rule-work-app',
  neutral: 'rule-neutral-app',
  entertainment: 'rule-entertain-app',
  system: 'rule-system-app',
};

const SUBJECT_WHY = {
  'low-conf': 'fallback-low-conf',
  'no-content': 'fallback-no-content',
  // 与「无可用内容」分开：以图片为主的页面并非无法采集内容，
  // 两种情况后续处理不同，需使用不同取值。
  'image-only': 'fallback-image-only',
  'no-topic': 'fallback-no-topic',
  'no-verdict': 'fallback-no-verdict',
  'ai-failed': 'fallback-ai-failed',
};

const CALL_WHY = {
  page: 'ai-page-content',
  coarse: 'ai-win-coarse',
  title: 'ai-win-title',
  sample: 'ai-win-sample',
  content: 'ai-win-content',
  vision: 'ai-win-vision',
};

const S = v => (v == null ? '' : String(v));

/** 提取命中项；非对象时视为未命中。 */
function hitOf(hit) {
  if (!hit || typeof hit !== 'object' || Array.isArray(hit)) return null;
  return { ruleId: S(hit.ruleId), value: S(hit.value) };
}

// ── 计算：按优先级顺序判断，命中即返回 ──────────────────────────────
function pickBasis(basisTrace) {
  const { btSide: side, hits, call, reuse, subject } = basisTrace;
  const { user, builtin, rule } = hits;
  const win = side !== 'page';

  // 0 结论未返回
  if (subject === 'queued') {
    return { basis: 'pending', basisWhy: win ? 'win-queued' : 'page-queued' };
  }
  // 0.5 会话起始行：不是排队，也不是结论，仅标记该会话的开始时刻。
  //     basis 仍为 pending，Day、日志与证据的过滤口径均依赖该值。
  if (subject === 'session') {
    return { basis: 'pending', basisWhy: win ? 'win-session' : 'page-session' };
  }

  // 1 用户显式指定
  if (user) {
    const why = USER_WHY[user.ruleId];
    if (why) return { basis: 'user', basisWhy: why };
  }

  // 2 内置身份规则
  if (builtin) {
    const why = BUILTIN_WHY[builtin.ruleId];
    if (why) return { basis: 'builtin', basisWhy: why };
  }

  // 3 确定性规则
  if (rule) {
    if (rule.ruleId === 'site-tool') return { basis: 'rule', basisWhy: 'rule-tool-site' };
    if (rule.ruleId === 'site-live') return { basis: 'rule', basisWhy: 'rule-live-stream' };
    if (rule.ruleId === 'site-feed') return { basis: 'rule', basisWhy: 'rule-page-behavior' };
    if (rule.ruleId === 'site-entertain') return { basis: 'rule', basisWhy: 'rule-entertain-site' };
    if (rule.ruleId === 'site-free') {
      if (rule.value === 'life') return { basis: 'rule', basisWhy: 'rule-life-site' };
      if (rule.value === 'work') return { basis: 'rule', basisWhy: 'rule-work-site' };
    }
    if (rule.ruleId === 'cat-rule') {
      const why = CAT_WHY[rule.value];
      if (why) return { basis: 'rule', basisWhy: why };
    }
  }

  // 4 缺少结论
  if (subject) {
    const why = SUBJECT_WHY[subject];
    if (why) return { basis: 'fallback', basisWhy: why };
  }

  // 5 有分数的结论：先沿用，再使用本次调用
  if (reuse === 'cache') {
    return { basis: 'cache', basisWhy: win ? 'cache-window-content' : 'cache-page-content' };
  }
  if (reuse === 'throttle') return { basis: 'cache', basisWhy: 'cache-site-revisit-throttle' };
  if (reuse === 'session') return { basis: 'cache', basisWhy: 'cache-ai-session-reuse' };
  if (call !== 'none') {
    const why = CALL_WHY[call];
    if (why) return { basis: 'ai', basisWhy: why };
  }

  // 全部未命中：兜底。
  return { basis: 'fallback', basisWhy: 'fallback-no-content' };
}

/**
 * 构造 basisTrace 并计算 basis / basisWhy。
 *
 * @param {object} input
 * @param {'win'|'page'} input.side        判定侧别（缺省为 win）
 * @param {{user:?object, builtin:?object, rule:?object}} input.hits 每层最多一条
 * @param {string} input.call              结论的产生方式（缺省 'none'）
 * @param {string} input.reuse             是否沿用（缺省 'none'）
 * @param {string} input.subject           缺失项（缺省 ''）
 * @returns {{ basis: string, basisWhy: string, basisTrace: object }}
 */
export function buildBasisTrace(input = {}) {
  const side = input.side === 'page' ? 'page' : 'win';
  const raw = input.hits && typeof input.hits === 'object' ? input.hits : {};
  const basisTrace = {
    btVersion: BASIS_TRACE_VERSION,
    btSide: side,
    hits: { user: hitOf(raw.user), builtin: hitOf(raw.builtin), rule: hitOf(raw.rule) },
    call: S(input.call) || 'none',
    reuse: S(input.reuse) || 'none',
    subject: S(input.subject),
  };
  const r = pickBasis(basisTrace);
  return { basis: r.basis, basisWhy: r.basisWhy, basisTrace };
}
