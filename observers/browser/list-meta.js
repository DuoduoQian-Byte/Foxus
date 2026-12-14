/* ============================================================================
 *  名单时间元数据：判断名单规则当前是否生效
 *
 *  处理两类延迟：
 *    · 白名单新条目有 5 分钟冷静期（whitelistMeta[域名].effectiveAt）；
 *    · 黑名单删除有 24 小时冷静期（blacklistMeta[域名].removeAt）。
 *
 *  纯函数：不依赖 chrome API、fs、DOM 与网络；加载方式与 site-kind.js 一致，
 *  挂载到 globalThis.FocusListMeta。
 *
 *  域名匹配使用 domain.js 的实现。名单条目可能包含端口，元数据键使用名单原始字符串，
 *  避免同域名不同端口合并为同一键。
 * ========================================================================== */

;(function (root, factory) {
  const api = factory(root);
  root.FocusListMeta = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const DOMAIN = root.FocusDomain;
  if (!DOMAIN) throw new Error('list-meta.js：要先加载 domain.js（globalThis.FocusDomain 不存在）');

  const WHITE_DELAY_MS = 5 * 60 * 1000;
  const BLACK_DELAY_MS = 24 * 3600 * 1000;

  const norm = (h) => DOMAIN.normHost(h);

  /** 判断两个域名是否相同（归一化后相等）。 */
  function same(a, b) {
    const x = norm(a), y = norm(b);
    return !!x && x === y;
  }

  /** 判断 parent 是否覆盖 child：相等或以 .parent 结尾。 */
  function covers(parent, child) {
    const p = norm(parent), c = norm(child);
    return !!p && !!c && (c === p || c.endsWith('.' + p));
  }

  /**
   * 在名单中查找命中 host 的原始条目，优先精确匹配，其次取最长后缀；
   * 未命中返回空串。
   */
  function matchRaw(host, list) {
    const h = norm(host);
    if (!h) return '';
    let best = '', bestRaw = '';
    for (const raw of list || []) {
      const d = norm(raw);
      if (!d) continue;
      if (h === d) return String(raw);
      if (h.endsWith('.' + d) && d.length > best.length) { best = d; bestRaw = String(raw); }
    }
    return bestRaw;
  }

  /** 返回命中条目的元数据，兼容历史归一键；不存在时返回 null。 */
  function metaOf(host, list, meta) {
    const raw = matchRaw(host, list);
    if (!raw) return null;
    const m = meta || {};
    return m[raw] || m[norm(raw)] || null;
  }

  /** 判断白名单条目是否生效；无元数据的旧数据视为生效。 */
  function whiteActive(host, list, meta, now) {
    const m = metaOf(host, list, meta);
    if (!m) return true;
    const at = Number(m.effectiveAt) || 0;
    return !at || at <= (Number(now) || Date.now());
  }

  /** 返回黑名单条目删除冷静期的剩余毫秒数，0 表示未进入删除冷静期。 */
  function blackRemoveLeft(host, list, meta, now) {
    const m = metaOf(host, list, meta);
    const at = Number(m && m.removeAt) || 0;
    const left = at - (Number(now) || Date.now());
    return left > 0 ? left : 0;
  }

  /** 返回名单中覆盖 host 的条目，不含完全相同的条目。 */
  function covering(host, list) {
    return (list || []).filter(e => !same(e, host) && covers(e, host));
  }

  /** 返回名单中被 host 覆盖的条目，不含完全相同的条目。 */
  function covered(host, list) {
    return (list || []).filter(e => !same(e, host) && covers(host, e));
  }

  /**
   * 计算新增名单条目前的关系（list 为 white 或 black）。
   * 仅返回关系，处理与文案由调用方负责。
   */
  function plan(host, list, settings, now) {
    const W = (settings && settings.whitelist) || [];
    const B = (settings && settings.blacklist) || [];
    const WM = (settings && settings.whitelistMeta) || {};
    const BM = (settings && settings.blacklistMeta) || {};
    const target = list === 'white' ? W : B;
    const other = list === 'white' ? B : W;
    const targetMeta = list === 'white' ? WM : BM;
    const exactTarget = target.find(e => same(e, host)) || '';
    const exactOther = other.find(e => same(e, host)) || '';
    return {
      host: String(host || ''),
      list,
      exactTarget,
      exactOther,
      // 目标已在黑名单删除冷静期内，再次添加视为撤销删除
      targetRemoving: !!(exactTarget && list === 'black'
        && Number((targetMeta[exactTarget] || {}).removeAt) > (Number(now) || Date.now())),
      sameCovering: covering(host, target),
      sameCovered: covered(host, target),
      otherCovering: covering(host, other),
      otherCovered: covered(host, other),
    };
  }

  /**
   * 执行惰性清理：到期黑名单条目执行删除，元数据表移除不在名单中的键；
   * 返回新对象，不修改入参。
   */
  function sweep(settings, now) {
    const s = settings || {};
    const t = Number(now) || Date.now();
    const W = (s.whitelist || []).slice();
    const B = (s.blacklist || []).slice();
    const WM = { ...(s.whitelistMeta || {}) };
    const BM = { ...(s.blacklistMeta || {}) };
    let changed = false;

    const nextB = B.filter(raw => {
      const m = BM[raw] || BM[norm(raw)];
      const at = Number(m && m.removeAt) || 0;
      if (!at || at > t) return true;
      changed = true;
      return false;
    });
    if (changed) {
      for (const raw of B) {
        if (nextB.includes(raw)) continue;
        delete BM[raw];
        delete BM[norm(raw)];
      }
    }
    // 父域生效后清除被覆盖的子域条目；父域处于冷静期时保留子域，避免放行空窗；
    // 仅处理父子域，不处理不同端口写法
    const wMeta = raw => WM[raw] || WM[norm(raw)] || null;
    const wActive = raw => {
      const m = wMeta(raw);
      const at = Number(m && m.effectiveAt) || 0;
      return !at || at <= t;
    };
    const nextW = W.filter(e => !W.some(p =>
      p !== e && norm(p) !== norm(e) && covers(p, e) && wActive(p)));
    if (nextW.length !== W.length) changed = true;
    // 元数据随名单清理，移除名单中不存在的条目
    for (const k of Object.keys(WM)) {
      if (!nextW.some(raw => raw === k || norm(raw) === norm(k))) { delete WM[k]; changed = true; }
    }
    for (const k of Object.keys(BM)) {
      if (!nextB.some(raw => raw === k || norm(raw) === norm(k))) { delete BM[k]; changed = true; }
    }
    return {
      changed,
      settings: { ...s, whitelist: nextW, blacklist: nextB, whitelistMeta: WM, blacklistMeta: BM },
    };
  }

  return {
    WHITE_DELAY_MS, BLACK_DELAY_MS,
    same, covers, matchRaw, metaOf, whiteActive, blackRemoveLeft,
    covering, covered, plan, sweep,
  };
});
