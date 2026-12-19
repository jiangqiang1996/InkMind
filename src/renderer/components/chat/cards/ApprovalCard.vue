<!-- 审批卡（官方 ApprovalCard composer 接管同款）：
     卡体有高度上限（min(60vh,520px)）+ 内部滚动，页脚操作固定在底部；
     只读详情区获得焦点后 Enter=允许本次、Escape=拒绝；输入框/IME 组合期/组合键/按住重复不抢占。 -->
<template>
  <article
    ref="cardRef"
    class="acard"
    role="group"
    :aria-label="ui.title"
    :aria-busy="busy"
    :style="cardStyle"
    tabindex="0"
    data-testid="approval-card"
    @keydown="handleKeydown"
    @keyup.capture="compositionEnded = false"
    @compositionstart="composing = true"
    @compositionend="handleCompositionEnd"
  >
    <header class="acard-strip">
      <n-icon :size="15" class="acard-icon"><ShieldCheck /></n-icon>
      <strong>{{ ui.title }}</strong>
      <span class="acard-tool" :title="toolLabel">{{ toolLabel }}</span>
    </header>
    <div class="acard-body" role="group" :aria-label="ui.title" tabindex="0" data-approval-scroll>
      <p v-if="payload.displayReason" class="acard-reason">{{ payload.displayReason }}</p>
      <p v-else-if="payload.reason" class="acard-reason">{{ payload.reason }}</p>
    </div>
    <footer class="acard-actions">
      <n-button
        size="small"
        secondary
        :disabled="busy"
        :title="ui.rejectHint"
        data-testid="approval-reject"
        @click="respond('reject')"
      >{{ ui.reject }}</n-button>
      <n-button
        size="small"
        type="primary"
        :loading="busy"
        :disabled="busy"
        :title="ui.allowHint"
        data-testid="approval-allow"
        @click="respond('allow')"
      >{{ ui.allow }}</n-button>
    </footer>
  </article>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NButton, NIcon } from 'naive-ui'
import { ShieldCheck } from '@vicons/tabler'
import type { ApprovalAskedPayload, ApprovalDecision } from '@shared/types/approval'
import { C } from '@shared/app-config'
import { useApprovalStore } from '../../../stores/approval'
import { isImeComposing } from '../../../utils/ime'

const props = defineProps<{ payload: ApprovalAskedPayload }>()
const approval = useApprovalStore()
const ui = C().approval.card
const cardRef = ref<HTMLElement | null>(null)
const composing = ref(false)
const compositionEnded = ref(false)
const toolLabel = computed(() => {
  const labels = C().agents.toolLabels as Record<string, string>
  return labels[props.payload.toolName] ?? props.payload.toolName
})
const busy = computed(() => approval.busyIds.has(props.payload.requestId))
const cardStyle = computed(() => ({
  maxHeight: `min(${Math.round(C().ui.chatPanel.dockMaxHeightRatio * 100)}vh, ${C().ui.chatPanel.dockMaxHeightPx}px)`,
}))

// 只在焦点本来不在输入控件上时接管焦点：审批卡由异步推送挂载，抢走正在输入的用户焦点会让
// 下一次 Enter 直接变成「允许写入」。输入框/可编辑区有焦点时保持焦点，让用户先处理手上的输入。
onMounted(() => {
  const active = document.activeElement
  const editing = active instanceof HTMLElement && active.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null
  if (!editing) cardRef.value?.focus()
})

function respond(decision: ApprovalDecision): void {
  if (busy.value) return
  void approval.respond(props.payload.requestId, decision)
}

function handleCompositionEnd(): void {
  composing.value = false
  compositionEnded.value = true
}

/** 官方 composer 同款键盘契约：Enter 允许、Escape 拒绝；按钮上的 Enter 保留原生点击。 */
function handleKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.repeat || busy.value) return
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  if (composing.value || compositionEnded.value || isImeComposing(event)) return
  const target = event.target as HTMLElement | null
  if (target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return
  if (event.key === 'Enter') {
    if (target?.closest('button, a[href], [role="button"]')) return
    event.preventDefault()
    event.stopPropagation()
    respond('allow')
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    respond('reject')
  }
}
</script>

<style scoped>
.acard {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel);
  box-shadow: var(--ink-shadow-sm);
  overflow: hidden;
  outline: none;
}
.acard:focus-visible { box-shadow: 0 0 0 2px var(--ink-accent-focus); }
.acard-strip {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-3) var(--ink-sp-4) var(--ink-sp-2);
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
}
.acard-icon { color: var(--ink-warning); flex: 0 0 auto; }
.acard-tool {
  margin-left: auto;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.acard-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 var(--ink-sp-4) var(--ink-sp-2);
  outline: none;
}
.acard-body:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.acard-reason { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.acard-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-4) var(--ink-sp-3);
  border-top: 1px solid var(--ink-line);
}
</style>
