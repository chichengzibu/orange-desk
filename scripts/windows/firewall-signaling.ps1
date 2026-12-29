#Requires -RunAsAdministrator
<#
.SYNOPSIS
  为 Orange Desk 信令服务放行 Windows 防火墙入站 TCP 7480（局域网互联必需）。
.DESCRIPTION
  无管理员权限时 Windows 防火墙默认拦截入站连接，另一台电脑/手机填了
  局域网 IP 也连不上信令服务。本脚本幂等添加规则；-Remove 移除规则。
  只放行 TCP 7480（信令 + 网页控制端静态托管），不放行 UDP：
  P2P 打洞走 STUN，失败后自动降级到信令中继，UDP 不需要对公网开放。
#>
param(
  [int]$Port = 7480,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$ruleName = "Orange Desk Signaling $Port"

if ($Remove) {
  Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule
  Write-Host "已移除防火墙规则：$ruleName"
  exit 0
}

if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
    -Protocol TCP -LocalPort $Port -Profile Private, Domain | Out-Null
  Write-Host "已添加防火墙规则：$ruleName（TCP $Port 入站）"
} else {
  Write-Host "防火墙规则已存在：$ruleName"
}
