<!-- 模型工具面板（设置「模型工具」页）：图像生成与编辑工具配置 + 内置工具（降得快 / 朱雀检测）的开关、密钥与变量 + 工作空间默认写作参数（结构化 JSON，可读可改）+ 全部工具目录。
     · 工具可见性唯一真源 = 「代理配置 → 工具绑定」逐代理勾选（含官方 workflow 编排工具）；
     · 图像生成/编辑工具（generate_image，编辑走 mode=image-edit）的 API Key、Base URL、模型 ID、默认模型与默认作者名统一在本页配置；未配置则不注入代理循环；
     · 写作参数独立存 .inkmind/writing-params.json（GlobalWritingParamsPanel 读写；get_writing_params 工具直读，count_words/章节/剧本回执自动核对）；
     · 开关/密钥经 main 侧热重挂即时生效；变量保存后下一次工具调用即生效；密钥内容永不回传。 -->
<template>
  <div class="model-tools-panel">
    <n-alert :title="UI.introTitle" type="info" :closable="false" show-icon>
      {{ UI.introBody }}
    </n-alert>

    <section class="mt-section" data-testid="model-image-tools-config">
      <div class="mt-section-head">
        <h3 class="mt-section-title">{{ UI.imageToolsTitle }}</h3>
      </div>
      <p class="mt-hint">{{ UI.imageToolsHint }}</p>
      <ImageGenerationPanel />
    </section>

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
              <code v-if="tool.toolName" class="mt-tool-name">{{ tool.toolName }}</code>
            </div>
            <div class="mt-card-actions">
              <n-tag size="tiny" :bordered="false" :type="builtinStateType(tool)">{{ builtinStateLabel(tool) }}</n-tag>
              <n-switch
                v-if="!toolDef(tool.id)?.alwaysEnabled && !toolDef(tool.id)?.configOnly"
                :value="tool.enabled"
                :disabled="builtinBusyId !== null"
                :aria-label="builtinUi.enableLabel"
                :data-testid="`builtin-tool-switch-${tool.id}`"
                @update:value="(value: boolean) => handleToggleBuiltin(tool, value)"
              />
            </div>
          </div>
          <p class="mt-hint">{{ tool.description }}</p>
          <div v-if="toolDef(tool.id)?.keyLabel" class="mt-key-block">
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

          <div v-if="toolDef(tool.id)?.variables?.length" class="mt-vars-block">
            <div v-for="spec in toolDef(tool.id)?.variables ?? []" :key="spec.key" class="mt-var-row">
              <div class="mt-var-label">
                <span>{{ spec.label }}</span>
                <span v-if="spec.hint" class="mt-var-hint">{{ spec.hint }}</span>
              </div>
              <div v-if="spec.kind === 'range'" class="mt-range-row">
                <n-input-number
                  v-model:value="rangeDraft(tool.id, spec.key).min"
                  class="mt-range-input"
                  :min="0"
                  :max="rangeMaxValue"
                  :show-button="false"
                  :disabled="builtinBusyId !== null"
                  :aria-label="`${spec.label}下限`"
                  :data-testid="`builtin-var-${tool.id}-${spec.key}-min`"
                  @update:value="onVariableInput(tool.id)"
                />
                <span class="mt-range-sep">-</span>
                <n-input-number
                  v-model:value="rangeDraft(tool.id, spec.key).max"
                  class="mt-range-input"
                  :min="0"
                  :max="rangeMaxValue"
                  :show-button="false"
                  :disabled="builtinBusyId !== null"
                  :aria-label="`${spec.label}上限`"
                  :data-testid="`builtin-var-${tool.id}-${spec.key}-max`"
                  @update:value="onVariableInput(tool.id)"
                />
              </div>
              <n-switch
                v-else-if="spec.kind === 'boolean'"
                :value="boolDraft(tool.id, spec.key)"
                :disabled="builtinBusyId !== null"
                :data-testid="`builtin-var-${tool.id}-${spec.key}`"
                @update:value="(value: boolean) => setBoolDraft(tool.id, spec.key, value)"
              />
              <n-input
                v-else
                :value="textDrafts[tool.id]?.[spec.key] ?? ''"
                :disabled="builtinBusyId !== null"
                :placeholder="spec.default"
                :data-testid="`builtin-var-${tool.id}-${spec.key}`"
                @update:value="(value: string) => setTextDraft(tool.id, spec.key, value)"
              />
            </div>
            <div v-if="variableErrors[tool.id]" class="mt-error-text" :data-testid="`builtin-var-error-${tool.id}`">
              {{ variableErrors[tool.id] }}
            </div>
            <div class="mt-var-actions">
              <n-button
                size="small"
                type="primary"
                :loading="builtinBusyId === tool.id"
                :disabled="!variablesDirty(tool.id) || builtinBusyId !== null"
                :data-testid="`builtin-var-save-${tool.id}`"
                @click="handleSaveVariables(tool)"
              >
                {{ builtinUi.variablesSave }}
              </n-button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <GlobalWritingParamsPanel />

    <section class="mt-section" data-testid="model-tool-catalog">
      <div class="mt-section-head">
        <h3 class="mt-section-title">{{ builtinUi.toolCatalogTitle }}</h3>
      </div>
      <p class="mt-hint">{{ builtinUi.toolCatalogHint }}</p>
      <div v-if="toolCatalogState === 'loading'" class="mt-loading"><n-skeleton text :repeat="4" /></div>
      <div v-else-if="toolCatalogState === 'error'" class="mt-error">
        <n-alert :title="toolCatalogError || builtinUi.toolCatalogFailed" type="error" show-icon />
        <n-button size="small" @click="loadToolCatalog">{{ settingsUi.retry }}</n-button>
      </div>
      <div v-else-if="toolCatalog.length === 0" class="mt-hint">{{ builtinUi.toolCatalogEmpty }}</div>
      <template v-else>
        <CategoryTabs
          v-model="activeToolCategory"
          :tabs="toolCatalogTabs"
          test-id-prefix="tool-category"
        />
        <div class="mt-tool-categories">
          <div
            v-for="section in toolCatalogSections"
            v-show="section.id === activeToolCategory"
            :key="section.id"
            class="mt-tool-group"
            :data-testid="`tool-category-${section.id}`"
          >
            <p v-if="section.tools.length === 0" class="mt-hint">暂无{{ section.label }}</p>
            <div v-else class="mt-list" :data-testid="`model-tool-group-${section.id}`">
              <div
                v-for="tool in section.tools"
                :key="tool.name"
                class="mt-card mt-tool-card"
                :data-testid="`model-tool-item-${tool.name}`"
              >
                <div class="mt-card-title">
                  <span class="mt-card-name">{{ tool.label }}</span>
                  <code class="mt-tool-name">{{ tool.name }}</code>
                </div>
                <p class="mt-hint">{{ tool.description || '（暂无说明）' }}</p>
              </div>
            </div>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, reactive } from 'vue'
