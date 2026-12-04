import type { InputEvent, RelayFrame } from './session.js'

/** 文件传输元数据，在分片发送前先送达对端。 */
export interface FileTransferMeta {
  id: string
  name: string
  size: number
  mime: string
  chunkSize: number
  totalChunks: number
  createdAt: number
}

/** 单个文件分片，data 为 base64 编码。 */
export interface FileChunkData {
  id: string
  index: number
  data: string
}

/** 文件传输最终结果。 */
export interface FileTransferResult {
  id: string
  ok: boolean
  reason?: string
}

/**
 * 端到端加密信封。作为数据通道消息的一种，中继服务只会看到密文；
 * v 用于未来密钥轮换时区分算法版本。
 */
export interface SealedEnvelope {
  kind: 'sealed'
  v: number
  /** AES-GCM 初始向量，base64。 */
  iv: string
  /** AES-GCM 密文，base64。 */
  data: string
}

/** 接收端已收到的分片位图（base64），用于断点续传。 */
export interface FileStateData {
  id: string
  totalChunks: number
  bitmap: string
}

/** 剪贴板中的单个文件，内容以 base64 传输。 */
export interface ClipboardFile {
  name: string
  base64: string
}

/** 剪贴板快照：文本、PNG 图片、富文本 HTML 与文件列表。 */
export interface ClipboardSnapshot {
  text: string
  /** PNG 图片数据的 base64；剪贴板无图片时省略。 */
  image?: string
  /** 富文本 HTML；剪贴板无 HTML 时省略。 */
  html?: string
  /** 文件列表；剪贴板无文件时省略。 */
  files?: ClipboardFile[]
}

/**
 * 剪贴板轻量签名：不含图片 base64 等大负载，供会话期间每秒轮询，
 * 只在签名变化时才做全量读取与推送，实现无感知自动同步。
 */
export interface ClipboardSignature {
  text: string
  hasImage: boolean
  hasHtml: boolean
  fileNames: string[]
}

/** 数据通道上的全部消息类型。 */
export type DataChannelMessage =
  | { kind: 'input'; event: InputEvent }
  | { kind: 'file-start'; meta: FileTransferMeta }
  | { kind: 'file-chunk'; chunk: FileChunkData }
  | { kind: 'file-end'; result: FileTransferResult }
  | { kind: 'file-receipt'; id: string; ok: boolean; sha256?: string; reason?: string }
  | { kind: 'file-state-request'; id: string }
  | { kind: 'file-state'; state: FileStateData }
  | {
      kind: 'clipboard'
      text: string
      image?: string
      html?: string
      files?: ClipboardFile[]
    }
  | { kind: 'clipboard-request' }
  /**
   * 中继画面帧改走加密数据通道：加密开启后服务端只转发 sealed 密文，
   * 自托管中继也无法读取画面内容。
   */
  | { kind: 'relay-frame'; frame: RelayFrame }
  /**
   * 中继模式下的远端音频分块：被控端把系统声音降采样为 16kHz mono
   * PCM16 后按块发送，控制端经 Web Audio 播放（对标 UU 中继也有声音）。
   */
  | { kind: 'relay-audio'; seq: number; sampleRate: number; data: string }
  /** 端到端加密会话内交换的长期信任密钥，用于后续免凭据连接。 */
  | {
      kind: 'trust-grant'
      hostId: string
      hostName?: string
      platform?: string
      secret: string
      /** 被控端唤醒 MAC：控制端记住后可在对方离线时远程开机。 */
      wolMac?: string
    }
  | SealedEnvelope

/** 判断消息是否为加密信封。 */
export function isSealedEnvelope(message: DataChannelMessage): message is SealedEnvelope {
  return message.kind === 'sealed'
}

/** 文件传输状态。paused 表示通道中断但已收分片仍保留，可续传。 */
export type TransferStatus = 'sending' | 'receiving' | 'paused' | 'completed' | 'failed' | 'cancelled'

/** 界面展示用的传输记录。 */
export interface TransferRecord {
  id: string
  name: string
  size: number
  transferred: number
  direction: 'send' | 'receive'
  status: TransferStatus
  error?: string
  /** 处于 paused 状态时是否具备续传条件。 */
  resumable?: boolean
  /** 接收文件已保存的绝对路径；仅接收端完成后填写。 */
  savedPath?: string
  /** 接收文件落盘后的 SHA-256；仅接收端完成后填写。 */
  sha256?: string
  /** 因通道切换或手动暂停而进入可续传状态的次数。 */
  resumeCount?: number
}

/** 主进程安全写入文件后返回的落盘凭据。 */
export interface SavedFileResult {
  path: string
  size: number
  sha256: string
}

/** 推荐的数据通道分片大小（字节），兼容各浏览器对单帧大小的限制。 */
export const FILE_CHUNK_SIZE = 12 * 1024
