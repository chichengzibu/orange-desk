/**
 * 一次性回归：会话建立超时兜底
 * 场景 A：控制端发起邀请、被控端故意不应答 → 控制端 30s 后自动结束并复位，可立即重发。
 * 场景 B：重发后被控端允许 → 正常建立（证明定时器清理与重试路径无损）。
 * 用独立信令端口 7580，完全隔离用户正在使用的 7480。
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const signaling = spawn(process.execPath, ['packages/signaling/dist/index.js'], {
  cwd: rootDir,
  env: { ...process.env, ORANGE_HOST: '127.0.0.1', ORANGE_PORT: '7580' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
signaling.stdout.on('data', () => {})
signaling.stderr.on('data', (d) => console.log('[signaling]', d.toString().trim()))

async function launchInstance(label, port) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const userData = join(tmpdir(), 'orangedesk-timeout', `${label}-${process.pid}`)
  const child = spawn(
    join(rootDir, 'node_modules/electron/dist/electron.exe'),
    ['packages/desktop', `--user-data-dir=${userData}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--no-sandbox'],
    { cwd: rootDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return child
}

class CdpPage {
  constructor(port, label) { this.port = port; this.label = label; this.ws = null; this.nextId = 0; this.pending = new Map() }
  async attach() {
    const deadline = Date.now() + 20_000
    let page = null
    while (!page && Date.now() < deadline) {
      const list = await fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json()).catch(() => [])
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (t.url ?? '').includes('renderer/index.html')) ?? null
      if (!page) await sleep(300)
    }
    if (!page) throw new Error(`${this.label} 无页面`)
    this.ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej) })
    this.ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id) }
    })
  }
  call(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.nextId
      this.pending.set(id, (m) => res(m))
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${this.label} ${method} 超时`)) }, 20_000)
    })
  }
  async evaluate(expression) {
    const m = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (m.result?.exceptionDetails) throw new Error(`${this.label} 异常：${m.result.exceptionDetails.text}`)
    return m.result?.result?.value
  }
  async click(selector) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
  }
  async setInput(selector, value) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  }
  async reload() { await this.call('Page.reload', { ignoreCache: false }); await sleep(2_000) }
  close() { this.ws?.close() }
}

const STATE = `(() => {
  const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
  const pinia = app && app.config.globalProperties.$pinia;
  const s = pinia && pinia.state.value;
  return {
    deviceStatus: s && s.device ? s.device.status : null,
    localCode: s && s.device && s.device.local ? s.device.local.pairingCode : null,
    devices: s && s.device ? s.device.devices.map((d) => d.name) : [],
    session: s && s.session ? { state: s.session.state, role: s.session.role, mode: s.session.connectionMode, encrypted: s.session.encrypted, securityCode: s.session.securityCode, error: s.session.error, hasIncoming: !!s.session.incoming } : null,
    dialogs: { connect: !!document.querySelector('#pairing-code') },
  };
})()`

async function readState(p) { return p.evaluate(STATE) }
async function poll(p, pred, timeout = 20_000, interval = 400) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    try { last = await readState(p); if (pred(last)) return last } catch { /* transient */ }
    await sleep(interval)
  }
  return last
}

const instances = []
// CDP 端口避开 9222/9223：后者可能被开发/验收中打开的桌面实例占用，
// 一旦冲突本脚本的 CDP 操作会落到别的实例上（污染其 localStorage 与界面）。
const A = new CdpPage(9322, '控制端A')
const B = new CdpPage(9323, '被控端B')
let pass = 0
let fail = 0
const check = (name, ok) => { console.log(`${ok ? '通过' : '失败'}  ${name}`); ok ? pass++ : fail++ }

