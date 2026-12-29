// 网页/移动控制端端到端验证：
//   1. 构建产物存在（缺失时自动构建）；
//   2. 真实信令服务 + 静态服务器 + Electron 加载网页控制端；
//   3. 假主机用原始 WebSocket 扮演被控端：注册、收邀请、接受、
//      交换 ECDH 公钥、解密 sealed 信封，验证输入/SAS/聊天闭环；
//   4. 无人值守口令与已记住设备：假主机用共享包 AccessGuard 做真实
//      HMAC 证明校验，错误口令必须被拒绝。
//   5. 断线自动恢复：被控端异常终止会话后控制端自动重连恢复；
//      用户主动断开（user-disconnect/user-ended）不触发重连。
// 运行（无 npm 环境用仓库自带 Electron 当 Node）：
//   ELECTRON_RUN_AS_NODE=1 electron.exe scripts/verify-web.mjs
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { webcrypto } from 'node:crypto'
import WebSocket from 'ws'
import {
  E2EE_VERSION,
  createMessage,
  AccessGuard,
  deriveAccessKey,
  decodeMissingChunks,
} from '../packages/shared/dist/index.js'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const webDir = join(rootDir, 'packages', 'web')
const distDir = join(webDir, 'dist')
const SIG_PORT = 17480
const CDP_PORT = 19303
const HOST_ID = 'verify-web-fake-host'
const HOST_NAME = '验证假主机'
const PAIRING_CODE = '654321'
const UNATTENDED_SECRET = 'verify-secret-12345678'
const WRONG_SECRET = 'wrong-secret-000000'
const VERDICT_REASON = {
  ok: '',
  disabled: 'access-disabled',
  locked: 'access-locked',
  replayed: 'access-replayed',
  'invalid-proof': 'access-invalid-proof',
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
let failed = 0
function record(ok, name, detail = '') {
  results.push({ ok, name })
  if (!ok) failed += 1
  console.log(`${ok ? '通过' : '失败'}  ${name}${detail ? `  —— ${detail}` : ''}`)
}

// ---------- 1. 构建产物 ----------

if (!existsSync(join(distDir, 'app.js'))) {
  console.log('缺少 packages/web/dist，先执行构建…')
  const build = spawn(process.execPath, [join(rootDir, 'scripts', 'build-web.mjs')], {
    cwd: rootDir,
    stdio: 'inherit',
  })
  await new Promise((resolve) => build.on('exit', resolve))
}
record(existsSync(join(distDir, 'app.js')) && existsSync(join(distDir, 'index.html')), '网页控制端构建产物齐全')

// ---------- 2. 静态服务器 ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}
const httpServer = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  const file = join(distDir, path === '/' ? 'index.html' : path)
  if (!file.startsWith(distDir) || !existsSync(file)) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
  res.end(readFileSync(file))
})
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
const httpPort = httpServer.address().port

// ---------- 3. 信令服务 ----------

const signaling = spawn(process.execPath, [join(rootDir, 'packages', 'signaling', 'dist', 'index.js')], {
  cwd: rootDir,
  env: {
    ...process.env,
    ORANGE_HOST: '127.0.0.1',
    ORANGE_PORT: String(SIG_PORT),
    ORANGE_RATE_LIMIT: '0',
    ORANGE_INVITE_LIMIT: '0',
    ORANGE_WEB_DIR: join(rootDir, 'packages', 'web', 'dist'),
  },
  stdio: 'ignore',
})
let signalingReady = false
for (let attempt = 0; attempt < 40 && !signalingReady; attempt += 1) {
  await sleep(150)
  signalingReady = await fetch(`http://127.0.0.1:${SIG_PORT}/healthz`)
    .then((r) => r.json())
    .then((body) => body?.status === 'ok')
    .catch(() => false)
}
record(signalingReady, '信令服务就绪', `port=${SIG_PORT}`)

// ---------- 3.5 信令端口托管网页控制端 ----------

const webDistDir = join(rootDir, 'packages', 'web', 'dist')
const hostedIndex = await fetch(`http://127.0.0.1:${SIG_PORT}/`).catch(() => null)
const indexHtml = hostedIndex ? await hostedIndex.text() : ''
record(
  hostedIndex?.status === 200 &&
    (hostedIndex.headers.get('content-type') ?? '').includes('text/html') &&
    indexHtml.includes('Orange Desk'),
  '信令端口直接托管网页控制端首页',
  `status=${hostedIndex?.status ?? '无响应'}`,
)
const hostedApp = await fetch(`http://127.0.0.1:${SIG_PORT}/app.js`).catch(() => null)
const hostedAppBytes = hostedApp ? Buffer.from(await hostedApp.arrayBuffer()) : null
const distAppBytes = readFileSync(join(webDistDir, 'app.js'))
record(
  hostedApp?.status === 200 && hostedAppBytes !== null && hostedAppBytes.equals(distAppBytes),
  '托管的 app.js 与构建产物逐字节一致',
)
const hostedManifest = await fetch(`http://127.0.0.1:${SIG_PORT}/manifest.webmanifest`).catch(() => null)
record(
  hostedManifest?.status === 200 &&
    (hostedManifest.headers.get('content-type') ?? '').includes('manifest+json'),
  'PWA manifest 可访问',
)
const hostedIcon = await fetch(`http://127.0.0.1:${SIG_PORT}/icon-192.png`).catch(() => null)
record(
  hostedIcon?.status === 200 && (hostedIcon.headers.get('content-type') ?? '') === 'image/png',
  'PWA 图标可访问',
)
const traversal = await fetch(`http://127.0.0.1:${SIG_PORT}/%2e%2e%2fpackage.json`).catch(() => null)
const missingFile = await fetch(`http://127.0.0.1:${SIG_PORT}/no-such-file.js`).catch(() => null)
record(
  traversal !== null && traversal.status !== 200 && missingFile?.status === 404,
  '静态托管防路径穿越且缺失文件返回 404',
  `穿越=${traversal?.status ?? '无响应'}，缺失=${missingFile?.status ?? '无响应'}`,
)

// ---------- 4. 假主机（原始 WebSocket 被控端） ----------

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function bytesToBase64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytes(value) {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const fakeHost = {
  ws: null,
  sessionId: null,
  controllerId: null,
  invite: null,
  hostPublicKey: null,
  hostPrivateKey: null,
  sharedKey: null,
  relayStarted: false,
  decrypted: [],
  ended: false,
  errors: [],
  lastVerdict: null,
  trustGranted: false,
  pathUpgrades: [],
  rejectNextInvite: false,
  silenceNextInvite: false,
  cancelledSessionId: null,
}

// 无人值守与已记住设备都用共享包 AccessGuard 做真实证明校验。
const unattendedGuard = new AccessGuard()
unattendedGuard.setKey(await deriveAccessKey(UNATTENDED_SECRET))
const trustedGuard = new AccessGuard()

function fakeSend(type, payload) {
  fakeHost.ws?.send(JSON.stringify(createMessage(type, payload)))
}

/** 假主机侧加密一条业务消息（与页面 SessionCrypto.seal 同构）。 */
async function fakeSeal(message) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await webcrypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(`orangedesk:e2ee:${E2EE_VERSION}`),
    },
    fakeHost.sharedKey,
    encoder.encode(JSON.stringify(message)),
  )
  return {
    kind: 'sealed',
    v: E2EE_VERSION,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(ciphertext)),
  }
}

/** 进入下一阶段前清空按会话累积的假主机状态。 */
function resetFakeHostSession() {
  fakeHost.sessionId = null
  fakeHost.invite = null
  fakeHost.hostPublicKey = null
  fakeHost.hostPrivateKey = null
  fakeHost.sharedKey = null
  fakeHost.relayStarted = false
  fakeHost.decrypted = []
  fakeHost.ended = false
  fakeHost.errors = []
  fakeHost.lastVerdict = null
  fakeHost.pathUpgrades = []
  fakeHost.rejectNextInvite = false
  fakeHost.silenceNextInvite = false
  fakeHost.cancelledSessionId = null
}

