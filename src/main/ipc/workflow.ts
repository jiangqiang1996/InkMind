// 工作流 IPC 处理器（画布定义 + 运行 + 运行记录）
import { ipcMain } from 'electron'
import { C } from '../../shared/app-config.js'
import type { WindowManager } from '../window-manager.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import { resolveProjectKind } from '../fs/project-kind.js'
import { requireInkmindDir } from './workspace-dir.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { requireRecord, requireSafeId } from './validation.js'
import { writeLog } from '../logger.js'
import {
  assertWorkflowAgentsRegistered,
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  listWorkflows,
  updateWorkflow,
} from '../workflow/definition-store.js'
import { parseWorkflowGraph } from '../../shared/workflow/graph.js'
import { deleteNodeTemplate, listNodeTemplates, saveNodeTemplate } from '../workflow/node-template-store.js'
import { hasActiveWorkflowRun, hasActiveWorkflowRunForWorkflow, isWorkflowStartInProgress } from '../workflow/run-registry.js'
import {
  abortWorkflow,
  ensureWorkflowStartAllowed,
  getWorkflowAttemptDetail,
  getWorkflowRunDetail,
  listWorkflowRunsWithLive,
  startWorkflow,
} from '../workflow/command-bus.js'
import type {
  WorkflowAbortResponse,
  WorkflowAttemptResponse,
  WorkflowCreateResponse,
  WorkflowDeleteResponse,
  WorkflowListResponse,
  WorkflowNodeTemplateDeleteResponse,
  WorkflowNodeTemplateListResponse,
  WorkflowNodeTemplateSaveResponse,
  WorkflowRunDetailResponse,
  WorkflowRunResponse,
  WorkflowRunsListResponse,
  WorkflowUpdateResponse,
} from '../../shared/types/workflow.js'

async function requireNovelContext(
  windowManager: WindowManager,
  event: Electron.IpcMainInvokeEvent | null | undefined,
  requestedNovelId: unknown,
): Promise<{ novelId: string; cwd: string; projectKind: WorkKind }> {
  let novelId: string | null = null
  if (requestedNovelId !== undefined && requestedNovelId !== null) {
    if (typeof requestedNovelId !== 'string' || !requestedNovelId || !windowManager.getNovelCwd(requestedNovelId)) {
      throw new Error('小说窗口未打开')
    }
    novelId = requestedNovelId
  } else if (event?.sender) {
    novelId = windowManager.getNovelIdByWebContents(event.sender)
  }
  if (!novelId) throw new Error('小说窗口未打开')
  const senderNovelId = event?.sender ? windowManager.getNovelIdByWebContents(event.sender) : null
  if (senderNovelId && senderNovelId !== novelId) throw new Error('无权操作其它小说')
  if (novelId === C().globalAssistant.sessionId) throw new Error('工作流只能在小说的文件域内操作')
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const cwd = windowManager.getNovelCwd(novelId)
  if (!cwd) throw new Error('小说窗口未打开')
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  return { novelId, cwd, projectKind: resolveProjectKind(record, cwd) }
}

function optionalName(value: unknown, required = false): string | undefined {
  if (value === undefined) {
    if (required) throw new Error('工作流名称无效')
    return undefined
  }
  if (typeof value !== 'string' || !value.trim() || value.length > C().workflow.nameMaxLength || value.includes('\0')) {
    throw new Error('工作流名称无效')
  }
  return value.trim()
}

function optionalDescription(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > C().workflow.descriptionMaxLength || value.includes('\0')) {
    throw new Error('工作流描述无效')
  }
  return value
}

/** 运行参数只做形状/长度守卫；键与必填由 command-bus 对照工作流参数定义裁决 */
function optionalRunParams(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('运行参数格式无效')
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > C().workflow.parameterKeyMaxLength) throw new Error('运行参数名无效')
    if (typeof item !== 'string' || item.length > C().workflow.parameterValueMaxLength || item.includes('\0')) {
      throw new Error('运行参数值无效')
    }
    out[key] = item
  }
  return out
}

