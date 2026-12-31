<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  isAccessSecret,
  isPairingCode,
  type AccessMode,
  type DeviceInfo,
} from '@orange-desk/shared'
import DeviceCard from '@/components/DeviceCard.vue'
import { useDeviceStore } from '@/stores/device'
import { useSessionStore } from '@/stores/session'
import { useSettingsStore } from '@/stores/settings'
import { encodeQrMatrix } from '@/services/qr-code'
import { t } from '@/i18n'

const router = useRouter()
const deviceStore = useDeviceStore()
const sessionStore = useSessionStore()
const settingsStore = useSettingsStore()

const selected = ref<DeviceInfo | null>(null)
const accessMode = ref<AccessMode>('pairing')
const pairingCode = ref('')
const accessSecret = ref('')

const canUseUnattended = computed(() => Boolean(selected.value?.capabilities.unattended))
const canSubmit = computed(() => {
  if (accessMode.value === 'trusted') return true
  if (accessMode.value === 'unattended') return isAccessSecret(accessSecret.value)
  return isPairingCode(pairingCode.value)
})

const isRemembered = (device: DeviceInfo): boolean =>
  deviceStore.trusted.some((item: { id: string }) => item.id === device.id)

/** 设备搜索（对标 UU 设备搜索）：按名称、设备 ID 或本机备注过滤。 */
const searchQuery = ref('')
function matchesSearch(device: DeviceInfo): boolean {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return true
  const note = deviceStore.deviceNotes[device.id] ?? ''
  return (
    device.name.toLowerCase().includes(query) ||
    device.id.toLowerCase().includes(query) ||
    note.toLowerCase().includes(query)
  )
}
/** 网页控制端标签页（含手机扫码打开的页面）无法被控，不在设备列表渲染；
 *  store 仍保留它们，供「收到远程连接请求」弹窗与隐私屏解析对端名称。 */
const isWebController = (device: DeviceInfo): boolean => device.appVersion === 'web'
const rememberedDevices = computed(() => deviceStore.devices.filter((device) => !isWebController(device) && isRemembered(device) && matchesSearch(device)))
const otherDevices = computed(() => deviceStore.devices.filter((device) => !isWebController(device) && !isRemembered(device) && matchesSearch(device)))
const searchNoMatch = computed(
  () => searchQuery.value.trim().length > 0 && rememberedDevices.value.length === 0 && otherDevices.value.length === 0,
)

async function openConnect(device: DeviceInfo): Promise<void> {
  // 已记住的设备直接连接，后台运行期间无需重复输入凭据。
  if (isRemembered(device)) {
    const ok = await sessionStore.invite(device, { mode: 'trusted' })
    if (ok) router.push('/session')
    return
  }
  selected.value = device
  accessMode.value = 'pairing'
  pairingCode.value = ''
  accessSecret.value = ''
}

async function forgetDevice(device: DeviceInfo): Promise<void> {
  await window.orangedesk.trusted?.remove(device.id)
  await deviceStore.refreshTrusted()
}

function switchMode(mode: AccessMode): void {
  accessMode.value = mode
}

async function confirmConnect(): Promise<void> {
  if (!selected.value || !canSubmit.value) return
  const ok = await sessionStore.invite(selected.value, {
    mode: accessMode.value,
    ...(accessMode.value === 'unattended'
      ? { secret: accessSecret.value }
      : { pairingCode: pairingCode.value }),
  })
  if (!ok) return
  selected.value = null
  accessSecret.value = ''
  router.push('/session')
}

async function connectRemembered(device: DeviceInfo): Promise<void> {
  const ok = await sessionStore.invite(device, { mode: 'trusted' })
  if (ok) router.push('/session')
}

/** 只输配对码连接：唯一在线设备时直接连，多台时再点选一台；被控端码正确即自动接受。 */
const codeConnect = ref('')
const codeCandidates = computed(() =>
  deviceStore.devices.filter((device) => !isWebController(device) && device.status === 'online'),
)
async function connectByCode(device: DeviceInfo): Promise<void> {
  const ok = await sessionStore.invite(device, { mode: 'pairing', pairingCode: codeConnect.value })
  if (ok) router.push('/session')
}
function onCodeInput(): void {
  if (isPairingCode(codeConnect.value)) submitCodeConnect()
}

