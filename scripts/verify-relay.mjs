// 直接驱动渲染层的 RelaySession，验证中继控制、数据消息格式与限速背压。
globalThis.window = { setTimeout: (handler, delay) => setTimeout(handler, delay), clearTimeout: (timer) => clearTimeout(timer) }
const { RelaySession } = await import('../packages/desktop/src/renderer/services/relay-session.ts')

const results = []
function check(name, passed) {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

const sent = []
const signaling = {
  send: (type, payload) => {
    sent.push({ type, payload })
  },
}

const received = []
const errors = []
const relay = new RelaySession({
  signaling,
  sessionId: 'relay-session-1',
  remoteId: 'host-1',
  onDataMessage: (message) => received.push(message),
  onError: (message) => errors.push(message),
})

check('初始状态未激活', !relay.isActive)

relay.start()
check('启动发送 relay-start', sent[0]?.type === 'relay-start' && sent[0]?.payload.sessionId === 'relay-session-1')

const delivered = relay.sendData({ kind: 'clipboard', text: '来自中继' })
check(
  '数据消息包含会话与目标设备',
  delivered &&
    sent[1]?.type === 'relay-data' &&
    sent[1]?.payload.targetId === 'host-1' &&
    sent[1]?.payload.message.text === '来自中继',
)

relay.sendFrame({
  sessionId: 'relay-session-1',
  width: 640,
  height: 360,
  timestamp: 1,
  encoding: 'jpeg',
  data: 'ZmFrZQ==',
})
check(
  '画面帧包含 base64 数据',
  sent[2]?.type === 'relay-frame' && sent[2]?.payload.frame.data === 'ZmFrZQ==',
)

relay.stop('测试结束')
check('停止发送 relay-stop', sent[3]?.type === 'relay-stop' && sent[3]?.payload.reason === '测试结束')
check('停止后拒绝发送数据', relay.sendData({ kind: 'clipboard', text: '不应发送' }) === false)
check('停止后状态为未激活', !relay.isActive)

const failingRelay = new RelaySession({
  signaling: {
    send: () => {
      throw new Error('信令已断开')
    },
  },
  sessionId: 's',
  remoteId: 'h',
  onDataMessage: () => {},
  onError: (message) => errors.push(message),
})
failingRelay.start()
failingRelay.sendData({ kind: 'clipboard', text: 'x' })
check('发送异常通过 onError 上报', errors.includes('信令已断开'))

check('接收回调未被本端发送误触发', received.length === 0)

// 被动进入中继的一方（收到 relay-start 的被控端）必须真正激活，否则画面与数据都会被丢弃。
const passiveSent = []
const passive = new RelaySession({
  signaling: { send: (type, payload) => passiveSent.push({ type, payload }) },
  sessionId: 'relay-session-2',
  remoteId: 'controller-2',
  onDataMessage: () => {},
  onError: () => {},
})
check('被动方初始未激活', !passive.isActive)
passive.activate()
check('被动激活后状态为激活', passive.isActive)
const passiveData = passive.sendData({ kind: 'clipboard', text: '被动方数据' })
check('被动方可发送业务数据', passiveData && passiveSent[0]?.type === 'relay-data')
passive.sendFrame({
  sessionId: 'relay-session-2',
  width: 320,
  height: 180,
  timestamp: 2,
  encoding: 'jpeg',
  data: 'cGFzc2l2ZQ==',
})
check('被动方可发送画面帧', passiveSent[1]?.type === 'relay-frame')
check('被动激活不重复广播 relay-start', !passiveSent.some((item) => item.type === 'relay-start'))
passive.release()
check('release 不广播 relay-stop', !passive.isActive && !passiveSent.some((item) => item.type === 'relay-stop'))

const pacedSent = []
const paced = new RelaySession({
  signaling: { send: (type, payload) => pacedSent.push({ type, payload, at: Date.now() }) },
  sessionId: 'paced', remoteId: 'host', onDataMessage: () => {}, onError: () => {},
})
paced.activate()
for (let index = 0; index < 45; index += 1) paced.sendData({ kind: 'clipboard', text: String(index) })
check('突发数据进入队列并暴露背压', paced.bufferedAmount > 0 && pacedSent.length === 1)
await new Promise((resolve) => setTimeout(resolve, 80))
check('后台节流下首批仍保持有界突发', pacedSent.length === 1 && paced.bufferedAmount > 0)
await new Promise((resolve) => setTimeout(resolve, 150))
check('第二批按 100ms 节奏持续发送', pacedSent.length >= 11 && pacedSent.length <= 21 && paced.bufferedAmount > 0)
await new Promise((resolve) => setTimeout(resolve, 550))
check('剩余数据按批次排空', pacedSent.length === 45 && paced.bufferedAmount === 0)
check('批次间隔满足信令限流预算', pacedSent[1].at - pacedSent[0].at >= 80)
paced.release()

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length === 0 ? 0 : 1
