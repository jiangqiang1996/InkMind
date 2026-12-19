<!-- 变更文件列表卡（复刻官方 packages/client/ui-deliverables ChangedFiles）：
     - 单文件仅显示 60px 头部（tile +「已编辑 文件名」+ 增删行数），多文件显示头部 + 文件名列表；
     - 超过 4 个文件折叠为前 4 行，底部「全部 N 个文件 / 收起」切换；
     - 头部/行点击展开本轮改动对比（官方在右侧栏审阅；InkMind 无独立审阅栏，内联展开同一 FileDiff 视图）；
     - 悬停 500ms 显示改动预览浮层；每行与预览均保留「恢复此版本」与批量「回滚本次落盘」安全网。 -->
<template>
  <div
    class="changed-files-card"
    :data-single="singleFile ? 'true' : undefined"
    data-testid="changed-files-card"
    @mouseleave="cancelHover"
  >
    <!-- 单文件：仅头部（官方 data-single 形态） -->
    <div
      v-if="singleFile"
      class="cf-single file-change-item"
      :data-operation="singleFile.operation"
    >
      <button
        type="button"
        class="cf-header"
        :aria-label="viewDiffLabel(singleFile)"
        @click="toggleReview(0)"
        @mouseenter="scheduleHover(0)"
        @mouseleave="cancelHover"
      >
        <span class="cf-tile" aria-hidden="true">
          <n-icon :size="20"><History v-if="singleFile.operation === 'rollback'" /><FileCheck v-else /></n-icon>
        </span>
        <span class="cf-titles">
          <span class="cf-title">{{ singleTitle }}</span>
          <span class="cf-stat">
            <span class="cf-counts"><span class="added">{{ addedText(singleFile.addedLines) }}</span><span class="deleted">{{ deletedText(singleFile.removedLines) }}</span></span>
            <span class="cf-preview-hint">{{ UI.previewHint }}</span>
          </span>
        </span>
      </button>
      <button
        type="button"
        class="cf-restore"
        :title="restoreTitle"
        @click="emit('rollback', singleFile.versionId, singleFile.filePath)"
      >{{ UI.restore }}</button>
      <span class="file-change-path visually-hidden" :title="singleFile.filePath">{{ singleFile.filePath }}</span>
    </div>

    <!-- 多文件：头部 + 折叠文件列表 -->
    <template v-else>
      <button
        type="button"
        class="cf-header"
        :aria-label="UI.openReview"
        @click="toggleReview(0)"
        @mouseenter="scheduleHover(0)"
        @mouseleave="cancelHover"
      >
        <span class="cf-tile" aria-hidden="true">
          <n-icon :size="20"><Files /></n-icon>
        </span>
        <span class="cf-titles">
          <span class="cf-title">{{ multiTitle }}</span>
          <span class="cf-stat">
            <span class="cf-counts"><span class="added">{{ addedText(totalAdded) }}</span><span class="deleted">{{ deletedText(totalDeleted) }}</span></span>
            <span class="cf-preview-hint">{{ UI.previewHint }}</span>
          </span>
        </span>
      </button>
      <ul class="cf-list">
        <li v-for="(file, index) in visibleFiles" :key="file.versionId || `${file.filePath}-${index}`">
          <div class="cf-row file-change-item" :data-operation="file.operation">
            <button
              type="button"
              class="cf-row-main"
              :aria-label="viewDiffLabel(file)"
              @click="toggleReview(index)"
              @mouseenter="scheduleHover(index)"
              @mouseleave="cancelHover"
            >
              <span class="file-change-path" :title="file.filePath">{{ file.filePath }}</span>
              <span class="cf-counts">
                <span class="added">{{ addedText(file.addedLines) }}</span>
                <span class="deleted">{{ deletedText(file.removedLines) }}</span>
              </span>
            </button>
            <button
              type="button"
              class="cf-restore"
              :title="restoreTitle"
              @click="emit('rollback', file.versionId, file.filePath)"
            >{{ UI.restore }}</button>
          </div>
        </li>
      </ul>
      <button
        v-if="foldable"
        type="button"
        class="cf-toggle"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        <span>{{ expanded ? UI.collapse : allFilesLabel }}</span>
        <n-icon :size="14"><ChevronUp v-if="expanded" /><ChevronDown v-else /></n-icon>
      </button>
      <div v-if="changes.length > 1" class="cf-batch">
        <button
          type="button"
          class="cf-batch-btn"
          :title="versionUi.rollbackBatchTitle"
          data-testid="rollback-batch"
          @click="emitBatchRollback"
        >{{ UI.restoreBatch }}</button>
      </div>
    </template>

    <!-- 悬停改动预览（官方 ChangedFilePreview HoverCard：500ms 延迟） -->
    <div v-if="hoverFile" class="cf-hover-preview" data-changes-hover-preview>
      <div class="cf-preview-path" data-changes-preview-path>{{ hoverFile.filePath }}</div>
      <div class="cf-diff-body">
        <p v-if="hoverState.status === 'loading'" class="cf-diff-status" role="status">{{ UI.diffLoading }}</p>
        <p v-else-if="hoverState.status === 'error'" class="cf-diff-status error">{{ hoverState.error }}</p>
        <p v-else-if="!hoverState.preview?.lines.length" class="cf-diff-status">{{ UI.diffUnchanged }}</p>
        <template v-else>
          <div
            v-for="(line, index) in hoverState.preview.lines"
            :key="index"
            class="cf-diff-line"
            :data-kind="line.kind"
          >{{ signOf(line.kind) }}{{ line.text }}</div>
        </template>
      </div>
    </div>

    <!-- 点击展开的本轮改动对比（官方侧栏 ReviewTab 的 FileDiff 视图内联承载） -->
    <section
      v-if="reviewFile && reviewState"
      class="cf-review"
      :data-changes-review="reviewState.status"
      :data-review-state="reviewState.status"
    >
      <header class="cf-review-head">
        <span class="cf-review-path file-change-path" :title="reviewFile.filePath">{{ reviewFile.filePath }}</span>
        <span class="cf-counts">
          <span class="added">{{ addedText(reviewFile.addedLines) }}</span>
          <span class="deleted">{{ deletedText(reviewFile.removedLines) }}</span>
        </span>
        <button
          type="button"
          class="cf-restore"
          :title="restoreTitle"
          @click="emit('rollback', reviewFile.versionId, reviewFile.filePath)"
        >{{ UI.restore }}</button>
        <button type="button" class="cf-icon-btn" :aria-label="UI.close" :title="UI.close" @click="closeReview">
          <n-icon :size="14"><X /></n-icon>
        </button>
      </header>
      <div class="cf-diff-body cf-review-body">
        <p v-if="reviewState.status === 'loading'" class="cf-diff-status" role="status">{{ UI.diffLoading }}</p>
        <div v-else-if="reviewState.status === 'error'" class="cf-diff-status error">
          <span>{{ reviewState.error }}</span>
          <button type="button" class="cf-retry" @click="retryReview">{{ UI.retry }}</button>
        </div>
        <p v-else-if="!reviewState.preview?.lines.length" class="cf-diff-status">{{ reviewState.created ? UI.diffCreated : reviewState.deleted ? UI.diffDeleted : UI.diffUnchanged }}</p>
        <template v-else>
          <p v-if="reviewState.created || reviewState.deleted" class="cf-diff-status">
            {{ reviewState.created ? UI.diffCreated : UI.diffDeleted }}
          </p>
          <div
            v-for="(line, index) in reviewState.preview.lines"
            :key="index"
            class="cf-diff-line"
            :data-kind="line.kind"
          >{{ signOf(line.kind) }}{{ line.text }}</div>
          <p v-if="(reviewState.preview.omitted ?? 0) > 0" class="cf-diff-status">
            {{ truncatedLabel(reviewState.preview.omitted) }}
          </p>
        </template>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, reactive, ref } from 'vue'
