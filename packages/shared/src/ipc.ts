import type { FsEntry, RemotePowerAction } from './domain/data-channel.js'

/** 主进程与渲染进程之间的 IPC 通道名称。 */
export const IpcChannel = {
  DeviceGetLocal: 'device:get-local',
  DeviceRename: 'device:rename',
  DeviceRegenerateCode: 'device:regenerate-code',
  InputAvailable: 'input:available',
  InputInject: 'input:inject',
  InputDesktopGet: 'input:desktop-get',
  InputDesktopRefresh: 'input:desktop-refresh',
  InputSendSas: 'input:send-sas',
  AppGetInfo: 'app:get-info',
  WindowMinimize: 'window:minimize',
  WindowMaximize: 'window:maximize',
  WindowClose: 'window:close',
  WindowSetFullScreen: 'window:set-full-screen',
  WindowFullScreenGet: 'window:full-screen-get',
  DesktopGetSources: 'desktop:get-sources',
  AccessGetStatus: 'access:get-status',
  AccessConfigure: 'access:configure',
  AccessDisable: 'access:disable',
  AccessVerify: 'access:verify',
  TrustedList: 'trusted:list',
  TrustedGrant: 'trusted:grant',
  TrustedLearn: 'trusted:learn',
  TrustedHas: 'trusted:has',
  TrustedGetSecret: 'trusted:get-secret',
  TrustedVerify: 'trusted:verify',
  TrustedTouch: 'trusted:touch',
  TrustedRemove: 'trusted:remove',
  TrustedSetWakeMac: 'trusted:set-wake-mac',
  ClipboardRead: 'clipboard:read',
  ClipboardWrite: 'clipboard:write',
  ClipboardSignature: 'clipboard:signature',
  WolSend: 'wol:send',
  ServiceStatus: 'service:status',
  FsList: 'fs:list',
  FsReadChunk: 'fs:read-chunk',
  FsStat: 'fs:stat',
  FsWalk: 'fs:walk',
  /** 远程电源：被控端渲染层经此通道请求主进程执行锁定/关机/重启。 */
  PowerExecute: 'power:execute',
  AuditList: 'audit:list',
  AuditClear: 'audit:clear',
  AuditRecord: 'audit:record',
  FileSave: 'file:save',
  ShellOpenExternal: 'shell:open-external',
  WindowHideToTray: 'window:hide-to-tray',
  PrivacySet: 'privacy:set',
  PrivacyGet: 'privacy:get',
  PrivacyScreenOff: 'privacy:screen-off',
  DialogPickImage: 'dialog:pick-image',
  AutoLaunchGet: 'auto-launch:get',
  AutoLaunchSet: 'auto-launch:set',
  LocaleSet: 'locale:set',
  UpdateCheck: 'update:check',
  UpdateGet: 'update:get',
  UpdateInstall: 'update:install',
  UpdateSetFeed: 'update:set-feed',
  UpdateEvent: 'update:event',
  SignalingGetStatus: 'signaling:get-status',
  SignalingAutoUrl: 'signaling:auto-url',
  /** 渲染层上报信令状态切换，主进程追加写入诊断日志。 */
  SignalingDiag: 'signaling:diag',
  TunnelGetStatus: 'tunnel:get-status',
  TunnelStart: 'tunnel:start',
  TunnelStop: 'tunnel:stop',
  TunnelSetAutoStart: 'tunnel:set-auto-start',
  TunnelEvent: 'tunnel:event',
} as const

/** 异地连接（Cloudflare Tunnel）阶段。 */
export type TunnelPhase = 'idle' | 'downloading' | 'login' | 'creating' | 'running' | 'error'

export interface TunnelStatus {
  phase: TunnelPhase
  hostname: string
  /** 异地设备可用的信令地址（wss://域名）；未运行为空串。 */
  url: string
  binaryReady: boolean
  error: string
  /** quick = trycloudflare.com 免注册临时隧道；named = 自有域名固定隧道。 */
  mode?: 'quick' | 'named'
  /** 是否在软件启动时自动开启隧道。 */
  autoStart?: boolean
  /** 上次使用的固定域名（named 模式），供界面回填。 */
  lastHostname?: string
}

export interface TunnelStartOptions {
  mode?: 'quick' | 'named'
  hostname?: string
  autoStart?: boolean
}

/** 内嵌信令服务在局域网中的角色。 */
export type EmbeddedSignalingRole = 'host' | 'peer' | 'external' | 'starting' | 'unavailable'

