import type { DeviceInfo, QualityProfile } from '@orange-desk/shared'
import { base64ToBytes, bytesToBase64 } from '@orange-desk/shared'
import { WebController, type RemoteFsState } from './controller'
import { loadConfig, saveConfig, type WebConfig } from './config'
import type { FileSendProgress } from './file-sender'
import type { FileReceiveProgress } from './file-receiver'
import { getTrusted, removeTrusted } from './trust-store'
import {
  isTap,
  keyEventOf,
  mouseButtonOf,
  pointerPosition,
  type TapState,
} from './input'

// ---------- DOM ----------

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id)
  if (!element) throw new Error(`缺少页面元素 #${id}`)
  return element as T
}

const signalingBadge = byId<HTMLSpanElement>('signalingBadge')
const settingsBox = byId<HTMLDetailsElement>('settingsBox')
const serverUrlInput = byId<HTMLInputElement>('serverUrl')
const tokenInput = byId<HTMLInputElement>('tokenInput')
const groupInput = byId<HTMLInputElement>('groupInput')
const nameInput = byId<HTMLInputElement>('nameInput')
const saveSettingsButton = byId<HTMLButtonElement>('saveSettings')
const deviceListCard = byId<HTMLElement>('deviceList')
const deviceEmpty = byId<HTMLElement>('deviceEmpty')
const deviceItems = byId<HTMLElement>('deviceItems')
const pairingCard = byId<HTMLElement>('pairing')
const pairingTarget = byId<HTMLElement>('pairingTarget')
const pairingTrusted = byId<HTMLElement>('pairingTrusted')
const pairingForm = byId<HTMLElement>('pairingForm')
const trustedConnect = byId<HTMLButtonElement>('trustedConnect')
const trustedOther = byId<HTMLButtonElement>('trustedOther')
const trustedForget = byId<HTMLButtonElement>('trustedForget')
const pairingCodeRow = byId<HTMLElement>('pairingCodeRow')
const unattendedRow = byId<HTMLElement>('unattendedRow')
const unattendedSecret = byId<HTMLInputElement>('unattendedSecret')
const pairingCodeInput = byId<HTMLInputElement>('pairingCode')
const pairingConfirm = byId<HTMLButtonElement>('pairingConfirm')
const pairingCancel = byId<HTMLButtonElement>('pairingCancel')
const sessionView = byId<HTMLElement>('sessionView')
const stage = byId<HTMLElement>('stage')
const remoteVideo = byId<HTMLVideoElement>('remoteVideo')
const relayFrameImage = byId<HTMLImageElement>('relayFrame')
const sessionHost = byId<HTMLElement>('sessionHost')
const sessionMode = byId<HTMLSpanElement>('sessionMode')
const securityCode = byId<HTMLElement>('securityCode')
const sasButton = byId<HTMLButtonElement>('sasButton')
const chatButton = byId<HTMLButtonElement>('chatButton')
const chatPanel = byId<HTMLElement>('chatPanel')
const chatList = byId<HTMLElement>('chatList')
const chatInput = byId<HTMLInputElement>('chatInput')
const chatSendButton = byId<HTMLButtonElement>('chatSend')
const disconnectButton = byId<HTMLButtonElement>('disconnectButton')
const toast = byId<HTMLElement>('toast')
const qualitySelect = byId<HTMLSelectElement>('qualitySelect')
const soundButton = byId<HTMLButtonElement>('soundButton')
const displayButton = byId<HTMLButtonElement>('displayButton')
const sendFileButton = byId<HTMLButtonElement>('sendFileButton')
const fileInput = byId<HTMLInputElement>('fileInput')
const remoteFsButton = byId<HTMLButtonElement>('remoteFsButton')
const remoteFsPanel = byId<HTMLElement>('remoteFsPanel')
const remoteFsPathLabel = byId<HTMLElement>('remoteFsPath')
const remoteFsHint = byId<HTMLElement>('remoteFsHint')
const remoteFsNotice = byId<HTMLElement>('remoteFsNotice')
const remoteFsItems = byId<HTMLElement>('remoteFsItems')
const fsUploadButton = byId<HTMLButtonElement>('fsUploadButton')
const fsUploadFolderButton = byId<HTMLButtonElement>('fsUploadFolderButton')
const fsUpButton = byId<HTMLButtonElement>('fsUpButton')
const fsRefreshButton = byId<HTMLButtonElement>('fsRefreshButton')
const fsFileInput = byId<HTMLInputElement>('fsFileInput')
const powerButton = byId<HTMLButtonElement>('powerButton')
const powerPanel = byId<HTMLElement>('powerPanel')
const powerLockButton = byId<HTMLButtonElement>('powerLockButton')
const powerShutdownButton = byId<HTMLButtonElement>('powerShutdownButton')
const powerRestartButton = byId<HTMLButtonElement>('powerRestartButton')
const clipboardButton = byId<HTMLButtonElement>('clipboardButton')
const clipboardPanel = byId<HTMLElement>('clipboardPanel')
const clipboardReceived = byId<HTMLElement>('clipboardReceived')
const clipboardImagePreview = byId<HTMLImageElement>('clipboardImagePreview')
const clipboardInput = byId<HTMLInputElement>('clipboardInput')
const clipboardSend = byId<HTMLButtonElement>('clipboardSend')
const clipboardRead = byId<HTMLButtonElement>('clipboardRead')
const displayPanel = byId<HTMLElement>('displayPanel')
const displayItems = byId<HTMLElement>('displayItems')
const filePanel = byId<HTMLElement>('filePanel')
const fileItems = byId<HTMLElement>('fileItems')

