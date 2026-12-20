import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { C } from '@shared/app-config'
import type { Provider, Model, AgentModelBinding, ProviderFormData } from '@shared/types'
import type { ToolBindingAgentRow, ToolBindingsResponse } from '@shared/types/plan-features'

// ---------------------------------------------------------------------------
// Helpers — factory functions for test data
// ---------------------------------------------------------------------------

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'prov-1',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    hasApiKey: true,
    ...overrides
  }
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'prov-1:gpt-4',
    providerId: 'prov-1',
    label: 'gpt-4',
    ...overrides
  }
}

function makeBinding(overrides: Partial<AgentModelBinding> = {}): AgentModelBinding {
  return {
    agentId: 'novel-worldview',
    agentName: 'novel-worldview',
    modelId: 'prov-1:gpt-4',
    ...overrides
  }
}

function makeToolBindingRow(overrides: Partial<ToolBindingAgentRow> = {}): ToolBindingAgentRow {
  return {
    agentId: 'novel-worldview',
    agentName: 'novel-worldview',
    factoryBindings: ['read', 'write'],
    bindings: ['read', 'write'],
    allowedTools: ['read', 'write'],
    ...overrides
  }
}

/** 工具绑定 get 响应夹具：一条内置代理行 + 两条目录工具（已登记分组 / 未登记分组）+ 一台 MCP 服务器 */
function makeToolBindingsResponse(overrides: Partial<ToolBindingsResponse> = {}): ToolBindingsResponse {
  return {
    tools: [
      { name: 'read', label: '读取文件', group: 'files', description: '读文件', mcp: false },
      { name: 'write', label: '写入文件', group: 'files', description: '写文件', mcp: false }
    ],
    mcpServers: [{ name: 'docs', wildcard: 'mcp__docs__*', tools: ['mcp__docs__search'], connected: true }],
    groups: { files: '文件读写' },
    bindingNote: '未勾选的工具对该代理完全不可见',
    bindingNoteShell: '系统命令工具可以让模型执行任意本机命令',
    agents: [makeToolBindingRow()],
    ...overrides
  }
}

function makeProviderFormData(overrides: Partial<ProviderFormData> = {}): ProviderFormData {
  return {
    name: 'OpenAI',
    apiKey: 'sk-test',
    baseUrl: 'https://api.openai.com',
    ...overrides
  }
}

// ---------------------------------------------------------------------------
// Mock setup helper
// ---------------------------------------------------------------------------

interface MockSettingsApi {
  providerList: Mock
  providerSave: Mock
  providerDelete: Mock
  providerEnabledSet: Mock
  providerCatalog: Mock
  modelDiscover: Mock
  modelList: Mock
  modelSave: Mock
  bindingGet: Mock
  bindingSave: Mock
  toolBindingsGet: Mock
  toolBindingsSave: Mock
  apiKeyStatus: Mock
}

interface MockInkmind {
  settings: MockSettingsApi
  log: { write: ReturnType<typeof vi.fn> }
}

function settingsMock(): MockSettingsApi {
  return (window as unknown as { inkmind: { settings: MockSettingsApi } }).inkmind.settings
}

