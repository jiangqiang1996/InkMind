<!-- 获取模型弹窗：打开即拉取供应商模型清单，勾选后批量保存（手动添加在独立弹窗）。 -->
<template>
  <n-modal
    :show="props.show"
    preset="card"
    :title="UI.getModels"
    :aria-label="UI.getModels"
    class="ink-modal-lg"
    :mask-closable="false"
    :closable="!busy"
    :close-on-esc="!busy"
    @update:show="handleShowUpdate"
  >
    <div class="fetch-dialog-body">
      <p class="fetch-hint">{{ UI.getModelsHint }}</p>

      <div v-if="isLoading" class="fetch-loading">{{ UI.getModelsLoading }}</div>

      <div v-else-if="errorText" class="fetch-error">
        <n-alert :title="errorText" type="error" show-icon />
        <div class="fetch-actions">
          <n-button size="small" @click="handleDiscover">{{ UI.getModelsRetry }}</n-button>
          <n-button size="small" text type="primary" @click="emitManual">{{ UI.getModelsManualAdd }}</n-button>
        </div>
      </div>

      <div v-else-if="showResults && discoveredModels.length === 0" class="fetch-empty">
        <p class="fetch-empty-text">{{ UI.getModelsEmpty }}</p>
        <div class="fetch-actions">
          <n-button size="small" @click="handleDiscover">{{ UI.getModelsRetry }}</n-button>
          <n-button size="small" type="primary" @click="emitManual">{{ UI.getModelsManualAdd }}</n-button>
        </div>
      </div>

      <template v-else-if="showResults">
        <div class="fetch-toolbar">
          <span class="fetch-count">{{ selectedCountText }}</span>
          <div class="fetch-toolbar-actions">
            <n-button size="small" text :disabled="selectableModels.length === 0 || busy" @click="toggleAll">
              {{ allSelected ? UI.getModelsClearAll : UI.getModelsSelectAll }}
            </n-button>
            <n-button size="small" text :disabled="busy" @click="handleDiscover">
              {{ UI.getModelsRetry }}
            </n-button>
          </div>
        </div>
        <div v-if="selectableModels.length === 0" class="fetch-all-added">{{ UI.getModelsAllAdded }}</div>
        <!-- 全部已添加也照常列出（置灰 + 已添加标签）：让用户看见哪些模型已在该供应商下，而不是只剩一句提示 -->
        <div class="fetch-list">
          <div
            v-for="model in discoveredModels"
            :key="model.id"
            class="fetch-item"
            :class="{ added: isExisting(model) }"
            @click="toggleModel(model)"
          >
            <n-checkbox
              :checked="isSelected(model)"
              :disabled="isExisting(model) || busy"
              :aria-label="`选择模型 ${displayModelId(model.id)}`"
              @click.stop
              @update:checked="(checked: boolean) => setSelected(model, checked)"
            />
            <span class="fetch-main">
              <span class="fetch-name">{{ model.label || model.name || displayModelId(model.id) }}</span>
              <span class="fetch-id ink-mono">{{ displayModelId(model.id) }}</span>
              <span class="fetch-meta">
                <span class="fetch-chip">{{ contextText(model) }}</span>
                <span v-if="thinkingText(model)" class="fetch-chip">{{ thinkingText(model) }}</span>
              </span>
            </span>
            <n-tag v-if="isExisting(model)" size="small" type="success">{{ UI.getModelsAlreadyAdded }}</n-tag>
          </div>
        </div>
      </template>

      <div v-else class="fetch-loading">{{ UI.getModelsLoading }}</div>
    </div>
    <template #footer>
      <n-button :disabled="busy" @click="requestClose">{{ FORM.cancel }}</n-button>
      <n-button type="primary" :loading="submitting" :disabled="busy || selectedModels.length === 0" @click="handleSave">
        {{ saveText }}
      </n-button>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Model, Provider } from '@shared/types'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { THINKING_LEVELS } from '@shared/reasoning-efforts'
