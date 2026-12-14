/* ============================================================================
 *  站点类别表：站点性质判定
 *
 *  该表替代原布尔名单（feedSites），用于区分五类站点及未判定：
 *
 *    work      办公与学习           主要用途为搜索、文档与编辑器
 *    life      生活、政务与金融     主要用途为查询、办理、缴费与查看账户
 *    trade     交易                 主要用途为浏览商品、加购、下单与支付
 *    entertain 娱乐与消遣           默认打开为推荐流，或单一不可导航应用
 *    mixed     混合                 同一域名下存在两种主要用途
 *    unknown   未判定               未判定、条目过期或判据不明确
 *
 *  本模块仅负责查询类别，使用方式由调用方决定（路由见 content.js 的
 *  rulesBeforeContent 与 rulesAfterContent）。
 *
 *  旧布尔表 feedSites 已删除，条目并入 siteKinds，siteKinds 为唯一数据源。
 *
 *  本文件不含平台依赖：不使用 chrome API、fs、DOM 与 location；
 *  加载方式与 pass-rules.js 一致，挂载到 globalThis.FocusSiteKind。
 * ========================================================================== */

;(function (root, factory) {
  const api = factory(root);
  root.FocusSiteKind = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // 域名归一实现位于 domain.js，扩展按 manifest 顺序加载，Node 侧使用 shared/domain.mjs；
  // 缺失时直接报错，不另行实现
  const DOMAIN = root.FocusDomain;
  if (!DOMAIN) throw new Error('site-kind.js：要先加载 domain.js（globalThis.FocusDomain 不存在）');

  /**
   * 六类站点，顺序即界面显示顺序。
   */
  const KINDS = [
    { key: 'work',      label: '办公 / 学习' },
    { key: 'life',      label: '生活 / 政务 / 金融' },
    { key: 'trade',     label: '交易' },
    { key: 'mixed',     label: '混合' },
    { key: 'entertain', label: '娱乐 / 消遣' },
    { key: 'unknown',   label: '未判定' },
  ];
  const KEYS = KINDS.map((k) => k.key);

  /** 作用范围：整站、仅默认入口或指定路径前缀。 */
  const SCOPES = ['site', 'entry', 'path'];

  const byKey = (k) => KINDS.find((x) => x.key === k) || null;
  const labelOf = (k) => (byKey(k) || KINDS[KINDS.length - 1]).label;

  /** 域名归一化，使用 domain.js 的实现。 */
  function normHost(h) {
    return DOMAIN.normHost(h);
  }

  /** 归一路径前缀：以 / 开头、去除查询串，保证 /search?q= 与 /search 可匹配。 */
  function normPaths(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const p of list.slice(0, 12)) {
      let s = String(p || '').trim();
      if (!s) continue;
      if (!s.startsWith('/')) s = '/' + s;
      const q = s.search(/[?#]/);
      if (q >= 0) s = s.slice(0, q);
      if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
      if (!out.includes(s)) out.push(s);
    }
    return out;
  }

  /**
   * 将记录归一为规范结构，无法识别时返回 null（调用方按未判定处理）。
   * @param {any} raw
   * @returns {{kind:string, scope:string, paths:string[], by:string, at:number, reason:string, confidence:number|null}|null}
   */
  function normEntry(raw) {
    if (!raw || typeof raw !== 'object' || !raw.kind) return null;
    // 不使用 unknown：非法值与旧数据中的 unknown 均按 mixed 读取，走正常页面判定
    let kind = KEYS.includes(raw.kind) ? raw.kind : 'mixed';
    if (kind === 'unknown') kind = 'mixed';
    return {
      kind,
      scope: SCOPES.includes(raw.scope) ? raw.scope : 'entry',
      paths: normPaths(raw.paths),
      by: raw.by === 'user' ? 'user' : 'ai',
      at: Number(raw.at) || 0,
      reason: String(raw.reason || '').slice(0, 80),
      confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : null,
      // 默认入口是否为无终点的推荐流，仅对 mixed 有意义：
      // true 表示算法排序的信息流，首页走行为规则；false 表示编选列表
      feed: raw.feed === true,
    };
  }

  /**
   * 查询域名的站点类别：优先精确匹配，其次按后缀匹配。
   *
   * @param {string} host
   * @param {{siteKinds?:object}} settings 扩展或服务端设置
   * @param {number} ttlDays 站点性质缓存有效期（天），0 或空按 1 天
   * @param {number} [now]
   * @returns {{entry:object, host:string}|null} 过期或无记录时返回 null
   */
  function kindOf(host, settings, ttlDays, now) {
    const h = normHost(host);
    if (!h) return null;
    const nowMs = Number(now) || Date.now();
    const ttl = (Number(ttlDays) > 0 ? Number(ttlDays) : 1) * 86400000;
    const fresh = (raw) => {
      const e = normEntry(raw);
      if (!e) return null;
      // 缺少 at 的旧条目不过期：按过期处理会导致首页重复调用模型
      if (e.at && nowMs - e.at >= ttl) return null;
      return e;
    };

    const map = (settings && settings.siteKinds) || {};
    // 取最长后缀匹配，父域与子域同时存在时优先子域；
    // 键按 domain.js 归一化，取值时使用原键
    let exactRaw = '', bestRaw = '', bestLen = -1;
    for (const raw of Object.keys(map)) {
      const d = normHost(raw);
      if (!d) continue;
      if (d === h) { exactRaw = raw; break; }
      if (h.endsWith('.' + d) && d.length > bestLen) { bestRaw = raw; bestLen = d.length; }
    }
    const hitRaw = exactRaw || bestRaw;
    if (hitRaw) {
      const e = fresh(map[hitRaw]);
      if (e) return { entry: e, host: normHost(hitRaw) };
    }
    return null;
  }

  /** 判断路径前缀是否命中地址，前缀按路径段匹配。 */
  function pathHit(paths, pathname) {
    const p = String(pathname || '/');
    for (const pre of paths || []) {
      if (pre === '/' || p === pre || p.startsWith(pre + '/')) return true;
    }
    return false;
  }

  return { KINDS, KEYS, SCOPES, labelOf, normHost, normEntry, kindOf, pathHit };
});
