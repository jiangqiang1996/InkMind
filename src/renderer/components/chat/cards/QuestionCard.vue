<template>
  <!-- 问答卡（官方 QuestionComposer 同款 composer 接管交互）：
       - 一次只呈现一题，底部 pager 切换（上一题/下一题/进度），单题保持原下标不跳动
       - 单选点选后自动前进到下一题；自由输入与单选互斥，多选保留已选项与自由输入
       - 可最小化为表头条；关闭按钮放弃整组问题（主进程按 cancelled 结算）
       - 卡体内部滚动、页脚固定，高度上限 min(60vh, 520px) 来自 constants 真源
       - 输入法组合期（含 compositionend 后残留按键）不触发 Enter 提交 -->
  <section
    class="qcard"
    :class="{ 'qcard-minimized': minimized }"
    :style="minimized ? undefined : cardStyle"
    :aria-label="uiTitle"
    data-testid="question-card"
    @keydown="handleKeydown"
    @keyup.capture="compositionEnded = false"
    @compositionstart="composing = true"
    @compositionend="handleCompositionEnd"
  >
    <header class="qcard-head">
      <div class="qcard-heading">
        <span v-if="!minimized && currentQuestion?.header" class="qcard-eyebrow">{{ currentQuestion.header }}</span>
        <h2 v-if="minimized" class="qcard-title-min">{{ currentQuestion?.question }}</h2>
        <span v-if="minimized" class="qcard-min-meta">{{ uiTitle }} · {{ askerLabel }}</span>
      </div>
      <div class="qcard-head-actions">
        <span v-if="!minimized" class="qcard-asker" :title="uiAskerTitle">{{ askerLabel }}</span>
        <button
          type="button"
          class="qcard-icon-btn"
          :aria-label="minimized ? ui.maximize : ui.minimize"
          :title="minimized ? ui.maximize : ui.minimize"
          :aria-expanded="!minimized"
          :disabled="submitting"
          data-testid="question-minimize"
          @click="minimized = !minimized"
        >
          <n-icon :size="16"><ChevronUp v-if="minimized" /><ChevronDown v-else /></n-icon>
        </button>
        <button
          type="button"
          class="qcard-icon-btn"
          :aria-label="ui.cancel"
          :title="ui.cancel"
          :disabled="submitting"
          data-testid="question-cancel"
          @click="cancelAll"
        >
          <n-icon :size="16"><X /></n-icon>
        </button>
      </div>
    </header>

    <template v-if="!minimized">
      <div ref="bodyRef" class="qcard-body" data-question-scroll>
        <div v-if="currentQuestion" class="qcard-item" :data-question-index="index">
          <div class="qcard-question-row">
            <span class="qcard-index">{{ index + 1 }} / {{ questions.length }}</span>
            <p class="qcard-question">{{ currentQuestion.question }}</p>
          </div>
          <p v-if="currentQuestion.detail" class="qcard-detail">{{ currentQuestion.detail }}</p>
          <div
            v-if="currentOptions.length"
            class="qcard-options"
            :role="currentQuestion.multiSelect ? 'group' : 'radiogroup'"
            :aria-label="currentQuestion.question"
          >
            <label
              v-for="(option, optionIndex) in currentOptions"
              :key="option.label"
              class="qcard-option"
              :class="{ selected: isSelected(option.label) }"
            >
              <input
                class="qcard-option-input"
                :type="currentQuestion.multiSelect ? 'checkbox' : 'radio'"
                :name="`${payload.requestId}-${index}`"
                :checked="isSelected(option.label)"
                :disabled="submitting"
                @change="choose(option.label)"
              />
              <span class="qcard-option-indicator" aria-hidden="true">
                <template v-if="currentQuestion.multiSelect">
                  <n-icon v-if="isSelected(option.label)" :size="12"><Check /></n-icon>
                </template>
                <template v-else>{{ optionIndex + 1 }}</template>
              </span>
              <span class="qcard-option-copy">
                <span class="qcard-option-label">
                  {{ displayLabel(option.label).label }}
                  <span v-if="displayLabel(option.label).recommended" class="qcard-badge">推荐</span>
                </span>
                <span v-if="option.description" class="qcard-option-desc">{{ option.description }}</span>
              </span>
            </label>
          </div>
          <div class="qcard-custom-row" :class="{ active: currentDraft.custom !== '', block: !currentOptions.length }">
            <span class="qcard-custom-icon" aria-hidden="true">
              <n-icon v-if="currentOptions.length" :size="13"><Edit /></n-icon>
            </span>
            <div class="qcard-field">
              <span class="qcard-field-mirror" aria-hidden="true">{{ currentDraft.custom + '\n' }}</span>
              <textarea
                ref="customRef"
                class="qcard-field-input qcard-custom"
                rows="1"
                :value="currentDraft.custom"
                :placeholder="uiCustomPlaceholder"
                :aria-label="currentQuestion.question"
                :disabled="submitting"
                :data-testid="`question-custom-${index}`"
                @input="handleCustomInput"
                @keydown="handleCustomKeydown"
                @focus="handleCustomFocus"
              />
            </div>
          </div>
          <p v-if="currentDraft.skipped" class="qcard-skip-note">{{ ui.skippedNote }}</p>
        </div>
        <p v-if="errorText" class="qcard-error" role="alert">{{ errorText }}</p>
      </div>

      <footer class="qcard-actions qcard-footer">
        <div class="qcard-pager">
          <button
            type="button"
            class="qcard-icon-btn"
            :aria-label="ui.navPrev"
            :title="ui.navPrev"
            :disabled="index === 0 || submitting"
            data-testid="question-prev"
            @click="goTo(index - 1)"
          >
            <n-icon :size="16"><ChevronLeft /></n-icon>
          </button>
          <span class="qcard-progress">{{ index + 1 }} / {{ questions.length }}</span>
          <button
            type="button"
            class="qcard-icon-btn"
            :aria-label="ui.navNext"
            :title="ui.navNext"
            :disabled="index === questions.length - 1 || submitting"
            data-testid="question-next"
            @click="goTo(index + 1)"
          >
            <n-icon :size="16"><ChevronRight /></n-icon>
          </button>
        </div>
        <div class="qcard-footer-actions">
          <n-button size="small" secondary :disabled="submitting" data-testid="question-skip" @click="skipQuestion">
            {{ ui.skip }}
          </n-button>
          <n-button
            size="small"
            type="primary"
            :loading="busyForThis"
            :disabled="submitting || !canContinue"
            data-testid="question-submit"
            @click="continueFlow"
          >
            {{ submitLabel }}
          </n-button>
        </div>
      </footer>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { NButton, NIcon } from 'naive-ui'
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Edit, X } from '@vicons/tabler'
import type { QuestionAskedPayload, QuestionAnswerItem } from '@shared/types/agent'
import { agentLabels } from '@shared/types/agent'
import { useQuestionsStore } from '../../../stores/questions'
import { isImeComposing } from '../../../utils/ime'
import { C } from '@shared/app-config'

