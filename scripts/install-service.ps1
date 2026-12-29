#Requires -RunAsAdministrator
<#
.SYNOPSIS
  安装 OrangeDeskService（Windows 系统服务）。
  服务以 LocalSystem（SYSTEM）自动启动：控制台用户登录后自动拉起并保活远控代理，
  可代发 Ctrl+Alt+Del；登录前/锁屏时以 SYSTEM 取得控制台用户令牌拉起会话内
  输入助手，实现键鼠注入（Session 0 进程无法直接 SendInput 到用户会话）。
  需要先编译服务程序：npm run build:service（产物 build\orangedesk-service.exe）。
#>
param(
  [string]$ServiceExe = (Join-Path (Split-Path $PSScriptRoot -Parent) 'build\orangedesk-service.exe'),
  [string]$AgentPath = '',
  [string]$SignalingUrl = '',
  [string]$AccessToken = '',
  [string]$GroupId = '',
  [switch]$EnablePrelogin
)

$ErrorActionPreference = 'Stop'
$serviceName = 'OrangeDeskService'

if (-not (Test-Path $ServiceExe)) {
  Write-Error "未找到服务程序：$ServiceExe（请先运行 npm run build:service）"
  exit 1
}

# 未指定代理路径时，按 NSIS 每用户安装的默认位置查找。
if (-not $AgentPath) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\orange-desk\Orange Desk.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Orange Desk\Orange Desk.exe')
  )
  $AgentPath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $AgentPath -or -not (Test-Path $AgentPath)) {
  Write-Error '未找到远控代理程序，请用 -AgentPath <路径> 显式指定 Orange Desk.exe 的位置'
  exit 1
}

# 重复安装：先停掉并删除旧服务，保证 --agent 路径以本次参数为准。
$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  & sc.exe delete $serviceName | Out-Null
  # 等待 SCM 真正移除旧服务，否则随后的 create 会报“已存在”。
  for ($i = 0; $i -lt 20 -and (Get-Service -Name $serviceName -ErrorAction SilentlyContinue); $i++) {
    Start-Sleep -Milliseconds 500
  }
}

$binary = "`"$ServiceExe`" --agent `"$AgentPath`""
# 显式以 LocalSystem（SYSTEM）运行：New-Service 不保证运行账户，SYSTEM 是
# WTSQueryUserToken / CreateProcessAsUser 拉起会话内助手的前提，故用 sc.exe 显式指定。
# sc.exe 要求含参数的 binPath 整体再包一层引号（内层引号转义为 \"),
# 否则任何参数都会报 1639（实机验证）。PowerShell 原生调用会破坏
# 引号嵌套，故经 cmd.exe /c 传入完整命令行。
$escapedBinary = $binary.Replace('"', '\"')
$scCommand = "sc.exe create $serviceName binPath= `"$escapedBinary`" start= auto obj= LocalSystem `"DisplayName=Orange Desk Service`""
& cmd.exe /c $scCommand | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Error "sc.exe create 失败（退出码 $LASTEXITCODE），服务未安装"
  exit 1
}
& sc.exe description $serviceName "Orange Desk 远控代理守护：用户登录后自动拉起并保活代理，可代发 Ctrl+Alt+Del，登录前/锁屏键鼠注入。" | Out-Null

# 异常退出自动重启：10 秒后重试，最多 3 次（覆盖代理被强杀等场景）。
& sc.exe failure $serviceName reset= 86400 actions= restart/10000/restart/10000/restart/10000 | Out-Null

# 登录前看画面配置：服务启动时读取 C:\ProgramData\OrangeDesk\service.json（默认关闭）。
# 仅在显式 -EnablePrelogin 时写入；不启用时保留既有配置，避免重装误删。
if ($EnablePrelogin) {
  if (-not $SignalingUrl) {
    Write-Error '启用登录前看画面需要指定 -SignalingUrl <ws://host:port>'
    exit 1
  }
  $configDir = Join-Path $env:ProgramData 'OrangeDesk'
  New-Item -ItemType Directory -Path $configDir -Force | Out-Null
  $configPath = Join-Path $configDir 'service.json'
  $preloginConfig = [ordered]@{
    signalingUrl = $SignalingUrl
    accessToken  = $AccessToken
    groupId      = $GroupId
    # SCM 模式无控制台：不写 logPath 时 ServiceLog 静默丢弃全部事件，
    # 登录前注册/鉴权/输入助手降级都无从诊断，故一并写入固定路径。
    logPath      = (Join-Path $configDir 'service.log')
    enabled      = $true
  }
  ($preloginConfig | ConvertTo-Json) | Set-Content -Path $configPath -Encoding UTF8
  Write-Host "已写入登录前看画面配置：$configPath"
}

Start-Service -Name $serviceName
# 校验运行账户与启动方式：不是 LocalSystem 就视为安装失败，避免静默降级
# 导致登录前/锁屏注入在部署后才暴露问题。
$installed = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction Stop
if ($installed.StartName -ne 'LocalSystem' -or $installed.StartMode -ne 'Auto') {
  Write-Error "服务账户校验失败：StartName=$($installed.StartName) StartMode=$($installed.StartMode)，期望 LocalSystem / Auto"
  exit 1
}
Write-Host "已安装并启动服务：$serviceName"
Write-Host "  运行账户：LocalSystem (SYSTEM)，启动方式：自动"
Write-Host "  服务程序：$ServiceExe"
Write-Host "  代理程序：$AgentPath"
if ($EnablePrelogin) {
  Write-Host "  登录前看画面：已启用（$SignalingUrl）"
}
Write-Host "卸载请运行 scripts\uninstall-service.ps1（需管理员）。"
