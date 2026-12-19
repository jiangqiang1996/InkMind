/**
 * settings store 覆盖率补充用例
 *
 * 聚焦既有 settings.spec.ts / settings-extra.spec.ts 未触及的路径：
 * - loadAgentPresets / saveAgentPresets 全流程（成功、缺省回退、失败、版本号竞态丢弃、保存互斥守卫、原样提交）
 * - loadKeyStorageStatus 成功与静默失败
 * - loadGlobal 全流程（成功、失败后重试、在途复用、重入竞态下的版本守卫）
 * - 各 load* 的陈旧响应/陈旧错误版本守卫（stale version guard）
 * - discoverModels 同供应商在途复用、可选模型 computed 与官方目录供应商加载守卫
 * - removeModel/updateModel 的在途守卫、容量覆盖迁移与非目标供应商保留
 * - remapBindingsAfterModelChange 的解绑/迁移落盘与并发保存窗口抛错
 * - setDefaultModel / setDefaultThinkingLevel 的防覆盖守卫与并发跳过抛错
 * - loadToolBindings 的陈旧响应/陈旧错误版本守卫、saveToolBindings 的在途互斥守卫
 * - clearError 与 loadToolBindings 的响应缺省字段回退
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { C } from '@shared/app-config'
import type { AgentModelBinding, CatalogProviderOption, Model, Provider } from '@shared/types'
import type { AgentPersonaConfig } from '@shared/types/agent'
import type { ToolBindingAgentRow, ToolBindingsResponse } from '@shared/types/plan-features'

// ---------------------------------------------------------------------------
// 测试数据工厂与异步工具
// ---------------------------------------------------------------------------

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return { id: 'p1', name: 'OpenAI', baseUrl: 'https://api.openai.com', hasApiKey: true, ...overrides }
}

function makeCatalogProvider(overrides: Partial<CatalogProviderOption> = {}): CatalogProviderOption {
  return {
    id: 'openrouter', name: 'OpenRouter', modelCount: 1,
    keySupported: false, oauthSupported: false, keyOptional: false,
    requiresBaseUrl: false, envFields: [], configured: false,
    ...overrides,
  }
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return { id: 'p1:m1', providerId: 'p1', label: 'm1', ...overrides }
}

function makeBinding(overrides: Partial<AgentModelBinding> = {}): AgentModelBinding {
  return { agentId: 'worldview', agentName: 'worldview', modelId: 'p1:m1', ...overrides }
}

/** 手动控制结算时机的 Promise：构造「陈旧响应晚到」竞态 */
function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeToolBindingRow(overrides: Partial<ToolBindingAgentRow> = {}): ToolBindingAgentRow {
  return {
    agentId: 'worldview',
    agentName: 'worldview',
    factoryBindings: ['read'],
    bindings: ['read'],
    allowedTools: ['read'],
    ...overrides,
  }
}

/** 工具绑定 get 响应夹具：代理行 / 工具目录 / MCP 目录 / 分组 / 两条面板提示文案 */
function makeToolBindingsResponse(overrides: Partial<ToolBindingsResponse> = {}): ToolBindingsResponse {
  return {
    tools: [{ name: 'read', label: '读取文件', group: 'files', description: '', mcp: false }],
    mcpServers: [{ name: 'docs', wildcard: 'mcp__docs__*', tools: [], connected: true }],
    groups: { files: '文件读写' },
    listOnlyGroups: ['global'],
    bindingNote: '未勾选的工具对该代理完全不可见',
    bindingNoteShell: '系统命令工具可以让模型执行任意本机命令',
    bindingNoteListOnly: '列表页专用工具组不向小说工作台内的代理展示',
    agents: [makeToolBindingRow()],
    ...overrides,
  }
}

interface GlobalResult {
  instructions: string
  mcp: string
  instructionsPath: string
  mcpPath: string
}

// ---------------------------------------------------------------------------
// window.inkmind 桩：全部 IPC 方法默认为「成功空响应」，用例内按需覆写
// ---------------------------------------------------------------------------

function setupWindowMock() {
  const api = {
    settings: {
      providerList: vi.fn().mockResolvedValue([]),
      providerCatalog: vi.fn().mockResolvedValue({ providers: [] }),
      providerSave: vi.fn().mockResolvedValue(undefined),
      providerDelete: vi.fn().mockResolvedValue(undefined),
      modelDiscover: vi.fn().mockResolvedValue({ models: [] }),
      modelTest: vi.fn().mockResolvedValue({ success: true }),
      modelList: vi.fn().mockResolvedValue({ models: [] }),
      modelSave: vi.fn().mockResolvedValue(undefined),
      bindingGet: vi.fn().mockResolvedValue({ defaultModelId: null, bindings: [] }),
      bindingSave: vi.fn().mockResolvedValue(undefined),
      toolBindingsGet: vi.fn().mockResolvedValue(makeToolBindingsResponse()),
      toolBindingsSave: vi.fn().mockResolvedValue(undefined),
      apiKeyStatus: vi.fn().mockResolvedValue({ storageAvailable: true }),
      agentPresetsGet: vi.fn().mockResolvedValue({
        base: '', agents: {},
        promptMaxLength: C().misc.promptMaxLength,
      }),
      agentPresetsSave: vi.fn().mockResolvedValue(undefined),
      globalGet: vi.fn().mockResolvedValue({ instructions: '', mcp: '', instructionsPath: '', mcpPath: '' }),
      globalSave: vi.fn().mockResolvedValue(undefined),
    },
    skills: {
      list: vi.fn().mockResolvedValue({ skills: [], bindings: {} }),
      bindingsSave: vi.fn().mockResolvedValue(undefined),
    },
    workspace: {
      pickDirectory: vi.fn().mockResolvedValue({ path: null }),
    },
    log: {
      write: vi.fn().mockResolvedValue({ success: true }),
    },
  }
  // stubGlobal 与顶层 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏到其他用例
  vi.stubGlobal('window', { inkmind: api })
  return api
}

