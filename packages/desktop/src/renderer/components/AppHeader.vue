<script setup lang="ts">
import { useRoute, useRouter } from 'vue-router'
import { useDeviceStore } from '@/stores/device'
import StatusBadge from './StatusBadge.vue'
import { t } from '@/i18n'
import logoUrl from '../assets/logo.png'

const router = useRouter()
const route = useRoute()
const deviceStore = useDeviceStore()
const api = window.orangedesk

const tabs = [
  { path: '/', labelKey: 'header.tab.devices' },
  { path: '/session', labelKey: 'header.tab.session' },
  { path: '/settings', labelKey: 'header.tab.settings' },
  { path: '/about', labelKey: 'header.tab.about' },
] as const

const statusTextKey = {
  connected: 'header.statusConnected',
  connecting: 'header.statusConnecting',
  disconnected: 'header.statusDisconnected',
} as const

const statusTone = {
  connected: 'success',
  connecting: 'warning',
  disconnected: 'danger',
} as const
</script>

<template>
  <header class="header">
    <div class="brand" @click="router.push('/')">
      <img class="logo" :src="logoUrl" alt="Orange Desk" draggable="false" />
      <strong>Orange Desk</strong>
      <span class="edition">{{ t('header.edition') }}</span>
    </div>

    <nav class="tabs">
      <button
        v-for="tab in tabs"
        :key="tab.path"
        class="tab"
        :class="{ active: route.path === tab.path }"
        @click="router.push(tab.path)"
      >
        {{ t(tab.labelKey) }}
      </button>
    </nav>

    <div class="header-right">
      <StatusBadge :label="t(statusTextKey[deviceStore.status])" :tone="statusTone[deviceStore.status]" />
      <div class="window-controls">
        <button :title="t('header.minimize')" @click="api.window.minimize()">−</button>
        <button :title="t('header.maximize')" @click="api.window.toggleMaximize()">□</button>
        <button class="close" :title="t('header.close')" @click="api.window.close()">×</button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.header {
  display: flex;
  align-items: center;
  gap: 28px;
  height: 56px;
  min-height: 56px;
  padding: 0 8px 0 20px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  -webkit-app-region: drag;
  user-select: none;
}

.brand,
.tabs,
.header-right,
.window-controls {
  display: flex;
  align-items: center;
}

.brand {
  gap: 9px;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

/* 左上角品牌标：与窗口/任务栏/托盘同一枚像素橘子 */
.logo {
  width: 22px;
  height: 22px;
  image-rendering: pixelated;
  -webkit-user-drag: none;
}

.brand strong {
  font-size: 15px;
}

.edition {
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--primary-soft);
  color: var(--primary-hover);
  font-size: 11px;
}

.tabs {
  gap: 4px;
  height: 100%;
  -webkit-app-region: no-drag;
}

.tab {
  height: 100%;
  padding: 0 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-muted);
}

.tab:hover {
  color: var(--text);
}

.tab.active {
  border-bottom-color: var(--primary);
  color: var(--primary-hover);
  font-weight: 600;
}

.header-right {
  gap: 14px;
  margin-left: auto;
  -webkit-app-region: no-drag;
}

.window-controls button {
  width: 34px;
  height: 34px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: 18px;
  line-height: 1;
}

.window-controls button:hover {
  background: #f3f4f6;
  color: var(--text);
}

.window-controls .close:hover {
  background: #fee2e2;
  color: var(--danger);
}
</style>