import { displayModelId as displayModelIdOf } from '../../utils/model-display'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'
import type { DiscoverState } from '../../stores/settings'

interface Props {
  show: boolean
  provider: Provider
  /** 该供应商已保存的模型（决定「已添加」禁用态） */
  models: Model[]
  discoverState: DiscoverState
  discoverError: string
  discoveredModels: Model[]
  discoveredProviderId: string | null
  /** 批量保存勾选模型；返回 true 关闭弹窗（失败 toast/保留打开由父级裁决） */
  onSaveSelected: (providerId: string, models: Model[]) => Promise<boolean>
}

const props = defineProps<Props>()
const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'discover', providerId: string): void
  (e: 'cancelDiscover'): void
  (e: 'manual'): void
}>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui
const FORM = C().settings.form
const { confirm } = useConfirmDialog()

const selectedIds = ref<string[]>([])
const submitting = ref(false)

const isDiscovering = computed(() => props.discoverState === 'fetching' && props.discoveredProviderId === props.provider.id)
const discoverBelongsToProvider = computed(() => props.discoveredProviderId === props.provider.id)
const showResults = computed(() => discoverBelongsToProvider.value && props.discoverState === 'success')
const errorText = computed(() => (discoverBelongsToProvider.value && props.discoverState === 'error'
  ? props.discoverError || UI.discoverFailed
  : ''))
const busy = computed(() => isDiscovering.value || submitting.value)
/** 打开后到首轮结果前（idle 的一瞬）也按加载态展示，避免空帧 */
const isLoading = computed(() => isDiscovering.value || (props.show && props.discoverState === 'idle' && !showResults.value && !errorText.value))

const existingIds = computed(() => new Set(props.models.map(model => model.id)))
const selectableModels = computed(() => props.discoveredModels.filter(model => !existingIds.value.has(model.id)))
const selectedModels = computed(() => selectableModels.value.filter(model => selectedIds.value.includes(model.id)))
const allSelected = computed(() => selectableModels.value.length > 0 && selectedModels.value.length === selectableModels.value.length)
const selectedCountText = computed(() => {
  const template = replacePlaceholder(UI.getModelsSelectedCount, '{total}', String(props.discoveredModels.length))
  return replacePlaceholder(template, '{selected}', String(selectedModels.value.length))
})
const saveText = computed(() => replacePlaceholder(UI.getModelsSave, '{count}', String(selectedModels.value.length)))

/** 勾选是用户输入：关闭设置窗/切页前纳入未保存草稿守卫 */
usePanelDirtyFlag('providers', () => props.show && selectedModels.value.length > 0)

function displayModelId(id: string): string {
  return displayModelIdOf(props.provider.id, id)
}

function isExisting(model: Model): boolean {
  return existingIds.value.has(model.id)
}

function isSelected(model: Model): boolean {
  return selectedIds.value.includes(model.id)
}

function setSelected(model: Model, checked: boolean): void {
  if (isExisting(model) || busy.value) return
  selectedIds.value = checked
    ? Array.from(new Set([...selectedIds.value, model.id]))
    : selectedIds.value.filter(id => id !== model.id)
}

function toggleModel(model: Model): void {
  if (isExisting(model) || busy.value) return
  setSelected(model, !isSelected(model))
}

function toggleAll(): void {
  if (busy.value) return
  selectedIds.value = allSelected.value ? [] : selectableModels.value.map(model => model.id)
}

