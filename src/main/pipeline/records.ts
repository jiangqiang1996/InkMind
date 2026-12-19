// 运行记录与事件日志（跨重启恢复的唯一真相源）
//
// 目录形态（运行目录另有 lease.json / control.json / reports/ / write-recovery/ 等写入点，
// 完整清单见仓库根 AGENTS.md 运行记录段，此处只列本模块自身落盘的文件）：
//   .inkmind/pipeline-runs/<runId>/plan.json             单元计划与指纹（编译产物快照）
//   .inkmind/pipeline-runs/<runId>/events.jsonl          追加写事件日志（唯一真相源）
//   .inkmind/pipeline-runs/<runId>/units/<safeSegment(key)前80>-<hash>.json  物化快照：对话 / 判定 / 缺陷 / 修复 / 版本引用
//   .inkmind/pipeline-runs/<runId>/run.json              终态摘要
//   .inkmind/pipeline-runs/<runId>/lease.json            运行租约（本模块写，见下方 lease 段）
//
// 三条纪律：
//   1. 事件日志只追加不重写；崩溃恢复 = 重放 events.jsonl（不依赖任何内存态）。
//   2. 单元快照按 unitKey 分片：一次运行的对话可达数十 MB，整轮一个文件会撑爆读取与 IPC。
//   3. 事件日志与单元分片只留痕不中断运行；计划快照等恢复前提失败则 fail-closed
//      （writePlanSnapshot 返回布尔，引擎起跑前写失败即硬中止——留痕面不是执行的前置条件，
//      但恢复的前提不是留痕）。
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafePathSegment } from '../../shared/rel-path.js'
import {
  RUN_SCHEMA_VERSION,
  isTerminalRunStatus,
  type PipelineRun,
  type PipelineRunEvent,
  type PipelineRunStatus,
  type PipelineUnitPlanSet,
  type PipelineUnitResult,
  type PipelineUnitStatus,
} from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { safeSegment, taskLabelOf } from '../../shared/pipeline/plan.js'
import { hashString } from '../../shared/pipeline/fingerprint.js'
import { writeJson, writeJsonSync } from '../fs/json-ops.js'
import { acquirePipelineStartLock, readPipelineStartLock, releasePipelineStartLock } from './start-lock.js'
import { writeLog } from '../logger.js'

/** 运行 ID 只能是单个普通目录段；拒绝路径穿越、NTFS 流与内部隐藏锁名。 */
function isPipelineRunId(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('.') && isSafePathSegment(value)
}

/** 运行目录（.inkmind/pipeline-runs/<runId>） */
export function runDir(cwd: string, runId: string): string {
  if (!isPipelineRunId(runId)) throw new Error('流水线运行 ID 无效')
  return join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir, runId)
}

/** 单元快照文件名：可读前缀 + 键哈希。
 *  只取 safeSegment(unitKey) 会在两种情况失真：键超过 Windows 255 字符组件上限（写盘静默失败、
 *  单元从详情里消失），以及二次归一后不同键折成同一文件名（后写覆盖先写）。哈希后缀使映射
 *  一一对应且长度有界；键本身仍完整保存在 JSON 内，读取时按它复核。 */
export function unitShardFileName(unitKey: string): string {
  return `${safeSegment(unitKey).slice(0, 80)}-${hashString(unitKey)}`
}

/** 单元快照路径 */
export function unitShardPath(cwd: string, runId: string, unitKey: string): string {
  return join(runDir(cwd, runId), 'units', `${unitShardFileName(unitKey)}.json`)
}

/** 写盘失败只留痕：留痕通道自身故障同样不得反向中断运行（记录不是执行的前置条件）。 */
function logIoFailure(operation: string, path: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  try {
    writeLog('error', 'pipeline', `records_${operation}_failed path=${path} detail=${detail}`)
  } catch {
    // 日志通道故障时放弃这一行留痕：抛出去会掀翻写盘队列的后续项
  }
}

/** 串行队列：同一键的写入按入队顺序执行，返回的 promise 永不拒绝（任务自身吞掉全部失败）。 */
function enqueue<T>(queue: Map<string, Promise<T>>, key: string, task: () => Promise<T>): Promise<T> {
  const previous = queue.get(key) ?? Promise.resolve()
  const next = previous.then(task)
  queue.set(key, next)
  void next.then(() => {
    if (queue.get(key) === next) queue.delete(key)
  })
  return next
}

// ── 运行租约（活运行与崩溃残留的区分依据） ──────────────────────────

/** 租约：运行进程写入的存活标记。心跳刷新 at；崩溃后残留的租约按 PID + 心跳时效共同失效。 */
interface RunLease {
  pid: number
  at: string
}

function parseRunLease(value: unknown): RunLease | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const lease = value as Partial<RunLease>
  if (!Number.isInteger(lease.pid) || (lease.pid ?? 0) <= 0 || typeof lease.at !== 'string') return null
  return { pid: lease.pid as number, at: lease.at }
}

/** 租约是否仍被视为存活（PID 存活 + 合法且新鲜的心跳）。
 *  缺失/非法/异常未来时间戳一律失效，不能因 PID 复用把崩溃残留永久当成活运行。 */
