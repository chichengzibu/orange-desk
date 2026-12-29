import { base64ToBytes, encodeChunkBitmap } from '@orange-desk/shared'
import type { DataChannelMessage, FileTransferMeta } from '@orange-desk/shared'

/** 单个接收中/已完成文件的展示状态。 */
export interface FileReceiveProgress {
  id: string
  name: string
  size: number
  totalChunks: number
  receivedChunks: number
  receivedBytes: number
  status: 'receiving' | 'completed' | 'failed'
  /** 完成后的 SHA-256（十六进制），用于与被控端核对。 */
  sha256?: string
  error?: string
}

interface IncomingTransfer {
  meta: FileTransferMeta
  chunks: Array<string | undefined>
  received: number
}

/**
 * 网页端文件接收器：消费 file-start / file-chunk / file-end，
 * 在浏览器内拼齐分片、计算 SHA-256，然后通过 <a download> 触发浏览器下载，
 * 并把带校验值的 file-receipt 回给被控端（协议与桌面端 FileTransferService 一致）。
 * 浏览器无法写入被控端目录，relPath 的目录结构在网页端平铺保存。
 */
export class FileReceiver {
  private readonly incoming = new Map<string, IncomingTransfer>()
  private readonly progress = new Map<string, FileReceiveProgress>()

  constructor(
    private readonly sink: { send(message: DataChannelMessage): boolean },
    private readonly onProgress: (item: FileReceiveProgress) => void,
  ) {}

  /** 是否为文件接收相关消息，由调用方决定转交本接收器。 */
  handles(message: DataChannelMessage): boolean {
    return (
      message.kind === 'file-start' ||
      message.kind === 'file-chunk' ||
      message.kind === 'file-end'
    )
  }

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
      case 'file-state-request':
        this.replyState(message.id)
        break
      default:
        break
    }
  }

  list(): FileReceiveProgress[] {
    return [...this.progress.values()]
  }

  /** 会话结束时清空：进行中的半截文件不再有意义。 */
  reset(): void {
    this.incoming.clear()
    this.progress.clear()
  }

  /** 对端询问进度时回传已收分片位图；没有缓存则回 totalChunks=0 让对端全量重发。 */
  private replyState(id: string): void {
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

  private handleStart(meta: FileTransferMeta): void {
    // file-start 幂等：同一 id 重复到达（如通道切换后的重发）不得清空已收进度。
    if (this.incoming.has(meta.id)) return
    this.incoming.set(meta.id, {
      meta,
      chunks: new Array<string | undefined>(meta.totalChunks),
      received: 0,
    })
    this.publish({
      id: meta.id,
      name: meta.name,
      size: meta.size,
      totalChunks: meta.totalChunks,
      receivedChunks: 0,
      receivedBytes: 0,
      status: 'receiving',
    })
  }

  private handleChunk(id: string, index: number, data: string): void {
    const transfer = this.incoming.get(id)
    if (!transfer || index < 0 || index >= transfer.meta.totalChunks) return
    if (transfer.chunks[index] !== undefined) return
    transfer.chunks[index] = data
    transfer.received += 1
    this.publish({
      ...(this.progress.get(id) as FileReceiveProgress),
      receivedChunks: transfer.received,
      receivedBytes: Math.min(
        transfer.meta.size,
        transfer.received * transfer.meta.chunkSize,
      ),
    })
  }

  private async handleEnd(id: string, ok: boolean, reason?: string): Promise<void> {
    const transfer = this.incoming.get(id)
    const current = this.progress.get(id)
    if (!transfer || !current) return
    this.incoming.delete(id)

    if (!ok) {
      this.publish({ ...current, status: 'failed', error: reason ?? '对端取消了传输' })
      this.sink.send({ kind: 'file-receipt', id, ok: false, reason: reason ?? '对端取消了传输' })
      return
    }
    try {
      if (transfer.received !== transfer.meta.totalChunks) {
        throw new Error('接收分片不完整，拒绝生成不完整文件')
      }
      const blob = await this.assemble(transfer)
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      const sha256 = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
      this.triggerDownload(blob, transfer.meta.name)
      this.publish({ ...current, status: 'completed', receivedBytes: transfer.meta.size, sha256 })
      this.sink.send({ kind: 'file-receipt', id, ok: true, sha256 })
    } catch (error) {
      const message = error instanceof Error ? error.message : '文件写入失败'
      this.publish({ ...current, status: 'failed', error: message })
      this.sink.send({ kind: 'file-receipt', id, ok: false, reason: message })
    }
  }

  private async assemble(transfer: IncomingTransfer): Promise<Blob> {
    const parts: Uint8Array[] = []
    for (const chunk of transfer.chunks) parts.push(base64ToBytes(chunk as string))
    return new Blob(parts as BlobPart[], { type: transfer.meta.mime })
  }

  /** 浏览器下载只能平铺保存：去掉路径分隔符，避免相对路径注入文件名。 */
  private triggerDownload(blob: Blob, name: string): void {
    const safeName =
      name
        .split(/[\\/]/)
        .pop()
        ?.replace(/[\u0000-\u001f]/g, '')
        .trim() || 'download'
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = safeName
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  private publish(item: FileReceiveProgress): void {
    this.progress.set(item.id, item)
    this.onProgress(item)
  }
}