/** 容量展示：1M / 262K / 1049K 一类紧凑形态；等于出厂默认值时标注「默认」 */
function formatContextWindow(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

function contextText(model: Model): string {
  const value = model.contextWindow ?? C().settings.modelDiscovery.defaultContextWindow
  const template = value === C().settings.modelDiscovery.defaultContextWindow
    ? UI.getModelsContextDefault
    : UI.getModelsContext
  return replacePlaceholder(template, '{size}', formatContextWindow(value))
}

/** 思考档位展示：只列模型条目的 capability 声明（不猜、不补默认档） */
function thinkingText(model: Model): string {
  const efforts = model.reasoningEfforts
  if (!efforts) return ''
  const names = C().settings.ui.thinkingLevelNames as Record<string, string>
  const levels = THINKING_LEVELS
    .filter(level => level !== 'off' && Object.prototype.hasOwnProperty.call(efforts, level))
    .map(level => names[level] ?? level)
  return levels.length > 0 ? replacePlaceholder(UI.getModelsThinking, '{levels}', levels.join('·')) : ''
}

function handleDiscover(): void {
  if (busy.value) return
  selectedIds.value = []
  emit('discover', props.provider.id)
}

function emitManual(): void {
  emit('manual')
}

async function requestClose(): Promise<void> {
  if (busy.value) return
  if (selectedModels.value.length > 0) {
    const ok = await confirm({
      title: UI.dirtyTitle,
      content: UI.getModelsDirtyClose,
      positiveText: '放弃',
      negativeText: FORM.cancel,
    })
    if (!ok) return
  }
  emit('cancelDiscover')
  emit('update:show', false)
}

function handleShowUpdate(next: boolean): void {
  if (next) {
    emit('update:show', true)
    return
  }
  void requestClose()
}

async function handleSave(): Promise<void> {
  if (busy.value || selectedModels.value.length === 0) return
  submitting.value = true
  try {
    const saved = await props.onSaveSelected(props.provider.id, selectedModels.value)
    if (saved) {
      emit('cancelDiscover')
      emit('update:show', false)
    }
  } finally {
    submitting.value = false
  }
}

// 打开即拉取（点击卡上「获取模型」的同一拍）；关闭即清掉本次发现结果，避免下次串台。
// 不用 immediate：组件随供应商卡常驻挂载，挂载时 show=false 不得触发任何广播/清理。
watch(() => props.show, visible => {
  if (visible) {
    selectedIds.value = []
    submitting.value = false
    emit('discover', props.provider.id)
  } else {
    selectedIds.value = []
    emit('cancelDiscover')
  }
})
</script>

<style scoped>
.fetch-dialog-body { display: grid; gap: var(--ink-sp-4); }
.fetch-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.fetch-loading { padding: var(--ink-sp-5) 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-align: center; }
.fetch-error, .fetch-empty { display: grid; gap: var(--ink-sp-3); }
.fetch-empty {
  padding: var(--ink-sp-5) var(--ink-sp-4);
  border: 1px dashed var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  text-align: center;
}
.fetch-empty-text { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
.fetch-actions { display: flex; justify-content: center; gap: var(--ink-sp-2); flex-wrap: wrap; }
.fetch-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); flex-wrap: wrap; }
.fetch-count { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.fetch-toolbar-actions { display: flex; align-items: center; gap: var(--ink-sp-1); }
.fetch-list {
  display: grid;
  gap: 2px;
  align-content: start;
  max-height: min(46vh, 380px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
}
.fetch-item {
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2);
  border-radius: var(--ink-radius-sm);
  cursor: pointer;
}
.fetch-item:hover:not(.added) { background: var(--ink-surface-hover); }
.fetch-item.added { cursor: default; opacity: 0.72; }
.fetch-main { display: grid; gap: 2px; min-width: 0; flex: 1 1 auto; }
.fetch-name { color: var(--ink-text); font-size: var(--ink-fs-base); font-weight: 600; overflow-wrap: anywhere; }
.fetch-id { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); overflow-wrap: anywhere; }
.fetch-meta { display: flex; flex-wrap: wrap; gap: var(--ink-sp-1); }
.fetch-chip {
  padding: 0 var(--ink-sp-2);
  border-radius: var(--ink-radius-xs);
  background: var(--ink-surface-chip);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-micro);
  line-height: 1.7;
}
.fetch-all-added { padding: var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-align: center; }
</style>
