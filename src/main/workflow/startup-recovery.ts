// 启动期工作流自动续跑：扫描未终态运行，从检查点以全新会话继续
import { join } from 'node:path'
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { describeError } from '../../shared/error-text.js'
import { getAppConfigPath } from '../fs/workspace-init.js'
import { listNovelRecords } from '../fs/novel-ops.js'
import { writeLog } from '../logger.js'
import { isTerminalWorkflowRunStatus, type WorkflowRun } from '../../shared/types/workflow.js'
import { listRuns, writeRun } from './run-store.js'
import { hasActiveWorkflowRun } from './run-registry.js'
import { resumeWorkflow, WorkflowStartBlockedError } from './command-bus.js'
import type { WorkKind } from '../../shared/work-kind.js'

interface StartupInput {
  windowManager: WindowManager
  workspaceRoot: string
  agentDir?: string
}

let generation = 0

export function stopWorkflowRecovery(): void {
  generation += 1
}

export async function resumeIncompleteWorkflows(input: StartupInput): Promise<void> {
  const current = generation
  const agentDir = input.agentDir ?? join(input.workspaceRoot, INKMIND_DIR)
  const novels = await listNovelRecords(input.workspaceRoot, getAppConfigPath())
  if (current !== generation) return
  for (const novel of novels) {
    if (current !== generation) return
    if (hasActiveWorkflowRun(novel.id, true)) continue
    let runs: WorkflowRun[]
    try {
      runs = await listRuns(novel.path, novel.id, Number.POSITIVE_INFINITY)
    } catch (error) {
      writeLog('warn', 'workflow', `startup_scan_failed novel=${novel.id} detail=${describeError(error)}`)
      continue
    }
    if (current !== generation) return
    const incomplete = runs
      .filter(run => !isTerminalWorkflowRunStatus(run.status))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    if (incomplete.length === 0) continue
    for (const stale of incomplete.slice(1)) {
      try {
        await writeRun(novel.path, {
          ...stale,
          status: 'failed',
          finishedAt: new Date().toISOString(),
          terminalReason: '启动恢复时存在多条未完成运行，本运行已停止',
          currentNodeId: undefined,
        })
      } catch { /* ignore */ }
    }
    const target = incomplete[0]!
    if (current !== generation) return
    try {
      const projectKind: WorkKind = novel.kind === 'screenplay' ? 'screenplay' : 'novel'
      const resumed = await resumeWorkflow(
        { windowManager: input.windowManager, cwd: novel.path, novelId: novel.id, projectKind, agentDir },
        target.runId,
      )
      if (resumed) writeLog('info', 'workflow', `startup_resume_started novel=${novel.id} run=${target.runId}`)
      else writeLog('info', 'workflow', `startup_resume_skipped novel=${novel.id} run=${target.runId}`)
    } catch (error) {
      if (error instanceof WorkflowStartBlockedError) {
        writeLog('info', 'workflow', `startup_resume_deferred novel=${novel.id} run=${target.runId} detail=${error.message}`)
        continue
      }
      const detail = describeError(error)
      // 恢复入口确定性失败（如代理已删除/定义损坏）必须落终态，避免每次启动重复扫描同一未完成运行
      try {
        await writeRun(novel.path, {
          ...target,
          status: 'failed',
          finishedAt: new Date().toISOString(),
          terminalReason: `启动恢复失败：${detail}`,
          currentNodeId: undefined,
        })
      } catch { /* 写入失败仍留日志，不阻断后续小说 */ }
      writeLog('warn', 'workflow', `startup_resume_failed novel=${novel.id} run=${target.runId} detail=${detail}`)
    }
  }
}

export function workflowActiveHint(): string {
  return C().workflow.ui.activeRunHint
}
