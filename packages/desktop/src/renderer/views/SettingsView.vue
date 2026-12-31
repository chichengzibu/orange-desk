<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ACCESS_MIN_SECRET_LENGTH,
  isAccessSecret,
  type AccessStatus,
  type AuditEvent,
  type AuditEventKind,
  type InputDesktopStatus,
  type ServiceStatusInfo,
  type TunnelStatus,
  type UpdateState,
} from '@orange-desk/shared'
import type { DesktopSource } from '../../preload/index'
import { DEFAULT_GAMEPAD_MAPPING, type GamepadAction } from '@/services/gamepad-bridge'
import { GAME_PRESETS, applyGamePreset } from '@/services/game-presets'
import { languageSetting, setLanguageSetting, t, type MessageKey } from '@/i18n'
import { useDeviceStore } from '@/stores/device'
import { useSettingsStore } from '@/stores/settings'

const api = window.orangedesk
const deviceStore = useDeviceStore()
const settings = useSettingsStore()

/** 设置页分栏：连接 / 设备 / 画面 / 系统，避免单页过长。 */
type SettingsTab = 'connection' | 'device' | 'display' | 'system'
const activeTab = ref<SettingsTab>('connection')
const settingsTabs: { id: SettingsTab; labelKey: MessageKey }[] = [
  { id: 'connection', labelKey: 'settings.tabConnection' },
  { id: 'device', labelKey: 'settings.tabDevice' },
  { id: 'display', labelKey: 'settings.tabDisplay' },
  { id: 'system', labelKey: 'settings.tabSystem' },
]

/** 异地连接（内置 Cloudflare Tunnel）：一键暴露本机信令为 wss 域名。 */
const tunnelHostname = ref('')
const tunnelStatus = ref<TunnelStatus | null>(null)
const tunnelBusy = computed(
  () => tunnelStatus.value?.phase === 'downloading' || tunnelStatus.value?.phase === 'login' || tunnelStatus.value?.phase === 'creating',
)
const tunnelStatusText = computed(() => {
  const status = tunnelStatus.value
  if (!status) return t('settings.tunnelIdle')
  if (status.phase === 'running') return t('settings.tunnelRunning', { url: status.url })
  if (status.phase === 'downloading') return t('settings.tunnelDownloading')
  if (status.phase === 'login') return t('settings.tunnelLogin')
  if (status.phase === 'creating') return t('settings.tunnelCreating')
  if (status.phase === 'error') return t('settings.tunnelError', { error: status.error })
  return t('settings.tunnelIdle')
})
async function startTunnel(): Promise<void> {
  tunnelStatus.value = await api.tunnel.start(tunnelHostname.value.trim())
}
async function stopTunnel(): Promise<void> {
  tunnelStatus.value = await api.tunnel.stop()
}

/** 锁屏/登录界面/UAC 可控状态：由主进程输入桥实测回报。 */
const desktopStatus = ref<InputDesktopStatus | null>(null)
const desktopStatusBusy = ref(false)

/** Windows 系统服务（可选组件）状态：未安装不影响任何本地功能。 */
const serviceStatus = ref<ServiceStatusInfo | null>(null)
const serviceChecked = ref(false)

const serviceStatusText = computed(() => {
  if (!serviceChecked.value) return t('settings.svcChecking')
  const info = serviceStatus.value
  if (!info || !info.installed) return t('settings.svcNotInstalled')
  return t('settings.svcInstalled', { version: info.version ?? '' })
})

/** 连接记录：主进程审计日志的最近事件。 */
const auditEvents = ref<AuditEvent[]>([])
const auditBusy = ref(false)

const auditKindKeys: Record<AuditEventKind, MessageKey> = {
  'session-start': 'audit.sessionStart',
  'session-end': 'audit.sessionEnd',
  'access-verify': 'audit.accessVerify',
  'file-received': 'audit.fileReceived',
  'file-sent': 'audit.fileSent',
  'wol-sent': 'audit.wolSent',
  'trusted-removed': 'audit.trustedRemoved',
  'remote-power': 'audit.remotePower',
}

function auditKindLabel(kind: AuditEventKind): string {
  return t(auditKindKeys[kind])
}

function formatAuditTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

async function refreshAudit(): Promise<void> {
  auditBusy.value = true
  try {
    auditEvents.value = await api.audit.list(50)
  } finally {
    auditBusy.value = false
  }
}

async function clearAudit(): Promise<void> {
  await api.audit.clear()
  auditEvents.value = []
}

const secureDesktopText = computed(() => {
  const status = desktopStatus.value
  if (!status) return t('settings.sdUnknown')
  if (status.canReachInputDesktop && status.sasAvailable !== false) return t('settings.sdReady')
  if (status.canReachInputDesktop) return t('settings.sdReachNoSas')
  return status.desktopError ? t('settings.sdUnreachableReason', { reason: status.desktopError }) : t('settings.sdUnreachable')
})

