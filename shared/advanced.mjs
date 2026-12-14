// ============================================================================
//  隐藏层参数：仅从磁盘文件读取，界面不提供入口。
//
//  部分数值需要随时调整（判定节奏、批大小、抓字上限），但向用户展示会造成困惑。
//  因此集中于维护者配置文件：
//
//      shared/advanced.json      ← 手动修改；文件不存在时全部使用默认值
//
//  三条约束：
//    1. 逐项范围校验：超出范围或非数字时该项回退默认值，并记录至 advProblems()
//       （页面与日志均可见）。无效值不会进入判定。
//    2. 文件损坏时不影响运行：JSON 解析失败时整份按默认值运行并记录一条问题。
//    3. 默认值仅有一份：位于下方 SPEC 中，advanced.json 仅为覆盖层。
//
//  修改文件后 1 秒内生效（读取结果缓存 1 秒），无需重启。
//  本模块不写入该文件；软件更新不会覆盖它。
// ============================================================================

import fs from 'node:fs';
import { dataPath } from './paths.mjs';

const FILE = dataPath('shared/advanced.json');
const MEMO_MS = 1000;

/**
 * advanced.json 允许写入的键。
 * 新增一项依次为：在此加一行，再在 observers/ 或 shared/ 中用 adv('键名') 读取。
 * why 显示在变量总表上，需说明数值变化的影响。
 */
export const ADV_SPEC = {
  v2Batch: {
    name: 'V2 批量块数', def: 3, min: 1, max: 6, unit: '块',
    why: '控制单批次提交的活动块数量。批量越大，调用次数越少，单次失败影响的块数越多。',
  },
  v2IdleMs: {
    name: 'V2 活动结束等待时长', def: 10 * 60 * 1000, min: 60 * 1000, max: 60 * 60 * 1000, unit: '毫秒',
    why: '活动停止达到此时长后，触发活动块收尾判定。',
  },
  v2MinGapMs: {
    name: 'V2 判定最小间隔', def: 5 * 60 * 1000, min: 60 * 1000, max: 60 * 60 * 1000, unit: '毫秒',
    why: '限制相邻两轮 V2 判定的最短间隔。缩短间隔可提高实时性，但会增加调用频率。',
  },
  grabMax: {
    name: '模型输入文本长度上限', def: 1200, min: 200, max: 4000, unit: '字',
    why: '限制抓屏及控件树提取文本的最大长度。',
  },
  // ── 规则名宽度与同站采样 ──────────
  keepS: {
    name: '独立切块最短使用时长', def: 120, min: 10, max: 1800, unit: '秒',
    why: '同一窗口连续使用时长低于此值时，不单独生成活动块。仅影响当日及无快照日期，不改变已冻结的块边界。',
  },
  glanceS: {
    name: '短暂浏览识别阈值', def: 10, min: 1, max: 300, unit: '秒',
    why: '时间线中，低于此时长的短暂窗口访问不计为有效使用。',
  },
  flowStatDays: {
    name: '流水统计窗口天数', def: 7, min: 1, max: 30, unit: '天',
    why: '决定判定次数、拦截次数及三项免判准入条件的统计范围，仅影响统计口径，不影响实际判定。',
  },
  ruleNameMinW: {
    name: '规则名称显示宽度下限', def: 4, min: 1, max: 32, unit: '显示宽度',
    why: '限制活动规则名称的最小显示宽度。汉字按两个字符宽度计算，过低可能导致名称显示不完整。',
  },
  ruleNameMaxW: {
    name: '规则名称显示宽度上限', def: 32, min: 4, max: 64, unit: '显示宽度',
    why: '超出宽度的规则名称将被截断。',
  },
  siteSampleTrigger: {
    name: '工具站复核触发次数', def: 11, min: 3, max: 100, unit: '次/24 小时',
    why: '同域名 24 小时内真实 AI 判定调用达阈值且拦截占比 ≤10%，立即降频并请求服务端复核是否为工具站；任一次拦截则本域统计清零。',
  },
  siteSampleEvery: {
    name: '站点降频采样间隔', def: 5, min: 2, max: 20, unit: '次里 1 次',
    why: '进入降频状态后，同一域名每达到指定请求次数才触发一次 AI 判定。',
  },
  // ── 四道拦截门槛 ────────────────
  //  这四项直接决定是否拦截。用户层仅提供「宽松 / 标准 / 严格」三档，
  //  原始值位于此处；提高数值放宽拦截，降低数值收紧拦截并增加误拦风险。
  windowScoreFloor: {
    name: '桌面分心分下限', def: 0.6, min: 0, max: 1, unit: '',
    why: '桌面窗口分心分低于此值时不予拦截。降低阈值将扩大拦截范围，并增加误拦截风险。',
  },
  windowConfFloor: {
    name: '桌面判定置信度下限', def: 0.6, min: 0, max: 1, unit: '',
    why: 'AI 对桌面窗口的判定置信度低于此值时不予拦截。无法可靠判定时默认放行。',
  },
  distractionFloor: {
    name: '网页分心分下限', def: 0.6, min: 0, max: 1, unit: '',
    why: '网页分心分低于此值时不予拦截。',
  },
  confidenceFloor: {
    name: '网页判定置信度下限', def: 0.6, min: 0, max: 1, unit: '',
    why: '网页判定置信度低于此值时不予拦截。',
  },
  // ── 窗口节奏与标签容差 ────────
  windowAskMs: {
    name: '新窗口判定触发时长', def: 1000, min: 0, max: 10000, unit: '毫秒',
    why: '新窗口在前台持续达到此时长后触发判定，用于过滤短暂窗口切换。提高阈值可减少误拦截。',
  },
  windowRecheckMs: {
    name: '待决判定重查间隔', def: 2000, min: 200, max: 30000, unit: '毫秒',
    why: '已提交判定但尚未返回结果时，按此间隔重新查询。仅产生本地请求，不产生额外费用。',
  },
  windowMinGapMs: {
    name: '窗口判定最小间隔', def: 3000, min: 500, max: 60000, unit: '毫秒',
    why: '限制同一窗口相邻两次 AI 判定的最短间隔。',
  },
  labelEndTolMs: {
    name: '标签终点匹配容差', def: 60 * 1000, min: 5 * 1000, max: 10 * 60 * 1000, unit: '毫秒',
    why: '起点相同且终点差值不超过此值时，视为同一块。用于标签复用、页面显示及未判统计。',
  },
  // ── 原限额页可修改的最后两项 ──────────
  //  这两项原为 /limits 页面唯一的可修改项，页面取消编辑后仅能在
  //  shared/advanced.json 中修改；迁移时已写入用户的当前值。
  coolMinutes: {
    name: '拦截结论冷却时长', def: 5, min: 1, max: 60, unit: '分钟',
    why: '拦截后保留当前结论的时长。期间暂停重新抽样，期满后清除结论并恢复监测。不代表放行。',
  },
  retentionDays: {
    name: '明细数据保留期限', def: 15, min: 7, max: 730, unit: '天',
    why: '控制原始采集、标签、块边界、块证据、合并记录、访问段及流水等明细数据的保留期限。显示快照永久保留，不受此项影响。缩短期限将触发数据删除，且不可恢复。',
    // 旧键迁移：文件仅包含 retentionMonths 时按每月 30 天换算。
    legacyKey: 'retentionMonths', legacyScale: 30,
  },
};

