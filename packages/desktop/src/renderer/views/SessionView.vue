<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { MouseButton, QualityProfile, TransferRecord } from '@orange-desk/shared'
import { isPreloginDevice } from '@orange-desk/shared'
import type { InputDriverInfo } from '../../preload/index'
import StatusBadge from '@/components/StatusBadge.vue'
import { useSessionStore } from '@/stores/session'
import { useSettingsStore } from '@/stores/settings'
import { GamepadBridge } from '@/services/gamepad-bridge'
import { t, type MessageKey } from '@/i18n'

const router = useRouter()
const sessionStore = useSessionStore()
const settingsStore = useSettingsStore()
const gamepadBridge = new GamepadBridge({
  mapping: settingsStore.gamepad,
  emit: (event) => sessionStore.sendInput(event),
  getScreenSize: () => ({
    width: videoRef.value?.videoWidth || videoRef.value?.clientWidth || 1920,
    height: videoRef.value?.videoHeight || videoRef.value?.clientHeight || 1080,
  }),
})

const videoRef = ref<HTMLVideoElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
/** 远程文件面板「上传到此处」的多选输入。 */
const fsUploadInput = ref<HTMLInputElement | null>(null)
async function onFsUploadPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null
  const files = input?.files
  if (!files?.length) return
  const targetDir = sessionStore.remoteFsPath || undefined
  for (const file of Array.from(files).slice(0, 8)) {
    await sessionStore.sendFile(file, targetDir ? { targetDir } : undefined)
  }
  if (input) input.value = ''
}

/**
 * 文件夹上传（对标 UU 文件管理）：用 webkitdirectory 选择本地文件夹，
 * 按 webkitRelativePath 在被控端当前浏览目录下还原子目录结构，逐文件走既有传输。
 */
const FS_FOLDER_MAX_FILES = 200
const fsFolderNotice = ref('')
let fsFolderNoticeTimer: number | null = null
function showFsFolderNotice(text: string): void {
  fsFolderNotice.value = text
  if (fsFolderNoticeTimer !== null) window.clearTimeout(fsFolderNoticeTimer)
  fsFolderNoticeTimer = window.setTimeout(() => {
    fsFolderNotice.value = ''
    fsFolderNoticeTimer = null
  }, 6_000)
}
function pickFsFolder(): void {
  if (!sessionStore.remoteFsPath) return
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
}
async function onFsFolderPicked(input: HTMLInputElement): Promise<void> {
  const all = Array.from(input.files ?? [])
  if (!all.length) return
  const base = sessionStore.remoteFsPath
  if (!base) return
  const separator = base.includes('\\') ? '\\' : '/'
  const files = all.slice(0, FS_FOLDER_MAX_FILES)
  for (const file of files) {
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? ''
    const parentDir = relativePath.includes('/') ? relativePath.slice(0, relativePath.lastIndexOf('/')) : ''
    const targetDir = parentDir
      ? `${base}${separator}${parentDir.split('/').join(separator)}`
      : base
    await sessionStore.sendFile(file, { targetDir })
  }
  if (all.length > FS_FOLDER_MAX_FILES) {
    showFsFolderNotice(t('session.fsFolderTruncated', { count: FS_FOLDER_MAX_FILES }))
  }
}
const driver = ref<InputDriverInfo | null>(null)
const api = window.orangedesk
/** 发送 SAS 后的短暂提示（已发出/失败），4 秒自动消失。 */
const sasNotice = ref('')
let sasNoticeTimer: number | null = null

function onSendSas(): void {
  const sent = sessionStore.sendSas()
  sasNotice.value = sent ? t('session.sasSent') : t('session.sasFailed')
  if (sasNoticeTimer !== null) window.clearTimeout(sasNoticeTimer)
  sasNoticeTimer = window.setTimeout(() => {
    sasNotice.value = ''
    sasNoticeTimer = null
  }, 4_000)
}

/** 远程电源面板（对标 UU 关机/重启/锁定）：关机与重启需再次点击确认。 */
const powerPanelOpen = ref(false)
const powerPending = ref<'shutdown' | 'restart' | null>(null)
let powerPendingTimer: number | null = null
const powerNotice = ref('')
let powerNoticeTimer: number | null = null

function onTogglePowerPanel(): void {
  powerPanelOpen.value = !powerPanelOpen.value
  if (!powerPanelOpen.value) powerPending.value = null
}

function onPowerAction(action: 'lock' | 'shutdown' | 'restart'): void {
  // 关机/重启是破坏性操作：第一次点击只进入待确认态，4 秒内再点才真正发出。
  if (action !== 'lock' && powerPending.value !== action) {
    powerPending.value = action
    if (powerPendingTimer !== null) window.clearTimeout(powerPendingTimer)
    powerPendingTimer = window.setTimeout(() => {
      powerPending.value = null
      powerPendingTimer = null
    }, 4_000)
    return
  }
  powerPending.value = null
  if (powerPendingTimer !== null) {
    window.clearTimeout(powerPendingTimer)
    powerPendingTimer = null
  }
  const sent = sessionStore.sendRemotePower(action)
  powerNotice.value = sent ? t('session.powerSent') : t('session.powerFailed')
  if (powerNoticeTimer !== null) window.clearTimeout(powerNoticeTimer)
  powerNoticeTimer = window.setTimeout(() => {
    powerNotice.value = ''
    powerNoticeTimer = null
  }, 4_000)
  powerPanelOpen.value = false
}

/** 远程文件管理面板（控制端）：打开时若尚未加载则列出驱动器/根目录。 */
const remoteFsOpen = ref(false)

