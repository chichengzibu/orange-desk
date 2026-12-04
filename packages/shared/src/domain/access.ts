/** 连接凭据模式：配对码人工确认 / 无人值守免确认。 */
export type AccessMode = 'pairing' | 'unattended' | 'trusted'

/** 本机无人值守访问状态（不含密钥内容）。 */
export interface AccessStatus {
  enabled: boolean
  configured: boolean
  /** 因连续校验失败而剩余锁定的毫秒数。 */
  remainingLockMs: number
}

/** 画质偏好档位，决定自适应上限。 */
export type QualityProfile = 'smooth' | 'balanced' | 'sharp' | 'ultra'

/** 自适应画质配置，保存在本地设置中。 */
export interface AdaptiveQualityConfig {
  enabled: boolean
  profile: QualityProfile
}

export const DEFAULT_QUALITY_CONFIG: AdaptiveQualityConfig = {
  enabled: true,
  profile: 'balanced',
}

/**
 * 画质调控目标：
 * - 中继模式使用 fps / jpegQuality / maxWidth 控制 JPEG 采集；
 * - P2P 模式使用 maxBitrateKbps 约束视频发送端码率。
 */
export interface QualityTargets {
  fps: number
  jpegQuality: number
  maxWidth: number
  maxBitrateKbps: number
  /**
   * P2P 直连时的采集帧率目标；中继模式仍用 fps（受信令限流约束）。
   * 直连不经 JSON 转发，可以把帧率拉高换取游戏级流畅度。
   */
  p2pFps?: number
}

/** 四档画质目标（等级 0 最省流，3 对标 4K144 游戏级）。 */
const LEVEL_LOW: QualityTargets = { fps: 8, jpegQuality: 0.5, maxWidth: 960, maxBitrateKbps: 700, p2pFps: 15 }
const LEVEL_MID: QualityTargets = { fps: 15, jpegQuality: 0.68, maxWidth: 1280, maxBitrateKbps: 1800, p2pFps: 30 }
const LEVEL_HIGH: QualityTargets = { fps: 24, jpegQuality: 0.82, maxWidth: 1920, maxBitrateKbps: 5000, p2pFps: 120 }
/**
 * 超清档：4K 采集 + 144fps 目标 + 50Mbps 码率，对标商用远控的高清游戏模式。
 * 实际能否吃满取决于被控端编码器吞吐（硬件编码）与链路带宽；
 * 中继模式仍按 fps/jpegQuality/maxWidth 降档，避免 JSON 帧转发撑爆信令。
 */
const LEVEL_ULTRA: QualityTargets = { fps: 30, jpegQuality: 0.9, maxWidth: 3840, maxBitrateKbps: 50000, p2pFps: 144 }

export const QUALITY_LEVELS: readonly QualityTargets[] = [LEVEL_LOW, LEVEL_MID, LEVEL_HIGH, LEVEL_ULTRA]

/** 画质偏好对应的初始等级。 */
export const QUALITY_PROFILE_LEVEL: Record<QualityProfile, number> = {
  smooth: 0,
  balanced: 1,
  sharp: 2,
  ultra: 3,
}

/** 依据等级取画质目标，超出范围时夹取到合法档位。 */
export function qualityTargetsForLevel(level: number): QualityTargets {
  const index = Math.max(0, Math.min(QUALITY_LEVELS.length - 1, Math.round(level)))
  if (index === 0) return { ...LEVEL_LOW }
  if (index === 1) return { ...LEVEL_MID }
  if (index === 2) return { ...LEVEL_HIGH }
  return { ...LEVEL_ULTRA }
}
