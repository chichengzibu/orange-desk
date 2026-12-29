import {
  FILE_CHUNK_SIZE,
  base64ToBytes,
  bytesToBase64,
  chunkCount,
  decodeMissingChunks,
  encodeChunkBitmap,
  generateId,
  type DataChannelMessage,
  type FileStateData,
  type FileTransferMeta,
  type SavedFileResult,
  type TransferRecord,
} from '@orange-desk/shared'

/** 单个文件上限，避免一次性占用过多内存。 */
const MAX_FILE_SIZE = 200 * 1024 * 1024
/** 数据通道缓冲超过该值时暂停发送，避免消息堆积。 */
const DRAIN_THRESHOLD = 512 * 1024

export interface TransferSink {
  send(message: DataChannelMessage): boolean
  isReady(): boolean
  bufferedAmount(): number
}

/** 可发送的字节源：本地 File 或被控端磁盘文件（经主进程分块读取）。 */
export interface SendSource {
  size: number
  /** 读取 [start, end) 区间字节。 */
  read(start: number, end: number): Promise<Uint8Array>
}

export type FileSaver = (
  filename: string,
  base64: string,
  dir?: string,
  relPath?: string,
) => Promise<SavedFileResult>

async function saveThroughMainProcess(
  filename: string,
  base64: string,
  dir?: string,
  relPath?: string,
): Promise<SavedFileResult> {
  if (!window.orangedesk?.file?.save) throw new Error('当前环境不支持文件落盘')
  return window.orangedesk.file.save(filename, base64, dir, relPath)
}

interface IncomingTransfer {
  meta: FileTransferMeta
  chunks: Array<string | undefined>
  received: number
}

interface OutgoingTransfer {
  source: SendSource
  meta: FileTransferMeta
}

/** 两次采样之间的实时速度（kbps）；间隔过短或字节倒退时返回 0。 */
export function speedKbpsBetween(
  prev: { at: number; bytes: number },
  next: { at: number; bytes: number },
): number {
  const elapsed = (next.at - prev.at) / 1000
  if (elapsed <= 0) return 0
  const delta = next.bytes - prev.bytes
  if (delta <= 0) return 0
  return Math.round((delta * 8) / elapsed / 1000)
}

/** 基于 WebRTC 数据通道（或中继通道）的分片文件传输，支持断点续传。 */
export class FileTransferService {
  constructor(private readonly saveFile: FileSaver = saveThroughMainProcess) {}

  /** 速度采样窗口：每个传输记录保存上一次采样的时间与累计字节。 */
  private readonly speedSamples = new Map<string, { at: number; bytes: number }>()

  /** 进度更新时刷新传输记录的实时速度；采样间隔不足 0.5 秒时保持上一次值。 */
  private updateSpeed(id: string, transferred: number): void {
    const record = this.records.get(id)
    if (!record) return
    const now = Date.now()
    const prev = this.speedSamples.get(id)
    if (!prev) {
      this.speedSamples.set(id, { at: now, bytes: transferred })
      return
    }
    if ((now - prev.at) / 1000 < 0.5) return
    record.speedKbps = speedKbpsBetween(prev, { at: now, bytes: transferred })
    this.speedSamples.set(id, { at: now, bytes: transferred })
  }

  /** 传输结束/暂停/取消时清除速度采样与显示。 */
  private clearSpeed(id: string): void {
    this.speedSamples.delete(id)
    const record = this.records.get(id)
    if (record) record.speedKbps = undefined
  }

  private readonly records = new Map<string, TransferRecord>()
  private readonly incoming = new Map<string, IncomingTransfer>()
  private readonly outgoing = new Map<string, OutgoingTransfer>()
  private readonly cancelled = new Set<string>()
  private readonly resuming = new Set<string>()
  private readonly manuallyPaused = new Set<string>()
  private readonly manualPauseGenerations = new Map<string, number>()
  /** 通道切换后等待对端绑定完成的位图请求重试计时器。 */
  private readonly stateRequestTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly listeners = new Set<() => void>()
  private sink: TransferSink | null = null
  /** 每次通道重建递增，用于中断仍在使用旧通道的发送循环。 */
  private generation = 0

