import {
  FILE_CHUNK_SIZE,
  bytesToBase64,
  decodeMissingChunks,
  generateId,
} from '@orange-desk/shared'
import type { DataChannelMessage, FileStateData, FileTransferMeta } from '@orange-desk/shared'

/** 单个发送中/已完成文件的展示状态。 */
export interface FileSendProgress {
  id: string
  name: string
  size: number
  totalChunks: number
  sentChunks: number
  sentBytes: number
  status: 'sending' | 'completed' | 'failed'
  error?: string
}

/**
 * 网页端文件发送器：把浏览器选中的文件按共享协议分片发出
 * （file-start → file-chunk × N → file-end），等待被控端落盘回执。
 * 分片大小与桌面端一致（FILE_CHUNK_SIZE 12 KB），被控端无需任何改动。
 * 失败后可续传：向被控端询问已收分片位图（file-state-request/file-state），
 * 只补发缺失分片，与桌面端 FileTransferService 的续传协议一致。
 */
export class FileSender {
  private progress: FileSendProgress | null = null
  private meta: FileTransferMeta | null = null
  private file: File | null = null
  private resuming = false
  private stateResolver: ((state: FileStateData) => void) | null = null
  private stateTimer: number | null = null

  constructor(
    private readonly sink: { send(message: DataChannelMessage): boolean },
    private readonly onProgress: (item: FileSendProgress) => void,
  ) {}

  /** 是否仍有文件在发送（收尾回执未到达前视为忙碌）。 */
  isBusy(): boolean {
    return this.progress?.status === 'sending'
  }

  /** 当前展示状态（控制器上传队列用来判断终态）。 */
  getStatus(): FileSendProgress | null {
    return this.progress
  }

  /** 失败的文件是否可续传（文件句柄仍在内存中）。 */
  canResume(): boolean {
    return this.progress?.status === 'failed' && this.file !== null && !this.resuming
  }

  /**
   * 发送一个文件；通道未就绪或发送失败时抛出错误，由调用方转成失败状态。
   * targetDir 为远程文件管理「上传到此处」的目标目录（桌面端被控端按该字段落盘）。
   */
  async send(file: File, targetDir?: string): Promise<void> {
    const totalChunks = Math.max(1, Math.ceil(file.size / FILE_CHUNK_SIZE))
    this.meta = {
      id: generateId(),
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks,
      createdAt: Date.now(),
      ...(targetDir ? { targetDir } : {}),
    }
    this.file = file
    const meta = this.meta
    this.publish({
      id: meta.id,
      name: meta.name,
      size: meta.size,
      totalChunks,
      sentChunks: 0,
      sentBytes: 0,
      status: 'sending',
    })
    if (!this.sink.send({ kind: 'file-start', meta })) {
      throw new Error('数据通道未就绪')
    }
    await this.sendChunks(
      Array.from({ length: totalChunks }, (_, index) => index),
      0,
    )
    if (!this.sink.send({ kind: 'file-end', result: { id: meta.id, ok: true } })) {
      throw new Error('数据通道未就绪')
    }
  }

  /**
   * 续传：先向被控端要已收分片位图，再只补发缺失分片。
   * 对端没有缓存（位图 totalChunks=0）时重发文件头并全量重传。
   */
  async resume(): Promise<void> {
    const current = this.progress
    const meta = this.meta
    const file = this.file
    if (!current || !meta || !file || current.status === 'completed' || this.resuming) return
    this.resuming = true
    try {
      if (!this.sink.send({ kind: 'file-state-request', id: current.id })) {
        throw new Error('数据通道未就绪')
      }
      const state = await this.waitForState(current.id)
      if (state.totalChunks !== 0 && state.totalChunks !== meta.totalChunks) {
        throw new Error('对端接收缓存不可用，无法续传')
      }
      const missing =
        state.totalChunks === 0
          ? Array.from({ length: meta.totalChunks }, (_, index) => index)
          : decodeMissingChunks(state.bitmap, meta.totalChunks)
      const already = meta.totalChunks - missing.length
      this.publish({
        ...current,
        status: 'sending',
        error: undefined,
        sentChunks: already,
        sentBytes: Math.min(file.size, already * FILE_CHUNK_SIZE),
      })
      if (state.totalChunks === 0 && !this.sink.send({ kind: 'file-start', meta })) {
        throw new Error('重新发送文件头失败')
      }
      if (missing.length > 0) await this.sendChunks(missing, already)
      if (!this.sink.send({ kind: 'file-end', result: { id: meta.id, ok: true } })) {
        throw new Error('续传结束确认发送失败')
      }
      // 状态保持 sending，等待被控端落盘回执。
    } catch (error) {
      this.fail(error instanceof Error ? error.message : '续传失败')
    } finally {
      this.resuming = false
    }
  }

  /** 消费被控端的落盘回执与续传位图应答；返回是否处理了该消息。 */
  handleMessage(message: DataChannelMessage): boolean {
    if (message.kind === 'file-receipt') {
      const current = this.progress
      if (!current || message.id !== current.id) return false
      this.publish(
        message.ok
          ? { ...current, status: 'completed' }
          : { ...current, status: 'failed', error: message.reason ?? '对端未能保存文件' },
      )
      return true
    }
    if (message.kind === 'file-state' && this.stateResolver && message.state.id === this.progress?.id) {
      const resolver = this.stateResolver
      this.stateResolver = null
      this.clearStateTimer()
      resolver(message.state)
      return true
    }
    return false
  }

  /** 发送流程异常时把状态置为失败（回执未到达前）。 */
  fail(message: string): void {
    const current = this.progress
    if (!current || current.status !== 'sending') return
    this.publish({ ...current, status: 'failed', error: message })
  }

  /** 会话结束时清空展示状态。 */
  reset(): void {
    this.progress = null
    this.meta = null
    this.file = null
    this.resuming = false
    this.stateResolver = null
    this.clearStateTimer()
  }

  /** 按索引列表发送分片并推进进度；alreadySent 是此前已被对端收到的分片数。 */
  private async sendChunks(indexes: number[], alreadySent: number): Promise<void> {
    const file = this.file as File
    const id = (this.meta as FileTransferMeta).id
    let sentCount = 0
    for (const index of indexes) {
      const start = index * FILE_CHUNK_SIZE
      const bytes = new Uint8Array(
        await file.slice(start, Math.min(start + FILE_CHUNK_SIZE, file.size)).arrayBuffer(),
      )
      if (!this.sink.send({ kind: 'file-chunk', chunk: { id, index, data: bytesToBase64(bytes) } })) {
        throw new Error('数据通道未就绪')
      }
      sentCount += 1
      const current = this.progress
      if (current) {
        this.publish({
          ...current,
          sentChunks: alreadySent + sentCount,
          sentBytes: Math.min(file.size, (alreadySent + sentCount) * FILE_CHUNK_SIZE),
        })
      }
    }
  }

  private waitForState(id: string, timeoutMs = 10_000): Promise<FileStateData> {
    return new Promise((resolve, reject) => {
      this.stateTimer = window.setTimeout(() => {
        this.stateResolver = null
        reject(new Error('对端未响应续传请求'))
      }, timeoutMs)
      this.stateResolver = (state) => resolve(state)
    })
  }

  private clearStateTimer(): void {
    if (this.stateTimer !== null) {
      window.clearTimeout(this.stateTimer)
      this.stateTimer = null
    }
  }

  private publish(item: FileSendProgress): void {
    this.progress = item
    this.onProgress(item)
  }
}
