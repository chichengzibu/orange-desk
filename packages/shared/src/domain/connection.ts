import {
  DEFAULT_ICE_SERVERS,
  type ConnectionPreference,
} from '../constants.js'

/** ICE 候选策略：all 允许直连候选，relay 强制经 TURN。 */
export type IceTransportPolicy = 'all' | 'relay'

/** TURN 服务器配置，用于对称 NAT 等无法直连的网络。 */
export interface TurnServerConfig {
  urls: string
  username?: string
  credential?: string
}

/** 客户端连接配置，保存在本地设置中。 */
export interface ConnectionConfig {
  preference: ConnectionPreference
  icePolicy: IceTransportPolicy
  turn?: TurnServerConfig
  /** 预 gathering 的候选数量，可缩短建连时间。 */
  candidatePoolSize: number
}

export const DEFAULT_CONNECTION_CONFIG: ConnectionConfig = {
  preference: 'auto',
  icePolicy: 'all',
  candidatePoolSize: 4,
}

/** ICE 候选类型，用于判断当前是否真正走直连。 */
export type CandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown'

/** 连接质量快照，供界面展示与策略决策。 */
export interface ConnectionQuality {
  mode: 'p2p' | 'relay'
  candidateType: CandidateType
  rttMs: number | null
  inboundKbps: number
  outboundKbps: number
  encrypted: boolean
  updatedAt: number
}

/** 依据本地配置生成 ICE 服务器列表。 */
export function buildIceServers(config: ConnectionConfig): RTCIceServer[] {
  const servers: RTCIceServer[] = []
  if (config.icePolicy === 'all') {
    servers.push(...DEFAULT_ICE_SERVERS.map((server) => ({ ...server })))
  }
  const turn = config.turn
  if (turn?.urls?.trim()) {
    servers.push({
      urls: turn.urls.trim(),
      ...(turn.username?.trim() ? { username: turn.username.trim() } : {}),
      ...(turn.credential ? { credential: turn.credential } : {}),
    })
  }
  return servers
}

/** 判断策略是否允许使用中继通道。 */
export function allowsRelay(preference: ConnectionPreference): boolean {
  return preference !== 'direct'
}

/** 判断策略是否允许发起直连。 */
export function allowsDirect(preference: ConnectionPreference): boolean {
  return preference !== 'relay'
}
