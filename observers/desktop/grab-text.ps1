# ============================================================================
#  取证：把某个窗口的内容读成文字，写到文件里
#
#  给服务调用（observer/window-judge.mjs）—— 当 AI 只看标题**把握很低**时，
#  才来这儿取一次内容，让它再判一次。
#
#  ⚠ 为什么写文件而不是打到控制台：PowerShell 的输出编码和 Node 读到的对不上，
#    中文必然乱码。写 UTF-8 文件、Node 读文件，这条路上没有编码问题。
#
#  ⚠ 两条腿，**UIA 优先、截图 + OCR 兜底**（2026-10-03 改）。
#
#    UIA（无障碍接口，读屏软件用的那套）读的是**控件树**，不是屏幕像素：
#    快（100~300 毫秒）、免费、而且**不产生截图** —— 抽样这条路最大的代价
#    不是钱，是"一屏内容被读走"的次数。
#
#    ⚠ 但 2026-09-28 有一版结论说"UIA 没用"，依据是微信主窗口（Qt 自绘）
#      和企业微信（Flutter 自绘）读不到 —— **那两个确实读不到**。
#      可抽样真正要盯的那一类（微信内嵌浏览器、记事本、终端）读得到：
#      实测记事本 324 字 / 1110 毫秒、终端 89 字 / 112 毫秒。
#      所以改成"先试一下，读不够 80 个字再走 OCR"。
#
#    ⚠ 那个 80 字门槛的作用是"读到的只是界面零件，不是内容"（微信内嵌浏览器的
#      小游戏页只给 10 个字）。宁可用慢的那条腿，也别拿一堆按钮名去喂模型。
#
#  用法（由服务调用，一般不用手跑）：
#    powershell -File grab-text.ps1 -App weixin -Out C:\...\tmp.txt
#    powershell -File grab-text.ps1 -App wechat appex -Title 微信 -Out ...
#
#  ⚠ 只读：只调 UIA / GetWindowRect / PrintWindow 读窗口，不改任何东西、不联网。
#    抓下来的图**用完就删**（它可能含你的私人内容，别留在盘上）。
# ============================================================================

