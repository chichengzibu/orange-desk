/**
 * TURN REST API 临时凭据（Google TURN REST 草案风格）：服务端用共享密钥对
 * `timestamp:username` 做 HMAC-SHA1，coturn 以 `use-auth-secret` 校验。
 * 客户端无需保存长期 TURN 密码，凭据到期自动失效。
 */

/** 临时凭据默认有效期（秒）：覆盖一次会话的建立与常见时长。 */
export const TURN_CREDENTIAL_TTL_SECONDS = 12 * 60 * 60

/** 服务端下发给客户端的 TURN 端点与临时凭据。 */
export interface TurnCredentialGrant {
  /** 形如 turn:203.0.113.5:3478?transport=udp 的 urls。 */
  urls: string[]
  /** 形如 <过期时间戳>:<设备id> 的临时用户名。 */
  username: string
  /** HMAC-SHA1(secret, username) 的 base64。 */
  credential: string
  /** Unix 秒级过期时间，客户端据此提前刷新。 */
  ttl: number
}

/** 生成临时用户名：`<过期 Unix 秒>:<用户标识>`。 */
export function buildTurnUsername(userId: string, ttlSeconds: number, now = Date.now()): string {
  const timestamp = Math.floor(now / 1000) + ttlSeconds
  return `${timestamp}:${userId}`
}

/** 判断字符串是否是尚未过期的 TURN 临时用户名。 */
export function isTurnUsernameFresh(username: string, now = Date.now()): boolean {
  const timestamp = Number(username.split(':')[0])
  return Number.isInteger(timestamp) && timestamp * 1000 > now
}
