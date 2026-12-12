<template>
  <div class="loading-skeleton" role="status" aria-live="polite" :aria-label="label">
    <div v-for="index in 4" :key="index" class="loading-skeleton-card" />
  </div>
</template>

<script setup lang="ts">
/** 无障碍加载提示：组件通用，文案由使用方按需覆盖 */
withDefaults(defineProps<{ label?: string }>(), {
  label: '正在加载',
})
</script>

<style scoped>
.loading-skeleton {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  /* 与 NovelList 同槽位（NovelListView 列表区）：页面 padding ≥32px 设计硬约束同口径取
     sp-8=40px，消除骨架期→列表切换的水平内边距跳动；
     layout-assertions e2e 只断言 .novel-list（加载完成态），骨架期无自动化覆盖，此处注释钉住 */
  gap: var(--ink-sp-6);
  padding: var(--ink-sp-8);
}
.loading-skeleton-card {
  height: 148px;
  border-radius: var(--ink-radius-lg);
  border: 1px solid var(--ink-line);
  background: linear-gradient(100deg, var(--ink-fill) 30%, color-mix(in srgb, var(--ink-surface-card) 78%, var(--ink-fill)) 50%, var(--ink-fill) 70%);
  background-size: 220% 100%;
  animation: ink-shimmer 1.5s infinite;
}
</style>