/** 收到「会话中切屏」请求后回报两块虚拟显示器（协议同 data-channel display-list）。 */
async function fakeReplyDisplayList() {
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({
      kind: 'display-list',
      sources: [
        { id: 'screen-0', name: '显示器 1', displayId: 'DISPLAY-1', width: 1920, height: 1080 },
        { id: 'screen-1', name: '显示器 2', displayId: 'DISPLAY-2', width: 2560, height: 1440 },
      ],
    }),
  })
}

/** 封一条业务消息并经中继转发给页面（与 fakeReplyDisplayList 同构的通用助手）。 */
async function fakeSealSend(message) {
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal(message),
  })
}

// ---- 假被控端文件系统（远程文件管理断言用） ----
const FAKE_FS_DIR_PATH = 'D:\\资料'
const FAKE_FS_DOC_PATH = 'D:\\资料\\报告.docx'
const FAKE_FS_CHUNK_SIZE = 12_288
const fakeFsDocBytes = new Uint8Array(3 * FAKE_FS_CHUNK_SIZE)
for (let index = 0; index < fakeFsDocBytes.length; index += 1) {
  fakeFsDocBytes[index] = (index * 7 + 13) % 251
}
const fakeFsDocSha = [...new Uint8Array(await webcrypto.subtle.digest('SHA-256', fakeFsDocBytes))]
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('')

/** 收到 fs-list 后按路径回目录列表：根有目录+文件，D:\ 为空，资料目录有文档。 */
async function fakeReplyFsList(request) {
  if (request.path === '') {
    await fakeSealSend({
      kind: 'fs-list-result',
      requestId: request.requestId,
      ok: true,
      path: '',
      entries: [
        { name: '资料', path: FAKE_FS_DIR_PATH, isDir: true, size: 0, modifiedAt: 1 },
        { name: '说明.txt', path: 'D:\\说明.txt', isDir: false, size: 1234, modifiedAt: 1 },
      ],
    })
    return
  }
  if (request.path === 'D:\\') {
    await fakeSealSend({
      kind: 'fs-list-result',
      requestId: request.requestId,
      ok: true,
      path: 'D:\\',
      parent: '',
      entries: [],
    })
    return
  }
  if (request.path === FAKE_FS_DIR_PATH) {
    await fakeSealSend({
      kind: 'fs-list-result',
      requestId: request.requestId,
      ok: true,
      path: FAKE_FS_DIR_PATH,
      parent: 'D:\\',
      entries: [
        {
          name: '报告.docx',
          path: FAKE_FS_DOC_PATH,
          isDir: false,
          size: fakeFsDocBytes.length,
          modifiedAt: 1,
        },
      ],
    })
    return
  }
  await fakeSealSend({
    kind: 'fs-list-result',
    requestId: request.requestId,
    ok: false,
    error: 'not-found',
  })
}

/** 收到 fs-read 后应答能否开始，再把文档经文件传输通道发回（relPath 用于文件夹下载）。 */
async function fakeServeFsFile(fileId, name, relPath) {
  await fakeSealSend({
    kind: 'file-start',
    meta: {
      id: fileId,
      name,
      size: fakeFsDocBytes.length,
      mime: 'application/octet-stream',
      chunkSize: FAKE_FS_CHUNK_SIZE,
      totalChunks: 3,
      createdAt: Date.now(),
      ...(relPath ? { relPath } : {}),
    },
  })
  for (let index = 0; index < 3; index += 1) {
    await fakeSealSend({
      kind: 'file-chunk',
      chunk: {
        id: fileId,
        index,
        data: bytesToBase64(fakeFsDocBytes.slice(index * FAKE_FS_CHUNK_SIZE, (index + 1) * FAKE_FS_CHUNK_SIZE)),
      },
    })
  }
  await fakeSealSend({ kind: 'file-end', result: { id: fileId, ok: true } })
}

async function fakeReplyFsRead(request) {
  if (request.path !== FAKE_FS_DOC_PATH) {
    await fakeSealSend({ kind: 'fs-read-result', requestId: request.requestId, ok: false, error: 'not-found' })
    return
  }
  await fakeSealSend({
    kind: 'fs-read-result',
    requestId: request.requestId,
    ok: true,
    name: '报告.docx',
    size: fakeFsDocBytes.length,
  })
  await fakeServeFsFile('verify-fsread-1', '报告.docx', undefined)
}

async function fakeReplyFsReadDir(request) {
  if (request.path !== FAKE_FS_DIR_PATH) {
    await fakeSealSend({ kind: 'fs-read-result', requestId: request.requestId, ok: false, error: 'not-dir' })
    return
  }
  await fakeSealSend({
    kind: 'fs-read-result',
    requestId: request.requestId,
    ok: true,
    name: '资料',
    size: fakeFsDocBytes.length,
    fileCount: 1,
  })
  await fakeServeFsFile('verify-fsdir-1', '资料\\报告.docx', '资料\\报告.docx')
}

async function fakeDecrypt(message) {
  if (!fakeHost.sharedKey || message?.kind !== 'sealed') return null
  try {
    const plaintext = await webcrypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(message.iv),
        additionalData: encoder.encode(`orangedesk:e2ee:${E2EE_VERSION}`),
      },
      fakeHost.sharedKey,
      base64ToBytes(message.data),
    )
    return JSON.parse(decoder.decode(plaintext))
  } catch {
    return null
  }
}

