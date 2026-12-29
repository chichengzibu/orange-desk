/**
 * 已记住设备存储（对标桌面端 trusted-device-store 的网页版）：
 * 首次授权成功后被控端在加密通道内下发 32 字节长期密钥，
 * 之后连接该设备无需任何凭据。密钥只存本机 localStorage。
 */
export interface TrustedEntry {
  /** 被控端 32 字节长期密钥（base64）。 */
  secret: string
  name: string
  platform: string
  savedAt: number
}

const TRUST_KEY = 'orangedesk.web.trusted'

function readAll(): Record<string, TrustedEntry> {
  try {
    const raw = localStorage.getItem(TRUST_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, TrustedEntry>
  } catch {
    return {}
  }
}

function writeAll(entries: Record<string, TrustedEntry>): void {
  localStorage.setItem(TRUST_KEY, JSON.stringify(entries))
}

export function listTrusted(): Array<TrustedEntry & { hostId: string }> {
  return Object.entries(readAll()).map(([hostId, entry]) => ({ hostId, ...entry }))
}

export function getTrusted(hostId: string): TrustedEntry | null {
  return readAll()[hostId] ?? null
}

export function saveTrusted(
  hostId: string,
  entry: Omit<TrustedEntry, 'savedAt'>,
): void {
  const entries = readAll()
  entries[hostId] = { ...entry, savedAt: Date.now() }
  writeAll(entries)
}

export function removeTrusted(hostId: string): void {
  const entries = readAll()
  delete entries[hostId]
  writeAll(entries)
}
