// 验证 Windows 服务化：服务程序可编译、命名管道协议行为正确
// （ping/sas/agent-status/start-agent/stop/capture-frame、快速连发竞态、畸形输入容错、
// 停止后可重新拉起），以及主进程/preload/设置页/安装脚本的接线完整性。
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const serviceExe = join(root, 'build', 'orangedesk-service.exe')
const PIPE_PATH = '\\\\.\\pipe\\orangedesk-svc'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

/** 连接服务管道发送一条命令，读取一行 JSON 响应；超时/错误返回 { error }。 */
function rpc(payload, timeoutMs = 4_000) {
  return new Promise((resolve) => {
    const socket = net.connect(PIPE_PATH)
    let buffer = ''
    const timer = setTimeout(() => {
      socket.destroy()
      resolve({ timeout: true })
    }, timeoutMs)
    socket.on('connect', () => socket.write(typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      clearTimeout(timer)
      socket.destroy()
      try {
        resolve(JSON.parse(buffer.slice(0, newline)))
      } catch {
        resolve({ parseError: buffer })
      }
    })
    socket.on('error', (err) => {
      clearTimeout(timer)
      resolve({ connError: err.code })
    })
  })
}

/** 启动控制台模式服务进程；返回进程与等待管道就绪的 promise。 */
function startService() {
  const child = spawn(serviceExe, ['--console'], { windowsHide: true, stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  return { child, exited }
}

/** 重试 ping 直到服务就绪；最多约 5 秒。 */
async function waitForService() {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const response = await rpc({ cmd: 'ping' }, 1_000)
    if (response && response.ok === true) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
}

let child = null
let exited = null
try {
  // ---- 1. 编译：csc.exe 必须能从源码产出服务程序 ----
  const build = spawnSync(process.execPath, [join(root, 'scripts', 'build-service.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  record('服务程序编译成功', build.status === 0)

  // ---- 2. 管道协议真实行为 ----
  const service = startService()
  child = service.child
  exited = service.exited
  record('控制台模式服务启动后管道可连接', await waitForService())

  const ping = await rpc({ cmd: 'ping' })
  record(
    'ping 返回服务标识与控制台会话信息',
    ping.ok === true &&
      ping.service === true &&
      typeof ping.version === 'string' &&
      typeof ping.pid === 'number' &&
      typeof ping.consoleSessionId === 'number' &&
      typeof ping.consoleUser === 'string',
  )

  // 竞态回归：连续快速 ping 不允许因管道实例重建而丢响应。
  const rapid = await Promise.all(Array.from({ length: 5 }, () => rpc({ cmd: 'ping' })))
  record('连续 5 次快速 ping 全部成功', rapid.every((item) => item && item.ok === true))

  const sas = await rpc({ cmd: 'sas' })
  record('sas 返回结构化响应（本环境不判定安全桌面结果）', sas && typeof sas.ok === 'boolean')

  const agentStatus = await rpc({ cmd: 'agent-status' })
  record(
    'agent-status 返回运行状态与 pid',
    agentStatus.ok === true && typeof agentStatus.running === 'boolean' && typeof agentStatus.pid === 'number',
  )

  const startUnconfigured = await rpc({ cmd: 'start-agent' })
  record(
    'start-agent 未配置代理路径时返回结构化错误',
    startUnconfigured.ok === false && typeof startUnconfigured.error === 'string',
  )

  const bogus = await rpc({ cmd: 'bogus' })
  record('未知命令返回错误说明', bogus.ok === false && typeof bogus.error === 'string')

  const malformed = await rpc('{ 这不是 JSON\n')
  record('畸形 JSON 行返回 ok:false 而不是断连', malformed && malformed.ok === false)

  const afterMalformed = await rpc({ cmd: 'ping' })
  record('畸形输入后管道仍可继续使用', afterMalformed.ok === true)

  // ---- 服务侧采集通道（登录前画面通道第一步）：GDI 显示级抓取物理屏幕 ----
  const capture = await rpc({ cmd: 'capture-frame' }, 15_000)
  if (capture && capture.ok === true) {
    const jpeg = Buffer.from(String(capture.jpeg ?? ''), 'base64')
    record(
      'capture-frame 返回完整 JPEG 帧（SOI/EOI 与尺寸齐全）',
      jpeg.length > 1_000 &&
        jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff &&
        jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9 &&
        typeof capture.width === 'number' && capture.width > 0 &&
        typeof capture.height === 'number' && capture.height > 0,
    )
  } else {
    // 无物理屏/无头 CI/沙箱限制显示访问时，必须返回结构化错误，而不是崩溃或挂起。
    record(
      'capture-frame 在采集不可用时返回结构化错误（无物理屏/沙箱限制）',
      capture && capture.ok === false && typeof capture.error === 'string',
    )
  }
  const captureAgain = await rpc({ cmd: 'capture-frame' }, 15_000)
  record(
    'capture-frame 可重复调用且结果一致',
    captureAgain &&
      captureAgain.ok === capture.ok &&
      (capture.ok === false ||
        (typeof captureAgain.jpeg === 'string' && captureAgain.jpeg.length > 0 &&
          typeof captureAgain.width === 'number' && captureAgain.width > 0)),
  )

  const stop = await rpc({ cmd: 'stop' })
  record('stop 返回 ok:true', stop.ok === true)
  const exitCode = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 3_000)),
  ])
  record('stop 后进程在 3 秒内退出', exitCode !== 'timeout')
  child = null

  // 停止后重新拉起：管道实例必须能再次创建（重叠创建回归）。
  const restarted = startService()
  child = restarted.child
  exited = restarted.exited
  record('stop 后重新启动服务管道可用', await waitForService())
  await rpc({ cmd: 'stop' })
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))])
  child = null
} finally {
  if (child && child.exitCode === null) child.kill()
}

