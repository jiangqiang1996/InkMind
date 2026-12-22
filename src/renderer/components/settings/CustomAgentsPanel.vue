<template>
  <div class="custom-agents-panel">
    <div v-if="store.state === 'error'" class="panel-error">
      <n-empty description="加载自定义代理失败">
        <template #extra>
          <n-button size="small" @click="void store.load()">{{ settingsUi.retry }}</n-button>
        </template>
      </n-empty>
      <p class="panel-error-reason">{{ store.error }}</p>
    </div>

    <template v-else>
      <n-spin :show="store.state === 'loading'">
        <div v-if="store.agents.length === 0 && store.state === 'loaded'" class="custom-agents-empty">
          <p>暂无自定义代理。新建代理后可在对应领域的工作台或全局助手的代理选择器中使用。</p>
          <n-button type="primary" size="small" :disabled="store.saving" @click="openCreate">新建自定义代理</n-button>
        </div>
        <template v-else-if="store.agents.length > 0">
          <CategoryTabs
            v-model="activeCategory"
            :tabs="agentCategoryTabs"
            test-id-prefix="custom-agent-category"
          />
          <div
            v-for="group in groupedAgents"
            v-show="group.id === activeCategory"
            :key="group.id"
            class="custom-agent-category"
            :data-testid="`custom-agent-category-${group.id}`"
          >
            <p v-if="group.agents.length === 0" class="custom-agent-category-empty">暂无{{ group.label }}</p>
            <ul v-else class="custom-agents-list">
              <li v-for="agent in group.agents" :key="agent.id" class="custom-agent-row">
                <div class="custom-agent-main">
                  <span class="custom-agent-name">{{ agent.name }}</span>
                  <code class="custom-agent-id">{{ agent.id }}</code>
                  <n-tag size="tiny" :bordered="false">{{ DOMAIN_LABELS[agent.domain] }}</n-tag>
                </div>
                <p v-if="agent.description" class="custom-agent-desc">{{ agent.description }}</p>
                <div class="custom-agent-actions">
                  <n-button size="small" quaternary :disabled="store.saving" @click="openEdit(agent)">编辑</n-button>
                  <n-button size="small" quaternary type="error" :disabled="store.saving" @click="handleDelete(agent)">删除</n-button>
                </div>
              </li>
            </ul>
          </div>
        </template>
      </n-spin>
      <div v-if="store.agents.length > 0" class="custom-agents-footer">
        <n-button type="primary" size="small" :disabled="store.saving" @click="openCreate">新建自定义代理</n-button>
      </div>
    </template>

    <n-modal
      :show="showForm"
      preset="card"
      :title="editingId === null ? '新建自定义代理' : '编辑自定义代理'"
      class="ink-modal-md"
      :mask-closable="!store.saving"
      :closable="!store.saving"
      :close-on-esc="!store.saving"
      @update:show="(value: boolean) => { if (!value) void requestCloseForm() }"
    >
      <n-form label-placement="top">
        <n-form-item label="代理 ID" required>
          <n-input
            v-model:value="draft.id"
            :maxlength="idMaxLength"
            :disabled="editingId !== null"
            placeholder="小写字母开头，仅含字母数字与连字符"
          />
        </n-form-item>
        <n-form-item label="名称" required>
          <n-input v-model:value="draft.name" :maxlength="nameMaxLength" placeholder="展示在选择器中的名称" />
        </n-form-item>
        <n-form-item label="描述">
          <n-input v-model:value="draft.description" :maxlength="descriptionMaxLength" placeholder="简述代理职责（可选）" />
        </n-form-item>
        <n-form-item label="人设指令" required>
          <n-input
            v-model:value="draft.instructions"
            type="textarea"
            :autosize="{ minRows: 6, maxRows: 14 }"
            placeholder="该代理的系统提示词正文"
          />
        </n-form-item>
        <n-form-item label="可用工具">
          <!-- 工具目录加载失败时必须说清楚：否则这里只是一个空下拉加一句「不选则该代理零工具」，
               作者会把「目录没加载出来」误读成「这个代理没有工具可选」 -->
          <n-alert
            v-if="settings.toolBindingsState === 'error'"
            type="error"
            size="small"
            class="custom-agents-tools-error"
            :title="`工具目录加载失败，暂时无法选择工具：${settings.error ?? '未知原因'}`"
          >
            <template #icon><n-icon><Refresh /></n-icon></template>
          </n-alert>
          <n-button
            v-if="settings.toolBindingsState === 'error'"
            size="tiny"
            class="custom-agents-tools-retry"
            @click="void settings.loadToolBindings()"
          >{{ settingsUi.retry }}</n-button>
          <n-select
            v-model:value="draft.tools"
            multiple
            :options="toolOptions"
            :loading="settings.toolBindingsState === 'loading'"
            :disabled="settings.toolBindingsState === 'error'"
            placeholder="不选则该代理零工具"
          />
          <template #feedback>
            仅可选择通用工具与当前领域工具；未勾选的工具对该代理完全不可见（不出现在模型可见的工具清单里）。
          </template>
        </n-form-item>
        <n-form-item label="启用技能">
          <n-select
            v-model:value="draft.skills"
            multiple
            :options="skillOptions"
            placeholder="不选则无技能"
          />
          <template #feedback>仅可选择通用技能与当前领域技能。</template>
        </n-form-item>
        <n-form-item label="绑定模型">
          <n-select :value="draft.modelId" clearable :options="modelOptions" placeholder="使用默认模型" @update:value="handleModelChange" />
        </n-form-item>
        <n-form-item :label="settingsUi.temperatureLabel">
          <n-input-number
            :value="draft.temperature ?? null"
            :min="TEMPERATURE_RANGE.min"
            :max="temperatureMax"
            :step="TEMPERATURE_RANGE.step"
            :placeholder="settingsUi.temperatureUnset"
            clearable
            @update:value="handleTemperature"
          />
          <template #feedback>{{ settingsUi.temperatureHint }}</template>
        </n-form-item>
        <n-form-item label="领域">
          <n-radio-group v-model:value="draft.domain">
            <n-radio value="novel">{{ DOMAIN_LABELS.novel }}代理</n-radio>
            <n-radio value="screenplay">{{ DOMAIN_LABELS.screenplay }}代理</n-radio>
            <n-radio value="global">{{ DOMAIN_LABELS.global }}助手</n-radio>
          </n-radio-group>
          <template #feedback>{{ DOMAIN_DESCRIPTIONS[draft.domain] }}</template>
        </n-form-item>
      </n-form>
      <template #footer>
        <div class="custom-agents-modal-footer">
          <n-button :disabled="store.saving" @click="void requestCloseForm()">{{ FORM.cancel }}</n-button>
          <n-button type="primary" :loading="store.saving" @click="handleSave">{{ FORM.save }}</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { NAlert, NIcon, useMessage } from 'naive-ui'
