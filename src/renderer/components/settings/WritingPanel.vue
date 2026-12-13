<template>
  <div class="writing-panel">
    <n-alert v-if="loadFailed" :title="UI.loadFailed" type="error" show-icon :closable="false">
      <template #default>
        <n-button size="small" @click="load">{{ retryLabel }}</n-button>
      </template>
    </n-alert>
    <p v-if="!loadFailed" class="writing-hint">{{ fill(UI.subtitle, '{default}', defaultRange) }}</p>
    <div v-if="!loadFailed" class="writing-range" role="group" :aria-label="UI.title">
      <span class="writing-bound">{{ UI.minLabel }}</span>
      <n-input-number
        v-model:value="min"
        class="writing-bound-input"
        :min="0"
        :max="UI_MAX"
        :show-button="false"
        data-testid="writing-min"
        :aria-label="UI.minLabel"
        @update:value="onInput"
      />
      <span class="writing-sep">-</span>
      <span class="writing-bound">{{ UI.maxLabel }}</span>
      <n-input-number
        v-model:value="max"
        class="writing-bound-input"
        :min="0"
        :max="UI_MAX"
        :show-button="false"
        data-testid="writing-max"
        :aria-label="UI.maxLabel"
        @update:value="onInput"
      />
      <n-button size="small" type="primary" :loading="saving" :disabled="!dirty || validationError !== null" data-testid="writing-save" @click="save">
        {{ UI.save }}
      </n-button>
    </div>
    <p v-if="!loadFailed && error" class="writing-error" data-testid="writing-error">{{ error }}</p>
    <p v-else-if="!loadFailed && min !== null && max !== null" class="writing-preview" data-testid="writing-preview">
      {{ fill(fill(UI.preview, '{min}', String(min)), '{max}', String(max)) }}
    </p>

    <section v-if="!loadFailed" class="writing-subsection" aria-labelledby="screenplay-params-title">
      <h3 id="screenplay-params-title" class="writing-subtitle">{{ SP.title }}</h3>
      <p class="writing-hint">{{ SP.subtitle }}</p>
      <div class="writing-range" role="group" :aria-label="SP.secondsLabel">
        <span class="writing-bound">{{ SP.secondsLabel }}</span>
        <n-input-number
          v-model:value="drama.seconds.min"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-seconds-min"
          :aria-label="`${SP.secondsLabel}下限`"
          @update:value="onInput"
        />
        <span class="writing-sep">-</span>
        <n-input-number
          v-model:value="drama.seconds.max"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-seconds-max"
          :aria-label="`${SP.secondsLabel}上限`"
          @update:value="onInput"
        />
      </div>
      <div class="writing-range" role="group" :aria-label="SP.wordsLabel">
        <span class="writing-bound">{{ SP.wordsLabel }}</span>
        <n-input-number
          v-model:value="drama.words.min"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-words-min"
          :aria-label="`${SP.wordsLabel}下限`"
          @update:value="onInput"
        />
        <span class="writing-sep">-</span>
        <n-input-number
          v-model:value="drama.words.max"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-words-max"
          :aria-label="`${SP.wordsLabel}上限`"
          @update:value="onInput"
        />
      </div>
      <div class="writing-range" role="group" :aria-label="SP.scenesLabel">
        <span class="writing-bound">{{ SP.scenesLabel }}</span>
        <n-input-number
          v-model:value="drama.scenes.min"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-scenes-min"
          :aria-label="`${SP.scenesLabel}下限`"
          @update:value="onInput"
        />
        <span class="writing-sep">-</span>
        <n-input-number
          v-model:value="drama.scenes.max"
          class="writing-bound-input"
          :min="0"
          :max="UI_MAX"
          :show-button="false"
          data-testid="screenplay-scenes-max"
          :aria-label="`${SP.scenesLabel}上限`"
          @update:value="onInput"
        />
      </div>
      <p v-if="dramaPreview" class="writing-preview" data-testid="screenplay-preview">{{ dramaPreview }}</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { effectiveChapterWords, parseWordRange, validateWordRange, type WordRange } from '@shared/writing-range'
import { effectiveScriptRanges } from '@shared/script-format'
import { usePanelDirtyFlag } from './useDraftPanel'
import { describeThrown } from '../../utils/errors'

const UI = C().writing.ui
const SP = C().writing.screenplay.ui

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder
/** 输入框上限（区间上限的合法最大值，真源 constants writing.rangeMaxValue） */
const UI_MAX = C().writing.rangeMaxValue
/** 出厂默认区间（提示行展示；落盘缺失/非法时保存按钮的底表） */
const defaultRange = C().writing.defaultChapterWords
/** 加载失败重试文案（与设置页其余面板同源） */
const retryLabel = C().settings.ui.retry

interface RangeDraft {
  min: number | null
  max: number | null
}

const message = useMessage()
const min = ref<number | null>(null)
const max = ref<number | null>(null)
const saved = ref<WordRange | null>(null)
const saving = ref(false)
/** 取值校验失败原因（与主进程 SAVE 共用 shared/writing-range 的同一判定） */
const error = ref<string | null>(null)
/** 加载失败槽（面板本地）：读取失败时不渲染可保存的表单，只提示重试（防把默认值写盘覆盖磁盘值） */
const loadFailed = ref(false)

const drama = reactive<{ seconds: RangeDraft; words: RangeDraft; scenes: RangeDraft }>({
  seconds: { min: null, max: null },
  words: { min: null, max: null },
  scenes: { min: null, max: null },
})
const dramaSaved = ref<{ seconds: WordRange; words: WordRange; scenes: WordRange } | null>(null)

