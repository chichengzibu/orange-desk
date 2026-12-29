import {
  DEFAULT_ICE_SERVERS,
  ErrorCode,
  INVITE_RESPONSE_TIMEOUT,
  P2P_CONNECT_TIMEOUT,
  P2P_UPGRADE_INTERVAL,
  P2P_UPGRADE_TIMEOUT,
  base64ToBytes,
  createAccessProof,
  deriveAccessKey,
  generateId,
  isAccessSecret,
  isPairingCode,
  isPreloginDevice,
} from '@orange-desk/shared'
import type {
  AccessMode,
  DataChannelMessage,
  DeviceInfo,
  HelloPayload,
  InputEvent,
  QualityProfile,
  RelayFrame,
  FsEntry,
  RemotePowerAction,
} from '@orange-desk/shared'
import { SignalingClient, type ConnectionStatus } from '../../desktop/src/renderer/services/signaling-client'
import { PeerSession, type PeerState } from '../../desktop/src/renderer/services/peer-session'
import { SessionCrypto } from '../../desktop/src/renderer/services/session-crypto'
import { SecureChannel } from '../../desktop/src/renderer/services/secure-channel'
import { RelaySession } from '../../desktop/src/renderer/services/relay-session'
import { RelayAudioPlayer } from '../../desktop/src/renderer/services/relay-audio'
import { ensureTurnGrant } from '../../desktop/src/renderer/services/turn-grants'
import type { WebConfig } from './config'
import { FileSender, type FileSendProgress } from './file-sender'
import { FileReceiver, type FileReceiveProgress } from './file-receiver'
import { getTrusted, saveTrusted } from './trust-store'

/** 连接凭据：与桌面端三种接入方式一一对应。 */
export type ConnectCredential =
  | { mode: 'pairing'; pairingCode: string }
  | { mode: 'unattended'; secret: string }
  | { mode: 'trusted' }

export type ControllerState = 'idle' | 'inviting' | 'connecting' | 'connected' | 'failed'

/** 断线后自动重连的最大轮数；超过后提示用户手动重试。 */
const RECONNECT_MAX_ATTEMPTS = 3

/** 远程文件面板的浏览状态（与桌面端 session store 的 remoteFs* 状态一一对应）。 */
export interface RemoteFsState {
  /** 当前目录；空串表示驱动器/文件系统根。 */
  path: string
  /** 上级目录（面包屑「上一级」）；根目录省略。 */
  parent?: string
  entries: FsEntry[]
  loading: boolean
  /** 条目超过被控端上限被截断。 */
  truncated: boolean
  /** 稳定错误代码（not-found/denied/timeout 等），空串表示无错误。 */
  error: string
  /** 一次性提示（如文件夹下载截断），界面展示后由下次状态更新清除。 */
  notice: string
}

function emptyRemoteFsState(): RemoteFsState {
  return { path: '', entries: [], loading: false, truncated: false, error: '', notice: '' }
}
export type ConnectionMode = 'p2p' | 'relay'

/** 会话中切屏用的显示器条目（display-list 消息负载）。 */
export interface DisplaySource {
  id: string
  name: string
  displayId?: string
  width: number
  height: number
}

export interface ControllerEvents {
  onSignalingStatus(status: ConnectionStatus): void
  onDevices(devices: DeviceInfo[]): void
  onState(state: ControllerState, message?: string): void
  onPeerState(state: PeerState): void
  onMode(mode: ConnectionMode | null): void
  onRemoteStream(stream: MediaStream | null): void
  onRelayFrame(frame: RelayFrame | null): void
  /** 端到端加密就绪后展示 6 位安全码，供双端目视比对。 */
  onSecurityCode(code: string): void
  onChat(text: string, at: number): void
  /** 被控端在加密通道内授权本机记住它（免凭据重连）。 */
  onTrustGranted(hostId: string, hostName: string): void
  /** 被控端回报显示器列表（会话中切屏）。 */
  onDisplayList(sources: DisplaySource[]): void
  /** 网页端文件收发进度与结果（接收来自被控端，发送发往被控端）。 */
  onFileProgress(item: FileReceiveProgress | FileSendProgress): void
  /** 被控端推送的剪贴板内容（文本、PNG 图片 base64、富文本 HTML）。 */
  onClipboard(payload: { text: string; image?: string; html?: string }): void
  /** 远程文件面板状态变化（目录列表、加载/错误/截断标记）。 */
  onRemoteFs(state: RemoteFsState): void
  /** 断线自动重连是否进行中（网页侧提示用户）。 */
  onReconnecting?(active: boolean): void
}

/**
 * 控制端会话编排（网页版）：注册、设备列表、配对邀请、
 * P2P/中继建连与加密数据通道。复用桌面端渲染层的信令、
 * WebRTC、加密与中继服务，保持双端协议完全一致。
 */
