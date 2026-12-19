// 单元执行器（Pipeline 2.0）
//
// 一个单元 = 一次模型会话 + 一份验收契约：
//   初轮 → 硬门禁 →（失败则）唯一一次模型修复 → 硬门禁 → 结算
//
// 纪律：
//   1. 硬门禁只读磁盘事实；模型自述不算产出。
//   2. 整个单元最多一次质量修复；修复后不再复审。
//   3. 风格指标只记 advisory，不参与通过。
//   4. 只读审阅任务把模型输出写入运行报告，不写小说文件。
//   5. 基础设施失败（网络/供应商/凭据）按类型上报，由运行协调器决定暂停/恢复。

import { dirname, join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import type { FileChangeSummary } from '../../shared/types/index.js'
import type {
  PipelineDefect,
  PipelineFileChange,
  PipelineProgressPayload,
  PipelineRunParams,
  PipelineStyleResult,
  PipelineUnitPlan,
  PipelineUnitResult,
  PipelineUnitStatus,
  PipelineVerdict,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { currentSessionSandboxMode } from '../agent/sandbox-enforcement.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { buildAgentPersona } from '../agent/agent-presets.js'
import { createDshSession, promptWithContinuation, prunePersistedSession, type DshSession } from '../agent/dsh-runtime.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { getVersionRepository } from '../agent/version-repository.js'
import { discardDraftsForTask } from '../agent/chapter-draft.js'
import { writeJson, writeJsonSync } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'
import { assembleGoal, primaryArtifactOf, unitLabelOf } from '../../shared/pipeline/plan.js'
import { hashString } from '../../shared/pipeline/fingerprint.js'
import { unitShardFileName } from './records.js'
import { declaredInputText, resolveDeclaredInputs, type InputContext } from './inputs.js'
import { bodyCheckContext, evaluateChecks, readArtifactForWrite, readDeclaredArtifacts, summarizeChecks } from './checks-host.js'
import { evaluateStyleMetrics } from '../../shared/pipeline/checks.js'
import { buildRepairInstruction, type RepairFileSnapshot } from './repair.js'
import { applyPipelineProgress, finalizePipelineConversation, taskInputBlock } from '../../shared/pipeline-conversation.js'
import type { AgentFileCommit, AgentWriteRequest } from '../agent/dsh-tools.js'

interface UnitRunContext {
  cwd: string
  novelId: string
  agentDir: string
  runId: string
  pipelineId: string
  unit: PipelineUnitPlan
  signal: AbortSignal
  params: PipelineRunParams
  onProgress: (payload: PipelineProgressPayload) => void
  sessionId: string
}

type PipelineInfraKind = 'network' | 'auth' | 'provider'

/** 基础设施失败：由协调器决定重试/暂停，不按质量失败处理（导出供测试构造分类用例） */
export class PipelineInfraError extends Error {
  constructor(readonly kind: PipelineInfraKind, message: string) {
    super(message)
    this.name = 'PipelineInfraError'
  }
}

/** 静默停流（看门狗中止）：模型长时间无任何输出/工具记录。
 *  这不是基础设施故障——重试与网络自动恢复都救不了它（同一次对话同一堵墙），
 *  必须按单元失败结算。此前该错误文案被误分类成 provider 中断，白吃 infraRetries 并
 *  让引擎把单元失败当成「网络中断」进入自动恢复（上限 20 次，全部原地空转）。 */
export class PipelineStallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PipelineStallError'
  }
}

export interface UnitOutcome {
  status: PipelineUnitStatus
  result: PipelineUnitResult
  modelCalls: number
  repairRounds: number
  /** 中断原因（interrupted 时） */
  infraKind?: PipelineInfraKind
}

interface Sink {
  fileChanges: PipelineFileChange[]
  writeRecoveries: UnitResultRecovery[]
  versionIds: string[]
}

interface UnitResultRecovery {
  filePath: string
  ledgerPath?: string
  error: string
}

interface AttemptTrace {
  index: number
  kind: 'initial' | 'infra' | 'repair'
  startedAt: string
  finishedAt?: string
  reason?: string
  fixedDefects?: number
}

