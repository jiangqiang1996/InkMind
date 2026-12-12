<!-- 模型工具面板（设置「模型工具」页）：内置工具（降得快 / 朱雀检测，开关意图 + 密钥）。
     · 工具可见性唯一真源 = 「代理配置 → 工具绑定」逐代理勾选（含官方 workflow 编排工具）；
     · 开关/密钥经 main 侧热重挂即时生效，密钥内容永不回传。
     联网搜索与编排工作流都没有独立设置面：前者常驻挂载、后者恒注册，可见性一律按绑定表逐代理开放。 -->
<template>
  <div class="model-tools-panel">
    <n-alert :title="UI.introTitle" type="info" :closable="false" show-icon>
      {{ UI.introBody }}
    </n-alert>

    <!-- 内置工具：降得快 humanize_text / 朱雀检测 detect_ai_text -->
    <section class="mt-section">
      <div class="mt-section-head">
        <h3 class="mt-section-title">{{ builtinUi.sectionTitle }}</h3>
      </div>
      <p class="mt-hint">{{ builtinUi.sectionHint }}</p>
      <div v-if="builtinState === 'loading'" class="mt-loading"><n-skeleton text :repeat="3" /></div>
      <div v-else-if="builtinState === 'error'" class="mt-error">
        <n-alert :title="builtinError || builtinUi.getFailed" type="error" show-icon />
        <n-button size="small" @click="loadBuiltin">{{ settingsUi.retry }}</n-button>
      </div>
      <div v-else class="mt-list">
        <div v-for="tool in builtinTools" :key="tool.id" class="mt-card" :data-testid="`builtin-tool-${tool.id}`">
          <div class="mt-card-head">
            <div class="mt-card-title">
              <span class="mt-card-name">{{ tool.name }}</span>
              <code class="mt-tool-name">{{ tool.toolName }}</code>
            </div>
            <div class="mt-card-actions">
              <n-tag size="tiny" :bordered="false" :type="builtinStateType(tool)">{{ builtinStateLabel(tool) }}</n-tag>
              <n-switch
                :value="tool.enabled"
                :disabled="builtinBusyId !== null"
                :aria-label="builtinUi.enableLabel"
                :data-testid="`builtin-tool-switch-${tool.id}`"
                @update:value="(value: boolean) => handleToggleBuiltin(tool, value)"
              />
            </div>
          </div>
          <p class="mt-hint">{{ tool.description }}</p>
          <div class="mt-key-block">
            <span class="mt-key-label">{{ builtinKeyLabel(tool.id) }}{{ builtinUi.keyLabelSuffix }}</span>
            <div class="mt-key-row">
              <n-input
                v-model:value="keyDrafts[tool.id]"
                type="password"
                show-password-on="click"
                :placeholder="tool.hasKey ? builtinUi.keyConfigured : builtinKeyPlaceholder(tool.id)"
                :disabled="builtinBusyId !== null"
                :aria-label="builtinKeyLabel(tool.id)"
                :data-testid="`builtin-tool-key-${tool.id}`"
              />
              <n-button
                size="small"
                type="primary"
                :loading="builtinBusyId === tool.id"
                :disabled="!keyDraftReady(tool.id) || builtinBusyId !== null"
                :data-testid="`builtin-tool-key-save-${tool.id}`"
                @click="handleSaveBuiltinKey(tool)"
              >
                {{ builtinUi.keySave }}
              </n-button>
              <n-button
                size="small"
                :disabled="builtinBusyId !== null || !tool.hasKey"
                :data-testid="`builtin-tool-key-clear-${tool.id}`"
                @click="handleClearBuiltinKey(tool)"
              >
                {{ builtinUi.keyClear }}
              </n-button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, reactive } from 'vue'
import { useMessage } from 'naive-ui'
import type { BuiltinToolStatus } from '@shared/types/plan-features'
import { C } from '@shared/app-config'
import { describeThrown } from '../../utils/errors'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'

const message = useMessage()
const { confirm } = useConfirmDialog()
const builtinUi = C().builtinTools.ui
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui）：重试按钮不硬编码 */
const settingsUi = C().settings.ui
/** 模型工具页文案（顶部说明） */
const UI = C().settings.ui.modelTools

// ── 内置工具（降得快 / 朱雀检测）：开关意图 + 密钥 ──
/** 内置服务声明（密钥标签/占位等静态文案按 id 索引；状态面不回传静态声明） */
const builtinDefs = C().builtinTools.tools
const builtinTools = ref<BuiltinToolStatus[]>([])
const builtinState = ref<'loading' | 'loaded' | 'error'>('loading')
const builtinError = ref('')
const builtinBusyId = ref<string | null>(null)
/** 密钥草稿（按 id）：只存未保存的新值；已配置状态由 hasKey 承担，密钥内容永不回传 */
const keyDrafts = reactive<Record<string, string>>({})
// 未保存的密钥草稿同样纳入面板离开守卫：切面板/关窗时不得静默丢掉用户刚输入的 Key
const keyDraftDirty = computed(() => Object.values(keyDrafts).some(value => value.trim() !== ''))
usePanelDirtyFlag('model-tools', () => keyDraftDirty.value)

