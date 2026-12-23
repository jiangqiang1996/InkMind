// 技能（Skill）管理：枚举 / 安装 / 卸载 / 按代理绑定
// 技能是可插拔的指令模块：一个技能 = skills/<id>/SKILL.md（指令内容，顶部可带 YAML frontmatter
// 声明 name/description 等元数据——通用 Agent Skills 约定，跨软件技能包互换的格式基座），
// skill.json 清单可选（存在时字段优先于 frontmatter）；也兼容 skills/<id>.md 单文件形态（id 取文件名）。
// 启用中的技能会按代理拼入系统提示词（instruction 为剥离 frontmatter 后的正文）。
//
// 单一来源：工作空间 .inkmind/skills/（出厂技能在选择工作空间时一次性种子于此，
// 与用户自装技能完全同权：可卸载、可同 id 覆盖安装、可直接修改文件内容）。
// 绑定 = 工作空间 agents/skill-bindings.json 全量文件（见 fs/agent-config.ts），任何绑定均可解除。
import { basename, dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, lstat, writeFile } from 'node:fs/promises'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { assertCanonicalPathWithinRoot } from '../fs/workspace-path-guard.js'
import { effectiveSkillBindings, effectiveDisabledSkills, persistDisabledSkills, persistSkillBindings } from '../fs/agent-config.js'
import { findCustomAgent, removeSkillsFromCustomAgents } from '../fs/custom-agent-store.js'
import { agentLabels } from '../../shared/types/agent.js'
import { isRecord } from '../../shared/record.js'
import type {
  SkillManifest,
  SkillInstallResponse,
  SkillScriptDeclaration,
  SkillScriptPathSpec,
  SkillSource,
  SkillTreeNode,
  SkillTreeResponse,
  SkillDisabledState,
} from '../../shared/types/skills.js'
import { parseSkillFrontmatter } from '../../shared/skill-frontmatter.js'
import { agentDomainOf, domainMatchesKind, isGeneralAgentId, normalizeSkillDomain, skillDomainAllowedForAgentDomain, type SkillDomain, type WorkDomain, type WorkKind } from '../../shared/work-kind.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { loadAgentToolBindings } from '../agent/tool-binding.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { writeLog } from '../logger.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { isTextFileName } from '../../shared/text-files.js'
import { isSafeRelativePath, toPosixRelativePath } from '../../shared/rel-path.js'

import { createSerialQueue } from '../fs/serial-queue.js'
import { describeError } from '../../shared/error-text.js'
/** kebab-case 技能 ID 判定（官方 dsh-skill 注册表硬约束；真源 validation.kebabSkillIdPattern，
 *  经 compiledRegex 惰性编译。非法名 validateCandidate 抛错连坐整批候选）：安装入口前置拦截 */
export function isKebabSkillId(id: string): boolean {
  return compiledRegex(C().validation.kebabSkillIdPattern).test(id)
}

/** 技能变更监听者（官方 dsh-skill 注册表缓存失效等消费方订阅） */
type SkillsChangedListener = (agentDir: string) => void
const skillsChangedListeners = new Set<SkillsChangedListener>()

/** 订阅技能集合变更（安装/卸载/绑定保存成功后同步触发；返回退订函数）。
 *  监听者异常留痕不中断其余监听者，也不影响已完成的写操作结果 */
export function onSkillsChanged(cb: SkillsChangedListener): () => void {
  skillsChangedListeners.add(cb)
  return () => { skillsChangedListeners.delete(cb) }
}

function notifySkillsChanged(agentDir: string): void {
  for (const listener of [...skillsChangedListeners]) {
    try {
      listener(agentDir)
    } catch (err) {
      console.warn('[skills] 技能变更监听者异常（不影响写操作结果）:', err)
    }
  }
}

// .trash-* 回收目录滚动保留上限走 limits.skillTrashRetentionLimit（消费点在 installSkillsFromDirectoryLocked 清理段）：
// 回收目录前导点使其不被技能枚举、也不被安装残留判定覆盖，崩溃-重装循环下会单调累积——
// 触发清理时按名称时间戳保留最近若干个，其余（最旧）递归删除

export interface SkillFile extends SkillManifest {
  instruction: string
  /** skill.json 脚本声明存在但形状损坏时标记；脚本执行入口据此 fail-closed。 */
  scriptPolicyInvalid?: boolean
}

/** 技能脚本声明解析结果：present 表示清单显式声明过 scripts/scriptArgs。 */
interface ParsedSkillScriptDeclarations {
  declarations: SkillScriptDeclaration[]
  present: boolean
  invalid: boolean
}

/** skill.json 同步读取结果；运行器在启动子进程前使用，避免 spawn 后才发现声明问题。 */
export interface SkillScriptPolicy {
  skillId: string
  skillDir: string
  declarations: SkillScriptDeclaration[]
  /** 是否存在显式脚本声明；未声明任何脚本的技能包不可执行（运行器 fail-closed 拒绝）。 */
  declared: boolean
  invalid: boolean
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) return null
  return value.map(item => item.trim())
}

function optionList(value: unknown, _field: string): string[] | null {
  const list = stringList(value)
  if (list === null) return null
  if (!list.every(item => item.startsWith('-'))) return null
  return [...new Set(list)]
}

function optionArity(value: unknown, _field: string): Record<string, number> | null {
  if (value === undefined) return {}
  if (!isRecord(value)) return null
  const result: Record<string, number> = Object.create(null) as Record<string, number>
  for (const [option, count] of Object.entries(value)) {
    if (option === '__proto__' || option === 'prototype' || option === 'constructor') return null
    if (!option.startsWith('-') || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return null
    result[option] = count
  }
  return result
}

function numberList(value: unknown, _field: string): number[] | null {
  if (!Array.isArray(value)) return null
  const result: number[] = []
  for (const item of value) {
    let number: number
    if (typeof item === 'number') number = item
    else if (typeof item === 'string' && /^\d+$/.test(item)) number = Number(item)
    else number = NaN
    if (!Number.isSafeInteger(number) || number < 0) return null
    result.push(number)
  }
  return [...new Set(result)]
}

function firstDeclared(record: Record<string, unknown>, keys: readonly string[]): { present: boolean; value: unknown } {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) return { present: true, value: record[key] }
  }
  return { present: false, value: undefined }
}

