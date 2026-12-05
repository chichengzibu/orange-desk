import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import { msg } from '../locale.js'

export type PrivacyMode = 'screensaver' | 'screenoff'

export interface PrivacyShowOptions {
  statusText?: string
  /** 正在被共享的显示器 id（display_id 文本）；捕获排除失败时该屏不加遮挡，避免远端看到遮挡窗。 */
  capturedDisplayId?: string
  /** screensaver=屏保式遮挡（对标 UU 隐私屏保）；screenoff=关闭物理显示屏（对标 UU 关闭显示屏）。 */
  mode?: PrivacyMode
  /** 自定义屏保图片（jpg/png，≤5 MB）；读不到或非法时回退内置屏保页。 */
  imagePath?: string
}

/**
 * 被控端隐私屏（对标 UU 远程防窥模式）：
 * - screensaver 隐私屏保：物理屏盖一层屏保风格的遮挡页（可用自定义图片），
 *   Windows 10 2004+ 通过 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) 让遮挡页
 *   对屏幕捕获不可见——旁人看到屏保，远端仍看到真实桌面。
 *   关键修复：遮挡窗先隐藏创建 → 设置 WDA → 用 GetWindowDisplayAffinity 回读校验
 *   （部分 Win11 机器 / 虚拟机 / RDP 会话会静默忽略 WDA），校验失败时共享屏不加遮挡，
 *   保证控制端永远不会看到遮挡页；其余显示器照常遮挡。
 * - screenoff 关闭显示屏：向所有显示器发送 SC_MONITORPOWER 熄屏；
 *   远端注入的输入会唤醒屏幕，因此适合无输入的观看场景，与屏保模式互补。
 * 快捷键 Ctrl+Alt+P 切换屏保；退出会话自动恢复（屏保关闭 + 点亮屏幕）。
 */
interface CoverWindow {
  window: BrowserWindow
  displayId: string
}

export class PrivacyCoverService {
  private windows: CoverWindow[] = []
  private statusText = ''
  private capturedDisplayId = ''
  private mode: PrivacyMode = 'screensaver'
  private monitorOff = false

  /** 打开遮挡（重复调用会先清掉旧状态再按最新参数重建）。 */
  show(options: PrivacyShowOptions = {}): void {
    this.hide()
    this.statusText = options.statusText ?? this.statusText
    const captured = options.capturedDisplayId ?? this.capturedDisplayId
    this.capturedDisplayId = captured
    this.mode = options.mode ?? 'screensaver'
    if (this.mode === 'screenoff') {
      this.setMonitors(2)
      return
    }
    const image = this.readImage(options.imagePath)
    // 先全部隐藏创建（HWND 已存在），Windows 上统一设置并回读校验捕获排除，
    // 校验通过后才显示——避免 WDA 被静默忽略的机器上遮挡页直接进入远端画面。
    const covers: CoverWindow[] = []
    for (const display of screen.getAllDisplays()) {
      const displayId = String(display.id)
      // 非 Windows 无法让遮挡窗对捕获不可见，共享屏直接不遮挡，避免挡住远端画面。
      if (process.platform !== 'win32' && captured && displayId === captured) continue
      covers.push({ window: this.createCover(display.bounds, display.scaleFactor, image), displayId })
    }
    const wdaOk = process.platform === 'win32' ? this.excludeFromCapture(covers) : false
    if (process.platform === 'win32' && !wdaOk) {
      // 回读校验失败：共享屏上的遮挡会直接进入远端画面，只遮其余显示器。
      // captured 缺省时按主显示器兜底——宁可本机少遮一块屏，也绝不让遮挡页进入远端画面。
      const protectedId = captured || String(screen.getPrimaryDisplay().id)
      for (const cover of covers.filter((item) => item.displayId === protectedId)) {
        if (!cover.window.isDestroyed()) cover.window.close()
      }
      console.warn('[orangedesk] 隐私屏捕获排除校验失败，已跳过共享屏遮挡以避免遮挡页进入远端画面')
    }
    this.windows = covers.filter((cover) => !cover.window.isDestroyed())
    for (const cover of this.windows) cover.window.showInactive()
  }

  /** 关闭全部遮挡（含点亮屏幕）。 */
  hide(): void {
    for (const cover of this.windows) {
      if (!cover.window.isDestroyed()) cover.window.close()
    }
    this.windows = []
    if (this.monitorOff) this.setMonitors(1)
  }

  /** 一键熄屏（会话中随时可用；任何输入都会唤醒）。 */
  screenOff(): boolean {
    return process.platform === 'win32' && this.setMonitors(2)
  }

  toggle(options: PrivacyShowOptions = {}): boolean {
    if (this.isVisible) this.hide()
    else this.show(options)
    return this.isVisible
  }

  /** 语言切换后按当前选项重建正在显示的遮挡页（无遮挡窗时空操作）。 */
  refresh(): void {
    if (!this.isVisible) return
    this.show({ capturedDisplayId: this.capturedDisplayId, mode: this.mode })
  }

  get isVisible(): boolean {
    return this.windows.some((cover) => !cover.window.isDestroyed())
  }