// ---------- 状态 ----------

/** URL 参数覆盖（?server=&token=&group=&name=）：便于扫码/链接直达，不落盘。 */
function applyQueryOverrides(base: WebConfig): WebConfig {
  const params = new URLSearchParams(window.location.search)
  const server = params.get('server')
  const token = params.get('token')
  const group = params.get('group')
  const name = params.get('name')
  return {
    ...base,
    ...(server && /^wss?:\/\/\S+$/i.test(server) ? { serverUrl: server } : {}),
    ...(token !== null ? { token } : {}),
    ...(group !== null ? { groupId: group } : {}),
    ...(name && name.trim() ? { deviceName: name.trim() } : {}),
  }
}

// 首次打开生成的身份（deviceId/名称/地址）必须立即落盘，否则每次刷新都会变成
// 新设备：设备列表不断产生幽灵条目，「已记住」的信任设备也永远匹配不上
// （2026-12-12 验收实测：同一标签页刷新两次 deviceId 完全不同）。
// URL 参数覆盖（扫码直达）按设计不落盘，因此只持久化基础配置。
const persistedConfig = loadConfig()
saveConfig(persistedConfig)
let config: WebConfig = applyQueryOverrides(persistedConfig)
let devices: DeviceInfo[] = []
let pairingHost: DeviceInfo | null = null
let toastTimer: number | null = null
let chatMessages: Array<{ text: string; at: number; mine: boolean }> = []
let fileTransfers: Array<FileReceiveProgress | FileSendProgress> = []
/** 远程文件面板状态（由 controller 的 onRemoteFs 事件驱动）。 */
let remoteFsState: RemoteFsState = {
  path: '',
  entries: [],
  loading: false,
  truncated: false,
  error: '',
  notice: '',
}

const controller = new WebController(config, {
  onSignalingStatus(status) {
    const map: Record<string, [string, string]> = {
      connected: ['已连接', 'ok'],
      connecting: ['连接中', 'warn'],
      disconnected: ['未连接', 'err'],
    }
    const [text, tone] = map[status] ?? ['未连接', 'err']
    signalingBadge.textContent = text
    signalingBadge.className = `badge ${tone}`
  },
  onDevices(list) {
    devices = list
    renderDevices()
  },
  onState(state, message) {
    if (message) showToast(message)
    renderViews(state)
  },
  onPeerState() {
    // 对端连接状态变化只影响徽标文案，由 onState/onMode 统一刷新。
  },
  onMode(mode) {
    renderMode()
  },
  onRemoteStream(stream) {
    remoteVideo.srcObject = stream
    if (stream) void remoteVideo.play().catch(() => undefined)
  },
  onRelayFrame(frame) {
    if (!frame) {
      relayFrameImage.removeAttribute('src')
      return
    }
    relayFrameImage.src = `data:image/jpeg;base64,${frame.data}`
  },
  onSecurityCode(code) {
    securityCode.textContent = code ? `安全码 ${code} · 已加密` : ''
  },
  onChat(text, at) {
    chatMessages.push({ text, at, mine: false })
    renderChat()
  },
  onTrustGranted(hostId, hostName) {
    showToast(`已记住「${hostName}」，下次可免凭据直接连接`)
    if (pairingHost?.id === hostId) renderPairingModes(pairingHost)
  },
  onReconnecting(active) {
    if (active) showToast('连接中断，正在自动重连…')
  },
  onDisplayList(sources) {
    renderDisplays(sources)
  },
  onFileProgress(item) {
    const index = fileTransfers.findIndex((entry) => entry.id === item.id)
    if (index >= 0) fileTransfers[index] = item
    else fileTransfers.push(item)
    renderFiles()
    if (item.status === 'failed') {
      const verb = 'sentChunks' in item ? '发送' : '接收'
      showToast(`${verb}「${item.name}」失败：${item.error ?? '未知错误'}`)
    }
  },
  onClipboard(payload) {
    // 被控端剪贴板推送：展示文本与图片预览，尽力写入浏览器剪贴板；
    // 浏览器拒绝时保留页内预览，用户可长按文字、右键图片复制/保存。
    const parts: string[] = []
    if (payload.text) parts.push(`来自被控端：${payload.text.slice(0, 300)}`)
    if (payload.html && payload.html !== payload.text) parts.push('另含富文本内容')
    clipboardReceived.textContent = parts.join('；')
    if (payload.image) {
      clipboardImagePreview.src = `data:image/png;base64,${payload.image}`
      clipboardImagePreview.style.display = 'block'
    } else {
      clipboardImagePreview.removeAttribute('src')
      clipboardImagePreview.style.display = 'none'
    }
    if (!payload.text && !payload.image) return
    void writeLocalClipboard(payload)
  },
  onRemoteFs(state) {
    remoteFsState = state
    renderRemoteFs()
  },
})

