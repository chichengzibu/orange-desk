// 验证信令服务 WSS/TLS 模式：证书加载、wss 握手、注册往返、明文拒绝与明文模式对照。
import { get as httpGet } from 'node:http'
import { readFileSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createMessage } from '../packages/shared/dist/index.js'
import { SignalingServer } from '../packages/signaling/src/transport/websocket-server.ts'

const root = process.cwd()
const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

const cert = readFileSync(join(root, 'scripts/fixtures/wss-test-cert.pem'), 'utf8')
const key = readFileSync(join(root, 'scripts/fixtures/wss-test-key.pem'), 'utf8')
check('测试证书为合法 PEM', cert.includes('BEGIN CERTIFICATE') && key.includes('PRIVATE KEY'))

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

const helloPayload = {
  device: {
    id: 'wss-test-device',
    name: 'WSS 测试机',
    platform: 'windows',
    arch: 'x64',
    appVersion: '0.1.0',
    capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
  },
  groupId: 'default',
}

/** 连接信令并发送 hello，收到 device-list 视为注册成功。 */
function register(url, options) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, options)
    socket.on('open', () => {
      socket.send(JSON.stringify(createMessage('hello', helloPayload)))
    })
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw))
      if (message.type === 'device-list') {
        socket.close()
        resolve(true)
      }
    })
    socket.on('error', () => resolve(false))
    setTimeout(() => {
      socket.close()
      resolve(false)
    }, 4000)
  })
}

/** 连接信令但发送错误令牌，期望收到 error 帧（认证开启时）。 */
function connectPlainWs(url) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url)
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => resolve('error'))
    setTimeout(() => {
      socket.close()
      resolve('timeout')
    }, 4000)
  })
}

// ---------- TLS 模式 ----------
const server = new SignalingServer({
  ...baseConfig,
  port: 17488,
  tlsCert: join(root, 'scripts/fixtures/wss-test-cert.pem'),
  tlsKey: join(root, 'scripts/fixtures/wss-test-key.pem'),
})
await server.start()

// /healthz 应报告 tls: true
const health = await new Promise((resolve) => {
  const request = httpsGet(
    { host: '127.0.0.1', port: 17488, path: '/healthz', rejectUnauthorized: false },
    (response) => {
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(null)
        }
      })
    },
  )
  request.on('error', () => resolve(null))
})
check('健康检查报告 TLS 已启用', health?.status === 'ok' && health?.tls === true)

// wss 握手 + hello 注册往返（自签证书跳过校验，仅测试用途）
check('wss 握手并完成设备注册', (await register('wss://127.0.0.1:17488', { rejectUnauthorized: false })) === true)

// 明文连接应被 TLS 端口拒绝
check('TLS 端口拒绝明文 ws 连接', (await connectPlainWs('ws://127.0.0.1:17488')) === 'error')

await server.stop()

// ---------- 对照：未配置证书时仍为明文 ws ----------
const plainServer = new SignalingServer({ ...baseConfig, port: 17489 })
await plainServer.start()

const plainHealth = await new Promise((resolve) => {
  const request = httpGet(
    { host: '127.0.0.1', port: 17489, path: '/healthz' },
    (response) => {
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch {
          resolve(null)
        }
      })
    },
  )
  request.on('error', () => resolve(null))
})
check('明文模式健康检查报告 tls:false', plainHealth?.status === 'ok' && plainHealth?.tls === false)

check('明文 ws 可正常注册设备', (await register('ws://127.0.0.1:17489')) === true)

await plainServer.stop()

const passed = results.filter((item) => item.passed).length
console.log(`\nWSS/TLS 验证：${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)
