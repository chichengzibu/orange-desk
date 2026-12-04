import type { QualityTargets } from '@orange-desk/shared'
import type { DesktopSource } from '../../preload/index'

export interface CaptureSession {
  stream: MediaStream
  stop(): void
  /** 按画质目标动态调整采集帧率与宽度；不支持时安全忽略。 */
  applyTargets(targets: QualityTargets): Promise<boolean>
  /** 是否成功捕获到系统音频（Linux 等无环回设备的环境会为 false）。 */
  audioCaptured: boolean
}

/** 捕获选项：屏幕必选，系统声音与帧率上限可选。 */
export interface CaptureOptions {
  /** 是否同时捕获系统声音（Chrome 桌面音频环回）。 */
  withAudio?: boolean
  /** 采集帧率上限，游戏场景可放宽到 120。 */
  maxFrameRate?: number
}

/** 采集帧率硬上限，与超清档 p2pFps=144 对齐，避免超高刷屏在无谓地消耗编码器与带宽。 */
export const CAPTURE_MAX_FRAME_RATE = 144

/** 屏幕捕获服务：通过主进程枚举屏幕，再以桌面媒体流方式采集。 */
export class CaptureService {
  async getSources(): Promise<DesktopSource[]> {
    return window.orangedesk.desktop.getSources()
  }

  async startCapture(sourceId?: string, options: CaptureOptions = {}): Promise<CaptureSession> {
    const sources = await this.getSources()
    const source = sourceId ? sources.find((item) => item.id === sourceId) : sources[0]
    if (!source) throw new Error('未找到可共享的屏幕')

    const maxFrameRate = Math.min(
      CAPTURE_MAX_FRAME_RATE,
      Math.max(1, Math.round(options.maxFrameRate ?? 60)),
    )
    const withAudio = options.withAudio !== false
    const baseConstraints = {
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: source.id,
          // 上限放宽，实际帧率由自适应画质通过 applyConstraints 动态控制。
          maxFrameRate,
        },
      },
    } as unknown as MediaStreamConstraints

    // 系统声音走 Chrome 的桌面音频环回；Linux 缺 PulseAudio 环回设备时会抛错，
    // 因此失败后必须回退到「仅画面」，不能让整个会话建立失败。
    let stream: MediaStream | null = null
    if (withAudio) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          ...baseConstraints,
          audio: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: source.id,
            },
          },
        } as unknown as MediaStreamConstraints)
      } catch {
        stream = null
      }
    }
    if (!stream) stream = await navigator.mediaDevices.getUserMedia(baseConstraints)

    const track = stream.getVideoTracks()[0]
    const settings = track?.getSettings()
    if (!track || track.readyState !== 'live' || !settings?.width || !settings?.height) {
      stream.getTracks().forEach((item) => item.stop())
      throw new Error('屏幕捕获未返回有效画面，请检查显示输出或改用窗口捕获')
    }
    const audioCaptured = stream.getAudioTracks().length > 0
    return {
      stream,
      stop: () => stream.getTracks().forEach((item) => item.stop()),
      audioCaptured,
      applyTargets: async (targets) => {
        if (track.readyState !== 'live') return false
        try {
          // P2P 直连不经 JSON 转发，帧率目标用 p2pFps（可达 120），
          // 并始终不超过用户设定的采集上限。
          const desiredFps = Math.max(targets.fps, targets.p2pFps ?? targets.fps)
          await track.applyConstraints({
            frameRate: { ideal: Math.min(desiredFps, CAPTURE_MAX_FRAME_RATE) },
            width: { ideal: targets.maxWidth },
          } as MediaTrackConstraints)
          return true
        } catch {
          // 部分平台锁定桌面采集参数，保持原样即可。
          return false
        }
      },
    }
  }
}