param(
  [Parameter(Mandatory = $true)][string]$App,      # 进程名片段
  [string]$Title = '',                             # 标题片段（可选，用来在多个窗口里挑）
  [Parameter(Mandatory = $true)][string]$Out,      # 文字写到哪个文件（UTF-8）
  [int]$MaxChars = 1500,                           # 最多留多少字（给 AI 的预算）
  # UIA 读到少于这么多字就当"没读到"，往下走 OCR。
  [int]$MinUiaChars = 80,
  # 给了就**把截图留在那个路径**（给读图模型用），不给就照旧用完即删。
  # [!] 留图这件事是有代价的：图里可能是你的私人内容。所以只有"确实要交给读图模型"
  #     那一条路才传它，而且调用方用完必须删。
  [string]$ImageOut = '',
  # ⚠ 给了就**按句柄直接抓，不枚举、不筛进程名**（2026-10-16 加，实验用）。
  #   起因：微信视频号那块画面在**顶层窗口清单里根本不存在** —— 实测 EnumWindows 列了 619 个
  #   顶层窗口，没有它；而外壳是拿 GetForegroundWindow() 按句柄问的，问得到。
  #   于是外壳在判它、抓屏脚本却永远报「没有这个进程的可见窗口」（那天连失三次）。
  #   ⚠ 这一路上**不做任何身份校验**：句柄会被系统回收，抓之前还得由调用方复核
  #     （类名 / 进程 / 自留指针），所以它现在只用来**试**，不参与判定。
  [long]$Hwnd = 0
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\shared\probe-common.ps1')

# ── 分段计时（2026-10-16 加）──────────────────────────────────────────────
#   ⚠ 为什么非分不可：Node 侧只量得到**整个 PowerShell 进程**的时长，而这里面裹着
#     至少四样东西 —— 进程启停、UIA 读控件树、截图、本机 OCR。实测一次总共 3.3 秒，
#     可这 3.3 秒到底是 PowerShell 冷启动就吃掉一大半，还是 UIA 在爬那棵几百个控件的
#     树，**分不出来就没法优化**（连该往哪条腿使劲都不知道）。
#   回执里带上：`ms=`（脚本内总耗时）`uia=` `shot=` `ocr=` 三段。
#   ⚠ 调用方拿 **Node 侧总时长 − 这里的 ms** 就是进程启停开销。
#   ⚠ 纯 ASCII、机器可读 —— 回执那条规矩见文件头（中文经控制台出来必是乱码）。
#   ⚠ 定义在 Fail 之前：那几个失败出口也要带上已用时长。
$swAll  = [System.Diagnostics.Stopwatch]::StartNew()
$swUia  = [System.Diagnostics.Stopwatch]::new()
$swShot = [System.Diagnostics.Stopwatch]::new()
$swOcr  = [System.Diagnostics.Stopwatch]::new()

function Fail($code, $why) {
  # 失败也写文件 —— 调用方只看文件在不在，省得再解析控制台
  [System.IO.File]::WriteAllText($Out, '', [System.Text.UTF8Encoding]::new($false))
  # ⚠ 回执开头的 **ASCII 代码是判据**（2026-10-16 加）：后面那句中文经 PowerShell 的控制台
  #   编码出来，Node 按 UTF-8 读必然是乱码（这个文件头早就写着这件事）。所以"为什么失败"
  #   要有一个与编码无关的写法 —— 代码给机器认、中文只给人眼看。
  #   调用方（window-judge.mjs）按代码翻成人话写进抽样流水。
  #   ⚠ `ms=` 一起带上（2026-10-16）：失败也可能很慢（等了 3 秒才发现没有可见窗口），
  #     只记成功那几次的耗时会让人以为"失败都是立刻返回的"。
  #   ⚠ 别把这段拆成多行拼接 —— PowerShell 的续行只认**行尾**的运算符，
  #     下一行以 `+` 开头会直接报"缺右括号"（2026-10-16 就踩了）。
  $usedMs = if ($swAll) { $swAll.ElapsedMilliseconds } else { -1 }
  [Console]::WriteLine('grab: fail ' + $code + ' ms=' + $usedMs + ' ' + $why)
  exit 0
}

# ── 给的是句柄：直接用它，不枚举（见上面 -Hwnd 的说明）─────────────────────
# ⚠ 这里**不检查可见性、不检查进程名** —— 那句「没有这个进程的可见窗口」本来就是
#   把它挡在外面的原因。窗口还活不活，交给下面的 UIA / Capture 自己报。
if ($Hwnd -ne 0) {
  $win = [PSCustomObject]@{ Hwnd = [IntPtr]$Hwnd; Title = ''; Cls = ''; W = 0; H = 0 }
} else {
  $wins = @([Shot]::List($App) | Where-Object { -not $_.Min })
  if ($wins.Count -eq 0) { Fail('no-window', '没有这个进程的可见窗口') }

  # 有标题片段就在里面挑，否则用第一个
  $win = $null
  if ($Title) {
    $win = $wins | Where-Object { $_.Title -like ('*' + $Title + '*') } | Select-Object -First 1
    # 标题里可能有装饰字符（转圈图标、后缀），模糊匹配不上就退回按进程挑最大的那个
    if (-not $win) { $win = $wins | Sort-Object -Property @{E = { $_.W * $_.H }} -Descending | Select-Object -First 1 }
  } else {
    $win = $wins | Sort-Object -Property @{E = { $_.W * $_.H }} -Descending | Select-Object -First 1
  }
}

# ── 第一段：UIA 先读（快、不截图、不读屏幕像素）──────────────────────
#   ⚠ 它读的是控件树。读到的字**少**不代表失败 —— 可能只是这个窗口里
#     UIA 能拿到的就那么点（微信主窗口 Qt 自绘，两条腿都是 0 个字）。
#     所以这里不 Fail，读不够就静默往下走 OCR。
$uiaText = ''
$uiaNote = ''
$swUia.Start()
try {
  $uia = Read-WindowTextViaUiaTree $win.Hwnd $MaxChars
  if ($uia -and $uia.Ok) {
    $uiaText = (Squeeze-ChineseSpaces ([string]$uia.Text)).Trim()
    $uiaNote = [string]$uia.Note
  } elseif ($uia) {
    $uiaNote = [string]$uia.Note
  }
} catch { $uiaNote = 'UIA 抛异常：' + $_.Exception.Message }
$swUia.Stop()

# ── 广告标志（2026-12-06）──────────────────────────────────────────────
#  只给调用方一个 **0 / 1**（ASCII，回执里不会乱码）。判据在
#  Read-WindowTextViaUiaTree 里：跳过 / 广告 / N 秒 / 查看商品 / banner 的组合。
#  ⚠ 这里不改正文、不删文字 —— 调用方（window-judge）只对微信小程序用它决定
#    "这一次是不是开屏广告期，晚几秒再抓一次"。
$adFlag = 0
$adPick = ''
try {
  if ($uia -and $uia.Ad) { $adFlag = 1 }
  if ($uia -and $uia.AdPick) { $adPick = [string]$uia.AdPick }
} catch { }

function Stamp { return ' ms=' + $swAll.ElapsedMilliseconds + ' uia=' + $swUia.ElapsedMilliseconds }
# 广告文案摘要（2026-12-06 用户定，字段名 AdContent）：走 **base64** 回执，
# 中文经控制台出来必然乱码（和文件头那句同一个坑）。只在命中广告时带。
function AdStamp {
  if (-not $adFlag -or -not $adPick) { return '' }
  $b = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($adPick))
  return ' adt=' + $b
}

