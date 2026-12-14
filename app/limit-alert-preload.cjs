// 限额提醒窗口的 preload。
// 仅暴露关闭窗口、跳转限额配置与按内容高度调整窗口大小。
// 不直接暴露 ipcRenderer（与 preload.cjs 一致）。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('focusAlert', {
  close: () => ipcRenderer.send('limit-alert:close'),
  minimize: () => ipcRenderer.send('limit-alert:minimize'),
  openLimits: () => ipcRenderer.send('limit-alert:open-limits'),
  resize: (h) => ipcRenderer.send('limit-alert:resize', Number(h) || 0),
});
