<template>
  <div class="settings-empty">
    <n-empty :description="description">
      <template #extra>
        <slot />
      </template>
    </n-empty>
  </div>
</template>

<script setup lang="ts">
import { C } from '@shared/app-config'

interface Props {
  description?: string
}

withDefaults(defineProps<Props>(), {
  // 缺省文案真源 defaults/constants.json settings.ui.emptyNoData
  description: () => C().settings.ui.emptyNoData
})
</script>

<style scoped>
.settings-empty {
  padding: var(--ink-sp-8);
  text-align: center;
}
:deep(.n-empty__description) {
  color: var(--ink-text-sub);
}
</style>
