<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { MouseButton, TransferRecord } from '@orange-desk/shared'
import type { InputDriverInfo } from '../../preload/index'
import StatusBadge from '@/components/StatusBadge.vue'
import { useSessionStore } from '@/stores/session'
import { useSettingsStore } from '@/stores/settings'
import { GamepadBridge } from '@/services/gamepad-bridge'
import { t } from '@/i18n'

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
const driver = ref<InputDriverInfo | null>(null)
const api = window.orangedesk

const isController = computed(() => sessionStore.role === 'controller')
const canControl = computed(() => sessionStore.state === 'connected' && isController.value)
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
  if (!canControl.value || event.target instanceof HTMLInputElement) return
  event.preventDefault()
  sessionStore.sendInput({
    type: 'key-down',
    key: event.key,
    code: event.code,
    modifiers: modifierMask(event),
  })
}

function onKeyUp(event: KeyboardEvent): void {
  if (!canControl.value || event.target instanceof HTMLInputElement) return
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
        <button class="btn btn-sm" :disabled="!isConnected" @click="fileInput?.click()">{{ t('session.sendFile') }}</button>
        <button class="btn btn-sm" @click="toggleFullscreen">
          {{ fullscreen ? t('session.exitFullscreen') : t('session.enterFullscreen') }}
        </button>
        <button
          v-if="sessionStore.connectionMode === 'relay' && isController"
          class="btn btn-sm"
          :disabled="sessionStore.upgrading"
          @click="sessionStore.retryDirect()"
        >
          {{ sessionStore.upgrading ? t('session.directRetrying') : t('session.tryDirect') }}
        </button>
        <template v-if="isController">
          <button
            v-if="sessionStore.connectionMode === 'p2p'"
            class="btn btn-sm"
            :disabled="!isConnected"
            @click="togglePointerLock"
          >
            {{ pointerLocked ? t('session.exitPointerLock') : t('session.enterPointerLock') }}
          </button>
          <button
            class="btn btn-sm"
            :disabled="!isConnected"
            @click="sessionStore.remoteVolume = sessionStore.remoteVolume === 0 ? 1 : 0"
          >
            {{ sessionStore.remoteVolume === 0 ? t('session.restoreAudio') : t('session.muteAudio') }}
          </button>
          <input
            class="volume-slider"
            type="range"
            min="0"
            max="100"
            :value="Math.round(sessionStore.remoteVolume * 100)"
            :disabled="!isConnected"
            @input="sessionStore.remoteVolume = Number(($event.target as HTMLInputElement).value) / 100"
          />
        </template>
        <template v-if="!isController">
          <button class="btn btn-sm" @click="togglePrivacy">
            {{ privacyOn ? t('session.privacyOff') : t('session.privacyOn') }}
          </button>
          <button class="btn btn-sm" @click="screenOffNow">
            {{ t('session.screenOffNow') }}
          </button>
          <span class="toolbar-hint">
            {{ sessionStore.audioCaptured ? t('session.audioShared') : t('session.audioNotCaptured') }}
          </span>
        </template>
        <span v-else class="toolbar-hint">{{ t('session.encryptedChannelHint') }}</span>
      </div>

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
            <span>{{ progress(record) }}% · {{ t(statusLabelKey[record.status]) }}</span>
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
  background: rgba(249, 115, 22, 0.12);
  color: var(--primary, #f97316);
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
  gap: 10px;
  padding: 12px 16px;
  margin-top: 12px;
}

.toolbar-hint {
  margin-left: auto;
  color: var(--text-muted);
  font-size: 12px;
}

.volume-slider {
  width: 110px;
  accent-color: var(--accent, #f97316);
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
  border-radius: 3px;
  background: #eef0f3;
}

.bar i {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--primary);
  transition: width 0.15s;
}
</style>
