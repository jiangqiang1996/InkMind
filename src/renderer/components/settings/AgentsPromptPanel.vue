<template>
  <div class="agents-prompt-panel">
    <!-- 原文案单句枚举 6 个文件名塞进 alert 标题：压缩为要点（弹窗编辑/整文件落盘/可迁移三个事实保留），
         文件清单已由列表行 agent-item-file 与弹窗 field-file 就地展示，无需在 alert 重复 -->
    <n-alert
      title="代理配置集中管理"
      type="info"
      :closable="false"
      show-icon
    >
      列表展示各项配置的概要，点击「设置」在弹窗中编辑人设提示词、工具绑定与启用技能。全部配置以整文件保存在工作空间 {{ INKMIND_DIR }}/ 目录（{{ AGENT_PRESETS_FILE }} 为官方组合条目形态的 YAML），选择工作空间时由出厂预设一次性写入，此后完全归用户所有，可直接修改或复制迁移；技能包的安装与卸载见「技能管理」。读取范围由系统提示词按代理默认域注入，用户当轮点名的文件/目录优先；工具绑定不改变读取范围。
    </n-alert>

    <n-alert v-if="externalChangeNotice" type="warning" :closable="false" show-icon title="代理配置已在其他窗口修改">
      当前页有未保存的修改；直接保存会整份覆盖外部改动（工具权限/人设/作用域）。
      <n-button size="small" class="external-reload-btn" @click="reloadDiscardingDraft">重新加载（丢弃本页修改）</n-button>
    </n-alert>

    <div v-if="loading" class="panel-loading"><n-skeleton text :repeat="6" /></div>
    <div v-else-if="loadError" class="panel-error">
      <n-alert :title="loadError" type="error" show-icon />
      <n-button @click="loadAll">重试</n-button>
    </div>

    <template v-else>
      <!-- 配置列表：页面只读展示单行概要（提示词/技能/工具/作用域），编辑一律经「设置」弹窗进行；
           按通用代理/全局代理/小说代理/剧本代理四个标签页分类展示 -->
      <section class="agents-list-section">
        <div class="field-head">
          <span class="field-title">配置列表</span>
          <span class="field-file">{{ AGENT_PRESETS_FILE }} · 整文件配置</span>
        </div>
        <CategoryTabs
          v-model="activeCategory"
          :tabs="agentCategoryTabs"
          test-id-prefix="agent-category"
        />
        <p v-if="activeCategoryEmpty" class="agent-category-empty">
          暂无{{ agentCategoryLabels[activeCategory] }}
        </p>
        <div class="agents-list" role="tabpanel" :data-testid="`agent-category-${activeCategory}`">
          <div class="agent-list-item">
            <div class="agent-item-main">
              <span class="agent-item-name">全局基础提示词（personaSuffix）</span>
              <span class="agent-item-file">{{ AGENT_PRESETS_FILE }}</span>
            </div>
            <span class="agent-item-summary" :title="baseSummary">{{ baseSummary }}</span>
            <n-button size="small" secondary :disabled="busy" @click="openBaseConfig">设置</n-button>
          </div>
          <template v-for="section in groupedAgents" :key="`rows-${section.id}`">
            <div
              v-for="agentId in section.agents"
              v-show="section.id === activeCategory"
              :key="agentId"
              class="agent-list-item"
              :data-testid="`agent-row-${agentId}`"
            >
              <div class="agent-item-main">
                <span class="agent-item-name">{{ agentLabels[agentId] }}</span>
                <n-tag v-if="isGeneralAgentId(agentId)" size="small" :bordered="false">领域通用代理</n-tag>
              </div>
              <span class="agent-item-summary" :title="agentSummary(agentId)">{{ agentSummary(agentId) }}</span>
              <n-button size="small" secondary :disabled="busy" @click="openAgentConfig(agentId)">设置</n-button>
            </div>
          </template>
        </div>
      </section>

      <div class="panel-footer">
        <n-button quaternary :loading="resetting" :disabled="busy" @click="handleResetDefaults">恢复默认</n-button>
        <n-button type="primary" :loading="saving" :disabled="busy" @click="handleSave">保存全部配置</n-button>
      </div>

      <!-- 设置弹窗：编辑共享页面草稿（关闭后仍可继续改其他项），落盘走弹窗内「保存配置」或页底「保存全部配置」；内容超高时由全局 .n-card-content 约束滚动 -->
      <n-modal
        v-model:show="configVisible"
        preset="card"
        class="ink-modal-lg agent-config-modal"
        :title="configTitle"
        :mask-closable="false"
        :segmented="true"
      >
        <!-- 全局基础提示词编辑（部署级 personaSuffix：作用于全部代理，渲染在首方指导之后） -->
        <div v-if="configTarget === 'base'" class="field">
          <div class="field-head">
            <label class="field-title" for="agents-base">全局基础提示词（personaSuffix）</label>
            <span class="field-file">{{ AGENT_PRESETS_FILE }}</span>
          </div>
          <p class="fixed-note">
            对应组合条目 @deepseek-ai/dsh-system-prompt 的 personaSuffix：作用于全部代理，渲染在首方指导之后；只写环境纪律，不立身份（身份由各代理 persona 的 prefix 承载）。
          </p>
          <!-- 草稿写入统一经 clampPrompt 钳制：maxlength 只在显示层截断，粘贴超长文本时 v-model
               仍会写入完整值，导致草稿与所见发散、落盘超出所见（:value + @update:value 受控写法） -->
          <n-input
            id="agents-base"
            :value="base"
            type="textarea"
            size="small"
            :autosize="{ minRows: 6, maxRows: 18 }"
            :maxlength="promptMaxLength"
            placeholder="所有代理共享的基础提示词"
            @update:value="(v: string) => { base = clampPrompt(v) }"
          />
        </div>
        <template v-for="agentId in configAgents" :key="agentId">
          <div class="agent-config">
            <!-- 人设提示词（身份段 prefix） -->
            <div class="field">
              <div class="field-head">
                <label class="field-title" :for="`agent-prompt-${agentId}`">人设提示词（身份段 prefix）</label>
              </div>
              <p class="fixed-note">
                对应组合条目 @deepseek-ai/dsh-persona 的 prefix：渲染在系统提示词开头；留空则该代理不设身份段，仅使用全局基础提示词。
              </p>
              <n-input
                :id="`agent-prompt-${agentId}`"
                :value="personaValue(agentId).prefix"
                type="textarea"
                size="small"
                :autosize="{ minRows: 3, maxRows: 10 }"
                :maxlength="promptMaxLength"
                placeholder="留空则该代理仅使用全局基础提示词"
                @update:value="(v: string) => setPersonaPatch(agentId, { prefix: clampPrompt(v) })"
              />
            </div>

            <!-- 收尾补充段（suffix）：渲染在首方指导与全局基础之后 -->
            <div class="field">
              <div class="field-head">
                <label class="field-title" :for="`agent-suffix-${agentId}`">收尾补充段（suffix）</label>
              </div>
              <n-input
                :id="`agent-suffix-${agentId}`"
                :value="personaValue(agentId).suffix"
                type="textarea"
                size="small"
                :autosize="{ minRows: 2, maxRows: 6 }"
                :maxlength="promptMaxLength"
                placeholder="可选：该代理专属的收尾补充，留空即可"
                @update:value="(v: string) => setPersonaPatch(agentId, { suffix: clampPrompt(v) })"
              />
            </div>

            <div class="persona-switches">
              <div class="switch-row">
                <n-switch
                  :value="personaValue(agentId).complete"
                  size="small"
                  :disabled="busy"
                  aria-label="以身份段作为完整系统提示词"
                  @update:value="(v: boolean) => setPersonaPatch(agentId, { complete: v })"
                />
                <span class="switch-label">以身份段作为完整系统提示词（complete）</span>
              </div>
              <p class="fixed-note">开启后仅保留身份段，屏蔽工具指导等其余全部系统提示词段落（含全局基础）。</p>
              <div class="switch-row">
                <n-switch
                  :value="personaValue(agentId).includeRuntimeContext"
                  size="small"
                  :disabled="busy"
                  aria-label="注入运行时上下文快照"
                  @update:value="(v: boolean) => setPersonaPatch(agentId, { includeRuntimeContext: v })"
                />
                <span class="switch-label">注入运行时上下文快照（includeRuntimeContext）</span>
              </div>
              <p class="fixed-note">关闭后该代理的请求不再携带动态上下文（目录指南、字数约束、书名信息等）。</p>
            </div>

            <!-- 领域归属固定，不可在设置页更改；跨领域代理只在对应领域运行时加载 -->
            <div class="field">
              <div class="field-head">
                <label class="field-title">领域</label>
              </div>
              <p class="fixed-note">{{ domainLabel(agentId) }}：{{ domainDescription(agentId) }}</p>
            </div>
            <!-- 技能：通用代理走已启用全集豁免（无编辑面）；其余代理多选，
                 已停用与缺密钥的技能置灰不可选并标出原因（运行时不发布它们） -->
            <div class="field">
              <div class="field-head">
                <label class="field-title">启用技能</label>
              </div>
              <p v-if="isGeneralAgentId(agentId)" class="fixed-note">
                领域通用代理自动使用本领域全部已启用技能，无需配置。
              </p>
              <template v-else>
                <p v-if="store.skills.length === 0" class="fixed-note">尚未安装技能，可前往「技能管理」安装。</p>
                <n-select
                  v-else
                  :value="skillBindings[agentId] ?? []"
                  multiple
                  clearable
                  size="small"
                  :disabled="store.skills.length === 0 || busy"
                  :options="skillOptionsFor(agentId)"
                  placeholder="不启用任何技能"
                  @update:value="(values: Array<string | number>) => setSkillBinding(agentId, values)"
                />
                <p v-if="store.skills.length > 0" class="fixed-note">仅可选择通用技能与当前领域技能。</p>
              </template>
            </div>

            <!-- 工具绑定：未勾选的工具对该代理完全不可见（不出目录、不可调用）。
                 仅展示当前代理可绑定的通用工具与当前领域工具（其他领域工具不可选） -->
            <div class="field">
              <div class="field-head">
                <label class="field-title">工具绑定</label>
              </div>
              <div
                v-for="group in toolGroupsFor(agentId)"
                :key="group.id"
                class="tool-group"
                :data-testid="`agent-tool-category-${group.id}`"
              >
                <span class="tools-label">{{ group.label }}</span>
                <n-checkbox-group
                  :value="toolBindingRowFor(agentId)?.bindings ?? []"
                  :disabled="busy"
                  @update:value="(values: Array<string | number>) => handleToolChange(agentId, values)"
                >
                  <n-checkbox
                    v-for="tool in group.tools"
                    :key="tool.name"
                    :value="tool.name"
                    :label="toolLabel(tool)"
                  />
                </n-checkbox-group>
              </div>
              <div v-if="store.toolBindingMcpServers.length" class="tool-group">
                <span class="tools-label">{{ mcpGroupLabel }}</span>
                <n-checkbox-group
                  :value="toolBindingRowFor(agentId)?.bindings ?? []"
                  :disabled="busy"
                  @update:value="(values: Array<string | number>) => handleToolChange(agentId, values)"
                >
                  <n-checkbox
                    v-for="server in store.toolBindingMcpServers"
                    :key="server.name"
                    :value="server.wildcard"
                    :label="serverLabel(server)"
                  />
                </n-checkbox-group>
              </div>
              <p class="fixed-note">仅展示当前代理可绑定的通用工具与当前领域工具；其他领域工具不可选择。</p>
              <p class="fixed-note">{{ store.toolBindingNote }}</p>
              <p class="fixed-note">{{ store.toolBindingNoteShell }}</p>
            </div>
          </div>
        </template>
        <template #footer>
          <div class="modal-footer">
            <span class="modal-hint">改动先存为草稿，保存后落盘生效</span>
            <n-button :disabled="busy" @click="configVisible = false">完成</n-button>
            <n-button type="primary" :loading="saving" :disabled="busy" @click="handleModalSave">保存配置</n-button>
          </div>
        </template>
      </n-modal>
    </template>
  </div>
