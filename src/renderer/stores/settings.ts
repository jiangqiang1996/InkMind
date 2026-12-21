import { defineStore } from 'pinia'
import { ref, reactive, computed } from 'vue'
import type { Provider, ProviderFormData, CatalogProviderOption, Model, ProviderModelTree, AgentModelBinding, AgentPresetsGetResponse } from '@shared/types'
import type { AgentPersonaConfig } from '@shared/types/agent'
import type { SkillManifest, ScopeMatrixRow } from '@shared/types/skills'
import type { ToolBindingAgentRow, ToolBindingMcpRow, ToolBindingToolRow } from '@shared/types/plan-features'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
/** 思考变体切换门与徽标/会话同口径（单源 @shared/model-thinking）：锁定与无能力拒绝翻转；
 *  档位偏好归一（normalizeThinkingPreference）同源，禁止本地自写分支 */
import { THINKING_AUTO, normalizeThinkingPreference } from '@shared/model-thinking'
/** 温度归一与 main 装配同口径（单源 @shared/model-temperature）：保存序列化与请求注入不得漂移 */
import { normalizeAgentTemperature } from '@shared/model-temperature'
import { describeThrown } from '../utils/errors'

export type SettingsPanel = 'workspace' | 'theme' | 'tray' | 'providers' | 'model-binding' | 'compaction' | 'agents' | 'custom-agents' | 'skills' | 'global' | 'model-tools' | 'mcp-access' | 'selection-actions' | 'agent-suggestions' | 'font-sizes' | 'transfer' | 'usage' | 'about'
type FormState = 'empty' | 'submitting' | 'success' | 'error'
type ListState = 'loading' | 'loaded' | 'empty' | 'error'
export type DiscoverState = 'idle' | 'fetching' | 'success' | 'error'

// 保存互斥文案按调用时读取，兼容设置导入后的常量快照。
function saveBusyText(): string { return C().settings.ui.saveBusy }

