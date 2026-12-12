<template>
  <section class="settings-section">
    <h3 class="settings-section-title" :title="title">{{ title }}</h3>
    <div class="settings-section-content">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
interface Props {
  title: string
}

defineProps<Props>()
</script>

<style scoped>
.settings-section {
  margin-bottom: var(--ink-sp-7);
}
/* 层级：页面标题（SettingsHeader 20px）> 分区标题 16px > 面板内子标题 14px，分隔线用浅色避免与页头分隔线同权重 */
.settings-section-title {
  font-size: var(--ink-fs-xl);
  font-weight: 600;
  color: var(--ink-text);
  margin-bottom: var(--ink-sp-4);
  padding-bottom: var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border-light);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