function leaseProcessAlive(lease: RunLease): boolean {
  const now = Date.now()
  const at = Date.parse(lease.at)
  if (!Number.isFinite(at) || new Date(at).toISOString() !== lease.at) return false
  if (at > now + C().pipeline.leaseTtlMs || now - at > C().pipeline.leaseTtlMs) return false
  try {
    process.kill(lease.pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程存在但当前用户无信号权限（跨用户运行）：保守按存活处理，不碰它的记录
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function leasePath(cwd: string, runId: string): string {
  return join(runDir(cwd, runId), 'lease.json')
}

/**
 * 起跑租约（同步写）：恢复器会在运行中被 `listRuns` 调用，租约必须先于 run-started 事件落盘，
 * 否则「事件已出现、租约还没写」的窗口里恢复器会把活运行误判成崩溃残留并改写 run.json。
 * 同一工作空间的另一进程（CLI 与桌面端可并存）也按 PID 区分，不能只看本进程内存态。
 */
export function startRunLease(cwd: string, runId: string): void {
  try {
    mkdirSync(runDir(cwd, runId), { recursive: true })
    const lease: RunLease = { pid: process.pid, at: new Date().toISOString() }
    writeJsonSync(leasePath(cwd, runId), lease)
  } catch (error) {
    logIoFailure('write_lease', runDir(cwd, runId), error)
  }
}

/** 收尾撤租约（幂等）。残留租约不会让运行永久不可恢复：PID 不存在时按失效处理。 */
export function endRunLease(cwd: string, runId: string): void {
  try {
    unlinkSync(leasePath(cwd, runId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('remove_lease', runDir(cwd, runId), error)
  }
}

/** 心跳刷新租约（运行期定时调用）：只有心跳新鲜的租约才算存活，PID 复用不会把崩溃残留误判成活运行。 */
export function touchRunLease(cwd: string, runId: string): void {
  try {
    const lease: RunLease = { pid: process.pid, at: new Date().toISOString() }
    writeJsonSync(leasePath(cwd, runId), lease)
  } catch (error) {
    logIoFailure('touch_lease', runDir(cwd, runId), error)
  }
}

/** 租约是否由存活进程持有（当前运行中的判断口径）。 */
export function isRunLeaseLive(cwd: string, runId: string): boolean {
  try {
    const lease = parseRunLease(JSON.parse(readFileSync(leasePath(cwd, runId), 'utf-8')) as unknown)
    return lease !== null && leaseProcessAlive(lease)
  } catch {
    return false
  }
}

/** 其它进程（CLI / 另一桌面实例）是否在该小说上持有存活租约。
 *  本进程活动运行由内存登记裁决；这里只查「不是自己」的租约，跨进程互斥才成立。 */
export async function hasForeignLiveLease(cwd: string): Promise<boolean> {
  const root = join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir)
  let entries: string[]
  try {
    entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && isPipelineRunId(entry.name)).map(entry => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('read_leases', root, error)
    return false
  }
  for (const runId of entries) {
    let lease: RunLease | null
    try {
      lease = parseRunLease(JSON.parse(await readFile(leasePath(cwd, runId), 'utf-8')) as unknown)
    } catch {
      continue
    }
    if (!lease || lease.pid === process.pid) continue
    if (leaseProcessAlive(lease)) return true
  }
  return false
}

// ── 事件日志（追加写） ─────────────────────────────────────────────

/** 事件追加写串行队列：同 runId 的并发事件不交错（appendFile 单次调用本身原子，串行只为顺序可读）。 */
const eventQueues = new Map<string, Promise<boolean>>()

/** 普通留痕追加：写盘失败只记录日志，不中断运行。 */
export function appendEvent(cwd: string, event: PipelineRunEvent): Promise<void> {
  return appendEventStrict(cwd, event).then(() => undefined)
}

/** 关键状态事件：返回是否已完整落盘；调用方不得在 false 时推进投影或报告成功。 */
export function appendEventStrict(cwd: string, event: PipelineRunEvent): Promise<boolean> {
  return enqueue(eventQueues, event.runId, async () => {
    let dir = ''
    try {
      dir = runDir(cwd, event.runId)
      await mkdir(dir, { recursive: true })
      // 前置换行：上一次追加若在崩溃窗口里只写了半行/未写换行，本次事件不会与残行粘成一行而一起丢失。
      await appendFile(join(dir, 'events.jsonl'), `\n${JSON.stringify(event)}\n`, 'utf-8')
      return true
    } catch (error) {
      logIoFailure('append_event', dir, error)
      return false
    }
  })
}

/** 等待当前全部在途事件写完（收口写 run.json 前调用，保证投影不先于权威事件落盘）。 */
export async function flushEvents(): Promise<void> {
  await Promise.allSettled([...eventQueues.values()])
}

const KNOWN_EVENT_TYPES = new Set([
  'run-created', 'plan-frozen', 'run-started', 'unit-started', 'unit-settled', 'unit-reset',
  'authoring-generation', 'authoring-settled', 'run-paused', 'run-resumed', 'run-finished', 'run-aborted',
])
const UNIT_STATUSES = new Set(['pending', 'running', 'completed', 'failed', 'skipped', 'satisfied', 'interrupted'])
const PAUSE_REASONS = new Set(['user', 'network', 'auth', 'recovery'])

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const at = Date.parse(value)
  return Number.isFinite(at) && new Date(at).toISOString() === value
}

function isPipelineUnitResult(value: unknown): value is PipelineUnitResult {
  return isRecord(value) && typeof value.key === 'string' && value.key !== ''
    && typeof value.status === 'string' && UNIT_STATUSES.has(value.status)
    && typeof value.label === 'string' && typeof value.agentId === 'string'
    && isStringArray(value.blockPath)
}

function isPipelineRunSnapshot(value: unknown): value is PipelineRun {
  if (!isRecord(value)) return false
  const stats = isRecord(value.stats) ? value.stats : undefined
  const tokens = stats && isRecord(stats.tokens) ? stats.tokens : undefined
  if (typeof value.runId !== 'string' || value.runId === ''
    || typeof value.pipelineId !== 'string' || value.pipelineId === ''
    || typeof value.novelId !== 'string' || typeof value.status !== 'string' || !isRunStatus(value.status)
    || value.schemaVersion !== RUN_SCHEMA_VERSION
    || !isIsoTimestamp(value.startedAt) || !isRecord(value.units) || Array.isArray(value.units)
    || !isNonNegativeInteger(value.plannedUnitCount) || !stats || !tokens
    || !['input', 'output', 'cacheRead'].every(key => Number.isFinite(tokens[key]) && (tokens[key] as number) >= 0)
    || !isNonNegativeInteger(stats.modelCalls) || !isNonNegativeInteger(stats.repairRounds) || !isNonNegativeInteger(stats.failedUnits)
    || !Number.isInteger(value.attempt) || (value.attempt as number) <= 0
    || !isNonNegativeInteger(value.resumeCount) || !Number.isFinite(value.activeMs) || (value.activeMs as number) < 0
    || (value.networkResumeFailures !== undefined && !isNonNegativeInteger(value.networkResumeFailures))
    || (value.params !== undefined && !isRecord(value.params))
    || !isOptionalString(value.pipelineName) || !isOptionalString(value.terminalReason) || !isOptionalString(value.lastError)
    || (value.finishedAt !== undefined && !isIsoTimestamp(value.finishedAt))
    || (value.pausedAt !== undefined && !isIsoTimestamp(value.pausedAt))
    || (value.pauseReason !== undefined && (typeof value.pauseReason !== 'string' || !PAUSE_REASONS.has(value.pauseReason)))
    || (value.retryAt !== undefined && !isIsoTimestamp(value.retryAt))
    || (value.authoring !== undefined && !isAuthoringState(value.authoring))) return false
  return true
}

/** 事件形状校验：串 runId、缺时间、未知类型与坏关键载荷都不能进入重放。 */
function isValidPipelineRunEvent(value: unknown, runId: string): value is PipelineRunEvent {
  if (!isRecord(value) || value.runId !== runId || typeof value.type !== 'string'
    || !KNOWN_EVENT_TYPES.has(value.type) || !isIsoTimestamp(value.at)) return false
  const payload = value.payload
  switch (value.type) {
    case 'run-created':
      return isRecord(payload) && typeof payload.pipelineId === 'string' && payload.pipelineId !== ''
        && (payload.unitCount === undefined || isNonNegativeInteger(payload.unitCount))
        && (payload.plannedUnitCount === undefined || isNonNegativeInteger(payload.plannedUnitCount))
        && isOptionalString(payload.startedAt)
    case 'unit-started':
    case 'unit-reset':
      if (typeof value.unitKey !== 'string' || value.unitKey === '') return false
      return value.type === 'unit-started' || (isRecord(payload) && Number.isInteger(payload.attempt) && (payload.attempt as number) > 0
        && (payload.previousStatus === undefined || (typeof payload.previousStatus === 'string' && UNIT_STATUSES.has(payload.previousStatus)))
        && (payload.fingerprint === undefined || typeof payload.fingerprint === 'string'))
    case 'unit-settled': {
      if (typeof value.unitKey !== 'string' || value.unitKey === '' || !isRecord(payload)
        || typeof payload.status !== 'string' || !UNIT_STATUSES.has(payload.status)) return false
      if (payload.result === undefined) return true
      return isPipelineUnitResult(payload.result) && payload.result.key === value.unitKey
        && payload.result.status === payload.status
    }
    case 'authoring-generation':
    case 'authoring-settled':
      return isRecord(payload) && isAuthoringState(payload.state)
    case 'run-paused':
      return isRecord(payload) && typeof payload.pauseReason === 'string' && PAUSE_REASONS.has(payload.pauseReason)
        && (payload.retryAt === undefined || isIsoTimestamp(payload.retryAt))
        && (payload.pausedAt === undefined || isIsoTimestamp(payload.pausedAt))
        && (payload.networkResumeFailures === undefined || isNonNegativeInteger(payload.networkResumeFailures))
        && (payload.run === undefined || isPipelineRunSnapshot(payload.run))
    case 'run-resumed':
      return isRecord(payload) && Number.isInteger(payload.attempt) && (payload.attempt as number) > 0
        && (payload.networkResumeFailures === undefined || isNonNegativeInteger(payload.networkResumeFailures))
    case 'run-finished':
      return isRecord(payload) && typeof payload.status === 'string' && isTerminalRunStatus(payload.status as PipelineRun['status'])
        && (payload.run === undefined || isPipelineRunSnapshot(payload.run))
    case 'run-aborted':
      return payload === undefined || isRecord(payload)
    default:
      return true
  }
}

/** 读取事件日志（崩溃恢复的唯一入口）：损坏行跳过并留痕，不因单行截断丢掉整条运行。 */
export async function readEvents(cwd: string, runId: string): Promise<PipelineRunEvent[]> {
  let raw: string
  try {
    raw = await readFile(join(runDir(cwd, runId), 'events.jsonl'), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('read_events', runDir(cwd, runId), error)
    return []
  }
  const events: PipelineRunEvent[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (isValidPipelineRunEvent(parsed, runId)) events.push(parsed)
      else writeLog('warn', 'pipeline', `records_event_invalid runId=${runId}`)
    } catch {
      writeLog('warn', 'pipeline', `records_event_line_corrupt runId=${runId}`)
    }
  }
  return events
}

// ── 计划与单元快照 ──────────────────────────────────────────────────

export type { PipelineAuthoringDefinition as AuthoringDefinition, PipelineAuthoringGenerationRecord as AuthoringGenerationRecord, PipelineAuthoringState as AuthoringState } from '../../shared/types/pipeline.js'
import type { PipelineAuthoringState as AuthoringState } from '../../shared/types/pipeline.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0
}

function isPipelineTask(value: unknown): boolean {
  if (!isRecord(value) || value.kind !== 'task') return false
  return typeof value.id === 'string' && value.id !== ''
    && typeof value.goal === 'string'
    && typeof value.agentId === 'string' && value.agentId !== ''
    && (value.writes === undefined || isStringArray(value.writes))
    && (value.mode === undefined || value.mode === 'write' || value.mode === 'readonly')
    && (value.enabled === undefined || typeof value.enabled === 'boolean')
}

function isPipelineCheck(value: unknown): boolean {
  if (!isRecord(value) || typeof value.kind !== 'string') return false
  switch (value.kind) {
    case 'file-exists': return typeof value.path === 'string'
    case 'file-nonempty': return typeof value.path === 'string' && (value.minWords === undefined || isNonNegativeInteger(value.minWords))
    case 'dir-nonempty': return typeof value.path === 'string' && (value.minEntries === undefined || isNonNegativeInteger(value.minEntries))
    case 'chapter-title-unique': return typeof value.path === 'string'
    case 'word-count': return isNonNegativeInteger(value.min) && isNonNegativeInteger(value.max)
    case 'body-format': return true
    case 'script-format': return value.path === undefined || typeof value.path === 'string'
    case 'no-placeholder': return typeof value.path === 'string' && isStringArray(value.patterns)
    default: return false
  }
}

function isPipelineStyleMetric(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (value.kind === 'ai-flavor' && typeof value.lexicon === 'string') || value.kind === 'body-readability'
}

function isPipelineUnitPlan(value: unknown): value is PipelineUnitPlanSet['units'][number] {
  if (!isRecord(value) || typeof value.key !== 'string' || value.key === '') return false
  if (!isStringArray(value.blockPath) || !isPipelineTask(value.task)
    || typeof value.agentId !== 'string' || value.agentId === ''
    || !Array.isArray(value.reads) || !value.reads.every(item => isRecord(item) && (item.of === 'writing-context' || item.of === 'script-context'))
    || !Array.isArray(value.inputs) || !value.inputs.every(item => isRecord(item) && typeof item.path === 'string' && typeof item.hash === 'string')
    || !isRecord(value.acceptance)
    || !Array.isArray(value.acceptance.hard) || !value.acceptance.hard.every(isPipelineCheck)
    || !Array.isArray(value.acceptance.style) || !value.acceptance.style.every(isPipelineStyleMetric)
    || !isNonNegativeInteger(value.acceptance.maxQualityRepairs)
    || typeof value.fingerprint !== 'string'
    || !isStringArray(value.writes)) return false
  if (value.item !== undefined && (!isRecord(value.item) || typeof value.item.label !== 'string'
    || !isOptionalString(value.item.path) || !isRecord(value.item.placeholders)
    || !Object.values(value.item.placeholders).every(item => typeof item === 'string'))) return false
  if (!isOptionalString(value.bodyAnchor) || !isOptionalString(value.scriptAnchor) || (value.readonly !== undefined && typeof value.readonly !== 'boolean')
    || (value.maxParallel !== undefined && !isNonNegativeInteger(value.maxParallel))
    || !isOptionalString(value.maxParallelLoopKey)
    || (value.authoringReceipt !== undefined && value.authoringReceipt !== 'assessment' && value.authoringReceipt !== 'completion')) return false
  return true
}

/** 恢复计划快照的完整形状校验：recover/readRun/resume 会直接消费 task、edges、writes 与验收契约，
 *  任一关键字段损坏都按快照缺失处理，不能把 TypeError 带进恢复链。 */
function isAuthoringPlan(value: unknown): value is PipelineUnitPlanSet {
  if (!isRecord(value) || !Array.isArray(value.units) || !value.units.every(isPipelineUnitPlan)
    || !Array.isArray(value.edges) || !Array.isArray(value.warnings)
    || !isRecord(value.estimate) || !isNonNegativeInteger(value.estimate.unitCount)
    || !isNonNegativeInteger(value.estimate.modelCallEstimate) || !isStringArray(value.estimate.chapters)
    || (value.generation !== undefined && !isNonNegativeInteger(value.generation))) return false
  const keys = new Set(value.units.map(unit => unit.key))
  if (keys.size !== value.units.length) return false
  if (!value.edges.every(edge => Array.isArray(edge) && edge.length === 2
    && typeof edge[0] === 'string' && typeof edge[1] === 'string'
    && keys.has(edge[0]) && keys.has(edge[1]))) return false
  return value.warnings.every(warning => isRecord(warning) && isStringArray(warning.blockPath) && typeof warning.message === 'string')
}

function isAuthoringDefinition(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.novelId !== 'string'
    || typeof value.name !== 'string' || !Array.isArray(value.blocks)
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string'
    || !isRecord(value.authoring) || value.authoring.version !== 1 || value.authoring.mode !== 'continuous'
    || typeof value.authoring.assessmentBlockId !== 'string' || typeof value.authoring.assessmentAgentId !== 'string'
    || typeof value.authoring.completionBlockId !== 'string' || typeof value.authoring.completionAgentId !== 'string'
    || !Array.isArray(value.authoring.stages)
    || !value.authoring.stages.every(stage => isRecord(stage)
      && ['worldview', 'characters', 'outline', 'body', 'review', 'publish'].includes(String(stage.phase))
      && isStringArray(stage.blockIds) && Number.isInteger(stage.batchSize) && (stage.batchSize as number) > 0)
    || !Number.isInteger(value.authoring.maxGenerations) || (value.authoring.maxGenerations as number) <= 0
    || !Number.isInteger(value.authoring.noProgressLimit) || (value.authoring.noProgressLimit as number) <= 0) return false
  return true
}

function isAuthoringState(value: unknown): value is AuthoringState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const state = value as AuthoringState
  return Number.isInteger(state.generation) && state.generation >= 0
    && isAuthoringDefinition(state.definition)
    && isAuthoringPlan(state.currentPlan)
    && Array.isArray(state.history) && state.history.every(item =>
      !!item && typeof item === 'object'
      && Number.isInteger(item.generation) && item.generation >= 1
      && isAuthoringPlan(item.plan)
      && Array.isArray(item.selectedStages) && item.selectedStages.every(stage => typeof stage === 'string')
      && Number.isInteger(item.batchIndex)
      && typeof item.inventoryHash === 'string'
      && Number.isInteger(item.noProgressCount) && item.noProgressCount >= 0
      && typeof item.settledAt === 'string')
    && Array.isArray(state.selectedStages) && state.selectedStages.every(stage => typeof stage === 'string')
    && Number.isInteger(state.batchIndex)
    && typeof state.inventoryHash === 'string'
    && Number.isInteger(state.noProgressCount) && state.noProgressCount >= 0
    && typeof state.completionRequested === 'boolean'
    && typeof state.completionVerificationPending === 'boolean'
}

