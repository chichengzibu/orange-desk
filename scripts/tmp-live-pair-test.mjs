/**
 * 临时脚本：对线上正式安装版（配对码 866145，信令 7480）发起一次真实连接，
 * 采集会话模式（P2P/中继）、加密状态、SAS 与对端状态，用于定位「被控端画面正常但控制不了」。
 * 用完即删。
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TARGET_CODE = '866145'

async function launchInstance(label, port) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const userData = join(tmpdir(), 'orangedesk-live', `${label}-${process.pid}`)
  return spawn(
    join(rootDir, 'node_modules/electron/dist/electron.exe'),
    ['packages/desktop', `--user-data-dir=${userData}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--no-sandbox'],
    { cwd: rootDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

class CdpPage {
  constructor(port) { this.port = port; this.ws = null; this.nextId = 0; this.pending = new Map() }
  async attach() {
    const deadline = Date.now() + 25_000
    let page = null
    while (!page && Date.now() < deadline) {
      const list = await fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json()).catch(() => [])
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (t.url ?? '').includes('renderer/index.html')) ?? null
      if (!page) await sleep(300)
    }
    if (!page) throw new Error('无页面')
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
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${method} 超时`)) }, 20_000)
    })
  }
  async evaluate(expression) {
    const m = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (m.result?.exceptionDetails) throw new Error(`异常：${m.result.exceptionDetails.text}`)
    return m.result?.result?.value
  }
  async click(selector) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
  }
  async setInput(selector, value) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  }
  close() { this.ws?.close() }
}

const STATE = `(() => {
  const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
  const pinia = app && app.config.globalProperties.$pinia;
  const s = pinia && pinia.state.value;
  const sess = s && s.session;
  return {
    deviceStatus: s && s.device ? s.device.status : null,
    localCode: s && s.device && s.device.local ? s.device.local.pairingCode : null,
    devices: s && s.device ? s.device.devices.map((d) => ({ id: d.id, name: d.name, code: d.pairingCode, status: d.status, version: d.version, platform: d.platform })) : [],
    session: sess ? { state: sess.state, role: sess.role, mode: sess.connectionMode, peerState: sess.peerState, encrypted: sess.encrypted, securityCode: sess.securityCode, error: sess.error, remoteId: sess.remoteId, hasIncoming: !!sess.incoming } : null,
    dialogs: { connect: !!document.querySelector('#pairing-code'), incoming: !!document.querySelector('.overlay .dialog') },
  };
})()`

let page = null
let child = null
try {
  const health = await fetch('http://127.0.0.1:7480/healthz').then((r) => r.json()).catch(() => null)
  console.log('[healthz]', JSON.stringify(health))

  child = await launchInstance('live', 9224)
  page = new CdpPage(9224)
  await page.attach()
  await page.evaluate(`(() => { localStorage.setItem('orangedesk.language', 'zh-CN'); return true })()`)
  await page.evaluate(`(() => { location.reload(); return true })()`)
  await sleep(3_000)

  const readState = () => page.evaluate(STATE)
  const deadline = Date.now() + 20_000
  let state = null
  while (Date.now() < deadline) {
    state = await readState().catch(() => null)
    if (state?.deviceStatus === 'connected' && state.devices.length) break
    await sleep(500)
  }
  console.log('[本机]', state?.localCode, '| 设备列表:', JSON.stringify(state?.devices))
  if (!state?.devices?.length) {
    console.log('!! 信令上没有其他设备')
    process.exitCode = 2
  } else {
    // 驱动真实 UI：点设备卡 → 填目标配对码 → 确认（device-list 不含远端 pairingCode，不能按 code 匹配）
    const clicked = await page.click('.device-card .btn-primary')
    console.log('[点击设备卡]', clicked)
    for (let i = 0; i < 10 && !(await page.evaluate('(() => !!document.querySelector("#pairing-code"))()')); i++) await sleep(400)
    await page.setInput('#pairing-code', TARGET_CODE)
    await page.click('.dialog .btn-primary')
    const invited = await page.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const s = pinia.state.value.session;
      return { state: s.state, role: s.role, error: s.error };
    })()`)
    console.log('[invite 后]', JSON.stringify(invited))
    for (let round = 0; round < 6; round++) {
      const t0 = Date.now()
      let outcome = null
      while (Date.now() - t0 < 15_000) {
        const s = await readState().catch(() => null)
        const sess = s?.session
        if (sess && (sess.state === 'connected' || sess.state === 'idle') && round >= 0 && (sess.error || sess.state === 'connected')) {
          outcome = sess
          break
        }
        await sleep(600)
      }
      console.log(`[第${round + 1}轮]`, JSON.stringify(outcome ?? (await readState())?.session))
      if (!outcome) break
      if (outcome.state === 'connected') {
        await sleep(4_000)
        const after = await readState()
        console.log('[建立后]', JSON.stringify(after.session))
        await page.evaluate(`(() => { const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia; pinia._s.get('session').hangup(); return true })()`)
        await sleep(1_500)
        break
      }
      await sleep(2_000)
      // 复位错误提示后经 UI 重发
      await page.evaluate(`(() => { location.hash = '#/'; const btn = document.querySelector('.toast button'); if (btn) btn.click(); return true })()`)
      await sleep(500)
      await page.click('.device-card .btn-primary')
      for (let i = 0; i < 10 && !(await page.evaluate('(() => !!document.querySelector("#pairing-code"))()')); i++) await sleep(400)
      await page.setInput('#pairing-code', TARGET_CODE)
      await page.click('.dialog .btn-primary')
    }
  }
} catch (error) {
  console.error('实时测试异常：', error.message)
  process.exitCode = 1
} finally {
  page?.close()
  try { child?.kill() } catch { /* ignore */ }
}
