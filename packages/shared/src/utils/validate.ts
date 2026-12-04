import { ACCESS_MIN_SECRET_LENGTH } from '../constants.js'
import {
  PROTOCOL_VERSION,
  type Envelope,
  type Message,
  type MessageType,
} from '../protocol/message.js'

const MESSAGE_TYPES: readonly MessageType[] = [
  'hello',
  'hello-ack',
  'device-list',
  'device-update',
  'session-invite',
  'session-accept',
  'session-reject',
  'session-cancel',
  'session-end',
  'session-key',
  'signal-offer',
  'signal-answer',
  'signal-ice',
  'path-upgrade',
  'relay-start',
  'relay-stop',
  'relay-data',
  'relay-frame',
  'wol-request',
  'wol-notify',
  'wol-status',
  'wol-result',
  'error',
  'ping',
  'pong',
]

/** 判断是否为普通对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验并解析信令消息；格式不合法时返回 null。 */
export function parseMessage(raw: string): Message | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }

  if (!isRecord(value)) return null
  if (value.v !== PROTOCOL_VERSION) return null
  if (typeof value.id !== 'string' || value.id.length === 0) return null
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return null
  if (typeof value.type !== 'string' || !MESSAGE_TYPES.includes(value.type as MessageType)) {
    return null
  }
  if (!isRecord(value.payload)) return null
  if (value.from !== undefined && typeof value.from !== 'string') return null
  if (value.to !== undefined && typeof value.to !== 'string') return null

  const envelope = value as unknown as Envelope
  return envelope as Message
}

/** 判断是否为六位数字配对码。 */
export function isPairingCode(value: unknown): value is string {
  return typeof value === 'string' && /^\d{6}$/.test(value)
}

/** 判断设备名是否合法（1-32 个非空白字符）。 */
export function isDeviceName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 32
}

/** 判断设备组标识是否合法（字母、数字、下划线、连字符，1-64 位）。 */
export function isGroupId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

/** 判断无人值守口令长度是否合法。 */
export function isAccessSecret(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= ACCESS_MIN_SECRET_LENGTH &&
    value.length <= 128
  )
}

/** HMAC-SHA256 证明为 32 字节 base64，长度 44 且末尾带一个等号。 */
export function isAccessProof(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)
}

/** 无人值守模式下配对码必须为空，避免混入人工凭据。 */
export function isEmptyPairingCode(value: unknown): boolean {
  return value === ''
}
