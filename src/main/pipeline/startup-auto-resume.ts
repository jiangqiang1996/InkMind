// 启动期网络自动恢复：进程重启后不再依赖内存里的 Engine 定时器。
//
// 运行记录里已有 paused(network) + retryAt，重启只恢复「到点自动继续」这一条语义：
// 扫描全部小说的运行记录，按 retryAt 重新挂定时器；到点后复用与手动继续完全相同的
// resumePipeline 入口（活动运行/跨进程租约/计划快照的裁决都在那里）。
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { getAppConfigPath } from '../fs/workspace-init.js'
import { listNovelRecords } from '../fs/novel-ops.js'
import { alignPausedRunRetryAt, listRuns, readRun } from './records.js'
import { resumePipeline } from './command-bus.js'
import { networkAutoResumeDue } from '../../shared/pipeline/policy.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

interface StartupResumeInput {
  windowManager: WindowManager
  workspaceRoot: string
  agentDir: string
}

const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** stop/迁移/退出推进代次：已触发但卡在 readRun/resumePipeline 的旧回调不得继续起跑或重排。 */
let resumeGeneration = 0

function isCurrentResumeGeneration(generation: number): boolean {
  return generation === resumeGeneration
}

function timerKey(novelId: string, runId: string): string {
  return `${novelId}\u0000${runId}`
}

/** 清空启动期恢复定时器（工作空间迁移、退出、测试收尾）。 */
export function stopNetworkRunResumes(): void {
  resumeGeneration += 1
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
}

/** 扫描所有小说：为 paused(network) 且未超过自动恢复上限的运行按 retryAt 重新排程。
 *  已在运行的运行会被 resumePipeline 的互斥裁决拒绝；这里不重复登记同一 key。 */
export async function scheduleNetworkRunResumes(input: StartupResumeInput): Promise<void> {
  const generation = resumeGeneration
  const novels = await listNovelRecords(input.workspaceRoot, getAppConfigPath())
  if (!isCurrentResumeGeneration(generation)) return
  for (const novel of novels) {
    if (!isCurrentResumeGeneration(generation)) return
    let runs
    try {
      runs = await listRuns(novel.path, novel.id, { limit: Number.POSITIVE_INFINITY })
    } catch (error) {
      writeLog('warn', 'pipeline', `startup_resume_scan_failed novel=${novel.id} detail=${describeError(error)}`)
      continue
    }
    if (!isCurrentResumeGeneration(generation)) return
    for (const run of runs) {
      if (!isCurrentResumeGeneration(generation)) return
      if (run.status !== 'paused' || run.pauseReason !== 'network') continue
      // 判据与进程内 scheduleAutoResume / retryAt 下发同源（networkAutoResumeDue）：
      // 失败档位也跨重启消费，耗尽时清掉残留 retryAt，不得让旧承诺复活自动恢复。
      const failures = run.networkResumeFailures ?? 0
      if (!networkAutoResumeDue(run.resumeCount, C().pipeline.networkRetryBackoffMs.length, C().pipeline.maxNetworkAutoResumes, failures)) {
        if (run.retryAt) {
          try { await alignPausedRunRetryAt(novel.path, novel.id, run.runId, run.attempt, undefined, failures) } catch (error) {
            writeLog('warn', 'pipeline', `startup_resume_exhausted_align_failed novel=${novel.id} run=${run.runId} detail=${describeError(error)}`)
          }
        }
        continue
      }
      const at = run.retryAt ? Date.parse(run.retryAt) : Number.NaN
      if (!Number.isFinite(at)) continue
      const key = timerKey(novel.id, run.runId)
      if (timers.has(key)) continue
      const timer = setTimeout(() => {
        timers.delete(key)
        void resumeNetworkRun(input, novel.path, novel.id, run.runId, run.retryAt!, failures, generation)
      }, Math.max(0, at - Date.now()))
      timer.unref?.()
      timers.set(key, timer)
      writeLog('info', 'pipeline', `startup_resume_scheduled novel=${novel.id} run=${run.runId} at=${run.retryAt}`)
    }
  }
}

