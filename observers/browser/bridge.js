/**
 * Browser Observer · 桥接层
 * 运行环境：页面主环境（MAIN），与网页自身代码同环境，可读取页面内部的 JS 变量。
 *
 * 存在原因：content.js 运行在隔离环境，无法访问网页的 JS 变量，由本文件读取后转交。
 *
 * 设计约束：只做探测与搬运，不做判断，不识别业务含义。数据所在的全局变量与容器
 * 事前未知，因此凡疑似描述当前内容的对象一律原样上报，由上层筛选。
 */
(() => {
  'use strict';

  const CHANNEL = 'focus-demo';
  const MAX_SCALARS = 80;
  const MAX_TEXT = 200;
  const MAX_ITEMS = 60;

  // 已知的数据容器名。不同页面类型使用不同名称，全部扫描。
  const CONTAINERS = [
    'videoData',    // 普通视频页：这条视频
    'epInfo',       // 番剧 / 剧集：当前这一集
    'mediaInfo',    // 番剧 / 剧集：整部剧
    'courseInfo',   // 课堂 / 付费课程
    'upData',       // UP主 / 主播
    'tags',         // 标签（普通视频页单独挂在顶层，不在 videoData 里）
    'sectionsInfo',
    'playInfo',
  ];

  /** 只保留能安全跨环境传递的标量值。 */
  function scalar(v) {
    if (v === null) return null;
    if (v === undefined) return undefined;
    const t = typeof v;
    if (t === 'string') return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) + '…' : v;
    if (t === 'number' || t === 'boolean') return v;
    return undefined;
  }

  /**
   * 描述对象：列出全部字段名与所有标量字段值。
   * 嵌套对象展开一层，键用点号连接（否则 owner.name 这类值无法获取）。
   * 重名字段加后缀区分，避免丢值。
   */
  function describe(obj) {
    const keys = [];
    const scalars = {};

    const push = (rawKey, value) => {
      let key = rawKey;
      let i = 2;
      while (keys.includes(key)) key = rawKey + '#' + i++;
      keys.push(key);
      if (value !== undefined) scalars[key] = value;
    };

    let n = 0;
    for (const rawKey of Object.keys(obj)) {
      let raw;
      try {
        raw = obj[rawKey];
      } catch {
        raw = undefined;
      }
      const v = scalar(raw);
      if (v !== undefined || raw === null) {
        push(rawKey, v);
        if (v !== undefined) n++;
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        // 嵌套对象：字段名本身留着，再把里面一层的标量用点号展开
        push(rawKey, undefined);
        if (n < MAX_SCALARS) {
          for (const sub of Object.keys(raw)) {
            const sv = scalar(raw[sub]);
            if (sv !== undefined) {
              scalars[rawKey + '.' + sub] = sv;
              keys.push(rawKey + '.' + sub);
              n++;
            }
          }
        }
      } else {
        push(rawKey, undefined);
      }
    }
    return { isArray: false, keys, scalars };
  }

  /**
   * 数组：摘取前若干项。
   * 每项只取一个值：多字段拼接会引入与外层连接符相同的分隔符，输出不可读。
   * 取值规则：第一个非空字符串字段，否则退回截断后的紧凑 JSON。
   */
  function describeArray(arr) {
    return {
      isArray: true,
      length: arr.length,
      items: arr.slice(0, MAX_ITEMS).map((x) => {
        if (x === null || x === undefined) return null;
        if (typeof x === 'object') {
          for (const k of Object.keys(x)) {
            if (typeof x[k] === 'string' && x[k].trim()) {
              return x[k].length > MAX_TEXT ? x[k].slice(0, MAX_TEXT) + '…' : x[k];
            }
          }
          try {
            return JSON.stringify(x).slice(0, MAX_TEXT);
          } catch {
            return '(对象)';
          }
        }
        return String(x).slice(0, MAX_TEXT);
      }),
    };
  }

  function summarize(v) {
    if (!v || typeof v !== 'object') return null;
    try {
      return Array.isArray(v) ? describeArray(v) : describe(v);
    } catch {
      return null;
    }
  }

  /**
   * 探测全局变量：只上报结构，不上报内容。
   * 用于定位陌生页面的数据所在变量。
   */
  function probeGlobal(name) {
    let v;
    try {
      v = window[name];
    } catch {
      return null;
    }
    if (!v || typeof v !== 'object') return null;
    try {
      const keys = Object.keys(v).slice(0, 80);
      return { name, keys };
    } catch {
      return null;
    }
  }

  // 直播页及部分单页应用将数据挂在名称不固定的自有变量上。
  const GLOBAL_HINTS = ['__NEPTUNE_IS_MY_WAIFU__', '__playinfo__', '__BILI_LIVE__', '__INITIAL_STATE__'];

  function snapshot() {
    const state = window.__INITIAL_STATE__;
    const containers = {};

    if (state) {
      for (const name of CONTAINERS) {
        const d = summarize(state[name]);
        if (d) containers[name] = d;
      }
    }

    return {
      href: location.href,
      hasInitialState: !!state,
      stateKeys: state ? Object.keys(state) : [],
      containers,
      globals: GLOBAL_HINTS.map(probeGlobal).filter(Boolean),
    };
  }

  /**
   * 单页应用会在页面加载后写入数据，因此首次探不到容器时按延时重试，直到有结果或超时。
   *
   * 重试次数需克制：多数页面数据随 HTML 一同下发，首次即可探到；需要重试的仅有
   * 单页应用，而这类页面地址变化本身也会触发上层重抓。重试总时长直接体现为面板
   * 出现完整结果的时间。
   */
  const RETRY_DELAYS = [300, 800];

  function snapshotWhenReady() {
    return new Promise((resolve) => {
      let i = 0;
      const tick = () => {
        const s = snapshot();
        if (Object.keys(s.containers).length > 0) return resolve(s);
        // 页面没有内嵌状态对象时（普通文章页、搜索引擎、X），重试不会产生结果。
        // 因此非 SPA 页面只补探一次 200ms：正文提取仅需数毫秒，长等待没有收益。
        // SPA 行为不变。
        const delays = s.hasInitialState ? RETRY_DELAYS : [200];
        if (i >= delays.length) return resolve(s);
        setTimeout(tick, delays[i++]);
      };
      tick();
    });
  }

  window.addEventListener(CHANNEL + ':request', async () => {
    let payload;
    try {
      payload = await snapshotWhenReady();
    } catch (err) {
      payload = { error: String(err) };
    }
    window.postMessage({ channel: CHANNEL, type: 'snapshot', payload }, '*');
  });

  /* ==================================================================
   * 地址变化事件广播
   *
   * 单页应用更换内容时调用 history.pushState 修改地址，该调用不触发任何浏览器事件，
   * 仅监听 popstate 会漏掉绝大多数情况。本文件在页面主环境中包装该方法，调用即广播。
   * 运行在 MAIN 环境是前提：隔离环境无法修改页面的 history。
   * ================================================================== */

  function announce(source) {
    try {
      window.dispatchEvent(new CustomEvent(CHANNEL + ':navigate', { detail: { source } }));
    } catch {
      /* 广播失败不影响页面本身 */
    }
  }

  for (const method of ['pushState', 'replaceState']) {
    try {
      const original = history[method];
      if (typeof original !== 'function') continue;
      history[method] = function (...args) {
        const result = original.apply(this, args);
        announce(method);
        return result;
      };
    } catch {
      /* 页面锁定 history 时仅靠 popstate，功能不中断 */
    }
  }

  window.addEventListener('popstate', () => announce('popstate'));
  window.addEventListener('hashchange', () => announce('hashchange'));
})();
