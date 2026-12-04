import type { WebSocket } from 'ws'
import { DEFAULT_GROUP_ID, DEVICE_TIMEOUT, type DeviceInfo } from '@orange-desk/shared'

interface RegisteredDevice {
  info: DeviceInfo
  socket: WebSocket
  groupId: string
}

/** 心跳超时被清理的设备及其所属设备组。 */
export interface StaleDevice {
  info: DeviceInfo
  groupId: string
}

/** 维护当前在线设备与其 WebSocket 连接的映射。 */
export class DeviceRegistry {
  private readonly devices = new Map<string, RegisteredDevice>()

  register(info: DeviceInfo, socket: WebSocket, groupId = DEFAULT_GROUP_ID): void {
    const previous = this.devices.get(info.id)
    if (previous && previous.socket !== socket) {
      previous.socket.close(4001, '设备已在其他连接上注册')
    }
    this.devices.set(info.id, { info: { ...info, status: 'online' }, socket, groupId })
  }

  unregister(deviceId: string): DeviceInfo | null {
    const entry = this.devices.get(deviceId)
    if (!entry) return null
    this.devices.delete(deviceId)
    return entry.info
  }

  getEntry(deviceId: string): RegisteredDevice | undefined {
    return this.devices.get(deviceId)
  }

  getGroup(deviceId: string): string | null {
    return this.devices.get(deviceId)?.groupId ?? null
  }

  getInfo(deviceId: string): DeviceInfo | null {
    return this.devices.get(deviceId)?.info ?? null
  }

  /** 传入 groupId 时只返回同组设备，实现设备发现隔离。 */
  list(groupId?: string): DeviceInfo[] {
    const result: DeviceInfo[] = []
    for (const entry of this.devices.values()) {
      if (groupId === undefined || entry.groupId === groupId) result.push({ ...entry.info })
    }
    return result
  }

  get size(): number {
    return this.devices.size
  }

  /** 收到心跳时刷新设备活跃时间。 */
  touch(deviceId: string): void {
    const entry = this.devices.get(deviceId)
    if (entry) entry.info.lastSeenAt = Date.now()
  }

  /** 清理超过超时时间未心跳的设备，返回被清理的设备信息。 */
  sweepStale(now = Date.now()): StaleDevice[] {
    const stale: StaleDevice[] = []
    for (const [id, entry] of this.devices) {
      if (now - entry.info.lastSeenAt > DEVICE_TIMEOUT) {
        entry.socket.close(4002, '心跳超时')
        this.devices.delete(id)
        stale.push({ info: entry.info, groupId: entry.groupId })
      }
    }
    return stale
  }
}
