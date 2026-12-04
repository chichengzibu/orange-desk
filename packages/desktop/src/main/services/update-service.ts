import { BrowserWindow, app } from 'electron'
import { autoUpdater } from 'electron-updater'
import { IpcChannel, type UpdateState } from '@orange-desk/shared'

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
  }
  private bound = false
  private listeners: Array<(state: UpdateState) => void> = []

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