interface QuestionDraft {
  selected: string[]
  custom: string
  skipped: boolean
}

const props = defineProps<{ payload: QuestionAskedPayload }>()

const store = useQuestionsStore()
const uiTitle = C().uiMessages.questionCardTitle
const uiCustomPlaceholder = C().questionCard.customPlaceholder
const uiSubmit = C().uiMessages.questionSubmit
const ui = C().questionCard
const uiAskerTitle = ui.askerTitle
const uiSubmitFailed = ui.submitFailed
const uiCancelFailed = ui.cancelFailed

const questions = computed(() => props.payload.questions)
const busy = computed(() => store.busyId === props.payload.requestId)
/** 提交/放弃互斥门：store 单飞行（另一张卡在途时本卡禁用，避免点了无反应）。 */
const submitting = computed(() => store.busyId !== null)
const busyForThis = computed(() => busy.value && submitting.value)

const askerLabel = computed(() => {
  const labels = agentLabels() as Readonly<Record<string, string>>
  const agent = Object.hasOwn(labels, props.payload.agentId) ? labels[props.payload.agentId] ?? props.payload.agentId : props.payload.agentId
  const host = props.payload.hostSurface === 'list' ? ui.hostList : ui.hostNovel
  return `${ui.askerPrefix}${agent} · ${host}`
})

