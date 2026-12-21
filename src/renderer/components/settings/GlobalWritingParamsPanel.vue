<!-- 工作空间默认写作参数（设置页「模型工具」独立区块）：结构化 JSON 的可视化编辑。
     数据固定存 <工作空间>/.inkmind/writing-params.json，由主进程校验并原子写入；项目覆盖值优先于这里。 -->
<template>
  <section class="wp-global" data-testid="writing-params-global">
    <div class="wp-head">
      <h3 class="wp-title">{{ ui.paramsSectionTitle }}</h3>
      <p class="wp-hint">{{ ui.paramsSectionHint }}</p>
    </div>

    <div v-if="loading" class="wp-loading"><n-spin size="small" /></div>
    <div v-else-if="loadError" class="wp-load-error">
      <n-alert type="error" :title="loadError" show-icon />
      <n-button size="small" data-testid="writing-params-global-retry" @click="load">{{ settingsUi.retry }}</n-button>
    </div>
    <template v-else-if="payload">
      <n-alert
        v-if="payload.warnings.length > 0"
        type="warning"
        :title="ui.paramsWarningsTitle"
        show-icon
        class="wp-warnings"
        data-testid="writing-params-global-warnings"
      >
        <ul class="wp-warning-list">
          <li v-for="(warning, index) in payload.warnings" :key="`${warning.code}-${warning.key ?? index}`">{{ warning.message }}</li>
        </ul>
      </n-alert>

      <div v-for="spec in specs" :key="spec.key" class="wp-row" :data-testid="`writing-params-global-row-${spec.field}`">
        <div class="wp-row-info">
          <div class="wp-row-title">
            <strong>{{ spec.label }}</strong>
            <n-tag size="tiny" :bordered="false" :type="payload.sources[spec.key] === 'global' ? 'info' : 'default'">
              {{ payload.sources[spec.key] === 'global' ? ui.paramsGlobalSource : ui.paramsFactorySource }}
            </n-tag>
          </div>
          <p class="wp-row-desc">{{ spec.desc }}</p>
        </div>
        <div class="wp-row-inputs">
          <n-input-number
            v-model:value="drafts[spec.field].min"
            :min="0"
            :max="rangeMax"
            :show-button="false"
            :disabled="saving"
            :aria-label="`${spec.label}下限`"
            :data-testid="`writing-params-global-${spec.field}-min`"
            @update:value="clearError"
          />
          <span class="wp-sep">-</span>
          <n-input-number
            v-model:value="drafts[spec.field].max"
            :min="0"
            :max="rangeMax"
            :show-button="false"
            :disabled="saving"
            :aria-label="`${spec.label}上限`"
            :data-testid="`writing-params-global-${spec.field}-max`"
            @update:value="clearError"
          />
          <span class="wp-unit">{{ spec.unitLabel }}</span>
        </div>
      </div>

      <p v-if="errorText" class="wp-error" data-testid="writing-params-global-error">{{ errorText }}</p>

      <div class="wp-actions">
        <n-button size="small" :disabled="saving" data-testid="writing-params-global-json-toggle" @click="showJson = !showJson">
          {{ showJson ? ui.paramsJsonHide : ui.paramsJsonView }}
        </n-button>
        <n-button size="small" :disabled="saving || loading" data-testid="writing-params-global-reset" @click="resetFactory">
          {{ ui.paramsResetFactory }}
        </n-button>
        <n-button
          size="small"
          type="primary"
          :loading="saving"
          :disabled="saving || loading || !dirty"
          data-testid="writing-params-global-save"
          @click="save"
        >{{ ui.paramsSave }}</n-button>
      </div>
      <pre v-if="showJson" class="wp-json" data-testid="writing-params-global-json">{{ jsonPreview }}</pre>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import {
  WRITING_PARAM_KEYS,
  WRITING_PARAM_SPECS,
  WRITING_PARAMS_SCHEMA_VERSION,
  validateWritingParamRange,
  type GlobalWritingParamsPayload,
  type WritingParamKey,
  type WritingParamRange,
} from '@shared/project-writing-params'
import { describeThrown } from '../../utils/errors'

type Field = 'chapterWords' | 'seconds'
interface RangeDraft { min: number | null; max: number | null }

