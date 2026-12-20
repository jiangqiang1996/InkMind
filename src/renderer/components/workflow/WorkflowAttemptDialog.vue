<script setup lang="ts">
// 单次节点尝试详情（独立会话记录 / 审查结论 / 交接内容）
import { computed } from 'vue'
import { NButton, NModal, NSpin, NTag } from 'naive-ui'
import type { WorkflowAttemptDetail } from '@shared/types/workflow'
import { C } from '@shared/app-config'

const props = defineProps<{
  show: boolean
  attempt: WorkflowAttemptDetail | null
  loading: boolean
}>()
const emit = defineEmits<{ 'update:show': [value: boolean] }>()
const ui = C().workflow.ui

const messages = computed(() => props.attempt?.conversation ?? [])
const roleLabel = (role: string): string => role === 'user' ? '输入' : role === 'assistant' ? '模型' : role
const attemptStatusLabel = computed(() => {
  const status = props.attempt?.status
  if (status === 'completed') return ui.statusCompleted
  if (status === 'failed') return ui.statusFailed
  if (status === 'aborted') return ui.statusAborted
  return status === 'running' ? ui.statusRunning : ui.statusPending
})
</script>

<template>
  <NModal
    :show="props.show"
    preset="card"
    :title="props.attempt ? `${ui.nodeDetailTitle} · ${props.attempt.title}` : ui.nodeDetailTitle"
    style="width: min(760px, 92vw)"
    :bordered="false"
    @update:show="value => emit('update:show', value)"
  >
    <div v-if="props.loading" class="wf-attempt-loading"><NSpin size="small" /></div>
    <div v-else-if="!props.attempt" class="wf-attempt-empty">{{ ui.noDetail }}</div>
    <div v-else class="wf-attempt">
      <div class="wf-attempt-meta">
        <NTag size="small" :type="props.attempt.status === 'completed' ? 'success' : props.attempt.status === 'failed' ? 'error' : 'default'">
          {{ attemptStatusLabel }}
        </NTag>
        <span>{{ ui.visitLabel.replace('{visit}', String(props.attempt.visit)) }}</span>
        <span>{{ ui.attemptLabel.replace('{attempt}', String(props.attempt.attempt)) }}</span>
        <span class="wf-attempt-session" :title="props.attempt.sessionKey">{{ ui.sessionKeyLabel }}：{{ props.attempt.sessionKey }}</span>
      </div>
      <div v-if="props.attempt.error" class="wf-attempt-error">{{ ui.errorLabel }}：{{ props.attempt.error }}</div>
      <section v-if="props.attempt.verdict" class="wf-attempt-section">
        <h4>{{ ui.decisionVerdictLabel }} · {{ props.attempt.verdict.pass ? ui.verdictPass : ui.verdictFail }}</h4>
        <p>{{ props.attempt.verdict.summary }}</p>
        <ul v-if="props.attempt.verdict.defects.length > 0">
          <li v-for="(defect, index) in props.attempt.verdict.defects" :key="index">
            <strong>{{ defect.subject }}</strong>：{{ defect.detail }}<span v-if="defect.suggestion">（建议：{{ defect.suggestion }}）</span>
          </li>
        </ul>
        <ul v-if="props.attempt.verdict.requiredFixes.length > 0">
          <li v-for="(fix, index) in props.attempt.verdict.requiredFixes" :key="`fix-${index}`">{{ fix }}</li>
        </ul>
      </section>
      <section v-if="props.attempt.handoff" class="wf-attempt-section">
        <h4>{{ ui.handoffLabel }}</h4>
        <p class="wf-attempt-pre">{{ props.attempt.handoff.outputSummary || '（无文字摘要）' }}</p>
        <ul v-if="props.attempt.handoff.artifacts.length > 0">
          <li v-for="artifact in props.attempt.handoff.artifacts" :key="artifact.path">
            {{ artifact.path }} {{ artifact.exists ? `（${artifact.bytes ?? 0} 字节）` : '（不存在）' }}
          </li>
        </ul>
      </section>
      <section class="wf-attempt-section">
        <h4>{{ ui.conversationLabel }}</h4>
        <p class="wf-attempt-prompt">{{ props.attempt.prompt }}</p>
        <div v-for="message in messages" :key="message.id" class="wf-attempt-msg" :class="`is-${message.role}`">
          <div class="wf-attempt-msg-role">{{ roleLabel(message.role) }}</div>
          <div class="wf-attempt-msg-content">{{ message.content || '（无正文）' }}</div>
          <div v-if="message.toolEvents?.length" class="wf-attempt-tools">
            <span v-for="tool in message.toolEvents" :key="tool.id" class="wf-attempt-tool">
              {{ tool.tool }} · {{ tool.phase === 'start' ? '开始' : (tool.success === false ? '失败' : '完成') }}
            </span>
          </div>
          <div v-if="message.fileChanges?.length" class="wf-attempt-tools">
            <span v-for="(change, index) in message.fileChanges" :key="`${change.filePath}-${index}`" class="wf-attempt-tool">
              落盘 {{ change.filePath }}
            </span>
          </div>
        </div>
      </section>
    </div>
    <template #footer>
      <NButton @click="emit('update:show', false)">关闭</NButton>
    </template>
  </NModal>
</template>

<style scoped>
.wf-attempt-loading { display: flex; justify-content: center; padding: 24px; }
.wf-attempt-empty { padding: 16px; color: var(--ink-text-sub); }
.wf-attempt { display: flex; flex-direction: column; gap: 12px; max-height: 66vh; overflow: auto; font-size: 12px; }
.wf-attempt-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--ink-text-sub); }
.wf-attempt-session { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-attempt-error { color: var(--ink-error); white-space: pre-wrap; }
.wf-attempt-section h4 { margin: 0 0 6px; font-size: 12px; }
.wf-attempt-section p { margin: 0 0 6px; white-space: pre-wrap; }
.wf-attempt-pre { max-height: 140px; overflow: auto; background: var(--ink-bg-sub); padding: 8px; border-radius: var(--ink-radius-xs); }
.wf-attempt-prompt { max-height: 160px; overflow: auto; background: var(--ink-panel-sub); padding: 8px; border-radius: var(--ink-radius-xs); color: var(--ink-text-sub); }
.wf-attempt-msg { border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); padding: 8px; margin-bottom: 8px; }
.wf-attempt-msg-role { font-size: 10px; color: var(--ink-text-sub); margin-bottom: 4px; }
.wf-attempt-msg-content { white-space: pre-wrap; word-break: break-word; }
.wf-attempt-tools { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.wf-attempt-tool { font-size: 10px; padding: 1px 6px; border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-text-sub); }
</style>

