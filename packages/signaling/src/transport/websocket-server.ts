import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer, type Server as SecureServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { WebSocket, WebSocketServer } from 'ws'
import {
  createMessage,
  DEFAULT_GROUP_ID,
  ErrorCode,
  INVITE_RATE_WINDOW_MS,
  SIGNAL_RATE_WINDOW_MS,
  isAccessProof,
  isDeviceName,
  isGroupId,
  isPairingCode,
  isRecord,
  parseMessage,
  type DeviceInfo,
  type Message,
  type MessageType,
  type Platform,
} from '@orange-desk/shared'
import type { ServerConfig } from '../config.js'
import { DeviceRegistry } from '../registry/device-registry.js'
import { SessionManager } from '../session/session-manager.js'

const PLATFORMS: readonly Platform[] = ['windows', 'macos', 'linux', 'harmonyos', 'unknown']

interface ClientState {
  socket: WebSocket
  deviceId: string | null
  groupId: string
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
    },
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
    this.wss = new WebSocketServer({ server: this.httpServer })
  }

  start(): Promise<void> {
    this.wss.on('connection', (socket) => this.handleConnection(socket))
    this.heartbeatTimer = setInterval(() => this.sweep(), this.config.heartbeatInterval)

    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject)
      this.httpServer.listen(this.config.port, this.config.host, () => {
        this.httpServer.off('error', reject)
        console.log(
          `[orangedesk] 信令服务已启动 ${this.config.tlsCert && this.config.tlsKey ? 'wss' : 'ws'}://${this.config.host}:${this.config.port}`,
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
      messageTimes: [],
      lastRateWarnAt: 0,
      helloTimer: setTimeout(() => {
        if (!state.deviceId) socket.close(4004, '注册超时')
      }, this.config.helloTimeout),
    }
    this.clients.set(socket, state)

    socket.on('message', (raw) => this.handleMessage(state, raw.toString()))
    socket.on('close', () => this.handleDisconnect(state))
    socket.on('error', (error) => {
      console.warn('[orangedesk] 连接异常：', error.message)
    })
  }

  private handleMessage(state: ClientState, raw: string): void {
    if (!this.passRateLimit(state)) return

    const message = parseMessage(raw)
    if (!message) {
      this.sendError(state, ErrorCode.BadRequest, '消息格式不合法或协议版本不匹配')
      return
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
      case 'error':
        console.warn('[orangedesk] 客户端错误：', message.payload.message)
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

    this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  private handleSessionResponse(
    state: ClientState,
    message: Extract<Message, { type: 'session-accept' }>,
    nextState: 'connected',
  ): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }

    this.sessions.setState(session.id, nextState)
    const targetId =
      session.hostId === state.deviceId ? session.controllerId : session.hostId
    const target = this.devices.getEntry(targetId)
    if (target) this.send(target.socket, { ...message, from: this.requireDeviceId(state) })
  }

  private handleSessionEnd(
    state: ClientState,
    message: Extract<Message, { type: 'session-reject' | 'session-cancel' | 'session-end' }>,
  ): void {
    const session = this.sessions.get(message.payload.sessionId)
    if (!session || !this.sessions.isParticipant(session.id, state.deviceId!)) {
      this.sendError(state, ErrorCode.SessionNotFound, '会话不存在', message.id)
      return
    }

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

  private handleDisconnect(state: ClientState): void {
    clearTimeout(state.helloTimer)
    this.clients.delete(state.socket)
    if (!state.deviceId) return

    const deviceId = state.deviceId
    const session = this.sessions.getByDevice(deviceId)
    if (session) {
      const targetId = session.hostId === deviceId ? session.controllerId : session.hostId
      const target = this.devices.getEntry(targetId)
      this.sessions.end(session.id)
      if (target) {
        this.send(target.socket, createMessage('session-end', { sessionId: session.id }, { from: deviceId }))
      }
    }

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
      this.broadcast(
        createMessage('device-update', { deviceId: stale.info.id, status: 'offline' }),
        undefined,
        stale.groupId,
      )
    }
  }
}