</template>

<script setup lang="ts">
import { describeThrown } from '../../utils/errors'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { C } from '@shared/app-config'
import { INKMIND_DIR } from '@shared/protocol'
import { agentLabels as agentLabelTable, type AgentId, type AgentPersonaConfig } from '@shared/types/agent'
import { createDefaultPersona } from '@shared/agent-persona'
import { CAPABILITY_CATEGORIES, agentDomainOf, isGeneralAgentId, skillDomainAllowedForAgentDomain, skillDomainOf, type CapabilityCategory, type WorkDomain } from '@shared/work-kind'
import type { ToolBindingAgentRow, ToolBindingMcpRow, ToolBindingToolRow } from '@shared/types/plan-features'
import { toolAllowedForDomain, toolCategoryOf } from '@shared/tool-catalog'
import { useSettingsStore } from '../../stores/settings'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { skillSelectOptions } from '../../utils/skill-option'
import CategoryTabs from './CategoryTabs.vue'

const store = useSettingsStore()
const message = useMessage()
const { confirm } = useConfirmDialog()

const agentLabels = agentLabelTable()
const agentIds = Object.keys(agentLabels) as AgentId[]
const agentCategoryLabels = C().agents.agentCategories
const toolCategoryLabels = C().agents.toolCategories
const activeCategory = ref<CapabilityCategory>('novel')

