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
          <p>暂无自定义代理。新建代理后可在小说工作台与全局助手的代理选择器中使用。</p>
          <n-button type="primary" size="small" :disabled="store.saving" @click="openCreate">新建自定义代理</n-button>
        </div>
        <ul v-else class="custom-agents-list">
          <li v-for="agent in store.agents" :key="agent.id" class="custom-agent-row">
            <div class="custom-agent-main">
              <span class="custom-agent-name">{{ agent.name }}</span>
              <code class="custom-agent-id">{{ agent.id }}</code>
              <n-tag size="tiny" :bordered="false">{{ SCOPE_LABELS[agent.scope ?? 'novel'] }}</n-tag>
            </div>
            <p v-if="agent.description" class="custom-agent-desc">{{ agent.description }}</p>
            <div class="custom-agent-actions">
              <n-button size="small" quaternary :disabled="store.saving" @click="openEdit(agent)">编辑</n-button>
              <n-button size="small" quaternary type="error" :disabled="store.saving" @click="handleDelete(agent)">删除</n-button>
            </div>
          </li>
        </ul>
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
      @update:show="value => { if (!value) void requestCloseForm() }"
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
            未勾选的工具对该代理完全不可见（不出现在模型可见的工具清单里）。
          </template>
        </n-form-item>
        <n-form-item label="启用技能">
          <n-select
            v-model:value="draft.skills"
            multiple
            :options="skillOptions"
            placeholder="不选则无技能"
          />
        </n-form-item>
        <n-form-item label="绑定模型">
          <n-select v-model:value="draft.modelId" clearable :options="modelOptions" placeholder="使用默认模型" />
        </n-form-item>
        <n-form-item :label="settingsUi.temperatureLabel">
          <n-input-number
            :value="draft.temperature ?? null"
            :min="TEMPERATURE_RANGE.min"
            :max="TEMPERATURE_RANGE.max"
            :step="TEMPERATURE_RANGE.step"
            :placeholder="settingsUi.temperatureUnset"
            clearable
            @update:value="handleTemperature"
          />
          <template #feedback>{{ settingsUi.temperatureHint }}</template>
        </n-form-item>
        <n-form-item label="作用域">
          <n-radio-group v-model:value="draft.scope">
            <n-radio value="novel">仅{{ SCOPE_LABELS.novel }}</n-radio>
            <n-radio value="list">仅{{ SCOPE_LABELS.list }}</n-radio>
            <n-radio value="both">{{ SCOPE_LABELS.both }}</n-radio>
          </n-radio-group>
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
import type { AgentScope } from '@shared/types/agent'
import type { CustomAgentRecord } from '@shared/types/plan-features'
import { C } from '@shared/app-config'
import { normalizeAgentTemperature } from '@shared/model-temperature'
import { useCustomAgentsStore } from '../../stores/custom-agents'
import { useSettingsStore } from '../../stores/settings'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { skillSelectOptions } from '../../utils/skill-option'
import { toolSelectOptions } from '../../utils/tool-options'
import { pruneToolBindingsForScope } from '../../utils/tool-scope'
import { usePanelDirtyFlag } from './useDraftPanel'

// 作用域文案单一真源 C().agents.scopeLabels：列表 tag 与表单 radio 同口径派生，杜绝与常量表分叉
const SCOPE_LABELS = C().agents.scopeLabels as Record<AgentScope, string>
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

// 工具选项：主进程下发的目录（分组 id + 展示名）经 renderer/utils/tool-options 分组，
// MCP 服务器按整台通配项单列一项（服务器工具清单随外部进程版本漂移，逐工具登记会失配）
// 工具选项：主进程下发的目录（分组 id + 展示名）经 renderer/utils/tool-options 分组，
// MCP 服务器按整台通配项单列一项（服务器工具清单由外部进程版本漂移，逐工具登记会失配）。
// 小说作用域的草稿不出现列表页专用分组（作用域硬闸展示侧，与内置代理面板同口径）。
const toolOptions = computed(() => toolSelectOptions(
  settings.toolBindingTools,
  settings.toolBindingMcpServers,
  settings.toolBindingGroups,
  draft.value.scope === 'list' || draft.value.scope === 'both' ? [] : settings.toolBindingListOnlyGroups,
))
/** 技能下拉项：已停用与缺密钥的技能置灰并带原因后缀。
 *  与内置代理配置面板共用 renderer/utils/skill-option.ts 的同一实现 */
const skillOptions = computed(() => skillSelectOptions(settings.skills))
const modelOptions = computed(() => settings.selectableModelOptions.map(model => ({
  label: model.providerName ? `${model.providerName} / ${model.label}` : model.label,
  // main 侧 modelList 已把 id 拼成完整引用 providerId:modelId（与 BindingPanel/SettingsLayout 同口径），此处再拼前缀会得双前缀坏引用
  value: model.id,
})))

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
  scope: AgentScope
}

function emptyDraft(): DraftState {
  return { id: '', name: '', description: '', instructions: '', tools: [], skills: [], modelId: null, scope: 'novel' }
}

const showForm = ref(false)
const editingId = ref<string | null>(null)
const draft = ref<DraftState>(emptyDraft())
/** 作用域收窄时同步裁掉列表页专用工具：选项已整组隐藏，残留勾选会让保存被主进程拒绝，
 *  且用户无法在隐藏分组里取消它（与内置代理面板的 pruneToolBindingsForScope 同源口径）。 */
watch(() => draft.value.scope, scope => {
  const pruned = pruneToolBindingsForScope(draft.value.tools, scope)
  if (pruned.length !== draft.value.tools.length) draft.value.tools = pruned
})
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
    temperature: agent.temperature,
    scope: agent.scope ?? 'novel',
  }
  formBaseline = draftSignature()
  showForm.value = true
}

/** 温度变更：经主进程同一个归一函数（清空/越界一律归到未设置），界面与落盘口径一致 */
function handleTemperature(value: number | null) {
  draft.value.temperature = normalizeAgentTemperature(value)
}

async function handleSave() {
  const current = draft.value
  const reason = await store.save({
    id: current.id,
    name: current.name,
    description: current.description,
    instructions: current.instructions,
    // IPC 结构化克隆不接受 reactive 代理数组：展开为纯数组再跨进程（克隆失败的既有缺陷修复）；
    // 提交前按作用域最终裁剪一次：打开既有卡时若 scope 未变化，watch 不触发，隐藏分组里的旧勾选仍可能残留
    tools: pruneToolBindingsForScope(current.tools, current.scope),
    skills: [...current.skills],
    modelId: current.modelId,
    temperature: current.temperature,
    scope: current.scope,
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
