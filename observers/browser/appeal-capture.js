/* ============================================================================
 *  申诉截图：倒计时、文案与界面，桌面遮罩与网页遮罩共用
 *
 *  截图流程由桌面端（Electron 遮罩窗与主进程截屏）与网页端（页内遮罩与 captureVisibleTab）
 *  分别实现。本文件统一提供可共用部分：秒数、快门隐藏遮罩的时长、文案、
 *  倒计时状态机与倒计时条 HTML、CSS；两端仅保留平台相关动作。
 *
 *  本文件不含平台依赖：不使用 chrome API、fs、DOM API 与 location；
 *  倒计时界面返回字符串，由调用方插入页面。
 *
 *  加载方式受 MV3 约束，与 pass-rules.js 相同：以普通脚本挂载到 globalThis，
 *  扩展按 manifest 顺序加载，桌面端通过 import() 加载；
 *  末尾同时设置 globalThis 与 module.exports。
 * ========================================================================== */

;(function (root, factory) {
  const api = factory();
  root.FocusAppealCapture = api;
  // Node（桌面端）用 import() 或 require 拿
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 倒计时秒数，两端统一为 5 秒
  const CAP_SECONDS = 5;
  // 快门隐藏遮罩的时长，120 毫秒，足以合成一帧且不影响观察；
  // 网页端截取合成画面，隐藏遮罩可避免其出现在截图中
  const SHUTTER_HIDE_MS = 120;

  /**
   * 倒计时卡文案。截图成功、失败、拒绝与取消的提示不在此处，
   * 由两端的失败分类码分别提供（见 app/mask.html 的 CAP_MSG 与 content.js 的 CAP_FAIL）。
   */
  const TEXTS = {
    countdownTitle: '秒后自动截图',
  };

  /** 判断本次拦截是否可以截图；取消同样消耗额度，新结论对应下一次拦截。 */
  function canStart(key, usedKey) {
    return !(key && usedKey === key);
  }

  /**
   * 推进一次倒计时，两端使用同一规则：
   *   · 页面或窗口不可见时暂停，不扣减剩余时间；
   *   · want 为 now 时立即截图，为 stop 时立即取消；
   *   · 其余情况扣减步长，减至 0 时截图。
   *
   * @param remainMs 剩余毫秒
   * @param stepMs   步长（网页 250，桌面 1000）
   * @param o.hidden 当前是否不可见
   * @param o.want   ''、'now' 或 'stop'
   * @returns {{remainMs:number, action:'tick'|'snap'|'cancel', paused:boolean}}
   */
  function tick(remainMs, stepMs, o) {
    const want = (o && o.want) || '';
    if (want === 'stop') return { remainMs, action: 'cancel', paused: false };
    if (want === 'now') return { remainMs, action: 'snap', paused: false };
    if (o && o.hidden) return { remainMs, action: 'tick', paused: true };
    const left = Math.max(0, Number(remainMs) - Number(stepMs));
    return { remainMs: left, action: left <= 0 ? 'snap' : 'tick', paused: false };
  }

  /** 返回显示用秒数，向上取整。 */
  const secondsLeft = remainMs => Math.max(0, Math.ceil((Number(remainMs) || 0) / 1000));

  /**
   * 返回倒计时条 HTML（两端共用）。
   * 显示状态通过 .capbar 的 on 类控制；进度条为 .capfill，宽度由调用方设置；
   * 按钮通过 data-cap 属性定位。
   */
  function capBarHtml() {
    return '<div class="capbar">'
      + '<div class="capside">'
      +   '<div class="capclock">'
      +     '<span class="capnum">' + CAP_SECONDS + '</span>'
      +     '<span class="captxt">' + TEXTS.countdownTitle + '</span>'
      +   '</div>'
      +   '<div class="captrack"><div class="capfill"></div></div>'
      + '</div>'
      + '<div class="capbtns">'
      +   '<button class="blockbtn" type="button" data-cap="now">立即截取</button>'
      +   '<button class="blockbtn" type="button" data-cap="stop">取消</button>'
      + '</div></div>';
  }

  /**
   * 倒计时阶段样式（两端共用）。
   * 倒计时条为申诉卡内的组成部分，位于身份与诊断块下方；期间页面操作仍由遮罩阻断。
   * 按钮颜色与字体由各端已有的 .blockbtn 提供。
   */
  const CAP_CSS = `
.capbar{display:none;box-sizing:border-box;width:100%;
  background:var(--dk-input);border:1px solid var(--dk-line-strong);border-radius:8px;
  padding:14px 16px;align-items:center;justify-content:space-between;gap:16px}
.capbar.on{display:flex}
.capside{display:flex;flex-direction:column;gap:8px;flex:1;min-width:0}
.capclock{display:flex;align-items:baseline;gap:6px}
.capnum{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:28px;font-weight:700;color:var(--dk-fg);line-height:1;font-variant-numeric:tabular-nums}
.captxt{font-size:11.5px;color:var(--dk-dim);line-height:1.5}
.captrack{width:100%;height:3px;border-radius:999px;background:var(--dk-line);overflow:hidden}
.capfill{height:100%;width:100%;background:var(--dk-accent);transition:width .25s linear}
.capbtns{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap}
.capbtns .blockbtn{
  font-family:inherit;font-size:12px;border-radius:6px;padding:6px 12px;cursor:pointer;
  background:var(--dk-raise);color:var(--dk-dim);border:1px solid var(--dk-line-strong)}
.capbtns .blockbtn:hover{background:var(--dk-raise);color:var(--dk-fg)}
.capbtns .blockbtn[data-cap="now"]{background:var(--dk-accent);border-color:var(--dk-accent);color:#002244;font-weight:600}
.capbtns .blockbtn[data-cap="now"]:hover{background:#B8E0FF;color:#002244}
`;

  return {
    CAP_SECONDS, SHUTTER_HIDE_MS, TEXTS,
    canStart, tick, secondsLeft, capBarHtml, CAP_CSS,
  };
});
