/**
 * settings store 补充分支测试
 *
 * 覆盖 installSkills catch 块返回失败消息
 * 以及工具绑定加载的行归一与 MCP 服务器目录落库（经 loadToolBindings 间接测试）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import type { ToolBindingAgentRow, ToolBindingsResponse } from '@shared/types/plan-features'

function makeToolBindingRow(overrides: Partial<ToolBindingAgentRow> = {}): ToolBindingAgentRow {
  return {
    agentId: 'novel-writer',
    agentName: '正文创作代理',
    factoryBindings: ['read'],
    bindings: ['read'],
    allowedTools: ['read'],
    ...overrides,
  }
}

/** 工具绑定 get 响应夹具 */
function makeToolBindingsResponse(overrides: Partial<ToolBindingsResponse> = {}): ToolBindingsResponse {
  return {
    tools: [],
    mcpServers: [],
    groups: {},
    bindingNote: '',
    bindingNoteShell: '',
    agents: [makeToolBindingRow()],
    ...overrides,
  }
}

interface MockSettingsApi {
  toolBindingsGet: ReturnType<typeof vi.fn>
  toolBindingsSave: ReturnType<typeof vi.fn>
  providerList: ReturnType<typeof vi.fn>
  modelList: ReturnType<typeof vi.fn>
  modelSave: ReturnType<typeof vi.fn>
  modelDiscover: ReturnType<typeof vi.fn>
  bindingGet: ReturnType<typeof vi.fn>
  bindingSave: ReturnType<typeof vi.fn>
  providerSave: ReturnType<typeof vi.fn>
  providerDelete: ReturnType<typeof vi.fn>
  apiKeyStatus: ReturnType<typeof vi.fn>
  globalSave: ReturnType<typeof vi.fn>
}

