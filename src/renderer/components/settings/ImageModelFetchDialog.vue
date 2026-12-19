<!-- 图像供应商「获取模型」弹窗：打开即拉取模型清单，勾选后批量保存到该供应商（文本供应商同款交互）。 -->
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
        </div>
      </div>

      <div v-else-if="showResults && discoveredModels.length === 0" class="fetch-empty">
        <p class="fetch-empty-text">{{ UI.getModelsEmpty }}</p>
        <div class="fetch-actions">
          <n-button size="small" @click="handleDiscover">{{ UI.getModelsRetry }}</n-button>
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
        <div class="fetch-list">
          <div
            v-for="model in discoveredModels"
            :key="model.id"
            class="fetch-item"
            :class="{ added: isExisting(model.id) }"
            @click="toggleModel(model)"
          >
            <n-checkbox
              :checked="isSelected(model.id)"
              :disabled="isExisting(model.id) || busy"
              :aria-label="`选择模型 ${model.id}`"
              @click.stop
              @update:checked="(checked: boolean) => setSelected(model.id, checked)"
            />
            <span class="fetch-main">
              <span class="fetch-name">{{ displayName(model) }}</span>
              <span class="fetch-id ink-mono">{{ model.id }}</span>
            </span>
            <n-tag v-if="isExisting(model.id)" size="small" type="success">{{ UI.getModelsAlreadyAdded }}</n-tag>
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
import type { ImageProviderInfo } from '@shared/types/image'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'

interface DiscoveredImageModel {
  id: string
  name?: string
}

interface Props {
  show: boolean
  provider: ImageProviderInfo
  discoverState: 'idle' | 'fetching' | 'success' | 'error'
  discoverError: string
  discoveredModels: DiscoveredImageModel[]
  discoveredProviderId: string | null
  onSaveSelected: (providerId: string, models: DiscoveredImageModel[]) => Promise<boolean>
}

const props = defineProps<Props>()
const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'discover', providerId: string): void
  (e: 'cancelDiscover'): void
}>()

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
const isLoading = computed(() => isDiscovering.value || (props.show && props.discoverState === 'idle' && !showResults.value && !errorText.value))

const existingIds = computed(() => new Set(props.provider.models.map(model => model.id)))
const selectableModels = computed(() => props.discoveredModels.filter(model => !existingIds.value.has(model.id)))
const selectedModels = computed(() => selectableModels.value.filter(model => selectedIds.value.includes(model.id)))
const allSelected = computed(() => selectableModels.value.length > 0 && selectedModels.value.length === selectableModels.value.length)
const selectedCountText = computed(() => {
  const template = replacePlaceholder(UI.getModelsSelectedCount, '{total}', String(props.discoveredModels.length))
  return replacePlaceholder(template, '{selected}', String(selectedModels.value.length))
})
const saveText = computed(() => replacePlaceholder(UI.getModelsSave, '{count}', String(selectedModels.value.length)))

usePanelDirtyFlag('model-tools', () => props.show && selectedModels.value.length > 0)

function displayName(model: DiscoveredImageModel): string {
  return model.name && model.name !== model.id ? model.name : model.id
}

function isExisting(id: string): boolean {
  return existingIds.value.has(id)
}

function isSelected(id: string): boolean {
  return selectedIds.value.includes(id)
}

function setSelected(id: string, checked: boolean): void {
  if (isExisting(id) || busy.value) return
  selectedIds.value = checked
    ? Array.from(new Set([...selectedIds.value, id]))
    : selectedIds.value.filter(item => item !== id)
}

function toggleModel(model: DiscoveredImageModel): void {
  if (isExisting(model.id) || busy.value) return
  setSelected(model.id, !isSelected(model.id))
}

function toggleAll(): void {
  if (busy.value) return
  selectedIds.value = allSelected.value ? [] : selectableModels.value.map(model => model.id)
}

function handleDiscover(): void {
  if (busy.value) return
  selectedIds.value = []
  emit('discover', props.provider.id)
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

watch(() => props.show, visible => {
  if (visible) {
    selectedIds.value = []
    submitting.value = false
    emit('discover', props.provider.id)
  } else {
    selectedIds.value = []
  }
}, { immediate: true })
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
.fetch-all-added { padding: var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); text-align: center; }
</style>
