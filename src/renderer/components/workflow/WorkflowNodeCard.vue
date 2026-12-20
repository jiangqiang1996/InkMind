<script setup lang="ts">
// 工作流画布节点卡片：执行（蓝）/ 判断（琥珀）/ 循环（紫）三色分区与独立端口
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import type { WorkflowDecisionVerdict, WorkflowNode, WorkflowVisitSummary } from '@shared/types/workflow'
import { C } from '@shared/app-config'

export interface WorkflowNodeCardData {
  node: WorkflowNode
  agentLabel: string
  entry: boolean
  runtime?: {
    status: string
    visits: WorkflowVisitSummary[]
  }
  progress?: {
    text: string
    reasoning: string
    tool: string
    loop?: { current: number; total: number; item: string }
  }
  locked?: boolean
}

const props = defineProps<{
  id: string
  data: WorkflowNodeCardData
  selected?: boolean
}>()

const ui = C().workflow.ui
const node = computed(() => props.data.node)
const status = computed(() => props.data.runtime?.status ?? 'pending')
const lastVisit = computed<WorkflowVisitSummary | undefined>(() => {
  const visits = props.data.runtime?.visits ?? []
  return visits[visits.length - 1]
})
const visitCount = computed(() => props.data.runtime?.visits.length ?? 0)
const verdict = computed<WorkflowDecisionVerdict | undefined>(() => lastVisit.value?.verdict)
const kindLabel = computed(() => {
  if (node.value.kind === 'prompt') return ui.promptKindLabel
  if (node.value.kind === 'decision') return ui.decisionKindLabel
  return ui.loopKindLabel
})
const statusLabel = computed(() => {
  if (status.value === 'running') return ui.statusRunning
  if (status.value === 'completed') return node.value.kind === 'decision' && verdict.value
    ? (verdict.value.pass ? ui.verdictPass : ui.verdictFail)
    : ui.statusCompleted
  if (status.value === 'failed') return ui.statusFailed
  if (status.value === 'aborted') return ui.statusAborted
  return ui.statusPending
})
const liveText = computed(() => {
  const text = (props.data.progress?.text ?? '').trim()
  return text.length > 220 ? `…${text.slice(-220)}` : text
})
const loopProgressText = computed(() => {
  const loop = props.data.progress?.loop
  if (!loop) return ''
  return ui.loopProgressHint
    .replace('{current}', String(loop.current))
    .replace('{total}', String(loop.total))
    .replace('{item}', loop.item)
})
const loopPreview = computed(() => {
  if (node.value.kind !== 'loop') return ''
  const first = node.value.items[0] ?? ''
  const more = node.value.items.length > 1 ? ` 等 ${node.value.items.length} 项` : ''
  return `${first}${more}`
})
const handleColor = computed(() => {
  if (node.value.kind === 'prompt') return 'var(--ink-cat-blue)'
  if (node.value.kind === 'decision') return 'var(--ink-cat-amber)'
  return 'var(--ink-cat-violet)'
})
</script>

<template>
  <div
    class="wf-node"
    :class="[
      `wf-node--${node.kind}`,
      `is-${status}`,
      { 'is-selected': selected, 'is-entry': data.entry, 'is-locked': data.locked },
    ]"
    :data-node-kind="node.kind"
    :data-node-id="node.id"
  >
    <Handle id="in" type="target" :position="Position.Left" :style="{ background: handleColor }" />

    <header class="wf-node-head">
      <span class="wf-node-dot" aria-hidden="true" />
      <span class="wf-node-kind">{{ kindLabel }}</span>
      <span v-if="data.entry" class="wf-node-entry">{{ ui.entryBadge }}</span>
      <span class="wf-node-status">{{ statusLabel }}</span>
    </header>
    <div class="wf-node-title">{{ node.title }}</div>
    <div class="wf-node-meta">
      <template v-if="node.kind === 'prompt'">
        <span>{{ data.agentLabel }}</span>
        <span class="wf-node-chip" :class="{ 'is-write': node.outputMode === 'write' }">
          {{ node.outputMode === 'write' ? ui.outputWrite : ui.outputReadonly }}
        </span>
      </template>
      <template v-else-if="node.kind === 'decision'">
        <span>{{ data.agentLabel }}</span>
        <span class="wf-node-chip">{{ ui.decisionKindLabel }}</span>
      </template>
      <template v-else>
        <span class="wf-node-chip">{{ ui.loopItemsCount.replace('{count}', String(node.items.length)) }}</span>
        <span class="wf-node-loop-preview" :title="node.items.join(' / ')">{{ loopPreview }}</span>
      </template>
      <span v-if="node.kind !== 'loop' && visitCount > 0">{{ ui.visitLabel.replace('{visit}', String(visitCount)) }}</span>
    </div>
    <div v-if="loopProgressText" class="wf-node-loop-progress">{{ loopProgressText }}</div>
    <div v-if="liveText" class="wf-node-live">{{ liveText }}</div>
    <div v-if="data.progress?.tool" class="wf-node-tool">{{ data.progress.tool }}</div>
    <div v-if="verdict" class="wf-node-verdict" :class="verdict.pass ? 'is-pass' : 'is-fail'">
      {{ verdict.summary }}
    </div>
    <div v-if="lastVisit?.error" class="wf-node-error">{{ lastVisit.error }}</div>

    <template v-if="node.kind === 'prompt'">
      <div class="wf-node-handle-label wf-node-handle-label--next">{{ ui.edgeNextLabel }}</div>
      <Handle id="next" type="source" :position="Position.Right" :style="{ background: handleColor }" />
    </template>
    <template v-else-if="node.kind === 'decision'">
      <div class="wf-node-handle-label wf-node-handle-label--pass">{{ ui.decisionTrueLabel }}</div>
      <Handle id="pass" type="source" :position="Position.Right" :style="{ top: '34%', background: 'var(--ink-cat-green)' }" />
      <div class="wf-node-handle-label wf-node-handle-label--fail">{{ ui.decisionFalseLabel }}</div>
      <Handle id="fail" type="source" :position="Position.Right" :style="{ top: '70%', background: 'var(--ink-cat-red)' }" />
    </template>
    <template v-else>
      <div class="wf-node-handle-label wf-node-handle-label--body">{{ ui.loopBodyEdgeLabel }}</div>
      <Handle id="body" type="source" :position="Position.Right" :style="{ top: '34%', background: 'var(--ink-cat-violet)' }" />
      <div class="wf-node-handle-label wf-node-handle-label--exit">{{ ui.loopExitEdgeLabel }}</div>
      <Handle id="exit" type="source" :position="Position.Right" :style="{ top: '70%', background: 'var(--ink-cat-teal)' }" />
    </template>
  </div>