function setupWindowMock(overrides: { settings?: Partial<MockSettingsApi> } = {}) {
  const defaults: MockSettingsApi = {
    providerList: vi.fn(),
    providerSave: vi.fn(),
    providerDelete: vi.fn(),
    providerEnabledSet: vi.fn(),
    providerCatalog: vi.fn(),
    modelDiscover: vi.fn(),
    modelList: vi.fn(),
    modelSave: vi.fn(),
    bindingGet: vi.fn(),
    bindingSave: vi.fn(),
    toolBindingsGet: vi.fn(),
    toolBindingsSave: vi.fn(),
    apiKeyStatus: vi.fn()
  }
  const merged: MockInkmind = {
    settings: {
      ...defaults,
      ...overrides.settings
    },
    log: { write: vi.fn().mockResolvedValue({ success: true }) }
  }
  // stubGlobal 与顶层 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏到其他用例
  vi.stubGlobal('window', { inkmind: merged })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// 全部 describe 共享的生命周期：重建 Pinia（全局桩由 afterEach 的 unstubAllGlobals 还原）
beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settings store', () => {

  // =========================================================================
  // 1. Default state
  // =========================================================================
  describe('default state', () => {
    it('has correct initial values', () => {
      const store = useSettingsStore()

      expect(store.activePanel).toBe('workspace')
      expect(store.providers).toEqual([])
      expect(store.models).toEqual([])
      expect(store.providerModelTree).toEqual([])
      expect(store.discoveredModels).toEqual([])
      expect(store.discoveredProviderId).toBeNull()
      expect(store.defaultModelId).toBeNull()
      expect(store.agentBindings).toEqual([])
      expect(store.toolBindingAgents).toEqual([])
      expect(store.toolBindingTools).toEqual([])
      expect(store.toolBindingMcpServers).toEqual([])
      expect(store.toolBindingGroups).toEqual({})
      expect(store.toolBindingToolsByGroup).toEqual([])
      // 面板顶部两条提示文案初值取出厂常量（真源 defaults/constants.json agents.bindingNote*）
      expect(store.toolBindingNote).toBe(C().agents.bindingNote)
      expect(store.toolBindingNoteShell).toBe(C().agents.bindingNoteShell)

      expect(store.providersState).toBe('loading')
      expect(store.toolBindingsState).toBe('loading')

      expect(store.providerFormState).toBe('empty')
      expect(store.providerFormErrors).toEqual({})
      expect(store.discoverState).toBe('idle')
      expect(store.saving).toBe(false)
      expect(store.error).toBe('')
    })
  })

  // =========================================================================
  // 2. loadProviders
  // =========================================================================
  describe('loadProviders', () => {
    it('handles array response', async () => {
      setupWindowMock()
      const providers: Provider[] = [makeProvider({ id: 'p1' }), makeProvider({ id: 'p2' })]
      settingsMock().providerList.mockResolvedValue(providers)

      const store = useSettingsStore()
      await store.loadProviders()

      expect(store.providers).toEqual(providers)
      expect(store.providersState).toBe('loaded')
      expect(store.error).toBe('')
    })

    it('handles empty array response', async () => {
      setupWindowMock()
      settingsMock().providerList.mockResolvedValue([])

      const store = useSettingsStore()
      await store.loadProviders()

      expect(store.providers).toEqual([])
      expect(store.providersState).toBe('empty')
    })

    it('handles Error instance', async () => {
      setupWindowMock()
      settingsMock().providerList.mockRejectedValue(new Error('network error'))

      const store = useSettingsStore()
      await store.loadProviders()

      expect(store.providersState).toBe('error')
      expect(store.error).toBe('network error')
    })

    it('providersError 持久保留失败原因，成功加载后清空（SettingsLayout 错误态与引导的数据源）', async () => {
      setupWindowMock()
      const store = useSettingsStore()
      settingsMock().providerList.mockRejectedValueOnce(new Error('工作空间未初始化'))
      await store.loadProviders()
      expect(store.providersState).toBe('error')
      expect(store.providersError).toBe('工作空间未初始化')
      settingsMock().providerList.mockResolvedValueOnce([makeProvider()])
      await store.loadProviders()
      expect(store.providersError).toBe('')
      expect(store.providersState).toBe('loaded')
    })

    it('handles non-Error rejection', async () => {
      setupWindowMock()
      settingsMock().providerList.mockRejectedValue('string error')

      const store = useSettingsStore()
      await store.loadProviders()

      expect(store.providersState).toBe('error')
      expect(store.error).toBe('string error')
    })
  })

  // =========================================================================
  // 2b. loadCatalogProviders
  // =========================================================================
  describe('loadCatalogProviders', () => {
    it('fills catalog list and clears error on success', async () => {
      setupWindowMock()
      const providers = [{
        id: 'openrouter', name: 'OpenRouter', modelCount: 3,
        keySupported: true, oauthSupported: true, keyOptional: false, requiresBaseUrl: false,
        envFields: [], configured: false,
      }]
      settingsMock().providerCatalog.mockResolvedValue({ providers })

      const store = useSettingsStore()
      await store.loadCatalogProviders()

      expect(store.catalogProviders).toEqual(providers)
      expect(store.catalogProvidersError).toBe('')
    })

    it('degrades to empty list with reason on failure (手工供应商链路不受影响)', async () => {
      setupWindowMock()
      settingsMock().providerCatalog.mockRejectedValue(new Error('目录不可读'))

      const store = useSettingsStore()
      await store.loadCatalogProviders()

      expect(store.catalogProviders).toEqual([])
      expect(store.catalogProvidersError).toBe('目录不可读')
    })
  })

  // =========================================================================
  // 3. saveProvider
  // =========================================================================
  describe('saveProvider', () => {
    it('saves provider successfully and reloads', async () => {
      setupWindowMock()
      settingsMock().providerSave.mockResolvedValue(undefined)
      const providers: Provider[] = [makeProvider()]
      settingsMock().providerList.mockResolvedValue(providers)

      const store = useSettingsStore()
      const data = makeProviderFormData()
      await store.saveProvider(data)

      expect(settingsMock().providerSave).toHaveBeenCalledWith(data)
      expect(store.providerFormState).toBe('success')
      expect(store.providers).toEqual(providers)
    })

    it('guards against submitting while already submitting', async () => {
      setupWindowMock()
      settingsMock().providerSave.mockResolvedValue(undefined)
      settingsMock().providerList.mockResolvedValue([])

      const store = useSettingsStore()
      store.providerFormState = 'submitting'

      const data = makeProviderFormData()
      await store.saveProvider(data)

      // Should not call providerSave since guard returns early
      expect(settingsMock().providerSave).not.toHaveBeenCalled()
    })

    it('handles Error instance on save failure', async () => {
      setupWindowMock()
      settingsMock().providerSave.mockRejectedValue(new Error('save failed'))

      const store = useSettingsStore()
      const data = makeProviderFormData()
      await store.saveProvider(data)

      expect(store.providerFormState).toBe('error')
      expect(store.providerFormErrors.submit).toBe('save failed')
    })

    it('handles non-Error rejection on save failure', async () => {
      setupWindowMock()
      settingsMock().providerSave.mockRejectedValue('unknown error')

      const store = useSettingsStore()
      const data = makeProviderFormData()
      await store.saveProvider(data)

      expect(store.providerFormState).toBe('error')
      expect(store.providerFormErrors.submit).toBe('unknown error')
    })

    it('clears previous form errors before saving', async () => {
      setupWindowMock()
      settingsMock().providerSave.mockResolvedValue(undefined)
      settingsMock().providerList.mockResolvedValue([])

      const store = useSettingsStore()
      store.providerFormErrors.name = 'previous error'
      store.providerFormErrors.apiKey = 'old key error'

      const data = makeProviderFormData()
      await store.saveProvider(data)

      expect(store.providerFormErrors.name).toBeUndefined()
      expect(store.providerFormErrors.apiKey).toBeUndefined()
      expect(store.providerFormState).toBe('success')
    })
  })

  // =========================================================================
  // 4. deleteProvider
  // =========================================================================
  describe('deleteProvider', () => {
    it('deletes provider successfully and reloads', async () => {
      setupWindowMock()
      settingsMock().providerDelete.mockResolvedValue(undefined)
      const providers: Provider[] = []
      settingsMock().providerList.mockResolvedValue(providers)

      const store = useSettingsStore()
      store.error = 'previous error'
      await store.deleteProvider('prov-1')

      expect(settingsMock().providerDelete).toHaveBeenCalledWith({ id: 'prov-1' })
      expect(store.error).toBe('')
    })

    it('失败原样上抛且共享错误槽不留痕（toast 为单一错误通道）', async () => {
      setupWindowMock()
      settingsMock().providerDelete.mockRejectedValue(new Error('delete failed'))

      const store = useSettingsStore()
      await expect(store.deleteProvider('prov-1')).rejects.toThrow('delete failed')
      expect(store.error).toBe('')
    })

    it('非 Error 拒绝原样上抛且共享错误槽不留痕', async () => {
      setupWindowMock()
      settingsMock().providerDelete.mockRejectedValue('string error')

      const store = useSettingsStore()
      await expect(store.deleteProvider('prov-1')).rejects.toBe('string error')
      expect(store.error).toBe('')
    })
  })

  describe('setProviderEnabled', () => {
    it('切换停用开关后重拉供应商清单与模型清单', async () => {
      setupWindowMock()
      settingsMock().providerEnabledSet.mockResolvedValue({ success: true, enabled: false })
      settingsMock().providerList.mockResolvedValue([])
      settingsMock().modelList.mockResolvedValue({ models: [] })

      const store = useSettingsStore()
      await store.setProviderEnabled('prov-1', false)

      expect(settingsMock().providerEnabledSet).toHaveBeenCalledWith({ id: 'prov-1', enabled: false })
      expect(settingsMock().providerList).toHaveBeenCalled()
      expect(settingsMock().modelList).toHaveBeenCalled()
    })

    it('失败原样上抛（受控开关不翻转，toast 由面板承担）', async () => {
      setupWindowMock()
      settingsMock().providerEnabledSet.mockRejectedValue(new Error('供应商不存在'))

      const store = useSettingsStore()
      await expect(store.setProviderEnabled('prov-1', true)).rejects.toThrow('供应商不存在')
    })
  })

  // =========================================================================
  // 5. discoverModels
  // =========================================================================
  describe('discoverModels', () => {
    it('handles array response', async () => {
      setupWindowMock()
      const models: Model[] = [makeModel({ id: 'p1:m1' }), makeModel({ id: 'p1:m2' })]
      settingsMock().modelDiscover.mockResolvedValue({ models })

      const store = useSettingsStore()
      const result = await store.discoverModels('prov-1')

      expect(store.discoveredModels).toEqual(models)
      expect(store.discoveredProviderId).toBe('prov-1')
      expect(store.discoverState).toBe('success')
      expect(result).toEqual(models)
    })

    it('handles error', async () => {
      setupWindowMock()
      settingsMock().modelDiscover.mockRejectedValue(new Error('discover failed'))

      const store = useSettingsStore()
      const result = await store.discoverModels('prov-1')

      expect(store.discoverState).toBe('error')
      expect(result).toEqual([])
    })

    it('cancelDiscover 清空状态/错误/供应商/模型并使在途响应失效', async () => {
      setupWindowMock()
      const { promise, resolve } = Promise.withResolvers<{ models: Model[] }>()
      settingsMock().modelDiscover.mockReturnValue(promise)
      const store = useSettingsStore()
      const inFlight = store.discoverModels('prov-1')
      expect(store.discoverState).toBe('fetching')
      store.discoverError = '上次错误'

      store.cancelDiscover()
      expect(store.discoverState).toBe('idle')
      expect(store.discoverError).toBe('')
      expect(store.discoveredProviderId).toBeNull()
      expect(store.discoveredModels).toEqual([])

      resolve({ models: [makeModel({ id: 'p1:m1' })] })
      await expect(inFlight).resolves.toEqual([])
      expect(store.discoverState).toBe('idle')
      expect(store.discoveredProviderId).toBeNull()
      expect(store.discoveredModels).toEqual([])
    })
  })

  // =========================================================================
  // 6. loadModels
  // =========================================================================
  describe('loadModels', () => {
    it('loads models; providerModelTree derives from providers × models', async () => {
      setupWindowMock()
      const providers: Provider[] = [makeProvider({ id: 'p1' }), makeProvider({ id: 'p2' })]
      const models: Model[] = [
        makeModel({ id: 'p1:m1', providerId: 'p1' }),
        makeModel({ id: 'p1:m2', providerId: 'p1' }),
        makeModel({ id: 'p2:m1', providerId: 'p2' })
      ]

      settingsMock().modelList.mockResolvedValue({ models })

      const store = useSettingsStore()
      store.providers = providers
      await store.loadModels()

      expect(store.models).toEqual(models)
      expect(store.providerModelTree).toEqual([
        { providerId: 'p1', providerName: 'OpenAI', models: [models[0], models[1]] },
        { providerId: 'p2', providerName: 'OpenAI', models: [models[2]] }
      ])
    })

    it('丢弃过期版本的加载结果', async () => {
      setupWindowMock()
      const staleModels = [makeModel({ id: 'prov-1:stale' })]
      const freshModels = [makeModel({ id: 'prov-1:fresh' })]

      // 第一次调用挂起（模拟慢请求），第二次调用立即返回最新数据
      let resolveStale!: (value: { models: Model[] }) => void
      const stalePromise = new Promise<{ models: Model[] }>(resolve => { resolveStale = resolve })
      const modelList = settingsMock().modelList as Mock
      modelList.mockImplementationOnce(() => stalePromise)
      modelList.mockResolvedValueOnce({ models: freshModels })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1' })]

      // 两次并发加载：第二次使第一次的版本过期
      const p1 = store.loadModels()
      const p2 = store.loadModels()
      await p2
      expect(store.models).toEqual(freshModels)

      // 迟到的过期结果不应覆盖最新数据
      resolveStale({ models: staleModels })
      await p1
      expect(store.models).toEqual(freshModels)
    })

    it('handles error', async () => {
      setupWindowMock()
      settingsMock().modelList.mockRejectedValue(new Error('load failed'))

      const store = useSettingsStore()
      await store.loadModels()

      expect(store.error).toBe('load failed')
    })
  })

  // =========================================================================
  // 7. saveModel
  // =========================================================================
  describe('saveModel', () => {
    it('模型引用与展示名皆缺失时抛错（不发起 IPC）', async () => {
      setupWindowMock()
      const store = useSettingsStore()
      // 模型引用取 modelId → id → label 的回退链；三者皆空即无引用可落盘
      await expect(store.saveModel({ providerId: 'p1', label: '   ' })).rejects.toThrow(C().uiMessages.failureGenericPrefix)
      expect(settingsMock().modelSave).not.toHaveBeenCalled()
    })

    it('modelId 为真实引用、label 仅作展示名（两者可不同）', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:existing', bindings: [] })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.models = [makeModel({ id: 'p1:existing', providerId: 'p1', label: 'existing' })]

      await store.saveModel({ providerId: 'p1', modelId: 'gpt-4o', label: '', name: 'GPT-4o 正式版' })

      expect(settingsMock().modelSave).toHaveBeenCalledWith({
        providerId: 'p1',
        models: [expect.objectContaining({ id: 'p1:gpt-4o', label: 'GPT-4o 正式版', name: 'GPT-4o 正式版' })],
      })
      // modelId 是入参便捷键，不进落盘结构
      const savedModels = (settingsMock().modelSave.mock.calls[0] as [{ models: Array<Record<string, unknown>> }])[0].models
      expect(savedModels[0]).not.toHaveProperty('modelId')
    })

    it('saves model and merges into existing tree', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // saveModel 在绑定未加载过时补 loadBindings（if (!bindingsLoaded)，防陈旧默认模型误判；
      // 本文件各用例均为全新 store，故必然触发）：mock 须返回成功响应，
      // 否则默认 vi.fn() 的 undefined 会走静默异常降级路径、污染 store.error
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:existing', bindings: [] })

      const existingModel = makeModel({ id: 'p1:existing', providerId: 'p1', label: 'existing' })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.models = [existingModel]
      store.defaultModelId = 'p1:existing'

      await store.saveModel({ providerId: 'p1', label: 'new-model' })

      expect(settingsMock().modelSave).toHaveBeenCalled()
      expect(store.models).toHaveLength(2)
      // providerModelTree 为 computed 派生：providers × models 自动重建
      expect(store.providerModelTree[0].models).toHaveLength(2)
    })

    it('saveModel 后新模型出现在派生树中', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // setDefaultModel 守卫：agentBindings 空且未加载时先补 loadBindings，mock 需返回成功响应（否则静默走设默认失败降级路径，污染 store.error）
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.models = []
      store.defaultModelId = null

      await store.saveModel({ providerId: 'p1', label: 'model-1' })

      expect(store.providerModelTree).toHaveLength(1)
      expect(store.providerModelTree[0].providerId).toBe('p1')
      expect(store.providerModelTree[0].models).toHaveLength(1)
    })

    it('unknown provider does not produce tree entry', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

      const store = useSettingsStore()
      store.providers = []
      store.models = []
      store.defaultModelId = null

      await store.saveModel({ providerId: 'unknown-prov', label: 'model-1' })

      // 树严格由 providers × models 派生：模型已合并但无对应供应商 → 无条目
      expect(store.models).toHaveLength(1)
      expect(store.providerModelTree).toEqual([])
    })

    it('sets default model when defaultModelId is null', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // setDefaultModel 守卫：agentBindings 空且未加载时先补 loadBindings（防全量覆盖清空磁盘绑定）
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1' })]
      store.defaultModelId = null
      store.agentBindings = []

      await store.saveModel({ providerId: 'p1', label: 'model-1' })

      expect(store.defaultModelId).toBe('p1:model-1')
      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:model-1',
        defaultThinkingLevel: null,
        bindings: []
      })
    })

    it('does not set default model when defaultModelId already set', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      // 同上：saveModel 在绑定未加载过时补 loadBindings（本文件各用例均为全新 store，故必然触发），mock 返回与既有默认模型一致的成功响应
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:existing-model', bindings: [] })

      const store = useSettingsStore()
      store.providers = [makeProvider({ id: 'p1' })]
      store.defaultModelId = 'p1:existing-model'
      store.agentBindings = []

      await store.saveModel({ providerId: 'p1', label: 'model-2' })

      expect(store.defaultModelId).toBe('p1:existing-model')
      expect(settingsMock().bindingSave).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // 8. removeModel
  // =========================================================================
  describe('removeModel', () => {
    it('removes model from tree and models list', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // removeModel 在绑定未加载过时补 loadBindings（if (!bindingsLoaded)，防陈旧绑定失明；
      // 本文件各用例均为全新 store，故必然触发）：mock 须返回与预置态一致的成功响应，
      // 否则默认 vi.fn() 的 undefined 会走静默异常降级路径、污染 store.error
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

      const model1 = makeModel({ id: 'p1:m1', providerId: 'p1' })
      const model2 = makeModel({ id: 'p1:m2', providerId: 'p1' })

      const store = useSettingsStore()
      store.models = [model1, model2]
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.defaultModelId = null

      await store.removeModel('p1', 'p1:m1')

      expect(settingsMock().modelSave).toHaveBeenCalledWith({
        providerId: 'p1',
        models: [model2],
        replace: true
      })
      expect(store.models).toEqual([model2])
      expect(store.providerModelTree[0].models).toEqual([model2])
    })

    it('删除模型：其容量覆盖键一并清除（孤儿键残留 = 不可命中的死配置）', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })
      settingsMock().providerSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' })]
      store.providers = [makeProvider({
        id: 'p1',
        name: 'OpenAI',
        modelOverrides: { 'm1': { contextWindow: 200000 } },
      })]
      store.defaultModelId = null

      await store.removeModel('p1', 'p1:m1')

      // 全字段覆盖契约：清空即显式 undefined（不得以缺省键残留空覆盖）
      expect(settingsMock().providerSave).toHaveBeenCalledWith({
        id: 'p1',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com',
        apiKey: '',
        api: undefined,
        headers: undefined,
        compat: undefined,
        env: undefined,
        modelOverrides: undefined,
      })
      expect(store.providers[0]).not.toHaveProperty('modelOverrides')
    })

    it('容量覆盖同步失败不阻断改名本身（模型与绑定已落盘，留痕即可）', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      settingsMock().bindingGet.mockResolvedValue({
        defaultModelId: 'p1:m1',
        bindings: [makeBinding({ modelId: 'p1:m1' })]
      })
      settingsMock().providerSave.mockRejectedValue(new Error('供应商写入失败'))

      const store = useSettingsStore()
      store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' })]
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI', modelOverrides: { 'm1': { contextWindow: 200000 } } })]
      store.defaultModelId = 'p1:m1'

      await store.updateModel('p1:m1', { providerId: 'p1', modelId: 'm1-new', label: 'm1' })

      // 模型与绑定迁移照常完成，仅覆盖同步留痕
      expect(store.models.map(m => m.id)).toEqual(['p1:m1-new'])
      expect(store.defaultModelId).toBe('p1:m1-new')
      expect(errorSpy).toHaveBeenCalledWith('模型容量覆盖同步失败:', expect.any(Error))
    })

    it('no-op when model not found for providerId', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      store.models = []
      store.providers = []
      store.defaultModelId = null

      await store.removeModel('p1', 'p1:m1')

      // 目标模型不在列表中：直接返回，不触发 IPC
      expect(settingsMock().modelSave).not.toHaveBeenCalled()
      expect(store.models).toEqual([])
    })

    it('clears default model when removed model is default', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // 同上约定：loadBindings 成功后状态须与预置态等价（默认模型 p1:m1 + 指向它的绑定），
      // 使 hadStaleBinding/defaultModelId 分支走正常路径而非内部异常降级路径
      settingsMock().bindingGet.mockResolvedValue({
        defaultModelId: 'p1:m1',
        bindings: [makeBinding({ modelId: 'p1:m1' })]
      })

      const model = makeModel({ id: 'p1:m1', providerId: 'p1' })

      const store = useSettingsStore()
      store.models = [model]
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.defaultModelId = 'p1:m1'
      store.agentBindings = [makeBinding({ modelId: 'p1:m1' })]

      await store.removeModel('p1', 'p1:m1')

      expect(store.defaultModelId).toBeNull()
      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: null,
        defaultThinkingLevel: null,
        bindings: [{ agentId: 'novel-worldview', agentName: 'novel-worldview', modelId: null }]
      })
    })

    it('does not clear default when removed model is not default', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      // 同上约定：mock 返回与预置默认模型一致的成功响应，走正常路径
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:other-model', bindings: [] })

      const model = makeModel({ id: 'p1:m1', providerId: 'p1' })

      const store = useSettingsStore()
      store.models = [model]
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.defaultModelId = 'p1:other-model'

      await store.removeModel('p1', 'p1:m1')

      expect(store.defaultModelId).toBe('p1:other-model')
      expect(settingsMock().bindingSave).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // 8c. updateModel（模型编辑：重命名迁移 + 声明更新）
  // =========================================================================
  describe('updateModel', () => {
    it('重命名模型：replace 落盘新列表并迁移默认模型与代理绑定', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // bindingsLoaded=false 的全新 store 在重命名分支补 loadBindings：mock 须与预置态一致
      settingsMock().bindingGet.mockResolvedValue({
        defaultModelId: 'p1:m1',
        bindings: [makeBinding({ modelId: 'p1:m1' })]
      })

      const model2 = makeModel({ id: 'p1:m2', providerId: 'p1', label: 'm2' })
      const store = useSettingsStore()
      store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' }), model2]
      store.providers = [makeProvider({ id: 'p1', name: 'OpenAI' })]
      store.defaultModelId = 'p1:m1'
      store.agentBindings = [makeBinding({ modelId: 'p1:m1' })]

      // 引用与展示名分离：modelId 决定真实引用（p1:m1-new），name 决定展示名
      await store.updateModel('p1:m1', { providerId: 'p1', modelId: 'm1-new', name: '新名字', label: '' })

      expect(settingsMock().modelSave).toHaveBeenCalledWith({
        providerId: 'p1',
        models: [model2, expect.objectContaining({ id: 'p1:m1-new', label: '新名字', name: '新名字' })],
        replace: true
      })
      expect(store.models.map(m => m.id)).toEqual(['p1:m2', 'p1:m1-new'])
      expect(store.defaultModelId).toBe('p1:m1-new')
      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:m1-new',
        defaultThinkingLevel: null,
        bindings: [{ agentId: 'novel-worldview', agentName: 'novel-worldview', modelId: 'p1:m1-new' }]
      })
    })

    it('重命名模型：供应商容量覆盖键同步迁移到新裸 id（contextWindow 不静默失效）', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      settingsMock().bindingSave.mockResolvedValue(undefined)
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })
      settingsMock().providerSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      // 覆盖键与磁盘模型条目同形（裸 id 'm1'，无 provider 前缀）
      store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' })]
      store.providers = [makeProvider({
        id: 'p1',
        name: 'OpenAI',
        modelOverrides: { 'm1': { contextWindow: 200000 }, 'm2': { maxTokens: 4096 } },
      })]
      store.defaultModelId = null

      await store.updateModel('p1:m1', { providerId: 'p1', modelId: 'm1-new', label: 'm1' })

      // 全字段覆盖契约：其余覆盖键原样保留，旧键迁到新裸 id
      expect(settingsMock().providerSave).toHaveBeenCalledWith({
        id: 'p1',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com',
        apiKey: '',
        api: undefined,
        headers: undefined,
        compat: undefined,
        env: undefined,
        modelOverrides: { 'm1-new': { contextWindow: 200000 }, 'm2': { maxTokens: 4096 } },
      })
      // 内存条目同步（不整表重载）
      expect(store.providers[0]?.modelOverrides).toEqual({ 'm1-new': { contextWindow: 200000 }, 'm2': { maxTokens: 4096 } })
    })

    it('清除手写 reasoningEfforts 声明，保留未暴露的高级字段', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      const store = useSettingsStore()
      store.models = [makeModel({
        id: 'p1:m1',
        providerId: 'p1',
        reasoningEfforts: { off: null, high: 'high' },
        contextWindow: 123
      })]

      await store.updateModel('p1:m1', { providerId: 'p1', label: 'm1', name: 'm1', reasoningEfforts: undefined })

      const saved = store.models.find(m => m.id === 'p1:m1')
      expect(saved?.reasoningEfforts).toBeUndefined()
      expect(saved?.contextWindow).toBe(123)
      // ID 未变：无绑定迁移，不落盘 bindings
      expect(settingsMock().bindingSave).not.toHaveBeenCalled()
    })

    it('目标模型不存在：抛错且不触发 IPC', async () => {
      setupWindowMock()
      settingsMock().modelSave.mockResolvedValue(undefined)
      const store = useSettingsStore()
      store.models = []

      await expect(store.updateModel('p1:missing', { providerId: 'p1', modelId: 'm1', name: 'm1', label: 'm1', reasoningEfforts: undefined }))
        .rejects.toThrow(C().settings.ui.editModelFailed)
      expect(settingsMock().modelSave).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // 8d. 默认模型变体（defaultThinkingLevel）
  // =========================================================================
  describe('defaultThinkingLevel', () => {
    it('loadBindings：读入默认模型的变体偏好', async () => {
      setupWindowMock()
      settingsMock().bindingGet.mockResolvedValue({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'high',
        bindings: []
      })
      const store = useSettingsStore()
      await store.loadBindings()
      expect(store.defaultModelId).toBe('p1:m1')
      expect(store.defaultThinkingLevel).toBe('high')
    })

    it('setDefaultThinkingLevel：落盘 defaultThinkingLevel，auto/null 归零（键省略）', async () => {
      setupWindowMock()
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:m1', bindings: [] })
      settingsMock().bindingSave.mockResolvedValue(undefined)
      const store = useSettingsStore()
      await store.loadBindings()

      await store.setDefaultThinkingLevel('high')
      expect(settingsMock().bindingSave).toHaveBeenLastCalledWith(expect.objectContaining({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'high',
      }))
      expect(store.defaultThinkingLevel).toBe('high')

      await store.setDefaultThinkingLevel(null)
      const payload = settingsMock().bindingSave.mock.calls.at(-1)![0] as Record<string, unknown>
      // 显式下发 null（缺键 = 主进程沿用磁盘旧值；只有显式 null 才是「清除」）
      expect(payload.defaultThinkingLevel).toBeNull()
      expect(store.defaultThinkingLevel).toBeNull()
    })

    it('setDefaultThinkingLevel：绑定未加载时先补加载；补加载失败即拒绝且不落盘', async () => {
      setupWindowMock()
      settingsMock().bindingGet.mockRejectedValue(new Error('读取失败'))
      const store = useSettingsStore()
      // 全新 store：agentBindings 空且未加载 → 守卫先补加载，失败即抛中文原因
      await expect(store.setDefaultThinkingLevel('high')).rejects.toThrow(C().settings.ui.bindingsLoadFailed)
      expect(settingsMock().bindingSave).not.toHaveBeenCalled()
    })

    it('setDefaultThinkingLevel：绑定未加载但补加载成功时照常落盘', async () => {
      setupWindowMock()
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:m1', bindings: [] })
      settingsMock().bindingSave.mockResolvedValue(undefined)
      const store = useSettingsStore()
      await store.setDefaultThinkingLevel('off')
      expect(settingsMock().bindingSave).toHaveBeenLastCalledWith(expect.objectContaining({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'off',
      }))
      expect(store.defaultThinkingLevel).toBe('off')
    })

    it('setDefaultModel：换默认模型即把默认变体归零（变体随模型）', async () => {
      setupWindowMock()
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:m1', defaultThinkingLevel: 'high', bindings: [] })
      settingsMock().bindingSave.mockResolvedValue(undefined)
      const store = useSettingsStore()
      await store.loadBindings()

      await store.setDefaultModel('p1:m2')
      const payload = settingsMock().bindingSave.mock.calls.at(-1)![0] as Record<string, unknown>
      expect(payload.defaultModelId).toBe('p1:m2')
      expect(payload.defaultThinkingLevel).toBeNull()
      expect(store.defaultThinkingLevel).toBeNull()
    })
  })

  // =========================================================================
  // 9. loadBindings
  // =========================================================================
  describe('loadBindings', () => {
    it('handles bindings array response', async () => {
      setupWindowMock()
      const bindings: AgentModelBinding[] = [
        makeBinding({ agentId: 'novel-worldview', modelId: 'p1:m1' })
      ]
      settingsMock().bindingGet.mockResolvedValue({
        defaultModelId: 'p1:m1',
        bindings
      })

      const store = useSettingsStore()
      await store.loadBindings()

      expect(store.defaultModelId).toBe('p1:m1')
      expect(store.agentBindings).toEqual(bindings)
    })
  })

  // =========================================================================
  // 10. saveBindings
  // =========================================================================
  describe('saveBindings', () => {
    it('saves bindings successfully', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      const bindings: AgentModelBinding[] = [makeBinding({ agentId: 'novel-worldview', modelId: 'p1:m1' })]

      await store.saveBindings(bindings, 'p1:m1')

      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: null,
        bindings: [
          { agentId: 'novel-worldview', agentName: 'novel-worldview', modelId: 'p1:m1' }
        ]
      })
      expect(store.defaultModelId).toBe('p1:m1')
      expect(store.agentBindings).toEqual(bindings)
      expect(store.saving).toBe(false)
    })

    it('uses current defaultModelId when nextDefaultModelId not provided', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      store.defaultModelId = 'p1:existing'
      const bindings: AgentModelBinding[] = []

      await store.saveBindings(bindings)

      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:existing',
        defaultThinkingLevel: null,
        bindings: []
      })
    })

    it('guards against concurrent saves', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      store.saving = true

      const bindings: AgentModelBinding[] = [makeBinding()]
      await store.saveBindings(bindings)

      expect(settingsMock().bindingSave).not.toHaveBeenCalled()
    })

    it('throws on error and resets saving', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockRejectedValue(new Error('save failed'))

      const store = useSettingsStore()
      const bindings: AgentModelBinding[] = [makeBinding()]

      await expect(store.saveBindings(bindings)).rejects.toThrow('save failed')
      expect(store.saving).toBe(false)
    })

    it('序列化保留词表档位，缺失时归一为开启', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      const bindings: AgentModelBinding[] = [
        makeBinding({ thinkingLevel: 'off' }),
        // 旧磁盘数据/手工构造可能缺字段（undefined）：序列化按「仅显式 false 视为关闭」归一
        makeBinding({ agentId: 'novel-writer', agentName: '正文创作代理', modelId: null, thinkingLevel: 'auto' }),
        makeBinding({ agentId: 'novel-general', agentName: '通用代理', modelId: null })
      ]

      await store.saveBindings(bindings, 'p1:m1')

      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: null,
        bindings: [
          { agentId: 'novel-worldview', agentName: 'novel-worldview', modelId: 'prov-1:gpt-4', thinkingLevel: 'off' },
          { agentId: 'novel-writer', agentName: '正文创作代理', modelId: null },
          { agentId: 'novel-general', agentName: '通用代理', modelId: null }
        ]
      })
    })

    it('温度序列化：合法值随条目不随模型绑定下发，缺省/越界一律省略键', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      const bindings: AgentModelBinding[] = [
        makeBinding({ agentId: 'novel-writer', agentName: '正文创作代理', modelId: 'p1:m1', temperature: 0.7 }),
        // 未自选模型同样下发：温度是代理级采样配置，不像变体那样悬空即清
        makeBinding({ agentId: 'novel-general', agentName: '通用代理', modelId: null, temperature: 1.5 }),
        makeBinding({ agentId: 'novel-outline', agentName: '大纲代理', modelId: null, temperature: 99 }),
        makeBinding({ agentId: 'novel-publish', agentName: '发版与封面代理', modelId: null }),
      ]

      await store.saveBindings(bindings, 'p1:m1')

      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: null,
        bindings: [
          { agentId: 'novel-writer', agentName: '正文创作代理', modelId: 'p1:m1', temperature: 0.7 },
          { agentId: 'novel-general', agentName: '通用代理', modelId: null, temperature: 1.5 },
          { agentId: 'novel-outline', agentName: '大纲代理', modelId: null },
          { agentId: 'novel-publish', agentName: '发版与封面代理', modelId: null },
        ],
      })
    })
  })

  // =========================================================================
  // 11. setDefaultModel
  // =========================================================================
  describe('setDefaultModel', () => {
    it('delegates to saveBindings with current agentBindings', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)

      const store = useSettingsStore()
      const bindings: AgentModelBinding[] = [makeBinding({ agentId: 'novel-worldview' })]
      store.agentBindings = bindings

      await store.setDefaultModel('p1:new-default')

      expect(settingsMock().bindingSave).toHaveBeenCalledWith({
        defaultModelId: 'p1:new-default',
        defaultThinkingLevel: null,
        bindings: [
          { agentId: 'novel-worldview', agentName: 'novel-worldview', modelId: 'prov-1:gpt-4' }
        ]
      })
      expect(store.defaultModelId).toBe('p1:new-default')
    })

    it('handles null modelId', async () => {
      setupWindowMock()
      settingsMock().bindingSave.mockResolvedValue(undefined)
      // setDefaultModel 守卫：agentBindings 空且未加载时先补 loadBindings，mock 需返回成功响应
      settingsMock().bindingGet.mockResolvedValue({ defaultModelId: 'p1:old', bindings: [] })

      const store = useSettingsStore()
      store.agentBindings = []
      store.defaultModelId = 'p1:old'

      await store.setDefaultModel(null)

      expect(store.defaultModelId).toBeNull()
    })
  })

  // =========================================================================
  // 12. loadToolBindings
  // =========================================================================
  describe('loadToolBindings', () => {
    it('完整响应写入代理行、工具目录、MCP 目录与分组文案', async () => {
      setupWindowMock()
      const response = makeToolBindingsResponse()
      settingsMock().toolBindingsGet.mockResolvedValue(response)

      const store = useSettingsStore()
      await store.loadToolBindings()

      expect(store.toolBindingAgents).toEqual([makeToolBindingRow()])
      expect(store.toolBindingTools).toEqual(response.tools)
      expect(store.toolBindingMcpServers).toEqual(response.mcpServers)
      expect(store.toolBindingGroups).toEqual({ files: '文件读写' })
      expect(store.toolBindingNote).toBe(response.bindingNote)
      expect(store.toolBindingNoteShell).toBe(response.bindingNoteShell)
      expect(store.toolBindingsState).toBe('loaded')
    })

    it('handles error', async () => {
      setupWindowMock()
      settingsMock().toolBindingsGet.mockRejectedValue(new Error('工具绑定读取失败'))

      const store = useSettingsStore()
      await store.loadToolBindings()

      expect(store.toolBindingsState).toBe('error')
      // 面板无专属错误槽：失败原因经共享槽展示
      expect(store.error).toBe('工具绑定读取失败')
    })
  })

  // =========================================================================
  // 13. saveToolBindings
  // =========================================================================
  describe('saveToolBindings', () => {
    it('保存成功：落盘并按提交值回写勾选态', async () => {
      setupWindowMock()
      settingsMock().toolBindingsSave.mockResolvedValue(undefined)
      settingsMock().toolBindingsGet.mockResolvedValue(makeToolBindingsResponse())

      const store = useSettingsStore()
      await store.loadToolBindings()
      const rows = [{ agentId: 'novel-worldview', bindings: ['read'] }]

      const ok = await store.saveToolBindings(rows)

      expect(ok).toBe(true)
      expect(settingsMock().toolBindingsSave).toHaveBeenCalledWith({ rows })
      expect(store.toolBindingAgents[0].bindings).toEqual(['read'])
      // 出厂基线原样保留（回写只覆盖勾选清单，逐项维护无豁免旁路）
      expect(store.toolBindingAgents[0].factoryBindings).toEqual(['read', 'write'])
      expect(store.saving).toBe(false)
    })

    it('handles error gracefully', async () => {
      setupWindowMock()
      settingsMock().toolBindingsSave.mockRejectedValue(new Error('工具绑定写入失败'))
      settingsMock().toolBindingsGet.mockResolvedValue(makeToolBindingsResponse())

      const store = useSettingsStore()
      await store.loadToolBindings()

      // Should not throw, saving should be reset，勾选态保持原值不回写
      expect(await store.saveToolBindings([{ agentId: 'novel-worldview', bindings: [] }])).toBe(false)
      expect(store.error).toBe('工具绑定写入失败')
      expect(store.toolBindingAgents[0].bindings).toEqual(['read', 'write'])
      expect(store.saving).toBe(false)
    })
  })

  // =========================================================================
  // 14. activePanel 直接赋值（UI 通过 v-model 绑定，无 setter 方法）
  // =========================================================================
  describe('activePanel', () => {
    it('可直接赋值切换面板', () => {
      const store = useSettingsStore()
      store.activePanel = 'providers'
      expect(store.activePanel).toBe('providers')

      store.activePanel = 'model-binding'
      expect(store.activePanel).toBe('model-binding')

      store.activePanel = 'agents'
      expect(store.activePanel).toBe('agents')
    })
  })

})

