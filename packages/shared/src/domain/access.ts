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
export type QualityProfile = 'smooth' | 'balanced' | 'sharp'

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

/** 三档画质目标（等级 0 最省流，2 最清晰）。 */
const LEVEL_LOW: QualityTargets = { fps: 8, jpegQuality: 0.5, maxWidth: 960, maxBitrateKbps: 700, p2pFps: 15 }
const LEVEL_MID: QualityTargets = { fps: 15, jpegQuality: 0.68, maxWidth: 1280, maxBitrateKbps: 1800, p2pFps: 30 }
const LEVEL_HIGH: QualityTargets = { fps: 24, jpegQuality: 0.82, maxWidth: 1920, maxBitrateKbps: 5000, p2pFps: 120 }

export const QUALITY_LEVELS: readonly QualityTargets[] = [LEVEL_LOW, LEVEL_MID, LEVEL_HIGH]

/** 画质偏好对应的初始等级。 */
export const QUALITY_PROFILE_LEVEL: Record<QualityProfile, number> = {
  smooth: 0,
  balanced: 1,
  sharp: 2,
}

/** 依据等级取画质目标，超出范围时夹取到合法档位。 */
export function qualityTargetsForLevel(level: number): QualityTargets {
  const index = Math.max(0, Math.min(QUALITY_LEVELS.length - 1, Math.round(level)))
  if (index === 0) return { ...LEVEL_LOW }
  if (index === 1) return { ...LEVEL_MID }
  return { ...LEVEL_HIGH }
}
