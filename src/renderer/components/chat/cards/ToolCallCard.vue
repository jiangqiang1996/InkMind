<template>
  <!-- dsh-web ToolRow 范式：24px 单行披露行（图标+标题+分隔点+单行摘要），
       整行点击展开；有输出才可展开，展开后为 IN/OUT 卡（150px 内部滚动）。
       错误行折叠摘要 = 失败首行（error 色）；running 态整行扫光。 -->
  <div class="tool-row" :data-state="model.state">
    <span class="visually-hidden">{{ stateText }}</span>
    <button
      type="button"
      class="disclosure-row"
      :class="{ 'is-disabled': !model.output }"
      :aria-expanded="expanded"
      :aria-disabled="!model.output"
      @click="toggle"
    >
      <span class="disclosure-chevron" aria-hidden="true">&#8250;</span>
      <span class="disclosure-title" :class="{ 'text-shimmer': model.state === 'running' }">{{ model.title }}</span>
      <template v-if="!expanded && (model.summary || failureLine)">
        <span class="disclosure-sep" aria-hidden="true" />
        <span class="disclosure-summary" :class="{ failed: model.state === 'error' }">
          <span class="disclosure-summary-text" :class="{ 'text-shimmer': model.state === 'running' }">{{ failureLine ?? model.summary }}</span>
        </span>
      </template>
    </button>
    <div v-if="expanded" class="tool-body-wrap">
      <div class="io-card">
        <div v-if="model.summary" class="io-section">
          <span class="io-label">IN</span>
          <span class="io-text">{{ model.summary }}</span>
        </div>
        <div v-if="model.summary" class="io-divider" aria-hidden="true" />
        <!-- out-wrap 不滚动（滚动在内部 .io-section）：复制按钮绝对定位于 wrap，长输出下滚时钉住角落不随内容滚出视野 -->
        <div class="out-wrap">
          <div class="io-section out">
            <span class="io-label">OUT</span>
            <span class="io-text" :data-error="model.state === 'error' || undefined">{{ model.output }}</span>
          </div>
          <!-- 一键复制工具输出：展开即有输出（toggle 无输出不展开），hover 显现 -->
          <button type="button" class="out-copy-btn" title="复制输出" @click="handleCopyOutput">复制</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { discreteMessage } from '../../../composables/discrete'
import { copyTextToClipboard } from '../../../utils/clipboard'
import { toolRowModel, type ToolRowModel } from '../../../utils/chat-cards'
import { C } from '@shared/app-config'
import type { ToolEventSummary } from '@shared/types'

const props = defineProps<{ tool: ToolEventSummary }>()

const expanded = ref(false)
const model = computed<ToolRowModel>(() => toolRowModel({
  tool: props.tool.tool,
  loading: props.tool.loading,
  success: props.tool.success,
  paramsSummary: props.tool.paramsSummary,
  resultSummary: props.tool.resultSummary,
}))

/** 有输出才可展开；无输出行点击静默返回（配合 aria-disabled 与视觉禁用样式）。
 *  output 来源 ToolEventSummary.resultSummary 在归约层只赋值从不删除，expanded 为真期间
 *  output 不可能消失——模板内无需重复防御 */
function toggle() {
  if (!model.value.output) return
  expanded.value = !expanded.value
}

/** 复制 OUT 区工具输出文本（对齐 EditorLayout 复制路径惯例：clipboard + 成功/失败离散提示） */
async function handleCopyOutput() {
  const ui = C().ui.chatMessageActions
  const outcome = await copyTextToClipboard(model.value.output ?? '')
  if (outcome === 'ok') discreteMessage.success(ui.copyDone)
  else if (outcome === 'failed') discreteMessage.warning(ui.copyFailed)
}

// dsh-web：错误行折叠摘要 = 失败输出首行
const failureLine = computed(() => model.value.state === 'error' ? model.value.errorSummary : null)

const stateText = computed(() => {
  switch (model.value.state) {
    case 'running': return '执行中'
    case 'error': return '失败'
    default: return '成功'
  }
})
</script>

<style scoped>
.tool-row { display: flex; flex-direction: column; }
/* 披露行骨架与 IN/OUT 卡样式（disclosure、io、tool-body-wrap 系列类名）由 chat-cards.css 全局提供（main.ts 引入） */
/* 无输出行不可展开：降低不透明度提示禁用态（aria-disabled 不阻止激活，需视觉配合） */
.disclosure-row.is-disabled { opacity: 0.6; cursor: default; }
.out-wrap { position: relative; }
.out-copy-btn { position: absolute; top: var(--ink-sp-0); right: var(--ink-sp-0); padding: 0 var(--ink-sp-1); border: 0; border-radius: var(--ink-radius-xs); background: transparent; color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); opacity: 0; transition: opacity var(--ink-duration-fast) var(--ink-ease-out); }
.out-wrap:hover .out-copy-btn, .out-wrap:focus-within .out-copy-btn { opacity: 1; }
.out-copy-btn:hover { color: var(--ink-accent); }
</style>