async function refreshDesktopStatus(): Promise<void> {
  desktopStatusBusy.value = true
  try {
    // 先请求重新跟随输入桌面，稍候再读回报（桥的状态经标准输出异步回传）。
    await api.input.refreshDesktop()
    await new Promise((resolve) => window.setTimeout(resolve, 800))
    desktopStatus.value = await api.input.desktopStatus()
  } finally {
    desktopStatusBusy.value = false
  }
}

const deviceName = ref(deviceStore.local?.name ?? '')
const serverUrl = ref(settings.signalingUrl)
const serverToken = ref(settings.accessToken)
const serverGroup = ref(settings.groupId)
const sources = ref<DesktopSource[]>([])
const savedName = ref(false)
const credentialSaved = ref(false)

/** 自动模式下主进程内嵌信令的当前状态（主机/对端/地址）。 */
const embeddedText = computed(() => {
  const status = settings.embeddedStatus
  if (!status) return t('settings.signalingAutoPending')
  if (status.role === 'host') return t('settings.signalingAutoHost', { url: status.url ?? '' })
  if (status.role === 'peer') return t('settings.signalingAutoPeer', { url: status.url ?? '' })
  if (status.role === 'external') return t('settings.signalingAutoExternal', { url: status.url ?? '' })
  if (status.role === 'unavailable') return t('settings.signalingAutoUnavailable')
  return t('settings.signalingAutoPending')
})

const autoLaunchEnabled = ref(false)
const accessStatus = ref<AccessStatus | null>(null)
const accessSecret = ref('')
const accessBusy = ref(false)
const accessMessage = ref('')

const gamepadButtonLabels: Record<number, () => string> = {
  0: () => t('settings.gpA'),
  1: () => t('settings.gpB'),
  2: () => t('settings.gpX'),
  3: () => t('settings.gpY'),
  4: () => t('settings.gpLB'),
  5: () => t('settings.gpRB'),
  6: () => t('settings.gpLT'),
  7: () => t('settings.gpRT'),
  8: () => t('settings.gpBack'),
  9: () => t('settings.gpStart'),
  12: () => t('settings.gpUp'),
  13: () => t('settings.gpDown'),
  14: () => t('settings.gpLeft'),
  15: () => t('settings.gpRight'),
}
const gamepadActionOptions = [
  { value: 'none', labelKey: 'settings.actionNone' },
  { value: 'space', labelKey: 'settings.actionSpace' },
  { value: 'r', labelKey: 'common.keyR' },
  { value: 't', labelKey: 'common.keyT' },
  { value: 'q', labelKey: 'common.keyQ' },
  { value: 'e', labelKey: 'common.keyE' },
  { value: 'm', labelKey: 'common.keyM' },
  { value: 'escape', labelKey: 'common.keyEsc' },
  { value: 'w', labelKey: 'common.keyW' },
  { value: 'a', labelKey: 'common.keyA' },
  { value: 's', labelKey: 'common.keyS' },
  { value: 'd', labelKey: 'common.keyD' },
  { value: 'c', labelKey: 'common.keyC' },
  { value: 'f', labelKey: 'common.keyF' },
  { value: 'x', labelKey: 'common.keyX' },
  { value: 'z', labelKey: 'common.keyZ' },
  { value: 'n', labelKey: 'common.keyN' },
  { value: '1', labelKey: 'common.key1' },
  { value: '2', labelKey: 'common.key2' },
  { value: '7', labelKey: 'common.key7' },
  { value: '9', labelKey: 'common.key9' },
  { value: 'shift', labelKey: 'common.keyShift' },
  { value: 'tab', labelKey: 'common.keyTab' },
  { value: 'enter', labelKey: 'common.keyEnter' },
  { value: 'backspace', labelKey: 'common.keyBackspace' },
  { value: 'arrowup', labelKey: 'common.keyUp' },
  { value: 'arrowdown', labelKey: 'common.keyDown' },
  { value: 'arrowleft', labelKey: 'common.keyLeft' },
  { value: 'arrowright', labelKey: 'common.keyRight' },
  { value: 'mouse-left', labelKey: 'settings.actionMouseLeft' },
  { value: 'mouse-right', labelKey: 'settings.actionMouseRight' },
] as const

function gamepadActionValue(index: number): string {
  const action = settings.gamepad.buttons[index]
  if (!action) return 'none'
  if (action.type === 'none' || action.type === 'mouse-look') return 'none'
  if (action.type === 'mouse-button') return `mouse-${action.button}`
  if (action.key === ' ') return 'space'
  if (action.key === 'escape') return 'escape'
  return action.key.toLowerCase()
}

