import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import {
  AccessGuard,
  ACCESS_MIN_SECRET_LENGTH,
  base64ToBytes,
  bytesToBase64,
  deriveAccessKey,
  isAccessSecret,
  type AccessProofParts,
  type AccessStatus,
  type AccessVerdict,
} from '@orange-desk/shared'

interface AccessFile {
  enabled: boolean
  /** 由用户口令派生的 32 字节密钥（base64），明文口令不落盘。 */
  key: string
}

/**
 * 被控端的无人值守访问凭据存储与校验。
 * 密钥只存在于主进程内存中并持久化到 userData，不会暴露给渲染进程或信令服务。
 */
export class AccessStore {
  private readonly guard = new AccessGuard()
  private data: AccessFile = { enabled: false, key: '' }

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as Partial<AccessFile>
      if (typeof parsed.key === 'string' && parsed.key.length > 0) {
        this.data = { enabled: parsed.enabled === true, key: parsed.key }
      }
    } catch {
      // 文件不存在或内容损坏时按未启用处理。
      this.data = { enabled: false, key: '' }
    }
    this.applyKey()
  }

  get isEnabled(): boolean {
    return this.guard.enabled
  }

  getStatus(): AccessStatus {
    return {
      enabled: this.guard.enabled,
      configured: this.data.key.length > 0,
      remainingLockMs: this.guard.remainingLockMs,
    }
  }

  /** 设置无人值守口令：派生密钥后落盘，并立即装载校验闸门。 */
  async configure(secret: string): Promise<AccessStatus> {
    if (!isAccessSecret(secret)) {
      throw new Error(`无人值守口令长度需在 ${ACCESS_MIN_SECRET_LENGTH} 到 128 个字符之间`)
    }
    const key = await deriveAccessKey(secret)
    this.data = { enabled: true, key: bytesToBase64(key) }
    await this.persist()
    this.applyKey()
    return this.getStatus()
  }

  async disable(): Promise<AccessStatus> {
    this.data = { enabled: false, key: '' }
    await this.persist()
    this.guard.setKey(null)
    return this.getStatus()
  }

  /** 校验控制端提交的会话绑定证明，内部含失败锁定与重放拦截。 */
  async verify(parts: AccessProofParts, proof: string): Promise<AccessVerdict> {
    return this.guard.verify(parts, proof)
  }

  private applyKey(): void {
    if (!this.data.enabled || !this.data.key) {
      this.guard.setKey(null)
      return
    }
    try {
      this.guard.setKey(base64ToBytes(this.data.key))
    } catch {
      this.guard.setKey(null)
    }
  }

  private async persist(): Promise<void> {
    await fs.mkdir(dirname(this.filePath), { recursive: true })
    await fs.writeFile(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8')
  }
}