/** 剪贴板图片上限：与桌面端文件剪贴板一致（base64 后约 32MB），更大内容改走文件传输。 */
const CLIPBOARD_IMAGE_BASE64_LIMIT = 32 * 1024 * 1024

/** 尽力把收到的剪贴板内容写入浏览器剪贴板；失败时退回纯文本写入并提示手动复制。 */
async function writeLocalClipboard(payload: {
  text: string
  image?: string
  html?: string
}): Promise<void> {
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      throw new Error('unsupported')
    }
    const items: Record<string, Blob> = {}
    if (payload.text) items['text/plain'] = new Blob([payload.text], { type: 'text/plain' })
    if (payload.html) items['text/html'] = new Blob([payload.html], { type: 'text/html' })
    if (payload.image) {
      items['image/png'] = new Blob([base64ToBytes(payload.image)], { type: 'image/png' })
    }
    await navigator.clipboard.write([new ClipboardItem(items)])
  } catch {
    if (!payload.text) return
    if (!navigator.clipboard?.writeText) return
    navigator.clipboard
      .writeText(payload.text)
      .catch(() => {
        clipboardReceived.textContent +=
          '（自动写入本机剪贴板被浏览器拒绝，可长按文字或右键图片复制/保存）'
      })
  }
}

/**
 * 读取本机剪贴板的文本/富文本/图片：优先富 Clipboard API（一次性读取全部类型），
 * 不可用或未授权时退回纯文本读取。图片超过上限时抛出提示改走文件传输。
 */
async function readLocalClipboard(): Promise<{ text?: string; image?: string; html?: string } | null> {
  if (navigator.clipboard?.read) {
    let text = ''
    let html = ''
    let image = ''
    // 读取被拒绝（未授权/无焦点）时不降级：readText 同样会被拒绝，直接抛给调用方提示。
    const clipboardItems = await navigator.clipboard.read()
    for (const item of clipboardItems) {
      const types = item.types as readonly string[]
      if (!text && types.includes('text/plain')) {
        text = await (await item.getType('text/plain')).text()
      }
      if (!html && types.includes('text/html')) {
        html = await (await item.getType('text/html')).text()
      }
      if (!image && types.includes('image/png')) {
        const bytes = new Uint8Array(await (await item.getType('image/png')).arrayBuffer())
        image = bytesToBase64(bytes)
      }
    }
    if (image && image.length > CLIPBOARD_IMAGE_BASE64_LIMIT) {
      throw new Error('剪贴板图片超过 32MB，请改用「发送文件」传输')
    }
    // 与桌面端一致：富文本与纯文本相同时不重复携带
    if (html && html === text) html = ''
    if (!text && !html && !image) return null
    return {
      ...(text ? { text } : {}),
      ...(html ? { html } : {}),
      ...(image ? { image } : {}),
    }
  }
  const text = (await navigator.clipboard?.readText?.()) ?? ''
  return text ? { text } : null
}

// ---------- 渲染 ----------

function showToast(message: string): void {
  toast.textContent = message
  toast.style.display = 'block'
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toast.style.display = 'none'
  }, 4_000)
}

function renderDevices(): void {
  deviceItems.textContent = ''
  if (devices.length === 0) {
    deviceEmpty.style.display = 'block'
    deviceEmpty.textContent =
      controller.signaling.isConnected === false
        ? '尚未连接信令服务，请检查上方连接设置'
        : '当前设备组暂无在线设备'
    return
  }
  deviceEmpty.style.display = 'none'
  for (const device of devices) {
    const row = document.createElement('div')
    row.className = 'device'
    const info = document.createElement('div')
    const name = document.createElement('div')
    name.className = 'name'
    const dot = document.createElement('span')
    dot.className = device.status === 'online' ? 'dot' : 'dot offline'
    name.appendChild(dot)
    name.appendChild(document.createTextNode(device.name))
    const meta = document.createElement('div')
    meta.className = 'meta'
    const trustedMark = getTrusted(device.id) ? ' · 已记住' : ''
    meta.textContent = `${device.id} · ${device.platform}${trustedMark}`
    info.appendChild(name)
    info.appendChild(meta)
    const button = document.createElement('button')
    button.textContent = '连接'
    button.className = 'primary'
    button.disabled = device.status !== 'online'
    button.addEventListener('click', () => openPairing(device))
    row.appendChild(info)
    row.appendChild(button)
    deviceItems.appendChild(row)
  }
}