/** 计划快照（编译产物）：崩溃后重放可复核指纹与单元键，无需重新编译。
 *  返回是否写入成功——引擎据此 fail-closed（没有快照的运行无法恢复，不能先跑再留下不可恢复的暂停态）。 */
export async function writePlanSnapshot(cwd: string, runId: string, plan: PipelineUnitPlanSet): Promise<boolean> {
  try {
    await writeJson(join(runDir(cwd, runId), 'plan.json'), plan)
    return true
  } catch (error) {
    logIoFailure('write_plan', runDir(cwd, runId), error)
    return false
  }
}

export async function writeAuthoringState(cwd: string, runId: string, state: AuthoringState): Promise<boolean> {
  try {
    await writeJson(join(runDir(cwd, runId), 'plan.json'), state)
    return true
  } catch (error) {
    logIoFailure('write_authoring_state', runDir(cwd, runId), error)
    return false
  }
}

export async function readAuthoringState(cwd: string, runId: string): Promise<AuthoringState | null> {
  try {
    const parsed = JSON.parse(await readFile(join(runDir(cwd, runId), 'plan.json'), 'utf-8')) as unknown
    return isAuthoringState(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function readPlanSnapshot(cwd: string, runId: string): Promise<PipelineUnitPlanSet | null> {
  const path = join(runDir(cwd, runId), 'plan.json')
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as unknown
    if (isAuthoringState(parsed)) return parsed.currentPlan
    if (!isAuthoringPlan(parsed)) {
      logIoFailure('read_plan_invalid', path, new Error('恢复计划快照形状无效'))
      return null
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('read_plan_invalid', path, error)
    return null
  }
}

/** 单元快照写入串行（同一单元的多次 checkpoint 不交错）。 */
const shardQueues = new Map<string, Promise<void>>()

/** 单元物化快照：对话、判定、缺陷、修复记录、产物版本引用。 */
export function writeUnitShard(cwd: string, runId: string, result: PipelineUnitResult): Promise<void> {
  const path = unitShardPath(cwd, runId, result.key)
  return enqueue(shardQueues, path, async () => {
    try {
      await writeJson(path, result)
    } catch (error) {
      logIoFailure('write_unit', path, error)
    }
  })
}

/** 重跑前清除旧完成台账：先落 unit-reset 权威事件，再删除旧分片。
 *  两步之间崩溃时重放仍忘掉旧 completed，readRunUnit 也不会从残留分片把它复活。 */
export async function resetUnitForRetry(
  cwd: string,
  runId: string,
  unitKey: string,
  attempt: number,
  previous: PipelineUnitResult,
): Promise<boolean> {
  const persisted = await appendEventStrict(cwd, {
    at: new Date().toISOString(),
    type: 'unit-reset',
    runId,
    unitKey,
    payload: { attempt, previousStatus: previous.status, fingerprint: previous.fingerprint },
  })
  if (!persisted) return false
  await flushEvents()
  await flushUnitShards()
  try {
    await unlink(unitShardPath(cwd, runId, unitKey))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logIoFailure('remove_reset_unit', unitShardPath(cwd, runId, unitKey), error)
      return false
    }
  }
  return true
}

/** 读取单个单元快照（面板「单元详情」按需加载，不整轮过桥）。 */
export async function readUnitShard(cwd: string, runId: string, unitKey: string): Promise<PipelineUnitResult | null> {
  try {
    const parsed = JSON.parse(await readFile(unitShardPath(cwd, runId, unitKey), 'utf-8')) as PipelineUnitResult
    return parsed && parsed.key === unitKey ? parsed : null
  } catch {
    return null
  }
}

/** 整轮全部单元快照（运行终态后的完整查看）。 */
export async function readAllUnitShards(cwd: string, runId: string): Promise<Record<string, PipelineUnitResult>> {
  const dir = join(runDir(cwd, runId), 'units')
  let names: string[]
  try {
    names = (await readdir(dir)).filter(name => name.endsWith('.json'))
  } catch {
    return {}
  }
  const entries = await Promise.all(names.map(async name => {
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf-8')) as PipelineUnitResult
      return parsed && typeof parsed.key === 'string' ? ([parsed.key, parsed] as const) : null
    } catch {
      return null
    }
  }))
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, PipelineUnitResult] => entry !== null))
}

