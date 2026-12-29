// 验证锁屏/登录界面/UAC 可控这条链路：控制台会话探测、输入桌面跟随、SAS、能力位透传。
// 全部跑真实进程与真实信令服务，不做源码文本断言。
import { execFileSync } from 'node:child_process'
import WebSocket from 'ws'
import { SignalingServer } from '../packages/signaling/dist/transport/websocket-server.js'
import { createMessage } from '../packages/shared/dist/index.js'
import {
  ConsoleSessionService,
  deriveSessionCapabilities,
  normalizeProbe,
  parseProbeLine,
} from '../packages/desktop/src/main/services/console-session.ts'
import { WindowsInputBridge } from '../packages/desktop/src/main/services/windows-input-bridge.ts'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

// ---- 1. 探测结果归一化：畸形输入必须退化为保守值而不是抛异常 ----
const malformed = parseProbeLine('{ not json')
record('畸形 JSON 行返回 null', malformed === null)
const normalized = normalizeProbe({ ok: true, ownSessionId: 3 })
record('缺失字段按保守默认值补齐', normalized.consoleSessionId === -1 && normalized.inputDesktop === '')
record('ok 字段只认严格 true', normalizeProbe({ ok: 'true' }).ok === false)

// ---- 2. 真实控制台会话探测 ----
const service = new ConsoleSessionService()
const probe = await service.probe(true)
record('探测脚本在本机跑通', probe.ok === true)
// 用 PowerShell 独立测一次会话 id，交叉验证探测结果不是自说自话。
const psSessionId = Number(
  execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-Process -Id $PID).SessionId'], {
    encoding: 'utf8',
    timeout: 20_000,
  }).trim(),
)
record('本进程会话 id 与系统实测一致', probe.ownSessionId === psSessionId)
record('窗口站名称已取到', probe.windowStation.length > 0)
record('线程桌面名称已取到', probe.threadDesktop.length > 0)
record('控制台会话 id 有效', probe.consoleSessionId >= 0)
record('输入桌面结果自洽', probe.inputDesktopOpenable === (probe.inputDesktop.length > 0))
record('锁定判定与桌面差异一致', probe.locked === (probe.inputDesktopOpenable && !probe.onInputDesktop))
record('SYSTEM 判定为布尔', typeof probe.runAsSystem === 'boolean')
record('SYSTEM 身份蕴含已提升', probe.runAsSystem === false || probe.elevated === true)

const startedAt = Date.now()
const cached = await service.probe()
record('重复探测命中缓存', cached === probe && Date.now() - startedAt < 50)
record('能力位按实测结果推导', service.canReachSecureDesktop === probe.inputDesktopOpenable)
record('服务身份按会话 0 推导', service.runsAsService === (probe.ownSessionId === 0))

// ---- 3. 真实输入桥接：桌面跟随与 SAS ----
const bridge = await WindowsInputBridge.start()
const statusLines = []
bridge.onStatusChanged((status) => statusLines.push({ ...status }))
await new Promise((resolve) => setTimeout(resolve, 1_200))

record('桥接启动后回报输入桌面状态', statusLines.some((item) => item.desktop !== '' || item.desktopError !== ''))
record('桌面状态含桌面名或失败原因', Boolean(statusLines.at(-1)?.desktop || statusLines.at(-1)?.desktopError))

bridge.syncDesktop()
await new Promise((resolve) => setTimeout(resolve, 600))
record('sync-desktop 命令后进程仍存活', bridge.isAlive)

// SAS 改为等待真实回执：返回 Promise<boolean>，断言必须等回执而非固定延时。
const sasOk = await bridge.sendSecureAttentionSequence()
record('SAS 命令后进程仍存活', bridge.isAlive)
record('SAS 结果已回报', statusLines.some((item) => item.sasAvailable !== null))
record('SAS 回执与状态一致', sasOk === bridge.bridgeStatus.sasAvailable)

bridge.send({ t: 'move', x: 10, y: 10 })
bridge.send({ t: 'text', s: 'od' })
await new Promise((resolve) => setTimeout(resolve, 400))
record('注入命令不影响桥接存活', bridge.isAlive)

bridge.stop()
await new Promise((resolve) => setTimeout(resolve, 800))
record('stop 后桥接进程退出', !bridge.isAlive)

// ---- 4. 能力位经真实信令服务透传 ----
const PORT = 7531
const server = new SignalingServer({
  host: '127.0.0.1',
  port: PORT,
  helloTimeout: 5_000,
  heartbeatInterval: 60_000,
  deviceTimeout: 120_000,
  maxConnections: 10,
})

