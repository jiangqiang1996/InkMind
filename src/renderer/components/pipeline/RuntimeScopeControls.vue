<script setup lang="ts">
// 运行确认弹窗：任务输入唯一入口 + 范围控件 + 干跑预览
//
// 范围是数据不是分支：前三章 / 第 101–200 章 / 后 100 章 / 整书 / 续写缺失
// 全部落在「位置区间（前 N / 后 N / 第 M–N）+ 筛选」两个控件上，同一份模板不改一行代码。
// 三种位置区间共用 `limit`（数量）与 `from`（1 基起点）两个键，读写规则单一真源 =
// shared/pipeline/work-sets.ts 的 rangeFormFromSelect / rangeSelectFromForm。
// 干跑预览与真正运行走同一条编译路径，编排合法性在烧 token 之前一次性可见。

import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NIcon, NInput, NInputNumber, NModal, NSelect, NSpin, NTag } from 'naive-ui'
import { PlayerPlay } from '@vicons/tabler'
import type { PipelineBlock, PipelineDefinition, PipelineRunParams, PipelineUnitPlanSet } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import {
  rangeFormValid,
  rangeSelectFromForm,
  type RangeFormState,
  type RangeMode,
} from '@shared/pipeline/work-sets'
import { useEscapeClose } from '../../composables/useEscapeClose'
import { isImeComposing } from '../../utils/ime'
import { describeThrown } from '../../utils/errors'
import InstructionVariablesHelp from './InstructionVariablesHelp.vue'

const props = defineProps<{
  show: boolean
  novelId: string
  pipeline: PipelineDefinition | null
  /** 续跑来源的运行 id（缺省 = 全新运行） */
  resumeFromRunId?: string
  /** 上一轮任务输入（预填起点，可见可改可清空，不自动生效） */
  initialInput: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'update:input': [value: string]
  submit: [params: PipelineRunParams, resumeFromRunId: string | undefined, done: (ok: boolean) => void]
}>()

const ui = C().pipeline.ui
const inputMaxLength = computed(() => C().pipeline.inputMaxLength)

/** 面板内存态草稿：取消后重开仍在；运行后保留供重跑 */
const input = ref('')
/** 用户是否在本轮打开期间编辑过输入（初值补填只写「未触碰」的草稿，不得覆盖正在输入的文字） */
let inputTouched = false
/** 输入变更后的防抖窗口：预览仍是旧计划，提交必须等最新输入重编译完成。 */
const inputPlanPending = ref(false)
let inputPlanTimer: ReturnType<typeof setTimeout> | undefined
function clearInputPlanTimer(): void {
  if (inputPlanTimer !== undefined) clearTimeout(inputPlanTimer)
  inputPlanTimer = undefined
  inputPlanPending.value = false
}
/** 位置区间控件态（与模板循环卡同一套语义）：
 *  - 前 N / 后 N 项：`rangeCount` = N
 *  - 第 M–N 项：`rangeStart` = M、`rangeEnd` = N（都是 1 基、含端点） */
const rangeMode = ref<RangeMode>('all')
const rangeCount = ref<number | null>(null)
const rangeStart = ref<number | null>(null)
const rangeEnd = ref<number | null>(null)
const only = ref<PipelineRunParams['only']>('all')
const plan = ref<PipelineUnitPlanSet | null>(null)
const planLoading = ref(false)
const planError = ref<string | null>(null)
const submitting = ref(false)
// 运行参数弹窗叠在抽屉之上：Escape 先关本层（提交中让位给下层，避免关掉在途操作）
useEscapeClose(() => props.show && !submitting.value, () => emit('update:show', false))

/** 打开/切流水线重置期间的同步闸门：重置写回各 range/input ref 时不得再触发 watch 重复编译 */
let resettingForOpen = false
watch([() => props.show, () => props.pipeline?.id], ([visible]) => {
  // 关闭/切流水线即作废在途编译：迟到响应不得写回新会话的计划（否则显示另一条流水线的单元数）
  clearInputPlanTimer()
  planSeq += 1
  planLoading.value = false
  if (!visible) {
    plan.value = null
    planError.value = null
    return
  }
  resettingForOpen = true
  try {
    input.value = props.initialInput
    inputTouched = false
    rangeMode.value = 'all'
    rangeCount.value = null
    rangeStart.value = null
    rangeEnd.value = null
    only.value = 'all'
    plan.value = null
    planError.value = null
  } finally {
    resettingForOpen = false
  }
  // 打开即干跑：用户不必先点「重新编译」才能看到单元数与模型调用估算（与面板文案承诺一致）
  void refreshPlan()
})

