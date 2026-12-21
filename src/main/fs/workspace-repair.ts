// 工作空间配置修复（每次启动随工作空间初始化执行，与出厂种子标记互相独立）
//
// 契约：带出厂默认值的配置「缺失 / 语法损坏 / 顶层结构损坏」一律从捆绑 defaults/ 恢复进工作空间，
// 损坏原件先备份为 `<原文件名><paths.configCorruptBackupSuffix><时间戳>` 再覆盖，用户可回查。
// 与读取侧回退（agent-config / agent-presets / app-config 的「读时回退出厂」）同源同口径，
// 区别是本函数把恢复结果落盘：崩溃残留、文件丢失、手工改坏、复制中断留下的半包都收敛回出厂基线。
//
// 技能包口径（与出厂种子标记互补，单一真源 = .seed-marker.json 的 seededSkills 交付清单）：
// - 目录缺失且不在交付清单内 → 未交付或丢失，整包恢复（打包态复制失败的场景由此自愈）；
// - 目录缺失但在交付清单内 → 用户主动删除，尊重删除语义不复活；
// - 目录在但内容损坏（SKILL.md 空、包内出厂文件缺失）→ 整包恢复（修复，不是复活）。
//
// 明确不参与修复的文件（无出厂真源，或删除即用户语义）：
// - 工作空间根 AGENTS.md：首次种子后归作者所有（软件不再改写），删除即用户语义；
// - settings.yaml（dsh-settings 拥有）、local/auth.json（密文凭据）、custom-agents.json、
//   model-bindings.json、.seed-marker.json（台账自身）：无出厂默认值，损坏时各自 fail-closed 并留痕。
import { readFile, readdir } from 'node:fs/promises'
import { existsSync, lstatSync } from 'node:fs'
import { join, relative } from 'node:path'
import { C } from '../../shared/app-config.js'
import { CONSTANTS_FILE } from '../../shared/protocol.js'
import { listBundledSkills, readBundleText } from './builtin-defaults.js'
import { parseAgentPresetsText } from './agent-presets-format.js'
import { readJson, writeTextAtomically } from './json-ops.js'
import { assertCanonicalPathWithinRoot } from './workspace-path-guard.js'
import { mergeFactoryBindingsFor, replaceSkillPackage, seedMarkerPath, type SeedMarker } from './workspace-seed.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

/** 修复报告（启动日志与排障取证；UI 不消费） */
interface WorkspaceRepairReport {
  /** 已从出厂恢复的配置文件（.inkmind 内 POSIX 相对路径） */
  restoredFiles: string[]
  /** 损坏原件备份路径（与 restoredFiles 同序；原文件缺失时对应空串） */
  backups: string[]
  /** 已从出厂恢复的技能包 ID */
  restoredSkills: string[]
  /** 校验通过、未改动的出厂配置文件数 */
  intactFiles: number
  /** 校验通过、未改动的出厂技能包数 */
  intactSkills: number
  /** 尊重用户删除语义、未恢复的技能包 ID */
  skippedSkills: string[]
  /** 单项失败（记录后继续，绝不阻断启动） */
  failures: Array<{ target: string; reason: string }>
}

/** 配置文本校验器：解析成功且结构合法返回 true（损坏返回 false，由调用方备份后恢复） */
type ConfigValidator = (text: string) => boolean

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** JSON 对象校验（常量覆盖层：顶层必须是对象，数组/字符串/数字一律判损坏） */
function validateJsonObject(text: string): boolean {
  return parseJsonObject(text) !== null
}

/** models.json 严格形状（与 models-config 写侧同口径）：providers/imageProviders 数组、条目对象 */
function validateModels(text: string): boolean {
  const parsed = parseJsonObject(text)
  if (!parsed) return false
  for (const section of ['providers', 'imageProviders'] as const) {
    const list = parsed[section]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some(entry => !isPlainObject(entry))) return false
  }
  if (parsed.defaultImageModelId !== undefined && parsed.defaultImageModelId !== null && typeof parsed.defaultImageModelId !== 'string') return false
  return true
}

