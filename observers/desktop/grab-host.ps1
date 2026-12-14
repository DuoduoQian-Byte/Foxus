# ============================================================================
#  常驻抓屏宿主（2026-11-30）
#
#  为什么有它：`grab-text.ps1` 每次抓屏都要新起一个 PowerShell，实测进程启停
#  占掉抓屏总耗时的 64%（中位 3.8 秒 / 总共 5.3 秒，见 perf.jsonl）。这里把进程
#  常驻下来，启动费只付一次。
#
#  协议（stdin / stdout 各一行一条 JSON，**纯 ASCII**）：
#    启动 → stdout: {"ready":true,"pid":N,"rss":MB}
#    请求 → stdin : {"id":"x","app":"...","title":"...","out":"C:\\...\\o.txt",
#                   "imageOut":"","maxChars":1500,"minUia":80,"hwnd":0}
#           （"cmd":"ping" → 只回 {"id","rss"}）
#    应答 → stdout: {"id":"x","ok":true,"chars":123,"via":"uia","why":"",
#                   "ms":N,"uia":N,"shot":N,"ocr":N,"rss":MB}
#
#  ⚠ **文字不进 stdout**：中文经控制台出来必然乱码（和 grab-text.ps1 同一个坑）。
#    宿主把文字写进请求给的 `out` 文件（UTF-8），stdout 只走 ASCII 的元信息。
#  ⚠ 一次请求出错**不能弄死循环**：每个请求各自 try/catch，失败回 ok=false。
#  ⚠ 抓屏逻辑与 grab-text.ps1 保持一致（UIA 优先、不足 80 字再截图 + OCR），
#    两边任何一处改了，另一边要跟着改。
# ============================================================================

param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\shared\probe-common.ps1')

# stdout 只给协议用 —— 先把编码钉死，再打握手行
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
try { $ProgressPreference = 'SilentlyContinue' } catch { }
$PW_RENDERFULLCONTENT = 2

function Host-Rss {
  # 常驻进程的常驻内存（MB）。健康阈值与后台统计都读它。
  try { return [int][math]::Round((Get-Process -Id $PID).WorkingSet64 / 1MB) } catch { return 0 }
}

function Host-Send($obj) {
  try {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
  } catch { }
}

$script:ocrEngine = $null
function Host-Ocr {
  # OCR 引擎只初始化一次（这是常驻的主要收益之一）
  if ($null -eq $script:ocrEngine) { $script:ocrEngine = Get-OcrEngine }
  return $script:ocrEngine
}