// 草稿回传宿主：任务输入是「按流水线分槽」的持久草稿（面板内存态），取消/失败重开必须带回来。
// 仅在用户输入时回传（打开时写初值不触发回写，避免覆盖宿主里另一条草稿）。
function updateInput(value: string): void {
  inputTouched = true
  input.value = value
  emit('update:input', value)
}

// 历史加载晚于弹窗打开时，宿主补填的「上一轮任务输入」到达后再写一次（仅未触碰时）
watch(() => props.initialInput, value => {
  if (props.show && !inputTouched && value !== input.value) input.value = value
})

const onlyOptions = [
  { label: ui.selectAll, value: 'all' },
  { label: ui.selectOnlyMissing, value: 'missing' },
  { label: ui.selectOnlyUnsatisfied, value: 'unsatisfied' },
]

/** 范围模式下拉（全部 / 前 N 项 / 后 N 项 / 第 M–N 项） */
const rangeModeOptions = [
  { label: ui.rangeModeAll, value: 'all' },
  { label: ui.rangeModeFirst, value: 'first' },
  { label: ui.rangeModeLast, value: 'last' },
  { label: ui.rangeModeRange, value: 'range' },
]

/** 当前控件态（第 M–N 项：start = M、count = N，与 shared 的 form 契约一致） */
const rangeForm = computed<RangeFormState>(() => ({
  mode: rangeMode.value,
  count: rangeMode.value === 'range' ? rangeEnd.value : rangeCount.value,
  start: rangeMode.value === 'range' ? rangeStart.value : null,
}))

/** 范围输入是否自洽（第 M–N 项要求 1 ≤ M ≤ N；前/后 N 项要求 N ≥ 1） */
const rangeInvalid = computed(() => !rangeFormValid(rangeForm.value))

/** 循环区块数（弹窗摘要：让用户看见「即将跑多少个循环」） */
const loopCount = computed(() => {
  const count = (blocks: readonly PipelineBlock[]): number =>
    blocks.reduce((sum, block) => sum + (block.kind === 'loop' ? 1 : 0) + (block.kind === 'task' ? 0 : count(block.children)), 0)
  return props.pipeline ? count(props.pipeline.blocks) : 0
})

/** 摘要行文案（真源 ui.runtimeSummary，{count} 为循环区块数） */
const summaryText = computed(() => ui.runtimeSummary.replace('{count}', String(loopCount.value)))

/** 干跑预览：只编译不执行。请求世代号守卫：快速改范围会并发多次请求，
 *  先发后到的旧响应不得覆盖最新一次计划（同 UsagePanel/VersionTimeline 既有口径）。 */
let planSeq = 0
async function refreshPlan(): Promise<void> {
  if (!props.pipeline || !props.novelId) return
  const seq = ++planSeq
  planLoading.value = true
  planError.value = null
  try {
    const result = await window.inkmind.pipeline.plan({
      novelId: props.novelId,
      pipelineId: props.pipeline.id,
      params: rangeParams(),
    })
    if (seq !== planSeq) return
    plan.value = result.plan
  } catch (e) {
    if (seq !== planSeq) return
    plan.value = null
    // 编译期拒绝按主进程给的中文原因呈现（describeThrown 已剥掉 IPC 通道前缀与错误类名）
    planError.value = describeThrown(e, '编译计划失败')
  } finally {
    if (seq === planSeq) planLoading.value = false
  }
}

function rangeParams(): PipelineRunParams {
  return {
    ...(input.value.trim() ? { input: input.value.trim() } : {}),
    ...rangeSelectFromForm(rangeForm.value),
    ...(only.value !== 'all' ? { only: only.value } : {}),
  }
}

async function submit(): Promise<void> {
  // 编译未完成、已报错或范围输入不自洽时不得提交：预览已明确判定计划非法，再发一次 run 只会得到同一条错误
  if (!props.pipeline || submitting.value || inputPlanPending.value || planLoading.value || planError.value || rangeInvalid.value) return
  submitting.value = true
  try {
    const params: PipelineRunParams = rangeParams()
    // 等宿主真正受理再关窗：旧实现同步 emit 后立刻关闭，启动失败只剩一条 toast、参数上下文已丢；
    // 同一 tick 内复位 loading 也让 submitting 永远渲染不出来（双击窗口期没有闸门）。
    const accepted = await new Promise<boolean>(resolve => {
      emit('submit', params, props.resumeFromRunId, resolve)
    })
    if (accepted) emit('update:show', false)
  } finally {
    submitting.value = false
  }
}

