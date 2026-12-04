import WebSocket from 'ws'
import { createMessage } from '../packages/shared/dist/index.js'
import { SignalingServer } from '../packages/signaling/dist/transport/websocket-server.js'

const PORT = 7510
const server = new SignalingServer({
  host: '127.0.0.1',
  port: PORT,
  helloTimeout: 5_000,
  heartbeatInterval: 60_000,
  deviceTimeout: 120_000,
  maxConnections: 10,
})

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

function connect(id, name) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}`)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
    socket.messages = []
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      socket.messages.push(message)
      socket.emit('typed-message', message)
    })
    socket.deviceId = id
    socket.deviceName = name
  })
}

function waitFor(socket, type, timeout = 3_000) {
  return new Promise((resolve, reject) => {
    const previous = socket.messages.find((message) => message.type === type)
    if (previous) {
      resolve(previous)
      return
    }
    const timer = setTimeout(() => {
      socket.off('typed-message', onMessage)
      reject(new Error(`等待 ${type} 超时`))
    }, timeout)
    function onMessage(message) {
      if (message.type !== type) return
      clearTimeout(timer)
      socket.off('typed-message', onMessage)
      resolve(message)
    }
    socket.on('typed-message', onMessage)
  })
}

function waitForNext(socket, type, minCount, timeout = 3_000) {
  return new Promise((resolve, reject) => {
    const matches = () => socket.messages.filter((message) => message.type === type)
    if (matches().length >= minCount) {
      resolve(matches()[minCount - 1])
      return
    }
    const timer = setTimeout(() => {
      socket.off('typed-message', onMessage)
      reject(new Error(`等待第 ${minCount} 条 ${type} 超时`))
    }, timeout)
    function onMessage() {
      if (matches().length < minCount) return
      clearTimeout(timer)
      socket.off('typed-message', onMessage)
      resolve(matches()[minCount - 1])
    }
    socket.on('typed-message', onMessage)
  })
}

function deviceInfo(id, name, unattended = false) {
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
      fileTransfer: false,
      clipboard: false,
      ...(unattended ? { unattended: true } : {}),
    },
  }
}

function send(socket, type, payload) {
  socket.send(JSON.stringify(createMessage(type, payload)))
}

await server.start()

try {
  const controller = await connect('controller-1', '控制端')
  const host = await connect('host-1', '被控端')

  // 开放模式下服务端忽略令牌，但会采用设备组标识；两端保持同组。
  send(controller, 'hello', {
    device: deviceInfo('controller-1', '控制端'),
    token: 'ignored-in-open-mode',
    groupId: 'verify-group',
  })
  send(host, 'hello', {
    device: deviceInfo('host-1', '被控端', true),
    token: 'ignored-in-open-mode',
    groupId: 'verify-group',
  })

  const controllerAck = await waitFor(controller, 'hello-ack')
  const hostAck = await waitFor(host, 'hello-ack')
  record('设备注册返回 hello-ack', Boolean(controllerAck && hostAck))

  const list = await waitFor(controller, 'device-list')
  record('在线设备列表包含控制端', list.payload.devices.some((device) => device.id === 'controller-1'))

  const update = await waitFor(controller, 'device-update')
  record(
    '新设备上线广播到控制端',
    update.payload.deviceId === 'host-1' && update.payload.status === 'online',
  )
  record(
    '设备能力位 unattended 原样透传',
    update.payload.device?.capabilities?.unattended === true,
  )

  const sessionId = 'verify-session-1'
  send(controller, 'session-invite', {
    sessionId,
    hostId: 'host-1',
    controllerId: 'controller-1',
    pairingCode: '123456',
    capabilities: { remoteControl: true, fileTransfer: false, clipboard: false },
  })
  const invite = await waitFor(host, 'session-invite')
  record('会话邀请转发到被控端', invite.payload.pairingCode === '123456')

  send(host, 'session-accept', { sessionId })
  const accepted = await waitFor(controller, 'session-accept')
  record('接受邀请转发到控制端', accepted.payload.sessionId === sessionId)

  send(controller, 'signal-offer', { sessionId, sdp: { type: 'offer', sdp: 'v=0' } })
  const offer = await waitFor(host, 'signal-offer')
  record('WebRTC offer 转发', offer.payload.sdp.type === 'offer')

  send(host, 'signal-answer', { sessionId, sdp: { type: 'answer', sdp: 'v=0' } })
  const answer = await waitFor(controller, 'signal-answer')
  record('WebRTC answer 转发', answer.payload.sdp.type === 'answer')

  send(controller, 'signal-ice', {
    sessionId,
    candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host' },
  })
  const ice = await waitFor(host, 'signal-ice')
  record('ICE 候选转发', Boolean(ice.payload.candidate.candidate))

  send(controller, 'relay-start', { sessionId })
  const relayStart = await waitFor(host, 'relay-start')
  record('中继启动通知转发', relayStart.payload.sessionId === sessionId)

  const jpegData = '/9j/4AAQSkZJRg=='
  send(controller, 'relay-frame', {
    sessionId,
    targetId: 'host-1',
    frame: { sessionId, width: 1280, height: 720, timestamp: Date.now(), encoding: 'jpeg', data: jpegData },
  })
  const frame = await waitFor(host, 'relay-frame')
  record('中继画面帧转发', frame.payload.frame.data === jpegData)

  send(host, 'relay-data', {
    sessionId,
    targetId: 'controller-1',
    message: { kind: 'clipboard', text: 'relay-hello' },
  })
  const relayData = await waitFor(controller, 'relay-data')
  record('中继数据消息转发', relayData.payload.message.text === 'relay-hello')

  send(controller, 'relay-data', {
    sessionId,
    targetId: 'controller-1',
    message: { kind: 'clipboard', text: 'invalid' },
  })
  const rejected = await waitFor(controller, 'error')
  record('中继目标为自身时被拒绝', rejected.payload.code === 1000)

  send(host, 'relay-stop', { sessionId })
  const stopped = await waitFor(controller, 'relay-stop')
  record('中继停止通知转发', stopped.payload.sessionId === sessionId)

  send(controller, 'session-key', {
    sessionId,
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE',
    algorithm: 'ECDH-P256',
  })
  const keyMessage = await waitForNext(host, 'session-key', 1)
  record('会话公钥协商消息转发', keyMessage.payload.publicKey.startsWith('MFkw'))

  send(host, 'path-upgrade', { sessionId, phase: 'prepare' })
  const prepare = await waitForNext(controller, 'path-upgrade', 1)
  record('直连升级准备消息转发', prepare.payload.phase === 'prepare')

  send(controller, 'path-upgrade', { sessionId, phase: 'ready' })
  const ready = await waitForNext(host, 'path-upgrade', 1)
  record('直连升级就绪消息转发', ready.payload.phase === 'ready')

  send(host, 'relay-data', {
    sessionId,
    targetId: 'controller-1',
    message: { kind: 'sealed', v: 1, iv: 'aW', data: 'Y2lwaGVy' },
  })
  const sealed = await waitForNext(controller, 'relay-data', 2)
  record('加密信封经中继原样转发', sealed.payload.message.kind === 'sealed')

  const errorCount = controller.messages.filter((message) => message.type === 'error').length
  send(controller, 'session-key', {
    sessionId: 'not-a-session',
    publicKey: 'x',
    algorithm: 'ECDH-P256',
  })
  const rejectedKey = await waitForNext(controller, 'error', errorCount + 1)
  record('非会话内密钥消息被拒绝', rejectedKey.payload.code === 1004)

  send(host, 'session-end', { sessionId })
  const ended = await waitFor(controller, 'session-end')
  record('会话结束通知', ended.payload.sessionId === sessionId)

  // 会话释放后，验证无人值守凭据路径与非法凭据拒绝。
  const { createAccessProof, deriveAccessKey } = await import('../packages/shared/dist/index.js')
  const accessKey = await deriveAccessKey('verify-unattended-secret')
  const unattendedParts = {
    sessionId: 'verify-unattended-1',
    hostId: 'host-1',
    controllerId: 'controller-1',
  }
  const proof = await createAccessProof(accessKey, unattendedParts)
  send(controller, 'session-invite', {
    sessionId: unattendedParts.sessionId,
    hostId: unattendedParts.hostId,
    controllerId: unattendedParts.controllerId,
    accessMode: 'unattended',
    pairingCode: '',
    accessProof: proof,
    capabilities: { remoteControl: true, fileTransfer: false, clipboard: false },
  })
  const unattendedInvite = await waitForNext(host, 'session-invite', 2)
  record(
    '无人值守邀请仅携带会话绑定证明',
    unattendedInvite.payload.accessProof === proof && unattendedInvite.payload.pairingCode === '',
  )
  send(host, 'session-end', { sessionId: 'verify-unattended-1' })
  await waitForNext(controller, 'session-end', 2)

  const errorsBefore = controller.messages.filter((message) => message.type === 'error').length
  send(controller, 'session-invite', {
    sessionId: 'verify-bad-proof',
    hostId: 'host-1',
    controllerId: 'controller-1',
    accessMode: 'unattended',
    pairingCode: '',
    accessProof: 'malformed',
    capabilities: { remoteControl: true, fileTransfer: false, clipboard: false },
  })
  const badProof = await waitForNext(controller, 'error', errorsBefore + 1)
  record('非法无人值守证明被拒绝', badProof.payload.code === 1012)

  send(controller, 'session-invite', {
    sessionId: 'verify-bad-pairing',
    hostId: 'host-1',
    controllerId: 'controller-1',
    accessMode: 'pairing',
    pairingCode: '12',
    capabilities: { remoteControl: true, fileTransfer: false, clipboard: false },
  })
  const badPairing = await waitForNext(controller, 'error', errorsBefore + 2)
  record('配对码格式不合法被拒绝', badPairing.payload.code === 1012)

  const health = await fetch(`http://127.0.0.1:${PORT}/healthz`).then((response) => response.json())
  record('会话结束后状态归零', health.sessions === 0)

  controller.close()
  host.close()
} finally {
  await server.stop()
}

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length === 0 ? 0 : 1
