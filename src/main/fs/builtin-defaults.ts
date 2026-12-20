// 出厂配置读取（defaults/ 捆绑目录 = 安装真源）
// 选择工作空间时由 workspace-seed.ts 一次性复制进工作空间（此后工作空间副本即运行时真源）；
// 本模块直读仅服务种子/重种子与运行期文件缺失损坏时的自愈回退。
import { join, dirname, resolve } from 'node:path'
import { readFile, readdir, lstat, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { DEFAULTS_DIR_NAME, CONSTANTS_FILE } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { isAgentScope, type AgentId, type AgentScope } from '../../shared/types/agent.js'
import type { WorkKind } from '../../shared/work-kind.js'

import { describeError } from '../../shared/error-text.js'
import { pathContains } from './path-fence.js'
// 主题/窗口启动/工作流等可调参数的旧 Tunables 接口与 BundledConstants 已随
// readBundledConstants 删除：消费方一律同步读 C()（shared/app-config.ts）
/** 内置技能条目：id = 目录名，dir = 技能包目录绝对路径 */
interface BundledSkill {
  id: string
  dir: string
}

// 捆绑目录相对路径（main 侧禁止模块顶层 C()，文件名经惰性函数/使用点取）
function toolBindingsJson(): string {
  return join(C().paths.agentDir, C().paths.toolBindingsFile)
}

function skillBindingsJson(): string {
  return join(C().paths.agentDir, C().paths.skillBindingsFile)
}

function directoryMappingJson(): string {
  return join(C().paths.agentDir, C().paths.directoryMappingFile)
}

function scopeMatrixJson(): string {
  return join(C().paths.agentDir, C().paths.scopeMatrixFile)
}

let cachedBundledDir: string | null = null

/**
 * 定位应用内置 defaults/ 捆绑目录（模块级缓存）：
 * 1) 环境变量 INKMIND_DEFAULTS_DIR（测试注入；仅非打包态生效——生产路径不得信任环境变量
 *    整体替换出厂目录，打包态忽略并落入下级探测）；
 * 2) join(app.getAppPath(), 'defaults')（electron 不可用/被 mock 时进入下一级）；
 * 3) 自本模块所在目录向上查找包含 defaults/constants.json 的目录（源码/构建产物均适用）。
 * 探测文件用协议锚点 CONSTANTS_FILE：本函数在常量装载（app-config.loadAppConstants）内被调用，
 * 彼时 C() 尚未填充，不得经配置取文件名。
 */
export function resolveBundledDefaultsDir(): string {
  if (cachedBundledDir) return cachedBundledDir
  const envDir = process.env.INKMIND_DEFAULTS_DIR
  if (envDir) {
    // app 不可用（纯 Node 单测/残缺 mock）视为非打包态，测试注释放行
    let packaged = false
    try { packaged = app.isPackaged } catch { packaged = false }
    if (!packaged) {
      cachedBundledDir = envDir
      return envDir
    }
  }
  try {
    const candidate = join(app.getAppPath(), DEFAULTS_DIR_NAME)
    if (existsSync(join(candidate, CONSTANTS_FILE))) {
      cachedBundledDir = candidate
      return candidate
    }
  } catch {
    // electron 不可用（单测 mock / 纯 Node 环境）：回退向上查找
  }
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(dir, DEFAULTS_DIR_NAME)
    if (existsSync(join(candidate, CONSTANTS_FILE))) {
      cachedBundledDir = candidate
      return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('无法定位内置默认值目录（defaults/），请检查应用安装完整性')
}

function assertBundleRelativePath(relPath: string): string {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) throw new Error('内置默认值文件路径无效')
  const posix = relPath.replace(/\\/g, '/')
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) throw new Error('内置默认值文件路径必须为相对路径')
  const segments = posix.split('/')
  if (segments.some(segment => segment === '..')) throw new Error('内置默认值文件路径不得包含路径遍历')
  const normalized = segments.filter(segment => segment && segment !== '.').join('/')
  if (!normalized) throw new Error('内置默认值文件路径无效')
  return normalized
}

/** 读取捆绑内文本文件；路径词法与真实身份都限定在 defaults/ 根内。 */
export async function readBundleText(relPath: string): Promise<string> {
  const safeRel = assertBundleRelativePath(relPath)
  const root = resolve(resolveBundledDefaultsDir())
  const file = resolve(root, safeRel)
  if (!pathContains(root, file)) throw new Error('内置默认值文件路径越界')
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)])
    if (!pathContains(realRoot, realFile)) throw new Error('内置默认值文件真实路径越界')
    return await readFile(realFile, 'utf-8')
  } catch (err) {
    if (err instanceof Error && (err.message.includes('路径越界') || err.message.includes('路径无效') || err.message.includes('路径必须'))) throw err
    throw new Error(`内置默认值文件读取失败（${relPath}）：${(err as Error).message}`)
  }
}

