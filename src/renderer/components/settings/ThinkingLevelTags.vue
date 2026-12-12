<!-- 思考变体标签（单一实现，两种用法）：
     - readonly（供应商/模型页）：只**展示**该模型支持哪些变体，全部描边、无选中态、不可点击；
     - 可交互（模型绑定页）：标签即选项，当前选中的高亮、点击即选该代理的默认变体。
     能力不可知（模型未声明档位表）时退化为单枚说明标签，不提供伪选项。
     选项与档位真值同源：@shared/model-thinking（禁止在组件内自写档位判断）。 -->
<template>
  <div
    v-if="levels"
    class="thinking-tags"
    :role="readonly ? 'group' : 'radiogroup'"
    :aria-label="UI.thinkingLabel"
    @keydown="handleGroupKeydown"
  >
    <template v-if="readonly">
      <!-- 只读 = 能力徽标，不是禁用的单选钮：用 span 呈现，读屏不会把整组读成「可选项全禁用」 -->
      <span v-for="option in options" :key="option.value" class="thinking-tag muted" :title="option.title">{{ option.label }}</span>
    </template>
    <template v-else>
      <button
        v-for="(option, index) in options"
        :key="option.value"
        type="button"
        class="thinking-tag"
        :class="{ active: option.value === effective, muted: option.value !== effective }"
        :disabled="disabled"
        role="radio"
        :aria-checked="option.value === effective"
        :tabindex="isTabStop(option.value, index) ? 0 : -1"
        :title="option.title"
        @click="select(option.value)"
      >{{ option.label }}</button>
    </template>
  </div>
  <span v-else class="thinking-tag muted" :title="UI.thinkingNoLevels">{{ UI.thinkingNoLevels }}</span>
</template>

<script setup lang="ts">
import { computed, nextTick } from 'vue'
import { C } from '@shared/app-config'
import { THINKING_AUTO, normalizeThinkingPreference, resolveThinkingLevel, thinkingCapabilityOf } from '@shared/model-thinking'
import { radiogroupNextIndex } from '../../utils/radiogroup-nav'

interface Props {
  /** 生效模型（决定可选变体集合；缺省时只给「默认」） */
  model?: { reasoningEfforts?: Record<string, string | null> } | null
  /** 当前偏好（pi-ai 档位 id / 'auto' / 'off'；undefined = 跟随模型默认） */
  value?: string | null
  /** 目录声明的默认档（resolveModelInfo.defaultEffort）：仅用于「默认」的 title 说明 */
  defaultEffort?: string
  disabled?: boolean
  /** 只读展示（供应商/模型页）：只列能力，无选中态、不可点击；选择动作归模型绑定页 */
  readonly?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  model: null,
  value: undefined,
  defaultEffort: undefined,
  disabled: false,
  readonly: false,
})

const emit = defineEmits<{ 'update:value': [value: string] }>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui

function levelLabel(level: string): string {
  if (level === 'off') return UI.thinkingOff
  return UI.thinkingLevelNames[level] ?? level
}

const levels = computed(() => thinkingCapabilityOf(props.model ?? undefined)?.levels)

const effective = computed(() => {
  const list = levels.value
  if (!list) return THINKING_AUTO as string
  const preference = normalizeThinkingPreference(props.value ?? THINKING_AUTO)
  const resolved = resolveThinkingLevel({ levels: list, defaultEffort: props.defaultEffort, sessionPreference: preference })
  return resolved.degradedFrom === undefined ? preference : (resolved.effort ?? THINKING_AUTO)
})

const options = computed(() => {
  const list = levels.value ?? []
  return [
    { value: THINKING_AUTO as string, label: UI.thinkingAuto, title: UI.thinkingAutoHint },
    ...list.map(level => ({
      value: level,
      label: levelLabel(level),
      title: level === 'off'
        ? UI.thinkingOff
        : `${levelLabel(level)}（${level}）`,
    })),
  ]
})

function select(next: string) {
  if (props.disabled || props.readonly) return
  const normalized = normalizeThinkingPreference(next)
  if (normalized === effective.value) return
  emit('update:value', normalized)
}

/** 单选组唯一 Tab 停点：当前生效档；异常值落到首项 */
function isTabStop(value: string, index: number): boolean {
  const current = options.value.findIndex(option => option.value === effective.value)
  return current >= 0 ? value === effective.value : index === 0
}

/** WAI-ARIA radiogroup 键盘契约：方向键循环换选并带走焦点 */
function handleGroupKeydown(event: KeyboardEvent): void {
  if (props.readonly || props.disabled) return
  const list = options.value
  const next = radiogroupNextIndex(event.key, list.length, list.findIndex(option => option.value === effective.value))
  if (next === null) return
  event.preventDefault()
  const target = list[next]
  if (!target) return
  select(target.value)
  const root = event.currentTarget as HTMLElement | null
  void nextTick(() => root?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus())
}
</script>

<style scoped>
.thinking-tags {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
/* 变体标签：未选中描边、选中实底；尺寸与模型卡既有徽标同一档（18px 行高） */
.thinking-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 var(--ink-sp-2);
  border: 1px solid var(--ink-border-light);
  border-radius: var(--ink-radius-pill);
  background: transparent;
  color: var(--ink-text-sub);
  font: inherit;
  font-size: var(--ink-fs-xs);
  line-height: 1;
  cursor: pointer;
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
}
.thinking-tag:hover:not(:disabled) {
  border-color: var(--ink-accent-line);
  color: var(--ink-text);
}
.thinking-tag.active {
  border-color: var(--ink-primary);
  background: var(--ink-primary);
  color: var(--ink-on-primary);
}
.thinking-tag:disabled {
  opacity: 0.6;
  cursor: default;
}
/* 能力不可知：单枚说明标签（非交互），与可点选变体视觉区分 */
.thinking-tag.muted {
  cursor: default;
  opacity: 0.75;
  border-style: dashed;
}
.thinking-tag.muted:hover {
  border-color: var(--ink-border-light);
  color: var(--ink-text-sub);
}
</style>
