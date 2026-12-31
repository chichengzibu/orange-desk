<script setup lang="ts">
import { computed, onMounted } from 'vue'
import AppHeader from './components/AppHeader.vue'
import { useDeviceStore } from './stores/device'
import { useSessionStore } from './stores/session'
import { useSettingsStore } from './stores/settings'
import { resolvedLocale, syncLocaleToMain, t } from '@/i18n'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import en from 'element-plus/es/locale/lang/en'

const elementLocale = computed(() => (resolvedLocale.value === 'zh-CN' ? zhCn : en))

const deviceStore = useDeviceStore()
const sessionStore = useSessionStore()
const settingsStore = useSettingsStore()

const controllerName = computed(() => {
  const request = sessionStore.incoming
  if (!request) return ''
  return deviceStore.findDevice(request.controllerId)?.name ?? t('common.unknownDevice')
})

onMounted(() => {
  // 主进程每次冷启动后需要重新拿到用户保存的语言设置。
  syncLocaleToMain()
  // 自动信令模式：订阅主进程内嵌信令的选举结果，地址变化时跟随切换。
  settingsStore.initAutoSignaling()
  sessionStore.attachHandlers()
  void deviceStore.start()
})
</script>

<template>
  <el-config-provider :locale="elementLocale">
  <div class="app-shell">
    <AppHeader />
    <main class="app-main">
      <RouterView />
    </main>

    <div v-if="sessionStore.incoming" class="overlay">
      <section class="dialog card">
        <h2>{{ t('incoming.title') }}</h2>
        <p>{{ t('incoming.body', { name: controllerName }) }}</p>
        <p class="code mono">{{ sessionStore.incoming.pairingCode }}</p>
        <div class="actions">
          <button class="btn" @click="sessionStore.rejectInvite()">{{ t('incoming.reject') }}</button>
          <button class="btn btn-primary" @click="sessionStore.acceptInvite()">{{ t('incoming.allow') }}</button>
        </div>
      </section>
    </div>

    <div v-if="sessionStore.error" class="toast" role="alert">
      <span>{{ sessionStore.error }}</span>
      <button @click="sessionStore.dismissError()">×</button>
    </div>

    <div v-if="deviceStore.wakeNotice" class="notice" role="status">
      <span>{{ deviceStore.wakeNotice }}</span>
    </div>
  </div>
  </el-config-provider>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 20;
  display: grid;
  place-items: center;
  background: rgba(15, 23, 42, 0.32);
}

.dialog {
  width: 420px;
  padding: 26px;
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.dialog h2 {
  margin: 0 0 12px;
  font-size: 18px;
}

.dialog p {
  margin: 0 0 10px;
  color: var(--text-muted);
  line-height: 1.7;
}

.dialog .code {
  padding: 14px;
  border-radius: 8px;
  background: var(--primary-soft);
  color: var(--primary-hover);
  font-size: 24px;
  text-align: center;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}

.toast {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 18px;
  max-width: 420px;
  padding: 12px 14px;
  border: 1px solid #fecaca;
  border-radius: 10px;
  background: #fff5f5;
  color: var(--danger);
  box-shadow: var(--shadow-lg);
}

.toast button {
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 18px;
}

.notice {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 30;
  display: flex;
  align-items: center;
  max-width: 420px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface, #fff);
  color: var(--text);
  box-shadow: var(--shadow-lg);
}
</style>
