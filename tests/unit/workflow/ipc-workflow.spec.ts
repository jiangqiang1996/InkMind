// 工作流 IPC 层：频道注册、同书归属/工作空间守卫、参数校验与命令总线转发
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import type { WorkflowDefinition } from '../../../src/shared/types/workflow.js'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, data: unknown) => Promise<unknown>>(),
  getWorkspaceRoot: vi.fn(async () => '/ws' as string | null),
  getAppConfigPath: vi.fn(() => '/cfg/app.json'),
  getNovelRecord: vi.fn(async () => ({ id: 'nv-1', name: '测试', path: '/ws/nv-1', kind: 'novel' })),
  isWorkflowStartInProgress: vi.fn(() => false),
  requireInkmindDir: vi.fn(async () => '/ws/.inkmind'),
  writeLog: vi.fn(),
  listWorkflows: vi.fn(),
  createWorkflow: vi.fn(),
  updateWorkflow: vi.fn(),
  deleteWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
  assertWorkflowAgentsRegistered: vi.fn(async () => undefined),
  hasActiveWorkflowRun: vi.fn(() => false),
  hasActiveWorkflowRunForWorkflow: vi.fn(() => false),
  startWorkflow: vi.fn(),
  abortWorkflow: vi.fn(),
  ensureWorkflowStartAllowed: vi.fn(async () => undefined),
  listWorkflowRunsWithLive: vi.fn(),
  getWorkflowRunDetail: vi.fn(),
  getWorkflowAttemptDetail: vi.fn(),
  listNodeTemplates: vi.fn(),
  saveNodeTemplate: vi.fn(),
  deleteNodeTemplate: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, data: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, handler)
    },
  },
}))
vi.mock('../../../src/main/ipc/workspace-dir.js', () => ({ requireInkmindDir: h.requireInkmindDir }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: h.getWorkspaceRoot, getAppConfigPath: h.getAppConfigPath }))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({ getNovelRecord: h.getNovelRecord }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))
vi.mock('../../../src/main/workflow/definition-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/workflow/definition-store.js')>()
  return {
    // 描述校验是纯函数：用真实实现，避免测试里再抄一份规则
    validateDescription: actual.validateDescription,
    listWorkflows: h.listWorkflows,
    createWorkflow: h.createWorkflow,
    updateWorkflow: h.updateWorkflow,
    deleteWorkflow: h.deleteWorkflow,
    getWorkflow: h.getWorkflow,
    assertWorkflowAgentsRegistered: h.assertWorkflowAgentsRegistered,
  }
})
vi.mock('../../../src/main/workflow/run-registry.js', () => ({
  hasActiveWorkflowRun: h.hasActiveWorkflowRun,
  hasActiveWorkflowRunForWorkflow: h.hasActiveWorkflowRunForWorkflow,
  isWorkflowStartInProgress: h.isWorkflowStartInProgress,
}))
vi.mock('../../../src/main/workflow/node-template-store.js', () => ({
  listNodeTemplates: h.listNodeTemplates,
  saveNodeTemplate: h.saveNodeTemplate,
  deleteNodeTemplate: h.deleteNodeTemplate,
}))
vi.mock('../../../src/main/workflow/command-bus.js', () => ({
  startWorkflow: h.startWorkflow,
  abortWorkflow: h.abortWorkflow,
  ensureWorkflowStartAllowed: h.ensureWorkflowStartAllowed,
  listWorkflowRunsWithLive: h.listWorkflowRunsWithLive,
  getWorkflowRunDetail: h.getWorkflowRunDetail,
  getWorkflowAttemptDetail: h.getWorkflowAttemptDetail,
}))

import { registerWorkflowIpc } from '../../../src/main/ipc/workflow.js'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { starterWorkflowGraph } from '../../../src/shared/workflow/graph.js'