/** Ctrl/Cmd+Enter 提交（IME 组合期守卫：组合期的 Ctrl+Enter 用于选词，不得被当作提交） */
function handleKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !isImeComposing(event)) {
    event.preventDefault()
    void submit()
  }
}

/** 计划里被判为「无需执行」的单元数（声明产物已齐备且判定全过） */
const warningCount = computed(() => plan.value?.warnings.length ?? 0)

watch([rangeMode, rangeCount, rangeStart, rangeEnd, only], () => {
  if (resettingForOpen) return
  void refreshPlan()
}, { flush: 'sync' })
// 任务输入也参与编译（{{input}} 替换与指纹）：改输入后预览必须重算，否则提交的是旧计划。
// 输入框逐字触发，按常量去抖；窗口期内提交钮禁用，最新编译完成前不发 run。
watch(input, () => {
  if (!props.show || resettingForOpen) return
  clearInputPlanTimer()
  inputPlanPending.value = true
  inputPlanTimer = setTimeout(() => {
    inputPlanTimer = undefined
    inputPlanPending.value = false
    void refreshPlan()
  }, C().pipeline.runtimePlanDebounceMs)
}, { flush: 'sync' })
onBeforeUnmount(clearInputPlanTimer)
</script>

<template>
  <n-modal
    :show="props.show"
    preset="card"
    class="ink-modal run-scope-modal"
    :aria-label="ui.runtimeParamsTitle"
    :closable="!submitting"
    :mask-closable="!submitting"
    :close-on-esc="false"
    @update:show="value => { if (!submitting) emit('update:show', value) }"
  >
    <template #header><strong>{{ ui.runtimeParamsTitle }}</strong></template>

    <div class="run-scope-form">
      <p class="run-scope-summary">
        <strong>{{ props.pipeline?.name }}</strong>
        <span class="run-scope-summary-meta">{{ summaryText }}</span>
      </p>

      <label class="run-scope-field">
        <span>{{ ui.runtimeLimitLabel }}</span>
        <div class="run-scope-range">
          <n-select v-model:value="rangeMode" size="small" :options="rangeModeOptions" />
          <template v-if="rangeMode === 'range'">
            <n-input-number
              v-model:value="rangeStart"
              size="small"
              :min="1"
              :placeholder="ui.rangeStartPlaceholder"
              clearable
              aria-label="范围起点"
            />
            <span class="run-scope-range-sep">–</span>
            <n-input-number
              v-model:value="rangeEnd"
              size="small"
              :min="1"
              :placeholder="ui.rangeEndPlaceholder"
              clearable
              aria-label="范围终点"
            />
          </template>
          <n-input-number
            v-else-if="rangeMode !== 'all'"
            v-model:value="rangeCount"
            size="small"
            :min="1"
            :placeholder="ui.rangeCountPlaceholder"
            clearable
            aria-label="范围数量"
          />
        </div>
        <p class="run-scope-hint">{{ ui.runtimeLimitHint }}</p>
        <n-alert v-if="rangeInvalid" type="error" size="small" class="run-scope-range-invalid">{{ ui.rangeInvalidHint }}</n-alert>
      </label>

      <label class="run-scope-field">
        <span>{{ ui.runtimeOnlyLabel }}</span>
        <n-select v-model:value="only" size="small" :options="onlyOptions" />
        <p class="run-scope-hint">{{ ui.runtimeOnlyHint }}</p>
      </label>

      <label class="run-scope-field run-scope-field-stacked">
        <span>{{ ui.runtimeInputLabel }}</span>
        <n-input
          :value="input"
          type="textarea"
          size="small"
          :maxlength="inputMaxLength"
          :autosize="{ minRows: 3, maxRows: 8 }"
          :placeholder="ui.runtimeInputPlaceholder"
          @update:value="updateInput"
          @keydown="handleKeydown"
        />
        <p class="run-scope-hint">{{ ui.runtimeInputHint }}</p>
      </label>

      <!-- 可用变量：指令里能写的全部占位符（与区块编辑器共用同一份说明） -->
      <InstructionVariablesHelp />

      <section class="run-scope-plan">
        <header class="run-scope-plan-head">
          <span>{{ ui.planTitle }}</span>
          <n-button size="tiny" quaternary :loading="planLoading" @click="refreshPlan">重新编译</n-button>
        </header>
        <p class="run-scope-hint run-scope-hint-block">{{ ui.planHint }}</p>
        <n-spin :show="planLoading">
          <n-alert v-if="planError" type="error" size="small" :title="planError" />
          <dl v-else-if="plan" class="run-scope-plan-list">
            <div><dt>{{ ui.planUnitCount }}</dt><dd>{{ plan.estimate.unitCount }}</dd></div>
            <div><dt>{{ ui.planModelCalls }}</dt><dd>{{ plan.estimate.modelCallEstimate }}</dd></div>
            <div v-if="plan.estimate.chapters.length">
              <dt>{{ ui.planChapters }}</dt>
              <dd class="run-scope-plan-chapters">{{ plan.estimate.chapters.join('、') }}</dd>
            </div>
          </dl>
          <p v-else class="run-scope-plan-hint">{{ ui.planIdleHint }}</p>
        </n-spin>
        <n-alert v-if="warningCount > 0" type="warning" size="small" class="run-scope-plan-warn">
          <ul class="run-scope-warn-list">
            <li v-for="(item, index) in plan?.warnings ?? []" :key="index">{{ item.message }}</li>
          </ul>
        </n-alert>
      </section>
    </div>

    <template #footer>
      <div class="run-scope-footer">
        <n-tag v-if="props.resumeFromRunId" size="small" round>续跑</n-tag>
        <span class="run-scope-footer-hint">{{ ui.activeRunHint }}</span>
        <n-button size="small" :disabled="submitting" @click="emit('update:show', false)">取消</n-button>
        <n-button
          size="small" type="primary" :loading="submitting"
          :disabled="inputPlanPending || planLoading || Boolean(planError) || rangeInvalid"
          :title="inputPlanPending ? '正在等待最新任务输入完成编译' : planLoading ? '正在编译运行计划' : planError ? '计划编译失败，请先处理上方错误' : rangeInvalid ? ui.rangeInvalidHint : undefined"
          @click="submit"
        >
          <template #icon><n-icon><PlayerPlay /></n-icon></template>{{ props.resumeFromRunId ? ui.retryFailedUnits : ui.planRun }}
        </n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.run-scope-form { display: grid; gap: var(--ink-sp-3); }