function Host-Grab($req) {
  $swAll = [System.Diagnostics.Stopwatch]::StartNew()
  $swUia = [System.Diagnostics.Stopwatch]::new()
  $swShot = [System.Diagnostics.Stopwatch]::new()
  $swOcr = [System.Diagnostics.Stopwatch]::new()
  $out = [string]$req.out
  $maxChars = if ($req.maxChars) { [int]$req.maxChars } else { 1500 }
  $minUia = if ($req.minUia) { [int]$req.minUia } else { 80 }
  $imageOut = [string]$req.imageOut
  $hwnd = if ($req.hwnd) { [long]$req.hwnd } else { 0 }

  function Result($ok, $via, $chars, $why, $ad = 0, $adTextB64 = '') {
    return @{
      ok = $ok; via = [string]$via; chars = $chars; why = [string]$why
      ad = [int]$ad
      # 广告文案摘要（2026-12-06，字段名 AdContent）：base64 传，协议仍是纯 ASCII。
      adTextB64 = [string]$adTextB64
      ms = $swAll.ElapsedMilliseconds; uia = $swUia.ElapsedMilliseconds
      shot = $swShot.ElapsedMilliseconds; ocr = $swOcr.ElapsedMilliseconds
    }
  }
  function AdB64 {
    if ($adFlag -and $adPick) {
      return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$adPick))
    }
    return ''
  }

  try {
    # ── 挑窗口：和 grab-text.ps1 同一套（句柄优先 / 进程名 / 标题片段）──
    if ($hwnd -ne 0) {
      $win = [PSCustomObject]@{ Hwnd = [IntPtr]$hwnd; Title = ''; Cls = ''; W = 0; H = 0 }
    } else {
      $wins = @([Shot]::List([string]$req.app) | Where-Object { -not $_.Min })
      if ($wins.Count -eq 0) { return Result $false '' 0 'no-window' }
      $title = [string]$req.title
      $win = $null
      if ($title) {
        $win = $wins | Where-Object { $_.Title -like ('*' + $title + '*') } | Select-Object -First 1
        if (-not $win) { $win = $wins | Sort-Object -Property @{E = { $_.W * $_.H }} -Descending | Select-Object -First 1 }
      } else {
        $win = $wins | Sort-Object -Property @{E = { $_.W * $_.H }} -Descending | Select-Object -First 1
      }
    }

    # ── 第一段：UIA 读控件树 ─────────────────────────────────────────
    $uiaText = ''
    $adFlag = 0
    $adPick = ''
    $swUia.Start()
    try {
      $uia = Read-WindowTextViaUiaTree $win.Hwnd $maxChars
      if ($uia -and $uia.Ok) { $uiaText = (Squeeze-ChineseSpaces ([string]$uia.Text)).Trim() }
      # 广告标志（2026-12-06）：判据在 Read-WindowTextViaUiaTree 里。
      # 只给调用方一个 0 / 1，不改正文 —— 微信小程序抓到开屏广告时延后重抓。
      if ($uia -and $uia.Ad) { $adFlag = 1 }
      if ($uia -and $uia.AdPick) { $adPick = [string]$uia.AdPick }
    } catch { }
    $swUia.Stop()

    if ($uiaText.Length -ge $minUia) {
      if ($uiaText.Length -gt $maxChars) { $uiaText = $uiaText.Substring(0, $maxChars) + '…' }
      [System.IO.File]::WriteAllText($out, $uiaText, [System.Text.UTF8Encoding]::new($false))
      return Result $true 'uia' $uiaText.Length '' $adFlag (AdB64)
    }

    # ── 第二段：截图 + OCR ────────────────────────────────────────────
    $engine = Host-Ocr
    if (-not $engine) {
      if ($uiaText) {
        [System.IO.File]::WriteAllText($out, $uiaText, [System.Text.UTF8Encoding]::new($false))
        return Result $true 'uia' $uiaText.Length 'no-ocr' $adFlag (AdB64)
      }
      return Result $false '' 0 'no-ocr'
    }

    $tmp = if ($imageOut) { $imageOut } elseif ($req.out) { [string]$req.out + '.png' } else { Join-Path $env:TEMP ('focus-host-' + [Guid]::NewGuid().ToString('N') + '.png') }
    $swShot.Start()
    [void][Shot]::Capture($win.Hwnd, $PW_RENDERFULLCONTENT, $tmp)
    $swShot.Stop()
    # 截不到画面就不要再往 OCR 递（会抛出一句通用异常，把真因埋掉）——
    # 与 grab-text.ps1 同一个口径。先试**屏幕区域截图**兜底（三条守卫在 ScreenRegion 里）。
    if (-not (Test-Path $tmp)) {
      $swShot.Start()
      [void][Shot]::ScreenRegion($win.Hwnd, $tmp)
      $swShot.Stop()
      if (-not (Test-Path $tmp)) { return Result $false '' 0 'no-capture' }
    }
    $swOcr.Start()
    $result = Read-ImageText $engine $tmp
    $clean = @($result.Lines | ForEach-Object { Squeeze-ChineseSpaces $_.Text } | Where-Object { $_.Trim() })
    $text = ($clean -join "`n")
    if ($text.Length -gt $maxChars) { $text = $text.Substring(0, $maxChars) + '…' }
    $swOcr.Stop()
    # OCR 兜底：UIA 那棵树没给出广告标志时，按扁平文本再粗判一次（与 grab-text.ps1 同口径）。
    if (-not $adFlag -and $text -match '跳过' -and ($text -match '广告' -or $text -match '\d+\s*秒')) { $adFlag = 1 }
    # OCR 兜底：UIA 没给出摘要时，用识别出来的文本前 60 字（里面通常就是广告文案）。
    if (-not $adPick -and $adFlag -and $text) { $adPick = $text.Substring(0, [Math]::Min(60, $text.Length)) }
    if (-not $imageOut) { try { Remove-Item $tmp -Force -ErrorAction SilentlyContinue } catch { } }
    [System.IO.File]::WriteAllText($out, $text, [System.Text.UTF8Encoding]::new($false))
    return Result $true 'ocr' $text.Length '' $adFlag (AdB64)
  }
  catch {
    # ⚠ 错误码里带上**异常类型 / HRESULT / 出错行号**（都是 ASCII，不会乱码）。
    #   与 grab-text.ps1 同一个口径：联想应用商店这类 UWP 窗口的 HRESULT 是
    #   80131501（.NET 通用异常，等于没说），只有行号能定位是哪一步抛的。
    $et = 'unknown'; $hx = '0'; $ln = 0
    try { $et = ($_.Exception.GetType().Name -replace '[^A-Za-z]', '') } catch { }
    try { $hx = ('{0:X8}' -f [int]$_.Exception.HResult) } catch { }
    try { $ln = [int]$_.InvocationInfo.ScriptLineNumber } catch { }
    return Result $false '' 0 (('grab-error-{0}-{1}-L{2}' -f $et, $hx, $ln))
  }
}

# ── 握手：告诉 Node 侧"可以接活了" ─────────────────────────────────────
Host-Send @{ ready = $true; pid = $PID; rss = (Host-Rss) }

# ── 主循环：一行一条请求 ───────────────────────────────────────────────
while ($true) {
  $line = $null
  try { $line = [Console]::In.ReadLine() } catch { break }
  if ($null -eq $line) { break }          # stdin 关了 = Node 侧退出了
  $line = $line.Trim()
  if (-not $line) { continue }
  $req = $null
  try { $req = $line | ConvertFrom-Json } catch { continue }
  if ($req.cmd -eq 'ping') { Host-Send @{ id = [string]$req.id; rss = (Host-Rss) }; continue }
  $r = $null
  try { $r = Host-Grab $req } catch { $r = @{ ok = $false; via = ''; chars = 0; why = 'grab-error-host'; ms = 0; uia = 0; shot = 0; ocr = 0 } }
  $r.id = [string]$req.id
  $r.rss = (Host-Rss)
  Host-Send $r
}