const NOVEL_CWDS: Record<string, string> = {
  'nv-1': '/ws/nv-1',
  'nv-2': '/ws/nv-2',
  [C().globalAssistant.sessionId]: '/ws/global',
}
const windowManager = {
  getNovelCwd: (novelId: string) => NOVEL_CWDS[novelId] ?? null,
  getNovelIdByWebContents: (sender: { novelId?: string } | null | undefined) => sender?.novelId ?? null,
} as unknown as WindowManager

const eventOf = (novelId?: string) => ({ sender: novelId ? { novelId } : {} })

function handler(channel: string) {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`missing handler ${channel}`)
  return fn
}

const workflow: WorkflowDefinition = {
  schemaVersion: 2,
  id: 'wf-1',
  novelId: 'nv-1',
  name: '测试工作流',
  graph: starterWorkflowGraph(),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  h.handlers.clear()
  h.getWorkspaceRoot.mockResolvedValue('/ws')
  h.requireInkmindDir.mockResolvedValue('/ws/.inkmind')
  h.hasActiveWorkflowRun.mockReturnValue(false)
  h.hasActiveWorkflowRunForWorkflow.mockReturnValue(false)
  h.isWorkflowStartInProgress.mockReturnValue(false)
  h.startWorkflow.mockResolvedValue({ runId: 'run-1', handle: {} })
  h.abortWorkflow.mockResolvedValue(true)
  registerWorkflowIpc(windowManager)
})

describe('registerWorkflowIpc 注册与通用守卫', () => {
  it('注册 12 个画布/运行/节点模板 IPC 处理器且频道常量与契约一致', () => {
    expect([...h.handlers.keys()].sort()).toEqual([
      C().ipcChannels.WORKFLOW_ABORT,
      C().ipcChannels.WORKFLOW_ATTEMPT,
      C().ipcChannels.WORKFLOW_CREATE,
      C().ipcChannels.WORKFLOW_DELETE,
      C().ipcChannels.WORKFLOW_LIST,
      C().ipcChannels.WORKFLOW_NODE_TEMPLATES_DELETE,
      C().ipcChannels.WORKFLOW_NODE_TEMPLATES_LIST,
      C().ipcChannels.WORKFLOW_NODE_TEMPLATES_SAVE,
      C().ipcChannels.WORKFLOW_RUN,
      C().ipcChannels.WORKFLOW_RUNS_LIST,
      C().ipcChannels.WORKFLOW_RUN_DETAIL,
      C().ipcChannels.WORKFLOW_UPDATE,
    ].sort())
  })

  it('requireNovelContext：参数记录/归属窗口/跨书拒绝/全局会话拒绝/工作空间未就绪', async () => {
    const list = handler(C().ipcChannels.WORKFLOW_LIST)
    await expect(list(eventOf('nv-1'), 'bad')).rejects.toThrow('工作流查询参数无效')
    await expect(list(eventOf(), {})).rejects.toThrow('小说窗口未打开')
    await expect(list(eventOf('nv-1'), { novelId: 'nv-unknown' })).rejects.toThrow('小说窗口未打开')
    await expect(list(eventOf('nv-1'), { novelId: 'nv-2' })).rejects.toThrow('无权操作其它小说')
    await expect(list(eventOf(), { novelId: C().globalAssistant.sessionId })).rejects.toThrow('工作流只能在小说的文件域内操作')
    h.getWorkspaceRoot.mockResolvedValueOnce(null)
    await expect(list(eventOf('nv-1'), {})).rejects.toThrow(C().uiMessages.workspaceNotReady)
    // 显式 novelId（列表窗/无 sender 归属）放行
    h.listWorkflows.mockResolvedValueOnce([workflow])
    await expect(list(eventOf(), { novelId: 'nv-1' })).resolves.toEqual({ workflows: [workflow] })
    expect(h.listWorkflows).toHaveBeenCalledWith('/ws/nv-1', 'nv-1')
  })
})