// ── 运行摘要 ────────────────────────────────────────────────────────

/** 运行摘要落盘（终态收尾的唯一写盘口）：摘要恒不带单元对话——
 *  对话按单元分片存放，整轮摘要带对话会让 run.json 与本轮对话总量同阶（列表/详情读取都被撑爆）。 */
export async function writeRunSummary(cwd: string, run: PipelineRun): Promise<void> {
  try {
    // 先落分片再写摘要由 engine 保证；此处只做摘要瘦身（深拷贝避免改动调用方内存在跑的对象）
    await writeJson(join(runDir(cwd, run.runId), 'run.json'), stripRunConversations(run))
  } catch (error) {
    logIoFailure('write_run', runDir(cwd, run.runId), error)
  }
}

/** 读取 run.json 原始内容（损坏 / 缺失返回 null；校验口径由调用方裁决）。
 *  非 ENOENT 的读取失败留痕：损坏的 run.json 会在恢复器里被事件日志重建，
 *  但故障本身（权限、EISDIR）仍要出现在日志里供排查。 */
async function readRunSummary(cwd: string, runId: string): Promise<PipelineRun | null> {
  try {
    return JSON.parse(await readFile(join(runDir(cwd, runId), 'run.json'), 'utf-8')) as PipelineRun
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('read_run', runDir(cwd, runId), error)
    return null
  }
}

/** 等待当前全部在途单元分片写完（finish 在 run.json 之前调用：摘要引用的分片不能比摘要晚落盘）。 */
export async function flushUnitShards(): Promise<void> {
  await Promise.allSettled([...shardQueues.values()])
}