import { Refresh } from '@vicons/ionicons5'
import type { CustomAgentRecord } from '@shared/types/plan-features'
import { CAPABILITY_CATEGORIES, skillDomainAllowedForAgentDomain, skillDomainOf, type CapabilityCategory, type WorkDomain } from '@shared/work-kind'
import { toolAllowedForDomain } from '@shared/tool-catalog'
import { C } from '@shared/app-config'
import { normalizeAgentTemperature, clampTemperatureForApi, temperatureRangeForApi } from '@shared/model-temperature'
import { useCustomAgentsStore } from '../../stores/custom-agents'
import { useSettingsStore } from '../../stores/settings'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { skillSelectOptions } from '../../utils/skill-option'
import { toolSelectOptions } from '../../utils/tool-options'
import { usePanelDirtyFlag } from './useDraftPanel'
import CategoryTabs from './CategoryTabs.vue'

// 领域文案单一真源 C().agents.domainLabels/domainDescriptions
const DOMAIN_LABELS = C().agents.domainLabels
const DOMAIN_DESCRIPTIONS = C().agents.domainDescriptions
const AGENT_CATEGORY_LABELS = C().agents.agentCategories
// 界面文案真源：settings.ui（错误态动作）与 settings.form（表单按钮，与文本供应商表单同键）
const settingsUi = C().settings.ui
const FORM = C().settings.form

const store = useCustomAgentsStore()
const settings = useSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()

// 上限真源 defaults/constants.json customAgent 段：输入侧 maxlength 与 main 校验同源，杜绝双写漂移
const idMaxLength = C().customAgent.maxIdLength
const nameMaxLength = C().customAgent.maxNameLength
const descriptionMaxLength = C().customAgent.maxDescriptionLength
// 温度取值域真源 defaults/constants.json agents.temperature：输入侧与 main 装配同读
const TEMPERATURE_RANGE = C().agents.temperature

interface DraftState {
  id: string
  name: string
  description: string
  instructions: string
  tools: string[]
  skills: string[]
  modelId: string | null
  /** 采样温度（undefined = 未设置，不注入 temperature） */
  temperature?: number
  domain: WorkDomain
}

function emptyDraft(): DraftState {
  return { id: '', name: '', description: '', instructions: '', tools: [], skills: [], modelId: null, domain: 'novel' }
}

