<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    label: string
    tone?: 'success' | 'muted' | 'warning' | 'danger'
  }>(),
  { tone: 'muted' },
)

const toneClass = computed(() => `badge badge-${props.tone}`)
</script>

<template>
  <span :class="toneClass">
    <i class="dot" />
    {{ label }}
  </span>
</template>

<style scoped>
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  background: #f3f4f6;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.badge-success {
  background: #ecfdf3;
  color: var(--success);
}

.badge-warning {
  background: #fff7ed;
  color: #c2410c;
}

.badge-danger {
  background: #fef2f2;
  color: var(--danger);
}
</style>
