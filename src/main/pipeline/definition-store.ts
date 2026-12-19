// 流水线定义存储（区块树形态的 CRUD 与校验单一实现）
//
// 形态真源见仓库根 AGENTS.md §3.5：工作空间 .inkmind/pipelines/<id>.json 只存区块树，
// 不存任何运行期形态（旧 stages / repeat / maxAttempts / verification 一律不接受）。
// 校验分两层：
//   1. 同步校验（形态 / 长度 / 枚举 / 路径）：磁盘读取、IPC 入口、模板保存共用同一函数；
//   2. 异步校验（代理成员资格与作用域）：内置代理 ∪ 自定义注册表，且作用域必须是 novel/both。
// 运行期不再重复校验定义（编译期 compilePlan 承担编排语义的硬校验）。
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import type {
  PipelineBlock,
  PipelineDefinition,
  PipelineGroupBlock,
  PipelineLoopBlock,
  PipelineRunParams,
  PipelineTaskBlock,
  PipelineUnitPlanSet,
  PipelineWorkSetSelect,
  PipelineWorkSetSource,
} from '../../shared/types/pipeline.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { agentLabels } from '../../shared/types/agent.js'
import { assertUniqueBlockIds, blockTreeDepth, normalizeDeclaredPathTemplate } from '../../shared/pipeline/plan.js'
import { writeJson } from '../fs/json-ops.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import { defaultScopeFor, effectiveScopes } from '../fs/agent-config.js'
import { writeLog } from '../logger.js'
import { safeIdPattern, requireString } from '../ipc/validation.js'
import { validateAuthoringConfig } from './authoring-config.js'

/** 持续创作没有启动前可静态展开的单元树：首次计划为空，实际单元由 planner 按代次生成。
 *  PLAN 预览额外给说明性 warning，避免把空计划或静态区块树误读成实际执行清单。 */
export function createAuthoringPlan(explanatory = false): PipelineUnitPlanSet {
  return {
    units: [],
    edges: [],
    warnings: explanatory
      ? [{ blockPath: [], message: '持续创作的实际执行单元由规划器按代次动态生成；当前空计划与零预估不代表静态区块树会执行。' }]
      : [],
    estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] },
  }
}

/** 动态创作绕过静态编译器时仍保留运行输入边界（与 compilePlan 同口径）。 */
export function assertPipelineRunInput(params: PipelineRunParams): void {
  if (params.input !== undefined
    && (typeof params.input !== 'string' || params.input.length > C().pipeline.inputMaxLength || params.input.includes('\0'))) {
    throw new Error('任务输入无效')
  }
}

/** 严格口径（流水线定义与模板同款）：所有枚举字段显式校验，缺省即缺省不做兜底猜测。 */
function enumOf<T extends string>(value: unknown, table: Record<T, true>, message: string): T {
  if (typeof value === 'string' && Object.hasOwn(table, value)) return value as T
  throw new Error(message)
}

const GROUP_MODES = { sequence: true, parallel: true } as const
const TASK_MODES = { write: true, readonly: true } as const
const ONLY_MODES = { all: true, missing: true, unsatisfied: true } as const
const CHAPTER_SOURCES = { outline: true, body: true } as const

function requireBlockId(value: unknown, message = '区块 ID 无效'): string {
  const id = requireString(value, message, C().pipeline.blockIdMaxLength)
  if (!compiledRegex(C().validation.blockIdPattern).test(id)) throw new Error(message)
  return id
}

/** 形态守卫：区块与各条目一律必须是非数组对象（错误文案由调用方注入，七处校验共用同一判定）。 */
function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message)
  return value as Record<string, unknown>
}

/** 启用标记：缺省即启用；显式给出时必须是布尔值（任务 / 循环 / 分组三种区块同口径）。 */
function requireEnabledFlag(record: Record<string, unknown>): boolean | undefined {
  if (record.enabled === undefined) return undefined
  if (typeof record.enabled !== 'boolean') throw new Error('启用标记无效')
  return record.enabled
}

/** 代理格式校验（同步入口）：内置 labels 键集 ∪ 自定义 id 形态；成员资格由异步入口裁决。 */
function requireAgentId(value: unknown, message: string): string {
  const agentId = requireString(value, message, C().pipeline.agentIdMaxLength)
  if (!Object.hasOwn(agentLabels(), agentId) && !compiledRegex(C().customAgent.idPattern).test(agentId)) throw new Error(message)
  return agentId
}