function agentCategoryOf(agentId: AgentId): CapabilityCategory {
  return agentDomainOf(agentId) ?? 'novel'
}

const agentCategoryTabs = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: agentCategoryLabels[id],
})))

const groupedAgents = computed(() => CAPABILITY_CATEGORIES.map(id => ({
  id,
  label: agentCategoryLabels[id],
  agents: agentIds.filter(agentId => agentCategoryOf(agentId) === id),
})))
const activeCategoryEmpty = computed(() => (groupedAgents.value.find(section => section.id === activeCategory.value)?.agents.length ?? 0) === 0)
/** MCP 分组名：分组 id 真源 constants agents.groupOf 的推导结果（mcp 组），回落内置兜底文案 */
const mcpGroupLabel = store.toolBindingGroups.mcp ?? 'MCP'
// 配置文件/目录名真源 C().paths.*（模板与来源文案共用，禁止内联字面量）：
// 与 GlobalInstructionsPanel 同口径，改名时只需改 defaults/constants.json
const AGENT_PRESETS_FILE = C().paths.agentPresetsFile

// 工具展示名：主进程已按 C().agents.toolLabels 解析好（第三方工具回落工具名本身），
// 带中文名的按「id（中文）」展示，便于对照 tool-bindings.json 里的工具 id
function toolLabel(tool: { name: string; label: string }): string {
  return tool.label && tool.label !== tool.name ? `${tool.name}（${tool.label}）` : tool.name
}
const resetting = ref(false)
// ── 草稿状态 ──
const base = ref('')
const agentPersonas = ref<Record<string, AgentPersonaConfig>>({})
const toolBindingRows = ref<ToolBindingAgentRow[]>([])
const skillBindings = ref<Record<string, string[]>>({})
const loading = ref(true)
const loadError = ref('')
/** 外部窗口改过代理配置而本面板有未保存草稿：保存会整份覆盖外部改动，必须先让用户看见 */
const externalChangeNotice = ref(false)
let unsubscribeConfig: (() => void) | null = null
const saving = ref(false)
/** 保存全部/恢复默认的落盘互斥：两者均为多步写盘操作，并发交错会产生混合磁盘终态
 *  （如「代理配置=草稿、权限=默认」）；落盘期间编辑控件一并禁用——完成后的
 *  syncFromStore()/reloadAndSync() 会静默覆盖窗口期内的草稿改动 */
