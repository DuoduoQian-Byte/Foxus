// 骨架防闪（2026-12-08 用户定）：所有页面统一。
// 数据在 1000ms 内回来就永远不显示灰条；超过阈值仍无数据才亮出来。
// 骨架 DOM 照常先摆好（布局不跳），只用 body.sk-wait 藏着；样式在 components.css。
// 用法：renderSkeleton() 末尾调 skHold()；数据写入后调 skDone()。
(function(){
  const DELAY = 1000;
  let timer = 0;
  window.skHold = function(){
    document.body.classList.add('sk-wait');
    clearTimeout(timer);
    timer = setTimeout(() => document.body.classList.remove('sk-wait'), DELAY);
  };
  window.skDone = function(){
    clearTimeout(timer);
    document.body.classList.remove('sk-wait');
  };
})();
