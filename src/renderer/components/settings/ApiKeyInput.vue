<template>
  <div class="api-key-input">
    <n-input
      :value="modelValue"
      type="password"
      show-password-on="click"
      :placeholder="placeholder"
      :input-props="{ autocomplete: 'new-password' }"
      @update:value="handleInput"
    />
    <n-tag v-if="hasKey" size="small" type="success">已配置</n-tag>
    <n-tag v-else size="small" type="warning">未配置</n-tag>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { C } from '@shared/app-config'

interface Props {
  modelValue: string
  hasKey?: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

// 占位两态均走常量（真源 defaults/constants.json）：已有 Key 时 settings.ui.apiKeyKeepPlaceholder（留空 = 不修改）；
// 未配置时 settings.form.apiKeyRequired（'请输入 API Key'，与校验消息同键）
const placeholder = computed(() => props.hasKey ? C().settings.ui.apiKeyKeepPlaceholder : C().settings.form.apiKeyRequired)

function handleInput(val: string) {
  emit('update:modelValue', val)
}
</script>

<style scoped>
.api-key-input {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
}
</style>