/** { bindings: { agentId: string[] } } 严格形状：bindings 缺失/非对象或值非数组均判损坏 */
function validateBindingsMatrix(text: string, options: { allowDisabled?: boolean } = {}): boolean {
  const parsed = parseJsonObject(text)
  if (!parsed || !isPlainObject(parsed.bindings)) return false
  if (Object.values(parsed.bindings).some(value => !Array.isArray(value))) return false
  if (options.allowDisabled && parsed.disabled !== undefined && !Array.isArray(parsed.disabled)) return false
  return true
}

function validateToolBindings(text: string): boolean {
  return validateBindingsMatrix(text)
}

function validateSkillBindings(text: string): boolean {
  return validateBindingsMatrix(text, { allowDisabled: true })
}

/** directory-mapping.json：按领域分开的「prefix → agentId」字符串映射 */
function validateDirectoryMapping(text: string): boolean {
  const parsed = parseJsonObject(text)
  if (!parsed) return false
  return ['novel', 'screenplay'].every(kind => {
    const section = parsed[kind]
    if (!section || typeof section !== 'object' || Array.isArray(section)) return false
    return Object.values(section as Record<string, unknown>).every(value => typeof value === 'string')
  })
}

/** scope-matrix.json：agentId → list|novel|both 的扁平作用域矩阵 */
function validateScopeMatrix(text: string): boolean {
  const parsed = parseJsonObject(text)
  return parsed !== null && Object.values(parsed).every(value => value === 'list' || value === 'novel' || value === 'both')
}

/** agent-presets.yml 校验：复用代理配置解析单源（YAML 解析 + 官方组合条目结构校验） */
function validateAgentPresets(text: string): boolean {
  try {
    parseAgentPresetsText(text)
    return true
  } catch {
    return false
  }
}

interface ConfigSpec {
  /** 捆绑相对路径（同时是工作空间内相对路径，两侧同名同构） */
  rel: string
  validate: ConfigValidator
}

/** 出厂配置文件清单（唯一真源 = defaults/ 目录结构 + 各读取器的顶层结构口径） */
function configSpecs(): ConfigSpec[] {
  const paths = C().paths
  const agentFile = (name: string, validate: ConfigValidator): ConfigSpec => ({
    rel: join(paths.agentDir, name),
    validate,
  })
  return [
    { rel: CONSTANTS_FILE, validate: validateJsonObject },
    { rel: paths.agentPresetsFile, validate: validateAgentPresets },
    { rel: paths.modelsFile, validate: validateModels },
    agentFile(paths.toolBindingsFile, validateToolBindings),
    agentFile(paths.skillBindingsFile, validateSkillBindings),
    agentFile(paths.directoryMappingFile, validateDirectoryMapping),
    agentFile(paths.scopeMatrixFile, validateScopeMatrix),
  ]
}


/** 值级深比较（覆盖层裁剪用；数组按顺序、对象按键集比较，不含 undefined 语义） */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJsonValue(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return aKeys.length === bKeys.length && aKeys.every(key => Object.hasOwn(b, key) && sameJsonValue(a[key], b[key]))
  }
  return false
}

/** 出厂已删/未改常量键收敛：出厂已无的键整键剔除；与当前出厂值完全相同的键也剔除
 *  （旧版全量快照里的默认值不是用户定制，删掉后升级可拿到新值；用户改过的键原样保留）。
 *  深合并下未知键本就在加载时被忽略并 warn 留痕，滞留只会让每次启动重复告警。 */
function pruneToFactoryKeys(overlay: Record<string, unknown>, factory: Record<string, unknown>, path: string, removed: string[]): void {
  for (const key of Object.keys(overlay)) {
    const child = `${path}${path ? '.' : ''}${key}`
    if (!(key in factory)) {
      delete overlay[key]
      removed.push(child)
      continue
    }
    if (isPlainObject(overlay[key]) && isPlainObject(factory[key])) {
      const nested = overlay[key] as Record<string, unknown>
      pruneToFactoryKeys(nested, factory[key] as Record<string, unknown>, child, removed)
      // 整段都回归出厂默认（或只剩被删键）：整段剔除，避免留空壳段
      if (Object.keys(nested).length === 0) {
        delete overlay[key]
        removed.push(child)
      }
      continue
    }
    if (sameJsonValue(overlay[key], factory[key])) {
      delete overlay[key]
      removed.push(child)
    }
  }
}

