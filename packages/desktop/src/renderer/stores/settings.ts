import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import {
  DEFAULT_CONNECTION_CONFIG,
  DEFAULT_GROUP_ID,
  DEFAULT_QUALITY_CONFIG,
  isGroupId,
  type AdaptiveQualityConfig,
  type ConnectionConfig,
  type ConnectionPreference,
  type EmbeddedSignalingStatus,
  type IceTransportPolicy,
  type QualityProfile,
  type TurnServerConfig,
} from '@orange-desk/shared'
import { signaling, readSignalingUrl, SIGNALING_URL_KEY } from '../services/signaling'
import { invalidateTurnGrant } from '../services/turn-grants'
import type { DisplayBounds } from '../../preload/index'
import {
  DEFAULT_GAMEPAD_MAPPING,
  type GamepadMapping,
} from '../services/gamepad-bridge'

const CAPTURE_SOURCE_KEY = 'orangedesk.captureSource'
const CAPTURE_SOURCE_ID_KEY = 'orangedesk.captureSourceId'
const CAPTURE_BOUNDS_KEY = 'orangedesk.captureBounds'
const CAPTURE_AUDIO_KEY = 'orangedesk.captureAudio'
const CAPTURE_FPS_KEY = 'orangedesk.captureMaxFrameRate'
const PRIVACY_SCREEN_KEY = 'orangedesk.privacyScreen'
const PRIVACY_MODE_KEY = 'orangedesk.privacyMode'
const PRIVACY_IMAGE_KEY = 'orangedesk.privacyImage'
const LOCK_AFTER_SESSION_KEY = 'orangedesk.lockAfterSession'
const CONNECTION_CONFIG_KEY = 'orangedesk.connectionConfig'
const ACCESS_TOKEN_KEY = 'orangedesk.accessToken'
const GROUP_ID_KEY = 'orangedesk.groupId'
const QUALITY_CONFIG_KEY = 'orangedesk.qualityConfig'
const GAMEPAD_MAPPING_KEY = 'orangedesk.gamepadMapping'
const SIGNALING_MODE_KEY = 'orangedesk.signalingMode'

/** 信令地址来源：auto 由主进程内嵌服务与局域网发现选举，manual 手填固定地址。 */
export type SignalingMode = 'auto' | 'manual'

function readSignalingMode(): SignalingMode {
  const stored = localStorage.getItem(SIGNALING_MODE_KEY)
  if (stored === 'auto' || stored === 'manual') return stored
  // 升级兼容：旧版本已保存过地址视为手动配置，保留用户原有行为。
  return localStorage.getItem(SIGNALING_URL_KEY) ? 'manual' : 'auto'
}

/** 反序列化本地连接配置，任何异常都回退到安全的默认值。 */
function readConnectionConfig(): ConnectionConfig {
  try {
    const raw = localStorage.getItem(CONNECTION_CONFIG_KEY)
    if (!raw) return { ...DEFAULT_CONNECTION_CONFIG }
    const parsed = JSON.parse(raw) as Partial<ConnectionConfig>
    const preference: ConnectionPreference =
      parsed.preference === 'direct' || parsed.preference === 'relay' ? parsed.preference : 'auto'
    const icePolicy: IceTransportPolicy = parsed.icePolicy === 'relay' ? 'relay' : 'all'
    const turnSource = parsed.turn
    const turn: TurnServerConfig | undefined =
      turnSource && typeof turnSource.urls === 'string'
        ? {
            urls: turnSource.urls,
            ...(typeof turnSource.username === 'string' ? { username: turnSource.username } : {}),
            ...(typeof turnSource.credential === 'string' ? { credential: turnSource.credential } : {}),
          }
        : undefined
    return {
      preference,
      icePolicy,
      ...(turn && turn.urls.trim() ? { turn } : {}),
      candidatePoolSize: DEFAULT_CONNECTION_CONFIG.candidatePoolSize,
    }
  } catch {
    return { ...DEFAULT_CONNECTION_CONFIG }
  }
}

function readQuality(): AdaptiveQualityConfig {
  try {
    const raw = localStorage.getItem(QUALITY_CONFIG_KEY)
    if (!raw) return { ...DEFAULT_QUALITY_CONFIG }
    const parsed = JSON.parse(raw) as Partial<AdaptiveQualityConfig>
    const profile: QualityProfile =
      parsed.profile === 'smooth' || parsed.profile === 'sharp' || parsed.profile === 'ultra'
        ? parsed.profile
        : 'balanced'
    return { enabled: parsed.enabled !== false, profile }
  } catch {
    return { ...DEFAULT_QUALITY_CONFIG }
  }
}