/** 卡体高度上限：官方 min(60vh, 520px)，两个档位均来自 constants 真源。 */
const cardStyle = computed(() => ({
  maxHeight: `min(${Math.round(C().ui.chatPanel.dockMaxHeightRatio * 100)}vh, ${C().uiMessages.questionCardMaxHeightPx}px)`,
}))

const index = ref(0)
const minimized = ref(false)
const errorText = ref<string | null>(null)
const composing = ref(false)
const compositionEnded = ref(false)
const bodyRef = ref<HTMLElement | null>(null)
const customRef = ref<HTMLTextAreaElement | null>(null)

function createDraft(): QuestionDraft {
  return { selected: [], custom: '', skipped: false }
}
const drafts = reactive<QuestionDraft[]>(questions.value.map(createDraft))

watch(
  () => props.payload.requestId,
  () => {
    index.value = 0
    minimized.value = false
    errorText.value = null
    composing.value = false
    compositionEnded.value = false
    drafts.splice(0, drafts.length, ...questions.value.map(createDraft))
  },
)

const currentQuestion = computed(() => questions.value[index.value] ?? questions.value[0])
const currentOptions = computed(() => currentQuestion.value?.options ?? [])
const currentDraft = computed<QuestionDraft>(() => drafts[index.value] ?? createDraft())
const answered = computed(() => {
  const draft = currentDraft.value
  return draft.selected.length > 0 || draft.custom.trim() !== ''
})
const canContinue = computed(() => answered.value)
const submitLabel = computed(() => {
  if (busyForThis.value) return ui.submitting
  return index.value === questions.value.length - 1 ? uiSubmit : ui.next
})

function isSelected(label: string): boolean {
  return currentDraft.value.selected.includes(label)
}

/** 官方 parseRecommendedLabel：拆分「（推荐）/ (recommended)」后缀并标注推荐徽标。 */
function displayLabel(raw: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（?:推荐）|推荐)\s*$/i
  return suffix.test(raw)
    ? { label: raw.replace(suffix, ''), recommended: true }
    : { label: raw, recommended: false }
}

function clearError(): void {
  errorText.value = null
}

function focusCustomIfNeeded(): void {
  void nextTick(() => {
    if (!minimized.value && !currentOptions.value.length) customRef.value?.focus()
  })
}

function goTo(next: number): void {
  if (submitting.value) return
  if (next < 0 || next >= questions.value.length) return
  index.value = next
  clearError()
  void nextTick(() => {
    if (bodyRef.value) bodyRef.value.scrollTop = 0
  })
  if (!currentOptions.value.length) focusCustomIfNeeded()
}

function choose(label: string): void {
  if (submitting.value) return
  const draft = drafts[index.value]
  const question = currentQuestion.value
  if (!draft || !question) return
  draft.skipped = false
  clearError()
  if (question.multiSelect === true) {
    if (draft.selected.includes(label)) draft.selected = draft.selected.filter(item => item !== label)
    else draft.selected = [...draft.selected, label]
    return
  }
  draft.selected = [label]
  draft.custom = ''
  // 官方交互：单选点选后自动进入下一题（最后一题停留等待提交）。
  if (index.value < questions.value.length - 1) goTo(index.value + 1)
}

/** 输入事件目标值：不依赖 v-model 监听与本处理器的执行顺序。 */
function handleCustomInput(event: Event): void {
  if (submitting.value) return
  const value = (event.target as HTMLTextAreaElement).value
  const draft = drafts[index.value]
  const question = currentQuestion.value
  if (!draft || !question) return
  draft.custom = value
  draft.skipped = false
  // 单选自由输入与选项互斥；多选保留已勾选选项（官方 draftCustom 语义）。
  if (question.multiSelect !== true) draft.selected = []
  clearError()
}