function requirePathValue(value: unknown, message: string, maxLength: number): string {
  // 与编译期同一把尺：不做静默 trim（首尾空白按非法路径拒绝），占位符白名单与规范化路径也一致
  if (typeof value === 'string' && value !== value.trim()) throw new Error(`${message}：不得包含首尾空白`)
  const path = requireString(value, message, maxLength)
  const normalized = normalizeDeclaredPathTemplate(path, message)
  // 配置目录黑名单：产物/输入/清单都不允许指向 .inkmind（编译期后的读盘与修复摘录会绕过词法校验）
  if (normalized.split('/').some(isInkmindPathSegment)) throw new Error(`${message}：不得指向工作空间配置目录`)
  return normalized
}

/** 工作项文件匹配式（glob）：允许 * / ? 通配符，但仍拒绝绝对路径、上溯、空段、点段、冒号与段尾点/空格。 */
function requireGlobPattern(value: unknown, message: string, maxLength: number): string {
  if (typeof value === 'string' && value !== value.trim()) throw new Error(`${message}：不得包含首尾空白`)
  const pattern = requireString(value, message, maxLength)
  const posix = pattern.replace(/\\/g, '/')
  const segments = posix.split('/')
  if (posix.startsWith('/') || posix.includes(':') || segments.some(segment => segment === '' || segment === '.' || segment === '..' || /[ .]$/.test(segment))) {
    throw new Error(message)
  }
  return pattern
}

function requireNonNegativeInt(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(message)
  return value
}

// ── 声明式产出校验 ─────────────────────────────────────────────────

function validateWrites(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.length > C().pipeline.writesMaxLength) throw new Error('输出声明无效')
  return value.map(path => requirePathValue(path, '输出声明路径无效', C().pipeline.pathMaxLength))
}

// ── 区块校验 ───────────────────────────────────────────────────────

function validateTask(raw: unknown): PipelineTaskBlock {
  const record = requireRecord(raw, '任务区块无效')
  const enabled = requireEnabledFlag(record)
  const mode = record.mode === undefined ? undefined : enumOf(record.mode, TASK_MODES, '任务执行模式无效')
  // 只读任务的 writes 整体不参与执行与路径校验，保存/读盘与编译器保持同一忽略语义。
  const writes = mode === 'readonly' ? undefined : validateWrites(record.writes)
  return {
    kind: 'task',
    id: requireBlockId(record.id, '任务区块 ID 无效'),
    goal: requireString(record.goal, '任务目标无效', C().pipeline.instructionMaxLength),
    agentId: requireAgentId(record.agentId, '任务区块代理无效'),
    ...(writes ? { writes } : {}),
    ...(mode ? { mode } : {}),
    ...(enabled === false ? { enabled: false } : {}),
  }
}

function validateSource(raw: unknown): PipelineWorkSetSource {
  const record = requireRecord(raw, '工作项来源无效')
  const kind = enumOf(record.kind, { chapters: true, scripts: true, volumes: true, files: true, manifest: true, catalog: true, items: true } as const, '工作项来源无效')
  if (kind === 'chapters') return { kind, from: enumOf(record.from, CHAPTER_SOURCES, '工作项来源无效') }
  if (kind === 'scripts') return { kind, from: enumOf(record.from, CHAPTER_SOURCES, '工作项来源无效') }
  if (kind === 'volumes') return { kind }
  if (kind === 'files') {
    // match 是 glob 模式（允许 * / ? 等通配符），只做相对模式词法围栏，不套路径模板归一
    const match = requireGlobPattern(record.match, '工作项来源匹配式无效', C().pipeline.pathMaxLength)
    return { kind, baseDir: requirePathValue(record.baseDir, '工作项来源目录无效', C().pipeline.pathMaxLength), match }
  }
  if (kind === 'manifest') return { kind, file: requirePathValue(record.file, '工作项来源清单无效', C().pipeline.pathMaxLength) }
  if (kind === 'catalog') return { kind, key: requireString(record.key, '工作项来源键无效', C().pipeline.pathMaxLength) }
  if (!Array.isArray(record.items) || record.items.length === 0 || record.items.length > C().pipeline.itemsMaxLength) throw new Error('工作项来源无效')
  return { kind, items: record.items.map(item => requireString(item, '工作项来源无效', C().pipeline.pathMaxLength)) }
}

