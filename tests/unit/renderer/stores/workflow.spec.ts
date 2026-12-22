// 工作流渲染端 Store：定义/运行历史加载、AI 互斥占位、实时事件归约与通知
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { C } from '@shared/app-config'
import type {
  WorkflowAttemptDetail,
  WorkflowCompletePayload,
  WorkflowDefinition,
  WorkflowNodeProgressPayload,
  WorkflowNodeSettledPayload,
  WorkflowNodeStartPayload,
  WorkflowNodeTemplate,
  WorkflowRun,
  WorkflowTransitionPayload,
} from '@shared/types/workflow'
import { starterWorkflowGraph } from '@shared/workflow/graph'

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
}))

vi.mock('../../../../src/renderer/composables/useNotifications', () => ({ notify: mocks.notify }))

import { useWorkflowStore } from '../../../../src/renderer/stores/workflow'
import { useAiModeStore } from '../../../../src/renderer/stores/aiMode'

interface PayloadMap {
  nodeStart: WorkflowNodeStartPayload
  nodeProgress: WorkflowNodeProgressPayload
  nodeSettled: WorkflowNodeSettledPayload
  transition: WorkflowTransitionPayload
  complete: WorkflowCompletePayload
}

interface ListenerMap {
  nodeStart: Array<(data: WorkflowNodeStartPayload) => void>
  nodeProgress: Array<(data: WorkflowNodeProgressPayload) => void>
  nodeSettled: Array<(data: WorkflowNodeSettledPayload) => void>
  transition: Array<(data: WorkflowTransitionPayload) => void>
  complete: Array<(data: WorkflowCompletePayload) => void>
}

let listeners: ListenerMap
let unsubscribed: string[]
let api: Record<string, ReturnType<typeof vi.fn>>

function subscribe<K extends keyof ListenerMap>(name: K) {
  return vi.fn((callback: ListenerMap[K][number]) => {
    (listeners[name] as unknown as Array<ListenerMap[K][number]>).push(callback)
    return () => { unsubscribed.push(name) }
  })
}

function emit<K extends keyof ListenerMap>(name: K, payload: PayloadMap[K]): void {
  for (const callback of [...listeners[name]]) {
    (callback as unknown as (data: PayloadMap[K]) => void)(payload)
  }
}

function makeWorkflow(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    schemaVersion: 2,
    id: 'wf-1',
    novelId: 'nv-1',
    name: '测试工作流',
    graph: starterWorkflowGraph('novel'),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const workflow = makeWorkflow()
  return {
    schemaVersion: 2,
    runId: 'run-1',
    workflowId: 'wf-1',
    novelId: 'nv-1',
    workflowName: '测试工作流',
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    entryNodeId: workflow.graph.entryNodeId,
    currentNodeId: workflow.graph.entryNodeId,
    nodeStates: {
      [workflow.graph.entryNodeId]: {
        nodeId: workflow.graph.entryNodeId, kind: 'prompt', title: '执行节点 1', status: 'pending', visits: [],
      },
    },
    transitions: [],
    loopStack: [],
    stats: { nodeRuns: 0, attempts: 0 },
    ...overrides,
  }
}

