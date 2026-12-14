/**
 * 检查 background.js 能不能**正常加载**（不只是语法对不对）。
 *
 * 这个文件原来住在 `../focus_demo/`（那个仓库已冻结）。但它的
 * `require('../observers/browser/background.js')` 是**相对自己所在目录**解析的 ——
 * 放在那边时，它检查的其实是 focus_demo 里那份**旧副本**，
 * 而真正在用的代码在 `focus_desktop/observers/browser/`。等于白检查。所以搬了过来。
 *
 * 为什么需要它：`node --check` 只查语法，查不出运行时错误。
 * 而 background.js 是后台脚本，它一旦在顶层抛异常，**从那一行往后就全都不执行了** ——
 * 包括文件末尾那句 `chrome.runtime.onMessage.addListener(...)`。
 * 那时候网页发消息过去，没有人接、也不报错，就那么悬着；前端 25 秒后超时报
 * 「后台等太久没回应」。看起来像"AI 坏了"，实际是后台脚本压根没启动。
 *
 * 踩过一次，查了三轮才找到：顶层常量 PROMPT_TAG 引用了写在它**下面**的 SYSTEM_PROMPT，
 * 踩了 const 的暂时性死区（`Cannot access 'SYSTEM_PROMPT' before initialization`）。
 * 提示词和提示词指纹挨着放，顺序一反就中招，而 `node --check` 一路绿灯。
 *
 * 这个脚本模拟最小可用的 chrome 环境，把整个文件加载一遍 —— 顶层抛错就会现形。
 *
 * 用法（在仓库根目录）：node check-background.js
 */
const noop = () => {};
// MV3 经典 service worker 里 `importScripts` 是全局的，Node 里没有。
// 不补这一手，background.js 顶部的 importScripts('site-kind.js') 会直接抛
// ReferenceError，而这个脚本报出来的错误看起来像"代码坏了"，其实是环境不对
// （2026-10-26 加 site-kind.js 时撞到）。
// ⚠ 真去加载那个文件，不是空的 noop —— 文件不在 / 加载时抛错，这里就该报出来。
const path = require('node:path');
global.importScripts = (...files) => {
  for (const f of files) require(path.resolve(__dirname, '..', 'observers', 'browser', f));
};
const area = {
  get: (d, cb) => {
    if (typeof cb === 'function') cb({});
  },
  set: (d, cb) => {
    if (typeof cb === 'function') cb();
  },
  remove: (k, cb) => {
    if (typeof cb === 'function') cb();
  },
};

global.chrome = {
  storage: { local: area, session: area, onChanged: { addListener: noop } },
  runtime: {
    onMessage: { addListener: noop },
    onInstalled: { addListener: noop },
    onStartup: { addListener: noop },
    openOptionsPage: noop,
    lastError: null,
  },
  // onUpdated：标签静音防取消（2026-11-28）与访问段跟随都要用，顶层就会注册。
  tabs: { create: noop, remove: noop, onActivated: { addListener: noop },
          onUpdated: { addListener: noop }, onRemoved: { addListener: noop } },
  // 设置对账那段用的（2026-10-01）。MV3 的 service worker 里 setInterval
  // 活不过空闲期，所以走 alarms。
  alarms: { create: noop, onAlarm: { addListener: noop } },
};

try {
  require('../observers/browser/background.js');
  console.log('✅ background.js 加载正常');
} catch (e) {
  console.error(`❌ background.js 加载时抛错：${e.constructor.name}: ${e.message}`);
  console.error('   后台脚本一抛错，onMessage 监听就注册不上 —— 网页那边只会看到"没响应"。');
  process.exit(1);
}
