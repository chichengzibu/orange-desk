// 验证远程文件管理第一阶段（只读浏览）：RemoteFsService 的真实目录列表与
// 分片读取行为（排序、parent、截断、错误代码、边界与逐块还原），
// stat 属性查询、磁盘字节源的块缓存与逐字节还原、sendFromSource 假通道
// 完整发送序列，以及 shared 协议、主进程/preload/会话 store/界面文案的接线。
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { base64ToBytes } from '../packages/shared/dist/index.js'
import { RemoteFsService } from '../packages/desktop/src/main/services/remote-fs.ts'
import { createDiskFileSource, FS_BLOCK_SIZE } from '../packages/desktop/src/renderer/services/remote-fs-source.ts'
import { FileTransferService } from '../packages/desktop/src/renderer/services/file-transfer.ts'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const dir = await mkdtemp(join(tmpdir(), 'orangedesk-remotefs-'))
try {
  // ---- 准备真实目录树 ----
  const text = 'hello world'
  const big = Buffer.alloc(300 * 1024)
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) % 251
  await writeFile(join(dir, 'a.txt'), text)
  await mkdir(join(dir, 'sub'))
  await writeFile(join(dir, 'sub', 'c.bin'), big)
  await writeFile(join(dir, 'zzz.txt'), 'z')
  const aPath = join(dir, 'a.txt')
  const subPath = join(dir, 'sub')
  const cPath = join(subPath, 'c.bin')

  const svc = new RemoteFsService()

  // ---- 目录列表 ----
  const listed = await svc.list(dir)
  record('列出目录成功且包含全部条目', listed.ok === true && listed.entries?.length === 3)
  const names = (listed.entries ?? []).map((entry) => entry.name)
  record('目录排在文件之前且名称排序', names.join(',') === ['sub', 'a.txt', 'zzz.txt'].join(','))
  const aEntry = listed.entries?.find((entry) => entry.name === 'a.txt')
  record(
    '条目字段完整（路径/类型/大小/修改时间）',
    aEntry !== undefined &&
      aEntry.path === aPath &&
      aEntry.isDir === false &&
      aEntry.size === text.length &&
      aEntry.modifiedAt > 0,
  )
  record('parent 指向上级目录', listed.parent === dirname(dir))

  const missing = await svc.list(join(dir, '不存在的目录'))
  record('不存在的路径返回 not-found', missing.ok === false && missing.error === 'not-found')

  const fileAsDir = await svc.list(aPath)
  record('把文件当目录列出返回 not-dir', fileAsDir.ok === false && fileAsDir.error === 'not-dir')

  const roots = await svc.list('')
  record(
    '空路径列出驱动器/根目录',
    roots.ok === true &&
      Array.isArray(roots.entries) &&
      (process.platform !== 'win32' || roots.entries.every((entry) => /^[A-Z]:$/.test(entry.name))),
  )

  const driveRoot = process.platform === 'win32' ? await svc.list('C:\\') : roots
  record(
    '驱动器/文件系统根不带 parent',
    driveRoot.ok === true && driveRoot.parent === undefined,
  )

  const limited = new RemoteFsService(2)
  const truncated = await limited.list(dir)
  record(
    '超过上限时截断并标记 truncated',
    truncated.ok === true && truncated.truncated === true && truncated.entries?.length === 2,
  )

  // ---- 文件夹下载遍历（walk） ----
  const walkRoot = join(dir, 'proj')
  await mkdir(join(walkRoot, 'docs', 'deep'), { recursive: true })
  await writeFile(join(walkRoot, 'top.txt'), 'top')
  await writeFile(join(walkRoot, 'docs', 'mid.txt'), 'mid')
  await writeFile(join(walkRoot, 'docs', 'deep', 'inner.txt'), 'inner')
  const walked = await svc.walk(walkRoot)
  const walkedNames = (walked.files ?? []).map((file) => file.relPath).sort()
  record(
    'walk 递归收集全部文件并保留目录结构',
    walked.ok === true &&
      walkedNames.join(',') === ['proj/docs/deep/inner.txt', 'proj/docs/mid.txt', 'proj/top.txt'].join(','),
  )
  record(
    'walk 条目带绝对路径与正确大小',
    (walked.files ?? []).every((file) => file.absPath.length > 0 && file.size >= 0) &&
      (walked.files ?? []).find((file) => file.relPath === 'proj/top.txt')?.size === 3,
  )
  const walkOnFile = await svc.walk(aPath)
  record('walk 非目录返回 not-dir', walkOnFile.ok === false && walkOnFile.error === 'not-dir')
  const walkMissing = await svc.walk(join(dir, '不存在的目录'))
  record('walk 不存在目录返回 not-found', walkMissing.ok === false && walkMissing.error === 'not-found')

  // ---- 文件夹下载落盘（saveReceivedFileRel） ----
  const { saveReceivedFileRel } = await import('../packages/desktop/src/main/services/file-save.ts')
  const relDir = await mkdtemp(join(tmpdir(), 'orangedesk-relsave-'))
  const savedRel = await saveReceivedFileRel(relDir, 'proj/docs/报告.txt', Buffer.from('hi').toString('base64'))
  record(
    'saveReceivedFileRel 按相对路径还原目录结构',
    savedRel.path.endsWith(join('proj', 'docs', '报告.txt')) && savedRel.size === 2,
  )
  let traversalRejected = false
  try {
    await saveReceivedFileRel(relDir, '../escape.txt', Buffer.from('x').toString('base64'))
  } catch {
    traversalRejected = true
  }
  record('saveReceivedFileRel 拒绝路径穿越', traversalRejected)
  await rm(relDir, { recursive: true, force: true })

  // ---- 分片读取 ----
  const head = await svc.readChunk(aPath, 0, 5)
  record('按偏移读取分片内容正确', head.ok === true && Buffer.from(head.data ?? '', 'base64').toString() === 'hello')

  const tail = await svc.readChunk(aPath, 6, 5)
  record('读取尾部片段并标记 eof', tail.ok === true && Buffer.from(tail.data ?? '', 'base64').toString() === 'world' && tail.eof === true && tail.size === text.length)

  const pastEnd = await svc.readChunk(aPath, 999, 10)
  record('偏移越过末尾返回空数据与 eof', pastEnd.ok === true && pastEnd.data === '' && pastEnd.eof === true)

  const badLength = await svc.readChunk(aPath, 0, 2 * 1024 * 1024)
  record('超长分片请求返回 invalid-args', badLength.ok === false && badLength.error === 'invalid-args')

  const badOffset = await svc.readChunk(aPath, -1, 10)
  record('负偏移返回 invalid-args', badOffset.ok === false && badOffset.error === 'invalid-args')

  const missingFile = await svc.readChunk(join(dir, 'missing.bin'), 0, 10)
  record('读取不存在的文件返回 not-found', missingFile.ok === false && missingFile.error === 'not-found')

  const dirChunk = await svc.readChunk(subPath, 0, 10)
  record('读取目录返回 not-file', dirChunk.ok === false && dirChunk.error === 'not-file')

  // 逐块还原 300KB 文件：模拟下载流的分片读取路径。
  const chunks = []
  let offset = 0
  for (;;) {
    const part = await svc.readChunk(cPath, offset, 100 * 1024)
    if (!part.ok) break
    chunks.push(Buffer.from(part.data ?? '', 'base64'))
    if (part.eof === true) break
    offset += 100 * 1024
  }
  const restored = Buffer.concat(chunks)
  const original = await readFile(cPath)
  record('逐块读取可逐字节还原文件', restored.equals(original))

  // ---- 属性查询（下载前取文件名与总大小） ----
  const fileStat = await svc.stat(aPath)
  record(
    'stat 返回文件名/大小/类型',
    fileStat.ok === true && fileStat.name === 'a.txt' && fileStat.size === text.length && fileStat.isDir === false,
  )
  const dirStat = await svc.stat(subPath)
  record('stat 目录标记 isDir', dirStat.ok === true && dirStat.isDir === true)
  const missingStat = await svc.stat(join(dir, 'missing.bin'))
  record('stat 不存在的路径返回 not-found', missingStat.ok === false && missingStat.error === 'not-found')
  const emptyStat = await svc.stat('')
  record('stat 空路径返回 invalid-args', emptyStat.ok === false && emptyStat.error === 'invalid-args')

  // ---- 磁盘字节源：块缓存 + 逐字节还原（模拟下载发送循环的 12KB 读取） ----
  let readCalls = 0
  const countedReader = async (path, offset, length) => {
    readCalls += 1
    return svc.readChunk(path, offset, length)
  }
  const source = createDiskFileSource(cPath, big.length, countedReader)
  const CHUNK = 12 * 1024
  const pieces = []
  for (let start = 0; start < big.length; start += CHUNK) {
    pieces.push(await source.read(start, Math.min(start + CHUNK, big.length)))
  }
  record('磁盘字节源逐块还原与原文件一致', Buffer.concat(pieces.map((piece) => Buffer.from(piece))).equals(big))
  record(
    '块缓存生效（读取次数远小于分片数）',
    readCalls <= Math.ceil(big.length / FS_BLOCK_SIZE) + 1 && readCalls < Math.ceil(big.length / CHUNK),
  )
  const failingSource = createDiskFileSource(cPath, big.length, async () => ({ ok: false, error: 'denied' }))
  let threw = false
  await failingSource.read(0, 1024).catch(() => {
    threw = true
  })
  record('底层读取失败时字节源抛出错误', threw)

  // ---- sendFromSource：假通道走完整发送序列 ----
  const sentMessages = []
  const fakeSink = {
    send: (message) => {
      sentMessages.push(message)
      return true
    },
    isReady: () => true,
    bufferedAmount: () => 0,
  }
  const transferService = new FileTransferService()
  transferService.attach(fakeSink)
  const payload = Buffer.alloc(40 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) % 251
  await transferService.sendFromSource(
    {
      size: payload.length,
      read: async (start, end) => new Uint8Array(payload.subarray(start, end)),
    },
    'download-test.bin',
  )
  const startMessage = sentMessages.find((message) => message.kind === 'file-start')
  const chunkMessages = sentMessages.filter((message) => message.kind === 'file-chunk')
  const endMessage = sentMessages.find((message) => message.kind === 'file-end')
  record(
    'sendFromSource 发送文件头（名称/大小/分片数）',
    startMessage?.meta?.name === 'download-test.bin' &&
      startMessage?.meta?.size === payload.length &&
      startMessage?.meta?.totalChunks === Math.ceil(payload.length / (12 * 1024)),
  )
  const reassembled = Buffer.concat(chunkMessages.map((message) => Buffer.from(base64ToBytes(message.chunk.data))))
  record('sendFromSource 分片可逐字节还原', reassembled.equals(payload))
  record('sendFromSource 以 file-end 收尾', endMessage?.result?.ok === true)
} finally {
  await rm(dir, { recursive: true, force: true })
}

