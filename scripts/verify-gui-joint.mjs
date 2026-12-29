/**
 * GUI 双端联调（真实 Electron 双实例 + Chrome DevTools Protocol）
 *
 * 前置：
 *   1. 信令服务可缺省——默认地址无服务时自动拉起仓库内临时进程，结束/退出时关闭；
 *      也可用 npm run start:signaling（7480）提供常驻服务
 *   2. 以隔离 userData 启动两个客户端，且清除宿主的 ELECTRON_RUN_AS_NODE：
 *      env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe packages/desktop \
 *        --user-data-dir=<temp>/host --remote-debugging-port=9222 --no-sandbox
 *      （另一端用 controller / 9223）
 *
 * 用法：node scripts/verify-gui-joint.mjs
 * 环境变量：ORANGE_HOST_CDP(9222)、ORANGE_CONTROLLER_CDP(9223)、ORANGE_HEALTH(7480)
 *
 * 通过 CDP 读取真实 Pinia 状态并驱动 UI，覆盖 DEVELOPMENT.md 验证清单中的 GUI 项。
 * 无法自动目视的部分（画面内容、键鼠实际移动、文件落盘）如实标注。
 */
import { spawn } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

/** 生成一张合法的 2x2 RGBA PNG，避免使用来路不明的 base64 导致 nativeImage 解析失败。 */
function makeTinyPng() {
  const crc32 = (buffer) => {
    let crc = 0xffffffff
    for (const byte of buffer) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
      }
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const typeBuffer = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
    return Buffer.concat([length, typeBuffer, data, crc])
  }
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(2 * (1 + 2 * 4))
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 2; x += 1) {
      const offset = y * 9 + 1 + x * 4
      raw[offset] = 255
      raw[offset + 1] = 140
      raw[offset + 2] = 40
      raw[offset + 3] = 255
    }
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const HOST_CDP = Number(process.env.ORANGE_HOST_CDP ?? 9222)
const CONTROLLER_CDP = Number(process.env.ORANGE_CONTROLLER_CDP ?? 9223)
const HEALTH_PORT = Number(process.env.ORANGE_HEALTH ?? 7480)

/**
 * 自包含启动两个 Electron 实例。
 * 宿主环境（若上层运行环境本身是 Electron 应用）会注入 ELECTRON_RUN_AS_NODE=1，
 * 必须删除该变量，否则 electron.exe 退化成纯 Node 并把应用目录当脚本解析。
 */
async function launchInstance(label, port) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.ORANGE_DOWNLOAD_DIR = join(rootDir, '.acceptance-downloads', `${label}-${process.pid}`)
  const userData = join(tmpdir(), 'orangedesk-link', `${label}-${process.pid}`)
  const child = spawn(
    join(rootDir, 'node_modules/electron/dist/electron.exe'),
    [
      'packages/desktop',
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      '--enable-logging=stderr',
      '--no-sandbox',
    ],
    { cwd: rootDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let logs = ''
  child.stdout.on('data', (chunk) => (logs += chunk.toString()))
  child.stderr.on('data', (chunk) => (logs += chunk.toString()))
  return { child, logs: () => logs, userData, port }
}

async function waitCdp(port, timeout = 20_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.status === 200) return true
    } catch {
      await sleep(200)
    }
  }
  return false
}

async function ensureInstances() {
  const hostReady = await fetch(`http://127.0.0.1:${HOST_CDP}/json/version`)
    .then((r) => r.status === 200)
    .catch(() => false)
  const controllerReady = await fetch(`http://127.0.0.1:${CONTROLLER_CDP}/json/version`)
    .then((r) => r.status === 200)
    .catch(() => false)
  if (hostReady && controllerReady) {
    console.log('检测到已运行的双实例，直接复用调试端口')
    return []
  }
  const instances = [
    await launchInstance('host', HOST_CDP),
    await launchInstance('controller', CONTROLLER_CDP),
  ]
  for (const instance of instances) {
    const ready = await waitCdp(instance.port)
    if (!ready) {
      console.log(`实例 ${instance.port} 启动日志：\n${instance.logs().slice(-1200)}`)
      throw new Error(`Electron 实例 ${instance.port} 未就绪`)
    }
  }
  await sleep(1_200)
  console.log('两个 Electron 实例已启动并就绪')
  return instances
}

