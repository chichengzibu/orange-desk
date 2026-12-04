import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import {
  AccessGuard,
  base64ToBytes,
  createTrustSecret,
  type AccessProofParts,
  type AccessVerdict,
  type TrustedDevice,
  type TrustedDeviceSummary,
} from '@orange-desk/shared'

interface PersistedStore {
  devices: TrustedDevice[]
}

/**
 * 已记住设备的本地存储与校验。
 *
 * 每台对端设备对应一个独立的 AccessGuard：天然具备会话绑定、重放拦截与
 * 连续失败锁定。密钥只保存在本机 userData，不进入信令服务或日志。
 */
export class TrustedDeviceStore {
  private devices: TrustedDevice[] = []
  private readonly guards = new Map<string, AccessGuard>()

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<PersistedStore>
      this.devices = Array.isArray(parsed.devices)
        ? parsed.devices.filter(
            (item): item is TrustedDevice =>
              Boolean(
                item &&
                  typeof item.id === 'string' &&
                  typeof item.secret === 'string' &&
                  item.secret.length > 0,
              ),
          )
        : []
    } catch {
      this.devices = []
    }
    this.guards.clear()
    for (const device of this.devices) {
      this.installGuard(device)
    }
  }

  /** 返回不含密钥的摘要列表，按最近连接时间倒序。 */
  list(): TrustedDeviceSummary[] {
    return this.devices
      .map(({ secret: _secret, ...summary }) => summary)
      .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
  }

  has(id: string): boolean {
    return this.devices.some((device) => device.id === id)
  }

  /** 取回与某台设备共享的密钥；仅渲染层发起 trusted 邀请时使用。 */
  getSecret(id: string): string | null {
    return this.devices.find((device) => device.id === id)?.secret ?? null
  }

  /**
   * 被控端授权控制端：生成随机密钥并记住对方。
   * 返回的密钥必须通过已加密的数据通道发送给对端。
   */
  grant(id: string, name: string, platform: string, wolMac?: string): string {
    const existing = this.devices.find((device) => device.id === id)
    if (existing) {
      existing.name = name
      existing.platform = platform
      if (wolMac) existing.wolMac = wolMac
      return existing.secret
    }
    const secret = createTrustSecret()
    const device: TrustedDevice = {
      id,
      name,
      platform,
      secret,
      pairedAt: Date.now(),
      lastConnectedAt: 0,
      ...(wolMac ? { wolMac } : {}),
    }
    this.devices.push(device)
    this.installGuard(device)
    void this.persist().catch(() => {})
    return secret
  }

  /** 控制端记住被控端：保存在加密会话内收到的共享密钥。 */
  learn(id: string, name: string, platform: string, secret: string, wolMac?: string): void {
    if (!secret || typeof secret !== 'string') return
    const existing = this.devices.find((device) => device.id === id)
    if (existing) {
      existing.secret = secret
      existing.name = name
      existing.platform = platform
      if (wolMac) existing.wolMac = wolMac
      this.installGuard(existing)
    } else {
      const device: TrustedDevice = {
        id,
        name,
        platform,
        secret,
        pairedAt: Date.now(),
        lastConnectedAt: 0,
        ...(wolMac ? { wolMac } : {}),
      }
      this.devices.push(device)
      this.installGuard(device)
    }
    void this.persist().catch(() => {})
  }

  /** 对端上线上报新的唤醒 MAC 时刷新记录，不触碰其他字段。 */
  setWakeMac(id: string, wolMac: string): void {
    const device = this.devices.find((item) => item.id === id)
    if (!device || !wolMac || device.wolMac === wolMac) return
    device.wolMac = wolMac
    void this.persist().catch(() => {})
  }

  remove(id: string): void {
    this.devices = this.devices.filter((device) => device.id !== id)
    this.guards.delete(id)
    void this.persist().catch(() => {})
  }

  touch(id: string): void {
    const device = this.devices.find((item) => item.id === id)
    if (!device) return
    device.lastConnectedAt = Date.now()
    void this.persist().catch(() => {})
  }

  async verify(id: string, parts: AccessProofParts, proof: string): Promise<AccessVerdict> {
    const guard = this.guards.get(id)
    if (!guard) return 'disabled'
    return guard.verify(parts, proof)
  }

  private installGuard(device: TrustedDevice): void {
    const guard = new AccessGuard()
    try {
      guard.setKey(base64ToBytes(device.secret))
    } catch {
      guard.setKey(null)
    }
    this.guards.set(device.id, guard)
  }

  private async persist(): Promise<void> {
    await fs.mkdir(dirname(this.filePath), { recursive: true })
    await fs.writeFile(
      this.filePath,
      JSON.stringify({ devices: this.devices }, null, 2),
      'utf-8',
    )
  }
}