describe('定义 CRUD 处理器', () => {
  it('CREATE：必填名称与描述校验，成功回传新定义', async () => {
    const create = handler(C().ipcChannels.WORKFLOW_CREATE)
    await expect(create(eventOf('nv-1'), {})).rejects.toThrow('工作流名称无效')
    await expect(create(eventOf('nv-1'), { name: '   ' })).rejects.toThrow('工作流名称无效')
    await expect(create(eventOf('nv-1'), { name: 'x'.repeat(C().workflow.nameMaxLength + 1) })).rejects.toThrow('工作流名称无效')
    await expect(create(eventOf('nv-1'), { name: 'ok', description: 'x'.repeat(C().workflow.descriptionMaxLength + 1) }))
      .rejects.toThrow('工作流描述无效')
    h.createWorkflow.mockResolvedValueOnce(workflow)
    await expect(create(eventOf('nv-1'), { name: ' 新流 ', description: '描述' })).resolves.toEqual({ workflow })
    expect(h.createWorkflow).toHaveBeenCalledWith('/ws/nv-1', { novelId: 'nv-1', name: '新流', projectKind: 'novel', agentDir: '/ws/.inkmind', description: '描述' })

    h.createWorkflow.mockResolvedValueOnce(workflow)
    await create(eventOf('nv-1'), { name: '无描述' })
    expect(h.createWorkflow).toHaveBeenLastCalledWith('/ws/nv-1', { novelId: 'nv-1', name: '无描述', projectKind: 'novel', agentDir: '/ws/.inkmind' })
  })

  it('CREATE：templateId 空白/含 NUL 拒绝，合法值去空白后透传', async () => {
    const create = handler(C().ipcChannels.WORKFLOW_CREATE)
    await expect(create(eventOf('nv-1'), { name: '模板流', templateId: 42 })).rejects.toThrow('工作流模板无效')
    await expect(create(eventOf('nv-1'), { name: '模板流', templateId: '   ' })).rejects.toThrow('工作流模板无效')
    await expect(create(eventOf('nv-1'), { name: '模板流', templateId: 'novel-short\0' })).rejects.toThrow('工作流模板无效')
    h.createWorkflow.mockResolvedValueOnce(workflow)
    await create(eventOf('nv-1'), { name: '模板流', templateId: ' novel-short ' })
    expect(h.createWorkflow).toHaveBeenLastCalledWith('/ws/nv-1', expect.objectContaining({ templateId: 'novel-short' }))
  })

  it('UPDATE：名称/描述/图/视口更新；运行中拒绝改图；非法图/未注册代理拒绝', async () => {
    const update = handler(C().ipcChannels.WORKFLOW_UPDATE)
    await expect(update(eventOf('nv-1'), { workflowId: '../bad' })).rejects.toThrow('工作流 ID 无效')
    h.hasActiveWorkflowRunForWorkflow.mockReturnValueOnce(true)
    await expect(update(eventOf('nv-1'), { workflowId: 'wf-1', graph: workflow.graph }))
      .rejects.toThrow('该工作流正在运行，请先中止运行再修改工作流定义')
    await expect(update(eventOf('nv-1'), { workflowId: 'wf-1', graph: { nodes: [], edges: [], entryNodeId: '' } }))
      .rejects.toThrow('工作流至少需要一个节点')
    h.assertWorkflowAgentsRegistered.mockRejectedValueOnce(new Error('未注册代理'))
    await expect(update(eventOf('nv-1'), { workflowId: 'wf-1', graph: workflow.graph })).rejects.toThrow('未注册代理')
    expect(h.assertWorkflowAgentsRegistered).toHaveBeenCalledWith('/ws/.inkmind', expect.objectContaining({ entryNodeId: workflow.graph.entryNodeId }), 'novel')

    h.updateWorkflow.mockResolvedValueOnce(workflow)
    const parameters = [{ key: 'topic', label: '选题', required: true }]
    await expect(update(eventOf('nv-1'), {
      workflowId: 'wf-1', name: ' 改名 ', description: '新描述', graph: workflow.graph, parameters, viewport: { x: 1, y: 2, zoom: 1 },
    })).resolves.toEqual({ workflow })
    expect(h.updateWorkflow).toHaveBeenCalledWith('/ws/nv-1', {
      novelId: 'nv-1', workflowId: 'wf-1', name: '改名', description: '新描述', graph: workflow.graph, parameters, viewport: { x: 1, y: 2, zoom: 1 },
    })

    h.updateWorkflow.mockResolvedValueOnce(workflow)
    await update(eventOf('nv-1'), { workflowId: 'wf-1' })
    expect(h.updateWorkflow).toHaveBeenLastCalledWith('/ws/nv-1', { novelId: 'nv-1', workflowId: 'wf-1' })
  })

  it('DELETE：运行中拒绝；成功记日志；不存在 false 不记成功日志', async () => {
    const del = handler(C().ipcChannels.WORKFLOW_DELETE)
    h.hasActiveWorkflowRunForWorkflow.mockReturnValueOnce(true)
    await expect(del(eventOf('nv-1'), { workflowId: 'wf-1' })).rejects.toThrow('该工作流正在运行，请先中止运行再删除')
    h.deleteWorkflow.mockResolvedValueOnce(true)
    await expect(del(eventOf('nv-1'), { workflowId: 'wf-1' })).resolves.toEqual({ deleted: true })
    expect(h.writeLog).toHaveBeenCalledWith('info', 'workflow', 'workflow_deleted novel=nv-1 workflow=wf-1')
    h.writeLog.mockClear()
    h.deleteWorkflow.mockResolvedValueOnce(false)
    await expect(del(eventOf('nv-1'), { workflowId: 'wf-missing' })).resolves.toEqual({ deleted: false })
    expect(h.writeLog).not.toHaveBeenCalled()
    await expect(del(eventOf('nv-1'), { workflowId: '../x' })).rejects.toThrow('工作流 ID 无效')
  })
})