const busy = computed(() => saving.value || resetting.value)

// ── 草稿脏状态（供 SettingsLayout 导航切换守卫拦截）──
// 快照口径：syncFromStore 后草稿与 store 一致时序列化相等；任一草稿改动即视为未保存
function draftsSnapshot(): string {
  return JSON.stringify({ base: base.value, agentPersonas: agentPersonas.value, toolBindingRows: toolBindingRows.value, skillBindings: skillBindings.value })
}
const savedSnapshot = ref(draftsSnapshot())
const panelDirty = computed(() => draftsSnapshot() !== savedSnapshot.value)
watch(panelDirty, dirty => { store.setPanelDirty('agents', dirty) })
onUnmounted(() => { unsubscribeConfig?.(); store.setPanelDirty('agents', false) })

// 上限未加载（0）时不限制输入：n-input maxlength=0 会禁止一切输入，加载完成后恢复真源限制
const promptMaxLength = computed(() => store.promptMaxLength || undefined)
/** 技能下拉项：仅允许通用技能与当前代理领域技能；已停用（off）与缺密钥（needs-key）仍置灰带原因。
 *  与自定义代理面板共用 renderer/utils/skill-option.ts 的同一实现 */
function skillOptionsFor(agentId: AgentId) {
  const domain = domainOf(agentId)
  return skillSelectOptions(store.skills.filter(skill =>
    skillDomainAllowedForAgentDomain(skillDomainOf(skill.projectKind), domain)))
}

