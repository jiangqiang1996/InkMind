// 流水线命令总线（IPC / CLI / MCP 共用的单一入口）
//
// 三个入口只做参数形态适配；运行取舍（并发锁、暂停态软锁、计划快照、恢复）全部在这里。
// 这里不编译计划、不拼 prompt：调用方把已编译计划传入，或给出已有 runId。
import type { WindowManager } from '../window-manager.js'
import type {
  PipelineRun,
  PipelineRunParams,
  PipelineDefinition,
  PipelineUnitPlanSet,
  PipelineUnitResult,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { activeRunHandle, hasActiveRun } from './run-registry.js'
import type { RunHandle } from './run-registry.js'
import { abortPausedRun, endRunLease, hasForeignLiveLease, hasPausedRun, isRunLeaseLive, readAuthoringState, readPlanSnapshot, readRun, startRunLease, type AuthoringState } from './records.js'
import { requestPipelineControl } from './control.js'
import { acquirePipelineStartLock, releasePipelineStartLock } from './start-lock.js'
import type { CompiledPlan } from './compile.js'
import { writeLog } from '../logger.js'
import { isImportBusy } from '../agent/import-staging.js'
import { requireSafeId } from '../ipc/validation.js'

interface PipelineCommandContext {
  windowManager: WindowManager
  cwd: string
  novelId: string
  agentDir: string
}

interface PipelineStartInput {
  runId: string
  pipelineId: string
  pipelineName: string
  compiled: CompiledPlan
  params: PipelineRunParams
  authoringDefinition?: PipelineDefinition
  /** 只重跑失败/中断单元：来源运行 */
  reuseFrom?: Record<string, PipelineUnitResult>
  /** 持续创作重试：继承来源代次、评估与完成回执历史 */
  reuseAuthoring?: AuthoringState
}

interface PipelineStartResult {
  runId: string
  unitKeys: string[]
  handle: RunHandle
}

/** 启动前置裁决：活动运行与暂停软锁都在这一处（编译前即可调用，避免白编译）。 */
export async function ensurePipelineStartAllowed(cwd: string, novelId: string): Promise<void> {
  // 导入与流水线同时写同一本书会踩半成品目录：GUI 用导入态挡住开窗，这里补齐
  // CLI / MCP / 全局助手三条不入窗的启动面。
  if (await isImportBusy(novelId)) throw new Error('该小说正在导入，导入完成后再启动流水线')
  if (hasActiveRun(novelId)) throw new Error(C().pipeline.ui.activeRunHint)
  if (await hasForeignLiveLease(cwd)) throw new Error(C().pipeline.ui.foreignRunHint)
  if (await hasPausedRun(cwd, novelId)) {
    throw new Error('该小说有暂停中的运行，请先继续或中止后再启动新运行')
  }
}

/** 启动新运行：活动运行与暂停软锁都在这一处裁决。 */
export async function startPipeline(context: PipelineCommandContext, input: PipelineStartInput): Promise<PipelineStartResult> {
  requireSafeId(input.runId, '运行 ID 无效')
  await ensurePipelineStartAllowed(context.cwd, context.novelId)
  // 原子抢占：检查与起跑之间不能留跨进程窗口（两个进程可能同时通过上面的检查）
  if (!acquirePipelineStartLock(context.cwd, input.runId)) throw new Error(C().pipeline.ui.foreignRunHint)
  // 锁内复检全部前置裁决（导入态/活动运行/跨进程租约/暂停软锁）：预检与取锁之间
  // 另一进程可能起跑、暂停或开始导入；只复检导入会让暂停软锁与活动运行互斥出现窗口。
  const rejectLocked = (message: string): never => {
    releasePipelineStartLock(context.cwd, input.runId)
    throw new Error(message)
  }
  if (await isImportBusy(context.novelId)) rejectLocked('该小说正在导入，导入完成后再启动流水线')
  if (hasActiveRun(context.novelId)) rejectLocked(C().pipeline.ui.activeRunHint)
  if (await hasForeignLiveLease(context.cwd)) rejectLocked(C().pipeline.ui.foreignRunHint)
  if (await hasPausedRun(context.cwd, context.novelId)) {
    rejectLocked('该小说有暂停中的运行，请先继续或中止后再启动新运行')
  }
  // 控制时效下限 = 锁获取时刻：锁取得后、引擎构造前写入的控制意图属于本次起跑（引擎内
  // controlSinceMs 的语义），起跑首拍消费；锁取得前的遗留意图照旧丢弃
  const controlSinceMs = Date.now()
  let handle: RunHandle
  try {
    const { Engine, cancelPipelineAutoResume } = await import('./engine.js')
    // 新运行开始即撤销同书所有网络自动恢复定时器：旧暂停记录的定时器不得复活已收口的运行
    cancelPipelineAutoResume(context.novelId)
    handle = Engine.begin({
      windowManager: context.windowManager,
      cwd: context.cwd,
      novelId: context.novelId,
      agentDir: context.agentDir,
      runId: input.runId,
      pipelineId: input.pipelineId,
      pipelineName: input.pipelineName,
      compiled: input.compiled,
      params: input.params,
      ...(input.authoringDefinition ? { authoringDefinition: input.authoringDefinition } : {}),
      controlSinceMs,
      ...(input.reuseFrom ? { reuseFrom: input.reuseFrom } : {}),
      ...(input.reuseAuthoring ? { reuseAuthoring: input.reuseAuthoring } : {}),
    })
  } catch (error) {
    releasePipelineStartLock(context.cwd, input.runId)
    throw error
  }
  void handle.settled().finally(() => releasePipelineStartLock(context.cwd, input.runId))
  writeLog('info', 'pipeline', `pipeline_started novel=${context.novelId} run=${input.runId} pipeline=${input.pipelineId}`)
  return { runId: input.runId, unitKeys: input.compiled.plan.units.map(unit => unit.key), handle }
}

/** 暂停活动运行；活动句柄不在本进程时向持有租约的进程投递控制文件。 */
export async function pausePipeline(
  cwd: string,
  novelId: string,
  runId: string,
  mode: 'graceful' | 'force' = 'graceful',
): Promise<boolean> {
  requireSafeId(runId, '运行 ID 无效')
  const handle = activeRunHandle(novelId, runId)
  if (handle) {
    const paused = await handle.pause(mode)
    writeLog('info', 'pipeline', `pipeline_pause novel=${novelId} run=${runId} mode=${mode} accepted=${paused}`)
    return paused
  }
  // 跨进程：只有本进程不持有句柄、但运行租约仍由存活进程持有时才投递；
  // 已收口/崩溃残留的运行不应凭空生成 control.json。
  if (!isRunLeaseLive(cwd, runId)) return false
  const requested = requestPipelineControl(cwd, runId, 'pause', mode)
  writeLog('info', 'pipeline', `pipeline_pause_requested novel=${novelId} run=${runId} mode=${mode} accepted=${requested}`)
  return requested
}

/** 中止活动运行或暂停中的运行。 */
export async function abortPipeline(cwd: string, novelId: string, runId: string): Promise<boolean> {
  requireSafeId(runId, '运行 ID 无效')
  const { cancelPipelineAutoResume } = await import('./engine.js')
  // 中止优先于任何自动恢复：先撤销本 run 的定时器，再收口
  cancelPipelineAutoResume(novelId, runId)
  const handle = activeRunHandle(novelId, runId)
  if (handle) {
    const status = handle.status()
    if (status === 'running' || status === 'pending' || status === 'paused') {
      handle.abort()
      await handle.settled()
      // 暂停与中止竞态：暂停先收口时引擎已 finished，abort 信号不再被消费，记录会停在 paused
      // （事件重放后成为新的暂停软锁，用户必须先「继续/中止」才能再启动）。此时按「无活动引擎的
      // 暂停运行」补一次收口；其它终态由引擎自己写入，不重复记账。
      const settledStatus = handle.status()
      if (settledStatus === 'paused') await abortPausedRun(cwd, novelId, runId)
      writeLog('info', 'pipeline', `pipeline_aborted novel=${novelId} run=${runId} status=${settledStatus}`)
      return true
    }
  }
  const aborted = await abortPausedRun(cwd, novelId, runId)
  if (aborted) {
    writeLog('info', 'pipeline', `pipeline_aborted_paused novel=${novelId} run=${runId}`)
    return true
  }
  // 跨进程：没有本地句柄、也不是暂停态，但运行租约仍存活 → 向持有者投递中止意图。
  if (!isRunLeaseLive(cwd, runId)) return false
  const requested = requestPipelineControl(cwd, runId, 'abort')
  writeLog('info', 'pipeline', `pipeline_abort_requested novel=${novelId} run=${runId} accepted=${requested}`)
  return requested
}

/**
 * 继续暂停运行：同一 runId，读取计划快照后重新登记执行。
 * 返回句柄供 CLI 等待；IPC/MCP 只关心是否受理。
 */
export async function resumePipeline(context: PipelineCommandContext, runId: string): Promise<RunHandle | null> {
  requireSafeId(runId, '运行 ID 无效')
  // 导入与流水线同时写同一本书会踩半成品目录：恢复同样要过这道闸门（启动面已由
  // ensurePipelineStartAllowed 拦截；CLI / MCP / 全局助手 / 崩溃自动恢复都走这里）。
  if (await isImportBusy(context.novelId)) throw new Error('该小说正在导入，导入完成后再继续流水线')
  if (hasActiveRun(context.novelId)) throw new Error(C().pipeline.ui.activeRunHint)
  if (await hasForeignLiveLease(context.cwd)) throw new Error(C().pipeline.ui.foreignRunHint)
  if (!acquirePipelineStartLock(context.cwd, runId)) throw new Error(C().pipeline.ui.foreignRunHint)
  if (await isImportBusy(context.novelId)) {
    releasePipelineStartLock(context.cwd, runId)
    throw new Error('该小说正在导入，导入完成后再继续流水线')
  }
  // 控制时效下限必须在发布活租约之前采集：租约一旦可见，跨进程控制入口就会接受请求，
  // 此时若请求时间早于随后才采集的 cutoff，会被引擎误当上一轮遗留意图丢弃。
  const controlSinceMs = Date.now()
  // 租约先于锁内的全部慢步骤落盘：readRun（事件重放）/readPlanSnapshot/动态 import 都在
  // 锁内、而 Engine.init 的起跑租约要等 setImmediate 之后才写——这段窗口里「锁活着、租约
  // 已死」会让 recoverInterruptedRuns 把活续跑误判成崩溃残留：删掉本进程刚取得的启动锁、
  // 进它自己的临界区改写运行记录，续跑全程失去跨进程互斥。租约先行，恢复器的
  // isRunLeaseLive 双查在这一窗口直接跳过该运行。失败让位路径全部 endRunLease；
  // 引擎接管后由 init 刷新、finish 收口撤租约。
  startRunLease(context.cwd, runId)
  let run: PipelineRun | null
  let plan: PipelineUnitPlanSet | null
  let authoring: AuthoringState | null = null
  try {
    run = await readRun(context.cwd, context.novelId, runId)
    if (!run || run.status !== 'paused') {
      endRunLease(context.cwd, runId)
      releasePipelineStartLock(context.cwd, runId)
      return null
    }
    plan = await readPlanSnapshot(context.cwd, runId)
    if (!plan) throw new Error('运行计划快照缺失，无法恢复')
    authoring = await readAuthoringState(context.cwd, runId)
    if (authoring) plan = authoring.currentPlan
  } catch (error) {
    endRunLease(context.cwd, runId)
    releasePipelineStartLock(context.cwd, runId)
    throw error
  }
  let handle: RunHandle
  try {
    const { Engine, cancelPipelineAutoResume } = await import('./engine.js')
    // 手动继续接管本次恢复：撤销待触发的网络自动恢复定时器（否则到点会再起一个 attempt）
    cancelPipelineAutoResume(context.novelId, runId)
    handle = Engine.resume({
      windowManager: context.windowManager,
      cwd: context.cwd,
      novelId: context.novelId,
      agentDir: context.agentDir,
      runId,
      pipelineId: run.pipelineId,
      pipelineName: run.pipelineName ?? run.pipelineId,
      compiled: { plan },
      params: run.params ?? {},
      ...(authoring ? { authoringDefinition: authoring.definition } : {}),
      existingRun: run,
      controlSinceMs,
    })
  } catch (error) {
    endRunLease(context.cwd, runId)
    releasePipelineStartLock(context.cwd, runId)
    throw error
  }
  void handle.settled().finally(() => releasePipelineStartLock(context.cwd, runId))
  writeLog('info', 'pipeline', `pipeline_resumed novel=${context.novelId} run=${runId} attempt=${run.attempt + 1}`)
  return handle
}

// 类型再导出：IPC/CLI/MCP 的适配层不需要各自 import 领域类型
export type { PipelineRun, PipelineRunParams, PipelineUnitPlanSet, RunHandle }