export function registerWorkflowIpc(windowManager: WindowManager): void {
  ipcMain.handle(C().ipcChannels.WORKFLOW_LIST, async (event, data: unknown): Promise<WorkflowListResponse> => {
    const input = requireRecord(data, '工作流查询参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    return { workflows: await listWorkflows(cwd, novelId) }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_CREATE, async (event, data: unknown): Promise<WorkflowCreateResponse> => {
    const input = requireRecord(data, '工作流创建参数无效')
    const { novelId, cwd, projectKind } = await requireNovelContext(windowManager, event, input.novelId)
    const name = optionalName(input.name, true)!
    const description = optionalDescription(input.description)
    let templateId: string | undefined
    if (input.templateId !== undefined) {
      if (typeof input.templateId !== 'string' || !input.templateId.trim() || input.templateId.includes('\0')) {
        throw new Error('工作流模板无效')
      }
      templateId = input.templateId.trim()
    }
    const workflow = await createWorkflow(cwd, {
      novelId,
      name,
      projectKind,
      agentDir: await requireInkmindDir(),
      ...(description !== undefined ? { description } : {}),
      ...(templateId !== undefined ? { templateId } : {}),
    })
    return { workflow }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_UPDATE, async (event, data: unknown): Promise<WorkflowUpdateResponse> => {
    const input = requireRecord(data, '工作流更新参数无效')
    const { novelId, cwd, projectKind } = await requireNovelContext(windowManager, event, input.novelId)
    const workflowId = requireSafeId(input.workflowId, '工作流 ID 无效')
    const name = optionalName(input.name)
    const description = optionalDescription(input.description)
    if (hasActiveWorkflowRunForWorkflow(novelId, workflowId) || isWorkflowStartInProgress(novelId)) {
      throw new Error('该工作流正在运行，请先中止运行再修改工作流定义')
    }
    if (input.graph !== undefined) {
      const parsed = parseWorkflowGraph(input.graph)
      if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流图无效')
      await assertWorkflowAgentsRegistered(await requireInkmindDir(), parsed.graph, projectKind)
    }
    const workflow = await updateWorkflow(cwd, {
      novelId,
      workflowId,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(input.graph !== undefined ? { graph: input.graph } : {}),
      ...(input.parameters !== undefined ? { parameters: input.parameters } : {}),
      ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
    })
    return { workflow }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_DELETE, async (event, data: unknown): Promise<WorkflowDeleteResponse> => {
    const input = requireRecord(data, '工作流删除参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const workflowId = requireSafeId(input.workflowId, '工作流 ID 无效')
    if (hasActiveWorkflowRunForWorkflow(novelId, workflowId) || isWorkflowStartInProgress(novelId)) throw new Error('该工作流正在运行，请先中止运行再删除')
    const deleted = await deleteWorkflow(cwd, novelId, workflowId)
    if (deleted) writeLog('info', 'workflow', `workflow_deleted novel=${novelId} workflow=${workflowId}`)
    return { deleted }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_RUN, async (event, data: unknown): Promise<WorkflowRunResponse> => {
    const input = requireRecord(data, '工作流运行参数无效')
    const { novelId, cwd, projectKind } = await requireNovelContext(windowManager, event, input.novelId)
    const workflowId = requireSafeId(input.workflowId, '工作流 ID 无效')
    if (input.input !== undefined && typeof input.input !== 'string') throw new Error('任务输入无效')
    if (typeof input.input === 'string' && (input.input.length > C().workflow.inputMaxLength || input.input.includes('\0'))) {
      throw new Error('任务输入无效')
    }
    const params = optionalRunParams(input.params)
    if (await hasActiveWorkflowRun(novelId)) throw new Error(C().workflow.ui.activeRunHint)
    await ensureWorkflowStartAllowed(novelId)
    const workflow = await getWorkflow(cwd, novelId, workflowId)
    if (!workflow) throw new Error(C().workflow.ui.notFound)
    const { runId } = await startWorkflow(
      { windowManager, cwd, novelId, projectKind, agentDir: await requireInkmindDir() },
      { workflowId, ...(input.input !== undefined ? { input: input.input } : {}), ...(params !== undefined ? { params } : {}) },
    )
    return { runId, accepted: true }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_ABORT, async (event, data: unknown): Promise<WorkflowAbortResponse> => {
    const input = requireRecord(data, '工作流中止参数无效')
    const { novelId } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    return { aborted: await abortWorkflow({ novelId }, runId) }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_RUNS_LIST, async (event, data: unknown): Promise<WorkflowRunsListResponse> => {
    const input = requireRecord(data, '运行历史参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    return { runs: await listWorkflowRunsWithLive(cwd, novelId) }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_RUN_DETAIL, async (event, data: unknown): Promise<WorkflowRunDetailResponse> => {
    const input = requireRecord(data, '运行详情参数无效')
    const { novelId, cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    return { run: await getWorkflowRunDetail(cwd, novelId, runId) }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_ATTEMPT, async (event, data: unknown): Promise<WorkflowAttemptResponse> => {
    const input = requireRecord(data, '节点尝试详情参数无效')
    const { cwd } = await requireNovelContext(windowManager, event, input.novelId)
    const runId = requireSafeId(input.runId, '运行 ID 无效')
    const nodeId = requireSafeId(input.nodeId, '节点 ID 无效')
    const visit = input.visit
    const attempt = input.attempt
    if (typeof visit !== 'number' || !Number.isInteger(visit) || visit < 1 || typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) {
      throw new Error('尝试定位参数无效')
    }
    return { attempt: await getWorkflowAttemptDetail(cwd, runId, nodeId, visit, attempt) }
  })

  // ── 自定义节点模板（工作空间级节点库扩展） ──────────────────────
  ipcMain.handle(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_LIST, async (event, data: unknown): Promise<WorkflowNodeTemplateListResponse> => {
    const input = data === undefined || data === null ? {} : requireRecord(data, '节点模板查询参数无效')
    await requireNovelContext(windowManager, event, input.novelId)
    return { templates: await listNodeTemplates(await requireInkmindDir()) }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_SAVE, async (event, data: unknown): Promise<WorkflowNodeTemplateSaveResponse> => {
    const input = requireRecord(data, '节点模板保存参数无效')
    await requireNovelContext(windowManager, event, input.novelId)
    const template = await saveNodeTemplate(await requireInkmindDir(), {
      projectKind: input.projectKind,
      label: input.label,
      description: input.description,
      node: input.node,
    })
    writeLog('info', 'workflow', `node_template_saved id=${template.id} kind=${template.kind}`)
    return { template }
  })

  ipcMain.handle(C().ipcChannels.WORKFLOW_NODE_TEMPLATES_DELETE, async (event, data: unknown): Promise<WorkflowNodeTemplateDeleteResponse> => {
    const input = requireRecord(data, '节点模板删除参数无效')
    await requireNovelContext(windowManager, event, input.novelId)
    const id = requireSafeId(input.id, '节点模板 ID 无效')
    return { deleted: await deleteNodeTemplate(await requireInkmindDir(), id) }
  })
}