/** 工具绑定分组：仅展示通用工具与当前代理领域工具（分类按通用/全局/小说/剧本） */
function toolGroupsFor(agentId: AgentId): Array<{ id: CapabilityCategory; label: string; tools: ToolBindingToolRow[] }> {
  const domain = domainOf(agentId)
  const byCategory = new Map<CapabilityCategory, ToolBindingToolRow[]>()
  for (const tool of store.toolBindingTools) {
    if (tool.mcp || !toolAllowedForDomain(tool.name, domain)) continue
    const category = toolCategoryOf(tool.name)
    const bucket = byCategory.get(category)
    if (bucket) bucket.push(tool)
    else byCategory.set(category, [tool])
  }
  return CAPABILITY_CATEGORIES
    .filter(category => byCategory.has(category))
    .map(category => ({ id: category, label: toolCategoryLabels[category], tools: byCategory.get(category) ?? [] }))
}

// ── 领域归属（固定不可改）：设置页只展示，运行时严格按领域过滤 ──
function domainOf(agentId: string): WorkDomain {
  return agentDomainOf(agentId) ?? 'novel'
}
function domainLabel(agentId: string): string {
  return C().agents.domainLabels[domainOf(agentId)]
}
function domainDescription(agentId: string): string {
  return C().agents.domainDescriptions[domainOf(agentId)]
}

// ── 设置弹窗（base 或单个代理）：页面只读，编辑一律在弹窗内进行 ──
type ConfigTarget = AgentId | 'base'
const configTarget = ref<ConfigTarget | null>(null)
const configVisible = computed({
  get: () => configTarget.value !== null,
  set: (visible: boolean) => { if (!visible) configTarget.value = null }
})
// 模板消费用：返回 0 或 1 个元素的数组，v-for 渲染规避 configTarget 的非空断言与窄化
const configAgents = computed<AgentId[]>(() =>
  configTarget.value && configTarget.value !== 'base' ? [configTarget.value] : []
)
const configTitle = computed(() => {
  if (configTarget.value === 'base') return '全局基础提示词（personaSuffix）'
  if (configTarget.value) return `代理设置 — ${agentLabels[configTarget.value]}`
  return '设置'
})
function openBaseConfig() { configTarget.value = 'base' }
function openAgentConfig(agentId: AgentId) { configTarget.value = agentId }

// 字数口径（baseSummary/agentSummary 同）：String.length（UTF-16 码元数），与 clampPrompt/promptMaxLength
// 截断及 main 落盘长度校验（ipc/settings.ts 按 .length 比较）同一口径；emoji 等增补平面字符计 2，属有意近似
const baseSummary = computed(() =>
  base.value.trim() ? `提示词 ${base.value.trim().length} 字 · 全部代理共享` : '未填写 · 全部代理共享'
)

/** 列表行单行概要：提示词/技能/读写/工具/作用域六段信息，CSS 单行截断保证不换行 */
function agentSummary(agentId: AgentId): string {
  const persona = personaValue(agentId)
  const prefix = persona.prefix.trim()
  const parts: string[] = []
  parts.push(prefix ? `人设 ${prefix.length} 字` : '未填人设')
  if (persona.complete) parts.push('完整接管')
  if (!persona.includeRuntimeContext) parts.push('不注入上下文')
  if (isGeneralAgentId(agentId)) {
    // 领域通用代理的技能面是本领域已安装全集（即装即用），工具面仍按绑定表逐项统计
    parts.push('全部技能')
    const toolRow = toolBindingRowFor(agentId)
    if (toolRow) parts.push(`工具 ${toolRow.bindings.length} 项`)
    parts.push(`领域 ${domainLabel(agentId)}`)
    return parts.join(' · ')
  }
  const skillIds = skillBindings.value[agentId] ?? []
  const skillNames = skillIds
    .map(id => store.skills.find(s => s.id === id)?.name ?? id)
  parts.push(skillNames.length ? `技能 ${skillNames.join('、')}` : '无技能')
  const toolRow = toolBindingRowFor(agentId)
  if (toolRow) {
    const factoryOnly = toolRow.factoryBindings.length - toolRow.bindings.filter(entry => toolRow.factoryBindings.includes(entry)).length
    parts.push(factoryOnly > 0 ? `工具 ${toolRow.bindings.length} 项（已取消出厂 ${factoryOnly} 项）` : `工具 ${toolRow.bindings.length} 项`)
  }
  parts.push(`领域 ${domainLabel(agentId)}`)
  return parts.join(' · ')
}

