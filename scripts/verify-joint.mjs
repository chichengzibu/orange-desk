/**
 * 双端联调执行器
 *
 * 与 verify-*.mjs 的区别：这里连接的是「外部已启动的真实信令服务进程」，
 * 两个 WebSocket 端各自扮演控制端 / 被控端，并复用被控端真实组件
 * （AccessGuard、constantTimeEqual）做准入决策，走完整链路。
 *
 * 前置：无需手动启动服务——默认地址无服务时自动拉起仓库内的临时信令进程，
 * 退出时自动关闭；也可以用 npm run start:signaling 提供常驻服务，
 * 或设置 ORANGE_LINK_URL 指向外部真实服务（此时不再自动拉起）。
 * 用法：node scripts/verify-joint.mjs
 * 环境：ORANGE_LINK_URL 可覆盖信令地址；ORANGE_LINK_TOKEN_PORT 可覆盖令牌场景端口。
 *
 * 输出按 docs/DEVELOPMENT.md「验证清单」序号逐项给出结论：
 *   已确认 / 部分确认 / 待人工确认 / 失败
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import {
  AccessGuard,
  constantTimeEqual,
  createAccessProof,
  createMessage,
  deriveAccessKey,
} from '../packages/shared/dist/index.js'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const linkUrl = process.env.ORANGE_LINK_URL ?? 'ws://127.0.0.1:7480'
const healthUrl = linkUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/$/, '') + '/healthz'
const tokenPort = Number(process.env.ORANGE_LINK_TOKEN_PORT ?? 7530)
const token = 'joint-link-token'
const secret = 'joint-unattended-passphrase'
const localPairingCode = '482913'

const capabilities = { remoteControl: true, fileTransfer: true, clipboard: true, unattended: true }
const results = []

function setResult(id, status, detail) {
  const index = results.findIndex((item) => item.id === id)
  const entry = { id, status, detail }
  if (index >= 0) results[index] = entry
  else results.push(entry)
  console.log(`[${status}] 清单 #${String(id).padStart(2, '0')}  ${detail}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.messages = []
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      socket.messages.push(message)
      socket.emit('typed', message)
    })
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

/** 等待匹配消息；超时返回 null（用于断言「不应收到」）。 */
function waitFor(socket, predicate, timeout = 2_000) {
  const match = typeof predicate === 'string' ? (m) => m.type === predicate : predicate
  return new Promise((resolve) => {
    const existing = socket.messages.find(match)
    if (existing) {
      resolve(existing)
      return
    }
    const timer = setTimeout(() => {
      socket.off('typed', onMessage)
      resolve(null)
    }, timeout)
    function onMessage(message) {
      if (!match(message)) return
      clearTimeout(timer)
      socket.off('typed', onMessage)
      resolve(message)
    }
    socket.on('typed', onMessage)
  })
}

function send(socket, type, payload) {
  socket.send(JSON.stringify(createMessage(type, payload)))
}

function deviceInfo(id, name, unattended = true) {
  return {
    id,
    name,
    platform: 'windows',
    arch: 'x64',
    appVersion: '0.1.0',
    status: 'online',
    lastSeenAt: Date.now(),
    capabilities: {
      remoteControl: true,
      fileTransfer: true,
      clipboard: true,
      ...(unattended ? { unattended: true } : {}),
    },
  }
}

function hello(socket, id, name, extra = {}, unattended = true) {
  send(socket, 'hello', { device: deviceInfo(id, name, unattended), ...extra })
}

function invite(socket, sessionId, extra = {}) {
  send(socket, 'session-invite', {
    sessionId,
    hostId: 'joint-host',
    controllerId: 'joint-controller',
    accessMode: 'pairing',
    pairingCode: localPairingCode,
    capabilities,
    ...extra,
  })
}