function makeNodeTemplate(overrides: Partial<WorkflowNodeTemplate> = {}): WorkflowNodeTemplate {
  return {
    id: 'nt-1',
    projectKind: 'novel',
    label: '我的模板',
    description: '说明',
    kind: 'prompt',
    title: '写作节点',
    instruction: '写 {{topic}}',
    agentId: 'novel-general',
    outputMode: 'readonly',
    writes: [],
    items: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  listeners = { nodeStart: [], nodeProgress: [], nodeSettled: [], transition: [], complete: [] }
  unsubscribed = []
  api = {
    list: vi.fn(async () => ({ workflows: [] })),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(async () => ({ deleted: true })),
    run: vi.fn(async () => ({ runId: 'run-1', accepted: true })),
    abort: vi.fn(async () => ({ aborted: true })),
    runs: vi.fn(async () => ({ runs: [] })),
    runDetail: vi.fn(async () => ({ run: null })),
    attempt: vi.fn(async () => ({ attempt: null })),
    nodeTemplates: vi.fn(async () => ({ templates: [] })),
    saveNodeTemplate: vi.fn(),
    deleteNodeTemplate: vi.fn(async () => ({ deleted: true })),
    onNodeStart: subscribe('nodeStart'),
    onNodeProgress: subscribe('nodeProgress'),
    onNodeSettled: subscribe('nodeSettled'),
    onTransition: subscribe('transition'),
    onComplete: subscribe('complete'),
  }
  globalThis.window = { inkmind: { workflow: api }, inkmindConstants: C() } as unknown as Window & typeof globalThis
})

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('定义管理', () => {
  it('loadWorkflows：成功填充并清空错误；失败写入错误文案；过期响应被版本丢弃', async () => {
    const store = useWorkflowStore()
    api.list.mockResolvedValueOnce({ workflows: [makeWorkflow()] })
    await store.loadWorkflows('nv-1')
    expect(store.workflows).toHaveLength(1)
    expect(store.loading).toBe(false)
    expect(store.error).toBeNull()

    api.list.mockRejectedValueOnce(new Error('磁盘失败'))
    await store.loadWorkflows('nv-1')
    expect(store.error).toContain('磁盘失败')
    expect(store.loading).toBe(false)

    // 慢请求的过期结果不覆盖新小说的数据
    let resolveOld!: (value: { workflows: WorkflowDefinition[] }) => void
    api.list.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    const oldRequest = store.loadWorkflows('nv-1')
    api.list.mockResolvedValueOnce({ workflows: [makeWorkflow({ id: 'wf-2', novelId: 'nv-2' })] })
    await store.loadWorkflows('nv-2')
    resolveOld({ workflows: [makeWorkflow({ id: 'stale' })] })
    await oldRequest
    expect(store.workflows.map(w => w.id)).toEqual(['wf-2'])
  })

  it('create/update/delete 与 notFound 错误', async () => {
    const store = useWorkflowStore()
    const created = makeWorkflow({ id: 'wf-new', name: '新流' })
    api.create.mockResolvedValueOnce({ workflow: created })
    await expect(store.createWorkflow('nv-1', '新流', { description: '描述' })).resolves.toEqual(created)
    expect(api.create).toHaveBeenCalledWith({ novelId: 'nv-1', name: '新流', description: '描述' })
    expect(store.workflows[0]).toEqual(created)

    const updated = { ...created, name: '改名' }
    api.update.mockResolvedValueOnce({ workflow: updated })
    await expect(store.updateWorkflow('nv-1', 'wf-new', { name: '改名' })).resolves.toEqual(updated)
    expect(store.workflows.find(w => w.id === 'wf-new')!.name).toBe('改名')

    api.delete.mockResolvedValueOnce({ deleted: true })
    await store.deleteWorkflow('nv-1', 'wf-new')
    expect(store.workflows).toEqual([])

    api.delete.mockResolvedValueOnce({ deleted: false })
    await expect(store.deleteWorkflow('nv-1', 'missing')).rejects.toThrow(C().workflow.ui.notFound)

    api.create.mockResolvedValueOnce({ workflow: makeWorkflow({ id: 'wf-2', novelId: 'nv-2' }) })
    await store.createWorkflow('nv-2', '别的书')
    api.create.mockClear()
    // 当前 novel 已切换 nv-2：nv-1 的 create 响应不写回 nv-2 列表，但调用仍会先 selectNovel 切回 nv-1
    const wfAgain = makeWorkflow({ id: 'wf-3', novelId: 'nv-1' })
    api.create.mockResolvedValueOnce({ workflow: wfAgain })
    await store.createWorkflow('nv-1', '回旧书')
    expect(store.workflows[0]).toEqual(wfAgain)
  })

  it('selectNovel 切换时重置状态并清理 workflow 占位；同书 no-op', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    aiMode.activate('workflow', 'run-1')
    store.workflows = [makeWorkflow()]
    store.runs = [makeRun()]
    store.activeRun = makeRun()
    store.panelOpen = true
    store.nodeProgress = { p: { text: 'x', reasoning: '', tool: '' } }
    store.selectNovel('nv-1')
    expect(aiMode.activeMode).toBeNull()
    expect(store.workflows).toEqual([])
    expect(store.runs).toEqual([])
    expect(store.activeRun).toBeNull()
    expect(store.nodeProgress).toEqual({})
    expect(store.panelOpen).toBe(true)
    store.workflows = [makeWorkflow()]
    store.selectNovel('nv-1')
    expect(store.workflows).toHaveLength(1)
  })
})

