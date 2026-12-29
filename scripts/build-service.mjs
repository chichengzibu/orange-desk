// 用 .NET Framework 自带 csc.exe 编译 Windows 服务程序（无需安装 SDK）。
// 产物：build/orangedesk-service.exe（build/ 已在 .gitignore）。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const sources = [
  join(root, 'packages', 'desktop', 'service', 'OrangeDeskService.cs'),
  join(root, 'packages', 'desktop', 'service', 'PreloginAgent.cs'),
  join(root, 'packages', 'desktop', 'service', 'InputHelper.cs'),
  join(root, 'packages', 'desktop', 'service', 'CaptureHelper.cs'),
]
const outDir = join(root, 'build')
const output = join(outDir, 'orangedesk-service.exe')

const cscCandidates = [
  join(process.env.windir ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(process.env.windir ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
]
const csc = cscCandidates.find((candidate) => existsSync(candidate))
if (!csc) {
  console.error('未找到 .NET Framework csc.exe（仅 Windows 可编译服务程序）')
  process.exit(1)
}

mkdirSync(outDir, { recursive: true })
const result = spawnSync(
  csc,
  [
    '/nologo',
    '/target:exe',
    `/out:${output}`,
    '/reference:System.ServiceProcess.dll',
    '/reference:System.Web.Extensions.dll',
    '/reference:System.Drawing.dll',
    // System.Net.Http.dll：ClientWebSocket（登录前信令客户端）。
    '/reference:System.Net.Http.dll',
    ...sources,
  ],
  { encoding: 'utf8' },
)
process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
if (result.status !== 0) {
  console.error('服务程序编译失败')
  process.exit(result.status ?? 1)
}
console.log(`服务程序已编译：${output}`)
