<template>
  <!-- 深度思考披露行（对齐 DeepSeek Harness ui-chat ReasoningRow.tsx）：
       24px 单行 [思考图标→悬停变箭头] + 标题「思考」+ 预览摘要；无状态徽标、无卡片盒。
       running 时摘要取最近已完成段落首行（未换行的单行不出预览）；settled 取首行。
       展开正文使用紧凑 Markdown（Harness ReasoningRow compact body）。 -->
  <div
    v-if="displayText.trim()"
    class="reasoning-row"
    :data-state="running ? 'running' : 'ok'"
    :data-expanded="expanded || undefined"
    :data-preview="showPreview || undefined"
  >
    <!-- Harness ReasoningRow：running 时向辅助技术播报运行状态（行内文案为「运行中」） -->
    <span v-if="running" class="visually-hidden">运行中</span>
    <button
      type="button"
      class="disclosure-row reasoning-row-header"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="disclosure-leading" aria-hidden="true">
        <Bulb class="leading-icon" :size="14" />
        <ChevronDown v-if="!expanded" class="leading-chevron" :size="14" />
        <ChevronUp v-else class="leading-chevron" :size="14" />
      </span>
      <span class="disclosure-title" :class="{ 'text-shimmer': running }">思考</span>
      <template v-if="showPreview">
        <span class="disclosure-sep" aria-hidden="true" />
        <span class="disclosure-summary" :data-streaming="running || undefined">
          <span class="disclosure-summary-text" :class="{ 'text-shimmer': running }">{{ summary }}</span>
        </span>
      </template>
    </button>
    <div v-if="expanded" class="think-body">
      <MarkdownSegment compact :text="displayText" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bulb, ChevronDown, ChevronUp } from '@vicons/tabler'
import { reasoningDisplayText, thinkSummary } from '../../../utils/chat-cards'
import MarkdownSegment from '../MarkdownSegment.vue'
import type { ReasoningCard } from '@shared/types'

const props = defineProps<{ reasoning: ReasoningCard }>()

const expanded = ref(false)
const running = computed(() => props.reasoning.loading)
const displayText = computed(() => reasoningDisplayText(props.reasoning.content))
// Harness ReasoningRow：摘要移除 ** 标记
const summary = computed(() => thinkSummary(displayText.value, running.value).replaceAll('**', ''))
// 桌面端 standard 策略 settledReasoningPreview=true：折叠态有摘要即内联预览
const showPreview = computed(() => !expanded.value && summary.value !== '')
</script>

<style scoped>
.reasoning-row { display: flex; flex-direction: column; min-width: 0; }
/* Harness .root:not([data-expanded])：折叠态固定 24px，contain 隔离布局与尺寸计算 */
.reasoning-row:not([data-expanded]) { contain: size layout; height: 24px; overflow: hidden; }
.reasoning-row-header { overflow: hidden; }
/* Harness ReasoningRow.module.css：展开头吸顶，折叠正文随组内滚动可达 */
.reasoning-row[data-expanded] .reasoning-row-header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ink-panel-sub-solid);
}
/* 折叠态无预览时隐藏分隔点与摘要（showPreview 已保证不渲染，保留结构约束） */
.think-body {
  /* Harness：标题起点 = leading 16px + gap 6px = 22px 缩进 */
  padding: 4px 0 4px 22px;
  min-width: 0;
}
</style>