describe('运行历史与启动/中止', () => {
  it('loadRuns：成功/失败静默；有非终态运行自动接管并占用 AI 互斥', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    await store.loadRuns('nv-1')
    expect(store.runs).toEqual([])

    const live = makeRun()
    api.runs.mockResolvedValueOnce({ runs: [live] })
    await store.loadRuns('nv-1')
    expect(store.activeRun).toEqual(live)
    expect(aiMode.activeMode).toBe('workflow')
    expect(aiMode.taskId).toBe('run-1')

    // 活动运行仍在进行时，历史刷新用磁盘/实时快照更新 activeRun
    const liveFresh = makeRun({ stats: { nodeRuns: 2, attempts: 3 } })
    api.runs.mockResolvedValueOnce({ runs: [liveFresh] })
    await store.loadRuns('nv-1')
    expect(store.activeRun).toEqual(liveFresh)

    // 已忙（其他模式）时不抢占 aiMode
    store.activeRun = null
    aiMode.clear()
    aiMode.activate('chat', 'chat-task')
    const live2 = makeRun({ runId: 'run-2', status: 'pending' })
    api.runs.mockResolvedValueOnce({ runs: [live2] })
    await store.loadRuns('nv-1')
    expect(store.activeRun).toEqual(live2)
    expect(aiMode.activeMode).toBe('chat')

    // 活动运行在磁盘上已终态时更新 activeRun
    aiMode.clear()
    store.activeRun = makeRun({ runId: 'run-3', status: 'running' })
    const terminal = makeRun({ runId: 'run-3', status: 'completed', finishedAt: 't' })
    api.runs.mockResolvedValueOnce({ runs: [terminal] })
    await store.loadRuns('nv-1')
    expect(store.activeRun).toEqual(terminal)

    api.runs.mockRejectedValueOnce(new Error('读盘失败'))
    await expect(store.loadRuns('nv-1')).resolves.toBeUndefined()
  })

  it('runWorkflow：互斥占用/拒绝/受理失败释放/成功乐观运行与任务绑定', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    await store.loadWorkflows('nv-1')
    store.workflows = [makeWorkflow()]
    api.runs.mockResolvedValueOnce({ runs: [] })
    await store.loadRuns('nv-1')

    // 其他模式忙：直接拒绝
    aiMode.activate('chat', 'chat-1')
    await expect(store.runWorkflow('nv-1', 'wf-1')).rejects.toThrow(C().uiMessages.aiMutexBusy)
    expect(api.run).not.toHaveBeenCalled()
    aiMode.clear()

    // 未受理：清理占位并抛错
    api.run.mockResolvedValueOnce({ runId: '', accepted: false })
    await expect(store.runWorkflow('nv-1', 'wf-1')).rejects.toThrow(C().workflow.ui.runNotAccepted)
    expect(aiMode.activeMode).toBeNull()

    // IPC 失败：清理占位
    api.run.mockRejectedValueOnce(new Error('启动失败'))
    await expect(store.runWorkflow('nv-1', 'wf-1')).rejects.toThrow('启动失败')
    expect(aiMode.activeMode).toBeNull()

    // 成功：构造乐观运行并绑定任务
    api.run.mockResolvedValueOnce({ runId: 'run-new', accepted: true })
    const runId = await store.runWorkflow('nv-1', 'wf-1', ' 写第一章 ', { topic: '雨夜剑客' })
    expect(runId).toBe('run-new')
    expect(store.activeRun).toMatchObject({
      runId: 'run-new', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流',
      status: 'running', input: '写第一章', params: { topic: '雨夜剑客' }, currentNodeId: store.activeRun!.entryNodeId,
    })
    expect(store.activeRun!.entryNodeId).toBe(store.workflows[0]!.graph.entryNodeId)
    expect(Object.keys(store.activeRun!.nodeStates)).toHaveLength(store.workflows[0]!.graph.nodes.length)
    expect(store.runs[0]!.runId).toBe('run-new')
    expect(aiMode.activeMode).toBe('workflow')
    expect(aiMode.taskId).toBe('run-new')
    expect(api.run).toHaveBeenLastCalledWith({ novelId: 'nv-1', workflowId: 'wf-1', input: '写第一章', params: { topic: '雨夜剑客' } })

    // 已有同 runId 实时对象时复用，不覆盖
    const existing = makeRun({ runId: 'run-existing', stats: { nodeRuns: 3, attempts: 4 } })
    store.runs = [existing]
    api.run.mockResolvedValueOnce({ runId: 'run-existing', accepted: true })
    aiMode.clear()
    await store.runWorkflow('nv-1', 'wf-1')
    expect(store.activeRun!.stats).toEqual({ nodeRuns: 3, attempts: 4 })
  })

  it('节点模板：加载失败清空、保存去重置顶、删除按 deleted 结果更新', async () => {
    const store = useWorkflowStore()
    api.nodeTemplates.mockResolvedValueOnce({ templates: [makeNodeTemplate()] })
    await store.loadNodeTemplates()
    expect(store.nodeTemplates).toHaveLength(1)

    api.nodeTemplates.mockRejectedValueOnce(new Error('读盘失败'))
    await store.loadNodeTemplates()
    expect(store.nodeTemplates).toEqual([])

    store.nodeTemplates = [makeNodeTemplate({ id: 'nt-2', label: '旧版' }), makeNodeTemplate({ id: 'nt-3' })]
    const saved = makeNodeTemplate({ id: 'nt-2', label: '新模板' })
    api.saveNodeTemplate.mockResolvedValueOnce({ template: saved })
    const node = makeWorkflow().graph.nodes[0]!
    await expect(store.saveNodeTemplate({ projectKind: 'novel', label: '新模板', node })).resolves.toEqual(saved)
    expect(api.saveNodeTemplate).toHaveBeenCalledWith({ projectKind: 'novel', label: '新模板', node })
    expect(store.nodeTemplates.map(item => item.id)).toEqual(['nt-2', 'nt-3'])

    api.deleteNodeTemplate.mockResolvedValueOnce({ deleted: false })
    await store.deleteNodeTemplate('nt-2')
    expect(store.nodeTemplates).toHaveLength(2)
    api.deleteNodeTemplate.mockResolvedValueOnce({ deleted: true })
    await store.deleteNodeTemplate('nt-2')
    expect(store.nodeTemplates.map(item => item.id)).toEqual(['nt-3'])
  })

  it('abortRun：跨书忽略、未中止抛错、成功标记 aborted 并清理占位刷新历史', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    await store.loadRuns('nv-1')
    await store.abortRun('nv-2', 'run-1')
    expect(api.abort).not.toHaveBeenCalled()

    store.activeRun = makeRun({ runId: 'run-1' })
    aiMode.activate('workflow', 'run-1')
    api.abort.mockResolvedValueOnce({ aborted: false })
    await expect(store.abortRun('nv-1', 'run-1')).rejects.toThrow(C().workflow.ui.abortFinished)
    expect(store.activeRun).toBeNull()

    store.activeRun = makeRun({ runId: 'run-1' })
    api.abort.mockResolvedValueOnce({ aborted: true })
    api.runs.mockResolvedValueOnce({ runs: [makeRun({ runId: 'run-1', status: 'aborted' })] })
    await store.abortRun('nv-1', 'run-1')
    expect(aiMode.activeMode).toBeNull()
    expect(store.activeRun!.status).toBe('aborted')
    expect(store.activeRun!.terminalReason).toBe(C().workflow.ui.runAborted)
    expect(store.runs[0]!.status).toBe('aborted')
  })

  it('createWorkflow 对同 ID 结果去重置顶；runWorkflow 无本地定义时回退加载运行历史', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    store.selectNovel('nv-1')
    store.workflows = [makeWorkflow({ id: 'wf-dup', name: '旧版' })]
    api.create.mockResolvedValueOnce({ workflow: makeWorkflow({ id: 'wf-dup', name: '新版' }) })
    await store.createWorkflow('nv-1', '新版')
    expect(store.workflows).toHaveLength(1)
    expect(store.workflows[0]!.name).toBe('新版')

    api.run.mockResolvedValueOnce({ runId: 'run-fallback', accepted: true })
    api.runs.mockResolvedValueOnce({ runs: [makeRun({ runId: 'run-fallback' })] })
    aiMode.clear()
    await expect(store.runWorkflow('nv-1', 'wf-missing')).resolves.toBe('run-fallback')
    expect(api.runs).toHaveBeenCalledWith({ novelId: 'nv-1' })
  })

  it('nodeProgress 累积文件变更路径并记录截断与循环进度', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const promptId = makeWorkflow().graph.entryNodeId!
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    store.activeRun = makeRun({ nodeStates: {}, currentNodeId: undefined })
    store.runs = [store.activeRun]
    try {
      emit('nodeProgress', {
        runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1,
        fileChange: { filePath: '正文/新章.txt' } as never,
        truncated: true,
        loop: { current: 1, total: 2, item: '0001-开端' },
      })
      emit('nodeProgress', {
        runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1,
        fileChange: { filePath: '正文/第二章.txt' } as never,
      })
      expect(store.nodeProgress[promptId]).toMatchObject({
        fileChanges: ['正文/新章.txt', '正文/第二章.txt'],
        truncated: true,
        loop: { current: 1, total: 2, item: '0001-开端' },
      })
    } finally {
      cleanup()
    }
  })

  it('loadAttemptDetail 返回 attempt 或 null', async () => {
    const store = useWorkflowStore()
    api.attempt.mockResolvedValueOnce({ attempt: null })
    await expect(store.loadAttemptDetail('nv-1', 'run-1', 'p-1', 1, 1)).resolves.toBeNull()
    const detail = { runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: 1 } as WorkflowAttemptDetail
    api.attempt.mockResolvedValueOnce({ attempt: detail })
    await expect(store.loadAttemptDetail('nv-1', 'run-1', 'p-1', 1, 1)).resolves.toEqual(detail)
    expect(api.attempt).toHaveBeenCalledWith({ novelId: 'nv-1', runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: 1 })
  })
})

