<script setup lang="ts">
import { computed, ref } from 'vue'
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
import { t } from '@/i18n'

const router = useRouter()
const deviceStore = useDeviceStore()
const sessionStore = useSessionStore()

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
const rememberedDevices = computed(() => deviceStore.devices.filter(isRemembered))
const otherDevices = computed(() => deviceStore.devices.filter((device) => !isRemembered(device)))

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

async function refreshCode(): Promise<void> {
  await deviceStore.regeneratePairingCode()
}
</script>

<template>
  <div class="page">
    <h1 class="page-title">{{ t('deviceList.title') }}</h1>
    <p class="page-subtitle">{{ t('deviceList.subtitle') }}</p>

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
  </div>
</template>

<style scoped>
.remembered-section {
  margin-bottom: 28px;
}

.remembered-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 18px;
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
  font-size: 16px;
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
  width: 420px;
  padding: 26px;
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
  gap: 8px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-muted, rgba(15, 23, 42, 0.03));
}

.mode-btn {
  flex: 1;
  padding: 8px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  cursor: pointer;
}

.mode-btn.active {
  background: var(--primary);
  color: #fff;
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
</style>
