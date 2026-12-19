// 活动工作流运行登记表（同书互斥、内存实时态查询、外部中止入口）
import type { WorkflowRun } from '../../shared/types/workflow.js'

export interface ActiveWorkflowEntry {
  novelId: string
  runId: string
  workflowId: string
  isFinished: () => boolean
  run: () => WorkflowRun
  abort: () => void
  settled: Promise<void>
}

const active = new Map<string, ActiveWorkflowEntry>()
const key = (novelId: string, runId: string): string => `${novelId}::${runId}`

export function registerWorkflowRun(entry: ActiveWorkflowEntry): void {
  active.set(key(entry.novelId, entry.runId), entry)
}

export function unregisterWorkflowRun(entry: ActiveWorkflowEntry): void {
  const k = key(entry.novelId, entry.runId)
  if (active.get(k) === entry) active.delete(k)
}

export function activeWorkflowEntry(novelId: string, runId: string): ActiveWorkflowEntry | undefined {
  return active.get(key(novelId, runId))
}

export function hasActiveWorkflowRun(novelId: string): boolean {
  for (const entry of active.values()) {
    if (entry.novelId === novelId && !entry.isFinished()) return true
  }
  return false
}

export function hasActiveWorkflowRunForWorkflow(novelId: string, workflowId: string): boolean {
  for (const entry of active.values()) {
    if (entry.novelId === novelId && !entry.isFinished() && entry.workflowId === workflowId) return true
  }
  return false
}

export function activeWorkflowRunsForNovel(novelId: string): ActiveWorkflowEntry[] {
  return [...active.values()].filter(entry => entry.novelId === novelId)
}

export function allActiveWorkflowRuns(): ActiveWorkflowEntry[] {
  return [...active.values()]
}

export function abortActiveWorkflow(novelId: string, runId: string): boolean {
  const entry = active.get(key(novelId, runId))
  if (!entry || entry.isFinished()) return false
  entry.abort()
  return true
}
