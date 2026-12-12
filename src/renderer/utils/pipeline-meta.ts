// 流水线运行态展示元数据（Pipeline 2.0）
//
// 单一真源：defaults/constants.json pipeline.ui.status*/run*。

import { C } from '@shared/app-config'
import type { PipelinePauseReason, PipelineRunStatus, PipelineUnitStatus } from '@shared/types/pipeline'

type UnitColor = 'default' | 'info' | 'success' | 'warning' | 'error'

interface StatusMeta {
  label: string
  type: UnitColor
}

const UNIT_META: Record<PipelineUnitStatus, StatusMeta> = {
  pending: { label: 'statusPending', type: 'default' },
  running: { label: 'statusRunning', type: 'info' },
  satisfied: { label: 'statusSatisfied', type: 'success' },
  completed: { label: 'statusCompleted', type: 'success' },
  failed: { label: 'statusFailed', type: 'error' },
  skipped: { label: 'statusSkipped', type: 'default' },
  interrupted: { label: 'statusInterrupted', type: 'warning' },
}

const RUN_META: Record<PipelineRunStatus, StatusMeta> = {
  pending: { label: 'runPending', type: 'default' },
  running: { label: 'runRunning', type: 'info' },
  paused: { label: 'runPaused', type: 'warning' },
  completed: { label: 'runCompleted', type: 'success' },
  completed_with_warnings: { label: 'runCompletedWithWarnings', type: 'warning' },
  partial: { label: 'runPartial', type: 'warning' },
  failed: { label: 'runFailed', type: 'error' },
  aborted: { label: 'runAborted', type: 'default' },
  deadline: { label: 'runDeadline', type: 'warning' },
}

export function pipelineUnitMeta(status: PipelineUnitStatus): StatusMeta {
  const meta = UNIT_META[status] ?? UNIT_META.pending
  return { label: C().pipeline.ui[meta.label] ?? meta.label, type: meta.type }
}

export function pipelineRunMeta(status: PipelineRunStatus): StatusMeta {
  const meta = RUN_META[status] ?? RUN_META.pending
  return { label: C().pipeline.ui[meta.label] ?? meta.label, type: meta.type }
}

export function timelineType(status: PipelineUnitStatus): UnitColor {
  return (UNIT_META[status] ?? UNIT_META.pending).type
}

export { isTerminalRunStatus } from '@shared/types/pipeline'

export function isActiveRunStatus(status: PipelineRunStatus): boolean {
  return status === 'pending' || status === 'running'
}

export function isPausedRunStatus(status: PipelineRunStatus): boolean {
  return status === 'paused'
}

export function pauseReasonLabel(reason: PipelinePauseReason | undefined): string {
  switch (reason) {
    case 'user': return C().pipeline.ui.pauseUser
    case 'network': return C().pipeline.ui.pauseNetwork
    case 'auth': return C().pipeline.ui.pauseAuth
    case 'recovery': return C().pipeline.ui.pauseRecovery
    default: return C().pipeline.ui.runPaused
  }
}

export function formatRunClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}小时${pad(minutes)}分${pad(rest)}秒` : `${pad(minutes)}分${pad(rest)}秒`
}

export function historyTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return value
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleString('zh-CN', sameYear
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function prefillRunInput(
  runs: ReadonlyArray<{ pipelineId: string; params?: { input?: string } }>,
  pipelineId: string,
): string {
  for (const run of runs) {
    if (run.pipelineId !== pipelineId) continue
    const input = run.params?.input
    if (input) return input
  }
  return ''
}
