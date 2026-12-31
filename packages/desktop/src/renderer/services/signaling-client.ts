import {
  createMessage,
  HEARTBEAT_INTERVAL,
  parseMessage,
  type Message,
  type MessagePayloadMap,
  type MessageType,
} from '@orange-desk/shared'

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected'

type MessageListener = (message: Message) => void
type StatusListener = (status: ConnectionStatus) => void

/** WebSocket 信令客户端：自动重连、心跳与类型化消息订阅。 */
export class SignalingClient {
  private socket: WebSocket | null = null
  private readonly listeners = new Map<string, Set<MessageListener>>()
  private readonly statusListeners = new Set<StatusListener>()
  private reconnectTimer: number | null = null
  private heartbeatTimer: number | null = null
  private retryCount = 0
  private intentionalClose = false
  private status: ConnectionStatus = 'disconnected'
  private lastClose: { code: number; reason: string } | null = null

  constructor(private serverUrl: string) {}

  get isConnected(): boolean {
    return this.status === 'connected'
  }

  get currentUrl(): string {
    return this.serverUrl
  }

  /** 最近一次连接关闭的码与原因（诊断用；4004=注册超时，1006=异常断开）。 */
  get lastCloseInfo(): { code: number; reason: string } | null {
    return this.lastClose
  }

  get currentStatus(): ConnectionStatus {
    return this.status
  }

  setServerUrl(url: string): void {
    // 地址未变时不重连：自动发现状态重复上报会误触发断连重连（表现为点选自动发现报错）。
    if (url === this.serverUrl) return
    this.serverUrl = url
    if (this.status !== 'disconnected') {
      this.disconnect()
      this.connect()
    }
  }

  connect(): void {
    if (this.socket || this.status === 'connecting') return

    this.intentionalClose = false
    this.setStatus('connecting')
    const socket = new WebSocket(this.serverUrl)
    this.socket = socket

    socket.onopen = () => {
      this.retryCount = 0
      this.setStatus('connected')
      this.startHeartbeat()
    }

    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      const message = parseMessage(event.data)
      if (message) this.emit(message)
    }

    socket.onerror = () => {
      // onclose 会统一处理重连，避免重复触发。
    }

    socket.onclose = (event) => {
      // 只有当前生效的连接才驱动状态与重连，避免旧 socket 的关闭事件干扰新连接。
      if (this.socket !== socket) return
      this.lastClose = { code: event.code, reason: event.reason }
      this.socket = null
      this.stopHeartbeat()
      this.setStatus('disconnected')
      if (!this.intentionalClose) this.scheduleReconnect()
    }
  }

  /** 凭据或设备组变更后重新注册（断开并用当前配置重连）。 */
  reconnect(): void {
    this.disconnect()
    this.connect()
  }

  disconnect(): void {
    this.intentionalClose = true
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopHeartbeat()
    this.socket?.close()
    this.socket = null
    this.setStatus('disconnected')
  }

  send<T extends MessageType>(
    type: T,
    payload: MessagePayloadMap[T],
    meta: { to?: string } = {},
  ): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('信令连接尚未建立')
    }
    this.socket.send(JSON.stringify(createMessage(type, payload, meta)))
  }

  on<T extends MessageType>(
    type: T,
    handler: (message: Extract<Message, { type: T }>) => void,
  ): () => void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    const listener = handler as MessageListener
    set.add(listener)
    return () => set?.delete(listener)
  }

  onStatusChange(handler: StatusListener): () => void {
    this.statusListeners.add(handler)
    handler(this.status)
    return () => this.statusListeners.delete(handler)
  }

  private emit(message: Message): void {
    this.listeners.get(message.type)?.forEach((listener) => listener(message))
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return
    this.status = status
    this.statusListeners.forEach((listener) => listener(status))
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.isConnected) return
      this.send('ping', { timestamp: Date.now() })
    }, HEARTBEAT_INTERVAL)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private scheduleReconnect(): void {
    const delay = Math.min(1_000 * 2 ** this.retryCount, 30_000)
    this.retryCount += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }
}
