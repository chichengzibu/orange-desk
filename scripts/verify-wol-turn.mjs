// 验证远程开机（WOL）与 TURN REST API 临时凭据：
// 魔术包构造、MAC 归一化、离线 MAC 记忆、唤醒请求/回执全链路、在线与未登记目标的拒绝路径；
// /turn-credentials 的 HMAC 凭据、令牌校验、未启用降级与过期判定。
import { createHmac } from 'node:crypto'
import { get as httpGet } from 'node:http'
import { WebSocket } from 'ws'
import {
  buildMagicPacket,
  buildTurnUsername,
  broadcastAddresses,
  createMessage,
  isTurnUsernameFresh,
  isValidMac,
  normalizeMac,
  ErrorCode,
} from '../packages/shared/dist/index.js'
import { SignalingServer } from '../packages/signaling/src/transport/websocket-server.ts'
import { DeviceRegistry } from '../packages/signaling/src/registry/device-registry.ts'

const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

// ---------- 纯函数层 ----------
const mac = 'a1b2c3d4e5f6'
const packet = buildMagicPacket(mac)
const macBytes = [0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6]
let structureOk = packet.length === 102
for (let i = 0; i < 6; i += 1) if (packet[i] !== 0xff) structureOk = false
for (let i = 0; i < 16; i += 1) {
  for (let j = 0; j < 6; j += 1) {
    if (packet[6 + i * 6 + j] !== macBytes[j]) structureOk = false
  }
}
check('魔术包为 102 字节且含 6×FF 与 16×MAC', structureOk)
check(
  'normalizeMac 归一化分隔符并统一小写',
  normalizeMac('AA:BB:CC:DD:EE:FF') === 'aabbccddeeff' &&
    normalizeMac('aa-bb-cc-dd-ee-ff') === 'aabbccddeeff' &&
    normalizeMac('not-a-mac') === null &&
    isValidMac('aabbccddeeff'),
)
check(
  '定向广播地址按 /8 /16 /24 推导',
  JSON.stringify(broadcastAddresses('192.168.34.56')) ===
    JSON.stringify(['192.255.255.255', '192.168.255.255', '192.168.34.255']),
)
const usernameSample = buildTurnUsername('device-9', 3600)
check(
  'TURN username 为「过期Unix秒:用户」且格式合法',
  /^\d{10,}:device-9$/.test(usernameSample) &&
    Number(usernameSample.split(':')[0]) * 1000 > Date.now() &&
    isTurnUsernameFresh(usernameSample) &&
    !isTurnUsernameFresh(`${Math.floor(Date.now() / 1000) - 5}:device-9`),
)

// ---------- DeviceRegistry 离线 MAC 记忆 ----------
const registry = new DeviceRegistry()
const fakeSocket = { readyState: 1, close() {}, send() {} }
registry.register(
  {
    id: 'wol-target',
    name: '目标机',
    platform: 'windows',
    arch: 'x64',
    appVersion: '0.3.0',
    status: 'online',
    lastSeenAt: Date.now(),
    capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
    wolMac: mac,
  },
  fakeSocket,
  'default',
)
check('在线设备可查询唤醒 MAC', registry.getWakeRecord('wol-target')?.mac === mac)
registry.unregister('wol-target')
check('设备离线后仍保留唤醒 MAC', registry.getWakeRecord('wol-target')?.mac === mac)
check('未知设备没有唤醒记录', registry.getWakeRecord('nobody') === null)

// ---------- 信令服务端 WOL 路由 ----------
const baseConfig = {
  host: '127.0.0.1',
  helloTimeout: 5000,
  heartbeatInterval: 10_000,
  deviceTimeout: 30_000,
  maxConnections: 10,
  rateLimit: 0,
  rateWindowMs: 1000,
  inviteLimit: 0,
  inviteWindowMs: 1000,
}

function devicePayload(id, name, options = {}) {
  return {
    device: {
      id,
      name,
      platform: 'windows',
      arch: 'x64',
      appVersion: '0.3.0',
      capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
      ...(options.wolMac ? { wolMac: options.wolMac } : {}),
    },
    groupId: options.groupId ?? 'default',
  }
}

/** 建立连接并注册设备，返回 { socket, next(type) }。 */
function connectDevice(url, payload) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url)
    const queues = new Map()
    const waiters = new Map()
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw))
      const waiter = waiters.get(message.type)
      if (waiter) {
        waiters.delete(message.type)
        waiter(message)
        return
      }
      const queue = queues.get(message.type) ?? []
      queue.push(message)
      queues.set(message.type, queue)
    })
    const next = (type) =>
      new Promise((resolveNext) => {
        const queue = queues.get(type)
        if (queue?.length) {
          resolveNext(queue.shift())
          return
        }
        waiters.set(type, resolveNext)
      })
    socket.on('open', () => {
      socket.send(JSON.stringify(createMessage('hello', payload)))
      resolve({ socket, next })
    })
  })
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    httpGet(url, (response) => {
      let body = ''
      response.on('data', (chunk) => {
        body += chunk
      })
      response.on('end', () => {
        let parsed = null
        try {
          parsed = JSON.parse(body)
        } catch {
          /* 非 JSON 响应保持 null */
        }
        resolve({ status: response.statusCode ?? 0, body: parsed, headers: response.headers })
      })
    }).on('error', reject)
  })
}

