import { createSocket, type Socket } from 'node:dgram'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import {
  SIGNALING_DISCOVERY_INTERVAL,
  SIGNALING_DISCOVERY_MAGIC,
  SIGNALING_DISCOVERY_PORT,
  SIGNALING_DISCOVERY_TTL,
} from '@orange-desk/shared'

/** 局域网发现广播的内容：宣告本机正在提供信令服务。 */
export interface DiscoveryAnnouncement {
  deviceId: string
  /** 本机局域网 IPv4，供对端连接。 */
  host: string
  /** 信令服务端口。 */
  port: number
  /** 广播发出时刻（毫秒）。 */
  ts: number
}

export interface DiscoveredPeer {
  deviceId: string
  host: string
  port: number
  /** 首次收到该对端广播的时刻，用于选举防抖（需持续出现才切换主机）。 */
  firstSeenAt: number
  lastSeenAt: number
}

export function encodeAnnouncement(announcement: DiscoveryAnnouncement): Buffer {
  return Buffer.from(
    JSON.stringify({ magic: SIGNALING_DISCOVERY_MAGIC, ...announcement }),
    'utf8',
  )
}

/** 解析发现广播；标识不符、字段缺失或类型错误时返回 null。 */
export function decodeAnnouncement(data: Buffer): DiscoveryAnnouncement | null {
  try {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>
    if (parsed.magic !== SIGNALING_DISCOVERY_MAGIC) return null
    if (typeof parsed.deviceId !== 'string' || !parsed.deviceId) return null
    if (typeof parsed.host !== 'string' || !parsed.host) return null
    if (typeof parsed.port !== 'number' || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null
    }
    return {
      deviceId: parsed.deviceId,
      host: parsed.host,
      port: parsed.port,
      ts: typeof parsed.ts === 'number' ? parsed.ts : 0,
    }
  } catch {
    return null
  }
}

/** 虚拟/热点/容器网卡特征：宣告这类地址对端根本路由不到（曾误选热点 192.168.137.1）。 */
const VIRTUAL_INTERFACE_PATTERN =
  /virtual|vmware|virtualbox|hyper-v|vethernet|wsl|docker|tap|vpn|bluetooth|wi-?fi direct|microsoft|tailscale|zerotier|loopback/i

function isVirtualInterface(name: string, address: string): boolean {
  if (VIRTUAL_INTERFACE_PATTERN.test(name)) return true
  // Windows 移动热点虚拟网卡固定在 192.168.137.0/24，局域网设备不在该网段。
  if (address.startsWith('192.168.137.')) return true
  return false
}

/**
 * 选取最适合宣告的局域网 IPv4：排除回环、链路本地与虚拟网卡，
 * 真实局域网（192.168/10）优先，其次其他私有网段，最后任意地址。
 */
export function pickLanAddress(
  interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces(),
): string | null {
  const physical: string[] = []
  const fallback: string[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      if (entry.family !== 'IPv4' && (entry.family as unknown) !== 4) continue
      if (entry.address.startsWith('169.254.')) continue
      if (isVirtualInterface(name, entry.address)) fallback.push(entry.address)
      else physical.push(entry.address)
    }
  }
  const isLan = (address: string): boolean =>
    address.startsWith('192.168.') || address.startsWith('10.')
  const isPrivate = (address: string): boolean =>
    isLan(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  return (
    physical.find(isLan) ?? physical.find(isPrivate) ?? physical[0] ?? fallback[0] ?? null
  )
}

/**
 * 信令主机选举：本机与未过期对端中设备标识字典序最小者当主机。
 * 所有实例使用同一规则，收敛到唯一主机；主机离线后自动改选下一位。
 */
export function electHost(
  selfId: string,
  peers: ReadonlyMap<string, DiscoveredPeer>,
  now = Date.now(),
): string {
  let winner = selfId
  for (const peer of peers.values()) {
    if (now - peer.lastSeenAt > SIGNALING_DISCOVERY_TTL) continue
    if (peer.deviceId < winner) winner = peer.deviceId
  }
  return winner
}

