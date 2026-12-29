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
function decodePayload(base64: string): Buffer {
  if (typeof base64 !== 'string' || base64.length > MAX_BASE64_LENGTH) {
    throw new Error('文件数据为空或超过允许大小')
  }
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length === 0 && base64.length > 0) throw new Error('文件数据不是有效的 base64')
  return bytes
}

/** 在指定目录原子落盘单个文件，重名时自动追加序号。 */
async function atomicSave(dir: string, input: string, bytes: Buffer): Promise<SavedFileResult> {
  await mkdir(dir, { recursive: true })
  const safe = safeFilename(input)
  const extension = extname(safe)
  const stem = extension ? safe.slice(0, -extension.length) : safe
  let destination = join(dir, safe)
  for (let sequence = 1; sequence < 10_000; sequence += 1) {
    const temporary = join(dir, `.orangedesk-${process.pid}-${randomUUID()}.tmp`)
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
        destination = join(dir, `${stem} (${sequence + 1})${extension}`)
        continue
      }
      throw error
    }
  }
  throw new Error('无法分配可用的下载文件名')
}

export async function saveReceivedFile(downloadsDir: string, input: string, base64: string): Promise<SavedFileResult> {
  return atomicSave(downloadsDir, input, decodePayload(base64))
}

/**
 * 按相对路径落盘（文件夹下载）：逐段做安全文件名收敛，出现「..」/「.」段
 * 或空路径直接拒绝，杜绝路径穿越；父目录按需创建。
 */
export async function saveReceivedFileRel(
  downloadsDir: string,
  relPath: string,
  base64: string,
): Promise<SavedFileResult> {
  const bytes = decodePayload(base64)
  const segments = relPath.split(/[\\/]+/).filter((segment) => segment.length > 0)
  if (segments.length === 0) throw new Error('相对路径为空')
  const safeSegments = segments.map((segment) => {
    const safe = safeFilename(segment)
    if (safe === '..' || safe === '.') throw new Error('相对路径包含非法段')
    return safe
  })
  const dir = join(downloadsDir, ...safeSegments.slice(0, -1))
  return atomicSave(dir, safeSegments[safeSegments.length - 1]!, bytes)
}
