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

/* 墨灵 2.0：分区标题带强调条，降低分隔线噪声 */
.settings-section-title {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  border-bottom: none;
  padding-bottom: 0;
}
.settings-section-title::before {
  content: '';
  width: 3px;
  height: 14px;
  border-radius: var(--ink-radius-pill);
  background: var(--ink-accent);
  flex: none;
}
</style>
