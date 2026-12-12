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
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { effectiveChapterWords, parseWordRange, validateWordRange } from '@shared/writing-range'
import { usePanelDirtyFlag } from './useDraftPanel'
import { describeThrown } from '../../utils/errors'

const UI = C().writing.ui

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder
/** 输入框上限（区间上限的合法最大值，真源 constants writing.rangeMaxValue） */
const UI_MAX = C().writing.rangeMaxValue
/** 出厂默认区间（提示行展示；落盘缺失/非法时保存按钮的底表） */
const defaultRange = C().writing.defaultChapterWords
/** 加载失败重试文案（与设置页其余面板同源） */
const retryLabel = C().settings.ui.retry

const message = useMessage()
const min = ref<number | null>(null)
const max = ref<number | null>(null)
const saved = ref<{ min: number; max: number } | null>(null)
const saving = ref(false)
/** 取值校验失败原因（与主进程 SAVE 共用 shared/writing-range 的同一判定） */
const error = ref<string | null>(null)
/** 加载失败槽（面板本地）：读取失败时不渲染可保存的表单，只提示重试（防把默认值写盘覆盖磁盘值） */
const loadFailed = ref(false)

const dirty = computed(() => {
  if (!saved.value || min.value === null || max.value === null) return false
  return min.value !== saved.value.min || max.value !== saved.value.max
})

/** 取值校验（与保存错误分开）：保存失败不应让「合法但未落盘」的输入被当成干净态放走 */
const validationError = computed(() => {
  if (min.value === null || max.value === null) return UI.rangeEmpty
  return validateWordRange(min.value, max.value)
})

usePanelDirtyFlag('writing', () => dirty.value)

/** 输入即时校验：非法值给出中文原因并禁用保存（主进程仍有第二道独立复核） */
function onInput(): void {
  if (min.value === null || max.value === null) {
    error.value = UI.rangeEmpty
    return
  }
  error.value = validateWordRange(min.value, max.value)
}

async function load(): Promise<void> {
  loadFailed.value = false
  try {
    const response = await window.inkmind.writing.get()
    const range = parseWordRange(response.chapterWords) ?? effectiveChapterWords(null)
    saved.value = { min: range.min, max: range.max }
    min.value = range.min
    max.value = range.max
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
  const reason = validateWordRange(min.value, max.value)
  if (reason) {
    error.value = reason
    return
  }
  saving.value = true
  try {
    const response = await window.inkmind.writing.save({ min: min.value, max: max.value })
    const range = parseWordRange(response.chapterWords) ?? { min: min.value, max: max.value }
    saved.value = { min: range.min, max: range.max }
    min.value = range.min
    max.value = range.max
    error.value = null
    message.success(UI.saved)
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
.writing-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
.writing-range { display: flex; align-items: center; gap: var(--ink-sp-2); flex-wrap: wrap; }
.writing-bound { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.writing-bound-input { width: 140px; }
.writing-sep { color: var(--ink-text-sub); }
.writing-preview { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); margin: 0; }
.writing-error { color: var(--ink-error); font-size: var(--ink-fs-xs); margin: 0; }
</style>
