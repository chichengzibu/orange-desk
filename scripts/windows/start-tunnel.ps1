<#
.SYNOPSIS
  无服务器异地连接：一键用 Cloudflare Tunnel 把本机信令（7480）暴露为 wss 域名。
.DESCRIPTION
  适用场景：两台电脑不在同一局域网，且没有可用的公网服务器。
  本机（信令主机）运行本脚本后，其他设备在 Orange Desk「设置 → 信令服务」
  切换为「手动填写地址」，填 wss://<域名> 即可连接；画面经信令中继传输
  （UDP 打洞不经过隧道，P2P 失败后自动降级中继，键鼠照常）。

  前置条件：一个已托管在 Cloudflare 的域名（免费套餐即可）。
  首次运行会打开浏览器登录 Cloudflare 并创建隧道；cloudflared 不存在时
  自动从官方 GitHub Releases 下载到 %LOCALAPPDATA%\OrangeDesk\。

  注意：内嵌信令只提供 WebSocket，不托管网页控制端；手机网页端请改用
  scripts\windows\start-signaling.ps1 单独部署信令（它会托管网页端）。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\start-tunnel.ps1 -Hostname desk.example.com
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$Hostname,
  [string]$TunnelName = 'orangedesk',
  [int]$LocalPort = 7480,
  [switch]$NoDownload
)

$ErrorActionPreference = 'Stop'
$cfDir = Join-Path $env:USERPROFILE '.cloudflared'
$installDir = Join-Path $env:LOCALAPPDATA 'OrangeDesk'

function Find-Cloudflared {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($candidate in @(
      (Join-Path $installDir 'cloudflared.exe'),
      "$env:ProgramFiles\cloudflared\cloudflared.exe",
      "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
      (Join-Path $env:LOCALAPPDATA 'Programs\cloudflared\cloudflared.exe')
    )) {
    if (Test-Path $candidate) { return $candidate }
  }
  return $null
}

$cloudflared = Find-Cloudflared
if (-not $cloudflared) {
  if ($NoDownload) {
    Write-Error '未找到 cloudflared.exe，请先安装：https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
    exit 1
  }
  Write-Host '未找到 cloudflared，正在从官方 Releases 下载…'
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  $cloudflared = Join-Path $installDir 'cloudflared.exe'
  Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $cloudflared
}
Write-Host "使用 cloudflared：$cloudflared"

if (-not (Test-Path (Join-Path $cfDir 'cert.pem'))) {
  Write-Host '首次使用：请在浏览器完成 Cloudflare 登录（选择托管域名的账号）。'
  & $cloudflared tunnel login
}

# 创建或复用同名隧道，取其 UUID。
$tunnelId = $null
$createOutput = & $cloudflared tunnel create $TunnelName 2>&1 | Out-String
if ($createOutput -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
  $tunnelId = $Matches[1]
}
if (-not $tunnelId) {
  $listOutput = & $cloudflared tunnel list 2>&1 | Out-String
  if ($listOutput -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
    $tunnelId = $Matches[1]
    Write-Host "隧道 $TunnelName 已存在，复用 UUID $tunnelId"
  }
}
if (-not $tunnelId) {
  Write-Error "无法创建或找到隧道 $TunnelName，请检查 Cloudflare 登录状态后重试"
  exit 1
}

New-Item -ItemType Directory -Force -Path $cfDir | Out-Null
$config = @"
tunnel: $tunnelId
credentials-file: $cfDir\$tunnelId.json

ingress:
  - hostname: $Hostname
    service: http://localhost:$LocalPort
  - service: http_status:404
"@
Set-Content -Path (Join-Path $cfDir 'config.yml') -Value $config -Encoding UTF8
Write-Host "已写入 $cfDir\config.yml（$Hostname -> http://localhost:$LocalPort）"

& $cloudflared tunnel route dns $TunnelName $Hostname
if ($LASTEXITCODE -ne 0) {
  Write-Warning "DNS 路由可能已存在（route dns 失败），请在 Cloudflare 面板确认 $Hostname 已指向隧道"
}

Write-Host ''
Write-Host '=== 异地连接已就绪 ==='
Write-Host "  其他设备信令地址：wss://$Hostname"
Write-Host '  在 Orange Desk「设置 → 信令服务」选「手动填写地址」填入上列地址并应用。'
Write-Host '  画面经信令中继传输，首次连接约等 8 秒直连超时后自动降级，属预期行为。'
Write-Host '  保持本窗口运行；关闭即断开隧道。'
Write-Host ''

& $cloudflared tunnel run $TunnelName
