// ============================================================================
//  申诉额度耗尽时的用户提示
//
//  三个申诉入口（网页申诉、站点性质申诉、桌面申诉）共用同一额度与提示文案。
//  本模块仅提供原文，不负责渲染：主界面、桌面遮罩与网页遮罩分别使用各自的弹窗样式
//  渲染 dialog，保证三处文案一致。
//
//  修改此处文字属于修改用户可见文案：必须由用户提供原文，不得自行润色。
// ============================================================================

import { readSettings, kindCallsToday } from './settings.mjs';

export const APPEAL_CAP_DIALOG = {
  title: '额度耗尽，申诉失败',
  body: '今日申诉额度已耗尽，本次未提交。请前往“AI调用与限额配置”页面调整限额',
  button: '跳转【AI调用与限额配置】',
};

/**
 * 额度耗尽时的统一返回值。
 * 保留 error 供未更新的旧界面按普通错误显示正文；新界面使用 code 渲染为弹窗。
 */
export function appealCapResult(used, cap) {
  return {
    ok: false,
    code: 'appeal-cap',
    used,
    cap,
    error: APPEAL_CAP_DIALOG.body,
    dialog: { ...APPEAL_CAP_DIALOG },
  };
}

/** 返回当前申诉额度状态，三个申诉入口与预检接口共用。 */
export function appealCapState() {
  const s = readSettings();
  const cap = Number(s.appealCap) >= 0 ? Number(s.appealCap) : 10;
  const used = kindCallsToday('appeal') + kindCallsToday('apx-img');
  return { used, cap, exhausted: used >= cap };
}

/**
 * 预检接口的返回值：点击「申诉」时先查询，额度耗尽时不再打开表单。
 * 不能包含 error 字段：主界面的 getJson 遇到 error 会直接抛出异常。
 */
export function appealCapResponse() {
  const { used, cap, exhausted } = appealCapState();
  if (!exhausted) return { ok: true, exhausted: false, used, cap };
  const { error, ...rest } = appealCapResult(used, cap);
  return { ...rest, exhausted: true };
}