/** 将 skill.json 的 pathArgs 形状归一为 runner 使用的声明；无法判定时返回 null 交由调用方 fail-closed。 */
function normalizeScriptPathSpec(value: unknown, field: string): SkillScriptPathSpec | number[] | null {
  if (value === true) return { positionals: true }
  if (typeof value === 'string' && value.trim()) return { positionals: true }
  if (Array.isArray(value)) {
    if (value.length === 0) return {}
    if (value.every(item => isRecord(item) && (item.type === 'path' || item.kind === 'path' || item.path === true))) {
      const marked = value.flatMap((item, index) => item.type === 'path' || item.kind === 'path' || item.path === true ? [index] : [])
      return marked.length === value.length ? { positionals: true } : marked
    }
    if (value.every(item => typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item)))) {
      return numberList(value, field) ?? null
    }
    const options = optionList(value, field)
    if (options !== null) return { pathOptions: options }
    // 旧式名称列表没有 argv 下标含义；声明本身就是路径参数，采用位置参数约束。
    if (value.every(item => typeof item === 'string' && item.trim())) return { positionals: true }
    return null
  }
  if (!isRecord(value)) return null
  if (value.commands !== undefined) {
    if (!isRecord(value.commands)) return null
    const commands: Record<string, SkillScriptPathSpec> = Object.create(null) as Record<string, SkillScriptPathSpec>
    for (const [command, commandSpec] of Object.entries(value.commands)) {
      if (command === '__proto__' || command === 'prototype' || command === 'constructor') return null
      const normalized = normalizeScriptPathSpec(commandSpec, `${field}.commands.${command}`)
      if (normalized === null) return null
      commands[command] = Array.isArray(normalized) ? { indices: normalized } : normalized
    }
    // commands 与同级声明面共存而非互斥：{ positionals: true, commands: { split: {...} } } 表示
    // 「无子命令时全部位置参数是路径；给了 split 时按 split 的规格」。
    // 早返回 { commands } 会把同级 positionals / indices / pathOptions 一并丢弃，
    // 未给子命令的调用形态就此逃过路径裁决（静默失守），故去掉 commands 键后走常规解析再合并。
    const sibling = { ...value }
    delete sibling.commands
    const siblingSpec = normalizeScriptPathSpec(sibling, field)
    if (siblingSpec === null) return null
    const siblingRecord = Array.isArray(siblingSpec) ? { indices: siblingSpec } : siblingSpec
    return { ...siblingRecord, commands }
  }
  if (typeof value.path === 'number' || typeof value.paths === 'number') {
    const one = numberList([value.path ?? value.paths], `${field}.path`)
    return one === null ? null : { indices: one }
  }
  const nested = value.pathArgs ?? value.args ?? value.parameters ?? value.path
  if (nested !== undefined && nested !== value) {
    const normalizedNested = normalizeScriptPathSpec(nested, field)
    if (normalizedNested === null) return null
    return normalizedNested
  }
  const indicesValue = firstDeclared(value, ['indices', 'indexes', 'positions', 'pathIndices', 'pathIndexes', 'paths'])
  const indices = indicesValue.present ? numberList(indicesValue.value, `${field}.indices`) : []
  if (indices === null) return null
  const singleIndex = firstDeclared(value, ['index', 'position'])
  const fixed: number[] = [...indices]
  for (const [key, entry] of Object.entries(value)) {
    if (!/^\d+$/.test(key) || (entry !== true && entry !== 'path')) continue
    const one = numberList([key], `${field}.${key}`)
    if (one === null) return null
    fixed.push(...one)
  }
  if (singleIndex.present) {
    const one = numberList([singleIndex.value], `${field}.index`)
    if (one === null) return null
    fixed.push(...one)
  }
  const positionals = value.positionals === true || value.all === true || value.rest === true
  if (value.positionals !== undefined && typeof value.positionals !== 'boolean') return null
  if (value.all !== undefined && typeof value.all !== 'boolean') return null
  if (value.rest !== undefined && typeof value.rest !== 'boolean') return null
  const pathOptionsValue = firstDeclared(value, ['pathOptions', 'options', 'optionValues'])
  const readPathOptionsValue = firstDeclared(value, ['readPathOptions'])
  const scalarOptionsValue = firstDeclared(value, ['scalarOptions', 'nonPathOptions'])
  const pathOptions = pathOptionsValue.present ? optionList(pathOptionsValue.value, `${field}.pathOptions`) : undefined
  const readPathOptions = readPathOptionsValue.present ? optionList(readPathOptionsValue.value, `${field}.readPathOptions`) : undefined
  const scalarOptions = scalarOptionsValue.present ? optionList(scalarOptionsValue.value, `${field}.scalarOptions`) : undefined
  if (pathOptionsValue.present && pathOptions === null) return null
  if (readPathOptionsValue.present && readPathOptions === null) return null
  if (scalarOptionsValue.present && scalarOptions === null) return null
  const pathOptionArity = optionArity(value.pathOptionArity, `${field}.pathOptionArity`)
  const readPathOptionArity = optionArity(value.readPathOptionArity, `${field}.readPathOptionArity`)
  const scalarOptionArity = optionArity(value.scalarOptionArity, `${field}.scalarOptionArity`)
  if (pathOptionArity === null || readPathOptionArity === null || scalarOptionArity === null) return null
  if (pathOptions && Object.keys(pathOptionArity).some(item => !pathOptions.includes(item))) return null
  if (readPathOptions && Object.keys(readPathOptionArity).some(item => !readPathOptions.includes(item))) return null
  if (scalarOptions && Object.keys(scalarOptionArity).some(item => !scalarOptions.includes(item))) return null
  if (pathOptions && scalarOptions && pathOptions.some(item => scalarOptions.includes(item))) return null
  if (readPathOptions && scalarOptions && readPathOptions.some(item => scalarOptions.includes(item))) return null
  if (pathOptions && readPathOptions && pathOptions.some(item => readPathOptions.includes(item))) return null
  if (fixed.length === 0 && !positionals && !pathOptions?.length && !readPathOptions?.length && !scalarOptions?.length
    && Object.keys(pathOptionArity).length === 0 && Object.keys(readPathOptionArity).length === 0 && Object.keys(scalarOptionArity).length === 0) {
    // 空对象明确表示「本脚本没有需要边界校验的路径参数」，普通参数全部保留。
    return {}
  }
  return {
    ...(fixed.length > 0 ? { indices: [...new Set(fixed)] } : {}),
    ...(positionals ? { positionals: true } : {}),
    ...(pathOptions && pathOptions.length > 0 ? { pathOptions } : {}),
    ...(readPathOptions && readPathOptions.length > 0 ? { readPathOptions } : {}),
    ...(scalarOptions && scalarOptions.length > 0 ? { scalarOptions } : {}),
    ...(Object.keys(pathOptionArity).length > 0 ? { pathOptionArity } : {}),
    ...(Object.keys(readPathOptionArity).length > 0 ? { readPathOptionArity } : {}),
    ...(Object.keys(scalarOptionArity).length > 0 ? { scalarOptionArity } : {}),
  }
}

function normalizeScriptDeclarationPath(value: string): string | null {
  const path = value.trim().replace(/\\/g, '/')
  if (!path || path.includes('\0') || isAbsolute(path) || /^[A-Za-z]:/.test(path)) return null
  if (path.split('/').some(part => part === '..')) return null
  return path.replace(/^\.\//, '')
}

function addScriptDeclaration(
  output: Map<string, SkillScriptDeclaration>,
  rawPath: unknown,
  rawPathArgs: unknown,
  field: string,
): boolean {
  if (typeof rawPath !== 'string') return false
  const path = normalizeScriptDeclarationPath(rawPath)
  if (path === null) return false
  const spec = rawPathArgs === undefined ? undefined : normalizeScriptPathSpec(rawPathArgs, `${field}.pathArgs`)
  if (rawPathArgs !== undefined && spec === null) return false
  const declaration: SkillScriptDeclaration = spec === null || spec === undefined ? { path } : { path, pathArgs: spec }
  const previous = output.get(path)
  if (previous) {
    // 同一脚本的重复声明只在完全一致时幂等；冲突声明 fail-closed。
    if (JSON.stringify(previous) !== JSON.stringify(declaration)) return false
    return true
  }
  output.set(path, declaration)
  return true
}

/**
 * 解析 skill.json 脚本声明及其路径参数声明。
 * scripts 支持数组与「脚本路径 → 声明」对象；scriptArgs/pathArguments 作为同义映射合并。
 */
export function parseSkillScriptDeclarations(manifest: unknown): ParsedSkillScriptDeclarations {
  if (!isRecord(manifest)) return { declarations: [], present: false, invalid: false }
  const output = new Map<string, SkillScriptDeclaration>()
  let present = false
  let invalid = false
  const sources: Array<[string, unknown]> = [
    ['scripts', manifest.scripts],
    ['scriptArgs', manifest.scriptArgs],
    ['pathArgs', manifest.pathArgs],
    ['pathArguments', manifest.pathArguments],
    ['pathParameters', manifest.pathParameters],
  ]
  for (const [field, source] of sources) {
    if (source === undefined) continue
    present = true
    if (Array.isArray(source)) {
      for (const [index, item] of source.entries()) {
        if (typeof item === 'string') {
          if (!addScriptDeclaration(output, item, undefined, `${field}[${index}]`)) invalid = true
          continue
        }
        if (!isRecord(item) || !addScriptDeclaration(output, item.path, item.pathArgs ?? item.args ?? item.parameters ?? item.pathParameters ?? item.pathIndices ?? item.pathIndexes, `${field}[${index}]`)) invalid = true
      }
      continue
    }
    // 对象形态（全字段同款）：脚本路径 → 声明（可含 pathArgs/args/parameters 包裹层）；
    // 此前 scripts 另有一条专用分支，与这里逐字相同，已收敛为单一实现
    if (isRecord(source)) {
      for (const [rawPath, value] of Object.entries(source)) {
        const pathArgs = isRecord(value) && ('pathArgs' in value || 'args' in value || 'parameters' in value)
          ? value.pathArgs ?? value.args ?? value.parameters
          : value
        if (!addScriptDeclaration(output, rawPath, pathArgs, `${field}.${rawPath}`)) invalid = true
      }
      continue
    }
    invalid = true
  }
  return { declarations: [...output.values()], present, invalid }
}

/** 读取技能包脚本策略；无 skill.json 的通用单文件技能没有脚本声明。 */
export function readSkillScriptPolicySync(skillDir: string): SkillScriptPolicy {
  const manifestPath = join(skillDir, 'skill.json')
  try {
    const dirInfo = lstatSync(skillDir)
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error('技能目录不是普通目录')
    realpathSync(skillDir)
  } catch {
    return { skillId: basename(skillDir), skillDir, declarations: [], declared: false, invalid: true }
  }
  if (!existsSync(manifestPath)) {
    return { skillId: basename(skillDir), skillDir, declarations: [], declared: false, invalid: false }
  }
  let manifest: unknown
  try {
    const manifestInfo = lstatSync(manifestPath)
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) throw new Error('skill.json 不是普通文件')
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  } catch {
    return { skillId: basename(skillDir), skillDir, declarations: [], declared: true, invalid: true }
  }
  if (!isRecord(manifest)) {
    return { skillId: basename(skillDir), skillDir, declarations: [], declared: true, invalid: true }
  }
  let parsed: ParsedSkillScriptDeclarations
  try {
    parsed = parseSkillScriptDeclarations(manifest)
  } catch {
    return { skillId: basename(skillDir), skillDir, declarations: [], declared: true, invalid: true }
  }
  const id = isRecord(manifest) && typeof manifest.id === 'string' && manifest.id.trim()
    ? manifest.id.trim()
    : basename(skillDir)
  if (parsed.present) {
    return {
      skillId: id,
      skillDir,
      declarations: parsed.declarations,
      declared: true,
      invalid: parsed.invalid,
    }
  }
  // 清单存在但完全没有 scripts 声明：按未声明处理，模型调用一律拒绝
  return {
    skillId: id,
    skillDir,
    declarations: [],
    declared: false,
    invalid: false,
  }
}

/** 技能目录必须位于工作空间 .inkmind/skills 根内，目录 junction/symlink 逃逸直接拒绝。 */
function isSkillDirWithinRoot(agentDir: string, skillDir: string): boolean {
  const skillsRoot = join(agentDir, C().paths.skillsDir)
  try {
    assertCanonicalPathWithinRoot(skillsRoot, skillDir, { kind: 'directory', blockConfig: false })
    return true
  } catch {
    return false
  }
}

// 安装/卸载串行化队列（共享小件 fs/serial-queue）：
// 同 id 并发安装会交错「备份-替换-回滚」的 rename 序列落盘半复制损坏包，安装与卸载共用一把锁；
// 队列保证顺序执行，rejection 语义保留给调用方
const withSkillWriteLock = createSerialQueue().run

