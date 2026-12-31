import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { execFile } from 'node:child_process'
import { app, clipboard, desktopCapturer, dialog, ipcMain, nativeImage, screen, shell } from 'electron'
import {
  IpcChannel,
  RENDERER_AUDIT_KINDS,
  type AccessProofParts,
  type AuditEventKind,
  type ClipboardSignature,
  type ClipboardSnapshot,
  type InputEvent,
  type PowerExecuteResult,
  type ServiceStatusInfo,
} from '@orange-desk/shared'
import type { AccessStore } from './services/access-store.js'
import type { AuditLog } from './services/audit-log.js'
import type { DeviceIdentity } from './services/device-identity.js'
import type { InputInjector } from './services/input-injector.js'
import type { TrustedDeviceStore } from './services/trusted-device-store.js'
import type { AutoLaunchService } from './services/auto-launch.js'
import type { PrivacyCoverService } from './services/privacy-cover.js'
import type { UpdateService } from './services/update-service.js'
import type { ServiceBridge } from './services/service-bridge.js'
import type { RemoteFsService } from './services/remote-fs.js'
import type { EmbeddedSignaling } from './services/embedded-signaling.js'
import type { TunnelService } from './services/tunnel-service.js'
import { getMainWindow } from './window.js'
import { saveReceivedFile, saveReceivedFileRel } from './services/file-save.js'
import { sendMagicPackets } from './services/wol-sender.js'
import { msg, setLocaleSetting } from './locale.js'

/** 信令诊断日志：记录内嵌服务角色切换与渲染层连接状态，供定位自动断开问题。 */
export function writeSignalingDiag(source: string, detail: string): void {
  try {
    const file = join(app.getPath('userData'), 'signaling-diag.log')
    // 超过 512KB 时截断重写，避免日志无限增长。
    if (existsSync(file) && statSync(file).size > 512 * 1024) writeFileSync(file, '')
    appendFileSync(file, `${new Date().toISOString()} [${source}] ${detail.slice(0, 300)}\n`, 'utf-8')
  } catch {
    // 诊断日志写失败不影响主流程。
  }
}

