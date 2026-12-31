import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SIGNALING_PORT,
  DEVICE_TIMEOUT,
  HEARTBEAT_INTERVAL,
  type EmbeddedSignalingStatus,
} from '@orange-desk/shared'
import { SignalingServer, type ServerConfig } from '@orange-desk/signaling/server'
import { electHost, LanDiscovery, pickLanAddress } from './lan-discovery.js'

/**
 * 解析网页控制端静态目录：打包版取 extraResources 的 web-dist，
 * 开发版取仓库内的 packages/web/dist。找不到时返回 undefined（只提供信令）。
 * 优先用 app.getAppPath() 推导：开发版为 packages/desktop、打包版为
 * resources/app.asar，`../web/dist` 在两种形态下都指向正确位置。
 */
export function resolveEmbeddedWebDir(appPath?: string): string | undefined {
  const candidates: string[] = []
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'web-dist'))
  }
  if (appPath) candidates.push(join(appPath, '..', 'web', 'dist'))
  candidates.push(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist'))
  return candidates.find((candidate) => existsSync(join(candidate, 'index.html')))
}

export interface EmbeddedSignalingOptions {
  deviceId: string
  /** 信令端口；缺省取环境变量 ORANGE_EMBEDDED_PORT，否则 7480。 */
  port?: number
  discoveryPort?: number
  /** 网页控制端静态目录；存在时信令端口同时托管网页端。 */
  webDir?: string
  onStatusChanged?: (status: EmbeddedSignalingStatus) => void
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

/** 新出现的更小主机需持续广播满此时长才切换，避免 UDP 丢包导致反复降级停服、信令连接被掐断。 */
const DEMOTE_CONFIRM_MS = 4_000

/**
 * 内嵌信令：安装版无需单独部署信令服务。
 * 局域网内各实例通过 UDP 广播发现彼此，选举唯一主机运行信令服务，
 * 其余实例连接主机地址；主机离线后自动改选。端口已被外部服务占用时
 * 直接连接该服务，不重复绑定。
 */
export class EmbeddedSignaling {
  private readonly port: number
  private readonly discovery: LanDiscovery
  private server: SignalingServer | null = null
  private serverRunning = false
  private bindFailed = false
  private lastBindAttemptAt = 0
  private evaluating = false
  private evaluateQueued = false
  private demoteTimer: NodeJS.Timeout | null = null
  private status: EmbeddedSignalingStatus = {
    role: 'starting',
    url: null,
    lanUrl: null,
    hostDeviceId: null,
    peers: 0,
    error: '',
  }

  constructor(private readonly options: EmbeddedSignalingOptions) {
    this.port = options.port ?? parsePort(process.env.ORANGE_EMBEDDED_PORT, DEFAULT_SIGNALING_PORT)
    this.discovery = new LanDiscovery({
      deviceId: options.deviceId,
      port: this.port,
      discoveryPort: options.discoveryPort,
      getLanAddress: () => pickLanAddress(),
      onPeersChanged: () => void this.reevaluate(),
    })
  }

  getStatus(): EmbeddedSignalingStatus {
    return { ...this.status }
  }

  async start(): Promise<void> {
    await this.discovery.start()
    await this.reevaluate()
  }

  async dispose(): Promise<void> {
    if (this.demoteTimer) clearTimeout(this.demoteTimer)
    this.demoteTimer = null
    this.discovery.stop()
    await this.stopServer()
  }

  private async reevaluate(): Promise<void> {
    if (this.evaluating) {
      this.evaluateQueued = true
      return
    }
    this.evaluating = true
    try {
      await this.evaluateOnce()
    } finally {
      this.evaluating = false
      if (this.evaluateQueued) {
        this.evaluateQueued = false
        await this.reevaluate()
      }
    }
  }

  private async evaluateOnce(): Promise<void> {
    const peers = this.discovery.getPeers()
    const winner = electHost(this.options.deviceId, peers)
    if (winner === this.options.deviceId) {
      await this.ensureLocalServer()
      const lan = pickLanAddress()
      this.publish({
        role: this.serverRunning ? 'host' : 'external',
        url: `ws://127.0.0.1:${this.port}`,
        lanUrl: lan ? `ws://${lan}:${this.port}` : null,
        hostDeviceId: this.options.deviceId,
        peers: peers.size,
        error: this.bindFailed ? '信令端口已被其他程序占用，已连接本机已有服务' : '',
      })
      return
    }
    const peer = peers.get(winner)
    if (!peer) {
      this.publish({
        role: 'starting',
        url: null,
        lanUrl: null,
        hostDeviceId: null,
        peers: peers.size,
        error: '',
      })
      return
    }
    // 防抖：刚出现（尚未持续广播满确认时长）的更小主机先观察，不立即降级停服；
    // 降级会终止本机信令服务并掐断渲染层连接，广播抖动时必须避免反复横跳。
    if (this.status.hostDeviceId !== winner && Date.now() - peer.firstSeenAt < DEMOTE_CONFIRM_MS) {
      if (!this.demoteTimer) {
        this.demoteTimer = setTimeout(() => {
          this.demoteTimer = null
          void this.reevaluate()
        }, DEMOTE_CONFIRM_MS)
      }
      // 尚未选出过主机时先乐观当主机，让本机连接立即建立；确认后若需降级再切换。
      if (this.status.hostDeviceId === null) {
        await this.ensureLocalServer()
        const lan = pickLanAddress()
        this.publish({
          role: this.serverRunning ? 'host' : 'external',
          url: `ws://127.0.0.1:${this.port}`,
          lanUrl: lan ? `ws://${lan}:${this.port}` : null,
          hostDeviceId: this.options.deviceId,
          peers: peers.size,
          error: '',
        })
      }
      return
    }
    await this.stopServer()
    this.publish({
      role: 'peer',
      url: `ws://${peer.host}:${peer.port}`,
      lanUrl: null,
      hostDeviceId: peer.deviceId,
      peers: peers.size,
      error: '',
    })
  }

  private async ensureLocalServer(): Promise<void> {
    if (this.serverRunning) return
    if (this.bindFailed && Date.now() - this.lastBindAttemptAt < 5_000) return
    this.lastBindAttemptAt = Date.now()
    const config: ServerConfig = {
      host: '0.0.0.0',
      port: this.port,
      helloTimeout: 10_000,
      heartbeatInterval: HEARTBEAT_INTERVAL,
      deviceTimeout: DEVICE_TIMEOUT,
      maxConnections: 1_000,
      ...(this.options.webDir ? { webDir: this.options.webDir } : {}),
    }
    const server = new SignalingServer(config)
    try {
      await server.start()
      this.server = server
      this.serverRunning = true
      this.bindFailed = false
    } catch {
      // 端口已被外部信令服务（或另一实例）占用：不重复绑定，连接已有服务即可。
      console.warn(`[orangedesk] 内嵌信令端口 ${this.port} 绑定失败（已被占用），改用已有服务`)
      this.bindFailed = true
      this.server = null
      this.serverRunning = false
    }
  }

  private async stopServer(): Promise<void> {
    if (!this.server) {
      this.serverRunning = false
      return
    }
    const server = this.server
    this.server = null
    this.serverRunning = false
    try {
      await server.stop()
    } catch {
      // 关闭失败时下次绑定会按端口占用处理，不阻断选举切换。
    }
  }

  private publish(next: EmbeddedSignalingStatus): void {
    if (JSON.stringify(next) === JSON.stringify(this.status)) return
    this.status = next
    this.options.onStatusChanged?.(next)
  }
}