/** 当前标签页（默认小说，保持与旧列表相同的主视角） */
const activeCategory = ref<CapabilityCategory>('novel')
const agentCategoryTabs = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: AGENT_CATEGORY_LABELS[id],
})))
const groupedAgents = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: AGENT_CATEGORY_LABELS[id],
  agents: store.agents.filter(agent => agent.domain === id),
})))

const showForm = ref(false)
const editingId = ref<string | null>(null)
const draft = ref<DraftState>(emptyDraft())

/** 领域切换时清理不属于新领域的已选工具/技能，保证界面无法携带跨领域绑定 */
function pruneDraftSelections(): void {
  const domain = draft.value.domain
  draft.value.tools = draft.value.tools.filter(name => toolAllowedForDomain(name, domain))
  draft.value.skills = draft.value.skills.filter(id => {
    const skill = settings.skills.find(item => item.id === id)
    return !skill || skillDomainAllowedForAgentDomain(skillDomainOf(skill.projectKind), domain)
  })
}
watch(() => draft.value.domain, () => { pruneDraftSelections() })

// 工具选项：仅展示当前代理领域可绑定的通用工具与领域工具；MCP 服务器所有领域可用，整台单列一项
const toolOptions = computed(() => toolSelectOptions(
  settings.toolBindingTools.filter(tool => !tool.mcp && toolAllowedForDomain(tool.name, draft.value.domain)),
  settings.toolBindingMcpServers,
  settings.toolBindingGroups,
))
/** 技能下拉项：仅允许通用技能与当前代理领域技能；已停用技能置灰带原因后缀。 */
const skillOptions = computed(() => skillSelectOptions(
  settings.skills.filter(skill => skillDomainAllowedForAgentDomain(skillDomainOf(skill.projectKind), draft.value.domain)),
))
const modelOptions = computed(() => settings.selectableModelOptions.map(model => ({
  label: model.providerName ? `${model.providerName} / ${model.label}` : model.label,
  // main 侧 modelList 已把 id 拼成完整引用 providerId:modelId（与 BindingPanel/SettingsLayout 同口径），此处再拼前缀会得双前缀坏引用
  value: model.id,
})))
/** 模型引用的线协议：模型级覆盖优先，其次供应商级（未选模型即未知 → 全局取值域） */
function apiForModelRef(modelId: string | null): string | undefined {
  const model = settings.selectableModelOptions.find(item => item.id === modelId)
  if (model === undefined) return undefined
  return model.api ?? settings.providers.find(item => item.id === model.providerId)?.api
}
const temperatureApi = computed(() => apiForModelRef(draft.value.modelId))
/** 温度输入框上限：协议硬约束（Anthropic ≤1）随所选模型变化 */
const temperatureMax = computed(() => temperatureRangeForApi(temperatureApi.value).max)
/** 打开时的表单快照：长人设指令/工具勾选误点 X/遮罩即丢，关闭前必须能看出「改过」 */
let formBaseline = ''

function draftSignature(): string {
  return JSON.stringify(draft.value)
}

/** 模态表单草稿纳入 dirtyPanels（关窗/切页守卫），否则 Alt+F4 会直接丢输入 */
const formDirty = computed(() => showForm.value && draftSignature() !== formBaseline)
usePanelDirtyFlag('custom-agents', () => formDirty.value)

/** 统一关闭出口（X/遮罩/Esc/取消）：有未保存改动先确认；保存在途时不可关闭（closable 已禁用） */
async function requestCloseForm(): Promise<void> {
  if (!showForm.value || store.saving) return
  if (draftSignature() !== formBaseline) {
    const ok = await confirm({
      title: '放弃编辑',
      content: '自定义代理有未保存的修改，确定放弃并关闭？',
      positiveText: '放弃',
      negativeText: '继续编辑',
    })
    if (!ok) return
  }
  showForm.value = false
}

function openCreate() {
  editingId.value = null
  draft.value = emptyDraft()
  formBaseline = draftSignature()
  showForm.value = true
}

function openEdit(agent: CustomAgentRecord) {
  editingId.value = agent.id
  draft.value = {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    tools: [...agent.tools],
    skills: [...agent.skills],
    modelId: agent.model.id,
    temperature: clampTemperatureForApi(agent.temperature, apiForModelRef(agent.model.id)),
    domain: agent.domain,
  }
  pruneDraftSelections()
  formBaseline = draftSignature()
  showForm.value = true
}

/** 温度变更：经主进程同一个归一函数（清空/越界一律归到未设置），再按所选模型协议上限钳制，
 *  界面与落盘口径一致 */
