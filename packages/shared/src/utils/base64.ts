/** 将字节数组编码为 base64，分块处理以避免超长参数。 */
export function bytesToBase64(bytes: Uint8Array): string {
  const blockSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize))
  }
  return btoa(binary)
}

/** 将 base64 解码为字节数组。 */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** 按字节数计算分片数量。 */
export function chunkCount(size: number, chunkSize: number): number {
  if (chunkSize <= 0) throw new Error('分片大小必须大于零')
  return Math.max(1, Math.ceil(size / chunkSize))
}