function setupWindowMock(overrides: { settings?: Partial<MockSettingsApi> } = {}) {
  const mock: { settings: MockSettingsApi; skills: Record<string, ReturnType<typeof vi.fn>>; workspace: Record<string, ReturnType<typeof vi.fn>> } = {
    settings: {
      toolBindingsGet: vi.fn().mockResolvedValue(makeToolBindingsResponse()),
      toolBindingsSave: vi.fn().mockResolvedValue({ success: true }),
      providerList: vi.fn().mockResolvedValue([]),
      modelList: vi.fn().mockResolvedValue({ models: [] }),
      modelSave: vi.fn().mockResolvedValue({ success: true }),
      modelDiscover: vi.fn().mockResolvedValue({ models: [] }),
      bindingGet: vi.fn().mockResolvedValue({ defaultModelId: null, bindings: [] }),
      bindingSave: vi.fn().mockResolvedValue({ success: true }),
      providerSave: vi.fn().mockResolvedValue({ success: true, id: 'p1' }),
      providerDelete: vi.fn().mockResolvedValue({ success: true }),
      apiKeyStatus: vi.fn().mockResolvedValue({ status: 'configured' }),
      globalSave: vi.fn().mockResolvedValue({ success: true }),
      ...overrides?.settings,
    },
    skills: {
      list: vi.fn().mockResolvedValue({ skills: [], bindings: {} }),
      install: vi.fn().mockResolvedValue({ installed: [], skipped: [], warnings: [] }),
      uninstall: vi.fn().mockResolvedValue({ success: true }),
      bindingsSave: vi.fn().mockResolvedValue({ success: true }),
    },
    workspace: {
      pickDirectory: vi.fn().mockResolvedValue({ path: '/tmp/pack' }),
    },
  }
  const stubbedWindow = { inkmind: mock }
  vi.stubGlobal('window', stubbedWindow)
  return stubbedWindow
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

describe('settings store — 补充', () => {

  // ── installSkills catch 块 ────────────────────────────────────────────
  it('installSkills：pickDirectory 返回 null 时返回 cancelled 标志', async () => {
    const w = setupWindowMock()
    w.inkmind.workspace.pickDirectory.mockResolvedValue({ path: null })
    const store = useSettingsStore()
    const result = await store.installSkills()
    expect(result).toEqual({ ok: false, cancelled: true })
  })

  it('installSkills：IPC 失败时返回错误消息', async () => {
    const w = setupWindowMock()
    const store = useSettingsStore()
    w.inkmind.skills.install.mockRejectedValue(new Error('磁盘空间不足'))
    const result = await store.installSkills()
    expect(result.ok).toBe(false)
    expect(result.message).toBe('磁盘空间不足')
  })

  it('installSkills：非 Error 类型异常时经 describeThrown 归一', async () => {
    const w = setupWindowMock()
    const store = useSettingsStore()
    w.inkmind.skills.install.mockRejectedValue('未知错误')
    const result = await store.installSkills()
    expect(result.ok).toBe(false)
    expect(result.message).toBe('未知错误')
  })

  it('installSkills：成功安装并返回摘要', async () => {
    const w = setupWindowMock()
    const store = useSettingsStore()
    w.inkmind.skills.install.mockResolvedValue({
      installed: [{ id: 's1', name: '技能1', description: '' }],
      skipped: [],
      warnings: [],
    })
    const result = await store.installSkills()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('已安装 1 个技能')
    // 安装成功后应刷新技能列表（loadSkills → skills.list）
    expect(w.inkmind.skills.list).toHaveBeenCalled()
  })

  it('installSkills：有跳过时报告跳过数量', async () => {
    const w = setupWindowMock()
    const store = useSettingsStore()
    w.inkmind.skills.install.mockResolvedValue({
      installed: [{ id: 's1', name: '技能1', description: '' }],
      skipped: [{ name: 'bad', reason: '缺文件' }],
      warnings: [],
    })
    const result = await store.installSkills()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('1 个被跳过')
  })

  it('installSkills：有安装残留清理告警时报告告警数量', async () => {
    const w = setupWindowMock()
    const store = useSettingsStore()
    w.inkmind.skills.install.mockResolvedValue({
      installed: [{ id: 's1', name: '技能1', description: '' }],
      skipped: [],
      warnings: [{ name: 'bad', reason: '旧包备份清理失败' }],
    })
    const result = await store.installSkills()
    expect(result.ok).toBe(true)
    expect(result.message).toContain('已安装 1 个技能')
    expect(result.message).toContain('1 个旧包备份待清理')
  })
})

// ── 工具绑定加载的行归一与 MCP 服务器目录落库（通过 loadToolBindings 间接测试） ──────────
describe('loadToolBindings 行归一', () => {

  it('代理行的出厂基线/勾选清单/可见清单各拷贝一份：响应对象后续改动不入 store', async () => {
    const w = setupWindowMock()
    const response = makeToolBindingsResponse()
    w.inkmind.settings.toolBindingsGet.mockResolvedValue(response)

    const store = useSettingsStore()
    await store.loadToolBindings()

    response.agents[0].bindings.push('write')
    expect(store.toolBindingAgents[0].bindings).toEqual(['read'])
    // 出厂基线独立于勾选清单：面板「恢复默认」以它为准
    expect(store.toolBindingAgents[0].factoryBindings).toEqual(['read'])
  })

  it('通用代理行：与其余代理同表逐项维护，allowedTools 为 null 原样保留（不被空数组顶替）', async () => {
    const w = setupWindowMock()
    w.inkmind.settings.toolBindingsGet.mockResolvedValue(makeToolBindingsResponse({
      agents: [makeToolBindingRow({
        agentId: 'novel-general',
        agentName: '通用代理',
        factoryBindings: ['read', 'subagent', 'fork_subagent', 'delegate_task'],
        bindings: ['read', 'subagent', 'fork_subagent', 'delegate_task'],
        allowedTools: null,
      })],
    }))

    const store = useSettingsStore()
    await store.loadToolBindings()

    expect(store.toolBindingAgents[0].bindings).toContain('delegate_task')
    expect(store.toolBindingAgents[0].allowedTools).toBeNull()
  })

  it('MCP 服务器目录原样落库：未连通服务器行保留（勾选可保存、运行期工具集为空）', async () => {
    const w = setupWindowMock()
    const mcpServers = [
      { name: 'docs', wildcard: 'mcp__docs__*', tools: [], connected: false },
      { name: 'web', wildcard: 'mcp__web__*', tools: ['mcp__web__search'], connected: true },
    ]
    w.inkmind.settings.toolBindingsGet.mockResolvedValue(makeToolBindingsResponse({ mcpServers }))

    const store = useSettingsStore()
    await store.loadToolBindings()

    expect(store.toolBindingMcpServers).toEqual(mcpServers)
  })
})

// ── 全局面板分字段保存态 + 草稿脏标记（导航切换守卫数据源） ────────────────
describe('globalSavingField / dirtyPanels', () => {

  it('saveGlobal：instructions 保存在途时 globalSavingField 为 instructions，完成后复位 null 并回写草稿源', async () => {
    const w = setupWindowMock()
    let resolveSave!: (value: { success: true }) => void
    w.inkmind.settings.globalSave.mockReturnValue(new Promise<{ success: true }>(resolve => { resolveSave = resolve }))
    const store = useSettingsStore()

    const pending = store.saveGlobal({ instructions: '新指令' })
    expect(store.globalSavingField).toBe('instructions')

    resolveSave({ success: true })
    expect(await pending).toBe(true)
    expect(store.globalSavingField).toBeNull()
    expect(store.globalInstructions).toBe('新指令')
  })

  it('saveGlobal：mcp 保存在途时 globalSavingField 为 mcp，失败后返回 false 且不回写 globalMcp', async () => {
    const w = setupWindowMock()
    let rejectSave!: (reason: Error) => void
    w.inkmind.settings.globalSave.mockReturnValue(new Promise<{ success: true }>((_, reject) => { rejectSave = reject }))
    const store = useSettingsStore()

    const pending = store.saveGlobal({ mcp: '{"servers":{}}' })
    expect(store.globalSavingField).toBe('mcp')

    rejectSave(new Error('MCP 配置不是合法 JSON：Unexpected token'))
    expect(await pending).toBe(false)
    expect(store.globalSavingField).toBeNull()
    expect(store.globalMcp).toBe('')
    expect(store.globalError).toBe('MCP 配置不是合法 JSON：Unexpected token')
  })

  it('setPanelDirty：按面板写入/清除脏标记，面板间互不影响', () => {
    setupWindowMock()
    const store = useSettingsStore()
    expect(store.dirtyPanels).toEqual({})

    store.setPanelDirty('global', true)
    store.setPanelDirty('agents', true)
    expect(store.dirtyPanels.global).toBe(true)
    expect(store.dirtyPanels.agents).toBe(true)

    store.setPanelDirty('global', false)
    expect(store.dirtyPanels.global).toBe(false)
    expect(store.dirtyPanels.agents).toBe(true)
  })
})