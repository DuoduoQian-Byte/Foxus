// ============================================================================
//  转译层（mapping-layer）
//
//  唯一职责：将判定行与网页访问段转换为 mappingOut（16 个字段，不附带旧字段）。
//
//  字段恰好 16 个，顺序固定（MAPPING_FIELDS）。assertMapping() 校验：
//    字段齐全、类型正确、无未登记字段。
//  moSrc 表示数据来源：decisions（判定流水行）或 web-visits（网页访问段行）。
//  依据处理规则（唯一入口）：
//    · 行中包含落盘的 basis / basisWhy 时原样使用；
//    · 缺失时为空（冻结译码器已删除，数据层不存在缺少 basis 的行）。
//    不按日期或侧别区分。
//  不读取已停用的 ts / src / evSrc；依据仅使用落盘的 basis 与 basisWhy。
//  本层不输出 evLabel / evWhy / pending / hasBasis / detached /
//    verdictOnly / decidedAt / catSeenBy；这些字段由页面读取原始行或快照提供。
// ============================================================================

export const MAPPING_VERSION = 'map16-v1';

export const MAPPING_FIELDS = [
  'writtenAt', 'fgAt', 'moSrc', 'basis', 'basisWhy', 'action',
  'dSeen', 'cSeen', 'catSeen', 'siteKind', 'host',
  'app', 'title', 'evSide', 'cls', 'url',
];

export const MO_SRC = Object.freeze({ DECISIONS: 'decisions', WEB_VISITS: 'web-visits' });

const S = v => (v == null ? '' : String(v));
const clean = (v, n) => S(v).replace(/\s+/g, ' ').trim().slice(0, n);
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const first = (...vals) => {
  for (const v of vals) { const s = clean(v, 999); if (s) return s; }
  return '';
};
const ACTIONS = new Set(['mask', 'mask-release', 'mask-off', 'pass']);
const actionOf = v => (ACTIONS.has(String(v || '')) ? String(v) : 'pass');
const sideOf = v => (String(v || '') === 'page' ? 'page' : 'win');

/** 依据仅使用落盘值（冻结译码器已删除，所有行均包含 basis 与 basisWhy）。 */
function basisPair(row) {
  return { basis: S(row.basis), basisWhy: S(row.basisWhy) };
}

/**
 * 判定行 → mappingOut。
 * @param {object} row decisions/*.jsonl 中的一行
 * @param {{catSeen?:string, siteKind?:string}} [ctx] 行内缺少类别时使用的兜底值
 */
export function mappingOf(row = {}, ctx = {}) {
  const rb = basisPair(row);
  const bt = row.basisTrace && typeof row.basisTrace === 'object' ? row.basisTrace : null;
  return {
    writtenAt: Number(row.writtenAt) || 0,
    fgAt: Number(row.fgAt) || 0,
    moSrc: MO_SRC.DECISIONS,
    basis: rb.basis,
    basisWhy: rb.basisWhy,
    action: actionOf(row.action),
    dSeen: num(row.dSeen),
    cSeen: num(row.cSeen),
    catSeen: clean(first(row.catSeen, ctx.catSeen), 16),
    siteKind: clean(first(row.siteKind, ctx.siteKind), 16),
    host: clean(row.host, 80),
    app: clean(row.app, 40),
    title: clean(row.title, 60),
    evSide: sideOf(row.evSide || (bt && bt.btSide)),
    cls: clean(row.cls, 40),
    url: clean(row.url, 300),
  };
}

/**
 * 网页访问段 → mappingOut。
 * @param {object} row data/*-web-visits.jsonl 中的一行
 * @param {{siteKind?:string}} [ctx]
 */
export function visitMapping(row = {}, ctx = {}) {
  const rb = basisPair(row);
  return {
    writtenAt: Number(row.writtenAt) || 0,
    fgAt: Number(row.startAt) || 0,
    moSrc: MO_SRC.WEB_VISITS,
    basis: rb.basis,
    basisWhy: rb.basisWhy,
    action: actionOf(row.pageAction),
    dSeen: num(row.pageD),
    cSeen: num(row.pageC),
    catSeen: '',
    siteKind: clean(first(row.siteKind, ctx.siteKind), 16),
    host: clean(row.host, 80),
    app: clean(row.app, 40) || 'msedge',
    title: clean(row.title, 60),
    evSide: 'page',
    cls: '',
    url: clean(row.url, 300),
  };
}

/**
 * 校验 mappingOut：16 字段齐全、类型正确、无未登记字段。
 * 不符合时抛出异常，供测试与快照写入端使用。
 */
export function assertMapping(obj) {
  const problems = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('mappingOut 不是一个对象');
  }
  for (const k of MAPPING_FIELDS) {
    if (!(k in obj)) problems.push('缺少字段 ' + k);
  }
  for (const k of Object.keys(obj)) {
    if (!MAPPING_FIELDS.includes(k)) problems.push('未登记字段 ' + k);
  }
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const isStr = v => typeof v === 'string';
  if (!isNum(obj.writtenAt)) problems.push('writtenAt 必须是数字');
  if (!isNum(obj.fgAt)) problems.push('fgAt 必须是数字');
  for (const k of ['basis', 'basisWhy', 'action', 'catSeen', 'siteKind', 'host', 'app', 'title', 'cls', 'url']) {
    if (!isStr(obj[k])) problems.push(k + ' 必须是字符串');
  }
  for (const k of ['dSeen', 'cSeen']) {
    if (!(obj[k] === null || isNum(obj[k]))) problems.push(k + ' 必须是数字或 null');
  }
  if (obj.evSide !== 'win' && obj.evSide !== 'page') problems.push('evSide 必须是 win/page');
  if (obj.moSrc !== 'decisions' && obj.moSrc !== 'web-visits') problems.push('moSrc 必须是 decisions / web-visits');
  if (!ACTIONS.has(obj.action)) problems.push('action 必须是 mask / mask-release / mask-off / pass');
  if (problems.length) {
    throw new Error('mappingOut 不合格：' + problems.join('；'));
  }
  return true;
}
