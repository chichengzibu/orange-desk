import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEVICE_TIMEOUT,
  HEARTBEAT_INTERVAL,
  INVITE_RATE_LIMIT,
  INVITE_RATE_WINDOW_MS,
  SIGNAL_RATE_LIMIT,
  SIGNAL_RATE_WINDOW_MS,
  TURN_CREDENTIAL_TTL_SECONDS,
} from '@orange-desk/shared'

export interface ServerConfig {
  host: string
  port: number
  /** TLS 证书与私钥（PEM 文件路径）；两者齐备时以 wss:// 启动。 */
  tlsCert?: string
  tlsKey?: string
  /** 等待客户端完成 hello 注册的超时时间（毫秒）。 */
  helloTimeout: number
  heartbeatInterval: number
  deviceTimeout: number
  maxConnections: number
  /** 共享接入令牌；未设置时为开放模式，仅限可信内网或本机开发。 */
  accessToken?: string
  /** 单连接每窗口允许的消息数；0 表示不限流。 */
  rateLimit?: number
  rateWindowMs?: number
  /** 单设备每窗口允许的会话邀请数；0 表示不限流。 */
  inviteLimit?: number
  inviteWindowMs?: number
  /** TURN 共享密钥：设置后开放 /turn-credentials，为客户端签发临时凭据。 */
  turnSecret?: string
  /** 下发的 TURN 端点列表，如 turn:203.0.113.5:3478?transport=udp。 */
  turnUrls?: string[]
  /** 临时凭据有效期（秒）。 */
  turnTtlSeconds?: number
  /**
   * 网页控制端静态文件目录：存在时直接从信令端口托管，
   * 手机打开 http://服务地址:端口 即可使用，无需单独部署静态服务器。
   */
  webDir?: string
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

function parseLimit(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

/** 未显式配置时探测仓库内网页端构建产物（packages/signaling/dist 或 src 向上两级）。 */
function detectWebDir(): string | undefined {
  const candidate = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')
  return existsSync(candidate) ? candidate : undefined
}

/** 从环境变量读取服务配置，未设置时使用默认值。 */
export function loadConfig(): ServerConfig {
  const token = process.env.ORANGE_ACCESS_TOKEN?.trim()
  const tlsCert = process.env.ORANGE_TLS_CERT?.trim()
  const tlsKey = process.env.ORANGE_TLS_KEY?.trim()
  const turnSecret = process.env.ORANGE_TURN_SECRET?.trim()
  const turnUrls = (process.env.ORANGE_TURN_URLS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  const webDir = process.env.ORANGE_WEB_DIR?.trim() || detectWebDir()
  return {
    host: process.env.ORANGE_HOST ?? '0.0.0.0',
    port: parsePort(process.env.ORANGE_PORT, 7480),
    ...(tlsCert && tlsKey ? { tlsCert, tlsKey } : {}),
    helloTimeout: 10_000,
    heartbeatInterval: HEARTBEAT_INTERVAL,
    deviceTimeout: DEVICE_TIMEOUT,
    maxConnections: 1_000,
    ...(token ? { accessToken: token } : {}),
    rateLimit: parseLimit(process.env.ORANGE_RATE_LIMIT, SIGNAL_RATE_LIMIT),
    rateWindowMs: SIGNAL_RATE_WINDOW_MS,
    inviteLimit: parseLimit(process.env.ORANGE_INVITE_LIMIT, INVITE_RATE_LIMIT),
    inviteWindowMs: INVITE_RATE_WINDOW_MS,
    ...(turnSecret ? { turnSecret } : {}),
    ...(turnUrls.length ? { turnUrls } : {}),
    turnTtlSeconds: parseLimit(process.env.ORANGE_TURN_TTL, TURN_CREDENTIAL_TTL_SECONDS),
    ...(webDir ? { webDir } : {}),
  }
}
