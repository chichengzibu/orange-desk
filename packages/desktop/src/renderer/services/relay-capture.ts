import type { QualityTargets, RelayFrame } from '@orange-desk/shared'
import { frameHasChanged } from '@orange-desk/shared'

export interface RelayCaptureOptions {
  stream: MediaStream
  sessionId: string
  /** 初始画面帧率，默认 12 fps；后续由自适应画质控制器调整。 */
  fps?: number
  /** 初始最大宽度，缩放后发送以控制中继带宽。 */
  maxWidth?: number
  onFrame(frame: RelayFrame): void
}

/** 画面连续静态时的强制心跳帧间隔（毫秒），保证控制端画面最终一致。 */
const IDLE_HEARTBEAT_MS = 2_000

interface CaptureTargets {
  fps: number
  jpegQuality: number
  maxWidth: number
}

/** 帧差统计（供界面展示与测试）。 */
export interface RelayCaptureStats {
  sent: number
  skipped: number
}

/** 将本地媒体流定时编码为 JPEG 帧，供中继通道发送。 */
export class RelayCapture {
  private readonly video: HTMLVideoElement
  private readonly canvas: HTMLCanvasElement
  private readonly context: CanvasRenderingContext2D | null
  private readonly targets: CaptureTargets
  private timer: number | null = null
  private running = false
  /** 上一帧 RGBA 采样，用于帧差检测；尺寸变化或首帧时为 null。 */
  private previousPixels: Uint8ClampedArray | null = null
  private previousSize = ''
  private lastSentAt = 0
  private stats: RelayCaptureStats = { sent: 0, skipped: 0 }

  constructor(private readonly options: RelayCaptureOptions) {
    this.video = document.createElement('video')
    this.video.muted = true
    this.video.playsInline = true
    this.video.srcObject = options.stream

    this.canvas = document.createElement('canvas')
    this.context = this.canvas.getContext('2d')
    this.targets = {
      fps: options.fps ?? 12,
      jpegQuality: 0.65,
      maxWidth: options.maxWidth ?? 1280,
    }
  }

  async start(): Promise<void> {
    if (this.running) return
    await this.video.play()
    this.running = true
    this.restartTimer()
  }

  /** 应用新的画质目标；帧率变化时立即重启定时器。 */
  applyTargets(targets: Pick<QualityTargets, 'fps' | 'jpegQuality' | 'maxWidth'>): void {
    const fpsChanged = Math.round(this.targets.fps) !== Math.round(targets.fps)
    this.targets.fps = targets.fps
    this.targets.jpegQuality = targets.jpegQuality
    this.targets.maxWidth = targets.maxWidth
    if (fpsChanged && this.running) this.restartTimer()
  }

  get currentTargets(): CaptureTargets {
    return { ...this.targets }
  }

  stop(): void {
    this.running = false
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
    this.video.srcObject = null
    this.previousPixels = null
    this.previousSize = ''
    this.lastSentAt = 0
    this.stats = { sent: 0, skipped: 0 }
  }

  /** 帧差统计：静态画面被跳过的帧数用于验证带宽优化效果。 */
  get frameStats(): RelayCaptureStats {
    return { ...this.stats }
  }

  private restartTimer(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    const interval = Math.max(1, Math.floor(1000 / Math.max(1, this.targets.fps)))
    this.timer = window.setInterval(() => this.captureFrame(), interval)
  }

  private captureFrame(): void {
    if (!this.running || !this.context || this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return
    }

    const sourceWidth = this.video.videoWidth
    const sourceHeight = this.video.videoHeight
    if (sourceWidth === 0 || sourceHeight === 0) return

    const scale = Math.min(1, this.targets.maxWidth / sourceWidth)
    const width = Math.max(1, Math.round(sourceWidth * scale))
    const height = Math.max(1, Math.round(sourceHeight * scale))

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }

    this.context.drawImage(this.video, 0, 0, width, height)

    // 帧差检测：与上一帧网格分块比较，静态画面跳过编码与发送，
    // 仅保留低频心跳帧兜底（光标变化、增量渲染最终一致）。
    const pixels = this.context.getImageData(0, 0, width, height).data
    const sizeKey = `${width}x${height}`
    if (
      this.previousPixels &&
      this.previousSize === sizeKey &&
      !frameHasChanged(this.previousPixels, pixels, width, height) &&
      Date.now() - this.lastSentAt < IDLE_HEARTBEAT_MS
    ) {
      this.previousPixels = pixels
      this.stats.skipped += 1
      return
    }
    this.previousPixels = pixels
    this.previousSize = sizeKey

    const dataUrl = this.canvas.toDataURL('image/jpeg', this.targets.jpegQuality)
    const data = dataUrl.split(',')[1]
    if (!data) return
    this.lastSentAt = Date.now()
    this.stats.sent += 1

    this.options.onFrame({
      sessionId: this.options.sessionId,
      width,
      height,
      timestamp: Date.now(),
      encoding: 'jpeg',
      data,
    })
  }
}
