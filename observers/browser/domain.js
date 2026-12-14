/* ============================================================================
 *  域名归一：全项目唯一实现
 *
 *  判断两种写法是否属于同一站点。规则为：
 *    转为小写，去除协议、路径、端口与开头的 www.。
 *
 *  该实现统一名单的读写口径：此前内容脚本仅归一当前主机，不归一名单键，
 *  用户填写 www.example.com 时不会生效。
 *
 *  纯函数：不依赖 chrome API、DOM 与 location。
 *  加载方式与 page-basis.js 相同，挂载到 globalThis.FocusDomain；
 *  Node 侧通过 shared/domain.mjs 再导出。
 * ========================================================================== */
;(function (root, factory) {
  const api = factory();
  root.FocusDomain = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** 归一主机名：小写、去除协议、路径、端口与开头的 www.；空值返回空串。 */
  function normHost(h) {
    let s = String(h == null ? '' : h).trim().toLowerCase();
    if (!s) return '';
    s = s.replace(/^[a-z]+:\/\//, '');      // 协议
    s = s.split('/')[0].split('?')[0].split('#')[0];
    s = s.replace(/:\d+$/, '');             // 端口
    s = s.replace(/\.+$/, '');              // 结尾的点，兼容 DNS 绝对名写法
    s = s.replace(/^www\./, '');
    return s;
  }

  /**
   * 在域名键集合中查找最具体的命中：优先精确匹配，其次按后缀匹配并取最长者。
   *
   * 不能命中首个后缀即返回：父域与子域同时存在时，父域会先命中，
   * 导致子域使用父域的类别。
   *
   * @param {string} host   待查询主机（先归一化）
   * @param {string[]} keys 候选键（先归一化）
   * @returns {string} 命中的键（归一化写法），未命中返回空串
   */
  function bestHostKey(host, keys) {
    const h = normHost(host);
    if (!h) return '';
    let best = '';
    for (const raw of keys || []) {
      const d = normHost(raw);
      if (!d) continue;
      if (h === d) return d;                                  // 精确匹配优先返回
      if (h.endsWith('.' + d) && d.length > best.length) best = d;
    }
    return best;
  }

  return { normHost, bestHostKey };
});