// 全部 describe 共享的生命周期：恢复间谍、重建 Pinia、静默 console.error；用例后还原全局桩
beforeEach(() => {
  vi.restoreAllMocks()
  setActivePinia(createPinia())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ===========================================================================
// loadAgentPresets / saveAgentPresets — 代理配置（agent-presets.yml）全流程
// ===========================================================================

/** 代理 persona 夹具（官方 @deepseek-ai/dsh-persona 行 config 形状） */
function makePersona(overrides: Partial<AgentPersonaConfig> = {}): AgentPersonaConfig {
  return { prefix: '人设', suffix: '', complete: false, includeRuntimeContext: true, ...overrides }
}

describe('loadAgentPresets', () => {
  it('成功加载：全字段写入并清空错误槽', async () => {
    const api = setupWindowMock()
    const maxLength = C().misc.promptMaxLength
    const persona = makePersona({ prefix: '写作人设' })
    api.settings.agentPresetsGet.mockResolvedValue({
      base: '基础提示词',
      agents: { writer: persona },
      promptMaxLength: maxLength,
    })
    const store = useSettingsStore()

    await store.loadAgentPresets()

    expect(store.agentPresetsBase).toBe('基础提示词')
    expect(store.agentPresetsAgents).toEqual({ writer: persona })
    expect(store.promptMaxLength).toBe(maxLength)
    expect(store.agentPresetsState).toBe('loaded')
    expect(store.agentPresetsError).toBe('')
  })

  it('响应缺失 agents 时回退空对象', async () => {
    const api = setupWindowMock()
    api.settings.agentPresetsGet.mockResolvedValue({ base: 'B', promptMaxLength: 10 })
    const store = useSettingsStore()

    await store.loadAgentPresets()

    expect(store.agentPresetsAgents).toEqual({})
    expect(store.agentPresetsState).toBe('loaded')
  })

  it('IPC 失败：进入 error 态并写入专属错误槽', async () => {
    const api = setupWindowMock()
    api.settings.agentPresetsGet.mockRejectedValue(new Error('读取代理配置失败'))
    const store = useSettingsStore()

    await store.loadAgentPresets()

    expect(store.agentPresetsState).toBe('error')
    expect(store.agentPresetsError).toBe('读取代理配置失败')
    expect(console.error).toHaveBeenCalled()
  })

  it('版本号竞态：迟到的成功响应被丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<{ base: string }>()
    api.settings.agentPresetsGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ base: '第二次', agents: {}, promptMaxLength: 1 })
    const store = useSettingsStore()

    const p1 = store.loadAgentPresets()
    const p2 = store.loadAgentPresets()
    await p2
    expect(store.agentPresetsBase).toBe('第二次')

    d.resolve({ base: '第一次' })
    await p1

    // 陈旧响应不得覆盖新结果
    expect(store.agentPresetsBase).toBe('第二次')
    expect(store.agentPresetsState).toBe('loaded')
  })

  it('版本号竞态：迟到的失败响应不污染已加载状态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.settings.agentPresetsGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ base: 'B2', agents: {}, promptMaxLength: 1 })
    const store = useSettingsStore()

    const p1 = store.loadAgentPresets()
    const p2 = store.loadAgentPresets()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.agentPresetsState).toBe('loaded')
    expect(store.agentPresetsError).toBe('')
  })
})

describe('saveAgentPresets', () => {
  const generalId = C().agents.generalId

  it('在途守卫：saving 占用时拒绝保存并提示重试', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.saving = true

    const ok = await store.saveAgentPresets({ base: 'B', agents: {} })

    expect(ok).toBe(false)
    expect(store.error).toBe('其他保存操作进行中，请稍后重试')
    expect(api.settings.agentPresetsSave).not.toHaveBeenCalled()
  })

  it('原样提交全部 persona：空白 prefix 不过滤、general 作为普通条目同写', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    const payload = {
      base: 'B',
      agents: {
        [generalId]: makePersona({ prefix: '通用人设' }),
        writer: makePersona({ prefix: '写作人设' }),
        // 空白身份段合法（该代理仅保留全局基础）：渲染层不替用户过滤，逐字提交
        character: makePersona({ prefix: '   ' }),
      },
    }

    const ok = await store.saveAgentPresets(payload)

    expect(ok).toBe(true)
    expect(api.settings.agentPresetsSave).toHaveBeenCalledWith(payload)
    // 保存成功后重新加载代理配置
    expect(api.settings.agentPresetsGet).toHaveBeenCalledTimes(1)
    expect(store.agentPresetsState).toBe('loaded')
    expect(store.saving).toBe(false)
  })

  it('保存失败：错误槽留痕、返回 false 且 saving 复位', async () => {
    const api = setupWindowMock()
    api.settings.agentPresetsSave.mockRejectedValue(new Error('写入代理配置失败'))
    const store = useSettingsStore()

    const ok = await store.saveAgentPresets({ base: 'B', agents: {} })

    expect(ok).toBe(false)
    expect(store.error).toBe('写入代理配置失败')
    expect(store.saving).toBe(false)
    expect(console.error).toHaveBeenCalled()
  })
})

// ===========================================================================
// loadKeyStorageStatus — safeStorage 可用性查询
// ===========================================================================
describe('loadKeyStorageStatus', () => {
  it('查询成功：写入 storageAvailable', async () => {
    const api = setupWindowMock()
    api.settings.apiKeyStatus.mockResolvedValue({ storageAvailable: true })
    const store = useSettingsStore()

    await store.loadKeyStorageStatus()

    expect(store.keyStorageAvailable).toBe(true)
  })

  it('查询失败：静默留 null，不阻塞面板', async () => {
    const api = setupWindowMock()
    api.settings.apiKeyStatus.mockRejectedValue(new Error('IPC 不可用'))
    const store = useSettingsStore()

    await store.loadKeyStorageStatus()

    expect(store.keyStorageAvailable).toBeNull()
    expect(console.error).toHaveBeenCalled()
  })
})

// ===========================================================================
// 可选模型 computed / 官方目录供应商加载
// ===========================================================================
describe('可选模型 computed', () => {
  it('selectableModels 直接反映模型清单，选项按供应商 id 匹配展示名并回退模型自带名称', () => {
    setupWindowMock()
    const matched = makeModel({ id: 'p1:m1', providerId: 'p1', providerName: '旧展示名' })
    const fallback = makeModel({ id: 'p2:m2', providerId: 'p2', providerName: '目录供应商名' })
    const store = useSettingsStore()
    store.models = [matched, fallback]
    store.providers = [makeProvider({ id: 'p1', name: '自定义供应商名' })]

    expect(store.selectableModels).toEqual([matched, fallback])
    expect(store.selectableModelOptions).toEqual([
      { ...matched, providerName: '自定义供应商名' },
      { ...fallback, providerName: '目录供应商名' },
    ])
  })

  it('模型清单或供应商展示名变化时 computed 同步更新', () => {
    setupWindowMock()
    const store = useSettingsStore()
    store.models = [makeModel()]
    store.providers = [makeProvider({ name: '初始名' })]
    expect(store.selectableModelOptions[0]?.providerName).toBe('初始名')

    store.providers = [makeProvider({ name: '改名后的供应商' })]
    store.models = [...store.models, makeModel({ id: 'p1:m2', label: 'm2' })]

    expect(store.selectableModels.map(model => model.id)).toEqual(['p1:m1', 'p1:m2'])
    expect(store.selectableModelOptions.map(option => option.providerName)).toEqual(['改名后的供应商', '改名后的供应商'])
  })
})

describe('loadCatalogProviders', () => {
  it('响应缺失 providers 时回退空列表并清除既有错误', async () => {
    const api = setupWindowMock()
    api.settings.providerCatalog.mockResolvedValue({})
    const store = useSettingsStore()
    store.catalogProvidersError = '上一次读取失败'

    await store.loadCatalogProviders()

    expect(api.settings.providerCatalog).toHaveBeenCalledTimes(1)
    expect(store.catalogProviders).toEqual([])
    expect(store.catalogProvidersError).toBe('')
  })

})

