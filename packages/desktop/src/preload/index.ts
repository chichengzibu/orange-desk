import { contextBridge, ipcRenderer } from 'electron'
import {
  IpcChannel,
  type AccessProofParts,
  type AccessStatus,
  type AccessVerdict,
  type AppLocaleSetting,
  type ClipboardSignature,
  type ClipboardSnapshot,
  type InputEvent,
  type SavedFileResult,
  type LocalDevice,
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
    save(filename: string, base64: string): Promise<SavedFileResult>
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
    onEvent(listener: (state: UpdateState) => void): () => void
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
    save: (filename, base64) => ipcRenderer.invoke(IpcChannel.FileSave, { filename, base64 }),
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
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state)
      ipcRenderer.on(IpcChannel.UpdateEvent, handler)
      return () => ipcRenderer.removeListener(IpcChannel.UpdateEvent, handler)
    },
  },
}

contextBridge.exposeInMainWorld('orangedesk', api)
