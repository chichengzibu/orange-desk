<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { AppInfo } from '../../preload/index'
import { t } from '@/i18n'
import logoUrl from '../assets/logo.png'

const api = window.orangedesk
const info = ref<AppInfo | null>(null)

onMounted(async () => {
  info.value = await api.app.getInfo()
})
</script>

<template>
  <div class="page about-page">
    <div class="hero card">
      <img class="logo" :src="logoUrl" alt="Orange Desk" draggable="false" />
      <h1>Orange Desk</h1>
      <p>{{ t('about.tagline') }}</p>
      <span class="version">v{{ info?.version ?? '—' }}</span>
    </div>

    <section class="card section">
      <h2>{{ t('about.sectionDesign') }}</h2>
      <ul>
        <li>{{ t('about.designP2p') }}</li>
        <li>{{ t('about.designPairing') }}</li>
        <li>{{ t('about.designModular') }}</li>
      </ul>
    </section>

    <section class="card section">
      <h2>{{ t('about.sectionInfo') }}</h2>
      <dl>
        <dt>{{ t('about.license') }}</dt>
        <dd>{{ info?.license ?? '—' }}</dd>
        <dt>{{ t('about.source') }}</dt>
        <dd>
          <button class="link" @click="api.shell.openExternal(info?.repository ?? '')">
            {{ info?.repository ?? '—' }}
          </button>
        </dd>
      </dl>
    </section>
  </div>
</template>

<style scoped>
.about-page {
  max-width: 820px;
}

.hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 44px 24px;
  margin-bottom: 16px;
  text-align: center;
}

.logo {
  width: 64px;
  height: 64px;
  margin-bottom: 16px;
  image-rendering: pixelated;
}

.hero h1 {
  margin: 0;
  font-size: 26px;
}

.hero p {
  margin: 8px 0 18px;
  color: var(--text-muted);
}

.version {
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--primary-soft);
  color: var(--primary-hover);
  font-family: Consolas, monospace;
  font-size: 12px;
}

.section {
  margin-bottom: 16px;
  padding: 22px 24px;
}

.section h2 {
  margin: 0 0 16px;
  font-size: 16px;
}

ul {
  margin: 0;
  padding-left: 20px;
  color: var(--text-muted);
  line-height: 2;
}

dl {
  display: grid;
  grid-template-columns: 90px 1fr;
  gap: 10px 16px;
  margin: 0;
}

dt {
  color: var(--text-muted);
}

dd {
  margin: 0;
}

.link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary-hover);
  text-decoration: underline;
}
</style>
