<template>
  <!-- 上下文压缩检查点（官方 dsh-compaction 的 compaction/summary 投影）：
       一条紧凑的流内提示，告诉用户较早历史已被折叠成摘要——官方事件只进日志，
       宿主不呈现就完全看不出「历史为什么变短了」 -->
  <div class="compaction-card" role="note" :aria-label="ariaLabel" :title="hint">
    <n-icon size="14" class="compaction-icon" aria-hidden="true"><History /></n-icon>
    <span class="compaction-title">{{ title }}</span>
    <span class="compaction-detail">{{ detail }}</span>
    <span v-if="modelLabel" class="compaction-model">{{ modelLabel }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { History } from '@vicons/tabler'
import type { CompactionCard as CompactionCardData } from '@shared/types'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'

const props = defineProps<{ card: CompactionCardData }>()

/** token 数千分位格式化器（模块级单例）：Intl.NumberFormat 构造成本高，逐卡新建不划算 */
const TOKEN_NUMBER_FORMAT = new Intl.NumberFormat('en-US')

const copy = computed(() => C().ui.compactionCard)
const title = computed(() => copy.value.title)
const hint = computed(() => copy.value.hint)
const detail = computed(() => replacePlaceholder(
  replacePlaceholder(
    copy.value.detail,
    '{count}', String(props.card.shadowedCount),
  ),
  '{tokens}', TOKEN_NUMBER_FORMAT.format(Math.max(0, Math.round(props.card.shadowedTokens))),
))
const modelLabel = computed(() => {
  const model = props.card.model.trim()
  return model ? replacePlaceholder(copy.value.modelLabel, '{model}', model) : ''
})
const ariaLabel = computed(() => [title.value, detail.value, modelLabel.value].filter(Boolean).join('，'))
</script>

<style scoped>
/* 流内分隔式提示：上下细线夹一行，视觉上把「压缩点」前后的对话分开，不与消息气泡抢注意力 */
.compaction-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ink-sp-1) var(--ink-sp-2);
  padding: var(--ink-sp-2) 0;
  border-top: 1px dashed var(--ink-line-strong);
  border-bottom: 1px dashed var(--ink-line-strong);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}
.compaction-icon {
  flex: 0 0 auto;
  color: var(--ink-accent);
}
.compaction-title {
  flex: 0 0 auto;
  color: var(--ink-text);
  font-weight: 600;
}
.compaction-detail {
  min-width: 0;
  overflow-wrap: anywhere;
}
.compaction-model {
  min-width: 0;
  color: var(--ink-text-disabled);
  font-family: var(--ink-font-mono);
  font-size: var(--ink-fs-micro);
  overflow-wrap: anywhere;
}
</style>