export class WebController {
  readonly signaling: SignalingClient
  private readonly sessionCrypto = new SessionCrypto()
  private readonly devices = new Map<string, DeviceInfo>()
  private secureChannel: SecureChannel | null = null
  private peer: PeerSession | null = null
  private relay: RelaySession | null = null
  private role: 'controller' | null = null
  private sessionId: string | null = null
  private hostId: string | null = null
  private hostName = ''
  private state: ControllerState = 'idle'
  /** 最近一次连接发起的主机与凭据；断线自动重连复用（reset 不清，仅手动断开或放弃重连时清）。 */
  private lastConnect: { host: DeviceInfo; credential: ConnectCredential } | null = null
  private reconnectAttempts = 0
  private reconnecting = false
  private mode: ConnectionMode | null = null
  private keyAnnounced = false
  private handlersAttached = false
  private inviteTimer: number | null = null
  /** 邀请超时取消与已结束的会话碰撞时，防止「会话不存在」回执覆盖「对方未响应」提示。 */
  private timeoutCancelSent = false
  private fallbackTimer: number | null = null
  private readonly fileReceiver: FileReceiver
  private fileSender: FileSender | null = null
  private upgrading = false
  private upgradeTimer: number | null = null
  private upgradeAbortTimer: number | null = null
  private relayAudioPlayer: RelayAudioPlayer | null = null
  // 与页面声音按钮的初始静音态一致：用户点「开启声音」后才放中继音频。
  private relayAudioMuted = true
  /** ICE 服务器：默认 STUN；信令托管 TURN 时在建连前预取临时凭据并追加。
   * 旧实现网页端只用 STUN，内网穿透场景（仅信令端口暴露）P2P 必失败，
   * 每连接都要白等 8 秒直连超时才降级中继。 */
  private iceServers: RTCIceServer[] = [...DEFAULT_ICE_SERVERS]
  // 远程文件管理（控制端浏览）：与桌面端 session store 的 remoteFs* 状态一致。
  private remoteFs: RemoteFsState = emptyRemoteFsState()
  /** 只接受最近一次目录请求的回执，避免过期响应覆盖新目录。 */
  private pendingFsListRequestId = ''
  private fsRequestSeq = 0
  /** 目录请求超时计时器：旧版本被控端不认识 fs-list 时不会有任何回应。 */
  private fsListTimer: number | null = null
  /** 上传队列：远程文件面板可能一次选多个文件/文件夹，逐个串行发送。 */
  private uploadQueue: Array<{ file: File; targetDir?: string }> = []
  private uploadRunning = false

  constructor(
    private readonly config: WebConfig,
    private readonly events: ControllerEvents,
  ) {
    this.signaling = new SignalingClient(config.serverUrl)
    // HTTP 非安全上下文（如局域网 IP 直接访问网页控制端）下浏览器不提供
    // crypto.subtle：禁用 ECDH 会话加密，数据走明文兜底；P2P 数据通道
    // 仍有 DTLS 线路加密，仅中继降级时服务端可见内容。
    if (typeof crypto === 'undefined' || !crypto.subtle) this.sessionCrypto.disable()
    this.fileReceiver = new FileReceiver(
      { send: (message) => this.secureChannel?.send(message) ?? false },
      (item) => this.events.onFileProgress(item),
    )
  }

  get currentState(): ControllerState {
    return this.state
  }

  get currentMode(): ConnectionMode | null {
    return this.mode
  }

  get currentSessionId(): string | null {
    return this.sessionId
  }

  get currentHostName(): string {
    return this.hostName
  }

  /** 连接信令服务并在连上（含重连）后注册本机身份。 */
  start(): void {
    this.attachHandlers()
    this.signaling.onStatusChange((status) => {
      this.events.onSignalingStatus(status)
      if (status === 'connected') this.signaling.send('hello', this.helloPayload())
      // 中继模式下断线时画面通路就是信令连接本身，会话已死：立即启动恢复。
      // P2P 模式媒体不经信令，断连时画面可能仍活，不在此拆除。
      if (
        status === 'disconnected' &&
        this.state === 'connected' &&
        this.mode === 'relay' &&
        this.lastConnect &&
        this.reconnectAttempts < RECONNECT_MAX_ATTEMPTS
      ) {
        void this.startRecovery()
      }
    })
    this.signaling.connect()
  }

  /** 配置变更后换地址重连。 */
  applyServerUrl(url: string): void {
    this.signaling.setServerUrl(url)
  }

  private helloPayload(): HelloPayload {
    const payload: HelloPayload = {
      device: {
        id: this.config.deviceId,
        name: this.config.deviceName,
        platform: 'unknown',
        arch: 'browser',
        appVersion: 'web',
        status: 'online',
        lastSeenAt: Date.now(),
        // 网页端只能作控制端、不能被控：如实上报 remoteControl=false，
        // 避免被控端把标签页当成可连接的主机。
        capabilities: { remoteControl: false, fileTransfer: true, clipboard: true },
      },
    }
    if (this.config.token) payload.token = this.config.token
    if (this.config.groupId) payload.groupId = this.config.groupId
    return payload
  }

  private attachHandlers(): void {
    if (this.handlersAttached) return
    this.handlersAttached = true

    this.signaling.on('device-list', (message) => {
      this.devices.clear()
      for (const device of message.payload.devices) {
        if (device.id === this.config.deviceId) continue
        this.devices.set(device.id, device)
      }
      this.emitDevices()
    })

    this.signaling.on('device-update', (message) => {
      const { deviceId, status, device } = message.payload
      if (deviceId === this.config.deviceId) return
      if (status === 'online' && device) this.devices.set(deviceId, device)
      else {
        const existing = this.devices.get(deviceId)
        if (existing) this.devices.set(deviceId, { ...existing, status: 'offline' })
        else this.devices.delete(deviceId)
      }
      this.emitDevices()
    })

    this.signaling.on('session-accept', (message) => {
      if (this.role !== 'controller' || this.state !== 'inviting') return
      if (message.payload.sessionId !== this.sessionId) return
      this.clearInviteTimer()
      void this.onAccepted()
    })

    this.signaling.on('session-reject', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      this.fail(rejectReasonText(message.payload.reason))
    })