import { useMessage } from 'naive-ui'
import type { BuiltinToolStatus, ToolBindingToolRow } from '@shared/types/plan-features'
import { C } from '@shared/app-config'
import { validateWordRange, parseWordRange } from '@shared/writing-range'
import { CAPABILITY_CATEGORIES, type CapabilityCategory } from '@shared/work-kind'
import { toolCategoryOf } from '@shared/tool-catalog'
import { describeThrown } from '../../utils/errors'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { usePanelDirtyFlag } from './useDraftPanel'
import ImageGenerationPanel from './ImageGenerationPanel.vue'
import GlobalWritingParamsPanel from './GlobalWritingParamsPanel.vue'
import CategoryTabs from './CategoryTabs.vue'

const message = useMessage()
const { confirm } = useConfirmDialog()
const builtinUi = C().builtinTools.ui
/** 设置窗口界面文案（真源 defaults/constants.json settings.ui）：重试按钮不硬编码 */
const settingsUi = C().settings.ui
/** 模型工具页文案（顶部说明） */
const UI = C().settings.ui.modelTools
/** 区间上限的合法最大值（与章节写入/体检共用同一取值域） */
const rangeMaxValue = C().writing.rangeMaxValue

// ── 内置工具（降得快 / 朱雀检测 / 写作参数）：开关、密钥与变量 ──
/** 内置服务声明（密钥标签/变量 schema 等静态文案按 id 索引；状态面不回传静态声明） */
const builtinDefs = C().builtinTools.tools
const builtinTools = ref<BuiltinToolStatus[]>([])
const builtinState = ref<'loading' | 'loaded' | 'error'>('loading')
const builtinError = ref('')
const builtinBusyId = ref<string | null>(null)
/** 密钥草稿（按 id）：只存未保存的新值；已配置状态由 hasKey 承担，密钥内容永不回传 */
const keyDrafts = reactive<Record<string, string>>({})
/** 变量草稿（按工具 id → 变量 key）：range 用 min/max，其余用文本/布尔 */
const rangeDrafts = reactive<Record<string, Record<string, { min: number | null; max: number | null }>>>({})
const textDrafts = reactive<Record<string, Record<string, string>>>({})
const boolDrafts = reactive<Record<string, Record<string, boolean>>>({})
/** 变量校验错误（按工具 id）：保存前逐项校验，非法值行内报错并禁用保存 */
const variableErrors = reactive<Record<string, string | undefined>>({})

