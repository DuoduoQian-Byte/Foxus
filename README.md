<h1><img src="site/assets/logo.svg" alt="Foxus" width="32" height="32"> Foxus</h1>

**让分心止于当下，时间清晰可见。**

Foxus 是一款适用于 Windows 的本地专注工具。它结合桌面窗口与浏览器页面的实际内容，根据用户设定的专注目标识别分心活动，提供实时拦截，并自动生成每日活动时间线与时间分配统计。

同一个网站或软件，可以承载不同类型的活动。Foxus 不以应用名称作为唯一判断依据，而是结合实际活动内容进行判定。

- **平台：** Windows 10 / Windows 11，x64
- **支持浏览器：** Chrome、Edge
- **许可证：** MIT License
- **费用：** 免费开源，模型 API 调用费用由用户自行承担
- **数据存储：** 本机

<p align="center">
  <a href="assets/screenshots/timeline-day.png"><img src="assets/screenshots/timeline-day.png" alt="Foxus 时间线日视图" width="49%"></a>
  <a href="assets/screenshots/timeline-week.png"><img src="assets/screenshots/timeline-week.png" alt="Foxus 时间线周视图" width="49%"></a>
</p>

[🌐 官方网站](https://foxus-lab.netlify.app/)

## 核心功能

- **桌面活动判定：** 监测非浏览器窗口，结合进程名、窗口标题与屏幕文字识别活动内容。
- **浏览器活动判定：** 通过浏览器扩展读取页面信息，识别网页中的实际活动内容。
- **实时干预：** 对判定为分心的活动进行遮罩或拦截，并提供临时放行、申诉等处理方式。
- **个性化专注标准：** 根据用户设定的专注目标、黑白名单及「永不截图的程序」名单调整判定范围。
- **每日活动时间线：** 自动整理全天活动记录，进行时间切块、命名与分类，生成活动时间线和时间分配统计。
- **放行配额管理：** 桌面端与浏览器扩展共用放行配额。
- **版本更新检查：** 启动时及每日 12:00 自动检查新版本，仅提示更新状态，不自动下载或安装。

## 下载与安装

前往 [GitHub Releases](https://github.com/DuoduoQian-Byte/Foxus/releases/latest) 下载最新安装包：

`Foxus-Setup-*.exe`

运行安装包，按照安装向导完成安装并启动 Foxus。

**Windows 安全提示**

安装包未进行代码签名，Windows SmartScreen 可能显示「Windows 已保护你的电脑」。请先确认文件来自本仓库的官方 Release，再选择「更多信息」→「仍要运行」。

**卸载与数据**

卸载 Foxus 不会自动删除本机数据。

默认数据目录：

`%LOCALAPPDATA%\Foxus`

如需彻底删除个人数据，请在卸载后手动移除该目录。

## 首次使用

全新安装后，Foxus 默认处于休眠状态，不采集前台窗口信息、不生成活动时间线，也不执行活动判定。启动 Foxus 后，按照「新手引导」依次完成以下五项配置，即可启用完整功能。

1. **模型绑定与定价**：在「设置 › API 密钥」中添加模型，并将模型绑定至对应节点。接口地址须兼容 OpenAI Chat Completions。随后在「用量与限额 › 模型定价规则」中配置对应模型的计费价格。
2. **专注目标**：在「规则配置 › 专注目标」中填写近期专注方向及相关说明。
3. **扩展连接**：目前仅支持 Chrome 与 Edge。需先在浏览器中手动加载扩展一次，再回到 Foxus 确认连接。
   - 打开 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions`；
   - 开启「开发者模式」；
   - 点击「加载已解压的扩展程序」，选择 `%USERPROFILE%\Foxus\extension`；
   - 确认扩展 **Foxus** 已启用，返回 Foxus，等待新手引导第 3 步显示「已连接」。
4. **浏览器接管**：选择需要接管的浏览器（Chrome 或 Edge）。
5. **开启全功能**：选择运行模式，完成引导配置。

完成全部配置后，Foxus 开始采集活动信息并执行判定。引导浮窗关闭后，可通过侧栏底部的指南针图标重新打开。

### 浏览器扩展更新

更新 Foxus 后，需在浏览器扩展管理页面对 Foxus 执行一次「重新加载」，随后刷新已打开的网页。

## 数据与隐私

Foxus 以本机为主要运行和数据存储环境，不运营自有云端服务。

**本机采集与存储**

Foxus 根据功能运行需要，在本机采集和处理以下信息：

- 前台窗口的进程名、窗口标题及停留时长。
- 判定过程中读取的屏幕文字。
- 浏览器页面信息及活动记录。
- 用户设置、判定结果和时间线数据。

上述数据保存在本机数据目录：

`%LOCALAPPDATA%\Foxus`

API Key 以明文形式保存在本机配置文件中，请妥善保护个人设备及相关文件。

**数据保留与清理**

- **明细记录：** 保留 15 天，超过期限后自动清理。
- **永久保留数据：** 用户设置、用量账、日快照等不设自动过期时间。

卸载软件不会自动删除上述数据。如需彻底删除，请手动移除整个数据目录。

**第三方模型接口**

启用 AI 判定后，Foxus 会将必要的活动内容、专注目标及判定上下文发送至用户自行配置的模型接口。

相关请求由本机直接发起，不经过 Foxus 自有服务器。模型服务商的数据处理方式及隐私政策以其自身规定为准。

**版本更新检查**

Foxus 在启动时及每日 12:00 访问以下地址，读取官网公开的版本信息：

`https://foxus-lab.netlify.app/update.json`

更新检查不上传使用记录、用户配置或 API Key，仅提示更新状态，不自动下载或安装。

完整的数据采集、存储、保留及传输说明，请参阅 [PRIVACY.md](PRIVACY.md)。

## 源码与构建

**环境要求**

- Windows x64
- Node.js 20.11 及以上

### 配置国内镜像（可选）

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
```

### 安装依赖

```powershell
cd app
npm install
cd ..
npm install
```

### 运行项目检查

```powershell
npm run check
```

### 构建 Windows 安装包

```powershell
npm run dist
```

构建完成后，安装包位于 `dist/` 目录。

## 项目结构

```text
Foxus/
├── app/                 Electron 外壳、主窗口、遮罩窗口与更新检查
├── observers/
│   ├── browser/         Browser Observer：浏览器页面判定与拦截
│   ├── desktop/         Desktop Observer：桌面窗口判定与屏幕文字读取
│   └── day/             Day Observer：活动采集、分类与时间线
├── shared/              本地服务、设置、模型调用与共用模块
├── site/                官方网站与 update.json
├── tests/               单元测试
├── scripts/             检查与校验脚本
├── build/               安装器构建配置
├── package.json         根目录依赖与项目配置
├── electron-builder.yml 安装包构建配置
└── ...
```

## 许可证与反馈

- **开源许可证：** [MIT License](LICENSE)
- **第三方组件许可：** [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- **问题反馈：** [GitHub Issues](https://github.com/DuoduoQian-Byte/Foxus/issues)
- **联系邮箱：** duoduoqian_byte@163.com
- **官方网站：** [foxus-lab.netlify.app](https://foxus-lab.netlify.app)

欢迎提交问题反馈、功能建议及改进方案。
