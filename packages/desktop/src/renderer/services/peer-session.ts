import {
  DATA_CHANNEL_LABEL,
  DEFAULT_ICE_SERVERS,
  type CandidateType,
  type DataChannelMessage,
} from '@orange-desk/shared'
import type { SignalingClient } from './signaling-client'

export type PeerState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'failed'

/** 一次 getStats 采样得到的连接指标。 */
export interface QualitySample {
  candidateType: CandidateType
  rttMs: number | null
  inboundKbps: number
  outboundKbps: number
}

export interface PeerSessionOptions {
  signaling: SignalingClient
  sessionId: string
  /** 仅被控端需要传入本地屏幕流。 */
  localStream?: MediaStream
  /** ICE 服务器列表，未指定时使用默认 STUN。 */
  iceServers?: RTCIceServer[]
  /** 候选策略：all 允许直连，relay 强制经 TURN。 */
  iceTransportPolicy?: RTCIceTransportPolicy
  /** 预 gathering 候选数量。 */
  iceCandidatePoolSize?: number
  onRemoteStream(stream: MediaStream): void
  onDataMessage(message: DataChannelMessage): void
  onStateChange(state: PeerState): void
  onError(message: string): void
}

type StatsRecord = { type: string } & Record<string, unknown>

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 封装一次 WebRTC 会话：协商、ICE、数据通道与远程画面。 */
export class PeerSession {
  private readonly pc: RTCPeerConnection
  private readonly remoteStream = new MediaStream()
  private channel: RTCDataChannel | null = null
  private closed = false
  private lastSampleAt = 0
  private lastBytesReceived = 0
  private lastBytesSent = 0