/** 单个工具的声明（缺失回落 undefined） */
function toolDef(id: string) {
  return builtinDefs.find(def => def.id === id)
}

/** 取/建某工具的区间草稿（模板 v-model 需要稳定对象） */
function rangeDraft(toolId: string, key: string): { min: number | null; max: number | null } {
  const tool = (rangeDrafts[toolId] ??= {})
  return (tool[key] ??= { min: null, max: null })
}

function boolDraft(toolId: string, key: string): boolean {
  return boolDrafts[toolId]?.[key] ?? false
}

function setTextDraft(toolId: string, key: string, value: string): void {
  ;(textDrafts[toolId] ??= {})[key] = value
  onVariableInput(toolId)
}

function setBoolDraft(toolId: string, key: string, value: boolean): void {
  ;(boolDrafts[toolId] ??= {})[key] = value
  onVariableInput(toolId)
}

/** 输入即清除旧错误：校验留给保存动作，避免用户刚改第一笔就看到「区间反了」 */
function onVariableInput(toolId: string): void {
  variableErrors[toolId] = undefined
}

/** 用后端状态重填单个工具的变量草稿（加载/保存变量后的唯一入口） */
function applyToolDrafts(tool: BuiltinToolStatus): void {
  const def = toolDef(tool.id)
  if (!def?.variables?.length) return
  const ranges: Record<string, { min: number | null; max: number | null }> = {}
  const texts: Record<string, string> = {}
  const bools: Record<string, boolean> = {}
  for (const spec of def.variables) {
    const value = tool.variables[spec.key] ?? spec.default ?? ''
    if (spec.kind === 'range') {
      const parsed = parseWordRange(value)
      ranges[spec.key] = parsed ? { min: parsed.min, max: parsed.max } : { min: null, max: null }
    } else if (spec.kind === 'boolean') {
      bools[spec.key] = value === 'true'
    } else {
      texts[spec.key] = value
    }
  }
  rangeDrafts[tool.id] = ranges
  textDrafts[tool.id] = texts
  boolDrafts[tool.id] = bools
  variableErrors[tool.id] = undefined
}

/** 首次加载/失败重试：用后端状态重填全部草稿（加载入口专用，保存路径不得全量重建） */
function applyStatuses(tools: BuiltinToolStatus[]): void {
  builtinTools.value = tools
  for (const tool of tools) applyToolDrafts(tool)
}

/** 校验单工具全部变量（range 用共享 validateWordRange；保存按钮与行内错误共用） */
function validateTool(toolId: string): string | null {
  const def = toolDef(toolId)
  if (!def?.variables?.length) return null
  for (const spec of def.variables) {
    if (spec.kind === 'range') {
      const draft = rangeDraft(toolId, spec.key)
      const reason = validateWordRange(draft.min ?? undefined, draft.max ?? undefined)
      if (reason) {
        variableErrors[toolId] = `${spec.label}：${reason}`
        return reason
      }
    } else if (spec.kind === 'number') {
      const raw = textDrafts[toolId]?.[spec.key] ?? ''
      const num = Number(raw)
      if (!raw.trim() || !Number.isFinite(num)) {
        variableErrors[toolId] = `${spec.label}必须填写数字`
        return variableErrors[toolId]
      }
      if (spec.min !== undefined && num < spec.min) {
        variableErrors[toolId] = `${spec.label}不能小于 ${spec.min}`
        return variableErrors[toolId]
      }
      if (spec.max !== undefined && num > spec.max) {
        variableErrors[toolId] = `${spec.label}不能大于 ${spec.max}`
        return variableErrors[toolId]
      }
    }
  }
  variableErrors[toolId] = undefined
  return null
}

