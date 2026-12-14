// ============================================================================
//  活动生成
//
//  术语：块 / 合并组 / 活动。
//    活动 = 页面上的一个卡片 = 一个合并组或一个单块。
//
//  实时视图、块视图与七天视图原先各自拼装块，名称与成分算法分散在三处，
//  同一时段可能得到不同名称。本模块统一为一份：
//
//      块 + 标签  →  activitiesOfDay()  →  活动（名称 + 归并后的成分）
//
//  ── 两条约束 ────────────────────────────────────────────────────
//  1. 身份 = 进程 + 标题 + 类别，名称仅作标签。
//     微信主程序（Weixin）与微信内嵌浏览器（WeChatAppEx）标题均为「微信」，
//     按名称合并会将两者视为同一事项；须先按进程拆分，再考虑合并。
//  2. 名称由成分生成，不取自单个块。
//     块标签中的 task 仅为候选，依模型注意到的内容命名，不按秒数。
//     候选须通过 validateName()（覆盖最大成分、不得提及低于 6% 的细节、
//     覆盖率不低于 60%、长度 4~16），未通过时使用 ruleName()。
//     活动名仅来自 V2 块名、合并组名与规则名。
//
//  纯函数：不读文件、不操作 DOM、不调用模型。页面、服务端与测试共用本模块。
//  本模块仅影响显示：右侧「合计」与归档汇总仍按未合并的块计算，
//  合并会按组重算秒数并改变统计口径。
// ============================================================================

