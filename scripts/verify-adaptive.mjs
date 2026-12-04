import {
  AdaptiveQualityController,
  DEFAULT_QUALITY_CONFIG,
  networkPressure,
  QUALITY_HYSTERESIS_DOWN,
  QUALITY_HYSTERESIS_UP,
  QUALITY_LEVELS,
  QUALITY_PROFILE_LEVEL,
  qualityTargetsForLevel,
} from '../packages/shared/dist/index.js'

const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

const sample = (overrides = {}) => ({
  mode: 'p2p',
  candidateType: 'host',
  rttMs: 20,
  inboundKbps: 2_000,
  outboundKbps: 1_000,
  encrypted: true,
  updatedAt: Date.now(),
  ...overrides,
})

// ---------- 档位表 ----------
const low = qualityTargetsForLevel(0)
const mid = qualityTargetsForLevel(1)
const high = qualityTargetsForLevel(2)
const ultra = qualityTargetsForLevel(3)
check(
  '四档画质目标随等级单调递增',
  low.fps < mid.fps && mid.fps < high.fps && high.fps < ultra.fps &&
    low.jpegQuality < mid.jpegQuality && mid.jpegQuality < high.jpegQuality && high.jpegQuality < ultra.jpegQuality &&
    low.maxWidth < mid.maxWidth && mid.maxWidth < high.maxWidth && high.maxWidth < ultra.maxWidth &&
    low.maxBitrateKbps < mid.maxBitrateKbps && mid.maxBitrateKbps < high.maxBitrateKbps && high.maxBitrateKbps < ultra.maxBitrateKbps,
)
check('档位表包含四档', QUALITY_LEVELS.length === 4)
check('低于下界的等级夹取到最省流档', JSON.stringify(qualityTargetsForLevel(-9)) === JSON.stringify(low))
check('高于上界的等级夹取到超清档', JSON.stringify(qualityTargetsForLevel(99)) === JSON.stringify(ultra))
check(
  '画质目标数值均在合法范围',
  QUALITY_LEVELS.every(
    (t) =>
      t.fps > 0 && t.fps <= 60 &&
      (t.p2pFps === undefined || t.p2pFps <= 144) &&
      t.jpegQuality > 0 && t.jpegQuality <= 1 &&
      t.maxWidth > 0 && t.maxWidth <= 3840 && t.maxBitrateKbps > 0,
  ),
)
check('默认配置为均衡档且启用自适应', DEFAULT_QUALITY_CONFIG.enabled && DEFAULT_QUALITY_CONFIG.profile === 'balanced')
check(
  '画质偏好映射到初始等级',
  QUALITY_PROFILE_LEVEL.smooth === 0 && QUALITY_PROFILE_LEVEL.balanced === 1 &&
    QUALITY_PROFILE_LEVEL.sharp === 2 && QUALITY_PROFILE_LEVEL.ultra === 3,
)
check('超清档对标 4K144：3840 宽 / p2pFps 144', ultra.maxWidth === 3840 && ultra.p2pFps === 144)

// ---------- 网络压力折算 ----------
check('低延迟直连不降档', networkPressure(sample()) === 0)
check('RTT 80ms 以内不降档', networkPressure(sample({ rttMs: 80 })) === 0)
check('RTT 100ms 经 TURN 折算为降 1 档', networkPressure(sample({ candidateType: 'relay', rttMs: 100 })) === 1)
check('中继模式折算为降 1 档', networkPressure(sample({ mode: 'relay' })) === 1)
check('高延迟 P2P 折算为降 1 档', networkPressure(sample({ rttMs: 200 })) === 1)
check('高延迟中继折算为降 2 档', networkPressure(sample({ mode: 'relay', rttMs: 250 })) === 2)
check('压力级数不超过 2', networkPressure(sample({ mode: 'relay', rttMs: 9999 })) === 2)

// ---------- 控制器初始状态 ----------
const smooth = new AdaptiveQualityController({ enabled: true, profile: 'smooth' })
const balanced = new AdaptiveQualityController({ enabled: true, profile: 'balanced' })
const sharp = new AdaptiveQualityController({ enabled: true, profile: 'sharp' })
check(
  '控制器按画质偏好初始化等级',
  smooth.currentLevel === 0 && balanced.currentLevel === 1 && sharp.currentLevel === 2,
)
check('默认配置副本不被外部修改', JSON.stringify(balanced.configSnapshot) === JSON.stringify({ enabled: true, profile: 'balanced' }))

// ---------- 关闭自适应 ----------
const disabled = new AdaptiveQualityController({ enabled: false, profile: 'sharp' })
const badSample = sample({ mode: 'relay', rttMs: 500 })
for (let index = 0; index < 10; index += 1) disabled.update(badSample)
check(
  '关闭自适应后画质固定在偏好档位',
  disabled.currentLevel === 2 && disabled.update(badSample).fps === high.fps,
)

// ---------- 非对称滞回 ----------
const controller = new AdaptiveQualityController({ enabled: true, profile: 'sharp' })
for (let index = 0; index < QUALITY_HYSTERESIS_DOWN - 1; index += 1) controller.update(badSample)
check(`连续 ${QUALITY_HYSTERESIS_DOWN - 1} 次拥塞样本不降档`, controller.currentLevel === 2)
controller.update(badSample)
check(`第 ${QUALITY_HYSTERESIS_DOWN} 次拥塞样本才降一档`, controller.currentLevel === 1)
for (let index = 0; index < QUALITY_HYSTERESIS_DOWN; index += 1) controller.update(badSample)
check('持续拥塞继续降档但不越下界', controller.currentLevel === 0)
for (let index = 0; index < 5; index += 1) controller.update(badSample)
check('降档到下界后保持为 0', controller.currentLevel === 0)

const goodSample = sample()
for (let index = 0; index < QUALITY_HYSTERESIS_UP - 1; index += 1) controller.update(goodSample)
check(`连续 ${QUALITY_HYSTERESIS_UP - 1} 次恢复样本不升档`, controller.currentLevel === 0)
controller.update(goodSample)
check(`第 ${QUALITY_HYSTERESIS_UP} 次恢复样本才升一档`, controller.currentLevel === 1)
check('升档速度慢于降档', QUALITY_HYSTERESIS_UP > QUALITY_HYSTERESIS_DOWN)

// ---------- 配置变更与空样本 ----------
controller.setConfig({ enabled: true, profile: 'smooth' })
check('切换画质偏好立即重置等级', controller.currentLevel === 0)
controller.setConfig({ enabled: false, profile: 'sharp' })
check('关闭自适应时按新偏好重置等级', controller.currentLevel === 2)
controller.setConfig({ enabled: true, profile: 'sharp' })
const beforeNull = controller.currentLevel
const nullTarget = controller.update(null)
check('空采样不改变档位但返回有效目标', controller.currentLevel === beforeNull && nullTarget.fps === high.fps)

// ---------- 中继场景收敛 ----------
const relayController = new AdaptiveQualityController({ enabled: true, profile: 'balanced' })
for (let index = 0; index < 20; index += 1) relayController.update(badSample)
const relayTarget = relayController.update(badSample)
check(
  '高延迟中继下收敛到省流目标',
  relayController.currentLevel === 0 && relayTarget.fps === low.fps && relayTarget.maxWidth === low.maxWidth,
)

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length) {
  console.log('失败项：', failed.map((item) => item.name).join('、'))
  process.exitCode = 1
}