const turnSecret = 'test-turn-secret-32bytes-long!!'
const server = new SignalingServer({
  ...baseConfig,
  port: 17490,
  accessToken: 'wol-turn-token',
  turnSecret,
  turnUrls: ['turn:turn.test:3478?transport=udp'],
  turnTtlSeconds: 3600,
})
await server.start()
const wsUrl = 'ws://127.0.0.1:17490'

// 目标机注册后断开，请求方与代发方保持在线。
const target = await connectDevice(wsUrl, {
  ...devicePayload('wol-target2', '目标机', { wolMac: mac }),
  token: 'wol-turn-token',
})
await target.next('device-list')
target.socket.close()
await new Promise((resolve) => setTimeout(resolve, 300))

const requester = await connectDevice(wsUrl, {
  ...devicePayload('wol-requester', '控制机'),
  token: 'wol-turn-token',
})
await requester.next('device-list')
const helper = await connectDevice(wsUrl, {
  ...devicePayload('wol-helper', '同组机', { wolMac: 'ffeeddccbbaa' }),
  token: 'wol-turn-token',
})
await helper.next('device-list')

// 请求方发起唤醒：同组在线代发方应收到 wol-notify。
requester.socket.send(
  JSON.stringify(createMessage('wol-request', { targetId: 'wol-target2' })),
)
const notify = await helper.next('wol-notify')
check(
  '唤醒请求转发给同组在线设备并携带登记的 MAC',
  notify?.payload?.mac === mac &&
    notify?.payload?.requesterId === 'wol-requester' &&
    notify?.payload?.targetId === 'wol-target2',
)

// 代发方回报结果：请求方应收到 wol-result（带代发方身份）。
helper.socket.send(
  JSON.stringify(
    createMessage('wol-status', {
      targetId: 'wol-target2',
      requesterId: 'wol-requester',
      ok: true,
      via: ['255.255.255.255'],
    }),
  ),
)
const statusBack = await requester.next('wol-result')
check(
  '唤醒回执经服务端转交请求方并保留代发方身份',
  statusBack?.payload?.ok === true &&
    statusBack?.payload?.targetId === 'wol-target2' &&
    statusBack?.from === 'wol-helper',
)

// 在线目标不需要唤醒：返回 BadRequest。
requester.socket.send(
  JSON.stringify(createMessage('wol-request', { targetId: 'wol-helper' })),
)
const onlineErr = await requester.next('error')
check(
  '对在线设备发起唤醒被拒绝',
  onlineErr?.payload?.code === ErrorCode.BadRequest && onlineErr?.payload?.requestId !== undefined,
)

// 未登记唤醒地址的设备：返回 DeviceOffline。
requester.socket.send(
  JSON.stringify(createMessage('wol-request', { targetId: 'wol-unknown-dev' })),
)
const unknownErr = await requester.next('error')
check(
  '对未登记唤醒地址的设备返回离线错误',
  unknownErr?.payload?.code === ErrorCode.DeviceOffline,
)

// 跨组隔离：另一组的请求方无法唤醒本组目标。
const outsider = await connectDevice(wsUrl, {
  ...devicePayload('wol-outsider', '外组机'),
  token: 'wol-turn-token',
  groupId: 'other-group',
})
await outsider.next('device-list')
outsider.socket.send(
  JSON.stringify(createMessage('wol-request', { targetId: 'wol-target2' })),
)
const crossErr = await outsider.next('error')
check(
  '跨设备组的唤醒请求被拒绝',
  crossErr?.payload?.code === ErrorCode.AccessDenied,
)

// ---------- TURN REST API ----------
const apiBase = 'http://127.0.0.1:17490'
const noToken = await httpJson(`${apiBase}/turn-credentials?deviceId=dev-a`)
check('缺少接入令牌时凭据接口返回 401', noToken.status === 401)

const badId = await httpJson(
  `${apiBase}/turn-credentials?deviceId=${'x'.repeat(130)}&token=wol-turn-token`,
)
check('设备标识超长时凭据接口返回 400', badId.status === 400)

const grant = await httpJson(
  `${apiBase}/turn-credentials?deviceId=dev-a&token=${'wol-turn-token'}`,
)
const expectedCredential = createHmac('sha1', turnSecret)
  .update(grant.body?.username ?? '')
  .digest('base64')
check(
  '凭据接口签发 urls/username/credential/ttl',
  grant.status === 200 &&
    grant.headers['cache-control'] === 'no-store' &&
    grant.body?.urls?.[0] === 'turn:turn.test:3478?transport=udp' &&
    /^\d{10,}:dev-a$/.test(String(grant.body?.username ?? '')) &&
    grant.body?.credential === expectedCredential &&
    Number(grant.body?.ttl) * 1000 > Date.now() &&
    isTurnUsernameFresh(String(grant.body?.username ?? '')),
)

// 未配置 TURN 的服务端：503 降级，客户端回退手动 TURN 或纯 P2P。
const plainServer = new SignalingServer({ ...baseConfig, port: 17491 })
await plainServer.start()
const disabled = await httpJson('http://127.0.0.1:17491/turn-credentials?deviceId=dev-a')
check('未启用 TURN 托管时凭据接口返回 503', disabled.status === 503)

requester.socket.close()
helper.socket.close()
outsider.socket.close()
await new Promise((resolve) => setTimeout(resolve, 200))
await server.stop()
await plainServer.stop()

const passed = results.filter((item) => item.passed).length
console.log(`\n远程开机与 TURN 凭据验证：${passed}/${results.length}`)
process.exit(passed === results.length ? 0 : 1)