/** 终态流转枚举（事件日志的 run-finished 载荷按同一口径校验；含聚合产生的 partial）。 */
const RUN_STATUSES: readonly PipelineRunStatus[] = [
  'pending', 'running', 'paused', 'completed', 'completed_with_warnings',
  'partial', 'failed', 'aborted', 'deadline',
]

function isRunStatus(value: unknown): value is PipelineRunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value)
}

// ── 事件重放（事件日志是运行状态的唯一权威） ────────────────────────

interface RunCreatedMeta {
  unitCount?: unknown
  pipelineId?: unknown
  pipelineName?: unknown
  startedAt?: unknown
  params?: unknown
}

function emptyStats(): PipelineRun['stats'] {
  return { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 }
}

function minimalUnitResult(runId: string, event: PipelineRunEvent, status: PipelineUnitStatus, plan: PipelineUnitPlanSet | null): PipelineUnitResult {
  const planUnit = plan?.units.find(unit => unit.key === event.unitKey)
  return {
    key: event.unitKey ?? '',
    status,
    label: planUnit ? taskLabelOf(planUnit.task) : (event.unitKey ?? runId),
    agentId: planUnit?.agentId ?? '',
    blockPath: planUnit?.blockPath ?? [event.unitKey ?? runId],
    ...(planUnit?.item ? { itemLabel: planUnit.item.label } : {}),
    ...(status === 'interrupted' ? { error: '进程中断，本单元未收口' } : {}),
  }
}

/** 把运行快照（事件载荷里的瘦身投影）合并回重放状态：单元表始终由 unit-settled 事件累积。 */
function applyRunSnapshot(target: PipelineRun, snapshot: PipelineRun): void {
  const { units: _units, ...rest } = snapshot
  Object.assign(target, rest)
  if (!isNonNegativeInteger(target.networkResumeFailures)) delete target.networkResumeFailures
  target.schemaVersion = RUN_SCHEMA_VERSION
}

/**
 * 展示面补占位：plan.json 快照里声明、事件重放尚未结算的单元按 pending 补齐。
 * 只作用于读取面（时间线展示），不落盘、不进事件——事件仍是单元状态的唯一权威。
 * MCP/CLI/全局助手启动的运行在本窗口打开时，长运行初期时间线不再只剩已结算单元。
 * 终态运行不补：终态投影的缺失单元已由收口结算（markUnsettled），补 pending 会误标。
 */
function seedPendingUnits(run: PipelineRun, plan: PipelineUnitPlanSet | null): PipelineRun {
  if (!plan || isTerminalRunStatus(run.status)) return run
  for (const unit of plan.units) {
    if (run.units[unit.key]) continue
    run.units[unit.key] = {
      key: unit.key,
      status: 'pending',
      label: taskLabelOf(unit.task),
      agentId: unit.agentId,
      blockPath: unit.blockPath,
      ...(unit.item ? { itemLabel: unit.item.label } : {}),
    }
  }
  return run
}

/**
 * 事件重放：只依赖 events.jsonl 与 plan 元数据，不读 run.json / 单元分片。
 * 旧 schema（无 run-created）返回 null，不迁移、不解析。
 */
export function replayRun(events: readonly PipelineRunEvent[], runId: string, novelId: string, plan: PipelineUnitPlanSet | null = null): PipelineRun | null {
  const created = events.find(event => event.type === 'run-created')
  if (!created) return null
  const meta = (created.payload ?? {}) as RunCreatedMeta
  if (typeof meta.pipelineId !== 'string' || meta.pipelineId === '') return null
  const run: PipelineRun = {
    runId,
    pipelineId: meta.pipelineId,
    novelId,
    status: 'running',
    schemaVersion: RUN_SCHEMA_VERSION,
    startedAt: typeof meta.startedAt === 'string' ? meta.startedAt : created.at,
    ...(typeof meta.pipelineName === 'string' ? { pipelineName: meta.pipelineName } : {}),
    ...(meta.params && typeof meta.params === 'object' ? { params: meta.params as PipelineRun['params'] } : {}),
    units: {},
    plannedUnitCount: typeof meta.unitCount === 'number' ? meta.unitCount : (plan?.units.length ?? 0),
    stats: emptyStats(),
    attempt: 1,
    resumeCount: 0,
    activeMs: 0,
  }
  for (const event of events) {
    const eventType = event.type as string
    if (eventType === 'authoring-generation' || eventType === 'authoring-settled') {
      const payload = event.payload as { state?: unknown } | undefined
      if (isAuthoringState(payload?.state)) {
        Object.assign(run, { authoring: payload.state })
        run.plannedUnitCount = payload.state.history.reduce((sum, item) => sum + item.plan.units.length, 0)
          + payload.state.currentPlan.units.length
      }
      continue
    }
    if (event.type === 'unit-reset' && event.unitKey) {
      delete run.units[event.unitKey]
      continue
    }
    if (event.type === 'unit-settled' && event.unitKey) {
      const payload = (event.payload ?? {}) as { status?: unknown; result?: PipelineUnitResult }
      if (payload.result && typeof payload.result === 'object') {
        run.units[event.unitKey] = { ...payload.result, key: event.unitKey }
      } else if (typeof payload.status === 'string') {
        run.units[event.unitKey] = minimalUnitResult(runId, event, payload.status as PipelineUnitStatus, plan)
      }
      continue
    }
    if (event.type === 'run-resumed') {
      const payload = (event.payload ?? {}) as { attempt?: unknown }
      if (typeof payload.attempt === 'number') {
        run.attempt = payload.attempt
        run.resumeCount = Math.max(0, payload.attempt - 1)
      }
      // 恢复即重新进入运行态：暂停字段与上次的终态原因都不得残留（否则重放结果停在 paused，
      // 崩溃恢复会把已恢复的运行误判为「已暂停」而跳过）
      run.status = 'running'
      run.pauseReason = undefined
      run.pausedAt = undefined
      run.retryAt = undefined
      run.networkResumeFailures = 0
      run.finishedAt = undefined
      run.terminalReason = undefined
      run.lastError = undefined
      continue
    }
    if (event.type === 'run-paused' || event.type === 'run-finished') {
      const payload = (event.payload ?? {}) as {
        status?: unknown
        reason?: unknown
        run?: PipelineRun
        pauseReason?: PipelineRun['pauseReason']
        retryAt?: string
        networkResumeFailures?: unknown
        pausedAt?: string
      }
      if (payload.run && typeof payload.run === 'object') {
        // 单元表只由 unit-settled 事件累积；快照里的 units 是剥掉对话的投影，不能覆盖事件结果
        applyRunSnapshot(run, payload.run)
      }
      if (event.type === 'run-paused') {
        run.status = 'paused'
        run.pauseReason = payload.pauseReason ?? payload.run?.pauseReason ?? 'user'
        run.pausedAt = payload.pausedAt ?? payload.run?.pausedAt ?? event.at
        run.retryAt = payload.retryAt ?? payload.run?.retryAt
        if (isNonNegativeInteger(payload.networkResumeFailures)) run.networkResumeFailures = payload.networkResumeFailures
        run.finishedAt = undefined
        if (typeof payload.reason === 'string' && payload.reason !== '') run.lastError = payload.reason
      } else {
        const status = typeof payload.status === 'string' && isRunStatus(payload.status) ? payload.status : payload.run?.status
        run.status = status && status !== 'pending' && status !== 'running' && status !== 'paused' ? status : 'completed'
        run.finishedAt = payload.run?.finishedAt ?? event.at
        run.pauseReason = undefined
        run.pausedAt = undefined
        run.retryAt = undefined
        if (typeof payload.reason === 'string' && payload.reason !== '') run.terminalReason = payload.reason
      }
      continue
    }
    if (event.type === 'run-aborted') {
      run.status = 'aborted'
      run.finishedAt = event.at
      run.pauseReason = undefined
      run.pausedAt = undefined
      run.retryAt = undefined
      const payload = (event.payload ?? {}) as { reason?: unknown }
      if (typeof payload.reason === 'string' && payload.reason !== '') run.terminalReason = payload.reason
    }
  }
  return run
}

