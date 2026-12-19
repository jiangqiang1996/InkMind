<script setup lang="ts">
// 工作流画布节点卡片（执行节点 / 审查节点共用）
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import type { WorkflowNode, WorkflowReviewVerdict, WorkflowVisitSummary } from '@shared/types/workflow'
import { C } from '@shared/app-config'

export interface WorkflowNodeCardData {
  node: WorkflowNode
  agentLabel: string
  entry: boolean
  runtime?: {
    status: string
    visits: WorkflowVisitSummary[]
  }
  progress?: { text: string; reasoning: string; tool: string }
  locked?: boolean
}

const props = defineProps<{
  id: string
  data: WorkflowNodeCardData
  selected?: boolean
}>()

const ui = C().workflow.ui
const node = computed(() => props.data.node)
const isPrompt = computed(() => node.value.kind === 'prompt')
const status = computed(() => props.data.runtime?.status ?? 'pending')
const lastVisit = computed<WorkflowVisitSummary | undefined>(() => {
  const visits = props.data.runtime?.visits ?? []
  return visits[visits.length - 1]
})
const visitCount = computed(() => props.data.runtime?.visits.length ?? 0)
const verdict = computed<WorkflowReviewVerdict | undefined>(() => lastVisit.value?.verdict)
const statusLabel = computed(() => {
  if (status.value === 'running') return ui.statusRunning
  if (status.value === 'completed') return isPrompt.value ? ui.statusCompleted : (verdict.value ? (verdict.value.pass ? ui.verdictPass : ui.verdictFail) : ui.statusCompleted)
  if (status.value === 'failed') return ui.statusFailed
  if (status.value === 'aborted') return ui.statusAborted
  return ui.statusPending
})
const liveText = computed(() => {
  const text = (props.data.progress?.text ?? '').trim()
  return text.length > 220 ? `…${text.slice(-220)}` : text
})
</script>

<template>
  <div
    class="wf-node"
    :class="[
      isPrompt ? 'wf-node--prompt' : 'wf-node--review',
      `is-${status}`,
      { 'is-selected': selected, 'is-entry': data.entry },
    ]"
    :data-node-kind="node.kind"
    :data-node-id="node.id"
  >
    <Handle id="in" type="target" :position="Position.Left" />

    <header class="wf-node-head">
      <span class="wf-node-kind">{{ isPrompt ? ui.promptKindLabel : ui.reviewKindLabel }}</span>
      <span v-if="data.entry" class="wf-node-entry">{{ ui.entryBadge }}</span>
      <span class="wf-node-status">{{ statusLabel }}</span>
    </header>
    <div class="wf-node-title">{{ node.title }}</div>
    <div class="wf-node-meta">
      <span>{{ data.agentLabel }}</span>
      <span v-if="node.kind === 'prompt'">{{ node.outputMode === 'write' ? ui.outputWrite : ui.outputReadonly }}</span>
      <span v-if="visitCount > 0">{{ ui.visitLabel.replace('{visit}', String(visitCount)) }}</span>
    </div>
    <div v-if="liveText" class="wf-node-live">{{ liveText }}</div>
    <div v-if="data.progress?.tool" class="wf-node-tool">{{ data.progress.tool }}</div>
    <div v-if="verdict" class="wf-node-verdict" :class="verdict.pass ? 'is-pass' : 'is-fail'">
      {{ verdict.summary }}
    </div>
    <div v-if="lastVisit?.error" class="wf-node-error">{{ lastVisit.error }}</div>

    <template v-if="isPrompt">
      <Handle id="pair" type="source" :position="Position.Right" />
    </template>
    <template v-else>
      <div class="wf-node-handle-label wf-node-handle-label--pass">{{ ui.edgePassLabel }}</div>
      <Handle id="pass" type="source" :position="Position.Right" :style="{ top: '34%' }" />
      <div class="wf-node-handle-label wf-node-handle-label--fail">{{ ui.edgeFailLabel }}</div>
      <Handle id="fail" type="source" :position="Position.Right" :style="{ top: '70%' }" />
    </template>
  </div>
</template>

<style scoped>
.wf-node {
  width: 248px;
  border: 1.5px solid var(--ink-border);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-surface-card);
  color: var(--ink-text);
  padding: 10px 12px;
  box-shadow: var(--ink-shadow-sm);
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
  font-size: 12px;
}
.wf-node--review { border-left: 4px solid var(--ink-accent); }
.wf-node--prompt { border-left: 4px solid var(--ink-primary); }
.wf-node.is-selected { border-color: var(--ink-accent); box-shadow: var(--ink-focus); }
.wf-node.is-running { border-color: var(--ink-warning); box-shadow: var(--ink-shadow-md); }
.wf-node.is-completed { border-color: var(--ink-success); }
.wf-node.is-failed { border-color: var(--ink-error); }
.wf-node-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.wf-node-kind { font-size: 11px; font-weight: 600; color: var(--ink-text-sub); }
.wf-node-entry { font-size: 10px; padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--ink-surface-tint); color: var(--ink-accent); }
.wf-node-status { margin-left: auto; font-size: 10px; padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-text-sub); }
.wf-node.is-running .wf-node-status { background: var(--ink-surface-warning); color: var(--ink-warning); }
.wf-node.is-completed .wf-node-status { background: var(--ink-surface-success); color: var(--ink-success); }
.wf-node.is-failed .wf-node-status { background: var(--ink-surface-error); color: var(--ink-error); }
.wf-node-title { font-size: 13px; font-weight: 600; line-height: 1.35; word-break: break-word; }
.wf-node-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; color: var(--ink-text-sub); font-size: 11px; }
.wf-node-live { margin-top: 6px; padding: 6px; border-radius: var(--ink-radius-xs); background: var(--ink-bg-sub); color: var(--ink-text); font-size: 11px; white-space: pre-wrap; max-height: 72px; overflow: hidden; }
.wf-node-tool { margin-top: 4px; color: var(--ink-warning); font-size: 11px; }
.wf-node-verdict { margin-top: 6px; font-size: 11px; white-space: pre-wrap; }
.wf-node-verdict.is-pass { color: var(--ink-success); }
.wf-node-verdict.is-fail { color: var(--ink-error); }
.wf-node-error { margin-top: 6px; font-size: 11px; color: var(--ink-error); white-space: pre-wrap; }
.wf-node-handle-label { position: absolute; right: -34px; font-size: 10px; color: var(--ink-text-sub); pointer-events: none; }
.wf-node-handle-label--pass { top: calc(34% - 7px); }
.wf-node-handle-label--fail { top: calc(70% - 7px); }
</style>

