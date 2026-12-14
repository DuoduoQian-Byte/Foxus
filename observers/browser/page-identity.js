/* ============================================================================
 *  内容身份：判断页面属于哪条内容的唯一实现
 *
 *  此前该判断有两份实现且规则不同：内容指纹身份层与身份键，
 *  对搜索页、canonical、og:url 与无 ID 页面的回退规则不一致，
 *  同一页面在不同缓存中可能对应两个身份。
 *
 *  当前输出两档：
 *    · key：结论仓库与对话页限频使用的身份键（search、id 或 url）；
 *    · fp：内容指纹的身份层，不含正文；
 *    · kind 与 via：分支类型与面板诊断使用。
 *
 *  统一优先级为内容 ID、搜索词、地址。旧身份键将搜索词置于首位，
 *  仅同时具有强内容 ID 与搜索词的页面受影响，读取端使用旧键双查。
 *  key 的 id 分支包含域名，避免不同站同编号共用结论；旧条目按 url 校验同站。
 *  fp 的六层规则保持不变，修改会使会话缓存失效。
 *  纯函数：不依赖 chrome API、DOM 与 location，事实由调用方传入。
 *  加载方式与 page-basis.js 相同，挂载到 globalThis。
 * ========================================================================== */
;(function (root, factory) {
  const api = factory();
  root.FocusPageIdentity = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 跟踪参数规则由本文件维护，content.js 仅调用，不另行保存副本
  const TRACKING_PARAM =
    /^(utm_|spm_|spmid$|vd_source$|from$|from_source$|from_spmid$|share_|trackid$|buvid|seid|bbid|msource|hotRank$|live_from$|csource$|share_source$|share_medium$|plat_id$|broadcast_type$|is_room_feed$|navhide$|bsource$|xsec_|tab$)/i;

  function isNoiseParam(k, v) {
    if (/^(msclkid|bizPassParams)$/i.test(k)) return true;
    if (!/^(ch|st|vt)$/i.test(k)) return false;
    const s = String(v == null ? '' : v);
    if (s === '' || s === 'null' || s === 'undefined') return true;
    if (s.includes('@')) return true;
    if (/^(sem|seo|ad|ads|social|feed|spm)_/i.test(s)) return true;
    return /^\d{6,}$/.test(s);
  }

  function shortHash(s) {
    let h = 5381;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(16);
  }

  /** 去除跟踪参数、排序参数并去除锚点，保留作为路径的 hash。 */
  // MSN 与 Bing 的会话参数会随每次访问变化，须在对应域名下剔除，
  // 避免地址键频繁变化导致缓存无法命中
  const MS_SESSION_HOST = /(^|\.)(msn\.com|msn\.cn|bing\.com)$/i;
  const MS_SESSION_PARAM = /^(cvid|ocid|ei)$/i;

  function stripTracking(href) {
    try {
      const u = new URL(href);
      const msHost = MS_SESSION_HOST.test(u.hostname);
      const keep = [...u.searchParams.entries()]
        .filter(([k, v]) => !TRACKING_PARAM.test(k) && !isNoiseParam(k, v)
          && !(msHost && MS_SESSION_PARAM.test(k)))
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      u.search = '';
      for (const [k, v] of keep) u.searchParams.append(k, v);
      u.hash = u.hash.replace(/^#/, '').startsWith('/') ? u.hash : '';
      return u.toString();
    } catch {
      return String(href || '');
    }
  }

  /** 判断 canonical 指向具体内容：路径段少于当前地址时不予采信。 */
  function canonicalIsSpecific(c, href) {
    try {
      const segs = u => u.pathname.split('/').filter(Boolean).length;
      return segs(new URL(c, href)) >= segs(new URL(href));
    } catch { return true; }
  }

  /**
   * @param {object} f 事实：
   *   href / host / keyword / canonical / ogUrl / identifier{value,source} / title / mainText
   * @returns {{key:string, kind:'content'|'search', fp:string, via:string, id:string, strongId:boolean, keyword:string}}
   */
  function contentIdentity(f) {
    const o = f || {};
    const href = String(o.href || '');
    const host = String(o.host || '');
    let origin = '';
    try { origin = new URL(href).origin; } catch { /* 地址格式异常时按空处理 */ }

    const idt = o.identifier || {};
    const id = String(idt.value || '').trim();
    // 判据为标识值非空且来源不是地址栏整条路径；地址栏中的编号段可用
    const strongId = !!(id && idt.source !== '地址栏');
    const kw = String(o.keyword || '').trim();

    // ── 身份键（结论仓库与对话页限频）──
    // id 分支包含域名，避免不同站同编号共用结论
    let key = '';
    let kind = 'content';
    if (strongId) {
      key = 'id:' + host + ':' + id.slice(0, 120);
    } else if (kw) {
      key = 'search:' + host + ':' + kw;
      kind = 'search';
    } else {
      key = 'url:' + shortHash(stripTracking(href));
    }

    // ── 内容指纹身份层（不含正文）──
    // 六层顺序保持不变
    let fp = '';
    let via = '';
    if (strongId) {
      fp = 'id:' + id;
      via = '内容ID';
    } else if (kw) {
      fp = 'search:' + shortHash(stripTracking(href));
      via = '地址栏（带搜索词）';
    } else {
      const canonical = String(o.canonical || '').trim();
      if (canonical && canonicalIsSpecific(canonical, href)) {
        fp = 'canonical:' + shortHash(canonical);
        via = 'canonical 标签';
      } else if (String(o.ogUrl || '').trim()) {
        const og = String(o.ogUrl).trim();
        fp = 'ogurl:' + shortHash(og);
        via = 'og:url';
      } else {
        const clean = stripTracking(href);
        if (clean && clean !== origin + '/') {
          fp = 'url:' + shortHash(clean);
          via = '地址栏（已去跟踪参数）';
        } else {
          fp = 'text:' + shortHash(String(o.title || '') + '\n' + String(o.mainText || ''));
          via = '标题+正文（模糊，仅兜底）';
        }
      }
    }

    return { key, kind, fp, via, id, strongId, keyword: kw };
  }

  /**
   * 返回旧身份键，仅用于读取时双查。
   * 无域名的 id 键须用条目中的 url 校验同站；旧 search 优先键仅用于同时具有强 ID
   * 与搜索词的页面。
   */
  function legacyKeys(idn, host) {
    const out = [];
    if (!idn || !idn.strongId) return out;
    out.push({ key: 'id:' + String(idn.id || '').slice(0, 120), verifyHost: true });
    if (idn.keyword) out.push({ key: 'search:' + String(host || '') + ':' + idn.keyword, verifyHost: false });
    return out;
  }

  return { contentIdentity, legacyKeys, stripTracking, shortHash, canonicalIsSpecific };
});