// ===========================================================================
// 版本号竞态守卫 — 各 load* 的陈旧成功/陈旧失败丢弃
// ===========================================================================
describe('版本号竞态守卫', () => {
  it('loadProviders：迟到的成功响应被丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<Provider[]>()
    api.settings.providerList
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce([makeProvider({ id: 'p2' })])
    const store = useSettingsStore()

    const p1 = store.loadProviders()
    const p2 = store.loadProviders()
    await p2

    d.resolve([makeProvider({ id: 'p1' })])
    await p1

    expect(store.providers.map(p => p.id)).toEqual(['p2'])
    expect(store.providersState).toBe('loaded')
  })

  it('loadProviders({silent:true})：后台同步不切加载态，成功仍更新清单', async () => {
    const api = setupWindowMock()
    const d = deferred<Provider[]>()
    api.settings.providerList.mockReturnValueOnce(d.promise)
    const store = useSettingsStore()
    store.providersState = 'loaded'

    const pending = store.loadProviders({ silent: true })
    // 探测逐模型广播 modelList：静默刷新不得把卡片打回骨架屏
    expect(store.providersState).toBe('loaded')

    d.resolve([makeProvider({ id: 'p-silent' })])
    await pending
    expect(store.providersState).toBe('loaded')
    expect(store.providers.map(p => p.id)).toEqual(['p-silent'])
  })

  it('loadProviders({silent:true})：失败保留已加载清单且不清共享错误槽', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.providersState = 'loaded'
    store.providers = [makeProvider({ id: 'p-kept' })]
    store.error = '删除供应商成功但重载绑定失败'
    api.settings.providerList.mockRejectedValueOnce(new Error('瞬时读取失败'))

    await store.loadProviders({ silent: true })

    expect(store.providersState).toBe('loaded')
    expect(store.providers.map(p => p.id)).toEqual(['p-kept'])
    expect(store.error).toBe('删除供应商成功但重载绑定失败')
  })

  it('loadProviders：迟到的失败响应不污染错误槽', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.settings.providerList
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce([])
    const store = useSettingsStore()

    const p1 = store.loadProviders()
    const p2 = store.loadProviders()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.error).toBe('')
    expect(store.providersError).toBe('')
    expect(store.providersState).toBe('empty')
  })

  it('loadCatalogProviders：迟到的成功响应不覆盖后发起的清单', async () => {
    const api = setupWindowMock()
    const d = deferred<{ providers: CatalogProviderOption[] }>()
    const fresh = makeCatalogProvider({ id: 'fresh', name: '新目录' })
    api.settings.providerCatalog
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ providers: [fresh] })
    const store = useSettingsStore()

    const p1 = store.loadCatalogProviders()
    const p2 = store.loadCatalogProviders()
    await p2

    d.resolve({ providers: [makeCatalogProvider({ id: 'stale', name: '旧目录' })] })
    await p1

    expect(store.catalogProviders).toEqual([fresh])
    expect(store.catalogProvidersError).toBe('')
  })

  it('loadCatalogProviders：迟到的失败响应不污染后发起的成功状态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    const fresh = makeCatalogProvider({ id: 'fresh', name: '新目录' })
    api.settings.providerCatalog
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ providers: [fresh] })
    const store = useSettingsStore()

    const p1 = store.loadCatalogProviders()
    const p2 = store.loadCatalogProviders()
    await p2

    d.reject(new Error('迟到的目录读取失败'))
    await p1

    expect(store.catalogProviders).toEqual([fresh])
    expect(store.catalogProvidersError).toBe('')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('discoverModels：同供应商在途请求复用同一底层 Promise，仅调用一次 IPC', async () => {
    const api = setupWindowMock()
    const d = deferred<{ models: Model[] }>()
    const models = [makeModel({ id: 'p1:shared' })]
    api.settings.modelDiscover
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ models: [] })
    const store = useSettingsStore()

    const p1 = store.discoverModels('p1')
    const p2 = store.discoverModels('p1')
    expect(api.settings.modelDiscover).toHaveBeenCalledTimes(1)
    expect(api.settings.modelDiscover).toHaveBeenCalledWith({ providerId: 'p1' })

    d.resolve({ models })
    const [first, second] = await Promise.all([p1, p2])
    // async 包装会生成不同的外层 Promise；两次调用必须采纳同一个 discoverInFlight 的结果对象
    expect(first).toBe(models)
    expect(second).toBe(models)
    expect(store.discoveredModels).toEqual(models)

    // 在途槽收口后允许重新发现，不被首次请求永久复用
    await store.discoverModels('p1')
    expect(api.settings.modelDiscover).toHaveBeenCalledTimes(2)
  })

  it('discoverModels：在途清理链的防御性 reject 回调静默返回 undefined', async () => {
    const api = setupWindowMock()
    const d = deferred<{ models: Model[] }>()
    api.settings.modelDiscover.mockReturnValue(d.promise)
    const store = useSettingsStore()

    // run 自身已捕获所有业务失败，清理链的 reject 回调正常不可达；仅拦截注册动作以验证防御分支
    const catchSpy = vi.spyOn(Promise.prototype, 'catch')
    const pending = store.discoverModels('p1')
    const cleanupCalls = catchSpy.mock.calls
    catchSpy.mockRestore()
    // 首个回调来自 store 清理链；第二个是 Pinia action 包装器的错误订阅回调
    expect(cleanupCalls).toHaveLength(2)
    const swallowCleanupRejection = cleanupCalls[0]?.[0]
    expect(swallowCleanupRejection).toBeTypeOf('function')
    expect(swallowCleanupRejection?.(new Error('清理链防御性拒绝'))).toBeUndefined()

    d.resolve({ models: [makeModel()] })
    await expect(pending).resolves.toEqual([makeModel()])
    expect(store.discoverState).toBe('success')
  })

  it('discoverModels：迟到的成功响应被丢弃且返回空数组', async () => {
    const api = setupWindowMock()
    const d = deferred<{ models: Model[] }>()
    const late = makeModel({ id: 'p1:late' })
    api.settings.modelDiscover
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ models: [makeModel({ id: 'p2:fresh' })] })
    const store = useSettingsStore()

    const p1 = store.discoverModels('p1')
    const p2 = store.discoverModels('p2')
    await expect(p2).resolves.toHaveLength(1)

    d.resolve({ models: [late] })
    await expect(p1).resolves.toEqual([])

    expect(store.discoveredModels.map(m => m.id)).toEqual(['p2:fresh'])
    expect(store.discoveredProviderId).toBe('p2')
  })

  it('discoverModels：同版本但目标供应商已切换时丢弃响应', async () => {
    const api = setupWindowMock()
    const d = deferred<{ models: Model[] }>()
    api.settings.modelDiscover.mockReturnValue(d.promise)
    const store = useSettingsStore()

    const p = store.discoverModels('p1')
    // 模拟发现目标被切换（守卫第二条件：providerId 不匹配）
    store.discoveredProviderId = 'other'
    d.resolve({ models: [makeModel()] })

    await expect(p).resolves.toEqual([])
    expect(store.discoveredModels).toEqual([])
  })

  it('discoverModels：迟到的失败响应不污染错误态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.settings.modelDiscover
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ models: [] })
    const store = useSettingsStore()

    const p1 = store.discoverModels('p1')
    const p2 = store.discoverModels('p2')
    await p2

    d.reject(new Error('迟到的失败'))
    await expect(p1).resolves.toEqual([])

    expect(store.discoverState).toBe('success')
    expect(store.discoverError).toBe('')
  })

  it('testModel：成功把绿点状态写回本地模型并清除旧失败原因', async () => {
    const api = setupWindowMock()
    api.settings.modelTest.mockResolvedValue({ success: true, text: 'pong' })
    const store = useSettingsStore()
    store.models = [makeModel({ testStatus: 'failed', testReason: '旧失败' })]

    await expect(store.testModel('p1', 'p1:m1')).resolves.toEqual({ success: true })
    expect(api.settings.modelTest).toHaveBeenCalledWith({ providerId: 'p1', modelId: 'p1:m1' })
    expect(store.models[0]).toMatchObject({ id: 'p1:m1', testStatus: 'passed', testReason: undefined })
  })

  it('testModel：失败结果写回红点与原因，不向调用方抛错', async () => {
    const api = setupWindowMock()
    api.settings.modelTest.mockResolvedValue({ success: false, reason: 'HTTP 401：API Key 无效' })
    const store = useSettingsStore()
    store.models = [makeModel()]

    await expect(store.testModel('p1', 'p1:m1')).resolves.toEqual({ success: false, reason: 'HTTP 401：API Key 无效' })
    expect(store.models[0]).toMatchObject({ testStatus: 'failed', testReason: 'HTTP 401：API Key 无效' })
  })

  it('testModel：日志落盘失败不改变测试结论（catch 兜底不向调用方抛错）', async () => {
    const api = setupWindowMock()
    api.settings.modelTest.mockRejectedValue(new Error('模型测试链路不可用'))
    api.log.write.mockRejectedValueOnce(new Error('日志写入失败'))
    const store = useSettingsStore()
    store.models = [makeModel()]

    await expect(store.testModel('p1', 'p1:m1')).resolves.toEqual({ success: false, reason: '模型测试链路不可用' })
    expect(store.models[0]).toMatchObject({ testStatus: 'failed', testReason: '模型测试链路不可用' })
  })

  it('testModel：IPC 抛错按失败归一并落文件日志（渲染层 console 不参与 e2e 审计）', async () => {
    const api = setupWindowMock()
    api.settings.modelTest.mockRejectedValue(new Error('模型测试链路不可用'))
    const store = useSettingsStore()
    store.models = [makeModel()]

    await expect(store.testModel('p1', 'p1:m1')).resolves.toEqual({ success: false, reason: '模型测试链路不可用' })
    expect(store.models[0]).toMatchObject({ testStatus: 'failed', testReason: '模型测试链路不可用' })
    expect(api.log.write).toHaveBeenCalledWith('error', '模型测试失败: 模型测试链路不可用', 'settings-store')
  })

  it('loadModels：迟到的失败响应不写错误槽', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    const fresh = makeModel({ id: 'p1:fresh' })
    api.settings.modelList
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ models: [fresh] })
    const store = useSettingsStore()

    const p1 = store.loadModels()
    const p2 = store.loadModels()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.error).toBe('')
    expect(store.models).toEqual([fresh])
  })

  it('loadBindings：迟到的成功响应被丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<{ defaultModelId: string | null; bindings: AgentModelBinding[] }>()
    const fresh = makeBinding({ agentId: 'character', modelId: 'p1:m2' })
    api.settings.bindingGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ defaultModelId: 'p1:m2', bindings: [fresh] })
    const store = useSettingsStore()

    const p1 = store.loadBindings()
    const p2 = store.loadBindings()
    await p2

    d.resolve({ defaultModelId: 'p1:m1', bindings: [makeBinding()] })
    await p1

    expect(store.defaultModelId).toBe('p1:m2')
    expect(store.agentBindings).toEqual([fresh])
    expect(store.bindingsState).toBe('loaded')
  })

  it('loadBindings：失败进入 error 态并写入专属错误槽', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockRejectedValue(new Error('绑定读取失败'))
    const store = useSettingsStore()

    await store.loadBindings()

    expect(store.bindingsState).toBe('error')
    expect(store.bindingsError).toBe('绑定读取失败')
    expect(store.error).toBe('绑定读取失败')
  })

  it('loadBindings：迟到的失败响应不污染已加载状态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.settings.bindingGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ defaultModelId: null, bindings: [] })
    const store = useSettingsStore()

    const p1 = store.loadBindings()
    const p2 = store.loadBindings()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.bindingsState).toBe('loaded')
    expect(store.bindingsError).toBe('')
    expect(store.error).toBe('')
  })

  it('loadToolBindings：迟到的成功响应被丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<ToolBindingsResponse>()
    const fresh = makeToolBindingsResponse({
      agents: [makeToolBindingRow({ agentId: 'character', bindings: ['write'] })],
      groups: { files: '文件读写二' },
    })
    api.settings.toolBindingsGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce(fresh)
    const store = useSettingsStore()

    const p1 = store.loadToolBindings()
    const p2 = store.loadToolBindings()
    await p2

    d.resolve(makeToolBindingsResponse({ agents: [makeToolBindingRow({ agentId: 'stale' })] }))
    await p1

    expect(store.toolBindingAgents).toEqual(fresh.agents)
    expect(store.toolBindingGroups).toEqual({ files: '文件读写二' })
    expect(store.toolBindingsState).toBe('loaded')
  })

  it('loadToolBindings：迟到的失败响应不污染已加载状态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.settings.toolBindingsGet
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce(makeToolBindingsResponse())
    const store = useSettingsStore()

    const p1 = store.loadToolBindings()
    const p2 = store.loadToolBindings()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.toolBindingsState).toBe('loaded')
    expect(store.error).toBe('')
  })

  it('loadSkills：迟到的成功响应被丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<{ skills: unknown[]; bindings: Record<string, string[]> }>()
    const fresh = { id: 's2', name: '技能2', description: '' }
    api.skills.list
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ skills: [fresh], bindings: {} })
    const store = useSettingsStore()

    const p1 = store.loadSkills()
    const p2 = store.loadSkills()
    await p2

    d.resolve({ skills: [{ id: 's1', name: '技能1', description: '' }], bindings: {} })
    await p1

    expect(store.skills).toEqual([fresh])
    expect(store.skillsState).toBe('loaded')
  })

  it('loadSkills：迟到的失败响应不污染已加载状态', async () => {
    const api = setupWindowMock()
    const d = deferred<never>()
    api.skills.list
      .mockReturnValueOnce(d.promise)
      .mockResolvedValueOnce({ skills: [], bindings: {} })
    const store = useSettingsStore()

    const p1 = store.loadSkills()
    const p2 = store.loadSkills()
    await p2

    d.reject(new Error('迟到的失败'))
    await p1

    expect(store.skillsState).toBe('loaded')
    expect(store.skillsError).toBe('')
  })
})