import { NIcon } from 'naive-ui'
import { ChevronDown, ChevronUp, FileCheck, Files, History, X } from '@vicons/tabler'
import type { FileChangeSummary } from '@shared/types'
import { buildVersionPreview, type VersionPreview } from '@shared/version-preview'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { describeThrown } from '../../../utils/errors'

interface DiffState {
  status: 'loading' | 'loaded' | 'error'
  preview?: VersionPreview
  created?: boolean
  deleted?: boolean
  error?: string
}

const props = defineProps<{ changes: FileChangeSummary[] }>()
const emit = defineEmits<{
  rollback: [versionId: string, filePath: string]
  'rollback-batch': [items: Array<{ versionId: string; filePath: string }>]
}>()

const UI = C().fileChanges
const versionUi = C().ui.versionHistory
const restoreTitle = C().ui.chatMessageActions.restoreVersionTitle
const COLLAPSED_ROWS = 4

const expanded = ref(false)
const reviewIndex = ref<number | null>(null)
const hoverIndex = ref<number | null>(null)
const diffStates = reactive(new Map<string, DiffState>())
let hoverTimer: number | undefined
let alive = true
onUnmounted(() => {
  alive = false
  if (hoverTimer !== undefined) window.clearTimeout(hoverTimer)
})

const total = computed(() => props.changes.length)
const singleFile = computed(() => (props.changes.length === 1 ? props.changes[0] : undefined))
const visibleFiles = computed(() =>
  expanded.value || props.changes.length <= COLLAPSED_ROWS ? props.changes : props.changes.slice(0, COLLAPSED_ROWS))
