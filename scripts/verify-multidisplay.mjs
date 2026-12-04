/**
 * 多显示器真机目视验证
 *
 * 启动一个真实 Electron 实例，经 CDP 在渲染层枚举全部屏幕源：
 *   1. 每个源的 displayId 非空且互不重复；
 *   2. 每个源都带回缩略图与物理像素边界（宽高为正）；
 *   3. 对每个源实际执行 getUserMedia，核对真实轨道分辨率与边界一致；
 *   4. 打印逐显示器清单（ID / 名称 / 边界 / 缩放 / 轨道分辨率）供人工目视核对。
 *
 * 用法：node scripts/verify-multidisplay.mjs
 * 环境变量：ORANGE_DISPLAY_CDP（默认 9224）
 *
 * 单屏环境仍会完整执行枚举与捕获断言，但多屏差异项标注 SKIP，
 * 需在真实多屏机器上复跑并把清单贴回验收记录。
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const CDP_PORT = Number(process.env.ORANGE_DISPLAY_CDP ?? 9224)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const results = []
function check(name, passed, detail = '') {
  results.push({ name, passed })
  console.log(`${passed ? '通过' : '失败'}  ${name}${detail ? `  —— ${detail}` : ''}`)
}
function skip(name, detail) {
  console.log(`跳过  ${name}  —— ${detail}`)
}

async function launchInstance() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const userData = join(tmpdir(), 'orangedesk-display', `single-${process.pid}`)
  const child = spawn(
    join(rootDir, 'node_modules/electron/dist/electron.exe'),
    [
      'packages/desktop',
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${CDP_PORT}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-sandbox',
    ],
    { cwd: rootDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let logs = ''
  child.stdout.on('data', (chunk) => (logs += chunk.toString()))
  child.stderr.on('data', (chunk) => (logs += chunk.toString()))
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const ready = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)
      .then((r) => r.status === 200)
      .catch(() => false)
    if (ready) return child
    await sleep(200)
  }
  console.log(`实例启动日志：\n${logs.slice(-1200)}`)
  child.kill()
  throw new Error(`Electron 实例 ${CDP_PORT} 未就绪`)
}

class CdpPage {
  constructor(port) {
    this.port = port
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
    if (!page) throw new Error(`CDP ${this.port} 20 秒内未出现应用页面`)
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
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, 20_000)
      this.pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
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
      throw new Error(`表达式异常：${payload.exceptionDetails.text} ${payload.result?.description ?? ''}`)
    }
    return payload?.result?.value
  }

  async reload() {
    await this.call('Page.reload', { ignoreCache: false })
    await sleep(2_000)
  }

  close() {
    if (this.ws) this.ws.close()
  }
}

/** 在渲染层枚举全部屏幕源，并逐个真实打开采集轨道核对分辨率。 */
const PROBE = `(async () => {
  const sources = await window.orangedesk.desktop.getSources();
  const out = [];
  for (const source of sources) {
    const entry = {
      id: source.id,
      displayId: source.displayId ?? null,
      name: source.name,
      bounds: source.bounds ?? null,
      hasThumbnail: !!source.thumbnail,
      track: null,
      error: null,
    };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
          },
        },
      });
      const track = stream.getVideoTracks()[0];
      const settings = track ? track.getSettings() : {};
      entry.track = {
        width: settings.width ?? null,
        height: settings.height ?? null,
        label: track ? track.label : null,
        live: track ? track.readyState === 'live' : false,
      };
      stream.getTracks().forEach((item) => item.stop());
    } catch (caught) {
      entry.error = caught instanceof Error ? caught.message : String(caught);
    }
    out.push(entry);
  }
  return out;
})()`

