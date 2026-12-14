// ============================================================================
//  存储与台账：为「控制台 › 存储与台账」页面提供数据。
//
//  该页说明各功能留存的数据、保留期与删除影响。
//  登记表按功能归属分组（Day / Desktop / Browser / 全局），每行包含：
//  内容说明、保留与到期策略、可删性、当前大小与删除影响。
//
//  大小与最后写入时间现扫磁盘，不写死数值。
//  部分项位于同一 JSON 文件（browser-settings.json 的三张表），
//  由 jsonKeyBytes 单独计算该部分的字节数。
//
//  保留期一律从各模块导出的常量读取；设置项（明细证据保留、缓存有效期）
//  由调用方传入，不复制数值。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { WINDOW_NAME_KEEP_DAYS } from '../observers/day/window-names.mjs';
import { GRAB_DIAG_KEEP_DAYS } from '../observers/desktop/grab-diag.mjs';
import { readSettings, readBrowserSettings } from './settings.mjs';
import { ledgerStatus } from './ledgers.mjs';
import { retentionDays } from './archive.mjs';
import { dataPath } from './paths.mjs';

const abs = rel => dataPath(rel);

/** 计算目录或文件的大小、文件数与最后写入时间。目录仅扫描一层。
 *  指定 match 时仅统计文件名匹配的项（同一目录按用途拆行时使用）。 */
function scan(rel, kind, match) {
  const p = abs(rel);
  try {
    if (kind === 'file') {
      const st = fs.statSync(p);
      return { bytes: st.size, files: 1, last: st.mtimeMs };
    }
    let bytes = 0, files = 0, last = 0;
    for (const f of fs.readdirSync(p)) {
      if (match && !match.test(f)) continue;
      let st;
      try { st = fs.statSync(path.join(p, f)); } catch { continue; }
      if (!st.isFile()) continue;
      files++;
      bytes += st.size;
      if (st.mtimeMs > last) last = st.mtimeMs;
    }
    return { bytes, files, last };
  } catch {
    return { bytes: 0, files: 0, last: 0 };
  }
}

/** 计算 JSON 文件中指定键占用的字节数（用于 browser-settings 中的三张表）。 */
function jsonKeyBytes(keys) {
  try {
    const o = JSON.parse(fs.readFileSync(dataPath('shared/browser-settings.json'), 'utf8')).settings || {};
    let n = 0;
    for (const k of keys) n += Buffer.byteLength(JSON.stringify(o[k] || null), 'utf8');
    return n;
  } catch { return 0; }
}

/**
 * 登记表。keep 与 expire 为展示文本，deletable 取值为：
 * 不可删除、不建议、可删除、可重建（另有可清空、可移出）。
 * keep 为 __KEEP__ 的项，保留期由明细证据保留期（retentionDays）统一决定，
 * 不写死数值；这些行的清理均传入 retentionDays（见 server.mjs 的归档维护）。
 */
