// 验证“添加一次长期记住”：密钥交换、会话绑定证明、重放拦截、持久化与移除。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { TrustedDeviceStore } = await import(
  '../packages/desktop/src/main/services/trusted-device-store.ts'
)
const { createAccessProof, base64ToBytes } = await import('../packages/shared/dist/index.js')

const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

const directory = mkdtempSync(join(tmpdir(), 'orangedesk-trust-'))
const filePath = join(directory, 'trusted-devices.json')
const store = new TrustedDeviceStore(filePath)
await store.load()

check('初始没有已记住设备', store.list().length === 0)
const secret = store.grant('device-1', '办公室主机', 'windows')
check('授权生成 32 字节共享密钥', base64ToBytes(secret).length === 32)
check('设备被记住', store.has('device-1'))
check('摘要不泄露密钥', !JSON.stringify(store.list()).includes(secret))

const parts = { sessionId: 'session-1', hostId: 'device-1', controllerId: 'controller-1' }
const proof = await createAccessProof(base64ToBytes(secret), parts)
check('会话绑定证明通过', (await store.verify('device-1', parts, proof)) === 'ok')
check('同一会话证明不可重放', (await store.verify('device-1', parts, proof)) === 'replayed')

const otherSession = { ...parts, sessionId: 'session-2' }
const tampered = await createAccessProof(base64ToBytes(secret), otherSession)
check('篡改会话标识被拒绝', (await store.verify('device-1', parts, tampered)) === 'invalid-proof')

await settle()
const reloaded = new TrustedDeviceStore(filePath)
await reloaded.load()
check('重启后仍记住设备', reloaded.has('device-1'))
const freshProof = await createAccessProof(base64ToBytes(secret), {
  sessionId: 'session-3',
  hostId: 'device-1',
  controllerId: 'controller-1',
})
check('重启后密钥仍然有效', (await reloaded.verify('device-1', {
  sessionId: 'session-3',
  hostId: 'device-1',
  controllerId: 'controller-1',
}, freshProof)) === 'ok')

reloaded.learn('host-2', '家里主机', 'macos', secret)
check('控制端可记住对端', reloaded.getSecret('host-2') === secret)
check('未知设备拒绝连接', (await reloaded.verify('unknown', parts, proof)) === 'disabled')
reloaded.touch('device-1')
check('最近连接时间被更新', reloaded.list().some((item) => item.id === 'device-1' && item.lastConnectedAt > 0))
reloaded.remove('device-1')
check('移除后不再记住', !reloaded.has('device-1'))

rmSync(directory, { recursive: true, force: true })
const passed = results.filter((item) => item.passed).length
console.log(`\n已记住设备验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
