// 代理配置（.inkmind/agents/ 全量文件，工作空间即真源）
//
// 架构（出厂数据经 workspace-seed.ts 一次性种子进工作空间）：
// - 工具绑定 tool-bindings.json / 技能绑定 skill-bindings.json / 作用域矩阵 scope-matrix.json
//   为全量文件，用户可直接修改；运行时读工作空间副本，不再与捆绑做差量合并；
// - 带默认值的设置项（含目录映射 directory-mapping.json）：文件缺失/损坏自动恢复出厂默认
//   （启动时由 workspace-repair 备份损坏原件并从捆绑恢复落盘；本模块的读取时回退是第二道防线，
//   覆盖修复尚未跑完的窗口期）；
//   删除整个 .inkmind 目录则种子标记消失，下次启动全量重种子（workspace-seed，与技能同机制）；
// - 「恢复默认」= 从捆绑重种子（workspace-seed.reseedAgentConfig）。
//
// 文件读写权限不在本层：所有代理的文件可达范围由会话 cwd 决定（小说目录或工作空间根），
// 加上用户本轮选择的外部只读票据，故本模块不持有也不读取任何路径矩阵。
import { join } from 'node:path'
import { copyFile, readFile } from 'node:fs/promises'
import { readJson, writeJson } from './json-ops.js'
import { describeError } from '../../shared/error-text.js'
import { readBundledToolBindings, readBundledSkillBindings, readBundledDisabledSkills, readBundledDirectoryMapping, readBundledScopeMatrix, type DirectoryMapping } from './builtin-defaults.js'
import { C } from '../../shared/app-config.js'
import { agentIds, isAgentScope, type AgentId, type AgentScope } from '../../shared/types/agent.js'
import { agentDomainOf, domainMatchesKind } from '../../shared/work-kind.js'
import { writeLog } from '../logger.js'

/** 工具绑定表：代理 id → 勾选的绑定项（精确工具名或 `mcp__<服务器>__*` 通配） */
export type ToolBindingMatrix = Record<string, string[]>

function agentFilePath(inkmindDir: string, fileName: string): string {
  return join(inkmindDir, C().paths.agentDir, fileName)
}

// ── 条目归一（畸形条目剔除，手工改坏的文件不得让消费方抛英文 TypeError）────
// 顶层形状守卫统一在各 effective* 读取入口（缺失/非对象/数组一律回退出厂并留痕），
// 归一函数只处理「已是对象」的段内条目级畸形

function normalizeStringArrayMap(section: Record<string, unknown>): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [agentId, value] of Object.entries(section)) {
    if (!Array.isArray(value)) continue
    // defineProperty 兼容 __proto__/constructor 等键，避免原型改写或静默丢条目
    Object.defineProperty(result, agentId, { value: toStringArray(value), enumerable: true, writable: true, configurable: true })
  }
  return result
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 顶层形状守卫：合法 JSON 对象（排除 null/数组/标量）——各矩阵读回后进入归一器的唯一前提 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ── 生效读取（工作空间真源；缺失/损坏自动恢复出厂默认，与技能种子同口径）────

/** 绑定矩阵读取单一实现（工具绑定 / 技能绑定两域共用）：合法 JSON 对象且 bindings 为对象 → 归一；
 *  缺失/损坏 → 留痕并回退出厂。general 行的处置按域分立：
 *  - 工具绑定：general 与其余内置代理同表逐项维护（绑定表是工具能力的唯一真源，无豁免旁路），
 *    文件里的 general 行原样保留，删它等于把通用代理削成零工具；
 *  - 技能绑定：general 走已安装技能全集豁免（skills-manager 的 general 分支），文件里出现
 *    general 行按普通代理处理并在归一器剔除，避免与豁免口径双写漂移。 */
async function readBindingsMatrix(
  inkmindDir: string,
  fileName: string,
  label: string,
  readBundled: () => Promise<Record<string, string[]>>,
  stripGeneralRow: boolean,
): Promise<Record<string, string[]>> {
  const file = await readJson<{ bindings?: unknown } | null>(agentFilePath(inkmindDir, fileName), null)
  const bindings = file?.bindings
  if (!isPlainObject(bindings)) {
    console.warn(`[agent-config] 工作空间${label}缺失/损坏，自动恢复出厂默认:`, fileName)
    return readBundled()
  }
  const normalized = normalizeStringArrayMap(bindings)
  if (stripGeneralRow) for (const generalId of ['novel-general', 'screenplay-general', 'global']) delete normalized[generalId]
  return normalized
}

/** 读-改-写路径的严格读取：缺失返回 undefined；损坏保留 .bak 备份并抛错拒绝覆盖
 *  （宽容易把损坏文件折成出厂默认再整档覆写，未提交的既有用户配置会被静默抹掉） */