const foldable = computed(() => props.changes.length > COLLAPSED_ROWS)
const totalAdded = computed(() => props.changes.reduce((sum, item) => sum + item.addedLines, 0))
const totalDeleted = computed(() => props.changes.reduce((sum, item) => sum + item.removedLines, 0))
const singleTitle = computed(() => replacePlaceholder(UI.editedSingle, '{name}', baseName(props.changes[0]?.filePath ?? '')))
const multiTitle = computed(() => replacePlaceholder(UI.editedCount, '{count}', String(total.value)))
const allFilesLabel = computed(() => replacePlaceholder(UI.allFiles, '{count}', String(total.value)))

const hoverFile = computed(() => (hoverIndex.value === null ? undefined : props.changes[hoverIndex.value]))
const hoverState = computed<DiffState>(() => {
  const file = hoverFile.value
  if (!file) return { status: 'loading' }
  return diffStates.get(file.versionId) ?? { status: 'loading' }
})
const reviewFile = computed(() => (reviewIndex.value === null ? undefined : props.changes[reviewIndex.value]))
const reviewState = computed<DiffState | undefined>(() => {
  const file = reviewFile.value
  return file ? diffStates.get(file.versionId) : undefined
})

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index === -1 ? normalized : normalized.slice(index + 1)
}
function addedText(count: number): string {
  return replacePlaceholder(UI.added, '{count}', String(count))
}
function deletedText(count: number): string {
  return replacePlaceholder(UI.deleted, '{count}', String(count))
}
function viewDiffLabel(file: FileChangeSummary): string {
  return replacePlaceholder(UI.viewDiff, '{name}', file.filePath)
}
function truncatedLabel(count: number): string {
  return replacePlaceholder(UI.diffTruncated, '{count}', String(count))
}
function signOf(kind: string): string {
  return kind === 'add' ? '+' : kind === 'del' ? '−' : ''
}

function ensureDiff(file: FileChangeSummary): void {
  const versionId = file.versionId
  if (!versionId) {
    diffStates.set('', { status: 'error', error: UI.diffMissing })
    return
  }
  if (diffStates.has(versionId)) return
  if (typeof window === 'undefined' || typeof window.inkmind?.agent?.getVersionDiff !== 'function') {
    diffStates.set(versionId, { status: 'error', error: UI.diffMissing })
    return
  }
  diffStates.set(versionId, { status: 'loading' })
  void window.inkmind.agent.getVersionDiff({ versionId }).then(diff => {
    if (!alive) return
    diffStates.set(versionId, {
      status: 'loaded',
      preview: buildVersionPreview(diff.beforeContent, diff.afterContent, { context: 3, maxLines: 400 }),
      created: diff.beforeContent === '',
      deleted: diff.afterContent === '',
    })
  }, error => {
    if (!alive) return
    diffStates.set(versionId, { status: 'error', error: describeThrown(error, UI.diffError) })
  })
}

function scheduleHover(index: number): void {
  cancelHover()
  const file = props.changes[index]
  if (!file) return
  const versionId = file.versionId
  hoverTimer = window.setTimeout(() => {
    hoverTimer = undefined
    const currentIndex = props.changes.findIndex(item => item.versionId === versionId)
    const current = currentIndex >= 0 ? props.changes[currentIndex] : undefined
    if (!current) return
    ensureDiff(current)
    hoverIndex.value = currentIndex
  }, C().ui.fileChangesHoverDelayMs)
}

function cancelHover(): void {
  if (hoverTimer !== undefined) {
    window.clearTimeout(hoverTimer)
    hoverTimer = undefined
  }
  hoverIndex.value = null
}

function toggleReview(index: number): void {
  cancelHover()
  if (reviewIndex.value === index) {
    reviewIndex.value = null
    return
  }
  const file = props.changes[index]
  if (!file) return
  reviewIndex.value = index
  ensureDiff(file)
}

function closeReview(): void {
  reviewIndex.value = null
}

function retryReview(): void {
  const file = reviewFile.value
  if (!file) return
  diffStates.delete(file.versionId)
  ensureDiff(file)
}

function emitBatchRollback(): void {
  emit('rollback-batch', props.changes.map(item => ({ versionId: item.versionId, filePath: item.filePath })))
}
</script>