// ===========================================================================
// loadToolBindings / loadSkills — 响应缺省字段回退
// ===========================================================================
describe('响应缺省字段回退', () => {
  it('loadToolBindings：agents/tools/mcpServers/groups 缺失时回退空', async () => {
    const api = setupWindowMock()
    api.settings.toolBindingsGet.mockResolvedValue({ bindingNote: 'N', bindingNoteShell: 'S' })
    const store = useSettingsStore()

    await store.loadToolBindings()

    expect(store.toolBindingAgents).toEqual([])
    expect(store.toolBindingTools).toEqual([])
    expect(store.toolBindingMcpServers).toEqual([])
    expect(store.toolBindingGroups).toEqual({})
    expect(store.toolBindingToolsByGroup).toEqual([])
    expect(store.toolBindingsState).toBe('loaded')
  })

  it('loadToolBindings：完整响应写入代理行、工具目录与分组', async () => {
    const api = setupWindowMock()
    const response = makeToolBindingsResponse()
    api.settings.toolBindingsGet.mockResolvedValue(response)
    const store = useSettingsStore()

    await store.loadToolBindings()

    expect(store.toolBindingAgents).toEqual(response.agents)
    expect(store.toolBindingTools).toEqual(response.tools)
    expect(store.toolBindingMcpServers).toEqual(response.mcpServers)
    expect(store.toolBindingGroups).toEqual(response.groups)
  })

  it('loadSkills：skills/bindings 缺失时回退空', async () => {
    const api = setupWindowMock()
    api.skills.list.mockResolvedValue({})
    const store = useSettingsStore()

    await store.loadSkills()

    expect(store.skills).toEqual([])
    expect(store.skillBindings).toEqual({})
    expect(store.skillsState).toBe('loaded')
  })

  it('loadSkills：完整响应写入技能与绑定', async () => {
    const api = setupWindowMock()
    const skill = { id: 's1', name: '技能1', description: '' }
    api.skills.list.mockResolvedValue({ skills: [skill], bindings: { writer: ['s1'] } })
    const store = useSettingsStore()

    await store.loadSkills()

    expect(store.skills).toEqual([skill])
    expect(store.skillBindings).toEqual({ writer: ['s1'] })
  })
})

