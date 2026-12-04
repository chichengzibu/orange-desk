import { ACCESS_PROOF_CONTEXT } from '../constants.js'
import { bytesToBase64 } from './base64.js'

/** 一次无人值守证明绑定的会话上下文。 */
export interface AccessProofParts {
  sessionId: string
  hostId: string
  controllerId: string
}

const encoder = new TextEncoder()

/** 取得 Web Crypto；Electron 渲染进程、主进程与 Node 20+ 均提供。 */
function subtle(): SubtleCrypto {
  const value = globalThis.crypto?.subtle
  if (!value) throw new Error('当前环境不支持 Web Crypto，无法使用无人值守访问')
  return value
}

/**
 * 从用户口令派生 32 字节共享密钥。
 * 该密钥仅保存在被控端本机，永不经信令服务传输。
 */
export async function deriveAccessKey(secret: string): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await subtle().digest(
    'SHA-256',
    new Uint8Array(encoder.encode(`${ACCESS_PROOF_CONTEXT}:secret:${secret}`)),
  )
  const bytes = new Uint8Array(new ArrayBuffer(digest.byteLength))
  bytes.set(new Uint8Array(digest))
  return bytes
}

function proofMessage(parts: AccessProofParts): Uint8Array<ArrayBuffer> {
  // 复制一份以确保底层为 ArrayBuffer，避免 ArrayBufferLike 与 Web Crypto 的类型冲突。
  return new Uint8Array(
    encoder.encode(
      `${ACCESS_PROOF_CONTEXT}|${parts.sessionId}|${parts.hostId}|${parts.controllerId}`,
    ),
  )
}

/** 生成与会话绑定的 HMAC-SHA256 证明，返回 base64 字符串。 */
export async function createAccessProof(
  key: Uint8Array,
  parts: AccessProofParts,
): Promise<string> {
  const cryptoKey = await subtle().importKey(
    'raw',
    new Uint8Array(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await subtle().sign('HMAC', cryptoKey, proofMessage(parts))
  return bytesToBase64(new Uint8Array(signature))
}

/** 校验证明；使用常量时间比较，避免时序侧信道。 */
export async function verifyAccessProof(
  key: Uint8Array,
  parts: AccessProofParts,
  proof: string,
): Promise<boolean> {
  const expected = await createAccessProof(key, parts)
  return constantTimeEqual(expected, proof)
}

/** 常量时间字符串比较。 */
export function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}
