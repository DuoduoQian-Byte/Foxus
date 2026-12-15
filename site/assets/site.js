/* Foxus 官网脚本。
 *
 * 站点只有两个需要集中的值：仓库地址与版本号。改这里，四个视图同时更新。
 * 页面里的链接都带 data-* 标记，HTML 里保留一份占位 href，禁用脚本时仍可点击。
 */
(function () {
  var SITE = {
    repo: 'https://github.com/DuoduoQian-Byte/Foxus',
    version: '0.1.0'
  };

  function setHref(selector, href) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) nodes[i].href = href;
  }

  setHref('[data-repo-link]', SITE.repo);
  setHref('[data-release-link]', SITE.repo + '/releases/latest');
  setHref('[data-issues-link]', SITE.repo + '/issues');
  setHref('[data-license-link]', SITE.repo + '/blob/HEAD/LICENSE');

  var versions = document.querySelectorAll('[data-version]');
  for (var j = 0; j < versions.length; j++) versions[j].textContent = SITE.version;

  var root = document.documentElement;
  var toggle = document.getElementById('themeToggle');
  if (toggle) {
    var sync = function () {
      toggle.setAttribute('aria-pressed', root.classList.contains('dark') ? 'true' : 'false');
    };
    sync();
    toggle.addEventListener('click', function () {
      var dark = root.classList.toggle('dark');
      try {
        localStorage.setItem('foxus-theme', dark ? 'dark' : 'light');
      } catch (e) {
        /* 隐私模式禁写 localStorage 时只切当前页 */
      }
      sync();
    });
  }

  // 单页四视图：#/home、#/changelog、#/guide、#/privacy。
  var VIEWS = ['home', 'changelog', 'guide', 'privacy'];
  var TITLES = {
    home: 'Foxus — 让分心止于当下，时间清晰可见',
    changelog: '更新日志 · Foxus',
    guide: '安装说明 · Foxus',
    privacy: '隐私政策 · Foxus'
  };

  function applyRoute() {
    var key = (location.hash || '#/home').replace(/^#\/?/, '') || 'home';
    if (VIEWS.indexOf(key) === -1) key = 'home';

    for (var i = 0; i < VIEWS.length; i++) {
      var el = document.getElementById('view-' + VIEWS[i]);
      if (el) el.hidden = VIEWS[i] !== key;
    }

    var video = document.getElementById('demoVideo');
    if (video && key !== 'home' && !video.paused) video.pause();

    document.title = TITLES[key];

    var links = document.querySelectorAll('[data-view-link]');
    for (var k = 0; k < links.length; k++) {
      if (links[k].getAttribute('data-view-link') === key) {
        links[k].setAttribute('aria-current', 'page');
      } else {
        links[k].removeAttribute('aria-current');
      }
    }

    window.scrollTo(0, 0);
  }

  window.addEventListener('hashchange', applyRoute);
  applyRoute();
})();

/* 界面截图横向展示：持续自动滚动，支持拖动、横向滚动、方向键与两侧按钮，循环无缝。
 * 位置由 track 的 translate3d 驱动，保证亚像素级平滑（原生 scrollLeft 会按整像素取整）。
 */