/** 覆盖层键收敛执行体：返回是否有键被剔除（缺失/损坏/非对象交给配置修复路径，这里不碰） */
async function pruneOverlayKeys(inkmindDir: string): Promise<boolean> {
  const target = join(inkmindDir, CONSTANTS_FILE)
  let raw: string
  try {
    raw = await readFile(target, 'utf-8')
  } catch {
    return false
  }
  let overlay: unknown
  try {
    overlay = JSON.parse(raw)
  } catch {
    return false
  }
  if (!isPlainObject(overlay)) return false
  let factory: unknown
  try {
    // 复用 app-config 已解析/校验/冻结的出厂快照（启动早期必然已装载），
    // 不再二次读盘解析 180KB 常量文件；动态导入避免 app-config → workspace-init → 本模块的静态环。
    const { getBundledConstantsSnapshot } = await import('../app-config.js')
    factory = getBundledConstantsSnapshot()
  } catch (error) {
    writeLog('warn', 'main', `[workspace-repair] 出厂常量读取失败（跳过覆盖层键收敛）: ${describeError(error)}`)
    return false
  }
  const removed: string[] = []
  pruneToFactoryKeys(overlay, factory as Record<string, unknown>, '', removed)
  if (removed.length === 0) return false
  assertCanonicalPathWithinRoot(inkmindDir, target, { kind: 'file', blockConfig: false })
  await writeTextAtomically(target, `${JSON.stringify(overlay, null, 2)}\n`)
  writeLog('warn', 'main', `[workspace-repair] 覆盖层出厂已删键已剔除: ${removed.join(', ')}`)
  return true
}

/** .inkmind 内相对路径的 POSIX 形态（日志与报告口径；脱离平台分隔符差异） */
function relKey(inkmindDir: string, target: string): string {
  return target.slice(inkmindDir.length).replace(/\\/g, '/').replace(/^\//, '')
}

/** 损坏原件备份：<原文件名><后缀><时间戳>；备份失败向上抛（覆盖前必须留底）。
 *  写盘前复核备份目标围栏：校验与写盘之间的父目录被替换为链接时写入可逃出工作空间（提交前复查） */
async function backupCorruptFile(inkmindDir: string, target: string, raw: string): Promise<string> {
  const backup = `${target}${C().paths.configCorruptBackupSuffix}${Date.now()}`
  assertCanonicalPathWithinRoot(inkmindDir, backup, { allowMissing: true, kind: 'file', blockConfig: false })
  await writeTextAtomically(backup, raw)
  return backup
}

/** 单个出厂配置文件的判定与恢复：'intact'（无需动）/ 'restored'（已恢复）/ 'failed'（保留现状） */
async function repairConfigFile(
  inkmindDir: string,
  spec: ConfigSpec,
): Promise<{ state: 'intact' | 'restored'; backup: string } | { state: 'failed'; reason: string }> {
  const target = join(inkmindDir, spec.rel)
  // allowMissing：缺失正是要恢复的形态之一，围栏按最近存在祖先做包含性复核即可
  assertCanonicalPathWithinRoot(inkmindDir, target, { allowMissing: true, kind: 'file', blockConfig: false })
  let raw: string | null = null
  try {
    raw = await readFile(target, 'utf-8')
  } catch (error) {
    // ENOENT = 缺失（待恢复）；EISDIR/权限等读取故障拿不到原文，备份无从留底，按失败记录不盲写
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'failed', reason: `读取失败：${describeError(error)}` }
  }
  if (raw !== null && spec.validate(raw)) return { state: 'intact', backup: '' }
  const backup = raw === null ? '' : await backupCorruptFile(inkmindDir, target, raw)
  const content = await readBundleText(spec.rel)
  // 写前复核（workspace-path-guard 的提交前复查契约）：读取校验与落盘之间的 TOCTOU
  // （父目录被替换为符号链接/junction）不得让恢复写入逃出工作空间
  assertCanonicalPathWithinRoot(inkmindDir, target, { allowMissing: true, kind: 'file', blockConfig: false })
  await writeTextAtomically(target, content)
  return { state: 'restored', backup }
}