if ($uiaText.Length -ge $MinUiaChars) {
  if ($uiaText.Length -gt $MaxChars) { $uiaText = $uiaText.Substring(0, $MaxChars) + '…' }
  [System.IO.File]::WriteAllText($Out, $uiaText, [System.Text.UTF8Encoding]::new($false))
  [Console]::WriteLine('grab: ok ' + $uiaText.Length + ' chars via=uia ad=' + $adFlag + (AdStamp) + (Stamp) + ' (' + $uiaNote + ')')
  exit 0
}

# ── 第二段：UIA 没读到够用的字，才截图 + OCR ─────────────────────────
$engine = Get-OcrEngine
if (-not $engine) {
  # 走到这儿说明 UIA 也没读够，而 OCR 又没有 —— 但别把 UIA 那点字丢掉，
  # 有总比没有强（够不够是 AI 的事，不是这里的）。
  if ($uiaText) {
    [System.IO.File]::WriteAllText($Out, $uiaText, [System.Text.UTF8Encoding]::new($false))
    [Console]::WriteLine('grab: ok ' + $uiaText.Length + ' chars via=uia ad=' + $adFlag + (AdStamp) + (Stamp) + ' (' + $uiaNote + '；系统没有可用的 OCR 语言，没试截图)')
    exit 0
  }
  Fail('no-ocr', 'UIA 没读到，系统里也没有可用的 OCR 语言')
}