// ===========================================================================
// 15. mergeModels (via saveModel integration)
// ===========================================================================
describe('mergeModels', () => {

  it('deduplicates by id', async () => {
    setupWindowMock()
    settingsMock().modelSave.mockResolvedValue(undefined)
    settingsMock().bindingSave.mockResolvedValue(undefined)
    settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

    const store = useSettingsStore()
    store.providers = [makeProvider({ id: 'p1' })]
    store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'm1' })]

    // Save same model again — should dedup
    await store.saveModel({ providerId: 'p1', label: 'm1' })
    expect(store.models).toHaveLength(1)
  })

  it('overwrites by id', async () => {
    setupWindowMock()
    settingsMock().modelSave.mockResolvedValue(undefined)
    settingsMock().bindingSave.mockResolvedValue(undefined)
    settingsMock().bindingGet.mockResolvedValue({ defaultModelId: null, bindings: [] })

    const store = useSettingsStore()
    store.providers = [makeProvider({ id: 'p1' })]
    store.models = [makeModel({ id: 'p1:m1', providerId: 'p1', label: 'old-label' })]

    // Save model with same id but different label — should overwrite
    await store.saveModel({ providerId: 'p1', label: 'm1' })
    expect(store.models).toHaveLength(1)
    expect(store.models[0].label).toBe('m1')
  })
})

