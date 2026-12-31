import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import {
  AdaptiveQualityController,
  allowsDirect,
  allowsRelay,
  base64ToBytes,
  buildIceServers,
  createAccessProof,
  DEFAULT_QUALITY_CONFIG,
  deriveAccessKey,
  ErrorCode,
  generateId,
  isAccessSecret,
  isPairingCode,
  isPreloginDevice,
  HOST_CONNECT_TIMEOUT,
  INVITE_RESPONSE_TIMEOUT,
  P2P_CONNECT_TIMEOUT,
  P2P_UPGRADE_INTERVAL,
  P2P_UPGRADE_TIMEOUT,
  QUALITY_SAMPLE_INTERVAL,
  qualityTargetsForLevel,
  type AccessMode,
  type AccessProofParts,
  type AccessVerdict,
  type ConnectionQuality,
  type DataChannelMessage,
  type DeviceInfo,
  type FsEntry,
  type InputEvent,
  type QualityProfile,
  type QualityTargets,
  type RemotePowerAction,
  type SessionInvitePayload,
  type SessionRole,
  type TransferRecord,
} from '@orange-desk/shared'
import { CaptureService, type CaptureSession } from '../services/capture-service'
import { toAbsoluteInput } from '../services/input-mapping'
import { FileTransferService } from '../services/file-transfer'
import { createDiskFileSource } from '../services/remote-fs-source'
import { PeerSession, type PeerState } from '../services/peer-session'
import { RelayCapture } from '../services/relay-capture'
import { RelayAudioPlayer, RelayAudioSender } from '../services/relay-audio'
import { RelaySession } from '../services/relay-session'
import { SecureChannel, type WireTransport } from '../services/secure-channel'
import { SessionCrypto } from '../services/session-crypto'
import { signaling } from '../services/signaling'
import { cachedTurnGrant, ensureTurnGrant } from '../services/turn-grants'
import { t } from '../i18n'
import { useDeviceStore } from './device'
import { useSettingsStore } from './settings'

export type SessionViewState = 'idle' | 'inviting' | 'connecting' | 'connected' | 'ended'
export type ConnectionMode = 'p2p' | 'relay'

/** 控制端发起连接时提供的凭据。 */
export interface ConnectCredential {
  mode: AccessMode
  /** pairing 模式：六位配对码。 */
  pairingCode?: string
  /** unattended 模式：本机输入的无人值守口令，不会发送给对端。 */
  secret?: string
}

const captureService = new CaptureService()
/** 合法画质档位集合，校验数据通道传入的档位。 */
const QUALITY_PROFILES: readonly QualityProfile[] = ['smooth', 'balanced', 'sharp', 'ultra']
/** 断线后自动重连的最大轮数；超过后提示用户手动重试。 */
const RECONNECT_MAX_ATTEMPTS = 3
const fileTransfers = new FileTransferService()
const sessionCrypto = new SessionCrypto()
const qualityController = new AdaptiveQualityController(DEFAULT_QUALITY_CONFIG)

