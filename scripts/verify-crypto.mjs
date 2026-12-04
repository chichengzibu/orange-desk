// 验证端到端加密：ECDH 密钥协商、SAS、AES-GCM 封包、篡改检测与安全信道顺序。
globalThis.window = {
  setTimeout: (handler, delay) => setTimeout(handler, delay),
  clearTimeout: (timer) => clearTimeout(timer),
}

const { SessionCrypto } = await import(
  '../packages/desktop/src/renderer/services/session-crypto.ts'
)
const { SecureChannel } = await import(
  '../packages/desktop/src/renderer/services/secure-channel.ts'
)
const { E2EE_VERSION } = await import('../packages/shared/dist/index.js')

const results = []
function check(name, passed) {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

async function waitFor(predicate, timeout = 3_000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

const alice = new SessionCrypto()
const bob = new SessionCrypto()
const alicePublicKey = await alice.initialize()
const bobPublicKey = await bob.initialize()
check('双端生成不同公钥', typeof alicePublicKey === 'string' && alicePublicKey !== bobPublicKey)

const sasAlice = await alice.acceptRemotePublicKey(bobPublicKey)
const sasBob = await bob.acceptRemotePublicKey(alicePublicKey)
check('双端派生一致的 6 位 SAS 校验码', sasAlice === sasBob && /^\d{6}$/.test(sasAlice))
check('双端加密状态就绪', alice.isReady && bob.isReady)

// 竞态回归：收到对端公钥时的补偿初始化可能与正常流程并发进入 initialize()，
// 若各自生成密钥对，广播公钥会与本端私钥错配，导致双端 SAS 不一致。
const raceA = new SessionCrypto()
const raceB = new SessionCrypto()
const [raceAPub1, raceAPub2, raceBPub] = await Promise.all([
  raceA.initialize(),
  raceA.initialize(),
  raceB.initialize(),
])
check('并发 initialize 复用同一密钥对', raceAPub1 === raceAPub2 && typeof raceAPub1 === 'string')
const raceSasA = await raceA.acceptRemotePublicKey(raceBPub)
const raceSasB = await raceB.acceptRemotePublicKey(raceAPub1)
check('并发初始化后双端 SAS 仍一致', raceSasA === raceSasB && /^\d{6}$/.test(raceSasA))
raceA.reset()
check('reset 后可重新生成密钥对', (await raceA.initialize()) !== raceAPub1)

const business = { kind: 'clipboard', text: '机密剪贴板内容', image: 'AAAA' }
const sealed = await alice.seal(business)
check('封包标记为 sealed 且版本正确', sealed.kind === 'sealed' && sealed.v === E2EE_VERSION)
check(
  '线路数据中不含明文',
  !JSON.stringify(sealed).includes('机密剪贴板内容') &&
    typeof sealed.iv === 'string' &&
    typeof sealed.data === 'string',
)
const opened = await bob.open(sealed)
check('对端解密还原业务消息', JSON.stringify(opened) === JSON.stringify(business))

const tampered = { ...sealed, data: `${sealed.data.slice(0, -4)}AAAA` }
check('篡改密文被拒绝', (await bob.open(tampered)) === null)
check('版本不匹配被拒绝', (await bob.open({ ...sealed, v: E2EE_VERSION + 1 })) === null)
check('嵌套 sealed 消息被拒绝', (await bob.open(await alice.seal(sealed))) === null)

const wireMessages = []
const delivered = []
const errors = []
const raw = {
  send: (message) => {
    wireMessages.push(message)
    return true
  },
  isReady: () => true,
  bufferedAmount: () => 0,
}
const outgoing = new SecureChannel(alice, raw, () => {}, (message) => errors.push(message))
const incoming = new SecureChannel(
  bob,
  { send: () => true, isReady: () => true, bufferedAmount: () => 0 },
  (message) => delivered.push(message),
  (message) => errors.push(message),
)

const sequence = [
  { kind: 'input', event: { type: 'mouse-move', x: 1, y: 2, screenWidth: 10, screenHeight: 10 } },
  { kind: 'clipboard', text: '第二条' },
  { kind: 'file-state-request', id: 'file-1' },
]
sequence.forEach((message) => outgoing.send(message))
const flushed = await waitFor(() => wireMessages.length === sequence.length)
check('全部业务消息已加密投递', flushed && wireMessages.every((item) => item.kind === 'sealed'))
wireMessages.forEach((message) => incoming.receive(message))
const received = await waitFor(() => delivered.length === sequence.length)
check('解密后按原顺序还原消息', received && JSON.stringify(delivered) === JSON.stringify(sequence))
check('解密过程无错误', errors.length === 0)

alice.reset()
check('重置后清除密钥与校验码', !alice.isReady && alice.shortCode === null)

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length === 0 ? 0 : 1