async function fakeHandleKeyExchange(publicKey) {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
    'deriveKey',
  ])
  fakeHost.hostPrivateKey = pair.privateKey
  const spki = await webcrypto.subtle.exportKey('spki', pair.publicKey)
  fakeHost.hostPublicKey = bytesToBase64(new Uint8Array(spki))
  const remote = await webcrypto.subtle.importKey(
    'spki',
    base64ToBytes(publicKey),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const params = { name: 'ECDH', public: remote }
  fakeHost.sharedKey = await webcrypto.subtle.deriveKey(
    params,
    pair.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  fakeSend('session-key', {
    sessionId: fakeHost.sessionId,
    publicKey: fakeHost.hostPublicKey,
    algorithm: 'ECDH-P256',
  })
}

async function connectFakeHost() {
  const ws = new WebSocket(`ws://127.0.0.1:${SIG_PORT}`)
  fakeHost.ws = ws
  ws.on('message', (raw) => {
    void (async () => {
      let message
      try {
        message = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (message.type === 'session-invite' && message.payload.hostId === HOST_ID) {
        fakeHost.sessionId = message.payload.sessionId
        fakeHost.controllerId = message.payload.controllerId
        fakeHost.invite = message.payload
        // 测试钩子：明确拒绝下一次邀请（模拟恢复重邀时被控端用户点「拒绝」）。
        if (fakeHost.rejectNextInvite) {
          fakeHost.rejectNextInvite = false
          fakeSend('session-reject', { sessionId: fakeHost.sessionId, reason: 'reject-user' })
          return
        }
        // 测试钩子：对下一次邀请完全不应答（模拟被控端卡住/弹窗无人处理），
        // 用于验证控制端恢复放弃后发送 session-cancel 清理会话。
        if (fakeHost.silenceNextInvite) {
          fakeHost.silenceNextInvite = false
          return
        }
        const mode = message.payload.accessMode ?? 'pairing'
        if (mode === 'unattended' || mode === 'trusted') {
          const guard = mode === 'unattended' ? unattendedGuard : trustedGuard
          const verdict = await guard.verify(
            {
              sessionId: message.payload.sessionId,
              hostId: message.payload.hostId,
              controllerId: message.payload.controllerId,
            },
            message.payload.accessProof ?? '',
          )
          fakeHost.lastVerdict = { mode, verdict }
          if (verdict === 'ok') fakeSend('session-accept', { sessionId: fakeHost.sessionId })
          else {
            fakeSend('session-reject', {
              sessionId: fakeHost.sessionId,
              reason: VERDICT_REASON[verdict] ?? 'access-invalid-proof',
            })
          }
          return
        }
        fakeSend('session-accept', { sessionId: fakeHost.sessionId })
        return
      }
      if (message.type === 'session-key' && message.payload.sessionId === fakeHost.sessionId) {
        if (!fakeHost.hostPublicKey) await fakeHandleKeyExchange(message.payload.publicKey)
        return
      }
      if (message.type === 'path-upgrade' && message.payload.sessionId === fakeHost.sessionId) {
        fakeHost.pathUpgrades.push(message.payload)
        return
      }
      if (message.type === 'relay-start') {
        fakeHost.relayStarted = true
        return
      }
      if (message.type === 'relay-data' && message.payload.targetId === HOST_ID) {
        const plain = await fakeDecrypt(message.payload.message)
        if (plain) {
          fakeHost.decrypted.push(plain)
          if (plain.kind === 'display-list-request') await fakeReplyDisplayList()
          if (plain.kind === 'fs-list') await fakeReplyFsList(plain)
          if (plain.kind === 'fs-read') await fakeReplyFsRead(plain)
          if (plain.kind === 'fs-read-dir') await fakeReplyFsReadDir(plain)
        } else {
          fakeHost.errors.push('sealed 消息解密失败')
        }
        return
      }
      if (message.type === 'session-end') {
        fakeHost.ended = true
        return
      }
      if (message.type === 'session-cancel') {
        fakeHost.cancelledSessionId = message.payload.sessionId
        return
      }
      if (message.type === 'error') {
        console.log('[fake-host error]', message.payload?.code, message.payload?.message)
        return
      }
    })()
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  fakeSend('hello', {
    device: {
      id: HOST_ID,
      name: HOST_NAME,
      platform: 'windows',
      arch: 'x64',
      appVersion: '0.0.0-verify',
      status: 'online',
      lastSeenAt: Date.now(),
      capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
    },
  })
  // 定期心跳，避免被服务端按超时清扫。
  const heartbeat = setInterval(() => {
    if (fakeHost.ws?.readyState === WebSocket.OPEN) fakeSend('ping', { timestamp: Date.now() })
  }, 10_000)
  ws.on('close', () => clearInterval(heartbeat))
  // 等待 hello-ack。
  const acked = await new Promise((resolve) => {
    const onMessage = (raw) => {
      try {
        const message = JSON.parse(raw.toString())
        if (message.type === 'hello-ack') {
          ws.off('message', onMessage)
          resolve(true)
        }
      } catch {
        // 忽略非 JSON。
      }
    }
    ws.on('message', onMessage)
    setTimeout(() => resolve(false), 5_000)
  })
  return acked
}

const hostAcked = await connectFakeHost()
record(hostAcked, '假主机注册到信令服务')

// ---------- 5. 启动 Electron 加载网页 ----------

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const userData = join(tmpdir(), 'orangedesk-link', `web-verify-${process.pid}`)
mkdirSync(userData, { recursive: true })
const pageUrl = `http://127.0.0.1:${httpPort}/index.html?server=ws://127.0.0.1:${SIG_PORT}&name=验证网页端`
const electron = spawn(
  join(rootDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
  [
    pageUrl,
    `--user-data-dir=${userData}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-sandbox',
  ],
  { cwd: rootDir, env, stdio: 'ignore' },
)

// ---------- 6. CDP 驱动 ----------

class Cdp {
  constructor(port) {
    this.port = port
    this.ws = null
    this.nextId = 0
    this.pending = new Map()
  }

  async attach(matchUrl) {
    const deadline = Date.now() + 25_000
    let target = null
    while (!target && Date.now() < deadline) {
      const list = await fetch(`http://127.0.0.1:${this.port}/json/list`)
        .then((r) => r.json())
        .catch(() => [])
      target =
        list.find(
          (item) => item.type === 'page' && item.webSocketDebuggerUrl && item.url?.includes(matchUrl),
        ) ?? null
      if (!target) await sleep(300)
    }
    if (!target) throw new Error('CDP 未找到网页控制端页面')
    this.ws = new WebSocket(target.webSocketDebuggerUrl)
    this.ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      const resolver = this.pending.get(message.id)
      if (resolver) {
        this.pending.delete(message.id)
        resolver(message)
      }
    })
    await new Promise((resolve) => this.ws.once('open', resolve))
  }

  call(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, (message) => {
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => reject(new Error(`CDP ${method} 超时`)), 15_000)
    })
  }

  async evaluate(expression) {
    const result = await this.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    return result.result?.value
  }
}

async function poll(expression, predicate, timeoutMs, interval = 300) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.evaluate(expression)
      if (predicate(last)) return last
    } catch {
      // 页面导航瞬间可能失败，继续等待。
    }
    await sleep(interval)
  }
  return last
}

const cdp = new Cdp(CDP_PORT)
let cdpReady = false
let pageExceptions = 0
try {
  await cdp.attach('index.html')
  cdpReady = true
  // 打开页面控制台与异常采集：失败时能直接看到页面内报错。
  await cdp.call('Runtime.enable')
  // 文件下载重定向到临时目录，避免验证脚本把文件落进系统下载目录。
  const downloadDir = join(tmpdir(), 'orangedesk-link', `web-verify-downloads-${process.pid}`)
  mkdirSync(downloadDir, { recursive: true })
  await cdp
    .call('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: false,
    })
    .catch(() => undefined)
  cdp.ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    if (message.method === 'Runtime.exceptionThrown') {
      pageExceptions += 1
      const detail = message.params.exceptionDetails
      console.log('[page exception]', detail?.exception?.description ?? detail?.text ?? 'unknown')
    }
  })
} catch (error) {
  console.log(`CDP 连接失败：${error.message}`)
}
record(cdpReady, 'Electron 加载网页控制端')