function handleTemperature(value: number | null) {
  draft.value.temperature = clampTemperatureForApi(normalizeAgentTemperature(value), temperatureApi.value)
}

/** 换模型：温度不清（代理级配置），但新模型协议上限可能更低，越界即钳制 */
function handleModelChange(value: string | null) {
  draft.value.modelId = value
  draft.value.temperature = clampTemperatureForApi(draft.value.temperature, temperatureApi.value)
}

async function handleSave() {
  const current = draft.value
  const reason = await store.save({
    id: current.id,
    name: current.name,
    description: current.description,
    instructions: current.instructions,
    // IPC 结构化克隆不接受 reactive 代理数组：展开为纯数组再跨进程
    tools: [...current.tools],
    skills: [...current.skills],
    modelId: current.modelId,
    temperature: current.temperature,
    domain: current.domain,
    scope: current.domain === 'global' ? 'list' : 'novel',
  }, editingId.value ?? undefined)
  if (reason) {
    message.error(reason)
    return
  }
  showForm.value = false
  message.success(C().customAgent.messages.saved)
}

async function handleDelete(agent: CustomAgentRecord) {
  const ok = await confirm({
    title: '删除自定义代理',
    content: `确定删除代理「${agent.name}」（${agent.id}）？使用该代理的工作流节点将无法再运行。`,
    positiveText: '删除',
    negativeText: C().settings.ui.cancel,
  })
  if (!ok) return
  const reason = await store.remove(agent.id)
  if (reason) {
    message.error(reason)
    return
  }
  message.success(C().customAgent.messages.deleted)
}

/** 跨窗口刷新：main 在 save/delete 成功后广播 renderer-config-changed(customAgents)，
 *  本面板重载注册表（本窗发起的变更重复加载幂等） */
let unsubscribeConfigChanged: (() => void) | undefined
onMounted(() => {
  void store.load()
  // 工具/技能/模型选项数据源与 AgentsPromptPanel 同源：settings store 的目录与清单加载幂等（在途复用）
  if (settings.toolBindingTools.length === 0) void settings.loadToolBindings()
  if (settings.skills.length === 0) void settings.loadSkills()
  // 模型下拉依赖 providers × models 两清单派生：分别兜底重试，loadModels 失败时下拉不再恒空
  if (settings.providers.length === 0) void settings.loadProviders()
  if (settings.models.length === 0) void settings.loadModels()
  unsubscribeConfigChanged = window.inkmind.settings.onRendererConfigChanged(payload => {
    // modelBindings 一并响应：main 删供应商清理 custom-agents.json 悬空模型引用后只广播 modelBindings，
    // 他窗挂载态需重载注册表，避免基于陈旧记录保存回写悬空引用（重载幂等）
    if (payload.kind === 'customAgents' || payload.kind === 'modelBindings') void store.load()
  })
})
onUnmounted(() => {
  unsubscribeConfigChanged?.()
})
</script>

<style scoped>
.custom-agents-panel { display: grid; gap: var(--ink-sp-4); }
.panel-error { display: grid; gap: var(--ink-sp-3); }
.panel-error-reason { color: var(--ink-error); font-size: var(--ink-fs-sm); }
.custom-agents-empty { display: flex; flex-direction: column; align-items: center; gap: var(--ink-sp-3); padding: var(--ink-sp-8) var(--ink-sp-4); color: var(--ink-text-sub); font-size: var(--ink-fs-lg); text-align: center; }
.custom-agents-empty p { margin: 0; }
.custom-agents-list { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--ink-sp-3); }
.custom-agent-category { display: grid; gap: var(--ink-sp-2); }
.custom-agent-category-empty { margin: 0; padding: var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); border: 1px dashed var(--ink-border-light); border-radius: var(--ink-radius-md); }
.custom-agent-row { display: grid; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); }
.custom-agent-main { display: flex; align-items: center; gap: var(--ink-sp-3); min-width: 0; }
.custom-agent-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.custom-agent-desc { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.custom-agent-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
.custom-agents-footer { display: flex; justify-content: flex-end; }
.custom-agents-modal-footer { display: flex; justify-content: flex-end; gap: var(--ink-sp-3); }
/* 技能下拉项的内容排布：选项壳（内边距/悬停/置灰）由 naive-ui 保留，
   这里只管壳内「展示名 + 原因后缀」这一行的排布（与内置代理配置面板同款） */
:deep(.skill-option) { display: inline-flex; align-items: baseline; gap: var(--ink-sp-2); }
:deep(.skill-option-reason) { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
</style>
