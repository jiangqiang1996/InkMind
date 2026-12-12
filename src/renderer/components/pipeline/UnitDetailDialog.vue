<script setup lang="ts">
// 单元详情（只读查看）
//
// 内容三段：判定结论（程序判定项 + 语义核验 + 缺陷清单 + 尝试留痕）、
// 对话记录（复用右侧对话框渲染，与对话面所见一致）、产物版本（可回滚）。
// 分片按 unitKey 按需加载：一次运行可达数百单元，整轮对话一次过桥会拖垮渲染进程。
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { NButton, NCollapse, NCollapseItem, NEmpty, NIcon, NModal, NSpin, NTag } from 'naive-ui'
import { Messages } from '@vicons/tabler'
import type { ChatMessage as ChatMessageType } from '@shared/types'
import type { PipelineConversationMessage, PipelineUnitResult } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import { useEscapeClose } from '../../composables/useEscapeClose'
import ChatMessage from '../chat/ChatMessage.vue'
import { isScrollAtBottom } from '../../utils/chat-scroll'
import { toolSignature } from '../chat/tool-signature'
import { pipelineUnitMeta } from '../../utils/pipeline-meta'

const props = defineProps<{
  show: boolean
  unit: PipelineUnitResult | null
  loading: boolean
  /** 运行中：末条助手消息标记为流式 */
  live: boolean
  agentLabel: (agentId: string) => string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  rollback: [versionId: string, filePath: string]
}>()

const ui = C().pipeline.ui
const unitMeta = pipelineUnitMeta
// 单元详情叠在流水线抽屉之上：独立 Escape 层先关本层，不让背景抽屉/搜索吞掉按键
useEscapeClose(() => props.show, () => emit('update:show', false))

const title = computed(() => props.unit ? `${ui.unitDialogTitle}｜${props.unit.label}` : ui.unitDialogTitle)

/** 归约为右侧对话框同构的 ChatMessage */
const messages = computed<ChatMessageType[]>(() => {
  const conversation: PipelineConversationMessage[] = props.unit?.conversation ?? []
  return conversation.map((item, index) => {
    const isTailAssistant = item.role === 'assistant' && index === conversation.length - 1
    return {
      id: item.id,
      role: item.role,
      content: item.content,
      timestamp: item.timestamp,
      taskId: item.taskId,
      streamState: item.failureReason ? 'error' : (props.live && isTailAssistant ? 'streaming' : 'done'),
      toolEvents: item.toolEvents,
      reasoning: item.reasoning,
      fileChanges: item.fileChanges,
      failureReason: item.failureReason,
      truncated: item.truncated,
    } satisfies ChatMessageType
  })
})

/** 缺陷清单：硬门禁缺陷 + advisory 警告（只读展示，不参与通过） */
const defects = computed(() => {
  const fromChecks = (props.unit?.verdicts ?? []).flatMap(verdict => verdict.defects)
  return [...fromChecks, ...(props.unit?.warnings ?? [])]
})

const styleResults = computed(() => props.unit?.style ?? [])

const conversationCount = computed(() => props.unit?.conversation?.length ?? 0)

// ── 流式跟随滚动（与右侧对话同口径） ─────────────────────────────────
const bodyRef = ref<HTMLDivElement>()
const isAtBottom = ref(true)
const pointerStartY = ref<number | null>(null)
let scrollFrame: number | undefined

const scrollToBottom = () => {
  if (scrollFrame !== undefined) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined
    nextTick(() => {
      const body = bodyRef.value
      if (!body) return
      body.scrollTo({ top: body.scrollHeight, behavior: 'instant' })
      isAtBottom.value = true
    })
  })
}
onUnmounted(() => { if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame) })

const handleScroll = () => {
  const body = bodyRef.value
  if (!body) return
  isAtBottom.value = isScrollAtBottom(body.scrollTop, body.scrollHeight, body.clientHeight)
}
const handleWheel = (event: WheelEvent) => {
  const el = bodyRef.value
  // 内容未溢出时滚轮不脱锚（否则短对话无 scroll 事件可重算，自动跟随被永久误杀）
  if (!el || el.scrollHeight <= el.clientHeight) return
  if (event.deltaY < 0) isAtBottom.value = false
}
const handlePointerDown = (event: PointerEvent) => { pointerStartY.value = event.clientY }
const handlePointerMove = (event: PointerEvent) => {
  const el = bodyRef.value
  if (!el || el.scrollHeight <= el.clientHeight) return
  if (pointerStartY.value !== null && event.clientY < pointerStartY.value) isAtBottom.value = false
}
const handlePointerUp = () => { pointerStartY.value = null }