if (cdpReady) {
  const badge = await poll(`document.getElementById('signalingBadge')?.textContent ?? ''`, (text) => text === '已连接', 15_000)
  record(badge === '已连接', '页面连接信令服务', `徽标=${badge}`)

  const listed = await poll(
    `document.getElementById('deviceItems')?.textContent ?? ''`,
    (text) => text.includes(HOST_NAME),
    10_000,
  )
  record(Boolean(listed?.includes(HOST_NAME)), '设备列表出现假主机')

  // 发起配对连接。
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  await cdp.evaluate(`(() => {
    const input = document.getElementById('pairingCode');
    input.value = '${PAIRING_CODE}';
    document.getElementById('pairingConfirm').click();
    return true;
  })()`)

  const inviteOk = await poll('1', () => fakeHost.invite !== null, 8_000)
  record(
    fakeHost.invite?.accessMode === 'pairing' && fakeHost.invite?.pairingCode === PAIRING_CODE,
    '配对邀请送达被控端',
    `accessMode=${fakeHost.invite?.accessMode}`,
  )
  record(
    typeof fakeHost.controllerId === 'string' && fakeHost.controllerId.length > 0,
    '邀请携带控制端身份',
  )

  const keyOk = await poll('1', () => fakeHost.hostPublicKey !== null, 8_000)
  record(keyOk, '控制端广播会话公钥（ECDH）')

  const relayBadge = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(relayBadge === '中继模式' && fakeHost.relayStarted, 'P2P 超时后自动降级中继', `徽标=${relayBadge}`)

  const security = await poll(
    `document.getElementById('securityCode')?.textContent ?? ''`,
    (text) => /安全码 \\d{6}/.test(text),
    8_000,
  )
  record(/安全码 \d{6}/.test(security ?? ''), '安全码显示且加密就绪', String(security))

  // 输入闭环：真实鼠标事件走页面监听 → 加密 → 中继 → 假主机解密。
  // 模式切换到中继后画面元素会重建，稍作停顿避免事件落在布局变化瞬间。
  await sleep(500)
  // 页面侧探针：统计画面区域是否真的收到指针/键盘事件，失败时输出定位。
  await cdp.evaluate(`(() => {
    window.__probe = { pointerdown: 0, pointerup: 0, keydown: 0, keyup: 0, stageRect: '' };
    const stageEl = document.getElementById('stage');
    const r = stageEl.getBoundingClientRect();
    window.__probe.stageRect = JSON.stringify({ left: r.left, top: r.top, width: r.width, height: r.height });
    stageEl.addEventListener('pointerdown', () => { window.__probe.pointerdown += 1; }, true);
    stageEl.addEventListener('pointerup', () => { window.__probe.pointerup += 1; }, true);
    window.addEventListener('keydown', () => { window.__probe.keydown += 1; }, true);
    window.addEventListener('keyup', () => { window.__probe.keyup += 1; }, true);
    return true;
  })()`)
  const rect = await cdp.evaluate(`(() => {
    const r = document.getElementById('stage').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 })
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 })
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 })
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 })
  await sleep(400)
  console.log('[probe]', JSON.stringify(await cdp.evaluate(`window.__probe`)))

  const inputOk = await poll('1', () => fakeHost.decrypted.some((item) => item.kind === 'input'), 8_000)
  const mouseEvents = fakeHost.decrypted.filter((item) => item.kind === 'input' && item.event?.type?.startsWith('mouse'))
  const keyEvents = fakeHost.decrypted.filter((item) => item.kind === 'input' && item.event?.type?.startsWith('key'))
  record(inputOk && mouseEvents.length >= 2, '鼠标事件加密到达被控端', `mouse=${mouseEvents.length}`)
  record(keyEvents.length >= 2, '键盘事件加密到达被控端', `key=${keyEvents.length}`)
  record(
    fakeHost.errors.length === 0,
    'sealed 信封全部解密成功',
    `解密 ${fakeHost.decrypted.length} 条，错误 ${fakeHost.errors.length}`,
  )

  // SAS 与聊天。
  await cdp.evaluate(`document.getElementById('sasButton').click()`)
  const sasOk = await poll('1', () => fakeHost.decrypted.some((item) => item.kind === 'sas'), 6_000)
  record(sasOk, 'Ctrl+Alt+Del 请求到达被控端')

  await cdp.evaluate(`(() => {
    document.getElementById('chatInput').value = '你好网页控制端';
    document.getElementById('chatSend').click();
    return true;
  })()`)
  const chatOk = await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'chat' && item.text === '你好网页控制端'),
    6_000,
  )
  record(chatOk, '聊天消息加密到达被控端')

  // 画质档位：页面下拉切换后 quality-set 经加密数据通道到达被控端。
  await cdp.evaluate(`(() => {
    const select = document.getElementById('qualitySelect');
    select.value = 'sharp';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  const qualityOk = await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'quality-set' && item.profile === 'sharp'),
    6_000,
  )
  record(qualityOk, '画质档位切换加密到达被控端')

  // 声音开关：解除远端视频静音（P2P 远端流自带音频轨）。
  await cdp.evaluate(`document.getElementById('soundButton').click()`)
  const unmuted = await poll(
    `document.getElementById('remoteVideo')?.muted ?? true`,
    (value) => value === false,
    3_000,
  )
  record(unmuted === false, '声音开关可解除远端视频静音')

  // 会话中切屏：请求 → 被控端回报显示器列表 → 页面渲染选项 → 选回 display-select。
  await cdp.evaluate(`document.getElementById('displayButton').click()`)
  const listReqOk = await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'display-list-request'),
    6_000,
  )
  record(listReqOk, '切屏请求加密到达被控端')
  const displayCount = await poll(
    `document.getElementById('displayItems')?.children.length ?? 0`,
    (count) => count === 2,
    8_000,
  )
  record(displayCount === 2, '被控端回报显示器列表且页面渲染选项', `选项=${displayCount}`)
  await cdp.evaluate(`document.getElementById('displayItems').children[1]?.click()`)
  const selectOk = await poll(
    '1',
    () =>
      fakeHost.decrypted.some((item) => item.kind === 'display-select' && item.sourceId === 'screen-1'),
    6_000,
  )
  record(selectOk, '选定显示器后切换请求加密到达被控端')

  // 文件下载：被控端发一个小文件（sealed），页面拼片、算 sha256 并回落盘回执。
  const verifyFileBytes = webcrypto.getRandomValues(new Uint8Array(5_000))
  const verifyFileChunkSize = 2_000
  const verifyFileChunks = []
  for (let offset = 0; offset < verifyFileBytes.length; offset += verifyFileChunkSize) {
    verifyFileChunks.push(bytesToBase64(verifyFileBytes.slice(offset, offset + verifyFileChunkSize)))
  }
  const verifyFileSha = [...new Uint8Array(await webcrypto.subtle.digest('SHA-256', verifyFileBytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  const verifyFileId = 'verify-file-1'
  const sealedFileMessages = [
    {
      kind: 'file-start',
      meta: {
        id: verifyFileId,
        name: '验证文件.txt',
        size: verifyFileBytes.length,
        mime: 'text/plain',
        chunkSize: verifyFileChunkSize,
        totalChunks: verifyFileChunks.length,
        createdAt: Date.now(),
      },
    },
    ...verifyFileChunks.map((data, index) => ({
      kind: 'file-chunk',
      chunk: { id: verifyFileId, index, data },
    })),
    { kind: 'file-end', result: { id: verifyFileId, ok: true } },
  ]
  for (const fileMessage of sealedFileMessages) {
    fakeSend('relay-data', {
      sessionId: fakeHost.sessionId,
      targetId: fakeHost.controllerId,
      message: await fakeSeal(fileMessage),
    })
  }
  // poll 只作为等待器（返回表达式求值结果），取回执要在等待后用 find 单独取。
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some((item) => item.kind === 'file-receipt' && item.id === verifyFileId),
    12_000,
  )
  const fileReceipt =
    fakeHost.decrypted.find((item) => item.kind === 'file-receipt' && item.id === verifyFileId) ?? null
  record(
    fileReceipt?.ok === true && fileReceipt?.sha256 === verifyFileSha,
    '网页接收文件并回传 sha256 一致的回执',
    `sha256=${fileReceipt?.sha256 ?? '无'}`,
  )
  const filePanelText = await poll(
    `document.getElementById('fileItems')?.textContent ?? ''`,
    (text) => text.includes('验证文件.txt') && text.includes('已完成'),
    6_000,
  )
  record(
    Boolean(filePanelText?.includes('验证文件.txt') && filePanelText?.includes('已完成')),
    '文件接收进度在页面展示完成',
  )

  // 文件上传：页面选择文件后经加密通道发往被控端，被控端回确认回执后页面标记已发送。
  const uploadDir = join(tmpdir(), 'orangedesk-link', `web-verify-upload-${process.pid}`)
  mkdirSync(uploadDir, { recursive: true })
  const uploadPath = join(uploadDir, '上传验证.txt')
  writeFileSync(uploadPath, webcrypto.getRandomValues(new Uint8Array(30_000)))
  await cdp.call('DOM.enable').catch(() => undefined)
  const domRoot = await cdp.call('DOM.getDocument')
  const fileInputNode = await cdp.call('DOM.querySelector', {
    nodeId: domRoot.root.nodeId,
    selector: '#fileInput',
  })
  await cdp.call('DOM.setFileInputFiles', { files: [uploadPath], nodeId: fileInputNode.nodeId })
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-start' && item.meta?.name === '上传验证.txt',
      ),
    8_000,
  )
  record(
    fakeHost.decrypted.some((item) => item.kind === 'file-start' && item.meta?.name === '上传验证.txt'),
    '上传文件头加密到达被控端',
  )
  const uploadFileId =
    fakeHost.decrypted.find((item) => item.kind === 'file-start' && item.meta?.name === '上传验证.txt')
      ?.meta?.id ?? ''
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'file-end' && item.result?.id === uploadFileId),
    10_000,
  )
  const uploadEnd = fakeHost.decrypted.some(
    (item) => item.kind === 'file-end' && item.result?.id === uploadFileId,
  )
  // 分片在 file-end 之前发送，等 file-end 解密后再统计才完整。
  const uploadChunks = fakeHost.decrypted.filter(
    (item) => item.kind === 'file-chunk' && item.chunk?.id === uploadFileId,
  )
  record(
    uploadEnd && uploadChunks.length === 3,
    '上传分片完整到达被控端',
    `分片=${uploadChunks.length}/3`,
  )
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({ kind: 'file-receipt', id: uploadFileId, ok: true }),
  })
  const uploadDone = await poll(
    `document.getElementById('fileItems')?.textContent ?? ''`,
    (text) => text.includes('上传验证.txt') && text.includes('已发送'),
    6_000,
  )
  record(
    Boolean(uploadDone?.includes('上传验证.txt') && uploadDone?.includes('已发送')),
    '落盘回执驱动页面标记发送完成',
  )

  // 断点续传（接收端）：先发文件头与前两片，再询问已收位图；
  // 页面应答后补发缺失分片，文件应完整接收并回传 sha256 一致的回执。
  const resumeChunkSize = 12_288
  const resumeFileBytes = webcrypto.getRandomValues(new Uint8Array(4 * resumeChunkSize))
  const resumeFileSha = [...new Uint8Array(await webcrypto.subtle.digest('SHA-256', resumeFileBytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  const resumeFileId = 'verify-resume-1'
  const sendResumeMessage = async (message) => {
    fakeSend('relay-data', {
      sessionId: fakeHost.sessionId,
      targetId: fakeHost.controllerId,
      message: await fakeSeal(message),
    })
  }
  await sendResumeMessage({
    kind: 'file-start',
    meta: {
      id: resumeFileId,
      name: '断点续传验证.bin',
      size: resumeFileBytes.length,
      mime: 'application/octet-stream',
      chunkSize: resumeChunkSize,
      totalChunks: 4,
      createdAt: Date.now(),
    },
  })
  for (const index of [0, 1]) {
    await sendResumeMessage({
      kind: 'file-chunk',
      chunk: {
        id: resumeFileId,
        index,
        data: bytesToBase64(resumeFileBytes.slice(index * resumeChunkSize, (index + 1) * resumeChunkSize)),
      },
    })
  }
  // 状态请求排在分片之后，页面按到达顺序处理后才应答位图。
  await sendResumeMessage({ kind: 'file-state-request', id: resumeFileId })
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-state' && item.state?.id === resumeFileId,
      ),
    8_000,
  )
  const resumeState = fakeHost.decrypted.find(
    (item) => item.kind === 'file-state' && item.state?.id === resumeFileId,
  )?.state
  const resumeBitmapOk =
    resumeState?.totalChunks === 4 &&
    JSON.stringify(decodeMissingChunks(resumeState.bitmap, 4)) === JSON.stringify([2, 3])
  record(resumeBitmapOk, '续传位图正确回报已收分片', `bitmap=${resumeState?.bitmap ?? '无'}`)
  for (const index of [2, 3]) {
    await sendResumeMessage({
      kind: 'file-chunk',
      chunk: {
        id: resumeFileId,
        index,
        data: bytesToBase64(resumeFileBytes.slice(index * resumeChunkSize, (index + 1) * resumeChunkSize)),
      },
    })
  }
  await sendResumeMessage({ kind: 'file-end', result: { id: resumeFileId, ok: true } })
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-receipt' && item.id === resumeFileId,
      ),
    10_000,
  )
  const resumeReceipt = fakeHost.decrypted.find(
    (item) => item.kind === 'file-receipt' && item.id === resumeFileId,
  )
  record(
    resumeReceipt?.ok === true && resumeReceipt?.sha256 === resumeFileSha,
    '补发缺失分片后文件完整接收并回执',
    `sha256=${resumeReceipt?.sha256 ?? '无'}`,
  )

  // 远程文件管理：打开面板自动请求根目录，页面列出目录与文件条目。
  await cdp.evaluate(`document.getElementById('remoteFsButton').click()`)
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'fs-list' && item.path === ''),
    8_000,
  )
  const fsRootText = await poll(
    `document.getElementById('remoteFsItems')?.textContent ?? ''`,
    (text) => text.includes('资料') && text.includes('说明.txt'),
    6_000,
  )
  record(
    Boolean(fsRootText?.includes('资料') && fsRootText?.includes('说明.txt')),
    '远程文件面板列出根目录条目',
  )

  // 文件夹下载（根目录下的资料目录）：fs-read-dir 后文件带 relPath 到达，页面回执一致。
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#remoteFsItems .file-item')]
      .find((item) => item.textContent.includes('资料'))
    const button = [...row?.querySelectorAll('button') ?? []]
      .find((item) => item.textContent === '下载文件夹')
    button?.click()
  })()`)
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'fs-read-dir' && item.path === FAKE_FS_DIR_PATH,
      ),
    8_000,
  )
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-receipt' && item.id === 'verify-fsdir-1',
      ),
    10_000,
  )
  const fsDirReceipt = fakeHost.decrypted.find(
    (item) => item.kind === 'file-receipt' && item.id === 'verify-fsdir-1',
  )
  record(
    Boolean(fsDirReceipt?.ok === true && fsDirReceipt?.sha256 === fakeFsDocSha),
    '远程文件夹下载后回执 sha256 一致',
    `sha256=${fsDirReceipt?.sha256 ?? '无'}`,
  )

  // 进入「资料」目录：fs-list 携带目录路径，页面显示文档并出现上一级按钮。
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#remoteFsItems .file-item')]
      .find((item) => item.textContent.includes('资料'))
    row?.querySelector('button')?.click()
  })()`)
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'fs-list' && item.path === FAKE_FS_DIR_PATH,
      ),
    8_000,
  )
  const fsDirState = await poll(
    `document.getElementById('remoteFsItems')?.textContent + '||' + document.getElementById('fsUpButton')?.style.display`,
    (text) => text.includes('报告.docx') && !text.endsWith('||none'),
    6_000,
  )
  record(
    Boolean(fsDirState?.includes('报告.docx') && !fsDirState?.endsWith('||none')),
    '进入远程目录显示文档并出现上一级按钮',
  )

  // 文件夹下载：点「下载文件夹」触发 fs-read-dir，假被控端回传文件后页面回执一致。
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#remoteFsItems .file-item')]
      .find((item) => item.textContent.includes('报告.docx'))
    const button = [...row?.querySelectorAll('button') ?? []]
      .find((item) => item.textContent === '下载')
    button?.click()
  })()`)
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some((item) => item.kind === 'fs-read' && item.path === FAKE_FS_DOC_PATH),
    8_000,
  )
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-receipt' && item.id === 'verify-fsread-1',
      ),
    10_000,
  )
  const fsReadReceipt = fakeHost.decrypted.find(
    (item) => item.kind === 'file-receipt' && item.id === 'verify-fsread-1',
  )
  record(
    Boolean(fsReadReceipt?.ok === true && fsReadReceipt?.sha256 === fakeFsDocSha),
    '远程文件下载后回执 sha256 一致',
    `sha256=${fsReadReceipt?.sha256 ?? '无'}`,
  )

  // 上传到当前目录：选择文件后 file-start 携带 targetDir，页面收到回执后标记发送完成。
  const fsUploadPath = join(uploadDir, '远程目录上传.txt')
  writeFileSync(fsUploadPath, webcrypto.getRandomValues(new Uint8Array(10_000)))
  const fsDomRoot = await cdp.call('DOM.getDocument')
  const fsInputNode = await cdp.call('DOM.querySelector', {
    nodeId: fsDomRoot.root.nodeId,
    selector: '#fsFileInput',
  })
  await cdp.call('DOM.setFileInputFiles', { files: [fsUploadPath], nodeId: fsInputNode.nodeId })
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) =>
          item.kind === 'file-start' &&
          item.meta?.name === '远程目录上传.txt' &&
          item.meta?.targetDir === FAKE_FS_DIR_PATH,
      ),
    8_000,
  )
  const fsUploadStart = fakeHost.decrypted.find(
    (item) => item.kind === 'file-start' && item.meta?.name === '远程目录上传.txt',
  )
  record(
    Boolean(fsUploadStart?.meta?.targetDir === FAKE_FS_DIR_PATH),
    '上传文件头携带目标目录到达被控端',
    `targetDir=${fsUploadStart?.meta?.targetDir ?? '无'}`,
  )
  const fsUploadFileId = fsUploadStart?.meta?.id ?? ''
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-end' && item.result?.id === fsUploadFileId,
      ),
    10_000,
  )
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({ kind: 'file-receipt', id: fsUploadFileId, ok: true }),
  })

  // 远程电源：点「锁定」立即发出 sealed 指令；关机经确认框（打桩为同意）后发出。
  await cdp.evaluate(`document.getElementById('powerButton').click()`)
  await cdp.evaluate(`document.getElementById('powerLockButton').click()`)
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'remote-power' && item.action === 'lock'),
    8_000,
  )
  record(
    fakeHost.decrypted.some((item) => item.kind === 'remote-power' && item.action === 'lock'),
    '锁定指令加密到达被控端',
  )
  await cdp.evaluate(`window.confirm = () => true`)
  await cdp.evaluate(`document.getElementById('powerShutdownButton').click()`)
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'remote-power' && item.action === 'shutdown'),
    8_000,
  )
  record(
    fakeHost.decrypted.some((item) => item.kind === 'remote-power' && item.action === 'shutdown'),
    '关机指令经确认后加密到达被控端',
  )

  // 拖拽即传（对标桌面端）：合成 dragover/drop 事件，画面高亮且文件分片完整到达。
  await cdp.evaluate(`(() => {
    const file = new File([new TextEncoder().encode('拖拽发送验证内容')], '拖拽验证.txt', {
      type: 'text/plain',
    })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const stage = document.getElementById('stage')
    stage.dispatchEvent(
      new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }),
    )
    window.__dragActive = stage.classList.contains('drag-active')
    stage.dispatchEvent(
      new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
    )
    window.__dragCleared = !stage.classList.contains('drag-active')
  })()`)
  record(
    (await cdp.evaluate(`String(window.__dragActive === true && window.__dragCleared === true)`)) ===
      'true',
    '拖拽文件到画面高亮提示且松手清除',
  )
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-start' && item.meta?.name === '拖拽验证.txt',
      ),
    8_000,
  )
  const dragStart = fakeHost.decrypted.find(
    (item) => item.kind === 'file-start' && item.meta?.name === '拖拽验证.txt',
  )
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'file-end' && item.result?.id === dragStart?.meta?.id,
      ),
    8_000,
  )
  const dragChunks = fakeHost.decrypted.filter(
    (item) => item.kind === 'file-chunk' && item.chunk?.id === dragStart?.meta?.id,
  )
  const dragEnd = fakeHost.decrypted.some(
    (item) => item.kind === 'file-end' && item.result?.id === dragStart?.meta?.id,
  )
  record(
    Boolean(dragStart && dragEnd && dragChunks.length === 1),
    '拖拽文件分片完整到达被控端',
    `分片=${dragChunks.length}`,
  )
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({ kind: 'file-receipt', id: dragStart?.meta?.id ?? '', ok: true }),
  })

  // 剪贴板：被控端推送 sealed clipboard，页面展示文本并尝试写入浏览器剪贴板。
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({ kind: 'clipboard', text: '来自被控端的剪贴板文本' }),
  })
  const clipboardShown = await poll(
    `document.getElementById('clipboardReceived')?.textContent ?? ''`,
    (text) => text.includes('来自被控端的剪贴板文本'),
    6_000,
  )
  record(
    Boolean(clipboardShown?.includes('来自被控端的剪贴板文本')),
    '被控端剪贴板推送到达页面',
  )

  // 剪贴板发送：面板输入后 clipboard 消息加密到达被控端。
  await cdp.evaluate(`(() => {
    document.getElementById('clipboardButton').click();
    document.getElementById('clipboardInput').value = '网页端发送的剪贴板';
    document.getElementById('clipboardSend').click();
    return true;
  })()`)
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'clipboard' && item.text === '网页端发送的剪贴板'),
    6_000,
  )
  record(
    fakeHost.decrypted.some((item) => item.kind === 'clipboard' && item.text === '网页端发送的剪贴板'),
    '网页剪贴板发送加密到达被控端',
  )

  // 剪贴板图片/富文本（接收）：被控端推送带 PNG 图片与 HTML 的 clipboard，页面展示图片预览与富文本提示。
  const clipPngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const clipPngBase64 = bytesToBase64(clipPngBytes)
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({
      kind: 'clipboard',
      text: '带图片的剪贴板',
      image: clipPngBase64,
      html: '<b>带图片的剪贴板</b>',
    }),
  })
  const clipPreviewSrc = await poll(
    `document.getElementById('clipboardImagePreview')?.getAttribute('src') ?? ''`,
    (src) => src === `data:image/png;base64,${clipPngBase64}`,
    6_000,
  )
  const clipReceivedText = await cdp.evaluate(
    `document.getElementById('clipboardReceived')?.textContent ?? ''`,
  )
  record(
    clipPreviewSrc === `data:image/png;base64,${clipPngBase64}` &&
      Boolean(clipReceivedText?.includes('带图片的剪贴板')) &&
      Boolean(clipReceivedText?.includes('另含富文本内容')),
    '被控端剪贴板图片与富文本到达页面预览',
  )

  // 剪贴板图片（发送）：打桩 navigator.clipboard.read 返回文本+PNG，点读取后 sealed 消息带 image 到达被控端。
  const clipSendText = '图片发送测试'
  const stubbed = await cdp.evaluate(`(() => {
    const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
    if (!navigator.clipboard) {
      Object.defineProperty(navigator, 'clipboard', { value: {}, configurable: true });
    }
    navigator.clipboard.read = async () => ([{
      types: ['text/plain', 'image/png'],
      getType: async (type) => (type === 'text/plain' ? new Blob(['${clipSendText}'], { type: 'text/plain' }) : png),
    }]);
    document.getElementById('clipboardRead').click();
    return true;
  })()`)
  await poll(
    '1',
    () =>
      fakeHost.decrypted.some(
        (item) => item.kind === 'clipboard' && item.text === clipSendText && item.image === clipPngBase64,
      ),
    6_000,
  )
  record(
    stubbed &&
      fakeHost.decrypted.some(
        (item) => item.kind === 'clipboard' && item.text === clipSendText && item.image === clipPngBase64,
      ),
    '网页读取本机剪贴板图片加密到达被控端',
  )

  // 中继音频：被控端发一个 sealed relay-audio 块（100ms 静音 PCM16），
  // 页面经 Web Audio 播放；断言播放不破坏加密通道（随后聊天仍能到达）。
  const audioBytes = new Uint8Array(new Int16Array(1600).buffer)
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: await fakeSeal({
      kind: 'relay-audio',
      seq: 1,
      sampleRate: 16000,
      data: bytesToBase64(audioBytes),
    }),
  })
  await sleep(800)
  await cdp.evaluate(`(() => {
    document.getElementById('chatInput').value = '音频块之后通道仍可用';
    document.getElementById('chatSend').click();
    return true;
  })()`)
  await poll(
    '1',
    () => fakeHost.decrypted.some((item) => item.kind === 'chat' && item.text === '音频块之后通道仍可用'),
    6_000,
  )
  const audioChunkAlive = fakeHost.decrypted.some(
    (item) => item.kind === 'chat' && item.text === '音频块之后通道仍可用',
  )
  record(audioChunkAlive && pageExceptions === 0, '中继音频块播放后加密通道保持可用')

  // 路径升级：中继下每 20 秒自动尝试升级回直连（prepare），连不上则 abort 继续用中继。
  // 假主机不会 WebRTC 应答，8 秒超时后必须发出 abort 且模式保持中继。
  await poll(
    '1',
    () => fakeHost.pathUpgrades.some((item) => item.phase === 'prepare'),
    40_000,
  )
  const prepareSeen = fakeHost.pathUpgrades.some((item) => item.phase === 'prepare')
  record(prepareSeen, '中继下自动发起直连升级（prepare）')
  await poll(
    '1',
    () => fakeHost.pathUpgrades.some((item) => item.phase === 'abort'),
    20_000,
  )
  const abortSeen = fakeHost.pathUpgrades.some((item) => item.phase === 'abort')
  record(abortSeen, '直连升级超时后发出 abort 通知被控端')
  const modeAfterAbort = await cdp.evaluate(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
  )
  record(modeAfterAbort === '中继模式', '升级中止后会话保持中继模式', `徽标=${modeAfterAbort}`)

  // 断开回列表。
  await cdp.evaluate(`document.getElementById('disconnectButton').click()`)
  const backToList = await poll(
    `document.getElementById('sessionView')?.style.display ?? ''`,
    (value) => value === 'none',
    6_000,
  )
  record(backToList === 'none' && fakeHost.ended, '断开后回到设备列表并通知被控端')

  // ---------- 阶段 B：无人值守口令 ----------

  resetFakeHostSession()
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  await cdp.evaluate(`(() => {
    const radio = document.querySelector('input[name="credMode"][value="unattended"]');
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('unattendedSecret').value = '${UNATTENDED_SECRET}';
    document.getElementById('pairingConfirm').click();
    return true;
  })()`)
  const unattendedInvite = await poll('1', () => fakeHost.invite !== null, 8_000)
  record(
    fakeHost.invite?.accessMode === 'unattended' &&
      typeof fakeHost.invite?.accessProof === 'string' &&
      fakeHost.lastVerdict?.verdict === 'ok',
    '无人值守邀请携带会话绑定证明并通过被控端校验',
    `verdict=${fakeHost.lastVerdict?.verdict ?? '未收到'}`,
  )
  const unattendedRelay = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(unattendedRelay === '中继模式', '无人值守连接正常建立（降级中继）')

  // 被控端在加密通道内授权「记住此设备」。
  const trustedSecret = bytesToBase64(webcrypto.getRandomValues(new Uint8Array(32)))
  trustedGuard.setKey(
    Uint8Array.from(atob(trustedSecret), (char) => char.charCodeAt(0)),
  )
  const sealedTrust = await fakeSeal({
    kind: 'trust-grant',
    hostId: HOST_ID,
    hostName: HOST_NAME,
    platform: 'windows',
    secret: trustedSecret,
  })
  fakeSend('relay-data', {
    sessionId: fakeHost.sessionId,
    targetId: fakeHost.controllerId,
    message: sealedTrust,
  })
  const trustSaved = await poll(
    `localStorage.getItem('orangedesk.web.trusted') ?? ''`,
    (raw) => raw.includes(HOST_ID),
    8_000,
  )
  if (!trustSaved?.includes(HOST_ID)) {
    const pageState = await cdp.evaluate(
      `JSON.stringify({ toast: document.getElementById('toast')?.textContent, mode: document.getElementById('sessionMode')?.textContent })`,
    )
    console.log('[trust-diag]', pageState, 'decrypted=', fakeHost.decrypted.length, 'errors=', fakeHost.errors)
  }
  record(Boolean(trustSaved?.includes(HOST_ID)), '被控端授权后控制端落盘长期密钥')

  // ---------- 阶段 C：已记住设备免凭据直连 ----------

  await cdp.evaluate(`document.getElementById('disconnectButton').click()`)
  await poll(
    `document.getElementById('sessionView')?.style.display ?? ''`,
    (value) => value === 'none',
    6_000,
  )
  resetFakeHostSession()
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  const trustedPanel = await cdp.evaluate(
    `document.getElementById('pairingTrusted')?.style.display ?? ''`,
  )
  record(trustedPanel === 'block', '已记住设备展示免凭据直连入口')
  await cdp.evaluate(`document.getElementById('trustedConnect').click()`)
  const trustedInvite = await poll('1', () => fakeHost.invite !== null, 8_000)
  record(
    fakeHost.invite?.accessMode === 'trusted' && fakeHost.lastVerdict?.verdict === 'ok',
    '免凭据连接证明通过被控端校验',
    `verdict=${fakeHost.lastVerdict?.verdict ?? '未收到'}`,
  )
  const trustedRelay = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(trustedRelay === '中继模式', '免凭据连接正常建立（降级中继）')

  // ---------- 阶段 C2：断线自动恢复（被控端异常终止 → 控制端自动重连） ----------

  // 模拟被控端断网/进程退出：被控端发出无用户主动断开原因的 session-end
  // （真实场景由信令服务端在被控端 socket 断开后代发），控制端应
  // 用最近凭据（此处为已记住设备的长期密钥）自动重邀恢复会话。
  const firstSessionId = fakeHost.sessionId
  const verdictBefore = fakeHost.lastVerdict
  fakeSend('session-end', { sessionId: firstSessionId, reason: 'host-network-lost' })
  // 假主机的会话密钥守卫按「一次连接一个会话」设计；真实被控端崩溃恢复后
  // 是新进程新会话（新密钥对），这里同步复位假主机会话状态让新会话重新交换密钥。
  resetFakeHostSession()
  const reinvited = await poll(
    '1',
    () =>
      fakeHost.sessionId !== null &&
      fakeHost.sessionId !== firstSessionId &&
      fakeHost.lastVerdict !== verdictBefore &&
      fakeHost.lastVerdict?.verdict === 'ok',
    10_000,
  )
  record(
    Boolean(reinvited) &&
      fakeHost.invite?.accessMode === 'trusted' &&
      fakeHost.invite?.sessionId !== firstSessionId,
    '被控端异常终止后控制端自动用原凭据重邀恢复会话',
    `accessMode=${fakeHost.invite?.accessMode}`,
  )
  const recoveredRelay = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(
    recoveredRelay === '中继模式',
    '自动恢复后会话重回已连接（中继模式）',
    `徽标=${recoveredRelay}`,
  )
  const recoveredSecurity = await poll(
    `document.getElementById('securityCode')?.textContent ?? ''`,
    (text) => /安全码 \d{6}/.test(text),
    8_000,
  )
  record(
    /安全码 \d{6}/.test(recoveredSecurity ?? ''),
    '恢复后新会话重建加密通道（安全码重新可用）',
  )

  // ---------- 阶段 C3：用户主动断开不触发自动重连 ----------

  // 被控端以用户主动断开原因结束会话：控制端回到设备列表且不重邀
  // （否则被控端用户主动关闭的会话会被控制端单方面反复重开）。
  const userEndedSessionId = fakeHost.sessionId
  fakeSend('session-end', { sessionId: userEndedSessionId, reason: 'user-disconnect' })
  const backToListAfterUserEnd = await poll(
    `document.getElementById('sessionView')?.style.display ?? ''`,
    (value) => value === 'none',
    6_000,
  )
  await sleep(4_000)
  record(
    backToListAfterUserEnd === 'none' &&
      fakeHost.sessionId === userEndedSessionId &&
      fakeHost.invite?.sessionId === userEndedSessionId,
    '被控端用户主动断开后控制端回列表且不自动重连',
    `sessionId=${fakeHost.sessionId}`,
  )

  // ---------- 阶段 C4：恢复邀请被明确拒绝 → 控制端立即中止并保留拒绝原因 ----------

  // 重连（已记住设备）后模拟被控端异常终止触发恢复重邀；假主机明确拒绝这次
  // 恢复邀请（模拟被控端用户在确认弹窗点「拒绝」），控制端应立即中止恢复并
  // 展示拒绝原因，而不是等应答超时后被通用「自动重连失败」文案覆盖。
  resetFakeHostSession()
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  await cdp.evaluate(`document.getElementById('trustedConnect').click()`)
  const c4Invite = await poll('1', () => fakeHost.invite !== null, 8_000)
  const c4Relay = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(
    Boolean(c4Invite) && c4Relay === '中继模式' && fakeHost.invite?.accessMode === 'trusted',
    'C4 前置：免凭据重连建立（中继模式）',
    `mode=${c4Relay}`,
  )
  const c4SessionId = fakeHost.sessionId
  resetFakeHostSession()
  fakeHost.rejectNextInvite = true
  fakeSend('session-end', { sessionId: c4SessionId, reason: 'host-network-lost' })
  const c4RejectToast = await poll(
    `document.getElementById('toast')?.style.display === 'block' ? document.getElementById('toast').textContent : ''`,
    (text) => text.includes('对方拒绝了连接'),
    8_000,
  )
  record(
    Boolean(c4RejectToast?.includes('对方拒绝了连接')),
    '恢复邀请被明确拒绝后控制器立即提示拒绝原因',
    String(c4RejectToast),
  )
  const c4BackToList = await poll(
    `document.getElementById('sessionView')?.style.display ?? ''`,
    (value) => value === 'none',
    6_000,
  )
  record(c4BackToList === 'none', '恢复邀请被拒后控制器返回设备列表')
  // 关键回归点：应答等待上限约 15 秒，若恢复未中止，届时会被通用文案覆盖。
  // toast 4 秒自动隐藏，此时固定版应已隐藏（读空串），故障版会重新弹出通用文案。
  await sleep(16_500)
  const c4Overwrite = await cdp.evaluate(
    `document.getElementById('toast')?.style.display === 'block' ? document.getElementById('toast').textContent : ''`,
  )
  record(
    !c4Overwrite.includes('自动重连失败'),
    '恢复被拒后不再被「自动重连失败」通用文案覆盖',
    `toast=${c4Overwrite}`,
  )

  // ---------- 阶段 C5：恢复邀请无应答 → 放弃后发 session-cancel 清理会话 ----------

  // 重连后再次模拟被控端异常终止；这次假主机对恢复邀请完全不应答（模拟被控端
  // 卡住/确认弹窗无人处理），控制端应答等待超时放弃后应发送 session-cancel 让
  // 服务端清理会话（同时关闭被控端确认弹窗，避免用户稍后确认时卡在 connecting），
  // 并提示手动重试。
  resetFakeHostSession()
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  await cdp.evaluate(`document.getElementById('trustedConnect').click()`)
  await poll('1', () => fakeHost.invite !== null, 8_000)
  const c5Relay = await poll(
    `document.getElementById('sessionMode')?.textContent ?? ''`,
    (text) => text === '中继模式',
    25_000,
  )
  record(c5Relay === '中继模式', 'C5 前置：免凭据重连建立（中继模式）', `mode=${c5Relay}`)
  const c5SessionId = fakeHost.sessionId
  resetFakeHostSession()
  fakeHost.silenceNextInvite = true
  fakeSend('session-end', { sessionId: c5SessionId, reason: 'host-network-lost' })
  // 恢复重邀已发出但无应答：控制端约 15 秒后放弃并发 session-cancel 清理。
  const c5Cancelled = await poll('1', () => fakeHost.cancelledSessionId !== null, 25_000)
  record(
    Boolean(c5Cancelled) && fakeHost.cancelledSessionId === fakeHost.sessionId,
    '恢复放弃后发 session-cancel 清理会话并关闭被控端弹窗',
    `cancelled=${fakeHost.cancelledSessionId}`,
  )
  const c5Toast = await poll(
    `document.getElementById('toast')?.style.display === 'block' ? document.getElementById('toast').textContent : ''`,
    (text) => text.includes('自动重连失败'),
    8_000,
  )
  record(Boolean(c5Toast?.includes('自动重连失败')), '恢复放弃后提示手动重试', String(c5Toast))
  resetFakeHostSession()

  // ---------- 阶段 D：错误无人值守口令被拒绝 ----------

  await cdp.evaluate(`document.getElementById('disconnectButton').click()`)
  await poll(
    `document.getElementById('sessionView')?.style.display ?? ''`,
    (value) => value === 'none',
    6_000,
  )
  resetFakeHostSession()
  await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('#deviceItems button')].find((item) => !item.disabled);
    if (button) button.click();
    return true;
  })()`)
  await sleep(300)
  await cdp.evaluate(`(() => {
    document.getElementById('trustedOther').click();
    const radio = document.querySelector('input[name="credMode"][value="unattended"]');
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('unattendedSecret').value = '${WRONG_SECRET}';
    document.getElementById('pairingConfirm').click();
    return true;
  })()`)
  const wrongReject = await poll('1', () => fakeHost.lastVerdict !== null, 8_000)
  record(
    fakeHost.lastVerdict?.verdict === 'invalid-proof',
    '错误口令的证明被被控端拒绝',
    `verdict=${fakeHost.lastVerdict?.verdict ?? '未收到'}`,
  )
  const wrongToast = await poll(
    `document.getElementById('toast')?.style.display === 'block' ? document.getElementById('toast').textContent : ''`,
    (text) => text.includes('连接被拒绝'),
    8_000,
  )
  record(Boolean(wrongToast?.includes('连接被拒绝')), '控制端提示连接被拒绝', String(wrongToast))
  if (!Boolean(wrongToast?.includes('连接被拒绝'))) {
    const diag = await cdp
      .evaluate(
        `JSON.stringify({
          toastDisplay: document.getElementById('toast')?.style.display,
          toastText: document.getElementById('toast')?.textContent,
          badge: document.getElementById('signalingBadge')?.textContent,
          pairing: document.getElementById('pairing')?.style.display,
          session: document.getElementById('sessionView')?.style.display,
        })`,
      )
      .catch((error) => `diag-failed:${error.message}`)
    console.log('[stageD-diag]', diag, 'lastVerdict=', JSON.stringify(fakeHost.lastVerdict))
  }
}

// ---------- 7. 清理 ----------

electron.kill()
signaling.kill()
httpServer.close()
fakeHost.ws?.close()

console.log(`\\n共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`)
process.exit(failed > 0 ? 1 : 0)