function handleCustomFocus(): void {
  composing.value = false
  compositionEnded.value = false
}

function handleCompositionEnd(): void {
  composing.value = false
  compositionEnded.value = true
}

function isComposingEvent(event: KeyboardEvent): boolean {
  return composing.value || compositionEnded.value || isImeComposing(event)
}

function handleCustomKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey) return
  if (isComposingEvent(event)) return
  event.preventDefault()
  continueFlow()
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  if (isComposingEvent(event)) return
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    submitDrafts()
  }
}

/** 校验全部题目并提交：缺失题跳转到第一道未完成题并提示（官方 submitDrafts）。 */
function submitDrafts(): void {
  if (submitting.value) {
    errorText.value = ui.unavailable
    return
  }
  const values = drafts.map(item => ({ ...item }))
  const missing = values.findIndex(item => !(item.skipped || item.selected.length > 0 || item.custom.trim() !== ''))
  if (missing >= 0) {
    goTo(missing)
    errorText.value = ui.incomplete
    return
  }
  const answers: QuestionAnswerItem[] = questions.value.map((question, questionIndex) => {
    const draft = values[questionIndex] ?? createDraft()
    if (draft.skipped) return { id: question.id, selected: [] }
    const custom = draft.custom.trim()
    const selected = custom !== '' && question.multiSelect !== true ? [] : draft.selected
    return {
      id: question.id,
      selected: [...selected],
      ...(custom ? { custom } : {}),
    }
  })
  clearError()
  void store.answer(props.payload.requestId, answers).then(accepted => {
    if (!accepted) errorText.value = uiSubmitFailed
  })
}

function continueFlow(): void {
  if (submitting.value) return
  if (!answered.value) {
    errorText.value = ui.unanswered
    return
  }
  if (index.value < questions.value.length - 1) {
    goTo(index.value + 1)
    return
  }
  submitDrafts()
}

/** 跳过当前题：标记 skipped 并前进；最后一题跳过即提交整组（官方 skipQuestion）。 */
function skipQuestion(): void {
  if (submitting.value) return
  const draft = drafts[index.value]
  if (!draft) return
  draft.selected = []
  draft.custom = ''
  draft.skipped = true
  clearError()
  if (index.value < questions.value.length - 1) {
    goTo(index.value + 1)
    return
  }
  submitDrafts()
}

function cancelAll(): void {
  if (submitting.value) return
  clearError()
  void store.cancel(props.payload.requestId).then(accepted => {
    if (!accepted) errorText.value = uiCancelFailed
  })
}

onMounted(() => {
  if (!currentOptions.value.length) focusCustomIfNeeded()
})
</script>

<style scoped>
/* 官方作曲区接管卡片：卡体高度上限由内联样式（constants 真源）给出，内部滚动、页脚固定 */
.qcard {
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
}
.qcard-minimized { max-height: none; }
.qcard-head {
  display: flex;
  flex: 0 0 auto;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-3) var(--ink-sp-3) var(--ink-sp-2) var(--ink-sp-4);
}
.qcard-minimized .qcard-head { padding-bottom: var(--ink-sp-3); }
.qcard-heading { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; gap: 2px; }
.qcard-eyebrow { color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); line-height: 1.4; }
.qcard-title-min {
  margin: 0;
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  font-weight: 600;
  line-height: 1.45;
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.qcard-min-meta { color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.qcard-head-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 2px; margin-left: auto; }
.qcard-asker { margin-right: var(--ink-sp-1); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); white-space: nowrap; }
.qcard-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
}
.qcard-icon-btn:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-text); }
.qcard-icon-btn:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.qcard-icon-btn:disabled { color: var(--ink-text-disabled); cursor: default; }
.qcard-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 var(--ink-sp-3) var(--ink-sp-1);
}
.qcard-item { display: flex; flex-direction: column; gap: var(--ink-sp-2); min-height: 0; }
.qcard-question-row { display: flex; align-items: baseline; gap: var(--ink-sp-2); padding: 0 var(--ink-sp-1); }
.qcard-index { flex: none; color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); font-variant-numeric: tabular-nums; }
.qcard-question { margin: 0; color: var(--ink-text); font-size: var(--ink-fs-md, 15px); line-height: 1.45; font-weight: 500; overflow-wrap: anywhere; }
.qcard-detail { margin: 0; padding: 0 var(--ink-sp-1); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.qcard-options { display: flex; flex-direction: column; gap: 2px; }
.qcard-option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-2);
  min-height: 40px;
  padding: var(--ink-sp-2) var(--ink-sp-2);
  border: 0.5px solid transparent;
  border-radius: var(--ink-radius-md);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.qcard-option:hover { background: var(--ink-surface-hover); }