describe('实时事件订阅与状态归约', () => {
  it('subscribeWorkflowEvents 注册/清理；实时事件驱动节点访问/尝试/交接/转移/终态', async () => {
    const store = useWorkflowStore()
    const aiMode = useAiModeStore()
    await store.loadWorkflows('nv-1')
    store.workflows = [makeWorkflow()]
    const graph = store.workflows[0]!.graph
    const promptId = graph.entryNodeId!
    const reviewId = 'd-1'
    api.runs.mockResolvedValue({ runs: [makeRun({ nodeStates: {} })] })
    store.activeRun = makeRun({ nodeStates: {}, currentNodeId: undefined })
    store.runs = [store.activeRun!]
    aiMode.activate('workflow', 'run-1')

    const cleanup = store.subscribeWorkflowEvents('nv-1')
    // subscribeWorkflowEvents 内部 selectNovel 重置状态（同书不重置）；活动运行已在 effect 前驻留也无妨
    store.activeRun = makeRun({ runId: 'run-1', nodeStates: {}, currentNodeId: undefined })
    store.runs = [store.activeRun!]
    aiMode.activate('workflow', 'run-1')
    api.runs.mockResolvedValue({ runs: [store.activeRun!] })

    emit('nodeStart', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 1, attempt: 1, agentId: 'novel-writer',
    })
    expect(store.activeRun!.status).toBe('running')
    expect(store.activeRun!.currentNodeId).toBe(promptId)
    const state = store.activeRun!.nodeStates[promptId]!
    expect(state.status).toBe('running')
    expect(state.visits[0]).toMatchObject({ visit: 1, status: 'running', attempts: [{ attempt: 1, status: 'running' }] })
    expect(store.nodeProgress[promptId]).toEqual({ text: '', reasoning: '', tool: '' })

    emit('nodeProgress', { runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1, textDelta: '你好', reasoningDelta: '思考' })
    emit('nodeProgress', { runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1, textDelta: '世界' })
    emit('nodeProgress', { runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1, toolEvent: { tool: 'read', phase: 'start' } })
    expect(store.nodeProgress[promptId]).toEqual({ text: '你好世界', reasoning: '思考', tool: 'read 执行中' })
    emit('nodeProgress', { runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1, toolEvent: { tool: 'read', phase: 'end', success: false } })
    expect(store.nodeProgress[promptId]!.tool).toBe('read 失败')
    emit('nodeProgress', { runId: 'other-run', nodeId: promptId, visit: 1, attempt: 1, textDelta: 'ignored' })
    expect(store.nodeProgress[promptId]!.text).toBe('你好世界')

    // 首次执行失败：尝试记 failed，节点仍保持运行等待重试
    emit('nodeSettled', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 1, attempt: 1, status: 'failed', error: '临时失败',
    })
    expect(state.visits[0]!.attempts[0]).toMatchObject({ attempt: 1, status: 'failed', error: '临时失败' })
    expect(state.status).toBe('running')
    expect(store.activeRun!.status).toBe('running')

    // 第二次尝试完成
    emit('nodeStart', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 1, attempt: 2, agentId: 'novel-writer',
    })
    emit('nodeSettled', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 1, attempt: 2, status: 'completed', handoffSummary: '完成摘要',
    })
    expect(state.status).toBe('completed')
    expect(state.visits[0]).toMatchObject({ status: 'completed', handoffSummary: '完成摘要' })
    expect(state.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])

    emit('transition', {
      runId: 'run-1', workflowId: 'wf-1', fromNodeId: promptId, toNodeId: reviewId, edgeId: 'e-1', when: 'always',
    })
    expect(store.activeRun!.currentNodeId).toBe(reviewId)
    expect(store.activeRun!.transitions).toEqual([expect.objectContaining({
      from: promptId, to: reviewId, edgeId: 'e-1', when: 'always',
    })])

    emit('nodeStart', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: reviewId, kind: 'decision', title: '审查节点 1',
      visit: 1, attempt: 1, agentId: 'novel-general',
    })
    emit('nodeSettled', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: reviewId, kind: 'decision', title: '审查节点 1',
      visit: 1, attempt: 1, status: 'completed', verdict: { pass: true, summary: '通过', defects: [], requiredFixes: [] },
    })
    expect(store.activeRun!.nodeStates[reviewId]).toMatchObject({ status: 'completed' })
    expect(store.activeRun!.nodeStates[reviewId]!.visits[0]!.verdict!.pass).toBe(true)

    api.runs.mockResolvedValueOnce({ runs: [makeRun({ runId: 'run-1', status: 'completed', finishedAt: 't' })] })
    emit('complete', {
      runId: 'run-1', workflowId: 'wf-1', status: 'completed', finishedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(store.activeRun!.status).toBe('completed')
    expect(store.activeRun!.currentNodeId).toBeUndefined()
    expect(store.activeRun!.finishedAt).toBe('2026-01-02T00:00:00.000Z')
    expect(mocks.notify).toHaveBeenCalledWith(C().app.name, C().workflow.ui.runCompleted)
    expect(aiMode.activeMode).toBeNull()
    expect(store.nodeProgress).toEqual({})
    await flush()
    expect(api.runs).toHaveBeenCalled()

    // 终态后迟到事件忽略
    const before = JSON.stringify(store.activeRun)
    emit('nodeStart', {
      runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 2, attempt: 1, agentId: 'novel-writer',
    })
    expect(JSON.stringify(store.activeRun)).toBe(before)
    emit('nodeProgress', { runId: 'run-1', nodeId: promptId, visit: 1, attempt: 1, textDelta: '迟到' })
    emit('nodeSettled', { runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1', visit: 2, attempt: 1, status: 'failed', error: '迟到' })
    emit('transition', { runId: 'run-1', workflowId: 'wf-1', fromNodeId: promptId, toNodeId: reviewId, when: 'always' })
    expect(JSON.stringify(store.activeRun)).toBe(before)
    expect(store.nodeProgress).toEqual({})

    cleanup()
    expect(unsubscribed.sort()).toEqual(['complete', 'nodeProgress', 'nodeSettled', 'nodeStart', 'transition'])
  })

  it('complete 失败/中止通知不同文案；settled aborted 标记节点/访问中止', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const run = makeRun({ nodeStates: {} })
    store.activeRun = run
    store.runs = [run]
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    // subscribe 内 selectNovel 同书 no-op，但保险起见重设活动运行
    store.activeRun = run
    store.runs = [run]
    const promptId = makeWorkflow().graph.entryNodeId!
    api.runs.mockResolvedValue({ runs: [makeRun({ nodeStates: {} })] })

    emit('nodeStart', { runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行', visit: 1, attempt: 1, agentId: 'novel-writer' })
    emit('nodeSettled', { runId: 'run-1', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行', visit: 1, attempt: 1, status: 'aborted', error: '中止' })
    expect(store.activeRun!.nodeStates[promptId]!.status).toBe('aborted')
    expect(store.activeRun!.nodeStates[promptId]!.visits[0]!.status).toBe('aborted')

    emit('complete', { runId: 'run-1', workflowId: 'wf-1', status: 'failed', terminalReason: '坏了' })
    expect(store.activeRun!.status).toBe('failed')
    expect(store.activeRun!.terminalReason).toBe('坏了')
    expect(mocks.notify).toHaveBeenLastCalledWith(C().app.name, C().workflow.ui.runFailed)

    const run2 = makeRun({ runId: 'run-2', nodeStates: {} })
    store.activeRun = run2
    store.runs = [run2]
    emit('complete', { runId: 'run-2', workflowId: 'wf-1', status: 'aborted', terminalReason: '中止' })
    expect(mocks.notify).toHaveBeenLastCalledWith(C().app.name, C().workflow.ui.runAborted)
    await flush()
    cleanup()
  })

  it('complete 失败/中止收口：在途节点、访问与尝试状态同步落终态', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    api.runs.mockResolvedValue({ runs: [] })
    const promptId = makeWorkflow().graph.entryNodeId!
    const makeRunningRun = (runId: string): WorkflowRun => makeRun({
      runId,
      nodeStates: {
        [promptId]: {
          nodeId: promptId, kind: 'prompt', title: '执行', status: 'running',
          visits: [{ visit: 1, status: 'running', startedAt: 't', attempts: [{ attempt: 1, status: 'running', startedAt: 't' }] }],
        },
      },
    })
    const failedRun = makeRunningRun('run-fail')
    store.activeRun = failedRun
    store.runs = [failedRun]
    emit('complete', { runId: 'run-fail', workflowId: 'wf-1', status: 'failed', terminalReason: '失败' })
    expect(store.activeRun!.nodeStates[promptId]!.status).toBe('failed')
    expect(store.activeRun!.nodeStates[promptId]!.visits[0]!.status).toBe('failed')
    expect(store.activeRun!.nodeStates[promptId]!.visits[0]!.attempts[0]!.status).toBe('failed')

    const abortedRun = makeRunningRun('run-abort')
    store.activeRun = abortedRun
    store.runs = [abortedRun]
    emit('complete', { runId: 'run-abort', workflowId: 'wf-1', status: 'aborted', terminalReason: '中止' })
    expect(store.activeRun!.nodeStates[promptId]!.status).toBe('aborted')
    expect(store.activeRun!.nodeStates[promptId]!.visits[0]!.status).toBe('aborted')
    expect(store.activeRun!.nodeStates[promptId]!.visits[0]!.attempts[0]!.status).toBe('aborted')
    await flush()
    cleanup()
  })

  it('currentRunForEvents：从 runs 定位事件对应运行并接管 activeRun，未命中时忽略', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    const target = makeRun({ runId: 'run-in-history', nodeStates: {}, currentNodeId: undefined })
    const other = makeRun({ runId: 'run-other' })
    store.activeRun = other
    store.runs = [target, other]
    emit('nodeStart', {
      runId: 'run-in-history', workflowId: 'wf-1', nodeId: 'p-1', kind: 'prompt', title: '执行',
      visit: 1, attempt: 1, agentId: 'novel-writer',
    })
    expect(store.activeRun?.runId).toBe('run-in-history')
    expect(store.activeRun?.currentNodeId).toBe('p-1')
    expect(store.activeRun?.nodeStates['p-1']).toMatchObject({ status: 'running' })

    store.activeRun = other
    store.runs = [other]
    const before = JSON.stringify(store.activeRun)
    emit('nodeStart', {
      runId: 'run-not-found', workflowId: 'wf-1', nodeId: 'p-ignored', kind: 'prompt', title: '执行',
      visit: 1, attempt: 1, agentId: 'novel-writer',
    })
    expect(JSON.stringify(store.activeRun)).toBe(before)
    cleanup()
  })

  it('nodeSettled 无既有尝试时兜底创建尝试并完成节点/访问结算', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    const run = makeRun({ runId: 'run-settled-fallback', nodeStates: {}, currentNodeId: undefined })
    store.activeRun = run
    store.runs = [run]
    const promptId = makeWorkflow().graph.entryNodeId!
    const verdict = { pass: true, summary: '通过', defects: [], requiredFixes: [] }
    emit('nodeSettled', {
      runId: 'run-settled-fallback', workflowId: 'wf-1', nodeId: promptId, kind: 'prompt', title: '执行节点 1',
      visit: 1, attempt: 2, status: 'completed', handoffSummary: '产物摘要', verdict,
    })
    const state = store.activeRun!.nodeStates[promptId]!
    expect(state.status).toBe('completed')
    const visit = state.visits[0]!
    expect(visit).toMatchObject({ visit: 1, status: 'completed', handoffSummary: '产物摘要' })
    expect(visit.verdict).toEqual(verdict)
    expect(visit.attempts).toEqual([
      expect.objectContaining({
        attempt: 2, status: 'completed', startedAt: expect.any(String), finishedAt: expect.any(String),
      }),
    ])
    cleanup()
  })

  it('当前 novel 不一致时事件忽略；切换后旧订阅清理', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflows('nv-1')
    const run = makeRun({ nodeStates: {} })
    store.activeRun = run
    store.runs = [run]
    const cleanup = store.subscribeWorkflowEvents('nv-1')
    // 通过 selectNovel 切换到另一本：store 中 currentNovelId 变 nv-2，旧 guarded 回调应忽略
    store.selectNovel('nv-2')
    emit('nodeStart', { runId: 'run-1', workflowId: 'wf-1', nodeId: 'p-1', kind: 'prompt', title: '执行', visit: 1, attempt: 1, agentId: 'novel-writer' })
    expect(store.activeRun).toBeNull()
    cleanup()
  })
})