    this.signaling.on('session-cancel', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      this.fail('对方已取消连接请求')
    })

    this.signaling.on('session-end', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      // 对端异常终止（断网、进程退出等）且非用户主动断开时自动重连恢复；
      // 两种用户主动断开原因（web 端 user-disconnect / 桌面端 user-ended）不再重连。
      if (
        this.state === 'connected' &&
        message.payload.reason !== 'user-disconnect' &&
        message.payload.reason !== 'user-ended' &&
        this.lastConnect &&
        this.reconnectAttempts < RECONNECT_MAX_ATTEMPTS
      ) {
        void this.startRecovery()
        return
      }
      this.reset()
      this.events.onState('idle')
    })

    this.signaling.on('signal-answer', async (message) => {
      if (!this.peer || message.payload.sessionId !== this.sessionId) return
      try {
        await this.peer.acceptAnswer(message.payload.sdp)
      } catch {
        // 协商失败由 peer 状态回调统一处理。
      }
    })

    this.signaling.on('signal-ice', async (message) => {
      if (!this.peer || message.payload.sessionId !== this.sessionId) return
      try {
        await this.peer.addIceCandidate(message.payload.candidate)
      } catch {
        // 忽略过期候选。
      }
    })

    this.signaling.on('session-key', (message) => {
      // 明文模式（非安全上下文）下忽略对端公钥：无法导入派生，也不应失败会话。
      if (
        message.payload.sessionId !== this.sessionId ||
        this.sessionCrypto.isReady ||
        this.sessionCrypto.isDisabled
      ) {
        return
      }
      void this.acceptRemoteKey(message.payload.publicKey)
    })

    this.signaling.on('relay-start', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      this.activateRelay(false)
    })

    this.signaling.on('relay-stop', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      this.reset()
      this.events.onState('idle')
    })

    this.signaling.on('relay-data', (message) => {
      this.secureChannel?.receive(message.payload.message)
    })

    this.signaling.on('relay-frame', (message) => {
      if (message.payload.sessionId !== this.sessionId) return
      this.events.onRelayFrame(message.payload.frame)
    })

    this.signaling.on('error', (message) => {
      // 对端已断线、服务端已终结会话时，邀请超时补发的 session-cancel 会收到
      // 「会话不存在」回执；不让它覆盖更具体的「对方未响应连接请求」提示。
      if (this.timeoutCancelSent && message.payload.code === ErrorCode.SessionNotFound) return
      // 邀请阶段服务端直接拒绝（目标离线、限流、凭据格式等）时不会创建会话：
      // 立即清理定时器和会话标记，避免卡在 inviting 无法重试，
      // 也避免超时后再发 session-cancel 收到「会话不存在」错误覆盖本提示。
      if (this.state === 'inviting') {
        this.clearTimers()
        // 恢复邀请被服务端直接拒绝：中止自动重连并保留本轮具体错误。
        if (this.reconnecting) {
          this.reconnecting = false
          this.events.onReconnecting?.(false)
        }
        this.reset()
      }
      this.events.onState('failed', message.payload.message || '信令服务返回错误')
    })
  }

  private emitDevices(): void {
    // 同组的其他网页控制端标签页也会注册为在线设备，但浏览器端没有 session-invite
    // 处理逻辑、根本无法被控；若显示在设备列表里，用户点「连接」后会苦等 30 秒
    // 毫无反应（2026-12-11 验收实测踩坑），这里直接过滤掉 browser 设备。
    const list = [...this.devices.values()]
      .filter((device) => device.appVersion !== 'web')
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    this.events.onDevices(list)
  }

  /** 发起配对连接；被控端弹窗确认后进入建连流程。 */
  async connect(host: DeviceInfo, credential: ConnectCredential): Promise<boolean> {
    if (this.state !== 'idle') return false
    if (!this.signaling.isConnected) {
      this.events.onState('failed', '信令服务未连接')
      return false
    }
    // 凭据校验与证明生成：三种接入方式都在本地完成，凭据本身不上送。
    let accessMode: AccessMode = credential.mode
    let pairingCode = ''
    let accessProof: string | undefined
    const nextSessionId = generateId()
    try {
      if (credential.mode === 'unattended') {
        if (!isAccessSecret(credential.secret)) {
          this.events.onState('failed', '无人值守口令至少 8 个字符')
          return false
        }
        const key = await deriveAccessKey(credential.secret)
        // 证明与本次会话 id 绑定，服务端与中间人无法复用或反推口令。
        accessProof = await createAccessProof(key, {
          sessionId: nextSessionId,
          hostId: host.id,
          controllerId: this.config.deviceId,
        })
        accessMode = 'unattended'
      } else if (credential.mode === 'trusted') {
        const trusted = getTrusted(host.id)
        if (!trusted) {
          this.events.onState('failed', '尚未记住该设备，请先用配对码或口令连接一次')
          return false
        }
        // 使用首次授权时交换的长期密钥，证明同样与本次会话绑定。
        accessProof = await createAccessProof(base64ToBytes(trusted.secret), {
          sessionId: nextSessionId,
          hostId: host.id,
          controllerId: this.config.deviceId,
        })
        accessMode = 'trusted'
      } else {
        if (!isPairingCode(credential.pairingCode)) {
          this.events.onState('failed', '配对码应为 6 位数字')
          return false
        }
        pairingCode = credential.pairingCode
      }
    } catch (error) {
      this.events.onState('failed', error instanceof Error ? error.message : '凭据处理失败')
      return false
    }
    this.clearTimers()
    this.timeoutCancelSent = false
    this.role = 'controller'
    this.sessionId = nextSessionId
    this.hostId = host.id
    this.hostName = host.name
    this.setState('inviting')
    this.events.onState('inviting')
    this.signaling.send('session-invite', {
      sessionId: nextSessionId,
      hostId: host.id,
      controllerId: this.config.deviceId,
      accessMode,
      pairingCode,
      ...(accessProof ? { accessProof } : {}),
      capabilities: { remoteControl: true, fileTransfer: true, clipboard: true },
    })
    // 被控端无人应答时主动取消，避免永远停在邀请中。
    this.inviteTimer = window.setTimeout(() => {
      this.inviteTimer = null
      if (this.state !== 'inviting') return
      if (this.sessionId && this.signaling.isConnected) {
        this.timeoutCancelSent = true
        this.signaling.send('session-cancel', { sessionId: this.sessionId })
      }
      this.fail('对方未响应连接请求')
    }, INVITE_RESPONSE_TIMEOUT)
    // 记住本次主机与凭据：断线自动重连复用（新 sessionId、新证明）。
    this.lastConnect = { host, credential }
    return true
  }

  private async onAccepted(): Promise<void> {
    this.setState('connecting')
    this.events.onState('connecting')
    // 登录前设备只由服务转发画面、不参与 ICE/DTLS，P2P 永远不可达：
    // 直接走中继，省去直连超时等待。
    if (this.isPreloginTarget()) {
      this.activateRelay(true)
      return
    }
    const announced = await this.announceKey()
    // fail() 已复位会话：必须中止，不能再建 peer 发送 offer/ICE——
    // 否则会以空/已死 sessionId 连环发消息，服务端逐条回「会话不存在」。
    if (!announced) return
    // 与桌面端一致预取托管 TURN 临时凭据（1.2 秒内未就绪按无 TURN 建连）。
    await this.prefetchTurnGrant()
    this.fallbackTimer = window.setTimeout(() => {
      this.fallbackTimer = null
      if (this.state === 'connected') return
      this.activateRelay(true)
    }, P2P_CONNECT_TIMEOUT)
    try {
      this.createPeer()
      await this.peer?.createOffer()
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'WebRTC 建连失败')
    }
  }

  /** 预取托管 TURN 临时凭据；1.2 秒内未就绪则先按无 TURN 建连。 */
  private async prefetchTurnGrant(): Promise<void> {
    try {
      const grant = await Promise.race([
        ensureTurnGrant(this.config.serverUrl, this.config.deviceId, this.config.token),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1_200)),
      ])
      if (grant) {
        this.iceServers = [
          ...DEFAULT_ICE_SERVERS,
          { urls: grant.urls, username: grant.username, credential: grant.credential },
        ]
      }
    } catch {
      // TURN 不可用时静默降级为仅 STUN，P2P 失败后仍走信令中继。
    }
  }

  /** 生成并广播本机公钥；只发一次，避免双端互相触发回环。
   * 返回 false 表示生成/广播失败且会话已被 fail() 终结，调用方必须立即中止后续建连。 */
  private async announceKey(): Promise<boolean> {
    // 明文模式（非安全上下文无 crypto.subtle）：跳过密钥公告，直接继续建连。
    if (this.sessionCrypto.isDisabled) return true
    try {
      const publicKey = await this.sessionCrypto.initialize()
      if (this.keyAnnounced || !this.sessionId || !this.signaling.isConnected) return true
      this.keyAnnounced = true
      this.signaling.send('session-key', {
        sessionId: this.sessionId,
        publicKey,
        algorithm: 'ECDH-P256',
      })
      return true
    } catch (error) {
      this.fail(error instanceof Error ? error.message : '密钥生成失败')
      return false
    }
  }

  private async acceptRemoteKey(publicKey: string): Promise<void> {
    if (this.sessionCrypto.isDisabled) return
    try {
      await this.sessionCrypto.initialize()
      const code = await this.sessionCrypto.acceptRemotePublicKey(publicKey)
      this.events.onSecurityCode(code)
    } catch (error) {
      this.events.onState('failed', error instanceof Error ? error.message : '密钥协商失败')
    }
  }

  private createPeer(): void {
    if (!this.sessionId) return
    const sessionId = this.sessionId as string
    const session = new PeerSession({
      signaling: this.signaling,
      sessionId,
      iceServers: this.iceServers,
      onRemoteStream: (stream) => {
        this.events.onRemoteStream(stream)
      },
      onDataMessage: (message) => {
        this.secureChannel?.receive(message)
      },
      onStateChange: (state) => {
        this.events.onPeerState(state)
        if (state === 'connected') {
          this.clearTimers()
          this.mode = 'p2p'
          this.events.onMode('p2p')
          this.setState('connected')
          this.events.onState('connected')
        } else if (state === 'failed') {
          this.activateRelay(true)
        }
      },
      onError: (message) => {
        this.events.onState('failed', message)
      },
    })
    this.peer = session
    this.bindTransport({
      send: (message) => session.sendData(message),
      isReady: () => session.isChannelOpen,
      bufferedAmount: () => session.bufferedAmount,
    })
  }

  /** P2P 不通时降级为信令中继：画面走 JPEG 帧，数据走加密信封。 */
  private activateRelay(start: boolean): void {
    if (this.relay?.isActive || !this.sessionId || !this.hostId) return
    this.clearTimers()
    this.peer?.close()
    this.peer = null
    this.mode = 'relay'
    this.events.onMode('relay')
    this.events.onRemoteStream(null)
    this.setState('connected')
    this.events.onState('connected')
    const session = new RelaySession({
      signaling: this.signaling,
      sessionId: this.sessionId,
      remoteId: this.hostId,
      onDataMessage: (message) => {
        this.secureChannel?.receive(message)
      },
      onError: (message) => {
        this.events.onState('failed', message)
      },
    })
    this.relay = session
    if (start) session.start(this.sessionCrypto.isReady)
    else session.activate(this.sessionCrypto.isReady)
    this.bindTransport({
      send: (message) => session.sendData(message),
      isReady: () => session.isActive,
      bufferedAmount: () => session.bufferedAmount,
    })
    if (!this.isPreloginTarget()) this.scheduleUpgrade()
  }

  // ---------- 中继 → 直连择优升级 ----------

  /** 当前会话目标是否为登录前设备（服务常驻、用户未登录，P2P 永远不可达）。 */
  private isPreloginTarget(): boolean {
    return isPreloginDevice(this.hostId ? this.devices.get(this.hostId)?.capabilities : undefined)
  }

  /** 中继期间每 20 秒尝试一次升级回 P2P（与桌面端同节奏）。 */
  private scheduleUpgrade(): void {
    this.stopUpgradeTimer()
    this.upgradeTimer = window.setInterval(() => {
      void this.tryUpgrade()
    }, P2P_UPGRADE_INTERVAL)
  }

  private stopUpgradeTimer(): void {
    if (this.upgradeTimer !== null) {
      window.clearInterval(this.upgradeTimer)
      this.upgradeTimer = null
    }
  }

  private clearUpgradeAbortTimer(): void {
    if (this.upgradeAbortTimer !== null) {
      window.clearTimeout(this.upgradeAbortTimer)
      this.upgradeAbortTimer = null
    }
  }

  private async tryUpgrade(): Promise<void> {
    if (this.upgrading || this.mode !== 'relay' || this.peer || !this.sessionId) return
    this.upgrading = true
    this.clearUpgradeAbortTimer()
    try {
      this.signaling.send('path-upgrade', { sessionId: this.sessionId, phase: 'prepare' })
      const session = this.createUpgradePeer()
      this.peer = session
      this.upgradeAbortTimer = window.setTimeout(() => {
        this.abortUpgrade('upgrade-timeout', true)
      }, P2P_UPGRADE_TIMEOUT)
      await session.createOffer()
    } catch (error) {
      this.abortUpgrade(error instanceof Error ? error.message : 'upgrade-failed', true)
    }
  }

  /** 升级专用的 P2P 会话：与被控端用同一 sessionId 协商，连上后接管数据通道。 */
  private createUpgradePeer(): PeerSession {
    const sessionId = this.sessionId as string
    return new PeerSession({
      signaling: this.signaling,
      sessionId,
      iceServers: this.iceServers,
      onRemoteStream: (stream) => {
        this.events.onRemoteStream(stream)
      },
      onDataMessage: (message) => {
        this.secureChannel?.receive(message)
      },
      onStateChange: (state) => {
        this.events.onPeerState(state)
        if (state === 'connected') this.completeUpgrade()
        else if (state === 'failed') this.abortUpgrade('upgrade-failed', true)
      },
      onError: (message) => {
        this.events.onState('failed', message)
      },
    })
  }

  private completeUpgrade(): void {
    if (this.sessionId) {
      this.signaling.send('path-upgrade', { sessionId: this.sessionId, phase: 'ready' })
    }
    this.finishUpgrade()
  }

  /** 直连建立后把数据通道切到新 P2P 会话并释放中继资源（与桌面端一致）。 */
  private finishUpgrade(): void {
    if (this.mode === 'p2p' && !this.upgrading) return
    this.clearUpgradeAbortTimer()
    this.stopUpgradeTimer()
    this.upgrading = false
    this.relay?.release()
    this.relay = null
    // 音频随路径切换：直连后声音走远端流，停掉中继播放缓冲。
    this.relayAudioPlayer?.close()
    this.relayAudioPlayer = null
    this.mode = 'p2p'
    this.events.onMode('p2p')
    const activePeer = this.peer
    if (activePeer) {
      this.bindTransport({
        send: (message) => activePeer.sendData(message),
        isReady: () => activePeer.isChannelOpen,
        bufferedAmount: () => activePeer.bufferedAmount,
      })
    }
  }

  private abortUpgrade(reason: string, notify: boolean): void {
    this.clearUpgradeAbortTimer()
    if (notify && this.sessionId) {
      this.signaling.send('path-upgrade', { sessionId: this.sessionId, phase: 'abort', reason })
    }
    this.upgrading = false
    this.peer?.close()
    this.peer = null
  }

  private bindTransport(wire: {
    send(message: DataChannelMessage): boolean
    isReady(): boolean
    bufferedAmount(): number
  }): void {
    this.secureChannel = new SecureChannel(
      this.sessionCrypto,
      wire,
      (message) => this.handleDataMessage(message),
      (message) => {
        this.events.onState('failed', message)
      },
    )
  }

  private handleDataMessage(message: DataChannelMessage): void {
    switch (message.kind) {
      case 'chat':
        this.events.onChat(message.text, message.at)
        break
      case 'display-list':
        this.events.onDisplayList(message.sources)
        break
      case 'file-receipt':
        // 上传落盘回执：驱动发送进度进入完成/失败状态。
        this.fileSender?.handleMessage(message)
        break
      case 'file-state-request':
        // 被控端询问接收进度（通道切换后自动续传）：回传已收分片位图。
        this.fileReceiver.handleMessage(message)
        break
      case 'file-state':
        // 上传续传位图应答：驱动 FileSender 补发缺失分片。
        this.fileSender?.handleMessage(message)
        break
      case 'clipboard':
        this.events.onClipboard({
          text: message.text,
          ...(message.image ? { image: message.image } : {}),
          ...(message.html ? { html: message.html } : {}),
        })
        break
      case 'fs-list-result':
        this.handleFsListResult(message)
        break
      case 'fs-read-result':
        this.handleFsReadResult(message)
        break
      case 'relay-audio':
        // 中继音频：被控端把系统声音降采样成 PCM16 块经加密通道送来，Web Audio 播放。
        if (!this.relayAudioPlayer) {
          this.relayAudioPlayer = new RelayAudioPlayer()
          if (this.relayAudioMuted) this.relayAudioPlayer.setVolume(0)
        }
        this.relayAudioPlayer.push(message)
        break
      case 'relay-frame':
        // 加密帧路径：JPEG 帧封装在密封信封里经数据通道送达。
        this.events.onRelayFrame(message.frame)
        break
      case 'trust-grant':
        // 被控端授权本机记住它：保存长期密钥，之后免凭据直连。
        if (message.hostId && message.secret) {
          saveTrusted(message.hostId, {
            secret: message.secret,
            name: message.hostName ?? this.hostName ?? message.hostId,
            platform: message.platform ?? 'unknown',
          })
          this.events.onTrustGranted(message.hostId, message.hostName ?? message.hostId)
        }
        break
      default:
        // 文件接收：file-start/chunk/end 由 FileReceiver 消费并回 receipt。
        if (this.fileReceiver.handles(message)) this.fileReceiver.handleMessage(message)
        break
    }
  }

  /** 发送键鼠输入事件；通道未就绪时返回 false。 */
  sendInput(event: InputEvent): boolean {
    return this.secureChannel?.send({ kind: 'input', event }) ?? false
  }

  /** 请求被控端执行 Ctrl+Alt+Del（锁屏/登录界面前置一步）。 */
  sendSas(): boolean {
    return this.secureChannel?.send({ kind: 'sas' }) ?? false
  }

  /** 发送聊天文本（对标 UU 会话聊天）。 */
  sendChat(text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed) return false
    return this.secureChannel?.send({ kind: 'chat', text: trimmed.slice(0, 2000), at: Date.now() }) ?? false
  }

  /** 切换画质档位（对标 UU 清晰度选择）：被控端以该档位为基准继续自适应。 */
  setQualityProfile(profile: QualityProfile): boolean {
    return this.secureChannel?.send({ kind: 'quality-set', profile }) ?? false
  }

  /** 发送远程电源指令（锁定/关机/重启，对标 UU 远程电源管理）。 */
  sendRemotePower(action: RemotePowerAction): boolean {
    return this.secureChannel?.send({ kind: 'remote-power', action }) ?? false
  }

  /** 请求被控端回报显示器列表（会话中切屏）。 */
  requestDisplays(): boolean {
    return this.secureChannel?.send({ kind: 'display-list-request' }) ?? false
  }

  /** 请求被控端把采集源切换到指定显示器。 */
  selectDisplay(sourceId: string): boolean {
    return this.secureChannel?.send({ kind: 'display-select', sourceId }) ?? false
  }

  /** 发送本机文件到被控端（走既有分片传输协议）；通道未就绪或已有文件在发送时返回 false。 */
  sendFile(file: File, targetDir?: string): boolean {
    if (!this.secureChannel) return false
    // 已有文件在发送时进入队列串行发送（远程文件面板可能一次上传多个文件/文件夹）。
    this.uploadQueue.push({ file, ...(targetDir ? { targetDir } : {}) })
    void this.pumpUploadQueue()
    return true
  }

  private async pumpUploadQueue(): Promise<void> {
    if (this.uploadRunning) return
    this.uploadRunning = true
    try {
      while (this.uploadQueue.length > 0) {
        const item = this.uploadQueue.shift() as { file: File; targetDir?: string }
        if (!this.secureChannel) break
        const sender = new FileSender(
          { send: (message) => this.secureChannel?.send(message) ?? false },
          (progress) => this.events.onFileProgress(progress),
        )
        this.fileSender = sender
        try {
          await sender.send(item.file, item.targetDir)
        } catch (error: unknown) {
          sender.fail(error instanceof Error ? error.message : '发送失败')
        }
        // 等落盘回执到达再发下一个，避免被控端并发写盘与进度混乱。
        await this.waitForUploadSettled(sender)
      }
    } finally {
      this.uploadRunning = false
    }
  }

  /**
   * 等待当前上传到达 completed/failed 终态；会话重置时立即放行队列。
   * 对端一直不回执时（通道异常/版本过旧）最多等 2 分钟，避免队列永久卡死。
   */
  private waitForUploadSettled(sender: FileSender): Promise<void> {
    const deadline = Date.now() + 120_000
    return new Promise((resolve) => {
      const check = () => {
        if (this.fileSender !== sender || Date.now() > deadline) {
          resolve()
          return
        }
        const status = sender.getStatus()?.status
        if (status === 'completed' || status === 'failed') {
          resolve()
          return
        }
        window.setTimeout(check, 200)
      }
      check()
    })
  }

  /** 请被控端列出目录；path 为空串表示驱动器/文件系统根。 */
  browseRemoteFs(path: string): boolean {
    if (!this.secureChannel) return false
    this.remoteFs = { ...this.remoteFs, error: '' }
    const requestId = `fs-${(this.fsRequestSeq += 1)}`
    if (!this.secureChannel.send({ kind: 'fs-list', requestId, path })) return false
    this.pendingFsListRequestId = requestId
    this.remoteFs = { ...this.remoteFs, loading: true }
    this.events.onRemoteFs(this.remoteFs)
    if (this.fsListTimer !== null) window.clearTimeout(this.fsListTimer)
    this.fsListTimer = window.setTimeout(() => {
      this.fsListTimer = null
      if (this.pendingFsListRequestId !== requestId || !this.remoteFs.loading) return
      this.pendingFsListRequestId = ''
      this.remoteFs = { ...this.remoteFs, loading: false, error: 'timeout' }
      this.events.onRemoteFs(this.remoteFs)
    }, 10_000)
    return true
  }

  /** 请被控端把指定文件经文件传输通道发回本机（下载）。 */
  downloadRemoteFile(path: string): boolean {
    if (!this.secureChannel) return false
    this.remoteFs = { ...this.remoteFs, error: '' }
    this.events.onRemoteFs(this.remoteFs)
    return this.secureChannel.send({
      kind: 'fs-read',
      requestId: `fsd-${(this.fsRequestSeq += 1)}`,
      path,
    })
  }

  /** 请被控端把整个目录发回（文件夹下载，relPath 保留目录结构）。 */
  downloadRemoteFolder(path: string): boolean {
    if (!this.secureChannel) return false
    this.remoteFs = { ...this.remoteFs, error: '' }
    this.events.onRemoteFs(this.remoteFs)
    return this.secureChannel.send({
      kind: 'fs-read-dir',
      requestId: `fsd-${(this.fsRequestSeq += 1)}`,
      path,
    })
  }

  private handleFsListResult(message: Extract<DataChannelMessage, { kind: 'fs-list-result' }>): void {
    if (message.requestId !== this.pendingFsListRequestId) return
    this.pendingFsListRequestId = ''
    if (this.fsListTimer !== null) {
      window.clearTimeout(this.fsListTimer)
      this.fsListTimer = null
    }
    if (!message.ok) {
      this.remoteFs = { ...this.remoteFs, loading: false, error: message.error ?? 'io' }
      this.events.onRemoteFs(this.remoteFs)
      return
    }
    this.remoteFs = {
      path: message.path ?? '',
      parent: message.parent,
      entries: message.entries ?? [],
      loading: false,
      truncated: message.truncated === true,
      error: '',
      // 目录切换成功即清除上一条一次性提示。
      notice: '',
    }
    this.events.onRemoteFs(this.remoteFs)
  }

  private handleFsReadResult(message: Extract<DataChannelMessage, { kind: 'fs-read-result' }>): void {
    if (!message.ok) {
      this.remoteFs = { ...this.remoteFs, error: message.error ?? 'io' }
      this.events.onRemoteFs(this.remoteFs)
      return
    }
    if (message.truncated && message.fileCount !== undefined) {
      this.remoteFs = {
        ...this.remoteFs,
        notice: `文件夹内文件过多，仅发送前 ${message.fileCount} 个`,
      }
      this.events.onRemoteFs(this.remoteFs)
    }
  }

  /** 发送剪贴板内容到被控端（文本/PNG 图片 base64/富文本 HTML，与桌面端协议一致）；内容为空或通道未就绪时返回 false。 */
  sendClipboard(snapshot: { text?: string; image?: string; html?: string }): boolean {
    const text = snapshot.text ?? ''
    if (!text && !snapshot.image && !snapshot.html) return false
    return (
      this.secureChannel?.send({
        kind: 'clipboard',
        text,
        ...(snapshot.image ? { image: snapshot.image } : {}),
        ...(snapshot.html ? { html: snapshot.html } : {}),
      }) ?? false
    )
  }

  /** 续传最近一次失败的文件发送；没有可续传的文件时返回 false。 */
  resumeFile(): boolean {
    if (!this.secureChannel || !this.fileSender?.canResume()) return false
    void this.fileSender.resume()
    return true
  }

  /** 中继音频静音开关；P2P 模式音频在远端流里，由页面 video 元素自行控制。 */
  setRelayAudioMuted(muted: boolean): void {
    this.relayAudioMuted = muted
    this.relayAudioPlayer?.setVolume(muted ? 0 : 1)
  }

  /**
   * 断线自动恢复会话：对端断网/进程退出会由信令服务端终结会话，
   * 用最近一次连接发起的主机与凭据重新邀请（新 sessionId、新 HMAC 证明）。
   * 无人值守/已记住设备的被控端自动接受；配对设备的被控端需在其界面重新确认。
   * 每轮先等信令重连上线（ws 自带指数退避重连），再等邀请应答；
   * disconnect() 可随时中止；轮数用尽后放弃并提示手动重试。
   */
  private async startRecovery(): Promise<void> {
    if (this.state !== 'connected' || !this.lastConnect) return
    if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) return
    this.reconnectAttempts += 1
    this.reconnecting = true
    this.events.onReconnecting?.(true)
    this.reset()
    const linkDeadline = Date.now() + 15_000
    while (!this.signaling.isConnected && this.reconnecting && Date.now() < linkDeadline) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500))
    }
    if (!this.reconnecting) return
    if (!this.signaling.isConnected) {
      this.giveUpRecovery()
      return
    }
    const ok = await this.connect(this.lastConnect.host, this.lastConnect.credential)
    if (!this.reconnecting) return
    if (!ok) {
      this.giveUpRecovery()
      return
    }
    const acceptDeadline = Date.now() + 15_000
    while (this.reconnecting && this.state !== 'connected' && Date.now() < acceptDeadline) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 300))
    }
    if (!this.reconnecting || this.state === 'connected') return
    // 邀请已发出但限时内未应答/未建连：通知服务端清理会话并关闭被控端确认弹窗。
    // 否则被控端弹窗悬挂，用户稍后点「允许」时会被控端卡在 connecting 等待不会到来的 offer。
    if (this.sessionId && this.signaling.isConnected) {
      this.signaling.send('session-cancel', { sessionId: this.sessionId })
    }
    this.giveUpRecovery()
  }

  private giveUpRecovery(): void {
    this.reconnecting = false
    this.events.onReconnecting?.(false)
    this.reset()
    this.events.onState('failed', '自动重连失败，对方可能不在线，请手动重试')
  }

  /** 主动结束会话并复位到设备列表。 */
  disconnect(): void {
    // 手动断开 = 用户意图：中止恢复流程，且不再复用凭据重连。
    this.reconnecting = false
    this.lastConnect = null
    this.events.onReconnecting?.(false)
    if (this.sessionId && this.signaling.isConnected) {
      this.signaling.send('session-end', { sessionId: this.sessionId, reason: 'user-disconnect' })
    }
    this.reset()
    this.events.onState('idle')
  }

  private reset(): void {
    this.clearTimers()
    this.stopUpgradeTimer()
    this.clearUpgradeAbortTimer()
    this.upgrading = false
    this.clearFsListTimer()
    this.pendingFsListRequestId = ''
    this.remoteFs = emptyRemoteFsState()
    this.uploadQueue = []
    this.fileSender = null
    this.relayAudioPlayer?.close()
    this.relayAudioPlayer = null
    this.peer?.close()
    this.peer = null
    // RelaySession 内部有泵送循环：只丢引用不释放的话，队列里未发送的消息
    // （键鼠输入等）会继续以旧 sessionId 触发 relay-data 发送，服务端对每条
    // 回「会话不存在」错误，表现为会话结束后的连环报错。与桌面端复位处理一致。
    this.relay?.release()
    this.relay = null
    this.secureChannel = null
    this.fileReceiver.reset()
    // 与桌面端一致：会话结束后丢弃本次会话密钥，下次连接重新协商，
    // 否则新会话对端的公钥会被 isReady 挡掉，双端密钥不一致导致解密失败。
    this.sessionCrypto.reset()
    this.role = null
    this.sessionId = null
    this.hostId = null
    this.hostName = ''
    this.keyAnnounced = false
    this.mode = null
    this.setState('idle')
    this.events.onMode(null)
    this.events.onRemoteStream(null)
    this.events.onRelayFrame(null)
    this.events.onSecurityCode('')
  }

  private setState(state: ControllerState): void {
    this.state = state
    if (state === 'connected') {
      // 连接成功（含自动重连恢复）：重连状态与计数归零。
      this.reconnecting = false
      this.reconnectAttempts = 0
      this.events.onReconnecting?.(false)
    }
  }

  private fail(message: string): void {
    // 自动重连过程中的确定性失败（被拒/被取消/协商失败等）：立即中止重连循环，
    // 保留本轮具体错误，避免应答等待用尽后被通用「自动重连失败」文案覆盖。
    if (this.reconnecting) {
      this.reconnecting = false
      this.events.onReconnecting?.(false)
    }
    // 仅在被控端已应答（connecting/connected）后才需要通知服务端结束会话；
    // inviting 阶段被拒/被取消时服务端已在转发 reject/cancel 时清理会话，
    // 重复发 session-end 会收到「会话不存在」错误并覆盖对用户的失败提示。
    if (this.sessionId && this.signaling.isConnected && (this.state === 'connecting' || this.state === 'connected')) {
      this.signaling.send('session-end', { sessionId: this.sessionId, reason: message })
    }
    this.reset()
    this.events.onState('failed', message)
  }

  private clearTimers(): void {
    this.clearInviteTimer()
    this.clearFallbackTimer()
  }

  private clearInviteTimer(): void {
    if (this.inviteTimer !== null) {
      window.clearTimeout(this.inviteTimer)
      this.inviteTimer = null
    }
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== null) {
      window.clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
  }

  private clearFsListTimer(): void {
    if (this.fsListTimer !== null) {
      window.clearTimeout(this.fsListTimer)
      this.fsListTimer = null
    }
  }
}

function rejectReasonText(reason: string | undefined): string {
  switch (reason) {
    case 'reject-pairing-mismatch':
      return '配对码不正确'
    case 'reject-busy':
      return '对方正忙'
    case 'reject-user':
      return '对方拒绝了连接'
    case 'reject-host-unavailable':
      return '被控端无法开始共享（屏幕采集失败），请检查被控端后重试'
    default:
      return `连接被拒绝（${reason || 'unknown'}）`
  }
}
