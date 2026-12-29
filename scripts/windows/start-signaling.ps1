<#
.SYNOPSIS
  无服务器 Windows 一键启动信令服务（局域网互联 + 网页控制端托管）。
.DESCRIPTION
  适合没有云服务器的场景：一台 Windows 电脑跑信令，其余电脑/手机
  填该机的局域网 IP 即可互联；异地时再用 frp/cloudflared 把 7480
  穿透出去（模板见 deploy/frp 与 deploy/cloudflared.yml.example）。

  首次运行会自动构建 shared/signaling/web；已构建时直接启动。
  以管理员运行可同时放行防火墙；非管理员启动时仅提示手动放行。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\start-signaling.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\start-signaling.ps1 -Token "my-secret"
#>
param(
  [int]$Port = 7480,
  [string]$Token = '',
  [switch]$NoFirewall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent | Split-Path -Parent

# 定位 node：PATH 优先，其次常见安装位置。
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  foreach ($candidate in @(
      "$env:ProgramFiles\nodejs\node.exe",
      "${env:ProgramFiles(x86)}\nodejs\node.exe",
      "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
    )) {
    if (Test-Path $candidate) { $node = $candidate; break }
  }
}
if (-not $node) {
  Write-Error '未找到 node.exe，请先安装 Node.js >= 20（https://nodejs.org）并加入 PATH'
  exit 1
}
$nodeExe = if ($node -is [System.Management.Automation.CommandInfo]) { $node.Source } else { $node }

function Invoke-NodeBuild([string]$label, [string[]]$args) {
  Write-Host "构建 $label ..."
  & $nodeExe @args
  if ($LASTEXITCODE -ne 0) { Write-Error "$label 构建失败（退出码 $LASTEXITCODE）"; exit 1 }
}

if (-not (Test-Path (Join-Path $root 'packages\shared\dist\index.js'))) {
  Invoke-NodeBuild 'shared' @('node_modules\typescript\bin\tsc', '-p', 'packages\shared\tsconfig.json')
}
if (-not (Test-Path (Join-Path $root 'packages\signaling\dist\index.js'))) {
  Invoke-NodeBuild 'signaling' @('node_modules\typescript\bin\tsc', '-p', 'packages\signaling\tsconfig.json')
}
if (-not (Test-Path (Join-Path $root 'packages\web\dist\app.js'))) {
  Invoke-NodeBuild 'web' @('scripts\build-web.mjs')
}

if (-not $NoFirewall) {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    & (Join-Path $PSScriptRoot 'firewall-signaling.ps1') -Port $Port
  } else {
    Write-Warning "未以管理员运行：请手动放行防火墙 TCP $Port 入站，否则局域网设备连不上。"
    Write-Warning "  管理员执行：powershell -ExecutionPolicy Bypass -File scripts\windows\firewall-signaling.ps1 -Port $Port"
  }
}

$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
  Select-Object -ExpandProperty IPAddress -Unique

Write-Host ''
Write-Host '=== Orange Desk 信令服务（局域网互联） ==='
foreach ($ip in $lanIps) {
  Write-Host "  桌面客户端信令地址：ws://$ip`:$Port"
  Write-Host "  网页控制端：        http://$ip`:$Port/"
}
if (-not $lanIps) { Write-Host '  未检测到局域网 IPv4，请在同网段手动确认本机 IP' }
Write-Host '  其他设备在「设置 → 信令服务」填同一地址；局域网建议同时设置接入令牌。'
Write-Host '  异地穿透：只暴露 TCP 7480（frp/cloudflared 模板见 deploy/），媒体自动走信令中继。'
Write-Host ''

$env:ORANGE_HOST = '0.0.0.0'
$env:ORANGE_PORT = "$Port"
if ($Token) { $env:ORANGE_ACCESS_TOKEN = $Token }
& $nodeExe (Join-Path $root 'packages\signaling\dist\index.js')
