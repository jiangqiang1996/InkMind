<template>
  <n-modal
    :show="show"
    preset="card"
    :title="isScreenplay ? '项目写作参数（剧本）' : '项目写作参数（小说）'"
    class="project-writing-dialog"
    :style="{ width: '620px', maxWidth: '92vw' }"
    :mask-closable="!saving"
    :closable="!saving"
    :close-on-esc="!saving"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <div class="pwp-body" data-testid="project-writing-params-dialog">
      <p class="pwp-hint">
        项目写作参数只对当前作品生效；未开启「项目值」的字段跟随
        {{ isScreenplay ? '剧本设定文件（如有）或全局写作参数' : '全局写作参数' }}。清空项目值保存即可恢复继承。
      </p>
      <div v-if="loading" class="pwp-loading"><n-spin size="small" /></div>
      <div v-else-if="loadError" class="pwp-load-error" data-testid="pwp-load-error">
        <n-alert type="error" :title="loadError" show-icon />
        <n-button size="small" data-testid="pwp-retry" @click="load">重试</n-button>
      </div>
      <template v-else-if="payload">
        <div v-for="field in fields" :key="field.key" class="pwp-field" :data-testid="`pwp-field-${field.key}`">
          <div class="pwp-field-head">
            <div class="pwp-field-title">
              <strong>{{ field.label }}</strong>
              <span class="pwp-field-inherit">继承值：{{ inheritedText(field.key) }}（{{ sourceLabel(field.key) }}）</span>
            </div>
            <div class="pwp-toggle">
              <span>项目值</span>
              <n-switch
                :value="custom[field.key]"
                :disabled="saving"
                :aria-label="`${field.label}项目值`"
                :data-testid="`pwp-toggle-${field.key}`"
                @update:value="(value: boolean) => toggleCustom(field.key, value)"
              />
            </div>
          </div>
          <p class="pwp-field-desc">{{ field.desc }}</p>
          <div v-if="custom[field.key]" class="pwp-range-row">
            <n-input-number
              v-model:value="drafts[field.key].min"
              :min="0"
              :max="rangeMax"
              :show-button="false"
              :disabled="saving"
              :aria-label="`${field.label}下限`"
              :data-testid="`pwp-${field.key}-min`"
            />
            <span class="pwp-sep">-</span>
            <n-input-number
              v-model:value="drafts[field.key].max"
              :min="0"
              :max="rangeMax"
              :show-button="false"
              :disabled="saving"
              :aria-label="`${field.label}上限`"
              :data-testid="`pwp-${field.key}-max`"
            />
            <span class="pwp-unit">{{ field.unit }}</span>
          </div>
          <p v-else class="pwp-following">跟随继承值：{{ inheritedText(field.key) }}</p>
        </div>
        <p v-if="errorText" class="pwp-error" data-testid="pwp-error">{{ errorText }}</p>
      </template>
    </div>
    <template #footer>
      <div class="pwp-actions">
        <n-button :disabled="saving" @click="emit('update:show', false)">取消</n-button>
        <n-button
          type="primary"
          :loading="saving"
          :disabled="loading || saving || !payload"
          data-testid="pwp-save"
          @click="save"
        >保存</n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { formatWordRange, validateWordRange } from '@shared/writing-range'
import type { ProjectWritingParams, ProjectWritingParamsPayload, ScreenplayWritingParamTexts, WritingParamSource } from '@shared/project-writing-params'
import { describeThrown } from '../../utils/errors'
import { useEscapeClose } from '../../composables/useEscapeClose'

type FieldKey = 'chapterWords' | keyof ScreenplayWritingParamTexts

interface FieldSpec {
  key: FieldKey
  label: string
  unit: string
  desc: string
}

const props = defineProps<{
  show: boolean
  kind: 'novel' | 'screenplay'
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  saved: [payload: ProjectWritingParamsPayload]
}>()

const message = useMessage()
const rangeMax = computed(() => C().writing.rangeMaxValue)
const isScreenplay = computed(() => props.kind === 'screenplay')
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const errorText = ref('')
const payload = ref<ProjectWritingParamsPayload | null>(null)
let loadSeq = 0
useEscapeClose(() => props.show && !saving.value, () => emit('update:show', false))
const custom = reactive<Record<FieldKey, boolean>>({
  chapterWords: false,
  seconds: false,
  words: false,
  scenes: false,
  sceneSeconds: false,
})
const drafts = reactive<Record<FieldKey, { min: number | null; max: number | null }>>({
  chapterWords: { min: null, max: null },
  seconds: { min: null, max: null },
  words: { min: null, max: null },
  scenes: { min: null, max: null },
  sceneSeconds: { min: null, max: null },
})

