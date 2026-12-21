<template>
  <n-modal
    :show="show"
    preset="card"
    :title="`${ui.paramsProjectTitle}（${isScreenplay ? '剧本' : '小说'}）`"
    class="project-writing-dialog"
    :style="{ width: '640px', maxWidth: '92vw' }"
    :mask-closable="!saving"
    :closable="!saving"
    :close-on-esc="!saving"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <div class="pwp-body" data-testid="project-writing-params-dialog">
      <p class="pwp-hint">{{ ui.paramsProjectHint }}</p>
      <div v-if="loading" class="pwp-loading"><n-spin size="small" /></div>
      <div v-else-if="loadError" class="pwp-load-error" data-testid="pwp-load-error">
        <n-alert type="error" :title="loadError" show-icon />
        <n-button size="small" data-testid="pwp-retry" @click="load">{{ settingsUi.retry }}</n-button>
      </div>
      <template v-else-if="payload">
        <n-alert
          v-if="payload.warnings.length > 0"
          type="warning"
          :title="ui.paramsWarningsTitle"
          show-icon
          data-testid="pwp-warnings"
        >
          <ul class="pwp-warning-list">
            <li v-for="(warning, index) in payload.warnings" :key="`${warning.code}-${warning.key ?? index}`">{{ warning.message }}</li>
          </ul>
        </n-alert>

        <div v-for="spec in fields" :key="spec.key" class="pwp-field" :data-testid="`pwp-field-${spec.field}`">
          <div class="pwp-field-head">
            <div class="pwp-field-title">
              <strong>{{ spec.label }}</strong>
              <span class="pwp-field-inherit">{{ ui.paramsProjectInherit }}：{{ inheritedText(spec.key) }}（{{ sourceLabel(spec.key) }}）</span>
            </div>
            <div class="pwp-toggle">
              <span>{{ ui.paramsProjectOwn }}</span>
              <n-switch
                :value="custom[spec.field]"
                :disabled="saving"
                :aria-label="`${spec.label}${ui.paramsProjectOwn}`"
                :data-testid="`pwp-toggle-${spec.field}`"
                @update:value="(value: boolean) => toggleCustom(spec.key, value)"
              />
            </div>
          </div>
          <p class="pwp-field-desc">{{ spec.desc }}</p>
          <div v-if="custom[spec.field]" class="pwp-range-row">
            <n-input-number
              v-model:value="drafts[spec.field].min"
              :min="0"
              :max="rangeMax"
              :show-button="false"
              :disabled="saving"
              :aria-label="`${spec.label}下限`"
              :data-testid="`pwp-${spec.field}-min`"
            />
            <span class="pwp-sep">-</span>
            <n-input-number
              v-model:value="drafts[spec.field].max"
              :min="0"
              :max="rangeMax"
              :show-button="false"
              :disabled="saving"
              :aria-label="`${spec.label}上限`"
              :data-testid="`pwp-${spec.field}-max`"
            />
            <span class="pwp-unit">{{ spec.unitLabel }}</span>
          </div>
          <p v-else class="pwp-following">跟随继承值：{{ inheritedText(spec.key) }}（{{ sourceLabel(spec.key) }}）</p>
        </div>

        <p v-if="errorText" class="pwp-error" data-testid="pwp-error">{{ errorText }}</p>

        <div class="pwp-json-bar">
          <span class="pwp-fixed-hint">{{ ui.paramsProjectFixedHint }}</span>
          <n-button size="tiny" :disabled="saving" data-testid="pwp-json-toggle" @click="showJson = !showJson">
            {{ showJson ? ui.paramsJsonHide : ui.paramsJsonView }}
          </n-button>
        </div>
        <pre v-if="showJson" class="pwp-json" data-testid="pwp-json">{{ jsonPreview }}</pre>
      </template>
    </div>
    <template #footer>
      <div class="pwp-actions">
        <n-button :disabled="saving" @click="emit('update:show', false)">{{ ui.paramsCancel }}</n-button>
        <n-button
          type="primary"
          :loading="saving"
          :disabled="loading || saving || !payload"
          data-testid="pwp-save"
          @click="save"
        >{{ ui.paramsSave }}</n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import {
  WRITING_PARAMS_SCHEMA_VERSION,
  formatWritingParamRangeText,
  validateWritingParamRange,
  writingParamKeysForKind,
  writingParamSpec,
  type ProjectWritingParamsPayload,
  type WritingParamKey,
  type WritingParamRange,
  type WritingParamSource,
} from '@shared/project-writing-params'
import { describeThrown } from '../../utils/errors'
import { useEscapeClose } from '../../composables/useEscapeClose'

type Field = 'chapterWords' | 'seconds'
interface RangeDraft { min: number | null; max: number | null }

const props = defineProps<{
  show: boolean
  kind: 'novel' | 'screenplay'
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  saved: [payload: ProjectWritingParamsPayload]
}>()