function submitCodeConnect(): void {
  if (!isPairingCode(codeConnect.value)) return
  const only = codeCandidates.value.length === 1 ? codeCandidates.value[0] : undefined
  if (only) void connectByCode(only)
}

async function refreshCode(): Promise<void> {
  await deviceStore.regeneratePairingCode()
}

// ---- 网页控制端二维码（手机扫码打开信令服务托管的网页控制端，对标 UU 手机扫码连接）----
const qrOpen = ref(false)
const qrMatrix = ref<boolean[][] | null>(null)
const qrError = ref(false)
const qrCanvas = ref<HTMLCanvasElement | null>(null)

/** 手机浏览器需要 http(s) 地址，把信令的 ws(s) 地址转换后作为二维码内容。 */
const qrContent = computed(() => {
  const url = settingsStore.signalingUrl
  if (url.startsWith('wss://')) return `https://${url.slice('wss://'.length)}`
  if (url.startsWith('ws://')) return `http://${url.slice('ws://'.length)}`
  return url
})

function renderQr(): void {
  const canvas = qrCanvas.value
  const matrix = qrMatrix.value
  if (!canvas || !matrix) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const moduleSize = 6
  const quietZone = 4
  const count = matrix.length
  const canvasSize = (count + quietZone * 2) * moduleSize
  canvas.width = canvasSize
  canvas.height = canvasSize
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvasSize, canvasSize)
  ctx.fillStyle = '#111111'
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (matrix[row]?.[col]) {
        ctx.fillRect((col + quietZone) * moduleSize, (row + quietZone) * moduleSize, moduleSize, moduleSize)
      }
    }
  }
}

async function openQr(): Promise<void> {
  qrError.value = false
  qrMatrix.value = null
  try {
    qrMatrix.value = encodeQrMatrix(qrContent.value)
  } catch {
    qrError.value = true
  }
  qrOpen.value = true
  await nextTick()
  renderQr()
}

function closeQr(): void {
  qrOpen.value = false
}
</script>

