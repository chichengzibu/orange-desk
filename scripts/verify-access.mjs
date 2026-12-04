import WebSocket from 'ws'
import {
  AccessGuard,
  constantTimeEqual,
  createAccessProof,
  createMessage,
  deriveAccessKey,
  isAccessProof,
  verifyAccessProof,
} from '../packages/shared/dist/index.js'
import { SignalingServer } from '../packages/signaling/dist/transport/websocket-server.js'
import { SessionManager } from '../packages/signaling/dist/session/session-manager.js'

const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`)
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

function waitFor(socket, predicate, timeout = 2_500) {
  return new Promise((resolve, reject) => {
    const match = typeof predicate === 'string' ? (m) => m.type === predicate : predicate
    const existing = socket.messages.find(match)
    if (existing) {
      resolve(existing)
      return
    }
    const timer = setTimeout(() => {
      socket.off('typed', onMessage)
      reject(new Error('等待目标消息超时'))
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
      fileTransfer: true,
      clipboard: true,
      ...(unattended ? { unattended: true } : {}),
    },
  }
}

const hello = (socket, id, name, extra = {}, unattended = false) =>
  send(socket, 'hello', { device: deviceInfo(id, name, unattended), ...extra })

const capabilities = { remoteControl: true, fileTransfer: true, clipboard: true }

// ---------------------------------------------------------------- 段 A：认证与隔离
{
  const port = 7511
  const token = 'test-access-token'
  const server = new SignalingServer({
    host: '127.0.0.1',
    port,
    helloTimeout: 3_000,
    heartbeatInterval: 60_000,
    deviceTimeout: 120_000,
    maxConnections: 20,
    accessToken: token,
  })
  await server.start()
  try {
    const noToken = await connect(port)
    hello(noToken, 'no-token', '无令牌设备')
    const denied = await waitFor(noToken, (m) => m.type === 'error' && m.payload.code === 1010)
    check('未携带接入令牌被拒绝', denied.payload.code === 1010)

    const badToken = await connect(port)
    hello(badToken, 'bad-token', '错误令牌', { token: 'wrong' })
    const bad = await waitFor(badToken, (m) => m.type === 'error' && m.payload.code === 1010)
    check('错误接入令牌被拒绝', bad.payload.message.includes('令牌'))

    const a1 = await connect(port)
    const a2 = await connect(port)
    const b1 = await connect(port)
    hello(a1, 'a-1', 'A1', { token, groupId: 'team-a' })
    hello(a2, 'a-2', 'A2', { token, groupId: 'team-a' }, true)
    hello(b1, 'b-1', 'B1', { token, groupId: 'team-b' })
    await waitFor(a1, 'hello-ack')
    await waitFor(a2, 'hello-ack')
    await waitFor(b1, 'hello-ack')

    // 重新注册一次以获得包含全部设备的同组列表。
    hello(a1, 'a-1', 'A1', { token, groupId: 'team-a' })
    const list = await waitFor(
      a1,
      (m) => m.type === 'device-list' && m.payload.devices.some((d) => d.id === 'a-2'),
    )
    check(
      '设备列表按组隔离',
      list.payload.devices.some((d) => d.id === 'a-2') &&
        !list.payload.devices.some((d) => d.id === 'b-1'),
    )

    const onlineUpdate = a1.messages.find(
      (m) => m.type === 'device-update' && m.payload.device?.id === 'a-2',
    )
    check(
      '无人值守能力位随设备信息透传',
      onlineUpdate?.payload.device?.capabilities?.unattended === true,
    )

    const bList = await waitFor(b1, 'device-list')
    check('其他组看不到本组设备', !bList.payload.devices.some((d) => d.id === 'a-1'))

    send(a1, 'session-invite', {
      sessionId: 's-cross-group',
      hostId: 'b-1',
      controllerId: 'a-1',
      accessMode: 'pairing',
      pairingCode: '123456',
      capabilities,
    })
    const crossError = await waitFor(a1, (m) => m.type === 'error' && m.payload.code === 1010)
    check('跨设备组邀请被拒绝', crossError.payload.message.includes('设备组'))

    const key = await deriveAccessKey('correct-horse-battery')
    const parts = { sessionId: 's-unattended', hostId: 'a-2', controllerId: 'a-1' }
    const proof = await createAccessProof(key, parts)
    send(a1, 'session-invite', {
      sessionId: parts.sessionId,
      hostId: parts.hostId,
      controllerId: parts.controllerId,
      accessMode: 'unattended',
      pairingCode: '',
      accessProof: proof,
      capabilities,
    })
    const invite = await waitFor(a2, 'session-invite')
    check(
      '无人值守邀请仅携带会话绑定证明',
      invite.payload.accessProof === proof && invite.payload.pairingCode === '',
    )

    send(a1, 'session-invite', {
      sessionId: 's-bad-proof',
      hostId: 'a-2',
      controllerId: 'a-1',
      accessMode: 'unattended',
      pairingCode: '',
      accessProof: 'not-a-valid-proof',
      capabilities,
    })
    const invalid = await waitFor(a1, (m) => m.type === 'error' && m.payload.code === 1012)
    check('格式不合法的无人值守证明被拒绝', invalid.payload.code === 1012)

    const manager = new SessionManager()
    const base = {
      sessionId: 'duplicate-id',
      hostId: 'h',
      controllerId: 'c',
      pairingCode: '123456',
      capabilities,
    }
    check(
      '会话标识不可重复使用',
      manager.create(base) !== null && manager.create({ ...base, hostId: 'h2' }) === null,
    )

    const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
    check('健康检查标记已启用认证且不泄露令牌', health.secured === true && !('accessToken' in health))

    for (const socket of [noToken, badToken, a1, a2, b1]) socket.close()
  } finally {
    await server.stop()
  }
}

// ---------------------------------------------------------------- 段 B1：消息限流
{
  const port = 7512
  const server = new SignalingServer({
    host: '127.0.0.1',
    port,
    helloTimeout: 3_000,
    heartbeatInterval: 60_000,
    deviceTimeout: 120_000,
    maxConnections: 10,
    rateLimit: 5,
    rateWindowMs: 300,
    inviteLimit: 0,
  })
  await server.start()
  try {
    const socket = await connect(port)
    hello(socket, 'rate-1', '限流测试')
    await waitFor(socket, 'hello-ack')
    for (let index = 0; index < 6; index += 1) send(socket, 'ping', { timestamp: Date.now() })
    const limited = await waitFor(socket, (m) => m.type === 'error' && m.payload.code === 1011)
    check('单连接消息限流生效', limited.payload.code === 1011)

    await delay(360)
    const marker = Date.now() + 987_654
    send(socket, 'ping', { timestamp: marker })
    const pong = await waitFor(socket, (m) => m.type === 'pong' && m.payload.timestamp === marker)
    check('限流窗口过期后自动恢复', Boolean(pong))
    socket.close()
  } finally {
    await server.stop()
  }
}

// ---------------------------------------------------------------- 段 B2：邀请限流
{
  const port = 7513
  const server = new SignalingServer({
    host: '127.0.0.1',
    port,
    helloTimeout: 3_000,
    heartbeatInterval: 60_000,
    deviceTimeout: 120_000,
    maxConnections: 10,
    rateLimit: 0,
    inviteLimit: 2,
    inviteWindowMs: 300,
  })
  await server.start()
  try {
    const controller = await connect(port)
    const host = await connect(port)
    hello(controller, 'limit-c', '邀请方')
    hello(host, 'limit-h', '被控端')
    await waitFor(controller, 'hello-ack')
    await waitFor(host, 'hello-ack')

    for (let index = 1; index <= 2; index += 1) {
      const sessionId = `limit-invite-${index}`
      send(controller, 'session-invite', {
        sessionId,
        hostId: 'limit-h',
        controllerId: 'limit-c',
        accessMode: 'pairing',
        pairingCode: '123456',
        capabilities,
      })
      await waitFor(host, (m) => m.type === 'session-invite' && m.payload.sessionId === sessionId)
      send(host, 'session-end', { sessionId })
    }

    send(controller, 'session-invite', {
      sessionId: 'limit-invite-3',
      hostId: 'limit-h',
      controllerId: 'limit-c',
      accessMode: 'pairing',
      pairingCode: '123456',
      capabilities,
    })
    const limited = await waitFor(controller, (m) => m.type === 'error' && m.payload.code === 1011)
    check('单设备邀请频率限制生效', limited.payload.code === 1011)
    controller.close()
    host.close()
  } finally {
    await server.stop()
  }
}

// ---------------------------------------------------------------- 段 C：证明与闸门纯逻辑
{
  const key = await deriveAccessKey('correct-horse-battery')
  const parts = { sessionId: 'sess-1', hostId: 'host-1', controllerId: 'ctrl-1' }
  const proof = await createAccessProof(key, parts)

  check('合法证明格式符合 base64(HMAC-SHA256)', isAccessProof(proof))
  check('正确密钥可验证证明', await verifyAccessProof(key, parts, proof))
  check('篡改会话标识后验证失败', !(await verifyAccessProof(key, { ...parts, sessionId: 'sess-2' }, proof)))
  check('篡改被控端标识后验证失败', !(await verifyAccessProof(key, { ...parts, hostId: 'host-2' }, proof)))
  check('篡改控制端标识后验证失败', !(await verifyAccessProof(key, { ...parts, controllerId: 'ctrl-2' }, proof)))
  const wrongKey = await deriveAccessKey('wrong-horse-battery')
  check('错误口令派生的密钥验证失败', !(await verifyAccessProof(wrongKey, parts, proof)))
  check(
    '常量时间比较行为正确',
    constantTimeEqual('abc', 'abc') && !constantTimeEqual('abc', 'abd') && !constantTimeEqual('a', 'ab'),
  )

  let now = 0
  const guard = new AccessGuard({ now: () => now, maxFailures: 3, lockoutMs: 1_000 })
  guard.setKey(key)
  check('闸门装载密钥后启用', guard.enabled)
  check('首次合法证明通过', (await guard.verify(parts, proof)) === 'ok')
  check('同一会话标识重放被拒绝', (await guard.verify(parts, proof)) === 'replayed')

  for (let index = 0; index < 3; index += 1) {
    await guard.verify({ ...parts, sessionId: `bad-${index}` }, 'invalid')
  }
  check('连续失败达到阈值后锁定', guard.remainingLockMs > 0)
  const freshParts = { ...parts, sessionId: 'sess-fresh' }
  const freshProof = await createAccessProof(key, freshParts)
  check('锁定期内合法证明也被拒绝', (await guard.verify(freshParts, freshProof)) === 'locked')

  now = 1_500
  check('锁定过期后恢复正常', (await guard.verify(freshParts, freshProof)) === 'ok')

  const replayGuard = new AccessGuard({ now: () => 0, replayCapacity: 2 })
  replayGuard.setKey(key)
  const ids = ['r-1', 'r-2', 'r-3']
  for (const id of ids) {
    const p = { ...parts, sessionId: id }
    await replayGuard.verify(p, await createAccessProof(key, p))
  }
  const oldest = { ...parts, sessionId: ids[0] }
  check(
    '防重放集合按容量淘汰',
    (await replayGuard.verify(oldest, await createAccessProof(key, oldest))) === 'ok',
  )

  const disabled = new AccessGuard()
  check('未配置密钥时闸门关闭', (await disabled.verify(parts, proof)) === 'disabled')
}

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length) {
  console.log('失败项：', failed.map((item) => item.name).join('、'))
  process.exitCode = 1
}
