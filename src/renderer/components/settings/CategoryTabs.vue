<template>
  <div class="category-tabs" role="tablist" aria-label="分类">
    <button
      v-for="tab in tabs"
      :key="tab.id"
      type="button"
      role="tab"
      class="category-tab"
      :class="{ 'category-tab-active': tab.id === modelValue }"
      :aria-selected="tab.id === modelValue"
      :data-testid="`${testIdPrefix}-tab-${tab.id}`"
      @click="emit('update:modelValue', tab.id)"
    >
      {{ tab.label }}
    </button>
  </div>
</template>

<script setup lang="ts">
interface CategoryTabItem {
  id: string
  label: string
}

defineProps<{
  modelValue: string
  tabs: readonly CategoryTabItem[]
  testIdPrefix: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()
</script>

<style scoped>
.category-tabs {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  flex-wrap: wrap;
  padding-bottom: var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border-light);
}
.category-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-text-sub);
  font: inherit;
  font-size: var(--ink-fs-sm);
  line-height: 1.4;
  padding: 6px 12px;
  border-radius: var(--ink-radius-pill);
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--ink-duration-fast) var(--ink-ease-out),
    background-color var(--ink-duration-fast) var(--ink-ease-out),
    border-color var(--ink-duration-fast) var(--ink-ease-out);
}
.category-tab:hover {
  color: var(--ink-text);
  background: var(--ink-surface-hover);
}
.category-tab:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--ink-focus-ring);
}
.category-tab-active {
  color: var(--ink-accent);
  font-weight: 600;
  background: var(--ink-surface-tint);
  border-color: color-mix(in srgb, var(--ink-accent) 26%, transparent);
}
.category-tab-active:hover {
  color: var(--ink-accent);
  background: var(--ink-surface-tint);
}
</style>
