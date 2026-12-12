<template>
  <!-- 深度思考折叠卡片（dsh-web ReasoningRow + DisclosureRow 范式）：
       折叠态 = 单行披露行（标题 + 状态徽标 + 分隔点 + 单行截断摘要），
       展开态 = 披露行 + 缩进正文；整行点击切换。
       running：徽标「思考中…」+ 摘要尾随最新行 + 行内扫光；settled：徽标「已完成」+ 首行摘要。 -->
  <div
    class="reasoning-row agent-card"
    :data-state="running ? 'running' : 'ok'"
  >
    <button
      type="button"
      class="disclosure-row"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="disclosure-chevron" aria-hidden="true">&#8250;</span>
      <span class="disclosure-title">深度思考</span>
      <span class="think-state" :class="running ? 'running' : 'done'">
        {{ running ? '思考中…' : '已完成' }}
      </span>
      <template v-if="!expanded && summary">
        <span class="disclosure-sep" aria-hidden="true" />
        <span ref="summaryRef" class="disclosure-summary" :data-follow-end="running || undefined">{{ summary }}</span>
      </template>
    </button>
    <div v-if="expanded" class="think-body">{{ bodyText }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { thinkSummary } from '../../../utils/chat-cards'
import { truncateTail } from '../../../utils/text-truncate'
import { C } from '@shared/app-config'
import type { ReasoningCard } from '@shared/types'

const props = defineProps<{ reasoning: ReasoningCard }>()

const expanded = ref(false)
const summaryRef = ref<HTMLSpanElement>()
const running = computed(() => props.reasoning.loading)

// 折叠摘要：running 跟随尾部（clip），settled 回首行（ellipsis）
const summary = computed(() => thinkSummary(props.reasoning.content, running.value))

// 展开正文的流式尾部窗口：长思考内容可达数百 KB，全量渲染会让每次 delta 触发大块 pre-wrap 重排；
// running 时只渲染最近 limits.streamingTailMaxChars 字符，settled 后恢复全文。
// 截断窗口常量来自 defaults/constants.json（C()）、代理对回退经 utils/text-truncate 单一实现（truncateTail）
const bodyText = computed(() => {
  const content = props.reasoning.content
  return running.value ? truncateTail(content, C().limits.streamingTailMaxChars) : content
})

// running 摘要滚动到行尾（dsh-web follow-end 语义）
watch(summary, async () => {
  if (!running.value || expanded.value) return
  await nextTick()
  const el = summaryRef.value
  if (el) el.scrollLeft = el.scrollWidth - el.clientWidth
})

// running 结束后摘要切换为首行（ellipsis 模式），复位滚动位置避免停留在旧尾随位置
watch(running, async (isActive) => {
  if (isActive || expanded.value) return
  await nextTick()
  const el = summaryRef.value
  if (el) el.scrollLeft = 0
})
</script>

<style scoped>
.reasoning-row { display: flex; flex-direction: column; }
/* 状态徽标：running 橙色、settled 绿色（dsh-web 无徽标，此处为执行中的显著标记扩展） */
.think-state {
  flex: 0 0 auto;
  padding: 0 var(--ink-sp-1);
  border-radius: var(--ink-radius-pill);
  font-size: var(--ink-fs-micro);
  white-space: nowrap;
}
.think-state.running { color: var(--ink-accent); background: var(--ink-accent-soft); }
.think-state.done { color: var(--ink-success); background: var(--ink-surface-success); }
</style>