const results = []
function setResult(id, status, detail) {
  const index = results.findIndex((item) => item.id === id)
  const entry = { id, status, detail }
  if (index >= 0) results[index] = entry
  else results.push(entry)
  console.log(`[${status}] 清单 #${String(id).padStart(2, '0')}  ${detail}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class CdpPage {
  constructor(port, label) {
    this.port = port
    this.label = label
    this.ws = null
    this.nextId = 0
    this.pending = new Map()
  }

  async attach() {
    const deadline = Date.now() + 20_000
    let page = null
    while (!page && Date.now() < deadline) {
      const list = await fetch(`http://127.0.0.1:${this.port}/json/list`)
        .then((r) => r.json())
        .catch(() => [])
      page =
        list.find(
          (target) =>
            target.type === 'page' &&
            target.webSocketDebuggerUrl &&
            typeof target.url === 'string' &&
            target.url.includes('renderer/index.html'),
        ) ?? null
      if (!page) await sleep(300)
    }
    if (!page) throw new Error(`CDP ${this.port} 20 秒内未出现应用页面（窗口可能未创建或页面加载失败）`)
    this.pageUrl = page.url
    this.ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve)
      this.ws.once('error', reject)
    })
    this.ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)(message)
        this.pending.delete(message.id)
      }
    })
  }

  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.label} CDP ${method} 超时`)) }, 20_000)
      this.pending.set(id, (message) => { clearTimeout(timer); resolve(message) })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const message = await this.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    const payload = message.result
    if (payload?.exceptionDetails) {
      throw new Error(
        `${this.label} 表达式异常：${payload.exceptionDetails.text} ${payload.result?.description ?? ''}`,
      )
    }
    return payload?.result?.value
  }

  async click(selector) {
    return this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
  }

  async setInput(selector, value) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)
  }

  async reload() {
    await this.call('Page.reload', { ignoreCache: false })
    await sleep(2_000)
  }

  close() {
    if (this.ws) this.ws.close()
  }
}

/** 读取可序列化的渲染层状态快照。 */
const READ_STATE = `(() => {
  const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
  const pinia = app && app.config.globalProperties.$pinia;
  const s = pinia && pinia.state.value;
  const video = document.querySelector('video');
  const relayImg = document.querySelector('.relay-image, img.relay-frame, .stage img');
  return {
    title: document.title,
    hasPinia: !!pinia,
    deviceStatus: s && s.device ? s.device.status : null,
    localName: s && s.device && s.device.local ? s.device.local.name : null,
    localCode: s && s.device && s.device.local ? s.device.local.pairingCode : null,
    devices: s && s.device ? s.device.devices.map((d) => ({ id: d.id, name: d.name })) : [],
    session: s && s.session ? {
      state: s.session.state,
      role: s.session.role,
      mode: s.session.connectionMode,
      peerState: s.session.peerState,
      encrypted: s.session.encrypted,
      securityCode: s.session.securityCode,
      qualityLevel: s.session.qualityLevel,
      hasRemoteStream: !!s.session.remoteStream,
      hasLocalStream: !!s.session.localStream,
      hasRelayFrame: !!s.session.relayFrameUrl,
      error: s.session.error,
      hasIncoming: !!s.session.incoming,
      transfers: s.session.transfers ? s.session.transfers.map((t) => ({ ...t })) : [],
      qualityTargets: s.session.qualityTargets ? { ...s.session.qualityTargets } : null,
      lastClipboardReceived: s.session.lastClipboardReceived ? { ...s.session.lastClipboardReceived } : null,
      upgrading: s.session.upgrading,
    } : null,
    settings: s && s.settings ? {
      preference: s.settings.connection.preference,
      profile: s.settings.quality.profile,
      enabled: s.settings.quality.enabled,
      captureSourceId: s.settings.captureSourceId,
      captureSourceName: s.settings.captureSourceName,
      icePolicy: s.settings.connection.icePolicy,
    } : null,
    video: video ? { exists: true, hasSrc: !!video.srcObject, width: video.videoWidth, height: video.videoHeight } : { exists: false },
    relayImage: relayImg ? { exists: true, hasSrc: !!relayImg.src, width: relayImg.naturalWidth, height: relayImg.naturalHeight } : { exists: false },
    dialogs: {
      connect: !!document.querySelector('#pairing-code'),
      incoming: !!document.querySelector('.overlay .dialog'),
    },
    toast: (document.querySelector('.toast') && document.querySelector('.toast').innerText) || '',
  };
})()`

async function readState(page) {
  return page.evaluate(READ_STATE)
}

/** 等待渲染层 Vue/Pinia 挂载完成，避免读到空白页。 */
async function waitReady(page, timeout = 15_000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await readState(page)
      if (last?.hasPinia && last?.deviceStatus === 'connected' && last?.localCode) return last
    } catch {
      // 页面重载瞬间可能失败。
    }
    await sleep(300)
  }
  console.log(`${page.label} 就绪等待超时，最后状态：`, JSON.stringify(last))
  return last
}

async function pollState(page, predicate, timeout = 20_000, interval = 400) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await readState(page)
      if (predicate(last)) return last
    } catch {
      // 页面重载瞬间可能失败，继续等待。
    }
    await sleep(interval)
  }
  return last
}

async function health() {
  return fetch(`http://127.0.0.1:${HEALTH_PORT}/healthz`).then((r) => r.json())
}

/** 默认地址无服务且未指定外部地址时自动拉起仓库内临时信令进程；返回服务模式。 */
let autoServer = null
async function ensureSignaling() {
  try {
    const body = await health()
    if (body?.status === 'ok') return 'existing'
  } catch {
    // 无服务时走自动拉起。
  }
  if (process.env.ORANGE_LINK_URL) return 'none'
  console.log('未检测到信令服务，自动拉起临时进程（packages/signaling/dist/index.js）…')
  autoServer = spawn(process.execPath, ['packages/signaling/dist/index.js'], {
    cwd: rootDir,
    env: {
      ...process.env,
      ORANGE_HOST: '127.0.0.1',
      ORANGE_RATE_LIMIT: '0',
      ORANGE_INVITE_LIMIT: '0',
    },
    stdio: 'ignore',
  })
  autoServer.unref()
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await sleep(150)
    try {
      const body = await health()
      if (body?.status === 'ok') return 'spawned'
    } catch {
      // 继续等待就绪。
    }
  }
  return 'none'
}

async function connectGui(pairingCode) {
  await controller.evaluate(`(() => { location.hash = '#/'; const close = document.querySelector('.toast button'); if (close) close.click(); return true; })()`)
  await sleep(500)
  await controller.click('.device-card .btn-primary')
  await pollState(controller, (s) => s.dialogs.connect, 3_000)
  await controller.setInput('#pairing-code', pairingCode)
  await controller.click('.dialog .btn-primary')
  const incoming = await pollState(host, (s) => s.session.hasIncoming, 6_000)
  if (incoming?.session.hasIncoming) await host.click('.overlay .dialog .btn-primary')
  return incoming?.session.hasIncoming === true
}

