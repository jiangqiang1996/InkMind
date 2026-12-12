import { listRuns, stripRunConversations } from './records.js'
import { liveRun, liveRunsForNovel } from './run-registry.js'

/** IPC/CLI/MCP 共用的运行列表：磁盘历史叠加本进程活运行，控制字段以内存实时态为准。 */
export async function listRunsWithLive(cwd: string, novelId: string) {
  const runs = await listRuns(cwd, novelId)
  for (const live of liveRunsForNovel(novelId)) {
    if (!runs.some(run => run.runId === live.runId)) runs.unshift(stripRunConversations(live))
  }
  for (const run of runs) {
    const live = liveRun(novelId, run.runId)
    if (!live) continue
    run.status = live.status
    if (live.finishedAt) run.finishedAt = live.finishedAt
    run.attempt = live.attempt
    run.resumeCount = live.resumeCount
    run.activeMs = live.activeMs
    run.pauseReason = live.pauseReason
    run.pausedAt = live.pausedAt
    run.retryAt = live.retryAt
    run.lastError = live.lastError
  }
  return runs
}
