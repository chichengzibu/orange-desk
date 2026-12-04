import type { DataChannelMessage, RelayFrame } from '@orange-desk/shared'
import type { SignalingClient } from './signaling-client'

export interface RelaySessionOptions {
  signaling: SignalingClient
  sessionId: string
  /** 对端设备 id，用于显式指定中继目标。 */
  remoteId: string
  onDataMessage(message: DataChannelMessage): void
  onError(message: string): void
}

/** 基于信令服务的中继会话：P2P 不可用时的降级传输通道。 */
export class RelaySession {
  private active = false
  private readonly queue: DataChannelMessage[] = []
  private queuedBytes = 0
  private pumpTimer: number | null = null
  private lastSentAt = 0
  /**
   * 控制端声明的能力：true 时画面帧改走加密数据通道（relay-data 的
   * sealed 信封），中继服务器只见密文；缺省走明文 relay-frame 兼容旧端。
   */
  private encryptedFrames = false
  /**
   * 信令默认限流 120 条/秒。每 100ms 最多 10 条（100 条/秒），
   * 既满足键鼠输入的低延迟，又保留文件分片吞吐并避开限流。
   */
  private readonly sendIntervalMs = 100
  private readonly batchSize = 10

  constructor(private readonly options: RelaySessionOptions) {}

  get isActive(): boolean {
    return this.active
  }

  /** 供上层加密通道做背压；中继发送队列中的未发送字节数。 */
  get bufferedAmount(): number {
    return this.queuedBytes
  }

  /** 通知对端进入中继模式；encryptedFrames=true 时画面帧走加密数据通道。 */
  start(encryptedFrames = false): void {
    if (this.active) return
    this.active = true
    this.encryptedFrames = encryptedFrames
    try {
      this.options.signaling.send('relay-start', {
        sessionId: this.options.sessionId,
        ...(encryptedFrames ? { encryptedFrames: true } : {}),
      })
    } catch (error) {
      this.options.onError(error instanceof Error ? error.message : '中继启动失败')
    }
  }

  stop(reason?: string): void {
    if (!this.active) return
    this.active = false
    this.clearQueue()
    try {
      this.options.signaling.send('relay-stop', {
        sessionId: this.options.sessionId,
        ...(reason ? { reason } : {}),
      })
    } catch {
      // 对端可能已经断开，停止本地资源即可。
    }
  }

  /** 被动进入中继模式：仅激活本地会话，不重复广播 relay-start。 */
  activate(encryptedFrames = false): void {
    this.active = true
    this.encryptedFrames = encryptedFrames
  }

  /** 仅释放本地中继状态，不通知对端；用于升级为直连时同步切换。 */
  release(): void {
    this.active = false
    this.clearQueue()
  }

  /** 中继模式下的数据通道等价接口。 */
  sendData(message: DataChannelMessage): boolean {
    if (!this.active) return false
    this.queue.push(message)
    this.queuedBytes += JSON.stringify(message).length
    // 首条或间隔已满时立即发送，保持控制消息低延迟；突发文件分片进入限速队列。
    if (this.queue.length === 1 && Date.now() - this.lastSentAt >= this.sendIntervalMs) {
      this.pump()
    } else if (this.pumpTimer === null) {
      this.pumpTimer = window.setTimeout(() => this.pump(), this.sendIntervalMs)
    }
    return true
  }

  private pump(): void {
    this.pumpTimer = null
    if (!this.active) return
    const batchStartedAt = Date.now()
    let sent = 0
    while (sent < this.batchSize && this.queue.length > 0) {
      const message = this.queue.shift() as DataChannelMessage
      this.queuedBytes = Math.max(0, this.queuedBytes - JSON.stringify(message).length)
      try {
        this.options.signaling.send('relay-data', {
          sessionId: this.options.sessionId,
          targetId: this.options.remoteId,
          message,
        })
      } catch (error) {
        this.options.onError(error instanceof Error ? error.message : '中继数据发送失败')
      }
      sent += 1
    }
    this.lastSentAt = Date.now()
    if (this.queue.length > 0) {
      const elapsed = Date.now() - batchStartedAt
      this.pumpTimer = window.setTimeout(() => this.pump(), Math.max(1, this.sendIntervalMs - elapsed))
    }
  }

  private clearQueue(): void {
    this.queue.length = 0
    this.queuedBytes = 0
    if (this.pumpTimer !== null) window.clearTimeout(this.pumpTimer)
    this.pumpTimer = null
  }

  /** 被控端发送画面帧：加密路径走 sealed 数据通道，兼容路径走明文 relay-frame。 */
  sendFrame(frame: RelayFrame): void {
    if (!this.active) return
    if (this.encryptedFrames) {
      // 画面帧可丢：队列积压超过 2MB 时丢弃当前帧，优先保证键鼠/文件等业务数据。
      if (this.queuedBytes > 2 * 1024 * 1024) return
      this.sendData({ kind: 'relay-frame', frame: { ...frame, encrypted: true } })
      return
    }
    try {
      this.options.signaling.send('relay-frame', {
        sessionId: this.options.sessionId,
        targetId: this.options.remoteId,
        frame,
      })
    } catch (error) {
      this.options.onError(error instanceof Error ? error.message : '中继画面发送失败')
    }
  }
}
