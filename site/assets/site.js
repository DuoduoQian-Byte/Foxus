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
