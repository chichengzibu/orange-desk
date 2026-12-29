// 验证会话审计日志：AuditLog 真实读写（追加、乱序、滚动、清空、并发），
// 以及主进程/预加载/渲染层/文案的接线完整性。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RENDERER_AUDIT_KINDS } from '../packages/shared/dist/index.js'
import { AuditLog } from '../packages/desktop/src/main/services/audit-log.ts'

const results = []
const record = (name, passed) => {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}`)
}

// ---- 1. AuditLog 真实行为 ----
const dir = await mkdtemp(join(tmpdir(), 'orangedesk-audit-'))
try {
  const logPath = join(dir, 'audit.jsonl')
  const log = new AuditLog(logPath)

  record('空文件读取返回空列表', (await log.recent()).length === 0)

  await log.record({ ts: 3, kind: 'session-start', subject: 'c' })
  await log.record({ ts: 1, kind: 'session-end', subject: 'a' })
  await log.record({ ts: 2, kind: 'file-sent', subject: 'b' })
  const all = await log.recent()
  record('追加的三条事件全部可读', all.length === 3)
  record('读取保持写入顺序', all.map((item) => item.subject).join(',') === 'c,a,b')
  record('limit 取最近 N 条且保持顺序', (await log.recent(2)).map((item) => item.subject).join(',') === 'a,b')

  // 畸形行与缺字段行必须跳过而不是拖垮整个文件。
  await writeFile(
    logPath,
    [
      JSON.stringify({ ts: 10, kind: 'session-start', subject: 'ok-1' }),
      '{ 坏行',
      JSON.stringify({ kind: 'session-start', subject: '缺 ts' }),
      JSON.stringify({ ts: 11, kind: 'session-start' }),
      JSON.stringify({ ts: 12, kind: 'session-start', subject: 'ok-2' }),
      '',
    ].join('\n'),
    'utf8',
  )
  const afterGarbage = await log.recent()
  record('畸形与缺字段行被跳过', afterGarbage.length === 2 && afterGarbage[1].subject === 'ok-2')

  // 超过 2MB 触发滚动：旧内容进 .1，新文件从空开始。
  await writeFile(logPath, `${'x'.repeat(2 * 1024 * 1024 + 16)}\n`, 'utf8')
  await log.record({ ts: 20, kind: 'session-end', subject: 'after-rotate' })
  const rotated = await readFile(`${logPath}.1`, 'utf8')
  record('超限文件滚动为 .1 备份', rotated.startsWith('xxx'))
  const afterRotate = await log.recent()
  record('滚动后新文件只含新事件', afterRotate.length === 1 && afterRotate[0].subject === 'after-rotate')

  // 并发追加不得交错或丢行。
  await log.clear()
  const concurrent = new AuditLog(logPath)
  await Promise.all(
    Array.from({ length: 50 }, (_unused, index) =>
      concurrent.record({ ts: 100 + index, kind: 'file-sent', subject: `f-${index}` }),
    ),
  )
  const concurrentEvents = await concurrent.recent(500)
  record('50 条并发追加全部落盘且可读', concurrentEvents.length === 50)

  await concurrent.clear()
  record('清空后读取为空', (await concurrent.recent()).length === 0)

  // 写入路径不可用时 record 不得抛错（审计失败不影响主流程）。
  const blockerPath = join(dir, 'blocker')
  await writeFile(blockerPath, 'x', 'utf8')
  const broken = new AuditLog(join(blockerPath, 'audit.jsonl'))
  let threw = false
  try {
    await broken.record({ ts: 1, kind: 'session-start', subject: 's' })
  } catch {
    threw = true
  }
  record('写入路径不可用时静默降级不抛错', !threw)
} finally {
  await rm(dir, { recursive: true, force: true })
}

// ---- 2. 共享层：渲染层可上报的事件类型白名单 ----
record(
  '渲染层白名单只含会话与发送事件',
  RENDERER_AUDIT_KINDS.join(',') === 'session-start,session-end,file-sent',
)

// ---- 3. 接线完整性：主进程记录点、IPC、预加载、渲染层与文案 ----
const readSource = async (relative) =>
  readFile(new URL(`../${relative}`, import.meta.url), 'utf8')

const mainIpc = await readSource('packages/desktop/src/main/ipc.ts')
record('主进程记录无人值守校验裁决', mainIpc.includes("recordAudit('access-verify'"))
record('主进程记录文件落盘', mainIpc.includes("recordAudit('file-received'"))
record('主进程记录远程开机代发', mainIpc.includes("recordAudit('wol-sent'"))
record('主进程记录设备移除', mainIpc.includes("recordAudit('trusted-removed'"))
record('主进程记录远程电源指令', mainIpc.includes("recordAudit('remote-power'"))
record('审计查询限制条数上限', mainIpc.includes('Math.min(500'))
record('渲染层上报经白名单校验', mainIpc.includes('RENDERER_AUDIT_KINDS.includes(kind)'))

const mainIndex = await readSource('packages/desktop/src/main/index.ts')
record('主进程入口创建审计日志（userData/audit.jsonl）', mainIndex.includes("'audit.jsonl'"))

const preload = await readSource('packages/desktop/src/preload/index.ts')
record(
  '预加载桥暴露 audit 查询/清空/上报',
  preload.includes('IpcChannel.AuditList') &&
    preload.includes('IpcChannel.AuditClear') &&
    preload.includes('IpcChannel.AuditRecord'),
)

const sessionStore = await readSource('packages/desktop/src/renderer/stores/session.ts')
record(
  '会话 store 上报建立/结束/发送事件',
  sessionStore.includes("'session-start'") &&
    sessionStore.includes("'session-end'") &&
    sessionStore.includes("'file-sent'"),
)

const settingsView = await readSource('packages/desktop/src/renderer/views/SettingsView.vue')
record(
  '设置页含连接记录区块（列表/刷新/清空）',
  settingsView.includes('auditEvents') &&
    settingsView.includes('refreshAudit') &&
    settingsView.includes('clearAudit'),
)

for (const locale of ['zh-CN', 'en']) {
  const dictionary = await readSource(`packages/desktop/src/renderer/i18n/${locale}.ts`)
  record(
    `${locale} 词典含全部审计文案`,
    [
      'settings.sectionAudit',
      'audit.sessionStart',
      'audit.sessionEnd',
      'audit.accessVerify',
      'audit.fileReceived',
      'audit.fileSent',
      'audit.wolSent',
      'audit.trustedRemoved',
    ].every((key) => dictionary.includes(`'${key}'`)),
  )
}

const failed = results.filter((item) => !item.passed)
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
if (failed.length > 0) process.exitCode = 1
