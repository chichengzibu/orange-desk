import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import type { AuditEvent } from '@orange-desk/shared'

/** 单个日志文件上限；超限滚动为 .1（覆盖旧备份），审计记录不跨重启丢失。 */
const MAX_BYTES = 2 * 1024 * 1024

function isAuditEvent(value: unknown): value is AuditEvent {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.ts === 'number' && typeof record.kind === 'string' && typeof record.subject === 'string'
}

/**
 * 会话与安全事件审计日志：JSON Lines 追加写入，读取时跳过畸形行。
 * 写入经 Promise 链串行化，避免并发追加交错；审计失败绝不抛出，
 * 不允许日志问题影响会话、文件传输等主流程。
 */
export class AuditLog {
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  /** 最近 limit 条事件（按时间升序）；文件不存在或全部畸形时返回空数组。 */
  async recent(limit = 100): Promise<AuditEvent[]> {
    let raw = ''
    try {
      raw = await fs.readFile(this.filePath, 'utf8')
    } catch {
      return []
    }
    const events: AuditEvent[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isAuditEvent(parsed)) events.push(parsed)
      } catch {
        // 畸形行跳过，不影响其余记录。
      }
    }
    return events.slice(-Math.max(1, limit))
  }

  /** 追加一条事件；返回的 Promise 永不 reject。 */
  record(event: AuditEvent): Promise<void> {
    this.queue = this.queue.then(() => this.append(event)).catch(() => {})
    return this.queue
  }

  private async append(event: AuditEvent): Promise<void> {
    await fs.mkdir(dirname(this.filePath), { recursive: true })
    try {
      const stat = await fs.stat(this.filePath)
      if (stat.size > MAX_BYTES) {
        await fs.rename(this.filePath, `${this.filePath}.1`)
      }
    } catch {
      // 文件不存在或无法滚动时直接追加。
    }
    await fs.appendFile(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
  }

  /** 清空日志（含滚动备份）。 */
  async clear(): Promise<void> {
    await fs.rm(this.filePath, { force: true })
    await fs.rm(`${this.filePath}.1`, { force: true })
  }
}
