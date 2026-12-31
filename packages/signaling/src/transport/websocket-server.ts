import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer, type Server as SecureServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { extname, resolve, sep } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import {
  createMessage,
  DEFAULT_GROUP_ID,
  ErrorCode,
  INVITE_RATE_WINDOW_MS,
  SIGNAL_RATE_WINDOW_MS,
  TURN_CREDENTIAL_TTL_SECONDS,
  buildTurnUsername,
  isAccessProof,
  isDeviceName,
  isGroupId,
  isPairingCode,
  isRecord,
  normalizeMac,
  parseMessage,
  type DeviceInfo,
  type Message,
  type MessageType,
  type Platform,
  type TurnCredentialGrant,
} from '@orange-desk/shared'
import type { ServerConfig } from '../config.js'
import { DeviceRegistry } from '../registry/device-registry.js'
import { SessionManager } from '../session/session-manager.js'

/** 日志时间戳（本地时间 HH:MM:SS.mmm），用于关联连接问题的发生顺序。 */
function logTs(): string {
  const now = new Date()
  const pad = (value: number, width: number) => String(value).padStart(width, '0')
  return `${pad(now.getHours(), 2)}:${pad(now.getMinutes(), 2)}:${pad(now.getSeconds(), 2)}.${pad(now.getMilliseconds(), 3)}`
}

/** 需要逐条追踪的消息类型：会话生命周期、协商、中继控制。
 * 排除 ping/pong/relay-data/relay-frame/hello/wol 等高频类型，避免日志刷屏。 */
const TRACE_MESSAGE_TYPES = new Set<string>([
  'session-invite',
  'session-accept',
  'session-reject',
  'session-cancel',
  'session-end',
  'signal-offer',
  'signal-answer',
  'signal-ice',
  'session-key',
  'path-upgrade',
  'relay-start',
  'relay-stop',
])

const PLATFORMS: readonly Platform[] = ['windows', 'macos', 'linux', 'harmonyos', 'unknown']

interface ClientState {
  socket: WebSocket
  deviceId: string | null
  groupId: string
  remoteAddress: string
  helloTimer: NodeJS.Timeout
  messageTimes: number[]
  lastRateWarnAt: number
}

/** 将未经校验的对象解析为设备信息。 */
function parseDeviceInfo(value: unknown): DeviceInfo | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || value.id.length === 0) return null
  if (!isDeviceName(value.name)) return null
  if (!PLATFORMS.includes(value.platform as Platform)) return null
  if (typeof value.arch !== 'string' || typeof value.appVersion !== 'string') return null
  if (!isRecord(value.capabilities)) return null
  const capabilities = value.capabilities
  if (
    typeof capabilities.remoteControl !== 'boolean' ||
    typeof capabilities.fileTransfer !== 'boolean' ||
    typeof capabilities.clipboard !== 'boolean'
  ) {
    return null
  }

  return {
    id: value.id,
    name: value.name.trim(),
    platform: value.platform as Platform,
    arch: value.arch,
    appVersion: value.appVersion,
    status: 'online',
    lastSeenAt: Date.now(),
    capabilities: {
      remoteControl: capabilities.remoteControl,
      fileTransfer: capabilities.fileTransfer,
      clipboard: capabilities.clipboard,
      ...(typeof capabilities.unattended === 'boolean'
        ? { unattended: capabilities.unattended }
        : {}),
      ...(typeof capabilities.service === 'boolean' ? { service: capabilities.service } : {}),
      ...(typeof capabilities.secureDesktop === 'boolean'
        ? { secureDesktop: capabilities.secureDesktop }
        : {}),
    },
    // 唤醒 MAC 可选：非法值直接忽略，不使整条设备信息失效。
    ...(typeof value.wolMac === 'string' && normalizeMac(value.wolMac)
      ? { wolMac: normalizeMac(value.wolMac)! }
      : {}),
  }
}

