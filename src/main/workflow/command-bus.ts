// 工作流命令总线（IPC / 启动恢复 / 外部工具共用的单一入口）
import { join } from 'node:path'
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { describeError } from '../../shared/error-text.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WorkflowRun } from '../../shared/types/workflow.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { parseWorkflowGraph } from '../../shared/workflow/graph.js'
import { resolveWorkflowParameterValues } from '../../shared/workflow/parameters.js'
import { isImportBusy } from '../agent/import-staging.js'
import { writeLog } from '../logger.js'
import { requireSafeId } from '../ipc/validation.js'
import { readRun, readGraphSnapshot, writeGraphSnapshot, writeRun, newWorkflowRunId, pruneOldRuns, listRuns, readAttemptDetail, appendWorkflowEvent } from './run-store.js'
import {
  activeWorkflowEntry,
  allActiveWorkflowRuns,
  endWorkflowStart,
  hasActiveWorkflowRun,
  tryBeginWorkflowStart,
  type ActiveWorkflowEntry,
} from './run-registry.js'
import { WorkflowEngine, createFreshRun } from './engine.js'
import { assertWorkflowAgentsRegistered, getWorkflow } from './definition-store.js'
import { isTerminalWorkflowRunStatus } from '../../shared/types/workflow.js'

/** 启动前置条件暂时不满足（导入中/同书已有运行/正在受理）：运行保持可恢复，启动恢复不得将其判为失败 */
export class WorkflowStartBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowStartBlockedError'
  }
}

// 同书启动/恢复受理锁：覆盖「检查 → 写快照 → 引擎登记」的异步窗口，防止并发启动或恢复两条运行
async function withWorkflowStartLock<T>(novelId: string, task: () => Promise<T>): Promise<T> {
  if (!tryBeginWorkflowStart(novelId)) throw new WorkflowStartBlockedError(C().workflow.ui.activeRunHint)
  try {
    return await task()
  } finally {
    endWorkflowStart(novelId)
  }
}

export interface WorkflowCommandContext {
  windowManager: WindowManager
  cwd: string
  novelId: string
  projectKind: WorkKind
  agentDir: string
}

export async function ensureWorkflowStartAllowed(novelId: string): Promise<void> {
  if (await isImportBusy(novelId)) throw new WorkflowStartBlockedError('该小说正在导入，导入完成后再启动工作流')
  if (hasActiveWorkflowRun(novelId)) throw new WorkflowStartBlockedError(C().workflow.ui.activeRunHint)
}

function validateRunInput(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > C().workflow.inputMaxLength || value.includes('\0')) throw new Error('任务输入无效')
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export async function startWorkflow(
  context: WorkflowCommandContext,
  input: { workflowId: string; input?: unknown; params?: unknown },
): Promise<{ runId: string; handle: ActiveWorkflowEntry }> {
  return withWorkflowStartLock(context.novelId, async () => {
    const workflowId = requireSafeId(input.workflowId, '工作流 ID 无效')
    const runInput = validateRunInput(input.input)
    await ensureWorkflowStartAllowed(context.novelId)
    const workflow = await getWorkflow(context.cwd, context.novelId, workflowId)
    if (!workflow) throw new Error(C().workflow.ui.notFound)
    const parsed = parseWorkflowGraph(workflow.graph)
    if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流图无效')
    await assertWorkflowAgentsRegistered(context.agentDir, parsed.graph, context.projectKind)
    const params = resolveWorkflowParameterValues(workflow.parameters, input.params)
    const runId = newWorkflowRunId()
    const run = createFreshRun({
      runId,
      workflowId: workflow.id,
      novelId: context.novelId,
      workflowName: workflow.name,
      graph: parsed.graph,
      ...(runInput !== undefined ? { input: runInput } : {}),
      ...(params !== undefined ? { params } : {}),
    })
    await writeGraphSnapshot(context.cwd, runId, parsed.graph)
    await writeRun(context.cwd, run)
    const handle = WorkflowEngine.start({
      windowManager: context.windowManager,
      cwd: context.cwd,
      novelId: context.novelId,
      agentDir: context.agentDir,
      run,
      graph: parsed.graph,
      fresh: true,
      projectKind: context.projectKind,
    })
    void pruneOldRuns(context.cwd).catch(error => writeLog('warn', 'workflow', `prune_old_runs_failed detail=${describeError(error)}`))
    writeLog('info', 'workflow', `workflow_started novel=${context.novelId} workflow=${workflowId} run=${runId}`)
    return { runId, handle }
  })
}