/** 读取并解析捆绑内 JSON 文件；非法 JSON 抛出中文错误 */
export async function readBundleJson<T>(relPath: string): Promise<T> {
  const raw = await readBundleText(relPath)
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error(`内置默认值文件不是合法 JSON（${relPath}）`)
  }
}

/** 读取并解析捆绑内 JSON 对象（六个出厂读取器的统一入口）：null/数组/原始值一律抛中文错误。
 *  合法 JSON 也可能是 null/数组（捆绑可被改坏）：直接返回会让条目循环前的属性访问抛英文 TypeError */
async function readBundleJsonObject(relPath: string): Promise<Record<string, unknown>> {
  const parsed = await readBundleJson<unknown>(relPath)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`内置默认值文件无效（${relPath}）：必须是对象`)
  }
  return parsed as Record<string, unknown>
}

// 危险键 fail-closed（app-config.ts 覆盖层 DANGEROUS_KEYS 同姿态）：JSON.parse 的自有属性
// 经 Object.entries 枚举后 result[key]= 直赋会触发 Object.prototype 原型 setter——
// 条目静默丢失且原型被改写，出厂文件损坏必须显式暴露
const DANGEROUS_KEYS: Record<string, boolean> = { ['__proto__']: true, constructor: true, prototype: true }

/** 条目键危险守卫：六个出厂读取器条目循环开头统一调用 */
function assertSafeEntryKey(key: string, relPath: string): void {
  if (Object.hasOwn(DANGEROUS_KEYS, key)) {
    throw new Error(`内置默认值文件无效（${relPath}）：${key} 为危险键`)
  }
}

/** 出厂字形对照数据（defaults/data/chinese-variant-pairs.json）：{ traditionalToSimplified: string } */
interface ChineseVariantPairsFile {
  traditionalToSimplified?: unknown
}

/**
 * 出厂繁简单字对照串（每两个字符为一组：繁体字 + 简体字）。
 * 正文格式判定的「繁体占比」筛查与转换共用这一份数据（原为 write-body 技能脚本内联常量，
 * 现为出厂数据文件，宿主判定、对话自检工具与技能共用单一实现）。
 */
export async function readBundledChineseVariantPairs(relPath: string): Promise<string> {
  const parsed = await readBundleJsonObject(relPath)
  const pairs = (parsed as ChineseVariantPairsFile).traditionalToSimplified
  if (typeof pairs !== 'string' || pairs.length === 0) {
    throw new Error(`内置默认值文件无效（${relPath}）：traditionalToSimplified 必须是非空字符串`)
  }
  if (Array.from(pairs).length % 2 !== 0) {
    throw new Error(`内置默认值文件无效（${relPath}）：traditionalToSimplified 必须成对出现`)
  }
  return pairs
}

// ── 出厂读取器 ────────────────────────────────────────────────────────

export function readBundledAgentPresets(): Promise<string> {
  return readBundleText(C().paths.agentPresetsFile)
}

function assertScopeArray(value: unknown, relPath: string, field: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`内置默认值文件无效（${relPath}）：${field} 必须是字符串数组`)
  }
  return value as string[]
}

/** 出厂工具绑定（defaults/agents/tool-bindings.json 的 bindings 键）。
 *  general 与其余内置代理同表逐项维护：绑定表是工具能力的唯一真源，通用代理不再有
 *  「注册表全集豁免」旁路（豁免已随绑定表收敛退役，见 agent/tool-binding.ts）；
 *  技能侧的全集豁免是另一条仍生效的口径，见 readBundledSkillBindings。
 *  绑定项可以是精确工具名，也可以是 `mcp__<服务器>__*` 整服务器通配 */
export async function readBundledToolBindings(): Promise<Record<string, string[]>> {
  const relPath = toolBindingsJson()
  const parsed = await readBundleJsonObject(relPath)
  const bindings = parsed.bindings
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    throw new Error(`内置默认值文件无效（${relPath}）：bindings 必须是对象`)
  }
  const result: Record<string, string[]> = {}
  for (const [agentId, value] of Object.entries(bindings as Record<string, unknown>)) {
    assertSafeEntryKey(agentId, relPath)
    result[agentId] = assertScopeArray(value, relPath, `bindings.${agentId}`)
  }
  return result
}

/** 出厂技能绑定（defaults/agents/skill-bindings.json 的 bindings 键）。
 *  general 行不出厂：通用代理走已安装技能全集豁免，出厂出现该行按非法条目拒绝 */
export async function readBundledSkillBindings(): Promise<Record<string, string[]>> {
  const relPath = skillBindingsJson()
  const parsed = await readBundleJsonObject(relPath)
  const bindings = parsed.bindings
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    throw new Error(`内置默认值文件无效（${relPath}）：bindings 必须是对象`)
  }
  const result: Record<string, string[]> = {}
  for (const [agentId, value] of Object.entries(bindings as Record<string, unknown>)) {
    assertSafeEntryKey(agentId, relPath)
    if (agentId === 'novel-general' || agentId === 'screenplay-general' || agentId === 'global') {
      throw new Error(`内置默认值文件无效（${relPath}）：领域通用代理走技能全集豁免，不接受通用代理行`)
    }
    result[agentId] = assertScopeArray(value, relPath, `bindings.${agentId}`)
  }
  return result
}