// ===========================================================================
// saveModel / setDefaultModel — 默认模型设置失败路径
// ===========================================================================
describe('saveModel / setDefaultModel 失败路径', () => {
  it('saveModel：绑定补加载失败时跳过设默认（不再经 setDefaultModel 二次注定失败的加载）', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockRejectedValue(new Error('绑定读取失败'))
    const store = useSettingsStore()

    // 模型本体保存成功；loadBindings 失败 → 跳过设默认（旧行为是 setDefaultModel 内部守卫
    // 二次发起注定失败的 loadBindings 再抛错）；error 槽保留 loadBindings 的失败留痕
    await store.saveModel({ providerId: 'p1', label: 'm1' })

    expect(store.models.map(m => m.id)).toContain('p1:m1')
    expect(store.error).toBe('绑定读取失败')
    expect(api.settings.bindingGet).toHaveBeenCalledTimes(1)
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
  })

  it('saveModel：绑定已加载过时跳过补加载，直接以现有默认判定', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockResolvedValue({ defaultModelId: 'p1:existing', bindings: [makeBinding()] })
    const store = useSettingsStore()
    await store.loadBindings()
    expect(api.settings.bindingGet).toHaveBeenCalledTimes(1)

    // 已有默认模型 → 不触发 setDefaultModel；绑定已加载 → saveModel 内不再补 loadBindings
    await store.saveModel({ providerId: 'p1', label: 'm1' })

    expect(api.settings.bindingGet).toHaveBeenCalledTimes(1)
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
    expect(store.defaultModelId).toBe('p1:existing')
    expect(store.models.map(m => m.id)).toContain('p1:m1')
  })

  it('setDefaultModel：绑定补加载仍失败时拒绝保存以防覆盖磁盘绑定', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockRejectedValue(new Error('绑定读取失败'))
    const store = useSettingsStore()

    // 拒绝文案取 settings.ui.bindingsLoadFailed（真源读取，不硬编码）
    await expect(store.setDefaultModel('p1:m1'))
      .rejects.toThrow(C().settings.ui.bindingsLoadFailed)
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
  })

  it('setDefaultModel：并发保存占用时被跳过并抛错提示重试', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.agentBindings = [makeBinding()]
    store.saving = true

    await expect(store.setDefaultModel('p1:m2'))
      .rejects.toThrow('其他保存操作进行中，请稍后重试（默认模型设置被跳过）')
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
  })

  it('setDefaultThinkingLevel：saveBindings 返回 false 时抛错且不改本地变体', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.agentBindings = [makeBinding()]
    store.defaultThinkingLevel = 'low'
    store.saving = true

    await expect(store.setDefaultThinkingLevel('high'))
      .rejects.toThrow(`${C().settings.ui.saveBusy}（默认变体设置被跳过）`)
    expect(store.defaultThinkingLevel).toBe('low')
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// removeModel / updateModel — 在途守卫与失败留痕
// ===========================================================================
describe('模型操作在途守卫与失败路径', () => {
  it('removeModel：IPC 在途期间重复调用被忽略', async () => {
    const api = setupWindowMock()
    const d = deferred()
    api.settings.modelSave.mockReturnValue(d.promise)
    const store = useSettingsStore()
    store.models = [makeModel()]

    const p1 = store.removeModel('p1', 'p1:m1')
    const p2 = store.removeModel('p1', 'p1:m1')
    await p2
    expect(api.settings.modelSave).toHaveBeenCalledTimes(1)

    d.resolve(undefined)
    await p1
    expect(store.models).toEqual([])
  })

  it('removeModel：失败时错误槽留痕并原样上抛，守卫释放后可重试', async () => {
    const api = setupWindowMock()
    api.settings.modelSave.mockRejectedValueOnce(new Error('删除失败'))
    // 失败路径经 loadModels 从主进程快照重载（模型与绑定是两条独立持久化链）：
    // 主进程仍持有该模型，重载后列表复原，重试的存在性检查才能通过
    api.settings.modelList.mockResolvedValue({ models: [makeModel()] })
    const store = useSettingsStore()
    store.models = [makeModel()]

    await expect(store.removeModel('p1', 'p1:m1')).rejects.toThrow('删除失败')
    expect(store.error).toBe('删除失败')
    expect(console.error).toHaveBeenCalled()
    expect(store.models).toEqual([makeModel()])

    // finally 已释放在途守卫：重试可正常走通
    await store.removeModel('p1', 'p1:m1')
    expect(api.settings.modelSave).toHaveBeenCalledTimes(2)
    expect(store.models).toEqual([])
  })

  it('updateModel：IPC 在途期间重复调用被忽略', async () => {
    const api = setupWindowMock()
    const d = deferred()
    api.settings.modelSave.mockReturnValue(d.promise)
    const store = useSettingsStore()
    store.models = [makeModel()]

    const p1 = store.updateModel('p1:m1', { providerId: 'p1', label: 'm1' })
    const p2 = store.updateModel('p1:m1', { providerId: 'p1', label: 'm1' })
    await p2
    expect(api.settings.modelSave).toHaveBeenCalledTimes(1)

    d.resolve(undefined)
    await p1
  })

  it('updateModel 重命名：迁移目标供应商容量覆盖键，原样保留非目标供应商', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    const otherOverrides = { 'p2-model': { contextWindow: 32000 } }
    const otherProvider = makeProvider({
      id: 'p2', name: '其他供应商', baseUrl: 'https://api.p2.example', modelOverrides: otherOverrides,
    })
    store.models = [makeModel()]
    store.providers = [
      makeProvider({ modelOverrides: { m1: { contextWindow: 200000 }, keep: { maxTokens: 4096 } } }),
      otherProvider,
    ]
    const otherBefore = store.providers[1]

    await store.updateModel('p1:m1', { providerId: 'p1', modelId: 'm1-new', label: 'm1' })

    const expectedOverrides = { 'm1-new': { contextWindow: 200000 }, keep: { maxTokens: 4096 } }
    expect(api.settings.providerSave).toHaveBeenCalledTimes(1)
    expect(api.settings.providerSave).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p1', modelOverrides: expectedOverrides,
    }))
    expect(store.providers[0]?.modelOverrides).toEqual(expectedOverrides)
    expect(store.providers[1]).toBe(otherBefore)
    expect(store.providers[1]).toEqual(otherProvider)
    expect(store.providers[1]?.modelOverrides).toEqual(otherOverrides)
  })

  it('updateModel：空白标识抛错并留痕，不触发 IPC', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.models = [makeModel()]

    // 标识与展示名皆空白 → 统一归一为 uiMessages.failureGenericPrefix（真源读取，不硬编码）
    const blankError = C().uiMessages.failureGenericPrefix
    await expect(store.updateModel('p1:m1', { providerId: 'p1', label: '   ' }))
      .rejects.toThrow(blankError)
    expect(store.error).toBe(blankError)
    expect(api.settings.modelSave).not.toHaveBeenCalled()
  })

    it('removeModel：默认模型未指向被删模型时，陈旧绑定置 null 并落盘', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockResolvedValue({
      defaultModelId: 'p9:other',
      bindings: [makeBinding({ modelId: 'p1:m1' }), makeBinding({ agentId: 'character', agentName: 'character', modelId: 'p1:keep' })],
    })
    const store = useSettingsStore()
    store.models = [makeModel()]

    await store.removeModel('p1', 'p1:m1')

    // 指向被删模型的绑定解绑为 null，其余绑定原样保留
    expect(store.agentBindings).toEqual([
      expect.objectContaining({ agentId: 'worldview', modelId: null }),
      expect.objectContaining({ agentId: 'character', modelId: 'p1:keep' }),
    ])
    expect(api.settings.bindingSave).toHaveBeenCalledTimes(1)
  })

  it('removeModel：绑定已加载过时跳过补加载，直接迁移陈旧绑定', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockResolvedValue({
      defaultModelId: 'p9:other',
      bindings: [makeBinding({ modelId: 'p1:m1' })],
    })
    const store = useSettingsStore()
    await store.loadBindings()
    expect(api.settings.bindingGet).toHaveBeenCalledTimes(1)
    store.models = [makeModel()]

    await store.removeModel('p1', 'p1:m1')

    // remapBindingsAfterModelChange 不再补加载：bindingGet 仅初始加载那一次
    expect(api.settings.bindingGet).toHaveBeenCalledTimes(1)
    expect(store.agentBindings[0].modelId).toBeNull()
    expect(api.settings.bindingSave).toHaveBeenCalledTimes(1)
  })

  it('updateModel 重命名：并发保存窗口内迁移未落盘时抛错提示重试', async () => {
    const api = setupWindowMock()
    api.settings.bindingGet.mockResolvedValue({
      defaultModelId: 'p9:other',
      bindings: [makeBinding({ modelId: 'p1:m1' })],
    })
    const store = useSettingsStore()
    store.models = [makeModel()]
    store.saving = true

    // 迁移落盘被 saving 守卫跳过 → remapBindingsAfterModelChange 抛 saveBusy 固定文案（真源读取）
    const busy = C().settings.ui.saveBusy
    await expect(store.updateModel('p1:m1', { providerId: 'p1', label: 'm2' }))
      .rejects.toThrow(busy)
    expect(store.error).toBe(busy)
    expect(api.settings.bindingSave).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// 保存互斥守卫 — saveToolBindings / saveSkillBindings
// ===========================================================================
describe('保存互斥守卫', () => {
  it('saveToolBindings：saving 占用时拒绝并提示重试', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.saving = true

    const ok = await store.saveToolBindings([])

    expect(ok).toBe(false)
    expect(store.error).toBe('其他保存操作进行中，请稍后重试')
    expect(api.settings.toolBindingsSave).not.toHaveBeenCalled()
  })

  it('saveSkillBindings：saving 占用时拒绝并提示重试', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.saving = true

    const ok = await store.saveSkillBindings({ writer: ['s1'] })

    expect(ok).toBe(false)
    expect(store.error).toBe('其他保存操作进行中，请稍后重试')
    expect(api.skills.bindingsSave).not.toHaveBeenCalled()
  })
})

