// 工作流运行记录存储：run.json 检查点、事件日志、节点尝试分片、交接包
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { describeError } from '../../shared/error-text.js'
import type {
  WorkflowAttemptDetail,
  WorkflowGraph,
  WorkflowHandoff,
  WorkflowRun,
  WorkflowRunStatus,
} from '../../shared/types/workflow.js'
import { WORKFLOW_SCHEMA_VERSION, isTerminalWorkflowRunStatus } from '../../shared/types/workflow.js'
import { isSafeRelativePath, isSafePathSegment } from '../../shared/rel-path.js'
import { writeJson } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'

export function newWorkflowRunId(): string {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

function isSafeRunId(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('.') && isSafePathSegment(value) && /^[A-Za-z0-9_-]+$/.test(value)
}

export function workflowRunsRoot(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.workflowRunsDir)
}

export function runDir(cwd: string, runId: string): string {
  if (!isSafeRunId(runId)) throw new Error('工作流运行 ID 无效')
  return join(workflowRunsRoot(cwd), runId)
}

function runJsonPath(cwd: string, runId: string): string {
  return join(runDir(cwd, runId), 'run.json')
}

const RUN_STATUSES: readonly WorkflowRun['status'][] = ['pending', 'running', 'completed', 'failed', 'aborted']

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isLoopFrame(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.nodeId === 'string' && Number.isInteger(value.index) && (value.index as number) >= 0
    && Number.isInteger(value.visit) && (value.visit as number) >= 1
}

function isNodeState(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.nodeId === 'string'
    && (value.kind === 'prompt' || value.kind === 'decision' || value.kind === 'loop')
    && typeof value.title === 'string'
    && typeof value.status === 'string'
    && ['pending', 'running', 'completed', 'failed', 'aborted'].includes(value.status)
    && Array.isArray(value.visits)
    && value.visits.every(visit => isRecord(visit) && Number.isInteger(visit.visit) && Array.isArray(visit.attempts))
}

function isRun(value: unknown): value is WorkflowRun {
  if (!isRecord(value)) return false
  const run = value as Partial<WorkflowRun>
  return run.schemaVersion === WORKFLOW_SCHEMA_VERSION
    && typeof run.runId === 'string'
    && typeof run.workflowId === 'string'
    && typeof run.workflowName === 'string'
    && typeof run.entryNodeId === 'string'
    && typeof run.startedAt === 'string'
    && typeof run.status === 'string'
    && RUN_STATUSES.includes(run.status)
    && (run.params === undefined || (isRecord(run.params) && Object.values(run.params).every(value => typeof value === 'string')))
    && isRecord(run.nodeStates)
    && Object.values(run.nodeStates).every(isNodeState)
    && Array.isArray(run.transitions)
    && run.transitions.every(item => isRecord(item) && typeof item.from === 'string' && typeof item.when === 'string')
    && Array.isArray(run.loopStack)
    && run.loopStack.every(isLoopFrame)
    && isRecord(run.stats)
    && typeof run.stats.nodeRuns === 'number'
    && typeof run.stats.attempts === 'number'
}

export async function writeRun(cwd: string, run: WorkflowRun): Promise<void> {
  await writeJson(runJsonPath(cwd, run.runId), run)
}

export async function readRun(cwd: string, novelId: string, runId: string): Promise<WorkflowRun | null> {
  if (!isSafeRunId(runId)) throw new Error('工作流运行 ID 无效')
  try {
    const raw = JSON.parse(await readFile(runJsonPath(cwd, runId), 'utf-8')) as unknown
    if (!isRun(raw) || raw.runId !== runId) return null
    return { ...raw, novelId }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'workflow', `run_read_failed run=${runId} detail=${describeError(error)}`)
    }
    return null
  }
}

export async function listRuns(cwd: string, novelId: string, limit = C().workflow.runRetentionLimit): Promise<WorkflowRun[]> {
  let entries: string[]
  try {
    entries = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && isSafeRunId(entry.name))
      .map(entry => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'workflow', `run_list_failed detail=${describeError(error)}`)
    }
    return []
  }
  const runs: WorkflowRun[] = []
  for (const runId of entries) {
    const run = await readRun(cwd, novelId, runId).catch(() => null)
    if (run) runs.push(run)
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  return runs.slice(0, limit)
}

