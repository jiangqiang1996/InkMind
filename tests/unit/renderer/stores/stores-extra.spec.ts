/**
 * settings / floatingAssistant / chat / writing / pipeline / editor store 补充分支测试
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// chat store 依赖 discrete（naive-ui 需要真实 DOM），统一 mock 掉
vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))
import type { ToolBindingsResponse } from '@shared/types/plan-features'
import { C } from '@shared/app-config'

/** 本文件消费的 IPC 命名空间桩：字段均为 vi.Mock，各用例按需替换实现 */
interface InkmindStub {
  settings: Record<string, ReturnType<typeof vi.fn>>
  skills: Record<string, ReturnType<typeof vi.fn>>
  workspace: Record<string, ReturnType<typeof vi.fn>>
  log: { write: ReturnType<typeof vi.fn> }
}

let inkmind: InkmindStub

/** 工具绑定 get 响应夹具：一份内置代理行 + 两条工具目录（files 组 / 未登记分组）+ 一台 MCP 服务器 */
function toolBindingsResponse(overrides: Partial<ToolBindingsResponse> = {}): ToolBindingsResponse {
  return {
    tools: [
      { name: 'read', label: '读取文件', group: 'files', description: '读文件', mcp: false },
      { name: 'mcp__docs__search', label: 'search', group: 'mcp', description: '', mcp: true, mcpServer: 'docs' },
    ],
    mcpServers: [{ name: 'docs', wildcard: 'mcp__docs__*', tools: ['mcp__docs__search'], connected: true }],
    groups: { files: '文件读写' },
    bindingNote: '未勾选的工具对该代理完全不可见',
    bindingNoteShell: '系统命令工具可以让模型执行任意本机命令',
    agents: [{
      agentId: 'writer',
      agentName: '正文创作代理',
      factoryBindings: ['read'],
      bindings: ['read'],
      allowedTools: ['read'],
    }],
    listOnlyGroups: ['global'],
    bindingNoteListOnly: '列表页专用工具组不向小说工作台内的代理展示',
    ...overrides,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  inkmind = {
    settings: {
      toolBindingsGet: vi.fn().mockResolvedValue(toolBindingsResponse()),
      toolBindingsSave: vi.fn().mockResolvedValue({ success: true }),
      providerList: vi.fn().mockResolvedValue([]),
      modelList: vi.fn().mockResolvedValue({ models: [] }),
      bindingGet: vi.fn().mockResolvedValue({ defaultModelId: null, bindings: [] }),
      bindingSave: vi.fn().mockResolvedValue({ success: true }),
      providerSave: vi.fn().mockResolvedValue({ success: true, id: 'p1' }),
      providerDelete: vi.fn().mockResolvedValue({ success: true }),
      modelSave: vi.fn().mockResolvedValue({ success: true }),
      modelDiscover: vi.fn().mockRejectedValue(new Error('网络错误')),
      apiKeyStatus: vi.fn().mockResolvedValue({ status: 'configured' }),
    },
    skills: {
      list: vi.fn().mockResolvedValue({ skills: [{ id: 's1', name: '技能1', description: '' }], bindings: { writer: ['s1'] } }),
      install: vi.fn().mockResolvedValue({ installed: [{ id: 's1', name: '技能1' }], skipped: [{ name: 'bad', reason: '缺文件' }] }),
      uninstall: vi.fn().mockResolvedValue({ success: true }),
      bindingsSave: vi.fn().mockResolvedValue({ success: true }),
    },
    workspace: {
      pickDirectory: vi.fn().mockResolvedValue({ path: '/tmp/pack' }),
    },
    log: {
      write: vi.fn().mockResolvedValue({ success: true }),
    },
  }
  globalThis.window = { inkmind, inkmindConstants: C() } as unknown as Window & typeof globalThis
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  // 还原 console spy 与 window 挂载，避免跨用例/跨文件泄漏
  vi.restoreAllMocks()
  delete (globalThis as { window?: unknown }).window
})

