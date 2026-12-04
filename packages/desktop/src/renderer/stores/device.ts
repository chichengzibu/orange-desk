import { defineStore } from 'pinia'
import { ref } from 'vue'
import type {
  DeviceInfo,
  HelloPayload,
  LocalDevice,
  Platform,
  TrustedDeviceSummary,
} from '@orange-desk/shared'
import { signaling } from '../services/signaling'
import type { ConnectionStatus } from '../services/signaling-client'
import { useSettingsStore } from './settings'

/** 构造注册消息；配对码只在本地使用，绝不发送。 */
function helloPayload(local: LocalDevice): HelloPayload {
  const { pairingCode: _pairingCode, ...info } = local
  const settings = useSettingsStore()
  const token = settings.accessToken.trim()
  return {
    device: info,
    ...(token ? { token } : {}),
    groupId: settings.groupId,
  }
}

export const useDeviceStore = defineStore('device', () => {
  const local = ref<LocalDevice | null>(null)
  const devices = ref<DeviceInfo[]>([])
  /** 已记住的设备；即使当前离线也保留在列表中。 */
  const trusted = ref<TrustedDeviceSummary[]>([])
  const status = ref<ConnectionStatus>('disconnected')
  let handlersAttached = false

  /** 在线设备优先，离线时用已记住的设备信息补齐，保证“添加一次长期可见”。 */
  function mergeDevices(online: DeviceInfo[]): void {
    const byId = new Map(online.map((device) => [device.id, device]))
    const merged = [...online]
    for (const remembered of trusted.value) {
      if (byId.has(remembered.id) || remembered.id === local.value?.id) continue
      const platform: Platform = (
        ['windows', 'macos', 'linux', 'harmonyos'].includes(remembered.platform)
          ? remembered.platform
          : 'unknown'
      ) as Platform
      merged.push({
        id: remembered.id,
        name: remembered.name,
        platform,
        arch: 'unknown',
        appVersion: '',
        status: 'offline',
        lastSeenAt: remembered.lastConnectedAt,
        capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
      })
    }
    devices.value = merged
      .filter((device) => device.id !== local.value?.id)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  async function refreshTrusted(): Promise<void> {
    if (!window.orangedesk.trusted) return
    trusted.value = await window.orangedesk.trusted.list()
    mergeDevices(devices.value.filter((device) => device.status === 'online'))
  }

  function attachHandlers(): void {
    if (handlersAttached) return
    handlersAttached = true

    signaling.on('device-list', (message) => {
      mergeDevices(message.payload.devices)
    })

    signaling.on('device-update', (message) => {
      const { deviceId, status: deviceStatus, device } = message.payload
      const online = devices.value.filter(
        (item) => item.id !== deviceId && item.status === 'online',
      )
      if (deviceStatus === 'online' && device && device.id !== local.value?.id) {
        online.push(device)
      }
      mergeDevices(online)
    })
  }

  async function loadLocal(): Promise<LocalDevice> {
    local.value = await window.orangedesk.device.getLocal()
    return local.value
  }

  /** 能力位变化（如启用无人值守）后重新读取身份并向服务端重新注册。 */
  async function refreshIdentity(): Promise<void> {
    await loadLocal()
    if (signaling.isConnected && local.value) {
      signaling.send('hello', helloPayload(local.value))
    }
  }

  /** 加载本机身份并连接信令服务。 */
  async function start(): Promise<void> {
    await loadLocal()
    await refreshTrusted()
    attachHandlers()

    signaling.onStatusChange((next) => {
      status.value = next
      if (next === 'connected' && local.value) {
        signaling.send('hello', helloPayload(local.value))
      }
    })
    signaling.connect()
  }

  async function rename(name: string): Promise<void> {
    local.value = await window.orangedesk.device.rename(name)
    if (signaling.isConnected && local.value) {
      signaling.send('hello', helloPayload(local.value))
    }
  }

  async function regeneratePairingCode(): Promise<void> {
    local.value = await window.orangedesk.device.regeneratePairingCode()
  }

  function findDevice(id: string): DeviceInfo | null {
    return devices.value.find((device) => device.id === id) ?? null
  }

  return {
    local,
    devices,
    trusted,
    status,
    start,
    loadLocal,
    refreshTrusted,
    refreshIdentity,
    rename,
    regeneratePairingCode,
    findDevice,
  }
})
