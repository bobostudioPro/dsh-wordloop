# english-learning — 下载词表构建所需的缓存文件
#
#   pwsh -File tools/fetch-cache.ps1
#
# 说明：ECDICT 有 354MB，走 GitHub raw。若本机需要代理，改下面的 $Proxy。
# 这些文件只用于**生成**内置词表种子（一次性），不参与插件运行期。

param(
  [string]$Proxy = "http://127.0.0.1:7897",
  [switch]$NoProxy
)

$ErrorActionPreference = 'Stop'
$cache = Join-Path $PSScriptRoot '.cache'
New-Item -ItemType Directory -Force -Path $cache | Out-Null

$files = @(
  @{ Name = 'cet4.txt';   Url = 'https://raw.githubusercontent.com/mahavivo/english-wordlists/master/CET4_edited.txt'; MinBytes = 100000 },
  @{ Name = 'cet6.txt';   Url = 'https://raw.githubusercontent.com/mahavivo/english-wordlists/master/CET6_edited.txt'; MinBytes = 100000 },
  @{ Name = 'ecdict.csv'; Url = 'https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv';           MinBytes = 300000000 }
)

foreach ($f in $files) {
  $dest = Join-Path $cache $f.Name
  if ((Test-Path $dest) -and (Get-Item $dest).Length -ge $f.MinBytes) {
    Write-Host ("[skip] {0} 已存在 ({1:N0} bytes)" -f $f.Name, (Get-Item $dest).Length)
    continue
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  Write-Host ("[get ] {0} ← {1}" -f $f.Name, $f.Url)
  $args = @{ Uri = $f.Url; OutFile = $dest; TimeoutSec = 1800 }
  if (-not $NoProxy -and $Proxy) { $args.Proxy = $Proxy }
  Invoke-WebRequest @args
  $size = (Get-Item $dest).Length
  if ($size -lt $f.MinBytes) {
    throw ("{0} 只下到 {1:N0} bytes（期望 ≥ {2:N0}），可能被截断，请重跑" -f $f.Name, $size, $f.MinBytes)
  }
  Write-Host ("[ok  ] {0} {1:N0} bytes，用时 {2:N1}s" -f $f.Name, $size, $sw.Elapsed.TotalSeconds)
}

Write-Host ""
Write-Host "缓存就绪，接下来运行： node tools/build-glossary.mjs"