describe('saveSkillBindings', () => {
  it('显式传入绑定：落盘并回写本地状态', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()

    const ok = await store.saveSkillBindings({ writer: ['s1', 's2'] })

    expect(ok).toBe(true)
    expect(api.skills.bindingsSave).toHaveBeenCalledWith({ bindings: { writer: ['s1', 's2'] } })
    expect(store.skillBindings).toEqual({ writer: ['s1', 's2'] })
  })

  it('未传参数：以当前 skillBindings 落盘且不回写', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()
    store.skillBindings = { character: ['s3'] }

    const ok = await store.saveSkillBindings()

    expect(ok).toBe(true)
    expect(api.skills.bindingsSave).toHaveBeenCalledWith({ bindings: { character: ['s3'] } })
    expect(store.skillBindings).toEqual({ character: ['s3'] })
  })
})

// ===========================================================================
// loadGlobal / saveGlobal — 工作空间级设置
// ===========================================================================
describe('loadGlobal', () => {
  const okResult: GlobalResult = {
    instructions: '代理指令',
    mcp: '{"mcpServers":{}}',
    instructionsPath: '/ws/AGENTS.md',
    mcpPath: '/ws/.inkmind/settings.yaml',
  }

  it('成功加载：全字段写入并清空错误槽', async () => {
    const api = setupWindowMock()
    api.settings.globalGet.mockResolvedValue(okResult)
    const store = useSettingsStore()

    await store.loadGlobal()

    expect(store.globalInstructions).toBe(okResult.instructions)
    expect(store.globalMcp).toBe(okResult.mcp)
    expect(store.globalInstructionsPath).toBe(okResult.instructionsPath)
    expect(store.globalMcpPath).toBe(okResult.mcpPath)
    expect(store.globalState).toBe('loaded')
    expect(store.globalError).toBe('')
  })

  it('在途复用：并发调用只发起一次 IPC', async () => {
    const api = setupWindowMock()
    const d = deferred<GlobalResult>()
    api.settings.globalGet.mockReturnValue(d.promise)
    const store = useSettingsStore()

    const p1 = store.loadGlobal()
    const p2 = store.loadGlobal()
    // 读取经与保存共享的串行队列入队，IPC 在队列推进后的微任务里发起
    await vi.waitFor(() => expect(api.settings.globalGet).toHaveBeenCalledTimes(1))

    d.resolve(okResult)
    await Promise.all([p1, p2])

    expect(store.globalInstructions).toBe(okResult.instructions)
    expect(store.globalState).toBe('loaded')
  })

  it('失败进入 error 态；在途槽复位后可重试', async () => {
    const api = setupWindowMock()
    api.settings.globalGet
      .mockRejectedValueOnce(new Error('全局设置读取失败'))
      .mockResolvedValueOnce(okResult)
    const store = useSettingsStore()

    await store.loadGlobal()
    expect(store.globalState).toBe('error')
    expect(store.globalError).toBe('全局设置读取失败')
    expect(console.error).toHaveBeenCalled()

    await store.loadGlobal()
    expect(api.settings.globalGet).toHaveBeenCalledTimes(2)
    expect(store.globalState).toBe('loaded')
    expect(store.globalError).toBe('')
  })

  it('重入竞态：保存插队推进世代，读取的迟到成功响应被版本守卫丢弃', async () => {
    const api = setupWindowMock()
    const d = deferred<GlobalResult>()
    api.settings.globalGet.mockReturnValue(d.promise)
    const store = useSettingsStore()

    // 读取在途（世代 1）；saveGlobal 入队即推进世代至 2
    const p1 = store.loadGlobal()
    await vi.waitFor(() => expect(api.settings.globalGet).toHaveBeenCalledTimes(1))
    const pSave = store.saveGlobal({ instructions: '保存后的指令' })

    d.resolve(okResult)
    await Promise.all([p1, pSave])

    // 迟到的读取快照不得把保存结果覆盖回旧值
    expect(store.globalInstructions).toBe('保存后的指令')
    expect(store.globalState).toBe('loaded')
    expect(store.globalError).toBe('')
  })

  it('重入竞态：迟到的失败响应不污染已加载状态', async () => {
    const api = setupWindowMock()
    const d = deferred<GlobalResult>()
    api.settings.globalGet.mockReturnValue(d.promise)
    const store = useSettingsStore()

    const p1 = store.loadGlobal()
    await vi.waitFor(() => expect(api.settings.globalGet).toHaveBeenCalledTimes(1))
    const pSave = store.saveGlobal({ instructions: '保存后的指令' })

    d.reject(new Error('迟到的失败'))
    await Promise.all([p1, pSave])

    expect(store.globalState).toBe('loaded')
    expect(store.globalError).toBe('')
    expect(store.globalInstructions).toBe('保存后的指令')
  })
})