async function loadBuiltin(): Promise<void> {
  builtinState.value = 'loading'
  builtinError.value = ''
  try {
    const response = await window.inkmind.builtinTools.get()
    builtinTools.value = response.tools
    builtinState.value = 'loaded'
  } catch (error) {
    builtinError.value = describeThrown(error)
    builtinState.value = 'error'
  }
}

/** 密钥输入框标签（声明缺失回落空串） */
function builtinKeyLabel(id: string): string {
  return builtinDefs.find(def => def.id === id)?.keyLabel ?? ''
}

/** 密钥输入占位（声明缺失回退空串） */
function builtinKeyPlaceholder(id: string): string {
  return builtinDefs.find(def => def.id === id)?.keyPlaceholder ?? ''
}

function builtinStateLabel(tool: BuiltinToolStatus): string {
  if (!tool.enabled) return builtinUi.stateDisabled
  return tool.hasKey ? builtinUi.stateReady : builtinUi.stateNeedsKey
}

function builtinStateType(tool: BuiltinToolStatus): 'success' | 'warning' | 'default' {
  if (!tool.enabled) return 'default'
  return tool.hasKey ? 'success' : 'warning'
}

/** 保存按钮可用性：草稿非空（清空走「清除密钥」独立入口，避免误清） */
function keyDraftReady(id: string): boolean {
  return (keyDrafts[id] ?? '').trim().length > 0
}

/** 保存内置服务（开关/密钥同通道）：以后端回执为准更新清单 */
async function saveBuiltin(id: string, payload: { enabled?: boolean; apiKey?: string }): Promise<boolean> {
  builtinBusyId.value = id
  try {
    const response = await window.inkmind.builtinTools.save({ id, ...payload })
    builtinTools.value = response.tools
    return true
  } catch (error) {
    message.error(describeThrown(error))
    return false
  } finally {
    builtinBusyId.value = null
  }
}

async function handleToggleBuiltin(tool: BuiltinToolStatus, enabled: boolean): Promise<void> {
  await saveBuiltin(tool.id, { enabled })
}

async function handleSaveBuiltinKey(tool: BuiltinToolStatus): Promise<void> {
  const value = (keyDrafts[tool.id] ?? '').trim()
  if (!value) return
  if (await saveBuiltin(tool.id, { apiKey: value })) {
    delete keyDrafts[tool.id]
    message.success(builtinUi.keySaved)
  }
}

async function handleClearBuiltinKey(tool: BuiltinToolStatus): Promise<void> {
  const discard = await confirm({
    title: '清除密钥',
    content: '清除后需要重新填写密钥，确定继续？',
    positiveText: '清除',
    negativeText: '取消',
  })
  if (!discard) return
  if (await saveBuiltin(tool.id, { apiKey: '' })) {
    delete keyDrafts[tool.id]
    message.success(builtinUi.keyCleared)
  }
}

onMounted(() => {
  void loadBuiltin()
})
</script>

<style scoped>
.model-tools-panel { display: grid; gap: var(--ink-sp-5); width: 100%; min-width: 0; }
.mt-section { display: grid; gap: var(--ink-sp-2); }
.mt-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-3); }
/* 面板内分区标题 14px：低于页面分区标题 SettingsSection（16px） */
.mt-section-title { font-size: var(--ink-fs-lg); font-weight: 600; color: var(--ink-text); margin: 0; }
.mt-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); line-height: 1.6; margin: 0; }
.mt-loading { padding: var(--ink-sp-2) 0; }
.mt-error { display: grid; gap: var(--ink-sp-2); }

/* 内置工具：逐工具卡片（名称 + 裸工具名 + 状态 + 开关一行；密钥行输入铺满） */
.mt-list { display: grid; gap: var(--ink-sp-3); }
.mt-card { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.mt-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.mt-card-title { display: flex; align-items: baseline; gap: var(--ink-sp-2); min-width: 0; }
.mt-card-name { font-size: var(--ink-fs-base); font-weight: 600; color: var(--ink-text); }
/* 工具真名（裸名，对照 tool-bindings.json 里的 id） */
.mt-tool-name { font-family: var(--ink-font-mono); font-size: var(--ink-text-xs); color: var(--ink-text-muted); }
.mt-card-actions { display: flex; align-items: center; gap: var(--ink-sp-2); flex: 0 0 auto; }
.mt-key-block { display: grid; gap: var(--ink-sp-1); }
.mt-key-label { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.mt-key-row { display: flex; align-items: center; gap: var(--ink-sp-2); }
.mt-key-row :deep(.n-input) { flex: 1; min-width: 0; }
</style>
