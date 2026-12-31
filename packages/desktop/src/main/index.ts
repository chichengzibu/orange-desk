import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Menu, Tray, app, globalShortcut, nativeImage } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { IpcChannel } from '@orange-desk/shared'
import { registerIpcHandlers, writeSignalingDiag } from './ipc.js'
import { onLocaleChanged, msg } from './locale.js'
import { AccessStore } from './services/access-store.js'
import { AuditLog } from './services/audit-log.js'
import { AutoLaunchService } from './services/auto-launch.js'
import { DeviceIdentity } from './services/device-identity.js'
import { ConsoleSessionService } from './services/console-session.js'
import { InputInjector } from './services/input-injector.js'
import { PrivacyCoverService } from './services/privacy-cover.js'
import { RemoteFsService } from './services/remote-fs.js'
import { ServiceBridge } from './services/service-bridge.js'
import { EmbeddedSignaling, resolveEmbeddedWebDir } from './services/embedded-signaling.js'
import { TunnelService } from './services/tunnel-service.js'
import { TrustedDeviceStore } from './services/trusted-device-store.js'
import { UpdateService } from './services/update-service.js'
import { createMainWindow, getMainWindow, markAppQuitting } from './window.js'

const userDataPath = app.getPath('userData')
const access = new AccessStore(join(userDataPath, 'access.json'))
const trusted = new TrustedDeviceStore(join(userDataPath, 'trusted-devices.json'))
const audit = new AuditLog(join(userDataPath, 'audit.jsonl'))
const autoLaunch = new AutoLaunchService()
const privacy = new PrivacyCoverService()
// 控制台会话实测仅 Windows 有意义；其他平台不注入探测，能力位保持缺省。
const consoleSession =
  process.platform === 'win32' ? new ConsoleSessionService() : null
// 系统服务客户端：仅 Windows 且已安装 OrangeDeskService 时有响应；
// 未安装时所有请求返回 null，主流程回退本地驱动，不影响启动。
const service = new ServiceBridge()
const identity = new DeviceIdentity({
  userDataPath,
  appVersion: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  isUnattendedEnabled: () => access.isEnabled,
  ...(consoleSession ? { consoleSession } : {}),
  // 服务在线时设备上报「服务常驻」能力位；管道不存在时立即报错，不产生等待。
  serviceOnline: async () => (await service.probe(1_500)) !== null,
})
const injector = new InputInjector()
const remoteFs = new RemoteFsService()
const updater = new UpdateService()
const tunnel = new TunnelService(
  join(userDataPath, 'bin'),
  // Packaged builds ship cloudflared via extraResources; dev builds use the
  // same folder when scripts/fetch-cloudflared.mjs has run.
  app.isPackaged
    ? join(process.resourcesPath, 'cloudflared')
    : join(app.getAppPath(), 'resources', 'cloudflared'),
  (status) => {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send(IpcChannel.TunnelEvent, status)
})
let embedded: EmbeddedSignaling | null = null

let tray: Tray | null = null

// 渲染进程崩溃/无响应兜底：先解除隐私屏遮挡（含点亮屏幕），再恢复界面。
// 遮挡窗常置顶且点击穿透，渲染层若死掉，被控端将失去一切退出通道——
// 主进程在这里保证“桌面永远不会被遮挡锁死”。
const rendererGuards = {
  onRendererLost: () => {
    privacy.hide()
    refreshTray()
  },
}

/** 注册隐私屏全局快捷键；被其他程序占用时延后重试，最多 5 次。 */
function registerPrivacyShortcut(accelerator: string): void {
  let attempts = 0
  const tryRegister = (): void => {
    attempts += 1
    if (globalShortcut.isRegistered(accelerator) || globalShortcut.register(accelerator, () => privacy.toggle())) return
    if (attempts < 5) setTimeout(tryRegister, 2_000)
  }
  tryRegister()
}

/** 唤起主窗口：已最小化时先恢复，再显示并聚焦。 */
function showWindow(): void {
  const window = getMainWindow() ?? createMainWindow()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

// 单实例锁：重复双击桌面图标/快捷方式时唤起已运行的实例，
// 不再启动第二个进程（否则任务栏与托盘会出现多个相同程序，且互相争抢全局快捷键）。
// 锁与 userData 目录绑定：GUI 联调脚本以隔离 --user-data-dir 启动多实例，互不影响。
const gotMainInstanceLock = app.requestSingleInstanceLock()
if (!gotMainInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // 以 --background 再次启动（开机自启动撞上已运行实例）：保持后台驻留，不打扰前台窗口。
    if (argv.includes('--background')) return
    showWindow()
  })
}