/** 严格解析技能声明的 projectKind：未声明返回 undefined（契约允许回落 novel），非法值留痕并返回 null（整条跳过） */
function strictDeclaredProjectKind(raw: string | undefined, path: string): SkillDomain | undefined | null {
  if (raw === undefined) return undefined
  const normalized = normalizeSkillDomain(raw)
  if (normalized) return normalized
  console.warn(`[skills] SKILL.md projectKind 声明非法，已跳过技能: ${path} projectKind=${raw}`)
  return null
}

async function readSkillFile(root: string, dir: string, entry: string, source: SkillSource): Promise<SkillFile | null> {
  const entryPath = join(dir, entry)
  try {
    assertCanonicalPathWithinRoot(root, entryPath, { kind: 'any', blockConfig: false })
    const entryStat = await lstat(entryPath)
    if (entryStat.isSymbolicLink()) return null
    if (entryStat.isFile() && entry.endsWith('.md')) {
      // 单文件形态：官方注册表要求 kebab-case；路径守卫已完成真实根内检查。
      const id = entry.replace(/\.md$/, '')
      if (!isKebabSkillId(id)) return null
      const { fields, body } = parseSkillFrontmatter(await readFile(entryPath, 'utf-8'))
      // 领域声明必须严格合法：非法值（拼写错误/旧译名）不得静默归为 novel 绕过领域隔离
      const declaredKind = strictDeclaredProjectKind(fields.projectKind, entryPath)
      if (declaredKind === null) return null
      return {
        id,
        name: fields.displayName || fields.name || id,
        description: fields.description || '',
        version: fields.version,
        author: fields.author,
        ...(declaredKind ? { projectKind: declaredKind } : {}),
        source,
        instruction: body,
      }
    }
    if (!entryStat.isDirectory() || !isKebabSkillId(entry)) return null
    const skillMdPath = join(entryPath, 'SKILL.md')
    const skillMdInfo = await lstat(skillMdPath).catch(() => null)
    if (!skillMdInfo || skillMdInfo.isSymbolicLink() || !skillMdInfo.isFile()) return null
    assertCanonicalPathWithinRoot(root, skillMdPath, { kind: 'file', blockConfig: false })
    const { fields, body } = parseSkillFrontmatter(await readFile(skillMdPath, 'utf-8'))
    // 元数据优先级：skill.json 清单 > SKILL.md frontmatter > 目录名/空值兜底。
    const declaredKind = strictDeclaredProjectKind(fields.projectKind, skillMdPath)
    if (declaredKind === null) return null
    let manifest: SkillManifest = {
      id: entry,
      // SkillFile.name 是展示名（frontmatter displayName 中文名 > frontmatter name > 目录名）；
      // 模型侧目录名一律用 id（kebab 硬约束，skill-provider 按 id 匹配），name 只作
      // description 回退与设置页展示
      name: fields.displayName || fields.name || entry,
      description: fields.description || '',
      version: fields.version,
      author: fields.author,
      ...(declaredKind ? { projectKind: declaredKind } : {}),
    }
    let scriptPolicyInvalid = false
    const manifestPath = join(entryPath, 'skill.json')
    const manifestInfo = await lstat(manifestPath).catch(() => null)
    if (manifestInfo) {
      if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) throw new Error('skill.json 不是普通文件')
      assertCanonicalPathWithinRoot(root, manifestPath, { kind: 'file', blockConfig: false })
      let parsed: Partial<SkillManifest> = {}
      try {
        const raw = await readFile(manifestPath, 'utf-8')
        const value: unknown = JSON.parse(raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('skill.json 顶层必须是对象')
        parsed = value as Partial<SkillManifest>
      } catch (error) {
        scriptPolicyInvalid = true
        console.warn(`[skills] skill.json 解析失败，脚本声明按无效处理: ${manifestPath}`, error)
      }
      const scriptPolicy = parseSkillScriptDeclarations(parsed)
      scriptPolicyInvalid = scriptPolicyInvalid || scriptPolicy.invalid
      // 工具依赖声明：非字符串/空串逐条丢弃；空表等价未声明（技能不依赖宿主工具）
      const tools = Array.isArray(parsed.tools)
        ? parsed.tools.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
        : []
      // skill.json 的 projectKind 是受管声明值：非法值留痕并忽略（不得覆盖 frontmatter 的有效声明，
      // 也不把拼写错误静默当 novel）；frontmatter 非法已在上面跳过整个技能。
      let manifestKind = declaredKind
      if (parsed.projectKind !== undefined) {
        const normalized = normalizeSkillDomain(parsed.projectKind)
        if (normalized) manifestKind = normalized
        else console.warn(`[skills] skill.json projectKind 声明非法，已忽略: ${manifestPath} projectKind=${String(parsed.projectKind)}`)
      }
      manifest = {
        id: typeof parsed.id === 'string' && isKebabSkillId(parsed.id.trim()) ? parsed.id.trim() : entry,
        name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : manifest.name,
        description: typeof parsed.description === 'string' ? parsed.description : manifest.description,
        version: typeof parsed.version === 'string' ? parsed.version : manifest.version,
        author: typeof parsed.author === 'string' ? parsed.author : manifest.author,
        ...(manifestKind ? { projectKind: manifestKind } : {}),
        ...(scriptPolicy.present ? { scripts: scriptPolicy.declarations } : {}),
        ...(tools.length > 0 ? { tools } : {}),
      }
    }
    return { ...manifest, source, instruction: body, ...(scriptPolicyInvalid ? { scriptPolicyInvalid: true } : {}) }
  } catch (err) {
    // 真实 IO 故障留痕（形态不符的条目走上方 return null 正常过滤）：技能从列表消失需可凭日志定位
    console.warn(`[skills] 技能条目读取失败，已从列表跳过: ${entryPath}`, err)
    return null
  }
}

/** 枚举单个技能根下的技能（链接/越界条目跳过；目录缺失按空处理）。 */
async function listSkillsInDir(skillsDir: string, source: SkillSource): Promise<SkillFile[]> {
  let entries: string[] = []
  try {
    assertCanonicalPathWithinRoot(skillsDir, skillsDir, { allowRoot: true, kind: 'directory', blockConfig: false })
    entries = (await readdir(skillsDir, { withFileTypes: true }))
      .filter(entry => !entry.isSymbolicLink() && entry.name !== '.gitkeep')
      .map(entry => entry.name)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.warn(`[skills] 技能目录读取失败（按空列表处理）: ${skillsDir}`, err)
    return []
  }
  return (await Promise.all(entries.map(entry => readSkillFile(skillsDir, skillsDir, entry, source))))
    .filter((skill): skill is SkillFile => skill !== null)
}

/** 枚举全部技能：工作空间 .inkmind/skills 单来源；重复 manifest id 整组隔离。 */
export async function listSkillFiles(agentDir: string): Promise<SkillFile[]> {
  const skills = await listSkillsInDir(join(agentDir, C().paths.skillsDir), 'workspace')
  const byId = new Map<string, SkillFile[]>()
  for (const skill of skills) {
    const group = byId.get(skill.id) ?? []
    group.push(skill)
    byId.set(skill.id, group)
  }
  const result: SkillFile[] = []
  for (const [id, group] of byId) {
    if (group.length > 1) {
      writeLog('error', 'main', `[skills] 重复技能 ID 已隔离: id=${id} count=${group.length}`)
      continue
    }
    result.push(group[0])
  }
  return result.sort((a, b) => a.id.localeCompare(b.id, 'zh-CN'))
}

/**
 * 定位技能包目录：工作空间 .inkmind/skills。
 * 目录形态返回绝对路径；单文件形态（<id>.md）与未安装返回 null（无脚本可执行）。
 * run_skill_script 据此找技能自带脚本。
 */
export async function resolveSkillDir(agentDir: string, skillId: string): Promise<string | null> {
  if (!isKebabSkillId(skillId)) return null
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const candidate = join(skillsDir, skillId)
  try {
    const info = await lstat(candidate)
    if (!info.isSymbolicLink() && info.isDirectory() && isSkillDirWithinRoot(agentDir, candidate)) return candidate
  } catch {
    // 直接路径未命中：继续按清单 id 补查
  }
  return findSkillDirByManifestId(agentDir, skillsDir, skillId)
}

/** 生效绑定 = 工作空间 agents/skill-bindings.json（fs/agent-config，缺失回退出厂） */
export function loadSkillBindings(agentDir: string): Promise<Record<string, string[]>> {
  return effectiveSkillBindings(agentDir)
}

/** 保存绑定：全量写入工作空间 agents/skill-bindings.json 的 bindings 键（disabled 原样保留）。
 *  入参可以是完整绑定表，也可以是「当前绑定表 → 下一绑定表」的更新函数：后者在 skill→settings
 *  锁内读取当前值，供单代理读-改-写与安装/卸载/重种子串行，避免锁外读快照覆盖并发清理。
 *  general 走已安装技能全集豁免，文件里不接受该键。
 *  锁序 skill → settings 单向：外层 withSkillWriteLock 与安装/卸载串行（卸载路径在锁内读改写同一文件），
 *  内层共享 withSettingsFileLock 与「恢复默认」（RESEED_AGENT_CONFIG 在同一队列内 rm + 覆盖写本文件）互斥——
 *  两把互不相干的锁并存时并发保存与重种子会互相覆盖丢写入；重种子路径不取技能锁，无环无死锁。
 *  锁内调用方（uninstallSkillLocked）直用 persistSkillBindings */
