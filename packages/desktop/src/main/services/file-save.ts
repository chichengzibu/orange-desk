import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { SavedFileResult } from '@orange-desk/shared'

const MAX_BASE64_LENGTH = 280 * 1024 * 1024
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** 将远端文件名收敛为当前平台安全的单个路径段。 */
export function safeFilename(input: string): string {
  const normalized = (input.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const candidate = normalized.slice(0, 180) || '未命名文件'
  if (RESERVED_WINDOWS_NAMES.test(candidate)) return `_${candidate}`
  return candidate
}

/** 在下载目录原子落盘，重名时自动追加序号，返回路径、大小与 SHA-256。 */
export async function saveReceivedFile(downloadsDir: string, input: string, base64: string): Promise<SavedFileResult> {
  if (typeof base64 !== 'string' || base64.length > MAX_BASE64_LENGTH) {
    throw new Error('文件数据为空或超过允许大小')
  }
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length === 0 && base64.length > 0) throw new Error('文件数据不是有效的 base64')

  await mkdir(downloadsDir, { recursive: true })
  const safe = safeFilename(input)
  const extension = extname(safe)
  const stem = extension ? safe.slice(0, -extension.length) : safe
  let destination = join(downloadsDir, safe)
  for (let sequence = 1; sequence < 10_000; sequence += 1) {
    const temporary = join(downloadsDir, `.orangedesk-${process.pid}-${randomUUID()}.tmp`)
    let wroteTemporary = false
    try {
      await writeFile(temporary, bytes, { flag: 'wx' })
      wroteTemporary = true
      // 硬链接在同一目录内原子创建且不会覆盖已有目标，避免 Windows rename 的覆盖语义。
      await link(temporary, destination)
      await unlink(temporary).catch(() => {})
      return {
        path: destination,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    } catch (error) {
      if (wroteTemporary) await unlink(temporary).catch(() => {})
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' && sequence < 9_999) {
        destination = join(downloadsDir, `${stem} (${sequence + 1})${extension}`)
        continue
      }
      throw error
    }
  }
  throw new Error('无法分配可用的下载文件名')
}
