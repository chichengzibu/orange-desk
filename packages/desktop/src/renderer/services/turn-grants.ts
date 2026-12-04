import { isTurnUsernameFresh, type TurnCredentialGrant } from '@orange-desk/shared'

/**
 * 从信令服务的 TURN REST API 获取临时 TURN 凭据。
 * 服务地址由 ws/wss 信令地址推导（同端口 http/https），凭据按
 * ttl 缓存，过期或连接配置变化时重新签发；失败时静默降级为无托管 TURN。
 */
let cached: TurnCredentialGrant | null = null
let inFlight: Promise<TurnCredentialGrant | null> | null = null

/** ws://host:port → http://host:port；wss → https。 */
export function turnApiBase(signalingUrl: string): string {
  return signalingUrl.trim().replace(/^ws:/, 'http:').replace(/^wss:/, 'https:')
}

export async function fetchTurnGrant(
  signalingUrl: string,
  deviceId: string,
  accessToken: string,
): Promise<TurnCredentialGrant | null> {
  const base = turnApiBase(signalingUrl)
  if (!base || !deviceId) return null
  const query = new URLSearchParams({ deviceId })
  if (accessToken) query.set('token', accessToken)
  try {
    const response = await fetch(`${base}/turn-credentials?${query.toString()}`)
    // 503 = 服务端未启用 TURN 托管；401/400/网络异常同样按不可用处理。
    if (!response.ok) {
      cached = null
      return null
    }
    const grant = (await response.json()) as TurnCredentialGrant
    if (!Array.isArray(grant.urls) || !grant.urls.length || !grant.credential) {
      cached = null
      return null
    }
    cached = grant
    return grant
  } catch {
    cached = null
    return null
  }
}

/** 返回仍然有效的凭据；缓存缺失或已过期时返回 null。 */
export function cachedTurnGrant(): TurnCredentialGrant | null {
  if (cached && isTurnUsernameFresh(cached.username)) return cached
  cached = null
  return null
}

/** 并发去重：同一时刻只发起一次签发请求。 */
export function ensureTurnGrant(
  signalingUrl: string,
  deviceId: string,
  accessToken: string,
): Promise<TurnCredentialGrant | null> {
  const fresh = cachedTurnGrant()
  if (fresh) return Promise.resolve(fresh)
  if (!inFlight) {
    inFlight = fetchTurnGrant(signalingUrl, deviceId, accessToken).finally(() => {
      inFlight = null
    })
  }
  return inFlight
}

/** 信令地址或令牌变更后作废缓存。 */
export function invalidateTurnGrant(): void {
  cached = null
}