export function saveSkillBindings(
  agentDir: string,
  bindingsOrUpdate: Record<string, string[]> | ((current: Record<string, string[]>) => Record<string, string[]>),
): Promise<void> {
  return withSkillWriteLock(() => withSettingsFileLock(async () => {
    const bindings = typeof bindingsOrUpdate === 'function'
      ? bindingsOrUpdate(await effectiveSkillBindings(agentDir))
      : bindingsOrUpdate
    const next = { ...bindings }
    // general 走全集豁免，文件里不接受该键：设置页提交含它也剥掉，避免与豁免口径双写漂移
    for (const generalId of ['novel-general', 'screenplay-general', 'global']) delete next[generalId]
    await persistSkillBindings(agentDir, next)
  })).then(() => notifySkillsChanged(agentDir))
}

/**
 * 设置技能停用态（用户显式关停 / 恢复启用）。disabled 清单只记显式关停意图；启用无任何闸门。
 */
export function setSkillDisabled(agentDir: string, skillId: string, disabled: boolean): Promise<void> {
  return withSkillWriteLock(() => withSettingsFileLock(async () => {
    if (!isKebabSkillId(skillId)) throw new Error('技能 ID 无效')
    const current = await effectiveDisabledSkills(agentDir)
    const exists = current.includes(skillId)
    if (disabled) {
      if (exists) return
      await persistDisabledSkills(agentDir, [...current, skillId])
      writeLog('info', 'main', `[skills] 技能已停用 id=${skillId}`)
      return
    }
    if (!exists) return
    await persistDisabledSkills(agentDir, current.filter(id => id !== skillId))
    writeLog('info', 'main', `[skills] 技能已恢复启用 id=${skillId}`)
  })).then(() => notifySkillsChanged(agentDir))
}

/**
 * 联网检索技能的门控：该代理是否绑定了任一联网工具。
 * 联网工具与读写工具同权（工具绑定表逐代理勾选，无全局总开关），技能正文引导模型调用联网工具——
 * 代理没绑联网工具时发布该技能等于引导模型调用不可见工具，故随绑定面一并隐藏。
 */
async function agentHasWebTools(agentDir: string, agentId: string): Promise<boolean> {
  try {
    const bindings = await loadAgentToolBindings(agentDir, agentId)
    return bindings.some(entry => C().agents.webToolNames.includes(entry))
  } catch (error) {
    const reason = describeError(error)
    writeLog('error', 'main', `读取代理工具绑定失败，联网检索技能按不可见裁决：agent=${agentId} reason=${reason}`)
    return false
  }
}

/** 单个技能的启用态（真源 shared/types/skills 的 SkillDisabledState：on=启用 / off=用户显式关停） */
interface SkillEnableState {
  enabled: boolean
  state: SkillDisabledState
}

/**
 * 技能启用态单点推导：disabled 落盘清单（用户显式关停）。
 * 与 resolveSkillsForAgent / IPC / UI 共用同一裁决，杜绝「面板显示可用而运行时不可见」的展示漂移。
 */
export async function resolveSkillEnableStates(agentDir: string): Promise<Map<string, SkillEnableState>> {
  const skills = await listSkillFiles(agentDir)
  const disabled = new Set(await effectiveDisabledSkills(agentDir))
  const result = new Map<string, SkillEnableState>()
  for (const skill of skills) {
    const off = disabled.has(skill.id)
    result.set(skill.id, { enabled: !off, state: off ? 'off' : 'on' })
  }
  return result
}

/** 单技能启用态查询（未安装返回 undefined） */
export async function resolveSkillEnableState(agentDir: string, skillId: string): Promise<SkillEnableState | undefined> {
  return (await resolveSkillEnableStates(agentDir)).get(skillId)
}

/**
 * 校验某内置代理的技能绑定目标（manage_skills bind 唯一入口）：
 * 技能必须已安装且与代理同属一个领域（与 resolveSkillsForAgent 的领域隔离口径同源），
 * 已停用技能不进入绑定；返回去重后的可用技能清单。不存在或跨领域直接拒绝，避免幽灵绑定落盘。
 */
export async function resolveBindableSkillIds(
  agentDir: string,
  agentId: string,
  skillIds: readonly string[],
): Promise<string[]> {
  const agentDomain = agentDomainOf(agentId)
  if (!agentDomain) throw new Error(`代理 ID 无效: ${agentId}`)
  const installed = new Map((await listSkillFiles(agentDir)).map(skill => [skill.id, skill]))
  const states = await resolveSkillEnableStates(agentDir)
  const usable: string[] = []
  for (const id of [...new Set(skillIds)]) {
    const skill = installed.get(id)
    if (!skill) throw new Error(`技能不存在: ${id}`)
    if (!skillDomainAllowedForAgentDomain(skill.projectKind ?? 'novel', agentDomain)) {
      throw new Error(`技能「${id}」与代理 ${agentId} 不属于同一领域`)
    }
    if (states.get(id)?.enabled === false) continue
    usable.push(id)
  }
  return usable
}

/** 落盘清单形态（IPC 响应与 UI store 消费）：技能 id → 停用清单 */
export function loadDisabledSkills(agentDir: string): Promise<string[]> {
  return effectiveDisabledSkills(agentDir)
}

/**
 * 解析某代理生效的技能。门控次序：disabled（全局停用）→ bindings（代理绑定）→
 * webToolsUnbound（该代理未绑定联网工具）→ tools（工具依赖）。
 * 通用代理走已安装技能全集豁免（新装技能零操作即可用，与「全部读写权限」同一口径）。
 * 运行时、斜杠技能查询与 read/run_skill_script 共用本函数，技能可见口径保持一致。
 */
export async function resolveSkillsForAgent(
  agentDir: string,
  agentId: string,
  options: { deniedTools?: readonly string[]; allowedTools?: readonly string[]; projectKind?: WorkKind | null } = {},
): Promise<SkillFile[]> {
  const installed = await listSkillFiles(agentDir)
  if (installed.length === 0) return []
  // 领域隔离：代理与技能必须同属一个领域（小说 / 剧本 / 全局），绝不跨域共享
  const customRecord = agentDomainOf(agentId) ? undefined : await findCustomAgent(agentDir, agentId)
  const agentDomain: WorkDomain | undefined = agentDomainOf(agentId) ?? customRecord?.domain
  if (!agentDomain) return []
  if (options.projectKind) {
    if (agentDomain === 'global' || !domainMatchesKind(agentDomain, options.projectKind)) return []
  }
  const targetDomain: WorkDomain = agentDomain
  // 通用技能在所有领域可用；其余技能仅与代理同领域时可见
  const kindScoped = installed.filter(skill => skillDomainAllowedForAgentDomain(skill.projectKind ?? 'novel', targetDomain))
  // 第一道：用户显式停用，全局生效，与代理绑定相互独立
  const disabled = new Set(await effectiveDisabledSkills(agentDir))
  const skills = disabled.size > 0 ? kindScoped.filter(skill => !disabled.has(skill.id)) : kindScoped
  if (skills.length === 0) return []
  let enabledIds: string[]
  if (isGeneralAgentId(agentId)) {
    // 领域通用代理豁免：已安装且未停用的本领域技能全部可用，无需逐条维护绑定
    enabledIds = skills.map(skill => skill.id)
  } else {
    // 自定义代理：技能集取注册记录内 skills（不读 skill-bindings.json，其键面为内置代理）
    enabledIds = customRecord ? customRecord.skills : ((await loadSkillBindings(agentDir))[agentId] ?? [])
  }
  const enabled = new Set(enabledIds)
  // 工具依赖闸门：技能正文引用的宿主工具必须已授权给该代理（工具绑定清单）。
  // 「能感知到工具存在就必须有权限使用」是硬契约：任一依赖工具未授权即整个技能不注入，
  // 否则模型会按技能正文反复调用一个对它不可见的工具。
  // 会话装配已把「绑定 × 注册表 × 会话域」求交成最终工具面时以它为准（含 MCP 通配展开与
  // 平台别名归一）；设置页等无会话上下文的调用仍读原始绑定清单——其可见性未经注册表求交
  // 与 list-only 域过滤，依赖 list-only/可选注册工具的技能在设置页的可见性仅供参考（新增
  // 此类技能时以会话实际工具面为准）。
  const toolEntries = new Set<string>(
    options.allowedTools ?? await loadAgentToolBindings(agentDir, agentId).catch((error: unknown) => {
      console.warn('[skills] 工具绑定读取失败，工具依赖闸门按未授权处理:', error)
      return [] as readonly string[]
    }),
  )
  // 联网检索技能随该代理的联网工具绑定可见性裁决：技能声明了联网工具（webToolNames）而该代理
  // 未绑定任何联网工具时不发布该技能，避免技能指令引导模型反复调用不可见工具。
  // 按技能自身的工具声明判定，不按技能 id 硬编码——新增联网类技能无需再改这里。
  const webToolsUnbound = !(await agentHasWebTools(agentDir, agentId))
  const webToolNames = new Set(C().agents.webToolNames)
  // 会话级 deny（只读工作流单元、核验会话、全局确认工具面）同样裁决技能可见性：
  // 技能正文只有在其声明的工具都可执行时才有意义。否则只读单元会看到「用 chapter_write 落盘」
  // 这类它根本调不动的指令，白烧回合并产生 EAGENT_PERM 噪音。
  const denied = new Set(options.deniedTools ?? [])
  return skills.filter(skill => {
    if (!enabled.has(skill.id)) return false
    if (webToolsUnbound && skill.tools?.some(tool => webToolNames.has(tool))) {
      writeLog('info', 'main', `[skills] 该代理未绑定联网工具，联网检索技能不注入系统 agent=${agentId} skill=${skill.id}`)
      return false
    }
    if (denied.size > 0 && skill.tools && skill.tools.some(tool => denied.has(tool))) {
      writeLog('info', 'main', `[skills] 会话拒绝该技能依赖的工具，技能不注入系统 agent=${agentId} skill=${skill.id} denied=${skill.tools.filter(tool => denied.has(tool)).join(',')}`)
      return false
    }
    if (skill.tools && skill.tools.length > 0) {
      const missing = skill.tools.filter(tool => !toolEntries.has(tool))
      if (missing.length > 0) {
        writeLog('info', 'main', `[skills] 工具依赖未授权，技能不注入系统 agent=${agentId} skill=${skill.id} missing=${missing.join(',')}`)
        return false
      }
    }
    return true
  })
}