/** 会话聊天面板：消息只存在 store 内存里，本端视角用 myChatSide 区分。 */
const chatOpen = ref(false)
const chatDraft = ref('')
const myChatSide = computed<'controller' | 'host'>(() => (isController.value ? 'controller' : 'host'))
function onSendChat(): void {
  const text = chatDraft.value.trim()
  if (!text) return
  if (sessionStore.sendChat(text)) chatDraft.value = ''
}
function formatChatTime(at: number): string {
  return new Date(at).toLocaleTimeString()
}

/** 远程截图：把当前远端画面帧画进画布，经主进程存成 PNG（默认下载目录）。 */
const screenshotNotice = ref('')
let screenshotNoticeTimer: number | null = null
const relayImgRef = ref<HTMLImageElement | null>(null)
async function onScreenshot(): Promise<void> {
  const element = videoRef.value ?? relayImgRef.value
  const width = element instanceof HTMLVideoElement ? element.videoWidth : (element?.naturalWidth ?? 0)
  const height = element instanceof HTMLVideoElement ? element.videoHeight : (element?.naturalHeight ?? 0)
  if (!element || !width || !height) {
    screenshotNotice.value = t('session.screenshotNotReady')
  } else {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d')?.drawImage(element, 0, 0)
      const base64 = canvas.toDataURL('image/png').split(',', 2)[1] ?? ''
      const now = new Date()
      const pad = (value: number): string => String(value).padStart(2, '0')
      const filename = `OrangeDesk_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`
      const result = await window.orangedesk.file.save(filename, base64)
      screenshotNotice.value = t('session.screenshotSaved', { path: result.path })
    } catch {
      screenshotNotice.value = t('session.screenshotFailed')
    }
  }
  if (screenshotNoticeTimer !== null) window.clearTimeout(screenshotNoticeTimer)
  screenshotNoticeTimer = window.setTimeout(() => {
    screenshotNotice.value = ''
    screenshotNoticeTimer = null
  }, 5000)
}

/** 切换屏幕面板（对标 UU 会话中切屏）：打开时向被控端请求显示器列表。 */
const displayPanelOpen = ref(false)
function onToggleDisplayPanel(): void {
  displayPanelOpen.value = !displayPanelOpen.value
  if (displayPanelOpen.value) sessionStore.requestHostDisplays()
}
function onSelectDisplay(sourceId: string): void {
  sessionStore.selectHostDisplay(sourceId)
  displayPanelOpen.value = false
}

/** 快捷按键面板（对标 UU 工具栏快捷发送）：把常用组合键按序发到被控端。 */
const shortcutsOpen = ref(false)
const qualityPanelOpen = ref(false)
const qualityProfileOptions = computed(() => [
  { label: t('session.profileSmooth'), value: 'smooth' },
  { label: t('session.profileBalanced'), value: 'balanced' },
  { label: t('session.profileSharp'), value: 'sharp' },
  { label: t('session.profileUltra'), value: 'ultra' },
])
const shortcutPresets = [
  {
    labelKey: 'session.shortcutWin' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'Meta', code: 'MetaLeft', modifiers: 0 },
      { type: 'key-up' as const, key: 'Meta', code: 'MetaLeft', modifiers: 0 },
    ],
  },
  {
    labelKey: 'session.shortcutAltTab' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'Alt', code: 'AltLeft', modifiers: 0 },
      { type: 'key-down' as const, key: 'Tab', code: 'Tab', modifiers: 4 },
      { type: 'key-up' as const, key: 'Tab', code: 'Tab', modifiers: 4 },
      { type: 'key-up' as const, key: 'Alt', code: 'AltLeft', modifiers: 0 },
    ],
  },
  {
    labelKey: 'session.shortcutTaskManager' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'Escape', code: 'Escape', modifiers: 3 },
      { type: 'key-up' as const, key: 'Escape', code: 'Escape', modifiers: 3 },
    ],
  },
  {
    labelKey: 'session.shortcutCloseApp' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'F4', code: 'F4', modifiers: 4 },
      { type: 'key-up' as const, key: 'F4', code: 'F4', modifiers: 4 },
    ],
  },
  {
    labelKey: 'session.shortcutExplorer' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'e', code: 'KeyE', modifiers: 8 },
      { type: 'key-up' as const, key: 'e', code: 'KeyE', modifiers: 8 },
    ],
  },
  {
    labelKey: 'session.shortcutDesktop' as MessageKey,
    steps: [
      { type: 'key-down' as const, key: 'd', code: 'KeyD', modifiers: 8 },
      { type: 'key-up' as const, key: 'd', code: 'KeyD', modifiers: 8 },
    ],
  },
]
function sendShortcut(steps: Array<{ type: 'key-down' | 'key-up'; key: string; code: string; modifiers: number }>): void {
  if (!isConnected.value) return
  for (const step of steps) sessionStore.sendInput(step)
  shortcutsOpen.value = false
}

function toggleRemoteFs(): void {
  remoteFsOpen.value = !remoteFsOpen.value
  if (remoteFsOpen.value && !sessionStore.remoteFsLoading && sessionStore.remoteFsEntries.length === 0) {
    sessionStore.browseRemoteFs(sessionStore.remoteFsPath || '')
  }
}

/** 文件系统错误代码到界面文案的映射；未知代码原样展示便于排查。 */
const fsErrorKeys: Record<string, MessageKey> = {
  'not-found': 'session.fsErrNotFound',
  denied: 'session.fsErrDenied',
  'not-file': 'session.fsErrNotFile',
  'not-dir': 'session.fsErrNotDir',
  io: 'session.fsErrIo',
  'invalid-args': 'session.fsErrInvalidArgs',
  timeout: 'session.fsErrTimeout',
}
function fsErrorText(code: string): string {
  const key = fsErrorKeys[code]
  return key ? t(key) : code
}

const isController = computed(() => sessionStore.role === 'controller')
const canControl = computed(() => sessionStore.state === 'connected' && isController.value)