// 内容签名：流式归约是尾部消息的原地变更，只取尾部派生（避免每个 delta 对全量历史构造 O(n) 字符串）
watch(
  () => {
    const conversation = props.unit?.conversation ?? []
    const last = conversation[conversation.length - 1]
    return [
      conversation.length,
      last?.content.length ?? 0,
      last?.reasoning?.content.length ?? 0,
      toolSignature(last?.toolEvents),
      last?.fileChanges?.length ?? 0,
      props.unit?.status ?? '',
    ].join(':')
  },
  () => { if (isAtBottom.value) scrollToBottom() }
)

watch([() => props.show, () => props.unit?.key], ([visible]) => {
  if (!visible) return
  isAtBottom.value = true
  scrollToBottom()
}, { immediate: true })
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    class="ink-modal-wide unit-detail-modal"
    :aria-label="title"
    :closable="true"
    :close-on-esc="false"
    @update:show="value => emit('update:show', value)"
  >
    <template #header>
      <div class="unit-detail-header">
        <strong>{{ title }}</strong>
        <n-tag v-if="props.unit" :type="unitMeta(props.unit.status).type" size="small" round>
          {{ unitMeta(props.unit.status).label }}
        </n-tag>
        <span v-if="props.unit?.agentId" class="unit-detail-agent">{{ props.agentLabel(props.unit.agentId) }}</span>
      </div>
    </template>

    <n-spin :show="props.loading">
      <n-empty v-if="!props.unit" description="该单元暂无记录" />
      <div v-else class="unit-detail-body">
        <!-- 判定与留痕：程序判定项 + 语义核验 + 尝试 + 缺陷清单 -->
        <section class="unit-detail-section">
          <n-collapse>
            <n-collapse-item :title="`${ui.verdictLabel}（${props.unit.verdicts?.length ?? 0} 项）`" name="verdicts">
              <ul v-if="props.unit.verdicts?.length" class="unit-verdict-list">
                <li v-for="(verdict, index) in props.unit.verdicts" :key="index" class="unit-verdict-item">
                  <span class="unit-verdict-kind">{{ verdict.kind }}</span>
                  <n-tag :type="verdict.passed ? 'success' : verdict.unavailable ? 'default' : 'error'" size="tiny" round>
                    {{ verdict.passed ? ui.statusCompleted : verdict.unavailable ? ui.statusSkipped : ui.statusFailed }}
                  </n-tag>
                  <span v-if="verdict.reason" class="unit-verdict-reason">{{ verdict.reason }}</span>
                </li>
              </ul>
              <n-empty v-else :description="`未声明程序判定`" />
            </n-collapse-item>

            <n-collapse-item v-if="styleResults.length" :title="`风格指标（${styleResults.length}）`" name="style">
              <ul class="unit-verdict-list">
                <li v-for="(metric, index) in styleResults" :key="index" class="unit-verdict-item">
                  <span class="unit-verdict-kind">{{ metric.label }}</span>
                  <n-tag size="tiny" round>{{ metric.count }}</n-tag>
                  <span class="unit-verdict-reason">仅记录，不阻断</span>
                </li>
              </ul>
            </n-collapse-item>

            <n-collapse-item
              v-if="defects.length"
              :title="`${ui.defectsLabel}（${defects.length}）`"
              name="defects"
            >
              <ol class="unit-defect-list">
                <li v-for="(defect, index) in defects" :key="index">
                  <span v-if="defect.line" class="unit-defect-line">第 {{ defect.line }} 行</span>
                  <strong>{{ defect.subject }}</strong>
                  <span v-if="defect.excerpt" class="unit-defect-excerpt">「{{ defect.excerpt }}」</span>
                  <span class="unit-defect-suggestion">{{ defect.suggestion }}</span>
                </li>
              </ol>
            </n-collapse-item>
            <n-collapse-item v-else :title="ui.defectsLabel" name="defects-empty">
              <n-empty :description="ui.noDefects" />
            </n-collapse-item>

            <n-collapse-item v-if="props.unit.attempts?.length" :title="`${ui.attemptsLabel}（${props.unit.attempts.length}）`" name="attempts">
              <ul class="unit-attempt-list">
                <li v-for="attempt in props.unit.attempts" :key="attempt.index">
                  <span class="unit-attempt-index">#{{ attempt.index }}</span>
                  <span class="unit-attempt-kind">{{ attempt.kind }}</span>
                  <span v-if="attempt.fixedDefects" class="unit-attempt-meta">修复 {{ attempt.fixedDefects }} 处</span>
                  <span v-if="attempt.reason" class="unit-verdict-reason">{{ attempt.reason }}</span>
                </li>
              </ul>
            </n-collapse-item>

            <n-collapse-item v-if="props.unit.fileChanges?.length" :title="`产物（${props.unit.fileChanges.length}）`" name="files">
              <ul class="unit-file-list">
                <li v-for="(change, index) in props.unit.fileChanges" :key="index" class="unit-file-item">
                  <span class="unit-file-path">{{ change.filePath }}</span>
                  <span class="unit-file-op">{{ change.operation === 'create' ? '新建' : '替换' }}</span>
                </li>
              </ul>
            </n-collapse-item>
          </n-collapse>
        </section>

        <p v-if="props.unit.reusedReason" class="unit-no-progress">{{ props.unit.reusedReason }}</p>

        <!-- 对话记录：与右侧对话框同构渲染（只读） -->
        <section class="unit-detail-section">
          <div class="unit-detail-subhead">
            <span class="unit-detail-subtitle">{{ ui.conversationLabel }}</span>
            <n-icon class="unit-detail-subicon"><Messages /></n-icon>
          </div>
          <div
            ref="bodyRef"
            class="unit-conversation-body"
            role="log"
            :aria-label="ui.conversationLabel"
            @scroll="handleScroll"
            @wheel="handleWheel"
            @pointerdown="handlePointerDown"
            @pointermove="handlePointerMove"
            @pointerup="handlePointerUp"
            @pointercancel="handlePointerUp"
          >
            <n-empty v-if="!messages.length" :description="`该单元暂无${ui.conversationLabel}`" />
            <template v-else>
              <ChatMessage
                v-for="message in messages"
                :key="message.id"
                :message="message"
                :is-streaming="message.streamState === 'streaming'"
                readonly
                @rollback="(versionId, filePath) => emit('rollback', versionId, filePath)"
              />
            </template>
            <p v-if="props.unit.error" class="unit-error">{{ props.unit.error }}</p>
          </div>
        </section>

        <footer class="unit-detail-footer">
          <span>{{ ui.conversationLabel }} {{ conversationCount }} 条</span>
          <n-button size="tiny" quaternary @click="emit('update:show', false)">关闭</n-button>
        </footer>
      </div>
    </n-spin>
  </n-modal>