const message = useMessage()
const ui = C().writing.ui
const settingsUi = C().settings.ui
const rangeMax = C().writing.rangeMaxValue
const isScreenplay = computed(() => props.kind === 'screenplay')
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const errorText = ref('')
const showJson = ref(false)
const payload = ref<ProjectWritingParamsPayload | null>(null)
let loadSeq = 0
useEscapeClose(() => props.show && !saving.value, () => emit('update:show', false))

const custom = reactive<Record<Field, boolean>>({
  chapterWords: false,
  seconds: false,
})
const drafts = reactive<Record<Field, RangeDraft>>({
  chapterWords: { min: null, max: null },
  seconds: { min: null, max: null },
})

const fields = computed(() => writingParamKeysForKind(props.kind).map(key => writingParamSpec(key)))

const SOURCE_LABELS: Record<WritingParamSource, string> = {
  project: ui.paramsProjectSource,
  global: ui.paramsGlobalSource,
  factory: ui.paramsFactorySource,
}

function fieldOf(key: WritingParamKey): Field {
  return key === 'novel.chapterWords' ? 'chapterWords' : 'seconds'
}

function sourceLabel(key: WritingParamKey): string {
  const inherited = payload.value?.inherited[key]
  return inherited ? SOURCE_LABELS[inherited.source] : ''
}

function inheritedText(key: WritingParamKey): string {
  const inherited = payload.value?.inherited[key]
  return inherited ? formatWritingParamRangeText(inherited.value) : ''
}

function setDraft(field: Field, range: WritingParamRange): void {
  drafts[field] = { min: range.min, max: range.max }
}

function hydrate(data: ProjectWritingParamsPayload): void {
  payload.value = data
  errorText.value = ''
  showJson.value = false
  for (const key of writingParamKeysForKind(data.kind)) {
    const field = fieldOf(key)
    const own = data.project[key]
    custom[field] = Boolean(own)
    const value = own ?? data.inherited[key]?.value ?? data.global[key]
    setDraft(field, value)
  }
}

async function load(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  try {
    const result = await window.inkmind.editor.getProjectWritingParams()
    if (seq !== loadSeq) return
    hydrate(result)
  } catch (error) {
    if (seq !== loadSeq) return
    loadError.value = `${ui.paramsLoadFailed}：${describeThrown(error)}`
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch([() => props.show, () => props.kind], ([visible]) => {
  if (visible) void load()
}, { immediate: true })

function toggleCustom(key: WritingParamKey, value: boolean): void {
  const field = fieldOf(key)
  custom[field] = value
  errorText.value = ''
  if (value && payload.value) {
    setDraft(field, payload.value.inherited[key]?.value ?? payload.value.global[key])
  }
}

function draftOverrides(): Partial<Record<WritingParamKey, WritingParamRange>> | null {
  const overrides: Partial<Record<WritingParamKey, WritingParamRange>> = {}
  for (const spec of fields.value) {
    if (!custom[spec.field]) continue
    const draft = drafts[spec.field]
    const value = { min: draft.min, max: draft.max }
    const error = validateWritingParamRange(spec.key, value)
    if (error) {
      errorText.value = error
      return null
    }
    overrides[spec.key] = value as WritingParamRange
  }
  return overrides
}

const jsonPreview = computed(() => {
  const overrides: Partial<Record<WritingParamKey, WritingParamRange>> = {}
  for (const spec of fields.value) {
    if (!custom[spec.field]) continue
    const draft = drafts[spec.field]
    if (draft.min !== null && draft.max !== null) overrides[spec.key] = { min: draft.min, max: draft.max }
  }
  return JSON.stringify({ schemaVersion: WRITING_PARAMS_SCHEMA_VERSION, overrides }, null, 2)
})

async function save(): Promise<void> {
  const data = payload.value
  if (!data || saving.value) return
  errorText.value = ''
  const overrides = draftOverrides()
  if (!overrides) return
  saving.value = true
  try {
    const saved = await window.inkmind.editor.saveProjectWritingParams({
      expectedRevision: data.projectRevision,
      overrides,
    })
    hydrate(saved)
    emit('saved', saved)
    message.success(ui.paramsSaved)
    emit('update:show', false)
  } catch (error) {
    errorText.value = `${ui.paramsSaveFailed}：${describeThrown(error)}`
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.pwp-body { display: flex; flex-direction: column; gap: 14px; }
.pwp-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.pwp-loading { display: flex; justify-content: center; padding: 24px 0; }
.pwp-load-error { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }
.pwp-warning-list { margin: 0; padding-left: 18px; }
.pwp-field { padding: 12px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-sub); }
.pwp-field-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.pwp-field-title { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.pwp-field-inherit { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pwp-field-desc { margin: 6px 0 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.5; }
.pwp-toggle { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.pwp-range-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
.pwp-range-row :deep(.n-input-number) { width: 130px; }
.pwp-sep { color: var(--ink-text-sub); }
.pwp-unit { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pwp-following { margin: 10px 0 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.pwp-error { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-sm); }
.pwp-json-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.pwp-fixed-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pwp-json { margin: 0; padding: 10px 12px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-sub); font-size: var(--ink-fs-xs); line-height: 1.5; overflow-x: auto; }
.pwp-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