$tmp = if ($ImageOut) { $ImageOut } else { Join-Path $env:TEMP ('focus-grab-' + [Guid]::NewGuid().ToString('N') + '.png') }
try {
  # flags=2 是必须的：普通抓取对 Chromium / Qt 自绘这类窗口一律返回全黑
  $swShot.Start()
  $info = [Shot]::Capture($win.Hwnd, $PW_RENDERFULLCONTENT, $tmp)
  $swShot.Stop()
  # ⚠ 截图没产出（PrintWindow 返回假 / 拿不到窗口尺寸）就**不要再往 OCR 递**：
  #   以前递过去，Await 读的是不存在的文件，抛出来的是一句通用异常
  #   （methodinvocationexception-80131501），把"截不到画面"这个真因埋掉了 ——
  #   联想应用商店这类窗口一直被误记成"抓或读的时候出错了"（2026-11-30 查清）。
  # 先试**屏幕区域截图**兜底（Chromium 壳 / UWP 不响应 PrintWindow，但屏幕上有画面）；
  # 三条守卫（前台 / 未被遮挡 / 不在屏幕外）在 ScreenRegion 里，见 probe-common。
  if (-not (Test-Path $tmp)) {
    $swShot.Start()
    $sinfo = [Shot]::ScreenRegion($win.Hwnd, $tmp)
    $swShot.Stop()
    if (-not (Test-Path $tmp)) {
      Fail('no-capture', '截不到画面：' + $info + '；屏幕区域也没取到：' + $sinfo)
    }
    $info = $info + '；屏幕区域 ' + $sinfo
  }
  $swOcr.Start()
  $result = Read-ImageText $engine $tmp
  $clean = @($result.Lines | ForEach-Object { Squeeze-ChineseSpaces $_.Text } |
             Where-Object { $_.Trim() })
  $text = ($clean -join "`n")
  if ($text.Length -gt $MaxChars) { $text = $text.Substring(0, $MaxChars) + '…' }
  $swOcr.Stop()
  # OCR 兜底：UIA 那棵树没给出广告标志时，按扁平文本再粗判一次。
  # ⚠ 只在"跳过"与广告 / 倒计时同时出现时才算 —— 单凭一个词会误伤正文。
  if (-not $adFlag -and $text -match '跳过' -and ($text -match '广告' -or $text -match '\d+\s*秒')) { $adFlag = 1 }
  # OCR 兜底：UIA 没给出摘要时，用识别出来的文本前 60 字（里面通常就是广告文案）。
  if (-not $adPick -and $adFlag -and $text) { $adPick = $text.Substring(0, [Math]::Min(60, $text.Length)) }

  [System.IO.File]::WriteAllText($Out, $text, [System.Text.UTF8Encoding]::new($false))
  # ⚠ `shot=` 和 `ocr=` 分开报（2026-10-16）：截图和本机 OCR 是**两件事** ——
  #   前者是把窗口画进一张图（快），后者是识别那张图上的字（慢，常常占大头）。
  #   合成一个数就永远不知道"OCR 是不是贵到了该换条腿"。
  # ⚠ 每行都以 `+` 结尾再续行（PowerShell 只认行尾运算符，见 Fail 里那条注释）。
  $why = 'grab: ok ' + $text.Length + ' chars via=ocr ad=' + $adFlag + (AdStamp) + (Stamp) +
    ' shot=' + $swShot.ElapsedMilliseconds + ' ocr=' + $swOcr.ElapsedMilliseconds +
    ' (' + $info + '；UIA 只读到 ' + $uiaText.Length + ' 字：' + $uiaNote + ')'
  [Console]::WriteLine($why)
}
catch {
  # ⚠ 2026-10-30：错误码里带上**异常类型**、**HRESULT** 和**出错行号**（都是 ASCII，不会乱码）。
  #   原来只有一句 `grab-error`，界面上显示"抓或读的时候出错了"，看不出到底哪儿错。
  #   实测联想应用商店这类 UWP 窗口反复失败，HRESULT 是 80131501（.NET 通用异常，
  #   等于没说），必须靠行号才能定位是哪一步抛的。
  $et = 'unknown'; $hx = '0'; $ln = 0
  try { $et = ($_.Exception.GetType().Name -replace '[^A-Za-z]', '') } catch { }
  try { $hx = ('{0:X8}' -f [int]$_.Exception.HResult) } catch { }
  try { $ln = [int]$_.InvocationInfo.ScriptLineNumber } catch { }
  Fail(('grab-error-{0}-{1}-L{2}' -f $et, $hx, $ln), '抓或读的时候出错：' + $_.Exception.Message)
}
finally {
  # ⚠ 图里有你的屏幕内容。没让留（ImageOut 为空）就立刻删；
  #   让留的（要交给读图模型）由调用方负责删 —— 它比这里更清楚什么时候用完。
  if (-not $ImageOut -and (Test-Path $tmp)) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
}
