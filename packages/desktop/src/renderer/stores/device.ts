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
import { t } from '@/i18n'
import { useSettingsStore } from './settings'

const DEVICE_NOTES_KEY = 'orangedesk.deviceNotes'

/** 读取本机保存的设备备注（设备 ID → 备注文本）；异常时回退为空表。 */
function readDeviceNotes(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DEVICE_NOTES_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) result[key] = value.trim()
    }
    return result
  } catch {
    return {}
  }
}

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
  /** 远程开机结果提示，由 App.vue 渲染，自动消失。 */
  const wakeNotice = ref('')
  /** 设备备注（对标 UU 设备备注）：按设备 ID 保存在本机，不上传、不同步。 */
  const deviceNotes = ref<Record<string, string>>(readDeviceNotes())
  let wakeNoticeTimer: number | null = null
  let handlersAttached = false

  function showWakeNotice(text: string): void {
    wakeNotice.value = text
    if (wakeNoticeTimer !== null) window.clearTimeout(wakeNoticeTimer)
    wakeNoticeTimer = window.setTimeout(() => {
      wakeNotice.value = ''
      wakeNoticeTimer = null
    }, 6_000)
  }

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
        ...(remembered.wolMac ? { wolMac: remembered.wolMac } : {}),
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
      void syncWakeMacs(message.payload.devices)
    })

    signaling.on('device-update', (message) => {
      const { deviceId, status: deviceStatus, device } = message.payload
      const online = devices.value.filter(
        (item) => item.id !== deviceId && item.status === 'online',
      )
      if (deviceStatus === 'online' && device && device.id !== local.value?.id) {
        online.push(device)
        if (device.wolMac) void window.orangedesk.trusted?.setWakeMac(device.id, device.wolMac)
      }
      mergeDevices(online)
    })

    // 同组在线客户端代发魔术包后，服务端把结果转回这里。
    signaling.on('wol-result', (message) => {
      const target = devices.value.find((item) => item.id === message.payload.targetId)
      const name = target?.name ?? message.payload.targetId
      if (message.payload.ok) {
        showWakeNotice(t('deviceList.wolSent', { name }))
      } else {
        showWakeNotice(t('deviceList.wolFailed', { name }))
      }
    })

    // 服务端把别的控制端的唤醒请求广播过来：本机在局域网内代发魔术包。
    signaling.on('wol-notify', (message) => {
      const { mac, requesterId, targetId } = message.payload
      void window.orangedesk.wol
        ?.send(mac)
        .then((result) => {
          signaling.send('wol-status', {
            targetId,
            requesterId,
            ok: result.ok,
            ...(result.via.length ? { via: result.via } : {}),
          })
        })
        .catch(() => {
          signaling.send('wol-status', {
            targetId,
            requesterId,
            ok: false,
            reason: 'send-failed',
          })
        })
    })
  }

  /** 在线设备列表里带的唤醒 MAC 顺手刷新到本地 trusted 记录。 */
  async function syncWakeMacs(online: DeviceInfo[]): Promise<void> {
    for (const device of online) {
      if (device.wolMac && trusted.value.some((item) => item.id === device.id)) {
        void window.orangedesk.trusted?.setWakeMac(device.id, device.wolMac)
      }
    }
  }

  /** 设备能否远程开机：离线且本机存有它的唤醒 MAC。 */
  function canWake(device: DeviceInfo): boolean {
    return (
      device.status === 'online' ||
      Boolean(device.wolMac || trusted.value.find((item) => item.id === device.id)?.wolMac)
    )
  }

  /** 请求唤醒一台离线设备；同组在线客户端会在局域网内代发魔术包。 */
  async function requestWake(device: DeviceInfo): Promise<void> {
    if (device.status === 'online' || !signaling.isConnected) return
    showWakeNotice(t('deviceList.wolPending', { name: device.name }))
    try {
      signaling.send('wol-request', { targetId: device.id })
    } catch {
      showWakeNotice(t('deviceList.wolFailed', { name: device.name }))
    }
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
      // 诊断：记录每次连接状态切换与关闭码，定位“连接一会又断开”。
      window.orangedesk.signaling?.diag?.(
        `status=${next} url=${useSettingsStore().signalingUrl}` +
          (next === 'disconnected' && signaling.lastCloseInfo
            ? ` close=${signaling.lastCloseInfo.code} reason=${signaling.lastCloseInfo.reason || '-'}`
            : ''),
      )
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

  /** 保存设备备注；空白备注视为删除。 */
  function setDeviceNote(id: string, note: string): void {
    const trimmed = note.trim()
    const next = { ...deviceNotes.value }
    if (trimmed) next[id] = trimmed
    else delete next[id]
    deviceNotes.value = next
    try {
      localStorage.setItem(DEVICE_NOTES_KEY, JSON.stringify(next))
    } catch {
      // 存储写失败只影响本次会话的备注显示，不打断操作。
    }
  }

  return {
    local,
    devices,
    trusted,
    status,
    wakeNotice,
    deviceNotes,
    start,
    loadLocal,
    refreshTrusted,
    refreshIdentity,
    rename,
    regeneratePairingCode,
    findDevice,
    setDeviceNote,
    canWake,
    requestWake,
  }
})