function personaValue(agentId: AgentId): AgentPersonaConfig {
  return agentPersonas.value[agentId] ?? createDefaultPersona()
}

/** 草稿写入钳制：按 store.promptMaxLength 截断（上限未加载时为 0，不截断——与 maxlength=undefined 同口径），
 *  保证草稿与输入框所见一致，落盘不会超出用户所见长度 */
function clampPrompt(value: string): string {
  const max = store.promptMaxLength
  return max > 0 && value.length > max ? value.slice(0, max) : value
}

/** 单字段草稿写入（其余字段保持现值；缺省 persona 先落到草稿再覆盖该字段） */
function setPersonaPatch(agentId: AgentId, patch: Partial<AgentPersonaConfig>) {
  agentPersonas.value = { ...agentPersonas.value, [agentId]: { ...personaValue(agentId), ...patch } }
}

function setSkillBinding(agentId: AgentId, values: Array<string | number>) {
  skillBindings.value = { ...skillBindings.value, [agentId]: values.map(String) }
}

function toolBindingRowFor(agentId: AgentId): ToolBindingAgentRow | undefined {
  return toolBindingRows.value.find(r => r.agentId === agentId)
}

/** MCP 服务器勾选项文案：工具数 + 未连通提示（面板如实反映当次运行注册表） */
function serverLabel(server: ToolBindingMcpRow): string {
  return server.connected ? `${server.name}（${server.tools.length} 个工具）` : `${server.name}（未连接）`
}

function syncFromStore() {
  base.value = store.agentPresetsBase
  const next: Record<string, AgentPersonaConfig> = {}
  for (const agentId of agentIds) next[agentId] = { ...(store.agentPresetsAgents[agentId] ?? createDefaultPersona()) }
  agentPersonas.value = next
  toolBindingRows.value = store.toolBindingAgents.map(row => ({
    ...row,
    factoryBindings: [...row.factoryBindings],
    bindings: [...row.bindings],
    allowedTools: row.allowedTools === null ? null : [...row.allowedTools],
  }))
  skillBindings.value = Object.fromEntries(Object.entries(store.skillBindings).map(([agentId, ids]) => [agentId, [...ids]]))
  savedSnapshot.value = draftsSnapshot()
}

/** 各域加载完成后核对 state（store 的 load* 失败不抛异常、只置 'error'）；全部成功时同步草稿并返回空串，否则返回错误文案 */
async function reloadAndSync(): Promise<string> {
  // store.error 是全局共享错误槽且 loadAgentPresets 失败不写入：先经 store.clearError() 清空（统一收口，
  // 禁止组件直接赋值 error=''），避免展示与本次加载无关的陈旧错误
  store.clearError()
  await Promise.all([store.loadAgentPresets(), store.loadToolBindings(), store.loadSkills()])
  if (store.agentPresetsState === 'error' || store.toolBindingsState === 'error' || store.skillsState === 'error') {
    // 按域拼装失败清单：工具绑定无专属错误槽（load* 失败只写共享 error），
    // 共享 error 被并发清空时逐域回退到固定中文文案，保证失败必有具体指向而非泛化提示
    const failed: string[] = []
    if (store.agentPresetsState === 'error') failed.push(store.agentPresetsError || '代理配置加载失败')
    if (store.toolBindingsState === 'error') failed.push('工具绑定加载失败')
    if (store.skillsState === 'error') failed.push(store.skillsError || '技能加载失败')
    // store.error 为单值共享槽：多域并发失败时只剩最后写入者的消息——多域失败以逐域清单优先，
    // 单域失败才回退共享槽（其可能携带更具体的 IPC 错误原因）
    if (failed.length > 1) return failed.join('；')
    return store.error || failed[0] || '加载配置失败'
  }
  syncFromStore()
  return ''
}