</template>

<style scoped>
:deep(.n-card.n-modal.unit-detail-modal > .n-card-content) { padding: 0; }
.unit-detail-header { display: flex; align-items: center; gap: var(--ink-sp-2); }
.unit-detail-agent { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 400; }
.unit-detail-body { display: grid; gap: var(--ink-sp-3); padding: var(--ink-sp-3) var(--ink-sp-4); }
.unit-detail-section { display: grid; gap: var(--ink-sp-2); min-width: 0; }
.unit-detail-subhead { display: flex; align-items: center; gap: var(--ink-sp-1); }
.unit-detail-subtitle { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 700; }
.unit-detail-subicon { color: var(--ink-text-disabled); }
.unit-verdict-list, .unit-defect-list, .unit-attempt-list, .unit-file-list {
  display: grid; gap: var(--ink-sp-1); margin: 0; padding: 0; list-style: none;
}
.unit-verdict-item, .unit-file-item, .unit-attempt-list li {
  display: flex; align-items: center; gap: var(--ink-sp-2); font-size: var(--ink-fs-xs);
}
.unit-verdict-kind, .unit-attempt-kind { color: var(--ink-text-sub); font-family: var(--ink-font-mono); }
.unit-verdict-reason { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.unit-attempt-index, .unit-defect-line { color: var(--ink-text-disabled); font-variant-numeric: tabular-nums; }
.unit-attempt-meta { color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.unit-defect-list { counter-reset: none; }
.unit-defect-list li { display: grid; gap: 2px; font-size: var(--ink-fs-xs); }
.unit-defect-excerpt { color: var(--ink-text-sub); font-family: var(--ink-font-mono); }
.unit-defect-suggestion { color: var(--ink-text); }
.unit-file-path {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--ink-font-mono); color: var(--ink-text-sub);
}
.unit-file-op { flex: 0 0 auto; padding: 0 var(--ink-sp-1); border-radius: var(--ink-radius-xs); background: var(--ink-surface-chip); }
.unit-no-progress {
  margin: 0; padding: var(--ink-sp-2); border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-error); color: var(--ink-error); font-size: var(--ink-fs-xs);
}
.unit-conversation-body { max-height: 46vh; min-height: 0; overflow-y: auto; }
.unit-error {
  margin: var(--ink-sp-2) 0 0; padding: var(--ink-sp-2); border: 1px solid var(--ink-error);
  border-radius: var(--ink-radius-md); background: var(--ink-surface-error);
  color: var(--ink-error); font-size: var(--ink-fs-xs); white-space: pre-wrap;
}
.unit-detail-footer {
  display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2);
  color: var(--ink-text-disabled); font-size: var(--ink-fs-xs);
}
</style>