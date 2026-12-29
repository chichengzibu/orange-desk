import { base64ToBytes, type FsChunkResult } from '@orange-desk/shared'
import type { SendSource } from './file-transfer'

/** 块对齐读取大小：比按 12KB 分片逐次 IPC 往返少一个数量级的调用。 */
export const FS_BLOCK_SIZE = 256 * 1024

/** 分片读取接口；生产实现走 preload 的 remoteFs.readChunk。 */
export type ChunkReader = (path: string, offset: number, length: number) => Promise<FsChunkResult>

/**
 * 构造被控端磁盘文件的直发字节源：按块对齐读取主进程并缓存当前块，
 * 对外仍按传输层请求的任意区间提供字节（下载与上传共用分片/续传流程）。
 */
export function createDiskFileSource(path: string, size: number, readChunk: ChunkReader): SendSource {
  let blockStart = -1
  let block: Uint8Array = new Uint8Array(0)
  return {
    size,
    async read(start, end) {
      // 请求区间可能跨块边界：逐块加载并拷贝，保证任意 [start, end) 都完整返回。
      const out = new Uint8Array(end - start)
      let cursor = start
      while (cursor < end) {
        if (block.length === 0 || cursor < blockStart || cursor >= blockStart + block.length) {
          const aligned = Math.floor(cursor / FS_BLOCK_SIZE) * FS_BLOCK_SIZE
          const length = Math.min(FS_BLOCK_SIZE, size - aligned)
          // 调用方保证 end 不超过文件尾；length<=0 或空块只意味着已到文件尾。
          if (length <= 0) throw new Error('读取文件失败')
          const result = await readChunk(path, aligned, length)
          if (!result.ok || result.data === undefined) throw new Error(result.error ?? '读取文件失败')
          block = base64ToBytes(result.data)
          blockStart = aligned
          if (block.length === 0) break
        }
        const take = Math.min(end, blockStart + block.length) - cursor
        out.set(block.subarray(cursor - blockStart, cursor - blockStart + take), cursor - start)
        cursor += take
      }
      return out
    },
  }
}
