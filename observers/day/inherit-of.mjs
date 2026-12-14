// ============================================================================
//  情节定类：inheritOf
//
//  输入为 matchWindow 与 matchPage 已归属的判定条目（ep.epEvents），
//  输出 { kind, side, epInheritWhy }。
//
//  纯函数：不读盘、不重新归属、不调用 basisOf。
//  输入条目由归属层保证合格，占位行已在 link 层排除。
//  输入条目在转译层已带 basis 与 basisWhy（mappingOf 对旧行同样计算）。
//  规则按顺序短路：上一条不命中才检查下一条。
//  同一规则命中多条时取时间最近的一条：函数内部先按 writtenAt 倒序，
//  取首个命中项，调用方无需预先排序。
//  任一节点为拦截结论时记为 fun：拦截为已发生的事实，优先于身份基线与用户名单。
//
//  规则顺序与取值见 dev/2026-11-22-继承函数设计.md 第六节。
// ============================================================================

const IS_MASK = a => a === 'mask' || a === 'mask-release' || a === 'mask-off';
const isMaskEv = e => IS_MASK(e && e.action);
const S = v => String(v == null ? '' : v);
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const sideOf = e => (e && e.evSide === 'page') ? 'page' : 'win';
const whyOf = e => S(e && e.basisWhy);
const catOf = e => S(e && e.catSeen);
const siteOf = e => S(e && e.siteKind);
const hasScore = e => num(e && e.dSeen) != null && num(e && e.cSeen) != null;

const EMPTY = () => ({ kind: '', side: '', epInheritWhy: '' });
const hit = (e, kind, why) => ({
  kind,
  side: sideOf(e),
  epInheritWhy: S(why == null ? whyOf(e) : why),
});

/** 返回判定行的写入时刻，用于在多个命中项中取最近的一条。 */
const tOf = e => Number(e && e.writtenAt) || 0;

/** 返回输入中的首个命中项（输入已按时间倒序，最近优先）。 */
const first = (rows, test) => rows.find(test) || null;

/**
 * @param {Array<object>} list 某条情节的判定条目
 * @returns {{ kind: string, inheritWhy: string, side: string }}
 */
