// 流水线活动运行登记表（Pipeline 2.0）
//
// 活动运行 = 正在执行的一次 attempt。暂停后引擎收口、释放登记；
// 暂停态由运行仓库（run.json）承载，恢复时重新登记。

import type { PipelineRun, PipelineRunStatus } from '../../shared/types/pipeline.js'

export interface RunHandle {
  runId: string
  abort(): void
  pause(mode: 'graceful' | 'force'): Promise<boolean>
  status(): PipelineRunStatus
  settled: () => Promise<void>
}

export interface ActiveRunEntry {
  novelId: string
  runId: string
  pipelineId: string
  isFinished: () => boolean
  handle: () => RunHandle
  liveRun: () => PipelineRun | undefined
  subject?: unknown
}

const active = new Map<string, ActiveRunEntry>()

const keyOf = (novelId: string, runId: string): string => `${novelId}::${runId}`

export function registerActiveRun(entry: ActiveRunEntry): void {
  active.set(keyOf(entry.novelId, entry.runId), entry)
}

export function unregisterActiveRun(entry: ActiveRunEntry): void {
  const key = keyOf(entry.novelId, entry.runId)
  if (active.get(key) === entry) active.delete(key)
}

export function activeRunEntries(): readonly ActiveRunEntry[] {
  return [...active.values()]
}

export function activeRunHandle(novelId: string, runId: string): RunHandle | undefined {
  return active.get(keyOf(novelId, runId))?.handle()
}

export function hasActiveRun(novelId: string): boolean {
  for (const [key, entry] of active) {
    if (key.startsWith(`${novelId}::`) && !entry.isFinished()) return true
  }
  return false
}

export function hasActiveRunForPipeline(novelId: string, pipelineId: string): boolean {
  for (const [key, entry] of active) {
    if (key.startsWith(`${novelId}::`) && !entry.isFinished() && entry.pipelineId === pipelineId) return true
  }
  return false
}

export function liveRun(novelId: string, runId: string): PipelineRun | undefined {
  return active.get(keyOf(novelId, runId))?.liveRun()
}

export function liveRunsForNovel(novelId: string): PipelineRun[] {
  // 终态对象在 run.json 落盘完成前仍留在注册表：此窗口内既不能从内存读、也不能从磁盘读。
  // 因此这里不按 isFinished 过滤（活跃性判断由 hasActiveRun 负责），列表合并才能看到
  // 正在收口的运行；execute finally 的 unregister 保证它不会长期滞留。
  return [...active.entries()]
    .filter(([key]) => key.startsWith(`${novelId}::`))
    .map(([, entry]) => entry.liveRun())
    .filter((run): run is PipelineRun => run !== undefined)
}