describe('运行与历史处理器', () => {
  it('RUN：输入形状/互斥/启动前校验/定义缺失/成功受理', async () => {
    const run = handler(C().ipcChannels.WORKFLOW_RUN)
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', input: 1 })).rejects.toThrow('任务输入无效')
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', input: 'x'.repeat(C().workflow.inputMaxLength + 1) }))
      .rejects.toThrow('任务输入无效')
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', input: 'a\0b' })).rejects.toThrow('任务输入无效')
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', params: [] })).rejects.toThrow('运行参数格式无效')
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', params: { topic: 1 } })).rejects.toThrow('运行参数值无效')
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', params: { topic: 'x'.repeat(C().workflow.parameterValueMaxLength + 1) } }))
      .rejects.toThrow('运行参数值无效')

    h.hasActiveWorkflowRun.mockReturnValueOnce(true)
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1' })).rejects.toThrow(C().workflow.ui.activeRunHint)

    h.ensureWorkflowStartAllowed.mockRejectedValueOnce(new Error('正在导入'))
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1' })).rejects.toThrow('正在导入')

    h.getWorkflow.mockResolvedValueOnce(null)
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1' })).rejects.toThrow(C().workflow.ui.notFound)

    h.getWorkflow.mockResolvedValueOnce(workflow)
    await expect(run(eventOf('nv-1'), { workflowId: 'wf-1', input: '写第一章' })).resolves.toEqual({ runId: 'run-1', accepted: true })
    expect(h.startWorkflow).toHaveBeenCalledWith(
      { windowManager, cwd: '/ws/nv-1', novelId: 'nv-1', projectKind: 'novel', agentDir: '/ws/.inkmind' },
      { workflowId: 'wf-1', input: '写第一章' },
    )
    h.getWorkflow.mockResolvedValueOnce(workflow)
    await run(eventOf('nv-1'), { workflowId: 'wf-1' })
    expect(h.startWorkflow).toHaveBeenLastCalledWith(expect.anything(), { workflowId: 'wf-1' })

    h.getWorkflow.mockResolvedValueOnce(workflow)
    await run(eventOf('nv-1'), { workflowId: 'wf-1', params: { topic: '雨夜剑客' } })
    expect(h.startWorkflow).toHaveBeenLastCalledWith(expect.anything(), { workflowId: 'wf-1', params: { topic: '雨夜剑客' } })
  })

  it('节点模板：列表/保存/删除都经工作空间 .inkmind，参数形状校验', async () => {
    const list = handler(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_LIST)
    h.listNodeTemplates.mockResolvedValueOnce([])
    await expect(list(eventOf('nv-1'), {})).resolves.toEqual({ templates: [] })
    expect(h.listNodeTemplates).toHaveBeenCalledWith('/ws/.inkmind')

    const save = handler(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_SAVE)
    await expect(save(eventOf('nv-1'), 'bad')).rejects.toThrow('节点模板保存参数无效')
    const template = { id: 'nt-1', label: '模板' }
    h.saveNodeTemplate.mockResolvedValueOnce(template)
    const node = workflow.graph.nodes[0]!
    await expect(save(eventOf('nv-1'), { projectKind: 'novel', label: '模板', node })).resolves.toEqual({ template })
    expect(h.saveNodeTemplate).toHaveBeenCalledWith('/ws/.inkmind', {
      projectKind: 'novel', label: '模板', description: undefined, node,
    })

    const remove = handler(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_DELETE)
    await expect(remove(eventOf('nv-1'), { id: '../bad' })).rejects.toThrow('节点模板 ID 无效')
    h.deleteNodeTemplate.mockResolvedValueOnce(true)
    await expect(remove(eventOf('nv-1'), { id: 'nt-1' })).resolves.toEqual({ deleted: true })
    expect(h.deleteNodeTemplate).toHaveBeenCalledWith('/ws/.inkmind', 'nt-1')
  })

  it('ABORT / RUNS_LIST / RUN_DETAIL / ATTEMPT：校验参数并转发', async () => {
    const abort = handler(C().ipcChannels.WORKFLOW_ABORT)
    await expect(abort(eventOf('nv-1'), { runId: '../bad' })).rejects.toThrow('运行 ID 无效')
    await expect(abort(eventOf('nv-1'), { runId: 'run-1' })).resolves.toEqual({ aborted: true })
    expect(h.abortWorkflow).toHaveBeenCalledWith({ novelId: 'nv-1' }, 'run-1')

    const runs = handler(C().ipcChannels.WORKFLOW_RUNS_LIST)
    h.listWorkflowRunsWithLive.mockResolvedValueOnce([])
    await expect(runs(eventOf('nv-1'), {})).resolves.toEqual({ runs: [] })
    expect(h.listWorkflowRunsWithLive).toHaveBeenCalledWith('/ws/nv-1', 'nv-1')

    const detail = handler(C().ipcChannels.WORKFLOW_RUN_DETAIL)
    await expect(detail(eventOf('nv-1'), { runId: '../bad' })).rejects.toThrow('运行 ID 无效')
    h.getWorkflowRunDetail.mockResolvedValueOnce(null)
    await expect(detail(eventOf('nv-1'), { runId: 'run-1' })).resolves.toEqual({ run: null })

    const attempt = handler(C().ipcChannels.WORKFLOW_ATTEMPT)
    for (const bad of [
      { runId: 'run-1', nodeId: 'p-1', visit: 0, attempt: 1 },
      { runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: '1' },
      { runId: 'run-1', nodeId: 'p-1', visit: 1.5, attempt: 1 },
      { runId: 'run-1', nodeId: '../x', visit: 1, attempt: 1 },
    ]) {
      await expect(attempt(eventOf('nv-1'), bad)).rejects.toThrow()
    }
    h.getWorkflowAttemptDetail.mockResolvedValueOnce(null)
    await expect(attempt(eventOf('nv-1'), { runId: 'run-1', nodeId: 'p-1', visit: 2, attempt: 3 })).resolves.toEqual({ attempt: null })
    expect(h.getWorkflowAttemptDetail).toHaveBeenCalledWith('/ws/nv-1', 'run-1', 'p-1', 2, 3)
  })
})