export const useSessionStore = defineStore('session', () => {
  const state = ref<SessionViewState>('idle')
  const peerState = ref<PeerState>('idle')
  const connectionMode = ref<ConnectionMode>('p2p')
  const role = ref<SessionRole | null>(null)
  const sessionId = ref<string | null>(null)
  const remoteId = ref<string | null>(null)
  const remoteDevice = ref<DeviceInfo | null>(null)
  const incoming = ref<SessionInvitePayload | null>(null)
  const error = ref<string | null>(null)
  const remoteStream = shallowRef<MediaStream | null>(null)
  const localStream = shallowRef<MediaStream | null>(null)
  const relayFrameUrl = ref<string | null>(null)
  const transfers = ref<TransferRecord[]>([])
  const quality = ref<ConnectionQuality | null>(null)
  const qualityTargets = ref<QualityTargets>(qualityTargetsForLevel(1))
  const qualityLevel = ref(1)
  /** 会话中用户选择的画质档位（对标 UU 清晰度选择）；双端各自维护显示值。 */
  const qualityProfile = ref<QualityProfile>(useSettingsStore().quality.profile)
  /** Session resolution cap (0 = native); controller choice applies live on host. */
  const qualityResolutionCap = ref(0)
  /** Session adaptive override (null = follow global setting). */
  const qualityAdaptiveOverride = ref<boolean | null>(null)
  const qualityAdaptiveEnabled = computed(
    () => qualityAdaptiveOverride.value ?? useSettingsStore().quality.enabled,
  )
  const securityCode = ref<string | null>(null)
  const encrypted = ref(false)
  const upgrading = ref(false)
  /** 被控端本次会话是否成功捕获到系统声音。 */
  const audioCaptured = ref(false)
  /** 控制端播放远端声音的音量（0~1）；静音为 0。 */
  const remoteVolume = ref(1)
  /** 断线自动重连进行中（会话页横幅提示）。 */
  const reconnecting = ref(false)
  /** 最近一次从远端收到并写入系统剪贴板的快照，用于同步结果诊断。 */
  const lastClipboardReceived = ref<{
    text: string
    hasImage: boolean
    hasHtml?: boolean
    fileCount?: number
    at: number
  } | null>(null)

  fileTransfers.subscribe(() => {
    transfers.value = fileTransfers.list().map((record) => ({ ...record }))
  })

  let secureChannel: SecureChannel | null = null
  let peer: PeerSession | null = null
  let relay: RelaySession | null = null
  let relayCapture: RelayCapture | null = null
  /** 本次中继的画面帧是否走加密数据通道（控制端 relay-start 声明）。 */
  let relayFramesEncrypted = false
  let relayAudioSender: RelayAudioSender | null = null
  let relayAudioPlayer: RelayAudioPlayer | null = null
  let capture: CaptureSession | null = null
  let handlersAttached = false
  /** 保证会话公钥只广播一次，避免双端收到后互相重发形成消息回环。 */
  let keyAnnounced = false
  /** 画质目标仅在变化时下发，避免每个采样周期重复调用 WebRTC API。 */
  let lastTargetsKey = ''
  /** 被控端会话级画质基准：控制端经数据通道切换后覆盖设置页偏好，会话结束清空。 */
  let qualityOverride: QualityProfile | null = null
  let qualityResolutionOverride: number | null = null
  let qualityAdaptive: boolean | null = null
  /** 加密就绪时数据通道可能尚未绑定，等绑定完成后再交换长期信任密钥。 */
  let pendingTrustGrant = false
  let fallbackTimer: number | null = null
  let upgradeTimer: number | null = null
  let upgradeAbortTimer: number | null = null
  let qualityTimer: number | null = null
  /** 控制端等待被控端应答邀请的超时定时器（被控端不应答时自我解锁）。 */
  let inviteTimer: number | null = null
  /** 邀请超时取消与已结束的会话碰撞时，防止「会话不存在」回执覆盖「对方未响应」提示。 */
  let timeoutCancelSent = false
  /** 被控端接受邀请后等待通道建立的超时定时器（控制端消失时释放捕获并复位）。 */
  let hostConnectTimer: number | null = null
  /** 最近一次连接发起的设备与凭据；断线自动重连复用（reset 不清，仅手动挂断或放弃重连时清）。 */
  let lastConnectContext: { device: DeviceInfo; credential: ConnectCredential } | null = null
  let reconnectAttempts = 0

  // ---------- 定时器与资源 ----------

  function clearInviteTimer(): void {
    if (inviteTimer !== null) window.clearTimeout(inviteTimer)
    inviteTimer = null
  }

  function clearHostConnectTimer(): void {
    if (hostConnectTimer !== null) window.clearTimeout(hostConnectTimer)
    hostConnectTimer = null
  }

  function clearFallbackTimer(): void {
    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer)
    fallbackTimer = null
  }

  function clearUpgradeAbortTimer(): void {
    if (upgradeAbortTimer !== null) window.clearTimeout(upgradeAbortTimer)
    upgradeAbortTimer = null
  }

  function stopUpgradeTimer(): void {
    if (upgradeTimer !== null) window.clearInterval(upgradeTimer)
    upgradeTimer = null
  }

  function stopQualitySampling(): void {
    if (qualityTimer !== null) window.clearInterval(qualityTimer)
    qualityTimer = null
  }

  // ---------- 剪贴板无感知自动同步 ----------
  // 会话期间每秒比对本地剪贴板「签名」（不含图片负载），变化时自动全量
  // 推送对端；收到对端内容后进入 1.2s 抑制窗并预置签名基线，防止回环。
  // 首次采样只记基线不推送，避免把本机内容意外覆盖对端剪贴板。
  let clipboardTimer: number | null = null
  let lastClipboardSignature = ''
  let clipboardSuppressUntil = 0

  function clipboardSignatureKey(signature: {
    text: string
    hasImage: boolean
    hasHtml: boolean
    fileNames: string[]
  }): string {
    return `${signature.text.length}:${signature.text.slice(0, 256)}:${signature.hasImage ? 1 : 0}:${
      signature.hasHtml ? 1 : 0
    }:${signature.fileNames.join('|')}`
  }

  function startClipboardSync(): void {
    stopClipboardSync()
    lastClipboardSignature = ''
    clipboardSuppressUntil = 0
    clipboardTimer = window.setInterval(() => {
      void (async () => {
        if (!secureChannel || Date.now() < clipboardSuppressUntil) return
        try {
          const signature = await window.orangedesk.clipboard.signature()
          const key = clipboardSignatureKey(signature)
          if (!lastClipboardSignature) {
            lastClipboardSignature = key
            return
          }
          if (key === lastClipboardSignature) return
          lastClipboardSignature = key
          await pushClipboard()
        } catch {
          // 剪贴板被占用或通道未就绪时跳过本轮，下一轮再试。
        }
      })()
    }, 1000)
  }

  function stopClipboardSync(): void {
    if (clipboardTimer !== null) window.clearInterval(clipboardTimer)
    clipboardTimer = null
  }

  function clearResources(): void {
    clearInviteTimer()
    clearHostConnectTimer()
    clearFallbackTimer()
    clearUpgradeAbortTimer()
    stopUpgradeTimer()
    stopQualitySampling()
    stopClipboardSync()
    // 使用 release 而非 stop，避免对端 reset 时再次广播 relay-stop 形成回环。
    relay?.release()
    relayCapture?.stop()
    stopRelayAudio()
    peer?.close()
    capture?.stop()
    fileTransfers.detach(false)
    sessionCrypto.reset()
    secureChannel = null
    peer = null
    relay = null
    relayCapture = null
    capture = null
    remoteStream.value = null
    localStream.value = null
    relayFrameUrl.value = null
    quality.value = null
    qualityController.reset(useSettingsStore().quality)
    qualityLevel.value = qualityController.currentLevel
    qualityTargets.value = qualityTargetsForLevel(qualityLevel.value)
    securityCode.value = null
    encrypted.value = false
    upgrading.value = false
    audioCaptured.value = false
    lastClipboardReceived.value = null
    keyAnnounced = false
    lastTargetsKey = ''
    connectionMode.value = 'p2p'
  }

  // 审计：会话建立即时记录（本机视角，控制端与被控端都记）。
  // 结束记录放在 reset() 内同步完成：状态归 idle 时对端信息已被清空。
  watch(state, (next, prev) => {
    if (next === 'connected' && prev !== 'connected') {
      // 连接成功（含自动重连恢复）后重连计数归零。
      reconnectAttempts = 0
      const remote = remoteDevice.value
      window.orangedesk.audit.record(
        'session-start',
        remote ? `${remote.name}（${remote.id}）` : (remoteId.value ?? '未知'),
        `${role.value === 'host' ? '被控端' : '控制端'} · ${connectionMode.value}`,
      )
    }
  })

  function reset(): void {
    if (state.value === 'connected') {
      const remote = remoteDevice.value
      window.orangedesk.audit.record(
        'session-end',
        remote ? `${remote.name}（${remote.id}）` : (remoteId.value ?? '未知'),
        role.value === 'host' ? '被控端' : '控制端',
      )
      // 开启「断开后锁定」时，已建立的会话结束后锁定本机（对标 UU 远程锁定）。
      if (role.value === 'host' && useSettingsStore().lockAfterSession && window.orangedesk.power) {
        void window.orangedesk.power.execute('lock')
      }
    }
    // 被控端退出会话即关闭隐私屏（含用户手动开启的情况）
    if (role.value === 'host' && window.orangedesk.privacy) {
      void window.orangedesk.privacy.set(false)
    }
    clearResources()
    state.value = 'idle'
    peerState.value = 'idle'
    role.value = null
    sessionId.value = null
    remoteId.value = null
    remoteDevice.value = null
    incoming.value = null
    chatMessages.value = []
    hostDisplays.value = []
    fsNotice.value = ''
    qualityOverride = null
    qualityResolutionOverride = null
    qualityAdaptive = null
    qualityProfile.value = useSettingsStore().quality.profile
    qualityResolutionCap.value = 0
    qualityAdaptiveOverride.value = null
  }

  function fail(message: string): void {
    error.value = message
    // 自动重连过程中的确定性失败（协商失败、直连超时且不允许中继等）：
    // 中止重连循环，保留本轮具体错误。
    reconnecting.value = false
    // 通知对端结束会话，避免对方停在 connecting 状态。
    if (sessionId.value && signaling.isConnected) {
      signaling.send('session-end', { sessionId: sessionId.value, reason: message })
    }
    reset()
  }

  // ---------- 数据信道与加密 ----------

  function bindTransport(wire: WireTransport): void {
    secureChannel = new SecureChannel(
      sessionCrypto,
      wire,
      handleDataMessage,
      (message) => {
        error.value = message
      },
    )
    // attach 会请求对端同步分片位图，实现通道切换后的自动续传。
    fileTransfers.attach(secureChannel)
    if (pendingTrustGrant) {
      pendingTrustGrant = false
      void grantTrust()
    }
  }

  /** 被控端在加密会话内授权控制端，之后控制端可免凭据随时连接。 */
  async function grantTrust(): Promise<void> {
    if (role.value !== 'host' || !remoteId.value || !window.orangedesk.trusted) return
    try {
      const deviceStore = useDeviceStore()
      const secret = await window.orangedesk.trusted.grant(
        remoteId.value,
        remoteDevice.value?.name ?? remoteId.value,
        remoteDevice.value?.platform ?? 'unknown',
      )
      const sent = sendData({
        kind: 'trust-grant',
        hostId: deviceStore.local?.id ?? '',
        hostName: deviceStore.local?.name,
        platform: deviceStore.local?.platform,
        secret,
        ...(deviceStore.local?.wolMac ? { wolMac: deviceStore.local.wolMac } : {}),
      })
      if (!sent) {
        pendingTrustGrant = true
        return
      }
      void window.orangedesk.trusted.touch(remoteId.value)
      deviceStore.refreshTrusted()
    } catch {
      // 密钥交换失败不影响本次会话，下一次连接仍可重新授权。
    }
  }

  function sendData(message: DataChannelMessage): boolean {
    return secureChannel?.send(message) ?? false
  }

  /** 所有线路消息（WebRTC / 中继）先经过解密层。 */
  function handleWireMessage(message: DataChannelMessage): void {
    secureChannel?.receive(message)
  }

  function handleDataMessage(message: DataChannelMessage): void {
    switch (message.kind) {
      case 'input':
        if (role.value === 'host') {
          const bounds = useSettingsStore().captureBounds
          window.orangedesk.input.inject(toAbsoluteInput(message.event, bounds))
        }
        break
      case 'sas':
        // 控制端请求触达登录界面/锁屏：由本机输入桥执行 SAS，注入线程已在输入桌面上。
        if (role.value === 'host') {
          void (async () => {
            const result = await window.orangedesk.input.sendSas()
            if (!result.ok) {
              // 本地桥接被系统拒绝（未装服务且非 SYSTEM）时明确报错，
              // 控制端不再误以为安全界面已弹出。
              error.value = t('store.sasRejected')
            }
          })()
        }
        break
      case 'fs-list':
        // 控制端浏览被控端文件（远程文件管理第一阶段）：主进程读本机目录后经数据通道回报。
        if (role.value === 'host') {
          void (async () => {
            const result = await window.orangedesk.remoteFs.list(message.path)
            sendData({
              kind: 'fs-list-result',
              requestId: message.requestId,
              ok: result.ok,
              ...(result.error ? { error: result.error } : {}),
              ...(result.path !== undefined ? { path: result.path } : {}),
              ...(result.parent !== undefined ? { parent: result.parent } : {}),
              ...(result.truncated ? { truncated: true } : {}),
              ...(result.entries ? { entries: result.entries } : {}),
            })
          })()
        }
        break
      case 'fs-read':
        // 控制端请求下载被控端文件：stat 校验后经文件传输通道发回。
        if (role.value === 'host') void serveFsRead(message.requestId, message.path)
        break
      case 'fs-read-dir':
        // 控制端请求下载整个目录：遍历后逐文件发回，relPath 保留结构。
        if (role.value === 'host') void serveFsReadDir(message.requestId, message.path)
        break
      case 'fs-read-result':
        if (role.value === 'controller') handleFsReadResult(message)
        break
      case 'chat':
        chatMessages.value.push({
          from: role.value === 'controller' ? 'host' : 'controller',
          text: message.text,
          at: message.at,
        })
        break
      case 'display-list-request':
        // 控制端打开「切换屏幕」面板：回报本机显示器列表（含物理分辨率）。
        if (role.value === 'host') {
          void (async () => {
            const sources = await captureService.getSources()
            sendData({
              kind: 'display-list',
              sources: sources.map((source) => ({
                id: source.id,
                name: source.name,
                ...(source.displayId ? { displayId: source.displayId } : {}),
                width: source.bounds?.width ?? 0,
                height: source.bounds?.height ?? 0,
              })),
            })
          })()
        }
        break
      case 'display-list':
        if (role.value === 'controller') hostDisplays.value = message.sources
        break
      case 'display-select':
        if (role.value === 'host') void switchCaptureSource(message.sourceId)
        break
      case 'remote-power':
        // 控制端发起远程电源（锁定/关机/重启）：主进程校验并执行，审计由其记录。
        if (role.value === 'host') {
          void (async () => {
            const result = await window.orangedesk.power.execute(message.action)
            if (!result.ok) console.warn('[remote-power] 执行失败:', result.error)
            // 锁定后输入桌面切换到 winlogon：立即跟随一次，否则下一次
            // 输入的 400ms 节流窗口内仍落在旧桌面，密码框收不到按键。
            if (message.action === 'lock') void window.orangedesk.input.refreshDesktop()
          })()
        }
        break
      case 'quality-set':
        // 控制端切换清晰度：被控端以新档位为基准继续自适应。
        if (role.value === 'host' && QUALITY_PROFILES.includes(message.profile)) {
          qualityProfile.value = message.profile
          qualityOverride = message.profile
          if (typeof message.resolutionCap === 'number') {
            qualityResolutionCap.value = message.resolutionCap
            qualityResolutionOverride = message.resolutionCap
          }
          if (typeof message.adaptive === 'boolean') {
            qualityAdaptiveOverride.value = message.adaptive
            qualityAdaptive = message.adaptive
          }
          applyQualityProfile()
        }
        break
      case 'clipboard':
        void (async () => {
          try {
            const payloadBytes =
              message.text.length +
              (message.image?.length ?? 0) +
              (message.html?.length ?? 0) +
              (message.files?.reduce((sum, file) => sum + file.base64.length, 0) ?? 0)
            // 接收上限与发送侧一致：单文件 32MB / 整体 64MB（base64 后约 85MB）。
            if (payloadBytes > 64 * 1024 * 1024) {
              throw new Error(t('store.clipboardTooLarge'))
            }
            await window.orangedesk.clipboard.write({
              text: message.text,
              ...(message.image ? { image: message.image } : {}),
              ...(message.html ? { html: message.html } : {}),
              ...(message.files ? { files: message.files } : {}),
            })
            lastClipboardReceived.value = {
              text: message.text,
              hasImage: Boolean(message.image),
              hasHtml: Boolean(message.html),
              fileCount: message.files?.length ?? 0,
              at: Date.now(),
            }
            // 刚写入的内容就是本机剪贴板当前状态：抑制推送并预置签名基线，
            // 防止「收到→写本机→签名变化→推回对端」的回环。
            clipboardSuppressUntil = Date.now() + 1200
            try {
              lastClipboardSignature = clipboardSignatureKey(await window.orangedesk.clipboard.signature())
            } catch {
              lastClipboardSignature = ''
            }
          } catch (caught) {
            error.value = caught instanceof Error ? caught.message : t('store.clipboardWriteFailed')
          }
        })()
        break
      case 'clipboard-request':
        void pushClipboard()
        break
      case 'relay-frame':
        // 加密帧路径：JPEG 经 SecureChannel 解封后落到这里（明文帧走 signaling relay-frame 监听）。
        if (role.value === 'controller') {
          relayFrameUrl.value = `data:image/jpeg;base64,${message.frame.data}`
        }
        break
      case 'relay-audio':
        if (role.value === 'controller') {
          relayAudioPlayer?.push(message)
        }
        break
      case 'trust-grant':
        if (role.value === 'controller' && window.orangedesk.trusted) {
          void window.orangedesk.trusted
            .learn(
              message.hostId,
              message.hostName ?? message.hostId,
              message.platform ?? 'unknown',
              message.secret,
              message.wolMac,
            )
            .then(() => useDeviceStore().refreshTrusted())
        }
        break
      default:
        fileTransfers.handleMessage(message)
    }
  }

  async function ensureCrypto(): Promise<void> {
    try {
      const publicKey = await sessionCrypto.initialize()
      // 公钥只广播一次；重复广播会让双端互相触发，形成消息回环。
      if (keyAnnounced || !sessionId.value || !signaling.isConnected) return
      keyAnnounced = true
      signaling.send('session-key', {
        sessionId: sessionId.value,
        publicKey,
        algorithm: 'ECDH-P256',
      })
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : t('store.keygenFailed')
    }
  }

  async function pushClipboard(): Promise<void> {
    try {
      const snapshot = await window.orangedesk.clipboard.read()
      if (!snapshot.text && !snapshot.image && !snapshot.html && !snapshot.files?.length) return
      const sent = sendData({
        kind: 'clipboard',
        text: snapshot.text,
        ...(snapshot.image ? { image: snapshot.image } : {}),
        ...(snapshot.html ? { html: snapshot.html } : {}),
        ...(snapshot.files ? { files: snapshot.files } : {}),
      })
      if (!sent) error.value = t('store.channelNotReady')
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : t('store.clipboardReadFailed')
    }
  }

  // ---------- 连接质量与自适应画质 ----------

  function applyQualityTargets(rawTargets: QualityTargets): void {
    const targets: QualityTargets =
      qualityResolutionOverride && qualityResolutionOverride > 0
        ? { ...rawTargets, maxWidth: Math.min(rawTargets.maxWidth, qualityResolutionOverride) }
        : rawTargets
    qualityTargets.value = targets
    qualityLevel.value = qualityController.currentLevel
    const key = `${targets.fps}|${targets.jpegQuality}|${targets.maxWidth}|${targets.maxBitrateKbps}`
    if (key === lastTargetsKey) return
    lastTargetsKey = key
    if (connectionMode.value === 'relay') {
      relayCapture?.applyTargets(targets)
    } else {
      // P2P 同时约束采集帧率/分辨率与发送码率，低带宽下降帧保流畅。
      void capture?.applyTargets(targets)
      void peer?.setMaxBitrate(targets.maxBitrateKbps)
    }
  }

  /** 以当前档位为基准重算并立即应用画质目标（切换档位时调用）。 */
  function applyQualityProfile(): void {
    const base = useSettingsStore().quality
    qualityController.setConfig({
      ...base,
      profile: qualityProfile.value,
      ...(qualityAdaptive !== null ? { enabled: qualityAdaptive } : {}),
    })
    applyQualityTargets(qualityController.update(quality.value))
  }

  /** 切换画质档位：被控端本地立即生效；控制端经数据通道通知被控端执行。 */
  function setQualitySettings(next: {
    profile?: QualityProfile
    resolutionCap?: number
    adaptive?: boolean
  }): void {
    if (next.profile) {
      qualityProfile.value = next.profile
      qualityOverride = next.profile
    }
    if (typeof next.resolutionCap === 'number') {
      qualityResolutionCap.value = next.resolutionCap
      qualityResolutionOverride = next.resolutionCap
    }
    if (typeof next.adaptive === 'boolean') {
      qualityAdaptiveOverride.value = next.adaptive
      qualityAdaptive = next.adaptive
    }
    if (role.value === 'host') {
      applyQualityProfile()
    } else if (role.value === 'controller') {
      sendData({
        kind: 'quality-set',
        profile: next.profile ?? qualityProfile.value,
        ...(typeof next.resolutionCap === 'number' ? { resolutionCap: next.resolutionCap } : {}),
        ...(typeof next.adaptive === 'boolean' ? { adaptive: next.adaptive } : {}),
      })
    }
  }

  function setQualityProfile(profile: QualityProfile): void {
    setQualitySettings({ profile })
  }

  function startQualitySampling(): void {
    stopQualitySampling()
    qualityTimer = window.setInterval(() => {
      void (async () => {
        const sample = connectionMode.value === 'p2p' ? await peer?.sampleQuality() : null
        quality.value = {
          mode: connectionMode.value,
          candidateType:
            sample?.candidateType ?? (connectionMode.value === 'relay' ? 'relay' : 'unknown'),
          rttMs: sample?.rttMs ?? null,
          inboundKbps: Math.round(sample?.inboundKbps ?? 0),
          outboundKbps: Math.round(sample?.outboundKbps ?? 0),
          encrypted: encrypted.value,
          updatedAt: Date.now(),
        }
        const settingsQuality = useSettingsStore().quality
        qualityController.setConfig({
          ...settingsQuality,
          ...(qualityOverride ? { profile: qualityOverride } : {}),
          ...(qualityAdaptive !== null ? { enabled: qualityAdaptive } : {}),
        })
        applyQualityTargets(qualityController.update(quality.value))
      })()
    }, QUALITY_SAMPLE_INTERVAL)
  }

  // ---------- P2P 与中继 ----------

  function iceOptions() {
    const config = useSettingsStore().connection
    const servers = buildIceServers(config)
    // 服务端托管的 TURN（REST 临时凭据）：用户未手动配置 TURN 时自动注入，
    // 凭据到期前已 prefetch 刷新；获取失败静默降级为仅 STUN。
    const grant = cachedTurnGrant()
    if (grant && !config.turn?.urls?.trim()) {
      servers.push({ urls: grant.urls, username: grant.username, credential: grant.credential })
    }
    return {
      iceServers: servers,
      iceTransportPolicy: config.icePolicy,
      iceCandidatePoolSize: config.candidatePoolSize,
    }
  }

  /** 发起/接受会话时预取 TURN 临时凭据；1.2 秒内未就绪则先按无 TURN 建连。 */
  async function prefetchTurnGrant(): Promise<void> {
    const settings = useSettingsStore()
    // 用户自行配置了 TURN 时不做托管签发。
    if (settings.connection.turn?.urls?.trim()) return
    const deviceStore = useDeviceStore()
    const deviceId = deviceStore.local?.id ?? ''
    if (!deviceId) return
    await Promise.race([
      ensureTurnGrant(settings.signalingUrl, deviceId, settings.accessToken.trim()),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1_200)),
    ])
  }

  /** 切换到中继模式；start 表示由本端发起，encryptedFrames 表示画面帧走加密数据通道。 */
  function activateRelay(start: boolean, encryptedFrames?: boolean): void {
    if (relay?.isActive || !sessionId.value || !remoteId.value) return
    clearFallbackTimer()
    clearUpgradeAbortTimer()
    clearInviteTimer()
    clearHostConnectTimer()

    // 保留已收分片，切换后自动续传。
    fileTransfers.detach(true)
    peer?.close()
    peer = null
    peerState.value = 'connected'
    connectionMode.value = 'relay'
    state.value = 'connected'
    relayFrameUrl.value = null
    upgrading.value = false
    lastTargetsKey = ''

    const session = new RelaySession({
      signaling,
      sessionId: sessionId.value,
      remoteId: remoteId.value,
      onDataMessage: handleWireMessage,
      onError: (message) => {
        error.value = message
      },
    })
    relay = session
    // 加密帧路径要求本端密钥已就绪；控制端发起时按当前协商状态声明能力。
    const framesEncrypted = encryptedFrames ?? (start && sessionCrypto.isReady)
    // 必须先激活再绑定数据通道：bindTransport 会立刻发送续传控制消息，
    // 被动方若未激活，这些消息（以及后续画面帧）都会被 active 判断丢弃。
    if (start) session.start(framesEncrypted)
    else session.activate(framesEncrypted)
    relayFramesEncrypted = framesEncrypted
    bindTransport({
      send: (message) => session.sendData(message),
      isReady: () => session.isActive,
      bufferedAmount: () => session.bufferedAmount,
    })
    startQualitySampling()
    startClipboardSync()
    startRelayAudio()
    // 登录前目标没有 P2P 端点，周期性升级直连必然超时，不调度。
    if (!isPreloginDevice(remoteDevice.value?.capabilities)) scheduleUpgrade()
  }

  async function startRelayCapture(): Promise<void> {
    if (!sessionId.value || !localStream.value || relayCapture) return
    const activeSessionId = sessionId.value
    relayCapture = new RelayCapture({
      stream: localStream.value,
      sessionId: activeSessionId,
      onFrame: (frame) => relay?.sendFrame(frame),
    })
    // 采集器创建后立即套用当前画质目标，避免首帧使用默认值。
    relayCapture.applyTargets(qualityTargets.value)
    try {
      await relayCapture.start()
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : t('store.relayCaptureFailed')
    }
  }

  /** 中继音频：被控端把系统声音 PCM 分块走加密数据通道；控制端建播放缓冲。 */
  function startRelayAudio(): void {
    if (role.value === 'host') {
      const stream = localStream.value
      if (!stream || !stream.getAudioTracks().length || relayAudioSender) return
      const sender = new RelayAudioSender(stream, (chunk) => {
        if (connectionMode.value !== 'relay') return
        sendData({ kind: 'relay-audio', seq: chunk.seq, sampleRate: chunk.sampleRate, data: chunk.data })
      })
      relayAudioSender = sender
      void sender.start()
    } else if (!relayAudioPlayer) {
      const player = new RelayAudioPlayer()
      player.setVolume(remoteVolume.value)
      relayAudioPlayer = player
    }
  }

  function stopRelayAudio(): void {
    relayAudioSender?.stop()
    relayAudioSender = null
    relayAudioPlayer?.close()
    relayAudioPlayer = null
  }

  /** 控制端音量变化同步到中继音频播放缓冲。 */
  function setRelayVolume(volume: number): void {
    relayAudioPlayer?.setVolume(volume)
  }

  watch(remoteVolume, (volume) => relayAudioPlayer?.setVolume(volume))

  function createPeer(activeSessionId: string, stream?: MediaStream): PeerSession {
    const session = new PeerSession({
      signaling,
      sessionId: activeSessionId,
      ...(stream ? { localStream: stream } : {}),
      ...iceOptions(),
      onRemoteStream: (next) => {
        remoteStream.value = next
      },
      onDataMessage: handleWireMessage,
      onStateChange: (next) => {
        peerState.value = next
        if (next === 'connected') {
          clearFallbackTimer()
          clearInviteTimer()
          clearHostConnectTimer()
          state.value = 'connected'
          startQualitySampling()
          startClipboardSync()
        } else if (next === 'failed') {
          const preference = useSettingsStore().connection.preference
          if (allowsRelay(preference)) activateRelay(role.value === 'controller')
          else fail(t('store.directFailedNoRelay'))
        }
      },
      onError: (message) => {
        error.value = message
      },
    })
    bindTransport({
      send: (message) => session.sendData(message),
      isReady: () => session.isChannelOpen,
      bufferedAmount: () => session.bufferedAmount,
    })
    return session
  }

  // ---------- 中继 → 直连择优升级 ----------

  function scheduleUpgrade(): void {
    stopUpgradeTimer()
    const preference = useSettingsStore().connection.preference
    if (role.value !== 'controller' || !allowsDirect(preference)) return
    upgradeTimer = window.setInterval(() => {
      void tryUpgrade()
    }, P2P_UPGRADE_INTERVAL)
  }

  function createUpgradePeer(): PeerSession {
    const activeSessionId = sessionId.value as string
    const stream = role.value === 'host' ? localStream.value : null
    return new PeerSession({
      signaling,
      sessionId: activeSessionId,
      ...(stream ? { localStream: stream } : {}),
      ...iceOptions(),
      onRemoteStream: (next) => {
        remoteStream.value = next
      },
      onDataMessage: handleWireMessage,
      onStateChange: (next) => {
        peerState.value = next
        if (next === 'connected') completeUpgrade()
        else if (next === 'failed' && role.value === 'controller') {
          abortUpgrade('upgrade-failed', true)
        }
      },
      onError: (message) => {
        error.value = message
      },
    })
  }

  async function tryUpgrade(): Promise<void> {
    if (upgrading.value || connectionMode.value !== 'relay' || peer || !sessionId.value) return
    if (role.value !== 'controller' || !allowsDirect(useSettingsStore().connection.preference)) return
    upgrading.value = true
    clearUpgradeAbortTimer()

    try {
      signaling.send('path-upgrade', { sessionId: sessionId.value, phase: 'prepare' })
      const session = createUpgradePeer()
      peer = session
      upgradeAbortTimer = window.setTimeout(() => {
        abortUpgrade('upgrade-timeout', true)
      }, P2P_UPGRADE_TIMEOUT)
      await session.createOffer()
    } catch (caught) {
      abortUpgrade(caught instanceof Error ? caught.message : 'upgrade-failed', true)
    }
  }

  function completeUpgrade(): void {
    if (role.value === 'controller' && sessionId.value) {
      signaling.send('path-upgrade', { sessionId: sessionId.value, phase: 'ready' })
    }
    finishUpgrade()
  }

  /** 双方各自把数据通道切到新建的 P2P 会话，并释放中继资源。 */
  function finishUpgrade(): void {
    if (connectionMode.value === 'p2p' && !upgrading.value) return
    clearUpgradeAbortTimer()
    upgrading.value = false
    stopUpgradeTimer()

    relay?.release()
    relay = null
    relayCapture?.stop()
    relayCapture = null
    stopRelayAudio()
    relayFramesEncrypted = false
    relayFrameUrl.value = null
    connectionMode.value = 'p2p'
    state.value = 'connected'
    lastTargetsKey = ''

    const activePeer = peer
    if (activePeer) {
      fileTransfers.detach(true)
      bindTransport({
        send: (message) => activePeer.sendData(message),
        isReady: () => activePeer.isChannelOpen,
        bufferedAmount: () => activePeer.bufferedAmount,
      })
    }
    startQualitySampling()
    startClipboardSync()
  }

  function abortUpgrade(reason: string, notify: boolean): void {
    clearUpgradeAbortTimer()
    if (notify && role.value === 'controller' && sessionId.value) {
      signaling.send('path-upgrade', { sessionId: sessionId.value, phase: 'abort', reason })
    }
    upgrading.value = false
    peer?.close()
    peer = null
  }

  // ---------- 无人值守自动接受 ----------

  /**
   * 拒绝原因跨设备发送时使用稳定的机器码（而非本机语言文案），
   * 接收端按自己的界面语言翻译；未知原因则原样显示。
   */
  const verdictReason: Record<AccessVerdict, string> = {
    ok: '',
    disabled: 'access-disabled',
    locked: 'access-locked',
    replayed: 'access-replayed',
    'invalid-proof': 'access-invalid-proof',
  }
  const peerReasonKeys: Record<string, Parameters<typeof t>[0]> = {
    'access-disabled': 'store.accessDisabled',
    'access-locked': 'store.accessLocked',
    'access-replayed': 'store.accessReplayed',
    'access-invalid-proof': 'store.accessInvalidProof',
    'reject-busy': 'store.rejectBusy',
    'reject-pairing-mismatch': 'store.rejectPairingMismatch',
    'reject-user': 'store.rejectUser',
    'upgrade-timeout': 'store.peerDirectTimeout',
    'upgrade-aborted': 'store.peerAbandonedDirect',
    'upgrade-failed': 'store.directRetryFailed',
  }
  function peerReasonText(reason: string | undefined, fallbackKey: Parameters<typeof t>[0]): string {
    if (!reason) return t(fallbackKey)
    const key = peerReasonKeys[reason]
    return key ? t(key) : reason
  }

  /** 已记住设备：用本地保存的长期密钥验真，通过后免人工确认。 */
  async function autoAcceptTrusted(payload: SessionInvitePayload): Promise<void> {
    const parts: AccessProofParts = {
      sessionId: payload.sessionId,
      hostId: payload.hostId,
      controllerId: payload.controllerId,
    }
    let verdict: AccessVerdict = 'disabled'
    try {
      verdict = await window.orangedesk.trusted.verify(parts, payload.accessProof ?? '')
    } catch {
      verdict = 'disabled'
    }
    if (verdict !== 'ok') {
      const reason = verdictReason[verdict]
      signaling.send('session-reject', { sessionId: payload.sessionId, reason })
      error.value = t('store.rejectedTrusted', { reason: peerReasonText(reason, 'store.accessDisabled') })
      return
    }
    void window.orangedesk.trusted.touch(payload.controllerId)
    await acceptInvite(payload, true)
  }

  async function autoAcceptUnattended(payload: SessionInvitePayload): Promise<void> {
    const parts: AccessProofParts = {
      sessionId: payload.sessionId,
      hostId: payload.hostId,
      controllerId: payload.controllerId,
    }
    let verdict: AccessVerdict = 'disabled'
    try {
      verdict = await window.orangedesk.access.verify(parts, payload.accessProof ?? '')
    } catch {
      verdict = 'disabled'
    }
    if (verdict !== 'ok') {
      const reason = verdictReason[verdict]
      signaling.send('session-reject', { sessionId: payload.sessionId, reason })
      error.value = t('store.rejectedUnattended', { reason: peerReasonText(reason, 'store.accessDisabled') })
      return
    }
    await acceptInvite(payload, true)
  }

  // ---------- 信令订阅 ----------

  function attachHandlers(): void {
    if (handlersAttached) return
    handlersAttached = true

    signaling.on('session-invite', (message) => {
      if (state.value !== 'idle') {
        signaling.send('session-reject', {
          sessionId: message.payload.sessionId,
          reason: 'reject-busy',
        })
        return
      }
      if (message.payload.accessMode === 'trusted') {
        void autoAcceptTrusted(message.payload)
        return
      }
      if (message.payload.accessMode === 'unattended') {
        void autoAcceptUnattended(message.payload)
        return
      }
      // Pairing mode: the 6-digit code is the credential. A matching code
      // connects immediately (no manual confirmation); a wrong code is
      // rejected at once instead of showing a dialog.
      const local = useDeviceStore().local
      if (local && message.payload.pairingCode === local.pairingCode) {
        void acceptInvite(message.payload, true)
        return
      }
      if (local && message.payload.pairingCode) {
        signaling.send('session-reject', {
          sessionId: message.payload.sessionId,
          reason: 'reject-pairing-mismatch',
        })
        return
      }
      incoming.value = message.payload
    })

    signaling.on('session-accept', async (message) => {
      if (role.value !== 'controller' || state.value !== 'inviting') return
      reconnecting.value = false
      clearInviteTimer()
      state.value = 'connecting'
      await ensureCrypto()
      await prefetchTurnGrant()

      const preference = useSettingsStore().connection.preference
      if (!allowsDirect(preference)) {
        activateRelay(true)
        return
      }

      // 登录前设备只由服务转发画面、不参与 ICE/DTLS，P2P 永远不可达：
      // 允许中继时直接走中继，省去直连超时等待（与会话页横幅同一判定）。
      if (allowsRelay(preference) && isPreloginDevice(remoteDevice.value?.capabilities)) {
        activateRelay(true)
        return
      }

      clearFallbackTimer()
      fallbackTimer = window.setTimeout(() => {
        if (state.value === 'connected') return
        if (allowsRelay(preference)) activateRelay(true)
        else fail(t('store.directTimeoutNoRelay'))
      }, P2P_CONNECT_TIMEOUT)
      try {
        const session = createPeer(message.payload.sessionId)
        peer = session
        await session.createOffer()
      } catch (caught) {
        fail(caught instanceof Error ? caught.message : t('store.inviteFailed'))
      }
    })

    signaling.on('session-reject', (message) => {
      // 自动重连过程中被明确拒绝：中止重连循环，保留本轮具体原因
      // （否则应答等待用尽后会被通用的「自动重连失败」覆盖）。
      reconnecting.value = false
      error.value = peerReasonText(message.payload.reason, 'store.peerRejected')
      resetWithError()
    })

    signaling.on('session-cancel', () => {
      // 自动重连过程中被取消：中止重连循环，保留本轮具体原因。
      reconnecting.value = false
      error.value = t('store.peerCancelled')
      resetWithError()
    })

    signaling.on('session-end', (message) => {
      // 恢复过程中到达的收尾消息忽略，交由重连循环自行判断。
      if (reconnecting.value) return
      // 对端异常终止（断网、进程退出等）且非用户主动挂断时，
      // 控制端用最近凭据自动重邀恢复会话；对端用户主动结束（user-ended）不再重连。
      if (
        role.value === 'controller' &&
        state.value === 'connected' &&
        message.payload.reason !== 'user-ended' &&
        message.payload.reason !== 'user-disconnect' &&
        lastConnectContext &&
        reconnectAttempts < RECONNECT_MAX_ATTEMPTS
      ) {
        void startRecovery()
        return
      }
      reset()
    })

    signaling.on('signal-offer', async (message) => {
      if (!peer) return
      await peer.acceptOffer(message.payload.sdp)
    })

    signaling.on('signal-answer', async (message) => {
      if (!peer) return
      await peer.acceptAnswer(message.payload.sdp)
    })

    signaling.on('signal-ice', async (message) => {
      if (!peer) return
      await peer.addIceCandidate(message.payload.candidate)
    })

    signaling.on('session-key', async (message) => {
      if (message.payload.sessionId !== sessionId.value || sessionCrypto.isReady) return
      try {
        // 若本端尚未初始化（时序竞争），先生成密钥对；公钥仍只广播一次。
        await ensureCrypto()
        const sas = await sessionCrypto.acceptRemotePublicKey(message.payload.publicKey)
        securityCode.value = sas
        encrypted.value = true
        if (role.value === 'host') void grantTrust()
      } catch (caught) {
        error.value = caught instanceof Error ? caught.message : t('store.keyAgreementFailed')
      }
    })

    signaling.on('path-upgrade', (message) => {
      if (message.payload.sessionId !== sessionId.value) return
      const { phase } = message.payload
      if (phase === 'prepare' && role.value === 'host' && connectionMode.value === 'relay') {
        upgrading.value = true
        clearUpgradeAbortTimer()
        const session = createUpgradePeer()
        peer = session
        upgradeAbortTimer = window.setTimeout(() => {
          abortUpgrade('upgrade-timeout', false)
        }, P2P_UPGRADE_TIMEOUT + 2_000)
      } else if (phase === 'ready') {
        finishUpgrade()
      } else if (phase === 'abort') {
        abortUpgrade('upgrade-aborted', false)
      }
    })

    signaling.on('relay-start', (message) => {
      // 控制端声明 relay-frame 走加密信封；被控端据此把 JPEG 帧封装进 relay-data。
      activateRelay(false, message.payload.encryptedFrames === true)
      if (role.value === 'host') void startRelayCapture()
    })

    signaling.on('relay-stop', () => {
      reset()
    })

    signaling.on('relay-data', (message) => {
      handleWireMessage(message.payload.message)
    })

    signaling.on('relay-frame', (message) => {
      if (role.value !== 'controller') return
      relayFrameUrl.value = `data:image/jpeg;base64,${message.payload.frame.data}`
    })

    signaling.on('error', (message) => {
      // 会话已被服务端终结时，邀请超时补发的 session-cancel 会收到「会话不存在」；
      // 不让它覆盖更具体的「对方未响应」提示。
      if (timeoutCancelSent && message.payload.code === ErrorCode.SessionNotFound) return
      error.value = message.payload.message
      // 服务端对邀请/应答的直接拒绝（目标离线、限流、会话不存在等）：
      // 立即复位，避免控制端卡在 inviting、被控端卡在 connecting 拒绝后续连接。
      if (role.value === 'controller' && state.value === 'inviting') {
        // 恢复邀请被服务端直接拒绝：中止自动重连并保留本轮具体错误。
        reconnecting.value = false
        resetWithError()
      } else if (role.value === 'host' && state.value === 'connecting') fail(message.payload.message)
    })

    // 中继模式下断线时画面通路就是信令连接本身，会话已死：立即启动恢复
    // （内部等待信令重连上线）。P2P 模式媒体不经信令，断连时画面可能仍活，不在此拆除。
    signaling.onStatusChange((status) => {
      if (status !== 'disconnected') return
      // 本机信令断开时服务端已终结本设备的会话：被控端确认弹窗必须同步关闭，
      // 否则重连后点击「允许」会应答已死会话，服务端将回「会话不存在」。
      if (incoming.value) {
        incoming.value = null
        error.value = t('store.signalingNotConnected')
        return
      }
      if (role.value !== 'controller' || state.value !== 'connected') return
      if (connectionMode.value !== 'relay') return
      if (!lastConnectContext || reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) return
      void startRecovery()
    })
  }

  function resetWithError(): void {
    const message = error.value
    reset()
    error.value = message
  }

  // ---------- 对外动作 ----------

  async function invite(device: DeviceInfo, credential: ConnectCredential): Promise<boolean> {
    const deviceStore = useDeviceStore()
    if (!deviceStore.local) {
      error.value = t('store.identityNotReady')
      return false
    }
    if (!signaling.isConnected) {
      error.value = t('store.signalingNotConnected')
      return false
    }

    const nextSessionId = generateId()
    const controllerId = deviceStore.local.id
    let accessMode: AccessMode = 'pairing'
    let pairingCode = ''
    let accessProof: string | undefined

    if (credential.mode === 'unattended') {
      const secret = credential.secret ?? ''
      if (!isAccessSecret(secret)) {
        error.value = t('store.secretTooShort')
        return false
      }
      const key = await deriveAccessKey(secret)
      // 证明与本次会话 id 绑定，服务端与中间人无法复用或反推口令。
      accessProof = await createAccessProof(key, {
        sessionId: nextSessionId,
        hostId: device.id,
        controllerId,
      })
      accessMode = 'unattended'
    } else if (credential.mode === 'trusted') {
      const secret = await window.orangedesk.trusted?.getSecret(device.id)
      if (!secret) {
        error.value = t('store.deviceNotTrusted')
        return false
      }
      // 使用首次授权时交换的长期密钥，证明同样与本次会话绑定。
      accessProof = await createAccessProof(base64ToBytes(secret), {
        sessionId: nextSessionId,
        hostId: device.id,
        controllerId,
      })
      accessMode = 'trusted'
    } else {
      if (!isPairingCode(credential.pairingCode)) {
        error.value = t('store.pairingCodeInvalid')
        return false
      }
      pairingCode = credential.pairingCode
    }

    attachHandlers()
    role.value = 'controller'
    sessionId.value = nextSessionId
    remoteId.value = device.id
    remoteDevice.value = device
    state.value = 'inviting'
    error.value = null
    timeoutCancelSent = false

    signaling.send('session-invite', {
      sessionId: nextSessionId,
      hostId: device.id,
      controllerId,
      accessMode,
      pairingCode,
      ...(accessProof ? { accessProof } : {}),
      capabilities: deviceStore.local.capabilities,
    })
    // 被控端页面卡住或信令半开时会既不 accept 也不 reject；
    // 超时后主动结束并复位，避免控制端永久停在 inviting。
    clearInviteTimer()
    inviteTimer = window.setTimeout(() => {
      inviteTimer = null
      if (state.value !== 'inviting' || role.value !== 'controller') return
      cancelInviteTimeout()
    }, INVITE_RESPONSE_TIMEOUT)
    // 记住本次设备与凭据：断线自动重连复用（新 sessionId、新证明）。
    lastConnectContext = { device, credential }
    return true
  }

  async function acceptInvite(requestOverride?: SessionInvitePayload, auto = false): Promise<void> {
    const request = requestOverride ?? incoming.value
    const deviceStore = useDeviceStore()
    if (!request || !deviceStore.local) return

    if (!auto && request.pairingCode !== deviceStore.local.pairingCode) {
      signaling.send('session-reject', { sessionId: request.sessionId, reason: 'reject-pairing-mismatch' })
      incoming.value = null
      error.value = t('store.pairingMismatchRejected')
      return
    }

    attachHandlers()
    // accept 是否已发出：采集失败时尚未应答，须立即 session-reject 让
    // 控制端快速失败；旧实现只走 fail()，sessionId 未赋值时连 session-end
    // 都发不出，控制端要苦等 30 秒邀请超时才提示「对方未响应」。
    let accepted = false
    try {
      const settings = useSettingsStore()
      // 与屏幕捕获并行预取 TURN 临时凭据，不额外增加建连延迟。
      const turnPrefetch = prefetchTurnGrant()
      const sources = await captureService.getSources()
      const selected = sources.find((source) =>
        settings.captureSourceId
          ? source.displayId === settings.captureSourceId
          : source.name === settings.captureSourceName,
      )
      capture = await captureService.startCapture(selected?.id ?? sources[0]?.id, {
        withAudio: settings.captureAudio,
        maxFrameRate: settings.captureMaxFrameRate,
      })
      localStream.value = capture.stream
      audioCaptured.value = capture.audioCaptured
      sessionId.value = request.sessionId
      remoteId.value = request.controllerId
      remoteDevice.value = deviceStore.findDevice(request.controllerId)
      role.value = 'host'
      state.value = 'connecting'
      incoming.value = null
      error.value = null

      // 被控端隐私屏（对标 UU 防窥模式）：屏保遮挡或关闭显示屏；
      // 屏保模式下 Windows 会校验遮挡页对捕获不可见，远端始终看到真实桌面（Ctrl+Alt+P 可随时切换）
      if (settings.privacyScreen && window.orangedesk.privacy) {
        void window.orangedesk.privacy.set(true, {
          statusText: t('store.sessionActiveStatus', { name: remoteDevice.value?.name ?? t('common.unknownDevice') }),
          capturedDisplayId: selected?.displayId ?? sources[0]?.displayId ?? '',
          mode: settings.privacyMode,
          ...(settings.privacyImage ? { imagePath: settings.privacyImage } : {}),
        })
      }

      if (allowsDirect(settings.connection.preference)) {
        await turnPrefetch
        peer = createPeer(request.sessionId, capture.stream)
      }
      signaling.send('session-accept', { sessionId: request.sessionId })
      accepted = true
      await ensureCrypto()
      // 控制端在 offer 前消失或 WebRTC 建不起来时，被控端不能永久停在
      // connecting（会拒绝之后所有连接）；超时后释放捕获并复位。
      clearHostConnectTimer()
      hostConnectTimer = window.setTimeout(() => {
        hostConnectTimer = null
        if (state.value !== 'connecting' || role.value !== 'host') return
        fail(t('store.hostConnectTimeout'))
      }, HOST_CONNECT_TIMEOUT)
    } catch (caught) {
      incoming.value = null
      if (!accepted && signaling.isConnected) {
        signaling.send('session-reject', { sessionId: request.sessionId, reason: 'reject-host-unavailable' })
      }
      fail(caught instanceof Error ? caught.message : t('store.captureFailed'))
    }
  }

  function rejectInvite(): void {
    const request = incoming.value
    if (!request) return
    signaling.send('session-reject', { sessionId: request.sessionId, reason: 'reject-user' })
    incoming.value = null
  }

  /**
   * 邀请超时（对方未响应）专用收尾：发 session-cancel 关闭被控端确认弹窗。
   * 服务端处理 cancel 时即结束该会话，不能再补发 session-end——
   * 否则服务端按「会话不存在」回错，会把「对方未响应」的提示覆盖掉。
   */
  function cancelInviteTimeout(): void {
    error.value = t('store.inviteTimeout')
    if (sessionId.value && signaling.isConnected) {
      timeoutCancelSent = true
      signaling.send('session-cancel', { sessionId: sessionId.value })
    }
    resetWithError()
  }

  /**
   * 断线自动恢复会话：对端断网/进程退出会由信令服务端终结会话，
   * 控制端用最近一次连接发起的设备与凭据重新邀请（新 sessionId、新 HMAC 证明）。
   * 无人值守/已记住设备的被控端自动接受；配对设备的被控端需在其界面重新确认。
   * 每轮先等信令重连上线（ws 自带指数退避重连），再等邀请应答；
   * hangup() 可随时中止；轮数用尽后放弃并提示手动重试。
   */
  async function startRecovery(): Promise<void> {
    if (role.value !== 'controller' || state.value !== 'connected') return
    if (!lastConnectContext || reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) return
    reconnectAttempts += 1
    reconnecting.value = true
    reset()
    error.value = null
    const linkDeadline = Date.now() + 15_000
    while (!signaling.isConnected && reconnecting.value && Date.now() < linkDeadline) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500))
    }
    if (!reconnecting.value) return
    if (!signaling.isConnected) {
      giveUpRecovery()
      return
    }
    const ok = await invite(lastConnectContext.device, lastConnectContext.credential)
    if (!reconnecting.value) return
    if (!ok) {
      giveUpRecovery()
      return
    }
    const acceptDeadline = Date.now() + 15_000
    while (reconnecting.value && state.value !== 'connected' && Date.now() < acceptDeadline) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 300))
    }
    if (!reconnecting.value || state.value === 'connected') return
    // 邀请已发出但限时内未应答/未建连：通知服务端清理会话并关闭被控端确认弹窗。
    // 否则被控端弹窗悬挂，用户稍后点「允许」时会被控端卡在 connecting 等待不会到来的 offer。
    if (sessionId.value && signaling.isConnected) {
      signaling.send('session-cancel', { sessionId: sessionId.value })
    }
    giveUpRecovery()
  }

  function giveUpRecovery(): void {
    reconnecting.value = false
    reset()
    error.value = t('store.reconnectFailed')
  }

  function sendInput(event: InputEvent): void {
    sendData({ kind: 'input', event })
  }

  /** 请求被控端发送 Ctrl+Alt+Del（登录界面/锁屏/无密码入口）。 */
  function sendSas(): boolean {
    return sendData({ kind: 'sas' })
  }

  // ---- 会话聊天 ----
  /** 会话内聊天记录：只保存在内存，会话结束即清空。 */
  const chatMessages = ref<Array<{ from: 'controller' | 'host'; text: string; at: number }>>([])

  /** 发送一条聊天消息；空消息或超过 2000 字拒绝。 */
  function sendChat(text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed || trimmed.length > 2_000) return false
    const at = Date.now()
    if (!sendData({ kind: 'chat', text: trimmed, at })) return false
    chatMessages.value.push({ from: role.value === 'controller' ? 'controller' : 'host', text: trimmed, at })
    return true
  }

  // ---- 会话中切换显示器（对标 UU「会话中切屏」） ----
  /** 控制端缓存的被控端显示器列表；每次打开面板重新请求。 */
  const hostDisplays = ref<Array<{ id: string; name: string; displayId?: string; width: number; height: number }>>([])

  /** 控制端请求被控端回报显示器列表（先清空旧列表显示加载态）。 */
  function requestHostDisplays(): void {
    if (role.value !== 'controller') return
    hostDisplays.value = []
    sendData({ kind: 'display-list-request' })
  }

  /** 控制端选定显示器后请求被控端切换采集源。 */
  function selectHostDisplay(sourceId: string): void {
    if (role.value !== 'controller') return
    sendData({ kind: 'display-select', sourceId })
  }

  /** 控制端发送远程电源指令（锁定/关机/重启）；通道未就绪时返回 false。 */
  function sendRemotePower(action: RemotePowerAction): boolean {
    if (role.value !== 'controller') return false
    return sendData({ kind: 'remote-power', action })
  }

  /**
   * 被控端切换采集显示器：先在新屏幕起采集，成功后才停旧采集并热换轨道，
   * 新采集失败时保持原屏幕不变，会话不会黑屏。
   */
  async function switchCaptureSource(sourceId: string): Promise<void> {
    if (role.value !== 'host' || !sessionId.value) return
    const settings = useSettingsStore()
    let next: CaptureSession
    try {
      next = await captureService.startCapture(sourceId, {
        withAudio: settings.captureAudio,
        maxFrameRate: settings.captureMaxFrameRate,
      })
    } catch {
      error.value = t('store.displaySwitchFailed')
      return
    }
    const previous = capture
    capture = next
    localStream.value = next.stream
    audioCaptured.value = next.audioCaptured
    void next.applyTargets(qualityTargets.value)
    previous?.stop()
    if (peer) await peer.replaceTracks(next.stream)
    // 中继模式的画面/声音来自本地采集流，需要整体重启发送侧。
    if (connectionMode.value === 'relay') {
      relayCapture?.stop()
      relayCapture = null
      relayAudioSender?.stop()
      relayAudioSender = null
      void startRelayCapture()
      startRelayAudio()
    }
    // 隐私屏跟随新的共享屏幕，避免遮错显示器。
    if (settings.privacyScreen && window.orangedesk.privacy) {
      const sources = await captureService.getSources()
      const selected = sources.find((source) => source.id === sourceId)
      void window.orangedesk.privacy.set(true, {
        statusText: t('store.sessionActiveStatus', { name: remoteDevice.value?.name ?? t('common.unknownDevice') }),
        capturedDisplayId: selected?.displayId ?? '',
        mode: settings.privacyMode,
        ...(settings.privacyImage ? { imagePath: settings.privacyImage } : {}),
      })
    }
  }

  // ---- 远程文件管理（控制端浏览 + 被控端下载代发） ----
  /** 控制端浏览状态：当前目录、条目、上级与加载/错误标记。 */
  const remoteFsPath = ref('')
  const remoteFsEntries = ref<FsEntry[]>([])
  const remoteFsParent = ref<string | undefined>(undefined)
  const remoteFsLoading = ref(false)
  const remoteFsTruncated = ref(false)
  const remoteFsError = ref('')
  /** 文件夹下载的截断等一次性提示，显示数秒后由界面清除。 */
  const fsNotice = ref('')
  /** 只接受最近一次目录请求的回执，避免过期响应覆盖新目录。 */
  let pendingFsListRequestId = ''
  let fsRequestSeq = 0
  /** 目录请求超时计时器：旧版本被控端不认识 fs-list 时不会有任何回应。 */
  let fsListTimer: number | null = null

  /** 请被控端列出目录；path 为空串表示驱动器/文件系统根。 */
  function browseRemoteFs(path: string): void {
    if (role.value !== 'controller') return
    remoteFsError.value = ''
    const requestId = `fs-${(fsRequestSeq += 1)}`
    if (!sendData({ kind: 'fs-list', requestId, path })) return
    pendingFsListRequestId = requestId
    remoteFsLoading.value = true
    if (fsListTimer !== null) window.clearTimeout(fsListTimer)
    fsListTimer = window.setTimeout(() => {
      fsListTimer = null
      if (pendingFsListRequestId !== requestId || !remoteFsLoading.value) return
      pendingFsListRequestId = ''
      remoteFsLoading.value = false
      remoteFsError.value = 'timeout'
    }, 10_000)
  }

  /** 请被控端把指定文件经文件传输通道发回本机（下载）。 */
  function downloadRemoteFile(path: string): void {
    if (role.value !== 'controller') return
    remoteFsError.value = ''
    sendData({ kind: 'fs-read', requestId: `fsd-${(fsRequestSeq += 1)}`, path })
  }

  function handleFsListResult(message: Extract<DataChannelMessage, { kind: 'fs-list-result' }>): void {
    if (message.requestId !== pendingFsListRequestId) return
    pendingFsListRequestId = ''
    if (fsListTimer !== null) {
      window.clearTimeout(fsListTimer)
      fsListTimer = null
    }
    remoteFsLoading.value = false
    if (!message.ok) {
      remoteFsError.value = message.error ?? 'io'
      return
    }
    remoteFsPath.value = message.path ?? ''
    remoteFsParent.value = message.parent
    remoteFsEntries.value = message.entries ?? []
    remoteFsTruncated.value = message.truncated === true
  }

  function handleFsReadResult(message: Extract<DataChannelMessage, { kind: 'fs-read-result' }>): void {
    if (!message.ok) {
      remoteFsError.value = message.error ?? 'io'
      return
    }
    if (message.truncated && message.fileCount !== undefined) {
      fsNotice.value = t('session.fsFolderTruncated', { count: message.fileCount })
    }
  }

  /** 被控端：把本机磁盘文件发回控制端；先应答能否开始，再走文件传输通道。 */
  async function serveFsRead(requestId: string, path: string): Promise<void> {
    const stat = await window.orangedesk.remoteFs.stat(path)
    if (!stat.ok || stat.isDir === true || stat.name === undefined || stat.size === undefined) {
      sendData({ kind: 'fs-read-result', requestId, ok: false, error: stat.error ?? 'not-file' })
      return
    }
    sendData({ kind: 'fs-read-result', requestId, ok: true, name: stat.name, size: stat.size })
    try {
      await fileTransfers.sendFromSource(
        createDiskFileSource(path, stat.size, (chunkPath, offset, length) =>
          window.orangedesk.remoteFs.readChunk(chunkPath, offset, length),
        ),
        stat.name,
      )
      window.orangedesk.audit.record('file-sent', stat.name, `${stat.size} 字节（远程文件下载）`)
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : t('store.transferFailed')
    }
  }

  /** 控制端：请求被控端把整个目录发回（文件夹下载）。 */
  function downloadRemoteFolder(path: string): void {
    if (role.value !== 'controller') return
    const requestId = `fsd-${(fsRequestSeq += 1)}`
    sendData({ kind: 'fs-read-dir', requestId, path })
  }

  /** 被控端：遍历目录后逐文件发回，relPath 保留目录结构；单文件失败跳过不中断。 */
  async function serveFsReadDir(requestId: string, path: string): Promise<void> {
    const result = await window.orangedesk.remoteFs.walk(path)
    if (!result.ok || !result.files) {
      sendData({ kind: 'fs-read-result', requestId, ok: false, error: result.error ?? 'io' })
      return
    }
    const totalSize = result.files.reduce((sum, file) => sum + file.size, 0)
    sendData({
      kind: 'fs-read-result',
      requestId,
      ok: true,
      name: path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path,
      size: totalSize,
      fileCount: result.files.length,
      ...(result.truncated ? { truncated: true } : {}),
    })
    let failed = 0
    for (const file of result.files) {
      try {
        await fileTransfers.sendFromSource(
          createDiskFileSource(file.absPath, file.size, (chunkPath, offset, length) =>
            window.orangedesk.remoteFs.readChunk(chunkPath, offset, length),
          ),
          file.relPath,
          'application/octet-stream',
          undefined,
          file.relPath,
        )
      } catch {
        failed += 1
      }
    }
    window.orangedesk.audit.record(
      'file-sent',
      `${result.files.length} 个文件`,
      `${totalSize} 字节（文件夹下载${result.truncated ? '，已截断' : ''}${failed > 0 ? `，${failed} 个失败` : ''}）`,
    )
    if (failed > 0) error.value = t('store.fsFolderPartialFail', { count: failed })
  }

  /** 发送文件到被控端；targetDir 为远程文件管理「上传到此处」的目标目录。 */
  async function sendFile(file: File, options?: { targetDir?: string }): Promise<void> {
    try {
      await fileTransfers.sendFile(file, options)
      window.orangedesk.audit.record(
        'file-sent',
        file.name,
        options?.targetDir ? `${file.size} 字节 → ${options.targetDir}` : `${file.size} 字节`,
      )
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : t('store.transferFailed')
    }
  }

  function pauseTransfer(id: string): void {
    fileTransfers.pause(id)
  }

  function cancelTransfer(id: string): void {
    fileTransfers.cancel(id)
  }

  function resumeTransfer(id: string): void {
    fileTransfers.resume(id)
  }

  function syncClipboard(): void {
    void pushClipboard()
  }

  function requestClipboard(): void {
    if (!sendData({ kind: 'clipboard-request' })) {
      error.value = t('store.channelNotReadyFetch')
    }
  }

  /** 手动触发一次直连升级尝试（中继模式下可用）。 */
  function retryDirect(): void {
    void tryUpgrade()
  }

  function hangup(): void {
    // user-ended：对端的自动重连逻辑不因此再恢复会话；本机侧同时中止恢复流程。
    reconnecting.value = false
    lastConnectContext = null
    relay?.stop()
    if (sessionId.value && signaling.isConnected) {
      signaling.send('session-end', { sessionId: sessionId.value, reason: 'user-ended' })
    }
    reset()
  }

  function dismissError(): void {
    error.value = null
  }

  return {
    state,
    peerState,
    connectionMode,
    role,
    sessionId,
    remoteDevice,
    incoming,
    error,
    reconnecting,
    remoteStream,
    localStream,
    relayFrameUrl,
    transfers,
    quality,
    qualityTargets,
    qualityLevel,
    qualityProfile,
    qualityResolutionCap,
    qualityAdaptiveOverride,
    qualityAdaptiveEnabled,
    setQualitySettings,
    setQualityProfile,
    securityCode,
    encrypted,
    upgrading,
    audioCaptured,
    remoteVolume,
    lastClipboardReceived,
    attachHandlers,
    invite,
    acceptInvite,
    rejectInvite,
    sendInput,
    sendSas,
    sendFile,
    remoteFsPath,
    remoteFsEntries,
    remoteFsParent,
    remoteFsLoading,
    remoteFsTruncated,
    remoteFsError,
    browseRemoteFs,
    downloadRemoteFile,
    downloadRemoteFolder,
    fsNotice,
    chatMessages,
    sendChat,
    hostDisplays,
    requestHostDisplays,
    selectHostDisplay,
    sendRemotePower,
    pauseTransfer,
    cancelTransfer,
    resumeTransfer,
    syncClipboard,
    requestClipboard,
    retryDirect,
    hangup,
    dismissError,
  }
})