describe('UI 状态辅助', () => {
  it('activeWorkflow/hasActiveRun/liveRun/runProgress 随活动运行与节点状态变化', () => {
    const store = useWorkflowStore()
    expect(store.activeWorkflow).toBeNull()
    expect(store.hasActiveRun).toBe(false)
    expect(store.liveRun).toBeNull()
    expect(store.runProgress).toEqual({ done: 0, total: 0, currentNodeId: null })
    const workflow = makeWorkflow()
    store.workflows = [workflow]
    const running = makeRun({
      status: 'running',
      currentNodeId: 'p-2',
      nodeStates: {
        'p-1': { nodeId: 'p-1', kind: 'prompt', title: '一', status: 'completed', visits: [] },
        'p-2': { nodeId: 'p-2', kind: 'decision', title: '二', status: 'running', visits: [] },
        'p-3': { nodeId: 'p-3', kind: 'prompt', title: '三', status: 'pending', visits: [] },
      },
    })
    store.activeRun = running
    expect(store.hasActiveRun).toBe(true)
    expect(store.liveRun).toEqual(running)
    expect(store.activeWorkflow).toEqual(workflow)
    expect(store.runProgress).toEqual({ done: 1, total: 3, currentNodeId: 'p-2' })
    store.activeRun = { ...running, workflowId: 'wf-missing' }
    expect(store.activeWorkflow).toBeNull()
    store.activeRun = { ...running, status: 'completed', currentNodeId: undefined }
    expect(store.hasActiveRun).toBe(false)
    expect(store.liveRun).toBeNull()
    expect(store.runProgress).toEqual({ done: 0, total: 0, currentNodeId: null })
  })

  it('togglePanel/setPanelOpen/findWorkflow/findRun/panelOpen 与 nodeProgress 截断', async () => {
    const store = useWorkflowStore()
    const workflow = makeWorkflow()
    const run = makeRun()
    store.workflows = [workflow]
    store.runs = [run]
    store.activeRun = run
    expect(store.findWorkflow('wf-1')).toEqual(workflow)
    expect(store.findWorkflow('nope')).toBeNull()
    expect(store.findRun('run-1')).toEqual(run)
    expect(store.findRun('nope')).toBeNull()
    store.togglePanel()
    expect(store.panelOpen).toBe(true)
    store.setPanelOpen(false)
    expect(store.panelOpen).toBe(false)

    const cleanup = store.subscribeWorkflowEvents('nv-1')
    store.activeRun = makeRun({ runId: 'run-long', nodeStates: {} })
    store.runs = [store.activeRun]
    emit('nodeStart', { runId: 'run-long', workflowId: 'wf-1', nodeId: 'p-1', kind: 'prompt', title: '执行', visit: 1, attempt: 1, agentId: 'novel-writer' })
    emit('nodeProgress', { runId: 'run-long', nodeId: 'p-1', visit: 1, attempt: 1, textDelta: 'x'.repeat(7000) })
    expect(store.nodeProgress['p-1']!.text.length).toBe(6000)
    emit('nodeProgress', { runId: 'run-long', nodeId: 'p-1', visit: 1, attempt: 1, reasoningDelta: 'y'.repeat(2500) })
    expect(store.nodeProgress['p-1']!.reasoning.length).toBe(2000)
    cleanup()
  })
})