  /**
   * 设置捕获排除并用 GetWindowDisplayAffinity 回读校验。
   * 返回 true 仅当每个窗口都设置成功且回读到 WDA_EXCLUDEFROMCAPTURE(0x11)；
   * PowerShell 不可用、旧系统或驱动静默忽略时返回 false，由调用方降级。
   */
  private excludeFromCapture(covers: CoverWindow[]): boolean {
    const handles = covers.map(({ window }) => {
      const handle = window.getNativeWindowHandle()
      return handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))
    })
    const script = [
      'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class WDA{[DllImport("user32.dll")]public static extern bool SetWindowDisplayAffinity(IntPtr h,int a);[DllImport("user32.dll")]public static extern bool GetWindowDisplayAffinity(IntPtr h,out int a);}\'',
      '$aff = if ([Environment]::OSVersion.Version.Build -ge 19041) { 17 } else { 16 }',
      '$ok = $true',
      'foreach ($h in $args) {',
      '  $hwnd = [IntPtr][int64]$h',
      '  if (-not [WDA]::SetWindowDisplayAffinity($hwnd, $aff)) { $ok = $false; continue }',
      '  $cur = 0',
      '  if (-not [WDA]::GetWindowDisplayAffinity($hwnd, [ref]$cur) -or $cur -ne $aff) { $ok = $false }',
      '}',
      'if ($ok) { Write-Output "WDA-OK" } else { exit 2 }',
    ].join('\n')
    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script, ...handles.map(String)],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, encoding: 'utf8' },
      )
      return !result.error && result.status === 0 && String(result.stdout).includes('WDA-OK')
    } catch {
      return false
    }
  }

  /** 广播显示器电源命令：2=关闭，1=开启（HWND_BROADCAST + SC_MONITORPOWER）。 */
  private setMonitors(power: 1 | 2): boolean {
    if (process.platform !== 'win32') return false
    const script = [
      'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class MonitorPwr{[DllImport("user32.dll")]public static extern IntPtr SendMessageW(IntPtr h,uint m,IntPtr w,IntPtr l);}\'',
      `$p = [IntPtr]${power}`,
      '$r = [MonitorPwr]::SendMessageW([IntPtr]0xffff, 0x0112, [IntPtr]0xF170, $p)',
      'Write-Output "PWR-DONE"',
    ].join('\n')
    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, encoding: 'utf8' },
      )
      const ok = !result.error && result.status === 0 && String(result.stdout).includes('PWR-DONE')
      if (ok) this.monitorOff = power === 2
      return ok
    } catch {
      return false
    }
  }

  /** 读取自定义屏保图片（jpg/png ≤5 MB）为 data URL；失败返回空串用内置屏保页。 */
  private readImage(imagePath?: string): string {
    if (!imagePath) return ''
    try {
      const ext = extname(imagePath).toLowerCase()
      if (ext !== '.jpg' && ext !== '.jpeg' && ext !== '.png') return ''
      const stat = statSync(imagePath)
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return ''
      const mime = ext === '.png' ? 'image/png' : 'image/jpeg'
      return `data:${mime};base64,${readFileSync(imagePath).toString('base64')}`
    } catch {
      return ''
    }
  }

  private createCover(bounds: Electron.Rectangle, scaleFactor: number, image: string): BrowserWindow {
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
      show: false,
      backgroundColor: '#101418',
      alwaysOnTop: true,
    })
    window.setAlwaysOnTop(true, 'screen-saver')
    // 点击穿透：遮挡页只防“看”不防“操作”，否则隐私屏开启后远端注入的鼠标事件会被挡住
    window.setIgnoreMouseEvents(true)
    window.setBounds(bounds)
    window.setMenuBarVisibility(false)
    window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(this.pageHtml(scaleFactor, image))}`)
    return window
  }

  private pageHtml(scaleFactor: number, image: string): string {
    const size = Math.max(16, Math.round(20 * scaleFactor))
    // 状态文本由主进程注入并转义，渲染层无法借此注入 HTML；
    // 托盘/快捷键直接开启时没有会话上下文，回退主进程默认状态文案。
    const safe = (this.statusText || msg('privacy.status'))
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    // 遮挡页明确提示快捷键：即便其余界面不可见，用户在本机始终知道如何退出遮挡
    const hint = msg('privacy.hint')
    const background = image
      ? `background-image: url(${image}); background-size: cover; background-position: center;`
      : 'background: radial-gradient(1200px 800px at 20% 10%, #1c2733 0%, #101418 55%, #0b0e12 100%);'
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; ${background} }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    font-family: "Microsoft YaHei", "PingFang SC", sans-serif; color: #e8edf2;
    user-select: none; cursor: default;
  }
  .clock { font-size: ${size * 5}px; font-weight: 200; letter-spacing: 0.08em;
    font-variant-numeric: tabular-nums; text-shadow: 0 2px 12px rgba(0,0,0,.4); }
  .date { font-size: ${size * 1.2}px; opacity: .75; margin-top: ${size / 2}px; letter-spacing: .15em; }
  .status { font-size: ${size * 0.9}px; opacity: .55; margin-top: ${size * 1.5}px; }
  .hint { font-size: ${size * 0.8}px; opacity: .45; margin-top: ${size * 0.8}px; }
  .mark { position: fixed; left: 24px; bottom: 18px; font-size: ${size * 0.7}px; opacity: .35; }
</style>
</head>
<body>
  <div class="clock" id="c">--:--</div>
  <div class="date" id="d"></div>
  <div class="status">${safe}</div>
  <div class="hint">${hint}</div>
  <div class="mark">🍊 Orange Desk</div>
<script>
(function tick() {
  var n = new Date();
  var p = function (v) { return (v < 10 ? '0' : '') + v; };
  document.getElementById('c').textContent = p(n.getHours()) + ':' + p(n.getMinutes());
  document.getElementById('d').textContent =
    n.getFullYear() + '-' + p(n.getMonth() + 1) + '-' + p(n.getDate());
  setTimeout(tick, 15000);
})();
</script>
</body>
</html>`
  }
}
