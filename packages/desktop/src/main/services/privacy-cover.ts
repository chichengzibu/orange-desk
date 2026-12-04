import { spawnSync } from 'node:child_process'
import { BrowserWindow, screen } from 'electron'
import { msg } from '../locale.js'

export interface PrivacyShowOptions {
  statusText?: string
  /** 正在被共享的显示器 id（display_id 文本）；非 Windows 平台该屏不加遮挡，避免远端看到遮挡窗。 */
  capturedDisplayId?: string
}

/**
 * 被控端隐私屏：会话期间在不共享给远端的显示器上盖一层不透明置顶窗口，
 * 阻止旁人窥屏；退出会话即全部关闭。
 * - Windows 10 19041+：全部显示器都遮挡，并通过 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
 *   让遮挡窗对本机屏幕捕获不可见——旁人看到遮挡页，远端仍看到真实桌面。
 * - 其他平台：只遮挡未共享的显示器（共享屏遮挡会同时挡住远端画面）。
 * 快捷键 Ctrl+Alt+P 可随时手动开/关；窗口用 data URL 加载内置页面，不依赖外部资源。
 */
interface CoverWindow {
  window: BrowserWindow
  displayId: string
}

export class PrivacyCoverService {
  private windows: CoverWindow[] = []
  private statusText = ''
  private capturedDisplayId = ''

  /** 打开遮挡窗（重复调用会先清掉旧窗口再按最新参数重建）。 */
  show(options: PrivacyShowOptions = {}): void {
    this.hide()
    this.statusText = options.statusText ?? this.statusText
    const captured = options.capturedDisplayId ?? this.capturedDisplayId
    this.capturedDisplayId = captured
    for (const display of screen.getAllDisplays()) {
      const displayId = String(display.id)
      // 非 Windows 无法让遮挡窗对捕获不可见，共享屏直接不遮挡，避免挡住远端画面。
      if (process.platform !== 'win32' && captured && displayId === captured) continue
      this.windows.push({ window: this.createCover(display.bounds, display.scaleFactor), displayId })
    }
    if (process.platform === 'win32' && this.windows.length && !this.excludeFromCapture(this.windows)) {
      // 捕获排除失败（PowerShell 不可用 / 旧系统）时，共享屏上的遮挡会直接进入远端画面，
      // 退化为只遮挡未共享的显示器，保证远端会话仍然可用。
      if (captured) {
        for (const cover of this.windows.filter((item) => item.displayId === captured)) {
          if (!cover.window.isDestroyed()) cover.window.close()
        }
        this.windows = this.windows.filter((item) => item.displayId !== captured)
      }
    }
  }

  /** 关闭全部遮挡窗。 */
  hide(): void {
    for (const cover of this.windows) {
      if (!cover.window.isDestroyed()) cover.window.close()
    }
    this.windows = []
  }

  toggle(options: PrivacyShowOptions = {}): boolean {
    if (this.isVisible) this.hide()
    else this.show(options)
    return this.isVisible
  }

  /** 语言切换后按当前选项重建正在显示的遮挡页（无遮挡窗时空操作）。 */
  refresh(): void {
    if (!this.isVisible) return
    this.show({ capturedDisplayId: this.capturedDisplayId })
  }

  get isVisible(): boolean {
    return this.windows.some((cover) => !cover.window.isDestroyed())
  }

  /**
   * 让遮挡窗对屏幕捕获不可见（Windows 10 2004+ 的 WDA_EXCLUDEFROMCAPTURE）。
   * 与输入桥接同样的 PowerShell P/Invoke 路线。同步等待结果：成功返回 true；
   * PowerShell 不可用或调用失败返回 false，由调用方决定降级策略。
   */
  private excludeFromCapture(covers: CoverWindow[]): boolean {
    const handles = covers.map(({ window }) => {
      const handle = window.getNativeWindowHandle()
      return handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))
    })
    const script = [
      'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class WDA{[DllImport("user32.dll")]public static extern bool SetWindowDisplayAffinity(IntPtr h,int a);}\'',
      '$aff = if ([Environment]::OSVersion.Version.Build -ge 19041) { 17 } else { 16 }',
      '$ok = $true',
      'foreach ($h in $args) { if (-not [WDA]::SetWindowDisplayAffinity([IntPtr][int64]$h, $aff)) { $ok = $false } }',
      'if (-not $ok) { exit 2 }',
    ].join('\n')
    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script, ...handles.map(String)],
        { windowsHide: true, stdio: 'ignore', timeout: 5_000 },
      )
      return !result.error && result.status === 0
    } catch {
      return false
    }
  }

  private createCover(bounds: Electron.Rectangle, scaleFactor: number): BrowserWindow {
    const window = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      fullscreenable: false,
      backgroundColor: '#141019',
      alwaysOnTop: true,
    })
    window.setAlwaysOnTop(true, 'screen-saver')
    // 点击穿透：遮挡页只防“看”不防“操作”，否则隐私屏开启后远端注入的鼠标事件会被挡住
    window.setIgnoreMouseEvents(true)
    window.setBounds(bounds)
    window.setMenuBarVisibility(false)
    window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(this.pageHtml(scaleFactor))}`)
    return window
  }

  private pageHtml(scaleFactor: number): string {
    const size = Math.max(16, Math.round(20 * scaleFactor))
    // 状态文本由主进程注入并转义，渲染层无法借此注入 HTML
    const safe = this.statusText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #141019; }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    font-family: "Microsoft YaHei", "PingFang SC", sans-serif; color: #f5f0e8;
    user-select: none; cursor: default;
  }
  .orange { font-size: ${size * 3}px; line-height: 1; }
  .title { font-size: ${size * 1.4}px; font-weight: 600; margin-top: ${size}px; }
  .status { font-size: ${size}px; opacity: .7; margin-top: ${size / 2}px; }
  .hint { font-size: ${size * 0.8}px; opacity: .45; margin-top: ${size}px; }
</style>
</head>
<body>
  <div class="orange">🍊</div>
  <div class="title">${msg('privacy.title')}</div>
  <div class="status">${safe || msg('privacy.status')}</div>
  <div class="hint">${msg('privacy.hint')}</div>
</body>
</html>`
  }
}