// ---- 3. 接线完整性：安装/卸载脚本、主进程、preload、设置页、文案 ----
const readSource = async (relative) => readFile(join(root, relative), 'utf8')

const installScript = await readSource('scripts/install-service.ps1')
record(
  'install-service.ps1 以 LocalSystem（SYSTEM）注册自动启动服务',
  installScript.includes('#Requires -RunAsAdministrator') &&
    installScript.includes('sc.exe create') &&
    installScript.includes('obj= LocalSystem') &&
    installScript.includes('start= auto') &&
    installScript.includes('OrangeDeskService') &&
    installScript.includes('--agent') &&
    !installScript.includes('New-Service -Name') &&
    installScript.includes("StartName -ne 'LocalSystem'"),
)
record('install-service.ps1 配置异常退出自动重启', installScript.includes('sc.exe failure'))

const inputHelperSource = await readSource('packages/desktop/service/InputHelper.cs')
record(
  '输入助手以控制台用户令牌注入并经管道转发',
  inputHelperSource.includes('WTSQueryUserToken') &&
    inputHelperSource.includes('CreateProcessAsUser') &&
    inputHelperSource.includes('OpenInputDesktop') &&
    inputHelperSource.includes('SendInput') &&
    inputHelperSource.includes('orangedesk-input') &&
    inputHelperSource.includes('ResolveVirtualKey'),
)
record(
  '登录前代理转发 kind:input 给输入助手（降级不影响 SAS）',
  (await readSource('packages/desktop/service/PreloginAgent.cs')).includes('HandleInput') &&
    (await readSource('packages/desktop/service/PreloginAgent.cs')).includes('inputChannel'),
)
record('build-service 编译输入助手', (await readSource('scripts/build-service.mjs')).includes('InputHelper.cs'))

const uninstallScript = await readSource('scripts/uninstall-service.ps1')
record(
  'uninstall-service.ps1 要求管理员并删除服务',
  uninstallScript.includes('#Requires -RunAsAdministrator') &&
    uninstallScript.includes('sc.exe delete') &&
    uninstallScript.includes('Stop-Service'),
)

const serviceSource = await readSource('packages/desktop/service/OrangeDeskService.cs')
record(
  '服务源码以交互用户令牌拉起代理',
  serviceSource.includes('WTSQueryUserToken') &&
    serviceSource.includes('CreateProcessAsUser') &&
    serviceSource.includes('WinSta0'),
)
record(
  '服务源码含 capture-frame 命令与 GDI 采集实现',
  serviceSource.includes('capture-frame') &&
    serviceSource.includes('CreateDC') &&
    serviceSource.includes('CreateDIBSection') &&
    serviceSource.includes('BitBlt'),
)

const bridgeSource = await readSource('packages/desktop/src/main/services/service-bridge.ts')
record('service-bridge 使用服务命名管道路径', bridgeSource.includes('orangedesk-svc'))

const mainIpc = await readSource('packages/desktop/src/main/ipc.ts')
record(
  '主进程注册 ServiceStatus 处理器',
  mainIpc.includes('IpcChannel.ServiceStatus') && mainIpc.includes('ServiceStatusInfo'),
)
record(
  '主进程 SAS 优先经服务代发、不可用时回退本地输入桥',
  mainIpc.includes('service.sendSas()') &&
    mainIpc.indexOf('viaService') < mainIpc.indexOf('injector.sendSecureAttentionSequence()'),
)

const mainIndex = await readSource('packages/desktop/src/main/index.ts')
record(
  '主进程入口注入 ServiceBridge',
  mainIndex.includes('new ServiceBridge()') && mainIndex.includes('service, remoteFs }'),
)

const identitySource = await readSource('packages/desktop/src/main/services/device-identity.ts')
record(
  '设备身份接入服务在线探测（service 能力位上报服务常驻）',
  identitySource.includes('serviceOnline') && mainIndex.includes('serviceOnline:'),
)

const preloadSource = await readSource('packages/desktop/src/preload/index.ts')
record('preload 暴露 service.status', preloadSource.includes('IpcChannel.ServiceStatus'))

const settingsView = await readSource('packages/desktop/src/renderer/views/SettingsView.vue')
record('设置页展示系统服务状态', settingsView.includes('api.service.status()') && settingsView.includes('svcStatusLabel'))

const zhCN = await readSource('packages/desktop/src/renderer/i18n/zh-CN.ts')
const en = await readSource('packages/desktop/src/renderer/i18n/en.ts')
record(
  '中英文文案包含服务状态键',
  ['settings.svcStatusLabel', 'settings.svcNotInstalled', 'settings.svcInstalled'].every(
    (key) => zhCN.includes(`'${key}'`) && en.includes(`'${key}'`),
  ),
)

const buildScript = await readSource('scripts/build-service.mjs')
record('build-service 使用 .NET Framework csc 编译', buildScript.includes('csc.exe'))
record('build-service 引用 System.Drawing（JPEG 编码）', buildScript.includes('System.Drawing.dll'))

const pkg = JSON.parse(await readSource('package.json'))
record('verify 链包含服务验证脚本', (pkg.scripts.verify ?? '').includes('verify-service.mjs'))

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length > 0) process.exitCode = 1