function renderViews(state: string): void {
  const inSession = state === 'connected' || state === 'connecting' || state === 'inviting'
  sessionView.style.display = inSession ? 'block' : 'none'
  deviceListCard.style.display = inSession ? 'none' : 'block'
  pairingCard.style.display = state === 'inviting' && pairingHost ? 'block' : 'none'
  if (!inSession) {
    pairingHost = null
    chatPanel.style.display = 'none'
    chatMessages = []
    renderChat()
    renderDevices()
    displayPanel.style.display = 'none'
    clipboardPanel.style.display = 'none'
    clipboardReceived.textContent = ''
    clipboardImagePreview.removeAttribute('src')
    clipboardImagePreview.style.display = 'none'
    remoteFsPanel.style.display = 'none'
    remoteFsState = { path: '', entries: [], loading: false, truncated: false, error: '', notice: '' }
    renderRemoteFs()
    powerPanel.style.display = 'none'
    fileTransfers = []
    renderFiles()
  }
  sessionHost.textContent = controller.currentHostName
  renderMode()
}

function renderMode(): void {
  const state = controller.currentState
  const mode = controller.currentMode
  if (state === 'inviting') {
    sessionMode.textContent = '等待对方确认'
    sessionMode.className = 'badge warn'
  } else if (state === 'connecting') {
    sessionMode.textContent = '建立直连中'
    sessionMode.className = 'badge warn'
  } else if (mode === 'p2p') {
    sessionMode.textContent = 'P2P 直连'
    sessionMode.className = 'badge ok'
  } else if (mode === 'relay') {
    sessionMode.textContent = '中继模式'
    sessionMode.className = 'badge warn'
  } else {
    sessionMode.textContent = '未连接'
    sessionMode.className = 'badge'
  }
  stage.classList.toggle('relay', mode === 'relay')
}

function renderDisplays(sources: Array<{ id: string; name: string; width: number; height: number }>): void {
  displayItems.textContent = ''
  if (sources.length === 0) {
    displayPanel.style.display = 'block'
    const empty = document.createElement('span')
    empty.className = 'hint'
    empty.style.marginTop = '0'
    empty.textContent = '被控端没有返回显示器列表'
    displayItems.appendChild(empty)
    return
  }
  for (const source of sources) {
    const button = document.createElement('button')
    button.textContent = `${source.name}（${source.width}×${source.height}）`
    button.addEventListener('click', () => {
      if (!controller.selectDisplay(source.id)) showToast('数据通道未就绪')
      else showToast(`已请求切换到「${source.name}」`)
      displayPanel.style.display = 'none'
    })
    displayItems.appendChild(button)
  }
  displayPanel.style.display = 'block'
}

function renderFiles(): void {
  fileItems.textContent = ''
  if (fileTransfers.length === 0) {
    filePanel.style.display = 'none'
    return
  }
  filePanel.style.display = 'block'
  for (const [index, item] of fileTransfers.entries()) {
    const row = document.createElement('div')
    row.className = 'file-item'
    const name = document.createElement('div')
    name.textContent = item.name
    row.appendChild(name)
    const sent = 'sentChunks' in item
    const transferred = sent ? item.sentBytes : item.receivedBytes
    const percent = item.size > 0 ? Math.round((transferred / item.size) * 100) : 0
    const status = document.createElement('div')
    if (item.status === 'completed') {
      status.className = 'status ok'
      status.textContent = sent
        ? '已发送 · 对端已确认落盘'
        : `已完成 · SHA-256 ${item.sha256?.slice(0, 16) ?? ''}…`
    } else if (item.status === 'failed') {
      status.className = 'status err'
      status.textContent = `失败：${item.error ?? '未知错误'}`
    } else if (sent) {
      status.textContent = `发送中 ${percent}%（${item.sentChunks}/${item.totalChunks} 片）`
    } else {
      status.textContent = `接收中 ${percent}%（${item.receivedChunks}/${item.totalChunks} 片）`
    }
    row.appendChild(status)
    // 发送器只跟踪最新一次发送，续传入口只挂在最后一条失败记录上。
    if (item.status === 'failed' && sent && index === fileTransfers.length - 1) {
      const resumeButton = document.createElement('button')
      resumeButton.textContent = '续传'
      resumeButton.addEventListener('click', () => {
        if (!controller.resumeFile()) showToast('当前没有可续传的文件')
      })
      row.appendChild(resumeButton)
    }
    if (item.status === 'receiving' || item.status === 'sending') {
      const bar = document.createElement('div')
      bar.className = 'progress'
      const fill = document.createElement('div')
      fill.style.width = `${percent}%`
      bar.appendChild(fill)
      row.appendChild(bar)
    }
    fileItems.appendChild(row)
  }
}

