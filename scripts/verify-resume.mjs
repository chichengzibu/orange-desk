// 模拟通道中断后的断点续传，验证只补发缺失分片、内容完整并真实落盘。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

globalThis.window = { setTimeout: (handler, delay) => setTimeout(handler, delay) }
const { FileTransferService } = await import('../packages/desktop/src/renderer/services/file-transfer.ts')
const { saveReceivedFile } = await import('../packages/desktop/src/main/services/file-save.ts')
const { FILE_CHUNK_SIZE, chunkCount, encodeChunkBitmap, decodeMissingChunks } = await import('../packages/shared/dist/index.js')

const results = []
const check = (name, passed) => { results.push({ name, passed }); console.log(`${passed ? '通过' : '失败'}  ${name}`) }
const sameBytes = (left, right) => left.length === right.length && left.every((value, index) => value === right[index])
const waitFor = async (predicate, timeout = 3_000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) return false
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return true
}

const bitmap = encodeChunkBitmap(['a', undefined, 'b'])
check('分片位图正确标记已收分片', JSON.stringify(decodeMissingChunks(bitmap, 3)) === '[1]')
check('空位图返回全部缺失索引', JSON.stringify(decodeMissingChunks('', 3)) === '[0,1,2]')

const original = Uint8Array.from({ length: FILE_CHUNK_SIZE * 2 + 137 }, (_, index) => (index * 41 + 7) % 256)
const totalChunks = chunkCount(original.length, FILE_CHUNK_SIZE)
check('测试文件跨 3 个分片', totalChunks === 3)
const fakeFile = {
  name: '断点续传验证.bin', size: original.length, type: 'application/octet-stream',
  slice(start, end) { const view = original.slice(start, end); return { arrayBuffer: async () => view.buffer } },
}

const downloads = mkdtempSync(join(tmpdir(), 'orangedesk-resume-test-'))
const saver = async (filename, base64) => saveReceivedFile(downloads, filename, base64)
const sender = new FileTransferService(saver)
const receiver = new FileTransferService(saver)
const wire = { toReceiver: () => true, toSender: () => true }
const senderSink = { send: (message) => wire.toReceiver(message), isReady: () => true, bufferedAmount: () => 0 }
const receiverSink = { send: (message) => wire.toSender(message), isReady: () => true, bufferedAmount: () => 0 }
let phase = 'initial'
let chunksBeforeCut = 0
let chunksAfterCut = 0
let cutDone = false
wire.toReceiver = (message) => {
  if (phase === 'resume' && message.kind === 'file-chunk') chunksAfterCut += 1
  receiver.handleMessage(message)
  if (phase === 'initial' && message.kind === 'file-chunk') {
    chunksBeforeCut += 1
    if (chunksBeforeCut === 2 && !cutDone) {
      cutDone = true
      sender.detach(true)
      receiver.detach(true)
    }
  }
  return true
}
wire.toSender = (message) => { sender.handleMessage(message); return true }
sender.attach(senderSink)
receiver.attach(receiverSink)
await sender.sendFile(fakeFile)
check('中断后发送记录为 paused', sender.list()[0]?.status === 'paused')
check('中断后接收记录为 paused', receiver.list()[0]?.status === 'paused')
check('中断前接收端已收到 2 个分片', chunksBeforeCut === 2)
check('中断后未落盘', !receiver.list()[0]?.savedPath)

phase = 'resume'
sender.attach(senderSink)
receiver.attach(receiverSink)
await waitFor(() => receiver.list()[0]?.status === 'completed' && sender.list()[0]?.status === 'completed')
check('续传后接收记录为 completed', receiver.list()[0]?.status === 'completed')
check('续传后发送记录为 completed', sender.list()[0]?.status === 'completed')
check('续传只补发缺失的 1 个分片', chunksAfterCut === 1)
const record = receiver.list()[0]
const disk = record?.savedPath ? readFileSync(record.savedPath) : null
check('续传内容逐字节一致', Boolean(disk && sameBytes(original, disk)))
check('续传落盘 SHA-256 正确', record?.sha256 === createHash('sha256').update(original).digest('hex'))

// 手动暂停/续传：发送循环退出后由位图协商仅补发缺失分片。
const manualSender = new FileTransferService(saver)
const manualReceiver = new FileTransferService(saver)
let manualCut = false
let pausedObserved = false
manualSender.attach({
  send: (message) => {
    manualReceiver.handleMessage(message)
    if (!manualCut && message.kind === 'file-chunk') {
      manualCut = true
      manualSender.pause(message.chunk.id)
      pausedObserved = manualSender.list()[0]?.status === 'paused'
      // 立即续传，锁定“旧发送循环尚未退出、新续传已开始”的竞态。
      manualSender.resume(message.chunk.id)
    }
    return true
  },
  isReady: () => true,
  bufferedAmount: () => 0,
})
manualReceiver.attach({ send: (message) => { manualSender.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })
await manualSender.sendFile(fakeFile)
check('手动暂停确实进入 paused', pausedObserved)
check('手动暂停只记一次续传机会', manualSender.list()[0]?.resumeCount === 1)
await waitFor(() => manualReceiver.list()[0]?.status === 'completed' && manualSender.list()[0]?.status === 'completed')
check('点击续传后接收完成', manualReceiver.list()[0]?.status === 'completed')
check('手动续传后内容逐字节一致', Boolean(manualReceiver.list()[0]?.savedPath && sameBytes(original, readFileSync(manualReceiver.list()[0].savedPath))))

// 极端时序：file-start 尚未到达对端就切换通道，对端缓存为空时应自动全量重传。
const restartSender = new FileTransferService(saver)
const restartReceiver = new FileTransferService(saver)
let restartCut = false
restartSender.attach({
  send: (message) => {
    if (!restartCut && message.kind === 'file-start') {
      restartCut = true
      restartSender.detach(true)
      restartReceiver.detach(false)
      return true
    }
    restartReceiver.handleMessage(message)
    return true
  },
  isReady: () => true,
  bufferedAmount: () => 0,
})
restartReceiver.attach({ send: (message) => { restartSender.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })
await restartSender.sendFile(fakeFile)
check('文件头丢失场景发送端进入 paused', restartSender.list()[0]?.status === 'paused')
check('对端缓存确认已丢失', restartReceiver.list().length === 0)
restartSender.attach({ send: (message) => { restartReceiver.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })
restartReceiver.attach({ send: (message) => { restartSender.handleMessage(message); return true }, isReady: () => true, bufferedAmount: () => 0 })
await waitFor(() => restartReceiver.list()[0]?.status === 'completed' && restartSender.list()[0]?.status === 'completed')
check('缓存丢失后自动重发文件头并完整落盘', Boolean(restartReceiver.list()[0]?.savedPath && sameBytes(original, readFileSync(restartReceiver.list()[0].savedPath))))

rmSync(downloads, { recursive: true, force: true })
const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
process.exitCode = failed.length ? 1 : 0