.qcard-option.selected { background: var(--ink-accent-soft); border-color: var(--ink-accent-line); }
.qcard-option-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.qcard-option-indicator {
  display: flex;
  flex: 0 0 20px;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-top: 1px;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-xs);
  background: var(--ink-panel-sub);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  font-weight: 500;
}
.qcard-option.selected .qcard-option-indicator { border-color: var(--ink-accent); background: var(--ink-accent); color: var(--ink-on-primary); }
.qcard-option-input:focus-visible + .qcard-option-indicator { outline: 2px solid var(--ink-accent); outline-offset: 1px; }
.qcard-option-copy { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; }
.qcard-option-label { color: var(--ink-text); font-size: var(--ink-fs-sm); line-height: 1.5; font-weight: 500; overflow-wrap: anywhere; }
.qcard-badge { margin-left: var(--ink-sp-1); padding: 0 4px; border-radius: var(--ink-radius-xs); background: var(--ink-accent-soft); color: var(--ink-accent); font-size: var(--ink-fs-micro); font-weight: 600; }
.qcard-option-desc { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.5; overflow-wrap: anywhere; }
.qcard-custom-row { display: flex; align-items: flex-start; gap: var(--ink-sp-2); min-height: 40px; padding: var(--ink-sp-2); border: 0.5px solid transparent; border-radius: var(--ink-radius-md); }
.qcard-custom-row.active, .qcard-custom-row:focus-within { border-color: var(--ink-line-strong); background: var(--ink-surface-hover); }
.qcard-custom-row.block { padding: 0; min-height: 64px; margin: 0 var(--ink-sp-1); }
.qcard-custom-row.block .qcard-field { min-height: 64px; padding: var(--ink-sp-2) var(--ink-sp-3); border: 0.5px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); }
.qcard-custom-row.block .qcard-field:focus-within { border-color: var(--ink-accent); }
.qcard-custom-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 20px; width: 20px; height: 20px; margin-top: 2px; color: var(--ink-text-disabled); }
.qcard-field { display: grid; flex: 1 1 auto; min-width: 0; }
.qcard-field > * { grid-area: 1 / 1; min-width: 0; font: inherit; font-size: var(--ink-fs-sm); line-height: 1.5; white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
.qcard-field-mirror { box-sizing: content-box; max-height: 9em; overflow: hidden; visibility: hidden; pointer-events: none; }
.qcard-field-input { resize: none; overflow-y: auto; padding: 0; border: none; outline: none; background: transparent; color: var(--ink-text); }
.qcard-field-input::placeholder { color: var(--ink-text-disabled); }
.qcard-skip-note { margin: 0; padding: 0 var(--ink-sp-1); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.qcard-error { flex: none; margin: var(--ink-sp-1) 0 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
.qcard-actions { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border-top: 1px solid var(--ink-line); }
.qcard-pager { display: flex; align-items: center; gap: var(--ink-sp-1); }
.qcard-progress { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-weight: 500; font-variant-numeric: tabular-nums; white-space: nowrap; }
.qcard-footer-actions { display: flex; align-items: center; gap: var(--ink-sp-1); }
@media (max-width: 720px) {
  .qcard-head { padding: 10px 10px 8px 14px; }
  .qcard-body { padding: 0 8px 4px; }
  .qcard-actions { padding: 8px 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .qcard-option { transition: none; }
}
</style>