async function loadAll() {
  loading.value = true
  loadError.value = ''
  try {
    loadError.value = await reloadAndSync()
  } catch (e) {
    loadError.value = describeThrown(e, '加载配置失败')
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void loadAll()
  // 外部写入口（列表窗全局助手 / 对外 MCP 的 update_tool_bindings / set_setting）会广播配置变更。
  // 本面板不订阅就会拿旧草稿整份覆盖外部改动（persistAll 是全量提交）；干净时静默重载，
  // 有草稿时只立警示条，由用户决定是否重载。
  unsubscribeConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    if (payload.kind !== 'skillBindings' && payload.kind !== 'customAgents') return
    if (busy.value || loading.value) return
    if (panelDirty.value) {
      externalChangeNotice.value = true
      return
    }
    externalChangeNotice.value = false
    void loadAll()
  })
})

function reloadDiscardingDraft(): void {
  externalChangeNotice.value = false
  void loadAll()
}

function handleToolChange(agentId: AgentId, values: Array<string | number>) {
  const row = toolBindingRowFor(agentId)
  if (!row) return
  const domain = domainOf(agentId)
  row.bindings = values.map(String).filter(name => toolAllowedForDomain(name, domain))
}

/** 按 steps 清单顺序落盘全部草稿；失败时汇总说明已保存与失败的部分并返回 false */
async function persistAll(): Promise<boolean> {
  if (busy.value) return false
  saving.value = true
  const savedParts: string[] = []
  try {
    const personasPayload: Record<string, AgentPersonaConfig> = {}
    for (const agentId of agentIds) personasPayload[agentId] = { ...personaValue(agentId) }
    const steps: Array<{ label: string; run: () => Promise<boolean> }> = [
      { label: '代理配置', run: () => store.saveAgentPresets({ base: base.value, agents: personasPayload }) },
      {
        label: '工具绑定',
        run: () => store.saveToolBindings(toolBindingRows.value.map(row => ({
          agentId: row.agentId,
          bindings: [...row.bindings].filter(name => toolAllowedForDomain(name, domainOf(row.agentId as AgentId))),
        }))),
      },
      {
        label: '技能绑定',
        run: () => store.saveSkillBindings(Object.fromEntries(Object.entries(skillBindings.value).map(([agentId, ids]) => {
          const domain = domainOf(agentId as AgentId)
          const allowed = ids.filter(id => {
            const skill = store.skills.find(item => item.id === id)
            return !skill || skillDomainAllowedForAgentDomain(skillDomainOf(skill.projectKind), domain)
          })
          return [agentId, allowed]
        })))
      }
    ]
    for (const step of steps) {
      const ok = await step.run()
      if (!ok) {
        const reason = store.error || `保存${step.label}失败`
        message.error(savedParts.length
          ? `${reason}（已保存：${savedParts.join('、')}；未保存：${steps.slice(steps.indexOf(step)).map(s => s.label).join('、')}。磁盘配置处于部分保存状态，请重试保存全部配置）`
          : reason)
        return false
      }
      savedParts.push(step.label)
    }

    syncFromStore()
    externalChangeNotice.value = false
    message.success('代理配置已保存，下次对话生效')
    return true
  } finally {
    saving.value = false
  }
}

async function handleSave() { await persistAll() }

async function handleModalSave() {
  if (await persistAll()) configVisible.value = false
}

