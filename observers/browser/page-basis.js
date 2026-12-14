/* ============================================================================
 *  网页依据：dev/网页依据对照表.md 的代码实现
 *
 *  唯一职责：根据当前页面命中的规则，按固定优先级输出一个 bt
 *  （{hits|call|reuse|subject}），作为 mkBt() 的入参，由服务端 buildBasisTrace()
 *  计算为 basis 与 basisWhy。
 *
 *  本函数不决定是否拦截；动作（遮罩、放行、送 AI）由 content.js 的出口决定，
 *  此处仅确定依据。
 *  纯函数：不依赖 chrome API、DOM、location 与存储，事实由调用方传入。
 *  优先级仅在此处维护，调整顺序会改变依据码，须先修改对照表。
 *  加载方式受 MV3 约束：content script 不能使用 ESM 静态 import，
 *  因此以普通脚本挂载到 globalThis，由 manifest 顺序加载。
 * ========================================================================== */
;(function (root, factory) {
  const api = factory();
  root.FocusPageBasis = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const hits = (slot, ruleId, value) => {
    const h = { ruleId };
    if (value !== undefined) h.value = value;
    return { hits: { [slot]: h } };
  };

  /**
   * 计算网页依据，按优先级命中即返回。
   *
   * @param {object} f 事实集合；仅传入命中的项，缺省表示未命中。
   *   releasedOnce / localFile / modeOff / whitelist / tempRelease / blacklist / appeal
   *   toolSite / live / siteKindUnknown
   *   siteFreeEntry（配 siteFreeKind = 'work' | 'life'）
   *   noContent / siteEntertain / siteFreeNoBody（配 siteFreeKind）/ imageOnly
   *   feedMindless / noTopic
   *   aiFailed / lowConf / aiCached / aiCall
   *   reuse = 'cache' | 'session' | 'throttle'
   *   queued / session / noVerdict
   * @returns {null|{hits?:object, call?:string, reuse?:string, subject?:string}}
   */
  function pageBasisOf(f = {}) {
    // 0 本次放行（用户显式操作，与桌面侧同一优先级）
    if (f.releasedOnce) return hits('user', 'user-release', 'once');
    // 1 本地文件（file://）
    if (f.localFile) return hits('builtin', 'local-file');
    // 2 判定模式关闭
    if (f.modeOff) return hits('builtin', 'mode-off');
    // 3 域名白名单
    if (f.whitelist) return hits('user', 'page-whitelist', 'domain');
    // 4 临时放行
    if (f.tempRelease) return hits('user', 'user-release', 'timed');
    // 5 域名黑名单
    if (f.blacklist) return hits('user', 'user-block');
    // 6 申诉采纳（当前页面）
    if (f.appeal) return hits('user', 'user-appeal');
    // 7 工具站免判
    if (f.toolSite) return hits('rule', 'site-tool');
    // 8 直播与实时流
    if (f.live) return hits('rule', 'site-live');
    // 9 站点性质未判：非结论，不写流水
    if (f.siteKindUnknown) return null;
    // 10 站点类别免判（首页或把握充分）
    if (f.siteFreeEntry) return hits('rule', 'site-free', f.siteFreeKind);
    // 11 无可用内容
    if (f.noContent) return { subject: 'no-content' };
    // 12 娱乐站类别
    if (f.siteEntertain) return hits('rule', 'site-entertain');
    // 13 站点类别免判（无正文页面）
    if (f.siteFreeNoBody) return hits('rule', 'site-free', f.siteFreeKind);
    // 14 以图片为主
    if (f.imageOnly) return { subject: 'image-only' };
    // 18 信息流无目的浏览
    if (f.feedMindless) return hits('rule', 'site-feed');
    // 19 与 21 无主题（信息流、首页与其余情况）
    if (f.noTopic) return { subject: 'no-topic' };
    // 22 模型无返回
    if (f.aiFailed) return { subject: 'ai-failed', call: 'page' };
    // 28 模型有结论但分数或把握未达门槛
    if (f.lowConf) {
      return { subject: 'low-conf', call: 'page', ...(f.aiCached ? { reuse: 'cache' } : {}) };
    }
    // 23 与 26 页面结论缓存，或对话正文为空时沿用上次结论
    if (f.reuse === 'cache') return { reuse: 'cache', call: 'page' };
    // 25 对话页限频（同一会话 10 分钟内）
    if (f.reuse === 'session') return { reuse: 'session', call: 'page' };
    // 24 同站降频（本轮不判定）
    if (f.reuse === 'throttle') return { reuse: 'throttle' };
    // 29 模型给出结论且达到门槛
    if (f.aiCall) return { call: 'page', ...(f.aiCached ? { reuse: 'cache' } : {}) };
    // 30 结论未到（占位行）
    if (f.queued) return { subject: 'queued' };
    // 32 会话起始行：表示刚切换到该页面，不是排队也不是结论；
    //    仅用于 Day 归属，basis 仍为 pending
    if (f.session) return { subject: 'session' };
    // 31 尚无结论（页面刚打开，规则与模型均未返回）
    if (f.noVerdict) return { subject: 'no-verdict' };
    // 未命中任何档位，调用方不写流水
    return null;
  }

  return { pageBasisOf };
});