export const useSettingsStore = defineStore('settings', () => {
  // 状态
  const activePanel = ref<SettingsPanel>('workspace')
  // 草稿型面板的未保存修改标记（global/agents/selection-actions 面板经 setPanelDirty 写入）：
  // SettingsLayout 切换页签前拦截确认，面板卸载时清除
  // Partial<Record<SettingsPanel,boolean>>：消费侧（SettingsLayout 导航守卫/beforeunload）
  // 任意 string 键读取会绕过面板键约束，收窄后写入/读取均受 SettingsPanel 联合钉住
  const dirtyPanels = reactive<Partial<Record<SettingsPanel, boolean>>>({})
  function setPanelDirty(panel: SettingsPanel, dirty: boolean) { dirtyPanels[panel] = dirty }
  const providers = ref<Provider[]>([])
  const models = ref<Model[]>([])
  // 派生状态而非加载副作用：providers/models 任一先到位都会自动重建树，
  // 消除 Promise.allSettled 并发初始化时 modelList 先返回导致树被写空的时序竞态
  const providerModelTree = computed<ProviderModelTree[]>(() => providers.value.map(provider => ({
    providerId: provider.id,
    providerName: provider.name,
    models: models.value.filter(model => model.providerId === provider.id)
  })))
  const discoveredModels = ref<Model[]>([])
  const discoveredProviderId = ref<string | null>(null)
  const defaultModelId = ref<string | null>(null)
  /** 默认模型的思考变体（pi-ai 档位 id / 'off'；null = 跟随目录默认档）。
   *  未自选模型的代理使用默认模型，其变体取此处——绑定面板默认模型行右侧的单选即写它 */
  const defaultThinkingLevel = ref<string | null>(null)
  const agentBindings = ref<AgentModelBinding[]>([])

  const providersState = ref<ListState>('loading')
  /** 供应商加载失败的具体原因（main 侧中文错误，如「工作空间未初始化」）：共享槽 store.error
   *  会被 SettingsLayout 挂载流程消费后清空，面板错误态与引导文案需专属槽持久展示（与 discoverError/skillsError 同模式） */
  const providersError = ref('')
  /** 官方目录供应商清单（pi-ai 内置目录实时读取；新建供应商选择器数据源） */
  const catalogProviders = ref<CatalogProviderOption[]>([])
  /** 目录读取失败原因（空串 = 成功或未加载）：选择器就地降级为空列表并提示重试 */
  const catalogProvidersError = ref('')
  const bindingsState = ref<ListState>('loading')
  /** 绑定加载失败的具体原因（main 侧中文错误）：共享槽 store.error 会被 SettingsLayout 挂载流程
   *  消费后清空，model-binding 面板错误态与重试入口需专属槽持久展示（与 providersError/skillsError 同模式） */
  const bindingsError = ref('')
  const agentPresetsState = ref<ListState>('loading')
  /** 代理配置加载失败的具体原因（main 侧中文错误）：共享槽 store.error 会被 SettingsLayout 挂载流程
   *  消费后清空，AgentsPromptPanel 错误态与重试入口需专属槽持久展示（与 skillsError/providersError 同模式） */
  const agentPresetsError = ref('')

  const providerFormState = ref<FormState>('empty')
  const providerFormErrors = reactive<Record<string, string>>({})

  const discoverState = ref<DiscoverState>('idle')
  /** 模型发现失败的真实原因（main 侧构造的中文错误），UI 就地展示替代泛化文案 */
  const discoverError = ref('')
  /** safeStorage 是否可用：false 时 API Key 以明文落盘，供应商面板展示安全警示（null = 尚未查询） */
  const keyStorageAvailable = ref<boolean | null>(null)
  /** 托盘（最小化到托盘）意图：null = 尚未加载（开关禁用）；true/false = settings.yaml 意图 */
  const trayEnabled = ref<boolean | null>(null)
  const traySaving = ref(false)
  /** 托盘意图加载失败原因（空串 = 无错误）：面板据此展示错误态与重试入口 */
  const trayError = ref('')
  const saving = ref(false)
  const error = ref<string>('')
  let modelsLoadVersion = 0
  let providersLoadVersion = 0
  let catalogProvidersLoadVersion = 0
  let discoverVersion = 0
/** 同供应商在途发现请求（获取模型弹窗的自动拉取/重新获取）：双击去重的合并点 */
let discoverInFlight: Promise<Model[]> | null = null
  let bindingsLoadVersion = 0
  // 绑定是否经成功加载/保存：防止 setDefaultModel 以初始空数组整体覆盖磁盘既有绑定
  let bindingsLoaded = false
  let toolBindingsLoadVersion = 0
  let skillsLoadVersion = 0
  let scopesLoadVersion = 0

  // ── 代理配置（agent-presets.yml）──
  /** 提示词长度上限（读取响应随行下发，真源 defaults/constants.json）：AgentsPromptPanel 的 maxlength 绑定 */
  const promptMaxLength = ref(0)
  const agentPresetsBase = ref('')
  const agentPresetsAgents = ref<Record<string, AgentPersonaConfig>>({})
  let agentPresetsLoadVersion = 0

  async function loadAgentPresets() {
    const version = ++agentPresetsLoadVersion
    agentPresetsState.value = 'loading'
    try {
      const result = await window.inkmind.settings.agentPresetsGet() as AgentPresetsGetResponse
      if (version !== agentPresetsLoadVersion) return
      agentPresetsBase.value = result.base
      agentPresetsAgents.value = { ...(result.agents ?? {}) }
      promptMaxLength.value = result.promptMaxLength
      agentPresetsState.value = 'loaded'
      agentPresetsError.value = ''
    } catch (e) {
      if (version !== agentPresetsLoadVersion) return
      agentPresetsState.value = 'error'
      agentPresetsError.value = describeThrown(e)
      console.error('加载代理配置失败:', e)
    }
  }

  /**
   * 保存代理配置：全局基础 + 全部内置代理 persona（含 general）全量落盘工作空间 agent-presets.yml。
   */
  async function saveAgentPresets(payload: { base: string; agents: Record<string, AgentPersonaConfig> }): Promise<boolean> {
    // 与 saveBindings 同口径的在途守卫：共享 saving 槽互斥。此前不检查即置 true，
    // 先完成者的 finally 会提前释放在途者的守卫，并发窗口内多路保存互相踩踏
    if (saving.value) {
      error.value = saveBusyText()
      return false
    }
    saving.value = true
    try {
      await window.inkmind.settings.agentPresetsSave({ base: payload.base, agents: payload.agents })
      await loadAgentPresets()
      return true
    } catch (e) {
      error.value = describeThrown(e)
      console.error('保存代理配置失败:', e)
      return false
    } finally {
      saving.value = false
    }
  }

  // 动作
  async function loadProviders(options: { silent?: boolean } = {}) {
    const version = ++providersLoadVersion
    const silent = options.silent === true
    // 静默刷新（广播驱动的后台同步）不切加载态：探测逐模型广播 modelList，
    // 每次都把卡片打成骨架屏会让面板持续闪烁。
    if (!silent) providersState.value = 'loading'
    // 共享 error 槽归因给发起操作的流程：静默后台刷新无权清空（可能抹掉并发保存/删除的失败原因）
    if (!silent) error.value = ''
    try {
      const result = await window.inkmind.settings.providerList()
      if (version !== providersLoadVersion) return
      providers.value = result
      providersError.value = ''
      providersState.value = result.length === 0 ? 'empty' : 'loaded'
    } catch (e) {
      if (version !== providersLoadVersion) return
      if (silent && (providersState.value === 'loaded' || providersState.value === 'empty')) {
        console.warn('[settings] 后台刷新供应商清单失败，保留现有清单:', describeThrown(e))
        return
      }
      const reason = describeThrown(e)
      error.value = reason
      providersError.value = reason
      providersState.value = 'error'
    }
  }

  /** 官方目录供应商清单：失败静默降级为空列表（选择器隐藏，手工供应商链路不受影响），原因经专属槽留痕 */
  async function loadCatalogProviders() {
    const version = ++catalogProvidersLoadVersion
    try {
      const result = await window.inkmind.settings.providerCatalog()
      // 版本守卫：挂载加载与「重试 / 保存删除供应商后的联动刷新」重叠时，迟到响应不得清空新近成功的清单
      if (version !== catalogProvidersLoadVersion) return
      catalogProviders.value = result.providers ?? []
      catalogProvidersError.value = ''
    } catch (e) {
      if (version !== catalogProvidersLoadVersion) return
      catalogProviders.value = []
      catalogProvidersError.value = describeThrown(e)
      console.error('加载官方目录供应商失败:', e)
    }
  }

  /** 复位供应商表单错误（reactive 对象逐键删除保持引用稳定：ProviderFormDialog :errors 直接消费该对象） */
  function resetProviderFormErrors() {
    Object.keys(providerFormErrors).forEach(key => {
      delete providerFormErrors[key]
    })
  }

  async function saveProvider(data: ProviderFormData) {
    if (providerFormState.value === 'submitting') return
    providerFormState.value = 'submitting'
    // 提交前清空上一轮错误（失败分支会在下方 catch 重新写入 providerFormErrors.submit）
    resetProviderFormErrors()

    try {
      await window.inkmind.settings.providerSave(data)
      providerFormState.value = 'success'
      await loadProviders()
    } catch (e) {
      providerFormState.value = 'error'
      providerFormErrors.submit = describeThrown(e)
      console.error('保存供应商失败:', e)
    }
  }

  /** 删除供应商：失败仅经 rejection 上抛（SettingsLayout.handleDeleteProvider 的 toast 为单一错误通道），
   *  不再写共享 error 槽——槽+toast 双通道会让同一错误重复展示，且残留槽值被后续 reload/warning 流程误报 */
  async function deleteProvider(id: string) {
    try {
      await window.inkmind.settings.providerDelete({ id })
      await loadProviders()
    } catch (e) {
      console.error('删除供应商失败:', e)
      throw e
    }
  }

  /** 供应商停用开关：失败经 rejection 上抛（SettingsLayout 的 toast 为单一错误通道），
   *  成功后重拉清单（providers 携带 enabled 投影）并广播驱动的 models 重载由监听者承担 */
  async function setProviderEnabled(id: string, enabled: boolean) {
    try {
      await window.inkmind.settings.providerEnabledSet({ id, enabled })
      await Promise.all([loadProviders(), loadModels()])
    } catch (e) {
      console.error('切换供应商停用失败:', e)
      throw e
    }
  }

  async function discoverModels(providerId: string) {
    // 同供应商在途去重：获取模型弹窗的自动拉取/重新获取连点只发一次 IPC（版本守卫只防乱序，不防重复网络请求）
    if (discoverState.value === 'fetching' && discoveredProviderId.value === providerId && discoverInFlight) {
      return discoverInFlight
    }
    const version = ++discoverVersion
    discoverState.value = 'fetching'
    discoveredProviderId.value = providerId
    discoveredModels.value = []
    discoverError.value = ''
    const run = (async (): Promise<Model[]> => {
      try {
        const response = await window.inkmind.settings.modelDiscover({ providerId })
        if (version !== discoverVersion || discoveredProviderId.value !== providerId) return []
        const result = response.models
        discoveredModels.value = result
        discoverState.value = 'success'
        return result
      } catch (e) {
        if (version === discoverVersion && discoveredProviderId.value === providerId) {
          discoverState.value = 'error'
          // 保存 main 侧构造的中文错误（如「该供应商类型不支持自动发现」），UI 就地展示真实原因
          discoverError.value = describeThrown(e)
          // handled 失败走文件日志直落主进程（ErrorBoundary 同口径）：渲染层 console.error 会被 e2e 控制台审计判失败，
          // 而发现失败是用户可预期的常规路径（供应商侧故障/不支持发现），UI 已就地展示真实原因
          await Promise.resolve(window.inkmind.log.write('error', `发现模型失败: ${discoverError.value}`, 'settings-store')).catch(() => undefined)
        }
        return []
      }
    })()
    discoverInFlight = run
    // 在途合并点的清理：请求落定即清（迟到版本守卫下新请求已覆盖 discoverInFlight，按引用判定不误清）
    void run.catch(() => undefined).finally(() => {
      if (discoverInFlight === run) discoverInFlight = null
    })
    return run
  }

  /** 清空模型发现状态（关闭弹窗/取消/切供应商）：推进版本使在途响应失效并释放旧模型数组 */
  function cancelDiscover() {
    discoverVersion += 1
    discoverInFlight = null
    discoverState.value = 'idle'
    discoverError.value = ''
    discoveredModels.value = []
    discoveredProviderId.value = null
  }

  /**
   * 设置页「测试连接」：对单个已保存模型发一次最小对话请求（主进程经官方 dsh 运行时执行）。
   * 结果同步进本地 models（模型标签的绿点/红点）；主进程内存表是跨设置窗重开的真源，
   * 下次 MODEL_LIST 会带同一结果。失败返回原因，不向调用方抛错（供应商级循环逐模型继续）。
   */
  async function testModel(providerId: string, modelId: string): Promise<{ success: boolean; reason?: string }> {
    // 作废在途 MODEL_LIST 响应：其快照可能不含本次测试结果，晚到会覆盖本地绿点/红点
    modelsLoadVersion++
    const applyResult = (success: boolean, reason?: string) => {
      models.value = models.value.map(model => model.id === modelId
        ? {
            ...model,
            testStatus: success ? 'passed' as const : 'failed' as const,
            ...(reason === undefined ? { testReason: undefined } : { testReason: reason }),
          }
        : model)
    }
    try {
      const result = await window.inkmind.settings.modelTest({ providerId, modelId })
      applyResult(result.success === true, result.reason)
      return { success: result.success === true, ...(result.reason === undefined ? {} : { reason: result.reason }) }
    } catch (error) {
      const reason = describeThrown(error)
      applyResult(false, reason)
      // handled 失败走文件日志直落主进程（与 discoverModels 同口径）：渲染层 console.error 会被
      // e2e 控制台审计判失败，而模型不可用是用户可预期的常规路径（端点/Key/额度问题），UI 已就地展示原因
      await Promise.resolve(window.inkmind.log.write('error', `模型测试失败: ${reason}`, 'settings-store')).catch(() => undefined)
      return { success: false, reason }
    }
  }

  /** 查询 safeStorage 可用性：失败静默留 null（警示缺省不展示，不阻塞供应商面板） */
  async function loadKeyStorageStatus() {
    try {
      const result = await window.inkmind.settings.apiKeyStatus()
      keyStorageAvailable.value = result.storageAvailable
    } catch (e) {
      console.error('查询 API Key 存储状态失败:', e)
    }
  }

  /** 读取托盘意图（TrayPanel 挂载期）：失败留 null（开关禁用）并走文件日志留痕；
   *  查询失败同样留 null，面板不误报错误 */
  async function loadTraySettings() {
    trayError.value = ''
    try {
      trayEnabled.value = (await window.inkmind.settings.trayGet()).enabled
    } catch (e) {
      const detail = describeThrown(e)
      // 加载失败后意图未知：开关保持禁用（null），并把真实原因留给面板错误态与重试入口
      trayEnabled.value = null
      trayError.value = detail
      console.error('加载托盘设置失败:', detail)
      await Promise.resolve(window.inkmind.log.write('error', `加载托盘设置失败: ${detail}`, 'settings-store')).catch(() => undefined)
    }
  }

  /** 切换托盘意图（唯一写通道）：失败回滚开关显示（主进程未落盘，控件不得留「已保存」假象），
   *  异常原样上抛由面板 toast 中文原因 */
  async function saveTrayEnabled(enabled: boolean): Promise<void> {
    if (traySaving.value) return
    const previous = trayEnabled.value
    traySaving.value = true
    try {
      const result = await window.inkmind.settings.traySet({ enabled })
      trayEnabled.value = result.enabled
    } catch (e) {
      trayEnabled.value = previous ?? false
      throw e
    } finally {
      traySaving.value = false
    }
  }

  async function loadModels() {
    const requestVersion = ++modelsLoadVersion
    try {
      const response = await window.inkmind.settings.modelList()
      const nextModels = response.models
      if (requestVersion !== modelsLoadVersion) return
      models.value = nextModels
    } catch (e) {
      if (requestVersion !== modelsLoadVersion) return
      // 失败留痕走共享 error 槽（有意设计，不设专属槽）：loadModels 仅由 SettingsLayout 挂载流程与
      // reloadWithFeedback 调用，两处均在调用后消费 store.error 补 toast；供应商面板的模型树为 computed
      // 派生、无持久错误态渲染位，专属槽没有消费方
      error.value = describeThrown(e)
      console.error('加载模型失败:', e)
    }
  }

  type ModelSaveInput = Partial<Model> & { providerId: string; label: string; modelId?: string }

  /** 可选择的模型清单（各模型选择处的唯一数据源） */
  const selectableModels = computed(() => models.value)

  /** 可选择模型（含供应商展示名；绑定页/自定义代理等下拉的数据源） */
  const selectableModelOptions = computed(() => {
    const names = new Map(providers.value.map(provider => [provider.id, provider.name]))
    return selectableModels.value.map(model => ({
      ...model,
      providerName: names.get(model.providerId) ?? model.providerName,
    }))
  })

  /** 模型真实引用与展示名分离：modelId/id 优先，label 只作为手动输入的兼容回退。 */
  function modelReferenceId(providerId: string, data: Pick<ModelSaveInput, 'modelId' | 'id' | 'label'>): string {
    const explicit = data.modelId?.trim() || data.id?.trim() || data.label.trim()
    if (!explicit) throw new Error(C().uiMessages.failureGenericPrefix)
    const prefix = `${providerId}:`
    const bare = explicit.startsWith(prefix) ? explicit.slice(prefix.length) : explicit
    if (!bare) throw new Error(C().uiMessages.failureGenericPrefix)
    return `${providerId}:${bare}`
  }

  function modelDisplayLabel(data: Pick<ModelSaveInput, 'name' | 'label'>): string {
    const name = data.name?.trim() ?? ''
    return name || data.label.trim()
  }

  async function saveModel(data: ModelSaveInput) {
    const modelId = modelReferenceId(data.providerId, data)
    const displayLabel = modelDisplayLabel(data)
    if (!displayLabel) throw new Error(C().uiMessages.failureGenericPrefix)
    const model: Model = {
      ...data,
      id: modelId,
      providerId: data.providerId,
      label: displayLabel,
      name: data.name?.trim() || displayLabel,
    }
    delete (model as Model & { modelId?: string }).modelId
    // 深 plain 拷贝后落盘：data 可能携带响应式嵌套对象（发现结果批量保存时的 reasoningEfforts 等），
    // 直接回传 Electron IPC 即抛「An object could not be cloned」（与 removeModel/updateModel 同款口径）
    const plainModel = JSON.parse(JSON.stringify(model)) as Model
    await window.inkmind.settings.modelSave({ providerId: data.providerId, models: [plainModel] })
    // 作废在途 loadModels 响应：防止其晚到结果覆盖下面的本地乐观合并
    modelsLoadVersion++
    models.value = mergeModels(models.value, [plainModel])
    // 判定「无默认模型」前先确保绑定已加载：挂载时 loadBindings 失败会留下
    // bindingsLoaded=false、defaultModelId=null 的陈旧本地态，磁盘上其实已有默认模型；
    // 不补加载则误判「首个模型」，setDefaultModel 的防覆盖守卫只保护 bindings
    // 不重新校验 default，旧默认会被新增模型静默替换
    if (!bindingsLoaded) await loadBindings()
    // 补加载仍失败：跳过自动设默认——setDefaultModel 的防覆盖守卫会二次发起注定失败的
    // loadBindings 再抛错，徒增一轮 IPC 与误导性 error 留痕；模型本体已保存成功，
    // 绑定恢复后用户可手动设置默认
    if (!bindingsLoaded) {
      console.warn('saveModel: 绑定加载失败，跳过自动设置默认模型')
      return
    }
    if (!defaultModelId.value) {
      try {
        await setDefaultModel(plainModel.id)
      } catch (e) {
        // 模型本体已保存成功：设默认失败单独留痕，不让调用方误报「添加模型失败」
        error.value = describeThrown(e)
        console.error('设置默认模型失败:', e)
      }
    }
  }

  // removeModel 在途守卫（按 modelId）：naive Popconfirm 正按钮点击后仅延迟关闭，pending 期间双击可重入。
  // 第二次调用时 models 尚未刷新、存在性检查再次通过，重复 modelSave 幂等无害，但默认模型路径下
  // 首次调用的 setDefaultModel(null) 持有 saving=true，第二次的 saveBindings 并发守卫返回 false →
  // setDefaultModel 抛错 → 调用方弹「其他保存操作进行中」虚假失败 toast（实际首次删除已成功）
  const removingModelIds = new Set<string>()

  async function removeModel(providerId: string, modelId: string) {
    if (removingModelIds.has(modelId)) return
    const snapshotModels = models.value.slice()
    const snapshotBindings = agentBindings.value.map(binding => ({ ...binding }))
    const snapshotDefault = defaultModelId.value
    const snapshotDefaultThinking = defaultThinkingLevel.value
    removingModelIds.add(modelId)
    try {
      // providerModelTree 为 computed 派生，直接以 models 为准
      const currentModels = models.value.filter(model => model.providerId === providerId)
      if (!currentModels.some(model => model.id === modelId)) return
      const updatedModels = currentModels.filter(model => model.id !== modelId)
      // 深 plain 拷贝后落盘：models.value 条目是 Vue 响应式代理，
      // 直接回传 Electron IPC 即抛「An object could not be cloned」；JSON 中转同时剥离代理与 undefined
      const plainModels = JSON.parse(JSON.stringify(updatedModels)) as typeof updatedModels
      await window.inkmind.settings.modelSave({ providerId, models: plainModels, replace: true })
      // 作废在途 loadModels 响应：防止其晚到结果复活刚删除的模型（与 saveModel/updateModel 同款口径）
      modelsLoadVersion++
      models.value = models.value.filter(m => m.id !== modelId)
      // 指向被删模型的绑定随之失效：统一置 null（解绑语义）并落盘（细节见 remapBindingsAfterModelChange）
      await remapBindingsAfterModelChange(modelId, null)
      // 被删模型的容量覆盖键一并清除（孤儿键残留 = 不可命中的死配置）
      await syncProviderModelOverrides(providerId, modelId, null)
    } catch (e) {
      // 删除模型与绑定迁移均可能部分成功：先回滚内存，再强制读取主进程快照。
      models.value = snapshotModels
      agentBindings.value = snapshotBindings
      defaultModelId.value = snapshotDefault
      defaultThinkingLevel.value = snapshotDefaultThinking
      bindingsLoaded = false
      await Promise.all([loadModels(), loadBindings()])
      error.value = describeThrown(e)
      console.error('删除模型失败:', e)
      throw e
    } finally {
      removingModelIds.delete(modelId)
    }
  }

  // updateModel 在途守卫（按编辑前 modelId）：与 removingModelIds 同款口径——
  // replace 式 modelSave 在途时重复提交会以各自陈旧快照互相覆盖，编辑结果取决于落盘顺序
  const updatingModelIds = new Set<string>()

  /** 编辑既有模型（显示名称/深度思考声明/修正模型 ID）：MODEL_SAVE 合并语义为仅追加，
   * 更新既有模型走 replace 分支（与 removeModel 同款）——以本地全量列表
   * 重放该供应商条目并替换目标模型，保留对话框未暴露的高级字段（reasoningEfforts/contextWindow 等）；
   * 模型 ID 变更时同步迁移默认模型与代理绑定指向新 ID（重命名语义，区别于 removeModel 的解绑语义） */
  async function updateModel(originalModelId: string, data: ModelSaveInput) {
    if (updatingModelIds.has(originalModelId)) return
    const snapshotModels = models.value.slice()
    const snapshotBindings = agentBindings.value.map(binding => ({ ...binding }))
    const snapshotDefault = defaultModelId.value
    const snapshotDefaultThinking = defaultThinkingLevel.value
    updatingModelIds.add(originalModelId)
    try {
      const original = models.value.find(model => model.id === originalModelId)
      if (!original) throw new Error(C().settings.ui.editModelFailed)
      const modelId = modelReferenceId(original.providerId, { modelId: data.modelId, label: data.label })
      const displayLabel = modelDisplayLabel(data)
      if (!displayLabel) throw new Error(C().settings.ui.editModelFailed)
      const model: Model = {
        ...original,
        ...data,
        id: modelId,
        providerId: original.providerId,
        label: displayLabel,
        name: data.name?.trim() || displayLabel,
      }
      delete (model as Model & { modelId?: string }).modelId
      // 继承态不落盘 api 键：删键即继承（显式 undefined 经 IPC 即抛克隆错，清除字段一律删键）
      if ('api' in data && data.api === undefined) delete model.api
      // 容量/compat/档位声明空输入回写 undefined 即清除旧值（键缺席的调用方沿用原值）
      for (const field of ['contextWindow', 'maxTokens', 'compat', 'reasoningEfforts'] as const) {
        if (field in data && data[field] === undefined) delete model[field]
      }
      const nextModels = models.value
        .filter(m => m.providerId === original.providerId && m.id !== originalModelId)
        .concat(model)
      // 深 plain 拷贝后落盘：响应式代理直接回传 IPC 即抛克隆错
      const plainModels = JSON.parse(JSON.stringify(nextModels)) as typeof nextModels
      await window.inkmind.settings.modelSave({ providerId: original.providerId, models: plainModels, replace: true })
      // 作废在途 loadModels 响应后乐观合并（与 saveModel 同款口径）
      modelsLoadVersion++
      models.value = mergeModels(models.value.filter(m => m.id !== originalModelId), [model])
      if (originalModelId !== model.id) {
        // 指向旧 ID 的绑定随之失效：迁移到新 ID 并落盘（重命名语义，细节见 remapBindingsAfterModelChange）
        await remapBindingsAfterModelChange(originalModelId, model.id)
        // 供应商容量覆盖键同步迁移（contextWindow/maxTokens 以模型 id 为键，不迁移即静默失效）
        await syncProviderModelOverrides(original.providerId, originalModelId, model.id)
      }
    } catch (e) {
      // 模型与绑定是两条独立持久化链：失败后先回滚内存，再尽力从主进程重载真实快照。
      models.value = snapshotModels
      agentBindings.value = snapshotBindings
      defaultModelId.value = snapshotDefault
      defaultThinkingLevel.value = snapshotDefaultThinking
      bindingsLoaded = false
      await Promise.all([loadModels(), loadBindings()])
      error.value = describeThrown(e)
      console.error('编辑模型失败:', e)
      throw e
    } finally {
      updatingModelIds.delete(originalModelId)
    }
  }

  /** 供应商容量覆盖键的裸模型 id（models.json 形态）：渲染层模型 id 带 `${providerId}:`
   *  前缀，覆盖键与磁盘模型条目同形（裸 id），迁移/清除前先归一 */
  function bareModelIdOf(providerId: string, modelId: string): string {
    const prefix = `${providerId}:`
    return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId
  }

  /** 模型删除/ID 变更后的供应商容量覆盖同步（removeModel/updateModel 共用）：
   *  modelOverrides 以裸模型 id 为键——改名不迁移会让 contextWindow/maxTokens 覆盖静默失效
   *  （改名后预览与运行期按默认容量装配，用户设置丢失，与绑定迁移同类问题）；
   *  删除即清掉孤儿键。目录供应商不可改名/删除（渲染层只读契约）、通道路由卡只读，均不进本路径。
   *  覆盖键不存在即零操作。失败不阻断模型改名/删除本身（模型与绑定已落盘，降级为旧口径的
   *  「覆盖失效」）：留痕即可。入参为渲染层模型 id（带 provider 前缀），键形经 bareModelIdOf 归一。 */
  async function syncProviderModelOverrides(providerId: string, oldModelId: string, newModelId: string | null): Promise<void> {
    try {
      // 供应商卡片面板是 provider 条目的唯一写入口（全字段覆盖契约），本窗口 providers
      // 即磁盘现行态的镜像；清单未加载/条目缺失时无从得知覆盖键，直接零操作
      const provider = providers.value.find(item => item.id === providerId)
      if (!provider || provider.catalog === true) return
      const oldBare = bareModelIdOf(providerId, oldModelId)
      const newBare = newModelId === null ? null : bareModelIdOf(providerId, newModelId)
      const overrides = provider.modelOverrides ?? {}
      const override = overrides[oldBare]
      if (!override) return
      const nextOverrides: Record<string, Record<string, unknown>> = {}
      for (const [key, value] of Object.entries(overrides)) {
        if (key !== oldBare) nextOverrides[key] = value
      }
      if (newBare !== null) nextOverrides[newBare] = override
      // 响应式代理直接回传 IPC 即抛「An object could not be cloned」：headers/compat/env/覆盖表
      // 来自 providers.value（Vue 响应式代理），与 modelSave 同款 JSON 中转剥离代理与 undefined
      const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
      await window.inkmind.settings.providerSave({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        // 空串 = 不改写 API Key（main 侧 hasKey 判空后跳过 auth 写入，既有键原样保留）
        apiKey: '',
        api: provider.api,
        headers: provider.headers === undefined ? undefined : clone(provider.headers),
        compat: provider.compat === undefined ? undefined : clone(provider.compat),
        env: provider.env === undefined ? undefined : clone(provider.env),
        // 全字段覆盖契约：清空（删除模型且无其余覆盖键）也必须显式传 undefined
        ...(Object.keys(nextOverrides).length > 0 ? { modelOverrides: clone(nextOverrides) } : {}),
      })
      // 落盘成功后内存条目同步（不整表重载：静默刷新会打断面板加载态）
      providers.value = providers.value.map(item => {
        if (item.id !== providerId) return item
        const { modelOverrides: _omitted, ...rest } = item
        return Object.keys(nextOverrides).length > 0 ? { ...rest, modelOverrides: nextOverrides } : rest
      })
    } catch (e) {
      // 覆盖同步失败不阻断改名/删除（模型与绑定已落盘，覆盖键保持旧口径的原样失效），仅留痕
      console.error('模型容量覆盖同步失败:', e)
    }
  }

  /** 模型删除/ID 变更后的代理绑定迁移与落盘（removeModel/updateModel 共用）：
   * 指向旧 ID 的绑定随之失效——主进程 BINDING_SAVE 校验要求 binding.modelId 存在于
   * models.json，保留旧值会使本次及后续任何绑定保存抛「代理模型绑定无效」。
   * newModelId 为 null 时是解绑语义（模型被删除），否则为迁移语义（模型重命名）。
   * 与 saveModel/setDefaultModel 同款前置守卫：挂载时 loadBindings 失败会留下
   * bindingsLoaded=false 的陈旧本地态，不补加载则 hadStaleBinding/defaultModelId
   * 分支全部失明，磁盘残留指向已删模型的绑定，阻塞后续任何 bindingSave
   * （加载仍失败时沿用陈旧态，至少不劣化） */
  async function remapBindingsAfterModelChange(oldModelId: string, newModelId: string | null) {
    if (!bindingsLoaded) await loadBindings()
    const current = agentBindings.value
    const hadStaleBinding = current.some(binding => binding.modelId === oldModelId)
    if (!hadStaleBinding && defaultModelId.value !== oldModelId) return
    const nextBindings = current.map(binding =>
      binding.modelId === oldModelId ? { ...binding, modelId: newModelId } : { ...binding })
    const nextDefault = defaultModelId.value === oldModelId ? newModelId : defaultModelId.value
    // 先落盘候选快照，成功后才发布到内存；失败由调用方回滚/重载。
    if (!(await saveBindings(nextBindings, nextDefault))) {
      throw new Error(saveBusyText())
    }
  }

  async function loadBindings() {
    const version = ++bindingsLoadVersion
    bindingsState.value = 'loading'
    try {
      const result = await window.inkmind.settings.bindingGet()
      if (version !== bindingsLoadVersion) return
      defaultModelId.value = result.defaultModelId ?? null
      defaultThinkingLevel.value = result.defaultThinkingLevel ?? null
      agentBindings.value = result.bindings
      bindingsLoaded = true
      bindingsError.value = ''
      bindingsState.value = 'loaded'
    } catch (e) {
      if (version !== bindingsLoadVersion) return
      error.value = describeThrown(e)
      bindingsError.value = error.value
      bindingsState.value = 'error'
      console.error('加载绑定失败:', e)
    }
  }

  /** 保存绑定；返回 false 表示因并发保存被跳过（调用方据此感知未写入）。
   *  nextDefaultThinkingLevel 缺省沿用当前值（调用方只改模型时不误清默认变体） */
  async function saveBindings(
    bindings: AgentModelBinding[],
    nextDefaultModelId = defaultModelId.value,
    nextDefaultThinkingLevel = defaultThinkingLevel.value,
  ): Promise<boolean> {
    if (saving.value) return false
    saving.value = true
    try {
      const serializableBindings = bindings.map(binding => ({
        agentId: binding.agentId,
        agentName: binding.agentName,
        modelId: binding.modelId,
        // 代理级变体只在「自选模型」时有意义：未自选即随默认模型的变体，悬空偏好落盘前清掉
        ...(binding.modelId === null || normalizeThinkingPreference(binding.thinkingLevel) === THINKING_AUTO
          ? {}
          : { thinkingLevel: normalizeThinkingPreference(binding.thinkingLevel) }),
        // 温度与模型绑定解耦：未自选模型同样下发；undefined/null/越界一律省略键（不注入）
        ...(normalizeAgentTemperature(binding.temperature) === undefined
          ? {}
          : { temperature: normalizeAgentTemperature(binding.temperature) })
      }))
      const defaultLevel = nextDefaultThinkingLevel === null ? THINKING_AUTO : normalizeThinkingPreference(nextDefaultThinkingLevel)
      await window.inkmind.settings.bindingSave({
        defaultModelId: nextDefaultModelId,
        // 必须显式下发键：主进程「缺键 = 沿用磁盘旧值」（只有 Object.hasOwn 才代表用户意图），
        // null 才是「清除默认变体」。省略键会让「设回默认」在磁盘上永远不生效，重开设置页旧档位复活。
        defaultThinkingLevel: defaultLevel === THINKING_AUTO ? null : defaultLevel,
        bindings: serializableBindings,
      })
      defaultModelId.value = nextDefaultModelId
      defaultThinkingLevel.value = defaultLevel === THINKING_AUTO ? null : defaultLevel
      agentBindings.value = serializableBindings
      bindingsLoaded = true
      // 保存成功即持有已落盘数据：清除加载期错误态残留，避免面板停在 alert + 重试试图重载已成功的数据
      bindingsError.value = ''
      bindingsState.value = 'loaded'
    } catch (e) {
      console.error('保存绑定失败:', e)
      throw e
    } finally {
      saving.value = false
    }
    return true
  }

  /** 绑定保存失败/并发跳过后以保存前快照整份回滚（SettingsLayout handleSaveBindings 消费）：
   *  defaultModelId 与 bindings 必须一并回滚——并发窗口内其他保存流（setDefaultModel/
   *  remapBindingsAfterModelChange）可能已改写它，仅回滚 bindings 会留下
   *  「绑定=旧快照、默认模型=并发新值」的陈旧错配 */
  function rollbackBindings(snapshot: AgentModelBinding[], snapshotDefaultModelId: string | null, snapshotDefaultThinkingLevel: string | null = defaultThinkingLevel.value) {
    agentBindings.value = snapshot
    defaultModelId.value = snapshotDefaultModelId
    defaultThinkingLevel.value = snapshotDefaultThinkingLevel
  }

  /** 设置默认模型的思考变体（绑定面板默认模型行右侧的单选；null = 跟随目录默认档）。
   *  未自选模型的代理使用默认模型，其变体随此处 */
  async function setDefaultThinkingLevel(level: string | null) {
    if (agentBindings.value.length === 0 && !bindingsLoaded) {
      await loadBindings()
      if (!bindingsLoaded) throw new Error(C().settings.ui.bindingsLoadFailed)
    }
    const saved = await saveBindings(agentBindings.value, defaultModelId.value, level)
    if (!saved) throw new Error(`${saveBusyText()}（默认变体设置被跳过）`)
  }

  async function setDefaultModel(modelId: string | null) {
    // binding-save 为全量覆盖语义：绑定未经成功加载时 agentBindings 可能仍是初始空数组，
    // 直接保存会以 bindings: [] 覆盖磁盘、静默清空所有代理绑定；先补加载，仍失败则拒绝
    if (agentBindings.value.length === 0 && !bindingsLoaded) {
      await loadBindings()
      if (!bindingsLoaded) throw new Error(C().settings.ui.bindingsLoadFailed)
    }
    // 变体随模型：换默认模型即把默认变体归零（旧变体可能不在新模型的变体表里）
    const saved = await saveBindings(agentBindings.value, modelId, null)
    // 并发保存进行中会被跳过：抛出以让调用方（saveModel/设置面板）感知失败并提示重试
    if (!saved) throw new Error(`${saveBusyText()}（默认模型设置被跳过）`)
  }

  // ── 工具绑定（tool-bindings.json：每个内置代理一份勾选清单，未勾选对该代理完全不可见）──
  const toolBindingAgents = ref<ToolBindingAgentRow[]>([])
  const toolBindingTools = ref<ToolBindingToolRow[]>([])
  const toolBindingMcpServers = ref<ToolBindingMcpRow[]>([])
  const toolBindingGroups = ref<Record<string, string>>({})
  const toolBindingNote = ref<string>(C().agents.bindingNote)
  const toolBindingNoteShell = ref<string>(C().agents.bindingNoteShell)
  const toolBindingsState = ref<ListState>('loading')
  /** 工具目录按分组归拢（分组名真源 C().agents.toolGroups；MCP 组由面板单独整台勾选，不在此列出） */
  const toolBindingToolsByGroup = computed(() => {
    const groups = new Map<string, ToolBindingToolRow[]>()
    for (const tool of toolBindingTools.value) {
      if (tool.mcp) continue
      const bucket = groups.get(tool.group)
      if (bucket) bucket.push(tool)
      else groups.set(tool.group, [tool])
    }
    return [...groups.entries()].map(([id, tools]) => ({
      id,
      label: toolBindingGroups.value[id] ?? id,
      tools,
    }))
  })

  async function loadToolBindings() {
    const version = ++toolBindingsLoadVersion
    toolBindingsState.value = 'loading'
    try {
      const result = await window.inkmind.settings.toolBindingsGet()
      if (version !== toolBindingsLoadVersion) return
      toolBindingAgents.value = (result.agents ?? []).map(row => ({
        ...row,
        factoryBindings: [...row.factoryBindings],
        bindings: [...row.bindings],
        allowedTools: row.allowedTools === null ? null : [...row.allowedTools],
      }))
      toolBindingTools.value = result.tools ?? []
      toolBindingMcpServers.value = result.mcpServers ?? []
      toolBindingGroups.value = result.groups ?? {}
      toolBindingNote.value = result.bindingNote
      toolBindingNoteShell.value = result.bindingNoteShell
      toolBindingsState.value = 'loaded'
    } catch (e) {
      if (version !== toolBindingsLoadVersion) return
      // 主进程读取失败：面板进入错误态并提供重试入口
      toolBindingsState.value = 'error'
      error.value = describeThrown(e)
      console.error('加载工具绑定失败:', e)
    }
  }

  async function saveToolBindings(rows: Array<{ agentId: string; bindings: string[] }>) {
    // 与 saveBindings 同口径的在途守卫（见 saveAgentPresets 注释）
    if (saving.value) {
      error.value = saveBusyText()
      return false
    }
    saving.value = true
    try {
      await window.inkmind.settings.toolBindingsSave({ rows })
      // 保存成功后按提交值回写（勾选态即刻生效；通用代理豁免行原样保留）
      const submitted = new Map(rows.map(row => [row.agentId, [...row.bindings]]))
      toolBindingAgents.value = toolBindingAgents.value.map(row =>
        submitted.has(row.agentId) ? { ...row, bindings: submitted.get(row.agentId) as string[] } : row)
      return true
    } catch (e) {
      error.value = describeThrown(e)
      console.error('保存工具绑定失败:', e)
      return false
    } finally {
      saving.value = false
    }
  }

  // ── 代理作用域矩阵（scope-matrix.json：list=列表页 / novel=小说工作台 / both）──
  const scopeRows = ref<ScopeMatrixRow[]>([])
  const scopesState = ref<ListState>('loading')
  /** 最近一次作用域保存的警示（目录映射引用/小说窗无可用代理）；保存成功回执携带，面板消费后展示 */
  const scopeSaveWarnings = ref<string[]>([])
  async function loadScopes() {
    const version = ++scopesLoadVersion
    scopesState.value = 'loading'
    try {
      const result = await window.inkmind.settings.scopesGet()
      if (version !== scopesLoadVersion) return
      scopeRows.value = result.rows ?? []
      scopesState.value = 'loaded'
    } catch (e) {
      if (version !== scopesLoadVersion) return
      scopesState.value = 'error'
      error.value = describeThrown(e)
      console.error('加载代理作用域失败:', e)
    }
  }

  async function saveScopes(rows: ScopeMatrixRow[]) {
    // 与 saveToolMatrix 同口径的在途守卫
    if (saving.value) {
      error.value = saveBusyText()
      return false
    }
    saving.value = true
    try {
      const result = await window.inkmind.settings.scopesSave({ rows })
      scopeSaveWarnings.value = result.warnings ?? []
      scopeRows.value = rows.map(row => ({ ...row }))
      return true
    } catch (e) {
      error.value = describeThrown(e)
      console.error('保存代理作用域失败:', e)
      return false
    } finally {
      saving.value = false
    }
  }

  // ── 技能管理 ──
  const skills = ref<SkillManifest[]>([])
  const skillBindings = ref<Record<string, string[]>>({})
  const skillsState = ref<ListState>('loading')
  // 技能面板专属错误槽：避免与全局共享 error 串台（其他 load* 失败会互相覆盖提示）
  const skillsError = ref<string>('')
  const installing = ref(false)
  // 停用态在途守卫（逐技能）：防止同一开关连点提交两次相反意图。锁粒度刻意只到单个技能——
  // 两个技能的 disabledSet IPC 互不冲突，全局单飞会让「整理多个技能」时第二个开关吃到
  // 与操作无关的「切换中」拒绝。并发 loadSkills 由 skillsLoadVersion 世代守卫收敛。
  const disablingSkillIds = ref(new Set<string>())

  async function loadSkills() {
    const version = ++skillsLoadVersion
    skillsState.value = 'loading'
    try {
      const result = await window.inkmind.skills.list() as {
        skills?: SkillManifest[]
        bindings?: Record<string, string[]>
        disabled?: string[]
      }
      if (version !== skillsLoadVersion) return
      skills.value = result.skills ?? []
      skillBindings.value = result.bindings ?? {}
      skillsState.value = 'loaded'
      skillsError.value = ''
    } catch (e) {
      if (version !== skillsLoadVersion) return
      skillsState.value = 'error'
      skillsError.value = describeThrown(e)
      console.error('加载技能失败:', e)
    }
  }

  /** 停用/启用技能：启用方向过必配凭据闸门，失败时把主进程的中文原因带回给行内提示 */
  async function setSkillDisabled(skillId: string, disabled: boolean): Promise<{ ok: boolean; message?: string }> {
    // 同一技能的并发点击：明确回报忙态，不静默丢弃（开关会按 store 回弹，无提示时与坏掉无法区分）
    if (disablingSkillIds.value.has(skillId)) return { ok: false, message: C().skills.ui.toggleBusy }
    disablingSkillIds.value.add(skillId)
    try {
      await window.inkmind.skills.disabledSet({ skillId, disabled })
      await loadSkills()
      return { ok: true }
    } catch (e) {
      return { ok: false, message: describeThrown(e) }
    } finally {
      disablingSkillIds.value.delete(skillId)
    }
  }

  /** 安装结果：取消选择目录时返回 { ok:false, cancelled:true }（调用方静默处理），失败时携带 message */
  async function installSkills(): Promise<{ ok: true; message: string } | { ok: false; message?: string; cancelled?: true }> {
    installing.value = true
    try {
      const picked = await window.inkmind.workspace.pickDirectory()
      if (!picked.path) return { ok: false, cancelled: true }
      const result = await window.inkmind.skills.install({ sourceDir: picked.path })
      await loadSkills()
      const ui = C().skills.ui
      const parts = [replacePlaceholder(ui.installed, '{count}', String(result.installed.length))]
      if (result.skipped.length) parts.push(replacePlaceholder(ui.installedSkipped, '{count}', String(result.skipped.length)))
      if (result.warnings.length) parts.push(replacePlaceholder(ui.installedWarnings, '{count}', String(result.warnings.length)))
      return { ok: true, message: parts.join('，') }
    } catch (e) {
      return { ok: false, message: describeThrown(e) }
    } finally {
      installing.value = false
    }
  }

  async function uninstallSkillById(skillId: string, displayName?: string) {
    try {
      await window.inkmind.skills.uninstall({ skillId })
      await loadSkills()
      return { ok: true, message: replacePlaceholder(C().skills.ui.uninstalled, '{name}', displayName ?? skillId) }
    } catch (e) {
      return { ok: false, message: describeThrown(e) }
    }
  }

  async function saveSkillBindings(bindings?: Record<string, string[]>) {
    // 与 saveBindings 同口径的在途守卫（见 saveAgentPresets 注释）
    if (saving.value) {
      error.value = saveBusyText()
      return false
    }
    saving.value = true
    try {
      const payload = Object.fromEntries(Object.entries(bindings ?? skillBindings.value).map(([agentId, ids]) => [agentId, [...ids]]))
      await window.inkmind.skills.bindingsSave({ bindings: payload })
      if (bindings) skillBindings.value = { ...bindings }
      return true
    } catch (e) {
      error.value = describeThrown(e)
      console.error('保存技能绑定失败:', e)
      return false
    } finally {
      saving.value = false
    }
  }

  // ── 工作空间级设置（工作空间根 AGENTS.md 代理指令 + .inkmind/settings.yaml inkmind-mcp 段）──
  const globalInstructions = ref('')
  const globalMcp = ref('')
  const globalInstructionsPath = ref('')
  /** MCP 配置文件绝对路径（展示用，与 instructionsPath 同口径随 GLOBAL_GET 下发） */
  const globalMcpPath = ref('')
  /** 指令文件 CAS 基线 = 最近一次读/写时刻的磁盘原文：保存时随载荷回传，
   *  主侧写车道比较后才落盘（设置页与模型写车道的并发覆盖保护，见 GLOBAL_SAVE）。 */
  const globalInstructionsOnDisk = ref('')
  const globalState = ref<ListState>('loading')
  // 全局面板专属错误槽（对齐 skillsError 惯例，避免与共享 error 串台）
  const globalError = ref('')
  // 分字段保存态：全局面板两个保存按钮各自绑定 loading，互不串台（null = 空闲）
  const globalSavingField = ref<'instructions' | 'mcp' | null>(null)
  // 已入队尚未收口的全局保存字段栈：连续排队保存时先完成的一笔不得提前清掉后一笔的保存态
  const pendingGlobalSaves: Array<'instructions' | 'mcp'> = []
  /** 在途请求复用：'global' 与 'mcp-access' 两面板的草稿实例挂载时各调一次
   *  loadGlobal——不合并则每次进面板发起两次 GLOBAL_GET IPC（参照 selectionActions store 的 loadInFlight 模式）。
   *  版本守卫保留（非死代码，注释固化）：globalLoadInFlight 赋值发生在 IIFE 首个 await 之后，
   *  globalGet 若同步重入 loadGlobal（单测桩钉住该窗口），第二个 IIFE 会推进 globalLoadVersion，
   *  首个 IIFE 的迟到响应必须按版本失配丢弃，否则旧值覆盖新值 */
  let globalOperationVersion = 0
  let globalLoadInFlight: Promise<void> | null = null
  let globalMutationQueue: Promise<void> = Promise.resolve()

  /** 读取与保存共享串行队列；队列本身吞掉前一操作的 rejection，避免后续操作被跳过。 */
  function enqueueGlobal<T>(operation: () => Promise<T>): Promise<T> {
    const task = globalMutationQueue.then(operation, operation)
    globalMutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async function loadGlobal() {
    if (globalLoadInFlight) return globalLoadInFlight
    const version = ++globalOperationVersion
    globalState.value = 'loading'
    const task = enqueueGlobal(async () => {
      // 保存开始后，已经排队的旧读取只能丢弃，不能把保存前快照写回界面。
      if (version !== globalOperationVersion) return
      try {
        const result = await window.inkmind.settings.globalGet()
        if (version !== globalOperationVersion) return
        globalInstructions.value = result.instructions
        globalInstructionsOnDisk.value = result.instructions
        globalMcp.value = result.mcp
        globalInstructionsPath.value = result.instructionsPath
        globalMcpPath.value = result.mcpPath
        globalState.value = 'loaded'
        globalError.value = ''
      } catch (e) {
        if (version !== globalOperationVersion) return
        globalState.value = 'error'
        globalError.value = describeThrown(e)
        console.error('加载全局设置失败:', e)
      }
    })
    globalLoadInFlight = task
    try {
      await task
    } finally {
      if (globalLoadInFlight === task) globalLoadInFlight = null
    }
  }

  /** 保存全局设置（instructions/mcp 择一提交）；与读取共用队列和世代。
   *  指令保存随载荷回传 CAS 基线（globalInstructionsOnDisk）——基线在**任务执行时**取
   *  （队列串行，调用时取会把「同一基线」发给连续两次保存，第二次被自己人误伤）；
   *  保存成功后基线对齐磁盘原文（trim 后 + 尾随换行，与主侧写车道的落盘形态一致）。 */
  async function saveGlobal(payload: { instructions?: string; mcp?: string }) {
    const version = ++globalOperationVersion
    let field: 'instructions' | 'mcp' | null = null
    if (payload.instructions !== undefined) field = 'instructions'
    else if (payload.mcp !== undefined) field = 'mcp'
    if (field) {
      pendingGlobalSaves.push(field)
      globalSavingField.value = field
    }
    return enqueueGlobal(async () => {
      try {
        const payloadForSend = payload.instructions !== undefined
          ? { ...payload, expectedInstructions: globalInstructionsOnDisk.value }
          : payload
        await window.inkmind.settings.globalSave(payloadForSend)
        // 基线按落盘顺序推进，不受 UI 世代守卫影响：连续排队保存的下一笔依赖这份最新基线；
        // 空内容在主进程侧删除文件（磁盘原文为空串），基线不得写成换行导致下次保存误报冲突
        if (payload.instructions !== undefined) {
          const trimmed = payload.instructions.trim()
          globalInstructionsOnDisk.value = trimmed ? `${trimmed}\n` : ''
        }
        if (version !== globalOperationVersion) return true
        if (payload.instructions !== undefined) globalInstructions.value = payload.instructions.trim()
        if (payload.mcp !== undefined) globalMcp.value = payload.mcp.trim()
        globalState.value = 'loaded'
        globalError.value = ''
        return true
      } catch (e) {
        if (version === globalOperationVersion) {
          globalError.value = describeThrown(e)
          console.error('保存全局设置失败:', e)
        }
        return false
      } finally {
        if (field) {
          const index = pendingGlobalSaves.indexOf(field)
          if (index >= 0) pendingGlobalSaves.splice(index, 1)
          globalSavingField.value = pendingGlobalSaves.length > 0 ? pendingGlobalSaves[pendingGlobalSaves.length - 1] : null
        }
      }
    })
  }

  /** 清空共享 error 槽：共享槽由 SettingsLayout 挂载流程与面板加载前统一经此清空，
   *  禁止组件直接赋值 error=''——绕过共享槽语义易吞掉其他面板待展示的错误（跨面板串扰） */
  function clearError() { error.value = '' }

  return {
    activePanel,
    dirtyPanels,
    setPanelDirty,
    providers,
    models,
    providerModelTree,
    discoveredModels,
    discoveredProviderId,
    defaultModelId,
    defaultThinkingLevel,
    agentBindings,
    providersState,
    providersError,
    catalogProviders,
    catalogProvidersError,
    bindingsState,
    bindingsError,
    providerFormState,
    providerFormErrors,
    resetProviderFormErrors,
    discoverState,
    discoverError,
    cancelDiscover,
    keyStorageAvailable,
    saving,
    error,
    clearError,
    toolBindingAgents,
    toolBindingTools,
    toolBindingMcpServers,
    toolBindingGroups,
    toolBindingNote,
    toolBindingNoteShell,
    toolBindingsState,
    toolBindingToolsByGroup,
    scopeRows,
    scopesState,
    scopeSaveWarnings,
    selectableModels,
    selectableModelOptions,
    skills,
    skillBindings,
    skillsState,
    skillsError,
    installing,
    globalInstructions,
    globalMcp,
    globalInstructionsPath,
    globalMcpPath,
    globalState,
    globalError,
    globalSavingField,
    agentPresetsBase,
    agentPresetsAgents,
    promptMaxLength,
    agentPresetsState,
    agentPresetsError,
    loadProviders,
    loadCatalogProviders,
    saveProvider,
    deleteProvider,
    setProviderEnabled,
    discoverModels,
    testModel,
    loadKeyStorageStatus,
    trayEnabled,
    traySaving,
    trayError,
    loadTraySettings,
    saveTrayEnabled,
    loadModels,
    saveModel,
    removeModel,
    updateModel,
    loadBindings,
    saveBindings,
    rollbackBindings,
    setDefaultModel,
    setDefaultThinkingLevel,
    loadToolBindings,
    saveToolBindings,
    loadScopes,
    saveScopes,
    loadSkills,
    installSkills,
    uninstallSkillById,
    setSkillDisabled,
    disablingSkillIds,
    saveSkillBindings,
    loadGlobal,
    saveGlobal,
    loadAgentPresets,
    saveAgentPresets
  }
})

function mergeModels(current: Model[], additions: Model[]) {
  const byId = new Map(current.map(model => [model.id, model]))
  additions.forEach(model => byId.set(model.id, model))
  return [...byId.values()]
}