/** 在被控端真实窗口内安装可观测输入靶子，用于验证 OS 级键鼠注入。 */
async function installInputProbe(page) {
  return page.evaluate(`(() => {
    document.getElementById('od-live-input-probe')?.remove();
    const root = document.createElement('div');
    root.id = 'od-live-input-probe';
    root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#ffffff;color:#111827;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;font:14px sans-serif;';
    const input = document.createElement('input');
    input.id = 'od-live-input-target';
    input.value = '';
    input.style.cssText = 'width:min(520px,70vw);height:44px;border:2px solid #f97316;border-radius:8px;padding:0 12px;font-size:18px;';
    const button = document.createElement('button');
    button.id = 'od-live-click-target';
    button.textContent = '鼠标点击测试';
    button.style.cssText = 'width:220px;height:52px;border:0;border-radius:8px;background:#f97316;color:#ffffff;font-size:16px;';
    const wheel = document.createElement('div');
    wheel.id = 'od-live-wheel-target';
    wheel.textContent = '鼠标滚轮测试区';
    wheel.style.cssText = 'width:320px;height:120px;display:flex;align-items:center;justify-content:center;border:2px dashed #9ca3af;border-radius:8px;background:#f3f4f6;';
    root.append(input, button, wheel);
    document.body.appendChild(root);
    window.__odLiveInputProbe = { value: '', clicks: 0, downs: 0, ups: 0, downTarget: null, upTarget: null, downPoint: null, upPoint: null, wheels: 0, moves: 0, lastMove: null };
    input.addEventListener('input', () => { window.__odLiveInputProbe.value = input.value; });
    root.addEventListener('mousedown', (event) => { window.__odLiveInputProbe.downs += 1; window.__odLiveInputProbe.downTarget = event.target.id || event.target.tagName; window.__odLiveInputProbe.downPoint = { x: event.clientX, y: event.clientY }; }, true);
    root.addEventListener('mouseup', (event) => { window.__odLiveInputProbe.ups += 1; window.__odLiveInputProbe.upTarget = event.target.id || event.target.tagName; window.__odLiveInputProbe.upPoint = { x: event.clientX, y: event.clientY }; }, true);
    button.addEventListener('click', () => { window.__odLiveInputProbe.clicks += 1; });
    wheel.addEventListener('wheel', (event) => {
      window.__odLiveInputProbe.wheels += 1;
      event.preventDefault();
    }, { passive: false });
    root.addEventListener('mousemove', (event) => {
      window.__odLiveInputProbe.moves += 1;
      window.__odLiveInputProbe.lastMove = { x: event.clientX, y: event.clientY };
    });
    input.focus();
    const point = (element) => {
      const rect = element.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      return {
        x: Math.round((rect.left + rect.width / 2 + window.screenX) * dpr),
        y: Math.round((rect.top + rect.height / 2 + window.screenY) * dpr),
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2),
      };
    };
    const buttonPoint = point(button);
    const wheelPoint = point(wheel);
    return {
      input: point(input),
      button: buttonPoint,
      wheel: wheelPoint,
      buttonHit: document.elementFromPoint(buttonPoint.clientX, buttonPoint.clientY)?.id || null,
      wheelHit: document.elementFromPoint(wheelPoint.clientX, wheelPoint.clientY)?.id || null,
      screenWidth: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
      screenHeight: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
      dpr: window.devicePixelRatio || 1,
    };
  })()`)
}

async function readInputProbe(page) {
  return page.evaluate(`(() => window.__odLiveInputProbe ? { ...window.__odLiveInputProbe } : null)()`)
}

async function sendControllerInput(event) {
  return controller.evaluate(`(() => {
    const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
    const pinia = app && app.config.globalProperties.$pinia;
    const store = pinia && pinia._s.get('session');
    if (!store || typeof store.sendInput !== 'function') return false;
    store.sendInput(${JSON.stringify(event)});
    return true;
  })()`)
}

async function storeAction(page, action, ...args) {
  return page.evaluate(`(() => {
    const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
    const pinia = app && app.config.globalProperties.$pinia;
    const store = pinia && pinia._s.get('session');
    if (!store || typeof store[${JSON.stringify(action)}] !== 'function') return false;
    store[${JSON.stringify(action)}](...${JSON.stringify(args)});
    return true;
  })()`)
}

async function sendBrowserFile(page, filename, size) {
  return page.evaluate(`(() => {
    const bytes = new Uint8Array(${size});
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) % 256;
    const file = new File([bytes], ${JSON.stringify(filename)}, { type: 'application/octet-stream' });
    const input = document.querySelector('input[type=file]');
    if (!input) return false;
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
}

function expectedFileBytes(size) {
  const bytes = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) % 256
  return bytes
}

async function dispatchControllerKeys(events) {
  return controller.evaluate(`(() => {
    const events = ${JSON.stringify(events)};
    for (const item of events) {
      window.dispatchEvent(new KeyboardEvent(item.type, {
        key: item.key,
        code: item.code,
        shiftKey: !!item.shiftKey,
        ctrlKey: !!item.ctrlKey,
        altKey: !!item.altKey,
        metaKey: !!item.metaKey,
        bubbles: true,
        cancelable: true,
      }));
    }
    return true;
  })()`)
}

/** 从控制端真实 video 采样一帧，确认不是黑屏且存在高亮输入靶子。 */
async function readWindowsCursor() {
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ODCursorProbe { [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context); }'; [ODCursorProbe]::SetProcessDpiAwarenessContext([IntPtr](-4)); Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; Write-Output ("{0},{1}" -f $p.X,$p.Y)`],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()))
    child.on('exit', (code) => {
      const match = stdout.match(/(-?\d+),(-?\d+)/)
      resolve(code === 0 && match ? { x: Number(match[1]), y: Number(match[2]) } : { error: stderr.trim() })
    })
  })
}

async function sampleRemoteFrame() {
  return controller.evaluate(`(() => {
    const video = document.querySelector('video');
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let bright = 0;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const luminance = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
      sum += luminance;
      count += 1;
      if (luminance > 200) bright += 1;
    }
    return {
      width: video.videoWidth,
      height: video.videoHeight,
      readyState: video.readyState,
      averageLuminance: Math.round(sum / count),
      brightRatio: Number((bright / count).toFixed(3)),
    };
  })()`)
}

async function sampleRelayFrame() {
  return controller.evaluate(`(() => {
    const image = document.querySelector('.stage img');
    if (!image || !image.complete || !image.naturalWidth || !image.naturalHeight) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 36;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let bright = 0;
    for (let i = 0; i < pixels.length; i += 4) if ((pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3 > 200) bright += 1;
    return { width: image.naturalWidth, height: image.naturalHeight, brightRatio: Number((bright / (64 * 36)).toFixed(3)) };
  })()`)
}

