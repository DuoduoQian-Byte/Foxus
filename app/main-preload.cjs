// 主界面窗口的 preload。
// 仅暴露两项：限额变更时通知外壳对账；主窗口收起时通知页面退出开发者模式。
// 页面在浏览器中打开时该对象不存在，调用方须处理空值。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('focusShell', {
  limitsChanged: () => ipcRenderer.send('limits:changed'),
  /** 主窗口隐藏时推送，页面据此退出开发者模式 */
  onHidden: (fn) => ipcRenderer.on('main:hidden', () => fn()),
  /** 任务栏角标：有需要用户处理的配置时在图标上叠红点 */
  setAttention: (on) => ipcRenderer.send('attention:set', !!on),
  /** 任务栏闪烁：kind = service-stop / ext-lost / timeline-off */
  flashAttention: (kind) => ipcRenderer.send('attention:flash', String(kind || '')),
  /** 用户点击任务栏图标回到主窗口：外壳推送待处理事项，页面据此跳转 */
  onAttentionOpen: (fn) => ipcRenderer.on('attention:open', (_e, kind) => fn(String(kind || ''))),
  /** 本地服务意外退出 / 重新启动成功 */
  onServiceStopped: (fn) => ipcRenderer.on('service:stopped', () => fn()),
  onServiceStarted: (fn) => ipcRenderer.on('service:started', () => fn()),
  /** 请求外壳重新拉起本地服务（服务停止横幅的「重新启动」按钮） */
  restartService: () => ipcRenderer.send('service:restart'),
  /** 更新检查：读取状态、手动检查、接收发现新版本的通知 */
  updateState: () => ipcRenderer.invoke('update:state'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  onUpdateAvailable: (fn) => ipcRenderer.on('update:available', (_e, r) => fn(r)),
  /** 标记某版本已提示过；下载与更新日志只允许打开检查结果里的固定地址 */
  updatePrompted: (version) => ipcRenderer.invoke('update:prompted', String(version || '')),
  openUpdateDownload: () => ipcRenderer.invoke('update:open', 'download'),
  openUpdateNotes: () => ipcRenderer.invoke('update:open', 'notes'),
});