describe('saveGlobal', () => {
  it('mcp 单字段保存成功：trim 回写且不误写 instructions', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()

    const ok = await store.saveGlobal({ mcp: '  {"a":1}  ' })

    expect(ok).toBe(true)
    expect(api.settings.globalSave).toHaveBeenCalledWith({ mcp: '  {"a":1}  ' })
    expect(store.globalMcp).toBe('{"a":1}')
    expect(store.globalInstructions).toBe('')
    expect(store.globalSavingField).toBeNull()
  })

  it('指令保存随载荷回传 CAS 基线；连续两次保存时第二次取第一次落定后的磁盘原文', async () => {
    const api = setupWindowMock()
    api.settings.globalGet.mockResolvedValue({ instructions: '装载原文\n', mcp: '', instructionsPath: 'p', mcpPath: '' })
    const store = useSettingsStore()
    await store.loadGlobal()

    // 基线在任务执行时取（队列串行）：两次连续保存各自拿到「最近落定」的磁盘原文，
    // 第二次不得拿第一次调用时刻的旧基线自伤
    await store.saveGlobal({ instructions: '甲' })
    await store.saveGlobal({ instructions: '  乙  ' })

    expect(api.settings.globalSave).toHaveBeenNthCalledWith(1, { instructions: '甲', expectedInstructions: '装载原文\n' })
    expect(api.settings.globalSave).toHaveBeenNthCalledWith(2, { instructions: '  乙  ', expectedInstructions: '甲\n' })
    expect(store.globalInstructions).toBe('乙')
  })

  it('指令保存成功后基线对齐磁盘原文（trim + 尾随换行）；mcp 保存不动指令基线', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()

    await store.saveGlobal({ instructions: '  内容  ' })
    await store.saveGlobal({ mcp: '  {"a":1}  ' })
    // mcp 保存载荷不带 expectedInstructions；指令基线保持第一次保存后的形态
    expect(api.settings.globalSave).toHaveBeenLastCalledWith({ mcp: '  {"a":1}  ' })
    // 基线虽不直接暴露，但下一次指令保存会带上它（间接验证）
    await store.saveGlobal({ instructions: '后续' })
    expect(api.settings.globalSave).toHaveBeenLastCalledWith({ instructions: '后续', expectedInstructions: '内容\n' })
  })

  it('清空指令后基线落为空串：下一次保存不因伪造的换行基线误报冲突', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()

    await store.saveGlobal({ instructions: '  内容  ' })
    expect(api.settings.globalSave).toHaveBeenLastCalledWith({ instructions: '  内容  ', expectedInstructions: '' })
    await store.saveGlobal({ instructions: '   ' })
    expect(api.settings.globalSave).toHaveBeenLastCalledWith({ instructions: '   ', expectedInstructions: '内容\n' })
    expect(store.globalInstructions).toBe('')
    // 主进程清空指令会删除 AGENTS.md（磁盘原文为空串）：基线不得残留换行，否则下次保存必冲突
    await store.saveGlobal({ instructions: '后续' })
    expect(api.settings.globalSave).toHaveBeenLastCalledWith({ instructions: '后续', expectedInstructions: '' })
  })

  it('连续排队保存：前一笔落定即推进 CAS 基线，且保存态不提前清空', async () => {
    const api = setupWindowMock()
    const firstGate = deferred()
    const secondGate = deferred()
    api.settings.globalSave
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise)
    const store = useSettingsStore()

    const first = store.saveGlobal({ instructions: '甲' })
    const second = store.saveGlobal({ instructions: '乙' })
    expect(store.globalSavingField).toBe('instructions')

    firstGate.resolve(undefined)
    await first
    // 第一笔虽因世代过期不回写界面，仍须推进磁盘基线；第二笔仍在途，保存态保持
    expect(store.globalSavingField).toBe('instructions')
    expect(api.settings.globalSave).toHaveBeenNthCalledWith(2, { instructions: '乙', expectedInstructions: '甲\n' })

    secondGate.resolve(undefined)
    expect(await second).toBe(true)
    expect(store.globalSavingField).toBeNull()
    expect(store.globalInstructions).toBe('乙')
  })

  it('空 payload：不误标任何字段的保存态', async () => {
    const api = setupWindowMock()
    const d = deferred()
    api.settings.globalSave.mockReturnValue(d.promise)
    const store = useSettingsStore()

    const p = store.saveGlobal({})
    expect(store.globalSavingField).toBeNull()

    d.resolve(undefined)
    expect(await p).toBe(true)
    expect(store.globalInstructions).toBe('')
    expect(store.globalMcp).toBe('')
  })

  it('前一次保存失败：队列吞掉前序 rejection，后续保存照常排队执行', async () => {
    const api = setupWindowMock()
    api.settings.globalSave
      .mockRejectedValueOnce(new Error('第一次保存失败'))
      .mockResolvedValueOnce(undefined)
    const store = useSettingsStore()

    // 第一次保存失败如实回报 false 并写入专属错误槽
    expect(await store.saveGlobal({ instructions: '  甲  ' })).toBe(false)
    expect(store.globalError).toBe('第一次保存失败')
    // 队列本身吞掉前序 rejection：后发保存不被跳过
    expect(await store.saveGlobal({ instructions: '  乙  ' })).toBe(true)
    expect(store.globalInstructions).toBe('乙')
    expect(store.globalError).toBe('')
  })

  it('保存开始后已排队的旧读取只丢弃，不把保存前快照写回界面', async () => {
    const api = setupWindowMock()
    const saveGate = deferred()
    api.settings.globalGet.mockResolvedValue({ instructions: '保存前快照', mcp: '', instructionsPath: 'p', mcpPath: '' })
    api.settings.globalSave.mockReturnValue(saveGate.promise)
    const store = useSettingsStore()

    // 先发起读取（已排入队列），再发起保存推进世代
    const load = store.loadGlobal()
    const save = store.saveGlobal({ instructions: '新值' })
    saveGate.resolve(undefined)
    expect(await save).toBe(true)
    await load

    // 队列串行：读取在保存之后才真正发起，此时世代已推进 → 旧读取丢弃
    expect(store.globalInstructions).toBe('新值')
    expect(store.globalState).toBe('loaded')
  })

  it('保存成功后队列中已排队的读取不再写回：旧响应被世代守卫丢弃', async () => {
    const api = setupWindowMock()
    const getGate = deferred<{ instructions: string; mcp: string; instructionsPath: string; mcpPath: string }>()
    api.settings.globalGet.mockReturnValue(getGate.promise)
    api.settings.globalSave.mockResolvedValue(undefined)
    const store = useSettingsStore()

    // 读取先入队但被前一个队列任务卡住；保存完成后世代推进
    const load = store.loadGlobal()
    await store.saveGlobal({ instructions: '保存后的值' })
    getGate.resolve({ instructions: '过期快照', mcp: '', instructionsPath: '', mcpPath: '' })
    await load

    // 过期读取不得把界面回退成保存前快照
    expect(store.globalInstructions).toBe('保存后的值')
  })

  it('并发保存：先发起的保存被后发保存推进世代，落盘已成功但不再回写界面', async () => {
    const api = setupWindowMock()
    const firstGate = deferred()
    api.settings.globalSave
      .mockReturnValueOnce(firstGate.promise)
      .mockResolvedValueOnce(undefined)
    const store = useSettingsStore()

    // 两次保存并发入队：第二次推进世代
    const first = store.saveGlobal({ instructions: '甲' })
    const second = store.saveGlobal({ instructions: '乙' })
    // 队列串行：第二次排在第一次之后
    firstGate.resolve(undefined)

    // 第一次：落盘成功但世代已过期 → 仍向上游报成功（IPC 已完成），不回写界面
    expect(await first).toBe(true)
    expect(await second).toBe(true)
    // 界面取最后一次保存的值
    expect(store.globalInstructions).toBe('乙')
  })

  it('前一次保存失败后队列继续：后发保存不被前序 rejection 跳过', async () => {
    const api = setupWindowMock()
    const failGate = deferred()
    api.settings.globalSave
      .mockReturnValueOnce(failGate.promise)
      .mockResolvedValueOnce(undefined)
    const store = useSettingsStore()

    const first = store.saveGlobal({ instructions: '甲' })
    const second = store.saveGlobal({ instructions: '乙' })
    failGate.reject(new Error('第一次保存失败'))

    // 首次保存失败如实回报 false；其错误因世代已被后发保存推进而不驻留
    expect(await first).toBe(false)
    // 队列吞掉前序 rejection：后发保存照常执行
    expect(await second).toBe(true)
    expect(store.globalInstructions).toBe('乙')
    expect(store.globalError).toBe('')
  })

  it('读取失败载荷本身畸形（describeThrown 抛错）：队列吞掉该 rejection，后续保存照常执行', async () => {
    const api = setupWindowMock()
    // 敌意抛出物：catch 内的 describeThrown 再次抛出，在途任务以拒绝收场。
    // 队列必须吞掉它，否则后续保存被整条跳过（面板永久不可用）。
    const hostile = { get message(): string { throw new Error('hostile payload') } }
    api.settings.globalGet.mockRejectedValueOnce(hostile)
    api.settings.globalSave.mockResolvedValue(undefined)
    const store = useSettingsStore()

    const load = store.loadGlobal()
    load.catch(() => {})
    await Promise.resolve()
    await expect(load).rejects.toThrow('hostile payload')

    // 前序 rejection 已被队列吞掉：后发保存照常落盘
    expect(await store.saveGlobal({ instructions: '队列恢复后的值' })).toBe(true)
    expect(store.globalInstructions).toBe('队列恢复后的值')
    expect(store.globalState).toBe('loaded')
  })
})

