<template>
  <header class="settings-header">
    <h1 class="settings-header-title">{{ C().settings.ui.headerTitle }}</h1>
    <p v-if="subtitle" class="settings-header-subtitle">{{ subtitle }}</p>
  </header>
</template>

<script setup lang="ts">
import { C } from '@shared/app-config'

defineProps<{
  subtitle?: string
}>()
</script>

<style scoped>
.settings-header {
  padding: var(--ink-sp-2) 0 var(--ink-sp-3);
}
.settings-header-title {
  font-size: var(--ink-fs-title);
  font-weight: 600;
  color: var(--ink-text);
  margin: 0;
  line-height: 1.4;
  white-space: nowrap;
}
/* 副标题为整句说明：12px 偏小，13px（fs-base）与正文同档保证可读 */
.settings-header-subtitle {
  font-size: var(--ink-fs-base);
  color: var(--ink-text-sub);
  margin: var(--ink-sp-0) 0 0;
  line-height: 1.5;
}

</style>