/** 登录前看画面的被控端：服务常驻在线但用户未登录（remoteControl=false），仅观看 + SAS。 */
const isPreloginHost = computed(() => isController.value && isPreloginDevice(sessionStore.remoteDevice?.capabilities))
const isConnected = computed(() => sessionStore.state === 'connected')

const modeLabel = computed(() =>
  sessionStore.connectionMode === 'relay' ? t('session.modeRelay') : t('session.modeP2p'),
)

const candidateLabels = {
  host: 'session.candidateHost',
  srflx: 'session.candidateSrflx',
  prflx: 'session.candidatePrflx',
  relay: 'session.candidateRelay',
  unknown: 'session.candidateUnknown',
} as const

const candidateLabel = computed(() =>
  t(candidateLabels[sessionStore.quality?.candidateType as keyof typeof candidateLabels] ?? 'session.candidateUnknown'),
)

const qualityText = computed(() => {
  const snapshot = sessionStore.quality
  if (!snapshot) return t('session.qualitySampling')
  const rtt = snapshot.rttMs === null ? '—' : `${Math.round(snapshot.rttMs)} ms`
  return `${candidateLabel.value} · RTT ${rtt} · ↓${snapshot.inboundKbps} / ↑${snapshot.outboundKbps} kbps`
})

const encryptionLabel = computed(() =>
  sessionStore.encrypted ? t('session.encrypted') : t('session.encrypting'),
)

const qualityLevelLabels = ['session.qualityEco', 'session.qualityBalanced', 'session.qualitySharp', 'session.qualityUltra'] as const

const adaptiveLabel = computed(() => {
  const level = sessionStore.qualityLevel
  const label = t(qualityLevelLabels[level] ?? 'session.qualityBalanced')
  const targets = sessionStore.qualityTargets
  return sessionStore.connectionMode === 'relay'
    ? t('session.adaptiveRelay', {
        label,
        fps: targets.fps,
        jpeg: Math.round(targets.jpegQuality * 100),
        width: targets.maxWidth,
      })
    : t('session.adaptiveP2p', { label, bitrate: targets.maxBitrateKbps })
})

const stateLabelKey = {
  idle: 'session.stateIdle',
  inviting: 'session.stateInviting',
  connecting: 'session.stateConnecting',
  connected: 'session.stateConnected',
  ended: 'session.stateEnded',
} as const

const stateTone = {
  idle: 'muted',
  inviting: 'warning',
  connecting: 'warning',
  connected: 'success',
  ended: 'muted',
} as const

// 同时依赖连接模式与状态，并用 post flush 等待 <video> 重建后再绑定，
// 否则「中继 → 直连」升级完成时元素还是 img，画面会一直黑屏。
watch(
  [() => sessionStore.remoteStream, () => sessionStore.connectionMode, () => sessionStore.state],
  () => {
    const element = videoRef.value
    const stream = sessionStore.remoteStream
    if (element && stream) {
      element.srcObject = stream
      element.volume = sessionStore.remoteVolume
      element.muted = sessionStore.remoteVolume === 0
    }
  },
  { flush: 'post' },
)

// 远端声音：浏览器要求用户手势后才允许自动播放带音频的视频，
// 会话页的点击（接受连接/进入页面）即满足条件，音量在这里统一同步。
watch(
  () => sessionStore.remoteVolume,
  (volume) => {
    const element = videoRef.value
    if (!element) return
    element.volume = volume
    element.muted = volume === 0
  },
)

function pointerPosition(event: MouseEvent) {
  const element = event.currentTarget as HTMLElement | null
  if (!element) return { x: 0, y: 0, screenWidth: 0, screenHeight: 0 }
  const rect = element.getBoundingClientRect()
  let screenWidth = Math.round(rect.width)
  let screenHeight = Math.round(rect.height)
  if (element instanceof HTMLVideoElement) {
    screenWidth = element.videoWidth || screenWidth
    screenHeight = element.videoHeight || screenHeight
  } else if (element instanceof HTMLImageElement) {
    screenWidth = element.naturalWidth || screenWidth
    screenHeight = element.naturalHeight || screenHeight
  }
  return {
    x: Math.round(((event.clientX - rect.left) / rect.width) * screenWidth),
    y: Math.round(((event.clientY - rect.top) / rect.height) * screenHeight),
    screenWidth,
    screenHeight,
  }
}

function mouseButton(event: MouseEvent): MouseButton {
  if (event.button === 2) return 'right'
  if (event.button === 1) return 'middle'
  return 'left'
}

function modifierMask(event: KeyboardEvent): number {
  return (
    (event.shiftKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.altKey ? 4 : 0) |
    (event.metaKey ? 8 : 0)
  )
}

/** 鼠标锁定（游戏模式）：光标锁在画面内，按帧增量发送相对位移。 */
const pointerLocked = ref(false)
const stageRef = ref<HTMLElement | null>(null)

/** 被控端隐私屏状态（会话中默认由 store 自动开启，可手动切换）。 */
const privacyOn = ref(false)

async function togglePrivacy(): Promise<void> {
  if (!window.orangedesk.privacy) return
  privacyOn.value = await window.orangedesk.privacy.set(!privacyOn.value, {
    statusText: t('session.privacyManualToggle'),
  })
}

/** 立即熄灭被控端物理显示屏（对标 UU「关闭显示屏」；远端输入会唤醒）。 */
async function screenOffNow(): Promise<void> {
  if (window.orangedesk.privacy?.screenOff) await window.orangedesk.privacy.screenOff()
}

/** 全屏沉浸模式（对标 UU）：F11 或双击画面切换，隐藏标题栏与页面头部。 */
const fullscreen = ref(false)

async function toggleFullscreen(): Promise<void> {
  const apiWindow = window.orangedesk.window
  if (!apiWindow?.setFullScreen) return
  fullscreen.value = await apiWindow.setFullScreen(!fullscreen.value)
  applyFullscreenChrome(fullscreen.value)
}