// ===========================================================================
// clearError — 共享错误槽清空
// ===========================================================================
describe('clearError', () => {
  it('清空共享错误槽（加载失败留痕后经此复位）', async () => {
    const api = setupWindowMock()
    api.settings.modelList.mockRejectedValue(new Error('模型加载失败'))
    const store = useSettingsStore()

    await store.loadModels()
    expect(store.error).toBe('模型加载失败')

    store.clearError()
    expect(store.error).toBe('')
  })
})

// ===========================================================================
// 模型标识与展示名的空值守卫 / 发现失败的文件日志留痕
// ===========================================================================
describe('模型标识与展示名守卫', () => {
  it('saveModel：模型标识与展示名同时为空时按通用失败前缀拒绝', async () => {
    setupWindowMock()
    const store = useSettingsStore()

    await expect(store.saveModel({ providerId: 'p1', label: '  ' })).rejects.toThrow(C().uiMessages.failureGenericPrefix)
  })

  it('saveModel：模型标识仅由供应商前缀构成时按通用失败前缀拒绝', async () => {
    setupWindowMock()
    const store = useSettingsStore()

    // 显式 id 恰为「providerId:」：剥前缀后为空串，不得产出悬空引用「p1:」
    await expect(store.saveModel({ providerId: 'p1', id: 'p1:', label: '展示名' })).rejects.toThrow(C().uiMessages.failureGenericPrefix)
  })

  it('saveModel：模型标识有效但展示名为纯空白时按通用失败前缀拒绝', async () => {
    const api = setupWindowMock()
    const store = useSettingsStore()

    // 标识侧通过（modelId 非空）后展示名侧才裁决：纯空白不得产出无名模型
    await expect(store.saveModel({ providerId: 'p1', modelId: 'm1', label: '   ' })).rejects.toThrow(C().uiMessages.failureGenericPrefix)
    expect(api.settings.modelSave).not.toHaveBeenCalled()
  })

  it('updateModel：展示名为空时按 editModelFailed 拒绝（不提交半成品）', async () => {
    const api = setupWindowMock()
    api.settings.modelList.mockResolvedValue({ models: [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' })] })
    const store = useSettingsStore()
    await store.loadModels()

    await expect(store.updateModel('p1:m1', { providerId: 'p1', modelId: 'm1', label: '   ' })).rejects.toThrow(C().settings.ui.editModelFailed)
    expect(api.settings.modelSave).not.toHaveBeenCalled()
  })
})

describe('模型发现失败留痕', () => {
  it('发现失败：写文件日志（主进程中文原因直落），日志桥自身拒绝时不产生未处理 rejection', async () => {
    const api = setupWindowMock()
    api.settings.modelDiscover.mockRejectedValue(new Error('该供应商类型不支持自动发现'))
    api.log.write.mockRejectedValue(new Error('日志落盘失败'))
    const store = useSettingsStore()

    const models = await store.discoverModels('p1')

    expect(models).toEqual([])
    expect(store.discoverState).toBe('error')
    expect(store.discoverError).toBe('该供应商类型不支持自动发现')
    // 文件日志直落主进程（渲染层 console.error 会被 e2e 控制台审计判失败）
    expect(api.log.write).toHaveBeenCalledWith('error', '发现模型失败: 该供应商类型不支持自动发现', 'settings-store')
    expect(console.error).not.toHaveBeenCalled()
    await Promise.resolve()
  })
})
