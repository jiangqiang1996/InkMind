<template>
  <div class="session-model-row">
    <span class="session-model-label">模型</span>
    <n-select
      :value="displayValue"
      :options="selectOptions"
      :disabled="disabled"
      :loading="loading"
      :clearable="props.value !== null"
      size="small"
      class="session-model-select"
      placeholder="使用默认模型"
      @update:value="handleChange"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SessionModelOption } from '../../utils/session-model'

interface Props {
  /** 当前会话临时覆盖（完整引用）；null = 未切换，显示生效模型但请求仍走绑定跟随 */
  value: string | null
  /** 生效模型完整引用（预览推导且落在选项内才有值）；value 为 null 时用于展示 */
  effectiveValue?: string | null
  options: SessionModelOption[]
  disabled?: boolean
  loading?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
  loading: false,
})

const emit = defineEmits<{
  'update:value': [value: string | null]
}>()

/** 转发为下拉原生形状（与 AgentSelector/BindingPanel 的 computed 推导口径一致） */
const selectOptions = computed(() => props.options.map(option => ({ label: option.label, value: option.value })))
/** 展示值：未手动切换时直接选中生效模型；底层的 null 跟随语义不变 */
const displayValue = computed(() => props.value ?? props.effectiveValue ?? null)

function handleChange(next: string | null) {
  // 比较「当前显示值」而非底层 value：未手动切换时显示的是生效模型（value=null），
  // 重选该模型不应把它钉成会话显式覆盖（否则后续默认模型变更不再影响本会话）。
  const current = props.value ?? props.effectiveValue ?? null
  if ((next ?? null) === current) return
  emit('update:value', next ?? null)
}
</script>

<style scoped>
.session-model-row {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  margin: var(--ink-sp-1) 0;
}
.session-model-label {
  flex: none;
  font-size: var(--ink-fs-xs);
  color: var(--ink-text-sub);
}
.session-model-select {
  flex: 1 1 auto;
  min-width: 0;
}
</style>
