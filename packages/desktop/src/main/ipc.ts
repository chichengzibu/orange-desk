import { readFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'
import { app, clipboard, desktopCapturer, dialog, ipcMain, nativeImage, screen, shell } from 'electron'
import {
  IpcChannel,
  type AccessProofParts,
  type ClipboardSignature,
  type ClipboardSnapshot,
  type InputEvent,
} from '@orange-desk/shared'
import type { AccessStore } from './services/access-store.js'
import type { DeviceIdentity } from './services/device-identity.js'
import type { InputInjector } from './services/input-injector.js'
import type { TrustedDeviceStore } from './services/trusted-device-store.js'
import type { AutoLaunchService } from './services/auto-launch.js'
import type { PrivacyCoverService } from './services/privacy-cover.js'
import type { UpdateService } from './services/update-service.js'
import { getMainWindow } from './window.js'
import { saveReceivedFile } from './services/file-save.js'
import { sendMagicPackets } from './services/wol-sender.js'
import { msg, setLocaleSetting } from './locale.js'

export interface IpcDependencies {
  identity: DeviceIdentity
  injector: InputInjector
  access: AccessStore
  trusted: TrustedDeviceStore
  autoLaunch: AutoLaunchService
  privacy: PrivacyCoverService
  updater: UpdateService
  appVersion: string
}

/** 校验 IPC 入参，避免渲染进程传入畸形对象导致主进程异常。 */
function normalizeProofParts(value: unknown): AccessProofParts {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
    hostId: typeof record.hostId === 'string' ? record.hostId : '',
    controllerId: typeof record.controllerId === 'string' ? record.controllerId : '',
  }
}