async function assertSkillTreeHasNoLinks(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new Error('技能源包含链接，已拒绝')
  if (!info.isDirectory()) {
    if (!info.isFile()) throw new Error('技能源包含非普通文件')
    return
  }
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) await assertSkillTreeHasNoLinks(join(path, entry.name))
}

/**
 * 从本地目录安装技能：扫描源目录下的技能文件夹/单文件，复制进工作空间 skills 目录。
 * 同名技能（含出厂种子技能）会被覆盖（视为升级/修改）；出厂技能与用户自装技能无任何区别。
 * 安装目标目录统一以清单 skill.id 命名，保证 uninstallSkill 按 id 能找到安装位置。
 * kebab-case 硬校验：官方 dsh-skill 注册表对非法名整批抛错（validateCandidate 连坐），
 * 归一后的源技能 id 不合法即前置拦截跳过，不进入工作空间。
 * 经 withSkillWriteLock 与其余安装/卸载串行执行，杜绝同 id 并发安装交错落盘半复制损坏包。
 */
export function installSkillsFromDirectory(agentDir: string, sourceDir: string): Promise<SkillInstallResponse> {
  return withSkillWriteLock(() => installSkillsFromDirectoryLocked(agentDir, sourceDir))
    .then(result => { notifySkillsChanged(agentDir); return result })
}

async function installSkillsFromDirectoryLocked(agentDir: string, sourceDir: string): Promise<SkillInstallResponse> {
  if (!existsSync(sourceDir)) throw new Error('无法读取所选目录，请确认技能包目录存在')
  assertCanonicalPathWithinRoot(sourceDir, sourceDir, { allowRoot: true, kind: 'directory', blockConfig: false })
  await assertSkillTreeHasNoLinks(sourceDir)
  const skillsDir = join(agentDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(agentDir, skillsDir, { allowMissing: true, blockConfig: false })
  await mkdir(skillsDir, { recursive: true })
  assertCanonicalPathWithinRoot(agentDir, skillsDir, { kind: 'directory', blockConfig: false })
  // 自愈上次安装崩溃窗口的残留：备份-替换-回滚安装若在 rename 间隙进程被强杀，
  // skills/ 下会永久残留 .tmp-*/.bak-* 条目（含前导 '.' 不匹配技能 ID 正则、不被枚举，仅占磁盘）。
  // 安装入口顺带清理即可，无需启动时全盘扫描。
  // .bak- 条目按下方 backupPath 生成格式精确判定（<id> 或 <id>.md + '.bak-' + 数字时间戳，
  // 基名须能由现存条目或 .tmp-<id> 还原——崩溃窗口两形态：备份已建而目标未就位时 .tmp-<id> 在、
  // 目标已就位而备份未删时 <id>/<id>.md 在）。
  // 残留条目移入 skills/.trash-<时间戳>/ 而非直接删除：即使命中判定失误（如用户手工备份
  // 恰好同名），数据仍保留在回收目录中可找回，消除无提示的数据丢失
  const currentEntries = await readdir(skillsDir).catch(() => [] as string[])
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const backupBases = new Set<string>(currentEntries.filter(name => !name.startsWith('.')))
  const internalTemps = new Set<string>()
  for (const name of currentEntries) {
    if (name.startsWith('.tmp-')) {
      internalTemps.add(name)
      // 安装器旧临时目录 .tmp-<id>-<uuid>：剥 UUID 后缀还原技能 ID 基名，让同次崩溃留下的备份可配对回收
      const rest = name.slice('.tmp-'.length)
      const uuidAt = rest.length - 37
      const tmpId = uuidAt > 0 && rest[uuidAt] === '-' && UUID_RE.test(rest.slice(uuidAt + 1))
        ? rest.slice(0, uuidAt)
        : rest
      if (tmpId) {
        backupBases.add(tmpId)
        backupBases.add(`${tmpId}.md`)
      }
      continue
    }
    if (name.startsWith('.')) continue
    // replaceSkillPackage 的原子替换中转目录 <target>.tmp-<uuid>：纯内部命名，配对还原目标基名
    const tmpMatch = /^(.+)\.tmp-([0-9a-f-]{36})$/i.exec(name)
    if (tmpMatch && UUID_RE.test(tmpMatch[2]!)) {
      internalTemps.add(name)
      backupBases.add(tmpMatch[1]!)
    }
  }
  const staleEntries = currentEntries.filter(name => {
    if (name.startsWith('.tmp-')) return true
    if (internalTemps.has(name)) return true
    // 备份后缀必须是受控生成格式（UUID 或旧版毫秒时间戳），不得命中用户手工备份 foo.bak-v2
    const backup = /^(.+)\.bak-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{10,13})$/i.exec(name)
    return backup !== null && backupBases.has(backup[1]!)
  })
  // 本轮新建的回收目录名（进入下方 trashDirs 参与保留上限计算；时间戳最新不会被误删）。
  // 仅在目录确实建成时计数：创建失败（如磁盘满）时不存在滞留，不得虚增计数挤掉一个真实旧目录
  let newTrashName: string | null = null
  if (staleEntries.length > 0) {
    const trashName = `.trash-${Date.now()}`
    const trashDir = join(skillsDir, trashName)
    console.warn(`[skills] 清理陈旧安装残留（移入回收目录）: ${staleEntries.join(', ')}`)
    // 回收目录建不出来（磁盘满/杀软占用）时不做 rename：目标不存在只会整批失败，
    // 还会把失败吞成「已清理」的假象。残留原样保留，留痕后下次触发重试。
    let trashReady = false
    try {
      await mkdir(trashDir, { recursive: true })
      newTrashName = trashName
      trashReady = true
    } catch (error) {
      writeLog('warn', 'main', `[skills] 回收目录创建失败，跳过本轮残留清理 dir=${trashName}: ${describeError(error)}`)
    }
    if (trashReady) {
      await Promise.all(staleEntries.map(async name => {
        try {
          await rename(join(skillsDir, name), join(trashDir, name))
        } catch (error) {
          // 逐条留痕：单条失败不影响其余残留移动，也不伪装成全部成功
          writeLog('warn', 'main', `[skills] 陈旧残留移入回收目录失败 entry=${name}: ${describeError(error)}`)
        }
      }))
    }
  }
  // 回收目录滚动清理（触发式，与上方残留清理同入口）：目录名 .trash-<毫秒时间戳> 字典序即时间序，
  // 超出保留上限的最旧目录递归删除；失败静默跳过（下次触发重试），不阻断安装流程。
  // currentEntries 是本轮创建前的快照：新建回收目录并入计数，稳态磁盘滞留不超保留上限
  const trashDirs = [...currentEntries.filter(name => /^\.trash-\d+$/.test(name)), ...(newTrashName ? [newTrashName] : [])].sort()
  const expiredTrash = trashDirs.slice(0, Math.max(0, trashDirs.length - C().limits.skillTrashRetentionLimit))
  if (expiredTrash.length > 0) {
    console.warn(`[skills] 滚动清理过期回收目录: ${expiredTrash.join(', ')}`)
    await Promise.all(expiredTrash.map(name =>
      rm(join(skillsDir, name), { recursive: true, force: true }).catch(() => undefined)))
  }
  let entries: string[] = []
  try {
    entries = (await readdir(sourceDir, { withFileTypes: true }))
      .filter(entry => !entry.isSymbolicLink())
      .map(entry => entry.name)
  } catch {
    throw new Error('无法读取所选目录，请确认技能包目录存在')
  }
  const installed: SkillManifest[] = []
  const skipped: SkillInstallResponse['skipped'] = []
  const warnings: SkillInstallResponse['warnings'] = []
  // 同批安装 ID 去重：清单 id 可能与源文件夹名不同（readSkillFile 以清单 id 为准），
  // 同批两个源条目可能解析出相同 skill.id；后到条目跳过而非覆盖先到条目
  const installedIds = new Set<string>()
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const isMdEntry = entry.endsWith('.md')
    const sourceEntryPath = join(sourceDir, entry)
    const sourceEntryInfo = await lstat(sourceEntryPath).catch(() => null)
    const hasMd = !isMdEntry && sourceEntryInfo?.isDirectory() === true
      && await lstat(join(sourceEntryPath, 'SKILL.md')).then(info => info.isFile() && !info.isSymbolicLink()).catch(() => false)
    // 普通杂项文件（非 .md 单文件形态、目录也不含 SKILL.md）：静默跳过（与旧行为一致）
    if (!isMdEntry && !hasMd) continue
    // 名称安全校验先行：id 将用作安装目录/文件名，跳过原因需区分「名称无效」与「指令文件缺失/不可读」
    // 与 readSkillFile 的判定同为大小写敏感（isMdEntry 由 endsWith('.md') 得出，.MD 条目进不了该分支）
    const nameKey = isMdEntry ? entry.replace(/\.md$/, '') : entry
    if (!isKebabSkillId(nameKey)) {
      skipped.push({ name: entry, reason: '技能 ID 须为 kebab-case' })
      continue
    }
    const skill = await readSkillFile(sourceDir, sourceDir, entry, 'workspace')
    if (!skill) {
      skipped.push({ name: entry, reason: '缺少 SKILL.md 指令文件或文件不可读' })
      continue
    }
    // kebab-case 不变量已在两处上游落实，此处不再复判 skill.id：单文件形态由 readSkillFile
    // 剥掉 .md 后判（430-431，非法 return null），目录形态由 443 判 entry、479 的 manifest id
    // 只在判过后采用（否则回落已判过的 entry）。非 null 的 skill.id 恒过 isKebabSkillId。
    if (installedIds.has(skill.id)) {
      skipped.push({ name: entry, reason: '同批安装中技能 ID 冲突' })
      continue
    }
    const sourcePath = sourceEntryPath
    assertCanonicalPathWithinRoot(sourceDir, sourcePath, { kind: 'any', blockConfig: false })
    // 安装目标统一用清单 id（而非源文件夹名），与 uninstallSkill 的按 id 定位一致；
    // 单文件形态保留 .md 扩展名（readSkillFile/uninstallSkill 按 <id>.md 识别）
    const isSingleFile = isMdEntry
    const targetPath = join(skillsDir, isSingleFile ? `${skill.id}.md` : skill.id)
    assertCanonicalPathWithinRoot(agentDir, targetPath, { allowMissing: true, blockConfig: false })
    // 每次安装使用唯一临时目录/备份名；临时路径必须确认不存在，禁止把旧副本合并进新包。
    const tmpPath = join(skillsDir, `.tmp-${skill.id}-${randomUUID()}`)
    const backupPath = `${targetPath}.bak-${randomUUID()}`
    if (existsSync(tmpPath) || existsSync(backupPath)) {
      skipped.push({ name: entry, reason: `技能 ${skill.id} 安装失败：临时路径已被占用` })
      continue
    }
    try {
      await assertSkillTreeHasNoLinks(sourcePath)
      await cp(sourcePath, tmpPath, { recursive: true, errorOnExist: true, dereference: false })
      assertCanonicalPathWithinRoot(agentDir, tmpPath, { kind: 'any', blockConfig: false })
    } catch (e) {
      await rm(tmpPath, { recursive: true, force: true }).catch((cleanupError: unknown) => {
        console.warn(`[skills] 技能临时包清理失败: ${tmpPath}`, cleanupError)
      })
      skipped.push({ name: entry, reason: `技能 ${skill.id} 安装失败：${describeError(e)}` })
      continue
    }
    const otherFormPath = join(skillsDir, isSingleFile ? skill.id : `${skill.id}.md`)
    const otherFormBackup = `${otherFormPath}.bak-${randomUUID()}`
    let hadExisting = false
    let otherFormMoved = false
    let backupCreated = false
    // 目标复核 / 跨形态移出 / 旧包备份 / 临时包提交全部纳入同一 try：
    // 任一步失败都恢复旧包并清掉临时包，不留 .tmp 残留或「已装好但不广播」的半提交
    try {
      hadExisting = assertCanonicalPathWithinRoot(agentDir, targetPath, { allowMissing: true, kind: 'any', blockConfig: false }).exists
      if (existsSync(otherFormPath)) {
        assertCanonicalPathWithinRoot(agentDir, otherFormPath, { kind: 'any', blockConfig: false })
        await rename(otherFormPath, otherFormBackup)
        otherFormMoved = true
      }
      if (hadExisting) {
        await rename(targetPath, backupPath)
        backupCreated = true
      }
      await rename(tmpPath, targetPath)
    } catch (e) {
      if (backupCreated) {
        await rm(targetPath, { recursive: true, force: true }).catch(() => undefined)
        await rename(backupPath, targetPath).catch((restoreError: unknown) => {
          console.error(`[skills] 技能旧包恢复失败: ${skill.id}`, restoreError)
        })
      }
      if (otherFormMoved) {
        await rename(otherFormBackup, otherFormPath).catch((restoreError: unknown) => {
          console.error(`[skills] 技能跨形态旧包恢复失败: ${skill.id}`, restoreError)
        })
      }
      await rm(tmpPath, { recursive: true, force: true }).catch(() => undefined)
      skipped.push({ name: entry, reason: `技能 ${skill.id} 安装失败：${describeError(e)}` })
      continue
    }
    if (hadExisting) {
      try {
        await rm(backupPath, { recursive: true, force: true })
      } catch (e) {
        const reason = `技能 ${skill.id} 旧包备份清理失败（备份保留在 ${backupPath}）`
        console.warn(`[skills] ${reason}`, e)
        warnings.push({ name: entry, reason })
      }
    }
    // 跨形态残留已在提交前移入唯一备份；清理失败时保留备份并记入 warnings（技能已成功就位，
    // 不能同时计入 installed 与 skipped 造成「装没装上」自相矛盾）
    if (otherFormMoved) {
      try {
        await rm(otherFormBackup, { recursive: true, force: true })
      } catch (error) {
        const reason = `技能 ${skill.id} 跨形态旧包清理失败（备份保留在 ${otherFormBackup}）`
        writeLog('error', 'main', `[skills] ${reason}`)
        console.warn(`[skills] ${reason}`, error)
        warnings.push({ name: entry, reason })
      }
    }
    installedIds.add(skill.id)
    installed.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      author: skill.author,
      ...(skill.scripts ? { scripts: skill.scripts } : {}),
    })
  }
  if (installed.length === 0 && skipped.length === 0) {
    throw new Error('所选目录中没有可安装的技能（需要含 SKILL.md 的 <技能名>/ 目录或 <技能名>.md 单文件；skill.json 清单可选）')
  }
  return { installed, skipped, warnings }
}

