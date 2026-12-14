// 遮罩界面与主进程之间的桥接。
// 仅暴露状态、坐标、隐藏、放行等接口，不直接暴露 ipcRenderer。
//
// 挂载名称不能为 focus：window.focus() 为浏览器内置函数，contextBridge 拒绝覆盖
// 已存在属性并抛出错误，导致界面按钮无响应。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('focusPass', {
  /** 主进程推送的当前状态（拦截对象与各出口使用情况） */
  onState: (fn) => ipcRenderer.on('mask:state', (_e, s) => fn(s)),
  /** 遮罩位置与显示指令，显示仅响应该消息 */
  onRect: (fn) => ipcRenderer.on('mask:rect', (_e, r) => fn(r)),
  /** 遮罩撤销，页面收起遮罩内容 */
  onHide: (fn) => ipcRenderer.on('mask:hide', () => fn()),
  /**
   * 向主进程诊断日志写入一行。
   * 页面以 file:// 打开且无法查看控制台，页面侧异常（如遮罩已显示但内容未绘制）
   * 只能由此记录。
   */
  sendLog: (msg) => ipcRenderer.send('mask:log', String(msg)),
  /** 使用指定出口 */
  use: (kind, target) => ipcRenderer.invoke('pass:use', { kind, target }),
  /** 关闭目标窗口：发送 WM_CLOSE，未关闭时强制结束进程，关闭后撤除遮罩 */
  closeTarget: () => ipcRenderer.invoke('mask:close-target'),
  /** 打开主界面的「用量与限额」，用于申诉额度耗尽时跳转 */
  openLimits: () => ipcRenderer.invoke('mask:open-limits'),

  // ── 申诉 ────────────────────────────────────────
  //  以下请求均由主进程转发：遮罩页以 file:// 打开，直接请求 127.0.0.1 属于跨域，
  //  会被浏览器拦截（服务端不发送 CORS 头）
  /** 申诉额度预检，耗尽时不打开申诉表单 */
  appealCap:    () => ipcRenderer.invoke('appeal:cap'),
  /** 申诉面板打开期间使遮罩窗口可聚焦，关闭后恢复 */
  appealOpen:   () => ipcRenderer.invoke('appeal:open'),
  appealClose:  () => ipcRenderer.invoke('appeal:close'),
  /** 提交申诉，调用服务端 /api/window-correct */
  appealSubmit: (body) => ipcRenderer.invoke('appeal:submit', body),
  /** 开始截图倒计时，进度与结果通过 onCapture 推送 */
  captureStart: () => ipcRenderer.invoke('capture:start'),
  /** 提前截图或取消截图 */
  captureSnap:   () => ipcRenderer.invoke('capture:snap'),
  captureCancel: () => ipcRenderer.invoke('capture:cancel'),
  /** 截图阶段：countdown、tick、done 或 cancel */
  onCapture: (fn) => ipcRenderer.on('mask:capture', (_e, c) => fn(c)),
});
