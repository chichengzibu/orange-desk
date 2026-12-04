import {
  ACCESS_LOCKOUT_MS,
  ACCESS_MAX_FAILURES,
  ACCESS_REPLAY_CAPACITY,
} from '../constants.js'
import { verifyAccessProof, type AccessProofParts } from './access-crypto.js'

export type AccessVerdict = 'ok' | 'disabled' | 'locked' | 'replayed' | 'invalid-proof'

export interface AccessGuardOptions {
  /** 可注入时钟，便于确定性测试。 */
  now?: () => number
  maxFailures?: number
  lockoutMs?: number
  replayCapacity?: number
}

/**
 * 被控端的无人值守访问闸门：校验 HMAC 证明、限制连续失败次数并记录已消费的
 * 会话 id 以防重放。纯逻辑实现，主进程与验证脚本可共用。
 */
export class AccessGuard {
  private key: Uint8Array | null = null
  private failures = 0
  private lockedUntil = 0
  private readonly used = new Set<string>()
  private readonly usedOrder: string[] = []
  private readonly now: () => number
  private readonly maxFailures: number
  private readonly lockoutMs: number
  private readonly replayCapacity: number

  constructor(options: AccessGuardOptions = {}) {
    this.now = options.now ?? Date.now
    this.maxFailures = options.maxFailures ?? ACCESS_MAX_FAILURES
    this.lockoutMs = options.lockoutMs ?? ACCESS_LOCKOUT_MS
    this.replayCapacity = options.replayCapacity ?? ACCESS_REPLAY_CAPACITY
  }

  get enabled(): boolean {
    return this.key !== null
  }

  /** 剩余锁定时间（毫秒），未锁定为 0。 */
  get remainingLockMs(): number {
    return Math.max(0, this.lockedUntil - this.now())
  }

  get failureCount(): number {
    return this.failures
  }

  /** 装载或清除本机派生密钥；更换密钥会重置失败计数与重放记录。 */
  setKey(key: Uint8Array | null): void {
    this.key = key
    this.failures = 0
    this.lockedUntil = 0
    this.used.clear()
    this.usedOrder.length = 0
  }

  async verify(parts: AccessProofParts, proof: string): Promise<AccessVerdict> {
    if (!this.key) return 'disabled'
    if (this.now() < this.lockedUntil) return 'locked'

    const valid = await verifyAccessProof(this.key, parts, proof)
    if (!valid) {
      this.failures += 1
      if (this.failures >= this.maxFailures) {
        this.failures = 0
        this.lockedUntil = this.now() + this.lockoutMs
      }
      return 'invalid-proof'
    }

    if (this.used.has(parts.sessionId)) return 'replayed'

    this.failures = 0
    this.consume(parts.sessionId)
    return 'ok'
  }

  private consume(sessionId: string): void {
    this.used.add(sessionId)
    this.usedOrder.push(sessionId)
    while (this.usedOrder.length > this.replayCapacity) {
      const oldest = this.usedOrder.shift()
      if (oldest) this.used.delete(oldest)
    }
  }
}
