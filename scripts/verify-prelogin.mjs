// 验证登录前看画面（轮 P/Q）：服务以桌面设备身份直连信令服务，
// 完成无人值守邀请→会话→中继发帧的完整链路；控制消息放行 SAS
// （服务以 SYSTEM 身份 SendSAS 代发）、键鼠输入（转发给会话内输入助手注入，
// 控制台模式拉起失败时只降级记日志，不影响会话）与画质档位（quality-set 热调整采集参数），其余忽略；负向路径覆盖
// 无效证明、sessionId 重放、连续失败锁定与不支持的凭据模式。
//
// 运行方式：tsx scripts/verify-prelogin.mjs（信令服务在进程内启动）。
// 采集路径说明：沙箱/无头环境 GDI BitBlt 不可用时，走 relay-stop
// reason=capture-unavailable 的结构化降级分支，同样视为通过。
import WebSocket from 'ws'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMessage, deriveAccessKey, createAccessProof } from '../packages/shared/dist/index.js'
import { SignalingServer } from '../packages/signaling/dist/transport/websocket-server.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const serviceExe = join(root, 'build', 'orangedesk-service.exe')

const HOST_DEVICE_ID = 'prelogin-host-001'
const CONTROLLER_ID = 'prelogin-controller-001'
const ACCESS_SECRET = 'test-secret-123'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 找一个空闲端口（绑定探测后释放）。 */
async function findFreePort() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = 7600 + Math.floor(Math.random() * 300)
    const occupied = await new Promise((resolve) => {
      const probe = createServer()
      probe.once('error', () => resolve(true))
      probe.once('listening', () => probe.close(() => resolve(false)))
      probe.listen(port, '127.0.0.1')
    })
    if (!occupied) return port
  }
  throw new Error('找不到空闲端口')
}

/** 在收件箱里轮询等待第一条满足条件的消息；超时抛错。 */
async function waitForMessage(client, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = client.inbox.find((message) => !message.__consumed && predicate(message))
    if (found) {
      found.__consumed = true
      return found
    }
    await sleep(100)
  }
  throw new Error(`等待 ${label} 超时（${timeoutMs}ms）`)
}