function unitTaskId(runId: string, unitKey: string): string {
  return `pipeline-${runId}-${hashString(unitKey).slice(0, 12)}`
}

/** 基础设施错误分类：网络 / 凭据 / 供应商；无法归因的异常按单元失败处理（不得伪装成可恢复中断） */
export function classifyInfraError(error: unknown): PipelineInfraKind | undefined {
  // 静默停流按单元失败结算：文案里含「模型调用」等词，不清空命中就会被误判成供应商中断
  if (error instanceof PipelineStallError) return undefined
  // runTurn 重试耗尽抛出的携带 kind 的实例按构造时的裁决结算：文案匹配只是兜底
  // （中文错误如「余额不足」不含任何关键字，纯文案匹配会把重试耗尽的供应商中断误判成单元失败）
  if (error instanceof PipelineInfraError) return error.kind
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  // 供应商条目缺失是配置问题，不是凭据失效：按单元失败结算，别整轮暂停等一个不会自愈的
  // 「凭据」问题。API Key 未配置仍然归 auth（用户补密钥后复核即可恢复）。
  if (/配置缺失/i.test(text) && !/api key/i.test(text)) return undefined
  if (/\b401\b|\b403\b|unauthorized|forbidden|invalid api key|missing api key|api key 未配置|api key 缺失|authentication|鉴权|密钥/i.test(text)) return 'auth'
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|timeout|超时|连接|网络/i.test(text)) return 'network'
  if (/provider|供应商|模型调用|rate limit|\b429\b|\b5\d\d\b|server error|upstream|overloaded|bad gateway/i.test(text)) return 'provider'
  return undefined
}

function isAuthLike(text: string): boolean {
  return /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|missing api key|api key 未配置|api key 缺失|authentication|鉴权|密钥/i.test(text)
}

/** 进度出口 */
function progressOf(context: UnitRunContext, conversation: PipelineUnitResult['conversation']): (payload: Omit<PipelineProgressPayload, 'runId' | 'unitKey' | 'agentId'>) => void {
  return payload => {
    if (context.signal.aborted) return
    const full: PipelineProgressPayload = {
      runId: context.runId,
      unitKey: context.unit.key,
      agentId: context.unit.agentId,
      ...payload,
    }
    applyPipelineProgress(conversation ?? [], full)
    context.onProgress(full)
  }
}

function reportRelativePath(runId: string, unitKey: string): string {
  // 只读报告的文件名词干与单元分片同一实现（unitShardFileName：safeSegment 截断 + 键哈希后缀，
  // 同键必同词干、长度有界）——两处各写一份会在口径调整时漂移（分片名与报告名对不上）。
  return `${INKMIND_DIR}/${C().paths.pipelineRunsDir}/${runId}/reports/${unitShardFileName(unitKey)}.md`
}

async function writeReport(cwd: string, relPath: string, content: string): Promise<void> {
  const abs = join(cwd, relPath)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, content, 'utf-8')
}

/** 读取修复目标文件快照 */
async function readRepairFiles(cwd: string, paths: readonly string[]): Promise<RepairFileSnapshot[]> {
  const table = await readDeclaredArtifacts(cwd, paths)
  return paths.map(path => {
    const snapshot = table.get(path)
    const content = snapshot?.content ?? ''
    return {
      path,
      exists: snapshot?.exists ?? false,
      ...(content ? { content: content.length > C().pipeline.filePreviewMaxChars ? content.slice(0, C().pipeline.filePreviewMaxChars) : content } : {}),
    }
  })
}