/** 出厂技能包健康判定：'missing'（目录不在）/ 'corrupt'（目录在但内容损坏）/ 'intact' */
async function inspectSkillPackage(bundleDir: string, target: string): Promise<'missing' | 'corrupt' | 'intact'> {
  if (!existsSync(target)) return 'missing'
  try {
    // 目标包与 SKILL.md 必须是普通目录/普通文件：符号链接（含 junction）即便内容可读也判损坏，
    // 避免链接包被认作完好或被替换流程沿链接操作
    const targetRoot = lstatSync(target)
    if (targetRoot.isSymbolicLink() || !targetRoot.isDirectory()) return 'corrupt'
    const manifestPath = join(target, 'SKILL.md')
    const manifestInfo = lstatSync(manifestPath)
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) return 'corrupt'
    const manifest = await readFile(manifestPath, 'utf-8')
    if (!manifest.replace(/^\uFEFF/, '').trim()) return 'corrupt'
  } catch {
    return 'corrupt'
  }
  // 出厂包内每个文件都必须在盘：脚本/引用被删会让技能推迟到执行时才暴露问题。
  // 目标包与出厂包各做一次递归 readdir 后按相对路径集合比对，替代「逐文件 existsSync」
  // （全部出厂技能包 × 每包多个文件 = 数百次 stat；Windows 上这是启动期实打实的 I/O 开销）。
  // 目标树内任何链接/非常规条目一律判损坏，不得以链接顶替出厂文件。
  const [bundleEntries, targetEntries] = await Promise.all([
    readdir(bundleDir, { recursive: true }),
    readdir(target, { recursive: true, withFileTypes: true }),
  ])
  const present = new Set<string>()
  for (const entry of targetEntries) {
    if (entry.isSymbolicLink() || !(entry.isFile() || entry.isDirectory())) return 'corrupt'
    present.add(relative(target, join(entry.parentPath, entry.name)).replace(/\\/g, '/'))
  }
  for (const entry of bundleEntries) {
    if (!present.has(entry.replace(/\\/g, '/'))) return 'corrupt'
  }
  return 'intact'
}

/** 技能包恢复（含出厂绑定合并：新交付的出厂技能缺绑定即对模型不可见） */
async function restoreSkillPackage(inkmindDir: string, bundleDir: string, target: string, skillId: string): Promise<void> {
  await replaceSkillPackage(inkmindDir, bundleDir, target)
  if (!(await mergeFactoryBindingsFor(inkmindDir, [skillId]))) throw new Error('出厂技能绑定合并失败')
}

/**
 * 工作空间配置修复入口（工作空间初始化末尾调用，每次启动执行）。
 * 单项失败只记录不抛出：修复是兜底能力，配置问题不得阻断应用启动。
 */