/** 远程文件管理的稳定错误代码 → 中文提示（与桌面端 i18n 文案一致）。 */
const FS_ERROR_TEXT: Record<string, string> = {
  'not-found': '文件或目录不存在',
  denied: '拒绝访问',
  'not-file': '不是文件',
  'not-dir': '不是目录',
  io: '读取失败',
  'invalid-args': '请求参数无效',
  timeout: '对端没有响应，可能版本过旧',
}

function formatFsSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function renderRemoteFs(): void {
  remoteFsPathLabel.textContent = remoteFsState.path || '此电脑'
  fsUpButton.style.display = remoteFsState.parent ? 'inline-block' : 'none'
  const canUpload = Boolean(remoteFsState.path)
  fsUploadButton.disabled = !canUpload
  fsUploadFolderButton.disabled = !canUpload
  remoteFsNotice.style.display = remoteFsState.notice ? 'block' : 'none'
  remoteFsNotice.textContent = remoteFsState.notice
  if (remoteFsState.loading) {
    remoteFsHint.style.display = 'block'
    remoteFsHint.textContent = '加载中…'
    remoteFsItems.textContent = ''
    return
  }
  if (remoteFsState.error) {
    remoteFsHint.style.display = 'block'
    remoteFsHint.textContent = FS_ERROR_TEXT[remoteFsState.error] ?? remoteFsState.error
    remoteFsItems.textContent = ''
    return
  }
  remoteFsHint.style.display = remoteFsState.truncated ? 'block' : 'none'
  remoteFsHint.textContent = remoteFsState.truncated ? '条目过多，仅显示部分' : ''
  remoteFsItems.textContent = ''
  if (remoteFsState.entries.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'hint'
    empty.style.margin = '0'
    empty.textContent = '（空目录）'
    remoteFsItems.appendChild(empty)
    return
  }
  for (const entry of remoteFsState.entries) {
    const row = document.createElement('div')
    row.className = 'file-item'
    const nameBox = document.createElement('div')
    nameBox.style.flex = '1'
    if (entry.isDir) {
      const dirButton = document.createElement('button')
      dirButton.textContent = `📁 ${entry.name}`
      dirButton.style.border = 'none'
      dirButton.style.background = 'none'
      dirButton.style.padding = '0'
      dirButton.style.textAlign = 'left'
      dirButton.style.cursor = 'pointer'
      dirButton.addEventListener('click', () => {
        if (!controller.browseRemoteFs(entry.path)) showToast('数据通道未就绪')
      })
      nameBox.appendChild(dirButton)
    } else {
      const nameLabel = document.createElement('div')
      nameLabel.textContent = entry.name
      const meta = document.createElement('div')
      meta.className = 'meta'
      meta.textContent = formatFsSize(entry.size)
      nameBox.appendChild(nameLabel)
      nameBox.appendChild(meta)
    }
    row.appendChild(nameBox)
    const action = document.createElement('button')
    action.textContent = entry.isDir ? '下载文件夹' : '下载'
    action.addEventListener('click', () => {
      const ok = entry.isDir
        ? controller.downloadRemoteFolder(entry.path)
        : controller.downloadRemoteFile(entry.path)
      if (!ok) showToast('数据通道未就绪')
    })
    row.appendChild(action)
    remoteFsItems.appendChild(row)
  }
}

function renderChat(): void {
  chatList.textContent = ''
  for (const message of chatMessages) {
    const row = document.createElement('div')
    row.className = 'msg'
    const who = document.createElement('span')
    who.className = 'who'
    who.textContent = message.mine ? '我' : controller.currentHostName || '对方'
    row.appendChild(who)
    row.appendChild(document.createTextNode(message.text))
    chatList.appendChild(row)
  }
  chatList.scrollTop = chatList.scrollHeight
}

// ---------- 配对 ----------

function openPairing(device: DeviceInfo): void {
  pairingHost = device
  pairingTarget.textContent = `连接「${device.name}」`
  pairingCodeInput.value = ''
  unattendedSecret.value = ''
  renderPairingModes(device)
  pairingCard.style.display = 'block'
}