function applyFullscreenChrome(full: boolean): void {
  document.body.classList.toggle('session-fullscreen', full)
}

function onFullscreenKeydown(event: KeyboardEvent): void {
  if (event.key === 'F11') {
    event.preventDefault()
    void toggleFullscreen()
  }
}

function onPointerLockChange(): void {
  pointerLocked.value = document.pointerLockElement != null
}

function togglePointerLock(): void {
  if (document.pointerLockElement) document.exitPointerLock()
  else void stageRef.value?.requestPointerLock()
}

function onMouseMove(event: MouseEvent): void {
  if (!canControl.value) return
  if (pointerLocked.value) {
    // movementX/Y 是浏览器给出的帧增量；夹取到 ±500 防止异常跳变。
    const clamp = (value: number) => Math.max(-500, Math.min(500, Math.round(value)))
    sessionStore.sendInput({
      type: 'mouse-move-relative',
      deltaX: clamp(event.movementX),
      deltaY: clamp(event.movementY),
    })
    return
  }
  sessionStore.sendInput({ type: 'mouse-move', ...pointerPosition(event) })
}

function onMouseDown(event: MouseEvent): void {
  if (!canControl.value) return
  sessionStore.sendInput({ type: 'mouse-down', button: mouseButton(event), ...pointerPosition(event) })
}

function onMouseUp(event: MouseEvent): void {
  if (!canControl.value) return
  sessionStore.sendInput({ type: 'mouse-up', button: mouseButton(event), ...pointerPosition(event) })
}

function onWheel(event: WheelEvent): void {
  if (!canControl.value) return
  const position = pointerPosition(event)
  sessionStore.sendInput({
    type: 'mouse-wheel',
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    x: position.x,
    y: position.y,
  })
}

function onKeyDown(event: KeyboardEvent): void {
  // F11 只做本机全屏切换，不转发给被控端（否则远端也跟着全屏）。
  if (!canControl.value || event.target instanceof HTMLInputElement || event.key === 'F11') return
  event.preventDefault()
  sessionStore.sendInput({
    type: 'key-down',
    key: event.key,
    code: event.code,
    modifiers: modifierMask(event),
  })
}

function onKeyUp(event: KeyboardEvent): void {
  if (!canControl.value || event.target instanceof HTMLInputElement || event.key === 'F11') return
  event.preventDefault()
  sessionStore.sendInput({
    type: 'key-up',
    key: event.key,
    code: event.code,
    modifiers: modifierMask(event),
  })
}

async function onFilePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) await sessionStore.sendFile(file)
  input.value = ''
}

/** 文件拖拽：把文件拖到远端画面上松手即发送，和操作本机另一块屏幕一样无感。 */
const dragActive = ref(false)

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