/** 出厂技能停用清单（defaults/agents/skill-bindings.json 的 disabled 键）：
 *  出厂恒为空数组（全部技能默认启用），缺键按空清单处理，非数组抛错（出厂文件损坏显式暴露） */
export async function readBundledDisabledSkills(): Promise<string[]> {
  const parsed = await readBundleJsonObject(skillBindingsJson())
  const disabled = parsed.disabled
  if (disabled === undefined) return []
  if (!Array.isArray(disabled)) {
    throw new Error(`内置默认值文件无效（${skillBindingsJson()}）：disabled 必须是数组`)
  }
  return disabled.filter((item): item is string => typeof item === 'string')
}

export type DirectoryMapping = Record<WorkKind, Record<string, AgentId>>

function parseDirectoryMappingKind(parsed: Record<string, unknown>, relPath: string, kind: WorkKind): Record<string, AgentId> {
  const section = parsed[kind]
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    throw new Error(`内置默认值文件无效（${relPath}）：缺少 ${kind} 映射对象`)
  }
  const result: Record<string, AgentId> = {}
  for (const [prefix, agentId] of Object.entries(section as Record<string, unknown>)) {
    assertSafeEntryKey(prefix, relPath)
    if (typeof agentId !== 'string') throw new Error(`内置默认值文件无效（${relPath}）：${kind}.${prefix} 的代理 ID 必须是字符串`)
    result[prefix] = agentId as AgentId
  }
  return result
}

/** 出厂目录映射（defaults/agents/directory-mapping.json）：按作品领域分开的「路径前缀 → 代理」 */
export async function readBundledDirectoryMapping(): Promise<DirectoryMapping> {
  const relPath = directoryMappingJson()
  const parsed = await readBundleJsonObject(relPath)
  return {
    novel: parseDirectoryMappingKind(parsed, relPath, 'novel'),
    screenplay: parseDirectoryMappingKind(parsed, relPath, 'screenplay'),
  }
}

/** 出厂作用域矩阵（defaults/agents/scope-matrix.json）：代理 ID → list/novel/both；
 *  非法值条目抛中文错误（出厂文件损坏必须显式暴露，读取侧的工作空间副本损坏另有回退本文件的兜底） */
export async function readBundledScopeMatrix(): Promise<Record<string, AgentScope>> {
  const relPath = scopeMatrixJson()
  const parsed = await readBundleJsonObject(relPath)
  const result: Record<string, AgentScope> = {}
  for (const [agentId, scope] of Object.entries(parsed)) {
    assertSafeEntryKey(agentId, relPath)
    if (!isAgentScope(scope)) throw new Error(`内置默认值文件无效（${relPath}）：代理 ${agentId} 的作用域必须是 list/novel/both`)
    result[agentId] = scope
  }
  return result
}


// ── 内置技能（捆绑 defaults/skills 为出厂种子源，选择工作空间时由 workspace-seed 一次性复制进 .inkmind/skills/）──

/** 枚举捆绑内置技能包（skills/<id>/ 目录）；链接/越界条目 fail-closed。
 *  出厂技能包清单进程级缓存：启动期种子、增量交付、配置修复三处各枚举一次同一捆绑目录，
 *  缓存后只付一次 readdir + 逐项 lstat/realpath（安装包内容在一次进程生命周期内不变）。 */
let bundledSkillsCache: BundledSkill[] | null = null

export async function listBundledSkills(): Promise<BundledSkill[]> {
  if (bundledSkillsCache) return bundledSkillsCache
  const root = resolve(resolveBundledDefaultsDir())
  const skillsDir = resolve(root, assertBundleRelativePath(C().paths.skillsDir))
  if (!pathContains(root, skillsDir)) throw new Error('内置技能目录路径越界')
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch (err) {
    throw new Error(`内置技能目录读取失败（${C().paths.skillsDir}/）：${(err as Error).message}`)
  }
  const result: BundledSkill[] = []
  const realRoot = await realpath(skillsDir)
  for (const entry of entries) {
    const candidate = join(skillsDir, entry.name)
    try {
      const info = await lstat(candidate)
      if (info.isSymbolicLink() || !info.isDirectory()) continue
      const realEntry = await realpath(candidate)
      if (!pathContains(realRoot, realEntry)) continue
      result.push({ id: entry.name, dir: realEntry })
    } catch (err) {
      // 单条损坏/不可访问不使其它出厂技能丢失；目录身份异常直接跳过，但必须留痕——
      // 出厂技能在种子/自愈时凭空消失且无日志会让排查无从下手
      writeLog('warn', 'main', `[builtin-defaults] 出厂技能条目已跳过: ${entry.name} ${describeError(err)}`)
    }
  }
  bundledSkillsCache = result
  return result
}

