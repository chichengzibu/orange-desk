import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type {
  FsChunkResult,
  FsEntry,
  FsListResult,
  FsStatResult,
  FsWalkFile,
  FsWalkResult,
} from '@orange-desk/shared'

/** 单次分片读取上限（字节）：与下载流的块大小解耦，避免一次读走过多内存。 */
const MAX_CHUNK_BYTES = 1024 * 1024
const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
/** 文件夹下载遍历上限：文件数与目录层级，防误选整个磁盘导致传输失控。 */
const WALK_MAX_FILES = 500
const WALK_MAX_DEPTH = 8

/** 把文件系统错误归一为稳定错误代码，供上层映射文案。 */
function errorCode(err: unknown): string {
  const code = (err as { code?: string } | null)?.code
  switch (code) {
    case 'ENOENT':
      return 'not-found'
    case 'EACCES':
    case 'EPERM':
      return 'denied'
    case 'ENOTDIR':
      return 'not-dir'
    default:
      return 'io'
  }
}

/**
 * 被控端远程文件系统读取服务（远程文件管理第一阶段，只读）：
 * 目录列表与文件分片读取，供控制端经数据通道浏览被控端文件。
 * 所有失败都以 { ok:false, error } 结构化返回，不抛出。
 */
export class RemoteFsService {
  constructor(private readonly maxEntries = 5_000) {}

  /** 列出目录；path 为空串时 Windows 枚举逻辑驱动器、其他平台列文件系统根。 */
  async list(path: string): Promise<FsListResult> {
    try {
      if (!path) {
        if (process.platform !== 'win32') return await this.listDir('/')
        const drives: FsEntry[] = []
        for (const letter of DRIVE_LETTERS) {
          const drive = `${letter}:\\`
          try {
            const stat = await fs.stat(drive)
            if (stat.isDirectory()) {
              drives.push({ name: `${letter}:`, path: drive, isDir: true, size: 0, modifiedAt: 0 })
            }
          } catch {
            // 不存在的/无响应的光驱与网络盘直接跳过。
          }
        }
        return { ok: true, path: '', entries: drives }
      }
      const stat = await fs.stat(path)
      if (!stat.isDirectory()) return { ok: false, error: 'not-dir' }
      return await this.listDir(path)
    } catch (err) {
      return { ok: false, error: errorCode(err) }
    }
  }

  /** 读取文件分片；offset 越过文件末尾时返回 eof=true 与空数据。 */
  async readChunk(path: string, offset: number, length: number): Promise<FsChunkResult> {
    if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, error: 'invalid-args' }
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_CHUNK_BYTES) {
      return { ok: false, error: 'invalid-args' }
    }
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null
    try {
      handle = await fs.open(path, 'r')
      const stat = await handle.stat()
      if (!stat.isFile()) return { ok: false, error: 'not-file' }
      if (offset >= stat.size) return { ok: true, data: '', eof: true, size: stat.size }
      const buffer = Buffer.allocUnsafe(Math.min(length, stat.size - offset))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      return {
        ok: true,
        data: buffer.subarray(0, bytesRead).toString('base64'),
        eof: offset + bytesRead >= stat.size,
        size: stat.size,
      }
    } catch (err) {
      return { ok: false, error: errorCode(err) }
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  /** 查询路径属性：下载前取文件名与总大小。 */
  async stat(path: string): Promise<FsStatResult> {
    if (!path) return { ok: false, error: 'invalid-args' }
    try {
      const stat = await fs.stat(path)
      return {
        ok: true,
        name: path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path,
        isDir: stat.isDirectory(),
        size: stat.size,
        modifiedAt: Math.floor(stat.mtimeMs),
      }
    } catch (err) {
      return { ok: false, error: errorCode(err) }
    }
  }

  /**
   * 遍历目录（文件夹下载）：广度优先收集全部文件，relPath 以「/」分隔且首段
   * 为所选文件夹名。符号链接跳过防环；无权限子目录跳过不中断；文件数或层级
   * 超限时截断并置 truncated。
   */
  async walk(path: string): Promise<FsWalkResult> {
    if (!path) return { ok: false, error: 'invalid-args' }
    let rootStat
    try {
      rootStat = await fs.stat(path)
    } catch (err) {
      return { ok: false, error: errorCode(err) }
    }
    if (!rootStat.isDirectory()) return { ok: false, error: 'not-dir' }

    const folderName = basename(path.replace(/[\\/]+$/, '')) || path
    const files: FsWalkFile[] = []
    let truncated = false
    const queue: Array<{ path: string; relDir: string; depth: number }> = [
      { path, relDir: '', depth: 0 },
    ]
    while (queue.length > 0) {
      const item = queue.shift()!
      if (item.depth >= WALK_MAX_DEPTH) {
        truncated = true
        continue
      }
      let dirents
      try {
        dirents = await fs.readdir(item.path, { withFileTypes: true })
      } catch {
        // 无权限或已消失的子目录跳过，不让整次遍历失败。
        continue
      }
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue
        const fullPath = join(item.path, dirent.name)
        const relPath = item.relDir ? `${item.relDir}/${dirent.name}` : dirent.name
        if (dirent.isDirectory()) {
          queue.push({ path: fullPath, relDir: relPath, depth: item.depth + 1 })
          continue
        }
        if (!dirent.isFile()) continue
        if (files.length >= WALK_MAX_FILES) {
          truncated = true
          continue
        }
        try {
          const stat = await fs.stat(fullPath)
          if (!stat.isFile()) continue
          files.push({ relPath: `${folderName}/${relPath}`, absPath: fullPath, size: stat.size })
        } catch {
          // 统计失败（权限/消失）的文件跳过。
        }
      }
    }
    return { ok: true, files, ...(truncated ? { truncated: true } : {}) }
  }

  private async listDir(path: string): Promise<FsListResult> {
    const dirents = await fs.readdir(path, { withFileTypes: true })
    const entries: FsEntry[] = []
    let truncated = false
    for (const dirent of dirents) {
      if (entries.length >= this.maxEntries) {
        truncated = true
        break
      }
      const fullPath = join(path, dirent.name)
      try {
        const stat = await fs.stat(fullPath)
        entries.push({
          name: dirent.name,
          path: fullPath,
          isDir: stat.isDirectory(),
          size: stat.size,
          modifiedAt: Math.floor(stat.mtimeMs),
        })
      } catch {
        // 权限不足或已断开的网络条目跳过，不让整次列表失败。
      }
    }
    // 目录在前、名称不区分大小写排序，与控制端文件管理器的常规展示一致。
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
    const parent = dirname(path)
    return {
      ok: true,
      path,
      ...(parent !== path ? { parent } : {}),
      ...(truncated ? { truncated: true } : {}),
      entries,
    }
  }
}
