; Foxus 自定义卸载步骤。
;
; 启动项与应用登记由应用在运行时写入用户目录，NSIS 不知道它们的存在。
; 不清理会留下：开机时找不到 Foxus.exe 的失效启动项，以及「应用 › 启动」里的旧条目。
;
; 覆盖升级同样会走卸载段，此时 isUpdated 为真：保留启动项与登记，
; 由新版本启动时按当前安装目录重写。

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Delete "$APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\Foxus.lnk"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder" "Foxus.lnk"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Foxus"
    ; 旧版本写入的注册表启动项（当前版本已改用启动文件夹）。
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Focus Core"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Electron"
  ${endif}
!macroend

; 卸载欢迎页附加提示：本机数据不在安装目录，卸载不会删除。
; electron-builder 未暴露卸载完成页，提示放在欢迎页；覆盖升级不显示该页面。
; 不提供「同时删除数据」复选框：删除不可逆，首发由用户按路径手动删除。
!include nsDialogs.nsh

!macro customUnWelcomePage
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.FoxusDataNote
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

!ifdef BUILD_UNINSTALLER
Function un.FoxusDataNote
  ; 红色粗体警示：位置对齐右侧内容区，避开左侧位图。
  CreateFont $R0 "Microsoft YaHei UI" "11" "700"
  ${NSD_CreateLabel} 33% 62% 64% 74u "⚠ 本机数据不在安装目录，卸载不会删除。$\r$\n保留位置：$LOCALAPPDATA\Foxus$\r$\n如需彻底清除，请在卸载后手动删除该目录。"
  Pop $0
  SetCtlColors $0 0xB00020 transparent
  SendMessage $0 ${WM_SETFONT} $R0 0
FunctionEnd
!endif
