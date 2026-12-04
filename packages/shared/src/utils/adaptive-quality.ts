import { QUALITY_HYSTERESIS_DOWN, QUALITY_HYSTERESIS_UP } from '../constants.js'
import {
  qualityTargetsForLevel,
  QUALITY_LEVELS,
  QUALITY_PROFILE_LEVEL,
  type AdaptiveQualityConfig,
  type QualityTargets,
} from '../domain/access.js'
import type { ConnectionQuality } from '../domain/connection.js'

const MAX_LEVEL = QUALITY_LEVELS.length - 1

/**
 * 依据连接质量动态调整画质目标。
 * 纯逻辑、无副作用：输入质量样本，输出期望的采集/码率参数，便于单元测试。
 * 采用非对称滞回——拥塞时快速降档，恢复时缓慢升档，避免画质来回抖动。
 */
export class AdaptiveQualityController {
  private config: AdaptiveQualityConfig
  private level: number
  private downStreak = 0
  private upStreak = 0

  constructor(config: AdaptiveQualityConfig) {
    this.config = { ...config }
    this.level = QUALITY_PROFILE_LEVEL[config.profile]
  }

  get currentLevel(): number {
    return this.level
  }

  get configSnapshot(): AdaptiveQualityConfig {
    return { ...this.config }
  }

  /** 新会话开始时恢复用户偏好并清空滞回计数。 */
  reset(config: AdaptiveQualityConfig): void {
    this.config = { ...config }
    this.level = QUALITY_PROFILE_LEVEL[config.profile]
    this.downStreak = 0
    this.upStreak = 0
  }

  setConfig(config: AdaptiveQualityConfig): void {
    const profileChanged = this.config.profile !== config.profile
    const enabledChanged = this.config.enabled !== config.enabled
    this.config = { ...config }
    if (profileChanged || enabledChanged) {
      this.level = QUALITY_PROFILE_LEVEL[config.profile]
      this.downStreak = 0
      this.upStreak = 0
    }
  }

  /** 喂入一次质量采样，返回当前应应用的画质目标。 */
  update(sample: ConnectionQuality | null): QualityTargets {
    if (!this.config.enabled || !sample) {
      this.downStreak = 0
      this.upStreak = 0
      if (!this.config.enabled) this.level = QUALITY_PROFILE_LEVEL[this.config.profile]
      return qualityTargetsForLevel(this.level)
    }

    const base = QUALITY_PROFILE_LEVEL[this.config.profile]
    const pressure = networkPressure(sample)
    const desired = Math.max(0, base - pressure)

    if (desired < this.level) {
      this.downStreak += 1
      this.upStreak = 0
      if (this.downStreak >= QUALITY_HYSTERESIS_DOWN) {
        this.level = Math.max(0, this.level - 1)
        this.downStreak = 0
      }
    } else if (desired > this.level) {
      this.upStreak += 1
      this.downStreak = 0
      if (this.upStreak >= QUALITY_HYSTERESIS_UP) {
        this.level = Math.min(MAX_LEVEL, this.level + 1)
        this.upStreak = 0
      }
    } else {
      this.downStreak = 0
      this.upStreak = 0
    }

    return qualityTargetsForLevel(this.level)
  }
}

/** 把 RTT、路径类型与连接模式折算成降档级数（0-2）。 */
export function networkPressure(sample: ConnectionQuality): number {
  let pressure = 0
  // 中继走信令服务转发，服务端带宽与 JSON 编码开销都更高，优先级最高的降档信号。
  if (sample.mode === 'relay') pressure += 2
  // 经 TURN 中继的 P2P 同样受限。
  else if (sample.candidateType === 'relay') pressure += 1

  if (sample.rttMs !== null) {
    if (sample.rttMs > 180) pressure += 2
    else if (sample.rttMs > 80) pressure += 1
  }

  return Math.min(2, Math.floor(pressure / 2))
}
