import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import {
  generateId,
  generatePairingCode,
  isDeviceName,
  isValidMac,
  type DeviceInfo,
  type LocalDevice,
  type Platform,
} from '@orange-desk/shared'
import { msg } from '../locale.js'
import { collectWakeMac } from './wol-sender.js'
import { deriveSessionCapabilities, type ConsoleSessionService } from './console-session.js'

interface IdentityFile {
  id: string
  name: string
  pairingCode: string
  /** 上次启动时采集的有线网卡 MAC，供离线设备远程开机（WOL）。 */
  wolMac?: string
}

export interface IdentityEnvironment {
  userDataPath: string
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  /** 无人值守访问是否已启用，用于向其他设备上报能力位。 */
  isUnattendedEnabled?: () => boolean
  /**
   * 控制台会话实测（仅 Windows 注入）：用于上报 service / secureDesktop 能力位。
   * 不提供时这两个能力位不出现在设备信息里（老行为）。
   */
  consoleSession?: ConsoleSessionService
  /**
   * 系统服务是否在线（服务化第一阶段）：true 时 service 能力位上报 true，
   * 表示本机装了常驻服务、登录后代理会被自动拉起并保活；
   * 返回 null（未安装/不可达/平台不支持）按保守值 false 上报。
   */
  serviceOnline?: () => Promise<boolean | null>
}

function toPlatform(value: string): Platform {
  switch (value) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'macos'
    case 'linux':
      return 'linux'
    case 'openharmony':
    case 'ohos':
      return 'harmonyos'
    default:
      return 'unknown'
  }
}

/** 管理本机设备身份与配对码，身份持久保存在用户数据目录。 */
export class DeviceIdentity {
  private data: IdentityFile | null = null

  constructor(private readonly env: IdentityEnvironment) {}

  private get filePath(): string {
    return join(this.env.userDataPath, 'identity.json')
  }

  private async load(): Promise<IdentityFile> {
    if (this.data) return this.data

    try {
      const raw = await fs.readFile(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<IdentityFile>
      if (
        typeof parsed.id === 'string' &&
        isDeviceName(parsed.name) &&
        /^\d{6}$/.test(parsed.pairingCode ?? '')
      ) {
        this.data = {
          id: parsed.id,
          name: parsed.name.trim(),
          pairingCode: parsed.pairingCode as string,
          ...(typeof parsed.wolMac === 'string' && isValidMac(parsed.wolMac)
            ? { wolMac: parsed.wolMac }
            : {}),
        }
        return this.data
      }
    } catch {
      // 文件不存在或损坏时重新生成身份。
    }

    this.data = {
      id: generateId(),
      name: msg('device.defaultName'),
      pairingCode: generatePairingCode(),
    }
    await this.persist()
    return this.data
  }

  /** 每次进程启动刷新一次唤醒 MAC；换网卡或换网口后自动更新。 */
  private async refreshWakeMac(): Promise<void> {
    const identity = await this.load()
    const collected = collectWakeMac()
    if (!collected || collected === identity.wolMac) return
    identity.wolMac = collected
    await this.persist()
  }

  private async persist(): Promise<void> {
    if (!this.data) return
    await fs.mkdir(this.env.userDataPath, { recursive: true })
    await fs.writeFile(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8')
  }

  async getLocalDevice(): Promise<LocalDevice> {
    await this.refreshWakeMac()
    const identity = await this.load()
    // 能力位按实测上报：控制台会话探测失败时取保守值，不影响其余字段。
    let serviceOnline: boolean | null = null
    if (this.env.serviceOnline) {
      try {
        serviceOnline = await this.env.serviceOnline()
      } catch {
        serviceOnline = null
      }
    }
    const sessionCapabilities =
      this.env.consoleSession || serviceOnline !== null
        ? deriveSessionCapabilities(
            this.env.consoleSession ? await this.env.consoleSession.probe() : null,
            serviceOnline,
          )
        : null
    const device: DeviceInfo = {
      id: identity.id,
      name: identity.name,
      platform: toPlatform(this.env.platform),
      arch: this.env.arch,
      appVersion: this.env.appVersion,
      status: 'online',
      lastSeenAt: Date.now(),
      capabilities: {
        remoteControl: true,
        fileTransfer: true,
        clipboard: true,
        unattended: this.env.isUnattendedEnabled?.() ?? false,
        ...(sessionCapabilities ?? {}),
      },
      ...(identity.wolMac ? { wolMac: identity.wolMac } : {}),
    }
    return { ...device, pairingCode: identity.pairingCode }
  }

  async rename(name: string): Promise<LocalDevice> {
    if (!isDeviceName(name)) throw new Error(msg('device.nameLength'))
    const identity = await this.load()
    identity.name = name.trim()
    await this.persist()
    return this.getLocalDevice()
  }

  async regeneratePairingCode(): Promise<LocalDevice> {
    const identity = await this.load()
    identity.pairingCode = generatePairingCode()
    await this.persist()
    return this.getLocalDevice()
  }
}
