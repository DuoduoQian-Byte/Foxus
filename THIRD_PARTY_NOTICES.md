# 第三方许可证声明

Foxus 安装包与源码分发包含下列第三方组件。各组件的版权与许可文本归其各自权利人所有。

## 随安装包分发的组件

| 组件 | 版本 | 许可 | 说明 |
| --- | --- | --- | --- |
| Electron | 33.4.11 | MIT | 桌面外壳运行时；内含 Chromium、Node.js、V8 及相关库，完整许可文本见 Electron 发行目录中的 `LICENSE` 与 `LICENSES.chromium.html` |
| koffi | 3.3.1 | MIT | 本机 Win32 API 调用绑定 |
| @koromix/koffi-win32-x64 | 3.3.1 | MIT | koffi 的 Windows x64 原生二进制 |

## 仅用于开发与构建的组件（不随安装包分发）

| 组件 | 版本 | 许可 |
| --- | --- | --- |
| electron-builder | 26.18.0（及构建时拉取的依赖） | MIT |

## 许可文本

Electron 版权声明：Copyright (c) Electron contributors；Copyright (c) 2013-2020 GitHub Inc.

其许可全文与 Foxus 自身使用的 MIT 许可一致，见仓库根目录 `LICENSE`。Chromium 及其依赖的完整许可文本位于 Electron 发行包内 `LICENSES.chromium.html`。

koffi 与 @koromix/koffi-win32-x64 的许可全文见其各自 npm 包中的 `LICENSE.txt`。