export async function abortWorkflow(context: { novelId: string }, runId: string): Promise<boolean> {
  requireSafeId(runId, '运行 ID 无效')
  const entry = activeWorkflowEntry(context.novelId, runId)
  let aborted = false
  if (entry && !entry.isFinished()) {
    entry.abort()
    const timeoutMs = Math.max(1, C().workflow.abortTimeoutMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = (): boolean => true
    const finished = await Promise.race([
      entry.settled.then(settled, settled),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
    if (!finished) writeLog('warn', 'workflow', `workflow_abort_timeout novel=${context.novelId} run=${runId} timeoutMs=${timeoutMs}`)
    aborted = true
  }
  writeLog('info', 'workflow', `workflow_abort novel=${context.novelId} run=${runId} accepted=${aborted}`)
  return aborted
}

/** 启动恢复：读取检查点并以全新会话继续当前节点 */
export async function resumeWorkflow(context: WorkflowCommandContext, runId: string): Promise<ActiveWorkflowEntry | null> {
  requireSafeId(runId, '运行 ID 无效')
  return withWorkflowStartLock(context.novelId, async () => {
    await ensureWorkflowStartAllowed(context.novelId)
    const run = await readRun(context.cwd, context.novelId, runId)
    if (!run || isTerminalWorkflowRunStatus(run.status)) return null
    const snapshot = await readGraphSnapshot(context.cwd, runId)
    if (!snapshot) {
      const failed: WorkflowRun = {
        ...run, status: 'failed', finishedAt: new Date().toISOString(),
        terminalReason: '运行图快照缺失，无法恢复', currentNodeId: undefined,
      }
      await writeRun(context.cwd, failed)
      return null
    }
    const parsed = parseWorkflowGraph(snapshot)
    if (!parsed.graph) {
      const failed: WorkflowRun = {
        ...run, status: 'failed', finishedAt: new Date().toISOString(),
        terminalReason: `运行图快照无效：${parsed.errors[0] ?? ''}`, currentNodeId: undefined,
      }
      await writeRun(context.cwd, failed)
      return null
    }
    await assertWorkflowAgentsRegistered(context.agentDir, parsed.graph, context.projectKind)
    const normalized: WorkflowRun = {
      ...run,
      status: 'running',
      ...(run.currentNodeId ? {} : { currentNodeId: parsed.graph.entryNodeId }),
      ...(Array.isArray(run.loopStack) ? {} : { loopStack: [] }),
    }
    await writeRun(context.cwd, normalized)
    await appendWorkflowEvent(context.cwd, runId, { type: 'run-started', resumed: true })
    return WorkflowEngine.start({
      windowManager: context.windowManager,
      cwd: context.cwd,
      novelId: context.novelId,
      agentDir: context.agentDir,
      run: normalized,
      graph: parsed.graph,
      fresh: false,
      projectKind: context.projectKind,
    })
  })
}

export async function listWorkflowRunsWithLive(cwd: string, novelId: string): Promise<WorkflowRun[]> {
  const disk = await listRuns(cwd, novelId)
  const live = new Map<string, WorkflowRun>()
  for (const entry of allActiveWorkflowRuns()) {
    if (entry.novelId === novelId && !entry.isFinished()) live.set(entry.runId, entry.run())
  }
  const merged = new Map<string, WorkflowRun>()
  for (const run of disk) merged.set(run.runId, run)
  for (const [runId, run] of live) merged.set(runId, run)
  const limited = [...merged.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, C().workflow.runRetentionLimit)
  // 活动运行无论 startedAt 多旧都必须可见（可中止）；保留窗口只裁剪已结束/历史记录
  for (const [runId, run] of live) {
    if (!limited.some(item => item.runId === runId)) limited.push(run)
  }
  return limited
}

export async function getWorkflowRunDetail(cwd: string, novelId: string, runId: string): Promise<WorkflowRun | null> {
  requireSafeId(runId, '运行 ID 无效')
  const live = activeWorkflowEntry(novelId, runId)
  if (live) return live.run()
  return readRun(cwd, novelId, runId)
}

export async function getWorkflowAttemptDetail(
  cwd: string,
  runId: string,
  nodeId: string,
  visit: number,
  attempt: number,
) {
  requireSafeId(runId, '运行 ID 无效')
  requireSafeId(nodeId, '节点 ID 无效')
  if (!Number.isInteger(visit) || visit < 1 || !Number.isInteger(attempt) || attempt < 1) throw new Error('尝试定位参数无效')
  return readAttemptDetail(cwd, runId, nodeId, visit, attempt)
}

export function workflowAgentDir(root: string): string {
  return join(root, INKMIND_DIR)
}