describe('settings store：工具绑定与技能管理', () => {
  it('loadToolBindings 成功时置 loaded', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    await store.loadToolBindings()
    expect(store.toolBindingsState).toBe('loaded')
    expect(store.toolBindingAgents[0].bindings).toEqual(['read'])
    expect(store.toolBindingMcpServers.map(server => server.name)).toEqual(['docs'])
    // MCP 工具不进分组派生（面板按整台服务器勾选），未登记分组回落分组 id
    expect(store.toolBindingToolsByGroup.map(group => [group.id, group.label])).toEqual([['files', '文件读写']])
  })

  it('loadToolBindings 失败时置 error', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    inkmind.settings.toolBindingsGet.mockRejectedValue(new Error('boom'))
    await store.loadToolBindings()
    expect(store.toolBindingsState).toBe('error')
  })

  it('saveToolBindings 成功与失败', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    await store.loadToolBindings()
    const rows = [{ agentId: 'writer', bindings: ['read', 'write'] }]
    expect(await store.saveToolBindings(rows)).toBe(true)
    // 保存成功按提交值回写勾选态
    expect(store.toolBindingAgents[0].bindings).toEqual(['read', 'write'])
    inkmind.settings.toolBindingsSave.mockRejectedValue(new Error('校验失败'))
    expect(await store.saveToolBindings(rows)).toBe(false)
    expect(store.error).toContain('校验失败')
  })

  it('loadSkills / installSkills（取消、跳过、失败）/ uninstall / saveBindings', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    await store.loadSkills()
    expect(store.skillsState).toBe('loaded')
    expect(store.skillBindings.writer).toEqual(['s1'])

    inkmind.workspace.pickDirectory.mockResolvedValueOnce({ path: null })
    expect(await store.installSkills()).toMatchObject({ ok: false, cancelled: true })
    // install IPC 失败分支：标题承诺的「失败」路径需真实覆盖
    inkmind.skills.install.mockRejectedValueOnce(new Error('磁盘空间不足'))
    expect(await store.installSkills()).toMatchObject({ ok: false, message: '磁盘空间不足' })
    expect(await store.installSkills()).toMatchObject({ ok: true })
    expect(store.skillsState).toBe('loaded')

    expect(await store.uninstallSkillById('s1')).toMatchObject({ ok: true })
    inkmind.skills.uninstall.mockRejectedValueOnce(new Error('技能不存在'))
    expect(await store.uninstallSkillById('s1')).toMatchObject({ ok: false })

    expect(await store.saveSkillBindings()).toBe(true)
    inkmind.skills.bindingsSave.mockRejectedValueOnce(new Error('绑定无效'))
    expect(await store.saveSkillBindings()).toBe(false)
  })

  it('loadSkills 失败置 error', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    inkmind.skills.list.mockRejectedValue(new Error('disk'))
    await store.loadSkills()
    expect(store.skillsState).toBe('error')
  })

  it('modelDiscover 失败置 error 状态', async () => {
    const { useSettingsStore } = await import('../../../../src/renderer/stores/settings')
    const store = useSettingsStore()
    await store.discoverModels('p1')
    expect(store.discoverState).toBe('error')
  })
})

describe('floatingAssistant store：错误与边界路径', () => {
  async function fresh(overrides: Record<string, unknown> = {}) {
    const inkmindMock = {
      agent: {
        chat: vi.fn().mockResolvedValue({ taskId: 'f1' }),
        abort: vi.fn().mockResolvedValue({ aborted: true }),
        resolveByPath: vi.fn().mockResolvedValue({ agentId: 'writer', matchedPrefix: '正文/' }),
        effectiveModel: vi.fn().mockResolvedValue({ model: null }),
        ...overrides,
      },
      skills: { forAgent: vi.fn().mockRejectedValue(new Error('no skills')) },
    }
    globalThis.window = { inkmind: inkmindMock, inkmindConstants: C() } as unknown as Window & typeof globalThis
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { useFloatingAssistantStore } = await import('../../../../src/renderer/stores/floatingAssistant')
    const store = useFloatingAssistantStore()
    await store.bindToTab('正文/第一章.txt')
    return { store, inkmind: inkmindMock }
  }

  it('sendMessage IPC 失败 → 错误消息并释放 aiMode', async () => {
    const { store } = await fresh({ chat: vi.fn().mockRejectedValue(new Error('网络断开')) })
    await store.send('hello')
    expect(store.chatState).toBe('error')
    expect(store.messages[1].failureReason).toContain('网络断开')
    expect(store.hasActiveTask).toBe(false)
  })

  it('chat 事件先于消息创建时缓冲并在 flush 时回放', async () => {
    const { store, inkmind: inkmindMock } = await fresh()
    // 模拟 chat invoke 内部：响应返回前事件先到（消息尚未创建，走缓冲路径）
    inkmindMock.agent.chat = vi.fn().mockImplementation(async () => {
      store.appendDelta({ taskId: 'f-early', delta: 'early', cumulativeOffset: 0 })
      return { taskId: 'f-early' }
    })
    await store.send('hello')
    store.markStreamingDone('f-early', 'stop')
    // 缓冲被回放进消息内容，而非仅状态迁移
    expect(store.messages[1].content).toBe('early')
    expect(store.messages[1].streamState).toBe('done')
  })

  it('无任务时 abort 为空操作', async () => {
    const { store, inkmind: inkmindMock } = await fresh()
    await store.abort()
    expect(inkmindMock.agent.abort).not.toHaveBeenCalled()
  })

  it('未知 taskId 的子会话事件被忽略', async () => {
    const { store } = await fresh()
    await store.send('hello')
    const before = JSON.stringify(store.messages)
    store.appendSubSessionEvent({ taskId: 'unknown', subTaskId: 's', agentId: 'writer', phase: 'delta', delta: 'x' })
    expect(JSON.stringify(store.messages)).toBe(before)
  })

  // 「newSession 期间有活动任务先中止」用例已删除：newSession 的 abort 分支已移除——
  // 清空按钮 :disabled 含 hasActiveTask，而 activeTaskId 非空仅存在于 streaming 态，UI 入口下该分支不可达

  it('子会话 done 前无文本时用 summary 填充', async () => {
    const { store } = await fresh()
    await store.send('编排')
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub', agentId: 'writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub', agentId: 'writer', phase: 'done', summary: '完整摘要' })
    const card = store.messages[1].subSessions?.[0]
    expect(card?.status).toBe('done')
    expect(card?.text).toBe('完整摘要')
  })

  it('绑定期间切走标签页：晚到的解析结果被丢弃', async () => {
    vi.resetModules()
    // 手动受控 deferred：由测试显式触发 resolve，消除对真实计时调度的依赖
    const { promise, resolve } = Promise.withResolvers<{ agentId: string; matchedPrefix: string }>()
    const inkmindMock = {
      agent: {
        resolveByPath: vi.fn(() => promise),
        effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      },
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    }
    globalThis.window = { inkmind: inkmindMock, inkmindConstants: C() } as unknown as Window & typeof globalThis
    const mod = await import('../../../../src/renderer/stores/floatingAssistant')
    const store2 = mod.useFloatingAssistantStore()
    const pending = store2.bindToTab('正文/第一章.txt')
    // resolveByPath 挂起期间切走（绑定置空）
    await store2.bindToTab(null)
    // 晚到的解析结果在切走之后才到达
    resolve({ agentId: 'writer', matchedPrefix: '正文/' })
    await pending
    expect(store2.boundPath).toBeNull()
    // 晚到的解析结果不得覆盖已切走的状态
    expect(store2.boundAgent).toBeNull()
  })
})