function onStageDragOver(event: DragEvent): void {
  if (!canControl.value || !hasFiles(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  dragActive.value = true
}

function onStageDragLeave(event: DragEvent): void {
  // 子元素间的 dragleave 会误报：relatedTarget 仍在舞台内时保持高亮。
  const stage = event.currentTarget as HTMLElement | null
  if (stage && event.relatedTarget instanceof Node && stage.contains(event.relatedTarget)) return
  dragActive.value = false
}

async function onStageDrop(event: DragEvent): Promise<void> {
  dragActive.value = false
  if (!canControl.value) return
  event.preventDefault()
  const files = event.dataTransfer?.files
  if (!files?.length) return
  for (const file of Array.from(files).slice(0, 8)) {
    await sessionStore.sendFile(file)
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function progress(record: TransferRecord): number {
  if (record.size === 0) return 100
  return Math.min(100, Math.round((record.transferred / record.size) * 100))
}

/** 传输实时速度文案：kbps 换算为 KB/s 或 MB/s。 */
function formatSpeed(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} MB/s`
  return `${kbps} KB/s`
}

/** 剩余时间（秒）：无速度采样或已传完时不显示。 */
function etaSeconds(record: TransferRecord): number | null {
  if (!record.speedKbps || record.speedKbps <= 0) return null
  const remainingBytes = record.size - record.transferred
  if (remainingBytes <= 0) return null
  // kbps → 字节/秒：×1000/8 = ×125
  const seconds = Math.ceil(remainingBytes / (record.speedKbps * 125))
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return Math.min(seconds, 359_999)
}

/** 剩余时间文案：无速度采样或已传完时返回空串（模板不显示）。 */
function etaLabel(record: TransferRecord): string {
  const seconds = etaSeconds(record)
  return seconds === null ? '' : t('session.etaSeconds', { n: seconds })
}

const statusLabelKey = {
  sending: 'session.statusSending',
  receiving: 'session.statusReceiving',
  paused: 'session.statusPaused',
  completed: 'session.statusCompleted',
  failed: 'session.statusFailed',
  cancelled: 'session.statusCancelled',
} as const

onMounted(async () => {
  driver.value = await api.input.getInfo()
  privacyOn.value = (await api.privacy?.get()) ?? false
  fullscreen.value = (await api.window?.isFullScreen?.()) ?? false
  applyFullscreenChrome(fullscreen.value)
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('keydown', onFullscreenKeydown)
  document.addEventListener('pointerlockchange', onPointerLockChange)
})

watch(canControl, (enabled) => {
  if (enabled) gamepadBridge.start()
  else gamepadBridge.stop()
}, { immediate: true })

// 会话状态变化时同步隐私屏按钮（store 会在被控端接受连接时自动开启）
watch(
  () => sessionStore.state,
  async () => {
    privacyOn.value = (await api.privacy?.get()) ?? false
    // 被控端会话建立时重新跟随一次系统输入桌面：
    // 无论对端连上时是否已锁屏，注入线程都应落在当前输入桌面上。
    if (sessionStore.state === 'connected' && sessionStore.role === 'host') {
      void api.input.refreshDesktop()
    }
  },
)

onUnmounted(() => {
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
  window.removeEventListener('keydown', onFullscreenKeydown)
  applyFullscreenChrome(false)
  document.removeEventListener('pointerlockchange', onPointerLockChange)
  if (document.pointerLockElement) document.exitPointerLock()
  gamepadBridge.stop()
  if (sasNoticeTimer !== null) window.clearTimeout(sasNoticeTimer)
  if (screenshotNoticeTimer !== null) window.clearTimeout(screenshotNoticeTimer)
  if (fsFolderNoticeTimer !== null) window.clearTimeout(fsFolderNoticeTimer)
  if (powerPendingTimer !== null) window.clearTimeout(powerPendingTimer)
  if (powerNoticeTimer !== null) window.clearTimeout(powerNoticeTimer)
})
</script>

<template>
  <div class="page session-page" :class="{ 'session-page-fullscreen': fullscreen }">
    <div class="session-header">
      <div>
        <h1 class="page-title">{{ sessionStore.remoteDevice?.name ?? t('session.title') }}</h1>
        <p class="page-subtitle">
          {{ isController ? t('session.youAreControlling') : t('session.youAreControlled') }}
        </p>
      </div>
      <div class="header-actions">
        <StatusBadge :label="t(stateLabelKey[sessionStore.state])" :tone="stateTone[sessionStore.state]" />
        <button v-if="sessionStore.state !== 'idle'" class="btn btn-danger" @click="sessionStore.hangup()">
          {{ t('session.hangup') }}
        </button>
      </div>
    </div>

    <div v-if="sessionStore.reconnecting" class="prelogin-banner card">
      <strong>{{ t('store.reconnecting') }}</strong>
    </div>

    <div v-if="isPreloginHost && sessionStore.state !== 'idle'" class="prelogin-banner card">
      <strong>{{ t('session.preloginTitle') }}</strong>
      <span>{{ t('session.preloginHint') }}</span>
    </div>

    <div v-if="sessionStore.state === 'idle'" class="empty-state card">
      <strong>{{ t('session.emptyTitle') }}</strong>
      <span>{{ t('session.emptyHint') }}</span>
      <button class="btn btn-primary" @click="router.push('/')">{{ t('session.openDeviceList') }}</button>
    </div>

    <template v-else>
      <div
        ref="stageRef"
        class="stage card"
        :class="{ 'stage-drag-active': dragActive, 'stage-fullscreen': fullscreen }"
        @dragover="onStageDragOver"
        @dragleave="onStageDragLeave"
        @drop="onStageDrop"
        @dblclick="toggleFullscreen"
      >
        <div v-if="dragActive" class="drag-overlay">{{ t('session.dropToSendFiles') }}</div>
        <template v-if="isController">
          <video
            v-if="sessionStore.connectionMode === 'p2p'"
            ref="videoRef"
            class="remote-video"
            autoplay
            playsinline
            @mousemove="onMouseMove"
            @mousedown="onMouseDown"
            @mouseup="onMouseUp"
            @wheel.prevent="onWheel"
            @contextmenu.prevent
          />
          <img
            v-else-if="sessionStore.relayFrameUrl"
            ref="relayImgRef"
            :src="sessionStore.relayFrameUrl"
            class="remote-video"
            @mousemove="onMouseMove"
            @mousedown="onMouseDown"
            @mouseup="onMouseUp"
            @wheel.prevent="onWheel"
            @contextmenu.prevent
          />
          <div v-else class="host-preview">
            <strong>{{ t('session.switchingRelay') }}</strong>
            <span>{{ t('session.waitingFirstFrame') }}</span>
          </div>
        </template>
        <div v-else class="host-preview">
          <strong>{{ t('session.hostSharing') }}</strong>
          <span>
            {{ sessionStore.connectionMode === 'relay' ? t('session.hostRelayMode') : t('session.hostWaitingController') }}
            {{ t('session.hostCanDisconnect') }}
          </span>
        </div>

        <div class="stage-footer">
          <div class="stage-metrics">
            <span v-if="isController && isConnected">
              {{ t('session.inputSentToPeer', { mode: modeLabel }) }}
            </span>
            <span v-else-if="!isController">
              {{ t('session.inputDriverLabel') }}{{ driver?.available ? driver.driver : t('session.inputDriverNone') }}
            </span>
            <span v-else>{{ t('session.establishing') }}</span>
            <span class="metric">{{ qualityText }}</span>
            <span class="metric">{{ adaptiveLabel }}</span>
            <span class="metric" :class="{ 'metric-warn': !sessionStore.encrypted }">
              {{ encryptionLabel }}
              <template v-if="sessionStore.securityCode">{{ t('session.securityCodeSuffix', { code: sessionStore.securityCode }) }}</template>
            </span>
          </div>
          <span class="peer-state">
            {{ sessionStore.connectionMode === 'relay' ? 'RELAY' : `P2P ${sessionStore.peerState}` }}
            <template v-if="sessionStore.upgrading">{{ t('session.upgradingProbe') }}</template>
          </span>
        </div>
      </div>

      <div class="toolbar card">
        <input ref="fileInput" class="visually-hidden" type="file" @change="onFilePicked" />
        <el-button-group>
          <el-button size="small" :disabled="!isConnected" @click="fileInput?.click()">{{ t('session.sendFile') }}</el-button>
          <el-button size="small" @click="toggleFullscreen">
            {{ fullscreen ? t('session.exitFullscreen') : t('session.enterFullscreen') }}
          </el-button>
          <el-button
            v-if="sessionStore.connectionMode === 'p2p' && isController"
            size="small"
            :disabled="!isConnected"
            @click="togglePointerLock"
          >
            {{ pointerLocked ? t('session.exitPointerLock') : t('session.enterPointerLock') }}
          </el-button>
          <el-button
            v-if="isController"
            size="small"
            :type="qualityPanelOpen ? 'primary' : undefined"
            :disabled="!isConnected"
            @click="qualityPanelOpen = !qualityPanelOpen"
          >
            {{ t('session.qualityPanel') }}
          </el-button>
          <el-popover v-if="isController" placement="top" :width="230" trigger="click">
            <div class="tool-menu">
              <el-button size="small" :disabled="!isConnected" @click="onScreenshot">{{ t('session.screenshot') }}</el-button>
              <el-button size="small" :disabled="!isConnected" @click="onSendSas">{{ t('session.sendSas') }}</el-button>
              <el-button size="small" :disabled="!isConnected" @click="onToggleDisplayPanel">{{ t('session.switchDisplay') }}</el-button>
              <el-button size="small" :disabled="!isConnected" @click="toggleRemoteFs">
                {{ remoteFsOpen ? t('session.remoteFsHide') : t('session.remoteFs') }}
              </el-button>
              <el-button size="small" :disabled="!isConnected" @click="shortcutsOpen = !shortcutsOpen">{{ t('session.shortcuts') }}</el-button>
              <el-button size="small" :disabled="!isConnected" @click="onTogglePowerPanel">{{ t('session.power') }}</el-button>
              <el-button size="small" :disabled="!isConnected" @click="chatOpen = !chatOpen">
                {{ chatOpen ? t('session.chatHide') : t('session.chat') }}
              </el-button>
            </div>
            <template #reference>
              <el-button size="small" :disabled="!isConnected">{{ t('session.tools') }}</el-button>
            </template>
          </el-popover>
          <el-button
            v-if="sessionStore.connectionMode === 'relay' && isController"
            size="small"
            :disabled="sessionStore.upgrading"
            @click="sessionStore.retryDirect()"
          >
            {{ sessionStore.upgrading ? t('session.directRetrying') : t('session.tryDirect') }}
          </el-button>
        </el-button-group>
        <span v-if="sasNotice" class="toolbar-hint">{{ sasNotice }}</span>
        <span v-if="powerNotice" class="toolbar-hint">{{ powerNotice }}</span>
        <span v-if="screenshotNotice" class="toolbar-hint">{{ screenshotNotice }}</span>
        <template v-if="!isController">
          <div class="switch-line">
            <el-switch :model-value="privacyOn" @change="togglePrivacy" />
            <span>{{ privacyOn ? t('session.privacyOff') : t('session.privacyOn') }}</span>
          </div>
          <el-button size="small" @click="screenOffNow">{{ t('session.screenOffNow') }}</el-button>
          <span class="toolbar-hint">
            {{ sessionStore.audioCaptured ? t('session.audioShared') : t('session.audioNotCaptured') }}
          </span>
        </template>
        <span v-else class="toolbar-hint">{{ t('session.encryptedChannelHint') }}</span>
      </div>

      <section v-if="qualityPanelOpen && isController" class="quality-panel card">
        <div class="quality-panel-head">
          <strong>{{ t('session.qualityPanel') }}</strong>
          <span class="toolbar-hint">{{ adaptiveLabel }}</span>
        </div>
        <div class="quality-panel-row">
          <span class="quality-panel-label">{{ t('session.qualityLabel') }}</span>
          <el-segmented
            :model-value="sessionStore.qualityProfile"
            :options="qualityProfileOptions"
            :disabled="!isConnected"
            @change="(value: string) => sessionStore.setQualitySettings({ profile: value as QualityProfile })"
          />
        </div>
        <div class="quality-panel-row">
          <span class="quality-panel-label">{{ t('session.resolutionLabel') }}</span>
          <el-select
            :model-value="sessionStore.qualityResolutionCap"
            style="width: 180px"
            :disabled="!isConnected"
            @change="(value: number) => sessionStore.setQualitySettings({ resolutionCap: value })"
          >
            <el-option :value="0" :label="t('session.resNative')" />
            <el-option :value="1920" label="1920" />
            <el-option :value="1280" label="1280" />
            <el-option :value="960" label="960" />
          </el-select>
        </div>
        <div class="quality-panel-row">
          <span class="quality-panel-label">{{ t('session.adaptiveLabel') }}</span>
          <el-switch
            :model-value="sessionStore.qualityAdaptiveEnabled"
            :disabled="!isConnected"
            @change="(value: boolean) => sessionStore.setQualitySettings({ adaptive: value })"
          />
          <span class="toolbar-hint">{{ t('session.adaptiveHint') }}</span>
        </div>
        <div class="quality-panel-row">
          <span class="quality-panel-label">{{ t('session.volumeLabel') }}</span>
          <el-button size="small" :disabled="!isConnected" @click="sessionStore.remoteVolume = sessionStore.remoteVolume === 0 ? 1 : 0">
            {{ sessionStore.remoteVolume === 0 ? t('session.restoreAudio') : t('session.muteAudio') }}
          </el-button>
          <el-slider
            style="max-width: 220px"
            :model-value="Math.round(sessionStore.remoteVolume * 100)"
            :disabled="!isConnected"
            @change="(value: number) => (sessionStore.remoteVolume = value / 100)"
          />
        </div>
        <p class="toolbar-hint">{{ qualityText }}</p>
      </section>

      <section v-if="chatOpen" class="chat card">
        <div class="chat-list">
          <p v-if="sessionStore.chatMessages.length === 0" class="toolbar-hint">{{ t('session.chatEmpty') }}</p>
          <div
            v-for="(message, index) in sessionStore.chatMessages"
            :key="index"
            class="chat-row"
            :class="{ 'chat-mine': message.from === myChatSide }"
          >
            <span class="chat-from">{{ message.from === myChatSide ? t('session.chatMe') : t('session.chatPeer') }}</span>
            <span class="chat-text">{{ message.text }}</span>
            <span class="chat-time">{{ formatChatTime(message.at) }}</span>
          </div>
        </div>
        <div class="row">
          <input
            class="input"
            v-model="chatDraft"
            :placeholder="t('session.chatPlaceholder')"
            maxlength="2000"
            @keyup.enter="onSendChat"
          />
          <button class="btn btn-sm" :disabled="!isConnected || !chatDraft.trim()" @click="onSendChat">
            {{ t('session.chatSend') }}
          </button>
        </div>
      </section>

      <section v-if="displayPanelOpen && isController" class="displays card">
        <p v-if="sessionStore.hostDisplays.length === 0" class="toolbar-hint">{{ t('session.displayLoading') }}</p>
        <div v-for="source in sessionStore.hostDisplays" :key="source.id" class="remotefs-row">
          <span class="remotefs-name">{{ source.name }}</span>
          <span v-if="source.width && source.height" class="remotefs-meta">{{ source.width }}×{{ source.height }}</span>
          <button class="btn btn-sm" @click="onSelectDisplay(source.id)">{{ t('session.displaySelect') }}</button>
        </div>
      </section>

      <section v-if="powerPanelOpen && isController" class="displays card">
        <div class="remotefs-row">
          <span class="remotefs-name">{{ t('session.powerLock') }}</span>
          <button class="btn btn-sm" @click="onPowerAction('lock')">{{ t('session.powerLock') }}</button>
        </div>
        <div class="remotefs-row">
          <span class="remotefs-name">
            {{ powerPending === 'shutdown' ? t('session.powerConfirmShutdown') : t('session.powerShutdown') }}
          </span>
          <button class="btn btn-sm" @click="onPowerAction('shutdown')">{{ t('session.powerShutdown') }}</button>
        </div>
        <div class="remotefs-row">
          <span class="remotefs-name">
            {{ powerPending === 'restart' ? t('session.powerConfirmRestart') : t('session.powerRestart') }}
          </span>
          <button class="btn btn-sm" @click="onPowerAction('restart')">{{ t('session.powerRestart') }}</button>
        </div>
      </section>

      <section v-if="shortcutsOpen && isController" class="shortcuts card">
        <button
          v-for="preset in shortcutPresets"
          :key="preset.labelKey"
          class="btn btn-sm"
          @click="sendShortcut(preset.steps)"
        >
          {{ t(preset.labelKey) }}
        </button>
      </section>

      <section v-if="remoteFsOpen && isController" class="remotefs card">
        <div class="remotefs-head">
          <strong class="remotefs-path">{{ sessionStore.remoteFsPath || t('session.fsRoot') }}</strong>
          <input
            ref="fsUploadInput"
            class="visually-hidden"
            type="file"
            multiple
            @change="onFsUploadPicked"
          />
          <button
            class="btn btn-sm"
            :disabled="!sessionStore.remoteFsPath"
            @click="fsUploadInput?.click()"
          >
            {{ t('session.fsUpload') }}
          </button>
          <button
            class="btn btn-sm"
            :disabled="!sessionStore.remoteFsPath"
            @click="pickFsFolder"
          >
            {{ t('session.fsUploadFolder') }}
          </button>
          <button
            v-if="sessionStore.remoteFsParent"
            class="btn btn-sm"
            :disabled="sessionStore.remoteFsLoading"
            @click="sessionStore.browseRemoteFs(sessionStore.remoteFsParent)"
          >
            {{ t('session.fsUp') }}
          </button>
          <button
            class="btn btn-sm"
            :disabled="sessionStore.remoteFsLoading"
            @click="sessionStore.browseRemoteFs(sessionStore.remoteFsPath)"
          >
            {{ t('session.fsRefresh') }}
          </button>
        </div>
        <p v-if="fsFolderNotice" class="toolbar-hint">{{ fsFolderNotice }}</p>
        <p v-if="sessionStore.fsNotice" class="toolbar-hint">{{ sessionStore.fsNotice }}</p>
        <p v-if="sessionStore.remoteFsLoading" class="toolbar-hint">{{ t('session.fsLoading') }}</p>
        <p v-else-if="sessionStore.remoteFsError" class="toolbar-hint">{{ fsErrorText(sessionStore.remoteFsError) }}</p>
        <template v-else>
          <p v-if="sessionStore.remoteFsTruncated" class="toolbar-hint">{{ t('session.fsTruncated') }}</p>
          <p v-if="sessionStore.remoteFsEntries.length === 0" class="toolbar-hint">{{ t('session.fsEmpty') }}</p>
          <div v-for="entry in sessionStore.remoteFsEntries" :key="entry.path" class="remotefs-row">
            <button
              v-if="entry.isDir"
              class="remotefs-name remotefs-dir"
              @click="sessionStore.browseRemoteFs(entry.path)"
            >
              {{ entry.name }}
            </button>
            <span v-else class="remotefs-name">{{ entry.name }}</span>
            <span v-if="!entry.isDir" class="remotefs-meta">{{ formatSize(entry.size) }}</span>
            <button v-if="!entry.isDir" class="btn btn-sm" @click="sessionStore.downloadRemoteFile(entry.path)">
              {{ t('session.fsDownload') }}
            </button>
          <button v-if="entry.isDir" class="btn btn-sm" @click="sessionStore.downloadRemoteFolder(entry.path)">
            {{ t('session.fsDownloadFolder') }}
          </button>
          </div>
        </template>
      </section>

      <section v-if="sessionStore.transfers.length" class="transfers card">
        <div class="transfers-head">{{ t('session.transfersTitle') }}</div>
        <div v-for="record in sessionStore.transfers" :key="record.id" class="transfer-row">
          <div class="transfer-name">
            <strong>{{ record.name }}</strong>
            <span>{{ record.direction === 'send' ? t('session.directionSend') : t('session.directionReceive') }} · {{ formatSize(record.size) }}</span>
            <span v-if="record.savedPath" class="saved-path">{{ t('session.savedPath', { path: record.savedPath }) }}</span>
          </div>
          <div class="transfer-progress">
            <div class="bar"><i :style="{ width: `${progress(record)}%` }" /></div>
            <span>
              {{ progress(record) }}% · {{ t(statusLabelKey[record.status]) }}
              <template v-if="record.speedKbps"> · {{ formatSpeed(record.speedKbps) }}</template>
              <template v-if="etaLabel(record)"> · {{ etaLabel(record) }}</template>
            </span>
          </div>
          <button
            v-if="record.status === 'sending' && record.direction === 'send'"
            class="btn btn-sm"
            @click="sessionStore.pauseTransfer(record.id)"
          >
            {{ t('session.pause') }}
          </button>
          <button
            v-if="record.status === 'paused'"
            class="btn btn-sm"
            @click="sessionStore.resumeTransfer(record.id)"
          >
            {{ t('session.resume') }}
          </button>
          <button
            v-if="record.status === 'sending' || record.status === 'receiving' || record.status === 'paused'"
            class="btn btn-sm"
            @click="sessionStore.cancelTransfer(record.id)"
          >
            {{ t('session.cancelTransfer') }}
          </button>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.session-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  max-width: 1240px;
}

.session-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 18px;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-top: 4px;
}

.stage {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 240px;
  overflow: hidden;
}

.stage-drag-active {
  outline: 2px dashed var(--primary, #f97316);
  outline-offset: -2px;
}

/* 全屏沉浸：去 padding、隐藏页面头部，画面卡片铺满整个窗口。 */
.session-page-fullscreen {
  max-width: none;
  padding: 0;
  gap: 0;
}

.session-page-fullscreen .session-header {
  display: none;
}

.stage-fullscreen {
  border-radius: 0;
  border: none;
}

.stage-fullscreen .remote-video,
.stage-fullscreen .remote-image {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

.drag-overlay {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(249, 115, 22, 0.14);
  color: var(--primary);
  font-size: 18px;
  font-weight: 600;
  pointer-events: none;
}

.remote-video,
.host-preview {
  flex: 1;
  width: 100%;
  min-height: 0;
  background: #111827;
  object-fit: contain;
}

.host-preview {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: #e5e7eb;
}

.host-preview span {
  color: #9ca3af;
}

.stage-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 12px;
}

.stage-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
}

.metric {
  font-family: Consolas, monospace;
}

.metric-warn {
  color: #b45309;
}

.peer-state {
  flex-shrink: 0;
  font-family: Consolas, monospace;
}

.toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 14px;
  margin-top: 12px;
}

.toolbar-hint {
  margin-left: auto;
  color: var(--text-muted);
  font-size: 12px;
}

.prelogin-banner {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 16px;
  border-left: 3px solid var(--primary);
  background: #fffaf4;
}

.prelogin-banner strong {
  font-size: 13px;
}

.prelogin-banner span {
  color: var(--text-muted);
  font-size: 12px;
}

.volume-slider {
  width: 110px;
  accent-color: var(--primary);
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.transfers {
  margin-top: 12px;
  padding: 14px 16px;
  max-height: 180px;
  overflow: auto;
}

.remotefs {
  margin-top: 12px;
  padding: 14px 16px;
  max-height: 260px;
  overflow: auto;
}

.chat {
  margin-top: 12px;
  padding: 14px 16px;
}

.chat-list {
  max-height: 180px;
  overflow: auto;
  margin-bottom: 8px;
}

.chat-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 13px;
}

.chat-mine {
  background: var(--primary-soft);
}

.chat-from {
  opacity: 0.7;
  white-space: nowrap;
}

.chat-mine .chat-from {
  font-weight: 600;
  opacity: 1;
}

.chat-text {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-all;
}

.chat-time {
  font-size: 12px;
  opacity: 0.5;
  white-space: nowrap;
}

.displays {
  margin-top: 12px;
  padding: 14px 16px;
}

.shortcuts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
  padding: 14px 16px;
}

.quality-select {
  width: auto;
  min-height: 30px;
  padding: 0 8px;
  font-size: 12px;
}

.remotefs-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.remotefs-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.remotefs-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 5px 8px;
  margin: 0 -8px;
  border-radius: 6px;
  border-top: 1px solid var(--border);
  transition: background 0.15s;
}

.remotefs-row:hover {
  background: var(--surface-soft);
}

.remotefs-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.remotefs-dir {
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.remotefs-dir:hover {
  text-decoration: underline;
}

.remotefs-meta {
  font-size: 12px;
  opacity: 0.7;
  white-space: nowrap;
}

.transfers-head {
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 600;
}

.transfer-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px 0;
  border-top: 1px solid var(--border);
}

.transfer-name {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.transfer-name strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.transfer-name span {
  color: var(--text-muted);
  font-size: 12px;
}

.transfer-name .saved-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--primary);
}

.transfer-progress {
  display: flex;
  width: 240px;
  flex-direction: column;
  gap: 4px;
  color: var(--text-muted);
  font-size: 11px;
}

.bar {
  height: 5px;
  overflow: hidden;
  border-radius: 999px;
  background: #eef0f3;
}

.bar i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--primary);
  transition: width 0.15s;
}

.tool-menu {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.quality-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 20px;
}

.quality-panel-head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.quality-panel-row {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.quality-panel-label {
  flex: 0 0 96px;
  color: var(--text-muted);
  font-size: 13px;
}

.switch-line {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
</style>