export const STORAGE_GROUPS = [
  {
    id: 'day', name: 'Day Observer', tag: '全天时间线数据',
    rows: [
      { id: 'raw', name: '原始采集', rel: 'observers/day/data', kind: 'files',
        match: /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/,
        desc: '窗口切换记录、前台持续时间等时间线原始数据',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '不建议',
        impact: '该日无法重切、重判；时间线由永久显示快照渲染' },
      { id: 'web-visits', name: '网页访问段', rel: 'observers/day/data', kind: 'files',
        match: /^\d{4}-\d{2}-\d{2}-web-visits\.jsonl$/,
        desc: '前台网页访问区间，作为 Day 判块的网页侧输入',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '可删除',
        impact: '该日网页侧明细丢失；显示快照仍在' },
      { id: 'labels', name: '判块标签', rel: 'observers/day/labels', kind: 'files',
        match: /^\d{4}-\d{2}-\d{2}\.json$/,
        desc: '各时间块的判定结论、成分构成及任务名称，按天存储',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '不建议',
        impact: '该日无法重判；显示快照里的标签仍在' },
      { id: 'label-backups', name: '标签备份', rel: 'observers/day/labels', kind: 'files',
        match: /^\d{4}-\d{2}-\d{2}\.bak-.+\.json$/,
        desc: '自动重算或块生命周期覆盖写入前的原始标签副本',
        keep: '__KEEP__', expire: '到期删除', deletable: '可删除',
        impact: '失去最近一段时间的标签回滚点' },
      { id: 'day-snapshots', name: '历史日显示快照', rel: 'observers/day/day-snapshots', kind: 'dir',
        desc: '封存或归档后固化的日视图、周视图及块详情标签，是明细删除后的唯一渲染依据',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '该日时间线、周视图与块详情无法显示；明细已删时不可恢复' },
      { id: 'evidence-blocks', name: '块证据快照', rel: 'observers/day/evidence-blocks', kind: 'dir',
        desc: '时间块内各项判定及网页访问段的转译结果（16 个字段），是判定流水过期后块详情的唯一依据',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '流水仍在时可重建',
        impact: '历史块详情再也看不到「当时的既有判定」' },
      { id: 'merges', name: '块级合并', rel: 'observers/day/merges', kind: 'dir',
        desc: '相邻时间块的合并关系及合并后名称',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '可重建',
        impact: '该日无法重建合并关系；显示快照已含合并结果' },
      { id: 'window-names', name: '窗口名缓存', rel: 'observers/day/window-names', kind: 'dir',
        desc: 'V1 窗口任务命名结果，供当日复用',
        keep: WINDOW_NAME_KEEP_DAYS + ' 天', expire: '到期自动清理', deletable: '可删除',
        impact: '当日再次遇到同一窗口需重新发起命名调用' },
      { id: 'dev-blocks', name: '块边界表', rel: 'observers/day/dev-blocks', kind: 'dir',
        desc: '每日时间块的边界、成分、持续时间及任务名称，供调度、命名、封存和块证据生成使用',
        keep: '__KEEP__', expire: '到期删除（需当天显示快照校验通过）', deletable: '不建议',
        impact: '该日无法重切、重建块证据；显示快照仍在' },
      { id: 'view-cache', name: '页面显示缓存', rel: 'observers/day/view-cache', kind: 'dir',
        desc: '未锁定历史日期及当日的日视图缓存（/api/view 输出）；历史日期优先读取永久快照',
        keep: '7 天', expire: '到期自动清理', deletable: '可删除',
        impact: '未锁定日与今天首次打开变慢；下一次请求会重建' },
    ],
  },
  {
    id: 'desktop', name: 'Desktop Observer', tag: '非浏览器窗口判定',
    rows: [
      { id: 'decisions', name: '判定流水', rel: 'observers/desktop/decisions', kind: 'dir',
        desc: '每次判定记录，包括拦截或放行结果、判定依据、分值及来源',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '运行日志历史缺失；Day 判块缺少桌面端证据' },
      { id: 'samples', name: '抽样流水', rel: 'observers/desktop/samples', kind: 'dir',
        desc: '抓屏与读屏结果、失败原因及每次抽样的 60 字屏幕文本',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '抽样审计数据丢失' },
      { id: 'mask-render', name: '遮罩渲染耗时', rel: 'observers/desktop/mask-render', kind: 'dir',
        desc: '从判定触发到遮罩显示的耗时统计',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '遮罩延迟性能历史丢失' },
      { id: 'perf', name: '性能账', rel: 'observers/desktop/perf.jsonl', kind: 'file',
        desc: '按日汇总的性能数据',
        keep: '永久', expire: '不自动清理', deletable: '可删除',
        impact: '长期性能对比基准丢失' },
      { id: 'host', name: '抓屏宿主内存账', rel: 'observers/desktop/host-memory.jsonl', kind: 'file',
        desc: '常驻抓屏宿主的内存基线、单次抓屏后的内存与耗时，以及重建原因，不包含屏幕内容',
        keep: '30 天', expire: '超过 30 天的行由维护时清理', deletable: '可删除',
        impact: '健康阈值的数据依据丢失，不影响判定与拦截' },
      { id: 'grab-diag', name: '小程序开屏广告命中账', rel: 'observers/desktop/grab-diag.jsonl', kind: 'file',
        desc: '小程序开屏广告命中记录，包括小程序名称、抓屏路径、OCR 字数、耗时分段及广告文案前 60 字（AdContent）',
        keep: GRAB_DIAG_KEEP_DAYS + ' 天', expire: '超过保留期的行在服务启动时清理', deletable: '可删除',
        impact: '广告命中与重抓的排查依据丢失，不影响判定与拦截' },
      { id: 'window-cache', name: '判定缓存', rel: 'observers/desktop/window-cache.json', kind: 'file',
        desc: '已判定窗口的结论快照，包含少量屏幕文本',
        keep: '分层：屏幕文本 2 天；自动结论 90 天；用户及内置结论永久', expire: '写入时按保留期清理',
        deletable: '可清空',
        impact: '全部窗口需重新判定，产生模型费用' },
      { id: 'sampling-progress', name: '抽样进度', rel: 'observers/desktop/sampling-progress.json', kind: 'file',
        desc: '各窗口的抽样档位与累计前台活跃时间，仅用于服务重启后恢复进度',
        keep: '1 天', expire: '加载时丢弃非当天及超过一小时未出现的条目', deletable: '可删除',
        impact: '重启后抽样档位重置，增加屏幕采集与模型调用次数' },
      { id: 'no-content', name: '无内容账本', rel: 'observers/desktop/no-content.json', kind: 'file',
        desc: '对无法读取内容的程序设置的 24 小时滚动豁免记录',
        keep: '24 小时', expire: '自然滚动', deletable: '可删除',
        impact: '短时间内可能对无内容窗口重复抓屏' },
    ],
  },
  {
    id: 'browser', name: 'Browser Observer', tag: '网页判定与拦截',
    rows: [
      { id: 'page-verdict', name: '页面结论缓存', rel: 'shared/browser-settings.json', kind: 'key',
        keys: ['pageVerdictCache'],
        desc: '同一页面内容的拦截或放行结论缓存',
        keep: '__VERDICT_TTL__ 天', expire: '到期自动淘汰', deletable: '可删除',
        impact: '再次打开该页面时需重新调用模型判定' },
      // 工具站为站点性质下的一类，两者为包含关系，合并为一行。
      { id: 'site-kinds', name: '站点性质 / 工具站', rel: 'shared/browser-settings.json', kind: 'key',
        keys: ['siteKinds', 'toolSites'],
        desc: '域名类别配置，包括免判工具站及路径前缀',
        keep: '站点性质 __SITE_TTL__ 天；工具站永久', expire: '站点性质到期淘汰；工具站不清理',
        deletable: '可删除 / 可移出',
        impact: '站点重新判类别，产生调用；工具站移出后恢复逐页判定，可能被拦截' },
    ],
  },
  {
    id: 'global', name: '全局（服务与账本）', tag: '跨端共用数据',
    rows: [
      { id: 'ai-calls', name: 'AI 总账', rel: 'shared/ai-calls', kind: 'dir',
        desc: '每次模型调用的完整请求、响应及判定结果',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '无法追溯历史判定的依据' },
      { id: 'errors', name: '异常流水', rel: 'shared/errors', kind: 'dir',
        desc: '未取得有效结论的调用记录及失败阶段',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '历史失败复盘数据丢失' },
      { id: 'appeals', name: '申诉流水', rel: 'shared/appeals', kind: 'dir',
        desc: '用户申诉记录，包括采纳、驳回及未受理结果',
        keep: '__KEEP__', expire: '到期自动清理', deletable: '可删除',
        impact: '该时段的申诉明细丢失' },
      { id: 'usage', name: '用量账', rel: 'shared/usage.json', kind: 'file',
        desc: '每日各档模型调用次数及 Token 用量统计',
        keep: '永久', expire: '不自动清理', deletable: '不建议',
        impact: '历史花费无法与账单对齐' },
      { id: 'archive', name: '归档索引', rel: 'shared/archive.json', kind: 'file',
        desc: '已归档日期的日级汇总数据',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '日历中历史日期的汇总数据丢失' },
      { id: 'settings', name: '系统设置', rel: 'shared/settings.json', kind: 'file',
        desc: 'AI 连接信息、功能开关、名单及限额等系统配置',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '用户配置丢失' },
      { id: 'browser-settings', name: '浏览器设置', rel: 'shared/browser-settings.json', kind: 'file',
        excludeKeys: ['pageVerdictCache', 'siteKinds', 'toolSites'],
        desc: '浏览器侧名单及站点配置，不包含上文所列两张数据表',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '浏览器侧配置丢失' },
      { id: 'browser-seed-backup', name: '扩展设置种子备份', rel: 'shared/browser-settings.seed-backup.json', kind: 'file',
        desc: '首装首次对接时扩展推上来的旧设置整包备份，不参与运行',
        keep: '永久', expire: '不自动清理', deletable: '可删除',
        impact: '无法人工恢复旧浏览器配置（名单、站点表、页面结论）' },
      { id: 'pass-state', name: '放行配额状态', rel: 'shared/pass-state.json', kind: 'file',
        desc: '当日放行配额用量及临时放行到期时间',
        keep: '永久', expire: '不自动清理', deletable: '可清空',
        impact: '当日配额重置' },
      { id: 'advanced', name: '隐藏层参数', rel: 'shared/advanced.json', kind: 'file',
        desc: '内部可调参数，包括明细证据保留期 retentionDays',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '回退到源码默认值' },
      { id: 'ui-state', name: '界面偏好', rel: 'shared/ui-state.json', kind: 'file',
        desc: '新手引导、主题、字号、密度与浮窗位置的权威副本；页面以 localStorage 为缓存',
        keep: '永久', expire: '不自动清理', deletable: '可清空',
        impact: '界面偏好回到默认值，引导重新出现' },
      { id: 'ui-root-id', name: '数据根标识', rel: 'shared/root-id', kind: 'file',
        desc: '数据根创建时生成一次，随文件夹迁移；页面据此判断 localStorage 缓存是否属于当前数据根',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '页面视为新数据根，界面偏好回到默认值' },
      { id: 'seal-audit', name: '解封审计', rel: 'shared/seal-audit.jsonl', kind: 'file',
        desc: '每次解封及历史字段迁移的日期、时间、原因和执行者',
        keep: '永久', expire: '不自动清理', deletable: '不建议',
        impact: '无法证明历史有没有被悄悄改过' },
      { id: 'observe-log', name: '判定开关流水', rel: 'shared/observe-log.jsonl', kind: 'file',
        desc: '判定模式每次启用或停用的时间及操作来源',
        keep: '永久', expire: '不自动清理', deletable: '可删除',
        impact: 'Day 无法区分“没判出来”和“判定关着”' },
      { id: 'sealed', name: '锁定清单', rel: 'shared/sealed.json', kind: 'file',
        desc: '已锁定日期清单；锁定后禁止所有写入操作',
        keep: '永久', expire: '不自动清理', deletable: '不可删除',
        impact: '历史锁定状态丢失，可能被重新写入' },
      { id: 'install-roots', name: '安装目录记录', rel: 'shared/install-roots.json', kind: 'file',
        desc: '曾运行过的安装目录，用于识别改目录安装后残留的旧版本（2026-12-14）',
        keep: '永久', expire: '不自动清理', deletable: '可删除',
        impact: '旧安装目录不再提示；下次启动重新记录当前目录' },
      { id: 'update-state', name: '更新检查状态', rel: 'shared/update-state.json', kind: 'file',
        desc: '上次成功检查与尝试时间、当日尝试次数、已提示过的版本号与上次查到的版本信息；不含使用数据',
        keep: '永久', expire: '不自动清理', deletable: '可删除',
        impact: '更新检查状态清零，下次启动重新检查；已提示版本可能再提示一次' },
    ],
  },
];