async function handleResetDefaults() {
  if (busy.value) return
  const confirmed = await confirm({
    title: '恢复默认',
    content: '将把本页的人设提示词、工具绑定、代理作用域与技能绑定恢复为内置预设（立即写入磁盘），未保存的修改将丢失，确定继续？',
    positiveText: '恢复默认',
    negativeText: '取消'
  })
  if (!confirmed) return
  resetting.value = true
  try {
    const result = await window.inkmind.settings.agentDefaultsReset()
    // handler 失败路径演进后可能携带 reason：显式检查 success，不无条件宣告成功
    if (result.success === false) {
      message.error((result as { reason?: string }).reason || '恢复默认失败')
      return
    }
    const loadFailure = await reloadAndSync()
    externalChangeNotice.value = false
    if (loadFailure) {
      // 内置预设已落盘但草稿同步失败：置 loadError 转入面板级错误 + 重试分支（重试即 loadAll）。
      // 不能仅 toast 后继续展示旧草稿——后续「保存全部配置」会把重置前的草稿写回磁盘，撤销本次重置
      loadError.value = `内置预设已落盘，但重新加载失败：${loadFailure}`
      message.error(loadError.value)
      return
    }
    message.success('已恢复内置预设并落盘')
  } catch (e) {
    message.error(describeThrown(e, '恢复默认失败'))
  } finally {
    resetting.value = false
  }
}
</script>

<style scoped>
.agents-prompt-panel { display: grid; gap: var(--ink-sp-4); }
.panel-loading, .panel-error { padding: var(--ink-sp-3) 0; display: grid; gap: var(--ink-sp-3); }
/* 页面「配置列表」与弹窗分区共用标题（14px）：低于页面分区标题 SettingsSection（16px），高于正文 */
.field-head { display: flex; align-items: center; gap: var(--ink-sp-2); }
.field-title { font-weight: 600; font-size: var(--ink-fs-lg); color: var(--ink-text); }
.field-file { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-family: var(--ink-font-mono); }
.agents-list-section { display: grid; gap: var(--ink-sp-2); }
/* 列轨道定义在容器上、行经 subgrid 共享：各行首列宽度随内容漂移会导致概要列起点参差，
   共享轨道后名称/概要/操作三列跨行对齐成栅格 */
.agents-list { display: grid; grid-template-columns: minmax(11em, max-content) minmax(0, 1fr) auto; border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); overflow: hidden; }
.agent-category-empty { margin: 0; padding: var(--ink-sp-3); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); border: 1px dashed var(--ink-border-light); border-radius: var(--ink-radius-md); }
.agent-list-item { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; gap: var(--ink-sp-3); align-items: center; padding: var(--ink-sp-3); border-bottom: 1px solid var(--ink-border-light); }
/* 行整体不可点击（仅「设置」钮可交互）：不设 hover 反馈（悬停态只属于可交互元素） */
.agent-list-item:last-child { border-bottom: none; }
.agent-item-main { display: flex; align-items: center; gap: var(--ink-sp-2); min-width: 0; }
.agent-item-name { font-weight: 600; font-size: var(--ink-fs-base); color: var(--ink-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agent-item-file { flex: 0 0 auto; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-family: var(--ink-font-mono); }
.agent-item-summary { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 窄内容区：概要换行到名称下方整行展示，避免六段概要被压成几个字 */
@media (max-width: 900px) {
  .agents-list { grid-template-columns: minmax(0, 1fr) auto; }
  .agent-item-main { grid-column: 1; grid-row: 1; }
  .agent-item-summary { grid-column: 1 / -1; grid-row: 2; }
  .agent-list-item > .agent-item-summary + * { grid-column: 2; grid-row: 1; }
}
.modal-footer { display: flex; align-items: center; justify-content: flex-end; gap: var(--ink-sp-2); }
.modal-hint { margin-right: auto; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.agent-config { display: grid; gap: var(--ink-sp-3); }
.field { display: grid; gap: var(--ink-sp-2); }
.fixed-note { margin: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.persona-switches { display: grid; gap: var(--ink-sp-1); }
.switch-row { display: flex; align-items: center; gap: var(--ink-sp-2); }
.switch-label { font-size: var(--ink-fs-sm); color: var(--ink-text); }
.tool-group { display: flex; align-items: baseline; gap: var(--ink-sp-4); flex-wrap: wrap; padding-top: var(--ink-sp-2); }
.tools-label { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); flex: 0 0 72px; }
/* 技能下拉项的内容排布：选项壳（内边距/悬停/置灰）由 naive-ui 保留，
   这里只管壳内「展示名 + 原因后缀」这一行的排布（见 renderer/utils/skill-option.ts） */
:deep(.skill-option) { display: inline-flex; align-items: baseline; gap: var(--ink-sp-2); }
:deep(.skill-option-reason) { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.panel-footer { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); padding-top: var(--ink-sp-3); border-top: 1px solid var(--ink-border-light); }
</style>