/** 信令服务：设备注册、设备发现、会话路由与 WebRTC 信令转发。 */
export class SignalingServer {
  private readonly httpServer: Server | SecureServer
  private readonly wss: WebSocketServer
  private readonly devices = new DeviceRegistry()
  private readonly sessions = new SessionManager()
  private readonly clients = new Map<WebSocket, ClientState>()
  /** 每设备的邀请时间戳，用于抑制配对码暴力尝试。 */
  private readonly inviteTimes = new Map<string, number[]>()
  private heartbeatTimer: NodeJS.Timeout | null = null

  constructor(private readonly config: ServerConfig) {
    const requestHandler = (request: IncomingMessage, response: ServerResponse) => {
      if (request.url === '/healthz') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            status: 'ok',
            devices: this.devices.size,
            sessions: this.sessions.size,
            /** 仅暴露是否启用认证，不泄露令牌内容。 */
            secured: Boolean(this.config.accessToken),
            tls: Boolean(this.config.tlsCert && this.config.tlsKey),
          }),
        )
        return
      }
      if (request.url?.startsWith('/turn-credentials')) {
        this.handleTurnCredentials(request, response)
        return
      }
      if (this.config.webDir) {
        this.handleWebStatic(request, response)
        return
      }
      response.writeHead(404)
      response.end()
    }
    // 证书与私钥齐备时升级为 https，客户端即可用 wss:// 连接（公网部署必须）。
    this.httpServer =
      this.config.tlsCert && this.config.tlsKey
        ? createSecureServer(
            {
              cert: readFileSync(this.config.tlsCert),
              key: readFileSync(this.config.tlsKey),
            },
            requestHandler,
          )
        : createServer(requestHandler)
    // ws 默认 maxPayload 100 MiB 会截断放宽后的大剪贴板/文件消息（128MB 级 sealed 信封），
    // 显式提高到 256 MiB；发送端渲染层与限流队列共同约束实际用量。
    this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: 256 * 1024 * 1024 })
  }

  /**
  /** 网页控制端静态文件的 Content-Type 表；未知后缀按二进制下载。 */
  private static readonly webContentTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
  }

  /**
   * 网页控制端静态托管：配置了 webDir 时把 packages/web/dist 直接服务在信令端口上，
   * 手机打开 http://服务地址:端口 即可使用。只读、防路径穿越、不列目录。
   */
  private handleWebStatic(request: IncomingMessage, response: ServerResponse): void {
    const method = request.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    // 统一转绝对路径：相对 webDir（如测试/内嵌传入）与 resolve 出的绝对 filePath
    // 直接比较会误判为穿越而 403。
    const webRoot = resolve(this.config.webDir as string)
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
    } catch {
      response.writeHead(400)
      response.end()
      return
    }
    if (pathname.includes('\0')) {
      response.writeHead(400)
      response.end()
      return
    }
    if (pathname === '/') pathname = '/index.html'
    const filePath = resolve(webRoot, `.${pathname}`)
    // 路径穿越防护：解析结果必须仍位于网页目录内。
    if (filePath !== webRoot && !filePath.startsWith(webRoot.endsWith(sep) ? webRoot : webRoot + sep)) {
      response.writeHead(403)
      response.end()
      return
    }
    let content: Buffer
    try {
      content = readFileSync(filePath)
    } catch {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, {
      'content-type':
        SignalingServer.webContentTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      // 单文件产物无内容哈希，一律协商缓存，更新后刷新即生效。
      'cache-control': 'no-cache',
    })
    response.end(method === 'HEAD' ? undefined : content)
  }

  /**
   * TURN REST API：为已持有接入令牌的客户端签发临时 TURN 凭据。
   * coturn 配 `use-auth-secret` + 同一共享密钥即可校验 HMAC-SHA1，
   * 客户端不再保存长期 TURN 密码，凭据到期自动失效。
   */
  private handleTurnCredentials(request: IncomingMessage, response: ServerResponse): void {
    if (!this.config.turnSecret || !this.config.turnUrls?.length) {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'TURN 凭据签发未启用' }))
      return
    }

    const url = new URL(request.url ?? '/', 'http://localhost')
    const token = url.searchParams.get('token') ?? ''
    const deviceId = (url.searchParams.get('deviceId') ?? '').trim()
    // 与 hello 相同的接入令牌校验；开放模式（无令牌）下不额外设卡。
    if (this.config.accessToken && token !== this.config.accessToken) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: '接入令牌无效' }))
      return
    }
    if (!deviceId || deviceId.length > 128) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: '设备标识不合法' }))
      return
    }

    const ttlSeconds = this.config.turnTtlSeconds ?? TURN_CREDENTIAL_TTL_SECONDS
    const username = buildTurnUsername(deviceId, ttlSeconds)
    const credential = createHmac('sha1', this.config.turnSecret).update(username).digest('base64')
    response.writeHead(200, {
      'content-type': 'application/json',
      // 凭据按设备签发，禁止缓存复用。
      'cache-control': 'no-store',
    })
    response.end(
      JSON.stringify({
        urls: this.config.turnUrls,
        username,
        credential,
        ttl: Math.floor(Date.now() / 1000) + ttlSeconds,
      } satisfies TurnCredentialGrant),
    )
  }

  start(): Promise<void> {
    this.wss.on('connection', (socket) => this.handleConnection(socket))
    this.heartbeatTimer = setInterval(() => this.sweep(), this.config.heartbeatInterval)

    return new Promise((resolve, reject) => {
      // 监听错误同时经 httpServer 与 wss 抛出：两端都要接住，否则端口占用时
      // 未处理 error 事件会让整个进程崩溃（内嵌信令据此回退已有服务）。
      const onError = (error: Error): void => reject(error)
      this.httpServer.once('error', onError)
      this.wss.once('error', onError)
      this.httpServer.listen(this.config.port, this.config.host, () => {
        this.httpServer.off('error', onError)
        this.wss.off('error', onError)
        this.httpServer.on('error', (error) => console.error('[orangedesk] 信令服务错误', error))
        this.wss.on('error', (error) => console.error('[orangedesk] 信令 WebSocket 错误', error))
        console.log(
            `[${logTs()}][orangedesk] 信令服务已启动 ${this.config.tlsCert && this.config.tlsKey ? 'wss' : 'ws'}://${this.config.host}:${this.config.port}`,
        )
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    for (const socket of this.clients.keys()) socket.terminate()
    return new Promise((resolve) => {
      this.wss.close(() => this.httpServer.close(() => resolve()))
    })
  }

  private handleConnection(socket: WebSocket): void {
    if (this.wss.clients.size > this.config.maxConnections) {
      socket.close(4003, '服务连接数已满')
      return
    }

    const state: ClientState = {
      socket,
      deviceId: null,
      groupId: DEFAULT_GROUP_ID,
      remoteAddress:
        (socket as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress ??
        'unknown',
      messageTimes: [],
      lastRateWarnAt: 0,
      helloTimer: setTimeout(() => {
        if (!state.deviceId) socket.close(4004, '注册超时')
      }, this.config.helloTimeout),
    }
    this.clients.set(socket, state)
    console.log(`[${logTs()}][orangedesk] 新连接：remote=${state.remoteAddress}`)

    socket.on('message', (raw) => this.handleMessage(state, raw.toString()))
    socket.on('close', (code, reason) => this.handleDisconnect(state, code, reason?.toString()))
    socket.on('error', (error) => {
      console.warn(`[${logTs()}][orangedesk] 连接异常：`, error.message)
    })
  }

  private handleMessage(state: ClientState, raw: string): void {
    if (!this.passRateLimit(state)) return

    const message = parseMessage(raw)
    if (!message) {
      this.sendError(state, ErrorCode.BadRequest, '消息格式不合法或协议版本不匹配')
      return
    }

    // 逐消息追踪：会话/协商/中继控制类消息逐条记录，用于排查「会话不存在」类问题。
    if (TRACE_MESSAGE_TYPES.has(message.type)) {
      const payload = message.payload
      let detail = ''
      if (payload && typeof payload === 'object') {
        const record = payload as unknown as Record<string, unknown>
        const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
        const hostId = typeof record.hostId === 'string' ? record.hostId : ''
        detail = [sessionId ? `session=${sessionId}` : '', hostId ? `target=${hostId}` : '']
          .filter((item) => item !== '')
          .join(' ')
      }
      console.log(
        `[${logTs()}][orangedesk] ← ${message.type} device=${state.deviceId ?? '未注册'}${detail ? ` ${detail}` : ''}`,
      )
    }

    if (message.type !== 'hello') {
      if (!state.deviceId) {
        this.sendError(state, ErrorCode.Unauthorized, '请先完成设备注册', message.id)
        return
      }
      if (message.from !== undefined && message.from !== state.deviceId) {
        this.sendError(state, ErrorCode.Unauthorized, '消息来源与连接身份不一致', message.id)
        return
      }
    }

    switch (message.type) {
      case 'hello':
        this.handleHello(state, message)
        break
      case 'ping':
        this.devices.touch(state.deviceId!)
        this.send(state.socket, createMessage('pong', { timestamp: message.payload.timestamp }))
        break
      case 'session-invite':
        this.handleInvite(state, message)
        break
      case 'session-accept':
        this.handleSessionResponse(state, message, 'connected')
        break
      case 'session-reject':
      case 'session-cancel':
      case 'session-end':
        this.handleSessionEnd(state, message)
        break
      case 'signal-offer':
      case 'signal-answer':
      case 'signal-ice':
        this.forwardSignal(state, message)
        break
      case 'session-key':
      case 'path-upgrade':
        this.forwardSessionControl(state, message)
        break
      case 'relay-start':
      case 'relay-stop':
        this.forwardRelayControl(state, message)
        break
      case 'relay-data':
        this.forwardRelayData(state, message)
        break
      case 'relay-frame':
        this.forwardRelay(state, message)
        break
      case 'wol-request':
        this.handleWolRequest(state, message)
        break
      case 'wol-status':
        this.handleWolStatus(state, message)
        break
      case 'error':
        console.warn(`[${logTs()}][orangedesk] 客户端错误：`, message.payload.message)
        break
      default:
        this.sendError(
          state,
          ErrorCode.BadRequest,
          `该消息类型不可由客户端发送：${String(message.type)}`,
          message.id,
        )
    }
  }

  /** 单连接滑动窗口限流；仅在生产配置启用，测试构造的实例默认关闭。 */
  private passRateLimit(state: ClientState): boolean {
    const limit = this.config.rateLimit ?? 0
    if (limit <= 0) return true
    const windowMs = this.config.rateWindowMs ?? SIGNAL_RATE_WINDOW_MS
    const now = Date.now()
    state.messageTimes = state.messageTimes.filter((time) => now - time < windowMs)
    if (state.messageTimes.length >= limit) {
      if (now - state.lastRateWarnAt >= windowMs) {
        state.lastRateWarnAt = now
        this.sendError(state, ErrorCode.RateLimited, '消息发送过于频繁，已丢弃部分消息')
      }
      return false
    }
    state.messageTimes.push(now)
    return true
  }

  /** 单设备邀请频率限制，抑制配对码与无人值守口令的在线猜测。 */
  private passInviteLimit(deviceId: string): boolean {
    const limit = this.config.inviteLimit ?? 0
    if (limit <= 0) return true
    const windowMs = this.config.inviteWindowMs ?? INVITE_RATE_WINDOW_MS
    const now = Date.now()
    const times = (this.inviteTimes.get(deviceId) ?? []).filter((time) => now - time < windowMs)
    times.push(now)
    this.inviteTimes.set(deviceId, times)
    return times.length <= limit
  }

  private handleHello(state: ClientState, message: Extract<Message, { type: 'hello' }>): void {
    const info = parseDeviceInfo(message.payload.device)
    if (!info) {
      this.sendError(state, ErrorCode.BadRequest, '设备信息不合法', message.id)
      // 立即关闭，避免等 10 秒注册超时才断开（客户端表现为连上又断）。
      state.socket.close(4001, '设备信息不合法')
      return
    }

    const requiredToken = this.config.accessToken
    if (requiredToken && message.payload.token !== requiredToken) {
      this.sendError(state, ErrorCode.AccessDenied, '接入令牌无效', message.id)
      state.socket.close(4401, '接入令牌无效')
      return
    }

    const rawGroup = message.payload.groupId
    if (rawGroup !== undefined && !isGroupId(rawGroup)) {
      this.sendError(state, ErrorCode.BadRequest, '设备组标识不合法', message.id)
      return
    }
    const groupId = rawGroup ?? DEFAULT_GROUP_ID

    // 同一设备标识不能跨组冒用，否则可借设备 id 窥探其他组的会话。
    const existing = this.devices.getEntry(info.id)
    if (existing && existing.socket !== state.socket && existing.groupId !== groupId) {
      this.sendError(state, ErrorCode.AccessDenied, '设备标识已被其他设备组占用', message.id)
      state.socket.close(4402, '设备标识冲突')
      return
    }

    clearTimeout(state.helloTimer)
    state.deviceId = info.id
    state.groupId = groupId
    this.devices.register(info, state.socket, groupId)
    console.log(
      `[${logTs()}][orangedesk] 设备注册：${info.id}（${info.name}）remote=${state.remoteAddress}`,
    )

    this.send(
      state.socket,
      createMessage('hello-ack', { deviceId: info.id, serverTime: Date.now() }),
    )
    // 设备列表按组隔离，注册方只能看到同组设备。
    this.send(state.socket, createMessage('device-list', { devices: this.devices.list(groupId) }))
    this.broadcast(
      createMessage('device-update', { deviceId: info.id, status: 'online', device: info }),
      info.id,
      groupId,
    )
  }

  private handleInvite(state: ClientState, message: Extract<Message, { type: 'session-invite' }>): void {
    const payload = message.payload
    if (payload.controllerId !== state.deviceId) {
      this.sendError(state, ErrorCode.Unauthorized, '邀请方与连接身份不一致', message.id)
      return
    }

    const mode = (payload.accessMode ?? 'pairing') as string
    if (mode === 'unattended') {
      // 无人值守模式下不再传输明文口令，只校验与会话绑定的证明格式。
      if (payload.pairingCode !== '' || !isAccessProof(payload.accessProof)) {
        this.sendError(state, ErrorCode.InvalidCredential, '无人值守凭据格式不合法', message.id)
        return
      }
    } else if (mode === 'trusted') {
      // 已记住设备：格式与无人值守证明一致，真值由被控端本地校验。
      if (payload.pairingCode !== '' || !isAccessProof(payload.accessProof)) {
        this.sendError(state, ErrorCode.InvalidCredential, '设备信任凭据格式不合法', message.id)
        return
      }
    } else if (mode === 'pairing') {
      if (!isPairingCode(payload.pairingCode)) {
        this.sendError(state, ErrorCode.InvalidCredential, '配对码格式不正确', message.id)
        return
      }
    } else {
      this.sendError(state, ErrorCode.BadRequest, '不支持的凭据模式', message.id)
      return
    }

    if (!this.passInviteLimit(this.requireDeviceId(state))) {
      this.sendError(state, ErrorCode.RateLimited, '连接请求过于频繁，请稍后再试', message.id)
      return
    }

    const target = this.devices.getEntry(payload.hostId)
    if (!target) {
      this.sendError(state, ErrorCode.DeviceOffline, '目标设备不在线', message.id)
      return
    }
    if (target.groupId !== state.groupId) {
      this.sendError(state, ErrorCode.AccessDenied, '目标设备不在同一设备组', message.id)
      return
    }

    const session = this.sessions.create(payload)
    if (!session) {
      this.sendError(state, ErrorCode.SessionConflict, '设备已有进行中的会话或会话标识重复', message.id)
      return
    }

    console.log(
      `[${logTs()}][orangedesk] 会话邀请：${payload.controllerId} → ${payload.hostId} session=${session.id} mode=${mode}`,
    )
    this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  private handleSessionResponse(
    state: ClientState,
    message: Extract<Message, { type: 'session-accept' }>,
    nextState: 'connected',
  ): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      console.warn(
        `[${logTs()}][orangedesk] 会话应答失败：session=${message.payload.sessionId} device=${state.deviceId} reason=${session ? 'not-participant' : 'missing'}`,
      )
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }

    console.log(
      `[${logTs()}][orangedesk] 会话应答：session=${session.id} device=${state.deviceId} state=${nextState}`,
    )
    this.sessions.setState(session.id, nextState)
    const targetId =
      session.hostId === state.deviceId ? session.controllerId : session.hostId
    const target = this.devices.getEntry(targetId)
    if (target) this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
    else
      console.warn(
        `[${logTs()}][orangedesk] 会话应答未送达（目标未注册）：session=${session.id} target=${targetId}`,
      )
  }

  private handleSessionEnd(
    state: ClientState,
    message: Extract<Message, { type: 'session-reject' | 'session-cancel' | 'session-end' }>,
  ): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      console.warn(
        `[${logTs()}][orangedesk] 会话结束失败：type=${message.type} session=${message.payload.sessionId} device=${state.deviceId} reason=${session ? 'not-participant' : 'missing'}`,
      )
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }

    console.log(
      `[${logTs()}][orangedesk] 会话结束：type=${message.type} session=${session.id} device=${state.deviceId}`,
    )
    const targetId = session.hostId === state.deviceId ? session.controllerId : session.hostId
    this.sessions.end(session.id)
    const target = this.devices.getEntry(targetId)
    if (target) this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  private forwardSignal(
    state: ClientState,
    message: Extract<Message, { type: 'signal-offer' | 'signal-answer' | 'signal-ice' }>,
  ): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }
    const targetId = session.hostId === state.deviceId ? session.controllerId : session.hostId
    const target = this.devices.getEntry(targetId)
    if (!target) {
      this.sendError(state, ErrorCode.DeviceOffline, '对端已离线', message.id)
      return
    }
    this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  /** 密钥协商与路径升级消息转发给会话内的另一方，服务端不解析内容。 */
  private forwardSessionControl(
    state: ClientState,
    message: Extract<Message, { type: 'session-key' | 'path-upgrade' }>,
  ): void {
    const target = this.peerSocketForSession(state, message.payload.sessionId)
    if (!target) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在或对方已离线', message.id)
      return
    }
    this.send(target, { ...message, from: this.requireDeviceId(state) })
  }

  /** 中继控制消息转发给会话内的另一方。 */
  private forwardRelayControl(
    state: ClientState,
    message: Extract<Message, { type: 'relay-start' | 'relay-stop' }>,
  ): void {
    const target = this.peerSocketForSession(state, message.payload.sessionId)
    if (!target) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在或对方已离线', message.id)
      return
    }
    this.send(target, { ...message, from: this.requireDeviceId(state) })
  }

  /** 中继数据消息按显式目标设备转发，并校验双方属于同一会话。 */
  private forwardRelayData(
    state: ClientState,
    message: Extract<Message, { type: 'relay-data' }>,
  ): void {
    const sessionId = message.payload.sessionId
    const senderId = this.requireDeviceId(state)
    const session = this.sessions.get(sessionId)
    if (!session || !this.sessions.isParticipant(sessionId, senderId)) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }

    const targetId = message.payload.targetId
    if (targetId === senderId || !this.sessions.isParticipant(sessionId, targetId)) {
      this.sendError(state, ErrorCode.BadRequest, '中继目标不在会话内', message.id)
      return
    }
    const target = this.devices.getEntry(targetId)
    if (!target) {
      this.sendError(state, ErrorCode.DeviceOffline, '中继目标已离线', message.id)
      return
    }
    if (target.groupId !== state.groupId) {
      this.sendError(state, ErrorCode.AccessDenied, '中继目标不在同一设备组', message.id)
      return
    }
    this.send(target.socket, { ...message, from: senderId })
  }

  private peerSocketForSession(state: ClientState, sessionId: string): WebSocket | null {
    const session = this.sessions.get(sessionId)
    const deviceId = state.deviceId
    if (!session || !deviceId || !this.sessions.isParticipant(sessionId, deviceId)) return null
    const targetId = session.hostId === deviceId ? session.controllerId : session.hostId
    return this.devices.getEntry(targetId)?.socket ?? null
  }

  private forwardRelay(state: ClientState, message: Extract<Message, { type: 'relay-frame' }>): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }
    const targetId = message.payload.targetId
    if (targetId === state.deviceId || !this.sessions.isParticipant(session.id, targetId)) {
      this.sendError(state, ErrorCode.BadRequest, '中继目标不在会话内', message.id)
      return
    }
    const target = this.devices.getEntry(targetId)
    if (!target) {
      this.sendError(state, ErrorCode.RelayFailed, '中继目标已离线', message.id)
      return
    }
    if (target.groupId !== state.groupId) {
      this.sendError(state, ErrorCode.AccessDenied, '中继目标不在同一设备组', message.id)
      return
    }
    this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  /**
   * 远程开机请求：服务端没有局域网访问能力，无法直接发魔术包，
   * 校验通过后把 MAC 广播给同组的其他在线客户端，由它们在局域网内代发。
   */
  private handleWolRequest(state: ClientState, message: Extract<Message, { type: 'wol-request' }>): void {
    const requesterId = this.requireDeviceId(state)
    const targetId = message.payload.targetId
    if (typeof targetId !== 'string' || targetId.length === 0) {
      this.sendError(state, ErrorCode.BadRequest, '唤醒目标不合法', message.id)
      return
    }
    if (targetId === requesterId) {
      this.sendError(state, ErrorCode.BadRequest, '不能唤醒本设备', message.id)
      return
    }
    // 复用邀请限流抑制对唤醒的滥用；唤醒本身低频，超限即丢弃。
    if (!this.passInviteLimit(requesterId)) {
      this.sendError(state, ErrorCode.RateLimited, '唤醒请求过于频繁，请稍后再试', message.id)
      return
    }

    const record = this.devices.getWakeRecord(targetId)
    if (!record) {
      this.sendError(state, ErrorCode.DeviceOffline, '目标设备未登记唤醒地址，无法远程开机', message.id)
      return
    }
    if (record.groupId !== state.groupId) {
      this.sendError(state, ErrorCode.AccessDenied, '唤醒目标不在同一设备组', message.id)
      return
    }
    if (this.devices.getEntry(targetId)) {
      this.sendError(state, ErrorCode.BadRequest, '目标设备已在线，无需唤醒', message.id)
      return
    }

    this.broadcast(
      createMessage('wol-notify', {
        mac: record.mac,
        requesterId,
        targetId,
      }),
      requesterId,
      state.groupId,
    )
  }

  /** 在线客户端回报唤醒结果，服务端转交请求方。 */
  private handleWolStatus(state: ClientState, message: Extract<Message, { type: 'wol-status' }>): void {
    const senderId = this.requireDeviceId(state)
    const payload = message.payload
    if (typeof payload.targetId !== 'string' || typeof payload.requesterId !== 'string') {
      this.sendError(state, ErrorCode.BadRequest, '唤醒回执不合法', message.id)
      return
    }
    if (payload.requesterId === senderId) {
      this.sendError(state, ErrorCode.BadRequest, '唤醒回执目标无效', message.id)
      return
    }
    const requester = this.devices.getEntry(payload.requesterId)
    if (!requester || requester.groupId !== state.groupId) {
      // 请求方可能已断开或不在同组，静默丢弃即可。
      return
    }
    this.send(
      requester.socket,
      createMessage(
        'wol-result',
        {
          targetId: payload.targetId,
          ok: Boolean(payload.ok),
          ...(Array.isArray(payload.via)
            ? { via: payload.via.filter((item): item is string => typeof item === 'string') }
            : {}),
          ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}),
        },
        { from: senderId },
      ),
    )
  }

  private handleDisconnect(state: ClientState, closeCode?: number, closeReason?: string): void {
    clearTimeout(state.helloTimer)
    this.clients.delete(state.socket)
    // 关闭码含义：1000/1005 正常关闭；1006 异常断开（网络中断/进程退出）；
    // 4001 被同标识新连接顶替；4002 心跳超时被服务端清扫；4004 注册超时。
    const closeInfo =
      closeCode === undefined ? '' : ` code=${closeCode}${closeReason ? ` reason=${closeReason}` : ''}`
    if (!state.deviceId) {
      console.log(`[${logTs()}][orangedesk] 未注册连接关闭：${closeInfo}`)
      return
    }

    const deviceId = state.deviceId
    // 同一设备标识的新连接已接管注册时，旧连接的迟到 close 不得再清理：
    // 否则会误删新连接的设备登记，并终结其刚发起的会话（表现为「会话不存在」）。
    const entry = this.devices.getEntry(deviceId)
    if (entry && entry.socket !== state.socket) {
      console.log(`[${logTs()}][orangedesk] 忽略旧连接迟到关闭：device=${deviceId}${closeInfo}`)
      return
    }

    const session = this.sessions.getByDevice(deviceId)
    if (session) {
      const targetId = session.hostId === deviceId ? session.controllerId : session.hostId
      const target = this.devices.getEntry(targetId)
      this.sessions.end(session.id)
      console.log(
        `[${logTs()}][orangedesk] 会话随设备断线结束：session=${session.id} device=${deviceId}`,
      )
      if (target) {
        // 带上原因便于对端区分「对方断线」与用户主动结束（两者都不再触发用户侧误报）。
        this.send(
          target.socket,
          createMessage('session-end', { sessionId: session.id, reason: 'peer-disconnected' }, { from: deviceId }),
        )
      }
    }

    console.log(`[${logTs()}][orangedesk] 设备断线：${deviceId}${closeInfo}`)
    this.devices.unregister(deviceId)
    this.broadcast(
      createMessage('device-update', { deviceId, status: 'offline' }),
      undefined,
      state.groupId,
    )
  }

  /** 获取已注册设备的身份；调用方需保证此前已完成身份校验。 */
  private requireDeviceId(state: ClientState): string {
    if (!state.deviceId) throw new Error('设备尚未完成注册')
    return state.deviceId
  }

  private send(socket: WebSocket, message: Message): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  /** groupId 存在时只向同组设备广播。 */
  private broadcast(message: Message, excludeDeviceId?: string, groupId?: string): void {
    for (const [socket, state] of this.clients) {
      if (!state.deviceId || state.deviceId === excludeDeviceId) continue
      if (groupId !== undefined && state.groupId !== groupId) continue
      this.send(socket, message)
    }
  }

  private sendError(state: ClientState, code: ErrorCode, text: string, requestId?: string): void {
    console.warn(
      `[${logTs()}][orangedesk] 错误回执：code=${code} device=${state.deviceId ?? '未注册'} text=${text}${requestId ? ` requestId=${requestId}` : ''}`,
    )
    this.send(
      state.socket,
      createMessage('error', {
        code,
        message: text,
        ...(requestId ? { requestId } : {}),
      }),
    )
  }

  private sweep(): void {
    for (const stale of this.devices.sweepStale()) {
      console.warn(`[${logTs()}][orangedesk] 心跳超时移除设备：${stale.info.id}`)
      this.broadcast(
        createMessage('device-update', { deviceId: stale.info.id, status: 'offline' }),
        undefined,
        stale.groupId,
      )
    }
  }
}
