import { E2EE_HANDSHAKE_TIMEOUT, type DataChannelMessage } from '@orange-desk/shared'
import type { SessionCrypto } from './session-crypto'

/** 底层线路能力：WebRTC 数据通道或中继通道都实现该接口。 */
export interface WireTransport {
  send(message: DataChannelMessage): boolean
  isReady(): boolean
  bufferedAmount(): number
}

const DRAIN_THRESHOLD = 512 * 1024

/**
 * 透明加密数据信道：上层业务（输入、文件、剪贴板）仍收发明文消息，
 * 本层负责串行加密、背压控制、按序解密，对 WebRTC 与中继模式统一生效。
 */
export class SecureChannel {
  private queue: DataChannelMessage[] = []
  private flushing = false
  private receiveChain: Promise<void> = Promise.resolve()
  private fallbackWarned = false

  constructor(
    private readonly crypto: SessionCrypto,
    private readonly raw: WireTransport,
    private readonly onMessage: (message: DataChannelMessage) => void,
    private readonly onError: (message: string) => void,
  ) {}

  /** 同步入队，加密在后台串行完成，保持消息顺序。 */
  send(message: DataChannelMessage): boolean {
    if (!this.raw.isReady()) return false
    this.queue.push(message)
    void this.flush()
    return true
  }

  isReady(): boolean {
    return this.raw.isReady()
  }

  bufferedAmount(): number {
    return this.raw.bufferedAmount()
  }

  /** 收到线路消息，解密后交给业务层；严格按到达顺序处理。 */
  receive(message: DataChannelMessage): void {
    this.receiveChain = this.receiveChain.then(async () => {
      if (message.kind !== 'sealed') {
        this.onMessage(message)
        return
      }
      const plain = await this.crypto.open(message)
      if (!plain) {
        this.onError('收到无法解密或已被篡改的消息，已丢弃')
        return
      }
      this.onMessage(plain)
    })
  }

  private async flush(): Promise<void> {
    if (this.flushing) return
    this.flushing = true
    try {
      while (this.queue.length > 0) {
        if (!this.raw.isReady()) {
          this.queue.length = 0
          return
        }
        while (this.raw.bufferedAmount() > DRAIN_THRESHOLD) {
          await new Promise((resolve) => window.setTimeout(resolve, 20))
          if (!this.raw.isReady()) return
        }

        const message = this.queue.shift() as DataChannelMessage
        let wire: DataChannelMessage = message
        if (this.crypto.isReady) {
          wire = await this.crypto.seal(message)
        } else {
          const ready = await this.crypto.waitReady(E2EE_HANDSHAKE_TIMEOUT)
          if (ready && this.crypto.isReady) wire = await this.crypto.seal(message)
          // 明文兜底提示只在「协商意外未完成」时触发：网页端把本层 onError
          // 接到会话失败处理，禁用模式（HTTP 非安全上下文）是预期行为，不能误杀会话。
          else if (!this.fallbackWarned && !this.crypto.isDisabled) {
            this.fallbackWarned = true
            this.onError('加密协商未完成，本次数据以明文发送')
          }
        }
        if (!this.raw.send(wire)) return
      }
    } catch (error) {
      this.onError(error instanceof Error ? error.message : '加密数据发送失败')
    } finally {
      this.flushing = false
      if (this.queue.length > 0) void this.flush()
    }
  }
}