function validateSelect(raw: unknown): PipelineWorkSetSelect | undefined {
  if (raw === undefined) return undefined
  const record = requireRecord(raw, '循环范围无效')
  const out: PipelineWorkSetSelect = {}
  if (record.limit !== undefined) out.limit = requireNonNegativeInt(record.limit, '循环范围上限无效')
  if (record.from !== undefined) {
    if (!Number.isInteger(record.from) || (record.from as number) < 1) throw new Error('循环范围起点无效')
    out.from = record.from as number
  }
  if (record.only !== undefined) out.only = enumOf(record.only, ONLY_MODES, '循环范围模式无效')
  return out
}

function validateChildren(raw: unknown): PipelineBlock[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > C().pipeline.blocksMaxLength) throw new Error('区块子级无效')
  return raw.map(validateBlock)
}

function validateLoop(raw: unknown): PipelineLoopBlock {
  const record = requireRecord(raw, '循环区块无效')
  const enabled = requireEnabledFlag(record)
  const select = validateSelect(record.select)
  const concurrency = record.concurrency === undefined ? undefined : requireNonNegativeInt(record.concurrency, '循环并发无效')
  return {
    kind: 'loop',
    id: requireBlockId(record.id, '循环区块 ID 无效'),
    source: validateSource(record.source),
    ...(select ? { select } : {}),
    ...(concurrency === undefined ? {} : { concurrency }),
    children: validateChildren(record.children),
    ...(enabled === false ? { enabled: false } : {}),
  }
}

function validateGroup(raw: unknown): PipelineGroupBlock {
  const record = requireRecord(raw, '分组区块无效')
  const enabled = requireEnabledFlag(record)
  return {
    kind: 'group',
    id: requireBlockId(record.id, '分组区块 ID 无效'),
    mode: enumOf(record.mode, GROUP_MODES, '分组模式无效'),
    children: validateChildren(record.children),
    ...(enabled === false ? { enabled: false } : {}),
  }
}

function validateBlock(raw: unknown): PipelineBlock {
  const record = requireRecord(raw, '区块无效')
  if (record.kind === 'task') return validateTask(raw)
  if (record.kind === 'loop') return validateLoop(raw)
  if (record.kind === 'group') return validateGroup(raw)
  throw new Error('区块形态无效')
}

/**
 * 区块树校验（单一实现：流水线定义、IPC 入口、模板保存、磁盘读取共用）。
 * 规模/深度/ID 唯一性在此硬校验；依赖与环检测由编译器承担（编排语义的唯一真源）。
 *
 * 空区块树（allowEmpty）是合法的「还没编排」的编辑中间态：流水线与模板都允许——
 * 流水线从零编排（面板「新建流水线」建出空树再逐块添加）与空白骨架模板都依赖这一形态。
 * 空树跑不出任何单元，运行期由编译器以「流水线没有启用的区块」硬拒绝（compilePlan）。
 */
export function validatePipelineBlocks(value: unknown, options: { allowEmpty?: boolean } = {}): PipelineBlock[] {
  if (!Array.isArray(value)) throw new Error('区块参数无效')
  if (value.length === 0) {
    if (options.allowEmpty) return []
    throw new Error('流水线至少需要一个区块')
  }
  if (value.length > C().pipeline.blocksMaxLength) throw new Error(`区块数量不能超过 ${C().pipeline.blocksMaxLength}`)
  const blocks = value.map(validateBlock)
  assertUniqueBlockIds(blocks)
  const depth = blockTreeDepth(blocks)
  if (depth > C().pipeline.blockMaxDepth) throw new Error(`区块树深度 ${depth} 超过上限 ${C().pipeline.blockMaxDepth}`)
  return blocks
}

/** 代理成员资格与作用域裁决（IPC 创建/更新、模板保存与每次运行启动共用）：
 *  内置 labels 键集 ∪ 自定义代理注册表完成成员资格校验，作用域必须 novel/both。 */
