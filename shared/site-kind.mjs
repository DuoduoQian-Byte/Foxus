// ============================================================================
//  站点类别查询：Node 侧入口。
//
//  唯一实现位于 observers/browser/site-kind.js（扩展需通过 manifest 加载，
//  因此只能位于扩展目录）。此处仅挂载至 globalThis 并导出，不复制任何逻辑。
//  必须先加载 domain.mjs：site-kind.js 启动时需要 FocusDomain。
// ============================================================================

import './domain.mjs';
import '../observers/browser/site-kind.js';

const api = globalThis.FocusSiteKind;
if (!api) throw new Error('shared/site-kind.mjs：site-kind.js 没把 API 挂到 globalThis.FocusSiteKind');

export const KINDS = api.KINDS;
export const KEYS = api.KEYS;
export const labelOf = api.labelOf;
export const normEntry = api.normEntry;
export const kindOf = api.kindOf;
export const pathHit = api.pathHit;
