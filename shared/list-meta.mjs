// ============================================================================
//  名单时间元数据：Node 侧入口。
//
//  唯一实现位于 observers/browser/list-meta.js（扩展需通过 manifest 加载，
//  因此只能位于扩展目录）。此处仅挂载至 globalThis 并导出，不复制任何逻辑。
//  必须先加载 domain.mjs：list-meta.js 启动时需要 FocusDomain。
// ============================================================================

import './domain.mjs';
import '../observers/browser/list-meta.js';

const api = globalThis.FocusListMeta;
if (!api) throw new Error('shared/list-meta.mjs：list-meta.js 没把 API 挂到 globalThis.FocusListMeta');

export const WHITE_DELAY_MS = api.WHITE_DELAY_MS;
export const BLACK_DELAY_MS = api.BLACK_DELAY_MS;
export const same = api.same;
export const covers = api.covers;
export const matchRaw = api.matchRaw;
export const metaOf = api.metaOf;
export const whiteActive = api.whiteActive;
export const blackRemoveLeft = api.blackRemoveLeft;
export const covering = api.covering;
export const covered = api.covered;
export const plan = api.plan;
export const sweep = api.sweep;
