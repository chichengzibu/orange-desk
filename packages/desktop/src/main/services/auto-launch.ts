import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'

/** 开机自启动：Windows/macOS 用登录项，Linux 用 XDG autostart。 */
export class AutoLaunchService {
  private readonly desktopFile: string

  constructor() {
    const configHome = process.env.XDG_CONFIG_HOME || join(app.getPath('home'), '.config')
    this.desktopFile = join(configHome, 'autostart', 'orangedesk.desktop')
  }

  isEnabled(): boolean {
    if (process.platform === 'linux') return existsSync(this.desktopFile)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      return app.getLoginItemSettings().openAtLogin
    }
    return false
  }

  /** 返回是否成功应用；不受支持的平台返回 false。 */
  setEnabled(enabled: boolean): boolean {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: enabled ? ['--background'] : [],
      })
      return true
    }
    if (process.platform === 'linux') {
      if (enabled) {
        mkdirSync(dirname(this.desktopFile), { recursive: true })
        const args = process.argv.slice(1).filter((arg) => arg !== '--background')
        writeFileSync(
          this.desktopFile,
          [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Orange Desk',
            `Exec=${[process.execPath, ...args, '--background'].join(' ')}`,
            'Hidden=false',
            'NoDisplay=false',
            'X-GNOME-Autostart-enabled=true',
            '',
          ].join('\n'),
          'utf-8',
        )
      } else if (existsSync(this.desktopFile)) {
        unlinkSync(this.desktopFile)
      }
      return true
    }
    return false
  }
}