// ---- 接线完整性 ----
const { readFileSync } = await import('node:fs')
const read = (relative) => readFileSync(join(root, relative), 'utf8')

record(
  'shared 协议包含 fs-list 消息与通道',
  read('packages/shared/dist/domain/data-channel.d.ts').includes('fs-list-result') &&
    read('packages/shared/dist/domain/data-channel.d.ts').includes('fs-read-result') &&
    read('packages/shared/dist/ipc.js').includes('fs:stat') &&
    read('packages/shared/dist/ipc.js').includes('fs:list') &&
    read('packages/shared/dist/ipc.js').includes('fs:read-chunk'),
)
record(
  '主进程注册 FsList/FsReadChunk 处理器',
  read('packages/desktop/src/main/ipc.ts').includes('IpcChannel.FsList') &&
    read('packages/desktop/src/main/ipc.ts').includes('IpcChannel.FsReadChunk') &&
    read('packages/desktop/src/main/ipc.ts').includes('IpcChannel.FsStat') &&
    read('packages/desktop/src/main/ipc.ts').includes('remoteFs.list'),
)
record(
  'preload 暴露 remoteFs.list/readChunk/stat',
  read('packages/desktop/src/preload/index.ts').includes('IpcChannel.FsReadChunk') &&
    read('packages/desktop/src/preload/index.ts').includes('IpcChannel.FsStat'),
)
const sessionSource = read('packages/desktop/src/renderer/stores/session.ts')
record(
  '会话 store 处理 fs-list/fs-read 并代发下载',
  sessionSource.includes("case 'fs-list'") &&
    sessionSource.includes("case 'fs-read'") &&
    sessionSource.includes('serveFsRead') &&
    sessionSource.includes('sendFromSource'),
)
const sessionView = read('packages/desktop/src/renderer/views/SessionView.vue')
record(
  '会话页提供远程文件面板与下载入口',
  sessionView.includes('browseRemoteFs') && sessionView.includes('downloadRemoteFile') && sessionView.includes('remoteFsOpen'),
)
record(
  '支持上传到当前浏览目录（文件头 targetDir → 主进程按目录落盘）',
  sessionSource.includes('targetDir') &&
    sessionView.includes('onFsUploadPicked') &&
    read('packages/desktop/src/main/ipc.ts').includes('record.dir') &&
    read('packages/desktop/src/preload/index.ts').includes('IpcChannel.FileSave') &&
    read('packages/shared/dist/domain/data-channel.d.ts').includes('targetDir'),
)
const zhCN = read('packages/desktop/src/renderer/i18n/zh-CN.ts')
const en = read('packages/desktop/src/renderer/i18n/en.ts')
record(
  '中英文文案包含远程文件键',
  ['session.remoteFs', 'session.fsUp', 'session.fsDownload', 'session.fsErrNotFound'].every(
    (key) => zhCN.includes(`'${key}'`) && en.includes(`'${key}'`),
  ),
)
record(
  '目录请求有 10 秒超时兜底（旧版本对端无响应时给出提示）',
  sessionSource.includes("remoteFsError.value = 'timeout'") &&
    sessionSource.includes('10_000') &&
    sessionView.includes('session.fsErrTimeout') &&
    zhCN.includes("'session.fsErrTimeout'") &&
    en.includes("'session.fsErrTimeout'"),
)

const pkg = JSON.parse(read('package.json'))
record('verify 链包含远程文件系统验证脚本', (pkg.scripts.verify ?? '').includes('verify-remote-fs.mjs'))

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length > 0) process.exitCode = 1