// 仅识别不写入：旧文件中的 retentionMonths 不视为未知键。
const LEGACY_KEYS = new Set(['retentionMonths']);

const SPEC = ADV_SPEC;

let cache = { at: 0, raw: {}, problems: [] };

/** 读取文件（缓存 1 秒）。文件不存在时视为空覆盖表，不算错误。 */
function load() {
  const now = Date.now();
  if (now - cache.at < MEMO_MS) return cache;
  const problems = [];
  let raw = {};
  try {
    if (fs.existsSync(FILE)) {
      const txt = fs.readFileSync(FILE, 'utf8');
      const j = JSON.parse(txt);
      if (j && typeof j === 'object' && !Array.isArray(j)) raw = j;
      else problems.push('advanced.json 的顶层必须是一个对象');
    }
  } catch (e) {
    problems.push('advanced.json 解析失败（按默认值运行）：' + ((e && e.message) || e));
    raw = {};
  }
  // 未知键不会生效，必须记录，避免修改后无效果且无提示
  for (const k of Object.keys(raw)) {
    if (!SPEC[k] && !LEGACY_KEYS.has(k)) problems.push('advanced.json 里有未知键：' + k + '（不会生效）');
  }
  cache = { at: now, raw, problems };
  return cache;
}

/**
 * 读取一个隐藏层参数。文件缺失或值不合法时使用 SPEC 中的默认值。
 * @param {string} key ADV_SPEC 中的键
 * @returns {number}
 */
export function adv(key) {
  const spec = SPEC[key];
  if (!spec) throw new Error('advanced.mjs：没有登记过的键 ' + key);
  const c = load();
  if (!Object.prototype.hasOwnProperty.call(c.raw, key)) {
    // 旧键兜底：文件仅包含 retentionMonths 时按换算后的天数处理。
    const lk = spec.legacyKey;
    if (lk && Object.prototype.hasOwnProperty.call(c.raw, lk)) {
      const v = Math.round(Number(c.raw[lk]) * (Number(spec.legacyScale) || 1));
      if (Number.isFinite(v) && v >= spec.min && v <= spec.max) return v;
    }
    return spec.def;
  }
  const v = Number(c.raw[key]);
  if (!Number.isFinite(v) || v < spec.min || v > spec.max) {
    // 同一问题仅记录一次：缓存每轮重建，按文案去重
    const msg = 'advanced.json 里 ' + key + ' 的值不合法（' + c.raw[key] + '），已按默认 '
      + spec.def + ' 运行（允许 ' + spec.min + '~' + spec.max + '）';
    if (!c.problems.includes(msg)) c.problems.push(msg);
    return spec.def;
  }
  return v;
}

/**
 * 返回文件的版本标识（修改时间），供按 settings.json 的 mtime 建立缓存的调用方使用。
 * 缺少该值会导致仅修改 advanced.json 时缓存不失效。
 */
export function advStamp() {
  try { return fs.statSync(FILE).mtimeMs; } catch { return 0; }
}

/** 返回文件中的问题项（页面与日志使用），无问题时为空数组。 */
export function advProblems() {
  return load().problems.slice();
}

/** 返回变量总表所需的快照：每项的当前值、默认值与是否被覆盖。 */
export function advSnapshot() {
  const c = load();
  return Object.keys(SPEC).map(k => {
    const spec = SPEC[k];
    const has = Object.prototype.hasOwnProperty.call(c.raw, k);
    const val = adv(k);
    return {
      id: k, name: spec.name || k, unit: spec.unit, why: spec.why,
      now: val, def: spec.def, min: spec.min, max: spec.max,
      changed: has && Number(val) !== Number(spec.def),
      rawBad: has && Number(c.raw[k]) !== val,
    };
  });
}
