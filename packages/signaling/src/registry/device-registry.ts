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

/** 设备离线后保留的唤醒信息，供远程开机（WOL）查询。 */
export interface OfflineWakeRecord {
  mac: string
  groupId: string
  seenAt: number
}

/** 唤醒记录的有效期：MAC 属硬件地址短期内稳定，过旧的记录不再用于唤醒。 */
const OFFLINE_WAKE_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 维护当前在线设备与其 WebSocket 连接的映射。 */
export class DeviceRegistry {
  private readonly devices = new Map<string, RegisteredDevice>()
  /** 设备上下线都会刷新该表，保证设备离线后仍能查到其 MAC。 */
  private readonly wakeRecords = new Map<string, OfflineWakeRecord>()

  register(info: DeviceInfo, socket: WebSocket, groupId = DEFAULT_GROUP_ID): void {
    const previous = this.devices.get(info.id)
    if (previous && previous.socket !== socket) {
      previous.socket.close(4001, '设备已在其他连接上注册')
    }
    if (info.wolMac) this.wakeRecords.set(info.id, { mac: info.wolMac, groupId, seenAt: Date.now() })
    this.devices.set(info.id, { info: { ...info, status: 'online' }, socket, groupId })
  }

  unregister(deviceId: string): DeviceInfo | null {
    const entry = this.devices.get(deviceId)
    if (!entry) return null
    if (entry.info.wolMac) {
      this.wakeRecords.set(deviceId, {
        mac: entry.info.wolMac,
        groupId: entry.groupId,
        seenAt: Date.now(),
      })
    }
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

  /** 查询设备最近一次登记的唤醒 MAC；在线设备优先取实时上报值。 */
  getWakeRecord(deviceId: string): OfflineWakeRecord | null {
    const entry = this.devices.get(deviceId)
    if (entry?.info.wolMac) {
      return { mac: entry.info.wolMac, groupId: entry.groupId, seenAt: Date.now() }
    }
    const record = this.wakeRecords.get(deviceId) ?? null
    if (record && Date.now() - record.seenAt > OFFLINE_WAKE_TTL_MS) {
      this.wakeRecords.delete(deviceId)
      return null
    }
    return record
  }

  /** 清理超过超时时间未心跳的设备，返回被清理的设备信息。 */
  sweepStale(now = Date.now()): StaleDevice[] {
    const stale: StaleDevice[] = []
    for (const [id, entry] of this.devices) {
      if (now - entry.info.lastSeenAt > DEVICE_TIMEOUT) {
        entry.socket.close(4002, '心跳超时')
        if (entry.info.wolMac) {
          this.wakeRecords.set(id, {
            mac: entry.info.wolMac,
            groupId: entry.groupId,
            seenAt: now,
          })
        }
        this.devices.delete(id)
        stale.push({ info: entry.info, groupId: entry.groupId })
      }
    }
    for (const [id, record] of this.wakeRecords) {
      if (now - record.seenAt > OFFLINE_WAKE_TTL_MS) this.wakeRecords.delete(id)
    }
    return stale
  }
}