/** 按是否已记住该设备展示「直接连接」或凭据表单。 */
function renderPairingModes(device: DeviceInfo): void {
  const trusted = getTrusted(device.id)
  pairingTrusted.style.display = trusted ? 'block' : 'none'
  pairingForm.style.display = trusted ? 'none' : 'block'
  if (trusted) trustedConnect.focus()
  else pairingCodeInput.focus()
}

trustedConnect.addEventListener('click', () => {
  if (!pairingHost) return
  void controller.connect(pairingHost, { mode: 'trusted' })
})

trustedOther.addEventListener('click', () => {
  if (!pairingHost) return
  pairingTrusted.style.display = 'none'
  pairingForm.style.display = 'block'
  pairingCodeInput.focus()
})

trustedForget.addEventListener('click', () => {
  if (!pairingHost) return
  removeTrusted(pairingHost.id)
  renderPairingModes(pairingHost)
  renderDevices()
})

for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="credMode"]')) {
  radio.addEventListener('change', () => {
    const unattended = radio.value === 'unattended' && radio.checked
    pairingCodeRow.style.display = unattended ? 'none' : 'block'
    unattendedRow.style.display = unattended ? 'block' : 'none'
  })
}

pairingCancel.addEventListener('click', () => {
  pairingHost = null
  pairingCard.style.display = 'none'
})

pairingConfirm.addEventListener('click', () => {
  if (!pairingHost) return
  const mode = document.querySelector<HTMLInputElement>('input[name="credMode"]:checked')?.value
  if (mode === 'unattended') {
    void controller.connect(pairingHost, { mode: 'unattended', secret: unattendedSecret.value })
    return
  }
  void controller.connect(pairingHost, { mode: 'pairing', pairingCode: pairingCodeInput.value.trim() })
})

pairingCodeInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') pairingConfirm.click()
})

// ---------- 设置 ----------

serverUrlInput.value = config.serverUrl
tokenInput.value = config.token
groupInput.value = config.groupId
nameInput.value = config.deviceName

saveSettingsButton.addEventListener('click', () => {
  const url = serverUrlInput.value.trim()
  if (!/^wss?:\/\/\S+$/i.test(url)) {
    showToast('信令服务地址需以 ws:// 或 wss:// 开头')
    return
  }
  config = {
    ...config,
    serverUrl: url,
    token: tokenInput.value.trim(),
    groupId: groupInput.value.trim(),
    deviceName: nameInput.value.trim() || config.deviceName,
  }
  saveConfig(config)
  settingsBox.open = false
  // 换地址需要重建控制器：断开旧连接后以新配置重启。
  controller.disconnect()
  window.location.reload()
})

// ---------- 会话操作 ----------

disconnectButton.addEventListener('click', () => controller.disconnect())

qualitySelect.addEventListener('change', () => {
  if (!controller.setQualityProfile(qualitySelect.value as QualityProfile)) {
    showToast('数据通道未就绪')
  }
})

// 声音开关：P2P 远端流自带音频轨，默认静音以满足浏览器自动播放策略；
// 中继模式只有 JPEG 帧没有音频，此开关仅影响 P2P 流。
soundButton.addEventListener('click', () => {
  const nextMuted = !remoteVideo.muted
  remoteVideo.muted = nextMuted
  soundButton.textContent = nextMuted ? '开启声音' : '静音'
  if (!nextMuted) void remoteVideo.play().catch(() => undefined)
  // 中继模式声音走 Web Audio 播放缓冲，与视频静音共用同一个开关。
  controller.setRelayAudioMuted(nextMuted)
})

clipboardButton.addEventListener('click', () => {
  clipboardPanel.style.display = clipboardPanel.style.display === 'block' ? 'none' : 'block'
})

clipboardSend.addEventListener('click', () => {
  const text = clipboardInput.value
  if (!text) return
  if (!controller.sendClipboard({ text })) {
    showToast('数据通道未就绪')
    return
  }
  clipboardInput.value = ''
  showToast('已发送到被控端剪贴板')
})

clipboardRead.addEventListener('click', () => {
  void readLocalClipboard()
    .then((snapshot) => {
      if (!snapshot) {
        showToast('本机剪贴板为空')
        return
      }
      if (!controller.sendClipboard(snapshot)) {
        showToast('数据通道未就绪')
        return
      }
      if (snapshot.text) clipboardInput.value = snapshot.text
      const kinds = [
        snapshot.text ? '文本' : '',
        snapshot.html ? '富文本' : '',
        snapshot.image ? '图片' : '',
      ].filter(Boolean)
      showToast(`已读取本机剪贴板（${kinds.join('、')}）并发送`)
    })
    .catch((error: unknown) => {
      showToast(
        error instanceof Error && error.message
          ? error.message
          : '浏览器未授权读取剪贴板，可粘贴到输入框后发送',
      )
    })
})

displayButton.addEventListener('click', () => {
  if (!controller.requestDisplays()) showToast('数据通道未就绪')
})