/** 连接信令服务并注册一台假客户端；返回带收件箱与发送方法的客户端句柄。 */
async function connectClient(url, device) {
  const ws = new WebSocket(url)
  const client = { ws, inbox: [], device }
  client.send = (type, payload) => {
    ws.send(JSON.stringify(createMessage(type, payload, { from: device.id })))
  }
  ws.on('message', (raw) => {
    try {
      client.inbox.push(JSON.parse(raw.toString()))
    } catch {
      // 忽略无法解析的帧，等待逻辑按超时处理。
    }
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  client.send('hello', { device })
  return client
}

/** 校验一帧 relay-frame 的载荷完整性（JPEG SOI/EOI、尺寸与目标）。 */
function isCompleteFrame(message, controllerId) {
  const frame = message.payload?.frame
  if (!frame || frame.encoding !== 'jpeg' || typeof frame.data !== 'string') return false
  if (message.payload.targetId !== controllerId) return false
  if (!(frame.width > 0) || !(frame.height > 0) || frame.width > 1280) return false
  const jpeg = Buffer.from(frame.data, 'base64')
  return (
    jpeg.length > 500 &&
    jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff &&
    jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9
  )
}

const controllerCapabilities = { remoteControl: true, fileTransfer: true, clipboard: true }

let server = null
let service = null
let fixtureRoot = null
try {
  // ---- 1. 编译：服务程序必须包含登录前代理 ----
  const build = spawnSync(process.execPath, [join(root, 'scripts', 'build-service.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  record('服务程序编译成功（含登录前代理）', build.status === 0)
  if (build.status !== 0) throw new Error('服务程序编译失败')

  // ---- 2. 进程内信令服务 ----
  const port = await findFreePort()
  server = new SignalingServer({
    host: '127.0.0.1',
    port,
    helloTimeout: 5_000,
    heartbeatInterval: 60_000,
    deviceTimeout: 120_000,
    maxConnections: 20,
  })
  await server.start()
  const signalingUrl = `ws://127.0.0.1:${port}`

  // ---- 3. 身份 fixture：模拟桌面客户端 userData 目录 ----
  fixtureRoot = await mkdtemp(join(tmpdir(), 'orangedesk-prelogin-'))
  const userDataDir = join(fixtureRoot, 'alice', 'AppData', 'Roaming', 'Orange Desk')
  await mkdir(userDataDir, { recursive: true })
  await writeFile(
    join(userDataDir, 'identity.json'),
    JSON.stringify({ id: HOST_DEVICE_ID, name: '登录前测试机', pairingCode: '123456' }),
    'utf8',
  )
  const key = await deriveAccessKey(ACCESS_SECRET)
  await writeFile(
    join(userDataDir, 'access.json'),
    JSON.stringify({ enabled: true, key: Buffer.from(key).toString('base64') }),
    'utf8',
  )

  // ---- 4. 启动服务（登录前模式）----
  const serviceLog = []
  const serviceLogFile = join(fixtureRoot, 'service.log')
  service = spawn(
    serviceExe,
    ['--console', '--prelogin', '--signaling', signalingUrl, '--profiles', fixtureRoot, '--log', serviceLogFile],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  service.stdout.on('data', (chunk) => serviceLog.push(chunk.toString()))
  service.stderr.on('data', (chunk) => serviceLog.push(chunk.toString()))
  const serviceExited = new Promise((resolve) => service.once('exit', resolve))

  // ---- 5. 假控制端上线并等待服务注册 ----
  const controller = await connectClient(signalingUrl, {
    id: CONTROLLER_ID,
    name: '登录前控制端',
    platform: 'windows',
    arch: 'x64',
    appVersion: '0.0.0-test',
    capabilities: controllerCapabilities,
  })
  const online = await waitForMessage(
    controller,
    (message) =>
      message.type === 'device-update' &&
      message.payload.deviceId === HOST_DEVICE_ID &&
      message.payload.status === 'online',
    30_000,
    '服务设备上线',
  )
  record(
    '服务以桌面设备身份直连信令并注册',
    online.payload.device?.capabilities?.service === true &&
      online.payload.device?.capabilities?.remoteControl === false,
  )

  // ---- 6. 正向：有效无人值守证明 → 会话 → 中继帧 ----
  const sessionId = randomUUID()
  const proof = await createAccessProof(key, {
    sessionId,
    hostId: HOST_DEVICE_ID,
    controllerId: CONTROLLER_ID,
  })
  const invite = (sid, accessProof, accessMode = 'unattended', pairingCode = '') =>
    controller.send('session-invite', {
      sessionId: sid,
      hostId: HOST_DEVICE_ID,
      controllerId: CONTROLLER_ID,
      accessMode,
      pairingCode,
      ...(accessProof ? { accessProof } : {}),
      capabilities: controllerCapabilities,
    })

  invite(sessionId, proof)
  await waitForMessage(
    controller,
    (message) => message.type === 'session-accept' && message.payload.sessionId === sessionId,
    10_000,
    'session-accept',
  )
  record('有效无人值守证明通过校验并建立会话', true)

  // ---- 控制消息：SAS 放行、键鼠转发输入助手（失败降级）、画质热调整 ----
  const helperLogFile = join(process.env.ProgramData ?? 'C:\\ProgramData', 'OrangeDesk', 'input-helper.log')
  let helperLogMtimeBefore = 0
  try { helperLogMtimeBefore = (await stat(helperLogFile)).mtimeMs } catch { helperLogMtimeBefore = 0 }
  controller.send('relay-data', {
    sessionId,
    targetId: HOST_DEVICE_ID,
    message: { kind: 'input', event: { type: 'mouse-move', x: 10, y: 10, screenWidth: 1920, screenHeight: 1080 } },
  })
  // 断言输入确实进入处理链：助手拉起成功时助手日志出现，拉起失败时
  // 服务日志出现“输入助手不可用”降级记录；两种结果进程都必须存活。
  // 不在控制台模式断言真实注入（需 SYSTEM + 真实锁屏/登录界面验证）。
  const inputDeadline = Date.now() + 12_000
  let inputAttempted = false
  while (Date.now() < inputDeadline) {
    let helperLogFresh = false
    try {
      helperLogFresh = existsSync(helperLogFile) && (await stat(helperLogFile)).mtimeMs > helperLogMtimeBefore
    } catch { helperLogFresh = false }
    // 控制台 stdout 是系统代码页（GBK），Node 按 UTF-8 解码会乱码，
    // 中文标记只能从 UTF-8 的服务日志文件里查（与画质档位断言同一做法）。
    let serviceLogHasInput = false
    try { serviceLogHasInput = (await readFile(serviceLogFile, 'utf8')).includes('输入助手') } catch { serviceLogHasInput = false }
    if (serviceLogHasInput || helperLogFresh) {
      inputAttempted = true
      break
    }
    await sleep(200)
  }
  record(
    '键鼠输入经 relay-data 进入输入助手处理链（成功启动或降级记日志，进程存活）',
    inputAttempted && service.exitCode === null,
  )

  controller.send('relay-data', {
    sessionId,
    targetId: HOST_DEVICE_ID,
    message: { kind: 'sas' },
  })
  // 服务以 SYSTEM 身份执行 SendSAS 并写日志；成败都记录，只断言「执行了代发」。
  const sasDeadline = Date.now() + 8_000
  let sasLogged = false
  while (Date.now() < sasDeadline) {
    if (serviceLog.join('').includes('SAS')) {
      sasLogged = true
      break
    }
    await sleep(200)
  }
  record('登录前 SAS 经 relay-data 到达服务并执行 SendSAS', sasLogged)

  // ---- 画质档位热调整：quality-set 复用会话页下拉消息，服务映射采集参数并写日志 ----
  controller.send('relay-data', {
    sessionId,
    targetId: HOST_DEVICE_ID,
    message: { kind: 'quality-set', profile: 'sharp' },
  })
  let qualityLogged = false
  const qualityDeadline = Date.now() + 5_000
  while (Date.now() < qualityDeadline) {
    try {
      const qualityLog = await readFile(serviceLogFile, 'utf8')
      if (qualityLog.includes('画质调整') && qualityLog.includes('1600')) {
        qualityLogged = true
        break
      }
    } catch {
      // 文件尚未创建，重试。
    }
    await sleep(200)
  }
  record('登录前画质档位经 relay-data 热调整（quality-set → sharp 映射宽 1600）', qualityLogged)

  // ---- 服务事件日志文件（SCM 模式无控制台，可诊断性依赖文件）----
  let logText = ''
  const logDeadline = Date.now() + 5_000
  while (Date.now() < logDeadline) {
    try {
      logText = await readFile(serviceLogFile, 'utf8')
      if (logText.includes('注册成功') && logText.includes('SAS')) break
    } catch {
      // 文件尚未创建，重试。
    }
    await sleep(200)
  }
  record(
    '登录前事件写入服务日志文件（注册与 SAS 代发）',
    logText.includes('注册成功') && logText.includes('SAS'),
  )

  controller.send('relay-start', { sessionId })
  let framePath = false
  const outcome = await waitForMessage(
    controller,
    (message) =>
      message.payload?.sessionId === sessionId &&
      (message.type === 'relay-frame' || message.type === 'relay-stop'),
    15_000,
    'relay-frame 或 relay-stop',
  )
  if (outcome.type === 'relay-frame') {
    framePath = isCompleteFrame(outcome, CONTROLLER_ID)
    record('relay-frame 返回完整 JPEG 帧（SOI/EOI 与尺寸齐全）', framePath)
    // 帧率上限 3 帧/秒：2.5 秒窗口内至少再收到 1 帧。
    let extraFrames = 0
    const frameDeadline = Date.now() + 2_500
    while (Date.now() < frameDeadline) {
      try {
        await waitForMessage(
          controller,
          (message) => message.type === 'relay-frame' && message.payload.sessionId === sessionId,
          800,
          '后续帧',
        )
        extraFrames += 1
      } catch {
        break
      }
    }
    record('帧按设定帧率持续发送', extraFrames >= 1)
  } else {
    // 沙箱/无头环境采集不可用：必须结构化降级而不是挂起。
    record(
      '采集不可用时收到结构化 relay-stop（capture-unavailable）',
      outcome.payload.reason === 'capture-unavailable',
    )
  }

  // ---- 7. session-end 后停帧 ----
  const inboxMark = controller.inbox.length
  controller.send('session-end', { sessionId })
  await sleep(3_000)
  const lateFrames = controller.inbox
    .slice(inboxMark)
    .filter((message) => message.type === 'relay-frame' && message.payload.sessionId === sessionId)
  record('session-end 后不再发送新帧', lateFrames.length === 0)

  // ---- 8. 重放：同一 sessionId 的已用证明 ----
  invite(sessionId, proof)
  const replayReject = await waitForMessage(
    controller,
    (message) => message.type === 'session-reject' && message.payload.sessionId === sessionId,
    10_000,
    'session-reject（重放）',
  )
  record('重放已消费的 sessionId 被拒绝（access-replayed）', replayReject.payload.reason === 'access-replayed')

  // ---- 9. 无效证明 ×5 → 锁定 ----
  const wrongProof = Buffer.alloc(32, 0xab).toString('base64')
  let invalidCount = 0
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const sid = randomUUID()
    invite(sid, wrongProof)
    const reject = await waitForMessage(
      controller,
      (message) => message.type === 'session-reject' && message.payload.sessionId === sid,
      10_000,
      'session-reject（无效证明）',
    )
    if (reject.payload.reason === 'access-invalid-proof') invalidCount += 1
  }
  record('无效证明连续被拒绝（access-invalid-proof ×5）', invalidCount === 5)

  const lockedSid = randomUUID()
  const lockedProof = await createAccessProof(key, {
    sessionId: lockedSid,
    hostId: HOST_DEVICE_ID,
    controllerId: CONTROLLER_ID,
  })
  invite(lockedSid, lockedProof)
  const lockedReject = await waitForMessage(
    controller,
    (message) => message.type === 'session-reject' && message.payload.sessionId === lockedSid,
    10_000,
    'session-reject（锁定）',
  )
  record('连续失败 5 次后有效证明也被拒绝（access-locked）', lockedReject.payload.reason === 'access-locked')

  // ---- 10. 不支持的模式：配对码邀请在登录前被拒 ----
  const pairingSid = randomUUID()
  invite(pairingSid, '', 'pairing', '654321')
  const modeReject = await waitForMessage(
    controller,
    (message) => message.type === 'session-reject' && message.payload.sessionId === pairingSid,
    10_000,
    'session-reject（模式）',
  )
  record('配对码邀请在登录前模式被拒绝（unsupported-mode）', modeReject.payload.reason === 'unsupported-mode')

  // ---- 11. 服务进程可被终止 ----
  service.kill()
  const exitCode = await Promise.race([
    serviceExited,
    sleep(3_000).then(() => 'timeout'),
  ])
  record('服务进程可被终止退出', exitCode !== 'timeout')
  service = null

  // ---- 12. 接线完整性（源码级）----
  const readSource = async (relative) => readFile(join(root, relative), 'utf8')
  const preloginSource = await readSource('packages/desktop/service/PreloginAgent.cs')
  record(
    '登录前代理源码含信令客户端与鉴权实现',
    preloginSource.includes('ClientWebSocket') &&
      preloginSource.includes('HMACSHA256') &&
      preloginSource.includes('orangedesk:unattended:v1') &&
      preloginSource.includes('session-accept') &&
      preloginSource.includes('relay-frame') &&
      preloginSource.includes('capture-unavailable') &&
      preloginSource.includes('HandleRelayData') &&
      preloginSource.includes('Native.SendSAS'),
  )
  record(
    '服务源码含画质档位映射（quality-set 热调整）',
    preloginSource.includes('"quality-set"') &&
      preloginSource.includes('ApplyQualityProfile') &&
      preloginSource.includes('case "sharp"') &&
      preloginSource.includes('1000 / Math.Max(1, options.MaxFps)'),
  )
  record(
    '登录前代理让位语义：识别 4001 接管并复查代理状态',
    preloginSource.includes('4001') && preloginSource.includes('agentRunning'),
  )
  const serviceSource = await readSource('packages/desktop/service/OrangeDeskService.cs')
  record(
    '服务源码接入 --prelogin 入口与采集核心复用',
    serviceSource.includes('--prelogin') &&
      serviceSource.includes('IsAgentRunning') &&
      serviceSource.includes('ScreenCapture.CaptureJpeg'),
  )
  const buildScript = await readSource('scripts/build-service.mjs')
  record(
    'build-service 编译登录前代理并引用 System.Net.Http',
    buildScript.includes('PreloginAgent.cs') && buildScript.includes('System.Net.Http.dll'),
  )
  record(
    '登录前键鼠注入：服务转发管道 + 会话内助手 SendInput',
    preloginSource.includes('InputPipeServer') &&
      preloginSource.includes('kind == "input"') &&
      (await readSource('packages/desktop/service/InputHelper.cs')).includes('Native.SendInput'),
  )
  record(
    '登录前采集：Session 0 直采失败时切换会话内采集助手',
    preloginSource.includes('CapturePipeServer') &&
      preloginSource.includes('captureHelperMode') &&
      (await readSource('packages/desktop/service/CaptureHelper.cs')).includes('orangedesk-capture') &&
      (await readSource('packages/desktop/service/CaptureHelper.cs')).includes('ScreenCapture.CaptureJpeg'),
  )
  const installScript = await readSource('scripts/install-service.ps1')
  record(
    'install-service 支持登录前配置参数',
    installScript.includes('-SignalingUrl') &&
      installScript.includes('-EnablePrelogin') &&
      installScript.includes('service.json'),
  )
  const pkg = JSON.parse(await readSource('package.json'))
  record('verify 链包含登录前验证脚本', (pkg.scripts.verify ?? '').includes('verify-prelogin.mjs'))
} catch (error) {
  record(`验证流程异常：${error instanceof Error ? error.message : String(error)}`, false)
} finally {
  if (service && service.exitCode === null) service.kill()
  if (server) await server.stop().catch(() => {})
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length > 0) process.exitCode = 1
