// 验证多显示器稳定 ID 选择、原始分辨率捕获与失败路径。
const sources = [
  { id: 'screen:0', displayId: 'display-a', name: '主屏' },
  { id: 'screen:1', displayId: 'display-b', name: '扩展屏' },
]
let selectedSourceId = null
let constraints = null
let invalidTrack = false
let audioThrows = false
globalThis.window = { orangedesk: { desktop: { getSources: async () => sources } } }
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      getUserMedia: async (next) => {
        if (next.audio && audioThrows) throw new Error('no audio loopback device')
        constraints = next
        selectedSourceId = next.video.mandatory.chromeMediaSourceId
        const track = {
          kind: 'video',
          readyState: invalidTrack ? 'ended' : 'live',
          getSettings: () => (invalidTrack ? {} : { width: 2560, height: 1440, displaySurface: 'screen' }),
          stop: () => {},
        }
        const audioTrack = next.audio
          ? { kind: 'audio', readyState: 'live', stop: () => {} }
          : null
        const tracks = audioTrack ? [track, audioTrack] : [track]
        return {
          getVideoTracks: () => [track],
          getAudioTracks: () => (audioTrack ? [audioTrack] : []),
          getTracks: () => tracks,
        }
      },
    },
  },
})
const { CaptureService } = await import('../packages/desktop/src/renderer/services/capture-service.ts')
const service = new CaptureService()
const results = []
const check = (name, passed) => { results.push({ name, passed }); console.log(`${passed ? '通过' : '失败'}  ${name}`) }

check('枚举全部屏幕源', (await service.getSources()).length === 2)
const capture = await service.startCapture('screen:1')
check('按稳定源 ID 命中扩展屏', selectedSourceId === 'screen:1')
check('捕获不再硬编码压到 1080p', constraints.video.mandatory.maxWidth === undefined && constraints.video.mandatory.maxHeight === undefined)
check('默认采集帧率上限 60 fps（由自适应画质动态控制）', constraints.video.mandatory.maxFrameRate === 60)
check('默认随画面捕获系统声音', constraints.audio?.mandatory?.chromeMediaSource === 'desktop' && constraints.audio?.mandatory?.chromeMediaSourceId === 'screen:1')
const capture60 = await service.startCapture('screen:1', { withAudio: false })
check('可关闭声音仅采集画面', capture60.stream.getAudioTracks().length === 0 && capture60.audioCaptured === false)
check('关闭声音时不带 audio 约束', constraints.audio === undefined)
const capture120 = await service.startCapture('screen:0', { maxFrameRate: 120 })
check('帧率上限可放宽到 120 fps', constraints.video.mandatory.maxFrameRate === 120 && capture120.audioCaptured === true)
const captureClamped = await service.startCapture('screen:0', { maxFrameRate: 240 })
check('帧率上限夹取到 120', constraints.video.mandatory.maxFrameRate === 120 && captureClamped.audioCaptured === true)
audioThrows = true
const captureFallback = await service.startCapture('screen:0')
check('音频环回不可用时自动回退仅画面', captureFallback.audioCaptured === false && constraints.audio === undefined)
audioThrows = false
check('原始 2560×1440 采集有效', capture.stream.getVideoTracks()[0].getSettings().width === 2560)
let rejected = false
try { await service.startCapture('screen:missing') } catch { rejected = true }
check('无效屏幕源明确拒绝', rejected)
invalidTrack = true
rejected = false
try { await service.startCapture('screen:0') } catch { rejected = true }
check('无有效视频尺寸时明确失败', rejected)

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length ? 1 : 0