export async function assertBlockAgentsRegistered(inkmindDir: string, blocks: readonly PipelineBlock[]): Promise<void> {
  const labels = agentLabels()
  const [customAgents, builtinScopes] = await Promise.all([listCustomAgents(inkmindDir), effectiveScopes(inkmindDir)])
  const customById = new Map(customAgents.map(agent => [agent.id, agent]))
  for (const task of collectTasksOf(blocks)) {
    const agentId = task.agentId
    let scope = builtinScopes[agentId] ?? defaultScopeFor(agentId)
    if (!Object.hasOwn(labels, agentId)) {
      const custom = customById.get(agentId)
      if (!custom) {
        writeLog('warn', 'pipeline', `block_agent_rejected reason=unregistered agent=${agentId}`)
        throw new Error(`区块代理无效: ${agentId}`)
      }
      scope = custom.scope ?? 'novel'
    }
    if (scope !== 'novel' && scope !== 'both') {
      writeLog('warn', 'pipeline', `block_agent_rejected reason=scope agent=${agentId} scope=${scope}`)
      throw new Error(`区块代理不可用于流水线: ${agentId}`)
    }
  }
}

function collectTasksOf(blocks: readonly PipelineBlock[]): PipelineTaskBlock[] {
  const out: PipelineTaskBlock[] = []
  const walk = (nodes: readonly PipelineBlock[]): void => {
    for (const node of nodes) {
      if (node.kind === 'task') out.push(node)
      else walk(node.children)
    }
  }
  walk(blocks)
  return out
}

// ── 存储 ────────────────────────────────────────────────────────────

export function getPipelinesDir(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.pipelinesDir)
}

function isSafePipelineId(value: unknown): value is string {
  return typeof value === 'string' && safeIdPattern().test(value)
}

function validateDescription(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > C().pipeline.descriptionMaxLength || value.includes('\0')) throw new Error('流水线描述无效')
  return value
}

