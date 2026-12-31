import { contextBridge, ipcRenderer } from 'electron'
import {
  IpcChannel,
  type AccessProofParts,
  type AccessStatus,
  type AccessVerdict,
  type AppLocaleSetting,
  type ClipboardSignature,
  type ClipboardSnapshot,
  type FsChunkResult,
  type FsListResult,
  type FsStatResult,
  type FsWalkResult,
  type InputEvent,
  type InputDesktopStatus,
  type AuditEvent,
  type AuditEventKind,
  type EmbeddedSignalingStatus,
  type TunnelStatus,
  type SavedFileResult,
  type LocalDevice,
  type PowerExecuteResult,
  type RemotePowerAction,
  type ServiceStatusInfo,
  type TrustedDeviceSummary,
  type UpdateState,
} from '@orange-desk/shared'

export interface DisplayBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DesktopSource {
  id: string
  /** 稳定显示器标识；同一台显示器重命名屏幕后仍可命中。 */
  displayId?: string
  name: string
  /** 低分辨率预览图，供源选择与捕获回退诊断使用。 */
  thumbnail?: string
  /** 虚拟桌面中的绝对边界；负坐标副屏依赖此字段换算输入位置。 */
  bounds?: DisplayBounds
}

export interface AppInfo {
  name: string
  version: string
  license: string
  repository: string
}

export interface InputDriverInfo {
  available: boolean
  driver: string
}

/** 渲染进程可用的全部主进程能力。 */
export interface OrangeDeskApi {
  device: {
    getLocal(): Promise<LocalDevice>
    rename(name: string): Promise<LocalDevice>
    regeneratePairingCode(): Promise<LocalDevice>
  }
  input: {
    getInfo(): Promise<InputDriverInfo>
    inject(event: InputEvent): void
    /** 当前输入桌面状态：能否触达锁屏/登录界面/UAC，SAS 是否可用。 */
    desktopStatus(): Promise<InputDesktopStatus>
    /** 请求重新跟随系统输入桌面（锁屏切换、会话建立后调用）。 */
    refreshDesktop(): Promise<InputDesktopStatus>
    /** 发送 Ctrl+Alt+Del（登录界面/锁屏/无密码入口）。 */
    sendSas(): Promise<{ ok: boolean; error?: string }>
  }
  app: {
    getInfo(): Promise<AppInfo>
  }
  desktop: {
    getSources(): Promise<DesktopSource[]>
  }
  clipboard: {
    read(): Promise<ClipboardSnapshot>
    write(snapshot: ClipboardSnapshot): Promise<void>
    signature(): Promise<ClipboardSignature>
  }
  file: {
    /** 落盘收到的文件；dir 为被控端指定目录（远程文件管理上传），省略写默认下载目录。 */
    /** relPath 为文件夹下载的相对路径：在保存目录下还原子目录结构。 */
    save(filename: string, base64: string, dir?: string, relPath?: string): Promise<SavedFileResult>
  }
  access: {
    getStatus(): Promise<AccessStatus>
    configure(secret: string): Promise<AccessStatus>
    disable(): Promise<AccessStatus>
    verify(parts: AccessProofParts, proof: string): Promise<AccessVerdict>
  }
  /** 已记住设备：添加一次后长期有效，后台运行期间可随时连接。 */
  trusted: {
    list(): Promise<TrustedDeviceSummary[]>
    has(id: string): Promise<boolean>
    getSecret(id: string): Promise<string | null>
    grant(id: string, name: string, platform: string, wolMac?: string): Promise<string>
    learn(id: string, name: string, platform: string, secret: string, wolMac?: string): Promise<void>
    verify(parts: AccessProofParts, proof: string): Promise<AccessVerdict>
    touch(id: string): Promise<void>
    setWakeMac(id: string, wolMac: string): Promise<void>
    remove(id: string): Promise<void>
  }
  /** 远程开机（WOL）：主进程在局域网内代发魔术包。 */
  wol: {
    send(mac: string): Promise<{ ok: boolean; via: string[] }>
  }
  /** 会话与安全事件审计日志：本机 userData 追加保存，设置页可查看与清空。 */
  audit: {
    list(limit?: number): Promise<AuditEvent[]>
    clear(): Promise<void>
    /** 上报会话与发送类事件；其余类型由主进程内部记录，这里传入会被忽略。 */
    record(kind: AuditEventKind, subject: string, detail?: string): void
  }
  window: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    hideToTray(): void
    setFullScreen(full: boolean): Promise<boolean>
    isFullScreen(): Promise<boolean>
  }
  shell: {
    openExternal(url: string): void
  }
  autoLaunch: {
    get(): Promise<boolean>
    set(enabled: boolean): Promise<boolean>
  }
  /** 被控端隐私屏：遮挡本机显示器，防止旁人窥屏。 */
  privacy: {
    set(
      enabled: boolean,
      options?: { statusText?: string; capturedDisplayId?: string; mode?: 'screensaver' | 'screenoff'; imagePath?: string },
    ): Promise<boolean>
    get(): Promise<boolean>
    screenOff(): Promise<boolean>
  }
  /** 选择隐私屏自定义图片，返回本地路径（取消为空串）。 */
  dialog: {
    pickImage(): Promise<string>
  }
  /** 界面语言设置：同步给主进程（托盘、隐私屏等原生文案随语言切换）。 */
  locale: {
    set(setting: AppLocaleSetting): void
  }
  /** 自动更新：仅打包后的安装版可用；状态经 update.onEvent 订阅推送。 */
  update: {
    get(): Promise<UpdateState>
    check(): Promise<UpdateState>
    install(): Promise<void>
    /** 设置自定义更新源（http/https 目录）；空串恢复默认 GitHub Releases。 */
    setFeed(url: string): Promise<{ ok: boolean; url: string }>
    onEvent(listener: (state: UpdateState) => void): () => void
  }
  /** Windows 系统服务（可选组件）：登录后自动拉起代理、保活与 SAS 代发。 */
  service: {
    status(): Promise<ServiceStatusInfo>
  }
  /** 被控端远程文件管理（第一阶段，只读）：目录列表与文件分片读取。 */
  remoteFs: {
    list(path: string): Promise<FsListResult>
    readChunk(path: string, offset: number, length: number): Promise<FsChunkResult>
    stat(path: string): Promise<FsStatResult>
    /** 遍历目录供文件夹下载：返回相对路径、绝对路径与大小。 */
    walk(path: string): Promise<FsWalkResult>
  }
  /** 远程电源（对标 UU 关机/重启/锁定）：主进程校验动作并在本机执行。 */
  power: {
    execute(action: RemotePowerAction): Promise<PowerExecuteResult>
  }
  /** 内嵌信令：自动模式下主进程选举出的信令地址，状态变化时推送。 */
  signaling: {
    getStatus(): Promise<EmbeddedSignalingStatus>
    onAutoUrl(listener: (status: EmbeddedSignalingStatus) => void): () => void
    /** 上报信令状态切换，供主进程写入诊断日志（定位自动断开问题）。 */
    diag(message: string): void
  }
  /** 异地连接：内置 Cloudflare Tunnel 一键暴露本机信令为 wss 域名。 */
  tunnel: {
    getStatus(): Promise<TunnelStatus>
    start(options: { mode?: 'quick' | 'named'; hostname?: string; autoStart?: boolean }): Promise<TunnelStatus>
    stop(): Promise<TunnelStatus>
    setAutoStart(autoStart: boolean): Promise<TunnelStatus>
    onEvent(listener: (status: TunnelStatus) => void): () => void
  }
}

