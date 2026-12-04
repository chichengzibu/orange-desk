import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import {
  generateId,
  generatePairingCode,
  isDeviceName,
  type DeviceInfo,
  type LocalDevice,
  type Platform,
} from '@orange-desk/shared'
import { msg } from '../locale.js'

interface IdentityFile {
  id: string
  name: string
  pairingCode: string
}

export interface IdentityEnvironment {
  userDataPath: string
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  /** 无人值守访问是否已启用，用于向其他设备上报能力位。 */
  isUnattendedEnabled?: () => boolean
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

  private async persist(): Promise<void> {
    if (!this.data) return
    await fs.mkdir(this.env.userDataPath, { recursive: true })
    await fs.writeFile(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8')
  }

  async getLocalDevice(): Promise<LocalDevice> {
    const identity = await this.load()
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
      },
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