(function initShotGallery() {
  var viewport = document.getElementById('shotViewport');
  var track = document.getElementById('shotTrack');
  if (!viewport || !track) return;

  var slides = Array.prototype.slice.call(track.querySelectorAll('.shot-slide'));
  var count = slides.length;
  if (!count) return;

  // 复制整组图片用于无缝衔接：滚过一整组后瞬时回退，视觉上连续。
  for (var i = 0; i < count; i++) {
    var clone = slides[i].cloneNode(false);
    clone.className += ' shot-slide-clone';
    clone.setAttribute('aria-hidden', 'true');
    track.appendChild(clone);
  }

  var W = viewport.clientWidth || 1;
  var loopW = W * count;
  var x = 0; // 当前横向偏移（像素，0 ≤ x < loopW）

  var SPEED = 34; // 自动滚动速度（像素/秒）
  var RESUME_MS = 1500; // 用户操作结束后恢复自动滚动的等待时间
  var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var reduce = !!(mq && mq.matches);
  var speed = 0;
  var lastTs = 0;
  var resumeAt = 0;
  var tween = null;
  var momentum = null;
  var drag = null;

  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function (e) {
      reduce = e.matches;
      if (reduce) speed = 0;
    });
  }

  function normalize(v) {
    if (!loopW) return 0;
    var r = v % loopW;
    return r < 0 ? r + loopW : r;
  }

  function render() {
    track.style.transform = 'translate3d(' + (-x) + 'px, 0, 0)';
  }

  function pauseFor(ms) {
    var until = performance.now() + ms;
    if (until > resumeAt) resumeAt = until;
  }

  function go(dir) {
    if (!W) return;
    var pos = x / W;
    var idx = Math.floor(pos + 0.0001);
    var frac = pos - idx;
    var to = (dir > 0 ? idx + 1 : (frac < 0.02 ? idx - 1 : idx)) * W;
    var from = x;
    if (to < 0) {
      // 从开头向左退：先跳到等价的克隆位置（画面相同），再向左滑。
      from += loopW;
      to += loopW;
      x = normalize(from);
      render();
    }
    speed = 0;
    tween = { from: from, to: to, start: performance.now(), dur: reduce ? 1 : 620 };
  }

  function frame(ts) {
    if (!lastTs) lastTs = ts;
    var dt = Math.min(0.05, (ts - lastTs) / 1000);
    lastTs = ts;

    var width = viewport.clientWidth || 1;
    if (width !== W) {
      var pos = x / W;
      W = width;
      loopW = W * count;
      x = normalize(pos * W);
      render();
    }

    if (tween) {
      var p = Math.min(1, (ts - tween.start) / tween.dur);
      var e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      x = tween.from + (tween.to - tween.from) * e;
      if (p >= 1) {
        x = normalize(x);
        tween = null;
        resumeAt = ts + 900;
      }
      render();
    } else {
      var target = (reduce || drag || momentum || document.hidden || ts < resumeAt) ? 0 : SPEED;
      speed += (target - speed) * Math.min(1, dt * 3.2);
      if (speed < 0.01) speed = 0;

      var delta = 0;
      if (momentum) {
        delta += momentum.v * dt;
        momentum.v *= Math.exp(-4.2 * dt);
        if (Math.abs(momentum.v) < 24) {
          momentum = null;
          pauseFor(900);
        }
      }
      if (!drag && speed > 0) delta += speed * dt;
      if (delta && !drag) {
        x = normalize(x + delta);
        render();
      }
    }
    requestAnimationFrame(frame);
  }

  // 鼠标 / 触摸拖动查看；松手后带轻微惯性。
  viewport.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    tween = null;
    momentum = null;
    drag = {
      id: e.pointerId,
      startX: e.clientX,
      startPos: x,
      lastX: e.clientX,
      lastT: performance.now(),
      v: 0
    };
    viewport.classList.add('is-dragging');
    try { viewport.setPointerCapture(e.pointerId); } catch (err) { /* 指针已释放时忽略 */ }
    if (e.pointerType === 'mouse') e.preventDefault();
  });

  viewport.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.startX;
    x = normalize(drag.startPos - dx);
    render();
    var now = performance.now();
    var dt = (now - drag.lastT) / 1000;
    if (dt > 0.004) {
      var inst = -(e.clientX - drag.lastX) / dt;
      drag.v = drag.v * 0.7 + inst * 0.3;
      drag.lastX = e.clientX;
      drag.lastT = now;
    }
    if (e.cancelable && e.pointerType !== 'touch') e.preventDefault();
  });

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var v = drag.v;
    drag = null;
    viewport.classList.remove('is-dragging');
    try { viewport.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    if (e.type === 'pointerup' && !reduce && Math.abs(v) > 80) {
      momentum = { v: Math.max(-2400, Math.min(2400, v)) };
      pauseFor(RESUME_MS);
    } else {
      pauseFor(RESUME_MS);
    }
  }
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);

  // 滚轮 / 触控板横向滚动；Shift + 纵向滚轮转为横向；纯纵向滚轮不拦截页面滚动。
  viewport.addEventListener('wheel', function (e) {
    var dx = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
    if (!dx) return;
    e.preventDefault();
    tween = null;
    momentum = null;
    var unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? W : 1);
    x = normalize(x + dx * unit);
    render();
    pauseFor(RESUME_MS);
  }, { passive: false });

  viewport.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
  });

  var prev = document.getElementById('shotPrev');
  var next = document.getElementById('shotNext');
  if (prev) prev.addEventListener('click', function () { go(-1); });
  if (next) next.addEventListener('click', function () { go(1); });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) speed = 0;
    lastTs = 0;
  });

  render();
  requestAnimationFrame(frame);
})();