function changeGamepadAction(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement | null)?.value ?? 'none'
  let action: GamepadAction
  if (value === 'none') action = { type: 'none' }
  else if (value === 'mouse-left' || value === 'mouse-right') {
    action = { type: 'mouse-button', button: value === 'mouse-left' ? 'left' : 'right' }
  } else if (value === 'space' || value === 'escape') {
    action = {
      type: 'key',
      key: value === 'space' ? ' ' : 'escape',
      code: value === 'space' ? 'Space' : 'Escape',
    }
  } else {
    action = { type: 'key', key: value, code: `Key${value.toUpperCase()}` }
  }
  settings.gamepad.buttons[index] = action
}

function resetGamepadMapping(): void {
  settings.gamepad = structuredClone(DEFAULT_GAMEPAD_MAPPING)
}

function applyPreset(event: Event): void {
  const select = event.target as HTMLSelectElement
  const applied = applyGamePreset(select.value, settings.gamepad.enabled)
  if (applied) settings.gamepad = applied
  select.value = ''
}

async function pickPrivacyImage(): Promise<void> {
  const path = await window.orangedesk.dialog?.pickImage()
  if (path) settings.privacyImage = path
}

const preferenceOptions = [
  { value: 'auto', labelKey: 'settings.prefAuto' },
  { value: 'direct', labelKey: 'settings.prefDirect' },
  { value: 'relay', labelKey: 'settings.prefRelay' },
] as const

const lockLabel = computed(() => {
  const remaining = accessStatus.value?.remainingLockMs ?? 0
  return remaining > 0 ? t('settings.lockLabel', { seconds: Math.ceil(remaining / 1000) }) : ''
})

type TurnField = 'urls' | 'username' | 'credential'

function setTurnField(field: TurnField, value: string): void {
  const current = settings.connection.turn
  const next = { ...(current ?? {}), [field]: value }
  const urls = next.urls?.trim()
  settings.connection.turn = urls
    ? {
        urls,
        ...(next.username?.trim() ? { username: next.username.trim() } : {}),
        ...(next.credential ? { credential: next.credential } : {}),
      }
    : undefined
}

const turnUrls = computed({
  get: () => settings.connection.turn?.urls ?? '',
  set: (value: string) => setTurnField('urls', value),
})
const turnUsername = computed({
  get: () => settings.connection.turn?.username ?? '',
  set: (value: string) => setTurnField('username', value),
})
const turnCredential = computed({
  get: () => settings.connection.turn?.credential ?? '',
  set: (value: string) => setTurnField('credential', value),
})

watch(
  () => deviceStore.local,
  (local) => {
    if (local) deviceName.value = local.name
  },
)

onMounted(async () => {
  sources.value = await api.desktop.getSources()
  // 每次启动用最新的物理像素边界校正所选屏幕，避免显示器热插拔后坐标失效。
  const selected =
    sources.value.find(
      (source) => (source.displayId || source.name) === settings.captureSourceId,
    ) ??
    sources.value.find((source) => source.name === settings.captureSourceName) ??
    sources.value[0]
  if (selected) {
    settings.setCaptureSource(selected.name, selected.displayId ?? '', selected.bounds)
  }
  accessStatus.value = await api.access.getStatus()
  autoLaunchEnabled.value = await api.autoLaunch.get()
  desktopStatus.value = await api.input.desktopStatus()
  serviceStatus.value = await api.service.status()
  serviceChecked.value = true
  void refreshAudit()
  // 异地连接状态：拉取当前状态并订阅主进程推送。
  tunnelStatus.value = await api.tunnel.getStatus()
  if (tunnelStatus.value.hostname) tunnelHostname.value = tunnelStatus.value.hostname
  unsubscribeTunnel = api.tunnel.onEvent((status) => {
    tunnelStatus.value = status
    if (status.hostname) tunnelHostname.value = status.hostname
  })
})

async function changeAutoLaunch(event: Event): Promise<void> {
  const enabled = (event.target as HTMLInputElement | null)?.checked ?? false
  await api.autoLaunch.set(enabled)
  autoLaunchEnabled.value = await api.autoLaunch.get()
}

function selectCaptureSource(event: Event): void {
  const value = (event.target as HTMLSelectElement | null)?.value ?? ''
  const source = sources.value.find((item) => (item.displayId || item.name) === value)
  settings.setCaptureSource(source?.name ?? '', source?.displayId ?? '', source?.bounds)
}

function changeCaptureFps(event: Event): void {
  const value = Number((event.target as HTMLSelectElement | null)?.value ?? 60)
  settings.captureMaxFrameRate = [30, 60, 90, 120].includes(value) ? value : 60
}

async function saveDeviceName(): Promise<void> {
  await deviceStore.rename(deviceName.value)
  savedName.value = true
  window.setTimeout(() => (savedName.value = false), 1800)
}

