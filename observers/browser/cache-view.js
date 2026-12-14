/* ============================================================================
 *  缓存视图的计数与合并：桌面页面与插件面板共用同一实现
 *
 *  两端分别实现会导致计数不一致：桌面页签使用原始条目数，插件面板使用合并后的行数，
 *  站点性质页签与表体使用的集合范围也不同。
 *
 *  本模块仅负责计算显示内容，不读写存储、不依赖 DOM 与 chrome API；
 *  调用方提供设置并绘制结果。
 *
 *  加载方式与 pass-rules.js 一致：普通脚本，挂载到 globalThis.FocusCacheView，
 *  Node 侧可直接 require。
 * ========================================================================== */

;(function (root, factory) {
  const api = factory();
  root.FocusCacheView = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const KINDS = ['work', 'life', 'trade', 'mixed', 'entertain', 'unknown'];

  /**
   * 页面结论：按网址与写入时刻合并双键，过滤过期条目。
   *
   * 同一页面存储两份（id 键与 url 键，写入时刻相同），属于同一份缓存的两个索引。
   * 表格与页签均按合并后的页面数统计。
   *
   * @returns {{rows:Array<{keys:string[],labels:string[],e:object,hits:number}>, indexes:number, total:number, hosts:number}}
   *   rows    合并后未过期的行（按写入时间倒序）；keys 为完整存储键，labels 为 id 或 url
   *           hits 为该页面全部索引的命中次数之和
   *   indexes 未过期的索引条数
   *   total   存储中的总条数（含过期条目）
   *   hosts   这些行覆盖的域名数
   */
  function verdictRows(cache, ttlMs, now) {
    const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : 86400000;
    const at = Number(now) || Date.now();
    const all = cache && typeof cache === 'object' ? cache : {};
    const rows = [];
    const seen = new Map();
    let indexes = 0;
    let total = 0;
    const hosts = new Set();
    const urls = new Set();
    for (const k of Object.keys(all)) {
      const e = all[k];
      if (!e || typeof e !== 'object') continue;
      total++;
      if (at - (Number(e.at) || 0) >= ttl) continue;
      indexes++;
      const gk = String(e.url || '') + '|' + (Number(e.at) || 0);
      const hit = seen.get(gk);
      // 命中次数按存储键记录，合并时须相加，仅取首个键会遗漏另一键的复用次数
      if (hit) {
        hit.keys.push(String(k));
        hit.labels.push(String(k).split(':')[0]);
        hit.hits += Number(e.hits) || 0;
        continue;
      }
      const row = { keys: [String(k)], labels: [String(k).split(':')[0]], e, hits: Number(e.hits) || 0 };
      seen.set(gk, row);
      rows.push(row);
      try {
        const h = new URL(String(e.url || '')).hostname;
        if (h) hosts.add(h);
        if (e.url) urls.add(String(e.url));
      } catch { /* 旧条目缺少网址时跳过 */ }
    }
    rows.sort((a, b) => (Number(b.e.at) || 0) - (Number(a.e.at) || 0));
    // rows 为结论条数，urls 为不同网址数，二者之差为同一网址重复判定的条数
    return { rows, indexes, total, hosts: hosts.size, urls: urls.size };
  }

  /**
   * 站点性质：将 siteKinds（六类）与工具站合并为一张表。
   *
   * @returns {{kinds:Array, tools:Array}}
   *   kinds 站点性质行，不含工具站
   *   tools 工具站行（授权信息，非判定结论）
   */
  function siteRows(siteKinds, toolSites) {
    const kinds = [];
    // 工具站表示授权，同一域名同时出现时按工具站显示，避免表格重复
    const toolSet = new Set(Object.entries(toolSites || {})
      .filter(([, v]) => v && Array.isArray(v.paths)).map(([h]) => h));
    for (const [host, v] of Object.entries(siteKinds || {})) {
      if (toolSet.has(host)) continue;
      const kind = (v && KINDS.includes(v.kind)) ? (v.kind === 'unknown' ? 'mixed' : v.kind) : '';
      if (!kind) continue;
      kinds.push({
        host,
        kind,
        scope: v && typeof v.scope === 'string' ? v.scope : 'entry',
        paths: v && Array.isArray(v.paths) ? v.paths : [],
        by: (v && v.by) || 'ai',
        at: Number(v && v.at) || 0,
        reason: String((v && v.reason) || ''),
      });
    }
    kinds.sort((a, b) => a.host.localeCompare(b.host));
    const tools = Object.entries(toolSites || {})
      .filter(([, v]) => v && Array.isArray(v.paths))
      .map(([host, v]) => ({ host, paths: v.paths.filter(Boolean), by: v.by || 'user' }))
      .sort((a, b) => a.host.localeCompare(b.host));
    return { kinds, tools };
  }

  return { verdictRows, siteRows, KINDS };
});
