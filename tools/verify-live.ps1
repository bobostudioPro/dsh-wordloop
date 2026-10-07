# english-learning — 快速自检（不需要开浏览器）
#
#   pwsh -File tools/verify-live.ps1 [-Port 19387]
#
# 用途：宿主插件改动后，用一条命令确认**运行中的实例**是不是新版、以及关键路径通不通。
# 重点是复现「面板（Electron GUI）读数据」这条链路 —— 它曾经因为 Origin 判定太严
# 而全线 403，界面却显示成「缺少或无效的配对令牌」，非常容易误判。

param(
  [int]$Port = 19387,
  [string]$GuiOrigin = 'dsh-app://app'
)

$ErrorActionPreference = 'Continue'
$base = "http://127.0.0.1:$Port/english-l"

function Say-Head($t) { Write-Host ""; Write-Host "── $t " -ForegroundColor Cyan -NoNewline; Write-Host ("─" * [Math]::Max(0, 50 - $t.Length)) -ForegroundColor Cyan }
function Say-Ok($t)   { Write-Host "  OK   $t" -ForegroundColor Green }
function Say-Bad($t)  { Write-Host "  FAIL $t" -ForegroundColor Red }
function Say-Info($t) { Write-Host "       $t" -ForegroundColor Gray }

function Try-Get($url, $headers) {
  try {
    $r = Invoke-WebRequest -Uri $url -Headers $headers -UseBasicParsing -TimeoutSec 8
    return @{ ok = $true; status = $r.StatusCode; body = $r.Content }
  } catch {
    $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
    return @{ ok = $false; status = $code; body = '' }
  }
}

Write-Host "english-learning 活体自检 @ $base" -ForegroundColor White

# ── 1. 宿主是否在线 ─────────────────────────────────────────────────────────
Say-Head "1. 宿主在线"
$health = Try-Get "$base/health" @{}
if (-not $health.ok) {
  Say-Bad "连不上 $base/health（HTTP $($health.status)）"
  Say-Info "确认 DSH 桌面端在运行，且端口是 $Port"
  exit 1
}
$h = $health.body | ConvertFrom-Json
Say-Ok "插件 v$($h.version) · `cards=$($h.cards) seq=$($h.seq)"
Say-Info "数据目录 $($h.dataRoot)"

# ── 2. 运行实例是新版还是旧版 ───────────────────────────────────────────────
Say-Head "2. 运行实例版本判定"
$selfNoToken = Try-Get "$base/selfcheck" @{}
if ($selfNoToken.status -eq 404) {
  Say-Bad "/selfcheck 返回 404 → **运行的是旧版内存实例**"
  Say-Info "插件代码改动必须重启 DSH 才会生效（fiber 不热重载，重建符号链接也不够）"
  $stale = $true
} elseif ($selfNoToken.status -eq 401) {
  Say-Ok "/selfcheck 存在且要求鉴权（401）→ 运行的是新版"
  $stale = $false
} else {
  Say-Bad "/selfcheck 返回非预期状态 $($selfNoToken.status)"
  $stale = $true
}

# 取令牌（面板走的同一个端点）
$tokenRes = Try-Get "$base/token" @{ Origin = $GuiOrigin }
$token = ''
if ($tokenRes.ok) {
  $token = ($tokenRes.body | ConvertFrom-Json).token
  Say-Ok "面板 Origin（$GuiOrigin）可读令牌，长度 $($token.Length)"
  if ($token.Length -ne 64) { Say-Bad "令牌长度应为 64，实际 $($token.Length)" }
} else {
  Say-Bad "面板 Origin（$GuiOrigin）读令牌失败 → HTTP $($tokenRes.status)"
  Say-Info "这正是面板报「缺少或无效的配对令牌」的根因（Origin 被拒，不是令牌错）"
}

# ── 3. 面板数据链路（曾经全线 403 的地方）──────────────────────────────────
Say-Head "3. 面板数据链路"
$dataFailures = 0
if ($token) {
  foreach ($path in @('/cards?limit=3', '/stats?days=7', '/install-info', '/selfcheck')) {
    $res = Try-Get "$base$path" @{ Origin = $GuiOrigin; 'x-el-token' = $token }
    if ($res.ok) { Say-Ok "$path -> $($res.status)" } else { Say-Bad "$path -> $($res.status)"; $dataFailures++ }
  }
  $noToken = Try-Get "$base/cards" @{ Origin = $GuiOrigin }
  if ($noToken.status -eq 401) { Say-Ok "面板不带令牌仍 401（令牌才是闸门）" } else { Say-Bad "不带令牌返回 $($noToken.status)，期望 401"; $dataFailures++ }
} else {
  Say-Bad "拿不到令牌，跳过数据链路检查"
  $dataFailures++
}

# ── 4. 安全边界（不能被放宽误伤）────────────────────────────────────────────
Say-Head "4. 安全边界"
$secFailures = 0
$evil = Try-Get "$base/cards" @{ Origin = 'https://evil.example'; 'x-el-token' = $token }
if ($evil.status -eq 403) { Say-Ok "网页跨源被拒（403）" } else { Say-Bad "网页跨源返回 $($evil.status)，期望 403"; $secFailures++ }

$ext = Try-Get "$base/token" @{ Origin = 'chrome-extension://ecmkknhcmiofinhgkcnkbjkdkgdomcpg' }
if ($ext.status -eq 403) { Say-Ok "扩展读令牌被拒（403）" } else { Say-Bad "扩展读令牌返回 $($ext.status)，期望 403"; $secFailures++ }

$extApi = Try-Get "$base/stats?days=7" @{ Origin = 'chrome-extension://ecmkknhcmiofinhgkcnkbjkdkgdomcpg'; 'x-el-token' = $token }
if ($extApi.ok) { Say-Ok "扩展带令牌可访问 API（$($extApi.status)）" } else { Say-Bad "扩展带令牌访问 API 失败（$($extApi.status)）"; $secFailures++ }

# ── 5. 结论 ─────────────────────────────────────────────────────────────────
Say-Head "结论"
if ($stale) {
  Write-Host "  运行实例是旧版 —— 请**完全退出并重新打开 DSH Desktop**，再跑一次本脚本。" -ForegroundColor Yellow
  Say-Info "注意：重建 plugins 符号链接不生效，插件 fiber 不会热重载"
  exit 2
}
if ($dataFailures -gt 0) {
  Write-Host "  面板数据链路仍有 $dataFailures 项失败 → 运行实例不是最新代码。" -ForegroundColor Yellow
  if ($tokenRes.ok -and $token) {
    Write-Host "  典型症状：/token 能读（200）但 /cards 被拒（403）——" -ForegroundColor Gray
    Write-Host "  说明只有令牌端点放行了 GUI 的自定义 scheme，其余路由仍是旧判定。" -ForegroundColor Gray
  }
  Write-Host "  请**完全退出并重新打开 DSH Desktop** 后重跑本脚本。" -ForegroundColor Yellow
  Say-Info "证据在 $($h.dataRoot)\access.log（记下了被拒的真实 Origin 与原因）"
  exit 2
}
if ($tokenRes.ok -and $token -and $secFailures -eq 0) {
  Write-Host "  全部通过 ✓ 现在刷新 GUI（或重开 DSH）即可正常使用「📚 英语学习」面板。" -ForegroundColor Green
  exit 0
}
Write-Host "  仍有 $secFailures 项安全边界异常，请看上面的 FAIL 行。" -ForegroundColor Yellow
exit 1