async function readJsonStrictForWrite(filePath: string, label: string): Promise<unknown> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${label}读取失败，拒绝覆盖：${describeError(error)}`)
  }
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    await copyFile(filePath, `${filePath}.bak`).catch(() => undefined)
    throw new Error(`${label}文件损坏，已保留备份并拒绝覆盖：${describeError(error)}`)
  }
}

/** 严格读取工具绑定表（写路径专用）：仅在文件缺失时回退出厂默认；损坏/形态无效拒绝整档覆盖 */
async function readToolBindingsStrict(inkmindDir: string): Promise<ToolBindingMatrix> {
  const filePath = agentFilePath(inkmindDir, C().paths.toolBindingsFile)
  const parsed = await readJsonStrictForWrite(filePath, '工作空间工具绑定')
  if (parsed === undefined) return readBundledToolBindings()
  if (!isPlainObject(parsed) || !isPlainObject((parsed as { bindings?: unknown }).bindings)) {
    throw new Error('工作空间工具绑定文件形态无效（须含 bindings 对象），拒绝覆盖')
  }
  const bindings = (parsed as { bindings: Record<string, unknown> }).bindings
  for (const [agentId, value] of Object.entries(bindings)) {
    if (!Array.isArray(value)) throw new Error(`工作空间工具绑定文件含无效条目（${agentId}），拒绝覆盖`)
  }
  return normalizeStringArrayMap(bindings)
}

/** 生效工具绑定 = 工作空间 tool-bindings.json 的 bindings 键（缺失/损坏自动恢复出厂默认）。
 *  general 行是合法的出厂条目（通用代理与其余内置代理同表维护），读取时原样保留。
 *  strict=true 供读-改-写路径使用：仅缺失回退出厂，损坏/形态无效抛错拒绝覆盖。 */
export function effectiveToolBindings(inkmindDir: string, options: { strict?: boolean } = {}): Promise<ToolBindingMatrix> {
  if (options.strict === true) return readToolBindingsStrict(inkmindDir)
  return readBindingsMatrix(inkmindDir, C().paths.toolBindingsFile, '工具绑定', readBundledToolBindings, false)
}

/** 生效技能绑定 = 工作空间 skill-bindings.json 的 bindings 键（缺失/损坏自动恢复出厂默认）。
 *  general 行不出厂：通用代理走已安装技能全集豁免（skills-manager 的 general 分支），
 *  文件里出现 general 行时按普通代理处理并在归一器剔除，避免与豁免口径双写漂移 */
export function effectiveSkillBindings(inkmindDir: string): Promise<Record<string, string[]>> {
  return readBindingsMatrix(inkmindDir, C().paths.skillBindingsFile, '技能绑定', readBundledSkillBindings, true)
}

/** 生效技能停用清单 = 工作空间 skill-bindings.json 的 disabled 键（缺失/非数组回退出厂默认）。
 *  只记用户显式关停；必配凭据缺失导致的自动停用在技能可见性层推导，不落盘 */
export async function effectiveDisabledSkills(inkmindDir: string): Promise<string[]> {
  const file = await readJson<{ disabled?: unknown } | null>(agentFilePath(inkmindDir, C().paths.skillBindingsFile), null)
  if (!isPlainObject(file)) {
    console.warn('[agent-config] 工作空间技能停用清单缺失/损坏，按出厂默认处理:', C().paths.skillBindingsFile)
    return readBundledDisabledSkills()
  }
  if (file.disabled !== undefined && !Array.isArray(file.disabled)) {
    console.warn('[agent-config] 技能停用清单形状无效（非数组），按出厂默认处理:', C().paths.skillBindingsFile)
    return readBundledDisabledSkills()
  }
  return toStringArray(file.disabled)
}

/** 目录映射解析：只接受 novel/screenplay 两段对象，条目按作品领域校验代理归属 */
function parseDirectoryMappingByKind(raw: unknown, bundled: DirectoryMapping): DirectoryMapping {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('[agent-config] 工作空间目录映射形状无效，自动恢复出厂默认:', C().paths.directoryMappingFile)
    return bundled
  }
  const result: DirectoryMapping = { novel: {}, screenplay: {} }
  for (const kind of ['novel', 'screenplay'] as const) {
    const section = (raw as Record<string, unknown>)[kind]
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      console.warn('[agent-config] 工作空间目录映射缺少有效领域段，回退出厂默认:', kind)
      result[kind] = { ...bundled[kind] }
      continue
    }
    for (const [prefix, agentId] of Object.entries(section as Record<string, unknown>)) {
      if (typeof agentId !== 'string' || !agentIds().has(agentId)) {
        console.warn('[agent-config] 目录映射含无效代理 ID，条目已丢弃:', kind, prefix, agentId)
        continue
      }
      if (!domainMatchesKind(agentDomainOf(agentId), kind)) {
        console.warn('[agent-config] 目录映射代理与作品领域不匹配，条目已丢弃:', kind, prefix, agentId)
        continue
      }
      result[kind][prefix] = agentId as AgentId
    }
  }
  return result
}

/** 生效目录映射 = 工作空间 directory-mapping.json（按领域分段；缺失/损坏自动恢复出厂默认） */
export async function effectiveDirectoryMapping(inkmindDir: string): Promise<DirectoryMapping> {
  const file = await readJson<unknown>(agentFilePath(inkmindDir, C().paths.directoryMappingFile), null)
  const bundled = await readBundledDirectoryMapping()
  if (file === null) {
    console.warn('[agent-config] 工作空间目录映射缺失/损坏，自动恢复出厂默认:', C().paths.directoryMappingFile)
    return bundled
  }
  return parseDirectoryMappingByKind(file, bundled)
}

export type ScopeMatrix = Record<string, AgentScope>

/** 内置代理缺省作用域（工作空间副本与出厂文件均无条目时的兜底）：全局助手代理=list，其余=novel
 *（与解耦前两处硬编码过滤行为一致，升级无感知） */
export function defaultScopeFor(agentId: string): AgentScope {
  return agentId === C().globalAssistant.agentId ? 'list' : 'novel'
}

/** 生效作用域矩阵 = 工作空间 scope-matrix.json（缺失/损坏/顶层形状无效自动恢复出厂默认；
 *  条目级非法值回退该代理的出厂值，出厂也无条目回退 defaultScopeFor——手工改坏单条不整体失效） */
export async function effectiveScopes(inkmindDir: string, options: { strict?: boolean } = {}): Promise<ScopeMatrix> {
  if (options.strict === true) {
    const parsed = await readJsonStrictForWrite(agentFilePath(inkmindDir, C().paths.scopeMatrixFile), '工作空间作用域矩阵')
    if (parsed === undefined) return readBundledScopeMatrix()
    if (!isPlainObject(parsed)) throw new Error('工作空间作用域矩阵形态无效（须为 JSON 对象），拒绝覆盖')
    const matrix: ScopeMatrix = {}
    for (const [agentId, scope] of Object.entries(parsed)) {
      if (!isAgentScope(scope)) throw new Error(`工作空间作用域矩阵含无效条目（${agentId}），拒绝覆盖`)
      matrix[agentId] = scope
    }
    return matrix
  }
  const file = await readJson<unknown>(agentFilePath(inkmindDir, C().paths.scopeMatrixFile), null)
  let bundled: ScopeMatrix | null = null
  const bundledOf = async (): Promise<ScopeMatrix> => {
    if (!bundled) bundled = await readBundledScopeMatrix()
    return bundled
  }
  if (file === null || typeof file !== 'object' || Array.isArray(file)) {
    console.warn('[agent-config] 工作空间作用域矩阵缺失/损坏，自动恢复出厂默认:', C().paths.scopeMatrixFile)
    return bundledOf()
  }
  const fallback = await bundledOf()
  const result: ScopeMatrix = {}
  for (const [agentId, scope] of Object.entries(file as Record<string, unknown>)) {
    if (isAgentScope(scope)) {
      result[agentId] = scope
      continue
    }
    console.warn('[agent-config] 作用域矩阵含非法值，条目回退出厂默认:', agentId, scope)
    result[agentId] = fallback[agentId] ?? defaultScopeFor(agentId)
  }
  return result
}

// ── 全量落盘（保存入口收到什么写什么，工作空间文件即真源）────────────────

/** 保存工具绑定：全量写入工作空间文件（授权配置全量覆盖必留痕） */
export async function persistToolBindings(inkmindDir: string, next: ToolBindingMatrix): Promise<void> {
  await writeJson(agentFilePath(inkmindDir, C().paths.toolBindingsFile), { bindings: next })
  writeLog('info', 'main', `[agent-config] 工具绑定已全量覆盖 代理数=${Object.keys(next).length}`)
}

/** 保存技能绑定：全量写入工作空间文件（与出厂同构的 { bindings, disabled } 形状；全量覆盖必留痕）。
 *  disabled 原样透传保留——停用是用户裁决，绑定的另一次保存不得连带清空 */
export async function persistSkillBindings(
  inkmindDir: string,
  next: Record<string, string[]>,
  disabled?: string[],
): Promise<void> {
  const current = await effectiveDisabledSkills(inkmindDir)
  await writeJson(agentFilePath(inkmindDir, C().paths.skillBindingsFile), { bindings: next, disabled: disabled ?? current })
  writeLog('info', 'main', `[agent-config] 技能绑定已全量覆盖 代理数=${Object.keys(next).length}`)
}

/** 保存技能停用清单：全量写入 disabled 键（bindings 原样保留；全量覆盖必留痕） */
export async function persistDisabledSkills(inkmindDir: string, next: string[]): Promise<void> {
  const bindings = await effectiveSkillBindings(inkmindDir)
  await writeJson(agentFilePath(inkmindDir, C().paths.skillBindingsFile), { bindings, disabled: next })
  writeLog('info', 'main', `[agent-config] 技能停用清单已全量覆盖 停用数=${next.length}`)
}

/** 保存作用域矩阵：全量写入工作空间文件（与出厂同构的扁平 agentId → scope 形状；全量覆盖必留痕） */
export async function persistScopes(inkmindDir: string, next: ScopeMatrix): Promise<void> {
  await writeJson(agentFilePath(inkmindDir, C().paths.scopeMatrixFile), next)
  writeLog('info', 'main', `[agent-config] 作用域矩阵已全量覆盖 代理数=${Object.keys(next).length}`)
}