<style scoped>
.changed-files-card {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin-top: var(--ink-sp-2);
  overflow: hidden;
  border: 0.5px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel-sub);
  color: var(--ink-text);
  font-size: var(--ink-fs-xs);
}
.changed-files-card[data-single='true'] { border-color: var(--ink-line); }
.cf-single { display: flex; align-items: center; min-width: 0; }
.cf-single .cf-header { flex: 1 1 auto; min-width: 0; }
.cf-single .cf-restore { margin-right: var(--ink-sp-2); }
.cf-header {
  display: flex;
  align-items: center;
  gap: 10px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 60px;
  margin: 0;
  padding: 8px 10px;
  border: 0;
  background: var(--ink-panel-sub);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease;
}
.cf-header:hover { background: var(--ink-surface-hover); }
.cf-header:focus-visible { outline: none; background: var(--ink-surface-hover); box-shadow: inset 0 0 0 2px var(--ink-accent); }
.cf-tile {
  display: grid;
  flex: 0 0 40px;
  place-items: center;
  width: 40px;
  height: 40px;
  border: 0.5px solid var(--ink-line);
  border-radius: 10px;
  background: var(--ink-panel);
  color: var(--ink-accent);
}
.cf-titles { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; }
.cf-title {
  overflow: hidden;
  color: var(--ink-text);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cf-stat { display: inline-flex; align-items: center; min-width: 0; color: var(--ink-text-disabled); font-size: 10px; line-height: 16px; }
.cf-counts { display: inline-flex; flex: none; gap: 6px; font-family: var(--ink-font-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
.added { color: var(--ink-success); }
.deleted { color: var(--ink-error); }
.cf-preview-hint { display: none; }
.cf-header:hover .cf-counts,
.cf-header:focus-visible .cf-counts { display: none; }
.cf-header:hover .cf-preview-hint,
.cf-header:focus-visible .cf-preview-hint { display: inline; }
.cf-restore {
  flex: none;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--ink-radius-xs);
  background: transparent;
  color: var(--ink-accent);
  cursor: pointer;
  font-size: var(--ink-fs-micro);
  white-space: nowrap;
}
.cf-restore:hover { background: var(--ink-accent-soft); }
.cf-restore:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.cf-list { margin: 0; padding: 0; list-style: none; border-top: 0.5px solid var(--ink-line); }
.cf-row { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 0 10px 0 0; }
.cf-row-main {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  box-sizing: border-box;
  min-width: 0;
  min-height: 32px;
  margin: 0;
  padding: 7px 4px 7px 14px;
  border: 0;
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.cf-row-main:hover { background: var(--ink-surface-hover); }
.cf-row-main:focus-visible { outline: none; background: var(--ink-surface-hover); box-shadow: inset 0 0 0 2px var(--ink-accent); }
.cf-row .file-change-path,
.cf-review-path { flex: 1 1 auto; min-width: 0; overflow: hidden; font-family: var(--ink-font-mono); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.cf-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  border-top: 0.5px solid var(--ink-line);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  text-align: left;
}
.cf-toggle:hover { background: var(--ink-surface-hover); }
.cf-batch { display: flex; justify-content: flex-end; padding: 0 10px 8px; }
.cf-batch-btn {
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-micro);
}
.cf-batch-btn:hover { color: var(--ink-accent); }

/* 悬停预览浮层与内联 review 面板共用 diff 行渲染 */
.cf-hover-preview {
  position: absolute;
  z-index: 5;
  top: 58px;
  right: 8px;
  left: 8px;
  display: flex;
  flex-direction: column;
  max-height: 260px;
  overflow: hidden;
  border: 0.5px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  pointer-events: none;
}
.cf-preview-path { padding: 6px 10px; border-bottom: 0.5px solid var(--ink-line); color: var(--ink-text-sub); font-family: var(--ink-font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cf-diff-body { flex: 1 1 auto; min-height: 0; padding: 6px 0; overflow: auto; white-space: pre-wrap; word-break: break-word; }
.cf-diff-line { padding: 0 10px; color: var(--ink-text-sub); font: 11px/1.55 var(--ink-font-mono); white-space: pre-wrap; }
.cf-diff-line[data-kind='add'] { color: var(--ink-success); background: var(--ink-surface-success); }
.cf-diff-line[data-kind='del'] { color: var(--ink-error); background: var(--ink-surface-error); }
.cf-diff-line[data-kind='gap'] { color: var(--ink-text-disabled); font-style: italic; }
.cf-diff-status { margin: 0; padding: 4px 10px; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.cf-diff-status.error { color: var(--ink-error); }
.cf-review { border-top: 0.5px solid var(--ink-line); }
.cf-review-head { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 0.5px solid var(--ink-line); }
.cf-review-body { max-height: 280px; }
.cf-icon-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: var(--ink-radius-xs);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
}
.cf-icon-btn:hover { background: var(--ink-surface-hover); color: var(--ink-text); }
.cf-retry { margin-left: 6px; padding: 0; border: 0; background: transparent; color: var(--ink-accent); cursor: pointer; font-size: var(--ink-fs-micro); }
</style>
