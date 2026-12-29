<script setup lang="ts">
import { computed } from 'vue'
import type { DeviceInfo, Platform } from '@orange-desk/shared'
import StatusBadge from './StatusBadge.vue'
import { useDeviceStore } from '@/stores/device'
import { t } from '@/i18n'

const props = defineProps<{ device: DeviceInfo }>()
const emit = defineEmits<{ connect: [device: DeviceInfo] }>()
const deviceStore = useDeviceStore()

const platformLabel = computed<Record<Platform, string>>(() => ({
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  harmonyos: 'HarmonyOS',
  unknown: t('deviceCard.platformUnknown'),
}))

const systemLabel = computed(
  () => `${platformLabel.value[props.device.platform]} · ${props.device.arch}`,
)
</script>

<template>
  <article class="device-card card">
    <div class="device-icon">{{ platformLabel[device.platform].charAt(0) }}</div>
    <div class="device-info">
      <div class="device-name">
        <strong>{{ device.name }}</strong>
        <StatusBadge :label="t('common.online')" tone="success" />
        <span v-if="device.capabilities.unattended" class="capability">{{ t('common.unattended') }}</span>
        <span v-if="device.capabilities.service" class="capability">{{ t('deviceCard.serviceTag') }}</span>
        <span
          v-else-if="device.capabilities.secureDesktop === false"
          class="capability capability-warn"
          :title="t('deviceCard.secureDesktopHint')"
        >
          {{ t('deviceCard.secureDesktopTag') }}
        </span>
      </div>
      <p>{{ systemLabel }} · Orange Desk {{ device.appVersion }}</p>
      <input
        class="input device-note"
        type="text"
        maxlength="50"
        :placeholder="t('deviceList.notePlaceholder')"
        :value="deviceStore.deviceNotes[device.id] ?? ''"
        @change="deviceStore.setDeviceNote(device.id, ($event.target as HTMLInputElement).value)"
      />
    </div>
    <button class="btn btn-primary" @click="emit('connect', device)">{{ t('deviceCard.connect') }}</button>
  </article>
</template>

<style scoped>
.device-card {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 18px 20px;
}

.device-card:hover {
  border-color: #d0d5dd;
  box-shadow: var(--shadow);
}

.device-icon {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  border-radius: 12px;
  background: var(--primary-soft);
  color: var(--primary-hover);
  font-size: 20px;
  font-weight: 700;
}

.device-info {
  min-width: 0;
  flex: 1;
}

.device-name {
  display: flex;
  align-items: center;
  gap: 10px;
}

.device-name strong {
  overflow: hidden;
  font-size: 15px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.device-info p {
  margin: 6px 0 0;
  color: var(--text-muted);
  font-size: 12px;
}

.device-note {
  margin-top: 6px;
  max-width: 260px;
  padding: 4px 8px;
  font-size: 12px;
}

.capability {
  padding: 3px 8px;
  border: 1px solid var(--border);
  background: var(--surface-soft);
  border-radius: 999px;
  color: var(--text-muted);
  font-size: 11px;
  white-space: nowrap;
}

.capability-warn {
  border-color: #fde4c3;
  background: #fff8ef;
  color: var(--warning, #d97706);
}
</style>