// ===========================================================================
// 16. toolBindingToolsByGroup（工具目录分组派生）
// ===========================================================================
describe('toolBindingToolsByGroup', () => {

  it('按 group 归拢目录工具，已登记分组取中文组名', async () => {
    setupWindowMock()
    settingsMock().toolBindingsGet.mockResolvedValue(makeToolBindingsResponse())

    const store = useSettingsStore()
    await store.loadToolBindings()

    expect(store.toolBindingToolsByGroup).toEqual([
      { id: 'files', label: '文件读写', tools: [
        { name: 'read', label: '读取文件', group: 'files', description: '读文件', mcp: false },
        { name: 'write', label: '写入文件', group: 'files', description: '写文件', mcp: false }
      ] }
    ])
  })

  it('未登记分组回落分组 id；MCP 工具不进分组（由 MCP 服务器目录整台勾选）', async () => {
    setupWindowMock()
    settingsMock().toolBindingsGet.mockResolvedValue(makeToolBindingsResponse({
      tools: [
        { name: 'read', label: '读取文件', group: 'files', description: '', mcp: false },
        { name: 'custom_tool', label: 'custom_tool', group: '未登记组', description: '', mcp: false },
        { name: 'mcp__docs__search', label: 'search', group: 'mcp', description: '', mcp: true, mcpServer: 'docs' }
      ]
    }))

    const store = useSettingsStore()
    await store.loadToolBindings()

    expect(store.toolBindingToolsByGroup.map(group => [group.id, group.label])).toEqual([
      ['files', '文件读写'],
      ['未登记组', '未登记组']
    ])
    // MCP 工具整体不参与分组（面板对 MCP 服务器单独整台勾选）
    expect(store.toolBindingToolsByGroup.flatMap(group => group.tools).map(tool => tool.name))
      .not.toContain('mcp__docs__search')
  })
})