  constructor(private readonly options: PeerSessionOptions) {
    this.pc = new RTCPeerConnection({
      iceServers: options.iceServers ?? DEFAULT_ICE_SERVERS,
      iceTransportPolicy: options.iceTransportPolicy ?? 'all',
      ...(options.iceCandidatePoolSize !== undefined
        ? { iceCandidatePoolSize: options.iceCandidatePoolSize }
        : {}),
    })

    options.localStream?.getTracks().forEach((track) => {
      this.pc.addTrack(track, options.localStream as MediaStream)
    })

    this.pc.ondatachannel = (event) => this.attachChannel(event.channel)

    this.pc.ontrack = (event) => {
      this.remoteStream.addTrack(event.track)
      this.options.onRemoteStream(this.remoteStream)
    }

    this.pc.onicecandidate = (event) => {
      if (!event.candidate || this.closed) return
      this.options.signaling.send('signal-ice', {
        sessionId: this.options.sessionId,
        candidate: event.candidate.toJSON(),
      })
    }

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState
      if (state === 'connected') this.options.onStateChange('connected')
      else if (state === 'failed') this.options.onStateChange('failed')
      else if (state === 'disconnected' || state === 'closed') {
        this.options.onStateChange('disconnected')
      }
    }
  }

  /** 控制端发起协商：先建立数据通道，再生成 offer。 */
  async createOffer(): Promise<void> {
    this.channel = this.pc.createDataChannel(DATA_CHANNEL_LABEL)
    this.attachChannel(this.channel)
    // 画面与声音由被控端单向推送，控制端不添加本地轨道。若 offer 中没有 video/audio
    // m-line，被控端即使在 answer 前 addTrack 也无法把轨道写入 SDP（answer 不能新增
    // m-line），结果就是「已连接但永远没有画面/声音」。这里显式预留 recvonly 收发器。
    if (!this.options.localStream) {
      this.pc.addTransceiver('video', { direction: 'recvonly' })
      this.pc.addTransceiver('audio', { direction: 'recvonly' })
    }
    this.preferHardwareFriendlyCodecs()
    await this.negotiate()
  }

  /**
   * 把硬件编码友好的编解码排到前面：Electron ≥33 起集成 HEVC/H.264 硬件
   * 编码（Windows Media Foundation / VideoToolbox / VAAPI），4K 高帧率档位
   * 必须依赖硬编，软编 VP8 在 4K 下会掉帧。列表按能力协商过滤——对端或
   * 当前 Electron 不支持的编码会被自动跳过，失败不影响默认协商。
   */
  private preferHardwareFriendlyCodecs(): void {
    try {
      const desired = ['video/H265', 'video/H264', 'video/AV1', 'video/VP9', 'video/VP8']
      for (const transceiver of this.pc.getTransceivers()) {
        const kind = transceiver.receiver?.track?.kind ?? transceiver.sender?.track?.kind
        if (kind !== 'video') continue
        const caps = RTCRtpSender.getCapabilities?.('video')
        if (!caps) continue
        const ordered: (typeof caps.codecs)[number][] = []
        for (const mime of desired) {
          for (const codec of caps.codecs) {
            if (codec.mimeType.toLowerCase() === mime.toLowerCase()) ordered.push(codec)
          }
        }
        for (const codec of caps.codecs) {
          if (!ordered.includes(codec)) ordered.push(codec)
        }
        transceiver.setCodecPreferences(ordered)
      }
    } catch {
      // 部分 Electron 版本不支持设置编解码偏好，保持 WebRTC 默认协商。
    }
  }

  /** 被控端处理 offer 并回复 answer。 */
  async acceptOffer(sdp: RTCSessionDescriptionInit): Promise<void> {
    await this.guard(async () => {
      await this.pc.setRemoteDescription(sdp)
      this.preferHardwareFriendlyCodecs()
      const answer = await this.pc.createAnswer()
      await this.pc.setLocalDescription(answer)
      this.options.signaling.send('signal-answer', {
        sessionId: this.options.sessionId,
        sdp: answer,
      })
      this.options.onStateChange('connecting')
    })
  }

  async acceptAnswer(sdp: RTCSessionDescriptionInit): Promise<void> {
    await this.guard(async () => {
      await this.pc.setRemoteDescription(sdp)
      this.options.onStateChange('connecting')
    })
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    await this.guard(() => this.pc.addIceCandidate(candidate))
  }

  get isChannelOpen(): boolean {
    return this.channel?.readyState === 'open'
  }

  get bufferedAmount(): number {
    return this.channel?.bufferedAmount ?? 0
  }

  /**
   * 采样当前传输路径。通过 selected candidate-pair 判断是直连还是经 TURN，
   * 并基于 transport 字节计数差值计算实时吞吐。
   */
  async sampleQuality(): Promise<QualitySample | null> {
    if (this.closed || this.pc.connectionState !== 'connected') return null

    let reportMap: RTCStatsReport
    try {
      reportMap = await this.pc.getStats()
    } catch {
      return null
    }

    const records: StatsRecord[] = []
    reportMap.forEach((report) => records.push(report as unknown as StatsRecord))

    let candidateType: CandidateType = 'unknown'
    let rttMs: number | null = null
    let bytesReceived = 0
    let bytesSent = 0
    let remoteCandidateId: string | null = null

    for (const record of records) {
      if (record.type === 'transport') {
        bytesReceived = asNumber(record.bytesReceived) ?? bytesReceived
        bytesSent = asNumber(record.bytesSent) ?? bytesSent
      }
      if (record.type !== 'candidate-pair') continue
      const selected = record.selected === true || record.nominated === true || record.state === 'succeeded'
      if (!selected) continue
      rttMs = asNumber(record.currentRoundTripTime)
      if (rttMs !== null) rttMs *= 1000
      if (typeof record.remoteCandidateId === 'string') remoteCandidateId = record.remoteCandidateId
    }

    if (remoteCandidateId) {
      const remote = records.find((record) => record.id === remoteCandidateId)
      const value = remote?.candidateType
      if (value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay') {
        candidateType = value
      }
    }

    const now = Date.now()
    const elapsed = this.lastSampleAt === 0 ? 0 : (now - this.lastSampleAt) / 1000
    const inboundKbps = elapsed > 0 ? Math.max(0, ((bytesReceived - this.lastBytesReceived) * 8) / elapsed / 1000) : 0
    const outboundKbps = elapsed > 0 ? Math.max(0, ((bytesSent - this.lastBytesSent) * 8) / elapsed / 1000) : 0
    this.lastSampleAt = now
    this.lastBytesReceived = bytesReceived
    this.lastBytesSent = bytesSent

    return { candidateType, rttMs, inboundKbps, outboundKbps }
  }

  /** 约束视频发送端码率（kbps）；自适应画质在 P2P 模式下调用。 */
  async setMaxBitrate(kbps: number): Promise<boolean> {
    if (this.closed) return false
    try {
      for (const sender of this.pc.getSenders()) {
        if (sender.track?.kind !== 'video') continue
        const parameters = sender.getParameters()
        const encodings: RTCRtpEncodingParameters[] =
          parameters.encodings.length > 0 ? parameters.encodings : [{}]
        parameters.encodings = encodings.map((item, index) =>
          index === 0
            ? {
                ...item,
                maxBitrate: Math.round(kbps * 1000),
                // 拥塞时优先降分辨率而非丢帧，保持键鼠操作跟手。
                degradationPreference: 'maintain-framerate',
              }
            : item,
        )
        await sender.setParameters(parameters)
        return true
      }
    } catch {
      return false
    }
    return false
  }

  /** 发送数据通道消息，返回是否成功投递。 */
  sendData(message: DataChannelMessage): boolean {
    if (!this.isChannelOpen || !this.channel) return false
    this.channel.send(JSON.stringify(message))
    return true
  }

  /**
   * 会话中热替换音视频轨道（切换显示器）：replaceTrack 不触发重新协商，
   * 对端画面无缝切到新采集流。返回是否至少替换了一条轨道。
   */
  async replaceTracks(stream: MediaStream): Promise<boolean> {
    if (this.closed) return false
    try {
      let replaced = false
      for (const sender of this.pc.getSenders()) {
        const kind = sender.track?.kind
        if (!kind) continue
        const next = kind === 'video' ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0]
        if (!next) continue
        await sender.replaceTrack(next)
        replaced = true
      }
      return replaced
    } catch {
      return false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.channel?.close()
    this.pc.close()
    this.remoteStream.getTracks().forEach((track) => track.stop())
    this.options.onStateChange('disconnected')
  }

  private attachChannel(channel: RTCDataChannel): void {
    this.channel = channel
    channel.onopen = () => this.options.onStateChange('connected')
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      try {
        const message = JSON.parse(event.data) as DataChannelMessage
        if (!message || typeof message.kind !== 'string') return
        this.options.onDataMessage(message)
      } catch {
        this.options.onError('收到无法解析的数据通道消息')
      }
    }
  }

  private async negotiate(): Promise<void> {
    await this.guard(async () => {
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      this.options.signaling.send('signal-offer', {
        sessionId: this.options.sessionId,
        sdp: offer,
      })
      this.options.onStateChange('connecting')
    })
  }

  private async guard(action: () => Promise<void>): Promise<void> {
    if (this.closed) return
    try {
      await action()
    } catch (error) {
      this.options.onError(error instanceof Error ? error.message : 'WebRTC 协商失败')
    }
  }
}
