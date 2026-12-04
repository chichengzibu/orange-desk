import {
  RELAY_AUDIO_SAMPLE_RATE,
  downsampleFloat32,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from '@orange-desk/shared'

export interface RelayAudioChunk {
  seq: number
  sampleRate: number
  /** PCM16 little-endian 的 base64。 */
  data: string
}

const BLOCK_SAMPLES = 2048

/** AudioWorklet 源码：把输入按 2048 样本攒块回传主线程（纯 tap，不出声）。 */
const TAP_WORKLET = `
class PcTap extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Float32Array(${BLOCK_SAMPLES})
    this.filled = 0
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) {
      let offset = 0
      while (offset < channel.length) {
        const take = Math.min(${BLOCK_SAMPLES} - this.filled, channel.length - offset)
        this.buffer.set(channel.subarray(offset, offset + take), this.filled)
        this.filled += take
        offset += take
        if (this.filled === ${BLOCK_SAMPLES}) {
          this.port.postMessage({ samples: this.buffer.slice(0) })
          this.filled = 0
        }
      }
    }
    return true
  }
}
registerProcessor('pc-tap', PcTap)
`

/**
 * 被控端：把采集流的系统声音降采样为 16kHz mono PCM16 分块，
 * 供中继数据通道（端到端加密）发送。对标 UU：中继模式也有声音。
 */
export class RelayAudioSender {
  private context: AudioContext | null = null
  private node: AudioWorkletNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private sink: GainNode | null = null
  private seq = 0

  constructor(
    private readonly stream: MediaStream,
    private readonly onChunk: (chunk: RelayAudioChunk) => void,
  ) {}

  /** 无音轨或 AudioWorklet 不可用时返回 false，调用方回退仅画面。 */
  async start(): Promise<boolean> {
    if (this.context || !this.stream.getAudioTracks().length) return false
    try {
      const context = new AudioContext()
      const url = URL.createObjectURL(new Blob([TAP_WORKLET], { type: 'application/javascript' }))
      await context.audioWorklet.addModule(url)
      URL.revokeObjectURL(url)
      const source = context.createMediaStreamSource(this.stream)
      const node = new AudioWorkletNode(context, 'pc-tap')
      // 纯 tap 也接到静音 sink，避免 Chromium 对无输出链路节点做休眠优化。
      const sink = context.createGain()
      sink.gain.value = 0
      node.port.onmessage = (event: MessageEvent<{ samples: Float32Array }>) => {
        const samples = downsampleFloat32(event.data.samples, context.sampleRate, RELAY_AUDIO_SAMPLE_RATE)
        this.onChunk({
          seq: this.seq,
          sampleRate: RELAY_AUDIO_SAMPLE_RATE,
          data: float32ToPcm16Base64(samples),
        })
        this.seq += 1
      }
      source.connect(node)
      node.connect(sink)
      sink.connect(context.destination)
      this.context = context
      this.node = node
      this.source = source
      this.sink = sink
      return true
    } catch {
      this.stop()
      return false
    }
  }

  stop(): void {
    try {
      this.node?.port.close()
    } catch {
      // 已关闭。
    }
    this.node?.disconnect()
    this.source?.disconnect()
    this.sink?.disconnect()
    void this.context?.close().catch(() => undefined)
    this.context = null
    this.node = null
    this.source = null
    this.sink = null
    this.seq = 0
  }
}

/**
 * 控制端：按发送侧时钟顺序调度播放 PCM 块，维持约 100ms 抖动缓冲；
 * 落后自动重启、领先过多自动追平，音量跟随 remoteVolume。
 */
export class RelayAudioPlayer {
  private context: AudioContext | null = null
  private gain: GainNode | null = null
  private nextTime = 0
  private volume = 1

  push(chunk: { sampleRate: number; data: string }): void {
    if (!this.context) {
      this.context = new AudioContext()
      this.gain = this.context.createGain()
      this.gain.gain.value = this.volume
      this.gain.connect(this.context.destination)
    }
    const context = this.context
    if (context.state === 'suspended') void context.resume()
    const samples = pcm16Base64ToFloat32(chunk.data)
    if (samples.length === 0) return
    const buffer = context.createBuffer(1, samples.length, chunk.sampleRate)
    // Float32Array<ArrayBufferLike> → Float32Array<ArrayBuffer>（TS 5.7 typed array 泛型）。
    buffer.copyToChannel(new Float32Array(samples), 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(this.gain as GainNode)
    const now = context.currentTime
    // 断流后重启缓冲；超前超过 500ms（对端积压/时间跳变）则追平。
    if (this.nextTime < now + 0.02 || this.nextTime > now + 0.5) {
      this.nextTime = now + 0.1
    }
    source.start(this.nextTime)
    this.nextTime += buffer.duration
  }

  setVolume(volume: number): void {
    this.volume = volume
    if (this.gain) this.gain.gain.value = volume
  }

  close(): void {
    try {
      this.gain?.disconnect()
    } catch {
      // 已关闭。
    }
    void this.context?.close().catch(() => undefined)
    this.context = null
    this.gain = null
    this.nextTime = 0
  }
}
