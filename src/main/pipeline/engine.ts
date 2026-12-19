// 运行引擎（Pipeline 2.0）
//
// 语义：
//   - 单元失败不取消整条运行；下游继续，运行终态 partial；
//   - 每个单元最多一次质量修复（unit-runner 内）；
//   - 没有 gate/semantic/repair 预算；
//   - 支持暂停/恢复：同一 runId，attempt 递增；
//   - 网络/凭据中断由协调器暂停，不把单元判死；
//   - 运行截止只按 token 预算，不设执行时长上限；
//
// 官方 workflow 只负责「谁先谁后、谁与谁并行」；产品语义全部在宿主。

import { readFile } from 'node:fs/promises'
import {
  RUN_SCHEMA_VERSION,
  type PipelineDefinition,
  type PipelineProgressPayload,
  type PipelineRun,
  type PipelineRunParams,
  type PipelineRunStatus,
  type PipelineUnitPlan,
  type PipelineUnitPlanSet,
  type PipelineUnitResult,
  type PipelineUnitStatus,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { aggregateRunStatus, deadlineReason, networkAutoResumeDue } from '../../shared/pipeline/policy.js'
import { taskLabelOf } from '../../shared/pipeline/plan.js'
import { hashString } from '../../shared/pipeline/fingerprint.js'
import type { UnitOutcome } from './unit-runner.js'
import { ProviderGate } from './provider-gate.js'
import type { DshSession } from '../agent/dsh-runtime.js'
import { loadDshRuntime } from '../agent/dsh-runtime-loader.js'
import {
  activeRunEntries,
  activeRunHandle,
  hasActiveRun as registryHasActiveRun,
  hasActiveRunForPipeline as registryHasActiveRunForPipeline,
  liveRun as registryLiveRun,
  registerActiveRun,
  unregisterActiveRun,
  type ActiveRunEntry,
  type RunHandle,
} from './run-registry.js'
import {
  appendEvent,
  alignPausedRunRetryAt,
  endRunLease,
  flushEvents,
  flushUnitShards,
  hasForeignLiveLease,
  pruneRunDirs,
  readRun,
  readAuthoringState,
  resetUnitForRetry,
  runEventSnapshot,
  startRunLease,
  touchRunLease,
  writePlanSnapshot,
  writeAuthoringState,
  writeRunSummary,
  writeUnitShard,
  type AuthoringState,
  type AuthoringDefinition,
} from './records.js'
import { writeLog } from '../logger.js'
import { takePipelineControl } from './control.js'
import { readDeclaredArtifacts } from './checks-host.js'
import { describeError } from '../../shared/error-text.js'
import type { CompiledPlan } from './compile.js'
import { pipelineConfigPaths } from './config-paths.js'
import { reduceUsageBySessionPrefix } from '../usage/usage-ledger.js'
import type { WindowManager } from '../window-manager.js'
import { compileWorkflowScript, pipelineProviderName } from './workflow-script.js'
import { registerPipelineProvider, type PipelineProviderContext } from './unit-agent-provider.js'
import { authoringPlanner as productionAuthoringPlanner } from './authoring.js'

type AuthoringPlanner = typeof productionAuthoringPlanner
type AuthoringPreparedGeneration = Awaited<ReturnType<AuthoringPlanner['prepareAuthoringGeneration']>>

interface RunStartInput {
  windowManager: WindowManager
  cwd: string
  novelId: string
  agentDir: string
  runId: string
  pipelineId: string
  pipelineName: string
  compiled: CompiledPlan
  params: PipelineRunParams
  authoringDefinition?: PipelineDefinition
  authoringPlanner?: AuthoringPlanner
  /** 只重跑失败/中断单元：来源运行 */
  reuseFrom?: Record<string, PipelineUnitResult>
  /** 持续创作重试时继承来源代次与历史，成功单元仍按指纹复用 */
  reuseAuthoring?: AuthoringState
  /** 暂停后的继续：同一 runId 的既有运行 */
  existingRun?: PipelineRun
  /** 控制文件时效下限（毫秒时间戳）：早于它的 control.json 属于上一轮暂停/旧进程遗留，
   *  起跑即丢弃。缺省 = 引擎构造时刻；命令总线在取得启动锁后传入锁获取时刻——恢复窗口
   *  内（锁已取得、引擎尚未构造）写入的中止/暂停意图属于本次起跑，起跑首拍必须消费。 */
  controlSinceMs?: number
}

export type { RunHandle } from './run-registry.js'

interface UnitState {
  plan: PipelineUnitPlan
  status: PipelineUnitStatus
  output: string
  result?: PipelineUnitResult
}

interface WorkflowResultShape {
  stopReason: string
  value?: unknown
  error?: string
}

interface WorkflowRunShape {
  id: string
  result: Promise<WorkflowResultShape>
  cancel(): void
  dispose(): Promise<void>
}

interface WorkflowEngineShape {
  start(request: {
    meta: { name: string; description: string; whenToUse?: string; phases?: Array<{ title: string; detail?: string; provider?: string; model?: string }> }
    script: string
    args?: unknown
    parent: unknown
    subagentProvider?: string
    maxTotalAgents?: number
    signal: AbortSignal
  }): WorkflowRunShape
}

/** 网络自动恢复定时器的进程级台账（key = novelId\u0000runId）。
 *  中止/手动继续/新运行启动都要能撤销它，否则旧定时器到点会把已结束的运行复活。 */
const autoResumeTimers = new Map<string, { novelId: string; timer: ReturnType<typeof setTimeout> }>()

function autoResumeKey(novelId: string, runId: string): string {
  return `${novelId}\u0000${runId}`
}

function emptyPlan(): PipelineUnitPlanSet {
  return { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }
}

/** 撤销某本小说（可限定 runId）的网络自动恢复定时器 */
export function cancelPipelineAutoResume(novelId: string, runId?: string): void {
  const prefix = `${novelId}\u0000`
  for (const [key, entry] of [...autoResumeTimers]) {
    if (!key.startsWith(prefix)) continue
    if (runId !== undefined && key !== autoResumeKey(novelId, runId)) continue
    clearTimeout(entry.timer)
    autoResumeTimers.delete(key)
  }
}

export class Engine {
  private readonly units = new Map<string, UnitState>()
  private readonly order: string[] = []
  private readonly inFlight = new Set<string>()
  private readonly inFlightWaiters = new Set<() => void>()
  private readonly settled = new Set<string>()
  private readonly controller = new AbortController()
  /** 编排取消信号：用户中止、强制暂停、网络/鉴权中断与 deadline 共用；与结果等待分离，
   *  官方 workflow 即使不响应 cancel 也能按 abortDrainMs 有界收口。 */
  private readonly stopOrchestration = new AbortController()
  private readonly stats = { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 }
  private run: PipelineRun | undefined
  private currentPlan: CompiledPlan['plan'] | undefined
  private authoringState: AuthoringState | undefined
  private generationPrepared = false
  private finished = false
  /** 终态收口的中止/截止 drain 窗口：允许在途单元结算落账，避免已生成的对话/文件被空结果覆盖 */
  private allowingDrainSettlement = false
  private startedAtMs = 0
  private activeBaseMs = 0
  private workflowRun: WorkflowRunShape | undefined
  private workflowSettledNormally = false
  private orchestrationStopped = false
  private driverSession: DshSession | undefined
  private readonly settledPromise: Promise<void>
  private resolveSettled!: () => void
  private unregisterProvider: (() => void) | undefined
  private readonly registryEntry: ActiveRunEntry
  private pauseRequested: 'graceful' | 'force' | undefined
  private pauseReason: 'user' | 'network' | 'auth' | 'recovery' | undefined
  private deadlineTripped = false
  private engineFault = false
  /** 计划快照已落盘：快照是可恢复性的前提，缺失时暂停态会变成「暂停但永远无法继续」，必须按 failed 收口 */
  private planSnapshotWritten = false
  private readonly providerCache = new Map<string, { fingerprint: string; pending: Promise<string | undefined> }>()
  private tokenRefresh: Promise<void> = Promise.resolve()
  private readonly gate = new ProviderGate()
  private autoResumeTimer: ReturnType<typeof setTimeout> | undefined
  private controlTimer: ReturnType<typeof setInterval> | undefined
  /** 本实例起跑时刻：早于它的 control.json 属于上一轮暂停/旧进程，必须丢弃；
   *  命令总线传入启动锁获取时刻，恢复窗口内写入的意图（锁已取得、引擎未构造）不算遗留。 */
  private readonly controlSinceMs: number

  private constructor(private readonly input: RunStartInput) {
    this.controlSinceMs = input.controlSinceMs ?? Date.now()
    this.settledPromise = new Promise<void>(resolve => { this.resolveSettled = resolve })
    this.registryEntry = {
      novelId: input.novelId,
      runId: input.runId,
      pipelineId: input.pipelineId,
      isFinished: () => this.finished,
      handle: () => this.handle(),
      liveRun: () => this.run,
      subject: this,
    }
    registerActiveRun(this.registryEntry)
    input.windowManager.registerBackgroundCwd(input.novelId, input.cwd)
  }

  static get active(): Map<string, Engine> {
    const map = new Map<string, Engine>()
    for (const entry of activeRunEntries()) {
      if (entry.subject instanceof Engine) map.set(`${entry.novelId}::${entry.runId}`, entry.subject)
    }
    return map
  }

  static begin(input: RunStartInput): RunHandle {
    if (registryHasActiveRun(input.novelId)) throw new Error(C().pipeline.ui.activeRunHint)
    const engine = new Engine(input)
    setImmediate(() => { void engine.execute() })
    return engine.handle()
  }

  static resume(input: RunStartInput): RunHandle {
    if (registryHasActiveRun(input.novelId)) throw new Error(C().pipeline.ui.activeRunHint)
    if (!input.existingRun) throw new Error('恢复运行缺少既有运行记录')
    const engine = new Engine(input)
    setImmediate(() => { void engine.execute() })
    return engine.handle()
  }

  private handle(): RunHandle {
    return {
      runId: this.input.runId,
      abort: () => {
        this.pauseRequested = undefined
        this.pauseReason = undefined
        this.stopOrchestration.abort()
        this.controller.abort()
        this.workflowRun?.cancel()
      },
      pause: (mode: 'graceful' | 'force') => this.pause(mode),
      status: () => this.run?.status ?? 'pending',
      settled: () => this.settledPromise,
    }
  }

  static handleOf(novelId: string, runId: string): RunHandle | undefined {
    return activeRunHandle(novelId, runId)
  }

  static hasActiveRun(novelId: string): boolean {
    return registryHasActiveRun(novelId)
  }

  static hasActiveRunForPipeline(novelId: string, pipelineId: string): boolean {
    return registryHasActiveRunForPipeline(novelId, pipelineId)
  }

  static liveRun(novelId: string, runId: string): PipelineRun | undefined {
    return registryLiveRun(novelId, runId)
  }

  // ── 暂停 ────────────────────────────────────────────────────────────

  async pause(mode: 'graceful' | 'force'): Promise<boolean> {
    if (this.finished) return false
    // 中止已发出：暂停不再受理（中止优先于暂停，AGENTS §3.5）——收口竞态里到达的 pause
    // 不得把本次运行从 aborted 改写成 paused（跨进程投递路径没有 command-bus 的暂停态补收口）
    if (this.controller.signal.aborted) return false
    // 起跑窗口（begin/resume 到 init 建立运行记录前）run 尚未登记：预登记暂停意图即可——
    // runOnce 首拍就按 paused 收口，不让用户在这个毫秒级窗口里收到「运行不可暂停」误报
    if (this.run === undefined) {
      this.pauseReason = 'user'
      this.pauseRequested = mode
      writeLog('info', 'pipeline', `pipeline_pause_preregistered run=${this.input.runId} mode=${mode}`)
      return true
    }
    if (this.run.status !== 'running' && this.run.status !== 'pending') return false
    this.pauseReason = 'user'
    this.pauseRequested = mode
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer)
      this.autoResumeTimer = undefined
      cancelPipelineAutoResume(this.input.novelId, this.input.runId)
    }
    if (mode === 'force') {
      this.stopOrchestration.abort()
      this.workflowRun?.cancel()
    }
    writeLog('info', 'pipeline', `pipeline_pause_requested run=${this.input.runId} mode=${mode}`)
    return true
  }

  /** 网络/鉴权中断自动暂停：直接升级为 force（中止在途单元）——挂起落盘必须收口，
   *  不能等在途单元跑完再停（那会持续打在已断的网络上）。用户已请求暂停时保持用户暂停
   *  语义（pauseReason='user'：不覆盖为 force、不自动恢复），本次失败单元按 interrupted
   *  结算、恢复后照常重跑；仅 force 优先收口这一既定方向不可逆（pauseRequested==='force'
   *  时不再降级重复 cancel） */
  private pauseFromNetwork(kind: 'network' | 'auth', reason: string): void {
    // 中止优先于暂停（pause() 同一裁决）：abort() 会先清空 pauseRequested 再中止控制器，
    // 之后送达的中断结果（infraKind 在失败时刻就已分类落进 outcome）若不改写成暂停，
    // runOnce finally 才能按 aborted 收口。缺这道守卫时，用户在网络抖动瞬间点中止，
    // 收口竞态会把 aborted 改写成 paused(network) 并排自动恢复定时器——中止被静默撤销、
    // 一个退避档后运行自行复活。
    if (this.controller.signal.aborted || this.finished || this.pauseReason === 'user') return
    // 并行单元可先后送达 network/auth：auth 是更高优先级，即使 network 已触发 force
    // 也必须升级；反向到达则保持 auth，不能被 network 降级。
    if (kind === 'network' && this.pauseReason === 'auth') return
    this.pauseReason = kind
    this.pauseRequested = 'force'
    this.run!.lastError = reason
    this.stopOrchestration.abort()
    this.workflowRun?.cancel()
    writeLog('warn', 'pipeline', `pipeline_pause_${kind} run=${this.input.runId} detail=${reason}`)
  }

  // ── 初始化 ──────────────────────────────────────────────────────────

  private async init(): Promise<void> {
    const { params, runId, pipelineId, novelId, pipelineName, existingRun } = this.input
    startRunLease(this.input.cwd, runId)
    const persisted = await readAuthoringState(this.input.cwd, runId)
    const suppliedDefinition = (persisted?.definition ?? this.input.authoringDefinition) as AuthoringDefinition | undefined
    const authoringDefinition = suppliedDefinition?.authoring?.mode === 'continuous' ? suppliedDefinition : undefined
    if (this.input.reuseAuthoring && (!authoringDefinition || this.input.reuseAuthoring.definition.id !== authoringDefinition.id)) {
      throw new Error('重试来源与当前持续创作流水线不一致')
    }
    const reusedAuthoring = this.input.reuseAuthoring && !persisted
      ? {
          ...structuredClone(this.input.reuseAuthoring),
          currentPlan: emptyPlan(),
          selectedStages: [],
          batchIndex: 0,
          completionRequested: false,
        }
      : undefined
    const compiled = authoringDefinition
      ? { plan: persisted?.currentPlan ?? emptyPlan() }
      : this.input.compiled
    this.currentPlan = compiled.plan
    this.authoringState = persisted ?? reusedAuthoring
    this.generationPrepared = persisted !== null && persisted.currentPlan.units.length > 0
    const units = compiled.plan.units
    for (const plan of units) {
      const sameRun = existingRun?.units[plan.key]
      const reuse = this.input.reuseFrom?.[plan.key]
      const prior = sameRun ?? (reuse && this.canReuse(reuse, plan) ? reuse : undefined)
      const status: PipelineUnitStatus = sameRun
        ? (sameRun.status === 'completed' || sameRun.status === 'satisfied' || sameRun.status === 'failed' || sameRun.status === 'skipped'
            ? sameRun.status
            : 'pending')
        : (prior ? 'satisfied' : 'pending')
      // pending 化（存量 interrupted/running，或无可复用 prior）不携带旧结果：本次 attempt 会
      // 重跑该单元，保留旧结果会让 run.units 投影展示上一次的验收台账而引擎内部视其为待执行
      const resetToPending = status === 'pending'
      this.units.set(plan.key, {
        plan,
        status,
        output: resetToPending ? '' : (prior?.output ?? ''),
        ...(prior && !resetToPending ? { result: prior } : {}),
      })
      this.order.push(plan.key)
    }
    if (existingRun) {
      this.activeBaseMs = existingRun.activeMs
      // 非 token 计数跨 attempt 延续（token 由用量台账按 run 前缀重算）；
      // 上次暂停的原因/错误/终态字段不得带进本次执行（成功完成仍显示旧网络错误）。
      this.stats.modelCalls = existingRun.stats.modelCalls
      this.stats.repairRounds = existingRun.stats.repairRounds
      this.stats.failedUnits = existingRun.stats.failedUnits
      // token 由用量台账按 run 前缀重算；先带旧值兜底，台账读不到时预算也不会从 0 重新起算
      this.stats.tokens = { ...existingRun.stats.tokens }
      this.run = {
        ...existingRun,
        status: 'running',
        attempt: existingRun.attempt + 1,
        resumeCount: existingRun.resumeCount + 1,
        pauseReason: undefined,
        pausedAt: undefined,
        retryAt: undefined,
        networkResumeFailures: 0,
        finishedAt: undefined,
        terminalReason: undefined,
        lastError: undefined,
        units: { ...existingRun.units },
      }
    } else {
      this.run = {
        runId,
        pipelineId,
        novelId,
        status: 'pending',
        schemaVersion: RUN_SCHEMA_VERSION,
        startedAt: new Date().toISOString(),
        pipelineName,
        ...(Object.keys(params).length > 0 ? { params } : {}),
        units: {},
        plannedUnitCount: units.length,
        stats: this.snapshotStats(),
        attempt: 1,
        resumeCount: 0,
        networkResumeFailures: 0,
        activeMs: 0,
      }
    }
    if (authoringDefinition) {
      this.authoringState ??= {
        generation: 1,
        definition: authoringDefinition,
        currentPlan: compiled.plan,
        history: [],
        noProgressCount: 0,
        selectedStages: [],
        batchIndex: 0,
        inventoryHash: '',
        completionRequested: false,
        completionVerificationPending: false,
      }
      Object.assign(this.run!, { authoring: this.authoringState })
      this.run!.plannedUnitCount = this.authoringState.history.reduce((sum, item) => sum + item.plan.units.length, 0)
        + (this.generationPrepared ? compiled.plan.units.length : 0)
    }
    // 恢复运行：预算判定前先把台账里的既有 token 用量装回（否则第一次 deadline 检查按 0 起算，
    // 已超预算的运行还能再跑一轮）；台账不可读时保留上面带入的旧值。
    if (existingRun) await this.refreshTokens()
    this.startedAtMs = Date.now()
    this.startControlPolling()
    for (const unit of this.units.values()) {
      if (unit.result) this.run!.units[unit.plan.key] = unit.result
    }
    // 计划快照是可恢复性的前提：先落盘再起跑，写不进去就 fail-closed，避免留下「暂停但永远无法继续」的运行
    const planWritten = this.authoringState
      ? await writeAuthoringState(this.input.cwd, runId, this.authoringState)
      : await writePlanSnapshot(this.input.cwd, runId, compiled.plan)
    if (!planWritten) {
      throw new Error('运行计划快照写入失败：本次运行无法在中断后恢复，已在起跑前中止')
    }
    this.planSnapshotWritten = true
    if (!existingRun) {
      void appendEvent(this.input.cwd, {
        at: new Date().toISOString(),
        type: 'run-created',
        runId,
        payload: { unitCount: units.length, novelId, pipelineId, pipelineName, startedAt: this.run.startedAt, plannedUnitCount: this.run.plannedUnitCount, ...(Object.keys(params).length > 0 ? { params } : {}) },
      })
      void appendEvent(this.input.cwd, { at: new Date().toISOString(), type: 'plan-frozen', runId, payload: { planId: runId } })
      void appendEvent(this.input.cwd, { at: new Date().toISOString(), type: 'run-started', runId, payload: {} })
    } else {
      void appendEvent(this.input.cwd, { at: new Date().toISOString(), type: 'run-resumed', runId, payload: { attempt: this.run.attempt } })
    }
    // 复用前复核产物仍在盘上：产物被删/清空时不得继续复用（completed 与 satisfied 同口径——
    // 恢复既有运行时 completed 单元同样不能只信旧状态）
    for (const unit of this.order.map(key => this.units.get(key)!)) {
      if (unit.status !== 'satisfied' && unit.status !== 'completed') continue
      if (await declaredArtifactsPresent(this.input.cwd, unit.plan.writes)) continue
      const previous = unit.result
      unit.status = 'pending'
      unit.output = ''
      unit.result = undefined
      delete this.run!.units[unit.plan.key]
      // 同一 run 的 completed/satisfied 被删空后，必须先落 reset 事件并删旧分片再重跑；
      // 否则崩溃恢复会把旧 completed 当成有效台账，详情也可能从旧分片复活。
      if (existingRun && previous && !await resetUnitForRetry(this.input.cwd, runId, unit.plan.key, this.run!.attempt, previous)) {
        this.engineFault = true
        this.run!.terminalReason = `单元 ${unit.plan.key} 重跑前重置失败，已停止以避免旧验收台账复活`
        return
      }
    }
    // 复用/既有完成单元立即收口（面板与进度可见）
    for (const unit of this.order.map(key => this.units.get(key)!)) {
      if (unit.status === 'satisfied') this.settleSatisfied(unit)
      if (unit.status === 'completed' || unit.status === 'failed' || unit.status === 'skipped') this.settled.add(unit.plan.key)
    }
  }

  private canReuse(prior: PipelineUnitResult | undefined, plan: PipelineUnitPlan): boolean {
    return prior !== undefined
      && (prior.status === 'completed' || prior.status === 'satisfied')
      && prior.fingerprint === plan.fingerprint
  }

  private snapshotStats(): PipelineRun['stats'] {
    return { ...this.stats, tokens: { ...this.stats.tokens } }
  }

  private activeMs(): number {
    return this.activeBaseMs + (this.startedAtMs > 0 ? Date.now() - this.startedAtMs : 0)
  }

  // ── 执行 ────────────────────────────────────────────────────────────

  private async execute(): Promise<void> {
    try {
      await this.init()
      if (this.engineFault) await this.finish('failed', this.run!.terminalReason)
      else await this.runOnce()
    } catch (error) {
      writeLog('error', 'pipeline', `pipeline_run_unhandled runId=${this.input.runId} detail=${describeError(error)}`)
      this.engineFault = true
      if (this.run) {
        this.run.terminalReason ??= `引擎异常：${describeError(error)}`
        // 暂停意图已登记但计划快照未落盘（起跑窗口内暂停 + 引导失败）：按 paused 收口会留下
        // 「暂停但永远无法继续」的运行（恢复需要计划快照），必须按 failed 收口
        try { await this.finish(this.pauseRequested && this.planSnapshotWritten ? 'paused' : 'failed', this.run.terminalReason) } catch { /* 已收口 */ }
      } else {
        // 运行记录尚未建立（计划快照损坏等）：finish 无法落终态，但租约与后台登记必须立刻释放，
        // 否则残留租约会让同一本书在 TTL 内被判定为「有活运行」，用户既启不了新运行也无法中止。
        endRunLease(this.input.cwd, this.input.runId)
        this.input.windowManager.unregisterBackgroundCwd(this.input.novelId)
        this.send(C().ipcChannels.PIPELINE_COMPLETE, {
          runId: this.input.runId,
          pipelineId: this.input.pipelineId,
          status: 'failed',
          stats: this.snapshotStats(),
          terminalReason: `引擎启动失败：${describeError(error)}`,
        })
        writeLog('error', 'pipeline', `pipeline_boot_failed runId=${this.input.runId} detail=${describeError(error)}`)
      }
    } finally {
      this.unregister()
      this.resolveSettled()
    }
  }

  private async runOnce(): Promise<void> {
    if (this.authoringState) {
      await this.runAuthoring()
      return
    }
    if (this.controller.signal.aborted) {
      await this.finish('aborted', '任务已中止')
      return
    }
    // 规模上限只在编译期裁决（compilePlan 拒绝超过 unitCountMax 与单轮编排上限的计划），
    // 引擎内不再重复设卡：startPipeline 的唯一入口是编译产物，运行态单元数必然在上限内。
    const pending = this.order.filter(key => this.units.get(key)!.status === 'pending')
    this.run!.status = 'running'
    await this.checkDeadline()
    if (this.deadlineTripped || this.pauseRequested || pending.length === 0) {
      await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
      return
    }
    try {
      await this.runViaWorkflow()
    } catch (error) {
      if (!this.pauseRequested) {
        this.engineFault = true
        this.run!.terminalReason ??= `引擎异常：${describeError(error)}`
      }
      // 编排栈抛异常（暂停窗口内起跑失败 / 引擎故障）：未起跑单元按 interrupted 结算——
      // 设计语义 skipped 只留给「空工作集/停用/截止」，而中断单元恢复时必须重跑。此前按
      // skipped 结算会让「暂停 + 异常」的运行恢复后 pending 为空、全 skipped 被 aggregate
      // 判成 completed（零模型调用、零产物假完成），且引擎故障的运行 retry-failed 找不回单元。
      this.markUnsettled('interrupted')
    } finally {
      await this.teardownOrchestration()
      // 中止优先于暂停（第二道防线）：中止发出后收口竞态里残留/设置的暂停意图一律让位，
      // 终态裁决交给 pendingTerminalStatus() 的 aborted 分支——与 pauseFromNetwork 的
      // 中止守卫同一不变量，双保险覆盖未来新增的暂停入口
      if (this.controller.signal.aborted) this.pauseRequested = undefined
      if (this.pauseRequested) {
        await this.finish('paused', this.pauseReason === 'network' ? this.run!.lastError : undefined)
      } else {
        await this.finish(this.pendingTerminalStatus(), this.run!.terminalReason)
      }
    }
  }

  private async runAuthoring(): Promise<void> {
    if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
      await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
      return
    }
    const planner = this.input.authoringPlanner ?? productionAuthoringPlanner
    for (;;) {
      if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
        await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
        return
      }
      const state = this.authoringState!
      if (!this.generationPrepared) {
        try {
          const prepared = await planner.prepareAuthoringGeneration(
            state.definition,
            this.input.cwd,
            this.input.agentDir,
            this.input.params,
            state.priorAssessment,
            state.priorCompletion,
            state.generation,
          )
          if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
            await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
            return
          }
          if (prepared.plan.units.length === 0 && !prepared.completionRequested) {
            await this.finish('completed', undefined)
            return
          }
          this.validateGenerationPlan(planner, prepared, state.generation)
          await this.activateGeneration(prepared)
          await this.persistAuthoring('authoring-generation', {})
          if (this.engineFault) {
            await this.finish('failed', this.run!.terminalReason)
            return
          }
        } catch (error) {
          this.engineFault = true
          this.run!.terminalReason = `自动创作规划失败：${describeError(error)}`
          await this.finish('failed', this.run!.terminalReason)
          return
        }
      }
      await this.checkDeadline()
      if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
        await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
        return
      }
      const pending = this.order.some(key => this.units.get(key)!.status === 'pending')
      if (pending) {
        this.run!.status = 'running'
        try {
          await this.runViaWorkflow()
        } catch (error) {
          if (!this.pauseRequested) {
            this.engineFault = true
            this.run!.terminalReason ??= `引擎异常：${describeError(error)}`
          }
          this.markUnsettled('interrupted')
        } finally {
          await this.teardownOrchestration()
          if (this.controller.signal.aborted) this.pauseRequested = undefined
        }
      }
      if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested || this.engineFault || this.run!.terminalReason) {
        let status: PipelineRunStatus = 'failed'
        if (this.pauseRequested) status = 'paused'
        else if (this.controller.signal.aborted || this.deadlineTripped || this.engineFault) status = this.pendingTerminalStatus()
        await this.finish(status, this.run!.terminalReason)
        return
      }
      const generationStatus = this.aggregateStatus()
      if (generationStatus !== 'completed' && generationStatus !== 'completed_with_warnings') {
        // 持续创作的目标是「跑到达标为止」：普通单元失败（模型偶发无产出、工具参数错、
        // 内容硬门禁不过）不终止整轮——失败的工作项仍缺产物，下一代会按磁盘事实重新入选并重做；
        // 只有回执单元（评估/完成核验）失败才无可继续（没有回执就无法规划下一代），按失败收口。
        // 中止/暂停/预算/引擎故障等已在上面的分支裁决，这里只处理「跑完了但有单元没达成」。
        const failedReceipt = this.order.some(key => {
          const unit = this.units.get(key)!
          return unit.plan.authoringReceipt !== undefined && unit.status !== 'completed' && unit.status !== 'satisfied'
        })
        if (failedReceipt) {
          await this.finish('failed', `第 ${state.generation} 代回执单元未达成：${this.run!.terminalReason ?? '存在失败或中断单元'}`)
          return
        }
        writeLog('warn', 'pipeline', `authoring_generation_partial generation=${state.generation} status=${generationStatus} reason=${this.run!.terminalReason ?? '存在失败或中断单元'}（按磁盘事实继续补做）`)
      }
      let assessment: unknown
      let completion: unknown
      let receiptUnitKey: string | undefined
      try {
        for (const key of this.order) {
          const unit = this.units.get(key)!
          if (unit.plan.authoringReceipt === undefined) continue
          receiptUnitKey = key
          const role = unit.plan.authoringReceipt
          if (!unit.result || (unit.result.status !== 'completed' && unit.result.status !== 'satisfied')) {
            throw new Error(`自动创作回执单元未完成：${key}`)
          }
          const receipt = await planner.parseAuthoringReceipt(this.input.cwd, unit.result)
          if (receipt === undefined || receipt === null) throw new Error(`自动创作回执单元未返回有效回执：${key}`)
          if (state.completionRequested) {
            if (role !== 'completion') throw new Error(`完成核验代缺少 completion 回执：${key}`)
            completion = receipt
          } else {
            if (role !== 'assessment') throw new Error(`评估代收到非 assessment 回执：${key}`)
            assessment = receipt
          }
        }
        if (state.completionRequested) {
          if (completion === undefined) throw new Error('完成核验代缺少 completion receipt')
        } else {
          if (assessment === undefined) throw new Error('评估代缺少 assessment receipt')
        }
      } catch (error) {
        this.engineFault = true
        this.run!.terminalReason = `第 ${state.generation} 代回执无效：${describeError(error)}`
        receiptUnitKey ??= this.order.find(key => this.units.get(key)!.plan.authoringReceipt !== undefined)
        if (receiptUnitKey) this.failAuthoringReceipt(receiptUnitKey, this.run!.terminalReason)
        await this.finish('failed', this.run!.terminalReason)
        return
      }
      const inventoryHash = await planner.authoringInventoryHash(this.input.cwd)
      if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
        await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
        return
      }
      const hasWrite = this.order.some(key => !this.units.get(key)!.plan.readonly)
      const noProgressCount = hasWrite
        ? (inventoryHash === state.inventoryHash ? state.noProgressCount + 1 : 0)
        : state.noProgressCount
      if (hasWrite && noProgressCount >= state.definition.authoring.noProgressLimit) {
        this.engineFault = true
        this.run!.terminalReason = `自动创作连续 ${noProgressCount} 代无磁盘进展，已停止`
        await this.finish('failed', this.run!.terminalReason)
        return
      }
      const settledState: AuthoringState = {
        ...state,
        generation: state.generation + 1,
        currentPlan: emptyPlan(),
        history: [...state.history, {
          generation: state.generation,
          plan: state.currentPlan,
          selectedStages: [...state.selectedStages],
          batchIndex: state.batchIndex,
          inventoryHash,
          ...(assessment !== undefined ? { assessment } : {}),
          ...(completion !== undefined ? { completion } : {}),
          noProgressCount,
          settledAt: new Date().toISOString(),
        }],
        priorAssessment: assessment !== undefined ? assessment : state.priorAssessment,
        priorCompletion: completion !== undefined ? completion : state.priorCompletion,
        noProgressCount,
        selectedStages: [],
        batchIndex: 0,
        inventoryHash,
        completionRequested: false,
        completionVerificationPending: completion !== undefined,
      }
      this.authoringState = settledState
      Object.assign(this.run!, { authoring: settledState })
      this.run!.plannedUnitCount = settledState.history.reduce((sum, item) => sum + item.plan.units.length, 0)
      await this.persistAuthoring('authoring-settled', {
        inventoryHash,
        ...(assessment !== undefined ? { assessment } : {}),
        ...(completion !== undefined ? { completion } : {}),
        selectedStages: [...state.selectedStages],
        noProgressCount,
      })
      if (this.engineFault) {
        await this.finish('failed', this.run!.terminalReason)
        return
      }
      this.generationPrepared = false
      if (completion !== undefined) {
        let verified: AuthoringPreparedGeneration
        try {
          verified = await planner.prepareAuthoringGeneration(
            state.definition,
            this.input.cwd,
            this.input.agentDir,
            this.input.params,
            settledState.priorAssessment,
            completion,
            settledState.generation,
          )
          if (this.controller.signal.aborted || this.deadlineTripped || this.pauseRequested) {
            await this.finish(this.pauseRequested ? 'paused' : this.pendingTerminalStatus(), this.run!.terminalReason)
            return
          }
          if (!verified.completionRequested) {
            await this.finish(generationStatus, undefined)
            return
          }
          this.validateGenerationPlan(planner, verified, settledState.generation)
        } catch (error) {
          this.engineFault = true
          this.run!.terminalReason = `完成核验失败：${describeError(error)}`
          await this.finish('failed', this.run!.terminalReason)
          return
        }
        if (state.generation >= state.definition.authoring.maxGenerations) {
          this.engineFault = true
          this.run!.terminalReason = `自动创作达到代次上限 ${state.definition.authoring.maxGenerations}，结构尚未完成`
          await this.finish('failed', this.run!.terminalReason)
          return
        }
        await this.activateGeneration(verified)
        await this.persistAuthoring('authoring-generation', {})
        if (this.engineFault) {
          await this.finish('failed', this.run!.terminalReason)
          return
        }
        continue
      }
      if (state.generation >= state.definition.authoring.maxGenerations) {
        this.engineFault = true
        this.run!.terminalReason = `自动创作达到代次上限 ${state.definition.authoring.maxGenerations}，结构尚未完成`
        await this.finish('failed', this.run!.terminalReason)
        return
      }
    }
  }

  private validateGenerationPlan(planner: AuthoringPlanner, prepared: AuthoringPreparedGeneration, generation: number): void {
    if (prepared.plan.units.length > C().dsh.workflow.maxTotalAgents) {
      throw new Error(`第 ${generation} 代计划超过 workflow 上限 ${C().dsh.workflow.maxTotalAgents}`)
    }
    if (prepared.plan.units.length === 0) throw new Error(`第 ${generation} 代没有可执行单元，无法继续自动创作`)
    const prefix = planner.authoringUnitPrefix(generation)
    if (prepared.plan.units.some(unit => !unit.key.startsWith(prefix))) {
      throw new Error(`第 ${generation} 代单元键缺少代次前缀 ${prefix}`)
    }
    if (new Set(prepared.plan.units.map(unit => unit.key)).size !== prepared.plan.units.length) {
      throw new Error(`第 ${generation} 代存在重复单元键`)
    }
  }

  private async activateGeneration(prepared: AuthoringPreparedGeneration): Promise<void> {
    const state = this.authoringState!
    this.units.clear()
    this.order.length = 0
    this.settled.clear()
    this.inFlight.clear()
    state.currentPlan = Object.assign({ ...prepared.plan }, { generation: state.generation })
    state.selectedStages = [...prepared.selectedStages]
    state.batchIndex = prepared.batchIndex
    state.inventoryHash = prepared.inventoryHash
    state.completionRequested = prepared.completionRequested
    this.currentPlan = state.currentPlan
    this.generationPrepared = true
    for (const plan of state.currentPlan.units) {
      const sameRun = this.run!.units[plan.key]
      const reusable = this.canReuse(this.input.reuseFrom?.[plan.key], plan)
      const prior = sameRun ?? (reusable ? this.input.reuseFrom![plan.key] : undefined)
      const status: PipelineUnitStatus = sameRun
        ? (sameRun.status === 'completed' || sameRun.status === 'satisfied' || sameRun.status === 'failed' || sameRun.status === 'skipped'
            ? sameRun.status
            : 'pending')
        : (reusable ? 'satisfied' : 'pending')
      this.units.set(plan.key, { plan, status, output: status === 'pending' ? '' : (prior?.output ?? ''), ...(prior && status !== 'pending' ? { result: prior } : {}) })
      this.order.push(plan.key)
      if (status === 'completed' || status === 'failed' || status === 'skipped') this.settled.add(plan.key)
    }
    for (const unit of this.units.values()) {
      if (unit.status !== 'satisfied' && unit.status !== 'completed') continue
      if (await declaredArtifactsPresent(this.input.cwd, unit.plan.writes)) {
        if (unit.status === 'satisfied') this.settleSatisfied(unit)
        continue
      }
      const previous = unit.result
      const sameRun = this.run!.units[unit.plan.key] !== undefined
      unit.status = 'pending'
      unit.output = ''
      unit.result = undefined
      this.settled.delete(unit.plan.key)
      delete this.run!.units[unit.plan.key]
      if (sameRun && previous && !await resetUnitForRetry(this.input.cwd, this.input.runId, unit.plan.key, this.run!.attempt, previous)) {
        this.engineFault = true
        this.run!.terminalReason = `单元 ${unit.plan.key} 重跑前重置失败，已停止以避免旧验收台账复活`
        return
      }
    }
    Object.assign(this.run!, { authoring: state })
    this.run!.plannedUnitCount = state.history.reduce((sum, item) => sum + item.plan.units.length, 0) + state.currentPlan.units.length
  }

  private async persistAuthoring(type: 'authoring-generation' | 'authoring-settled', payload: Record<string, unknown>): Promise<void> {
    const state = this.authoringState!
    if (!await writeAuthoringState(this.input.cwd, this.input.runId, state)) {
      this.engineFault = true
      this.run!.terminalReason = '自动创作状态快照写入失败，无法可靠恢复'
      return
    }
    await appendEvent(this.input.cwd, {
      at: new Date().toISOString(),
      type,
      runId: this.input.runId,
      payload: {
        ...payload,
        generation: type === 'authoring-settled' ? state.generation - 1 : state.generation,
        definition: state.definition,
        plan: type === 'authoring-settled' ? state.history.at(-1)?.plan ?? state.currentPlan : state.currentPlan,
        state,
      },
    })
    this.send(C().ipcChannels.PIPELINE_AUTHORING_STATE, {
      runId: this.input.runId,
      pipelineId: this.input.pipelineId,
      authoring: state,
    })
  }

  /** 非法结构化回执是协议层失败：保留原对话/产物/尝试历史，只把对应回执单元改 failed，
   *  让 retry-failed 能重跑，而不是留下 completed 假台账。 */
  private failAuthoringReceipt(key: string, error: string): void {
    const unit = this.units.get(key)
    const previous = unit?.result
    if (!unit || !previous || (previous.status !== 'completed' && previous.status !== 'satisfied')) return
    const result: PipelineUnitResult = {
      ...previous,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error,
      acceptance: previous.acceptance
        ? { ...previous.acceptance, disposition: 'failed' }
        : {
            hard: previous.verdicts ?? [],
            style: previous.style ?? [],
            repairs: previous.attempts?.filter(item => item.kind === 'repair') ?? [],
            inputs: [],
            outputs: [...unit.plan.writes],
            disposition: 'failed',
          },
    }
    this.stats.failedUnits += 1
    this.settle(unit, 'failed', result)
  }

  private pendingTerminalStatus(): PipelineRunStatus {
    if (this.controller.signal.aborted) return 'aborted'
    if (this.deadlineTripped) return 'deadline'
    if (this.engineFault) return 'failed'
    return this.aggregateStatus()
  }

  private async runViaWorkflow(): Promise<void> {
    const { runId, pipelineId, pipelineName, agentDir, cwd, novelId, params } = this.input
    const signal = AbortSignal.any([this.controller.signal, this.stopOrchestration.signal])
    this.orchestrationStopped = false
    this.workflowSettledNormally = false
    const compiled = { plan: this.currentPlan! }
    const dsh = await loadDshRuntime()
    const runtime = dsh.peekDshRuntime(agentDir) ?? await dsh.getDshRuntime(agentDir)
    const engineService = runtime.ctx.get('workflowEngine' as never) as WorkflowEngineShape | undefined
    const subagents = runtime.ctx.get('subagents' as never) as { registerProvider(provider: never): () => void } | undefined
    if (!runtime || !engineService || !subagents) {
      throw new Error('官方 workflow 编排栈未就绪（未找到可用的 Node 运行时或插件未挂载）')
    }
    this.driverSession = await dsh.createDshSession({
      agentDir,
      cwd,
      persistentId: `pipeline:${runId}:driver:${this.run!.attempt}`,
      feature: 'pipeline',
      // 权限模式的沙箱轴：驱动器会话虽不直接写产物，但编排脚本可能触达文件，
      // 与单元会话同一把尺（避免从这里绕开「仅可查看」）。
      // 例外：PTC 工作进程是真实 Node 子进程，Windows 受限沙箱下启动即
      // 0xC0000142/STATUS_DLL_INIT_FAILED；驱动器固定 danger-full-access 才能拉起 PTC，
      // 产物写入仍由各单元会话的沙箱与流水线工作集/门禁裁决。
      sandboxMode: 'danger-full-access',
      toolsHidden: true,
    })
    const providerName = pipelineProviderName(runId)
    const providerContext: PipelineProviderContext = {
      cwd,
      novelId,
      agentDir,
      runId,
      pipelineId,
      providerName,
      params,
      units: new Map(this.order.map(key => [key, this.units.get(key)!.plan])),
      onProgress: payload => this.forwardProgress(payload),
      onUnitSettled: (plan, outcome) => {
        const unit = this.units.get(plan.key)
        if (unit) this.onUnitSettled(unit, outcome)
      },
      beforeUnitStart: plan => this.beforeUnitStart(plan),
      isPauseRequested: () => this.pauseRequested !== undefined || this.orchestrationStopped || this.finished,
      terminalOutcomeOf: plan => {
        if (!this.settled.has(plan.key)) return undefined
        const unit = this.units.get(plan.key)!
        if (unit.result === undefined) return undefined
        return { status: unit.status, result: unit.result, modelCalls: 0, repairRounds: 0 }
      },
      markUnitRunning: plan => {
        if (this.finished || this.orchestrationStopped || this.pauseRequested) return
        this.inFlight.add(plan.key)
        const unit = this.units.get(plan.key)
        // 真正拿到供应商槽位、即将建会话时才发 unit-started：排队中的单元不再假装「进行中」
        if (unit && unit.status === 'pending') {
          unit.status = 'running'
          this.notifyUnitStart(unit)
        }
      },
      acquireProviderSlot: (agentId, signal) => this.acquireProviderSlot(agentId, signal),
      releaseProviderSlot: (providerId, rateLimited) => this.releaseProviderSlot(providerId, rateLimited),
      signal,
    }
    this.unregisterProvider = registerPipelineProvider(subagents, providerContext)
    const pendingPlans = this.order
      .map(key => this.units.get(key)!)
      .filter(unit => unit.status === 'pending' && !this.settled.has(unit.plan.key))
      .map(unit => unit.plan)
    const pendingKeys = new Set(pendingPlans.map(plan => plan.key))
    const compiledScript = compileWorkflowScript(
      {
        units: pendingPlans,
        edges: compiled.plan.edges.filter(([from, to]) => pendingKeys.has(from) && pendingKeys.has(to)),
        warnings: [],
        estimate: compiled.plan.estimate,
      },
      pipelineName,
    )
    writeLog('info', 'pipeline', `workflow_run_start run=${runId} units=${pendingPlans.length} levels=${compiledScript.levels} width=${compiledScript.maxParallelWidth}`)
    this.workflowRun = engineService.start({
      meta: compiledScript.meta,
      script: compiledScript.script,
      parent: this.driverSession.nativeAgent,
      subagentProvider: providerName,
      maxTotalAgents: C().dsh.workflow.maxTotalAgents,
      signal,
    })
    const settled = await this.waitForWorkflowResult(this.workflowRun)
    if (!settled) {
      if (!this.controller.signal.aborted && !this.pauseRequested && !this.deadlineTripped) {
        this.engineFault = true
        this.run!.terminalReason ??= `编排未在取消宽限 ${C().pipeline.runtime.abortDrainMs}ms 内收口`
      }
      return
    }
    this.workflowSettledNormally = settled.stopReason === 'completed'
      && !this.controller.signal.aborted && !this.pauseRequested && !this.deadlineTripped
    if (settled.stopReason !== 'completed' && !this.controller.signal.aborted && !this.pauseRequested && !this.deadlineTripped) {
      this.run!.terminalReason ??= `编排未完成：${settled.error ?? settled.stopReason}`
      // 非 error 的 stalled/cancelled 也可能是零单元执行；一律按引擎故障收口，不能聚合 completed。
      this.engineFault = true
    }
  }

  /** 正常执行无墙钟上限；只有取消信号发出后才给官方 workflow 一个有界收口窗口。 */
  private async waitForWorkflowResult(run: WorkflowRunShape): Promise<WorkflowResultShape | undefined> {
    const signal = this.stopOrchestration.signal
    return new Promise<WorkflowResultShape | undefined>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let done = false
      const finish = (value: WorkflowResultShape | undefined): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const fail = (error: unknown): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
      const onAbort = (): void => {
        if (timer || done) return
        timer = setTimeout(() => {
          writeLog('warn', 'pipeline', `workflow_cancel_timeout run=${this.input.runId}`)
          finish(undefined)
        }, C().pipeline.runtime.abortDrainMs)
        timer.unref?.()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void run.result.then(finish, fail)
      if (signal.aborted) onAbort()
    })
  }

  /** dispose/flush 不响应取消时有界放弃；迟到回调由 orchestrationStopped/finished 拦截。 */
  private async settleWithin(task: Promise<unknown>, describe: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        writeLog('warn', 'pipeline', describe)
        resolve()
      }, C().pipeline.runtime.abortDrainMs)
      timer.unref?.()
    })
    try {
      await Promise.race([task.then(() => undefined, error => {
        writeLog('warn', 'pipeline', `${describe}_failed detail=${describeError(error)}`)
      }), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async teardownOrchestration(): Promise<void> {
    // 强制暂停/中断先给在途结果一个有界窗口，确保并行 auth 能覆盖 network；随后关闭 provider
    // 入口，任何迟到 start/progress/settled 都不再写运行记录。
    if (this.pauseRequested === 'force' && this.inFlight.size > 0) await this.drainInFlight(C().pipeline.runtime.abortDrainMs)
    this.orchestrationStopped = true
    this.unregisterProvider?.()
    this.unregisterProvider = undefined
    const workflowRun = this.workflowRun
    this.workflowRun = undefined
    if (workflowRun) {
      if (!this.workflowSettledNormally) {
        try { workflowRun.cancel() } catch (error) { writeLog('warn', 'pipeline', `workflow_cancel_failed run=${this.input.runId} detail=${describeError(error)}`) }
      }
      await this.settleWithin(Promise.resolve().then(() => workflowRun.dispose()), `workflow_dispose_timeout run=${this.input.runId}`)
    }
    const session = this.driverSession
    this.driverSession = undefined
    if (session) {
      await this.settleWithin(Promise.resolve().then(() => session.flush()), `driver_flush_timeout run=${this.input.runId}`)
      await this.settleWithin(Promise.resolve().then(() => session.dispose()), `driver_dispose_timeout run=${this.input.runId}`)
      const { prunePersistedSession } = await loadDshRuntime()
      await this.settleWithin(
        prunePersistedSession(`pipeline:${this.input.runId}:driver:${this.run?.attempt ?? 1}`, this.input.cwd),
        `driver_session_prune_timeout run=${this.input.runId}`,
      )
    }
  }

  // ── 单元 ────────────────────────────────────────────────────────────

  private beforeUnitStart(plan: PipelineUnitPlan): UnitOutcome | undefined {
    if (this.finished || this.orchestrationStopped || this.pauseRequested) {
      return {
        status: 'pending',
        modelCalls: 0,
        repairRounds: 0,
        result: this.emptyResult(plan, 'pending'),
      }
    }
    if (this.settled.has(plan.key)) {
      const unit = this.units.get(plan.key)!
      return { status: unit.status, modelCalls: 0, repairRounds: 0, result: unit.result! }
    }
    return undefined
  }

  private onUnitSettled(unit: UnitState, outcome: UnitOutcome): void {
    if (outcome.status === 'pending') return
    // inFlight 出栈先于 settled 早退：markUnsettled(includeInFlight) 把键加入 settled 后，
    // 供应商迟到的结算回调仍会走到这里——早退若跳过出栈，drainInFlight 会白等满超时
    this.inFlight.delete(unit.plan.key)
    for (const wake of [...this.inFlightWaiters]) wake()
    if ((this.finished || this.orchestrationStopped) && !this.allowingDrainSettlement) return
    if (this.settled.has(unit.plan.key)) return
    // 累计先于结算快照：settle 内部按当前值落 run.stats，后累计会让 unit-settled 载荷
    // 与暂停快照恒比真实值落后一个单元（终态 finish 才纠正）
    this.stats.modelCalls += outcome.modelCalls
    this.stats.repairRounds += outcome.repairRounds
    if (outcome.status === 'failed') this.stats.failedUnits += 1
    this.settle(unit, outcome.status, outcome.result)
    void this.refreshTokens().then(() => {
      if (!this.finished) void this.checkDeadline()
    })
    if (outcome.status === 'interrupted' && outcome.infraKind) {
      if (outcome.infraKind === 'auth') this.pauseFromNetwork('auth', outcome.result.error ?? '供应商凭据失效')
      else this.pauseFromNetwork('network', outcome.result.error ?? '网络或供应商中断')
    }
  }

  private settle(unit: UnitState, status: PipelineUnitStatus, result: PipelineUnitResult | undefined): void {
    this.settled.add(unit.plan.key)
    unit.status = status
    unit.output = result?.output ?? unit.output
    unit.result = result ?? this.emptyResult(unit.plan, status)
    const run = this.run!
    run.units[unit.plan.key] = unit.result
    run.stats = this.snapshotStats()
    if (unit.result.status === 'completed' || unit.result.status === 'satisfied') this.notifyUnitDone(unit.result)
    else this.notifyUnitError(unit.result)
    void appendEvent(this.input.cwd, {
      at: new Date().toISOString(),
      type: 'unit-settled',
      runId: this.input.runId,
      unitKey: unit.plan.key,
      payload: { status, result: eventResultOf(unit.result) },
    })
    void writeUnitShard(this.input.cwd, this.input.runId, unit.result)
  }

  private settleSatisfied(unit: UnitState): void {
    if (this.settled.has(unit.plan.key)) return
    this.settled.add(unit.plan.key)
    const result: PipelineUnitResult = {
      ...(unit.result ?? this.emptyResult(unit.plan, 'satisfied')),
      status: 'satisfied',
      reusedReason: C().pipeline.repeatExecution.unitReuseReason,
    }
    unit.result = result
    this.run!.units[unit.plan.key] = result
    void appendEvent(this.input.cwd, {
      at: new Date().toISOString(),
      type: 'unit-settled',
      runId: this.input.runId,
      unitKey: unit.plan.key,
      payload: { status: 'satisfied', result: eventResultOf(result) },
    })
    this.notifyUnitDone(result)
    void writeUnitShard(this.input.cwd, this.input.runId, result)
  }

  private emptyResult(plan: PipelineUnitPlan, status: PipelineUnitStatus): PipelineUnitResult {
    return {
      key: plan.key,
      status,
      label: taskLabelOf(plan.task),
      agentId: plan.agentId,
      blockPath: plan.blockPath,
      ...(plan.item ? { itemLabel: plan.item.label } : {}),
    }
  }

  /** 终态聚合：残留的 pending/running 单元按 finish 的 skipped 兜底口径计入——
   *  官方编排栈以非 error 停止原因静默收口等竞态下，先聚合后结算会把「无 failed/interrupted
   *  单元的运行」误标成 partial（设计 §3.2：partial 必有 failed 或 interrupted 单元） */
  private aggregateStatus(): PipelineRunStatus {
    const statuses = this.order.map(key => {
      const status = this.units.get(key)!.status
      return status === 'pending' || status === 'running' ? 'skipped' as const : status
    })
    const warnings = this.order.reduce((sum, key) => sum + (this.units.get(key)!.result?.warnings?.length ?? 0), 0)
    return aggregateRunStatus(statuses, warnings)
  }

  private async checkDeadline(allowFinished = false): Promise<void> {
    if (this.deadlineTripped || (this.finished && !allowFinished)) return
    // 没有墙钟上限；activeMs 仅用于运行统计，deadline 只按 token 预算裁决。
    const trip = deadlineReason(C().pipeline.budget, {
      tokens: this.stats.tokens.input + this.stats.tokens.output + this.stats.tokens.cacheRead,
    })
    if (!trip) return
    this.deadlineTripped = true
    this.run!.terminalReason = trip
    this.stopOrchestration.abort()
    this.workflowRun?.cancel()
    this.markUnsettled('skipped')
  }

  /** 中止宽限：等在途单元把对话/文件变更写进结果再强制收口；超时后由 finish 兜底标 interrupted。 */
  private async drainInFlight(timeoutMs: number): Promise<void> {
    if (this.inFlight.size === 0) return
    await new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer) clearTimeout(timer)
        this.inFlightWaiters.delete(check)
        resolve()
      }
      const check = (): void => {
        if (this.inFlight.size === 0) done()
      }
      this.inFlightWaiters.add(check)
      timer = setTimeout(() => {
        writeLog('warn', 'pipeline', `pipeline_abort_drain_timeout run=${this.input.runId} inFlight=${this.inFlight.size}`)
        done()
      }, timeoutMs)
      timer.unref?.()
      check()
    })
  }

  private markUnsettled(status: 'skipped' | 'interrupted', includeInFlight = false): void {
    for (const unit of this.order.map(key => this.units.get(key)!)) {
      if (unit.status !== 'pending' && unit.status !== 'running') continue
      if (!includeInFlight && this.inFlight.has(unit.plan.key)) continue
      this.settled.add(unit.plan.key)
      unit.status = status
      unit.result = { ...this.emptyResult(unit.plan, status), error: this.run!.terminalReason }
      this.run!.units[unit.plan.key] = unit.result
      void appendEvent(this.input.cwd, {
        at: new Date().toISOString(),
        type: 'unit-settled',
        runId: this.input.runId,
        unitKey: unit.plan.key,
        payload: { status, result: eventResultOf(unit.result) },
      })
      void writeUnitShard(this.input.cwd, this.input.runId, unit.result)
      // 终态时被判 skipped/interrupted 的单元必须推送：渲染层据此把「等待中」改成终态
      this.notifyUnitError(unit.result)
    }
  }

  private startControlPolling(): void {
    if (this.controlTimer) return
    this.controlTimer = setInterval(() => {
      this.touchLease()
      this.consumeControl()
    }, C().pipeline.controlPollMs)
    this.controlTimer.unref?.()
    // 起跑前已写入的控制文件（例如 CLI 在运行刚登记时发来）立即消费，不等首个轮询周期
    this.consumeControl()
  }

  /** 租约心跳：崩溃恢复靠「心跳是否新鲜」区分活运行与残留，PID 复用不再能永久锁住一条死运行。 */
  private lastLeaseTouchMs = 0
  private touchLease(): void {
    if (this.finished) return
    const now = Date.now()
    if (now - this.lastLeaseTouchMs < C().pipeline.leaseHeartbeatMs) return
    this.lastLeaseTouchMs = now
    touchRunLease(this.input.cwd, this.input.runId)
  }

  private consumeControl(): void {
    if (this.finished) return
    const control = takePipelineControl(this.input.cwd, this.input.runId)
    if (!control) return
    // Date.parse 对非 ISO 形态返回 NaN，NaN < x 恒 false——形态错的控制文件若按「当前」放行，
    // 旧控制文件会被当新意图消费；NaN 一律按 stale 丢弃
    const atMs = Date.parse(control.at)
    if (!Number.isFinite(atMs) || atMs < this.controlSinceMs) {
      writeLog('info', 'pipeline', `pipeline_control_stale_discarded run=${this.input.runId} at=${control.at}`)
      return
    }
    if (control.action === 'pause') {
      writeLog('info', 'pipeline', `pipeline_control_pause run=${this.input.runId} mode=${control.mode ?? 'graceful'}`)
      void this.pause(control.mode ?? 'graceful').catch(error => {
        writeLog('warn', 'pipeline', `pipeline_control_pause_failed run=${this.input.runId} detail=${describeError(error)}`)
      })
      return
    }
    writeLog('info', 'pipeline', `pipeline_control_abort run=${this.input.runId}`)
    this.handle().abort()
  }

  private async finish(status: PipelineRunStatus, reason: string | undefined): Promise<void> {
    if (this.finished) return
    this.finished = true
    try {
      const run = this.run!
      // 最后一个单元的 usage 可能异步落账：必须等刷新链完成后再判 deadline，不能只看
      // onUnitSettled 当时的旧计数，也不能让 workflow 正常 resolve 抢先写成 completed。
      await this.refreshTokens()
      if (status !== 'paused' && status !== 'aborted') {
        await this.checkDeadline(true)
        if (this.deadlineTripped) {
          status = 'deadline'
          reason = run.terminalReason
        }
      }
      // 中止/预算到点先给在途单元一个收口窗口：直接 markUnsettled(includeInFlight) 会把已经生成的
      // 对话/文件变更替换成空结果，用户在面板里看不到中止前跑到哪一步。两者的在途语义一致：
      // aborted 与 deadline 都经 workflowRun.cancel 取消在途（运行级信号传导到单元会话，在途按
      // interrupted 结算，见 v2-engine.spec 的 deadline 用例）；drain 窗口等迟到的 interrupted 上报，
      // 仍未上报的残留才按 skipped 兜底（收口竞态口径，靠 retry-failed 找回）。
      if (status === 'aborted' || status === 'deadline') {
        this.allowingDrainSettlement = true
        try {
          await this.drainInFlight(C().pipeline.runtime.abortDrainMs)
        } finally {
          this.allowingDrainSettlement = false
        }
      }
      // 引擎故障（failed + engineFault）收口时仍未上报的单元按 interrupted 结算（可恢复重跑，
      // retry-failed 可找回）；deadline 与其它终态残留按 skipped 兜底（设计 §3.2 收口竞态口径）。
      if (status !== 'paused') this.markUnsettled(status === 'aborted' || this.engineFault ? 'interrupted' : 'skipped', true)
      if ((status === 'completed' || status === 'completed_with_warnings')
        && this.authoringState && this.authoringState.currentPlan.units.length === 0) {
        this.authoringState.generation = this.authoringState.history.length
        this.authoringState.completionVerificationPending = false
        await writeAuthoringState(this.input.cwd, run.runId, this.authoringState)
      }
      run.status = status
      run.activeMs = this.activeMs()
      run.stats = this.snapshotStats()
      if (reason && status !== 'paused') run.terminalReason = reason
      if (status === 'paused') {
        // 暂停不是终态：暂停原因只进 lastError/暂停字段，不写 terminalReason（恢复成功后不得残留旧错误）
        run.terminalReason = undefined
        run.pauseReason = this.pauseReason ?? 'user'
        run.pausedAt = new Date().toISOString()
        // retryAt 承诺与自动恢复能力同一判据（networkAutoResumeDue）：退避表走完后不再承诺
        // 重试时间——此时进程内 scheduleAutoResume 不会重排（否则界面显示的下一次重试永不发生）
        run.retryAt = run.pauseReason === 'network'
          && networkAutoResumeDue(run.resumeCount, C().pipeline.networkRetryBackoffMs.length, C().pipeline.maxNetworkAutoResumes, run.networkResumeFailures ?? 0)
          ? this.nextRetryAt(run.resumeCount + (run.networkResumeFailures ?? 0))
          : undefined
        void appendEvent(this.input.cwd, {
          at: new Date().toISOString(),
          type: 'run-paused',
          runId: run.runId,
          payload: {
            reason,
            pauseReason: run.pauseReason,
            pausedAt: run.pausedAt,
            retryAt: run.retryAt,
            networkResumeFailures: run.networkResumeFailures ?? 0,
            attempt: run.attempt,
            run: runEventSnapshot(run),
          },
        })
      } else {
        run.finishedAt = new Date().toISOString()
        run.pauseReason = undefined
        run.pausedAt = undefined
        run.retryAt = undefined
        void appendEvent(this.input.cwd, {
          at: new Date().toISOString(),
          type: 'run-finished',
          runId: run.runId,
          payload: { status, reason, attempt: run.attempt, run: runEventSnapshot(run) },
        })
      }
      await flushEvents()
      await flushUnitShards()
      await writeRunSummary(this.input.cwd, run)
      await pruneRunDirs(this.input.cwd)
      this.send(C().ipcChannels.PIPELINE_COMPLETE, {
        runId: run.runId,
        pipelineId: run.pipelineId,
        status,
        stats: run.stats,
        // 暂停不是终态：暂停原因走 pauseReason，不写 terminalReason（否则面板会留一条
        // 与磁盘记录不一致的「终止原因」，续跑成功后也不消失）
        ...(reason && status !== 'paused' ? { terminalReason: reason } : {}),
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
        ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
        ...(run.pausedAt ? { pausedAt: run.pausedAt } : {}),
        ...(run.retryAt ? { retryAt: run.retryAt } : {}),
      })
    } finally {
      if (this.controlTimer) {
        clearInterval(this.controlTimer)
        this.controlTimer = undefined
      }
      endRunLease(this.input.cwd, this.input.runId)
      this.input.windowManager.unregisterBackgroundCwd(this.input.novelId)
      // settledPromise 只在 execute finally 撤销活动登记后兑现：调用方拿到 settled 时，
      // lease/background cwd/start lock 的后续释放链才可以安全开始。
      if (status === 'paused' && this.pauseReason === 'network') this.scheduleAutoResume()
    }
  }

  private nextRetryAt(resumeCount: number): string {
    // 退避表非空由常量校验保证（空数组覆盖整键回退内置）：下标钳到末位后取值必命中
    const backoff = C().pipeline.networkRetryBackoffMs
    const index = Math.min(resumeCount, backoff.length - 1)
    return new Date(Date.now() + backoff[index]).toISOString()
  }

  /** 网络中断自动恢复定时器。失败档位持久化到 networkResumeFailures，重启扫描继续消费；
   *  退避表走完时清空 retryAt 并停止重排，resumeCount 只数真正成功的恢复。 */
  private scheduleAutoResume(failures = this.run?.networkResumeFailures ?? 0): void {
    if (this.autoResumeTimer || this.pauseReason !== 'network') return
    const run = this.run
    if (!run) return
    const backoff = C().pipeline.networkRetryBackoffMs
    if (!networkAutoResumeDue(run.resumeCount, backoff.length, C().pipeline.maxNetworkAutoResumes, failures)) {
      if (run.resumeCount + failures >= backoff.length) {
        writeLog('info', 'pipeline', `pipeline_auto_resume_backoff_exhausted run=${this.input.runId} failures=${failures}`)
      }
      return
    }
    const delay = backoff[Math.min(run.resumeCount + failures, backoff.length - 1)]!
    const runId = this.input.runId
    const novelId = this.input.novelId
    const attempt = run.attempt
    const key = autoResumeKey(novelId, runId)
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = undefined
      autoResumeTimers.delete(key)
      void (async () => {
        try {
          if (registryHasActiveRun(novelId)) return
          if (await hasForeignLiveLease(this.input.cwd)) return
          const current = await readRun(this.input.cwd, novelId, runId)
          if (!current || current.status !== 'paused' || current.pauseReason !== 'network' || current.attempt !== attempt) {
            writeLog('info', 'pipeline', `pipeline_auto_resume_discarded run=${runId} status=${current?.status ?? 'missing'}`)
            return
          }
          const persistedFailures = current.networkResumeFailures ?? failures
          if (!networkAutoResumeDue(current.resumeCount, backoff.length, C().pipeline.maxNetworkAutoResumes, persistedFailures)) {
            if (current.retryAt) await alignPausedRunRetryAt(this.input.cwd, novelId, runId, attempt, undefined, persistedFailures)
            return
          }
          const { resumePipeline } = await import('./command-bus.js')
          const handle = await resumePipeline(
            { windowManager: this.input.windowManager, cwd: this.input.cwd, novelId, agentDir: this.input.agentDir },
            runId,
          )
          writeLog('info', 'pipeline', `pipeline_auto_resume run=${runId} attempt=${current.attempt} accepted=${handle !== null}`)
        } catch (error) {
          writeLog('warn', 'pipeline', `pipeline_auto_resume_failed run=${runId} detail=${describeError(error)}`)
          try {
            if (this.pauseReason !== 'network' || registryHasActiveRun(novelId)) return
            if (await hasForeignLiveLease(this.input.cwd)) return
            const current = await readRun(this.input.cwd, novelId, runId)
            if (!current || current.status !== 'paused' || current.pauseReason !== 'network' || current.attempt !== attempt) return
            const nextFailures = (current.networkResumeFailures ?? failures) + 1
            const due = networkAutoResumeDue(current.resumeCount, backoff.length, C().pipeline.maxNetworkAutoResumes, nextFailures)
            const retryAt = due ? this.nextRetryAt(current.resumeCount + nextFailures) : undefined
            if (!await alignPausedRunRetryAt(this.input.cwd, novelId, runId, attempt, retryAt, nextFailures)) return
            this.run!.networkResumeFailures = nextFailures
            this.run!.retryAt = retryAt
            if (due) this.scheduleAutoResume(nextFailures)
            else writeLog('info', 'pipeline', `pipeline_auto_resume_backoff_exhausted run=${runId} failures=${nextFailures}`)
          } catch (rearmError) {
            writeLog('warn', 'pipeline', `pipeline_auto_resume_rearm_failed run=${runId} detail=${describeError(rearmError)}`)
          }
        }
      })()
    }, delay)
    this.autoResumeTimer.unref?.()
    autoResumeTimers.set(key, { novelId, timer: this.autoResumeTimer })
  }

  // ── 供应商限流 ─────────────────────────────────────────────────────

  private async providerConfigFingerprint(): Promise<string | undefined> {
    const paths = pipelineConfigPaths(this.input.agentDir)
    const files = [paths.modelsFile, paths.modelBindingsFile, paths.customAgentsFile]
    const parts = await Promise.all(files.map(async file => {
      try {
        return `file:${await readFile(file, 'utf-8')}`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
        return undefined
      }
    }))
    // 配置读取失败时 bypass 缓存，不能把上一次供应商身份继续用于 ProviderGate。
    return parts.some(part => part === undefined) ? undefined : hashString(parts.join('\u0000'))
  }

  private resolveProviderId(agentId: string): Promise<string | undefined> {
    return loadDshRuntime()
      .then(dsh => dsh.describeEffectiveModel(this.input.agentDir, agentId))
      .then(model => model?.providerId)
      .catch(() => undefined)
  }

  private async providerIdOf(agentId: string): Promise<string | undefined> {
    const fingerprint = await this.providerConfigFingerprint()
    if (fingerprint === undefined) return this.resolveProviderId(agentId)
    const cached = this.providerCache.get(agentId)
    if (cached?.fingerprint === fingerprint) return cached.pending
    const pending = this.resolveProviderId(agentId)
    const entry = { fingerprint, pending }
    this.providerCache.set(agentId, entry)
    void pending.then(providerId => {
      if (providerId === undefined && this.providerCache.get(agentId) === entry) this.providerCache.delete(agentId)
    })
    return pending
  }

  /** 可中止等待：中途中止不必等满退避/轮询窗口才响应（长退避窗口下停止运行会挂住整轮收口） */
  private sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('运行已中止'))
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(new Error('运行已中止'))
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async acquireProviderSlot(agentId: string, signal: AbortSignal): Promise<string | undefined> {
    const providerId = await this.providerIdOf(agentId)
    if (providerId === undefined) return undefined
    for (;;) {
      if (signal.aborted) throw new Error('运行已中止')
      const now = Date.now()
      if (this.gate.acquire(providerId, now)) return providerId
      // 退避窗口已给出就按窗口等；并发满载（无退避）时按固定间隔轮询——
      // 1ms 忙等在数百个待执行单元排队时会变成每秒数十万次定时器唤醒，拖慢主进程。
      const blocked = this.gate.blockedForMs(providerId, now)
      await this.sleepAbortable(blocked > 0 ? blocked : C().pipeline.providerGate.slotPollMs, signal)
    }
  }

  private releaseProviderSlot(providerId: string | undefined, result: 'success' | 'rateLimited' | 'notRun'): void {
    if (providerId === undefined) return
    if (result === 'rateLimited') this.gate.penalize(providerId, Date.now())
    // notRun 只回收名额不计回升（该单元没跑任何模型调用，不构成「供应商健康」的证据）
    this.gate.release(providerId, result === 'success')
  }

  private refreshTokens(): Promise<void> {
    // 串行刷新，避免先发的旧读取覆盖后发的新统计；finish 等待整条链完成后再判 deadline。
    const refresh = this.tokenRefresh.then(async () => {
      const summary = await reduceUsageBySessionPrefix(`pipeline:${this.input.runId}:`).catch(() => undefined)
      if (!summary) return
      this.stats.tokens = { ...summary }
      if (this.run) this.run.stats = this.snapshotStats()
    })
    this.tokenRefresh = refresh.catch(error => {
      writeLog('warn', 'pipeline', `usage_refresh_failed run=${this.input.runId} detail=${describeError(error)}`)
    })
    return this.tokenRefresh
  }

  private send(channel: string, payload: unknown): void {
    try { this.input.windowManager.getWebContents(this.input.novelId)?.send(channel, payload) } catch { /* 窗口已销毁 */ }
  }

  private notifyUnitStart(unit: UnitState): void {
    void appendEvent(this.input.cwd, { at: new Date().toISOString(), type: 'unit-started', runId: this.input.runId, unitKey: unit.plan.key, payload: { label: taskLabelOf(unit.plan.task) } })
    this.send(C().ipcChannels.PIPELINE_UNIT_START, {
      runId: this.input.runId,
      pipelineId: this.input.pipelineId,
      unitKey: unit.plan.key,
      label: taskLabelOf(unit.plan.task),
      agentId: unit.plan.agentId,
      blockPath: unit.plan.blockPath,
      ...(unit.plan.item ? { itemLabel: unit.plan.item.label } : {}),
    })
  }

  private notifyUnitDone(result: PipelineUnitResult): void {
    this.send(C().ipcChannels.PIPELINE_UNIT_DONE, { runId: this.input.runId, pipelineId: this.input.pipelineId, unitKey: result.key, result })
  }

  private notifyUnitError(result: PipelineUnitResult): void {
    const unit = this.units.get(result.key)
    this.send(C().ipcChannels.PIPELINE_UNIT_ERROR, {
      runId: this.input.runId,
      pipelineId: this.input.pipelineId,
      unitKey: result.key,
      error: result.error ?? '单元未完成',
      unitStatus: result.status,
      result,
      ...(unit ? { label: taskLabelOf(unit.plan.task), agentId: unit.plan.agentId, blockPath: unit.plan.blockPath } : {}),
      ...(unit?.plan.item ? { itemLabel: unit.plan.item.label } : {}),
      verdicts: result.verdicts,
      style: result.style,
      warnings: result.warnings,
      ...(result.writeRecoveries ? { writeRecoveries: result.writeRecoveries } : {}),
    })
  }

  private forwardProgress(payload: PipelineProgressPayload): void {
    if (this.finished || this.orchestrationStopped) return
    const unit = this.units.get(payload.unitKey)
    if (unit && unit.status === 'running' && payload.textDelta) unit.output = `${unit.output}${payload.textDelta}`
    this.send(C().ipcChannels.PIPELINE_PROGRESS, payload)
  }

  private unregister(): void {
    unregisterActiveRun(this.registryEntry)
  }
}

/** 单元终态的事件载荷：对话只落单元分片，事件日志只留验收台账（否则 listRuns 每次重放都要读全部对话）。 */
function eventResultOf(result: PipelineUnitResult): PipelineUnitResult {
  const { conversation: _conversation, ...rest } = result
  return rest
}

/** 产物在场复核（指纹复用前置）：与硬门禁同口径——目录要真有普通文件，文件要非空白。
 *  读取与判定全走 checks-host 的统一通道（词法围栏 + 截断语义 + 非法路径留痕）：
 *  「目录有普通文件」由 readSingleArtifact 内的 hasRegularFileInDir 承担（dir-nonempty 同口径）。 */
async function declaredArtifactsPresent(cwd: string, writes: readonly string[]): Promise<boolean> {
  // 只读审阅单元没有落盘产物（报告在运行目录），已完成即满足——不得因 writes 为空被判重跑。
  if (writes.length === 0) return true
  const table = await readDeclaredArtifacts(cwd, writes)
  for (const path of writes) {
    const snapshot = table.get(path)
    if (snapshot?.exists !== true) return false
    if (!path.endsWith('/') && !(snapshot.content ?? '').trim()) return false
  }
  return true
}
