import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow } from 'electron'

let mainWindow: BrowserWindow | null = null
let downloadHandlerAttached = false
let appQuitting = false
// 模块级恢复计数：跨窗口重建仍有效，防止崩溃-重建的无限循环。
let recoverAttempts = 0

/** 应用即将退出时置位：此时渲染进程消亡属正常流程，不触发恢复。 */
export function markAppQuitting(): void {
  appQuitting = true
}

export interface RendererGuardOptions {
  /**
   * 渲染进程崩溃或长时间无响应时的主进程兜底动作（解除隐私屏遮挡等）。
   * 隐私屏遮挡窗常置顶盖住整个桌面：若渲染层死了而遮挡仍在，用户既看不到界面
   * 也退不出会话——必须先解除遮挡再恢复界面，本机桌面绝不被遮挡锁死。
   */
  onRendererLost?: () => void
}

/** 创建应用主窗口。 */
export function createMainWindow(guards: RendererGuardOptions = {}): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow

  const window = new BrowserWindow({
    width: 1220,
    height: 800,
    minWidth: 940,
    minHeight: 620,
    title: 'Orange Desk',
    icon: fileURLToPath(new URL('../../assets/icon.png', import.meta.url)),
    backgroundColor: '#f6f7f9',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('../preload/index.mjs', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 隐私屏会完全遮挡主窗口：关闭后台节流，中继帧采集（renderer setInterval）与
      // 会话逻辑在遮挡期间照常运行，否则被控端遮挡后远端画面停滞。
      backgroundThrottling: false,
    },
  })

  if (!downloadHandlerAttached) {
    downloadHandlerAttached = true
    window.webContents.session.on('will-download', (_event, item) => {
      const safeName = basename(item.getFilename() || 'download').replace(/[\\/:*?"<>|]/g, '_')
      const downloads = app.getPath('downloads')
      let target = join(downloads, safeName)
      if (existsSync(target)) target = join(downloads, `${Date.now()}-${safeName}`)
      item.setSavePath(target)
    })
  }

  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  if (rendererUrl) {
    void window.loadURL(rendererUrl)
  } else {
    void window.loadFile(join(fileURLToPath(new URL('../renderer', import.meta.url)), 'index.html'))
  }

  // 渲染进程兜底：崩溃或无响应时先解除隐私屏等常驻遮挡，再恢复界面。
  // 主窗口 frame:false、遮挡窗常置顶，若渲染层死亡又无任何复位途径，
  // 用户将被“虚拟屏”锁死在桌面上无法操作——这里给出确定的逃生通道。
  let reloadScheduled = false
  const recoverRenderer = (reason: string): void => {
    // 连续恢复超过 3 次仍未成功（如渲染资源本身损坏）则停止重试，避免无限重载；
    // 任一次成功加载即清零（见 did-finish-load）。
    if (recoverAttempts >= 3) return
    recoverAttempts += 1
    console.error(`[orangedesk] 渲染进程异常（${reason}），先解除遮挡再恢复界面`)
    guards.onRendererLost?.()
    const current = mainWindow
    if (!current || current.isDestroyed() || reloadScheduled) return
    reloadScheduled = true
    const loadPage = (): void => {
      const url = process.env.ELECTRON_RENDERER_URL
      if (url) void current.loadURL(url)
      else void current.loadFile(join(fileURLToPath(new URL('../renderer', import.meta.url)), 'index.html'))
    }
    current.webContents.once('did-fail-load', () => {
      reloadScheduled = false
      const rebuilt = getMainWindow()
      if (rebuilt && !rebuilt.isDestroyed()) {
        rebuilt.destroy()
        createMainWindow(guards)
      }
    })
    loadPage()
    current.show()
  }
  window.webContents.on('did-finish-load', () => {
    reloadScheduled = false
    recoverAttempts = 0
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    // 用户主动关闭/退出应用不属于异常，不恢复。
    if (details.reason === 'clean-exit' || appQuitting) return
    recoverRenderer(`render-process-gone:${details.reason}`)
  })
  // 无响应给 10 秒宽限期：会话中的重度编码可能造成瞬时卡顿，
  // 若期间恢复响应则不动作，避免误伤正在进行的远控会话。
  window.webContents.on('unresponsive', () => {
    if (appQuitting) return
    const timer = setTimeout(() => recoverRenderer('unresponsive'), 10_000)
    window.webContents.once('responsive', () => clearTimeout(timer))
  })

  // 点 × 视为「最小化到托盘」而非销毁窗口：信令连接与心跳都在渲染进程里，
  // 销毁窗口会让被控设备立刻掉线（要到托盘唤起重建窗口后才重新上线），
  // 与「关窗不退出、后台可被连接」的设计意图相悖。
  // 退出应用走托盘菜单「退出」：before-quit 先置位 appQuitting，放行真实关闭。
  window.on('close', (event) => {
    if (appQuitting) return
    event.preventDefault()
    window.hide()
  })

  window.on('closed', () => {
    mainWindow = null
  })

  mainWindow = window
  return window
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}
