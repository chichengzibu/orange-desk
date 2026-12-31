import type { QualityProfile } from './access.js'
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
  /**
   * 被控端目标目录（绝对路径）：远程文件管理「上传到此处」使用；
   * 省略时接收端写入默认下载目录。旧版本接收端会忽略该字段。
   */
  targetDir?: string
  /**
   * 保留目录结构的相对路径（文件夹下载）：如「资料/子目录/报告.docx」，
   * 接收端在下载目录下按此还原子目录。旧版本接收端忽略该字段并平铺保存。
   */
  relPath?: string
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

/** 远程文件管理的单个目录项（被控端目录列表回报）。 */
export interface FsEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  /** 修改时间（毫秒时间戳）。 */
  modifiedAt: number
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

/** 远程电源动作：锁定屏幕、关机、重启（对标 UU 远程电源管理）。 */
export type RemotePowerAction = 'lock' | 'shutdown' | 'restart'

/** 数据通道上的全部消息类型。 */
export type DataChannelMessage =
  | { kind: 'input'; event: InputEvent }
  /**
   * 请求被控端发送 Ctrl+Alt+Del（SAS）：用于触达登录界面/锁屏/无密码入口。
   * 由被控端主进程的输入桥执行，普通按键注入到不了安全桌面。
   */
  | { kind: 'sas' }
  | { kind: 'file-start'; meta: FileTransferMeta }
  | { kind: 'file-chunk'; chunk: FileChunkData }
  | { kind: 'file-end'; result: FileTransferResult }
  | { kind: 'file-receipt'; id: string; ok: boolean; sha256?: string; reason?: string }
  | { kind: 'file-state-request'; id: string }
  | { kind: 'file-state'; state: FileStateData }
  /**
   * 远程文件管理（第一阶段，只读浏览）：控制端请求被控端列出目录。
   * path 为空串表示列出逻辑驱动器（Windows）或文件系统根（其他平台）。
   */
  | { kind: 'fs-list'; requestId: string; path: string }
  /** 目录列表结果；ok=false 时 error 为稳定错误代码（not-found/denied 等）。 */
  | {
      kind: 'fs-list-result'
      requestId: string
      ok: boolean
      error?: string
      /** 实际列出的目录；失败时省略。 */
      path?: string
      /** 上级目录，用于面包屑导航；驱动器/文件系统根省略。 */
      parent?: string
      /** 条目超过上限被截断。 */
      truncated?: boolean
      entries?: FsEntry[]
    }
  /**
   * 远程文件管理（下载）：控制端请求被控端把指定文件经文件传输通道发回。
   * 被控端先回 fs-read-result 表明能否开始，随后走既有 file-start/chunk/end 流程。
   */
  | { kind: 'fs-read'; requestId: string; path: string }
  /**
   * 文件夹下载（对标 UU 文件管理）：控制端请求被控端把整个目录发回，
   * 被控端遍历后逐文件走既有传输通道，meta.relPath 保留目录结构。
   */
  | { kind: 'fs-read-dir'; requestId: string; path: string }
  /**
   * 会话内文本聊天（对标 UU 会话聊天框）：双端可互发，明文经端到端加密
   * 数据通道传输，只保存在两端内存里，不落盘、不进审计日志。
   */
  | { kind: 'chat'; text: string; at: number }
  /**
   * 会话中切换画质档位（对标 UU 清晰度选择）：控制端选择后通知被控端，
   * 被控端以该档位为基准继续自适应（拥塞仍会临时降档）。
   */
  | { kind: 'quality-set'; profile: QualityProfile; resolutionCap?: number; adaptive?: boolean }
  /**
   * 会话中切换显示器（对标 UU「会话中切屏」）：控制端请求被控端回报
   * 显示器列表，选定后请求被控端把采集源切到那块屏幕。
   */
  | { kind: 'display-list-request' }
  | {
      kind: 'display-list'
      sources: Array<{ id: string; name: string; displayId?: string; width: number; height: number }>
    }
  | { kind: 'display-select'; sourceId: string }
  /**
   * 远程电源（对标 UU 远程关机/重启/锁定）：控制端经加密数据通道请求被控端执行，
   * 由被控端主进程落地；锁定不中断会话，关机/重启执行后会话随之断开。
   */
  | { kind: 'remote-power'; action: RemotePowerAction }
  /** 下载请求应答；ok=false 时 error 为稳定错误代码（not-found/denied/not-file 等）。 */
  | {
      kind: 'fs-read-result'
      requestId: string
      ok: boolean
      error?: string
      /** 文件名（路径末段）。 */
      name?: string
      /** 文件总大小（字节）。 */
      size?: number
      /** 文件夹下载：实际发送的文件数。 */
      fileCount?: number
      /** 文件夹下载：文件数超过上限被截断。 */
      truncated?: boolean
    }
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
  /** 传输中的实时速度（kbps）；暂停/完成/取消后清除。 */
  speedKbps?: number
}

/** 主进程安全写入文件后返回的落盘凭据。 */
export interface SavedFileResult {
  path: string
  size: number
  sha256: string
}

/** 推荐的数据通道分片大小（字节），兼容各浏览器对单帧大小的限制。 */
export const FILE_CHUNK_SIZE = 12 * 1024