/** 计算该行当前大小。key 类型仅统计对应键；excludeKeys 从文件大小中扣除。 */
function sizeOfRow(r) {
  if (r.kind === 'key') {
    const b = jsonKeyBytes(r.keys);
    return { bytes: b, files: 1, last: 0 };
  }
  const info = scan(r.rel, r.kind, r.match);
  if (r.excludeKeys) info.bytes = Math.max(0, info.bytes - jsonKeyBytes(r.excludeKeys));
  return info;
}

/** 根据最近 30 天日期文件的写入量计算平均日增长，仅统计按天命名的文件。 */
function recentDailyBytes(rows) {
  const cutoff = Date.now() - 30 * 86400000;
  let bytes = 0;
  for (const r of rows) {
    if (r.kind !== 'dir' && r.kind !== 'files') continue;
    const p = abs(r.rel);
    let names = [];
    try { names = fs.readdirSync(p); } catch { continue; }
    for (const f of names) {
      if (r.match && !r.match.test(f)) continue;
      const m = f.match(/^(\d{4}-\d{2}-\d{2})/);
      if (!m) continue;
      const ts = Date.parse(m[1] + 'T00:00:00');
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      try { bytes += fs.statSync(path.join(p, f)).size; } catch { /* 跳过 */ }
    }
  }
  return Math.round(bytes / 30);
}

