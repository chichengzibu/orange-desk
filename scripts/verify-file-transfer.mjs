// 在 Node 中用最小 window 桩驱动渲染层文件服务，验证加密通道之外的真实落盘契约。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

globalThis.window = { setTimeout: (handler, delay) => setTimeout(handler, delay) }
const { FileTransferService, speedKbpsBetween } = await import('../packages/desktop/src/renderer/services/file-transfer.ts')
const { saveReceivedFile, safeFilename } = await import('../packages/desktop/src/main/services/file-save.ts')
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

const results = []
const check = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}
const sameBytes = (left, right) => left.length === right.length && left.every((value, index) => value === right[index])
const waitFor = async (predicate, timeout = 3_000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

const downloads = mkdtempSync(join(tmpdir(), 'orangedesk-file-test-'))
const saver = async (filename, base64, dir) => saveReceivedFile(dir ?? downloads, filename, base64)
const sender = new FileTransferService(saver)
const receiver = new FileTransferService(saver)
const sentMessages = []
sender.attach({
  send: (message) => { sentMessages.push(message.kind); receiver.handleMessage(message); return true },
  isReady: () => true,
  bufferedAmount: () => 0,
})
receiver.attach({ send: (message) => { sender.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })

const original = Uint8Array.from({ length: 30_000 }, (_, index) => (index * 17) % 256)
const fakeFile = {
  name: '验证文件.bin', size: original.length, type: 'application/octet-stream',
  slice(start, end) {
    const view = original.slice(start, end)
    return { arrayBuffer: async () => view.buffer }
  },
}
await sender.sendFile(fakeFile)
const receivedCompleted = await waitFor(() => receiver.list()[0]?.status === 'completed' && sender.list()[0]?.status === 'completed')
const receivedRecord = receiver.list()[0]
const disk = receivedRecord?.savedPath ? readFileSync(receivedRecord.savedPath) : null
const expectedHash = createHash('sha256').update(original).digest('hex')
check('发送端记录为已完成', sender.list()[0]?.status === 'completed')
check('接收端等待落盘后记录为已完成', receivedCompleted)
check('文件头与结束消息各发送一次', sentMessages.filter((kind) => kind === 'file-start').length === 1 && sentMessages.filter((kind) => kind === 'file-end').length === 1)
check('接收端进度等于文件大小', receivedRecord?.transferred === original.length)
check('接收文件真实写入下载目录', Boolean(disk))
check('落盘内容与源文件逐字节一致', Boolean(disk && sameBytes(original, disk)))
check('落盘 SHA-256 与源文件一致', receivedRecord?.sha256 === expectedHash)
check('发送端依据落盘回执完成且哈希一致', sender.list()[0]?.status === 'completed' && sender.list()[0]?.sha256 === expectedHash)
check('文件名路径穿越被收敛', safeFilename('../../etc/passwd') === 'passwd')
const collision = await saver('验证文件.bin', Buffer.from('第二个文件').toString('base64'))
check('重名文件自动追加序号且不覆盖', collision.path !== receivedRecord.savedPath && readFileSync(collision.path, 'utf8') === '第二个文件' && sameBytes(original, disk))

const incomplete = new FileTransferService(saver)
incomplete.attach({ send: () => true, isReady: () => true, bufferedAmount: () => 0 })
incomplete.handleMessage({ kind: 'file-start', meta: { id: 'incomplete', name: '缺片.bin', size: 10, mime: 'application/octet-stream', chunkSize: 4, totalChunks: 3, createdAt: Date.now() } })
incomplete.handleMessage({ kind: 'file-chunk', chunk: { id: 'incomplete', index: 0, data: Buffer.from('abcd').toString('base64') } })
incomplete.handleMessage({ kind: 'file-end', result: { id: 'incomplete', ok: true } })
await waitFor(() => incomplete.list()[0]?.status === 'failed')
check('缺片文件不会落盘且标记失败', incomplete.list()[0]?.status === 'failed' && !incomplete.list()[0]?.savedPath)

const cancelled = new FileTransferService(saver)
cancelled.attach({ send: () => true, isReady: () => true, bufferedAmount: () => 0 })
cancelled.handleMessage({ kind: 'file-start', meta: { id: 'cancel', name: '取消.txt', size: 4, mime: 'text/plain', chunkSize: 4, totalChunks: 1, createdAt: Date.now() } })
cancelled.cancel('cancel')
check('取消未完成传输', cancelled.list()[0]?.status === 'cancelled')

// ---- 上传到指定目录（远程文件管理「上传到此处」） ----
const targetDir = mkdtempSync(join(tmpdir(), 'orangedesk-file-target-'))
const dirMessages = []
const dirSender = new FileTransferService(saver)
const dirReceiver = new FileTransferService(saver)
dirSender.attach({
  send: (message) => { dirMessages.push(message); dirReceiver.handleMessage(message); return true },
  isReady: () => true,
  bufferedAmount: () => 0,
})
dirReceiver.attach({ send: (message) => { dirSender.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })
await dirSender.sendFile(fakeFile, { targetDir })
const dirDone = await waitFor(() => dirReceiver.list()[0]?.status === 'completed' && dirSender.list()[0]?.status === 'completed')
const dirRecord = dirReceiver.list()[0]
const dirStart = dirMessages.find((message) => message.kind === 'file-start')
check('文件头携带目标目录', dirStart?.meta?.targetDir === targetDir)
check(
  '目标目录上传真实写入指定目录且内容一致',
  dirDone && Boolean(dirRecord?.savedPath) && dirRecord.savedPath.startsWith(targetDir) && sameBytes(original, readFileSync(dirRecord.savedPath)),
)
check('未指定目标目录仍写入默认下载目录', Boolean(receivedRecord?.savedPath) && receivedRecord.savedPath.startsWith(downloads))
rmSync(targetDir, { recursive: true, force: true })

// ---- 传输实时速度与剩余时间 ----
check(
  '速度采样纯函数：2 秒传 5000 字节 = 20 kbps',
  speedKbpsBetween({ at: 0, bytes: 0 }, { at: 2000, bytes: 5000 }) === 20,
)
check(
  '速度采样纯函数：零间隔或字节倒退返回 0',
  speedKbpsBetween({ at: 5, bytes: 10 }, { at: 5, bytes: 20 }) === 0 &&
    speedKbpsBetween({ at: 0, bytes: 20 }, { at: 10, bytes: 10 }) === 0,
)
check(
  '传输记录速度字段与会话页速度/剩余时间文案接线',
  readFileSync(join(repoRoot, 'packages/shared/dist/domain/data-channel.d.ts'), 'utf8').includes('speedKbps') &&
    readFileSync(join(repoRoot, 'packages/desktop/src/renderer/views/SessionView.vue'), 'utf8').includes('formatSpeed') &&
    readFileSync(join(repoRoot, 'packages/desktop/src/renderer/views/SessionView.vue'), 'utf8').includes('etaSeconds') &&
    readFileSync(join(repoRoot, 'packages/desktop/src/renderer/i18n/zh-CN.ts'), 'utf8').includes('session.etaSeconds') &&
    readFileSync(join(repoRoot, 'packages/desktop/src/renderer/i18n/en.ts'), 'utf8').includes('session.etaSeconds'),
)

rmSync(downloads, { recursive: true, force: true })
const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length ? 1 : 0
