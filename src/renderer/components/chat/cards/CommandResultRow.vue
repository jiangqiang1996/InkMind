<!-- 斜杠命令结果行（复刻官方 GenericCommandCard + CommandStatusRow）：
     24px 披露行（图标/命令名 + 2×2 分隔点 + 单行摘要），多行输出点击行展开正文；
     失败状态摘要与正文用错误色。 -->
<template>
  <div class="command-row" :data-state="state" :data-command-name="name">
    <span class="visually-hidden">{{ stateLabel }}</span>
    <button
      type="button"
      class="disclosure-row command-disclosure"
      :class="{ 'is-disabled': !expandable }"
      :aria-expanded="expandable && expanded"
      :aria-disabled="!expandable"
      :title="output"
      @click="toggle"
    >
      <span class="disclosure-chevron" aria-hidden="true">&#8250;</span>
      <span class="disclosure-title command-title">{{ name }}</span>
      <span class="disclosure-sep" aria-hidden="true" />
      <span class="disclosure-summary" :class="{ failed: !ok }">{{ summary }}</span>
    </button>
    <pre v-if="expandable && expanded" class="command-body" :data-error="!ok || undefined">{{ output }}</pre>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { C } from '@shared/app-config'

const props = defineProps<{
  name: string
  output: string
  ok: boolean
}>()

const UI = C().uiMessages
const expanded = ref(false)
const expandable = computed(() => props.output.includes('\n'))
const state = computed(() => (props.ok ? 'ok' : 'error'))
const stateLabel = computed(() => (props.ok ? UI.commandDone : UI.commandFailed))
const summary = computed(() => props.output.trim() || stateLabel.value)

function toggle(): void {
  if (!expandable.value) return
  expanded.value = !expanded.value
}
</script>

<style scoped>
.command-row { display: flex; flex-direction: column; min-width: 0; }
.command-disclosure { min-height: 28px; padding: 2px 4px; }
.command-disclosure.is-disabled { cursor: default; opacity: 0.85; }
.command-disclosure.is-disabled:hover { background: transparent; }
.command-title { color: var(--ink-text); }
.command-body {
  max-height: 260px;
  margin: 4px 0 4px 22px;
  padding: 12px 16px;
  overflow: auto;
  border: 0.5px solid var(--ink-line);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-surface-code);
  color: var(--ink-text);
  font: var(--ink-fs-xs)/1.55 var(--ink-font-mono);
  white-space: pre-wrap;
  word-break: break-word;
}
.command-body[data-error] { color: var(--ink-error); }
</style>