export function inheritOf(list) {
  // 最近优先：同一规则命中多条时取时间最近的一条。
  const rows = (list || []).filter(Boolean).sort((a, b) => tOf(b) - tOf(a));
  if (!rows.length) return EMPTY();
  let e;

  // ── 0 拦截 ─────────────────────────────────────
  // 存在实际拦截结论时，该段记为分心，不受身份与名单规则影响。
  if ((e = first(rows, isMaskEv))) return hit(e, 'fun');

  // ── 1 用户显式设置 ───────────────────────────────
  if ((e = first(rows, x => whyOf(x) === 'user-temp-release'))) return hit(e, 'fun');
  if ((e = first(rows, x => whyOf(x) === 'user-whitelist'))) return hit(e, 'work');
  if ((e = first(rows, x => whyOf(x) === 'user-blacklist'))) return hit(e, 'fun');
  if ((e = first(rows, x => whyOf(x) === 'user-appeal'))) {
    return hit(e, isMaskEv(e) ? 'fun' : 'work');
  }

  // ── 2 内置身份规则 ──────────────────────────────
  if ((e = first(rows, x => whyOf(x) === 'builtin-wx-moments'))) return hit(e, 'fun');
  if ((e = first(rows, x => whyOf(x) === 'builtin-wx-miniprogram'))) return hit(e, 'fun');
  if ((e = first(rows, x => whyOf(x) === 'builtin-wx-main'))) return hit(e, 'neutral');
  if ((e = first(rows, x => whyOf(x) === 'builtin-wx-floating'))) return hit(e, 'neutral');
  if ((e = first(rows, x => whyOf(x) === 'builtin-wx-appex'))) return hit(e, 'neutral');
  if ((e = first(rows, x => whyOf(x) === 'builtin-foxus-self'))) return hit(e, 'work');
  // 本地文件与 PDF 文档归为工作，与其他规则同一口径。
  if ((e = first(rows, x => whyOf(x) === 'builtin-local-file'))) return hit(e, 'work');
  if ((e = first(rows, x => whyOf(x) === 'builtin-installer'))) return hit(e, 'neutral');
  // 企业微信聊天主窗口：程序类别为 neutral，沟通类同样记为中性。
  // 须排在「程序类别且有分数放行归为工作」之前，否则低分放行的聊天会被记为工作。
  if ((e = first(rows, x => /^wxwork$/i.test(S(x.app)) && S(x.title).trim() === '企业微信'))) {
    return hit(e, 'neutral', 'wxwork-chat');
  }

  // ── 3 确定性规则 ────────────────────────────────
  if ((e = first(rows, x => whyOf(x) === 'rule-tool-site'))) return hit(e, 'work');
  if ((e = first(rows, x => whyOf(x) === 'rule-live-stream'))) return hit(e, 'fun');
  if ((e = first(rows, x => whyOf(x) === 'rule-page-behavior'))) return hit(e, 'fun');

  // 站点类别与程序类别均取最近一条有值的记录，
  // 不能扫描整个列表查找指定类别，否则类别中途更新时会取到旧值。
  const siteRow = first(rows, x => siteOf(x));
  const site = siteRow ? siteOf(siteRow) : '';
  const catRow = first(rows, x => catOf(x));
  const cat = catRow ? catOf(catRow) : '';

  // 站点类别：先判断娱乐，再判断工作与生活；mixed、trade 与未收录继续向下判断
  if (site === 'entertain') return hit(siteRow, 'fun');
  if (site === 'work' || site === 'life') return hit(siteRow, 'work');

  // 程序类别
  if (cat === 'work' || cat === 'system') return hit(catRow, 'work');
  if (cat === 'entertainment') return hit(catRow, 'fun');
  if (cat === 'neutral') {
    // 程序类别作为底稿：存在分数且放行时按分数记为工作，
    // 不在此层直接记为中性（拦截已在第 0 层处理）。
    const scoredPass = first(rows, x => hasScore(x) && x.action === 'pass');
    if (scoredPass) return hit(scoredPass, 'work');
    return hit(catRow, 'neutral');
  }

  // ── 4 有分数的结论 ─────────────────────────────────────────────
  if ((e = first(rows, x => hasScore(x) && num(x.cSeen) >= 0.6 && num(x.dSeen) >= 0.6))) {
    return hit(e, 'fun');
  }
  if ((e = first(rows, x => hasScore(x) && num(x.cSeen) >= 0.6 && num(x.dSeen) < 0.6))) {
    return hit(e, 'work');
  }

  // ── 5 缺结论 ────────────────────────────────────
  const noTopic = first(rows, x => whyOf(x) === 'fallback-no-topic');
  if (noTopic) {
    if (site === 'entertain') return hit(noTopic, 'fun');
    if (site === 'work' || site === 'life' || site === 'tool') {
      return hit(noTopic, 'work');
    }
    return EMPTY();
  }

  // fallback-image-only（以图片为主）与无内容同属无可判内容，
  // 按站点性质的处理一致，在此统一处理。
  const noContent = first(rows, x => whyOf(x) === 'fallback-no-content'
    || whyOf(x) === 'fallback-image-only');
  if (noContent) {
    if (site === 'entertain') return hit(noContent, 'fun');
    if (site === 'work' || site === 'life' || site === 'tool') {
      return hit(noContent, 'work');
    }
    return EMPTY();
  }

  if ((e = first(rows, x => hasScore(x) && num(x.cSeen) < 0.6 && num(x.dSeen) >= 0.6))) {
    return hit(e, 'fun');
  }
  if ((e = first(rows, x => hasScore(x) && num(x.cSeen) < 0.6 && num(x.dSeen) < 0.6))) {
    return hit(e, 'work');
  }

  // 模型失败、未判与其他情况不继承，交由 classifyOne 的 ④ 至 ⑧ 处理
  return EMPTY();
}