async function resumeNetworkRun(input: StartupResumeInput, cwd: string, novelId: string, runId: string, expectedRetryAt: string, failures = 0, generation = resumeGeneration): Promise<void> {
  if (!isCurrentResumeGeneration(generation)) return
  try {
    // 旧定时器不得复活新一轮暂停：retryAt 变了就说明暂停已被续跑/再次暂停，交由新一轮排程。
    const current = await readRun(cwd, novelId, runId)
    if (!isCurrentResumeGeneration(generation)) return
    if (!current || current.status !== 'paused' || current.pauseReason !== 'network' || current.retryAt !== expectedRetryAt) return
    if (!networkAutoResumeDue(current.resumeCount, C().pipeline.networkRetryBackoffMs.length, C().pipeline.maxNetworkAutoResumes, current.networkResumeFailures ?? failures)) {
      if (current.retryAt) await alignPausedRunRetryAt(cwd, novelId, runId, current.attempt, undefined, current.networkResumeFailures ?? failures)
      return
    }
    // 到点前可能被用户继续/中止/新运行覆盖；resumePipeline 内部读盘复核并返回 null。
    if (!isCurrentResumeGeneration(generation)) return
    const handle = await resumePipeline(
      { windowManager: input.windowManager, cwd, novelId, agentDir: input.agentDir },
      runId,
    )
    if (!isCurrentResumeGeneration(generation)) {
      handle?.abort()
      return
    }
    if (handle) writeLog('info', 'pipeline', `startup_resume_started novel=${novelId} run=${runId}`)
  } catch (error) {
    if (!isCurrentResumeGeneration(generation)) return
    writeLog('warn', 'pipeline', `startup_resume_failed novel=${novelId} run=${runId} detail=${describeError(error)}`)
    await rearmAfterFailure(input, cwd, novelId, runId, failures, generation)
  }
}

/** 恢复尝试失败的重排：与进程内引擎的失败重排（scheduleAutoResume catch 路径）同一判据——
 *  按下一档退避重排，并把磁盘 retryAt 对齐到真实档位（启动锁内落盘）。没有这道重排时，
 *  重启后一次瞬时失败（起跑锁被短暂持有 / 动态导入抖动）就让运行永远停在
 *  「retryAt 已过、无人排程」，直到下一次重启才被扫描捞起——与「暂停时进程还活着」
 *  的引擎路径行为不对称。锁被占说明另一进程正在续跑/收口这条运行，重排让位。 */
async function rearmAfterFailure(input: StartupResumeInput, cwd: string, novelId: string, runId: string, failures: number, generation: number): Promise<void> {
  if (!isCurrentResumeGeneration(generation)) return
  try {
    const backoff = C().pipeline.networkRetryBackoffMs
    const current = await readRun(cwd, novelId, runId)
    if (!isCurrentResumeGeneration(generation)) return
    if (!current || current.status !== 'paused' || current.pauseReason !== 'network') return
    const persistedFailures = current.networkResumeFailures ?? failures
    const due = networkAutoResumeDue(current.resumeCount, backoff.length, C().pipeline.maxNetworkAutoResumes, persistedFailures + 1)
    const retryAt = due
      ? new Date(Date.now() + backoff[Math.min(current.resumeCount + persistedFailures + 1, backoff.length - 1)]).toISOString()
      : undefined
    if (!(await alignPausedRunRetryAt(cwd, novelId, runId, current.attempt, retryAt, persistedFailures + 1))) return
    if (!isCurrentResumeGeneration(generation)) return
    if (!due || !retryAt) {
      writeLog('info', 'pipeline', `startup_resume_backoff_exhausted novel=${novelId} run=${runId} failures=${persistedFailures + 1}`)
      return
    }
    const key = timerKey(novelId, runId)
    if (timers.has(key)) return
    const timer = setTimeout(() => {
      timers.delete(key)
      void resumeNetworkRun(input, cwd, novelId, runId, retryAt, persistedFailures + 1, generation)
    }, Math.max(0, Date.parse(retryAt) - Date.now()))
    timer.unref?.()
    timers.set(key, timer)
    writeLog('info', 'pipeline', `startup_resume_rearmed novel=${novelId} run=${runId} failures=${persistedFailures + 1} at=${retryAt}`)
  } catch (error) {
    writeLog('warn', 'pipeline', `startup_resume_rearm_failed novel=${novelId} run=${runId} detail=${describeError(error)}`)
  }
}
