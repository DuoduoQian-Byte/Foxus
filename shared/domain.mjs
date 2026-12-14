// ============================================================================
//  域名归一：Node 侧入口。
//
//  唯一实现位于 observers/browser/domain.js（扩展需通过 manifest 加载，
//  因此只能位于扩展目录）。此处仅挂载至 globalThis 并导出，不复制任何逻辑。
//  不得在此另行实现，两份实现会产生差异。
// ============================================================================

import '../observers/browser/domain.js';

const api = globalThis.FocusDomain;
if (!api) throw new Error('shared/domain.mjs：domain.js 没把 API 挂到 globalThis.FocusDomain');

export const normHost = api.normHost;
export const bestHostKey = api.bestHostKey;