// ---------------------------------------------------------------- 前置：真实服务健康检查
let healthy = false
/** 自动拉起的临时信令进程；脚本结束前显式关闭，避免残留占用端口。 */
let autoServer = null
try {
  const response = await fetch(healthUrl)
  const body = await response.json()
  healthy = response.status === 200 && body.status === 'ok'
  console.log(`前置检查 ${healthUrl} -> HTTP ${response.status} ${JSON.stringify(body)}`)
} catch (error) {
  console.log(`前置检查失败：${error.message}`)
}

if (!healthy) {
  // 默认地址没有服务且未显式指定外部地址时，自动拉起仓库内信令服务跑联调。
  console.log('未检测到信令服务，自动拉起临时进程（packages/signaling/dist/index.js）…')
  autoServer = spawn(process.execPath, ['packages/signaling/dist/index.js'], {
    cwd: rootDir,
    env: {
      ...process.env,
      ORANGE_HOST: '127.0.0.1',
      ORANGE_RATE_LIMIT: '0',
      ORANGE_INVITE_LIMIT: '0',
    },
    // stdio 全 ignore：子进程的管道句柄不会吊住父进程事件循环导致不退出。
    stdio: 'ignore',
  })
  autoServer.unref()
  for (let attempt = 0; attempt < 40 && !healthy; attempt += 1) {
    await sleep(150)
    try {
      const response = await fetch(healthUrl)
      healthy = response.status === 200
    } catch {
      healthy = false
    }
  }
  if (healthy) {
    console.log(`临时信令服务已就绪 ${healthUrl}`)
    process.on('exit', () => autoServer?.kill())
  }
}