/** 执行一个单元；全程不抛异常（基础设施失败归一为 interrupted） */
export async function runUnit(context: UnitRunContext): Promise<UnitOutcome> {
  const { unit, cwd, novelId, agentDir, signal, runId } = context
  const taskId = unitTaskId(runId, unit.key)
  const conversation: PipelineUnitResult['conversation'] = []
  const attempts: AttemptTrace[] = []
  const sink: Sink = { fileChanges: [], writeRecoveries: [], versionIds: [] }
  const emit = progressOf(context, conversation)
  const reportPath = unit.readonly === true ? reportRelativePath(runId, unit.key) : undefined
  let modelCalls = 0
  let repairRounds = 0
  let output = ''
  let session: DshSession | undefined
  let startedAt = new Date().toISOString()
  let infrastructureKind: PipelineInfraKind | undefined
  let lastRunError: string | undefined

  const snapshot = (status: PipelineUnitStatus, error?: string, extra?: Partial<PipelineUnitResult>): PipelineUnitResult => ({
    key: unit.key,
    status,
    label: unitLabelOf(unit.task, unit.item),
    agentId: unit.agentId,
    blockPath: unit.blockPath,
    ...(unit.item ? { itemLabel: unit.item.label } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
    attempts,
    ...(sink.fileChanges.length > 0 ? { fileChanges: sink.fileChanges } : {}),
    ...(sink.writeRecoveries.length > 0 ? { writeRecoveries: sink.writeRecoveries } : {}),
    conversation,
    ...(sink.versionIds.length > 0 ? { versionIds: sink.versionIds } : {}),
    fingerprint: unit.fingerprint,
    output: summarizeOutput(output),
    ...(reportPath ? { reportPath } : {}),
    ...extra,
  })

  const evaluate = async (): Promise<{ verdicts: PipelineVerdict[]; passed: boolean; defects: PipelineDefect[]; style: PipelineStyleResult[]; truncatedWarnings: PipelineDefect[] }> => {
    const artifacts = await readDeclaredArtifacts(cwd, unit.writes)
    const body = await bodyCheckContext(agentDir, unit.acceptance.style)
    const verdicts = evaluateChecks(unit.acceptance.hard, artifacts, body, primaryArtifactOf(unit.writes))
    const outcome = summarizeChecks(verdicts)
    // 风格指标必须与硬门禁同取主产物（正文优先），不能按 writes 声明顺序取首个：
    // 多产物单元把台账写在正文前面时，AI 味会去扫台账而不是正文。
    const style = evaluateStyleMetrics(unit.acceptance.style, artifacts, body, primaryArtifactOf(unit.writes))
    // 超限截断的非正文产物以 advisory 警告进台账：占位筛查只作用于前缀，漏检必须可感知
    const truncatedWarnings: PipelineDefect[] = []
    for (const [path, snapshot] of artifacts) {
      if (!snapshot.truncated) continue
      truncatedWarnings.push({
        path,
        subject: 'artifact_truncated',
        excerpt: path,
        suggestion: `产物超过单次验收读取上限（${C().pipeline.artifactReadMaxBytes} 字节），验收与占位筛查只作用于前缀；请把产物拆分或精简`,
        advisory: true,
      })
    }
    return { verdicts: outcome.verdicts, passed: outcome.passed, defects: outcome.defects, style, truncatedWarnings }
  }

  try {
    // ── 输入与 prompt ────────────────────────────────────────────────
    const inputContext: InputContext = {
      cwd,
      ...(unit.item ? { item: unit.item } : {}),
      ...(unit.bodyAnchor ? { bodyAnchor: unit.bodyAnchor } : {}),
      ...(unit.scriptAnchor ? { scriptAnchor: unit.scriptAnchor } : {}),
    }
    const declared = await resolveDeclaredInputs(unit.reads, inputContext)
    const goal = assembleGoal(unit.task, unit.item, context.params.input ?? '')
    const missingNote = unit.reads.length > 0 && declared.length === 0
      ? '【缺失材料】\n本单元声明的参考材料当前不可用。按缺省处理，基于现有材料继续，不要因此停止、反问或等待。'
      : ''
    const prompt = [declaredInputText(declared), goal, taskInputBlock(context.params.input ?? ''), missingNote]
      .filter(Boolean)
      .join('\n\n')
    const persona = await buildAgentPersona(agentDir, unit.agentId)

    session = await createDshSession({
      agentDir,
      cwd,
      agentId: unit.agentId,
      // 权限模式的沙箱轴对流水线同样有效：用户选「仅可查看」时，单元不得往磁盘写产物
      // （审批轴对此豁免——无人值守不能挂起；沙箱轴不是审批，是硬拒绝，必须保留）
      sandboxMode: await currentSessionSandboxMode(),
      errors: {
        missingModel: `单元 ${unitLabelOf(unit.task, unit.item)} 的代理 ${unit.agentId} 未绑定模型`,
        missingProvider: (providerId: string) => `供应商 ${providerId} 配置缺失`,
        missingApiKey: (providerId: string) => `供应商 ${providerId} 的 API Key 未配置`,
      },
      persistentId: context.sessionId,
      scope: { novelId, sessionId: context.sessionId, taskId, hostSurface: 'novel' },
      feature: 'pipeline',
      persona,
      // 流水线是无人值守运行：manual 审批模式不得让单元在无人应答的窗口前挂起
      approvalExempt: true,
      // 只读审阅单元：除 denyTools 外硬拒 MCP / shell / 技能脚本（它们能绕过写入执法）
      readonlySession: unit.readonly === true,
      denyTools: unit.readonly === true
        ? [...new Set([...C().pipeline.taskDenyToolNames, ...C().agents.auditDenyToolNames])]
        : C().pipeline.taskDenyToolNames,
      onWrite: unit.readonly === true
        ? async () => { throw new Error('只读审阅任务不得写入小说文件') }
        : params => writeArtifact(context, params, sink, emit),
      getWriteBaseline: async relPath => {
        const artifact = await readArtifactForWrite(cwd, relPath)
        return artifact.exists ? artifact.content ?? '' : null
      },
      onFileCommitted: notice => recordCommitted(notice, sink, emit),
    })
    startedAt = new Date().toISOString()

    const onAbort = (): void => {
      try { session?.abort() } catch { /* 会话已销毁 */ }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()

    let lastProgressAt = Date.now()
    const markProgress = (): void => { lastProgressAt = Date.now() }
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = session.subscribe(event => {
        if (event.type === 'text_delta') {
          markProgress()
          emit({ textDelta: event.delta })
        } else if (event.type === 'reasoning_delta') {
          markProgress()
          emit({ reasoningDelta: event.delta })
        } else if (event.type === 'tool_start' || event.type === 'tool_end') {
          markProgress()
          emit({
            toolEvent: {
              tool: event.tool,
              phase: event.type === 'tool_start' ? 'start' : 'end',
              ...(event.callId ? { callId: event.callId } : {}),
              ...(event.type === 'tool_start' && event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
              ...(event.type === 'tool_end' && event.resultSummary ? { resultSummary: event.resultSummary } : {}),
              ...(event.type === 'tool_end' && typeof event.success === 'boolean' ? { success: event.success } : {}),
            },
          })
        }
      })

      emit({ turn: { instruction: prompt } })
      const initial = await runTurn(context, session, prompt, {
        attempts,
        lastProgressAt: () => lastProgressAt,
        markProgress,
        kind: 'initial',
      })
      modelCalls += initial.turns
      lastRunError = initial.lastRunError
      output = initial.text

      if (unit.readonly === true) {
        if (signal.aborted) throw new Error('任务已中止')
        // 只读任务的空产出已在 runTurn 内重试并按单元失败抛出（此处 output 必非空白）；
        // 即便 runTurn 契约未来松动，报告非空硬门禁（file-nonempty）仍会兜底判 failed
        await writeReport(cwd, reportPath!, output)
        const verdicts = await evaluateReadonlyReport(cwd, reportPath!)
        const style: PipelineStyleResult[] = []
        const passed = programPassed(verdicts)
        const result = snapshot(passed ? 'completed' : 'failed', passed ? undefined : '审阅报告未落盘或为空', {
          verdicts,
          style,
          acceptance: {
            hard: verdicts,
            style,
            repairs: [],
            inputs: [],
            outputs: [reportPath!],
            disposition: passed ? 'completed' : 'failed',
            reportPath,
          },
        })
        finalizePipelineConversation(conversation, passed ? undefined : result.error)
        await cleanupSession(session)
        session = undefined
        await retireSession(context)
        return { status: result.status, result, modelCalls, repairRounds }
      }

      // ── 硬门禁 ────────────────────────────────────────────────────
      let evaluated = await evaluate()
      // 修复轮数消费验收契约的 maxQualityRepairs（当前契约恒为 1；未来放开契约执行器自动跟随）
      for (let round = 0; round < unit.acceptance.maxQualityRepairs && !evaluated.passed; round++) {
        const defects = evaluated.defects
        const files = await readRepairFiles(cwd, unit.writes)
        const repairInstruction = buildRepairInstruction({ goal, defects, files })
        emit({
          separator: `\n[程序] 硬门禁未通过（${defects.length} 处），执行质量修复（第 ${round + 1}/${unit.acceptance.maxQualityRepairs} 轮）…\n`,
          turn: { instruction: repairInstruction, repair: true },
        })
        repairRounds = round + 1
        const repaired = await runTurn(context, session, repairInstruction, {
          attempts,
          lastProgressAt: () => lastProgressAt,
          markProgress,
          kind: 'repair',
          fixedDefects: defects.length,
        })
        modelCalls += repaired.turns
        lastRunError = repaired.lastRunError
        output = mergeOutput(output, repaired.text)
        evaluated = await evaluate()
      }

      const warnings = [...evaluated.style.flatMap(item => item.details), ...evaluated.truncatedWarnings]
      const acceptance = {
        hard: evaluated.verdicts,
        style: evaluated.style,
        repairs: attempts.filter(item => item.kind === 'repair'),
        inputs: declared.map(item => ({ path: item.key })),
        outputs: [...unit.writes],
        disposition: (evaluated.passed ? 'completed' : 'failed') as 'completed' | 'failed',
      }
      const error = evaluated.passed ? undefined : describeFailure(evaluated.defects)
      const result = snapshot(evaluated.passed ? 'completed' : 'failed', error, {
        verdicts: evaluated.verdicts,
        style: evaluated.style,
        acceptance,
        ...(warnings.length > 0 ? { warnings } : {}),
      })
      finalizePipelineConversation(conversation, error)
      await cleanupSession(session)
      session = undefined
      await retireSession(context)
      return { status: result.status, result, modelCalls, repairRounds }
    } finally {
      signal.removeEventListener('abort', onAbort)
      try { unsubscribe?.() } catch { /* 退订失败不影响结论 */ }
    }
  } catch (error) {
    infrastructureKind = signal.aborted ? undefined : classifyInfraError(error)
    const status: PipelineUnitStatus = signal.aborted || infrastructureKind !== undefined ? 'interrupted' : 'failed'
    const reason = signal.aborted ? '任务已中止' : describeError(error)
    const last = attempts[attempts.length - 1]
    if (last && !last.finishedAt) {
      last.finishedAt = new Date().toISOString()
      last.reason = reason
    }
    const result = snapshot(status, reason)
    finalizePipelineConversation(conversation, reason)
    await cleanupSession(session)
    await retireSession(context)
    writeLog(signal.aborted ? 'info' : 'error', 'pipeline',
      `unit_${status} runId=${runId} key=${unit.key}${infrastructureKind ? ` infra=${infrastructureKind}` : ''} detail=${reason}`)
    return { status, result, modelCalls, repairRounds, ...(infrastructureKind ? { infraKind: infrastructureKind } : {}) }
  } finally {
    if (lastRunError) {
      // 供应商错误会以「正常 resolve + lastRunError」形态出现；仅留痕，分类由执行层决定
      writeLog('warn', 'pipeline', `unit_last_run_error runId=${runId} key=${unit.key} detail=${lastRunError}`)
    }
  }
}

/** 单轮执行 + 基础设施重试（同一会话内继续） */
async function runTurn(
  context: UnitRunContext,
  session: DshSession,
  prompt: string,
  parts: {
    attempts: AttemptTrace[]
    lastProgressAt: () => number
    markProgress: () => void
    kind: 'initial' | 'repair'
    fixedDefects?: number
  },
): Promise<{ text: string; turns: number; lastRunError?: string }> {
  const { signal, runId, unit } = context
  const maxRetries = C().pipeline.infraRetries
  let retries = 0
  for (;;) {
    parts.markProgress()
    const trace: AttemptTrace = {
      index: parts.attempts.length + 1,
      kind: retries === 0 ? parts.kind : 'infra',
      startedAt: new Date().toISOString(),
      ...(retries === 0 && parts.fixedDefects !== undefined ? { fixedDefects: parts.fixedDefects } : {}),
    }
    parts.attempts.push(trace)
    let outcome: Awaited<ReturnType<typeof promptWithContinuation>>
    try {
      outcome = await withPromptWatchdog(session, {
        lastProgressAt: parts.lastProgressAt,
        aborted: () => signal.aborted,
        describe: `unit_prompt_stalled runId=${runId} key=${unit.key}`,
      }, () => promptWithContinuation(session, prompt, {
        // 流水线刻意关闭 max-tokens 自动续写：无人值守下续写会把「模型被截断」伪装成正常完成，
        // 而单元产出的正确出口是硬门禁失败 + 唯一一次修复轮（修复指令会带上当前磁盘快照）。
        hasOutput: () => true,
        aborted: () => signal.aborted,
      }))
    } catch (error) {
      trace.finishedAt = new Date().toISOString()
      trace.reason = describeError(error)
      if (signal.aborted) throw error
      const kind = classifyInfraError(error)
      // 凭据失效与不可归因异常不重试；只有网络/供应商瞬时错误走 infraRetries
      if (kind === undefined || kind === 'auth' || retries >= maxRetries) throw error
      retries += 1
      continue
    }
    trace.finishedAt = new Date().toISOString()
    if (signal.aborted) throw new Error('任务已中止')
    const runError = session.lastRunError()
    const text = outcome.text ?? ''
    if (runError && !text.trim()) {
      trace.reason = `模型调用失败：${runError.message}`
      if (isAuthLike(runError.message)) throw new PipelineInfraError('auth', runError.message)
      const kind = classifyInfraError(runError.message)
      // 模型/供应商配置缺失是确定性配置问题：重试与网络暂停都不会自愈，按普通单元失败收口
      if (kind === undefined && /未绑定模型|配置缺失/i.test(runError.message) && !/api key/i.test(runError.message)) {
        throw new Error(runError.message)
      }
      if (retries >= maxRetries) throw new PipelineInfraError(kind ?? 'provider', runError.message)
      retries += 1
      continue
    }
    if (!text.trim() && unit.readonly === true) {
      // 普通错误（非 PipelineInfraError）：按单元失败结算——重试耗尽的空产出不是可恢复中断，
      // 不得借 PipelineInfraError 的 kind 触发运行级网络暂停（classifyInfraError 已按构造类型裁决）
      if (retries >= maxRetries) throw new Error('审阅任务没有产出内容')
      retries += 1
      continue
    }
    return { text, turns: retries + 1, ...(runError ? { lastRunError: runError.message } : {}) }
  }
}

/** 只读审阅报告硬门禁 */
async function evaluateReadonlyReport(cwd: string, reportPath: string): Promise<PipelineVerdict[]> {
  const artifacts = await readDeclaredArtifacts(cwd, [reportPath])
  const snapshot = artifacts.get(reportPath)
  const passed = snapshot?.exists === true && (snapshot.content ?? '').trim() !== ''
  return [{
    kind: 'file-nonempty',
    passed,
    defects: passed ? [] : [{ subject: 'missing', excerpt: reportPath, suggestion: '审阅任务必须产出非空报告' }],
  }]
}

function programPassed(verdicts: readonly PipelineVerdict[]): boolean {
  return verdicts.every(verdict => verdict.passed || verdict.unavailable === true)
}

interface PromptWatchdogTiming {
  idleMs: number
  checkIntervalMs: number
  reason: string
}

/** 在途模型调用的静默停流看门狗 */
export async function withPromptWatchdog<T>(
  session: Pick<DshSession, 'abort'>,
  options: {
    lastProgressAt: () => number
    aborted: () => boolean
    describe: string
    timing?: PromptWatchdogTiming
  },
  task: () => Promise<T>,
): Promise<T> {
  const timing = options.timing ?? C().pipeline.promptStall
  const stallError = (): Error => new PipelineStallError(replacePlaceholder(timing.reason, '{minutes}', String(Math.max(1, Math.round(timing.idleMs / 60_000)))))
  let stalled = false
  let abortTimer: ReturnType<typeof setTimeout> | undefined
  let rejectStalled: ((error: Error) => void) | undefined
  const stalledResult = new Promise<never>((_resolve, reject) => { rejectStalled = reject })
  const check = (): void => {
    if (stalled || options.aborted()) return
    if (Date.now() - options.lastProgressAt() <= timing.idleMs) return
    stalled = true
    writeLog('warn', 'pipeline', `${options.describe} idleMs=${timing.idleMs}`)
    try { session.abort() } catch { /* 已销毁 */ }
    // session.abort 不响应时也必须退出：只等待一个取消宽限，随后把停流错误抛给单元结算。
    abortTimer = setTimeout(() => rejectStalled?.(stallError()), C().pipeline.runtime.abortDrainMs)
    abortTimer.unref?.()
  }
  const timer = setInterval(check, timing.checkIntervalMs)
  check()
  try {
    if (stalled) throw stallError()
    const outcome = await Promise.race([Promise.resolve().then(task), stalledResult])
    if (stalled) throw stallError()
    return outcome
  } catch (error) {
    if (stalled) throw stallError()
    throw error
  } finally {
    clearInterval(timer)
    if (abortTimer) clearTimeout(abortTimer)
  }
}

function mergeOutput(base: string, delta: string | undefined): string {
  const addition = (delta ?? '').trim()
  return addition ? `${base}\n${addition}`.trim() : base
}

function summarizeOutput(output: string): string {
  const { unitOutputMaxChars, unitOutputTruncationSuffix } = C().pipeline
  return output.length > unitOutputMaxChars ? `${output.slice(0, unitOutputMaxChars)}${unitOutputTruncationSuffix}` : output
}

function describeFailure(defects: readonly PipelineDefect[]): string {
  const limit = C().pipeline.repair.failureReasonMaxItems
  const reasons = defects.slice(0, limit).map(defect =>
    `${defect.line === undefined ? '' : `第 ${defect.line} 行 `}${defect.subject}：${defect.suggestion}`)
  return reasons.length > 0 ? `硬门禁不通过（${defects.length} 处）：${reasons.join('；')}` : '硬门禁不通过（无可执行缺陷）'
}

function recordCommitted(
  notice: AgentFileCommit,
  sink: Sink,
  emit: (payload: Omit<PipelineProgressPayload, 'runId' | 'unitKey' | 'agentId'>) => void,
): void {
  sink.fileChanges.push({ filePath: notice.filePath, operation: notice.operation })
  if (notice.fileChange.versionId) sink.versionIds.push(notice.fileChange.versionId)
  emit({ fileChange: notice.fileChange })
}

async function writeArtifact(
  context: UnitRunContext,
  params: AgentWriteRequest,
  sink: Sink,
  emit: (payload: Omit<PipelineProgressPayload, 'runId' | 'unitKey' | 'agentId'>) => void,
): Promise<{ filePath: string }> {
  if (context.signal.aborted) throw new Error('任务已中止')
  if (!isSafeRelativePath(params.relPath)) throw new Error('写入目标路径无效')
  // 写入基线语义（与有人值守车道的刻意分工）：对话/委派/CLI 用观察台账 CAS——模型必须先读
  // 后写（未观察的既有文件被拒，保护用户并发编辑）；流水线单元是声明式产物的无人值守批量
  // 作业，写作上下文经 inputs 注入而非模型 read（出厂模板全部 reads: []，改写类单元写的是
  // 已存在的既有章节），要求「先读」会让全部返工模板写不进正文。故这里以「写入时刻磁盘
  // 内容」为 CAS 期望值（恒通过、不拦截），产物归属由单元的 writes 声明与硬门禁裁决。
  const existing = params.baseline !== undefined
    ? { exists: params.baseline !== null, content: params.baseline ?? '' }
    : (await readArtifactForWrite(context.cwd, params.relPath))
  const operation = existing?.exists ? 'replace' as const : 'create' as const
  let fileChange: FileChangeSummary
  try {
    const written = await getVersionRepository(context.cwd, context.novelId).write({
      filePath: params.relPath,
      content: params.content,
      expectedContent: existing?.content ?? '',
      expectMissing: !existing?.exists,
      source: 'ai',
      agentId: params.agentId,
      taskId: params.taskId,
      operation: 'replace',
    })
    if (!written) throw new Error('版本写入未返回变更摘要')
    fileChange = written
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith(C().uiMessages.writeOkHistoryFailed))) throw error
    sink.fileChanges.push({ filePath: params.relPath, operation })
    const recovery = await persistWriteRecovery(context, params.relPath, operation, existing?.content ?? '', params.content, error)
    sink.writeRecoveries.push(recovery)
    throw new Error(`文件 ${params.relPath} 已写入，版本历史提交失败；恢复台账：${recovery.ledgerPath ?? '写入失败'}`)
  }
  recordCommitted({
    relPath: params.relPath,
    filePath: params.relPath,
    cwd: context.cwd,
    content: params.content,
    operation,
    fileChange,
  }, sink, emit)
  return { filePath: params.relPath }
}

