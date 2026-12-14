# ============================================================================
#  广告标志判据的离线用例（2026-12-06）
#
#  跑法（仓库根）：
#    powershell -ExecutionPolicy Bypass -File dev\test-ad-markers.ps1
#
#  验的是 shared/probe-common.ps1 的 Get-AdMarkers（纯函数）：
#    · 开屏 / 横幅广告要命中；
#    · 正常页面、"跳过教程"、正文里的"广告费"不能命中。
#
#  ⚠ 样本取自 dev/probe-mp-ad.ps1 对微信小程序的实际采样（2026-12-06 11:03）。
#  ⚠ 只读：不碰窗口、不联网、不改任何文件。
# ============================================================================

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\shared\probe-common.ps1')

$script:fail = 0
function Check($name, $names, $classes, $want, $pickHas = '') {
  $r = Get-AdMarkers $names $classes
  $ok = ([bool]$r.Hit -eq [bool]$want)
  # 命中时摘要应包含指定广告词；未命中时摘要必须为空。
  if ($pickHas -and $r.Pick -notlike ('*' + $pickHas + '*')) { $ok = $false }
  if (-not $want -and $r.Pick) { $ok = $false }
  if (-not $ok) { $script:fail++ }
  $tag = if ($ok) { 'PASS' } else { 'FAIL' }
  [Console]::WriteLine($tag + '  ' + $name + '  hit=' + $r.Hit + '  note=' + $r.Note + '  pick=' + $r.Pick)
}

# 实采：页面正文 + 横幅广告（营养工厂 banner）同时存在
Check '横幅广告（11:03 实采）' `
  @('柚子记账', '默认账本', '月支出', '529.94', '营养工厂UndoAge',
    '发量减少要重视！花 2 分钟看看，少走弯路', '查看商品', '广告', '跳过', '4', '秒',
    '2026', '12月') `
  @('banner-image', 'banner-close') $true '营养工厂'

# 10:08 那种开屏广告：正文里只有广告文案
Check '开屏广告（大麦文案）' `
  @('金秋观演季', '买票上大麦', '老舍经典话剧《骆驼祥子》', '广告', '跳过', '5', '秒') `
  @() $true '大麦'

# 探针第 1 拍：广告加载前的正常账本页面
Check '正常页面（11:03 第 1 拍）' `
  @('AppIndex', '柚子记账', 'Page-Frame', '默认账本', '设置预算', '共同记账',
    '月支出', '529.94', '编辑', '删除', '2026', '12月') `
  @() $false

# 普通页面里的"跳过教程"不是广告
Check '跳过教程（无广告标志）' @('跳过教程', '下一步', '完成') @() $false

# 正文里出现"广告费"不该命中
Check '正文含广告费' @('记录广告费', '编辑', '删除', '月支出') @() $false

# 横幅只有 banner + 广告标记（没有跳过按钮）
Check 'banner + 广告（无跳过）' @('限时特惠', '广告', '立即购买') @('banner-image') $true

# 没有跳过按钮，但广告 + CTA + 倒计时齐全
Check '广告 + CTA + 倒计时（无跳过）' @('广告', '立即下载', '3', '秒') @() $true

if ($script:fail -gt 0) {
  [Console]::WriteLine('FAILED: ' + $script:fail)
  exit 1
}
[Console]::WriteLine('ALL PASS')