/** 运行快照（事件载荷用）：剥离单元对话，对话只落单元分片。 */
export function runEventSnapshot(run: PipelineRun): PipelineRun {
  return stripRunConversations(run)
}

/**
 * 崩溃恢复：进程在运行中途退出时 run.json 从未写出，该运行在历史面板整体消失、在途单元
 * 永远停在 running。这里重放事件日志，把在途单元归一 `interrupted` 并追加 `run-paused`
 * 事件（恢复后状态同样由事件承载），再物化 run.json 投影。
 *
 * 口径：
 *   - 旧 schema（无 run-created）不迁移、不解析；
 *   - 活运行一律跳过（租约由存活 PID 持有）；
 *   - 已收口/已暂停的运行只补写投影，不重复记恢复；
 *   - 未收到 unit-settled 的已启动单元归一 `interrupted`。
 */
export async function recoverInterruptedRuns(cwd: string, novelId: string): Promise<number> {
  const root = join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir)
  let entries: string[]
  try {
    entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && isPipelineRunId(entry.name)).map(entry => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('recover_list', root, error)
    return 0
  }
  let recovered = 0
  for (const runId of entries) {
    if (isRunLeaseLive(cwd, runId)) continue
    const events = await readEvents(cwd, runId)
    // 读事件期间运行可能刚起租约（resume 的 init 与恢复器并发）：落笔前再复核一次，
    // 避免把已接管的活运行改写成 paused(recovery)。
    if (isRunLeaseLive(cwd, runId)) continue
    // 崩溃进程的内核锁已自动释放，但 .start.lock 元数据可能残留。按 runId 与锁龄只回收
    // 陈旧/非法时间的元数据；releasePipelineStartLock 自身会先竞争内核锁再复核，因此即使
    // 另一进程刚取得同名新锁，也不会把它删除。PID 复用不参与锁存活性判定。
    const held = readPipelineStartLock(cwd)
    const heldAt = held ? Date.parse(held.at) : Number.NaN
    // 新鲜启动锁代表另一进程刚接管起跑/续跑：宽限窗内租约可能尚未写入，恢复器整体让位，
    // 不能在无 run-created 的启动窗口里 endRunLease 删掉随后写入的活租约。
    if (held?.runId === runId && Number.isFinite(heldAt) && heldAt <= Date.now()
      && Date.now() - heldAt < C().pipeline.runtime.startLockResumeGraceMs) continue
    if (held && held.runId === runId && (!Number.isFinite(heldAt) || Date.now() - heldAt >= C().pipeline.runtime.startLockResumeGraceMs)) {
      releasePipelineStartLock(cwd, runId)
    }
    const plan = await readPlanSnapshot(cwd, runId)
    const run = replayRun(events, runId, novelId, plan)
    if (!run) {
      // 旧 schema 或损坏事件：清残留租约后跳过
      endRunLease(cwd, runId)
      continue
    }
    const existing = await readRunSummary(cwd, runId)
    // 投影与事件重放可能不一致（恢复执行中崩溃、终态事件已落盘但摘要未写、旧版暂停投影）：
    // 事件是权威。只在「投影已存在且与重放状态一致」时才跳过恢复，否则重写投影。
    if (existing && isValidRun(existing) && existing.status === run.status && isTerminalRunStatus(run.status)) {
      endRunLease(cwd, runId)
      continue
    }
    // 事件终态行写失败：摘要已是终态而重放仍是 running/pending 时，摘要即最后落盘事实。
    // 重放已是 paused 的情况相反：暂停事件优先，陈旧终态投影必须被校正。
    if (existing && isValidRun(existing) && useTerminalSummaryFallback(cwd, runId, existing, run)) {
      endRunLease(cwd, runId)
      continue
    }
    // 变更阶段整体进启动锁临界区（abortPausedRun 同一纪律）：上面的读取/判定与落笔之间隔着
    // 多个 await，resume 路径可能已取得启动锁并起租约——锁互斥把「恢复器把已接管的活运行
    // 追写成 paused(recovery)/interrupted」的窗口闭合（事件是权威，错追加会让重放态软锁新起跑）。
    // 锁被占即跳过：另一进程正在起跑/续跑，这条运行归它收口。
    if (!acquirePipelineStartLock(cwd, runId)) continue
    try {
      if (isRunLeaseLive(cwd, runId)) continue
      if (isTerminalRunStatus(run.status)) {
        await writeRunSummary(cwd, run)
        endRunLease(cwd, runId)
        continue
      }
      if (run.status === 'paused') {
        if (!existing || !isValidRun(existing) || existing.status !== 'paused' || existing.pauseReason !== run.pauseReason) {
          await writeRunSummary(cwd, run)
        }
        endRunLease(cwd, runId)
        continue
      }
      // 在途未收口：有 unit-started、没有 unit-settled 的单元全部归一 interrupted。
      const interrupted = new Set<string>()
      for (const event of events) {
        if (event.type !== 'unit-started' || !event.unitKey || run.units[event.unitKey]) continue
        interrupted.add(event.unitKey)
      }
      let eventsPersisted = true
      for (const unitKey of interrupted) {
        const event: PipelineRunEvent = {
          at: new Date().toISOString(),
          type: 'unit-settled',
          runId,
          unitKey,
          payload: { status: 'interrupted', result: minimalUnitResult(runId, { at: '', type: 'unit-started', runId, unitKey }, 'interrupted', plan) },
        }
        if (!await appendEventStrict(cwd, event)) {
          eventsPersisted = false
          break
        }
        run.units[unitKey] = (event.payload as { result: PipelineUnitResult }).result
        await writeUnitShard(cwd, runId, run.units[unitKey])
      }
      if (!eventsPersisted) continue
      run.status = 'paused'
      run.pauseReason = 'recovery'
      run.pausedAt = new Date().toISOString()
      run.terminalReason = '上次运行未收口（进程退出）。已恢复为暂停记录，可继续执行。'
      const paused = await appendEventStrict(cwd, {
        at: new Date().toISOString(),
        type: 'run-paused',
        runId,
        payload: {
          reason: run.terminalReason,
          pauseReason: 'recovery',
          pausedAt: run.pausedAt,
          attempt: run.attempt,
          run: runEventSnapshot(run),
        },
      })
      if (!paused) continue
      await writeRunSummary(cwd, run)
      endRunLease(cwd, runId)
      recovered += 1
      writeLog('info', 'pipeline', `run_recovered runId=${runId} novel=${novelId} interrupted=${interrupted.size}`)
    } finally {
      releasePipelineStartLock(cwd, runId)
    }
  }
  return recovered
}

