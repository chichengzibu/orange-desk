import type { DataChannelMessage } from '../domain/data-channel.js'
import type { DeviceInfo, DeviceStatus } from '../domain/device.js'
import type { RelayFrame, SessionInvitePayload } from '../domain/session.js'
import { generateId } from '../utils/id.js'

/** 协议版本，不兼容变更时递增。 */
export const PROTOCOL_VERSION = 1

/** 所有信令消息类型。 */
export type MessageType =
  | 'hello'
  | 'hello-ack'
  | 'device-list'
  | 'device-update'
  | 'session-invite'
  | 'session-accept'
  | 'session-reject'
  | 'session-cancel'
  | 'session-end'
  | 'session-key'
  | 'signal-offer'
  | 'signal-answer'
  | 'signal-ice'
  | 'path-upgrade'
  | 'relay-start'
  | 'relay-stop'
  | 'relay-data'
  | 'relay-frame'
  | 'wol-request'
  | 'wol-notify'
  | 'wol-status'
  | 'wol-result'
  | 'error'
  | 'ping'
  | 'pong'

/** 业务错误码。 */
export enum ErrorCode {
  BadRequest = 1000,
  Unauthorized = 1001,
  DeviceNotFound = 1002,
  DeviceOffline = 1003,
  SessionNotFound = 1004,
  SessionConflict = 1005,
  PairingFailed = 1006,
  PeerUnavailable = 1007,
  RelayFailed = 1008,
  VersionMismatch = 1009,
  /** 接入令牌无效、设备组不匹配或凭据不被接受。 */
  AccessDenied = 1010,
  /** 消息或邀请触发限流。 */
  RateLimited = 1011,
  /** 凭据格式不合法（配对码 / 无人值守证明）。 */
  InvalidCredential = 1012,
  Internal = 1100,
}

export interface HelloPayload {
  device: DeviceInfo
  /** 服务端共享接入令牌；仅在服务端配置 ORANGE_ACCESS_TOKEN 后必填。 */
  token?: string
  /** 设备组标识；同组设备才能互相发现与建立会话。 */
  groupId?: string
}

export interface HelloAckPayload {
  deviceId: string
  serverTime: number
}

export interface DeviceListPayload {
  devices: DeviceInfo[]
}

export interface DeviceUpdatePayload {
  deviceId: string
  status: DeviceStatus
  device?: DeviceInfo
}

export interface SessionAcceptPayload {
  sessionId: string
}

export interface SessionRejectPayload {
  sessionId: string
  reason?: string
}

export interface SessionCancelPayload {
  sessionId: string
}

export interface SessionEndPayload {
  sessionId: string
  reason?: string
}

/** 会话密钥协商：仅交换公钥，私钥永不离开本机。 */
export interface SessionKeyPayload {
  sessionId: string
  /** ECDH P-256 SPKI 公钥，base64 编码。 */
  publicKey: string
  algorithm: 'ECDH-P256'
}

/** 路径升级阶段：准备直连 / 直连就绪 / 放弃本次尝试。 */
export type PathUpgradePhase = 'prepare' | 'ready' | 'abort'

export interface PathUpgradePayload {
  sessionId: string
  phase: PathUpgradePhase
  reason?: string
}

export interface SignalOfferPayload {
  sessionId: string
  sdp: RTCSessionDescriptionInit
}

export interface SignalAnswerPayload {
  sessionId: string
  sdp: RTCSessionDescriptionInit
}

export interface SignalIcePayload {
  sessionId: string
  candidate: RTCIceCandidateInit
}

export interface RelayStartPayload {
  sessionId: string
  /**
   * 控制端能力声明：true 时画面帧改走加密数据通道（DataChannelMessage 的
   * relay-frame 分支），中继服务器只见密文；缺省走明文 relay-frame 兼容旧客户端。
   */
  encryptedFrames?: boolean
}

export interface RelayStopPayload {
  sessionId: string
  reason?: string
}

export interface RelayDataPayload {
  sessionId: string
  targetId: string
  message: DataChannelMessage
}

export interface RelayFramePayload {
  sessionId: string
  targetId: string
  frame: RelayFrame
}

/** 控制端请求唤醒一台已注册但当前离线的设备（同设备组的在线客户端代发魔术包）。 */
export interface WolRequestPayload {
  /** 要唤醒的目标设备 id。 */
  targetId: string
}

/** 服务端在 wol-request 校验通过后，向同组在线设备下发的唤醒通知。 */
export interface WolNotifyPayload {
  /** 目标设备最近一次注册上报的 MAC（12 位小写十六进制）。 */
  mac: string
  /** 请求发起方设备 id，用于回执 wol-status。 */
  requesterId: string
  /** 目标设备 id。 */
  targetId: string
}

/** 在线客户端向服务端回报一次唤醒尝试的结果。 */
export interface WolStatusPayload {
  targetId: string
  requesterId: string
  ok: boolean
  /** 实际发送魔术包的目的地址列表（用于诊断）。 */
  via?: string[]
  reason?: string
}

/** 服务端把唤醒尝试结果回传给请求方。 */
export interface WolResultPayload {
  targetId: string
  ok: boolean
  via?: string[]
  reason?: string
}

export interface ErrorPayload {  code: ErrorCode
  message: string
  /** 关联的请求消息 id，便于客户端定位失败调用。 */
  requestId?: string
}

export interface PingPayload {
  timestamp: number
}

export interface PongPayload {
  timestamp: number
}

/** 消息类型到载荷类型的映射。 */
export interface MessagePayloadMap {
  hello: HelloPayload
  'hello-ack': HelloAckPayload
  'device-list': DeviceListPayload
  'device-update': DeviceUpdatePayload
  'session-invite': SessionInvitePayload
  'session-accept': SessionAcceptPayload
  'session-reject': SessionRejectPayload
  'session-cancel': SessionCancelPayload
  'session-end': SessionEndPayload
  'session-key': SessionKeyPayload
  'signal-offer': SignalOfferPayload
  'signal-answer': SignalAnswerPayload
  'signal-ice': SignalIcePayload
  'path-upgrade': PathUpgradePayload
  'relay-start': RelayStartPayload
  'relay-stop': RelayStopPayload
  'relay-data': RelayDataPayload
  'relay-frame': RelayFramePayload
  'wol-request': WolRequestPayload
  'wol-notify': WolNotifyPayload
  'wol-status': WolStatusPayload
  'wol-result': WolResultPayload
  error: ErrorPayload
  ping: PingPayload
  pong: PongPayload
}

/** 信令消息的统一信封。 */
export interface Envelope<TType extends MessageType = MessageType, TPayload = unknown> {
  v: number
  id: string
  type: TType
  ts: number
  from?: string
  to?: string
  payload: TPayload
}

/**
 * 类型安全的信令消息。使用分布式条件类型保留 type 与 payload 的关联，
 * 因此 `switch (message.type)` 可以正确收窄 payload 类型。
 */
export type Message<T extends MessageType = MessageType> = T extends MessageType
  ? Envelope<T, MessagePayloadMap[T]>
  : never

/** 创建一条信令消息，自动填充版本、id 与时间戳。 */
export function createMessage<T extends MessageType>(
  type: T,
  payload: MessagePayloadMap[T],
  meta: Pick<Envelope, 'from' | 'to'> = {},
): Message<T> {
  return {
    v: PROTOCOL_VERSION,
    id: generateId(),
    type,
    ts: Date.now(),
    ...meta,
    payload,
  } as Message<T>
}