.run-scope-summary { display: flex; align-items: baseline; gap: var(--ink-sp-2); margin: 0; }
.run-scope-summary-meta { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.run-scope-field { display: grid; grid-template-columns: 120px minmax(0, 1fr); align-items: center; gap: var(--ink-sp-3); }
.run-scope-range { display: flex; align-items: center; gap: var(--ink-sp-2); min-width: 0; }
.run-scope-range .n-select { flex: 0 0 140px; }
.run-scope-range .n-input-number { flex: 1 1 0; min-width: 0; }
.run-scope-range-sep { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.run-scope-range-invalid { grid-column: 2; margin: 0; }
.run-scope-field > span { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.run-scope-field-stacked { grid-template-columns: minmax(0, 1fr); }
/* 字段含义说明：挂在控件下方（第二列），与控件保持贴身 */
.run-scope-hint {
  grid-column: 2;
  align-self: start;
  margin: calc(-1 * var(--ink-sp-2)) 0 0;
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}
/* 单列字段（任务输入）与预览区内的说明占满整行 */
.run-scope-field-stacked > .run-scope-hint,
.run-scope-hint-block { grid-column: auto; }
.run-scope-plan { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-2); border: 1px solid var(--ink-line); border-radius: var(--ink-radius-md); }
.run-scope-plan-head { display: flex; align-items: center; justify-content: space-between; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-weight: 700; }
.run-scope-plan-list { display: grid; gap: var(--ink-sp-1); margin: 0; }
.run-scope-plan-list > div { display: flex; align-items: baseline; gap: var(--ink-sp-2); }
.run-scope-plan-list dt { flex: 0 0 auto; min-width: 96px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.run-scope-plan-list dd { margin: 0; font-variant-numeric: tabular-nums; font-size: var(--ink-fs-sm); }
.run-scope-plan-chapters { overflow-wrap: anywhere; }
.run-scope-plan-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.run-scope-plan-warn { margin: 0; }
.run-scope-warn-list { margin: 0; padding-left: var(--ink-sp-4); font-size: var(--ink-fs-xs); }
.run-scope-footer { display: flex; align-items: center; gap: var(--ink-sp-2); }
.run-scope-footer-hint { flex: 1; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
</style>