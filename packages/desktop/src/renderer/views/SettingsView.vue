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
const tunnelMode = ref<'quick' | 'named'>('quick')
const tunnelAutoStart = ref(false)
const tunnelCopied = ref(false)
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
  if (status.phase === 'creating') return status.mode === 'quick' ? t('settings.tunnelQuickConnecting') : t('settings.tunnelCreating')
  if (status.phase === 'error') return t('settings.tunnelError', { error: status.error })
  return t('settings.tunnelIdle')
})
async function startTunnel(): Promise<void> {
  tunnelStatus.value = await api.tunnel.start({
    mode: tunnelMode.value,
    hostname: tunnelMode.value === 'named' ? tunnelHostname.value.trim() : undefined,
    autoStart: tunnelAutoStart.value,
  })
}

async function changeTunnelAutoStart(enabled: boolean): Promise<void> {
  tunnelAutoStart.value = enabled
  tunnelStatus.value = await api.tunnel.setAutoStart(enabled)
}

async function copyTunnelUrl(): Promise<void> {
  if (!tunnelStatus.value?.url) return
  await navigator.clipboard.writeText(tunnelStatus.value.url)
  tunnelCopied.value = true
  window.setTimeout(() => (tunnelCopied.value = false), 1800)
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

function changeGamepadAction(index: number, value: string): void {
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

function applyPreset(value: string): void {
  const applied = applyGamePreset(value, settings.gamepad.enabled)
  if (applied) settings.gamepad = applied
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
  if (tunnelStatus.value.mode) tunnelMode.value = tunnelStatus.value.mode
  if (typeof tunnelStatus.value.autoStart === 'boolean') tunnelAutoStart.value = tunnelStatus.value.autoStart
  if (tunnelStatus.value.lastHostname) tunnelHostname.value = tunnelStatus.value.lastHostname
  else if (tunnelStatus.value.hostname && tunnelStatus.value.mode === 'named') tunnelHostname.value = tunnelStatus.value.hostname
  unsubscribeTunnel = api.tunnel.onEvent((status) => {
    tunnelStatus.value = status
    if (status.mode) tunnelMode.value = status.mode
    if (typeof status.autoStart === 'boolean') tunnelAutoStart.value = status.autoStart
    if (status.lastHostname) tunnelHostname.value = status.lastHostname
  })
})

async function setAutoLaunch(enabled: boolean): Promise<void> {
  await api.autoLaunch.set(enabled)
  autoLaunchEnabled.value = await api.autoLaunch.get()
}

function onCaptureSource(value: string): void {
  const source = sources.value.find((item) => (item.displayId || item.name) === value)
  settings.setCaptureSource(source?.name ?? '', source?.displayId ?? '', source?.bounds)
}

function onCaptureFps(value: number): void {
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

function onLanguageChange(value: string): void {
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
      <el-menu
        :default-active="activeTab"
        class="settings-nav"
        @select="(id: string) => (activeTab = id as SettingsTab)"
      >
        <el-menu-item v-for="tab in settingsTabs" :key="tab.id" :index="tab.id">
          {{ t(tab.labelKey) }}
        </el-menu-item>
      </el-menu>

      <div class="settings-content">
        <!-- 连接：信令 + 画质为主，高级项折叠 -->
        <template v-if="activeTab === 'connection'">
          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionSignaling') }}</template>
            <el-radio-group v-model="settings.signalingMode">
              <el-radio value="auto">{{ t('settings.signalingAuto') }}</el-radio>
              <el-radio value="manual">{{ t('settings.signalingManual') }}</el-radio>
            </el-radio-group>
            <p v-if="settings.signalingMode === 'auto'" class="hint">{{ embeddedText }}</p>
            <p class="hint">{{ t('settings.signalingRemoteHint') }}</p>
          </el-card>

          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionQuality') }}</template>
            <div class="switch-line">
              <el-switch v-model="settings.quality.enabled" />
              <span>{{ t('settings.qualityEnable') }}</span>
            </div>
            <el-form label-position="top">
              <el-form-item :label="t('settings.qualityProfileLabel')">
                <el-select v-model="settings.quality.profile" style="width: 220px">
                  <el-option value="smooth" :label="t('settings.profileSmooth')" />
                  <el-option value="balanced" :label="t('settings.profileBalanced')" />
                  <el-option value="sharp" :label="t('settings.profileSharp')" />
                  <el-option value="ultra" :label="t('settings.profileUltra')" />
                </el-select>
              </el-form-item>
            </el-form>
            <p class="hint">{{ t('settings.qualityHint') }}</p>
          </el-card>

          <el-collapse class="section advanced">
            <el-collapse-item :title="t('settings.advanced')" name="connection-advanced">
              <h3 class="subhead">{{ t('settings.sectionConnection') }}</h3>
              <el-form label-position="top">
                <el-form-item :label="t('settings.pathLabel')">
                  <el-select v-model="settings.connection.preference" style="width: 220px">
                    <el-option v-for="option in preferenceOptions" :key="option.value" :value="option.value" :label="t(option.labelKey)" />
                  </el-select>
                </el-form-item>
                <el-form-item :label="t('settings.iceLabel')">
                  <el-select v-model="settings.connection.icePolicy" style="width: 220px">
                    <el-option value="all" :label="t('settings.iceAll')" />
                    <el-option value="relay" :label="t('settings.iceRelay')" />
                  </el-select>
                </el-form-item>
                <el-form-item :label="t('settings.turnLabel')">
                  <el-input v-model="turnUrls" class="mono-input" placeholder="turn:turn.example.com:3478" style="max-width: 380px" />
                </el-form-item>
              </el-form>
              <div class="row">
                <el-input v-model="turnUsername" :placeholder="t('settings.turnUsername')" style="max-width: 220px" />
                <el-input v-model="turnCredential" type="password" show-password :placeholder="t('settings.turnCredential')" style="max-width: 220px" />
              </div>
              <p class="hint">{{ t('settings.iceHint') }}</p>
              <p class="hint">{{ t('settings.turnHint') }}</p>
              <el-button size="small" @click="settings.resetConnection()">{{ t('settings.resetConnection') }}</el-button>

              <el-divider />
              <h3 class="subhead">{{ t('settings.serverUrlLabel') }}</h3>
              <el-form label-position="top">
                <el-form-item>
                  <div class="row">
                    <el-input
                      v-model="serverUrl"
                      class="mono-input"
                      placeholder="ws://127.0.0.1:7480"
                      :disabled="settings.signalingMode === 'auto'"
                      style="max-width: 340px"
                    />
                    <el-button :disabled="settings.signalingMode === 'auto'" @click="applyServerUrl">{{ t('settings.applyServerUrl') }}</el-button>
                  </div>
                </el-form-item>
                <el-form-item :label="t('settings.accessTokenLabel')">
                  <el-input
                    v-model="serverToken"
                    class="mono-input"
                    type="password"
                    show-password
                    autocomplete="off"
                    placeholder="ORANGE_ACCESS_TOKEN"
                    style="max-width: 340px"
                  />
                </el-form-item>
                <el-form-item :label="t('settings.groupLabel')">
                  <div class="row">
                    <el-input v-model="serverGroup" class="mono-input" maxlength="64" placeholder="default" style="max-width: 220px" />
                    <el-button @click="applyServerCredentials">{{ t('settings.applyCredentials') }}</el-button>
                    <el-tag v-if="credentialSaved" type="success">{{ t('settings.applied') }}</el-tag>
                  </div>
                </el-form-item>
              </el-form>
              <p class="hint">{{ t('settings.signalingHint') }}</p>

              <el-divider />
              <h3 class="subhead">{{ t('settings.sectionTunnel') }}</h3>
              <p class="hint">{{ t('settings.tunnelHint') }}</p>
              <el-segmented
                v-model="tunnelMode"
                :disabled="tunnelBusy || tunnelStatus?.phase === 'running'"
                :options="[
                  { label: t('settings.tunnelModeQuick'), value: 'quick' },
                  { label: t('settings.tunnelModeNamed'), value: 'named' },
                ]"
              />
              <template v-if="tunnelMode === 'quick'">
                <p class="hint">{{ t('settings.tunnelQuickHint') }}</p>
                <div class="row">
                  <el-button
                    v-if="tunnelStatus?.phase !== 'running'"
                    type="primary"
                    :loading="tunnelBusy"
                    @click="startTunnel"
                  >
                    {{ t('settings.tunnelStart') }}
                  </el-button>
                  <template v-else>
                    <el-button @click="stopTunnel">{{ t('settings.tunnelStop') }}</el-button>
                    <el-button @click="copyTunnelUrl">{{ tunnelCopied ? t('settings.tunnelCopied') : t('settings.tunnelCopy') }}</el-button>
                  </template>
                </div>
              </template>
              <template v-else>
                <p class="hint">{{ t('settings.tunnelNamedHint') }}</p>
                <el-form label-position="top">
                  <el-form-item :label="t('settings.tunnelHostnameLabel')">
                    <div class="row">
                      <el-input
                        v-model="tunnelHostname"
                        class="mono-input"
                        placeholder="desk.example.com"
                        :disabled="tunnelBusy || tunnelStatus?.phase === 'running'"
                        style="max-width: 340px"
                      />
                      <el-button
                        v-if="tunnelStatus?.phase !== 'running'"
                        type="primary"
                        :loading="tunnelBusy"
                        :disabled="!tunnelHostname.trim()"
                        @click="startTunnel"
                      >
                        {{ t('settings.tunnelStart') }}
                      </el-button>
                      <el-button v-else @click="stopTunnel">{{ t('settings.tunnelStop') }}</el-button>
                    </div>
                  </el-form-item>
                </el-form>
              </template>
              <div class="switch-line">
                <el-switch :model-value="tunnelAutoStart" @change="changeTunnelAutoStart" />
                <span>{{ t('settings.tunnelAutoStart') }}</span>
              </div>
              <el-alert
                :title="tunnelStatusText"
                :type="tunnelStatus?.phase === 'running' ? 'success' : tunnelStatus?.phase === 'error' ? 'error' : 'info'"
                :closable="false"
                show-icon
              />
            </el-collapse-item>
          </el-collapse>
        </template>

        <!-- 设备：本机信息合并为一张卡 -->
        <template v-if="activeTab === 'device'">
          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionDevice') }}</template>
            <el-form label-position="top">
              <el-form-item :label="t('settings.deviceName')">
                <div class="row">
                  <el-input v-model="deviceName" maxlength="32" style="max-width: 320px" />
                  <el-button type="primary" @click="saveDeviceName">{{ t('settings.save') }}</el-button>
                  <el-tag v-if="savedName" type="success">{{ t('settings.saved') }}</el-tag>
                </div>
              </el-form-item>
            </el-form>
            <p class="hint">{{ t('settings.currentPairingCode', { code: deviceStore.local?.pairingCode ?? '—' }) }}</p>
            <el-button size="small" @click="deviceStore.regeneratePairingCode()">{{ t('settings.regenerateCode') }}</el-button>
            <el-divider />
            <div class="switch-line">
              <el-switch :model-value="autoLaunchEnabled" @change="setAutoLaunch" />
              <span>{{ t('settings.autoLaunch') }}</span>
            </div>
            <div class="row">
              <el-button size="small" @click="api.window.hideToTray()">{{ t('settings.hideToTray') }}</el-button>
              <span class="hint">{{ t('settings.backgroundHint') }}</span>
            </div>
          </el-card>

          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionUnattended') }}</template>
            <p class="hint">{{ t('settings.unattendedHint') }}</p>
            <div class="status-line">
              <span>{{ t('settings.currentStatus') }}</span>
              <el-tag :type="accessStatus?.enabled ? 'success' : 'info'">
                {{ accessStatus?.enabled ? t('settings.enabled') : t('settings.disabled') }}
              </el-tag>
              <span v-if="lockLabel" class="hint">{{ lockLabel }}</span>
            </div>
            <div class="row">
              <el-input
                v-model="accessSecret"
                type="password"
                show-password
                maxlength="128"
                autocomplete="off"
                :placeholder="t('settings.secretPlaceholder')"
                style="max-width: 340px"
              />
              <el-button type="primary" :loading="accessBusy" @click="enableAccess">{{ t('settings.enableAction') }}</el-button>
              <el-button :loading="accessBusy" :disabled="!accessStatus?.configured" @click="disableAccess">
                {{ t('settings.disableAction') }}
              </el-button>
            </div>
            <el-alert v-if="accessMessage" :title="accessMessage" type="info" :closable="false" show-icon class="msg-alert" />
            <p class="hint">{{ t('settings.securityHint') }}</p>
          </el-card>

          <el-collapse class="section advanced">
            <el-collapse-item :title="t('settings.advanced')" name="device-advanced">
              <h3 class="subhead">{{ t('settings.sectionSecureDesktop') }}</h3>
              <p class="hint">{{ t('settings.sdHint') }}</p>
              <div class="status-line">
                <span>{{ t('settings.sdStatusLabel') }}</span>
                <strong>{{ secureDesktopText }}</strong>
              </div>
              <p v-if="desktopStatus?.desktop" class="hint">
                {{ t('settings.sdDesktopLabel', { name: desktopStatus.desktop }) }}
              </p>
              <div class="status-line">
                <span>{{ t('settings.svcStatusLabel') }}</span>
                <strong>{{ serviceStatusText }}</strong>
              </div>
              <el-button size="small" :loading="desktopStatusBusy" @click="refreshDesktopStatus">
                {{ desktopStatusBusy ? t('settings.sdChecking') : t('settings.sdRefresh') }}
              </el-button>

              <el-divider />
              <h3 class="subhead">{{ t('settings.sectionAudit') }}</h3>
              <p class="hint">{{ t('settings.auditHint') }}</p>
              <div class="row">
                <el-button size="small" :loading="auditBusy" @click="refreshAudit">
                  {{ auditBusy ? t('settings.auditLoading') : t('settings.auditRefresh') }}
                </el-button>
                <el-button size="small" @click="clearAudit">{{ t('settings.auditClear') }}</el-button>
              </div>
              <p v-if="!auditEvents.length" class="hint">{{ t('settings.auditEmpty') }}</p>
              <el-table v-else :data="auditEvents" size="small" class="audit-table">
                <el-table-column :label="t('settings.auditColTime')" width="170">
                  <template #default="{ row }">{{ formatAuditTime(row.ts) }}</template>
                </el-table-column>
                <el-table-column :label="t('settings.auditColKind')" width="140">
                  <template #default="{ row }">{{ auditKindLabel(row.kind) }}</template>
                </el-table-column>
                <el-table-column prop="subject" :label="t('settings.auditColSubject')" min-width="140" show-overflow-tooltip />
                <el-table-column prop="detail" :label="t('settings.auditColDetail')" min-width="160" show-overflow-tooltip />
              </el-table>
            </el-collapse-item>
          </el-collapse>
        </template>

        <!-- 画面：共享屏幕为主，手柄折叠 -->
        <template v-if="activeTab === 'display'">
          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionSharedScreen') }}</template>
            <el-form label-position="top">
              <el-form-item :label="t('settings.captureScreenLabel')">
                <el-select :model-value="settings.captureSourceId || settings.captureSourceName" style="width: 100%" @change="onCaptureSource">
                  <el-option
                    v-for="source in sources"
                    :key="source.id"
                    :label="source.name + (source.displayId ? ' · ' + source.displayId : '')"
                    :value="source.displayId || source.name"
                  />
                </el-select>
              </el-form-item>
            </el-form>
            <p class="hint">{{ t('settings.captureScreenHint') }}</p>
            <div class="switch-line">
              <el-switch v-model="settings.captureAudio" />
              <span>{{ t('settings.captureAudio') }}</span>
            </div>
            <p class="hint">{{ t('settings.captureAudioHint') }}</p>
            <el-form label-position="top">
              <el-form-item :label="t('settings.captureFpsLabel')">
                <el-select :model-value="settings.captureMaxFrameRate" style="width: 220px" @change="onCaptureFps">
                  <el-option :value="30" :label="t('settings.fpsEco')" />
                  <el-option :value="60" :label="t('settings.fpsDefault')" />
                  <el-option :value="90" :label="t('settings.fpsSmooth')" />
                  <el-option :value="120" :label="t('settings.fpsGame')" />
                </el-select>
              </el-form-item>
            </el-form>
            <p class="hint">{{ t('settings.captureFpsHint') }}</p>
            <div class="switch-line">
              <el-switch v-model="settings.privacyScreen" />
              <span>{{ t('settings.privacyScreen') }}</span>
            </div>
            <p class="hint">{{ t('settings.privacyScreenHint') }}</p>
            <template v-if="settings.privacyScreen">
              <el-form label-position="top">
                <el-form-item :label="t('settings.privacyModeLabel')">
                  <el-select v-model="settings.privacyMode" style="width: 220px">
                    <el-option value="screensaver" :label="t('settings.privacyModeScreensaver')" />
                    <el-option value="screenoff" :label="t('settings.privacyModeScreenOff')" />
                  </el-select>
                </el-form-item>
              </el-form>
              <p class="hint">{{ t('settings.privacyModeHint') }}</p>
              <template v-if="settings.privacyMode === 'screensaver'">
                <el-form label-position="top">
                  <el-form-item :label="t('settings.privacyImageLabel')">
                    <div class="row">
                      <el-input v-model="settings.privacyImage" class="mono-input" :placeholder="t('settings.privacyImagePlaceholder')" style="max-width: 340px" />
                      <el-button size="small" @click="pickPrivacyImage">{{ t('settings.privacyImagePick') }}</el-button>
                      <el-button v-if="settings.privacyImage" size="small" @click="settings.privacyImage = ''">{{ t('common.clear') }}</el-button>
                    </div>
                  </el-form-item>
                </el-form>
                <p class="hint">{{ t('settings.privacyImageHint') }}</p>
              </template>
            </template>
            <div class="switch-line">
              <el-switch v-model="settings.lockAfterSession" />
              <span>{{ t('settings.lockAfterSession') }}</span>
            </div>
            <p class="hint">{{ t('settings.lockAfterSessionHint') }}</p>
          </el-card>

          <el-collapse class="section advanced">
            <el-collapse-item :title="t('settings.sectionGamepad')" name="display-advanced">
              <div class="switch-line">
                <el-switch v-model="settings.gamepad.enabled" />
                <span>{{ t('settings.gamepadEnable') }}</span>
              </div>
              <p class="hint">{{ t('settings.gamepadHint') }}</p>
              <el-form label-position="top">
                <el-form-item :label="t('settings.gamepadPresetLabel')">
                  <el-select clearable style="width: 260px" :placeholder="t('settings.gamepadPresetPlaceholder')" @change="applyPreset">
                    <el-option v-for="preset in GAME_PRESETS" :key="preset.id" :value="preset.id" :label="t(preset.labelKey)" />
                  </el-select>
                </el-form-item>
              </el-form>
              <div class="gamepad-grid">
                <div v-for="(label, index) in gamepadButtonLabels" :key="index" class="gamepad-row">
                  <span>{{ label() }}</span>
                  <el-select :model-value="gamepadActionValue(Number(index))" @change="(v: string) => changeGamepadAction(Number(index), v)">
                    <el-option v-for="option in gamepadActionOptions" :key="option.value" :value="option.value" :label="t(option.labelKey)" />
                  </el-select>
                </div>
              </div>
              <div class="switch-line">
                <el-switch v-model="settings.gamepad.leftStickAsArrows" />
                <span>{{ t('settings.gamepadLeftStick') }}</span>
              </div>
              <div class="switch-line">
                <el-switch v-model="settings.gamepad.rightStickAsMouse" />
                <span>{{ t('settings.gamepadRightStick') }}</span>
              </div>
              <el-button size="small" @click="resetGamepadMapping">{{ t('settings.gamepadReset') }}</el-button>
            </el-collapse-item>
          </el-collapse>
        </template>

        <!-- 系统：语言与更新合并为一张卡 -->
        <template v-if="activeTab === 'system'">
          <el-card shadow="never" class="section">
            <template #header>{{ t('settings.sectionGeneral') }}</template>
            <el-form label-position="top">
              <el-form-item :label="t('settings.languageLabel')">
                <el-select :model-value="languageSetting()" style="width: 220px" @change="onLanguageChange">
                  <el-option v-for="option in languageOptions" :key="option.value" :value="option.value" :label="t(option.labelKey)" />
                </el-select>
              </el-form-item>
            </el-form>
            <el-divider />
            <h3 class="subhead">{{ t('settings.sectionUpdate') }}</h3>
            <p class="hint">{{ t('settings.updateCurrent', { version: updateState.currentVersion }) }}</p>
            <div class="row">
              <el-button
                :disabled="!updateState.enabled || updateState.phase === 'checking' || updateState.phase === 'downloading'"
                @click="checkUpdate"
              >
                {{ t('settings.updateCheck') }}
              </el-button>
              <el-button v-if="updateState.phase === 'downloaded'" type="primary" @click="installUpdate">
                {{ t('settings.updateInstall') }}
              </el-button>
            </div>
            <p class="hint">{{ updateText }}</p>
            <el-form label-position="top">
              <el-form-item :label="t('settings.updateFeedLabel')">
                <div class="row">
                  <el-input v-model="updateFeed" class="mono-input" :placeholder="t('settings.updateFeedPlaceholder')" style="max-width: 380px" />
                  <el-button size="small" @click="saveUpdateFeed">{{ t('settings.updateFeedSave') }}</el-button>
                </div>
              </el-form-item>
            </el-form>
            <p class="hint">{{ t('settings.updateFeedHint') }}</p>
            <el-alert v-if="updateFeedMessage" :title="updateFeedMessage" type="info" :closable="false" show-icon class="msg-alert" />
          </el-card>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  max-width: 880px;
  padding-top: 28px;
}

.settings-page :deep(.page-title) {
  margin-bottom: 6px;
}

.settings-layout {
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
  margin-top: 24px;
}

.settings-nav {
  position: sticky;
  top: 20px;
  border-right: 0;
  border-radius: var(--radius);
  background: var(--surface);
  border: 1px solid var(--border);
  padding: 10px;
  box-shadow: var(--shadow-sm);
}

.settings-nav :deep(.el-menu-item) {
  height: 40px;
  line-height: 40px;
  border-radius: 8px;
  margin-bottom: 4px;
  color: var(--text-muted);
}

.settings-nav :deep(.el-menu-item.is-active) {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}

.settings-content {
  min-width: 0;
}

.section {
  margin-bottom: 20px;
}

.section :deep(.el-card__header) {
  padding: 20px 24px 0;
}

.section :deep(.el-card__body) {
  padding: 18px 24px 24px;
}

.settings-page :deep(.el-form-item) {
  margin-bottom: 18px;
}

.section .hint {
  margin: 10px 0 14px;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.switch-line {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
  font-size: 14px;
}

.status-line {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 14px 0;
  font-size: 13px;
  color: var(--text-muted);
}

.status-line strong {
  color: var(--text);
}

.msg-alert {
  margin: 12px 0;
}

.subhead {
  margin: 4px 0 16px;
  font-size: 14px;
  font-weight: 600;
}

.advanced {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  overflow: hidden;
}

.advanced :deep(.el-collapse-item__header) {
  padding: 0 24px;
  height: 52px;
  font-weight: 600;
}

.advanced :deep(.el-collapse-item__wrap) {
  border-bottom: 0;
}

.advanced :deep(.el-collapse-item__content) {
  padding: 4px 24px 24px;
}

.gamepad-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 20px;
  margin: 14px 0;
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

.gamepad-row .el-select {
  flex: 1;
  min-width: 0;
}

.audit-table {
  margin-top: 14px;
}
</style>
