import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow } from 'electron'

let mainWindow: BrowserWindow | null = null
let downloadHandlerAttached = false

/** 创建应用主窗口。 */
export function createMainWindow(): BrowserWindow {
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

  window.on('closed', () => {
    mainWindow = null
  })

  mainWindow = window
  return window
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}