(function (root) {
  'use strict';

  // 主题词与可读片段的停用词表仅有 activity-grouping.js 一份。
  const AG = () => root.ActivityGrouping;

  const TAIL_SHARE = 0.03;        // 低于 3% 的成分归入「其他」，不丢弃
  const ANCHOR_SHARE = 0.10;      // 主题词占比不低于 10% 时作为锚点，避免链式误并
  const MIN_MENTION_SHARE = 0.06; // 名称提及低于 6% 的成分时校验不通过
  const SECOND_MENTION_SHARE = 0.15; // 第二大成份达到 15% 时，名称必须提及
  const COVER_SHARE = 0.60;       // 名称覆盖的成分占比下限
  const SECOND_SEG_SHARE = 0.20;  // 组名中第二个片段占组内比例不低于 20% 时才写入
  // 长度口径与 V2 块名一致：显示宽度 8~42。
  // 中文与全角字符计 2 格，英文、数字与半角标点计 1 格，
  // 因此 8~42 相当于 4~16 个汉字宽。
  const NAME_MIN_W = 8;
  const NAME_MAX_W = 42;
  const charW = ch => {
    const cp = ch.codePointAt(0);
    return ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF)
      || (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF)
      || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFF60)
      || (cp >= 0xFFE0 && cp <= 0xFFE6)
      || (cp >= 0x1F300 && cp <= 0x1FAFF)) ? 2 : 1;
  };
  const displayWidth = s => [...String(s || '')].reduce((a, ch) => a + charW(ch), 0);
  const clipWidth = (s, maxW) => {
    const out = [];
    let w = 0;
    for (const ch of String(s || '')) {
      const cw = charW(ch);
      if (w + cw > maxW) break;
      out.push(ch);
      w += cw;
    }
    return out.join('');
  };

  const clip = (s, n) => {
    const a = [...String(s || '')];
    return a.length > n ? a.slice(0, n).join('') : a.join('');
  };

  /**
   * 进程与标题 → 显示名称。
   *
   * 仅用于显示，不参与判定。映射依据与判块提示词一致：
   *   · Weixin 主窗口标题「微信」= 聊天；朋友圈、公众号、视频号 = 内置功能页
   *   · WeChatAppEx 标题「微信」= 公众号文章；其他标题 = 小程序
   *   · WXWork + OpenAPIWebView = 企业微信中的网页或文档
   */
  function appLabel(app, title) {
    const a = String(app || '').trim().toLowerCase();
    const t = String(title || '').trim();
    if (a === 'weixin' || a === 'wechat') {
      if (/朋友圈/.test(t)) return '微信朋友圈';
      if (/公众号|订阅号/.test(t)) return '微信·公众号';
      if (/视频号/.test(t)) return '微信视频号';
      if (/^微信$|^weixin$/i.test(t)) return '微信聊天';
      if (/支付/.test(t)) return '微信支付';
      return t ? '微信·' + clip(t, 10) : '微信';
    }
    if (a === 'wechatappex') {
      if (/^微信$/.test(t)) return '公众号文章';
      return t ? '小程序·' + clip(t, 10) : '微信小程序';
    }
    if (a === 'wxwork') {
      if (/openapiwebview/i.test(t)) return '企业微信网页';
      if (/^企业微信$/.test(t)) return '企业微信聊天';
      return t ? '企业微信·' + clip(t, 10) : '企业微信';
    }
    // ── 常见程序标题归一 ─────────────────────────────
    // 这些程序的窗口标题为文件名或页面名，直接显示无法说明活动内容。
    // 统一转换为「动作 + 对象」，如 1026 - Notepad 转换为「编辑 1026」。
    { const clean = stripExt(stripTitleTail(t));
      if (/notepad|记事本/i.test(a)) {
        if (!clean) return '用记事本';
        if (/^(无标题|untitled)$/i.test(clean)) return '新建记事本';
        return '编辑 ' + clip(clean, 16);
      }
      if (/^(msedge|chrome|firefox|brave|opera|vivaldi|chromium|iexplore)$/i.test(a)) {
        return clean ? '浏览 ' + clip(clean, 16) : '浏览网页';
      }
      if (/^(code|devenv|idea|webstorm|pycharm|goland|sublime_text)$/i.test(a)) {
        return clean ? '编辑 ' + clip(clean, 16) : '写代码';
      }
      if (/^(cmd|powershell|pwsh|windowsterminal|conhost|wt)$/i.test(a)) {
        return clean ? '终端 ' + clip(clean, 12) : '终端操作';
      }
    }
    return '';
  }

  /**
   * 去除窗口标题尾部的程序名。
   * 浏览器标题还包含配置名，如 <页面标题> - 个人 - Microsoft Edge。
   */
  function stripTitleTail(t) {
    let s = String(t || '').trim();
    s = s.replace(/\s*[-–—|]\s*(?:个人|工作|学校|家庭)\s*[-–—]\s*(?:Microsoft\s*)?Edge\s*$/i, '');
    s = s.replace(/\s*[-–—|]\s*(?:Microsoft\s*)?Edge\s*$/i, '');
    s = s.replace(/\s*[-–—|]\s*(?:Google\s*)?Chrome\s*$/i, '');
    s = s.replace(/\s*[-–—|]\s*Mozilla\s*Firefox\s*$/i, '');
    s = s.replace(/\s*[-–—|]\s*Notepad\s*$/i, '');
    s = s.replace(/\s*[-–—|]\s*Visual Studio Code\s*$/i, '');
    // 去除标题截断后残留的分隔符
    s = s.replace(/\s*[-–—|]\s*$/, '');
    return s.trim();
  }

  const FILE_EXT = /\.(md|txt|markdown|js|mjs|cjs|json|jsonl|html?|css|py|ts|tsx|jsx|log|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|csv|ya?ml|xml|sh|ps1|bat|toml|ini)$/i;
  /** 去除扩展名：「页面判定逻辑.md」转换为「页面判定逻辑」，避免扩展名出现在界面。 */
  const stripExt = s => String(s || '').replace(FILE_EXT, '').trim();
  const APP_ONLY = /^(notepad|记事本|microsoft edge|google chrome|chrome|edge|firefox|visual studio code|code|cmd|powershell|windows terminal|terminal|终端)$/i;

  /**
   * 判断名称是否无法说明活动内容，无法说明时返回 true。
   *
   * 仅在明确缺少信息时判定，避免误伤有效名称：
   *   · 文件名（1026.txt、页面判定逻辑.md）；
   *   · 纯数字或纯符号（1026）；
   *   · 较短的纯英文串（CC、VS）；
   *   · 仅包含程序名（Notepad、Microsoft Edge）。
   * 「纪念馆预约」「微信聊天」等不含动词的名称不判定为无效。
   */
  function junkName(name) {
    const s = String(name || '').replace(/[（(]短切换[）)]/g, '').trim();
    if (!s) return true;
    if (FILE_EXT.test(s)) return true;
    if (!/\p{L}/u.test(s)) return true;
    if (/^[\x00-\x7F]+$/.test(s) && [...s].length <= 8) return true;
    if (APP_ONLY.test(s)) return true;
    return false;
  }

  /** 一条成分里占秒数最多的那条窗口记录。 */
  function topItem(items) {
    let best = null, bestSec = 0;
    for (const it of items || []) {
      const sec = Number(it && it.sec) || 0;
      if (sec > bestSec) { best = it; bestSec = sec; }
    }
    return best;
  }

  /** 从成分的 items 推导「动作 + 对象」名称，无法推导时返回空串。 */
  function deriveName(items) {
    const best = topItem(items);
    if (!best) return '';
    const t = stripExt(stripTitleTail(best.title || ''));
    const lab = appLabel(best.app, t);
    if (lab) return lab;
    return t ? '查看 ' + clip(t, 16) : '';
  }

  /** 成分名归一：可读时原样保留，否则从窗口记录推导。 */
  function readablePartName(name, items) {
    const s = String(name || '').trim();
    if (junkName(s)) return deriveName(items) || s;
    // 名称与编辑器中的文件名相同时，表示正在编辑该文件。
    // 例：Notepad 窗口标题为 CC临时回复编辑框，模型原样用作成分名。
    const top = topItem(items);
    if (top && /notepad|记事本|code|devenv/i.test(String(top.app || ''))) {
      const t = stripExt(stripTitleTail(top.title || ''));
      if (t && s === t.trim()) return '编辑 ' + clip(t, 16);
    }
    return s;
  }

  const GENERIC = new Set(['微信', 'weixin', 'wechatappex', '企业微信', 'wxwork']);

  /** 判断成分名是否为进程泛称（如「微信（短切换）」），需要按进程拆分。 */
  function isGenericName(name) {
    const base = String(name || '').replace(/[（(]短切换[）)]/g, '').trim();
    return GENERIC.has(base.toLowerCase()) || GENERIC.has(base);
  }

  const tokensOf = s => AG().tokensOf({ task: String(s || '') });

  // 英文与型号名（Kimi、Electron、DeepSeek 等）在 tokensOf 中可能被拆为混合二元组，
  // 与候选名中的整词不匹配。校验时另行按整词收集，避免分词差异导致漏判。
  const wordsOf = s => new Set((String(s || '').match(/[A-Za-z][A-Za-z0-9]{1,}/g) || [])
    .map(w => w.toLowerCase()));
  const themeTokensOf = s => {
    const out = new Set(tokensOf(s));
    for (const w of wordsOf(s)) out.add(w);
    return out;
  };

  /**
   * 将成分名拆分为可读片段：按「与」「和」「及」「、」切分，丢弃纯停用词片段。
   *   · 「调试遮罩与查资料」→ [「调试遮罩」]（「查资料」为停用词，丢弃）
   *   · 「编辑回复与调试遮罩」→ [「编辑回复」，「调试遮罩」]
   * 停用词表来自 activity-grouping.js，与活动合并共用。
   */
  function segmentsOf(name) {
    const out = [];
    for (const piece of String(name || '').split(/[与和及、，,+\/]+/)) {
      const raw = piece.replace(/[（(][^）)]*[）)]/g, '').trim();
      if (!raw) continue;
      const stripped = AG().stripStop(raw).replace(/[^\p{L}\p{N}]+/gu, '').trim();
      if (!stripped) continue;
      out.push(raw);
    }
    return out;
  }

  /**
   * 将一条标签成分转换为一条或多条按身份拆分的条目。
   *
   * 仅泛称（如「微信（短切换）」）按进程拆分；已说明活动内容的名称（如「柚子记账」）
   * 保持为一条，进程归属保留在 items 中。
   */
  function splitPart(part, eff) {
    const rawName = String(part && part.name || '').trim();
    if (!rawName) return [];
    const kind = part.kind || 'unknown';
    const sec = part.sec != null ? Number(part.sec) : (Number(part.share) || 0) * (eff || 0);
    if (!(sec > 0)) return [];
    const items = (Array.isArray(part.items) ? part.items : [])
      .filter(it => it && it.app && Number(it.sec) > 0);
    // 名称无法说明活动内容时（文件名、纯数字或仅程序名），从窗口记录推导「动作 + 对象」，
    // 避免模型照抄 1026 - Notepad 标题导致块名为「1026」。判据见 junkName。
    const name = readablePartName(rawName, items);

    if (!isGenericName(name) || !items.length) {
      return [{ name, kind, sec, app: '', title: '', items,
                aliases: [name], generic: false }];
    }

    const suffix = /[（(]短切换[）)]/.test(name) ? '（短切换）' : '';
    const byApp = new Map();
    for (const it of items) {
      const e = byApp.get(it.app) || { sec: 0, titles: new Map() };
      e.sec += Number(it.sec) || 0;
      e.titles.set(it.title || '', (e.titles.get(it.title || '') || 0) + (Number(it.sec) || 0));
      byApp.set(it.app, e);
    }
    const sum = [...byApp.values()].reduce((a, x) => a + x.sec, 0);
    if (!(sum > 0)) {
      return [{ name, kind, sec, app: '', title: '', items,
                aliases: [name], generic: true }];
    }
    const scale = sec / sum;
    const out = [];
    for (const [app, e] of byApp) {
      const topTitle = [...e.titles.entries()].sort((a, b) => b[1] - a[1])[0];
      const base = appLabel(app, topTitle && topTitle[0]) || name.replace(/[（(]短切换[）)]/g, '');
      out.push({
        name: base + suffix,
        kind, sec: e.sec * scale,
        app, title: topTitle ? topTitle[0] : '',
        items: items.filter(it => it.app === app),
        aliases: [name], generic: true,
      });
    }
    return out;
  }

  /** 合并身份相同的条目。身份 = 名称 + 类别 + 进程（仅泛称拆分时包含进程）。 */
  function mergeEntries(entries) {
    const map = new Map();
    for (const e of entries) {
      // 「其他」及同名不同类别的条目合并为一条，避免出现重复成分名。
      // 类别取组内主导项，后续重新计算。
      const key = e.name === '其他' ? '其他' : e.name + '\u0000' + (e.app || '');
      const cur = map.get(key) || {
        name: e.name, kind: e.kind, app: e.app || '', sec: 0,
        items: new Map(), aliases: new Set(), generic: !!e.generic,
      };
      cur.sec += e.sec;
      for (const al of e.aliases || []) cur.aliases.add(al);
      for (const it of e.items || []) {
        const k = it.app + '\u0000' + (it.title || '');
        const x = cur.items.get(k) || { app: it.app, title: it.title || '', sec: 0 };
        x.sec += Number(it.sec) || 0;
        cur.items.set(k, x);
      }
      map.set(key, cur);
    }
    return [...map.values()];
  }

  /** 窗口记录列表，支持 Map 与数组。 */
  function itemsIter(items) {
    if (!items) return [];
    if (items instanceof Map) return [...items.values()];
    return Array.isArray(items) ? items : [];
  }

  /** 计算名称片段匹配的窗口记录秒数。 */
  function segMatchSec(items, seg) {
    const st = AG().tokensOf({ task: seg });
    if (!st.size) return 0;
    let sec = 0;
    for (const it of itemsIter(items)) {
      const tt = AG().tokensOf({ task: String(it.title || '') + ' ' + String(it.app || '') });
      for (const t of st) {
        if (tt.has(t)) { sec += Number(it.sec) || 0; break; }
      }
    }
    return sec;
  }

  function groupSegments(group) {
    const segSec = new Map();
    for (const e of group.entries) {
      const segs = segmentsOf(e.name);
      if (!segs.length) continue;
      // 按片段匹配的窗口记录分配该成分秒数；全部未匹配时平均分配。
      // 避免短片段与长片段按相同权重参与组名。
      const w = segs.map(s => segMatchSec(e.items, s));
      const sum = w.reduce((a, b) => a + b, 0);
      for (let i = 0; i < segs.length; i++) {
        const sec = sum > 0 ? (w[i] / sum) * e.sec : e.sec / segs.length;
        segSec.set(segs[i], (segSec.get(segs[i]) || 0) + sec);
      }
    }
    const segs = [...segSec.entries()].sort((a, b) => b[1] - a[1]);
    const total = segs.reduce((a, x) => a + x[1], 0) || 1;
    return segs.map(([name, sec]) => ({ name, sec, share: sec / total }));
  }

  /** 组名：组内按秒加权最高的两个可读片段。 */
  function groupName(group) {
    const segs = groupSegments(group);
    group._segs = segs;
    if (!segs.length) return clipWidth(group.entries[0].name, NAME_MAX_W);
    let name = segs[0].name;
    let rep = segs[0].share;                 // 组名实际能代表组内多少秒
    // 两个片段为同一任务的标题变体（一个包含另一个）时仅取较长者，
    // 避免组名出现「修复Foxus遮罩排队与修复Foxus遮罩」这类近似重复。
    const n1 = segs[1] ? segs[1].name : '';
    const near = !!n1 && n1 !== name && (name.includes(n1) || n1.includes(name));
    if (near) {
      // 两段属于同一事项时，代表性份额相加，名称取显示宽度较大者。
      if (displayWidth(n1) > displayWidth(name)) name = n1;
      rep += segs[1].share;
    } else if (segs[1] && segs[1].share >= SECOND_SEG_SHARE && n1 !== name) {
      name += '与' + n1;
      rep += segs[1].share;
    }
    // 组名通常取自最大成员，成员占比不足时会高估代表性。
    // 代表性低于组内 60% 时追加「等」，表示组内还有其他内容。
    if (rep < 0.6 && !name.endsWith('等')) name += '等';
    if (displayWidth(name) > NAME_MAX_W) name = clipWidth(segs[0].name, NAME_MAX_W - 2) + '等';
    return name;
  }

  /**
   * 成分归并与主题聚类。
   *
   * 步骤：
   *   ① 按身份拆分成分，合并同名、同类别、同进程的条目；
   *   ② 按秒汇总主题词，占比不低于 10% 的作为锚点；
   *   ③ 将条目归入其包含的秒数最多的锚点组，无锚点时单独成组；
   *   ④ 组名取组内占比最高的两个可读片段；
   *   ⑤ 占比低于 3% 的组归入「其他」，秒数保留。
   */
  function consolidate(parts, eff) {
    // 标签中的成分可能已由 ai.mjs 的 episodesToResult 归并（每个 part 带 grouped:true），
    // 此时不再按主题词二次归并，否则组编号变化会导致 V2 的 hit 无法对应；
    // 仅按「名称 + 类别」合并，供活动层跨块求和。
    const pre = Array.isArray(parts) && parts.length && parts.every(p => p && p.grouped === true);
    let entries;
    if (pre) {
      const m = new Map();
      for (const p of parts) {
        const name = String(p.name || '').trim();
        const sec = Number(p.sec) || 0;
        if (!name || !(sec > 0)) continue;
        const kind = p.kind || 'unknown';
        // 块级组名是否带「等」取决于该块的代表性，同一主题在不同块可能不一致。
        // 按名称精确匹配会分裂为两条近似成分；合并时去除尾部「等」，
        // 任一成员不含「等」时即不含。
        const plain = name.replace(/等$/, '');
        const key = name === '其他' ? '其他' : plain;
        const e = m.get(key) || { name: plain, kind, sec: 0, items: new Map(), aliases: new Set([plain]), generic: false, app: '', deng: false, hasPlain: false };
        if (name !== plain) e.deng = true; else e.hasPlain = true;
        e.sec += sec;
        for (const it of (p.items || [])) {
          const isec = Number(it && it.sec) || 0;
          if (!(isec > 0)) continue;
          const ik = (it.app || '') + '\u0000' + (it.title || '');
          const x = e.items.get(ik) || { app: it.app || '', title: it.title || '', sec: 0 };
          x.sec += isec;
          e.items.set(ik, x);
        }
        m.set(key, e);
      }
      entries = [...m.values()];
    } else {
      entries = mergeEntries((parts || []).flatMap(p => splitPart(p, eff)))
        .filter(e => e.sec > 0);
    }
    if (!entries.length) return { groups: [], themeSec: new Map(), entries: [], total: 0 };

    const themeSec = new Map();
    let anchors = new Set();
    if (!pre) {
      for (const e of entries) {
        for (const t of themeTokensOf(e.name)) themeSec.set(t, (themeSec.get(t) || 0) + e.sec);
      }
      anchors = new Set([...themeSec.entries()]
        .filter(([, sec]) => eff > 0 && sec / eff >= ANCHOR_SHARE)
        .sort((a, b) => b[1] - a[1])
        .map(x => x[0]));
    }

    const groups = new Map();
    for (const e of entries) {
      let best = null, bestSec = 0;
      if (!pre) {
        for (const t of themeTokensOf(e.name)) {
          if (!anchors.has(t)) continue;
          const sec = themeSec.get(t) || 0;
          if (sec > bestSec) { best = t; bestSec = sec; }
        }
      }
      const key = pre ? 'g:' + e.name + '|' + e.kind
        : best ? 'a:' + best + '|' + e.kind
                       : 'e:' + e.name + '|' + e.kind + '|' + (e.app || '');
      const g = groups.get(key) || {
        key, kind: e.kind, sec: 0, entries: [], tokens: new Set(),
        items: new Map(), aliases: new Set(),
      };
      g.sec += e.sec;
      g.entries.push(e);
      for (const t of themeTokensOf(e.name)) g.tokens.add(t);
      for (const al of e.aliases) g.aliases.add(al);
      for (const [k, it] of e.items) {
        const x = g.items.get(k) || { app: it.app, title: it.title, sec: 0 };
        x.sec += it.sec;
        g.items.set(k, x);
      }
      groups.set(key, g);
    }

    let list = [...groups.values()].map(g => {
      const kinds = new Map();
      for (const e of g.entries) kinds.set(e.kind, (kinds.get(e.kind) || 0) + e.sec);
      const kind = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0][0] || g.kind;
      const apps = new Map();
      for (const it of g.items.values()) apps.set(it.app, (apps.get(it.app) || 0) + it.sec);
      return {
        // 预归并的组：名称原样保留（判定时已确定是否带「等」），
        // 不能使用 groupName 重新拼接，否则名称变化会导致 V2 的 hit 无法对应。
        name: pre
          ? ((g.entries[0] && g.entries[0].name) || '其他')
            + ((g.entries[0] && g.entries[0].deng && !g.entries[0].hasPlain) ? '等' : '')
          : groupName(g),
        segs: g._segs || [],
        kind, sec: g.sec,
        items: [...g.items.values()].sort((a, b) => b.sec - a.sec),
        apps: [...apps.entries()].sort((a, b) => b[1] - a[1]),
        aliases: [...g.aliases],
        kinds: [...kinds.entries()].sort((a, b) => b[1] - a[1]),
        tokens: g.tokens,
        entries: g.entries,
        tail: false,
      };
    }).sort((a, b) => b.sec - a.sec);

    // 其他
    const tail = list.filter(g => eff > 0 && g.sec / eff < TAIL_SHARE);
    if (tail.length) {
      list = list.filter(g => !tail.includes(g));
      const sec = tail.reduce((a, g) => a + g.sec, 0);
      const items = new Map(), apps = new Map(), kinds = new Map(), aliases = new Set();
      for (const g of tail) {
        for (const it of g.items) {
          const k = it.app + '\u0000' + it.title;
          const x = items.get(k) || { app: it.app, title: it.title, sec: 0 };
          x.sec += it.sec; items.set(k, x);
        }
        for (const [a, s] of g.apps) apps.set(a, (apps.get(a) || 0) + s);
        for (const [k, s] of g.kinds) kinds.set(k, (kinds.get(k) || 0) + s);
        for (const a of g.aliases) aliases.add(a);
      }
      const kind = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0][0] || 'unknown';
      // 块级「其他」可能在此步骤前已存在（每个块标签中均有一条合成「其他」）。
      // 再次追加会产生两条同名条目，因此合并到已有条目。
      const target = list.find(g => g.name === '其他');
      if (target) {
        const it2 = new Map(target.items.map(it => [it.app + '\u0000' + it.title, { ...it }]));
        for (const it of items.values()) {
          const k = it.app + '\u0000' + it.title;
          const x = it2.get(k) || { app: it.app, title: it.title, sec: 0 };
          x.sec += it.sec; it2.set(k, x);
        }
        const ap = new Map(target.apps);
        for (const [a, s] of apps) ap.set(a, (ap.get(a) || 0) + s);
        const kd = new Map(target.kinds);
        for (const [k, s] of kinds) kd.set(k, (kd.get(k) || 0) + s);
        target.items = [...it2.values()].sort((a, b) => b.sec - a.sec);
        target.apps = [...ap.entries()].sort((a, b) => b[1] - a[1]);
        target.kinds = [...kd.entries()].sort((a, b) => b[1] - a[1]);
        target.kind = [...kd.entries()].sort((a, b) => b[1] - a[1])[0][0] || target.kind;
        target.sec += sec;
        for (const a of aliases) if (!target.aliases.includes(a)) target.aliases.push(a);
        target.tail = true;
      } else {
        list.push({
          name: '其他', kind, sec,
          items: [...items.values()].sort((a, b) => b.sec - a.sec),
          apps: [...apps.entries()].sort((a, b) => b[1] - a[1]),
          aliases: [...aliases], kinds: [...kinds.entries()].sort((a, b) => b[1] - a[1]),
          tokens: new Set(), entries: [], tail: true,
        });
      }
    }

    const total = list.reduce((a, g) => a + g.sec, 0);
    // 按秒数重新排序：「其他」为后追加项，不重排会固定位于末尾，
    // 而其占比可能排第二。
    list.sort((a, b) => b.sec - a.sec);
    for (const g of list) {
      g.share = total > 0 ? g.sec / total : 0;
      // 显示占比（sec ÷ eff），与「主导占比」使用同一分母。
      // share 的分母为已知成分合计，未覆盖秒数会使数值偏大，与卡片占比不一致。
      // 展示统一使用 shareEff，share 仅用于命名校验与覆盖率。
      g.shareEff = eff > 0 ? Math.min(1, g.sec / eff) : g.share;
    }
    return { groups: list, themeSec, entries, total };
  }  /**
   * 判断模型名或合并名在活动层（归并后）是否成立。
   *   ① 顺序：名称第一段必须为归并后的第一大成分；
   *   ② 覆盖：归并后主导集合的每一项均须在名称中出现。
   * 不成立时退回活动规则名，规则名按归并后的成分拼接，顺序与内容一致。
   *
   * 覆盖判断优先比较编号：成分已归并时（grouped:true）模型名允许缩写，
   * 文字相似度会误判并退回规则名。编号（hit）在判定时保存，与成分表对齐；
   * 文字比对仅用于旧标签。
   * @param o.grouped 成分是否已归并（新标签）
   * @param o.hitIds  该名称使用的编号（标签 nameHit 或合并文件 hit）
   * @param o.domIds  归并后的主导编号
   */
  function nameFitsDom(name, dom, o = {}) {
    const nm = String(name || '').trim();
    if (!nm || !Array.isArray(dom) || !dom.length) return true;
    const segs = nm.split(/[、，,]/).map(s => s.trim()).filter(Boolean);
    const tok = s => AG().tokensOf({ task: s });
    const overlap = (a, b) => {
      if (!a.size) return 0;
      let n = 0;
      for (const t of a) if (b.has(t)) n++;
      return n / a.size;
    };
    const close = (x, y) => {
      if (!x || !y) return false;
      if (x.includes(y) || y.includes(x)) return true;
      return overlap(tok(x), tok(y)) >= 0.6;
    };
    const first = segs[0] || '';
    if (dom[0] && !close(first, dom[0])) return false;
    // 新标签：编号集合完全相等即视为覆盖（顺序已单独判断），不比较文字缩写。
    if (o.grouped && Array.isArray(o.hitIds) && o.hitIds.length
        && Array.isArray(o.domIds) && o.domIds.length) {
      const a = [...o.hitIds].sort((x, y) => x - y).join(',');
      const b = [...o.domIds].sort((x, y) => x - y).join(',');
      return a === b;
    }
    return dom.every(n => close(nm, n) || segs.some(s => close(s, n)));
  }

  /** 归并后主导集合的编号（从 1 起，按成分表顺序；「其他」不参与）。 */
  function idsDominant(list, eff) {
    const arr = (list || []).map((x, i) => ({ i: i + 1, sec: Number(x.sec) || 0 }))
      .sort((a, b) => b.sec - a.sec);
    if (!arr.length) return [];
    const tot = eff > 0 ? eff : (arr.reduce((a, x) => a + x.sec, 0) || 1);
    const ids = [arr[0].i];
    if (arr[0].sec / tot >= 0.7 || arr.length < 2) return ids;
    ids.push(arr[1].i);
    if ((arr[0].sec + arr[1].sec) / tot < 0.5 && arr[2]) ids.push(arr[2].i);
    return ids;
  }

  /**
   * 主导占比，规则第 0 节的唯一定义。
   *
   * 第一大成分不低于 70% 时仅取第一大；否则取前二；前二合计低于 50% 时加入第三。
   * 分母为 eff（在电脑前秒数），与块详情、coverageOf 同一口径；
   * 缺少 eff 时退回已知成分合计。
   * 该值不是名称覆盖率：名称缩写或包含次成分不影响块的主导。
   */
  function dominanceOf(groups, eff){
    // 「其他」不参与主导：该组为低于 3% 的碎片合并而成，名称不提及它
    //（见 ruleNameEx 中的 g.name !== '其他'）。将其计入会使主导占比与名称覆盖不一致。
    const secs = (groups || [])
      .filter(g => g && g.tail !== true && g.name !== '其他')
      .map(g => Number(g && g.sec) || 0).filter(x => x > 0)
      .sort((a, b) => b - a);
    const total = secs.reduce((a, b) => a + b, 0);
    if (!total) return null;
    const base = eff > 0 ? eff : total;
    const p = secs.map(x => x / base);
    let pick;
    if (p[0] >= 0.7) pick = [0];
    else {
      pick = [0, 1];
      if ((p[0] + (p[1] || 0)) < 0.5) pick.push(2);
    }
    // 先将每项按整数百分比取整，再求和，使主导占比等于界面各项显示值之和。
    // 直接求和后取整会与逐项显示值不一致，误差可达 1 个百分点。
    const sumPct = pick.reduce((a, i) => a + (Number.isFinite(p[i]) ? Math.round(p[i] * 100) : 0), 0);
    return Math.min(1, sumPct / 100);
  }

  /**
   * 规则名的主导集合，是规则名与 V2 模型允许集合的唯一实现。
   *
   * 输入为 consolidate() 产出的成分组，「其他」不参与主导。
   * 分母为 eff（在电脑前秒数），与卡面「主导占比」及模型百分比同一口径；
   * 缺少 eff 时退回成分秒数合计。
   * 规则：第一项不低于 70% 时仅取第一项；否则取前二；前二合计低于 50% 时加入第三项。
   * 返回 main（按秒数降序，已排除「其他」）、picks（主导组）、
   * ids（picks 在 main 中的编号，从 1 起）、total（分母）。
   */
  function ruleDominant(groups, eff) {
    const main = (groups || []).filter(g => g && g.name !== '其他').sort((a, b) => b.sec - a.sec);
    if (!main.length) return { main: [], picks: [], ids: [], total: 0 };
    const named = main.reduce((a, g) => a + (Number(g.sec) || 0), 0) || 1;
    const total = Number(eff) > 0 ? Number(eff) : named;
    const picks = [main[0]];
    const p0 = main[0].sec / total;
    if (p0 < 0.7 && main[1]) {
      picks.push(main[1]);
      if ((main[0].sec + main[1].sec) / total < 0.5 && main[2]) picks.push(main[2]);
    }
    return { main, picks, ids: picks.map((g, i) => i + 1), total };
  }

  /**
   * 规则名及其覆盖占比。
   * share = 名称涉及的成分秒数 ÷ 分母（分母为 eff）。
   * 该值为名称覆盖率，不作主导占比使用（主导占比见 dominanceOf），
   * 仅保留供宽度兜底与调试使用。
   */
  function ruleNameEx(groups, mainKind, limits = {}, eff) {
    if (!groups || !groups.length) return { name: '', share: 0, covers: [] };
    // ── 主导集合：规则第 0 节（实现见 ruleDominant）──
    //   第一大不低于 70% 时仅取第一大；否则取前二；前二合计低于 50% 时加入第三。
    //   名称由这几项直接拼接，不另按其他阈值筛选。
    const { picks, total } = ruleDominant(groups, eff);
    if (!picks.length) return { name: '其他', share: 0, covers: [] };

    // 名称由主导集合原样拼接。
    // 不因宽度削减成分：删去第二项或第三项会使标题与主导占比不一致。
    // 名称过长时由界面省略显示，悬停或详情中查看完整名称。
    const name = picks.map(g => g.name).join('、') || '其他';
    const covered = picks.reduce((a, g) => a + g.sec, 0);
    return { name, share: Math.min(1, covered / total), covers: picks.map(g => g.name) };
  }

  /** 仅返回名称的旧接口，多处仍在使用。 */
  function ruleName(groups, mainKind, limits = {}, eff) {
    return ruleNameEx(groups, mainKind, limits, eff).name;
  }

  /**
   * 候选名校验，本地规则，不调用 AI。
   *
   * 模型仅生成候选，是否采用由本函数决定：
   *   · 显示宽度 8~42（中文计 2 格，英文与数字计 1 格）；
   *   · 必须提及主导类别中最大的成分；
   *   · 第二大成份达到 15% 时必须提及；
   *   · 提及任一低于 6% 的成分时不采用；
   *   · 名称覆盖的成分合计不低于 60%。
   */
  function validateName(name, groups, mainKind) {
    const s = String(name || '').trim();
    if (displayWidth(s) < NAME_MIN_W) return { ok: false, why: '太短' };
    if (displayWidth(s) > NAME_MAX_W) return { ok: false, why: '太长' };
    const toks = themeTokensOf(s);
    if (!toks.size) return { ok: false, why: '没有可识别的主题词' };
    const main = (groups || []).filter(g => g.name !== '其他');
    if (!main.length) return { ok: false, why: '没有成分' };
    const total = main.reduce((a, g) => a + g.sec, 0) || 1;
    // 外部传入的组可能没有 tokens，此处补算；校验不依赖调用方预先分词。
    const gt = g => g.tokens || (g.tokens = themeTokensOf(g.name));
    const hit = g => [...toks].some(t => gt(g).has(t));
    const primary = main.filter(g => g.kind === mainKind);
    const top = primary[0] || main[0];
    if (!hit(top)) return { ok: false, why: '没提到主导类别里最大的成分' };
    // 候选仅为最大成分的一部分时视为缺少动作词。
    // 例：成分为「编辑 CC临时回复编辑框」，候选写成「CC临时回复编辑框」。
    if (top.name !== s && top.name.includes(s)) return { ok: false, why: '只是最大成分的一部分' };
    // 最大成分包含两个以上可读片段时（如「调试遮罩与编辑回复」），候选名须全部提及。
    const topSegs = segmentsOf(top.name);
    if (topSegs.length >= 2) {
      for (const seg of topSegs) {
        const st = themeTokensOf(seg);
        if (![...st].some(t => toks.has(t))) {
          return { ok: false, why: '没提到最大成分里的「' + seg + '」' };
        }
      }
    }
    const second = main.find(g => g !== top);
    if (second && second.sec / total >= SECOND_MENTION_SHARE && !hit(second)) {
      return { ok: false, why: '没提到第二大的成分「' + second.name + '」' };
    }
    let covered = 0;
    for (const g of main) {
      if (!hit(g)) continue;
      if (g.sec / total < MIN_MENTION_SHARE) {
        return { ok: false, why: '提到了占比过小的成分「' + g.name + '」' };
      }
      covered += g.sec;
    }
    if (covered / total < COVER_SHARE) return { ok: false, why: '覆盖面不够' };
    return { ok: true, why: '' };
  }

  function dominantKind(lab) {
    if (!lab) return 'unknown';
    return [['work', lab.workShare], ['neutral', lab.neutralShare],
            ['fun', lab.funShare], ['unknown', lab.unknownShare]]
      .sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0))[0][0];
  }

  function mergeMap(dst, src) {
    if (!src) return dst;
    // 进行中的块使用数组形式的 items（[{app,title,sec}]），已定稿块使用 Map。
    // 两种格式均需处理，否则当天视图在活动生成时抛出「is not iterable」并返回 500。
    if (Array.isArray(src)) {
      for (const it of src) {
        if (!it) continue;
        const app = String(it.app || '');
        const title = String(it.title || '');
        const k = app + '\u0000' + title;
        const sec = Number(it.sec) || 0;
        const x = dst.get(k);
        if (x) x.sec += sec;
        else dst.set(k, { app, title, sec });
      }
      return dst;
    }
    for (const [k, v] of src) {
      const x = dst.get(k);
      if (x) x.sec += Number(v.sec) || 0;
      else dst.set(k, { ...v });
    }
    return dst;
  }

  /**
   * 活动（ActivityGrouping 的输出）→ 显示用对象。
   *
   * 名称优先级：
   *   ① 子块标签的 task，按子块秒数降序逐个通过 validateName；
   *   ② 均未通过时使用 ruleName()。
   */
  /** 名称涉及的成分在本活动成分表中的合计（与界面展示的 parts 同源）。 */
  function coveredShare(task, groups) {
    const t = String(task || '');
    if (!t || !Array.isArray(groups) || !groups.length) return null;
    const shingles = s => {
      const out = new Set();
      const str = String(s || '').replace(/[^\p{L}\p{N}]+/gu, ' ');
      for (const w of str.split(/\s+/)) {
        const ch = [...w];
        if (!ch.length) continue;
        if (ch.length <= 2) { out.add(w.toLowerCase()); continue; }
        for (let i = 0; i + 3 <= ch.length; i++) out.add(ch.slice(i, i + 3).join('').toLowerCase());
      }
      return out;
    };
    const covers = (part) => {
      if (!part) return false;
      if (t.includes(part)) return true;
      const pt = shingles(part);
      if (!pt.size) return false;
      let hit = 0;
      for (const x of pt) if (t.includes(x)) hit++;
      return hit / pt.size >= 0.25;         // 概括型名称：主题词命中不低于 25% 即视为覆盖
    };
    const total = groups.reduce((a, g) => a + (Number(g.sec) || 0), 0);
    if (!total) return null;
    let sum = 0, any = false;
    for (const g of groups) {
      if (!g || g.name === '其他') continue;
      if (!covers(String(g.name || ''))) continue;
      sum += Number(g.sec) || 0; any = true;
    }
    return any ? sum / total : null;
  }

  /** 指定成分名（V2 hit 覆盖的项）在本活动成分表中的合计。 */
  function shareOfCovers(groups, covers) {
    if (!Array.isArray(covers) || !covers.length || !Array.isArray(groups) || !groups.length) return null;
    const total = groups.reduce((a, g) => a + (Number(g.sec) || 0), 0);
    if (!total) return null;
    let sum = 0, any = false;
    for (const g of groups) {
      if (!g || g.name === '其他') continue;
      const nm = String(g.name || '');
      if (!covers.some(c => c && (c === nm || c.includes(nm) || nm.includes(c)))) continue;
      sum += Number(g.sec) || 0; any = true;
    }
    return any ? sum / total : null;
  }

  function buildActivity(act, subs, getLab, limits = {}, merge = null) {
    const eff = subs.reduce((a, b) => a + (b.eff || b.span || 0), 0);
    const parts = [];
    for (const sub of subs) {
      const l = getLab(sub.startTs);
      if (l && Array.isArray(l.parts) && l.parts.length) parts.push(...l.parts);
      else if (Array.isArray(sub.parts) && sub.parts.length) {
        // 无标签但块自带成分（进行中的段）：直接使用其成分表，
        // 不退回「未知」，该状态下窗口标题与 items 均为空。
        parts.push(...sub.parts.map(p => ({
          name: p.name, kind: p.kind || 'unknown', sec: Number(p.sec) || 0,
          items: Array.isArray(p.items) ? p.items : [],
        })));
      } else {
        // 无标签时段仅有窗口标题，同样需要归一（1026 转换为「编辑 1026」）。
        const items = [...(sub.items || new Map()).values()];
        parts.push({
          name: readablePartName(sub.mainTitle || sub.mainApp || '未知', items),
          kind: 'unknown', sec: sub.eff || sub.span || 0,
          items,
        });
      }
    }
    const { groups, total } = consolidate(parts, eff || 1);

    const kinds = new Map();
    for (const g of groups) kinds.set(g.kind, (kinds.get(g.kind) || 0) + g.sec);
    const kindSum = [...kinds.values()].reduce((a, b) => a + b, 0) || 1;
    // 无标签的块（如标签已被丢弃的日期）可能无法归并出任何成分，groups 为空；
    // 直接取首项会抛出异常并导致当天活动视图空白。
    const mainKind = kinds.size
      ? [...kinds.entries()].sort((a, b) => b[1] - a[1])[0][0]
      : 'unknown';

    // 名称来源：
    //   ① 单块活动使用 V2 块名（已通过覆盖校验：top1、top2、不低于 60%）；
    //   ② 合并活动使用规则名 ruleName()。
    // 不使用 V2 之前的块级模型名：该名称未经过覆盖校验，
    // 会将占比 4% 的细节写入整个活动名称。
    const ordered = subs.slice().sort((a, b) =>
      (b.eff || b.span || 0) - (a.eff || a.span || 0));
    const first = getLab((ordered[0] || subs[0]).startTs) || null;
    // 单块活动的块名已通过覆盖校验（top1、top2、不低于 60%），可直接使用。
    // 合并活动的成分已变化，不能沿用块名，交由规则名生成。
    const v2Name = (!merge && subs.length === 1 && first
      && first.nameFrom === 'model' && first.blockName)
      ? String(first.blockName) : '';
    const rn = ruleNameEx(groups, mainKind, limits, eff);
    // 合并组携带重新命名结果（merge-day.mjs 的 renameMerged），优先使用。
    const mergedName = (merge && merge.mergeName) ? String(merge.mergeName) : '';
    // 模型名与合并名还需通过活动层校验。
    // 这些名称按块内成分生成，活动层会按主题词再次归并，成分合并后顺序可能改变，
    // 导致次要成分排在首位或遗漏归并后的第二大成份。
    // 名称不成立时使用活动规则名，规则名按归并后的成分拼接，顺序与内容一致。
    const dom = Array.isArray(rn.covers) ? rn.covers : [];
    // 归并后主导集合的编号（「其他」不参与）：新标签据此与名称的 hit 直接比较，
    // 不再使用文字相似度判断缩写。
    // 编号必须按归并后的 groups 计算，不能使用合并前的平铺 parts：
    // 合并组中同名成分会出现两次，导致编号错位并退回规则名。
    const groupedParts = Array.isArray(parts) && parts.length && parts.every(p => p && p.grouped);
    const idsList = (groups || []).filter(g => g && g.name !== '其他')
      .map(g => ({ sec: Number(g.sec) || 0 }));
    const domIds = idsDominant(idsList, eff);
    const hitIds = merge ? merge.hit : (first && first.nameHit);
    const fit = nm => nameFitsDom(nm, dom, { grouped: groupedParts, hitIds, domIds });
    const mergedOk = !!mergedName && fit(mergedName);
    const v2Ok = !!v2Name && fit(v2Name);
    const task = (mergedOk ? mergedName : '') || (v2Ok ? v2Name : '')
      || rn.name || act.task || '未知';
    let nameBy = ((mergedOk && merge.nameFrom === 'model') || v2Ok) ? 'model' : 'rule';
    // covers 优先使用判定时保存的成分名（V2 的 hit 对应成分），按界面同一份 parts 重算；
    // 旧标签没有 covers 时退回名称文字匹配，再退回块上的 nameShare。
    // covers 必须与最终采用的名称对应：
    //   · 合并组使用重新命名后的 covers；旧合并组无 covers 时留空，
    //     由文字匹配按合并名计算，避免使用其他名称的覆盖率；
    //   · 单块且使用 V2 模型名时使用块标签的 nameCovers；
    //   · 其余情况使用规则名自身的 covers。
    const covers = (merge && Array.isArray(merge.covers) && merge.covers.length)
      ? merge.covers
      : (v2Name && first && Array.isArray(first.nameCovers))
        ? first.nameCovers
        : (mergedName ? [] : (rn.covers || []));
    // 计算名称覆盖成分在本活动成分表中的合计，两条路径分别计算并取较大值：
    //   · covers：判定时模型提交的 hit，最准确，但成分重命名或标签过期时可能遗漏；
    //   · 文字匹配：用显示名称匹配活动成分表，用于 covers 缺失时兜底。
    // 两条路径均只会遗漏而不会多算，取较大值可减少遗漏。
    const byCovers = shareOfCovers(groups, covers);
    const byText = coveredShare(task, groups);
    const byName = byCovers == null ? byText
                 : byText == null ? byCovers
                 : Math.max(byCovers, byText);
    // 主导占比采用规则第 0 节的唯一定义：
    //   第一大不低于 70% 时仅取第一大；否则取前二；前二合计低于 50% 时加入第三。
    // 不再使用名称覆盖率：名称缩写会使覆盖率下降，导致主导占比偏低。
    // 名称覆盖率仅在缺少成分表时兜底（merge.nameShare 或块标签的 nameShare）。
    const nameShare = dominanceOf(groups, eff) ?? (
      (merge && merge.nameShare != null) ? Number(merge.nameShare) || 0
      : (subs.length === 1 && first && first.nameShare != null) ? Number(first.nameShare) || 0
      : (byName != null ? byName : (rn.share || 0)));
    const mergedCount = merge ? merge.members.length : (subs.length > 1 ? subs.length : 1);
    const gaps = merge && Array.isArray(merge.gaps) ? merge.gaps : [];

    const episodes = [];
    const seenEp = new Set();
    for (const sub of subs) {
      const l = getLab(sub.startTs);
      for (const e of (l && Array.isArray(l.episodes) ? l.episodes : [])) {
        const k = [e.startTs, e.endTs, e.app, e.title].join('\u0000');
        if (seenEp.has(k)) continue;
        seenEp.add(k);
        episodes.push(e);
      }
    }

    const items = new Map(), appSec = new Map();
    let real = 0, glanceEff = 0;
    for (const sub of subs) {
      mergeMap(items, sub.items);
      for (const [a, s] of (sub.appSec || new Map())) appSec.set(a, (appSec.get(a) || 0) + s);
      real += sub.real || 0;
      glanceEff += sub.glanceEff || 0;
    }
    const mainSub = ordered[0] || subs[0];

    const mixLabel = {
      // 名称来源：合并组使用重新命名的来源，单块活动使用块标签的来源；
      // 活动规则名没有单一来源，留空（页面不显示「名称来自…」）。
      nameWhy: mergedName ? String((merge && merge.nameWhy) || '')
            : (v2Name && first && first.nameWhy ? String(first.nameWhy) : ''),
      nameShare,
      activityName: task,
      nameFrom: nameBy,
      activityShare: nameShare,
      nameCovers: covers,
      mergedCount,
      gaps,
      parts: groups,
      mainKind,
      workShare: (kinds.get('work') || 0) / kindSum,
      neutralShare: (kinds.get('neutral') || 0) / kindSum,
      funShare: (kinds.get('fun') || 0) / kindSum,
      unknownShare: (kinds.get('unknown') || 0) / kindSum,
      episodes,
      // 详情页的「主要任务」按归并后的成分重新生成：
      // 原标签的 reason 由模型依据注意到内容生成，可能包含占比很小的成分，
      // 直接沿用会与修正后的标题不一致。
      reason: groups.length
        ? '主要任务：' + groups.slice(0, 3).map(g => g.name).join('、')
        : ((first && first.reason) || ''),
      // 分心分与把握已从判块输出中删除，此处不再返回。
    };

    const span = (act.e - act.s) / 1000;
    // 块生命周期状态（open / closed / judged）与 V2 失败原因。
    // 仅供展示层使用；旧快照没有 state 时为空，不显示标记。
    const states = subs.map(x => x && x.state).filter(Boolean);
    const open = states.includes('open');
    const closed = !open && states.length > 0 && states.every(x => x === 'closed');
    const v2Fail = subs.map(x => x && x.v2Why ? { why: x.v2Why, count: Number(x.v2Fails) || 0 } : null)
      .find(Boolean) || null;
    return {
      s: act.s, e: act.e, rawE: act.rawE == null ? act.e : act.rawE,
      startTs: act.s, endTs: act.e, span,
      // 进行中的段尚未定稿，页面以虚线与「进行中」标记显示。
      // 该段不写标签、不进入合并组，此处仅为展示标记。
      open,
      closed,
      state: open ? 'open' : closed ? 'closed' : (states.length ? 'judged' : ''),
      v2Fail,
      eff, real, glanceEff,
      subs,
      mainApp: mainSub.mainApp, mainTitle: mainSub.mainTitle, mainKey: mainSub.mainKey,
      dominantShare: mainSub.dominantShare,
      parts: subs.flatMap(s => Array.isArray(s.parts) ? s.parts : []),
      items, appSec,
      mixLabel,
      mainKind, mergedCount, gaps,
      // 活动对象仅保留新字段名。
      activityName: task, nameFrom: nameBy, activityShare: nameShare,
      nameWhy: mixLabel.nameWhy,
      kind: dominantKind(mixLabel),
      lockKey: subs[0] ? subs[0].startTs : act.s,
      _total: total,
    };
  }

  // ── 合并组的展开 ─────────────────────────
  // 合并结果由服务端写入 observers/day/merges/<day>.json（见 merge-day.mjs），
  // 每组结构为 { start, end, members[], task, nameShare, gaps }。此处将成员块
  // 合并为一个合并组。生产页面传入 group:false，合并组直接作为一个活动。
  //   · 被合并的成员块不再单独出现（块标签保留，渲染时折叠）；
  //   · 合并组的成分由各成员标签汇总（buildActivity 按 subs 计算）。
  function actsOfMerges(blocks, merges) {
    const list = (blocks || []).slice().sort((a, b) => a.startTs - b.startTs);
    const by = new Map(list.map(b => [b.startTs, b]));
    const cover = new Map();
    for (const g of (merges || [])) {
      if (!g || !Array.isArray(g.members) || g.members.length < 2) continue;
      for (const m of g.members) cover.set(m, g);
    }
    const out = [];
    for (const b of list) {
      const g = cover.get(b.startTs);
      if (g && g.start !== b.startTs) continue;      // 被合并的成员块：折叠
      const subs = g ? g.members.map(x => by.get(x)).filter(Boolean) : [b];
      out.push({ head: b, subs: subs.length ? subs : [b], end: g ? g.end : b.endTs, merge: g || null });
    }
    return out;
  }

  /**
   * 生成一整天的活动。
   * @param blocks segment.mjs 切分出的块
   * @param labels Map（startTs → 标签）或普通对象
   * @param limits 规则名的宽度范围
   * @param merges 当日合并结果（merge-day.mjs 的 items）
   */
  function activitiesOfDay(blocks, labels, limits = {}, merges = [], opt = {}) {
    const getLab = labels && typeof labels.get === 'function'
      ? ts => labels.get(String(ts)) || null
      : ts => (labels && labels[String(ts)]) || null;
    const actsOf = actsOfMerges(blocks, merges);
    const inputs = actsOf.map(u => {
      const l = getLab(u.head.startTs);
      return {
        s: u.head.startTs, e: u.end,
        sec: u.subs.reduce((a, b) => a + (b.eff || b.span || 0), 0),
        // 合并主题词取自块的主目标窗口，不使用模型生成的 task：
        // 后者在判定后才产生，会使同一份记录在判定前后得到不同的活动边界，
        // 并将模型名中的次要细节带入分组。
        // 合并组在生成活动时为原子单位：使用不会与其他块共享的主题词 token，
        // 避免被主题词规则再次合并；合并结果只能由 V2 决定。
        topic: u.merge ? ('#' + u.head.startTs) : (u.head.mainTitle || u.head.mainApp || '未知'),
        kind: dominantKind(l), _raw: u.head, _subs: u.subs, _merge: u.merge,
      };
    });
    // opt.group === false 时不执行主题分组：
    // 一个合并组或单个块即为一个活动。
    // 主题分组（AG().group）仅用于旧响应兜底与 dev demo。
    const acts = opt.group === false
      ? actsOf.map((u, i) => ({ s: u.head.startTs, e: u.end, items: [inputs[i]] }))
      : AG().group(inputs, { gapMin: 15, minMin: 20, maxMin: 70 });
    return acts
      .map(a => {
        const one = a.items.length === 1 ? a.items[0] : null;
        const merge = one && one._merge ? one._merge : null;
        const subs = a.items.flatMap(x => (x && (x._subs || [x._raw])) || []).filter(Boolean);
        return buildActivity(a, subs, getLab, limits, merge);
      })
      .sort((x, y) => x.s - y.s);
  }

  /** 七天视图使用的轻量版本（纯 JSON，不含 Map）。 */
  function publicActivity(a) {
    return {
      s: a.s, e: a.e, span: a.span,
      kind: a.kind, mainKind: a.mainKind,
      // 接口仅返回新字段名。
      activityName: a.activityName,
      nameFrom: a.nameFrom ?? '',
      activityShare: a.activityShare,
      open: a.open === true,
      closed: a.closed === true,
      state: a.state || '',
      v2Fail: a.v2Fail || null,
      parts: (a.mixLabel && a.mixLabel.parts || []).map(p => ({
        name: p.name, share: p.share, kind: p.kind, sec: p.sec,
        segs: Array.isArray(p.segs) ? p.segs : [],
      })),
    };
  }

  root.Activities = {
    appLabel, segmentsOf, consolidate, ruleName, validateName,
    // 规则名的唯一实现、主导集合与主导占比：
    // 判块、合并写标签与 V2 模型侧均调用这些函数，保证存储值、模型允许集合与页面显示一致。
    ruleNameEx, ruleDominant, dominanceOf,
    activitiesOfDay, publicActivity,
    // 名称覆盖成分的合计占比（按完整名称与成分表匹配）
    shareOfName: coveredShare,
    constants: { TAIL_SHARE, ANCHOR_SHARE, MIN_MENTION_SHARE, COVER_SHARE,
                 NAME_MIN_W, NAME_MAX_W },
  };
})(typeof window !== 'undefined' ? window : globalThis);