<template>
  <div class="page">
    <h1 class="page-title">{{ t('deviceList.title') }}</h1>
    <p class="page-subtitle">{{ t('deviceList.subtitle') }}</p>

    <div class="qr-entry">
      <button class="btn btn-sm" @click="openQr">{{ t('deviceList.qrButton') }}</button>
    </div>

    <input
      v-if="deviceStore.devices.length"
      class="input device-search"
      type="search"
      v-model="searchQuery"
      :placeholder="t('deviceList.searchPlaceholder')"
    />

    <section v-if="deviceStore.local" class="local-card card">
      <div class="local-main">
        <span class="local-label">{{ t('deviceList.localName') }}</span>
        <strong>{{ deviceStore.local.name }}</strong>
      </div>
      <div class="local-code">
        <span class="local-label">{{ t('deviceList.localPairingCode') }}</span>
        <strong class="mono">{{ deviceStore.local.pairingCode }}</strong>
      </div>
      <button class="btn btn-sm" :title="t('settings.regenerateCode')" @click="refreshCode">{{ t('deviceList.refreshCode') }}</button>
    </section>

    <section class="code-connect card">
      <div class="code-connect-main">
        <strong>{{ t('deviceList.codeConnectTitle') }}</strong>
        <span class="hint">{{ t('deviceList.codeConnectHint') }}</span>
      </div>
      <div class="code-connect-row">
        <input
          v-model="codeConnect"
          class="input mono code-connect-input"
          maxlength="6"
          inputmode="numeric"
          placeholder="000000"
          @input="onCodeInput"
          @keyup.enter="submitCodeConnect"
        />
        <button class="btn btn-primary" :disabled="!isPairingCode(codeConnect)" @click="submitCodeConnect">
          {{ t('deviceList.codeConnectButton') }}
        </button>
      </div>
      <div v-if="isPairingCode(codeConnect) && codeCandidates.length > 1" class="code-candidates">
        <button
          v-for="device in codeCandidates"
          :key="device.id"
          class="btn btn-sm"
          @click="connectByCode(device)"
        >
          {{ device.name }}
        </button>
      </div>
      <p v-if="isPairingCode(codeConnect) && codeCandidates.length === 0" class="hint">
        {{ t('deviceList.codeNoCandidates') }}
      </p>
    </section>

    <div v-if="rememberedDevices.length" class="remembered-section">
      <div class="section-heading">
        <h2>{{ t('deviceList.rememberedTitle') }}</h2>
        <span class="hint">{{ t('deviceList.rememberedHint') }}</span>
      </div>
      <div class="device-list">
        <div v-for="device in rememberedDevices" :key="device.id" class="remembered-item card">
          <span
            class="status-dot"
            :class="{ online: device.status === 'online' }"
            :title="device.status === 'online' ? t('common.online') : t('common.offline')"
          />
          <div class="remembered-info">
            <strong>{{ device.name }}</strong>
            <span class="hint">
              {{ device.status === 'online' ? t('deviceList.onlineReady') : t('deviceList.offlineSoon') }}
            </span>
            <input
              class="input device-note"
              type="text"
              maxlength="50"
              :placeholder="t('deviceList.notePlaceholder')"
              :value="deviceStore.deviceNotes[device.id] ?? ''"
              @change="deviceStore.setDeviceNote(device.id, ($event.target as HTMLInputElement).value)"
            />
          </div>
          <button class="btn btn-sm" :disabled="device.status !== 'online'" @click="connectRemembered(device)">
            {{ t('deviceList.connect') }}
          </button>
          <button
            v-if="device.status !== 'online' && deviceStore.canWake(device)"
            class="btn btn-sm"
            :title="t('deviceList.wolHint')"
            @click="deviceStore.requestWake(device)"
          >
            {{ t('deviceList.wol') }}
          </button>
          <button class="btn btn-sm btn-ghost" :title="t('deviceList.forgetTitle')" @click="forgetDevice(device)">
            {{ t('deviceList.forget') }}
          </button>
        </div>
      </div>
    </div>

    <div class="section-heading">
      <h2>{{ t('deviceList.othersTitle') }}</h2>
      <span class="hint">{{ t('deviceList.deviceCount', { count: otherDevices.length }) }}</span>
    </div>

    <div v-if="otherDevices.length" class="device-list">
      <DeviceCard
        v-for="device in otherDevices"
        :key="device.id"
        :device="device"
        @connect="openConnect"
      />
    </div>
    <div v-else-if="searchNoMatch" class="empty-state card">
      <strong>{{ t('deviceList.searchNoMatch') }}</strong>
      <span>{{ t('deviceList.searchNoMatchHint') }}</span>
    </div>
    <div v-else-if="!rememberedDevices.length" class="empty-state card">
      <strong>{{ t('deviceList.emptyTitle') }}</strong>
      <span>{{ t('deviceList.emptyHint') }}</span>
    </div>

    <div v-if="selected" class="overlay">
      <section class="dialog card">
        <h2>{{ t('deviceList.dialogTitle', { name: selected.name }) }}</h2>

        <div class="mode-switch">
          <button
            class="mode-btn"
            :class="{ active: accessMode === 'pairing' }"
            @click="switchMode('pairing')"
          >
            {{ t('deviceList.modePairing') }}
          </button>
          <button
            class="mode-btn"
            :class="{ active: accessMode === 'unattended' }"
            :disabled="!canUseUnattended"
            :title="canUseUnattended ? t('deviceList.modeUnattendedEnabled') : t('deviceList.modeUnattendedDisabled')"
            @click="switchMode('unattended')"
          >
            {{ t('common.unattended') }}
          </button>
        </div>

        <template v-if="accessMode === 'pairing'">
          <p class="hint">{{ t('deviceList.pairingHint') }}</p>
          <label class="label" for="pairing-code">{{ t('deviceList.pairingCode') }}</label>
          <input
            id="pairing-code"
            v-model="pairingCode"
            class="input mono"
            maxlength="6"
            inputmode="numeric"
            placeholder="000000"
            @keyup.enter="confirmConnect"
          />
        </template>
        <template v-else>
          <p class="hint">{{ t('deviceList.unattendedHint') }}</p>
          <label class="label" for="access-secret">{{ t('deviceList.unattendedSecret') }}</label>
          <input
            id="access-secret"
            v-model="accessSecret"
            class="input"
            type="password"
            maxlength="128"
            autocomplete="off"
            :placeholder="t('deviceList.secretPlaceholder')"
            @keyup.enter="confirmConnect"
          />
        </template>

        <div class="actions">
          <button class="btn" @click="selected = null">{{ t('common.cancel') }}</button>
          <button class="btn btn-primary" :disabled="!canSubmit" @click="confirmConnect">
            {{ t('deviceList.startConnect') }}
          </button>
        </div>
      </section>
    </div>

    <div v-if="qrOpen" class="overlay">
      <section class="dialog card qr-dialog">
        <h2>{{ t('deviceList.qrTitle') }}</h2>
        <div v-if="qrError" class="hint qr-error">{{ t('deviceList.qrTooLong') }}</div>
        <template v-else>
          <div class="qr-canvas-wrap">
            <canvas ref="qrCanvas" class="qr-canvas"></canvas>
          </div>
          <p class="mono qr-url">{{ qrContent }}</p>
          <p class="hint">{{ t('deviceList.qrHint') }}</p>
        </template>
        <div class="actions">
          <button class="btn" @click="closeQr">{{ t('common.cancel') }}</button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.device-search {
  margin-bottom: 16px;
  max-width: 360px;
}