try {
  const healthDeadline = Date.now() + 10_000
  let health = null
  while (Date.now() < healthDeadline) {
    health = await fetch('http://127.0.0.1:7580/healthz').then((r) => r.json()).catch(() => null)
    if (health) break
    await sleep(300)
  }
  check('独立信令 7580 已启动', Boolean(health))

  instances.push(await launchInstance('a', 9322), await launchInstance('b', 9323))
  await sleep(1_500)
  await A.attach()
  await B.attach()
  for (const p of [A, B]) {
    await p.evaluate(`(() => { localStorage.setItem('orangedesk.signalingUrl', 'ws://127.0.0.1:7580'); localStorage.setItem('orangedesk.language', 'zh-CN'); return true })()`)
    await p.reload()
  }

  const aReady = await poll(A, (s) => s.deviceStatus === 'connected' && s.localCode, 25_000)
  const bReady = await poll(B, (s) => s.deviceStatus === 'connected' && s.localCode, 25_000)
  check('双实例连上独立信令', Boolean(aReady && bReady))
  await poll(A, (s) => s.devices.length === 1, 10_000)
  await poll(B, (s) => s.devices.length === 1, 10_000)

  // 场景 A：邀请后 B 不应答 → A 30s 超时复位
  await A.click('.device-card .btn-primary')
  await poll(A, (s) => s.dialogs.connect, 3_000)
  await A.setInput('#pairing-code', bReady.localCode)
  await A.click('.dialog .btn-primary')
  const invited = await poll(A, (s) => s.session.state === 'inviting', 5_000)
  check('A 进入 inviting', invited?.session.state === 'inviting')
  const bIncoming = await poll(B, (s) => s.session.hasIncoming, 6_000)
  check('B 弹出确认框但不点允许', bIncoming?.session.hasIncoming === true)

  const timedOut = await poll(A, (s) => s.session.state === 'idle' && Boolean(s.session.error), 40_000, 1_000)
  if (!timedOut || timedOut.session.state !== 'idle' || !(timedOut.session.error ?? '').includes('未响应')) {
    const trace = []
    for (let i = 0; i < 12; i++) {
      const snap = await readState(A)
      trace.push(`${i * 3}s:${snap.session.state}:${snap.session.error ?? '-'}`)
      await sleep(3_000)
    }
    console.log('  [诊断]', JSON.stringify(timedOut?.session), '|', trace.join(' | '))
  }
  const timedOutOk = timedOut?.session.state === 'idle' && (timedOut?.session.error ?? '').includes('未响应')
  check('A 在 30s 后超时复位并提示未响应（不再卡 inviting）', timedOutOk)

  const bStillIdle = await readState(B)
  check('B 会话状态未被卡住（idle）', bStillIdle?.session?.state === 'idle')

  // 场景 B：立即重发 → B 允许 → 建立成功
  await A.evaluate(`(() => { location.hash = '#/'; const close = document.querySelector('.toast button'); if (close) close.click(); return true })()`)
  await sleep(500)
  await A.click('.device-card .btn-primary')
  await poll(A, (s) => s.dialogs.connect, 3_000)
  await A.setInput('#pairing-code', bReady.localCode)
  await A.click('.dialog .btn-primary')
  const incoming2 = await poll(B, (s) => s.session.hasIncoming, 6_000)
  check('重发邀请立即送达（无残留会话冲突）', incoming2?.session.hasIncoming === true)
  await B.click('.overlay .dialog .btn-primary')
  const aConn = await poll(A, (s) => s.session.state === 'connected', 25_000)
  const bConn = await poll(B, (s) => s.session.state === 'connected', 10_000)
  check('超时后重试可正常建立会话', aConn?.session.state === 'connected' && bConn?.session.state === 'connected')
  check('会话端到端加密与 SAS 一致', Boolean(aConn?.session.encrypted && bConn?.session.encrypted && aConn?.session.securityCode && aConn.session.securityCode === bConn.session.securityCode))

  await A.evaluate(`(() => { const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia; pinia._s.get('session').hangup(); return true })()`)
  await sleep(1_500)
} catch (error) {
  console.error('超时回归异常：', error.message)
  fail += 1
} finally {
  A.close()
  B.close()
  for (const child of instances) { try { child.kill() } catch { /* ignore */ } }
  try { signaling.kill() } catch { /* ignore */ }
}
console.log(`\n超时兜底回归：${pass}/${pass + fail} 通过`)
if (fail) process.exitCode = 1