async function enableAccess(): Promise<void> {
  if (!isAccessSecret(accessSecret.value)) {
    accessMessage.value = t('settings.secretLengthError', { min: ACCESS_MIN_SECRET_LENGTH })
    return
  }
  accessBusy.value = true
  try {
    accessStatus.value = await api.access.configure(accessSecret.value)
    accessSecret.value = ''
    accessMessage.value = t('settings.accessEnabledMsg')
    await deviceStore.refreshIdentity()
  } catch (caught) {
    accessMessage.value = caught instanceof Error ? caught.message : t('settings.enableFailed')
  } finally {
    accessBusy.value = false
  }
}

async function disableAccess(): Promise<void> {
  accessBusy.value = true
  try {
    accessStatus.value = await api.access.disable()
    accessMessage.value = t('settings.accessDisabledMsg')
    await deviceStore.refreshIdentity()
  } catch (caught) {
    accessMessage.value = caught instanceof Error ? caught.message : t('settings.disableFailed')
  } finally {
    accessBusy.value = false
  }
}

function applyServerUrl(): void {
  settings.signalingMode = 'manual'
  settings.signalingUrl = serverUrl.value.trim()
}

function applyServerCredentials(): void {
  settings.applyServerCredentials(serverToken.value, serverGroup.value)
  credentialSaved.value = true
  window.setTimeout(() => (credentialSaved.value = false), 1800)
}

const languageOptions = [
  { value: 'auto', labelKey: 'settings.languageAuto' },
  { value: 'zh-CN', labelKey: 'settings.languageZh' },
  { value: 'en', labelKey: 'settings.languageEn' },
] as const

function changeLanguage(event: Event): void {
  const value = (event.target as HTMLSelectElement | null)?.value ?? 'auto'
  setLanguageSetting(value === 'zh-CN' || value === 'en' ? value : 'auto')
}

const updateState = ref<UpdateState>({ phase: 'idle', currentVersion: '', enabled: false })
let unsubscribeUpdate: (() => void) | null = null
let unsubscribeTunnel: (() => void) | null = null

const updateText = computed(() => {
  const state = updateState.value
  if (!state.enabled) return t('settings.updateDevMode')
  switch (state.phase) {
    case 'checking':
      return t('settings.updateChecking')
    case 'available':
      return t('settings.updateAvailable', { version: state.availableVersion ?? '' })
    case 'notAvailable':
      return t('settings.updateNotAvailable')
    case 'downloading':
      return t('settings.updateDownloading', {
        progress: Math.round((state.progress ?? 0) * 100),
        version: state.availableVersion ?? '',
      })
    case 'downloaded':
      return t('settings.updateDownloaded', { version: state.availableVersion ?? '' })
    case 'error':
      return t('settings.updateError', { message: state.error ?? '' })
    default:
      return t('settings.updateIdle')
  }
})

async function checkUpdate(): Promise<void> {
  const result = await api.update?.check()
  if (result) updateState.value = result
}

async function installUpdate(): Promise<void> {
  await api.update?.install()
}

/** 自定义更新源：国内镜像/私有服务器目录；保存后下次检查更新生效。 */
const updateFeed = ref('')
const updateFeedMessage = ref('')
async function saveUpdateFeed(): Promise<void> {
  const result = await api.update?.setFeed(updateFeed.value)
  if (!result) return
  if (!result.ok) {
    updateFeed.value = result.url
    updateFeedMessage.value = t('settings.updateFeedInvalid')
    return
  }
  updateFeed.value = result.url
  updateFeedMessage.value = t('settings.updateFeedSaved')
}

onMounted(() => {
  if (api.update) {
    // 先取主进程当前状态：安装版打开设置页即显示版本号与可用状态，不必等一次手动检查。
    void api.update
      .get()
      .then((state) => {
        updateState.value = state
        updateFeed.value = state.feedUrl ?? ''
      })
      .catch(() => undefined)
    unsubscribeUpdate = api.update.onEvent((state) => {
      updateState.value = state
    })
  }
})

onBeforeUnmount(() => {
  unsubscribeUpdate?.()
  unsubscribeUpdate = null
  unsubscribeTunnel?.()
  unsubscribeTunnel = null
})
</script>