/** 变量是否有未保存改动（range 比较 min/max，其余比较文本/布尔） */
function variablesDirty(toolId: string): boolean {
  const tool = builtinTools.value.find(item => item.id === toolId)
  const def = toolDef(toolId)
  if (!tool || !def?.variables?.length) return false
  for (const spec of def.variables) {
    const saved = tool.variables[spec.key] ?? spec.default ?? ''
    if (spec.kind === 'range') {
      const draft = rangeDraft(toolId, spec.key)
      const parsed = parseWordRange(saved)
      if (!parsed || draft.min !== parsed.min || draft.max !== parsed.max) return true
    } else if (spec.kind === 'boolean') {
      if (boolDraft(toolId, spec.key) !== (saved === 'true')) return true
    } else if ((textDrafts[toolId]?.[spec.key] ?? '') !== saved) {
      return true
    }
  }
  return false
}

const keyDraftDirty = computed(() => Object.values(keyDrafts).some(value => value.trim() !== ''))
const variablesAnyDirty = computed(() => builtinTools.value.some(tool => variablesDirty(tool.id)))
// 未保存的密钥/变量草稿同样纳入面板离开守卫：切面板/关窗时不得静默丢掉用户刚输入的值
usePanelDirtyFlag('model-tools', () => keyDraftDirty.value || variablesAnyDirty.value)

async function loadBuiltin(): Promise<void> {
  builtinState.value = 'loading'
  builtinError.value = ''
  try {
    const response = await window.inkmind.builtinTools.get()
    applyStatuses(response.tools)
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
  if (toolDef(tool.id)?.configOnly === true) return builtinUi.stateConfigOnly || '内置校验'
  if (toolDef(tool.id)?.alwaysEnabled === true) return builtinUi.stateAlwaysOn
  if (!tool.enabled) return builtinUi.stateDisabled
  return tool.hasKey ? builtinUi.stateReady : builtinUi.stateNeedsKey
}

function builtinStateType(tool: BuiltinToolStatus): 'success' | 'warning' | 'default' | 'info' {
  if (toolDef(tool.id)?.configOnly === true || toolDef(tool.id)?.alwaysEnabled === true) return 'info'
  if (!tool.enabled) return 'default'
  return tool.hasKey ? 'success' : 'warning'
}

/** 保存按钮可用性：草稿非空（清空走「清除密钥」独立入口，避免误清） */
function keyDraftReady(id: string): boolean {
  return (keyDrafts[id] ?? '').trim().length > 0
}

/** 保存内置服务（开关/密钥/变量同通道）：以后端回执为准更新清单；
 *  只刷新本次保存的变量草稿（变量保存）或仅更新状态字段（开关/密钥），
 *  不得全量重建草稿把其它工具/本工具未保存的变量输入冲掉 */
async function saveBuiltin(id: string, payload: { enabled?: boolean; apiKey?: string; variables?: Record<string, string> }): Promise<boolean> {
  builtinBusyId.value = id
  try {
    const response = await window.inkmind.builtinTools.save({ id, ...payload })
    const tools = response.tools as BuiltinToolStatus[]
    builtinTools.value = tools
    if (payload.variables !== undefined) {
      const saved = tools.find((tool: BuiltinToolStatus) => tool.id === id)
      if (saved) applyToolDrafts(saved)
    } else {
      // 非变量保存（开关/密钥）后仅补建尚无草稿的新工具，已有草稿（含未保存输入）原样保留
      for (const tool of tools) {
        if (textDrafts[tool.id] === undefined) applyToolDrafts(tool)
      }
    }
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

/** 变量保存：range 拼回「下限-上限」，其余按 kind 转换；校验不过不发请求 */
async function handleSaveVariables(tool: BuiltinToolStatus): Promise<void> {
  const def = toolDef(tool.id)
  if (!def?.variables?.length) return
  if (validateTool(tool.id)) return
  const variables: Record<string, string> = {}
  for (const spec of def.variables) {
    if (spec.kind === 'range') {
      const draft = rangeDraft(tool.id, spec.key)
      variables[spec.key] = `${draft.min}-${draft.max}`
    } else if (spec.kind === 'boolean') {
      variables[spec.key] = boolDraft(tool.id, spec.key) ? 'true' : 'false'
    } else {
      variables[spec.key] = textDrafts[tool.id]?.[spec.key] ?? ''
    }
  }
  if (await saveBuiltin(tool.id, { variables })) message.success(builtinUi.variablesSaved)
}

// ── 全部可用工具目录（运行时注册表；内置文本工具/写作参数即使未注册也按定义补全）──
const toolCatalog = ref<ToolBindingToolRow[]>([])
const toolCatalogState = ref<'loading' | 'loaded' | 'error'>('loading')
const toolCatalogError = ref('')
/** 工具分类标签与固定顺序（通用工具 / 全局工具 / 小说工具 / 剧本工具） */
const toolCategoryLabels = C().agents.toolCategories
const activeToolCategory = ref<CapabilityCategory>('common')
const toolCatalogTabs = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: toolCategoryLabels[id],
})))
const toolCatalogSections = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: toolCategoryLabels[id],
  tools: toolCatalog.value
    .filter(tool => toolCategoryOf(tool.name) === id)
    .slice()
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.name.localeCompare(b.name)),
})))