function readGamepadMapping(): GamepadMapping {
  try {
    const raw = localStorage.getItem(GAMEPAD_MAPPING_KEY)
    if (!raw) return structuredClone(DEFAULT_GAMEPAD_MAPPING)
    const parsed = JSON.parse(raw) as Partial<GamepadMapping>
    return {
      enabled: parsed.enabled === true,
      buttons: { ...DEFAULT_GAMEPAD_MAPPING.buttons, ...(parsed.buttons ?? {}) },
      leftStickAsArrows: parsed.leftStickAsArrows !== false,
      rightStickAsMouse: parsed.rightStickAsMouse !== false,
    }
  } catch {
    return structuredClone(DEFAULT_GAMEPAD_MAPPING)
  }
}

function readCaptureBounds(): DisplayBounds | null {
  try {
    const raw = localStorage.getItem(CAPTURE_BOUNDS_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<DisplayBounds>
    if (
      typeof value.x === 'number' &&
      typeof value.y === 'number' &&
      typeof value.width === 'number' &&
      typeof value.height === 'number'
    ) {
      return value as DisplayBounds
    }
  } catch {
    // 损坏的设置回退到主屏坐标。
  }
  return null
}

function readGroupId(): string {
  const value = localStorage.getItem(GROUP_ID_KEY) ?? DEFAULT_GROUP_ID
  return isGroupId(value) ? value : DEFAULT_GROUP_ID
}

export const useSettingsStore = defineStore('settings', () => {
  const signalingUrl = ref(readSignalingUrl())
  const signalingMode = ref<SignalingMode>(readSignalingMode())
  /** 自动模式下主进程选举出的信令状态，供设置页展示。 */
  const embeddedStatus = ref<EmbeddedSignalingStatus | null>(null)
  /** 被控端优先共享的稳定显示器标识；为空时使用系统主屏。 */
  const captureSourceId = ref(localStorage.getItem(CAPTURE_SOURCE_ID_KEY) ?? '')
  /** 被控端是否随画面一同捕获系统声音（默认开启）。 */
  const captureAudio = ref(localStorage.getItem(CAPTURE_AUDIO_KEY) !== 'off')
  /** 采集帧率上限：60/90/120，游戏场景可放宽。 */
  const captureMaxFrameRate = ref(
    [30, 60, 90, 120].includes(Number(localStorage.getItem(CAPTURE_FPS_KEY)))
      ? Number(localStorage.getItem(CAPTURE_FPS_KEY))
      : 60,
  )
  /** 兼容旧版本的屏幕名称设置。 */
  const captureSourceName = ref(localStorage.getItem(CAPTURE_SOURCE_KEY) ?? '')
  /** 被控端会话期间是否自动开启隐私屏（默认开启）。 */
  const privacyScreen = ref(localStorage.getItem(PRIVACY_SCREEN_KEY) !== 'off')
  /** 防窥模式：screensaver=隐私屏保（遮挡页，远端不受影响）/ screenoff=关闭显示屏。 */
  const privacyMode = ref<'screensaver' | 'screenoff'>(
    localStorage.getItem(PRIVACY_MODE_KEY) === 'screenoff' ? 'screenoff' : 'screensaver',
  )
  /** 自定义屏保图片的本地路径（空串使用内置屏保页）。 */
  const privacyImage = ref(localStorage.getItem(PRIVACY_IMAGE_KEY) ?? '')

  // 断开后锁定被控端（对标 UU「断开后锁定远端」）：默认关闭，显式开启才落盘。
  const lockAfterSession = ref(localStorage.getItem(LOCK_AFTER_SESSION_KEY) === 'on')
  /** 所选屏幕在虚拟桌面中的边界，用于负坐标副屏的输入换算。 */
  const captureBounds = ref<DisplayBounds | null>(readCaptureBounds())
  /** 连接策略与 ICE/TURN 配置。 */
  const connection = ref<ConnectionConfig>(readConnectionConfig())
  /** 信令服务共享接入令牌；服务端未启用认证时留空即可。 */
  const accessToken = ref(localStorage.getItem(ACCESS_TOKEN_KEY) ?? '')
  /** 设备组标识；只有同组设备可以互相发现。 */
  const groupId = ref(readGroupId())
  /** 自适应画质配置。 */
  const quality = ref<AdaptiveQualityConfig>(readQuality())
  /** 手柄键位映射配置。 */
  const gamepad = ref<GamepadMapping>(readGamepadMapping())
  /** 批量应用服务凭据时抑制重复的自动重连。 */
  let suppressReconnect = false

  watch(signalingUrl, (next) => {
    const url = next.trim()
    if (!/^wss?:\/\//.test(url)) return
    // 自动模式的地址由主进程选举，不落盘，避免覆盖手动配置。
    if (signalingMode.value === 'manual') localStorage.setItem(SIGNALING_URL_KEY, url)
    // TURN 临时凭据按服务地址签发，换服后必须重新获取。
    invalidateTurnGrant()
    signaling.setServerUrl(url)
  })

  watch(signalingMode, (next) => {
    localStorage.setItem(SIGNALING_MODE_KEY, next)
    if (next === 'auto') void initAutoSignaling()
  })

  let autoSignalingStarted = false

  /** 自动模式：拉取并订阅主进程内嵌信令的选举结果，地址变化时跟随切换。 */
  function initAutoSignaling(): void {
    if (autoSignalingStarted || signalingMode.value !== 'auto') return
    autoSignalingStarted = true
    const api = window.orangedesk?.signaling
    if (!api) return
    const apply = (status: EmbeddedSignalingStatus): void => {
      embeddedStatus.value = status
      if (signalingMode.value === 'auto' && status.url && status.url !== signalingUrl.value) {
        signalingUrl.value = status.url
      }
    }
    void api.getStatus().then(apply).catch(() => undefined)
    api.onAutoUrl(apply)
  }

  watch(captureSourceId, (id) => {
    if (id) localStorage.setItem(CAPTURE_SOURCE_ID_KEY, id)
    else localStorage.removeItem(CAPTURE_SOURCE_ID_KEY)
  })

  watch(captureSourceName, (name) => {
    if (name) localStorage.setItem(CAPTURE_SOURCE_KEY, name)
    else localStorage.removeItem(CAPTURE_SOURCE_KEY)
  })

  watch(captureAudio, (on) => {
    if (on) localStorage.removeItem(CAPTURE_AUDIO_KEY)
    else localStorage.setItem(CAPTURE_AUDIO_KEY, 'off')
  })

  watch(captureMaxFrameRate, (fps) => {
    localStorage.setItem(CAPTURE_FPS_KEY, String(fps))
  })

  watch(privacyScreen, (on) => {
    if (on) localStorage.removeItem(PRIVACY_SCREEN_KEY)
    else localStorage.setItem(PRIVACY_SCREEN_KEY, 'off')
  })

  watch(privacyMode, (mode) => {
    if (mode === 'screenoff') localStorage.setItem(PRIVACY_MODE_KEY, 'screenoff')
    else localStorage.removeItem(PRIVACY_MODE_KEY)
  })

  watch(privacyImage, (path) => {
    if (path) localStorage.setItem(PRIVACY_IMAGE_KEY, path)
    else localStorage.removeItem(PRIVACY_IMAGE_KEY)
  })

  watch(lockAfterSession, (on) => {
    if (on) localStorage.setItem(LOCK_AFTER_SESSION_KEY, 'on')
    else localStorage.removeItem(LOCK_AFTER_SESSION_KEY)
  })

  watch(captureBounds, (bounds) => {
    if (bounds) localStorage.setItem(CAPTURE_BOUNDS_KEY, JSON.stringify(bounds))
    else localStorage.removeItem(CAPTURE_BOUNDS_KEY)
  })

  watch(
    connection,
    (next) => {
      localStorage.setItem(CONNECTION_CONFIG_KEY, JSON.stringify(next))
    },
    { deep: true },
  )

  watch(
    accessToken,
    (next) => {
      const value = next.trim()
      if (value) localStorage.setItem(ACCESS_TOKEN_KEY, value)
      else localStorage.removeItem(ACCESS_TOKEN_KEY)
      // TURN 临时凭据的签发同样依赖接入令牌。
      invalidateTurnGrant()
      // 凭据变化需要重新注册才能生效。
      if (!suppressReconnect) signaling.reconnect()
    },
    { flush: 'sync' },
  )

  watch(
    groupId,
    (next) => {
      const value = isGroupId(next) ? next : DEFAULT_GROUP_ID
      localStorage.setItem(GROUP_ID_KEY, value)
      if (!suppressReconnect) signaling.reconnect()
    },
    { flush: 'sync' },
  )

  /** 一次性应用接入令牌与设备组，只触发一次重连。 */
  function applyServerCredentials(token: string, group: string): void {
    suppressReconnect = true
    accessToken.value = token.trim()
    groupId.value = isGroupId(group) ? group : DEFAULT_GROUP_ID
    suppressReconnect = false
    signaling.reconnect()
  }

  watch(quality, (next) => {
    localStorage.setItem(QUALITY_CONFIG_KEY, JSON.stringify(next))
  }, { deep: true })

  watch(gamepad, (next) => {
    localStorage.setItem(GAMEPAD_MAPPING_KEY, JSON.stringify(next))
  }, { deep: true })

  function resetServerUrl(): void {
    signalingMode.value = 'auto'
    void initAutoSignaling()
  }

  function setCaptureSource(name: string, displayId = '', bounds?: DisplayBounds | null): void {
    captureSourceName.value = name
    captureSourceId.value = displayId
    captureBounds.value = bounds ?? null
  }

  function resetConnection(): void {
    connection.value = { ...DEFAULT_CONNECTION_CONFIG }
  }

  return {
    signalingUrl,
    signalingMode,
    embeddedStatus,
    initAutoSignaling,
    captureSourceName,
    captureSourceId,
    captureAudio,
    captureMaxFrameRate,
    captureBounds,
    privacyScreen,
    privacyMode,
    privacyImage,
    lockAfterSession,
    connection,
    accessToken,
    groupId,
    quality,
    gamepad,
    resetServerUrl,
    setCaptureSource,
    resetConnection,
    applyServerCredentials,
  }
})