export async function repairWorkspaceConfig(inkmindDir: string): Promise<WorkspaceRepairReport> {
  const report: WorkspaceRepairReport = {
    restoredFiles: [],
    backups: [],
    restoredSkills: [],
    intactFiles: 0,
    intactSkills: 0,
    skippedSkills: [],
    failures: [],
  }

  // ── 出厂配置文件：缺失或损坏 → 备份 + 从捆绑恢复 ──
  // 7 个目标互不重叠、恢复各写各的目标与备份：读取校验并行（每次启动都付，
  // Windows 上 7 次串行小文件读收敛为一次最慢值）；结果按 specs 序回收，报告顺序
  // 与常量恢复标记判定保持确定。单项失败降级为 failed 记录，不阻断其余项（修复
  // 是兜底能力，配置问题不得阻断应用启动）。
  let constantsRestored = false
  const specs = configSpecs()
  const repairResults = await Promise.all(specs.map(spec =>
    repairConfigFile(inkmindDir, spec).catch(error => ({ state: 'failed' as const, reason: describeError(error) })),
  ))
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]!
    const result = repairResults[index]!
    const key = relKey(inkmindDir, join(inkmindDir, spec.rel))
    if (result.state === 'intact') {
      report.intactFiles++
      continue
    }
    if (result.state === 'failed') {
      report.failures.push({ target: key, reason: result.reason })
      writeLog('error', 'main', `[workspace-repair] 配置恢复失败（保留现状）: ${key} ${result.reason}`)
      continue
    }
    report.restoredFiles.push(key)
    report.backups.push(result.backup)
    writeLog(
      'warn',
      'main',
      `[workspace-repair] 配置已从出厂默认值恢复: ${key}（${result.backup ? `损坏原件备份 ${relKey(inkmindDir, result.backup)}` : '原文件缺失'}）`,
    )
    if (spec.rel === CONSTANTS_FILE) constantsRestored = true
  }
  // 常量覆盖层落盘后必须重载：主进程快照是 preload 同步取数通道的唯一数据源
  // 出厂已删键收敛（覆盖层残留键剔除）同样需要重载才能让快照丢掉陈旧键
  let overlayPruned = false
  try {
    overlayPruned = await pruneOverlayKeys(inkmindDir)
  } catch (error) {
    report.failures.push({ target: CONSTANTS_FILE, reason: `覆盖层键收敛失败：${describeError(error)}` })
    writeLog('error', 'main', `[workspace-repair] 覆盖层键收敛失败（保留现状）: ${describeError(error)}`)
  }
  if (constantsRestored || overlayPruned) {
    try {
      const { reloadAppConstants } = await import('../app-config.js')
      reloadAppConstants()
    } catch (error) {
      report.failures.push({ target: CONSTANTS_FILE, reason: `重载常量失败：${describeError(error)}` })
      writeLog('error', 'main', `[workspace-repair] 常量覆盖层恢复后重载失败: ${describeError(error)}`)
    }
  }

  // ── 出厂技能包：缺失（未交付）/ 内容损坏 → 整包恢复；已交付且被用户删除 → 尊重删除 ──
  const marker = await readJson<SeedMarker | null>(seedMarkerPath(inkmindDir), null)
  const delivered = new Set(Array.isArray(marker?.seededSkills) ? marker.seededSkills : [])
  let bundled: Array<{ id: string; dir: string }> = []
  try {
    bundled = await listBundledSkills()
  } catch (error) {
    report.failures.push({ target: C().paths.skillsDir, reason: `出厂技能目录读取失败：${describeError(error)}` })
    writeLog('error', 'main', `[workspace-repair] 出厂技能目录读取失败: ${describeError(error)}`)
  }
  // 健康检查只读且各技能目录互不依赖：并行探测（每个出厂包的递归 readdir + 逐文件统计
  // 是启动期纯 I/O 等待）。恢复仍按出厂清单顺序串行——restoreSkillPackage 会合并
  // skill-bindings.json，并发写同一文件会互相覆盖。
  const inspections = await Promise.all(bundled.map(async skill => {
    const target = join(inkmindDir, C().paths.skillsDir, skill.id)
    try {
      return { skill, target, state: await inspectSkillPackage(skill.dir, target), error: null }
    } catch (error) {
      return { skill, target, state: 'corrupt' as const, error }
    }
  }))
  for (const { skill, target, state, error: inspectError } of inspections) {
    try {
      if (inspectError) throw inspectError
      if (state === 'intact') {
        report.intactSkills++
        continue
      }
      if (state === 'missing' && delivered.has(skill.id)) {
        report.skippedSkills.push(skill.id)
        continue
      }
      await restoreSkillPackage(inkmindDir, skill.dir, target, skill.id)
      report.restoredSkills.push(skill.id)
      writeLog('warn', 'main', `[workspace-repair] 技能包已从出厂恢复: ${skill.id}（${state === 'missing' ? '目录缺失' : '内容损坏'}）`)
    } catch (error) {
      report.failures.push({ target: `${C().paths.skillsDir}/${skill.id}`, reason: describeError(error) })
      writeLog('error', 'main', `[workspace-repair] 技能包恢复失败（保留现状）: ${skill.id} ${describeError(error)}`)
    }
  }

  const restored = report.restoredFiles.length + report.restoredSkills.length
  if (restored > 0 || report.failures.length > 0 || report.skippedSkills.length > 0) {
    writeLog(
      restored > 0 ? 'warn' : 'info',
      'main',
      `[workspace-repair] 工作空间配置修复完成: 恢复配置 ${report.restoredFiles.length} 项 / 技能 ${report.restoredSkills.length} 项，` +
      `完好 ${report.intactFiles} 配置 + ${report.intactSkills} 技能，尊重删除 ${report.skippedSkills.length} 项，失败 ${report.failures.length} 项`,
    )
  }
  return report
}