async function loadToolCatalog(): Promise<void> {
  toolCatalogState.value = 'loading'
  toolCatalogError.value = ''
  try {
    const response = await window.inkmind.settings.toolBindingsGet()
    const tools = Array.isArray(response?.tools) ? [...response.tools] : []
    // 定义面补全：内置文本工具/写作参数可能因未启用或未配密钥尚未注册到运行表，
    // 但它们在设置页已有定义，同样应展示出来（以运行表为准，缺失时补默认说明）。
    const groupOf = C().agents.groupOf
    const labels = C().agents.toolLabels
    const known = new Set(tools.map(tool => tool.name))
    for (const def of builtinDefs) {
      if (def.configOnly || !def.toolName) continue
      if (known.has(def.toolName)) continue
      tools.push({
        name: def.toolName,
        label: labels[def.toolName] ?? def.displayName,
        group: groupOf[def.toolName] ?? 'host',
        description: def.description,
        mcp: false,
      })
    }
    toolCatalog.value = tools
    toolCatalogState.value = 'loaded'
  } catch (error) {
    toolCatalogError.value = describeThrown(error)
    toolCatalogState.value = 'error'
  }
}

onMounted(() => {
  void loadBuiltin()
  void loadToolCatalog()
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

/* 内置工具：逐工具卡片（名称 + 裸工具名 + 状态 + 开关一行；密钥/变量行输入铺满） */
.mt-list { display: grid; gap: var(--ink-sp-3); }
.mt-card { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.mt-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); }
.mt-card-title { display: flex; align-items: baseline; gap: var(--ink-sp-2); min-width: 0; }
.mt-card-name { font-size: var(--ink-fs-base); font-weight: 600; color: var(--ink-text); }
/* 工具真名（裸名，对照 tool-bindings.json 里的 id） */
.mt-tool-name { font-family: var(--ink-font-mono); font-size: var(--ink-fs-xs); color: var(--ink-text-sub); }
.mt-card-actions { display: flex; align-items: center; gap: var(--ink-sp-2); flex: 0 0 auto; }
.mt-key-block { display: grid; gap: var(--ink-sp-1); }
.mt-key-label { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.mt-key-row { display: flex; align-items: center; gap: var(--ink-sp-2); }
.mt-key-row :deep(.n-input) { flex: 1; min-width: 0; }
.mt-vars-block { display: grid; gap: var(--ink-sp-2); padding-top: var(--ink-sp-2); border-top: 1px solid var(--ink-line); }
.mt-var-row { display: grid; gap: var(--ink-sp-1); }
.mt-var-label { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.mt-var-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.mt-range-row { display: flex; align-items: center; gap: var(--ink-sp-2); }
.mt-range-input { width: 140px; }
.mt-range-sep { color: var(--ink-text-sub); }
.mt-error-text { color: var(--ink-error); font-size: var(--ink-fs-xs); }
.mt-var-actions { display: flex; justify-content: flex-end; }
.mt-tool-categories { display: grid; gap: var(--ink-sp-3); }
.mt-tool-group { display: grid; gap: var(--ink-sp-2); }
.mt-tool-group-title { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-weight: 600; padding-top: var(--ink-sp-1); }
.mt-tool-card { gap: var(--ink-sp-1); }
</style>