<template>
  <div class="page settings-page">
    <h1 class="page-title">{{ t('settings.title') }}</h1>
    <p class="page-subtitle">{{ t('settings.subtitle') }}</p>
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="settings">
        <button
          v-for="tab in settingsTabs"
          :key="tab.id"
          type="button"
          class="settings-nav-item"
          :class="{ active: activeTab === tab.id }"
          @click="activeTab = tab.id"
        >
          {{ t(tab.labelKey) }}
        </button>
      </nav>
      <div class="settings-content">

    <section v-show="activeTab === 'device'" class="card section">
      <h2>{{ t('settings.sectionDevice') }}</h2>
      <label class="label" for="device-name">{{ t('settings.deviceName') }}</label>
      <div class="row">
        <input id="device-name" v-model="deviceName" class="input" maxlength="32" />
        <button class="btn btn-primary" @click="saveDeviceName">{{ t('settings.save') }}</button>
        <span v-if="savedName" class="hint">{{ t('settings.saved') }}</span>
      </div>
      <p class="hint">{{ t('settings.currentPairingCode', { code: deviceStore.local?.pairingCode ?? '—' }) }}</p>
      <button class="btn btn-sm" @click="deviceStore.regeneratePairingCode()">{{ t('settings.regenerateCode') }}</button>
    </section>

    <section v-show="activeTab === 'device'" class="card section">
      <h2>{{ t('settings.sectionStartup') }}</h2>
      <label class="switch-row">
        <input type="checkbox" :checked="autoLaunchEnabled" @change="changeAutoLaunch" />
        <span>{{ t('settings.autoLaunch') }}</span>
      </label>
      <div class="row">
        <button class="btn btn-sm" @click="api.window.hideToTray()">{{ t('settings.hideToTray') }}</button>
        <span class="hint">{{ t('settings.backgroundHint') }}</span>
      </div>
    </section>

    <section v-show="activeTab === 'device'" class="card section">
      <h2>{{ t('settings.sectionUnattended') }}</h2>
      <p class="hint">
        {{ t('settings.unattendedHint') }}
      </p>
      <p class="access-state">
        {{ t('settings.currentStatus') }}<strong>{{ accessStatus?.enabled ? t('settings.enabled') : t('settings.disabled') }}</strong>{{ lockLabel }}
      </p>
      <div class="row">
        <input
          v-model="accessSecret"
          class="input"
          type="password"
          maxlength="128"
          autocomplete="off"
          :placeholder="t('settings.secretPlaceholder')"
        />
        <button class="btn btn-primary" :disabled="accessBusy" @click="enableAccess">{{ t('settings.enableAction') }}</button>
        <button class="btn" :disabled="accessBusy || !accessStatus?.configured" @click="disableAccess">
          {{ t('settings.disableAction') }}
        </button>
      </div>
      <p v-if="accessMessage" class="hint">{{ accessMessage }}</p>
      <p class="hint">
        {{ t('settings.securityHint') }}
      </p>
    </section>

    <section v-show="activeTab === 'display'" class="card section">
      <h2>{{ t('settings.sectionSharedScreen') }}</h2>
      <label class="label" for="capture-source">{{ t('settings.captureScreenLabel') }}</label>
      <select
        id="capture-source"
        :value="settings.captureSourceId || settings.captureSourceName"
        class="input"
        @change="selectCaptureSource"
      >
        <option v-for="source in sources" :key="source.id" :value="source.displayId || source.name">
          {{ source.name }}{{ source.displayId ? ` · ${source.displayId}` : '' }}
        </option>
      </select>
      <p class="hint">
        {{ t('settings.captureScreenHint') }}
      </p>
      <label class="switch-row">
        <input v-model="settings.captureAudio" type="checkbox" />
        <span>{{ t('settings.captureAudio') }}</span>
      </label>
      <p class="hint">
        {{ t('settings.captureAudioHint') }}
      </p>
      <label class="label" for="capture-fps">{{ t('settings.captureFpsLabel') }}</label>
      <select id="capture-fps" class="input" :value="settings.captureMaxFrameRate" @change="changeCaptureFps">
        <option :value="30">{{ t('settings.fpsEco') }}</option>
        <option :value="60">{{ t('settings.fpsDefault') }}</option>
        <option :value="90">{{ t('settings.fpsSmooth') }}</option>
        <option :value="120">{{ t('settings.fpsGame') }}</option>
      </select>
      <p class="hint">{{ t('settings.captureFpsHint') }}</p>
      <label class="switch-row">
        <input v-model="settings.privacyScreen" type="checkbox" />
        <span>{{ t('settings.privacyScreen') }}</span>
      </label>
      <p class="hint">
        {{ t('settings.privacyScreenHint') }}
      </p>
      <template v-if="settings.privacyScreen">
        <label class="label" for="privacy-mode">{{ t('settings.privacyModeLabel') }}</label>
        <select id="privacy-mode" class="input" v-model="settings.privacyMode">
          <option value="screensaver">{{ t('settings.privacyModeScreensaver') }}</option>
          <option value="screenoff">{{ t('settings.privacyModeScreenOff') }}</option>
        </select>
        <p class="hint">{{ t('settings.privacyModeHint') }}</p>
        <template v-if="settings.privacyMode === 'screensaver'">
          <label class="label" for="privacy-image">{{ t('settings.privacyImageLabel') }}</label>
          <div class="row">
            <input id="privacy-image" class="input mono" v-model="settings.privacyImage" :placeholder="t('settings.privacyImagePlaceholder')" />
            <button class="btn btn-sm" @click="pickPrivacyImage">{{ t('settings.privacyImagePick') }}</button>
            <button v-if="settings.privacyImage" class="btn btn-sm" @click="settings.privacyImage = ''">{{ t('common.clear') }}</button>
          </div>
          <p class="hint">{{ t('settings.privacyImageHint') }}</p>
        </template>
      </template>
      <label class="switch-row">
        <input v-model="settings.lockAfterSession" type="checkbox" />
        <span>{{ t('settings.lockAfterSession') }}</span>
      </label>
      <p class="hint">{{ t('settings.lockAfterSessionHint') }}</p>
    </section>

    <section v-show="activeTab === 'device'" class="card section">
      <h2>{{ t('settings.sectionSecureDesktop') }}</h2>
      <p class="hint">{{ t('settings.sdHint') }}</p>
      <p class="access-state">
        {{ t('settings.sdStatusLabel') }}<strong>{{ secureDesktopText }}</strong>
      </p>
      <p v-if="desktopStatus?.desktop" class="hint">
        {{ t('settings.sdDesktopLabel', { name: desktopStatus.desktop }) }}
      </p>
      <p class="access-state">
        {{ t('settings.svcStatusLabel') }}<strong>{{ serviceStatusText }}</strong>
      </p>
      <button class="btn btn-sm" :disabled="desktopStatusBusy" @click="refreshDesktopStatus">
        {{ desktopStatusBusy ? t('settings.sdChecking') : t('settings.sdRefresh') }}
      </button>
    </section>

    <section v-show="activeTab === 'device'" class="card section">
      <h2>{{ t('settings.sectionAudit') }}</h2>
      <p class="hint">{{ t('settings.auditHint') }}</p>
      <div class="row">
        <button class="btn btn-sm" :disabled="auditBusy" @click="refreshAudit">
          {{ auditBusy ? t('settings.auditLoading') : t('settings.auditRefresh') }}
        </button>
        <button class="btn btn-sm" @click="clearAudit">{{ t('settings.auditClear') }}</button>
      </div>
      <p v-if="!auditEvents.length" class="hint">{{ t('settings.auditEmpty') }}</p>
      <ul v-else class="audit-list">
        <li v-for="(event, index) in auditEvents" :key="index">
          <span class="audit-time">{{ formatAuditTime(event.ts) }}</span>
          <strong>{{ auditKindLabel(event.kind) }}</strong>
          <span class="audit-subject">{{ event.subject }}</span>
          <span v-if="event.detail" class="audit-detail">{{ event.detail }}</span>
        </li>
      </ul>
    </section>

    <section v-show="activeTab === 'display'" class="card section">
      <h2>{{ t('settings.sectionGamepad') }}</h2>
      <label class="switch-row">
        <input v-model="settings.gamepad.enabled" type="checkbox" />
        <span>{{ t('settings.gamepadEnable') }}</span>
      </label>
      <p class="hint">
        {{ t('settings.gamepadHint') }}
      </p>
      <div class="preset-row">
        <label class="label" for="game-preset">{{ t('settings.gamepadPresetLabel') }}</label>
        <select id="game-preset" class="input" @change="applyPreset($event)">
          <option value="">{{ t('settings.gamepadPresetPlaceholder') }}</option>
          <option v-for="preset in GAME_PRESETS" :key="preset.id" :value="preset.id">
            {{ t(preset.labelKey) }}
          </option>
        </select>
      </div>
      <div class="gamepad-grid">
        <label v-for="(label, index) in gamepadButtonLabels" :key="index" class="gamepad-row">
          <span>{{ label() }}</span>
          <select
            class="input"
            :value="gamepadActionValue(Number(index))"
            @change="changeGamepadAction(Number(index), $event)"
          >
            <option v-for="option in gamepadActionOptions" :key="option.value" :value="option.value">
              {{ t(option.labelKey) }}
            </option>
          </select>
        </label>
      </div>
      <label class="switch-row">
        <input v-model="settings.gamepad.leftStickAsArrows" type="checkbox" />
        <span>{{ t('settings.gamepadLeftStick') }}</span>
      </label>
      <label class="switch-row">
        <input v-model="settings.gamepad.rightStickAsMouse" type="checkbox" />
        <span>{{ t('settings.gamepadRightStick') }}</span>
      </label>
      <button class="btn btn-sm" @click="resetGamepadMapping">{{ t('settings.gamepadReset') }}</button>
    </section>

    <section v-show="activeTab === 'connection'" class="card section">
      <h2>{{ t('settings.sectionConnection') }}</h2>
      <label class="label" for="preference">{{ t('settings.pathLabel') }}</label>
      <select id="preference" v-model="settings.connection.preference" class="input">
        <option v-for="option in preferenceOptions" :key="option.value" :value="option.value">
          {{ t(option.labelKey) }}
        </option>
      </select>
      <p class="hint">
        {{ t('settings.prefHint') }}
      </p>

      <label class="label" for="ice-policy">{{ t('settings.iceLabel') }}</label>
      <select id="ice-policy" v-model="settings.connection.icePolicy" class="input">
        <option value="all">{{ t('settings.iceAll') }}</option>
        <option value="relay">{{ t('settings.iceRelay') }}</option>
      </select>
      <p class="hint">{{ t('settings.iceHint') }}</p>

      <label class="label" for="turn-url">{{ t('settings.turnLabel') }}</label>
      <div class="row">
        <input
          id="turn-url"
          v-model="turnUrls"
          class="input mono"
          placeholder="turn:turn.example.com:3478"
        />
      </div>
      <div class="row">
        <input v-model="turnUsername" class="input" :placeholder="t('settings.turnUsername')" />
        <input v-model="turnCredential" class="input" type="password" :placeholder="t('settings.turnCredential')" />
      </div>
      <p class="hint">{{ t('settings.turnHint') }}</p>
      <button class="btn btn-sm" @click="settings.resetConnection()">{{ t('settings.resetConnection') }}</button>
    </section>

    <section v-show="activeTab === 'connection'" class="card section">
      <h2>{{ t('settings.sectionQuality') }}</h2>
      <label class="switch-row">
        <input v-model="settings.quality.enabled" type="checkbox" />
        <span>{{ t('settings.qualityEnable') }}</span>
      </label>
      <label class="label" for="quality-profile">{{ t('settings.qualityProfileLabel') }}</label>
      <select id="quality-profile" v-model="settings.quality.profile" class="input">
        <option value="smooth">{{ t('settings.profileSmooth') }}</option>
        <option value="balanced">{{ t('settings.profileBalanced') }}</option>
        <option value="sharp">{{ t('settings.profileSharp') }}</option>
        <option value="ultra">{{ t('settings.profileUltra') }}</option>
      </select>
      <p class="hint">
        {{ t('settings.qualityHint') }}
      </p>
    </section>

    <section v-show="activeTab === 'connection'" class="card section">
      <h2>{{ t('settings.sectionSignaling') }}</h2>
      <div class="row">
        <label class="hint">
          <input type="radio" name="signaling-mode" value="auto" v-model="settings.signalingMode" />
          {{ t('settings.signalingAuto') }}
        </label>
        <label class="hint">
          <input type="radio" name="signaling-mode" value="manual" v-model="settings.signalingMode" />
          {{ t('settings.signalingManual') }}
        </label>
      </div>
      <p v-if="settings.signalingMode === 'auto'" class="hint">{{ embeddedText }}</p>
      <p class="hint">{{ t('settings.signalingRemoteHint') }}</p>
      <label class="label" for="server-url">{{ t('settings.serverUrlLabel') }}</label>
      <div class="row">
        <input
          id="server-url"
          v-model="serverUrl"
          class="input mono"
          placeholder="ws://127.0.0.1:7480"
          :disabled="settings.signalingMode === 'auto'"
        />
        <button class="btn" :disabled="settings.signalingMode === 'auto'" @click="applyServerUrl">
          {{ t('settings.applyServerUrl') }}
        </button>
      </div>

      <label class="label" for="server-token">{{ t('settings.accessTokenLabel') }}</label>
      <div class="row">
        <input
          id="server-token"
          v-model="serverToken"
          class="input mono"
          type="password"
          autocomplete="off"
          placeholder="ORANGE_ACCESS_TOKEN"
        />
      </div>
      <label class="label" for="server-group">{{ t('settings.groupLabel') }}</label>
      <div class="row">
        <input id="server-group" v-model="serverGroup" class="input mono" maxlength="64" placeholder="default" />
        <button class="btn" @click="applyServerCredentials">{{ t('settings.applyCredentials') }}</button>
        <span v-if="credentialSaved" class="hint">{{ t('settings.applied') }}</span>
      </div>
      <p class="hint">
        {{ t('settings.signalingHint') }}
      </p>
    </section>

    <section v-show="activeTab === 'connection'" class="card section">
      <h2>{{ t('settings.sectionTunnel') }}</h2>
      <p class="hint">{{ t('settings.tunnelHint') }}</p>
      <label class="label" for="tunnel-hostname">{{ t('settings.tunnelHostnameLabel') }}</label>
      <div class="row">
        <input
          id="tunnel-hostname"
          v-model="tunnelHostname"
          class="input mono"
          placeholder="desk.example.com"
          :disabled="tunnelBusy || tunnelStatus?.phase === 'running'"
        />
        <button
          v-if="tunnelStatus?.phase !== 'running'"
          class="btn btn-primary"
          :disabled="tunnelBusy || !tunnelHostname.trim()"
          @click="startTunnel"
        >
          {{ t('settings.tunnelStart') }}
        </button>
        <button v-else class="btn" @click="stopTunnel">{{ t('settings.tunnelStop') }}</button>
      </div>
      <p class="hint" :class="{ 'tunnel-running': tunnelStatus?.phase === 'running' }">{{ tunnelStatusText }}</p>
    </section>

    <section v-show="activeTab === 'system'" class="card section">
      <h2>{{ t('settings.sectionLanguage') }}</h2>
      <label class="label" for="language-select">{{ t('settings.languageLabel') }}</label>
      <select id="language-select" class="input" :value="languageSetting()" @change="changeLanguage">
        <option v-for="option in languageOptions" :key="option.value" :value="option.value">
          {{ t(option.labelKey) }}
        </option>
      </select>
    </section>

    <section v-show="activeTab === 'system'" class="card section">
      <h2>{{ t('settings.sectionUpdate') }}</h2>
      <p class="hint">{{ t('settings.updateCurrent', { version: updateState.currentVersion }) }}</p>
      <div class="row">
        <button
          class="btn"
          :disabled="!updateState.enabled || updateState.phase === 'checking' || updateState.phase === 'downloading'"
          @click="checkUpdate"
        >
          {{ t('settings.updateCheck') }}
        </button>
        <button v-if="updateState.phase === 'downloaded'" class="btn primary" @click="installUpdate">
          {{ t('settings.updateInstall') }}
        </button>
      </div>
      <p class="hint">{{ updateText }}</p>
      <label class="label" for="update-feed">{{ t('settings.updateFeedLabel') }}</label>
      <div class="row">
        <input
          id="update-feed"
          class="input mono"
          v-model="updateFeed"
          :placeholder="t('settings.updateFeedPlaceholder')"
        />
        <button class="btn btn-sm" @click="saveUpdateFeed">{{ t('settings.updateFeedSave') }}</button>
      </div>
      <p class="hint">{{ t('settings.updateFeedHint') }}</p>
      <p v-if="updateFeedMessage" class="hint">{{ updateFeedMessage }}</p>
    </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-layout {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

.settings-nav {
  position: sticky;
  top: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
}

.settings-nav-item {
  padding: 9px 14px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.settings-nav-item:hover {
  background: var(--surface-soft);
  color: var(--text);
}

.settings-nav-item.active {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}

.settings-content {
  min-width: 0;
}

.tunnel-running {
  color: #16a34a;
  font-weight: 600;
}

.gamepad-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 18px;
  margin: 12px 0;
}

.gamepad-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.gamepad-row span {
  flex: 0 0 88px;
  color: var(--text-muted);
  font-size: 12px;
}

.gamepad-row .input {
  flex: 1;
  min-width: 0;
}
</style>

<style scoped>
.settings-page {
  max-width: 820px;
}

.section {
  margin-bottom: 16px;
  padding: 22px 26px;
}

.section h2 {
  margin: 0 0 20px;
  font-size: 15px;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.section .hint {
  margin: 8px 0 0;
}

.access-state {
  margin: 14px 0 16px;
  font-size: 13px;
  color: var(--text-muted);
}

.access-state strong {
  color: var(--text);
}

.audit-list {
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
  max-height: 320px;
  overflow-y: auto;
  font-size: 12px;
}

.audit-list li {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 6px;
  margin: 0 -6px;
  border-radius: 6px;
  border-bottom: 1px solid var(--border);
}

.audit-list li:hover {
  background: var(--surface-soft);
}

.audit-time {
  color: var(--text-muted);
  white-space: nowrap;
}

.audit-subject {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}

.audit-detail {
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}

/* 开关行：原生 checkbox 经 appearance:none 重绘为 iOS 风格滑动开关。 */
.switch-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
  font-size: 14px;
  cursor: pointer;
  user-select: none;
}

.switch-row input[type='checkbox'] {
  position: relative;
  width: 36px;
  height: 20px;
  flex: none;
  margin: 0;
  border: none;
  border-radius: 999px;
  background: #d3d8e0;
  appearance: none;
  cursor: pointer;
  transition: background 0.15s;
}

.switch-row input[type='checkbox']::before {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.25);
  transition: transform 0.15s;
}

.switch-row input[type='checkbox']:checked {
  background: var(--primary);
}

.switch-row input[type='checkbox']:checked::before {
  transform: translateX(16px);
}

select.input {
  cursor: pointer;
}
</style>