sendFileButton.addEventListener('click', () => fileInput.click())
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0]
  fileInput.value = ''
  if (!file) return
  if (!controller.sendFile(file)) showToast('数据通道未就绪')
})

// ---------- 远程文件管理 ----------

remoteFsButton.addEventListener('click', () => {
  const visible = remoteFsPanel.style.display === 'block'
  remoteFsPanel.style.display = visible ? 'none' : 'block'
  // 打开时若尚未加载则列出驱动器/根目录（与桌面端一致）。
  if (!visible && !remoteFsState.loading && remoteFsState.entries.length === 0) {
    if (!controller.browseRemoteFs(remoteFsState.path)) showToast('数据通道未就绪')
  }
})

fsRefreshButton.addEventListener('click', () => {
  if (!controller.browseRemoteFs(remoteFsState.path)) showToast('数据通道未就绪')
})

fsUpButton.addEventListener('click', () => {
  if (!remoteFsState.parent) return
  if (!controller.browseRemoteFs(remoteFsState.parent)) showToast('数据通道未就绪')
})

fsUploadButton.addEventListener('click', () => fsFileInput.click())
fsFileInput.addEventListener('change', () => {
  // FileList 是活动对象，先转成数组再清空输入框，否则清空后长度归零。
  const files = Array.from(fsFileInput.files ?? [])
  fsFileInput.value = ''
  if (!files.length) return
  const targetDir = remoteFsState.path || undefined
  let queued = 0
  for (const file of files.slice(0, 8)) {
    if (controller.sendFile(file, targetDir)) queued += 1
  }
  if (queued === 0) showToast('数据通道未就绪')
  if (files.length > 8) showToast(`单次最多上传 8 个文件，已忽略其余 ${files.length - 8} 个`)
})

/** 文件夹上传上限：与桌面端一致，防止误选整盘。 */
const FS_FOLDER_MAX_FILES = 200

fsUploadFolderButton.addEventListener('click', () => {
  if (!remoteFsState.path) return
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.setAttribute('webkitdirectory', '')
  input.style.display = 'none'
  input.addEventListener('change', () => {
    void onFsFolderPicked(input)
    input.remove()
  })
  document.body.appendChild(input)
  input.click()
})

/**
 * 文件夹上传（对标 UU 文件管理）：按 webkitRelativePath 在被控端当前浏览目录下
 * 还原子目录结构，逐文件走既有传输通道；超过上限的文件忽略并提示。
 */
async function onFsFolderPicked(input: HTMLInputElement): Promise<void> {
  const all = Array.from(input.files ?? [])
  if (!all.length) return
  const base = remoteFsState.path
  if (!base) return
  const separator = base.includes('\\') ? '\\' : '/'
  const files = all.slice(0, FS_FOLDER_MAX_FILES)
  let queued = 0
  for (const file of files) {
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? ''
    const parentDir = relativePath.includes('/')
      ? relativePath.slice(0, relativePath.lastIndexOf('/'))
      : ''
    const targetDir = parentDir ? `${base}${separator}${parentDir.split('/').join(separator)}` : base
    if (controller.sendFile(file, targetDir)) queued += 1
  }
  if (queued === 0) showToast('数据通道未就绪')
  if (all.length > FS_FOLDER_MAX_FILES) {
    showToast(`文件夹内文件过多，仅上传前 ${FS_FOLDER_MAX_FILES} 个`)
  }
}

// ---------- 远程电源（对标 UU 关机/重启/锁定） ----------

powerButton.addEventListener('click', () => {
  powerPanel.style.display = powerPanel.style.display === 'block' ? 'none' : 'block'
})

/** 发送电源指令；关机/重启属破坏性操作，先经浏览器确认框二次确认。 */
function sendPowerAction(action: 'lock' | 'shutdown' | 'restart'): void {
  if (action !== 'lock' && !window.confirm(action === 'shutdown' ? '确定要远程关机吗？' : '确定要远程重启吗？')) {
    return
  }
  if (controller.sendRemotePower(action)) {
    showToast(action === 'lock' ? '锁定指令已发出' : action === 'shutdown' ? '关机指令已发出' : '重启指令已发出')
    powerPanel.style.display = 'none'
  } else {
    showToast('数据通道未就绪')
  }
}

powerLockButton.addEventListener('click', () => sendPowerAction('lock'))
powerShutdownButton.addEventListener('click', () => sendPowerAction('shutdown'))
powerRestartButton.addEventListener('click', () => sendPowerAction('restart'))

sasButton.addEventListener('click', () => {
  if (!controller.sendSas()) showToast('数据通道未就绪')
})

chatButton.addEventListener('click', () => {
  const visible = chatPanel.style.display === 'block'
  chatPanel.style.display = visible ? 'none' : 'block'
})