const api: OrangeDeskApi = {
  device: {
    getLocal: () => ipcRenderer.invoke(IpcChannel.DeviceGetLocal),
    rename: (name) => ipcRenderer.invoke(IpcChannel.DeviceRename, name),
    regeneratePairingCode: () => ipcRenderer.invoke(IpcChannel.DeviceRegenerateCode),
  },
  input: {
    getInfo: () => ipcRenderer.invoke(IpcChannel.InputAvailable),
    inject: (event) => ipcRenderer.send(IpcChannel.InputInject, event),
    desktopStatus: () => ipcRenderer.invoke(IpcChannel.InputDesktopGet),
    refreshDesktop: () => ipcRenderer.invoke(IpcChannel.InputDesktopRefresh),
    sendSas: () => ipcRenderer.invoke(IpcChannel.InputSendSas),
  },
  app: {
    getInfo: () => ipcRenderer.invoke(IpcChannel.AppGetInfo),
  },
  desktop: {
    getSources: () => ipcRenderer.invoke(IpcChannel.DesktopGetSources),
  },
  clipboard: {
    read: () => ipcRenderer.invoke(IpcChannel.ClipboardRead),
    write: (snapshot) => ipcRenderer.invoke(IpcChannel.ClipboardWrite, snapshot),
    signature: () => ipcRenderer.invoke(IpcChannel.ClipboardSignature),
  },
  file: {
    save: (filename, base64, dir, relPath) =>
      ipcRenderer.invoke(IpcChannel.FileSave, {
        filename,
        base64,
        ...(dir ? { dir } : {}),
        ...(relPath ? { relPath } : {}),
      }),
  },
  access: {
    getStatus: () => ipcRenderer.invoke(IpcChannel.AccessGetStatus),
    configure: (secret) => ipcRenderer.invoke(IpcChannel.AccessConfigure, secret),
    disable: () => ipcRenderer.invoke(IpcChannel.AccessDisable),
    verify: (parts, proof) => ipcRenderer.invoke(IpcChannel.AccessVerify, { parts, proof }),
  },
  trusted: {
    list: () => ipcRenderer.invoke(IpcChannel.TrustedList),
    has: (id) => ipcRenderer.invoke(IpcChannel.TrustedHas, id),
    getSecret: (id) => ipcRenderer.invoke(IpcChannel.TrustedGetSecret, id),
    grant: (id, name, platform) =>
      ipcRenderer.invoke(IpcChannel.TrustedGrant, { id, name, platform }),
    learn: (id, name, platform, secret) =>
      ipcRenderer.invoke(IpcChannel.TrustedLearn, { id, name, platform, secret }),
    verify: (parts, proof) =>
      ipcRenderer.invoke(IpcChannel.TrustedVerify, { id: parts.controllerId, parts, proof }),
    touch: (id) => ipcRenderer.invoke(IpcChannel.TrustedTouch, id),
    setWakeMac: (id, wolMac) => ipcRenderer.invoke(IpcChannel.TrustedSetWakeMac, { id, wolMac }),
    remove: (id) => ipcRenderer.invoke(IpcChannel.TrustedRemove, id),
  },
  wol: {
    send: (mac) => ipcRenderer.invoke(IpcChannel.WolSend, { mac }),
  },
  audit: {
    list: (limit) => ipcRenderer.invoke(IpcChannel.AuditList, limit),
    clear: () => ipcRenderer.invoke(IpcChannel.AuditClear),
    record: (kind, subject, detail) =>
      ipcRenderer.send(IpcChannel.AuditRecord, { kind, subject, ...(detail ? { detail } : {}) }),
  },
  window: {
    minimize: () => ipcRenderer.send(IpcChannel.WindowMinimize),
    toggleMaximize: () => ipcRenderer.send(IpcChannel.WindowMaximize),
    close: () => ipcRenderer.send(IpcChannel.WindowClose),
    hideToTray: () => ipcRenderer.send(IpcChannel.WindowHideToTray),
    setFullScreen: (full) => ipcRenderer.invoke(IpcChannel.WindowSetFullScreen, full),
    isFullScreen: () => ipcRenderer.invoke(IpcChannel.WindowFullScreenGet),
  },
  shell: {
    openExternal: (url) => ipcRenderer.send(IpcChannel.ShellOpenExternal, url),
  },
  autoLaunch: {
    get: () => ipcRenderer.invoke(IpcChannel.AutoLaunchGet),
    set: (enabled) => ipcRenderer.invoke(IpcChannel.AutoLaunchSet, enabled),
  },
  privacy: {
    set: (enabled, options) => ipcRenderer.invoke(IpcChannel.PrivacySet, { enabled, ...(options ?? {}) }),
    get: () => ipcRenderer.invoke(IpcChannel.PrivacyGet),
    screenOff: () => ipcRenderer.invoke(IpcChannel.PrivacyScreenOff),
  },
  dialog: {
    pickImage: () => ipcRenderer.invoke(IpcChannel.DialogPickImage),
  },
  locale: {
    set: (setting) => ipcRenderer.send(IpcChannel.LocaleSet, setting),
  },
  update: {
    get: () => ipcRenderer.invoke(IpcChannel.UpdateGet),
    check: () => ipcRenderer.invoke(IpcChannel.UpdateCheck),
    install: () => ipcRenderer.invoke(IpcChannel.UpdateInstall),
    setFeed: (url) => ipcRenderer.invoke(IpcChannel.UpdateSetFeed, url),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state)
      ipcRenderer.on(IpcChannel.UpdateEvent, handler)
      return () => ipcRenderer.removeListener(IpcChannel.UpdateEvent, handler)
    },
  },
  service: {
    status: () => ipcRenderer.invoke(IpcChannel.ServiceStatus),
  },
  remoteFs: {
    list: (path) => ipcRenderer.invoke(IpcChannel.FsList, path),
    readChunk: (path, offset, length) => ipcRenderer.invoke(IpcChannel.FsReadChunk, { path, offset, length }),
    stat: (path) => ipcRenderer.invoke(IpcChannel.FsStat, path),
    walk: (path) => ipcRenderer.invoke(IpcChannel.FsWalk, path),
  },
  power: {
    execute: (action) => ipcRenderer.invoke(IpcChannel.PowerExecute, action),
  },
  signaling: {
    getStatus: () => ipcRenderer.invoke(IpcChannel.SignalingGetStatus),
    onAutoUrl: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: EmbeddedSignalingStatus) =>
        listener(status)
      ipcRenderer.on(IpcChannel.SignalingAutoUrl, handler)
      return () => ipcRenderer.removeListener(IpcChannel.SignalingAutoUrl, handler)
    },
    diag: (message) => ipcRenderer.send(IpcChannel.SignalingDiag, message),
  },
  tunnel: {
    getStatus: () => ipcRenderer.invoke(IpcChannel.TunnelGetStatus),
    start: (options) => ipcRenderer.invoke(IpcChannel.TunnelStart, options),
    stop: () => ipcRenderer.invoke(IpcChannel.TunnelStop),
    setAutoStart: (autoStart) => ipcRenderer.invoke(IpcChannel.TunnelSetAutoStart, autoStart),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: TunnelStatus) => listener(status)
      ipcRenderer.on(IpcChannel.TunnelEvent, handler)
      return () => ipcRenderer.removeListener(IpcChannel.TunnelEvent, handler)
    },
  },
}

contextBridge.exposeInMainWorld('orangedesk', api)