/** 关键字段轻量校验：运行历史列表与详情共用同一口径（损坏记录跳过，不拖垮整表）。
 *  归属判据 = 运行记录所在目录（<小说>/.inkmind/pipeline-runs），不看记录里的书号：导出→导入必然
 *  换新书号（书号解耦：目录=新随机 ID），以书号归属会让导入后的运行历史整组被忽略。 */
function isValidRun(run: unknown): run is PipelineRun {
  if (!run || typeof run !== 'object') return false
  const record = run as PipelineRun
  return typeof record.runId === 'string' && record.runId !== ''
    && record.schemaVersion === RUN_SCHEMA_VERSION
    && typeof record.status === 'string'
    && typeof record.startedAt === 'string'
    && (record.networkResumeFailures === undefined || isNonNegativeInteger(record.networkResumeFailures))
    && !!record.units && typeof record.units === 'object' && !Array.isArray(record.units)
}

/** 唯一的「终态摘要兜底」判据：终态事件写失败且重放仍是 running/pending、没有活租约。
 *  readRun / listRuns / 恢复器共用，避免暂停事件被陈旧终态投影覆盖或三条读路径漂移。 */
function useTerminalSummaryFallback(cwd: string, runId: string, summary: PipelineRun, replay: PipelineRun): boolean {
  return isTerminalRunStatus(summary.status)
    && !isTerminalRunStatus(replay.status)
    && replay.status !== 'paused'
    && !isRunLeaseLive(cwd, runId)
}

/** 轻量运行列表（剥离对话，按 startedAt 倒序，条数上限读 constants）。
 *  `limit` 可覆盖展示上限：启动恢复与暂停软锁必须看到全部暂停记录（暂停目录不参与修剪，
 *  只扫最新 30 条会让更早的 paused(network) 永远不被恢复、也让 hasPausedRun 漏判）。
 *  列举前先跑一次崩溃恢复：未收口的运行凭事件日志复原成可续跑记录，
 *  否则它在历史面板整体消失（没有 run.json 的目录会被静默跳过）。 */
export async function listRuns(cwd: string, novelId: string, options: { limit?: number } = {}): Promise<PipelineRun[]> {
  await recoverInterruptedRuns(cwd, novelId)
  const root = join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir)
  let entries: string[]
  try {
    entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && isPipelineRunId(entry.name)).map(entry => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('list_runs', root, error)
    return []
  }
  const runs = await Promise.all(entries.map(async runId => {
    try {
      const parsed = JSON.parse(await readFile(join(root, runId, 'run.json'), 'utf-8')) as PipelineRun
      if (!isValidRun(parsed)) return null
      // 书号归一为当前小说：导入换新书号后，运行记录仍属本小说目录（渲染层按 novelId 匹配运行）。
      // 事件是唯一权威：任何状态的陈旧投影（含终态投影覆盖暂停事件）都按重放校正。
      const events = await readEvents(cwd, runId)
      if (events.length > 0) {
        const replay = replayRun(events, runId, novelId, await readPlanSnapshot(cwd, runId))
        if (replay) {
          // 暂停/终态事件优先于任何陈旧投影；但「终态事件写失败、摘要已收口」是唯一的
          // 摘要兜底例外（与 readRun 同口径），不能把已落盘的 completed 倒退成 running。
          if (!useTerminalSummaryFallback(cwd, runId, parsed, replay)) {
            return stripRunConversations({ ...replay, novelId })
          }
        }
      }
      return stripRunConversations({ ...parsed, novelId })
    } catch {
      return null
    }
  }))
  const limit = options.limit ?? C().pipeline.runtime.runListLimit
  return runs
    .filter((run): run is PipelineRun => run !== null)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, limit)
}

/**
 * 单条运行详情：事件日志重放为权威；run.json 只在无事件或终态事件写失败时兜底。
 * 未收口的运行先经恢复器追加 run-paused(recovery)，使续跑来源不依赖列表调用过。
 */
export async function readRun(cwd: string, novelId: string, runId: string): Promise<PipelineRun | null> {
  const plan = await readPlanSnapshot(cwd, runId)
  let events = await readEvents(cwd, runId)
  let run = replayRun(events, runId, novelId, plan)
  if (!run) {
    // 投影兜底（事件被外部清掉/导入的投影-only 记录）；旧 schema 仍由 isValidRun 拒绝
    const summary = await readValidSummary(cwd, novelId, runId)
    if (!summary) return null
    return stripRunConversations(seedPendingUnits({ ...summary, novelId, units: await readAllUnitShards(cwd, runId) }, plan))
  }
  if (!isTerminalRunStatus(run.status) && run.status !== 'paused' && !isRunLeaseLive(cwd, runId)) {
    // 终态事件写盘失败（appendEvent 只留痕不中断）时，run.json 可能已是终态而事件重放仍停在
    // running。此时以已落盘的终态摘要为准，避免恢复器把「已经完成」误判成崩溃残留再改成 paused。
    const summary = await readValidSummary(cwd, novelId, runId)
    if (summary && useTerminalSummaryFallback(cwd, runId, summary, run)) {
      return stripRunConversations({ ...summary, novelId, units: await readAllUnitShards(cwd, runId) })
    }
    await recoverInterruptedRuns(cwd, novelId)
    events = await readEvents(cwd, runId)
    run = replayRun(events, runId, novelId, plan) ?? run
  }
  return stripRunConversations(seedPendingUnits({ ...run, novelId }, plan))
}

/**
 * 单单元视图：只读目标单元分片（不把整轮全部对话过桥）。
 * 返回的 run.units 只含该单元，供面板显示上下文；整轮视图用 readRun。
 */
export async function readRunUnit(cwd: string, novelId: string, runId: string, unitKey: string): Promise<{ run: PipelineRun; unit: PipelineUnitResult | null } | null> {
  // 以事件重放为权威（暂停/终态的陈旧投影不得冒充单元状态），单元内容仍只读目标分片
  const authoritative = await readRun(cwd, novelId, runId)
  if (!authoritative) return null
  const authoritativeStatus = authoritative.units[unitKey]?.status
  // unit-reset 后事件权威态是 pending/running（或尚未结算），残留旧分片不得把 completed 带回来。
  const unit = authoritativeStatus === undefined || authoritativeStatus === 'pending' || authoritativeStatus === 'running'
    ? null
    : await readUnitShard(cwd, runId, unitKey)
  const current = unit?.status === authoritativeStatus ? unit : null
  return {
    run: {
      ...authoritative,
      units: current
        ? { [current.key]: current }
        : authoritativeStatus ? { [unitKey]: authoritative.units[unitKey]! } : {},
    },
    unit: current,
  }
}

/** 摘要读取 + 崩溃恢复（两个详情入口共用：恢复语义只此一处） */
async function readValidSummary(cwd: string, novelId: string, runId: string): Promise<PipelineRun | null> {
  let summary = await readRunSummary(cwd, runId)
  if (!summary || !isValidRun(summary)) {
    await recoverInterruptedRuns(cwd, novelId)
    summary = await readRunSummary(cwd, runId)
  }
  return summary && isValidRun(summary) ? summary : null
}

/** 列表/详情载荷瘦身：对话按单元分片存放，整轮视图恒不带（避免一次 IPC 拖垮渲染进程；
 *  单元详情经 readRunUnit 单读目标分片）。 */
export function stripRunConversations(run: PipelineRun): PipelineRun {
  const units: Record<string, PipelineUnitResult> = {}
  for (const [key, result] of Object.entries(run.units)) {
    const { conversation: _conversation, ...rest } = result
    units[key] = rest
  }
  return { ...run, units }
}

