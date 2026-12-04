/** 生成 RFC 4122 v4 格式的 UUID，在 Node、浏览器与非安全上下文下均可用。 */
export function generateId(): string {
  const globalCrypto = typeof crypto !== 'undefined' ? crypto : undefined

  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return globalCrypto.randomUUID()
  }

  const bytes = new Uint8Array(16)
  if (globalCrypto && typeof globalCrypto.getRandomValues === 'function') {
    globalCrypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }

  const versionByte = (bytes[6] ?? 0) & 0x0f
  const variantByte = (bytes[8] ?? 0) & 0x3f
  bytes[6] = versionByte | 0x40
  bytes[8] = variantByte | 0x80

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 生成六位数字配对码。 */
export function generatePairingCode(): string {
  const globalCrypto = typeof crypto !== 'undefined' ? crypto : undefined
  let value: number

  if (globalCrypto && typeof globalCrypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1)
    globalCrypto.getRandomValues(buffer)
    value = buffer[0] ?? 0
  } else {
    value = Math.floor(Math.random() * 1_000_000)
  }

  return String(value % 1_000_000).padStart(6, '0')
}