export interface IpcDependencies {
  identity: DeviceIdentity
  injector: InputInjector
  access: AccessStore
  trusted: TrustedDeviceStore
  autoLaunch: AutoLaunchService
  privacy: PrivacyCoverService
  updater: UpdateService
  appVersion: string
  audit: AuditLog
  service: ServiceBridge
  remoteFs: RemoteFsService
  embedded: EmbeddedSignaling | null
  tunnel: TunnelService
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
  audit,
  service,
  remoteFs,
  embedded,
  tunnel,
}: IpcDependencies): void {
  /** 统一审计入口：主题与说明截断到安全长度；record 永不 reject，不影响主流程。 */
  const recordAudit = (kind: AuditEventKind, subject: string, detail?: string): void => {
    void audit.record({
      ts: Date.now(),
      kind,
      subject: subject.slice(0, 200),
      ...(detail ? { detail: detail.slice(0, 500) } : {}),
    })
  }

  ipcMain.handle(IpcChannel.DeviceGetLocal, () => identity.getLocalDevice())
  ipcMain.handle(IpcChannel.DeviceRename, (_event, name: string) => identity.rename(name))
  ipcMain.handle(IpcChannel.DeviceRegenerateCode, () => identity.regeneratePairingCode())

  ipcMain.handle(IpcChannel.AccessGetStatus, () => access.getStatus())
  ipcMain.handle(IpcChannel.AccessConfigure, (_event, secret: string) => access.configure(secret))
  ipcMain.handle(IpcChannel.AccessDisable, () => access.disable())
  ipcMain.handle(IpcChannel.AccessVerify, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    const proof = typeof record.proof === 'string' ? record.proof : ''
    const parts = normalizeProofParts(record.parts)
    // 畸形证明同样交给闸门处理，保证失败尝试会计入锁定计数。
    const verdict = await access.verify(parts, proof)
    recordAudit('access-verify', parts.hostId || 'unknown', verdict)
    return verdict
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
    if (typeof id === 'string') {
      trusted.remove(id)
      recordAudit('trusted-removed', id)
    }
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

  // 锁屏/登录界面/UAC 可控状态：桌面跟随结果与 SAS 可用性，供设置页与会话页展示。
  ipcMain.handle(IpcChannel.InputDesktopGet, () => injector.desktopStatus)
  // 重新跟随一次系统输入桌面（锁屏切换、会话建立后调用）；跟随是异步回执，
  // 等一小段时间再读状态，避免把切换前的旧桌面名回报给设置页。
  ipcMain.handle(IpcChannel.InputDesktopRefresh, async () => {
    injector.refreshDesktop()
    await new Promise((resolve) => setTimeout(resolve, 300))
    return injector.desktopStatus
  })
  // 发送 Ctrl+Alt+Del：返回命令是否已交给输入桥，实际结果以桌面状态回报为准。
  // 发送 Ctrl+Alt+Del：已安装系统服务时优先由服务代发（可触达登录界面/UAC），
  // 服务未安装或不可达时回退本地输入桥。返回值统一为 { ok, error? }。
  ipcMain.handle(IpcChannel.InputSendSas, async () => {
    const viaService = await service.sendSas()
    if (viaService) return viaService
    // 本地桥接等待 SAS-OK/SAS-ERR 回执：普通用户进程被系统拒绝时必须报失败，
    // 否则控制端会误以为安全界面已弹出，锁屏解锁流程无声失败。
    const ok = await injector.sendSecureAttentionSequence()
    return ok ? { ok: true } : { ok: false, error: 'sas-rejected' }
  })

  // 系统服务状态：未安装时只回 installed:false；已安装时附带版本与控制台用户信息。
  ipcMain.handle(IpcChannel.ServiceStatus, async (): Promise<ServiceStatusInfo> => {
    const ping = await service.probe(1_500)
    if (!ping) return { installed: false }
    const agent = await service.agentStatus()
    return {
      installed: true,
      version: ping.version,
      consoleUser: ping.consoleUser || undefined,
      consoleSessionId: ping.consoleSessionId,
      ...(agent ? { agentRunning: agent.running } : {}),
    }
  })

  // 远程文件管理（第一阶段，只读）：会话中控制端经数据通道请求目录与文件分片，
  // 由被控端渲染层转发到这里读取本机文件系统；失败一律结构化返回错误代码。
  ipcMain.handle(IpcChannel.FsList, (_event, path: unknown) =>
    remoteFs.list(typeof path === 'string' ? path : ''),
  )
  ipcMain.handle(IpcChannel.FsReadChunk, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    const path = typeof record.path === 'string' ? record.path : ''
    const offset = typeof record.offset === 'number' ? record.offset : Number.NaN
    const length = typeof record.length === 'number' ? record.length : Number.NaN
    if (!path) return { ok: false, error: 'invalid-args' }
    return remoteFs.readChunk(path, offset, length)
  })
  ipcMain.handle(IpcChannel.FsStat, (_event, path: unknown) =>
    remoteFs.stat(typeof path === 'string' ? path : ''),
  )
  ipcMain.handle(IpcChannel.FsWalk, (_event, path: unknown) =>
    remoteFs.walk(typeof path === 'string' ? path : ''),
  )

  // 远程电源（对标 UU 远程关机/重启/锁定）：被控端渲染层收到控制端的
  // remote-power 指令后经此通道请求主进程执行；成功即记审计。
  ipcMain.handle(IpcChannel.PowerExecute, async (_event, action: unknown): Promise<PowerExecuteResult> => {
    if (action !== 'lock' && action !== 'shutdown' && action !== 'restart') {
      return { ok: false, error: 'invalid-args' }
    }
    if (process.platform !== 'win32') return { ok: false, error: 'unsupported-platform' }
    // 锁定走 user32 的 LockWorkStation；关机/重启走系统 shutdown 命令，
    // 等待子进程退出码确认执行结果：旧实现 detached 后立即报 ok，
    // rundll32 失败（已锁屏/权限不足）时控制端仍收到「已发出」。
    const command =
      action === 'lock'
        ? 'rundll32.exe'
        : join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'shutdown.exe')
    const args =
      action === 'lock'
        ? ['user32.dll,LockWorkStation']
        : action === 'shutdown'
          ? ['/s', '/t', '0']
          : ['/r', '/t', '0']
    const executed = await new Promise<boolean>((resolve) => {
      execFile(command, args, { windowsHide: true, timeout: 5_000 }, (error) => {
        resolve(!error)
      })
    })
    if (!executed) return { ok: false, error: 'execute-failed' }
    recordAudit('remote-power', action, '控制端远程电源指令')
    return { ok: true, action }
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
    // dir 来自远程文件管理的「上传到此处」：控制端已通过会话认证，
    // 其权限等同于键鼠注入，目录由被控端渲染层决定后随请求下发。
    const targetDir =
      typeof record.dir === 'string' && record.dir
        ? record.dir
        : process.env.ORANGE_DOWNLOAD_DIR || app.getPath('downloads')
    // relPath 来自文件夹下载：在保存目录下还原子目录结构，逐段安全收敛。
    const result =
      typeof record.relPath === 'string' && record.relPath
        ? await saveReceivedFileRel(targetDir, record.relPath, record.base64)
        : await saveReceivedFile(targetDir, record.filename, record.base64)
    recordAudit('file-received', record.filename, `${result.path}（${result.size} 字节）`)
    return result
  })

  // 远程开机：主进程用 UDP 在局域网内代发魔术包，返回实际送达的广播地址。
  ipcMain.handle(IpcChannel.WolSend, async (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    if (typeof record.mac !== 'string') return { ok: false, via: [] as string[] }
    try {
      const via = await sendMagicPackets(record.mac)
      recordAudit('wol-sent', record.mac, via.length > 0 ? via.join(', ') : '未送达')
      return { ok: via.length > 0, via }
    } catch {
      recordAudit('wol-sent', record.mac, '发送失败')
      return { ok: false, via: [] as string[] }
    }
  })

  // 审计日志：设置页查询与清空；渲染进程仅允许上报会话与发送类事件，
  // 其余类型（校验裁决、落盘、开机代发）只由主进程在决策点记录。
  ipcMain.handle(IpcChannel.AuditList, (_event, limit: unknown) => {
    const count = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 100
    return audit.recent(Math.min(500, Math.max(1, count)))
  })
  ipcMain.handle(IpcChannel.AuditClear, () => audit.clear())
  ipcMain.on(IpcChannel.AuditRecord, (_event, request: unknown) => {
    const record = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>
    const kind = record.kind as AuditEventKind
    if (!RENDERER_AUDIT_KINDS.includes(kind)) return
    if (typeof record.subject !== 'string') return
    recordAudit(kind, record.subject, typeof record.detail === 'string' ? record.detail : undefined)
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
  // 自定义更新源：国内镜像/私有服务器目录；空串恢复默认 GitHub Releases。
  ipcMain.handle(IpcChannel.UpdateSetFeed, (_event, url: unknown) =>
    updater.setFeedUrl(typeof url === 'string' ? url : ''),
  )
  ipcMain.handle(IpcChannel.UpdateInstall, () => {
    updater.install()
  })

  // 内嵌信令：渲染层在自动模式下查询当前应连接的地址，状态变化经 SignalingAutoUrl 推送。
  ipcMain.handle(IpcChannel.SignalingGetStatus, () =>
    embedded
      ? embedded.getStatus()
      : {
          role: 'unavailable' as const,
          url: null,
          lanUrl: null,
          hostDeviceId: null,
          peers: 0,
          error: '',
        },
  )

  ipcMain.on(IpcChannel.SignalingDiag, (_event, message: unknown) => {
    if (typeof message === 'string' && message) writeSignalingDiag('renderer', message)
  })

  // 异地连接（Cloudflare Tunnel）：一键下载/登录/建隧道/启动。
  ipcMain.handle(IpcChannel.TunnelGetStatus, () => tunnel.getState())
  ipcMain.handle(IpcChannel.TunnelStart, (_event, options: unknown) => {
    if (typeof options === 'string') return tunnel.start({ mode: 'named', hostname: options })
    const parsed = (options ?? {}) as { mode?: unknown; hostname?: unknown; autoStart?: unknown }
    return tunnel.start({
      mode: parsed.mode === 'quick' || parsed.mode === 'named' ? parsed.mode : undefined,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : undefined,
      autoStart: typeof parsed.autoStart === 'boolean' ? parsed.autoStart : undefined,
    })
  })
  ipcMain.handle(IpcChannel.TunnelSetAutoStart, (_event, autoStart: unknown) =>
    tunnel.setAutoStart(autoStart === true),
  )
  ipcMain.handle(IpcChannel.TunnelStop, () => {
    tunnel.stop()
    return tunnel.getState()
  })
}