/** 托盘常驻：关闭窗口后程序继续在后台运行，随时可恢复或被信任设备连接。 */
function createTray(): void {
  if (tray) return
  const icon = nativeImage.createFromPath(
    fileURLToPath(new URL('../../assets/icon-32.png', import.meta.url)),
  )
  tray = new Tray(icon)
  refreshTray()
  tray.on('double-click', showWindow)
}

/** 按当前语言重建托盘 tooltip 与菜单；语言切换时由 onLocaleChanged 再次调用。 */
function refreshTray(): void {
  if (!tray) return
  tray.setToolTip('Orange Desk')
  const updateItems: MenuItemConstructorOptions[] = updater.getState().enabled
    ? updater.getState().phase === 'downloaded'
      ? [{ label: msg('tray.installUpdate'), click: () => updater.install() }]
      : [{ label: msg('tray.checkUpdate'), click: () => void updater.check() }]
    : []
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: msg('tray.open'), click: showWindow },
      {
        label: msg('tray.privacy'),
        type: 'checkbox',
        checked: privacy.isVisible,
        click: () => privacy.toggle(),
      },
      {
        label: msg('tray.autoLaunch'),
        type: 'checkbox',
        checked: autoLaunch.isEnabled(),
        click: (item) => autoLaunch.setEnabled(item.checked),
      },
      { type: 'separator' },
      ...updateItems,
      { label: msg('tray.quit'), click: () => app.quit() },
    ]),
  )
}

if (gotMainInstanceLock) {
  app.whenReady().then(async () => {
    await access.load()
    await trusted.load()
    await injector.initialize()
    // 内嵌信令：无需单独部署信令服务，局域网内实例自动选举主机供其他设备连接。
    const localDevice = await identity.getLocalDevice()
    const embeddedWebDir = resolveEmbeddedWebDir(app.getAppPath())
    writeSignalingDiag('embedded', `webDir=${embeddedWebDir ?? '-'} appPath=${app.getAppPath()} resourcesPath=${process.resourcesPath ?? '-'}`)
    embedded = new EmbeddedSignaling({
      deviceId: localDevice.id,
      webDir: embeddedWebDir,
      onStatusChanged: (status) => {
        writeSignalingDiag('embedded', `role=${status.role} url=${status.url ?? '-'} host=${status.hostDeviceId ?? '-'} peers=${status.peers}${status.error ? ` error=${status.error}` : ''}`)
        const win = getMainWindow()
        if (win && !win.isDestroyed()) win.webContents.send(IpcChannel.SignalingAutoUrl, status)
      },
    })
    registerIpcHandlers({ identity, injector, access, trusted, autoLaunch, privacy, updater, appVersion: app.getVersion(), audit, service, remoteFs, embedded, tunnel })
    createTray()
    // 先让内嵌信令就绪再开窗，避免渲染层首连抢在服务监听之前（表现为连接后反复重连）。
    try {
      await embedded.start()
    } catch (error: unknown) {
      console.error('[orangedesk] 内嵌信令启动失败', error)
      writeSignalingDiag('embedded', `start failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // 更新状态变化（发现新版/下载完成）时刷新托盘里的更新入口。
    void tunnel.autoStartIfNeeded()
    updater.onStateChanged(() => refreshTray())
    // 语言切换：按新语言重建托盘菜单与正在显示的隐私屏遮挡页。
    onLocaleChanged(() => {
      refreshTray()
      privacy.refresh()
    })
    createMainWindow(rendererGuards)
    // 全局快捷键：任意界面下 Ctrl+Alt+P 切换隐私屏。
    // 注册可能被其他程序占用而失败——失败时重试若干次，保证被控端始终有手动退出口。
    registerPrivacyShortcut('CommandOrControl+Alt+P')
    // 开机自启动时静默驻留后台，用户从托盘唤起。
    if (process.argv.includes('--background')) getMainWindow()?.hide()

    app.on('activate', showWindow)
  })

  // 后台常驻：关窗不退出，托盘菜单提供显式退出入口。
  app.on('window-all-closed', () => {
    // 渲染进程与网络信令保持运行，已记住设备可随时连接。
  })

  app.on('before-quit', () => {
    markAppQuitting()
    void embedded?.dispose()
    injector.dispose()
    globalShortcut.unregisterAll()
    privacy.hide()
    tray?.destroy()
    tray = null
  })
}