export interface LanDiscoveryOptions {
  deviceId: string
  /** 信令服务端口，随广播一同宣告。 */
  port: number
  /** 动态获取本机局域网地址（地址变化时广播内容随之更新）。 */
  getLanAddress: () => string | null
  /** 监听发现广播的 UDP 端口，缺省 7481。 */
  discoveryPort?: number
  /** 发送发现广播的目标端口，缺省与监听端口相同；同机多实例测试可分离。 */
  announcePort?: number
  /** 广播目标地址，默认 255.255.255.255；测试可用 127.0.0.1。 */
  broadcastAddress?: string
  announceIntervalMs?: number
  onPeersChanged?: () => void
}

/** UDP 广播发现：周期宣告自身信令地址，并收集局域网内其他实例。 */
export class LanDiscovery {
  private socket: Socket | null = null
  private readonly peers = new Map<string, DiscoveredPeer>()
  private announceTimer: NodeJS.Timeout | null = null
  private pruneTimer: NodeJS.Timeout | null = null
  private readonly discoveryPort: number
  private readonly announcePort: number
  private readonly broadcastAddress: string
  private readonly announceIntervalMs: number

  constructor(private readonly options: LanDiscoveryOptions) {
    this.discoveryPort = options.discoveryPort ?? SIGNALING_DISCOVERY_PORT
    this.announcePort = options.announcePort ?? this.discoveryPort
    this.broadcastAddress = options.broadcastAddress ?? '255.255.255.255'
    this.announceIntervalMs = options.announceIntervalMs ?? SIGNALING_DISCOVERY_INTERVAL
  }

  /** 绑定发现端口并开始广播；端口被占用时返回 false（不抛错）。 */
  start(): Promise<boolean> {
    if (this.socket) return Promise.resolve(true)
    const socket = createSocket('udp4')
    this.socket = socket
    socket.on('message', (data) => this.handleMessage(data))
    socket.on('error', () => {
      // 发现是增强能力：单次发送/接收错误不影响信令服务本身。
    })
    return new Promise((resolve) => {
      socket.once('error', () => resolve(false))
      socket.bind(this.discoveryPort, () => {
        socket.setBroadcast(true)
        this.announce()
        this.announceTimer = setInterval(() => this.announce(), this.announceIntervalMs)
        this.pruneTimer = setInterval(() => this.prune(), 1_000)
        resolve(true)
      })
    })
  }

  stop(): void {
    if (this.announceTimer) clearInterval(this.announceTimer)
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.announceTimer = null
    this.pruneTimer = null
    this.socket?.close()
    this.socket = null
    this.peers.clear()
  }

  getPeers(): ReadonlyMap<string, DiscoveredPeer> {
    return this.peers
  }

  announce(): void {
    if (!this.socket) return
    const host = this.options.getLanAddress()
    if (!host) return
    const payload = encodeAnnouncement({
      deviceId: this.options.deviceId,
      host,
      port: this.options.port,
      ts: Date.now(),
    })
    this.socket.send(payload, 0, payload.length, this.announcePort, this.broadcastAddress)
  }

  private handleMessage(data: Buffer): void {
    const announcement = decodeAnnouncement(data)
    if (!announcement || announcement.deviceId === this.options.deviceId) return
    const existing = this.peers.get(announcement.deviceId)
    if (
      existing &&
      existing.host === announcement.host &&
      existing.port === announcement.port &&
      Date.now() - existing.lastSeenAt < 500
    ) {
      return
    }
    this.peers.set(announcement.deviceId, {
      deviceId: announcement.deviceId,
      host: announcement.host,
      port: announcement.port,
      firstSeenAt: existing?.firstSeenAt ?? Date.now(),
      lastSeenAt: Date.now(),
    })
    this.options.onPeersChanged?.()
  }

  private prune(): void {
    const now = Date.now()
    let changed = false
    for (const [deviceId, peer] of this.peers) {
      if (now - peer.lastSeenAt > SIGNALING_DISCOVERY_TTL) {
        this.peers.delete(deviceId)
        changed = true
      }
    }
    if (changed) this.options.onPeersChanged?.()
  }
}
