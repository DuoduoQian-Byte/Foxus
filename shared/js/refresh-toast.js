// 嵌入页的刷新提示（2026-12-07）：与主界面右下角同形态，2.6 秒自动消失。
// 用法：refreshToast('异常记录已刷新 · 14:32')；失败 refreshToast('刷新异常，请稍后再试', true)
(function () {
  let timer = 0;
  window.refreshToast = function (text, isErr) {
    let el = document.getElementById('refreshToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'refreshToast';
      el.className = 'refresh-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.className = 'refresh-toast on' + (isErr ? ' err' : '');
    clearTimeout(timer);
    timer = setTimeout(() => { el.className = 'refresh-toast'; }, 2600);
  };
  /** 当前时刻 HH:MM，拼在成功提示后面。 */
  window.refreshTime = function () {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' +
           String(d.getMinutes()).padStart(2, '0');
  };
})();