/** 注册主进程 IPC 处理器，渲染进程只能通过预加载桥接访问。 */
export function registerIpcHandlers({
  identity,
  injector,
  access,
  trusted,
  autoLaunch,
  privacy,
  updater,
  appVersion,
}: IpcDependencies): void {
  ipcMain.handle(IpcChannel.DeviceGetLocal, () => identity.getLocalDevice())
  ipcMain.handle(IpcChannel.DeviceRename, (_event, name: string) => identity.rename(name))
  ipcMain.handle(IpcChannel.DeviceRegenerateCode, () => identity.regeneratePairingCode())

  ipcMain.handle(IpcChannel.AccessGetStatus, () => access.getStatus())
  ipcMain.handle(IpcChannel.AccessConfigure, (_event, secret: string) => access.configure(secret))
  ipcMain.handle(IpcChannel.AccessDisable, () => access.disable())
  ipcMain.handle(IpcChannel.AccessVerify, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    const proof = typeof record.proof === 'string' ? record.proof : ''
    // 畸形证明同样交给闸门处理，保证失败尝试会计入锁定计数。
    return access.verify(normalizeProofParts(record.parts), proof)
  })

  // 已记住设备：密钥永不进入渲染层以外的网络路径，只在本机 IPC 内流转。
  ipcMain.handle(IpcChannel.TrustedList, () => trusted.list())
  ipcMain.handle(IpcChannel.TrustedHas, (_event, id: unknown) =>
    typeof id === 'string' ? trusted.has(id) : false,
  )
  ipcMain.handle(IpcChannel.TrustedGetSecret, (_event, id: unknown) =>
    typeof id === 'string' ? trusted.getSecret(id) : null,
  )
  ipcMain.handle(IpcChannel.TrustedGrant, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) throw new Error(msg('ipc.deviceIdInvalid'))
    return trusted.grant(
      record.id,
      typeof record.name === 'string' ? record.name : record.id,
      typeof record.platform === 'string' ? record.platform : 'unknown',
      typeof record.wolMac === 'string' ? record.wolMac : undefined,
    )
  })
  ipcMain.handle(IpcChannel.TrustedLearn, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (
      typeof record.id !== 'string' ||
      !record.id ||
      typeof record.secret !== 'string' ||
      !record.secret
    ) {
      throw new Error(msg('ipc.trustedCredentialInvalid'))
    }
    trusted.learn(
      record.id,
      typeof record.name === 'string' ? record.name : record.id,
      typeof record.platform === 'string' ? record.platform : 'unknown',
      record.secret,
      typeof record.wolMac === 'string' ? record.wolMac : undefined,
    )
  })
  ipcMain.handle(IpcChannel.TrustedVerify, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.id !== 'string') return 'disabled'
    return trusted.verify(record.id, normalizeProofParts(record.parts), typeof record.proof === 'string' ? record.proof : '')
  })
  ipcMain.handle(IpcChannel.TrustedTouch, (_event, id: unknown) => {
    if (typeof id === 'string') trusted.touch(id)
  })
  ipcMain.handle(IpcChannel.TrustedRemove, (_event, id: unknown) => {
    if (typeof id === 'string') trusted.remove(id)
  })
  ipcMain.handle(IpcChannel.TrustedSetWakeMac, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.id === 'string' && typeof record.wolMac === 'string') {
      trusted.setWakeMac(record.id, record.wolMac)
    }
  })

  ipcMain.handle(IpcChannel.InputAvailable, () => ({
    available: injector.isAvailable,
    driver: injector.driverName,
  }))
  ipcMain.on(IpcChannel.InputInject, (_event, inputEvent: InputEvent) => {
    injector.inject(inputEvent)
  })

  ipcMain.handle(IpcChannel.ClipboardRead, async (): Promise<ClipboardSnapshot> => {
    const snapshot: ClipboardSnapshot = { text: clipboard.readText() }
    try {
      const html = clipboard.readHTML()
      if (html && html !== snapshot.text) snapshot.html = html
    } catch {
      // 富文本读取失败时保持纯文本。
    }
    try {
      const image = clipboard.readImage()
      if (!image.isEmpty()) snapshot.image = image.toPNG().toString('base64')
    } catch {
      // 剪贴板被其他进程占用时忽略图片部分，文本仍可同步。
    }
    // 文件列表单独读取：只有复制的是文件而非文本内容时才携带。
    const fileClipboard = clipboard as typeof clipboard & {
      readFiles?: () => Array<{ path: string }>
    }
    if (!snapshot.text && typeof fileClipboard.readFiles === 'function') {
      try {
        const files = (fileClipboard.readFiles?.() ?? [])
          .filter((file) => existsSync(file.path))
          .slice(0, 8)
          .map((file) => ({
            name: basename(file.path),
            base64: readFileSync(file.path).toString('base64'),
          }))
          // 单文件 32MB：sealed 信封再经 base64 约放大 57MB，落在 WebRTC
          // 单消息与中继 ws 限额内；更大文件应走拖拽分片传输（200MB、可续传）。
          .filter((file) => file.base64.length <= 32 * 1024 * 1024)
        if (files.length) snapshot.files = files
      } catch {
        // 文件读取失败不影响其他格式。
      }
    }
    return snapshot
  })

  // 轻量签名：会话期间每秒轮询用，避免把图片 base64 反复拷过 IPC。
  ipcMain.handle(IpcChannel.ClipboardSignature, async (): Promise<ClipboardSignature> => {
    const signature: ClipboardSignature = { text: clipboard.readText(), hasImage: false, hasHtml: false, fileNames: [] }
    try {
      signature.hasImage = !clipboard.readImage().isEmpty()
    } catch {
      // 剪贴板被占用时按无图片处理。
    }
    try {
      signature.hasHtml = Boolean(clipboard.readHTML())
    } catch {
      // 富文本不可读时按无 HTML 处理。
    }
    const fileClipboard = clipboard as typeof clipboard & {
      readFiles?: () => Array<{ path: string }>
    }
    if (!signature.text && typeof fileClipboard.readFiles === 'function') {
      try {
        signature.fileNames = (fileClipboard.readFiles?.() ?? []).map((file) => file.path)
      } catch {
        // 文件列表读取失败保持空数组。
      }
    }
    return signature
  })

  ipcMain.handle(IpcChannel.ClipboardWrite, async (_event, snapshot: ClipboardSnapshot) => {
    clipboard.writeText(snapshot.text ?? '')
    if (snapshot.html) {
      try {
        clipboard.writeHTML(snapshot.html)
      } catch {
        // 富文本写入失败时保留纯文本。
      }
    }
    if (snapshot.image) {
      try {
        const image = nativeImage.createFromBuffer(Buffer.from(snapshot.image, 'base64'))
        if (!image.isEmpty()) clipboard.writeImage(image)
      } catch {
        // 图片数据损坏时保留已写入的文本。
      }
    }
    if (snapshot.files?.length) {
      const saved: string[] = []
      for (const file of snapshot.files.slice(0, 8)) {
        try {
          const result = await saveReceivedFile(
            process.env.ORANGE_DOWNLOAD_DIR || app.getPath('downloads'),
            file.name,
            file.base64,
          )
          saved.push(result.path)
        } catch {
          // 单个文件落盘失败不影响其余文件。
        }
      }
      if (saved.length) {
        try {
          clipboard.writeBuffer('FileNameW', Buffer.from(`${saved.join('\0')}\0`, 'utf16le'))
        } catch {
          // 平台不支持文件剪贴板时，文本中仍保留可访问的路径提示。
          clipboard.writeText([snapshot.text, ...saved].filter(Boolean).join('\n'))
        }
      }
    }
  })

  ipcMain.handle(IpcChannel.FileSave, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.filename !== 'string' || typeof record.base64 !== 'string') {
      throw new Error(msg('ipc.fileSaveRequestInvalid'))
    }
    return saveReceivedFile(process.env.ORANGE_DOWNLOAD_DIR || app.getPath('downloads'), record.filename, record.base64)
  })

  // 远程开机：主进程用 UDP 在局域网内代发魔术包，返回实际送达的广播地址。
  ipcMain.handle(IpcChannel.WolSend, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.mac !== 'string') return { ok: false, via: [] as string[] }
    try {
      const via = await sendMagicPackets(record.mac)
      return { ok: via.length > 0, via }
    } catch {
      return { ok: false, via: [] as string[] }
    }
  })

  ipcMain.handle(IpcChannel.AppGetInfo, () => ({
    version: appVersion,
    name: 'Orange Desk',
    license: 'MIT',
    repository: 'https://github.com/chichengzibu/orange-desk',
  }))

  ipcMain.handle(IpcChannel.DesktopGetSources, async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 320, height: 180 },
    })
    const displays = screen.getAllDisplays()
    return sources.map((source, index) => {
      // display_id 在不同平台格式不同，优先按 id 文本匹配，失败时按枚举顺序回退。
      const display =
        displays.find((item) => String(item.id) === source.display_id) ?? displays[index]
      return {
        id: source.id,
        // 统一以 Electron display id 作显示器标识：Windows 的 desktopCapturer
        // display_id 是 "\\.\DISPLAY1" 风格，与 screen.getAllDisplays() 的数字 id
        // 不是同一套值；不统一会导致隐私屏「共享屏不加遮挡」的匹配永远失败。
        displayId: display ? String(display.id) : source.display_id || undefined,
        name: source.name,
        thumbnail: source.thumbnail.isEmpty()
          ? undefined
          : source.thumbnail.toPNG().toString('base64'),
        // 输入注入使用物理像素坐标，边界同样换算到物理像素，避免高 DPI 下偏移。
        bounds: display
          ? {
              x: Math.round(display.bounds.x * display.scaleFactor),
              y: Math.round(display.bounds.y * display.scaleFactor),
              width: Math.round(display.bounds.width * display.scaleFactor),
              height: Math.round(display.bounds.height * display.scaleFactor),
            }
          : undefined,
      }
    })
  })

  ipcMain.on(IpcChannel.WindowMinimize, () => getMainWindow()?.minimize())
  ipcMain.on(IpcChannel.WindowMaximize, () => {
    const window = getMainWindow()
    if (!window) return
    if (window.isMaximized()) window.unmaximize()
    else window.maximize()
  })
  // 主窗口关闭是后台常驻语义（窗口销毁、进程与信令继续）：此刻会话 UI 已不存在，
  // 隐私屏遮挡必须同步解除，否则残留在桌面上成为用户退不出去的“虚拟屏”。
  ipcMain.on(IpcChannel.WindowClose, () => {
    privacy.hide()
    getMainWindow()?.close()
  })
  // 最小化到托盘：关闭窗口后程序继续在后台运行，可随时从托盘唤起。
  ipcMain.on(IpcChannel.WindowHideToTray, () => getMainWindow()?.hide())

  // 会话全屏（对标 UU 全屏远控）：进入时隐藏系统菜单，退出时恢复。
  ipcMain.handle(IpcChannel.WindowSetFullScreen, (_event, full: unknown) => {
    const win = getMainWindow()
    if (!win) return false
    const target = full === true
    if (target) {
      win.setMenuBarVisibility(false)
      win.setFullScreen(true)
    } else {
      win.setFullScreen(false)
      win.setMenuBarVisibility(true)
    }
    return win.isFullScreen()
  })
  ipcMain.handle(IpcChannel.WindowFullScreenGet, () => getMainWindow()?.isFullScreen() ?? false)

  ipcMain.handle(IpcChannel.AutoLaunchGet, () => autoLaunch.isEnabled())
  ipcMain.handle(IpcChannel.AutoLaunchSet, (_event, enabled: unknown) =>
    autoLaunch.setEnabled(enabled === true),
  )

  // 被控端隐私屏：会话期间盖住本机显示器，退出会话即恢复。
  ipcMain.handle(IpcChannel.PrivacySet, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (record.enabled === true) {
      privacy.show({
        ...(typeof record.statusText === 'string'
          ? { statusText: record.statusText.slice(0, 120) }
          : {}),
        ...(typeof record.capturedDisplayId === 'string'
          ? { capturedDisplayId: record.capturedDisplayId }
          : {}),
        ...(record.mode === 'screenoff' ? { mode: 'screenoff' as const } : { mode: 'screensaver' as const }),
        ...(typeof record.imagePath === 'string' ? { imagePath: record.imagePath } : {}),
      })
    } else {
      privacy.hide()
    }
    return privacy.isVisible
  })
  ipcMain.handle(IpcChannel.PrivacyGet, () => privacy.isVisible)
  ipcMain.handle(IpcChannel.PrivacyScreenOff, () => privacy.screenOff())

  // 隐私屏自定义图片选择器（对标 UU 自定义隐私屏保）
  ipcMain.handle(IpcChannel.DialogPickImage, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Image', extensions: ['jpg', 'jpeg', 'png'] }],
    })
    return result.canceled ? '' : (result.filePaths[0] ?? '')
  })

  // 外部链接统一交给系统浏览器处理。
  ipcMain.on(IpcChannel.ShellOpenExternal, (_event, url: string) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
  })

  // 界面语言：渲染层冷启动与切换时同步，主进程按新语言重建托盘与遮挡页。
  ipcMain.on(IpcChannel.LocaleSet, (_event, setting: unknown) => {
    setLocaleSetting(setting)
  })

  // 自动更新：初始状态同步 / 手动检查 / 下载完成后重启安装；状态经 UpdateEvent 推送给渲染层。
  ipcMain.handle(IpcChannel.UpdateGet, () => updater.getState())
  ipcMain.handle(IpcChannel.UpdateCheck, () => updater.check())
  ipcMain.handle(IpcChannel.UpdateInstall, () => {
    updater.install()
  })
}
