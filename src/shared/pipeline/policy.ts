// 运行策略与状态聚合（纯函数）
//
// Pipeline 2.0：没有 gate/semantic/repair 预算。
// 质量修复上限 = 1（单元契约内声明）；基础设施重试由执行层处理。
// 运行只进不退：单元失败不阻断后续，终态按完成/失败/警告聚合。

import type {
  PipelineRunStatus,
  PipelineUnitStatus,
} from '../types/pipeline.js'

const ACHIEVED: readonly PipelineUnitStatus[] = ['completed', 'satisfied']

/** 单元是否达成（可继续下游） */
export function isAchieved(status: PipelineUnitStatus): boolean {
  return ACHIEVED.includes(status)
}

/** 单元是否终态 */
export function isTerminal(status: PipelineUnitStatus): boolean {
  return status !== 'pending' && status !== 'running'
}

/** 运行终态聚合：单元失败不阻断后续，运行终态最多 partial（failed 只用于引擎/编译级故障）；
 *  全部达成（含 skipped）→ completed；有警告 → completed_with_warnings */
export function aggregateRunStatus(
  unitStatuses: readonly PipelineUnitStatus[],
  warnings = 0,
): PipelineRunStatus {
  if (unitStatuses.length === 0) return 'completed'
  const failed = unitStatuses.filter(status => status === 'failed').length
  const achieved = unitStatuses.filter(status => isAchieved(status)).length
  if (failed > 0) return 'partial'
  if (achieved + unitStatuses.filter(status => status === 'skipped').length === unitStatuses.length) {
    return warnings > 0 ? 'completed_with_warnings' : 'completed'
  }
  return 'partial'
}

/** 运行截止判定：只按 token 预算；maxTokens <= 0 表示禁用 */
interface PipelineDeadlineLimits {
  maxTokens: number
}

interface PipelineDeadlineProbe {
  tokens: number
}

export function deadlineReason(limits: PipelineDeadlineLimits, probe: PipelineDeadlineProbe): string | undefined {
  if (limits.maxTokens > 0 && probe.tokens >= limits.maxTokens) {
    return `token 消耗 ${probe.tokens} 达到上限 ${limits.maxTokens}`
  }
  return undefined
}

/** 网络自动恢复的统一判据：额度（resumeCount < maxResumes）与退避表
 *  （resumeCount + failures < 退避档数）共同决定「还能不能自动恢复」。
 *  retryAt 下发（暂停面承诺）、进程内定时器重排、重启扫描三处必须消费同一函数——
 *  任何一处单独放宽都会出现「界面承诺了重试时间但进程内永不触发、重启后又恢复」的口径分裂。
 *  failures = 当前网络暂停内已失败的自动恢复尝试数（由运行记录跨重启持久化，成功恢复后清零）。 */
export function networkAutoResumeDue(resumeCount: number, backoffCount: number, maxResumes: number, failures = 0): boolean {
  return resumeCount < maxResumes && resumeCount + failures < backoffCount
}