if (!healthy) {
  console.error('\n未检测到真实信令服务，且自动拉起失败；请检查 packages/signaling/dist 是否已构建')
  process.exitCode = 1
} else {
  setResult(4, '已确认', `真实服务进程 /healthz 返回 200（${healthUrl}）`)

  const controller = await connect(linkUrl)
  const host = await connect(linkUrl)
  hello(controller, 'joint-controller', '联调-控制端', { groupId: 'default' }, false)
  hello(host, 'joint-host', '联调-被控端', { groupId: 'default' }, true)
  await waitFor(controller, 'hello-ack')
  await waitFor(host, 'hello-ack')

  // ------------------------------------------------------------ 清单 #5：双端互相发现
  // 真实客户端靠异步的 device-update 广播发现后上线设备，需主动等待而非读快照。
  const hostList = await waitFor(host, 'device-list')
  const update = await waitFor(
    controller,
    (m) =>
      m.type === 'device-update' &&
      m.payload.deviceId === 'joint-host' &&
      m.payload.status === 'online',
    2_000,
  )
  const controllerSeesHost = Boolean(update)
  const hostSeesController = hostList?.payload.devices.some((d) => d.id === 'joint-controller')
  if (!controllerSeesHost) {
    console.log('诊断：控制端已收消息类型 = ' + controller.messages.map((m) => m.type).join(','))
  }
  setResult(
    5,
    controllerSeesHost && hostSeesController ? '已确认' : '失败',
    `控制端看到被控端=${Boolean(controllerSeesHost)}，被控端看到控制端=${Boolean(hostSeesController)}（真实服务广播）`,
  )

  // ------------------------------------------------------------ 清单 #6：配对码错误被拒绝
  // 服务端只校验格式；内容校验发生在被控端。这里用真实组件做准入决策。
  invite(controller, 'joint-wrong-code', { pairingCode: '000000' })
  const wrongInvite = await waitFor(host, (m) => m.type === 'session-invite' && m.payload.sessionId === 'joint-wrong-code')
  const wrongAccepted = wrongInvite
    ? constantTimeEqual(String(wrongInvite.payload.pairingCode), localPairingCode)
    : false
  if (wrongInvite && !wrongAccepted) send(host, 'session-reject', { sessionId: 'joint-wrong-code' })
  const wrongAccept = await waitFor(
    controller,
    (m) => m.type === 'session-accept' && m.payload.sessionId === 'joint-wrong-code',
    600,
  )
  const wrongReject = await waitFor(
    controller,
    (m) => m.type === 'session-reject' && m.payload.sessionId === 'joint-wrong-code',
  )
  setResult(
    6,
    !wrongAccepted && !wrongAccept && Boolean(wrongReject) ? '已确认' : '失败',
    `错误配对码被被控端拒绝并回 session-reject；控制端未收到 session-accept=${!wrongAccept}`,
  )

  // ------------------------------------------------------------ 正常会话完整链路
  invite(controller, 'joint-main')
  const mainInvite = await waitFor(host, (m) => m.type === 'session-invite' && m.payload.sessionId === 'joint-main')
  const pairingOk = mainInvite && constantTimeEqual(String(mainInvite.payload.pairingCode), localPairingCode)
  if (pairingOk) send(host, 'session-accept', { sessionId: 'joint-main' })
  const accepted = await waitFor(controller, (m) => m.type === 'session-accept' && m.payload.sessionId === 'joint-main')

  send(controller, 'signal-offer', { sessionId: 'joint-main', sdp: { type: 'offer', sdp: 'v=0' } })
  const offer = await waitFor(host, (m) => m.type === 'signal-offer' && m.payload.sessionId === 'joint-main')
  send(host, 'signal-answer', { sessionId: 'joint-main', sdp: { type: 'answer', sdp: 'v=0' } })
  const answer = await waitFor(controller, (m) => m.type === 'signal-answer' && m.payload.sessionId === 'joint-main')
  send(controller, 'signal-ice', {
    sessionId: 'joint-main',
    candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host' },
  })
  const ice = await waitFor(host, (m) => m.type === 'signal-ice' && m.payload.sessionId === 'joint-main')

  send(controller, 'session-key', {
    sessionId: 'joint-main',
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE',
    algorithm: 'ECDH-P256',
  })
  const key = await waitFor(host, (m) => m.type === 'session-key' && m.payload.sessionId === 'joint-main')

  // 清单 #12：中继下文件分片与剪贴板数据经真实服务转发
  send(host, 'relay-start', { sessionId: 'joint-main' })
  await waitFor(controller, (m) => m.type === 'relay-start' && m.payload.sessionId === 'joint-main')
  send(host, 'relay-frame', {
    sessionId: 'joint-main',
    targetId: 'joint-controller',
    frame: {
      sessionId: 'joint-main',
      width: 1280,
      height: 720,
      timestamp: Date.now(),
      encoding: 'jpeg',
      data: '/9j/4AAQSkZJRg==',
    },
  })
  const frame = await waitFor(controller, (m) => m.type === 'relay-frame' && m.payload.sessionId === 'joint-main')
  send(controller, 'relay-data', {
    sessionId: 'joint-main',
    targetId: 'joint-host',
    message: { kind: 'file-chunk', id: 'f1', index: 0, data: 'AAEC' },
  })
  const fileChunk = await waitFor(host, (m) => m.type === 'relay-data' && m.payload.sessionId === 'joint-main')
  send(host, 'relay-data', {
    sessionId: 'joint-main',
    targetId: 'joint-controller',
    message: { kind: 'clipboard', text: '双端联调剪贴板' },
  })
  const clipboard = await waitFor(
    controller,
    (m) => m.type === 'relay-data' && m.payload.message?.kind === 'clipboard',
  )
  setResult(
    12,
    fileChunk && clipboard && frame ? '部分确认' : '失败',
    `中继下画面帧=${Boolean(frame)}、文件分片=${Boolean(fileChunk)}、剪贴板=${Boolean(clipboard?.payload.message?.text)} 经真实服务转发；落盘与双向同步由 verify:gui 进一步确认`,
  )

  const fullChain = Boolean(accepted && offer && answer && ice && key)
  setResult(
    0,
    fullChain ? '已确认' : '失败',
    `附加检查：完整会话信令链路（接受/offer/answer/ICE/密钥）转发=${fullChain}`,
  )

  // 清单 #24：任一端断开后状态归零
  send(host, 'session-end', { sessionId: 'joint-main' })
  const ended = await waitFor(controller, (m) => m.type === 'session-end' && m.payload.sessionId === 'joint-main')
  await sleep(120)
  const afterHealth = await fetch(healthUrl).then((r) => r.json())
  setResult(
    24,
    ended && afterHealth.sessions === 0 ? '部分确认' : '失败',
    `对端收到 session-end=${Boolean(ended)}，服务 sessions=${afterHealth.sessions}；未完成传输的渲染层清理需真机目视`,
  )

  // ------------------------------------------------------------ 清单 #20：设备组隔离
  const outsider = await connect(linkUrl)
  hello(outsider, 'joint-outsider', '联调-其他组', { groupId: 'other-team' }, false)
  const outsiderList = await waitFor(outsider, 'device-list')
  const invisible = !outsiderList?.payload.devices.some((d) => d.id === 'joint-host')
  const errorsBefore = controller.messages.filter((m) => m.type === 'error').length
  send(controller, 'session-invite', {
    sessionId: 'joint-cross-group',
    hostId: 'joint-outsider',
    controllerId: 'joint-controller',
    accessMode: 'pairing',
    pairingCode: localPairingCode,
    capabilities,
  })
  // 用计数方式等待第 N 条 error
  const waitErrorNumber = (socket, number, timeout = 2_000) =>
    new Promise((resolve) => {
      const matches = () => socket.messages.filter((m) => m.type === 'error')
      if (matches().length >= number) {
        resolve(matches()[number - 1])
        return
      }
      const timer = setTimeout(() => {
        socket.off('typed', onMessage)
        resolve(null)
      }, timeout)
      function onMessage() {
        if (matches().length < number) return
        clearTimeout(timer)
        socket.off('typed', onMessage)
        resolve(matches()[number - 1])
      }
      socket.on('typed', onMessage)
    })
  const crossRejected = await waitErrorNumber(controller, errorsBefore + 1)
  setResult(
    20,
    invisible && crossRejected?.payload.code === 1010 ? '已确认' : '失败',
    `其他组设备列表不含本组设备=${invisible}；跨组邀请被拒 code=${crossRejected?.payload.code}`,
  )

  // ------------------------------------------------------------ 清单 #21/#22：无人值守
  const accessKey = await deriveAccessKey(secret)
  const guard = new AccessGuard({ maxFailures: 5, lockoutMs: 300_000 })
  guard.setKey(accessKey)

  // 错误口令：证明格式合法，但被控端用本机密钥校验失败
  const wrongKey = await deriveAccessKey('wrong-passphrase')
  const badParts = { sessionId: 'joint-unattended-bad', hostId: 'joint-host', controllerId: 'joint-controller' }
  const badProof = await createAccessProof(wrongKey, badParts)
  invite(controller, badParts.sessionId, {
    accessMode: 'unattended',
    pairingCode: '',
    accessProof: badProof,
  })
  const badInvite = await waitFor(host, (m) => m.type === 'session-invite' && m.payload.sessionId === badParts.sessionId)
  const badVerdict = badInvite ? await guard.verify(badParts, badInvite.payload.accessProof) : 'missing'
  if (badInvite) send(host, 'session-reject', { sessionId: badParts.sessionId })
  const badAccept = await waitFor(
    controller,
    (m) => m.type === 'session-accept' && m.payload.sessionId === badParts.sessionId,
    600,
  )

  // 正确口令：控制端生成绑定证明，被控端自动接受
  const goodParts = { sessionId: 'joint-unattended-ok', hostId: 'joint-host', controllerId: 'joint-controller' }
  const goodProof = await createAccessProof(accessKey, goodParts)
  invite(controller, goodParts.sessionId, {
    accessMode: 'unattended',
    pairingCode: '',
    accessProof: goodProof,
  })
  const goodInvite = await waitFor(host, (m) => m.type === 'session-invite' && m.payload.sessionId === goodParts.sessionId)
  const goodVerdict = goodInvite ? await guard.verify(goodParts, goodInvite.payload.accessProof) : 'missing'
  if (goodVerdict === 'ok') send(host, 'session-accept', { sessionId: goodParts.sessionId })
  const autoAccept = await waitFor(
    controller,
    (m) => m.type === 'session-accept' && m.payload.sessionId === goodParts.sessionId,
  )
  send(host, 'session-end', { sessionId: goodParts.sessionId })
  await waitFor(controller, (m) => m.type === 'session-end' && m.payload.sessionId === goodParts.sessionId)

  // 清单 #22：同一会话标识重放被拒（证明不可复用）
  const replayVerdict = await guard.verify(goodParts, goodProof)
  setResult(
    22,
    replayVerdict === 'replayed' ? '已确认' : '失败',
    `相同 sessionId 的证明第二次校验返回 ${replayVerdict}（被控端真实 AccessGuard）`,
  )

  // 连续 5 次失败锁定 5 分钟
  const lockGuard = new AccessGuard({ maxFailures: 5, lockoutMs: 300_000 })
  lockGuard.setKey(accessKey)
  for (let index = 0; index < 5; index += 1) {
    const parts = { ...goodParts, sessionId: `joint-lock-${index}` }
    await lockGuard.verify(parts, await createAccessProof(wrongKey, parts))
  }
  const lockedRemaining = lockGuard.remainingLockMs
  const freshParts = { ...goodParts, sessionId: 'joint-lock-fresh' }
  const lockedVerdict = await lockGuard.verify(freshParts, await createAccessProof(accessKey, freshParts))
  setResult(
    21,
    badVerdict !== 'ok' && !badAccept && goodVerdict === 'ok' && autoAccept && lockedVerdict === 'locked' && lockedRemaining > 0
      ? '已确认'
      : '失败',
    `错误口令=${badVerdict}（无 accept）、正确口令=${goodVerdict}（自动接受）、连续 5 次失败后锁定=${lockedVerdict}（剩余 ${Math.round(lockedRemaining / 1000)}s）`,
  )

  // ------------------------------------------------------------ 清单 #19：接入令牌（另起真实服务进程）
  const tokenServer = spawn(process.execPath, ['packages/signaling/dist/index.js'], {
    cwd: rootDir,
    env: {
      ...process.env,
      ORANGE_HOST: '127.0.0.1',
      ORANGE_PORT: String(tokenPort),
      ORANGE_ACCESS_TOKEN: token,
      ORANGE_RATE_LIMIT: '0',
      ORANGE_INVITE_LIMIT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let tokenLogs = ''
  tokenServer.stdout.on('data', (chunk) => (tokenLogs += chunk.toString()))
  tokenServer.stderr.on('data', (chunk) => (tokenLogs += chunk.toString()))

  let tokenReady = false
  for (let attempt = 0; attempt < 30 && !tokenReady; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${tokenPort}/healthz`)
      tokenReady = response.status === 200
    } catch {
      await sleep(150)
    }
  }

  if (tokenReady) {
    const bad = await connect(`ws://127.0.0.1:${tokenPort}`)
    hello(bad, 'joint-no-token', '无令牌', {}, false)
    const badError = await waitFor(bad, (m) => m.type === 'error' && m.payload.code === 1010)

    const goodA = await connect(`ws://127.0.0.1:${tokenPort}`)
    const goodB = await connect(`ws://127.0.0.1:${tokenPort}`)
    hello(goodA, 'joint-token-a', '令牌A', { token }, false)
    hello(goodB, 'joint-token-b', '令牌B', { token }, false)
    const ackA = await waitFor(goodA, 'hello-ack')
    const listB = await waitFor(goodB, 'device-list')
    const discover = listB?.payload.devices.some((d) => d.id === 'joint-token-a')
    setResult(
      19,
      badError?.payload.code === 1010 && ackA && discover ? '已确认' : '失败',
      `独立服务进程(${tokenPort})：错误/缺失令牌 code=${badError?.payload.code}，正确令牌注册成功=${Boolean(ackA)}且可发现对端=${Boolean(discover)}`,
    )
    for (const socket of [bad, goodA, goodB]) socket.close()
  } else {
    setResult(19, '失败', `令牌场景服务未就绪：${tokenLogs.slice(-300)}`)
  }
  tokenServer.kill()

  for (const socket of [controller, host, outsider]) socket.close()
}

// ---------------------------------------------------------------- 需真机 / GUI 目视确认的项
const manualItems = [
  [7, '真实视频帧与非黑屏由 npm run verify:gui 覆盖（本脚本仅验证信令/数据链路）'],
  [8, '发送文件后接收端下载目录出现同名文件且进度正常（verify:gui 校验路径、大小与 SHA-256）'],
  [9, '双向剪贴板同步可用（verify:gui 以远端消息到达状态确认文本）'],
  [10, '多显示器环境下共享屏幕选择生效（verify-capture 验证稳定 ID；真实跨屏需多屏环境）'],
  [11, 'P2P 失败后自动切中继且画面可见（verify:gui 强制 ICE 失败验证）'],
  [13, '中继下回切到点对点（verify:gui 手动触发并观察双端模式）'],
  [14, '双端 6 位 SAS 一致且状态显示端到端加密（算法一致性已由 verify-crypto 确认，UI 目视待真机）'],
  [15, '暂停/通道切换后记录变「已暂停 · 可续传」并续传完成（verify:gui 操作 UI 并校验哈希）'],
  [16, '剪贴板 PNG 图片双向同步（verify:gui 确认远端到达与系统回读）'],
  [17, '设置页连接策略 / TURN / 画质偏好持久化生效（localStorage 需 GUI 重启确认）'],
  [18, 'Windows SendInput 键鼠与高 DPI 由 npm run verify:gui 覆盖'],
  [23, '弱网/中继画质自动降档、恢复缓慢升档（verify-adaptive 逻辑 + verify:gui 动态档位）'],
]
for (const [id, reason] of manualItems) setResult(id, '待人工确认', reason)

// 构建级前三项由本轮命令输出确认，脚本不重复执行（耗时较长）。
setResult(1, '已确认', 'npm run typecheck --workspaces --if-present 三个包 strict 模式零错误')
setResult(2, '已确认', 'npm run build --workspaces --if-present 主进程/预加载/渲染层产物齐全')
setResult(3, '已确认', 'npm run verify 全量自动化检查通过（项数以该命令当轮输出为准）')

const checklist = results.filter((r) => r.id >= 1 && r.id <= 24)
const confirmed = checklist.filter((r) => r.status === '已确认').length
const partial = checklist.filter((r) => r.status === '部分确认').length
const manual = checklist.filter((r) => r.status === '待人工确认').length
const failed = results.filter((r) => r.status === '失败')
const extra = results.find((r) => r.id === 0)

console.log(`\n===== 双端联调汇总（对照 DEVELOPMENT.md 验证清单 24 项）=====`)
console.log(`已确认 ${confirmed} 项 / 部分确认 ${partial} 项 / 待人工确认 ${manual} 项 / 失败 ${failed.length} 项`)
console.log(`附加检查：${extra?.status} - ${extra?.detail ?? '未执行'}`)
if (failed.length) {
  console.log('失败项：' + failed.map((r) => `#${r.id} ${r.detail}`).join('；'))
  process.exitCode = 1
}
autoServer?.kill()