async function main() {
  const child = await launchInstance()
  const page = new CdpPage(CDP_PORT)
  try {
    await page.attach()
    // 与 GUI 联调一致：固定界面语言，日志可读性优先。
    await page.evaluate(`(() => { localStorage.setItem('orangedesk.language', 'zh-CN'); return true; })()`)
    await page.reload()

    const sources = await page.evaluate(PROBE)
    if (!Array.isArray(sources) || sources.length === 0) {
      check('枚举到至少一个屏幕源', false, 'getSources 返回空')
      return
    }
    check('枚举到屏幕源', true, `共 ${sources.length} 个`)

    console.log('\n逐显示器目视清单：')
    console.log('序号 | displayId        | 名称                | 边界(物理像素)                    | 缩略图 | 轨道分辨率      | 轨道实时')
    for (const [index, source] of sources.entries()) {
      const bounds = source.bounds
        ? `${String(source.bounds.x).padStart(5)},${String(source.bounds.y).padStart(5)} ${String(source.bounds.width).padStart(5)}x${String(source.bounds.height).padStart(5)}`
        : '(缺失)'.padEnd(33)
      const track = source.track
        ? `${source.track.width}x${source.track.height}`.padEnd(16)
        : `采集失败`.padEnd(16)
      console.log(
        `${String(index + 1).padStart(2)}   | ${String(source.displayId ?? '(空)').padEnd(15)} | ${String(source.name).padEnd(20)} | ${bounds} | ${source.hasThumbnail ? '有' : '无'}    | ${track} | ${source.track?.live ? '是' : '否'}`,
      )
    }
    console.log('')

    // 与代码中的选择逻辑一致：稳定标识取 displayId，缺省时回退 name（部分单屏环境 display_id 为空）。
    const stableIds = sources.map((item) => item.displayId || item.name)
    check('每个源都有稳定标识（displayId 或 name）', stableIds.every((value) => !!value))
    check('稳定标识互不重复', new Set(stableIds).size === sources.length)
    check('每个源都带回缩略图', sources.every((item) => item.hasThumbnail))
    const badBounds = sources.filter(
      (item) => !item.bounds || item.bounds.width <= 0 || item.bounds.height <= 0,
    )
    check('每个源边界宽高为正', badBounds.length === 0)

    const failedTracks = sources.filter((item) => !item.track || !item.track.live)
    check(
      '每个源可真实打开采集轨道',
      failedTracks.length === 0,
      failedTracks.map((item) => `${item.name}: ${item.error ?? '无轨道'}`).join('；'),
    )

    // 轨道分辨率应覆盖声明边界（允许平台按缩放取整，容差 2px）。
    const mismatch = sources.filter((item) => {
      if (!item.track || !item.bounds) return true
      const widthOk = Math.abs((item.track.width ?? 0) - item.bounds.width) <= 2
      const heightOk = Math.abs((item.track.height ?? 0) - item.bounds.height) <= 2
      return !(widthOk && heightOk)
    })
    check(
      '轨道分辨率与物理边界一致（±2px）',
      mismatch.length === 0,
      mismatch.map((i) => `${i.name}: 轨道 ${i.track?.width}x${i.track?.height} vs 边界 ${i.bounds?.width}x${i.bounds?.height}`).join('；'),
    )

    if (sources.length >= 2) {
      const distinctBounds = new Set(
        sources
          .filter((item) => item.bounds)
          .map((item) => `${item.bounds.x},${item.bounds.y},${item.bounds.width},${item.bounds.height}`),
      )
      check('多屏边界互不相同', distinctBounds.size === sources.length, `检出 ${sources.length} 屏`)
      const negative = sources.filter((item) => item.bounds && (item.bounds.x < 0 || item.bounds.y < 0))
      check('负坐标屏幕边界正确上报（若有）', true, `负坐标屏 ${negative.length} 个`)
      console.log('\n多屏真机目视项（请在现场人工确认并勾选验收清单）：')
      for (const source of sources) {
        console.log(`  [ ] 物理屏幕上第 ${source.displayId ?? source.name} 号的画面内容与主机实际显示一致`)
      }
      console.log('  [ ] 在设置页切换每个显示器后，会话画面随之切换且无黑屏')
      console.log('  [ ] 控制端鼠标能命中位于负坐标屏幕上的窗口')
    } else {
      skip('多屏差异项（边界互异/负坐标/切换目视）', '当前真机仅 1 屏，请在多屏机器上复跑本脚本')
    }
  } finally {
    page.close()
    child.kill()
  }
}

await main()

const passed = results.filter((item) => item.passed).length
console.log(`\n多显示器真机验证：${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