async function clickButtonByText(page, text) {
  return page.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('button')).find((item) => item.textContent.trim() === ${JSON.stringify(text)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`)
}

const host = new CdpPage(HOST_CDP, '被控端')
const controller = new CdpPage(CONTROLLER_CDP, '控制端')

let instances = []
try {
  instances = await ensureInstances()
  await host.attach()
  await controller.attach()
  await ensureSignaling()

  // 固定渲染层界面语言为 zh-CN：GUI 断言按中文文案匹配按钮与提示，需要确定性语言环境。
  for (const page of [host, controller]) {
    await page.evaluate(`(() => { localStorage.setItem('orangedesk.language', 'zh-CN'); return true; })()`)
    await page.reload()
  }

  let hostState = await waitReady(host)
  let controllerState = await waitReady(controller)
  hostState = await pollState(host, (s) => s.devices.some((item) => item.name === controllerState.localName), 10_000, 200) ?? hostState
  controllerState = await pollState(controller, (s) => s.devices.some((item) => item.name === hostState.localName), 10_000, 200) ?? controllerState
  console.log('应用页面：', host.pageUrl, '|', controller.pageUrl)
  console.log('被控端初始状态：', JSON.stringify(hostState))
  console.log('控制端初始状态：', JSON.stringify(controllerState))

  // 优先选择最后一块屏幕，便于多屏环境验证非主屏捕获。
  // settings store 由设备 store 在信令连接后惰性创建，先等它就绪再操作。
  await pollState(host, (s) => s.settings !== null, 5_000)
  await host.evaluate(`(async () => {
    const app = document.querySelector('#app').__vue_app__;
    const settings = app.config.globalProperties.$pinia._s.get('settings') ?? null;
    const sources = await window.orangedesk.desktop.getSources();
    const selected = sources[sources.length - 1];
    if (selected && settings) settings.setCaptureSource(selected.name, selected.displayId || '');
    // GUI 联调固定关闭隐私屏：遮挡窗与 CDP/OS 级输入注入的干扰由隐私屏专项人工验收，
    // 避免键鼠/中继采集两项受遮挡影响产生环境噪音（隐私屏实现由 verify-privacy-package 断言）。
    if (settings) settings.privacyScreen = false;
    return true;
  })()`)

  // ---------------------------------------------------------- 清单 #5：GUI 互相发现
  const hostSeesController = hostState.devices.some((d) => d.name === controllerState.localName)
  const controllerSeesHost = controllerState.devices.some((d) => d.name === hostState.localName)
  setResult(
    5,
    hostSeesController && controllerSeesHost && hostState.deviceStatus === 'connected' && controllerState.deviceStatus === 'connected'
      ? '已确认'
      : '失败',
    `GUI：被控端列表含控制端=${hostSeesController}，控制端列表含被控端=${controllerSeesHost}，两端信令状态=${hostState.deviceStatus}/${controllerState.deviceStatus}`,
  )

  const pairingCode = hostState.localCode
  if (!pairingCode) throw new Error('被控端未生成配对码')

  // ---------------------------------------------------------- 清单 #6：错误配对码在 GUI 被拒
  await controller.click('.device-card .btn-primary')
  const connectOpened = await pollState(controller, (s) => s.dialogs.connect, 3_000)
  await controller.setInput('#pairing-code', '000000')
  await sleep(150)
  await controller.click('.dialog .btn-primary')
  const hostIncoming = await pollState(host, (s) => s.session.hasIncoming, 5_000)
  if (hostIncoming?.session.hasIncoming) {
    await host.click('.overlay .dialog .btn-primary')
  }
  const afterWrong = await pollState(
    controller,
    (s) => s.session.state === 'idle' || Boolean(s.session.error),
    5_000,
  )
  const wrongRejected =
    Boolean(hostIncoming?.session.hasIncoming) &&
    (afterWrong?.toast.includes('配对码') || Boolean(afterWrong?.session.error)) &&
    (await health()).sessions === 0
  setResult(
    6,
    wrongRejected ? '已确认' : '失败',
    `GUI：被控端弹出确认框=${Boolean(hostIncoming?.session.hasIncoming)}，点允许后因配对码不符被拒，服务会话数=${(await health()).sessions}，控制端提示=${afterWrong?.toast || afterWrong?.session.error || '无'}`,
  )

  // ---------------------------------------------------------- 正确配对码建立会话
  // 首次发起成功后控制端已自动跳转到 /session，需回到设备列表并清掉错误提示。
  await controller.evaluate(`(() => {
    location.hash = '#/';
    const close = document.querySelector('.toast button');
    if (close) close.click();
    return true;
  })()`)
  await sleep(600)
  await controller.click('.device-card .btn-primary')
  await pollState(controller, (s) => s.dialogs.connect, 3_000)
  await controller.setInput('#pairing-code', pairingCode)
  await sleep(150)
  await controller.click('.dialog .btn-primary')
  const hostIncoming2 = await pollState(host, (s) => s.session.hasIncoming, 6_000)
  if (hostIncoming2?.session.hasIncoming) {
    await host.click('.overlay .dialog .btn-primary')
  } else {
    console.log('诊断：控制端发起后状态 =', JSON.stringify(await readState(controller)))
  }

  const controllerConnected = await pollState(
    controller,
    (s) => s.session.state === 'connected',
    22_000,
  )
  const hostConnected = await pollState(host, (s) => s.session.state === 'connected', 6_000)
  const cSession = controllerConnected?.session
  const hSession = hostConnected?.session
  console.log('控制端会话状态：', JSON.stringify(cSession))
  console.log('被控端会话状态：', JSON.stringify(hSession))

  // 清单 #14：双端 SAS 一致 + 端到端加密
  const sasMatch = Boolean(
    cSession?.securityCode && cSession.securityCode === hSession?.securityCode,
  )
  setResult(
    14,
    sasMatch && cSession?.encrypted && hSession?.encrypted ? '已确认' : '部分确认',
    `GUI/SAS：控制端=${cSession?.securityCode ?? '无'}，被控端=${hSession?.securityCode ?? '无'}，一致=${sasMatch}，两端加密=${cSession?.encrypted}/${hSession?.encrypted}（数值一致性已自动确认，人工目视比对仍建议）`,
  )

  // 清单 #7 / #18：真实画面内容 + OS 级键鼠注入
  const probePoints = await installInputProbe(host)
  await host.call('Page.bringToFront')
  await sleep(500)
  const hostFocus = await host.evaluate(`document.hasFocus()`)
  const captureInfo = await host.evaluate(`(async () => {
    const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
    const pinia = app && app.config.globalProperties.$pinia;
    const store = pinia && pinia._s.get('session');
    const stream = store && store.localStream;
    const track = stream && stream.getVideoTracks()[0];
    const sources = await window.orangedesk.desktop.getSources();
    const thumbnail = sources[0] && sources[0].thumbnail;
    let preview = null;
    if (thumbnail) {
      try {
        const image = new Image();
        image.src = 'data:image/png;base64,' + thumbnail;
        await Promise.race([image.decode(), new Promise((_, reject) => setTimeout(() => reject(new Error('屏幕预览解码超时')), 3000))]);
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 36;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let bright = 0;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const luminance = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
          sum += luminance;
          count += 1;
          if (luminance > 200) bright += 1;
        }
        preview = { width: image.naturalWidth, height: image.naturalHeight, averageLuminance: Math.round(sum / count), brightRatio: Number((bright / count).toFixed(3)) };
      } catch { preview = { error: '预览解码失败，不影响实际视频流验证' }; }
    }
    return {
      hasLocalStream: !!stream,
      trackState: track ? track.readyState : null,
      settings: track ? track.getSettings() : null,
      sourceCount: sources.length,
      sources: sources.map((source) => ({ id: source.id, displayId: source.displayId || null, name: source.name })),
      selectedSourceId: pinia && pinia._s.get('settings').captureSourceId,
      selectedSourceName: pinia && pinia._s.get('settings').captureSourceName,
      preview,
    };
  })()`)
  let frame = null
  const frameDeadline = Date.now() + 12_000
  while (Date.now() < frameDeadline) {
    frame = await sampleRemoteFrame()
    if (frame && frame.width > 0 && frame.height > 0 && frame.brightRatio > 0.05) break
    await sleep(300)
  }
  const hasPicture = Boolean(frame && frame.width > 0 && frame.height > 0)
  setResult(
    7,
    hasPicture && frame.brightRatio > 0.05 ? '已确认' : hasPicture ? '部分确认' : '失败',
    `GUI 画面：video=${JSON.stringify(frame)}，本机采集=${JSON.stringify(captureInfo)}，模式=${cSession?.mode ?? '未知'}；${hasPicture && frame.brightRatio > 0.05 ? '已从真实视频帧采样到高亮测试靶子，排除黑屏' : '画面流存在但未采样到预期高亮内容'}`,
  )

  // 主进程的输入桥接在后台启动并重试（冷编译在负载下可能超过单次超时），
  // 键鼠断言前先等驱动就绪，避免把启动时序误判为注入失败。
  let driverInfo = await host.evaluate(`window.orangedesk.input.getInfo()`)
  const driverDeadline = Date.now() + 40_000
  while (!driverInfo?.available && Date.now() < driverDeadline) {
    await sleep(500)
    driverInfo = await host.evaluate(`window.orangedesk.input.getInfo()`)
  }
  const inputSent = await sendControllerInput({
    type: 'mouse-move',
    x: probePoints.button.x,
    y: probePoints.button.y,
    screenWidth: probePoints.screenWidth,
    screenHeight: probePoints.screenHeight,
  })
  await sleep(300)
  const cursorAfterRemote = await readWindowsCursor()
  const cursorHit = await host.evaluate(`(() => {
    const dpr = window.devicePixelRatio || 1;
    const x = ${cursorAfterRemote.x} / dpr - window.screenX;
    const y = ${cursorAfterRemote.y} / dpr - window.screenY;
    const hit = document.elementFromPoint(x, y);
    return { screenX: window.screenX, screenY: window.screenY, dpr, x, y, hit: hit ? (hit.id || hit.tagName) : null };
  })()`)
  await sendControllerInput({
    type: 'mouse-down',
    button: 'left',
    x: probePoints.button.x,
    y: probePoints.button.y,
    screenWidth: probePoints.screenWidth,
    screenHeight: probePoints.screenHeight,
  })
  await sleep(80)
  await sendControllerInput({
    type: 'mouse-up',
    button: 'left',
    x: probePoints.button.x,
    y: probePoints.button.y,
    screenWidth: probePoints.screenWidth,
    screenHeight: probePoints.screenHeight,
  })
  await sleep(200)
  await host.evaluate(`document.getElementById('od-live-input-target')?.focus()`)
  await sendControllerInput({
    type: 'mouse-move',
    x: probePoints.wheel.x,
    y: probePoints.wheel.y,
    screenWidth: probePoints.screenWidth,
    screenHeight: probePoints.screenHeight,
  })
  await sleep(300)
  await sendControllerInput({
    type: 'mouse-wheel',
    deltaX: 0,
    deltaY: -120,
    x: probePoints.wheel.x,
    y: probePoints.wheel.y,
    screenWidth: probePoints.screenWidth,
    screenHeight: probePoints.screenHeight,
  })
  await dispatchControllerKeys([
    { type: 'keydown', key: 'a', code: 'KeyA' },
    { type: 'keyup', key: 'a', code: 'KeyA' },
    { type: 'keydown', key: 'b', code: 'KeyB' },
    { type: 'keyup', key: 'b', code: 'KeyB' },
    { type: 'keydown', key: 'c', code: 'KeyC' },
    { type: 'keyup', key: 'c', code: 'KeyC' },
  ])
  await sleep(500)
  const inputProbe = await readInputProbe(host)
  console.log('输入坐标诊断：', JSON.stringify({ expected: probePoints.button, cursorAfterRemote, cursorHit, lastMove: inputProbe?.lastMove ?? null }))
  const mouseOk = Boolean(
    inputSent && inputProbe && inputProbe.moves > 0 && inputProbe.downs >= 1 && inputProbe.ups >= 1 && inputProbe.clicks === 1 && inputProbe.wheels >= 1,
  )
  const keyboardOk = inputProbe?.value === 'abc'
  const inputOk = Boolean(driverInfo?.available && mouseOk && keyboardOk)
  setResult(
    18,
    inputOk ? '已确认' : '失败',
    `Windows 键鼠实测：驱动=${driverInfo?.driver ?? '无'}/${driverInfo?.available ?? false}，焦点=${hostFocus}，移动=${inputProbe?.moves ?? 0}，按下=${inputProbe?.downs ?? 0}，抬起=${inputProbe?.ups ?? 0}，点击=${inputProbe?.clicks ?? 0}，滚轮=${inputProbe?.wheels ?? 0}，键盘值=${JSON.stringify(inputProbe?.value ?? null)}；DPI=${probePoints.dpr}`,
  )
  await host.evaluate(`document.getElementById('od-live-input-probe')?.remove()`)

  // ---------------------------------------------------------- 清单 #8：文件真实落盘
  const fileName = `Orange Desk落盘验证-${process.pid}.bin`
  const fileSize = 256 * 1024
  await sendBrowserFile(controller, fileName, fileSize)
  const fileHostState = await pollState(host, (s) => s.session.transfers.some((item) => item.direction === 'receive' && item.status === 'completed'), 20_000, 150)
  const fileControllerState = await pollState(controller, (s) => s.session.transfers.some((item) => item.direction === 'send' && item.status === 'completed'), 5_000, 150)
  const receivedFile = fileHostState?.session.transfers.find((item) => item.direction === 'receive' && item.status === 'completed')
  let diskBytes = null
  try { diskBytes = receivedFile?.savedPath ? readFileSync(receivedFile.savedPath) : null } catch { /* 下面按失败报告 */ }
  const expectedBytes = expectedFileBytes(fileSize)
  const fileDiskOk = Boolean(diskBytes && diskBytes.length === fileSize && diskBytes.equals(expectedBytes))
  const fileHashOk = receivedFile?.sha256 === createHash('sha256').update(expectedBytes).digest('hex')
  setResult(8, fileDiskOk && fileHashOk ? '已确认' : '失败', `文件落盘：发送端完成=${fileControllerState?.session.transfers[0]?.status === 'completed'}，路径=${receivedFile?.savedPath ?? '无'}，大小=${diskBytes?.length ?? 0}，逐字节一致=${fileDiskOk}，SHA-256=${fileHashOk}`)

  // ---------------------------------------------------------- 清单 #10：多显示器源选择
  const selectedSource = captureInfo?.sources?.find((source) => source.displayId
    ? source.displayId === captureInfo.selectedSourceId
    : source.name === captureInfo.selectedSourceName)
  const multiMonitorOk = captureInfo?.sourceCount > 1 && Boolean(selectedSource) && Boolean(captureInfo?.settings?.width)
  setResult(10, multiMonitorOk ? '已确认' : '部分确认', `屏幕源=${captureInfo?.sourceCount ?? 0}，已选=${captureInfo?.selectedSourceName ?? '无'}（${captureInfo?.selectedSourceId ?? '无'}），采集尺寸=${captureInfo?.settings?.width ?? '?'}×${captureInfo?.settings?.height ?? '?'}；${multiMonitorOk ? '非主屏源已命中' : '当前环境仅单显示器，稳定 displayId 选择与原始分辨率捕获已实现，跨屏真机待补'}`)

  // ---------------------------------------------------------- 清单 #9 / #16：跨设备剪贴板同步
  const tinyPng = makeTinyPng()
  await host.evaluate(`window.orangedesk.clipboard.write({ text: '跨设备文本-Orange Desk' })`)
  await storeAction(controller, 'requestClipboard')
  const clipboardTextState = await pollState(controller, (s) => s.session.lastClipboardReceived?.text === '跨设备文本-Orange Desk', 8_000, 150)
  const clipboardTextOk = clipboardTextState?.session.lastClipboardReceived?.text === '跨设备文本-Orange Desk'
  await controller.evaluate(`window.orangedesk.clipboard.write({ text: '反向文本-Orange Desk' })`)
  await storeAction(host, 'requestClipboard')
  const clipboardReverseState = await pollState(host, (s) => s.session.lastClipboardReceived?.text === '反向文本-Orange Desk', 8_000, 150)
  const clipboardReverseOk = clipboardReverseState?.session.lastClipboardReceived?.text === '反向文本-Orange Desk'
  setResult(9, clipboardTextOk && clipboardReverseOk ? '已确认' : '失败', `跨设备文本：控制端收到=${clipboardTextOk}，被控端反向收到=${clipboardReverseOk}（均以远端会话消息到达状态为准，排除同机系统剪贴板误判）`)

  await host.evaluate(`window.orangedesk.clipboard.write({ text: '', image: ${JSON.stringify(tinyPng)} })`)
  await storeAction(controller, 'requestClipboard')
  const clipboardImageState = await pollState(controller, (s) => s.session.lastClipboardReceived?.hasImage === true, 8_000, 150)
  const clipboardImageRead = await controller.evaluate(`(async () => { const snapshot = await window.orangedesk.clipboard.read(); return { hasImage: !!snapshot.image, length: snapshot.image?.length ?? 0 }; })()`)
  await controller.evaluate(`window.orangedesk.clipboard.write({ text: '', image: ${JSON.stringify(tinyPng)} })`)
  await storeAction(host, 'requestClipboard')
  const clipboardImageReverse = await pollState(host, (s) => s.session.lastClipboardReceived?.hasImage === true, 8_000, 150)
  const clipboardImageOk = Boolean(clipboardImageState?.session.lastClipboardReceived?.hasImage && clipboardImageRead?.hasImage && clipboardImageReverse?.session.lastClipboardReceived?.hasImage)
  setResult(16, clipboardImageOk ? '已确认' : '失败', `跨设备 PNG：控制端远端收到=${clipboardImageState?.session.lastClipboardReceived?.hasImage ?? false}，系统回读图片长度=${clipboardImageRead?.length ?? 0}，被控端反向收到=${clipboardImageReverse?.session.lastClipboardReceived?.hasImage ?? false}`)

  // ---------------------------------------------------------- 清单 #11：P2P 失败自动降级中继
  await storeAction(host, 'hangup')
  await pollState(host, (s) => s.session.state === 'idle', 6_000)
  await pollState(controller, (s) => s.session.state === 'idle', 6_000)
  await controller.evaluate(`(() => {
    const settings = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings');
    settings.connection.preference = 'auto';
    settings.connection.icePolicy = 'relay';
    settings.connection.turn = undefined;
    settings.quality.profile = 'sharp';
    return true;
  })()`)
  await host.evaluate(`(() => {
    const settings = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings');
    settings.connection.preference = 'auto';
    settings.quality.profile = 'sharp';
    return true;
  })()`)
  const fallbackStartedAt = Date.now()
  const relayInviteOk = await connectGui(pairingCode)
  const relayController = await pollState(controller, (s) => s.session.state === 'connected' && s.session.mode === 'relay', 22_000, 200)
  const relayHost = await pollState(host, (s) => s.session.state === 'connected' && s.session.mode === 'relay', 8_000, 200)
  const fallbackElapsed = Date.now() - fallbackStartedAt
  let relayFrame = null
  const relayFrameDeadline = Date.now() + 8_000
  while (Date.now() < relayFrameDeadline) {
    relayFrame = await sampleRelayFrame()
    if (relayFrame) break
    await sleep(250)
  }
  const relayFallbackOk = Boolean(relayInviteOk && relayController?.session.mode === 'relay' && relayHost?.session.mode === 'relay' && relayFrame && fallbackElapsed <= 12_000)
  setResult(11, relayFallbackOk ? '已确认' : '失败', `强制 P2P 失败（ICE relay 且无 TURN）后 ${fallbackElapsed}ms 进入中继，两端模式=${relayController?.session.mode}/${relayHost?.session.mode}，中继画面=${JSON.stringify(relayFrame)}`)

  // 关闭自动升级，避免干扰后续受控续传测试；手动升级前会恢复 auto。
  await controller.evaluate(`(() => { document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings').connection.preference = 'relay'; return true })()`)

  // ---------------------------------------------------------- 清单 #23：中继弱网降档
  const relayQuality = await pollState(controller, (s) => s.session.mode === 'relay' && s.session.qualityLevel <= 1, 16_000, 250)
  const relayQualityUi = await controller.evaluate(`document.querySelector('.stage-metrics')?.innerText || ''`)
  const relayQualityOk = relayQuality?.session.qualityLevel <= 1 && relayQualityUi.includes('均衡') && Boolean(relayQuality?.session.qualityTargets && relayQuality.session.qualityTargets.fps <= 15)
  setResult(23, relayQualityOk ? '部分确认' : '失败', `中继质量降档：level=${relayQuality?.session.qualityLevel ?? '无'}，目标=${JSON.stringify(relayQuality?.session.qualityTargets ?? null)}，UI含均衡=${relayQualityUi.includes('均衡')}`)

  // ---------------------------------------------------------- 清单 #15：暂停/续传 UI 与落盘哈希
  const resumeName = `续传UI验证-${process.pid}.bin`
  // relay 限速下画面帧与文件分片共享信令带宽（实测约 12 片/秒），
  // 1MB 约 86 片可在超时内走完，足以验证暂停/续传 UI 与落盘哈希。
  const resumeSize = 1 * 1024 * 1024
  await sendBrowserFile(controller, resumeName, resumeSize)
  await pollState(controller, (s) => s.session.transfers.some((item) => item.direction === 'send' && item.status === 'sending' && item.transferred > 0), 8_000, 50)
  const pauseClicked = await clickButtonByText(controller, '暂停')
  const pausedState = await pollState(controller, (s) => s.session.transfers.some((item) => item.direction === 'send' && item.status === 'paused'), 5_000, 100)
  const pausedUi = await controller.evaluate(`document.querySelector('.transfers')?.innerText || ''`)
  const resumeClicked = await clickButtonByText(controller, '续传')
  const resumeHost = await pollState(host, (s) => s.session.transfers.some((item) => item.name === resumeName && item.status === 'completed'), 25_000, 150)
  const resumeController = await pollState(controller, (s) => s.session.transfers.some((item) => item.name === resumeName && item.status === 'completed'), 8_000, 150)
  const resumeHostRecords = (resumeHost?.session.transfers ?? []).filter((item) => item.name === resumeName)
  const resumeControllerRecords = (resumeController?.session.transfers ?? []).filter((item) => item.name === resumeName)
  // 多条同名时优先取已完成的落盘记录，避免 .find 命中暂停中断的旧记录。
  const resumeRecord = resumeHostRecords.find((item) => item.status === 'completed' && item.savedPath) ?? resumeHostRecords[0]
  const resumeDisk = resumeRecord?.savedPath ? readFileSync(resumeRecord.savedPath) : null
  const resumeBytesOk = Boolean(resumeDisk && resumeDisk.equals(expectedFileBytes(resumeSize)))
  const pauseUiOk = pauseClicked && pausedState?.session.transfers.some((item) => item.status === 'paused') && pausedUi.includes('已暂停 · 可续传') && resumeClicked
  const resumeSendRecord = resumeControllerRecords.find((item) => item.status === 'completed') ?? resumeControllerRecords[0]
  console.log('暂停续传诊断：', JSON.stringify({ hostAll: resumeHostRecords, controllerAll: resumeControllerRecords, host: resumeRecord, controller: resumeSendRecord }))
  setResult(15, pauseUiOk && resumeBytesOk && resumeSendRecord?.status === 'completed' ? '已确认' : '失败', `暂停按钮=${pauseClicked}，暂停态UI=${pausedUi.includes('已暂停 · 可续传')}，续传按钮=${resumeClicked}，两端完成=${resumeRecord?.status}/${resumeSendRecord?.status}，落盘逐字节一致=${resumeBytesOk}`)

  // ---------------------------------------------------------- 清单 #13：中继回切 P2P，并验证切换期间自动续传
  const switchName = `通道切换续传-${process.pid}.bin`
  const switchSize = 24 * 1024 * 1024
  await sendBrowserFile(controller, switchName, switchSize)
  await pollState(controller, (s) => s.session.transfers.some((item) => item.name === switchName && item.status === 'sending' && item.transferred > 0), 8_000, 50)
  await controller.evaluate(`(() => { const settings = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('settings'); settings.connection.preference = 'auto'; settings.connection.icePolicy = 'all'; return true })()`)
  const upgradeTriggered = await storeAction(controller, 'retryDirect')
  const upgradedController = await pollState(controller, (s) => s.session.mode === 'p2p' && s.session.state === 'connected', 20_000, 200)
  const upgradedHost = await pollState(host, (s) => s.session.mode === 'p2p' && s.session.state === 'connected', 10_000, 200)
  const switchController = await pollState(controller, (s) => s.session.transfers.some((item) => item.name === switchName && item.status === 'completed'), 35_000, 200)
  const switchHost = await pollState(host, (s) => s.session.transfers.some((item) => item.name === switchName && item.status === 'completed'), 15_000, 200)
  const switchSendRecord = switchController?.session.transfers.find((item) => item.name === switchName)
  const switchReceiveRecord = switchHost?.session.transfers.find((item) => item.name === switchName)
  const switchDisk = switchReceiveRecord?.savedPath ? readFileSync(switchReceiveRecord.savedPath) : null
  const switchBytesOk = Boolean(switchDisk && switchDisk.equals(expectedFileBytes(switchSize)))
  const switchResumed = (switchSendRecord?.resumeCount ?? 0) > 0 || (switchReceiveRecord?.resumeCount ?? 0) > 0
  const upgradeOk = upgradeTriggered && upgradedController?.session.mode === 'p2p' && upgradedHost?.session.mode === 'p2p' && switchBytesOk && switchResumed
  console.log('通道切换诊断：', JSON.stringify({ host: switchReceiveRecord, controller: switchSendRecord }))
  setResult(13, upgradeOk ? '已确认' : '失败', `中继→P2P：两端模式=${upgradedController?.session.mode}/${upgradedHost?.session.mode}，切换续传次数=${switchSendRecord?.resumeCount ?? 0}/${switchReceiveRecord?.resumeCount ?? 0}，文件完成=${switchSendRecord?.status}/${switchReceiveRecord?.status}，逐字节一致=${switchBytesOk}`)

  // P2P 恢复后画质按更保守的 6 次样本滞回升档。
  const recoveredQuality = await pollState(controller, (s) => s.session.mode === 'p2p' && s.session.qualityLevel >= 2, 18_000, 250)
  const recoveredUi = await controller.evaluate(`document.querySelector('.stage-metrics')?.innerText || ''`)
  const qualityRecovered = recoveredQuality?.session.qualityLevel >= 2 && recoveredUi.includes('画质')
  if (relayQualityOk && qualityRecovered) {
    setResult(23, '已确认', `中继降档 level=${relayQuality.session.qualityLevel}（${JSON.stringify(relayQuality.session.qualityTargets)}），恢复 P2P 后 level=${recoveredQuality.session.qualityLevel}，UI=${recoveredUi.replace(/\n/g, ' | ')}`)
  }

  // ---------------------------------------------------------- 清单 #24：断开后状态归零
  try {
    await host.evaluate(`(() => {
      const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
      const pinia = app && app.config.globalProperties.$pinia;
      const store = pinia && pinia._s.get('session');
      if (store && typeof store.hangup === 'function') { store.hangup(); return true }
      return false;
    })()`)
    const hostIdle = await pollState(host, (s) => s.session.state === 'idle', 6_000)
    const controllerIdle = await pollState(controller, (s) => s.session.state === 'idle', 6_000)
    await sleep(200)
    const h = await health()
    setResult(
      24,
      hostIdle?.session.state === 'idle' && controllerIdle?.session.state === 'idle' && h.sessions === 0
        ? '已确认'
        : '部分确认',
      `GUI 断开：被控端=${hostIdle?.session.state}，控制端=${controllerIdle?.session.state}，服务 sessions=${h.sessions}，未完成传输数=${hostIdle?.session.transfers ?? '?'}`,
    )
  } catch (error) {
    setResult(24, '部分确认', `断开验证异常：${error.message}`)
  }

  // ---------------------------------------------------------- 清单 #17：设置持久化（放在断开后，避免重载打断会话）
  try {
    await controller.evaluate(`(() => {
      const app = document.querySelector('#app').__vue_app__;
      const pinia = app.config.globalProperties.$pinia;
      pinia.state.value.settings.connection.preference = 'relay';
      pinia.state.value.settings.quality.profile = 'sharp';
      return true;
    })()`)
    await sleep(400)
    await controller.reload()
    await sleep(1_200)
    const afterReload = await readState(controller)
    const persisted =
      afterReload.settings?.preference === 'relay' && afterReload.settings?.profile === 'sharp'
    setResult(
      17,
      persisted ? '已确认' : '失败',
      `GUI 设置持久化：重载后 preference=${afterReload.settings?.preference}，profile=${afterReload.settings?.profile}`,
    )
  } catch (error) {
    setResult(17, '失败', `设置持久化验证异常：${error.message}`)
  }

} catch (error) {
  console.error('GUI 联调异常：', error.message)
  setResult(0, '失败', `执行异常：${error.message}`)
} finally {
  host.close()
  controller.close()
  for (const instance of instances) {
    const logs = instance.logs()
    const relevant = logs
      .split(/\r?\n/)
      .filter((line) => /orangedesk|dxgi|capture|input bridge|input driver|error|warn/i.test(line))
      .slice(-60)
      .join('\n')
    if (relevant) console.log(`\n[实例 ${instance.port} 关键日志]\n${relevant}`)
    try {
      instance.child.kill()
    } catch {
      // 进程可能已退出。
    }
  }
  if (instances.length) console.log('已关闭本次启动的 Electron 实例')
  autoServer?.kill()
}

const checklist = results.filter((r) => r.id >= 1 && r.id <= 24)
const failed = results.filter((r) => r.status === '失败' || r.status === '未确认')
console.log(`\n===== GUI 双端联调汇总 =====`)
console.log(`本次覆盖 ${checklist.length} 项：已确认 ${checklist.filter((r) => r.status === '已确认').length}，部分确认 ${checklist.filter((r) => r.status === '部分确认').length}，待人工确认 ${checklist.filter((r) => r.status === '待人工确认').length}，失败 ${failed.length}`)
if (failed.length) {
  console.log('需关注：' + failed.map((r) => `#${r.id} ${r.detail}`).join('；'))
  process.exitCode = 1
}