function connect(id, name, capabilities) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}`)
    socket.messages = []
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      socket.messages.push(message)
      if (message.type === 'error') console.log(`[diag] ${id} 收到错误：${message.payload?.message ?? message.payload?.code ?? '未知'}`)
    })
    // 连接被服务端关掉时立即失败并带上已收到的消息，避免只报「等待超时」。
    socket.on('close', (code) => {
      reject(new Error(`${id} 连接被关闭（${code}），已收到：${socket.messages.map((m) => m.type).join(',') || '无'}`))
    })
    socket.once('error', reject)
    socket.once('open', async () => {
      socket.send(
        JSON.stringify(
          createMessage('hello', {
            device: {
              id,
              name,
              platform: 'windows',
              arch: 'x64',
              appVersion: '0.0.0',
              status: 'online',
              lastSeenAt: Date.now(),
              capabilities,
            },
            groupId: 'secure-desktop',
          }),
        )
      )
      resolve(socket)
    })
  })
}

/** 等待指定类型消息：先查已收历史，再挂实时监听。ws 事件给的是原始 Buffer，必须自行解析。 */
const waitFor = (socket, type, timeout = 10_000) =>
  new Promise((resolve, reject) => {
    const existing = socket.messages.find((message) => message.type === type)
    if (existing) {
      resolve(existing)
      return
    }
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `等待 ${type} 超时；readyState=${socket.readyState}，已收到：${socket.messages.map((m) => m.type).join(',') || '无'}`,
          ),
        ),
      timeout,
    )
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.type !== type) return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(message)
    }
    socket.on('message', onMessage)
  })

/** 等待指定设备的上线通知：先查历史消息，再等新消息，避免读到上一台设备的更新。 */
const waitForDeviceOnline = (socket, deviceId, timeout = 4_000) =>
  new Promise((resolve, reject) => {
    const existing = socket.messages.find(
      (message) => message.type === 'device-update' && message.payload?.deviceId === deviceId,
    )
    if (existing) {
      resolve(existing)
      return
    }
    const timer = setTimeout(() => reject(new Error(`等待 ${deviceId} 上线通知超时`)), timeout)
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.type !== 'device-update' || message.payload?.deviceId !== deviceId) return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(message)
    }
    socket.on('message', onMessage)
  })

await server.start()
try {
  const host = await connect(
    'svc-host-1',
    '服务化被控端',
    { remoteControl: true, fileTransfer: true, clipboard: true, unattended: true, service: true, secureDesktop: true },
  )
  console.log('[step] host ack')
  await waitFor(host, 'hello-ack')
  const controller = await connect('svc-ctrl-1', '控制端', {
    remoteControl: true,
    fileTransfer: true,
    clipboard: true,
  })
  console.log('[step] controller ack')
  await waitFor(controller, 'hello-ack')
  const list = await waitFor(controller, 'device-list')
  const found = list.payload.devices.find((device) => device.id === 'svc-host-1')
  record('service 能力位原样透传', found?.capabilities?.service === true)
  record('secureDesktop 能力位原样透传', found?.capabilities?.secureDesktop === true)
  record('unattended 能力位仍正常', found?.capabilities?.unattended === true)

  const plain = await connect('svc-host-2', '旧版被控端', {
    remoteControl: true,
    fileTransfer: true,
    clipboard: true,
  })
  console.log('[step] plain ack')
  await waitFor(plain, 'hello-ack')
  // 直接看服务端广播的这台设备的上线通知：device-list 是注册时的快照，
  // 用它会读到旧客户端上线前的列表。
  const online = await waitForDeviceOnline(controller, 'svc-host-2')
  const legacy = online.payload.device
  record('未上报新能力位的旧客户端不受影响', legacy !== undefined && legacy.capabilities.service === undefined)

  host.close()
  controller.close()
  plain.close()
} finally {
  await server.stop()
}

// ---- 5. 能力位推导：设备身份上报 service / secureDesktop 的唯一来源 ----
record('未探测不上报新能力位', deriveSessionCapabilities(null) === null)

const serviceCaps = deriveSessionCapabilities(
  normalizeProbe({ ok: true, ownSessionId: 0, inputDesktopOpenable: true }),
)
record('服务会话推导 service=true', serviceCaps?.service === true)
record('可开输入桌面推导 secureDesktop=true', serviceCaps?.secureDesktop === true)

const desktopCaps = deriveSessionCapabilities(
  normalizeProbe({ ok: true, ownSessionId: 3, inputDesktopOpenable: false }),
)
record('交互会话推导 service=false', desktopCaps?.service === false)
record('打不开输入桌面推导 secureDesktop=false', desktopCaps?.secureDesktop === false)

const failedCaps = deriveSessionCapabilities(normalizeProbe({ ok: false }))
record(
  '探测失败按保守值上报两个能力位',
  failedCaps?.service === false && failedCaps?.secureDesktop === false,
)

// 服务在线（服务化第一阶段）：系统服务在线时，交互实例也上报「服务常驻」。
const serviceOnlineCaps = deriveSessionCapabilities(
  normalizeProbe({ ok: true, ownSessionId: 3, inputDesktopOpenable: true }),
  true,
)
record('服务在线时交互实例推导 service=true', serviceOnlineCaps?.service === true)
record('服务在线不影响 secureDesktop 推导', serviceOnlineCaps?.secureDesktop === true)

const noServiceCaps = deriveSessionCapabilities(
  normalizeProbe({ ok: true, ownSessionId: 3, inputDesktopOpenable: true }),
  false,
)
record('服务未安装时交互实例推导 service=false', noServiceCaps?.service === false)

const probelessOnline = deriveSessionCapabilities(null, true)
record('未探测时仅按服务在线状态上报能力位', probelessOnline?.service === true && probelessOnline?.secureDesktop === false)

// 与第 2 节的真实探测交叉验证：能力位必须与实测输入桌面结果一致。
const liveCaps = deriveSessionCapabilities(probe)
record(
  '真实探测的能力位与实测一致',
  liveCaps?.secureDesktop === probe.inputDesktopOpenable && liveCaps?.service === (probe.ownSessionId === 0),
)

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length > 0) process.exitCode = 1