async function persistWriteRecovery(
  context: UnitRunContext,
  filePath: string,
  operation: 'create' | 'replace',
  beforeContent: string,
  attemptedContent: string,
  historyError: unknown,
): Promise<UnitResultRecovery> {
  const error = describeError(historyError)
  const payload = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    runId: context.runId,
    pipelineId: context.pipelineId,
    novelId: context.novelId,
    unitKey: context.unit.key,
    taskId: unitTaskId(context.runId, context.unit.key),
    filePath,
    operation,
    beforeExists: operation === 'replace',
    beforeContent,
    attemptedContent,
    historyError: error,
  }
  const ledgerPath = join(context.cwd, INKMIND_DIR, C().paths.pipelineRunsDir, context.runId, 'write-recovery', `${hashString(`${filePath}:${attemptedContent}`)}.recovery`)
  try {
    await writeJson(ledgerPath, payload)
    writeLog('error', 'pipeline', `write_history_recovery_saved runId=${context.runId} key=${context.unit.key} file=${filePath} ledger=${ledgerPath}`)
    return { filePath, ledgerPath, error }
  } catch (recoveryError) {
    try {
      writeJsonSync(ledgerPath, payload)
      return { filePath, ledgerPath, error }
    } catch (fallbackError) {
      const detail = `${error}；恢复台账写入失败：${describeError(recoveryError)}；同步抢救失败：${describeError(fallbackError)}`
      writeLog('error', 'pipeline', `write_history_recovery_failed runId=${context.runId} key=${context.unit.key} file=${filePath} detail=${detail}`)
      return { filePath, error: detail }
    }
  }
}

async function cleanupSession(session: DshSession | undefined): Promise<void> {
  if (!session) return
  try { await session.dispose() } catch (error) { writeLog('warn', 'pipeline', `unit_session_dispose_failed detail=${describeError(error)}`) }
}

async function retireSession(context: UnitRunContext): Promise<void> {
  discardDraftsForTask(unitTaskId(context.runId, context.unit.key))
  // 单元会话键含 Date.now()（每次尝试都是新键，永不续跑），成功与失败都直接删产物：
  // 保留只会在 .inkmind/sessions 里无限累积，并被整书导出一起带走
  await prunePersistedSession(context.sessionId, context.cwd).catch(error => {
    writeLog('warn', 'pipeline', `unit_session_prune_failed runId=${context.runId} key=${context.unit.key} detail=${describeError(error)}`)
  })
}
