import { bytesToBase64 } from './base64.js'

/**
 * 生成 32 字节随机共享密钥（base64）。
 * 该密钥只在已建立端到端加密的会话内交换，信令服务与中继服务无法读取。
 */
export function createTrustSecret(): string {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64(bytes)
}
