// 官方 workflow 子代理提供方（Pipeline 2.0）
//
// 只做「单元键 → 单元计划 → unit-runner」的派发；不承载失败策略。
// 失败单元不会被官方脚本取消整轮：agent() 的普通失败以 stopReason:'completed' + diagnostic
// 结算返回（脚本拿到结果对象继续跑），真正取消才走停止通道。

import { randomUUID } from 'node:crypto'
import type { SubagentProvider, SubagentRun, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { taskLabelOf } from '../../shared/pipeline/plan.js'
import { looksRateLimited } from './provider-gate.js'
import type {
  PipelineProgressPayload,
  PipelineRunParams,
  PipelineUnitPlan,
  PipelineUnitResult,
} from '../../shared/types/pipeline.js'
import { writeLog } from '../logger.js'
import { withPathLock } from './path-lock.js'
import { runUnit, type UnitOutcome } from './unit-runner.js'
import { describeError } from '../../shared/error-text.js'

export interface PipelineProviderContext {
  cwd: string
  novelId: string
  agentDir: string
  runId: string
  pipelineId: string
  providerName: string
  params: PipelineRunParams
  units: Map<string, PipelineUnitPlan>
  onProgress: (payload: PipelineProgressPayload) => void
  onUnitSettled: (unit: PipelineUnitPlan, outcome: UnitOutcome) => void
  beforeUnitStart: (unit: PipelineUnitPlan) => UnitOutcome | undefined
  /** 暂停意图（在拿到供应商槽位后再复核一次：排队窗口里点的暂停必须算数） */
  isPauseRequested: () => boolean
  terminalOutcomeOf: (unit: PipelineUnitPlan) => UnitOutcome | undefined
  markUnitRunning: (unit: PipelineUnitPlan) => void
  acquireProviderSlot: (agentId: string, signal: AbortSignal) => Promise<string | undefined>
  /** result：'success' 仅 completed 归还（累计回升计数）｜'rateLimited' 命中限流（降档+退避）｜
   *  'notRun' 中性归还（未执行或失败/中断），只回收名额不计回升 */
  releaseProviderSlot: (providerId: string | undefined, result: 'success' | 'rateLimited' | 'notRun') => void
  signal: AbortSignal
}

interface UnitEnvelope { k: string }

function parseEnvelope(prompt: readonly ContentBlock[]): UnitEnvelope {
  const text = prompt
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error('流水线单元寻址载荷不是合法 JSON') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('流水线单元寻址载荷形状无效')
  const key = (parsed as Record<string, unknown>).k
  if (typeof key !== 'string' || key.length === 0) throw new Error('流水线单元寻址载荷缺少单元键')
  return { k: key }
}

function textBlock(text: string): ContentBlock[] {
  return [{ type: 'text', text }]
}

/** provider/dispose 不响应取消时不得无限拖住 workflow；超时后迟到结果由 disposed 门挡掉。 */
async function settleProviderResultWithin(result: Promise<SubagentResult>, describe: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      writeLog('warn', 'pipeline', describe)
      resolve()
    }, C().pipeline.runtime.abortDrainMs)
    timer.unref?.()
  })
  try {
    await Promise.race([result.then(() => undefined, () => undefined), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function registerPipelineProvider(
  subagents: { registerProvider(provider: SubagentProvider): () => void },
  context: PipelineProviderContext,
): () => void {
  const provider: SubagentProvider = {
    name: context.providerName,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    inheritsParentContext: false,
    async start(request): Promise<SubagentRun> {
      const envelope = parseEnvelope(request.prompt)
      const unit = context.units.get(envelope.k)
      if (!unit) throw new Error(`流水线单元不存在：${envelope.k}`)
      const runId = randomUUID()
      const controller = new AbortController()
      const onAbort = (): void => controller.abort()
      request.signal.addEventListener('abort', onAbort, { once: true })
      if (request.signal.aborted) controller.abort()
      let disposed = false
      let disposal: Promise<void> | undefined
      const result = runPipelineUnit({
        ...context,
        signal: controller.signal,
        onProgress: payload => { if (!disposed) context.onProgress(payload) },
        // 结算上报不受 dispose 门拦截：中止/截止收口阶段引擎需要靠在途结算回收对话与产物，
        // 由引擎自己的 finished/allowingDrainSettlement 判定是否接收（迟到结算在收口完成后自然被忽略）
        onUnitSettled: (plan, outcome) => context.onUnitSettled(plan, outcome),
      }, unit, controller.signal)
      void result.then(() => request.signal.removeEventListener('abort', onAbort), () => request.signal.removeEventListener('abort', onAbort))
      return {
        id: runId as never,
        result,
        dispose() {
          if (disposal) return disposal
          disposed = true
          controller.abort()
          disposal = settleProviderResultWithin(result, `pipeline_provider_dispose_timeout run=${context.runId} unit=${unit.key}`)
          return disposal
        },
      }
    },
  }
  return subagents.registerProvider(provider)
}

async function runPipelineUnit(context: PipelineProviderContext, unit: PipelineUnitPlan, signal: AbortSignal): Promise<SubagentResult> {
  const settledBeforeRun = context.terminalOutcomeOf(unit)
  if (settledBeforeRun) return toSubagentResult(settledBeforeRun)
  const before = context.beforeUnitStart(unit)
  if (before) {
    if (before.status === 'pending') return { output: textBlock(''), stopReason: 'completed' }
    return toSubagentResult(before)
  }
  let providerId: string | undefined
  let outcome: UnitOutcome
  let release: 'success' | 'rateLimited' | 'notRun' = 'notRun'
  try {
    providerId = await context.acquireProviderSlot(unit.agentId, signal)
    const alreadySettled = context.terminalOutcomeOf(unit)
    if (alreadySettled) {
      // 未跑任何模型调用：按「未执行」归还闸位——按成功归还会虚增 successStreak，
      // 把并发档无谓推高一格
      release = 'notRun'
      return toSubagentResult(alreadySettled)
    }
    // 排队期间用户点了暂停/中止：拿到槽位后立即让位，不启动会话。
    // 只在入队前判一次会让已排队的单元在暂停后照常跑完（优雅暂停等的是这一批）。
    if (context.isPauseRequested() || signal.aborted) {
      release = 'notRun'
      return { output: textBlock(''), stopReason: signal.aborted ? 'aborted' : 'completed' }
    }
    context.markUnitRunning(unit)
    outcome = await withPathLock(unit.writes.map(path => join(context.cwd, path)), () => runUnit({
      cwd: context.cwd,
      novelId: context.novelId,
      agentDir: context.agentDir,
      runId: context.runId,
      pipelineId: context.pipelineId,
      unit,
      signal,
      params: context.params,
      onProgress: context.onProgress,
      sessionId: `pipeline:${context.runId}:${unit.key}:${Date.now()}`,
    }), signal)
    if (looksRateLimited(outcome.result.error ?? '', C().pipeline.providerGate.rateLimitMarkers)) release = 'rateLimited'
    else if (outcome.status === 'completed') release = 'success'
    else release = 'notRun'
  } catch (error) {
    const reason = describeError(error)
    release = looksRateLimited(reason, C().pipeline.providerGate.rateLimitMarkers) ? 'rateLimited' : 'notRun'
    writeLog('warn', 'pipeline', `pipeline_unit_threw run=${context.runId} unit=${unit.key} detail=${reason}`)
    const settledWhileQueued = context.terminalOutcomeOf(unit)
    if (settledWhileQueued) {
      release = 'notRun'
      return toSubagentResult(settledWhileQueued)
    }
    const status = signal.aborted ? 'interrupted' : 'failed'
    outcome = {
      status,
      modelCalls: 0,
      repairRounds: 0,
      result: {
        key: unit.key,
        status,
        label: taskLabelOf(unit.task),
        agentId: unit.agentId,
        blockPath: unit.blockPath,
        ...(unit.item ? { itemLabel: unit.item.label } : {}),
        error: reason,
      } satisfies PipelineUnitResult,
    }
  } finally {
    context.releaseProviderSlot(providerId, release)
  }
  context.onUnitSettled(unit, outcome)
  return toSubagentResult(outcome)
}

function toSubagentResult(outcome: UnitOutcome): SubagentResult {
  // 普通单元失败必须让官方脚本继续：失败由宿主记账并进入下游，不能取消整轮。
  // 只有中止/暂停才返回 aborted，让官方 run 随宿主取消信号收口。
  const stopReason: SubagentResult['stopReason'] =
    outcome.status === 'interrupted' ? 'aborted' : 'completed'
  return {
    output: textBlock(outcome.result.output ?? ''),
    ...(outcome.status === 'failed' ? { diagnostic: outcome.result.error ?? 'failed' } : {}),
    stopReason,
  }
}
