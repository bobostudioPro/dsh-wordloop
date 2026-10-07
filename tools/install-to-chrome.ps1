# english-learning — Chrome/Edge 扩展策略安装脚本
#
# 用途：把「英语学习 · 划词卡」扩展以策略方式强制安装进 Chrome/Edge。
#       本脚本**不会**自动被调用；由你手动运行，且每一步都会先校验再动手。
#
# ── 前置条件（任一不满足就请不要用策略安装，改用「加载已解压」）──────────────
#   1. Chrome ≥ 137 对**非 Chrome 网上应用店**来源默认阻断，因此必须同时写：
#        ExtensionInstallAllowlist   ← 放行本扩展 ID（或 *）
#        ExtensionInstallForcelist   ← 启动时强制安装
#   2. force list 的 update_url 必须是浏览器能拉取的地址。本脚本用本地：
#        http://127.0.0.1:<端口>/english-l/extension/update.xml
#      浏览器对 http://127.0.0.1 更新源是否接受随版本而异 —— 脚本会先探测 update.xml，
#      探测失败就直接退出并打印「加载已解压」引导，不做无谓的注册表写入。
#   3. 写 HKCU 一般不需要管理员；但企业策略（HKLM）会覆盖 HKCU，冲突时本脚本会被拒绝。
#
# ── 降级方案（最稳，永远可用）────────────────────────────────────────────────
#   打开 chrome://extensions → 右上角「开发者模式」→「加载已解压的扩展程序」→ 选择 dist 目录
#
# ── 卸载策略 ────────────────────────────────────────────────────────────────
#   Remove-Item -Recurse -Force 'HKCU:\Software\Policies\Google\Chrome\ExtensionInstallForcelist'
#   Remove-Item -Recurse -Force 'HKCU:\Software\Policies\Google\Chrome\ExtensionInstallAllowlist'

