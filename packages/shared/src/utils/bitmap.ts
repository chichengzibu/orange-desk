import { base64ToBytes, bytesToBase64 } from './base64.js'

/** 将分片接收状态编码为位图（1 表示已收到），再转为 base64。 */
export function encodeChunkBitmap(chunks: ReadonlyArray<unknown | undefined>): string {
  const bytes = new Uint8Array(Math.ceil(chunks.length / 8))
  chunks.forEach((chunk, index) => {
    if (chunk !== undefined) {
      bytes[Math.floor(index / 8)] = (bytes[Math.floor(index / 8)] ?? 0) | (1 << (index % 8))
    }
  })
  return bytesToBase64(bytes)
}

/** 返回位图中标记为缺失的分片索引；位图损坏时返回全部分片。 */
export function decodeMissingChunks(bitmap: string, totalChunks: number): number[] {
  const total = Math.max(0, Math.floor(totalChunks))
  let bytes: Uint8Array
  try {
    bytes = base64ToBytes(bitmap)
  } catch {
    return Array.from({ length: total }, (_, index) => index)
  }

  const missing: number[] = []
  for (let index = 0; index < total; index += 1) {
    const byte = bytes[Math.floor(index / 8)] ?? 0
    if ((byte & (1 << (index % 8))) === 0) missing.push(index)
  }
  return missing
}