const message = useMessage()
const ui = C().writing.ui
const settingsUi = C().settings.ui
const rangeMax = C().writing.rangeMaxValue
const specs = WRITING_PARAM_SPECS
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const errorText = ref('')
const showJson = ref(false)
const payload = ref<GlobalWritingParamsPayload | null>(null)
const drafts = reactive<Record<Field, RangeDraft>>({
  chapterWords: { min: null, max: null },
  seconds: { min: null, max: null },
})

function fieldOf(key: WritingParamKey): Field {
  return key === 'novel.chapterWords' ? 'chapterWords' : 'seconds'
}

function hydrate(data: GlobalWritingParamsPayload): void {
  payload.value = data
  errorText.value = ''
  for (const key of WRITING_PARAM_KEYS) {
    const range = data.params[key]
    drafts[fieldOf(key)] = { min: range.min, max: range.max }
  }
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    hydrate(await window.inkmind.writingParams.get())
  } catch (error) {
    loadError.value = `${ui.paramsLoadFailed}：${describeThrown(error)}`
  } finally {
    loading.value = false
  }
}

onMounted(() => { void load() })

function clearError(): void {
  errorText.value = ''
}

const dirty = computed(() => {
  const data = payload.value
  if (!data) return false
  return WRITING_PARAM_KEYS.some(key => {
    const draft = drafts[fieldOf(key)]
    const saved = data.params[key]
    return draft.min !== saved.min || draft.max !== saved.max
  })
})

const jsonPreview = computed(() => {
  const data = payload.value
  const params: Partial<Record<WritingParamKey, WritingParamRange>> = {}
  if (data) {
    for (const key of WRITING_PARAM_KEYS) {
      const draft = drafts[fieldOf(key)]
      const factory = data.factory[key]
      // 文件只保存相对出厂默认的显式值；与出厂默认相同的字段省略（等价于恢复出厂）
      if (draft.min === null || draft.max === null) continue
      if (draft.min === factory.min && draft.max === factory.max) continue
      params[key] = { min: draft.min, max: draft.max }
    }
  }
  return JSON.stringify({ schemaVersion: WRITING_PARAMS_SCHEMA_VERSION, params }, null, 2)
})

function resetFactory(): void {
  const data = payload.value
  if (!data) return
  for (const key of WRITING_PARAM_KEYS) {
    const range = data.factory[key]
    drafts[fieldOf(key)] = { min: range.min, max: range.max }
  }
  clearError()
}

async function save(): Promise<void> {
  const data = payload.value
  if (!data || saving.value) return
  errorText.value = ''
  const params: Partial<Record<WritingParamKey, WritingParamRange>> = {}
  for (const spec of specs) {
    const draft = drafts[spec.field]
    const value = { min: draft.min, max: draft.max }
    const error = validateWritingParamRange(spec.key, value)
    if (error) {
      errorText.value = error
      return
    }
    const factory = data.factory[spec.key]
    // 与出厂默认相同的值不写进 JSON：保持「文件只存显式偏离」且来源正确显示为出厂默认
    if (draft.min === factory.min && draft.max === factory.max) continue
    params[spec.key] = value as WritingParamRange
  }
  saving.value = true
  try {
    const saved = await window.inkmind.writingParams.save({ expectedRevision: data.revision, params })
    hydrate(saved)
    message.success(ui.paramsSaved)
  } catch (error) {
    errorText.value = `${ui.paramsSaveFailed}：${describeThrown(error)}`
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.wp-global { display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel); }
.wp-head { display: flex; flex-direction: column; gap: 4px; }
.wp-title { margin: 0; font-size: var(--ink-fs-md); font-weight: 600; }
.wp-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.wp-loading { display: flex; justify-content: center; padding: 16px 0; }
.wp-load-error { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.wp-warning-list { margin: 0; padding-left: 18px; }
.wp-row { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-sub); }
.wp-row-info { flex: 1 1 260px; min-width: 0; }
.wp-row-title { display: flex; align-items: center; gap: 8px; }
.wp-row-desc { margin: 6px 0 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.5; }
.wp-row-inputs { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.wp-row-inputs :deep(.n-input-number) { width: 120px; }
.wp-sep { color: var(--ink-text-sub); }
.wp-unit { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.wp-error { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-sm); }
.wp-actions { display: flex; justify-content: flex-end; gap: 8px; }
.wp-json { margin: 0; padding: 10px 12px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-sub); font-size: var(--ink-fs-xs); line-height: 1.5; overflow-x: auto; }
</style>
