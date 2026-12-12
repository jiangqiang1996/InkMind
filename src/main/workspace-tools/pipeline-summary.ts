import { C } from '../../shared/app-config.js'
import type { PipelineRun } from '../../shared/types/pipeline.js'

/** 模型可消费的紧凑运行摘要：保留逐单元终态与产物位置，不带完整对话/验收台账。 */
export function summarizePipelineRun(run: PipelineRun): Record<string, unknown> {
  const units = Object.values(run.units ?? {}).map(unit => ({
    key: unit.key,
    status: unit.status,
    agentId: unit.agentId,
    ...(unit.error ? { error: unit.error } : {}),
    files: [
      ...(unit.fileChanges ?? []).map(change => change.filePath),
      ...(unit.reportPath ? [unit.reportPath] : []),
    ],
    ...(unit.output ? { output: unit.output.slice(0, C().limits.pipelineUnitOutputEchoChars) } : {}),
  }))
  return {
    runId: run.runId,
    pipelineId: run.pipelineId,
    novelId: run.novelId,
    status: run.status,
    ...(run.terminalReason ? { terminalReason: run.terminalReason } : {}),
    ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
    ...(run.retryAt ? { retryAt: run.retryAt } : {}),
    startedAt: run.startedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    plannedUnitCount: run.plannedUnitCount,
    stats: run.stats,
    units,
  }
}