function sendChat(): void {
  const text = chatInput.value.trim()
  if (!text) return
  if (!controller.sendChat(text)) {
    showToast('数据通道未就绪')
    return
  }
  chatMessages.push({ text, at: Date.now(), mine: true })
  chatInput.value = ''
  renderChat()
}

chatSendButton.addEventListener('click', sendChat)
chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') sendChat()
})

// ---------- 画面输入 ----------

function screenElement(): HTMLVideoElement | HTMLImageElement {
  return controller.currentMode === 'relay' ? relayFrameImage : remoteVideo
}

function canControl(): boolean {
  return controller.currentState === 'connected'
}

stage.addEventListener('contextmenu', (event) => event.preventDefault())

// ---------- 拖拽即传（对标桌面端：文件拖到远端画面上松手即发送） ----------

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

stage.addEventListener('dragover', (event) => {
  if (!canControl() || !hasDraggedFiles(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  stage.classList.add('drag-active')
})

stage.addEventListener('dragleave', (event) => {
  // 子元素间的 dragleave 会误报：relatedTarget 仍在舞台内时保持高亮。
  const related = event.relatedTarget
  if (related instanceof Node && stage.contains(related)) return
  stage.classList.remove('drag-active')
})

stage.addEventListener('drop', (event) => {
  stage.classList.remove('drag-active')
  if (!canControl()) return
  event.preventDefault()
  const files = event.dataTransfer?.files
  if (!files?.length) return
  // 上限与文件面板一致：单次最多 8 个，其余忽略并提示。
  let queued = 0
  for (const file of Array.from(files).slice(0, 8)) {
    if (controller.sendFile(file)) queued += 1
  }
  if (queued === 0) showToast('数据通道未就绪')
  if (files.length > 8) showToast(`单次最多发送 8 个文件，已忽略其余 ${files.length - 8} 个`)
})

let tapStart: TapState | null = null

stage.addEventListener('pointerdown', (event) => {
  if (!canControl()) return
  event.preventDefault()
  stage.setPointerCapture(event.pointerId)
  const element = screenElement()
  const position = pointerPosition(event, element)
  if (event.pointerType === 'touch') {
    // 触屏：先送一次移动让远端光标到位，抬起时按轻点判定补点击。
    tapStart = { x: event.clientX, y: event.clientY, at: Date.now() }
    controller.sendInput({ type: 'mouse-move', ...position })
    return
  }
  controller.sendInput({
    type: 'mouse-down',
    button: mouseButtonOf(event.button),
    ...position,
  })
})

stage.addEventListener('pointermove', (event) => {
  if (!canControl()) return
  const element = screenElement()
  controller.sendInput({ type: 'mouse-move', ...pointerPosition(event, element) })
})

stage.addEventListener('pointerup', (event) => {
  if (!canControl()) return
  event.preventDefault()
  const element = screenElement()
  const position = pointerPosition(event, element)
  if (event.pointerType === 'touch') {
    const end = { x: event.clientX, y: event.clientY, at: Date.now() }
    if (tapStart && isTap(tapStart, end)) {
      controller.sendInput({ type: 'mouse-down', button: 'left', ...position })
      controller.sendInput({ type: 'mouse-up', button: 'left', ...position })
    }
    tapStart = null
    return
  }
  controller.sendInput({
    type: 'mouse-up',
    button: mouseButtonOf(event.button),
    ...position,
  })
})

stage.addEventListener('pointercancel', () => {
  tapStart = null
})

stage.addEventListener(
  'wheel',
  (event) => {
    if (!canControl()) return
    event.preventDefault()
    const element = screenElement()
    const position = pointerPosition(event, element)
    controller.sendInput({
      type: 'mouse-wheel',
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      x: position.x,
      y: position.y,
    })
  },
  { passive: false },
)

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
}

window.addEventListener('keydown', (event) => {
  if (!canControl() || isTypingTarget(event.target)) return
  // 点过工具栏按钮后焦点停在按钮上：先失焦再转发，否则 Ctrl+Alt+Del
  // 等组合键在按钮聚焦时会被浏览器吞掉，表现为「快捷键没反应」。
  if (event.target instanceof HTMLButtonElement) event.target.blur()
  event.preventDefault()
  controller.sendInput(keyEventOf(event, 'key-down'))
})

window.addEventListener('keyup', (event) => {
  if (!canControl() || isTypingTarget(event.target)) return
  if (event.target instanceof HTMLButtonElement) event.target.blur()
  event.preventDefault()
  controller.sendInput(keyEventOf(event, 'key-up'))
})

// 页面关闭/切后台时礼貌结束会话，避免被控端停在会议中。
window.addEventListener('pagehide', () => controller.disconnect())

// ---------- 启动 ----------

controller.start()
renderViews('idle')