/** 内嵌信令状态：主进程上报，渲染层据此自动选择信令地址。 */
export interface EmbeddedSignalingStatus {
  role: EmbeddedSignalingRole
  /** 当前应连接的信令地址；尚未选出主机时为 null。 */
  url: string | null
  /** 本机信令服务的局域网地址（仅主机角色有意义）。 */
  lanUrl: string | null
  /** 当前信令主机设备标识。 */
  hostDeviceId: string | null
  /** 局域网内发现的其他信令实例数量。 */
  peers: number
  /** 最近一次失败原因（端口占用等）；成功时为空串。 */
  error: string
}

/** 自动更新阶段：idle 未检查；notAvailable 已最新；downloaded 等待重启安装。 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'notAvailable'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  availableVersion?: string
  /** 下载进度 0~1；仅在 downloading 阶段有效。 */
  progress?: number
  error?: string
  /** 当前环境是否支持自动更新（仅打包后的正式安装版可用）。 */
  enabled: boolean
  /** 自定义更新源地址（http/https 目录）；空串表示使用内置 GitHub Releases。 */
  feedUrl?: string
}

/**
 * 输入驱动所在的桌面状态：能否触达锁屏/登录界面/UAC 提权所在的安全桌面，
 * 以及能否发送 Ctrl+Alt+Del。由主进程按输入桥的实测回报生成。
 */
export interface InputDesktopStatus {
  /** 注入所在的输入桌面名称；未同步或无驱动时为空串。 */
  desktop: string
  /** 跟随输入桌面失败的原因，成功时为空串。 */
  desktopError: string
  /** 能否触达锁屏/登录界面/UAC 所在桌面。 */
  canReachInputDesktop: boolean
  /** 能否发送 Ctrl+Alt+Del；未探测时为 null。 */
  sasAvailable: boolean | null
}

/** Windows 系统服务状态：服务是否安装并在运行，以及代理守护信息。 */
export interface ServiceStatusInfo {
  /** 服务管道是否连通（服务已安装且正在运行）。 */
  installed: boolean
  /** 服务版本；未安装时缺省。 */
  version?: string
  /** 控制台会话登录用户名；查询不到时缺省。 */
  consoleUser?: string
  /** 控制台会话 id；无活动会话时为 -1。 */
  consoleSessionId?: number
  /** 交互代理是否正在运行；服务不可用时缺省。 */
  agentRunning?: boolean
}

/** 远程文件管理：被控端目录列表结果（主进程返回）。 */
export interface FsListResult {
  ok: boolean
  /** 稳定错误代码：invalid-args / not-found / denied / not-dir / io。 */
  error?: string
  /** 实际列出的目录；失败时省略。 */
  path?: string
  /** 上级目录，用于面包屑导航；驱动器/文件系统根省略。 */
  parent?: string
  /** 条目超过上限被截断。 */
  truncated?: boolean
  entries?: FsEntry[]
}

/** 远程文件管理：单个文件分片读取结果（主进程返回）。 */
export interface FsChunkResult {
  ok: boolean
  /** 稳定错误代码：invalid-args / not-found / denied / not-file / io。 */
  error?: string
  /** 分片内容，base64（与数据通道分片编码一致）。 */
  data?: string
  /** 偏移已越过文件末尾：data 为空串。 */
  eof?: boolean
  /** 文件总大小（字节）。 */
  size?: number
}

/** 远程文件管理：文件/目录属性（主进程返回）。 */
export interface FsStatResult {
  ok: boolean
  /** 稳定错误代码：invalid-args / not-found / denied / io。 */
  error?: string
  /** 路径末段名称。 */
  name?: string
  isDir?: boolean
  /** 文件总大小（字节）。 */
  size?: number
  /** 修改时间（毫秒时间戳）。 */
  modifiedAt?: number
}

/** 远程文件管理：文件夹下载遍历出的单个文件。 */
export interface FsWalkFile {
  /** 相对所选目录、以「/」分隔且首段为文件夹名的路径。 */
  relPath: string
  /** 本机绝对路径，供分片读取。 */
  absPath: string
  size: number
}

/** 远程文件管理：目录遍历结果（文件夹下载用，主进程返回）。 */
export interface FsWalkResult {
  ok: boolean
  /** 稳定错误代码：invalid-args / not-found / denied / not-dir / io。 */
  error?: string
  files?: FsWalkFile[]
  /** 文件数或层级超过上限被截断。 */
  truncated?: boolean
}

/** 远程电源执行结果（主进程返回）。 */
export interface PowerExecuteResult {
  ok: boolean
  /** 稳定错误代码：invalid-args / unsupported-platform / spawn-failed。 */
  error?: string
  /** 已受理的动作；ok=true 时返回。 */
  action?: RemotePowerAction
}