[CmdletBinding()]
param(
  # DSH 端口；留空则读取插件生成的 installer.params.json
  [int]$Port = 0,
  # 浏览器：chrome | edge
  [ValidateSet('chrome', 'edge')]
  [string]$Browser = 'chrome',
  # 只检查、不写注册表
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Say-Step($t) { Write-Host "==> $t" -ForegroundColor Cyan }
function Say-Ok($t)   { Write-Host " OK $t" -ForegroundColor Green }
function Say-Warn($t) { Write-Host " !! $t" -ForegroundColor Yellow }
function Say-Info($t) { Write-Host "    $t" -ForegroundColor Gray }

function Show-Fallback($distDir) {
  Write-Host ""
  Write-Host "改用手动安装（同样能双向同步，只是少了自动更新）：" -ForegroundColor Yellow
  Write-Host "  1) 打开 $((Get-ExtensionsUrl))"
  Write-Host "  2) 打开右上角「开发者模式」"
  Write-Host "  3) 点「加载已解压的扩展程序」，选择："
  Write-Host "     $distDir"
  Write-Host "  4) 回到 DSH 面板「📚 英语学习 → 设置与安装」复制配对令牌，填进扩展设置页"
  Write-Host ""
}

function Get-ExtensionsUrl() {
  if ($Browser -eq 'edge') { return 'edge://extensions' }
  return 'chrome://extensions'
}

# ── 读取插件生成的运行参数 ────────────────────────────────────────────────────
$projectRoot = Split-Path -Parent $PSScriptRoot
$paramsFile = Join-Path $projectRoot 'data\installer.params.json'
$extDir = Join-Path $projectRoot 'extension'
$distDir = Join-Path $extDir 'dist'
$extensionId = ''
$crxName = 'english-learning.crx3'

if (Test-Path $paramsFile) {
  Say-Step "读取插件生成的参数 $paramsFile"
  $params = Get-Content $paramsFile -Raw | ConvertFrom-Json
  if ($Port -eq 0 -and $params.port) { $Port = [int]$params.port }
  if ($params.distDir) { $distDir = [string]$params.distDir }
  if ($params.extensionId) { $extensionId = [string]$params.extensionId }
  if ($params.crxName) { $crxName = [string]$params.crxName }
  Say-Ok "端口 $Port；扩展 ID $extensionId"
} else {
  Say-Warn "未找到 $paramsFile（可先访问 http://127.0.0.1:19387/english-l/installer.ps1 生成）"
  if ($Port -eq 0) { $Port = 19387 }
}

# ── 1. 扩展产物 ──────────────────────────────────────────────────────────────
Say-Step "检查扩展产物"
$distManifest = Join-Path $distDir 'manifest.json'
if (-not (Test-Path $distManifest)) {
  Say-Warn "扩展尚未构建：$distManifest 不存在"
  Say-Info "请先运行： cd '$projectRoot' ; node tools/build-extension.mjs --zip --crx"
  exit 1
}
if (-not $extensionId) {
  # 从 manifest.key 派生 ID：sha256(SPKI DER) 前 16 字节，每半字节映射 a-p。
  # ⚠ 不要用 Get-Content -Raw | ConvertFrom-Json：Windows PowerShell 5.1 会把无 BOM 的
  #    UTF-8 当 ANSI 解码，中文名里的引号会被吃掉导致 JSON 解析失败（已踩过）。
  #    这里统一交给 Node 的 ext-id.mjs 处理，避免在 PS 里手写 SHA256 分支。
  $nodeExe = @(
    (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $nodeExe) { $nodeExe = 'node' }

  $deriver = Join-Path $PSScriptRoot 'ext-id.mjs'
  if (Test-Path $deriver) {
    try {
      $extensionId = (& $nodeExe $deriver $distManifest 2>$null | Select-Object -First 1)
      if ($extensionId) { $extensionId = $extensionId.Trim() }
    } catch {
      Say-Warn "调用 Node 派生扩展 ID 失败：$($_.Exception.Message)"
    }
  }
}
if (-not $extensionId -or $extensionId.Length -ne 32) {
  Say-Warn "无法确定扩展 ID（manifest.key 缺失，或调用 Node 失败）"
  Say-Info "解决办法：在 DSH 面板「📚 英语学习 → 设置与安装」点一次「生成策略安装参数」，再重跑本脚本。"
  Show-Fallback $distDir
  exit 1
}
Say-Ok "dist 就绪，扩展 ID = $extensionId"

# ── 2. 浏览器与版本 ──────────────────────────────────────────────────────────
Say-Step "检查浏览器"
$exeCandidates = if ($Browser -eq 'edge') {
  @(
    (Join-Path ${env:ProgramFiles} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
  )
} else {
  @(
    (Join-Path ${env:ProgramFiles} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
}
$exe = $exeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($exe) {
  $major = [int](Get-Item $exe).VersionInfo.ProductMajorPart
  Say-Ok "$Browser $major （$exe）"
  if ($major -ge 137) {
    Say-Warn "$Browser $major ≥ 137：非商店来源默认阻断，必须配合 ExtensionInstallAllowlist"
  }
} else {
  Say-Warn "未找到 $Browser 可执行文件；仍可继续，但请自行确认策略路径"
}

# ── 3. 本地更新清单可访问性 ──────────────────────────────────────────────────
Say-Step "探测本地更新清单 http://127.0.0.1:$Port/english-l/extension/update.xml"
try {
  $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/english-l/extension/update.xml" -UseBasicParsing -TimeoutSec 5
  Say-Ok "update.xml 可访问（HTTP $($resp.StatusCode)）"
} catch {
  Say-Warn "update.xml 不可访问：$($_.Exception.Message)"
  Say-Warn "浏览器将无法拉取扩展包，策略强制安装不可行"
  Show-Fallback $distDir
  exit 1
}

# ── 4. 策略写入权限预检（这一步能省掉一次注定失败的"装完没反应"） ──────────
$policyRoot = if ($Browser -eq 'edge') { 'HKCU:\Software\Policies\Microsoft\Edge' } else { 'HKCU:\Software\Policies\Google\Chrome' }
$probeKey = Join-Path $policyRoot 'EnglishLearningProbe'

Say-Step "检查策略写入权限（$policyRoot）"
$canWrite = $true
$deniedReason = ''
try {
  New-Item -Path $probeKey -Force -ErrorAction Stop | Out-Null
  Remove-Item -Path $probeKey -Recurse -Force -ErrorAction SilentlyContinue
  Say-Ok "可写"
} catch {
  $canWrite = $false
  $deniedReason = $_.Exception.Message
  Say-Warn "策略注册表不可写：$deniedReason"
  Say-Info "实测常见原因：该键被企业策略/安全软件保护（HKEY_CURRENT_USER\Software\Policies 整棵子树只读）。"
}

if (-not $canWrite) {
  Say-Warn "策略强制安装在这台机器上不可行 —— 不做任何注册表改动。"
  Show-Fallback $distDir
  # 退出码 0：这是**预期内的降级结果**，不是脚本失败 —— 上面已经给出可直接照做的手动步骤。
  exit 0
}

if ($DryRun) {
  Say-Ok "DryRun：全部前置条件满足（含策略可写），未写入任何注册表"
  exit 0
}

# ── 5. 写用户级策略 ──────────────────────────────────────────────────────────
Say-Step "写入用户级策略 $policyRoot"

try {
  New-Item -Path $policyRoot -Force | Out-Null

  New-Item -Path (Join-Path $policyRoot 'ExtensionInstallAllowlist') -Force | Out-Null
  New-ItemProperty -Path (Join-Path $policyRoot 'ExtensionInstallAllowlist') -Name '1' -Value $extensionId -PropertyType String -Force | Out-Null

  New-Item -Path (Join-Path $policyRoot 'ExtensionInstallForcelist') -Force | Out-Null
  $forceValue = "$extensionId;http://127.0.0.1:$Port/english-l/extension/update.xml"
  New-ItemProperty -Path (Join-Path $policyRoot 'ExtensionInstallForcelist') -Name '1' -Value $forceValue -PropertyType String -Force | Out-Null

  Say-Ok "策略已写入："
  Say-Info "Allowlist[1]  = $extensionId"
  Say-Info "Forcelist[1] = $forceValue"
} catch {
  Say-Warn "写入策略失败：$($_.Exception.Message)"
  Show-Fallback $distDir
  exit 1
}

Write-Host ""
Say-Ok "完成。请完全退出并重新打开 $Browser（策略只在启动时读取）。"
Say-Info "重启后打开 $((Get-ExtensionsUrl))，应能看到本扩展，ID：$extensionId"
Say-Info "若没出现：先确认 DSH 正在运行（$Port 端口），再检查 chrome://policy 里是否已加载这两条策略。"
Write-Host ""