.device-note {
  margin-top: 4px;
  max-width: 220px;
  padding: 3px 8px;
  font-size: 12px;
}

.remembered-section {
  margin-bottom: 28px;
}

.remembered-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 18px;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.remembered-item:hover {
  border-color: #d0d5dd;
  box-shadow: var(--shadow);
}

.remembered-info {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.status-dot {
  width: 9px;
  height: 9px;
  flex: none;
  border-radius: 50%;
  background: var(--text-muted);
}

.status-dot.online {
  background: #22c55e;
  box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.16);
}

.btn-ghost {
  background: transparent;
  color: var(--text-muted);
}

.local-card {
  display: flex;
  align-items: center;
  gap: 32px;
  padding: 20px 24px;
  margin-bottom: 30px;
  /* 本机设备卡片用品牌橙淡渐变突出，与远端设备卡片形成层级差。 */
  background: linear-gradient(135deg, #fff7ef 0%, var(--surface) 58%);
  border-color: #f3ddc9;
}

.local-main,
.local-code {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.local-code {
  flex: 1;
}

.local-label {
  color: var(--text-muted);
  font-size: 12px;
}

.local-card strong {
  font-size: 17px;
}

.local-code strong {
  color: var(--primary-hover);
  font-size: 24px;
}

.section-heading {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 14px;
}

.section-heading h2 {
  margin: 0;
  font-size: 15px;
}

.device-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.overlay {
  position: fixed;
  inset: 0;
  z-index: 15;
  display: grid;
  place-items: center;
  background: rgba(15, 23, 42, 0.32);
}

.dialog {
  width: 440px;
  padding: 24px 26px;
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.dialog h2 {
  margin: 0 0 14px;
  font-size: 18px;
}

.dialog .label {
  margin-top: 18px;
}

.mode-switch {
  display: flex;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-soft);
}

.mode-btn {
  flex: 1;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, box-shadow 0.15s;
}

.mode-btn.active {
  background: var(--surface);
  color: var(--primary-hover);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

.mode-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 24px;
}

.qr-entry {
  margin-bottom: 16px;
}

.qr-dialog {
  width: 360px;
  text-align: center;
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.qr-dialog h2 {
  margin-bottom: 10px;
}

.qr-canvas-wrap {
  display: flex;
  justify-content: center;
  margin: 6px 0 14px;
}

.qr-canvas {
  image-rendering: pixelated;
  border-radius: 8px;
}

.qr-url {
  margin: 0 0 10px;
  font-size: 13px;
  word-break: break-all;
}

.qr-error {
  margin: 18px 0;
}

.code-connect {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 18px 20px;
  margin-bottom: 20px;
}

.code-connect-main {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
}

.code-connect-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.code-connect-input {
  width: 160px;
  font-size: 18px;
  letter-spacing: 0.2em;
  text-align: center;
}

.code-candidates {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
