<template>
  <!-- 上下文压缩：官方 dsh-compaction-basic 的 summarizationProvider/Model 对。
       默认（空对）跟随最近一次路由请求的模型；指定固定模型用于「切到窗口更小的模型后
       摘要请求本身也可能超出窗口」的场景。设置落 settings.yaml，保存后经官方 fiber.update
       热重载压缩引擎，下一次对话生效。 -->
  <div class="compaction-panel">
    <n-alert v-if="loadFailed" :title="UI.loadFailed" type="error" show-icon :closable="false">
      <template #default>
        <n-button size="small" @click="load">{{ retryLabel }}</n-button>
      </template>
    </n-alert>
    <p class="compaction-hint">{{ UI.subtitle }}</p>
    <n-radio-group v-model:value="mode" :disabled="saving || loadFailed" data-testid="compaction-mode">
      <n-radio value="follow" data-testid="compaction-mode-follow">{{ UI.followLabel }}</n-radio>
      <n-radio value="custom" data-testid="compaction-mode-custom">{{ UI.customLabel }}</n-radio>
    </n-radio-group>
    <p v-if="mode === 'follow'" class="compaction-mode-hint">{{ UI.followHint }}</p>
    <n-select
      v-if="mode === 'custom'"
      v-model:value="modelRef"
      class="compaction-model"
      filterable
      clearable
      :options="modelOptions"
      :placeholder="UI.modelPlaceholder"
      :disabled="saving || loadFailed"
      data-testid="compaction-model"
    />
    <div class="compaction-actions">
      <n-button
        type="primary"
        size="small"
        :loading="saving"
        :disabled="!dirty || loadFailed"
        data-testid="compaction-save"
        @click="save"
      >
        {{ UI.save }}
      </n-button>
    </div>
    <p v-if="error" class="compaction-error" data-testid="compaction-error">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { useSettingsStore } from '../../stores/settings'
import { usePanelDirtyFlag } from './useDraftPanel'
import { splitSessionModelRef } from '../../utils/session-model'
import { describeThrown } from '../../utils/errors'

const UI = C().compaction.ui
const retryLabel = C().settings.ui.retry

const store = useSettingsStore()
const message = useMessage()

/** 摘要目标模式：follow = 官方默认（空对，跟随会话路由）；custom = 指定固定模型 */
const mode = ref<'follow' | 'custom'>('follow')
/** 模型完整引用（provider:model，与绑定/临时模型同形态）；custom 模式必填 */
const modelRef = ref<string | null>(null)
/** 已落盘的设置（脏判定基线；保存成功后才回写） */
const saved = ref<{ mode: 'follow' | 'custom'; modelRef: string | null }>({ mode: 'follow', modelRef: null })
const saving = ref(false)
const loadFailed = ref(false)
const error = ref<string | null>(null)

/** 可选模型（供应商 + 模型完整引用） */
const modelOptions = computed(() => store.selectableModelOptions.map(model => ({
  label: `${model.providerName} / ${model.label}`,
  value: model.id,
})))

const dirty = computed(() => mode.value !== saved.value.mode || modelRef.value !== saved.value.modelRef)
usePanelDirtyFlag('compaction', () => dirty.value)

async function load(): Promise<void> {
  loadFailed.value = false
  try {
    const response = await window.inkmind.compaction.get()
    const configured = response.provider !== '' && response.model !== ''
    saved.value = { mode: configured ? 'custom' : 'follow', modelRef: configured ? `${response.provider}:${response.model}` : null }
    mode.value = saved.value.mode
    modelRef.value = saved.value.modelRef
    error.value = null
    // 模型清单在设置窗挂载时统一加载；空清单（加载失败/尚未返回）时补一次，避免下拉无选项
    if (store.selectableModelOptions.length === 0) void store.loadModels()
  } catch (e) {
    loadFailed.value = true
    void window.inkmind.log.write('error', `加载上下文压缩设置失败: ${e}`, 'compaction-panel')
  }
}

async function save(): Promise<void> {
  error.value = null
  let payload = { provider: '', model: '' }
  if (mode.value === 'custom') {
    const parsed = modelRef.value ? splitSessionModelRef(modelRef.value) : null
    if (!parsed) {
      error.value = UI.needModel
      return
    }
    payload = parsed
  }
  saving.value = true
  try {
    const response = await window.inkmind.compaction.save(payload)
    saved.value = { mode: mode.value, modelRef: modelRef.value }
    if (response.reloaded === false) message.warning(UI.reloadFailed)
    else message.success(UI.saved)
  } catch (e) {
    error.value = describeThrown(e, UI.saveFailed)
    void window.inkmind.log.write('error', `保存上下文压缩设置失败: ${e}`, 'compaction-panel')
  } finally {
    saving.value = false
  }
}

onMounted(() => { void load() })
</script>

<style scoped>
.compaction-panel { display: grid; gap: var(--ink-sp-3); }
.compaction-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; }
/* 说明文字是可读内容（不是禁用态控件）→ 用次级文本令牌（两态均过 AA 4.5:1）；
   --ink-text-disabled 是禁用控件色，落在面板底色上只有 2.45:1 / 3.49:1（审计判 blocker） */
.compaction-mode-hint { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.6; }
.compaction-model { max-width: 420px; }
.compaction-actions { display: flex; gap: var(--ink-sp-2); }
.compaction-error { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
</style>