const dirty = computed(() => {
  const chapterDirty = !saved.value || min.value === null || max.value === null
    ? false
    : min.value !== saved.value.min || max.value !== saved.value.max
  if (!dramaSaved.value) return chapterDirty
  const same = (draft: RangeDraft, baseline: WordRange): boolean =>
    draft.min === baseline.min && draft.max === baseline.max
  const dramaDirty = !same(drama.seconds, dramaSaved.value.seconds)
    || !same(drama.words, dramaSaved.value.words)
    || !same(drama.scenes, dramaSaved.value.scenes)
  return chapterDirty || dramaDirty
})

/** 取值校验（与保存错误分开）：保存失败不应让「合法但未落盘」的输入被当成干净态放走 */
function rangeReason(draft: RangeDraft): string | null {
  if (draft.min === null || draft.max === null) return UI.rangeEmpty
  return validateWordRange(draft.min, draft.max)
}

const validationError = computed(() => {
  if (min.value === null || max.value === null) return UI.rangeEmpty
  return validateWordRange(min.value, max.value)
    ?? rangeReason(drama.seconds)
    ?? rangeReason(drama.words)
    ?? rangeReason(drama.scenes)
})

const dramaPreview = computed(() => {
  if (drama.seconds.min === null || drama.seconds.max === null
    || drama.words.min === null || drama.words.max === null
    || drama.scenes.min === null || drama.scenes.max === null) return ''
  return `${SP.secondsLabel} ${drama.seconds.min}–${drama.seconds.max} 秒 · ${SP.wordsLabel} ${drama.words.min}–${drama.words.max} 字 · ${SP.scenesLabel} ${drama.scenes.min}–${drama.scenes.max} 场`
})

usePanelDirtyFlag('writing', () => dirty.value)

/** 输入即时校验：非法值给出中文原因并禁用保存（主进程仍有第二道独立复核） */
function onInput(): void {
  if (min.value === null || max.value === null) {
    error.value = UI.rangeEmpty
    return
  }
  error.value = validationError.value
}

function assignRange(target: RangeDraft, range: WordRange): void {
  target.min = range.min
  target.max = range.max
}

function assignChapter(range: WordRange): void {
  saved.value = { min: range.min, max: range.max }
  min.value = range.min
  max.value = range.max
}

async function load(): Promise<void> {
  loadFailed.value = false
  try {
    const response = await window.inkmind.writing.get()
    assignChapter(parseWordRange(response.chapterWords) ?? effectiveChapterWords(null))
    const ranges = effectiveScriptRanges(response.screenplay?.words, response.screenplay?.seconds, response.screenplay?.scenes)
    const seconds = ranges.seconds ?? { min: 60, max: 120 }
    const words = ranges.words ?? { min: 300, max: 600 }
    const scenes = ranges.scenes ?? { min: 3, max: 6 }
    dramaSaved.value = { seconds, words, scenes }
    assignRange(drama.seconds, seconds)
    assignRange(drama.words, words)
    assignRange(drama.scenes, scenes)
    error.value = null
  } catch (e) {
    loadFailed.value = true
    void window.inkmind.log.write('error', `加载写作参数失败: ${e}`, 'writing-panel')
  }
}

async function save(): Promise<void> {
  if (min.value === null || max.value === null) {
    error.value = UI.rangeEmpty
    return
  }
  const reason = validationError.value
  if (reason) {
    error.value = reason
    return
  }
  saving.value = true
  try {
    const response = await window.inkmind.writing.save({
      min: min.value,
      max: max.value,
      screenplay: {
        seconds: { min: drama.seconds.min!, max: drama.seconds.max! },
        words: { min: drama.words.min!, max: drama.words.max! },
        scenes: { min: drama.scenes.min!, max: drama.scenes.max! },
      },
    })
    assignChapter(parseWordRange(response.chapterWords) ?? { min: min.value, max: max.value })
    if (response.screenplay) {
      const ranges = effectiveScriptRanges(response.screenplay.words, response.screenplay.seconds, response.screenplay.scenes)
      const seconds = ranges.seconds ?? { min: drama.seconds.min!, max: drama.seconds.max! }
      const words = ranges.words ?? { min: drama.words.min!, max: drama.words.max! }
      const scenes = ranges.scenes ?? { min: drama.scenes.min!, max: drama.scenes.max! }
      dramaSaved.value = { seconds, words, scenes }
      assignRange(drama.seconds, seconds)
      assignRange(drama.words, words)
      assignRange(drama.scenes, scenes)
    }
    error.value = null
    message.success(SP.saved)
  } catch (e) {
    error.value = describeThrown(e, UI.saveFailed)
    void window.inkmind.log.write('error', `保存写作参数失败: ${e}`, 'writing-panel')
  } finally {
    saving.value = false
  }
}

onMounted(() => { void load() })
</script>

<style scoped>
.writing-panel { display: grid; gap: var(--ink-sp-4); }
.writing-subsection { display: grid; gap: var(--ink-sp-2); padding-top: var(--ink-sp-3); border-top: 1px solid var(--ink-line); }
.writing-subtitle { margin: 0; font-size: var(--ink-fs-base); color: var(--ink-text); }
.writing-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
.writing-range { display: flex; align-items: center; gap: var(--ink-sp-2); flex-wrap: wrap; }
.writing-bound { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.writing-bound-input { width: 140px; }
.writing-sep { color: var(--ink-text-sub); }
.writing-preview { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); margin: 0; }
.writing-error { color: var(--ink-error); font-size: var(--ink-fs-xs); margin: 0; }
</style>
