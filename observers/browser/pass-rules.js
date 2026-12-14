/* ============================================================================
 *  放行规则：浏览器插件与桌面端共用同一份源码
 *
 *  四种出口为产品约定，两端实现须一致，避免同一操作表现不同。
 *
 *  本文件不含平台依赖：不使用 chrome API、fs、DOM 与 location；
 *  配额与临时放行的存储位置由调用方注入（见 state）。
 *  网页端使用 chrome.storage.local，桌面端使用本地服务文件。
 *
 *  加载方式受 MV3 约束：以普通脚本挂载到 globalThis，
 *  扩展按 manifest 顺序加载，桌面端通过 import() 加载；
 *  末尾同时设置 globalThis 与 module.exports。
 *
 *  四种出口：
 *    本次放行：仅放行当前内容，内容变化后重新判定；
 *    放行 3、5 或 10 分钟：整段时间放行，适用于连续使用。
 *    每种出口每天仅可使用一次，以限制使用频率。
 *    每日额度在读取时按日期重置，不使用定时器。
 * ========================================================================== */

;(function (root, factory) {
  const api = factory();
  root.FocusPassRules = api;
  // Node（桌面端）用 import() 或 require 拿
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 四种出口。key 为存储字段名，不可修改，否则无法读取旧数据。
     最后一档为 10 分钟，对应 key 为 m10；旧 m15 配额不再识别。 */
  const PASS_KINDS = [
    { key: 'once', label: '本次放行', minutes: 0 },
    { key: 'm3',   label: '放行 3 分钟',  minutes: 3 },
    { key: 'm5',   label: '放行 5 分钟',  minutes: 5 },
    { key: 'm10',  label: '放行 10 分钟', minutes: 10 },
  ];

  const pad2 = (n) => String(n).padStart(2, '0');
  function todayStr(now = Date.now()) {
    const d = new Date(now);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  /**
   * 将任意来源的状态整理为当天有效状态。
   *
   * state 形状：{ day, used: { [key]: true }, tempPasses: { [目标]: 到期时刻 } }
   *
   * used 为配额，四种各一次，两端共用；
   * tempPasses 为临时放行，按目标记录：网页端为域名，桌面端为进程名，互不影响。
   */
  function normalizeState(raw, now = Date.now()) {
    const day = todayStr(now);
    const src = raw && typeof raw === 'object' ? raw : {};
    const sameDay = src.day === day;
    const used = sameDay && src.used && typeof src.used === 'object' ? { ...src.used } : {};
    const passes = sameDay && src.tempPasses && typeof src.tempPasses === 'object' ? { ...src.tempPasses } : {};
    // 清理过期临时放行，避免状态文件持续增长
    for (const k of Object.keys(passes)) if (!(passes[k] > now)) delete passes[k];
    // resetAt 为最后一次重置当日放行的时刻。
    // 扩展本地保存的 used 在重置后可能较旧，通过该时刻判断并采用服务端状态；
    // 跨天不清零。
    return { day, used, tempPasses: passes, resetAt: Number(src.resetAt) || 0 };
  }

  /** 判断该出口当天是否可用。 */
  function passLeft(state, key) {
    return !state.used[key];
  }

  /**
   * 使用一个出口并返回新状态（纯函数，不修改入参，不负责存储）。
   * 已使用过的出口返回 error。
   */
  function consume(state, kind, target = '', now = Date.now()) {
    const cur = normalizeState(state, now);
    if (!PASS_KINDS.some((k) => k.key === kind.key)) return { error: '没有这个出口：' + (kind && kind.key) };
    if (cur.used[kind.key]) return { error: '今天的「' + kind.label + '」已经用过了', state: cur };

    const next = {
      day: cur.day,
      used: { ...cur.used, [kind.key]: true },
      tempPasses: { ...cur.tempPasses },
      resetAt: cur.resetAt,
    };
    if (kind.minutes > 0 && target) next.tempPasses[target] = now + kind.minutes * 60000;
    return { state: next };
  }

  /** 返回目标的临时放行剩余毫秒数，0 表示无放行。 */
  function tempLeftMs(state, target, now = Date.now()) {
    const s = normalizeState(state, now);
    const until = target ? s.tempPasses[target] : null;
    return until > now ? until - now : 0;
  }

  /**
   * 合并另一端离线期间使用的次数。
   * 每种出口每天一次，合并采用逻辑或，不会丢失已用记录；临时放行不合并。
   */
  function mergeUsed(state, used = {}, now = Date.now()) {
    const cur = normalizeState(state, now);
    const merged = { ...cur.used };
    for (const k of PASS_KINDS) if (used && used[k.key]) merged[k.key] = true;
    return { day: cur.day, used: merged, tempPasses: cur.tempPasses, resetAt: cur.resetAt };
  }

  return { PASS_KINDS, todayStr, normalizeState, passLeft, consume, tempLeftMs, mergeUsed };
});