/** 保留策略：按目录 mtime 保留最新 runRetentionLimit 轮，其余整目录删除。
 *  存活租约（CLI 与桌面端可并存于同一工作空间）一律跳过：删掉活运行的目录会连
 *  lease/events/已写分片一起丢失，随后 listRuns 还会把这条活运行当崩溃残留改写。 */
export async function pruneRunDirs(cwd: string): Promise<void> {
  const root = join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir)
  let entries: Array<{ name: string; mtimeMs: number }>
  try {
    const listed = await readdir(root, { withFileTypes: true })
    const stamps = await Promise.all(
      listed.filter(entry => entry.isDirectory() && isPipelineRunId(entry.name)).map(async entry => ({
        name: entry.name,
        mtimeMs: await stat(join(root, entry.name)).then(info => info.mtimeMs, () => 0),
      })),
    )
    entries = stamps
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logIoFailure('prune_runs', root, error)
    return
  }
  const { runRetentionLimit } = C().pipeline.runtime
  if (entries.length <= runRetentionLimit) return
  // 最旧优先删除；活运行跳过（保留数因此可能短暂超过上限，等它收口后的下一次 prune 收敛）
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let remaining = entries.length - runRetentionLimit
  for (const entry of entries) {
    if (remaining <= 0) break
    if (isRunLeaseLive(cwd, entry.name)) continue
    const summary = await readRunSummary(cwd, entry.name)
    const valid = summary && isValidRun(summary) ? summary : null
    if (valid?.status === 'paused') continue
    if (!valid || !isTerminalRunStatus(valid.status)) {
      // 无摘要（崩溃在 run.json 落盘前）或摘要停在 running/pending：事件日志仍可恢复，
      // 不得当普通旧记录删掉。仅「连事件日志都没有」的空壳目录才允许按容量清理。
      let hasEvents = false
      try {
        hasEvents = (await stat(join(root, entry.name, 'events.jsonl'))).isFile()
      } catch { /* 事件日志不存在：按空壳目录处理 */ }
      if (hasEvents || valid) continue
    }
    await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined)
    remaining -= 1
  }
}

/** 是否存在暂停中的运行（小说级软锁：先继续或中止才能启动新运行）。
 *  以事件重放为准：run.json 停在 paused 但事件已恢复/收口时不得继续锁住启动。 */
export async function hasPausedRun(cwd: string, novelId: string): Promise<boolean> {
  const runs = await listRuns(cwd, novelId, { limit: Number.POSITIVE_INFINITY })
  for (const run of runs) {
    if (run.status !== 'paused') continue
    const replay = await readRun(cwd, novelId, run.runId)
    if (replay?.status === 'paused') return true
  }
  return false
}

/** 中止一条暂停中的运行（无活动引擎时由 IPC 调用）。 */
export async function abortPausedRun(cwd: string, novelId: string, runId: string): Promise<boolean> {
  // 启动锁内完成「租约判定 → run-aborted 落盘」临界区：resume 路径同样必须先取得启动锁
  // （command-bus.resumePipeline），锁互斥把「检查租约与追加事件之间被另一进程恢复插入」的
  // TOCTOU 窗口闭合——否则迟到的 run-aborted 会落在 run-resumed 之后，重放态与实跑相悖。
  // 锁被占即放弃中止：另一进程正在起跑/续跑，活运行交给它的引擎收口（调用方回退到投递中止意图）。
  if (!acquirePipelineStartLock(cwd, runId)) return false
  try {
    // 另一进程可能刚恢复这条运行、尚未追加 run-resumed（事件排队）：以租约为准，活运行交给引擎收口。
    // 不加这道判定会写入一条迟到的 run-aborted，而运行进程继续跑到 run-finished，中止被静默忽略。
    if (isRunLeaseLive(cwd, runId)) return false
    const run = await readRun(cwd, novelId, runId)
    if (!run || run.status !== 'paused') return false
    run.status = 'aborted'
    run.finishedAt = new Date().toISOString()
    run.pauseReason = undefined
    run.pausedAt = undefined
    run.retryAt = undefined
    run.terminalReason = '用户中止'
    await flushUnitShards()
    // 事件是权威：先追加并冲刷 run-aborted，再写投影。反序时进程在两步之间被杀，
    // 摘要显示 aborted、事件重放仍是 paused（列表与详情互相矛盾，且暂停软锁继续锁住新运行）。
    const persisted = await appendEventStrict(cwd, { at: new Date().toISOString(), type: 'run-aborted', runId, payload: { reason: run.terminalReason } })
    if (!persisted) return false
    await flushEvents()
    await writeRunSummary(cwd, run)
    endRunLease(cwd, runId)
    return true
  } finally {
    releasePipelineStartLock(cwd, runId)
  }
}

/** 新运行 ID（时间戳 + 随机后缀：排序友好且同毫秒不撞）。 */
export function newRunId(): string {
  return `pipeline-run-${Date.now()}-${randomUUID().slice(0, 8)}`
}

/** 网络自动恢复失败重排：把暂停运行的磁盘 retryAt 对齐到实际重排档位。
 *  进程内引擎与启动期扫描共用（scheduleAutoResume / startup-auto-resume 的失败重排）：
 *  finish 落盘的 retryAt 承诺的是当时档位，失败重排后真实定时器已推进——不对齐会让
 *  面板显示的下一次重试恒早于真实定时器，启动扫描也会把旧档位当成唯一事实。
 *  新档位必须由 run-paused 事件承载：readRun/listRuns 对 paused 运行一律事件重放并
 *  优先于 run.json（finish 落盘的是旧档位时间），只写投影的 retryAt 对一切读路径
 *  不可见，到点守卫（resumeNetworkRun 的 expectedRetryAt 复核）会拿旧档位比较而静默
 *  放弃恢复。先事件后投影（abortPausedRun 同一纪律）：两步之间被杀时重放态不落后于投影。
 *  写入走启动锁临界区（abortPausedRun 同一纪律）；锁被占说明另一进程正在续跑/收口
 *  这条运行、或锁内状态漂移，返回 false（调用方放弃重排与对齐）。 */
export async function alignPausedRunRetryAt(
  cwd: string,
  novelId: string,
  runId: string,
  attempt: number,
  retryAt: string | undefined,
  failures?: number,
): Promise<boolean> {
  if (!acquirePipelineStartLock(cwd, runId)) return false
  try {
    const run = await readRun(cwd, novelId, runId)
    if (!run || run.status !== 'paused' || run.pauseReason !== 'network' || run.attempt !== attempt) return false
    const nextFailures = failures ?? run.networkResumeFailures ?? 0
    if (!isNonNegativeInteger(nextFailures)) return false
    const aligned: PipelineRun = { ...run, retryAt, networkResumeFailures: nextFailures }
    const persisted = await appendEventStrict(cwd, {
      at: new Date().toISOString(),
      type: 'run-paused',
      runId,
      // 不带 reason：重放只在载荷带 reason 时改写 lastError，对齐不改历史错误
      payload: {
        pauseReason: run.pauseReason,
        pausedAt: run.pausedAt,
        retryAt,
        networkResumeFailures: nextFailures,
        attempt,
        run: runEventSnapshot(aligned),
      },
    })
    if (!persisted) return false
    await flushEvents()
    await writeRunSummary(cwd, aligned)
    return true
  } finally {
    releasePipelineStartLock(cwd, runId)
  }
}