  /** 位图请求最多重试 4 次（每次 250ms），覆盖双端异步绑定通道的竞态。 */
  private static readonly STATE_REQUEST_RETRIES = 4
  private static readonly STATE_REQUEST_INTERVAL_MS = 250

  /** 绑定新通道；自动请求对端同步已收分片，触发续传。 */
  attach(sink: TransferSink): void {
    this.sink = sink
    this.generation += 1

    for (const id of this.outgoing.keys()) {
      if (this.records.get(id)?.status === 'paused') {
        this.requestPeerState(id)
      }
    }
    for (const [id, transfer] of this.incoming) {
      this.sink.send({
        kind: 'file-state',
        state: {
          id,
          totalChunks: transfer.meta.totalChunks,
          bitmap: encodeChunkBitmap(transfer.chunks),
        },
      })
    }
  }

  /** 请求对端位图；若对端通道尚未绑定导致请求丢失，则有限重试。 */
  private requestPeerState(id: string, attempt = 0): void {
    const existing = this.stateRequestTimers.get(id)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.stateRequestTimers.delete(id)
    }
    const record = this.records.get(id)
    if (!this.sink || !record || record.status !== 'paused' || !this.outgoing.has(id)) return
    this.sink.send({ kind: 'file-state-request', id })
    if (attempt < FileTransferService.STATE_REQUEST_RETRIES) {
      const timer = setTimeout(() => {
        this.stateRequestTimers.delete(id)
        this.requestPeerState(id, attempt + 1)
      }, FileTransferService.STATE_REQUEST_INTERVAL_MS)
      this.stateRequestTimers.set(id, timer)
    }
  }

  private clearStateRequest(id: string): void {
    const timer = this.stateRequestTimers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.stateRequestTimers.delete(id)
    }
  }

  /**
   * 解绑通道。preserve=true 时保留已收分片与源文件并标记为可续传，
   * 用于 P2P/中继切换；会话真正结束时应传 false。
   */
  detach(preserve = false): void {
    this.sink = null
    this.generation += 1
    for (const timer of this.stateRequestTimers.values()) clearTimeout(timer)
    this.stateRequestTimers.clear()

    for (const record of this.records.values()) {
      if (record.status === 'sending' || record.status === 'receiving') {
        record.status = preserve ? 'paused' : 'cancelled'
        record.resumable = preserve
        if (preserve) record.resumeCount = (record.resumeCount ?? 0) + 1
      }
    }
    if (!preserve) {
      this.incoming.clear()
      this.outgoing.clear()
      this.cancelled.clear()
    }
    this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list(): TransferRecord[] {
    return Array.from(this.records.values())
  }

  /** 手动续传：向对端声明本端已收分片或请求对端声明。 */
  resume(id: string): void {
    if (!this.sink?.isReady()) return
    const record = this.records.get(id)
    if (!record || record.status !== 'paused') return
    const transfer = this.incoming.get(id)
    if (transfer) {
      this.sink.send({
        kind: 'file-state',
        state: {
          id,
          totalChunks: transfer.meta.totalChunks,
          bitmap: encodeChunkBitmap(transfer.chunks),
        },
      })
    } else if (this.outgoing.has(id)) {
      this.sink.send({ kind: 'file-state-request', id })
    }
  }

  /** 暂停本地发送；接收端缓存保留，点击续传后仅补发缺失分片。 */
  pause(id: string): void {
    const record = this.records.get(id)
    if (!record || record.direction !== 'send' || record.status !== 'sending') return
    this.manuallyPaused.add(id)
    // 立即使旧发送循环失效，避免用户快速点击“续传”后旧循环与新循环并发补发。
    this.manualPauseGenerations.set(id, this.generation)
    this.generation += 1
    record.status = 'paused'
    record.resumable = true
    record.resumeCount = (record.resumeCount ?? 0) + 1
    this.clearSpeed(id)
    this.notify()
  }

  cancel(id: string): void {
    const record = this.records.get(id)
    if (!record || !['sending', 'receiving', 'paused'].includes(record.status)) return
    this.cancelled.add(id)
    this.manuallyPaused.delete(id)
    this.manualPauseGenerations.delete(id)
    this.clearStateRequest(id)

    if (record.direction === 'receive') {
      this.sink?.send({ kind: 'file-end', result: { id, ok: false, reason: '已取消' } })
      this.incoming.delete(id)
    } else {
      this.sink?.send({ kind: 'file-end', result: { id, ok: false, reason: '已取消' } })
      this.outgoing.delete(id)
    }
    record.status = 'cancelled'
    record.resumable = false
    this.clearSpeed(id)
    this.notify()
  }

  /** 发送文件；分片发送并在缓冲过高时等待。targetDir 供远程文件管理指定被控端目录。 */
  async sendFile(file: File, options?: { targetDir?: string }): Promise<void> {
    await this.sendFromSource(
      {
        size: file.size,
        read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
      },
      file.name,
      file.type || 'application/octet-stream',
      options?.targetDir,
    )
  }

  /**
   * 从自定义字节源发送：被控端用它把本机磁盘文件发回控制端（下载），
   * 与上传共用同一套分片、缓冲背压、续传与落盘回执流程。
   */
  async sendFromSource(
    source: SendSource,
    name: string,
    mime = 'application/octet-stream',
    targetDir?: string,
    relPath?: string,
  ): Promise<void> {
    if (!this.sink?.isReady()) throw new Error('数据通道尚未就绪，无法传输文件')
    if (source.size > MAX_FILE_SIZE) throw new Error('单个文件不能超过 200 MB')

    const id = generateId()
    const totalChunks = chunkCount(source.size, FILE_CHUNK_SIZE)
    const meta: FileTransferMeta = {
      id,
      name,
      size: source.size,
      mime,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks,
      createdAt: Date.now(),
      ...(targetDir ? { targetDir } : {}),
      ...(relPath ? { relPath } : {}),
    }
    const generation = this.generation

    this.outgoing.set(id, { source, meta })
    this.records.set(id, {
      id,
      name,
      size: source.size,
      transferred: 0,
      direction: 'send',
      status: 'sending',
    })
    this.notify()

    if (!this.sink.send({ kind: 'file-start', meta })) throw new Error('文件头发送失败')

    for (let index = 0; index < totalChunks; index += 1) {
      if (this.generation !== generation) {
        if (this.manualPauseGenerations.get(id) !== generation) this.pauseSend(id)
        return
      }
      if (this.manuallyPaused.has(id)) {
        this.pauseSend(id, false)
        return
      }
      if (this.cancelled.has(id)) {
        this.sink?.send({ kind: 'file-end', result: { id, ok: false, reason: '已取消' } })
        this.finishCancelled(id)
        return
      }
      const ready = await this.waitForDrain()
      if (!ready || this.generation !== generation) {
        if (!ready || this.manualPauseGenerations.get(id) !== generation) this.pauseSend(id)
        return
      }

      const start = index * FILE_CHUNK_SIZE
      const bytes = await source.read(start, Math.min(start + FILE_CHUNK_SIZE, source.size))
      const sent = this.sink?.send({
        kind: 'file-chunk',
        chunk: { id, index, data: bytesToBase64(bytes) },
      })
      if (!sent) throw new Error('文件分片发送失败')

      const record = this.records.get(id)
      if (record) {
        record.transferred = Math.min(source.size, (index + 1) * FILE_CHUNK_SIZE)
        this.updateSpeed(id, record.transferred)
        this.notify()
      }
    }

    if (!this.sink?.send({ kind: 'file-end', result: { id, ok: true } })) {
      const record = this.records.get(id)
      if (record) {
        record.status = 'failed'
        record.error = '文件结束确认发送失败'
        this.clearSpeed(id)
      }
      this.notify()
    }
    // 发送端保持 sending，直到接收端返回落盘回执，避免把“已发出”误报为“已落盘”。
  }

  /** 处理收到的数据通道消息，只消费文件相关类型。 */
  handleMessage(message: DataChannelMessage): void {
    switch (message.kind) {
      case 'file-start':
        this.handleStart(message.meta)
        break
      case 'file-chunk':
        this.handleChunk(message.chunk.id, message.chunk.index, message.chunk.data)
        break
      case 'file-end':
        void this.handleEnd(message.result.id, message.result.ok, message.result.reason)
        break
      case 'file-receipt':
        this.handleReceipt(message.id, message.ok, message.sha256, message.reason)
        break
      case 'file-state-request':
        this.replyState(message.id)
        break
      case 'file-state':
        void this.resumeFromState(message.state)
        break
      default:
        break
    }
  }

  private handleStart(meta: FileTransferMeta): void {
    // file-start 必须幂等：同一 id 已存在任何状态的记录都不得重建，
    // 否则迟到的重复文件头会把已接收/已落盘记录重置为 receiving 并清空进度。
    // 真正需要重新接收时（通道切换缓存丢失），detach(false) 会先清空 record。
    if (this.incoming.has(meta.id) || this.records.has(meta.id)) return
    this.incoming.set(meta.id, {
      meta,
      chunks: new Array<string | undefined>(meta.totalChunks),
      received: 0,
    })
    this.records.set(meta.id, {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      transferred: 0,
      direction: 'receive',
      status: 'receiving',
    })
    this.notify()
  }

  private handleChunk(id: string, index: number, data: string): void {
    const transfer = this.incoming.get(id)
    if (!transfer || index < 0 || index >= transfer.meta.totalChunks) return
    if (transfer.chunks[index] !== undefined) return

    transfer.chunks[index] = data
    transfer.received += 1
    const record = this.records.get(id)
    if (record) {
      record.transferred = Math.min(
        transfer.meta.size,
        transfer.received * transfer.meta.chunkSize,
      )
      this.updateSpeed(id, record.transferred)
      this.notify()
    }
  }

  private async handleEnd(id: string, ok: boolean, reason?: string): Promise<void> {
    const transfer = this.incoming.get(id)
    const record = this.records.get(id)
    if (!transfer || !record) return

    if (ok) {
      try {
        if (transfer.received !== transfer.meta.totalChunks) {
          throw new Error('接收分片不完整，拒绝写入不完整文件')
        }
        const parts = transfer.chunks.map((chunk) => base64ToBytes(chunk as string))
        const blob = new Blob(parts, { type: transfer.meta.mime })
        const saved = await this.saveFile(
          transfer.meta.name,
          bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
          transfer.meta.targetDir,
          transfer.meta.relPath,
        )
        record.status = 'completed'
        record.transferred = transfer.meta.size
        record.savedPath = saved.path
        record.sha256 = saved.sha256
      } catch (error) {
        record.status = 'failed'
        record.error = error instanceof Error ? error.message : '文件写入失败'
      }
    } else {
      record.status = this.cancelled.has(id) ? 'cancelled' : 'failed'
      record.error = reason ?? '对端取消了传输'
    }
    this.clearSpeed(id)

    this.incoming.delete(id)
    this.cancelled.delete(id)
    this.sink?.send({
      kind: 'file-receipt',
      id,
      ok: record.status === 'completed',
      ...(record.sha256 ? { sha256: record.sha256 } : {}),
      ...(record.error ? { reason: record.error } : {}),
    })
    this.notify()
  }

  private handleReceipt(id: string, ok: boolean, sha256?: string, reason?: string): void {
    const record = this.records.get(id)
    if (!record || record.direction !== 'send') return
    record.status = ok ? 'completed' : 'failed'
    this.clearSpeed(id)
    record.transferred = ok ? record.size : record.transferred
    if (ok && sha256) record.sha256 = sha256
    if (!ok) record.error = reason ?? '对端未能保存文件'
    this.outgoing.delete(id)
    this.cancelled.delete(id)
    this.manuallyPaused.delete(id)
    this.manualPauseGenerations.delete(id)
    this.clearStateRequest(id)
    this.notify()
  }

  /** 对端询问进度时，回传已收分片位图。 */
  private replyState(id: string): void {
    if (!this.sink) return
    const transfer = this.incoming.get(id)
    if (!transfer) {
      this.sink.send({ kind: 'file-state', state: { id, totalChunks: 0, bitmap: '' } })
      return
    }
    this.sink.send({
      kind: 'file-state',
      state: {
        id,
        totalChunks: transfer.meta.totalChunks,
        bitmap: encodeChunkBitmap(transfer.chunks),
      },
    })
  }

  /** 根据对端位图只补发缺失分片，然后正常结束传输。 */
  private async resumeFromState(state: FileStateData): Promise<void> {
    const item = this.outgoing.get(state.id)
    const record = this.records.get(state.id)
    if (!item || !record || record.status !== 'paused' || this.resuming.has(state.id)) return
    if (state.totalChunks !== 0 && state.totalChunks !== item.meta.totalChunks) {
      record.status = 'failed'
      record.resumable = false
      record.error = '对端接收缓存不可用，无法续传'
      this.notify()
      return
    }

    this.resuming.add(state.id)
    this.clearStateRequest(state.id)
    // 对端没有该文件缓存（例如 file-start 尚未到达就发生通道切换）时，重新发送文件头并全量重传。
    if (state.totalChunks === 0) {
      record.transferred = 0
      if (!this.sink?.send({ kind: 'file-start', meta: item.meta })) {
        record.status = 'failed'
        record.error = '重新发送文件头失败'
        this.resuming.delete(state.id)
        this.notify()
        return
      }
    }
    const missing = state.totalChunks === 0
      ? Array.from({ length: item.meta.totalChunks }, (_, index) => index)
      : decodeMissingChunks(state.bitmap, item.meta.totalChunks)
    const alreadyReceived = item.meta.totalChunks - missing.length
    const generation = this.generation
    record.status = 'sending'
    record.resumable = false
    this.notify()

    try {
      let sentCount = 0
      for (const index of missing) {
        if (this.generation !== generation) {
          this.pauseSend(state.id)
          return
        }
        const ready = await this.waitForDrain()
        if (!ready || this.generation !== generation) {
          this.pauseSend(state.id)
          return
        }
        const start = index * FILE_CHUNK_SIZE
        const bytes = await item.source.read(start, Math.min(start + FILE_CHUNK_SIZE, item.source.size))
        const sent = this.sink?.send({
          kind: 'file-chunk',
          chunk: { id: state.id, index, data: bytesToBase64(bytes) },
        })
        if (!sent) throw new Error('续传分片发送失败')
        sentCount += 1
        record.transferred = Math.min(
          item.source.size,
          (alreadyReceived + sentCount) * FILE_CHUNK_SIZE,
        )
        this.notify()
      }

      if (!this.sink?.send({ kind: 'file-end', result: { id: state.id, ok: true } })) {
        throw new Error('续传结束确认发送失败')
      }
      // 保持 sending，等待接收端落盘回执。
    } catch (error) {
      record.status = 'failed'
      record.error = error instanceof Error ? error.message : '续传失败'
    } finally {
      this.resuming.delete(state.id)
      this.notify()
    }
  }

  private pauseSend(id: string, countResume = true): void {
    const record = this.records.get(id)
    if (!record || record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled') return
    record.status = 'paused'
    record.resumable = true
    if (countResume) record.resumeCount = (record.resumeCount ?? 0) + 1
    this.notify()
  }

  private finishCancelled(id: string): void {
    const record = this.records.get(id)
    if (record) record.status = 'cancelled'
    this.outgoing.delete(id)
    this.cancelled.delete(id)
    this.manuallyPaused.delete(id)
    this.manualPauseGenerations.delete(id)
    this.clearStateRequest(id)
    this.notify()
  }

  private async waitForDrain(): Promise<boolean> {
    while (this.sink?.isReady() && this.sink.bufferedAmount() > DRAIN_THRESHOLD) {
      await new Promise((resolve) => window.setTimeout(resolve, 20))
    }
    return this.sink?.isReady() ?? false
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener())
  }
}