export async function pruneOldRuns(cwd: string, keep = C().workflow.runRetentionLimit): Promise<void> {
  let entries: string[]
  try {
    entries = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && isSafeRunId(entry.name))
      .map(entry => entry.name)
  } catch {
    return
  }
  if (entries.length <= keep) return
  const records = await Promise.all(entries.map(async name => {
    try {
      const run = JSON.parse(await readFile(runJsonPath(cwd, name), 'utf-8')) as Partial<WorkflowRun>
      const at = typeof run.startedAt === 'string' ? Date.parse(run.startedAt) : 0
      const status = typeof run.status === 'string' && ['pending', 'running', 'completed', 'failed', 'aborted'].includes(run.status)
        ? run.status as WorkflowRun['status']
        : undefined
      return { name, at: Number.isFinite(at) ? at : 0, active: status !== undefined && !isTerminalWorkflowRunStatus(status) }
    } catch {
      return { name, at: 0, active: false }
    }
  }))
  records.sort((a, b) => b.at - a.at)
  let kept = 0
  for (const item of records) {
    if (item.active || kept < keep) {
      if (!item.active) kept += 1
      continue
    }
    await rm(join(workflowRunsRoot(cwd), item.name), { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function writeGraphSnapshot(cwd: string, runId: string, graph: WorkflowGraph): Promise<void> {
  await writeJson(join(runDir(cwd, runId), 'graph.json'), graph)
}

export async function readGraphSnapshot(cwd: string, runId: string): Promise<WorkflowGraph | null> {
  try {
    const raw = JSON.parse(await readFile(join(runDir(cwd, runId), 'graph.json'), 'utf-8')) as unknown
    return isRecord(raw) ? raw as unknown as WorkflowGraph : null
  } catch {
    return null
  }
}

// ── 事件日志（追加写串行） ─────────────────────────────────────────

const eventQueues = new Map<string, Promise<void>>()

export function appendWorkflowEvent(cwd: string, runId: string, event: Record<string, unknown> & { type: string }): Promise<void> {
  const key = `${cwd}\u0000${runId}`
  const previous = eventQueues.get(key) ?? Promise.resolve()
  const next = previous.then(async () => {
    try {
      const dir = runDir(cwd, runId)
      await mkdir(dir, { recursive: true })
      await appendFile(join(dir, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), runId, ...event })}\n`, 'utf-8')
    } catch (error) {
      writeLog('warn', 'workflow', `event_append_failed run=${runId} detail=${describeError(error)}`)
    }
  })
  eventQueues.set(key, next)
  void next.finally(() => { if (eventQueues.get(key) === next) eventQueues.delete(key) })
  return next
}

// ── 尝试详情与交接包 ───────────────────────────────────────────────

function safeNodeFile(nodeId: string): string {
  if (!isSafePathSegment(nodeId)) throw new Error('节点 ID 无效')
  return nodeId
}

export function attemptDetailPath(cwd: string, runId: string, nodeId: string, visit: number, attempt: number): string {
  return join(runDir(cwd, runId), 'nodes', safeNodeFile(nodeId), `v${visit}-a${attempt}.json`)
}

export async function writeAttemptDetail(cwd: string, detail: WorkflowAttemptDetail): Promise<void> {
  await writeJson(attemptDetailPath(cwd, detail.runId, detail.nodeId, detail.visit, detail.attempt), detail)
}

export async function readAttemptDetail(
  cwd: string,
  runId: string,
  nodeId: string,
  visit: number,
  attempt: number,
): Promise<WorkflowAttemptDetail | null> {
  try {
    const raw = JSON.parse(await readFile(attemptDetailPath(cwd, runId, nodeId, visit, attempt), 'utf-8')) as unknown
    if (!isRecord(raw)) return null
    if (raw.runId !== runId || raw.nodeId !== nodeId || raw.visit !== visit || raw.attempt !== attempt) return null
    if (raw.kind !== 'prompt' && raw.kind !== 'decision') return null
    if (typeof raw.title !== 'string' || typeof raw.status !== 'string' || typeof raw.prompt !== 'string' || typeof raw.sessionKey !== 'string') return null
    if (!Array.isArray(raw.conversation)) return null
    return raw as unknown as WorkflowAttemptDetail
  } catch {
    return null
  }
}

export async function writeHandoff(cwd: string, runId: string, handoff: WorkflowHandoff): Promise<void> {
  if (!isSafeRelativePath(`handoffs/${handoff.nodeId}`)) throw new Error('节点 ID 无效')
  await writeJson(
    join(runDir(cwd, runId), 'handoffs', handoff.nodeId, `v${handoff.visit}-a${handoff.attempt}.json`),
    handoff,
  )
}

export async function listRunStatuses(cwd: string): Promise<Array<{ runId: string; status: WorkflowRunStatus }>> {
  const out: Array<{ runId: string; status: WorkflowRunStatus }> = []
  let entries: string[]
  try {
    entries = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && isSafeRunId(entry.name)).map(entry => entry.name)
  } catch { return out }
  for (const runId of entries) {
    try {
      const raw = JSON.parse(await readFile(runJsonPath(cwd, runId), 'utf-8')) as Partial<WorkflowRun>
      if (isSafeRunId(runId) && typeof raw.status === 'string' && RUN_STATUSES.includes(raw.status as WorkflowRunStatus)) {
        out.push({ runId, status: raw.status as WorkflowRunStatus })
      }
    } catch { /* skip */ }
  }
  return out
}
