import type { DeviceCapabilities } from './device.js'
import type { AccessMode } from './access.js'

/** 当前设备在会话中的角色。 */
export type SessionRole = 'controller' | 'host'

/** 会话生命周期状态。 */
export type SessionState =
  | 'idle'
  | 'inviting'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'

/** 会话邀请载荷。 */
export interface SessionInvitePayload {
  sessionId: string
  hostId: string
  controllerId: string
  /** 凭据模式；缺省视为 pairing，兼容旧版客户端。 */
  accessMode?: AccessMode
  /** pairing 模式的六位配对码；unattended 模式下为空串。 */
  pairingCode: string
  /** unattended / trusted 模式下与本次会话绑定的 HMAC-SHA256 证明（base64）。 */
  accessProof?: string
  capabilities: DeviceCapabilities
}

/** 已建立的会话描述。 */
export interface SessionInfo {
  id: string
  hostId: string
  controllerId: string
  createdAt: number
  state: SessionState
}

/** 鼠标按键。 */
export type MouseButton = 'left' | 'right' | 'middle'

/** 键盘修饰键位掩码：Shift=1, Ctrl=2, Alt=4, Meta=8。 */
export const Modifier = {
  Shift: 1,
  Ctrl: 2,
  Alt: 4,
  Meta: 8,
} as const

/** 通过数据通道下发的输入事件。坐标使用逻辑屏幕像素。 */
export type InputEvent =
  | { type: 'mouse-move'; x: number; y: number; screenWidth: number; screenHeight: number }
  | {
      type: 'mouse-down'
      button: MouseButton
      x: number
      y: number
      screenWidth: number
      screenHeight: number
    }
  | {
      type: 'mouse-up'
      button: MouseButton
      x: number
      y: number
      screenWidth: number
      screenHeight: number
    }
  | { type: 'mouse-wheel'; deltaX: number; deltaY: number; x: number; y: number }
  /** 相对位移（鼠标锁定/游戏模式）：不依赖绝对坐标，按帧增量移动远端光标。 */
  | { type: 'mouse-move-relative'; deltaX: number; deltaY: number }
  | { type: 'key-down'; key: string; code: string; modifiers: number }
  | { type: 'key-up'; key: string; code: string; modifiers: number }
  | { type: 'text'; text: string }

/** 中继模式下传输的视频帧（P2P 直连失败时启用）。 */
export interface RelayFrame {
  sessionId: string
  width: number
  height: number
  timestamp: number
  encoding: 'jpeg'
  /** base64 编码的 JPEG 数据，确保可通过 JSON 信令通道传输。 */
  data: string
  /**
   * true 时该帧经端到端加密数据通道（relay-data 的 sealed 信封）发送，
   * 信令服务器只看到密文；仅在加密未就绪时走明文 relay-frame 兜底。
   */
  encrypted?: boolean
}