function parseRecord(raw: unknown, novelId: string, fileHint?: string): PipelineDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[definition-store] 流水线记录结构无效（非对象），已忽略${fileHint ? `: ${fileHint}` : ''}`)
    return null
  }
  const record = raw as Partial<PipelineDefinition>
  // 归属判据 = 定义文件所在目录（<小说>/.inkmind/pipelines），不看记录里的书号：导出→导入必然换新书号
  // （书号解耦：目录=新随机 ID），以书号归属会让导入后的流水线定义整组被忽略。下方的 novelId 一律
  // 归一为当前小说，同一目录的旧书号记录照常读出。
  const expectedId = fileHint ? basename(fileHint).replace(/\.json$/, '') : undefined
  if (!isSafePipelineId(record.id) || (expectedId !== undefined && record.id !== expectedId) || typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') {
    console.warn(`[definition-store] 流水线记录关键字段无效（id/文件名/时间戳），已忽略${fileHint ? `: ${fileHint}` : ''}`)
    return null
  }
  try {
    const blocks = validatePipelineBlocks(record.blocks, { allowEmpty: true })
    const authoring = validateAuthoringConfig(record.authoring, blocks)
    return {
      id: record.id,
      novelId,
      name: requireString(record.name, '流水线名称无效', C().pipeline.nameMaxLength),
      description: validateDescription(record.description),
      blocks,
      ...(authoring ? { authoring } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  } catch (error) {
    console.warn(`[definition-store] 流水线记录字段校验失败，已忽略${fileHint ? `: ${fileHint}` : ''}:`, error)
    return null
  }
}

export async function listPipelines(cwd: string, novelId: string): Promise<PipelineDefinition[]> {
  const dir = getPipelinesDir(cwd)
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (error) {
    // 目录尚未创建（ENOENT）是常态：静默返回空列表；其余故障留痕便于排查
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[definition-store] 流水线目录读取失败（按空列表处理）: ${dir}`, error)
    return []
  }
  const parsed = await Promise.all(files.map(async (file): Promise<PipelineDefinition | null> => {
    if (!file.endsWith('.json')) return null
    try {
      return parseRecord(JSON.parse(await readFile(join(dir, file), 'utf-8')), novelId, join(dir, file))
    } catch (error) {
      console.warn(`[definition-store] 流水线文件读取/解析失败，已跳过: ${join(dir, file)}`, error)
      return null
    }
  }))
  return parsed
    .filter((record): record is PipelineDefinition => record !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function getPipeline(cwd: string, novelId: string, pipelineId: string): Promise<PipelineDefinition | null> {
  if (!isSafePipelineId(pipelineId)) throw new Error('流水线 ID 无效')
  try {
    return parseRecord(JSON.parse(await readFile(join(getPipelinesDir(cwd), `${pipelineId}.json`), 'utf-8')), novelId, `${pipelineId}.json`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[definition-store] 流水线读取失败: novelId=${novelId} pipelineId=${pipelineId}`, error)
    return null
  }
}

/** 按 pipelineId 的更新串行队列：update/delete 均为读-改-写，并发会丢写入或复活已删文件。 */
const updateQueues = new Map<string, Promise<unknown>>()

function withUpdateLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = updateQueues.get(key) ?? Promise.resolve()
  const result = previous.then(task)
  const tracked = result.catch(() => undefined)
  updateQueues.set(key, tracked)
  void tracked.then(() => {
    if (updateQueues.get(key) === tracked) updateQueues.delete(key)
  })
  return result
}

export async function createPipeline(
  cwd: string,
  input: { novelId: string; name: string; description?: string; blocks: unknown; authoring?: unknown },
): Promise<PipelineDefinition> {
  const dir = getPipelinesDir(cwd)
  await mkdir(dir, { recursive: true })
  const now = new Date().toISOString()
  const blocks = validatePipelineBlocks(input.blocks, { allowEmpty: true })
  const authoring = validateAuthoringConfig(input.authoring, blocks)
  const definition: PipelineDefinition = {
    id: randomUUID(),
    // novelId 是工作空间目录名（可为任意普通目录名，含中文），上限走目录名口径；
    // 不得复用 novelNameMaxLength（那是展示名上限，调小会误拒合法 ID）
    novelId: requireString(input.novelId, '小说 ID 无效', C().validation.novelIdMaxLength),
    name: requireString(input.name, '流水线名称无效', C().pipeline.nameMaxLength),
    description: validateDescription(input.description),
    blocks,
    ...(authoring ? { authoring } : {}),
    createdAt: now,
    updatedAt: now,
  }
  await writeJson(join(dir, `${definition.id}.json`), definition)
  return definition
}

export async function updatePipeline(
  cwd: string,
  input: { novelId: string; pipelineId: string; name?: string; description?: string; blocks?: unknown; authoring?: unknown },
): Promise<PipelineDefinition> {
  return withUpdateLock(String(input.pipelineId), async () => {
    const existing = await getPipeline(cwd, input.novelId, input.pipelineId)
    if (!existing) throw new Error('流水线不存在')
    const blocks = input.blocks === undefined ? existing.blocks : validatePipelineBlocks(input.blocks, { allowEmpty: true })
    // 未传配置表示保留；显式 null 仍交给同一校验器拒绝。区块变化时用新树复验旧配置，杜绝悬空引用。
    const authoring = validateAuthoringConfig(input.authoring === undefined ? existing.authoring : input.authoring, blocks)
    const updated: PipelineDefinition = {
      ...existing,
      name: input.name === undefined ? existing.name : requireString(input.name, '流水线名称无效', C().pipeline.nameMaxLength),
      description: input.description === undefined ? existing.description : validateDescription(input.description),
      blocks,
      ...(authoring ? { authoring } : {}),
      updatedAt: new Date().toISOString(),
    }
    await writeJson(join(getPipelinesDir(cwd), `${input.pipelineId}.json`), updated)
    return updated
  })
}

export async function deletePipeline(cwd: string, novelId: string, pipelineId: string): Promise<boolean> {
  return withUpdateLock(pipelineId, async () => {
    // 路径穿越式 ID 由 getPipeline 首行的 isSafePipelineId 在任何 rm 之前拒绝
    const existing = await getPipeline(cwd, novelId, pipelineId)
    if (!existing) return false
    try {
      await rm(join(getPipelinesDir(cwd), `${pipelineId}.json`), { force: true })
      return true
    } catch (error) {
      console.warn(`[definition-store] 流水线删除失败: novelId=${novelId} pipelineId=${pipelineId}`, error)
      return false
    }
  })
}