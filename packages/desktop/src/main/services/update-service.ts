import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { BrowserWindow, app } from 'electron'
import { autoUpdater } from 'electron-updater'
import { IpcChannel, type UpdateState } from '@orange-desk/shared'

/** 更新源地址合法性：仅接受 http/https 目录（generic provider）。 */
function isValidFeedUrl(value: string): boolean {
  return /^https?:\/\/\S+$/.test(value)
}

/**
 * 自动更新（仅打包后的安装版生效）：
 * 发布物经 electron-builder publish 到 GitHub Releases，
 * electron-updater 读取 latest.yml 校验版本并下载 NSIS/DMG/AppImage 更新，
 * 下载完成后由用户选择「重启并安装」。开发模式直接报告不可用。
 */
export class UpdateService {
  private state: UpdateState = {
    phase: 'idle',
    currentVersion: app.getVersion(),
    enabled: app.isPackaged,
    feedUrl: '',
  }
  private bound = false
  private listeners: Array<(state: UpdateState) => void> = []
  /** 自定义更新源持久化文件（userData 下，与访问口令等本机配置同目录）。 */
  private readonly feedPath = join(app.getPath('userData'), 'update-feed.json')
  /** 内置默认更新源：electron-builder publish 配置的 GitHub Releases。 */
  private static readonly DEFAULT_FEED = { provider: 'github', owner: 'chichengzibu', repo: 'orange-desk' } as const

  constructor() {
    void this.loadFeed()
  }

  /** 启动时恢复自定义更新源；文件缺失或损坏时保持默认 GitHub 源。 */
  private async loadFeed(): Promise<void> {
    try {
      const raw = await fs.readFile(this.feedPath, 'utf-8')
      const parsed = JSON.parse(raw) as { url?: string }
      if (typeof parsed.url === 'string' && isValidFeedUrl(parsed.url)) {
        this.state = { ...this.state, feedUrl: parsed.url }
        autoUpdater.setFeedURL({ provider: 'generic', url: parsed.url })
      }
    } catch {
      // 未设置过更新源：使用打包进安装包的 GitHub 配置。
    }
  }

  /**
   * 设置自定义更新源（存放 latest.yml 与安装包的 http/https 目录，国内镜像或私有服务器）；
   * 传空串恢复默认 GitHub Releases。非法地址拒绝并返回当前生效值。
   */
  setFeedUrl(url: string): { ok: boolean; url: string } {
    const trimmed = url.trim()
    if (trimmed && !isValidFeedUrl(trimmed)) return { ok: false, url: this.state.feedUrl ?? '' }
    this.state = { ...this.state, feedUrl: trimmed }
    if (trimmed) autoUpdater.setFeedURL({ provider: 'generic', url: trimmed })
    else autoUpdater.setFeedURL(UpdateService.DEFAULT_FEED)
    void fs.writeFile(this.feedPath, JSON.stringify({ url: trimmed }, null, 2)).catch(() => undefined)
    return { ok: true, url: trimmed }
  }

  getState(): UpdateState {
    return this.state
  }

  /** 状态变化订阅（托盘菜单等原生 UI 用来刷新按钮文案）。 */
  onStateChanged(listener: (state: UpdateState) => void): void {
    this.listeners.push(listener)
  }

  /** 手动检查一次更新；发现新版本后自动下载，下载完成进入 downloaded 阶段。 */
  async check(): Promise<UpdateState> {
    if (!app.isPackaged) {
      this.patch({ enabled: false, phase: 'idle' })
      return this.state
    }
    this.bind()
    try {
      await autoUpdater.checkForUpdates()
    } catch (caught) {
      this.patch({ phase: 'error', error: caught instanceof Error ? caught.message : String(caught) })
    }
    return this.state
  }

  /** 安装已下载的更新并退出重启；尚未下载完成时忽略。 */
  install(): void {
    if (!app.isPackaged || this.state.phase !== 'downloaded') return
    autoUpdater.quitAndInstall()
  }

  private bind(): void {
    if (this.bound) return
    this.bound = true
    // 下载完成后不自动重启：被控端可能正在后台驻留，由用户或托盘选择安装时机。
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.patch({ phase: 'checking', error: undefined }))
    autoUpdater.on('update-available', (info) =>
      this.patch({ phase: 'available', availableVersion: info.version ?? this.state.availableVersion }),
    )
    autoUpdater.on('update-not-available', () => this.patch({ phase: 'notAvailable', availableVersion: undefined }))
    autoUpdater.on('download-progress', (progress) =>
      this.patch({ phase: 'downloading', progress: Math.min(1, Math.max(0, progress.percent / 100)) }),
    )
    autoUpdater.on('update-downloaded', (info) =>
      this.patch({ phase: 'downloaded', progress: 1, availableVersion: info.version ?? this.state.availableVersion }),
    )
    autoUpdater.on('error', (error) =>
      this.patch({ phase: 'error', error: error instanceof Error ? error.message : String(error) }),
    )
  }

  private patch(partial: Partial<UpdateState>): void {
    this.state = { ...this.state, ...partial, currentVersion: app.getVersion(), enabled: app.isPackaged }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IpcChannel.UpdateEvent, this.state)
    }
  }
}