/** 扫描 skills/ 下的目录条目，返回唯一 skill.json 清单 id；重复 id fail-closed。 */
async function findSkillDirByManifestId(agentDir: string, skillsDir: string, skillId: string): Promise<string | null> {
  if (!existsSync(skillsDir)) return null
  let entries: string[] = []
  try {
    assertCanonicalPathWithinRoot(skillsDir, skillsDir, { allowRoot: true, kind: 'directory', blockConfig: false })
    entries = (await readdir(skillsDir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => entry.name)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[skills] 卸载定位扫描失败（skills 目录读取错误）: ${skillsDir}`, err)
    return null
  }
  const matches: string[] = []
  for (const entry of entries) {
    const entryPath = join(skillsDir, entry)
    try {
      if (!isKebabSkillId(entry) || !isSkillDirWithinRoot(agentDir, entryPath)) continue
      const manifestPath = join(entryPath, 'skill.json')
      const info = await lstat(manifestPath)
      if (info.isSymbolicLink() || !info.isFile()) continue
      const raw = await readFile(manifestPath, 'utf-8')
      const manifest = JSON.parse(raw) as Partial<SkillManifest>
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest) && manifest.id === skillId) matches.push(entryPath)
    } catch (err) {
      console.warn(`[skills] 卸载定位扫描跳过不可读条目: ${entryPath}`, err)
    }
  }
  if (matches.length > 1) {
    writeLog('error', 'main', `[skills] 清单 ID 对应多个目录，已拒绝定位: id=${skillId} paths=${matches.join(',')}`)
    return null
  }
  return matches[0] ?? null
}

// ────────────────────────────────────────────────────────────────────────────
// 技能目录树与只读文件读取（设置页「目录树 + 只读编辑器」的唯一数据面）
// ────────────────────────────────────────────────────────────────────────────

/** 目录树节点：kind=file 带 size 且可读取；kind=dir 只有结构 */
export type { SkillTreeNode, SkillTreeResponse } from '../../shared/types/skills.js'

/** 递归构建子节点（深度/条目双上限；符号链接一律跳过，不计预算） */
async function buildSkillTreeNodes(
  skillsDir: string,
  relBase: string,
  parentKey: string,
  depth: number,
  budget: { left: number },
): Promise<SkillTreeNode[]> {
  if (depth >= C().skills.browser.maxDepth) return []
  const absDir = join(skillsDir, relBase)
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs: SkillTreeNode[] = []
  const files: SkillTreeNode[] = []
  for (const entry of entries) {
    if (budget.left <= 0) break
    if (entry.isSymbolicLink()) continue
    const rel = relBase === '' ? entry.name : `${relBase}/${entry.name}`
    const key = `${parentKey}/${entry.name}`
    if (entry.isDirectory()) {
      budget.left -= 1
      const children = await buildSkillTreeNodes(skillsDir, rel, key, depth + 1, budget)
      dirs.push({ key, label: entry.name, kind: 'dir', path: rel, children })
      continue
    }
    if (!entry.isFile()) continue
    budget.left -= 1
    const abs = join(skillsDir, rel)
    let size = 0
    try {
      size = (await lstat(abs)).size
    } catch {
      continue
    }
    files.push({ key, label: entry.name, kind: 'file', path: rel, size, text: isTextFileName(entry.name) })
  }
  const byName = (a: SkillTreeNode, b: SkillTreeNode): number => compareNaturalName(a.label, b.label)
  return [...dirs.sort(byName), ...files.sort(byName)]
}

/** 读取全部技能的目录树（与 listSkillFiles 同一枚举口径：只认工作空间 .inkmind/skills） */
export async function listSkillTree(agentDir: string): Promise<SkillTreeResponse> {
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const [files, states] = await Promise.all([
    listSkillFiles(agentDir),
    resolveSkillEnableStates(agentDir).catch(() => new Map<string, { state: 'on' | 'off' }>()),
  ])
  const byId = new Map(files.map(skill => [skill.id, skill]))
  const budget = { left: C().skills.browser.maxTreeEntries }
  const roots: SkillTreeNode[] = []
  for (const id of [...byId.keys()].sort((a, b) => compareNaturalName(a, b))) {
    // 目录形态按实际目录定位（skill.json 清单 id 与目录名可不同）；单文件形态（<id>.md）根节点自身即文件
    const dir = await resolveSkillDir(agentDir, id)
    const skill = byId.get(id)!
    const skillNode: SkillManifest = { ...skill, disabledState: states.get(id)?.state ?? 'on' }
    if (dir) {
      const dirName = basename(dir)
      budget.left -= 1
      const children = await buildSkillTreeNodes(skillsDir, dirName, id, 1, budget)
      roots.push({
        key: id,
        label: dirName,
        kind: 'skill',
        path: dirName,
        children,
        skill: skillNode,
      })
      continue
    }
    const abs = join(skillsDir, `${id}.md`)
    let size = 0
    try {
      size = (await lstat(abs)).size
    } catch {
      continue
    }
    roots.push({ key: id, label: `${id}.md`, kind: 'file', path: `${id}.md`, size, text: true, skill: skillNode })
  }
  return { skills: roots, truncated: budget.left <= 0 }
}

/** 读取技能包内某个文本文件的全文（只读；越界/链接/非文本/超限一律中文拒绝） */
export async function readSkillFileText(agentDir: string, skillId: string, relPath: string): Promise<string> {
  if (!isKebabSkillId(skillId)) throw new Error('技能 ID 无效')
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const root = skillsDir
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized === '.') throw new Error('文件路径无效')
  // 上溯段一律拒绝：join 会把 `../reader/SKILL.md` 归一成包内合法路径，
  // 「越界输入被静默纠偏」既误导调用方也模糊了越界判定的边界
  if (normalized.split('/').includes('..')) throw new Error('文件路径无效')
  // 目录形态按清单/实际目录定位（skill.json 的 id 可与目录名不同）；其余按单文件 <id>.md
  const dir = await resolveSkillDir(agentDir, skillId)
  let target: string
  if (dir) {
    const dirName = basename(dir)
    let rel = normalized
    if (rel === dirName || rel === skillId) rel = ''
    else if (rel.startsWith(`${dirName}/`)) rel = rel.slice(dirName.length + 1)
    else if (rel.startsWith(`${skillId}/`)) rel = rel.slice(skillId.length + 1)
    target = rel === '' ? dir : join(dir, rel)
  } else {
    target = join(skillsDir, `${skillId}.md`)
  }
  assertCanonicalPathWithinRoot(root, target, { kind: 'file', blockConfig: true })
  const info = await lstat(target)
  if (info.isSymbolicLink()) throw new Error('技能路径包含链接，已拒绝')
  if (!info.isFile()) throw new Error('目标不是文件')
  if (!isTextFileName(basename(target))) throw new Error(C().skills.ui.unsupported)
  if (info.size > C().skills.browser.maxFileBytes) {
    throw new Error(replacePlaceholder(C().skills.ui.fileTooLarge, '{max}', String(Math.floor(C().skills.browser.maxFileBytes / 1024))))
  }
  return await readFile(target, 'utf-8')
}

// ────────────────────────────────────────────────────────────────────────────
// 对话创建技能（manage_skills create：把模型写的正文落成标准技能包）
// ────────────────────────────────────────────────────────────────────────────

/** createSkill 的附加文件（多文件技能包：references/、scripts/ 等） */
interface CreateSkillFile {
  /** 技能包内相对路径（posix；不允许绝对路径、上溯与保留文件 SKILL.md / skill.json） */
  path: string
  /** 文件全文（UTF-8 文本） */
  content: string
}

interface CreateSkillSpec {
  id: string
  /** 展示名（缺省回落 id） */
  name?: string
  description?: string
  /** SKILL.md 正文（不含 frontmatter；frontmatter 由本函数按 name/description 生成） */
  content: string
  /** 技能包内附加文件：与 SKILL.md 一起落盘，支持多文件结构（references/、scripts/ 等）。
   *  scripts/ 下扩展名在 limits.skillScriptExtensions 内的文件自动登记为可执行脚本。 */
  files?: readonly CreateSkillFile[]
  /** 技能分类：common（通用）/ novel / screenplay / global */
  projectKind: SkillDomain
  /** 创建后并入这些代理的既有绑定（不清空既有项；general 由调用方过滤） */
  bindAgentIds?: string[]
}

/** 宿主管理的保留文件名（技能包根）：附加文件不得覆盖，避免模型自造 frontmatter/清单
 *  与宿主生成内容互相打架（大小写不敏感：Windows 文件系统不区分）。 */
const RESERVED_SKILL_PACKAGE_FILES = new Set(['skill.md', 'skill.json'])

/** 校验并归一 createSkill 的附加文件清单（路径词法、保留名、大小写重复与体量闸门）。
 *  在落盘前一次性完成：任一文件不合格即整体拒绝，不留下半个技能包。 */
export function normalizeSkillPackageFiles(files: readonly CreateSkillFile[] | undefined): Array<{ path: string; content: string }> {
  if (!files || files.length === 0) return []
  const limit = C().skills.create
  if (files.length > limit.maxFiles) throw new Error(`技能附加文件数量超过上限（${limit.maxFiles}）`)
  const seen = new Set<string>()
  const normalized: Array<{ path: string; content: string }> = []
  let totalChars = 0
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error('技能附加文件必须是 { path, content } 形态')
    }
    const rel = toPosixRelativePath(file.path.trim())
    // 专因先于通用词法关：尾随点/空格与 Windows 非法字符要让调用方看到可执行原因，
    // 而不是被 isSafeRelativePath 的通用「路径无效」吞掉（两类修复动作不同）。
    if (rel.split('/').some(part => part !== '.' && part !== '..' && (part.endsWith('.') || part.endsWith(' ')))) {
      throw new Error(`技能文件路径不能以点或空格结尾: ${rel}`)
    }
    if (/[<>"|?*]/.test(rel)) throw new Error(`技能文件路径包含非法字符: ${rel}`)
    if (!isSafeRelativePath(rel)) throw new Error(`技能文件路径无效: ${file.path}`)
    const key = rel.toLowerCase()
    if (RESERVED_SKILL_PACKAGE_FILES.has(key)) {
      throw new Error(`技能文件 ${rel} 由宿主生成，不能通过 files 写入`)
    }
    if (seen.has(key)) throw new Error(`技能文件重复: ${rel}`)
    seen.add(key)
    if (file.content.length > limit.maxFileChars) {
      throw new Error(`技能文件超过 ${limit.maxFileChars} 字符上限: ${rel}`)
    }
    totalChars += file.content.length
    if (totalChars > limit.maxTotalChars) {
      throw new Error(`技能附加文件合计超过 ${limit.maxTotalChars} 字符上限`)
    }
    normalized.push({ path: rel, content: file.content })
  }
  return normalized
}

/** scripts/ 下的可执行文件自动登记进 skill.json（用户创建的技能没有出厂包豁免，
 *  未声明脚本会被运行器 fail-closed 拒绝；多文件创建必须把声明一并生成）。 */
function skillScriptDeclarationsOf(files: readonly { path: string }[]): SkillScriptDeclaration[] {
  const extensions = C().limits.skillScriptExtensions
  return files
    .filter(file => {
      const parts = file.path.split('/')
      if (parts.length < 2 || parts[0] !== 'scripts') return false
      const lower = file.path.toLowerCase()
      return extensions.some(extension => lower.endsWith(extension))
    })
    .sort((a, b) => compareNaturalName(a.path, b.path))
    .map(file => ({ path: file.path }))
}

/** 新建一个技能包：写 <skills>/<id>/SKILL.md（带 frontmatter）与 skill.json 清单。
 *  落点是工作空间技能目录（不是外部路径），故无挂载授权要求；id 形态、重名与体积各自把门。
 *  绑定在同一把 skill 写锁内、按 skill→settings 的既定锁序并入（与 saveSkillBindings 同序；
 *  反向取锁会与安装/卸载/reseed 形成死锁）。 */
export async function createSkill(agentDir: string, spec: CreateSkillSpec): Promise<{ id: string; path: string; boundAgents: string[] }> {
  return withSkillWriteLock(() => createSkillLocked(agentDir, spec)).then(created => {
    notifySkillsChanged(agentDir)
    return created
  })
}

async function createSkillLocked(agentDir: string, spec: CreateSkillSpec): Promise<{ id: string; path: string; boundAgents: string[] }> {
  const id = spec.id.trim()
  if (!isKebabSkillId(id)) throw new Error('技能 ID 无效（只允许小写字母、数字与连字符）')
  const content = spec.content.trim()
  if (!content) throw new Error('技能正文不能为空')
  if (content.length > C().skills.create.maxContentChars) {
    throw new Error(`技能正文超过 ${C().skills.create.maxContentChars} 字符上限`)
  }
  // 附加文件先过一次完整校验：任何一条不合格都在建目录前整体拒绝
  const extraFiles = normalizeSkillPackageFiles(spec.files)
  const scripts = skillScriptDeclarationsOf(extraFiles)
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const targetDir = join(skillsDir, id)
  const legacyFile = join(skillsDir, `${id}.md`)
  if (existsSync(targetDir) || existsSync(legacyFile)) {
    throw new Error(replacePlaceholder(C().skills.ui.idExists, '{id}', id))
  }
  // 与安装/卸载同口径：skills 根可能是被替换成链接的目录（种子标记存在时启动不再重种子），
  // 不在建目录前复核，技能包会写到工作空间之外
  assertCanonicalPathWithinRoot(agentDir, skillsDir, { allowMissing: true, blockConfig: false })
  await mkdir(skillsDir, { recursive: true })
  assertCanonicalPathWithinRoot(agentDir, skillsDir, { kind: 'directory', blockConfig: false })
  const projectKind = normalizeSkillDomain(spec.projectKind)
  if (!projectKind) throw new Error('技能分类无效（必须是 common / novel / screenplay / global）')
  const name = (spec.name?.trim() || id).replace(/[\r\n\t]+/g, ' ')
  const description = (spec.description?.trim() || '').replace(/[\r\n\t]+/g, ' ')
  // 描述是模型侧的触发条件：没有它，技能在官方目录里只剩名字，模型永远不知道何时该加载。
  if (!description) throw new Error('技能描述不能为空：写清什么情况下应使用该技能')
  // YAML 双引号标量：复用 JSON 转义，名称/描述含冒号、引号、井号等也不会破坏 frontmatter。
  const yamlScalar = (value: string): string => JSON.stringify(value)
  // 技能绑定矩阵的键面是内置代理；自定义代理的技能集在注册记录里维护，写进矩阵只会静默无效。
  const bindAgentIds = [...new Set((spec.bindAgentIds ?? []).map(agentId => agentId.trim()).filter(Boolean))]
  const builtinAgents = agentLabels()
  for (const agentId of bindAgentIds) {
    if (isGeneralAgentId(agentId)) throw new Error('领域通用代理的技能绑定不可配置（恒为全部本领域技能）')
    if (!Object.hasOwn(builtinAgents, agentId)) {
      throw new Error(`自定义代理「${agentId}」的技能集在「设置 → 自定义代理」中维护，创建技能时只能绑定内置代理`)
    }
    // 领域隔离：与 resolveBindableSkillIds 同口径，禁止把技能并入跨领域代理的绑定表（会落盘永不生效的幽灵绑定）；通用技能可绑定任意领域代理
    const agentDomain = agentDomainOf(agentId)
    if (!agentDomain || !skillDomainAllowedForAgentDomain(projectKind, agentDomain)) {
      throw new Error(`技能分类「${projectKind}」与代理 ${agentId} 不属于同一领域，不能绑定`)
    }
  }
  const frontmatter = [
    '---',
    `name: ${yamlScalar(id)}`,
    `projectKind: ${projectKind}`,
    ...(name !== id ? [`displayName: ${yamlScalar(name)}`] : []),
    `description: ${yamlScalar(description)}`,
    `version: ${yamlScalar(C().skills.create.defaultVersion)}`,
    '---',
    '',
  ].join('\n')
  try {
    await mkdir(targetDir, { recursive: true })
    // 多文件结构：references/、scripts/ 等一起落盘（父目录递归创建）
    for (const file of extraFiles) {
      const abs = join(targetDir, ...file.path.split('/'))
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, file.content, 'utf-8')
    }
    await writeFile(join(targetDir, 'SKILL.md'), `${frontmatter}${content}\n`, 'utf-8')
    await writeFile(join(targetDir, 'skill.json'), `${JSON.stringify({
      id,
      name,
      description,
      version: C().skills.create.defaultVersion,
      ...(scripts.length > 0 ? { scripts } : {}),
    }, null, 2)}\n`, 'utf-8')
    // 绑定并入：同一 skill 写锁内（调用方已持锁）→ 取 settings 锁（skill→settings 锁序）；
    // 与目录落盘同属一次创建事务：绑定落盘失败同样回滚目录，不留无绑定的半成品技能
    if (bindAgentIds.length > 0) {
      await withSettingsFileLock(async () => {
        const bindings = await loadSkillBindings(agentDir)
        const next: Record<string, string[]> = { ...bindings }
        for (const agentId of bindAgentIds) {
          next[agentId] = [...new Set([...(next[agentId] ?? []), id])]
        }
        await persistSkillBindings(agentDir, next)
      })
    }
  } catch (error) {
    // 新建目录：失败整体回滚，不留半个技能包（包内文件、清单或绑定写坏都会让技能以坏形态出现）。
    // 回滚本身失败不覆盖原始错误——调用方需要看到真正的失败原因（磁盘/权限/路径冲突）
    try {
      await rm(targetDir, { recursive: true, force: true })
    } catch {
      // 保留原始错误，回滚失败由调用方日志/重试处理
    }
    throw error
  }
  writeLog('info', 'main', `[skills] 技能已创建 id=${id} dir=${targetDir} chars=${content.length} bound=${bindAgentIds.join(',') || '（无）'}`)
  return { id, path: join(C().paths.skillsDir, id), boundAgents: bindAgentIds }
}

/** 卸载技能（经 withSkillWriteLock 与安装/卸载串行执行；清单 id 与目录名不一致时扫描定位） */
export function uninstallSkill(agentDir: string, skillId: string): Promise<void> {
  return withSkillWriteLock(() => uninstallSkillLocked(agentDir, skillId))
    .then(() => notifySkillsChanged(agentDir))
}

async function uninstallSkillLocked(agentDir: string, skillId: string): Promise<void> {
  if (!isKebabSkillId(skillId)) throw new Error('技能 ID 无效')
  const skillsDir = join(agentDir, C().paths.skillsDir)
  assertCanonicalPathWithinRoot(skillsDir, skillsDir, { allowRoot: true, kind: 'directory', blockConfig: false })
  const targetDir = join(skillsDir, skillId)
  const targetFile = join(skillsDir, `${skillId}.md`)
  const removeOne = async (path: string, directory: boolean): Promise<boolean> => {
    const target = assertCanonicalPathWithinRoot(skillsDir, path, { allowMissing: true, kind: directory ? 'directory' : 'file', blockConfig: false })
    if (!target.exists) return false
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error('技能路径包含链接，已拒绝')
    await rm(path, { recursive: directory, force: false })
    return true
  }
  // 双形态独立探测删除：跨形态安装的历史残留可能同时存在 <id>/ 与 <id>.md。
  const removedDir = await removeOne(targetDir, true)
  const removedFile = await removeOne(targetFile, false)
  if (!removedDir && !removedFile) {
    // 手工放置的目录形态：清单 id 可能与目录名不同（readSkillFile 以清单 id 为准）。
    const matchedDir = await findSkillDirByManifestId(agentDir, skillsDir, skillId)
    if (matchedDir) {
      assertCanonicalPathWithinRoot(skillsDir, matchedDir, { kind: 'directory', blockConfig: false })
      await rm(matchedDir, { recursive: true, force: false })
    } else {
      throw new Error('技能不存在')
    }
  }
  // 卸载留痕（永久递归删除用户数据，销毁路径必须可按日志回溯）
  writeLog('info', 'main', `[skills] 技能已卸载 id=${skillId} dir=${removedDir} file=${removedFile}`)
  // 同步清理停用清单条目：停用是当次的决定，重装回默认启用（停用清单不带入新一轮）
  const disabledNow = await effectiveDisabledSkills(agentDir)
  if (disabledNow.includes(skillId)) {
    try {
      await withSettingsFileLock(() => persistDisabledSkills(agentDir, disabledNow.filter(id => id !== skillId)))
    } catch (error) {
      writeLog('warn', 'main', `[skills] 技能 ${skillId} 已卸载但停用清单清理失败: ${describeError(error)}`)
    }
  }
  // 同步清理各代理的绑定引用：读必须在锁内——锁外读到的快照在等锁期间可能已被其它
  // 写路径（如「恢复默认绑定」的重种子）更新，锁内整份写回陈旧快照会把那些改动整体覆盖掉
  try {
    // 与 saveSkillBindings/RESEED_AGENT_CONFIG 同队列互斥（见 saveSkillBindings 头注的锁序说明）
    await withSettingsFileLock(async () => {
      const bindings = await loadSkillBindings(agentDir)
      let changed = false
      for (const [agentId, ids] of Object.entries(bindings)) {
        const next = ids.filter(id => id !== skillId)
        if (next.length !== ids.length) {
          bindings[agentId] = next
          changed = true
        }
      }
      if (changed) await persistSkillBindings(agentDir, bindings)
    })
  } catch (error) {
    // 技能文件已删除（不可回滚）：绑定清理失败降级为警告留痕，卸载整体仍按成功返回——
    // 否则「卸载不存在」契约被打破且半完成状态无日志（残留绑定引用已删除的技能 id 无害，
    // resolveSkillsForAgent 按目录枚举过滤不存在的 id）
    writeLog('warn', 'main', `[skills] 技能 ${skillId} 已卸载但绑定清理失败（绑定文件可能残留引用）: ${describeError(error)}`)
  }
  // 自定义代理的技能集保存在记录内（不读 skill-bindings.json），一并摘除失效引用
  try {
    await removeSkillsFromCustomAgents(agentDir, [skillId])
  } catch (error) {
    writeLog('warn', 'main', `[skills] 技能 ${skillId} 已卸载但自定义代理技能引用清理失败: ${describeError(error)}`)
  }
}