/**
 * 现扫磁盘，返回页面所需全部数据。
 * @param o.todayCalls 当天调用次数；o.todayKinds 各档次数（台账自检判断「应写未写」使用）
 */
export function storageStatus(o = {}) {
  const s = readSettings();
  // 明细证据保留期：与 server.mjs 启动清理使用同一函数，不在此处另行计算。
  const keepDaysNow = retentionDays(s.retentionDays);
  const retention = keepDaysNow + ' 天';   // 保留期仅显示天数
  const evidenceKeepDays = keepDaysNow;
  // ── 台账自检 ──────────────────
  // 两张表涉及同一批文件，分别维护会产生差异。
  // 本页为主，按 rel 接入台账的「今天是否写入」状态；
  // 台账已登记而本页未登记的文件，单独列为「未登记」。
  let ledgers = [];
  try {
    ledgers = ledgerStatus({
      decisions: evidenceKeepDays, samples: evidenceKeepDays,
      'mask-render': evidenceKeepDays,
      'ai-calls': evidenceKeepDays, errors: evidenceKeepDays,
      appeals: evidenceKeepDays, 'ai-labels': evidenceKeepDays,
      'evidence-blocks': evidenceKeepDays, merges: evidenceKeepDays,
    }, { calls: Number(o.todayCalls) || 0, kinds: o.todayKinds || {} });
  } catch { ledgers = []; }
  const byRel = new Map(ledgers.map(L => [L.rel, L]));
  const b = readBrowserSettings().settings || {};
  const verdictTtl = Number(b.verdictTtlDays) || 1;
  const siteTtl = Number(b.siteTtlDays) || 90;

  const groups = STORAGE_GROUPS.map(g => {
    const rows = g.rows.map(r => {
      const info = sizeOfRow(r);
      return {
        id: r.id, name: r.name, rel: r.rel, desc: r.desc,
        keep: String(r.keep).replace('__KEEP__', retention)
          .replace('__VERDICT_TTL__', verdictTtl)
          .replace('__SITE_TTL__', siteTtl),
        expire: String(r.expire),
        deletable: r.deletable, impact: r.impact,
        bytes: info.bytes, files: info.files, last: info.last,
        // 台账自检的两个关键字段：dense 表示每天应有写入；missing 表示当天有调用但未写入（标红）
        ledger: (() => {
          const L = byRel.get(r.rel);
          if (!L) return null;
          return { dense: !!L.dense, missing: !!L.missing, never: !!L.never,
                   writtenToday: !!L.writtenToday, dueCalls: L.dueCalls || 0,
                   writer: L.writer || '', what: L.what || '' };
        })(),
      };
    });
    return {
      id: g.id, name: g.name, tag: g.tag,
      bytes: rows.reduce((a, r) => a + r.bytes, 0),
      rows,
    };
  });

  const allRows = groups.flatMap(g => g.rows);
  // 台账已登记但存储页未登记的文件，表示 STORAGE_GROUPS 存在遗漏（不计入总占用）。
  const rels = new Set(allRows.map(r => r.rel));
  const unregistered = ledgers.filter(L => !rels.has(L.rel))
    .map(L => ({ id: L.id, name: L.name, rel: L.rel, keepDays: L.keepDays }));
  return {
    groups,
    unregistered,
    totals: {
      bytes: allRows.reduce((a, r) => a + r.bytes, 0),
      count: allRows.length,
      growth: recentDailyBytes(STORAGE_GROUPS.flatMap(g => g.rows)),
      big: allRows.filter(r => r.bytes >= 10 * 1024 * 1024).length,
      retentionDays: retention,
    },
  };
}