const FIELDS: Record<FieldKey, FieldSpec> = {
  chapterWords: { key: 'chapterWords', label: '章节字数区间', unit: '字', desc: '单章正文的合法字数区间；小说章节写入、提交、字数统计与校验共用。' },
  seconds: { key: 'seconds', label: '单集时长（秒）', unit: '秒', desc: '剧本单集预计时长的合法区间。' },
  words: { key: 'words', label: '单集字数', unit: '字', desc: '剧本单集字数的合法区间。' },
  scenes: { key: 'scenes', label: '单集场数', unit: '场', desc: '剧本单集场数的合法区间。' },
  sceneSeconds: { key: 'sceneSeconds', label: '单场时长（秒）', unit: '秒', desc: '逐场预计时长的合法区间；任一场超出上限即校验不通过。' },
}
const fields = computed<FieldSpec[]>(() => (
  isScreenplay.value
    ? [FIELDS.seconds, FIELDS.words, FIELDS.scenes, FIELDS.sceneSeconds]
    : [FIELDS.chapterWords]
))

const SOURCE_LABELS: Record<Exclude<WritingParamSource, 'project'>, string> = {
  'project-file': '00-剧本设定.md',
  global: '全局写作参数',
  factory: '出厂默认',
}

/** 继承来源（不含项目覆盖）：用于「跟随继承」时的值来源说明 */
function sourceLabel(key: FieldKey): string {
  const data = payload.value
  if (!data) return ''
  const source = key === 'chapterWords' ? data.sources.chapterWords : data.sources.screenplay[key]
  if (source === 'project') {
    return key !== 'chapterWords' && data.projectFile?.[key] ? SOURCE_LABELS['project-file'] : SOURCE_LABELS.global
  }
  return SOURCE_LABELS[source]
}

function inheritedText(key: FieldKey): string {
  if (!payload.value) return ''
  if (key === 'chapterWords') {
    return payload.value.global.chapterWords
  }
  const fileValue = payload.value.projectFile?.[key]
  if (fileValue) return fileValue
  return payload.value.global.screenplay[key]
}

/** 展示/回填允许单值区间（a-a，来自项目剧本设定的明确目标）；保存前仍走严格区间校验 */
function parseRangeLoose(text: string): { min: number; max: number } | null {
  const parts = text.trim().split(C().writing.rangeSeparator)
  if (parts.length !== 2) return null
  const [rawMin, rawMax] = parts
  if (!/^\d+$/.test(rawMin) || !/^\d+$/.test(rawMax)) return null
  const min = Number(rawMin)
  const max = Number(rawMax)
  return Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= max ? { min, max } : null
}

function setDraftRange(key: FieldKey, text: string): void {
  const parsed = parseRangeLoose(text)
  drafts[key] = parsed ? { min: parsed.min, max: parsed.max } : { min: null, max: null }
}

function hydrate(data: ProjectWritingParamsPayload): void {
  payload.value = data
  errorText.value = ''
  const project: ProjectWritingParams = data.project
  custom.chapterWords = Boolean(project.chapterWords)
  setDraftRange('chapterWords', project.chapterWords ?? data.effective.chapterWords)
  for (const key of ['seconds', 'words', 'scenes', 'sceneSeconds'] as const) {
    const own = project.screenplay?.[key]
    custom[key] = Boolean(own)
    setDraftRange(key, own ?? data.effective.screenplay[key])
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
    loadError.value = `加载项目写作参数失败：${describeThrown(error)}`
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch([() => props.show, () => props.kind], ([visible]) => {
  if (visible) void load()
}, { immediate: true })

function toggleCustom(key: FieldKey, value: boolean): void {
  custom[key] = value
  errorText.value = ''
  if (value && payload.value) setDraftRange(key, inheritedText(key))
}

function draftText(key: FieldKey): string | null {
  const draft = drafts[key]
  const error = validateWordRange(draft.min ?? undefined, draft.max ?? undefined)
  if (error) {
    errorText.value = `${FIELDS[key].label}：${error}`
    return null
  }
  return formatWordRange({ min: draft.min!, max: draft.max! })
}

async function save(): Promise<void> {
  if (saving.value) return
  errorText.value = ''
  const next: { chapterWords?: string | null; screenplay?: Record<string, string | null> } = {}
  if (isScreenplay.value) {
    next.chapterWords = null
    const screenplay: Record<string, string | null> = {}
    for (const key of ['seconds', 'words', 'scenes', 'sceneSeconds'] as const) {
      if (!custom[key]) {
        screenplay[key] = null
        continue
      }
      const text = draftText(key)
      if (text === null) return
      screenplay[key] = text
    }
    next.screenplay = screenplay
  } else {
    if (custom.chapterWords) {
      const text = draftText('chapterWords')
      if (text === null) return
      next.chapterWords = text
    } else {
      next.chapterWords = null
    }
  }
  saving.value = true
  try {
    const saved = await window.inkmind.editor.saveProjectWritingParams(next)
    hydrate(saved)
    emit('saved', saved)
    message.success('项目写作参数已保存')
    emit('update:show', false)
  } catch (error) {
    errorText.value = `保存失败：${describeThrown(error)}`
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
.pwp-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
