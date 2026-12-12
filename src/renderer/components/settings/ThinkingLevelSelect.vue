<!-- 思考档位选择器（单一实现，三处复用：绑定面板默认档 / 供应商卡逐模型档位 / 对话输入区会话临时档）。
     选项全部由模型的目录能力表（reasoningEfforts）生成，零 model_id 写死；
     能力不可知（模型未声明档位）时只给「默认」并说明，其余情况按目录声明逐档列出。 -->
<template>
  <n-select
    :value="effective.value"
    :options="options"
    :disabled="disabled"
    :loading="loading"
    size="small"
    :title="title"
    :aria-label="UI.thinkingLabel"
    class="thinking-level-select"
    @update:value="handleChange"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SelectOption } from 'naive-ui'
import type { Model } from '@shared/types'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { THINKING_AUTO, thinkingCapabilityOf, normalizeThinkingPreference, resolveThinkingLevel } from '@shared/model-thinking'

interface Props {
  /** 生效模型（决定可选档位集合）；缺省时只给「默认」 */
  model?: Model | { reasoningEfforts?: Record<string, string | null> } | null
  /** 当前偏好（pi-ai 档位 id / 'auto' / 'off'；undefined = 跟随模型默认） */
  value?: string | null
  /** 目录声明的默认档（resolveModelInfo.defaultEffort）：用于「默认」项的说明 */
  defaultEffort?: string
  disabled?: boolean
  loading?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  model: null,
  value: undefined,
  defaultEffort: undefined,
  disabled: false,
  loading: false,
})

const emit = defineEmits<{ 'update:value': [value: string] }>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui

/** 档位中文名（键 = pi-ai 档位 id；未知档位回退原始 id，不丢信息） */
function levelLabel(level: string): string {
  if (level === 'off') return UI.thinkingOff
  return UI.thinkingLevelNames[level] ?? level
}

const capability = computed(() => thinkingCapabilityOf(props.model ?? undefined))

const options = computed<SelectOption[]>(() => {
  const levels = capability.value?.levels ?? []
  const list: SelectOption[] = [{ label: UI.thinkingAuto, value: THINKING_AUTO }]
  for (const level of levels) list.push({ label: levelLabel(level), value: level })
  return list
})

/** 选中值归一到可用集合：目录升级后旧偏好会被钳制并提示（与装配真值表同一钳制函数） */
const effective = computed(() => {
  const levels = capability.value?.levels
  const preference = normalizeThinkingPreference(props.value ?? THINKING_AUTO)
  if (!levels) return { value: THINKING_AUTO as string, degradedFrom: undefined }
  const resolved = resolveThinkingLevel({ levels, defaultEffort: props.defaultEffort, sessionPreference: preference })
  if (resolved.degradedFrom === undefined) return { value: preference, degradedFrom: undefined }
  return { value: resolved.effort ?? THINKING_AUTO, degradedFrom: resolved.degradedFrom }
})

/** 说明文案：能力不可知 / 无关闭档 / 默认档口径 / 偏好已降级 */
const title = computed(() => {
  if (!capability.value) return UI.thinkingNoLevels
  const parts: string[] = [UI.thinkingAutoHint]
  if (!capability.value.levels.includes('off')) parts.push(UI.thinkingCannotDisable)
  if (effective.value.degradedFrom !== undefined) {
    parts.push(replacePlaceholder(UI.thinkingDegraded, '{level}', levelLabel(effective.value.value)))
  }
  return parts.join(' ')
})

function handleChange(next: string) {
  const normalized = normalizeThinkingPreference(next)
  // 与「已落盘偏好」比较而非显示值：降级后显示值可能与偏好不同，用户主动选显示档位时
  // 必须能把偏好固化为该档（否则降级提示永远消不掉）
  if (normalized === normalizeThinkingPreference(props.value ?? THINKING_AUTO)) return
  emit('update:value', normalized)
}
</script>

<style scoped>
.thinking-level-select {
  min-width: 0;
}
</style>
