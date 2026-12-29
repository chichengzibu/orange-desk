#Requires -RunAsAdministrator
<#
.SYNOPSIS
  卸载 OrangeDeskService（Windows 系统服务）。
#>
param(
  [string]$ServiceName = 'OrangeDeskService'
)

$ErrorActionPreference = 'Stop'

$service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $service) {
  Write-Host "服务未安装：$ServiceName"
  exit 0
}

Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
& sc.exe delete $ServiceName | Out-Null
# 删除登录前看画面配置（install-service.ps1 -EnablePrelogin 写入），避免卸载后残留。
$preloginConfig = Join-Path $env:ProgramData 'OrangeDesk\service.json'
if (Test-Path $preloginConfig) {
  Remove-Item -LiteralPath $preloginConfig -Force -ErrorAction SilentlyContinue
  Write-Host "已删除登录前看画面配置：$preloginConfig"
}
Write-Host "已停止并删除服务：$ServiceName"