describe('chat store：辅助路径', () => {
  function inkmindForChat() {
    return {
      agent: {
        list: vi.fn().mockResolvedValue({ agents: [{ agentId: 'general', label: '通用代理', directory: null, trigger: 'manual' }] }),
        chat: vi.fn().mockResolvedValue({ taskId: 't1' }),
        switch: vi.fn().mockResolvedValue({ agentId: 'writer', switched: true }),
        abort: vi.fn().mockResolvedValue({ aborted: true }),
        newSession: vi.fn().mockResolvedValue({ rotated: true }),
        clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
        effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      },
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    }
  }
  async function fresh() {
    const mock = inkmindForChat()
    globalThis.window = { inkmind: mock, inkmindConstants: C() } as unknown as Window & typeof globalThis
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { useChatStore } = await import('../../../../src/renderer/stores/chat')
    const store = useChatStore()
    await store.loadAgents()
    return { store, inkmind: mock }
  }

  it('newSession 在有活动任务时先中止并清理', async () => {
    const { store, inkmind } = await fresh()
    await store.sendMessage('hi')
    expect(store.hasActiveChat).toBe(true)
    await store.newSession()
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 't1' })
    expect(inkmind.agent.newSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'general', sessionId: expect.any(String) }))
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('idle')
    expect(store.activeTaskId).toBeNull()
  })

  it('appendToolEvent 按端相位配对', async () => {
    const { store } = await fresh()
    await store.sendMessage('hi')
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'start', callId: 'c1' })
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'end', callId: 'c1', success: true })
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].loading).toBe(false)
  })

  it('addFileScope 去重与 removeFileScope', async () => {
    const { store } = await fresh()
    store.addFileScope([{ path: 'a.md', source: 'workspace', kind: 'file', label: 'a' }])
    store.addFileScope([{ path: 'a.md', source: 'workspace', kind: 'file', label: 'a' }])
    expect(store.fileScope).toHaveLength(1)
    store.removeFileScope('a.md')
    expect(store.fileScope).toHaveLength(0)
  })
})

describe('writing / pipeline / editor store 剩余分支', () => {
  it('writing store：rewrite 选项与每日字数', async () => {
    globalThis.window = { inkmind: { writing: {}, notifications: { show: vi.fn() } }, inkmindConstants: C() } as unknown as Window & typeof globalThis
    const { useWritingStore } = await import('../../../../src/renderer/stores/writing')
    const store = useWritingStore()
    store.rewriteOptions.style = 'ornate'
    store.resetRewriteOptions()
    expect(store.rewriteOptions.style).toBe('preserve')
    store.incrementDailyWords(5)
    expect(store.dailyWords).toBe(5)
  })

  it('pipeline store：togglePanel 与 loadRuns 空列表', async () => {
    globalThis.window = {
      inkmind: { pipeline: { runs: vi.fn().mockResolvedValue({ runs: [] }), list: vi.fn().mockResolvedValue({ pipelines: [] }), templates: vi.fn().mockResolvedValue({ templates: [] }) } },
      inkmindConstants: C(),
    } as unknown as Window & typeof globalThis
    const { usePipelineStore } = await import('../../../../src/renderer/stores/pipeline')
    const store = usePipelineStore()
    store.togglePanel()
    expect(store.panelOpen).toBe(true)
    await store.loadRuns('n1')
    expect(store.runs).toEqual([])
  })

})