</template>

<style scoped>
.wf-node {
  --wf-kind-color: var(--ink-cat-blue);
  --wf-kind-soft: var(--ink-cat-blue-soft);
  width: 248px;
  border: 1.5px solid var(--ink-border);
  border-left: 4px solid var(--wf-kind-color);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-surface-card);
  color: var(--ink-text);
  padding: 10px 12px;
  box-shadow: var(--ink-shadow-sm);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
  font-size: 12px;
}
.wf-node--prompt { --wf-kind-color: var(--ink-cat-blue); --wf-kind-soft: var(--ink-cat-blue-soft); }
.wf-node--decision { --wf-kind-color: var(--ink-cat-amber); --wf-kind-soft: var(--ink-cat-amber-soft); }
.wf-node--loop { --wf-kind-color: var(--ink-cat-violet); --wf-kind-soft: var(--ink-cat-violet-soft); }
.wf-node.is-selected { border-color: var(--ink-accent); box-shadow: var(--ink-focus); }
.wf-node.is-running { border-color: var(--ink-warning); box-shadow: var(--ink-shadow-md); }
.wf-node.is-completed { border-color: var(--ink-success); }
.wf-node.is-failed { border-color: var(--ink-error); }
.wf-node.is-locked { opacity: 0.86; }
.wf-node-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.wf-node-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--wf-kind-color); flex-shrink: 0; }
.wf-node-kind { font-size: 11px; font-weight: 600; color: var(--wf-kind-color); }
.wf-node-entry { font-size: 10px; padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--wf-kind-soft); color: var(--wf-kind-color); }
.wf-node-status { margin-left: auto; font-size: 10px; padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-text-sub); }
.wf-node.is-running .wf-node-status { background: var(--ink-surface-warning); color: var(--ink-warning); }
.wf-node.is-completed .wf-node-status { background: var(--ink-surface-success); color: var(--ink-success); }
.wf-node.is-failed .wf-node-status { background: var(--ink-surface-error); color: var(--ink-error); }
.wf-node-title { font-size: 13px; font-weight: 600; line-height: 1.35; word-break: break-word; }
.wf-node-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; color: var(--ink-text-sub); font-size: 11px; }
.wf-node-chip { padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-text-sub); }
.wf-node-chip.is-write { background: var(--ink-cat-blue-soft); color: var(--ink-cat-blue); }
.wf-node-loop-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px; }
.wf-node-loop-progress { margin-top: 6px; padding: 5px 7px; border-radius: var(--ink-radius-xs); background: var(--ink-cat-violet-soft); color: var(--ink-cat-violet); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wf-node-live { margin-top: 6px; padding: 6px; border-radius: var(--ink-radius-xs); background: var(--ink-bg-sub); color: var(--ink-text); font-size: 11px; white-space: pre-wrap; max-height: 72px; overflow: hidden; }
.wf-node-tool { margin-top: 4px; color: var(--ink-warning); font-size: 11px; }
.wf-node-verdict { margin-top: 6px; font-size: 11px; white-space: pre-wrap; }
.wf-node-verdict.is-pass { color: var(--ink-success); }
.wf-node-verdict.is-fail { color: var(--ink-error); }
.wf-node-error { margin-top: 6px; font-size: 11px; color: var(--ink-error); white-space: pre-wrap; }
.wf-node-handle-label { position: absolute; right: -38px; font-size: 10px; color: var(--wf-kind-color); pointer-events: none; white-space: nowrap; background: color-mix(in srgb, var(--ink-bg) 78%, transparent); padding: 0 3px; border-radius: 3px; }
.wf-node-handle-label--next { top: calc(50% - 7px); }
.wf-node-handle-label--pass, .wf-node-handle-label--body { top: calc(34% - 7px); }
.wf-node-handle-label--fail, .wf-node-handle-label--exit { top: calc(70% - 7px); }
</style>
