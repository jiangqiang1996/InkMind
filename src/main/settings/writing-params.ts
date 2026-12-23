// 写作参数主进程唯一读写与生效解析入口（工作空间默认 + 项目覆盖，全部为结构化 JSON）。
//
// 固定位置（两者都是应用管理的 .inkmind 隐藏元数据，不进目录树/版本历史/模型文件访问范围）：
// - 工作空间默认：<工作空间>/.inkmind/writing-params.json  → { schemaVersion, params }
// - 项目覆盖：<项目>/.inkmind/writing-params.json          → { schemaVersion, overrides }
//
// 生效（按字段独立）：项目覆盖 > 工作空间默认 > 出厂默认。
// 不提供模型写入口——作者经可视化面板（IPC）修改，模型只能经 get_writing_params 读取。
import { join } from 'node:path'
import { copyFile, rm } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { hashString } from '../../shared/hash.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { detectProjectKind } from '../fs/project-kind.js'
import { readTextIfExists } from '../fs/read-text.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import {
  WRITING_PARAM_KEYS,
  WRITING_PARAMS_SCHEMA_VERSION,
  factoryWritingParams,
  factoryWritingParamRange,
  isWritingParamKey,
  normalizeWritingParamRange,
  validateWritingParamRange,
  writingParamKeysForKind,
  writingParamSpec,
  type GlobalWritingParamsPayload,
  type GlobalWritingParamsSaveRequest,
  type ProjectWritingParamsPayload,
  type ProjectWritingParamsSaveRequest,
  type WritingParamKey,
  type WritingParamRange,
  type WritingParamSource,
  type WritingParamsToolParam,
  type WritingParamsToolResult,
  type WritingParamWarning,
} from '../../shared/project-writing-params.js'
import type { WordRange } from '../../shared/writing-range.js'
import type { ScriptRanges } from '../../shared/script-format.js'
import { withSettingsFileLock } from './settings-write-queue.js'

const WRITING_PARAMS_FILE = 'writing-params.json'

type ParamMap = Partial<Record<WritingParamKey, WritingParamRange>>

export function projectWritingParamsPath(cwd: string): string {
  return join(cwd, INKMIND_DIR, WRITING_PARAMS_FILE)
}

export function globalWritingParamsPath(workspaceRoot: string): string {
  return join(workspaceRoot, INKMIND_DIR, WRITING_PARAMS_FILE)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalParams(params: ParamMap): string {
  const ordered: Record<string, WritingParamRange> = {}
  for (const key of WRITING_PARAM_KEYS) {
    const value = params[key]
    if (value) ordered[key] = { min: value.min, max: value.max }
  }
  return JSON.stringify(ordered)
}

function revisionOfParams(params: ParamMap): string {
  return hashString(canonicalParams(params))
}

function overallRevision(globalExplicit: ParamMap, projectOverrides: ParamMap): string {
  return hashString(`${revisionOfParams(globalExplicit)}:${revisionOfParams(projectOverrides)}`)
}

/** 读取单个字段：必须是 { min, max } 对象，保存入口唯一校验口径 */
function validateSaveParam(key: WritingParamKey, raw: unknown): WritingParamRange {
  const error = validateWritingParamRange(key, raw)
  if (error) throw new Error(error)
  return normalizeWritingParamRange(key, raw)!
}

function assertKnownParamKeys(record: Record<string, unknown>, label: string): void {
  const unknown = Object.keys(record).filter(key => !isWritingParamKey(key))
  if (unknown.length > 0) throw new Error(`${label}不支持字段：${unknown.join('、')}`)
}

function stringifyGlobalFile(params: ParamMap): string {
  const ordered: ParamMap = {}
  for (const key of WRITING_PARAM_KEYS) {
    const value = params[key]
    if (value) ordered[key] = { min: value.min, max: value.max }
  }
  return `${JSON.stringify({ schemaVersion: WRITING_PARAMS_SCHEMA_VERSION, params: ordered }, null, 2)}\n`
}

function stringifyProjectFile(overrides: ParamMap): string {
  const ordered: ParamMap = {}
  for (const key of WRITING_PARAM_KEYS) {
    const value = overrides[key]
    if (value) ordered[key] = { min: value.min, max: value.max }
  }
  return `${JSON.stringify({ schemaVersion: WRITING_PARAMS_SCHEMA_VERSION, overrides: ordered }, null, 2)}\n`
}

// ── 工作空间默认 ─────────────────────────────────────────────────────────────

type FileState = 'missing' | 'current' | 'invalid' | 'unsupported'

interface LoadedGlobal {
  rawState: FileState
  /** 文件里显式写入的值（缺失字段 = 回退出厂默认） */
  params: ParamMap
  revision: string
  warnings: WritingParamWarning[]
}

interface LoadedProject {
  rawState: FileState
  overrides: ParamMap
  revision: string
  warnings: WritingParamWarning[]
}

function readParamObject(
  raw: unknown,
  scope: 'global' | 'project',
  label: string,
): { values: ParamMap; warnings: WritingParamWarning[] } {
  const values: ParamMap = {}
  const warnings: WritingParamWarning[] = []
  if (raw === undefined) return { values, warnings }
  if (!isPlainObject(raw)) {
    warnings.push({ code: 'INVALID_FIELD', scope, message: `${label}必须是 JSON 对象，已忽略并使用回退值` })
    return { values, warnings }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isWritingParamKey(key)) {
      warnings.push({ code: 'UNKNOWN_FIELD', scope, key, message: `${label}包含未知字段 ${key}，已忽略` })
      continue
    }
    const normalized = normalizeWritingParamRange(key, value)
    if (normalized === null) {
      warnings.push({ code: 'INVALID_FIELD', scope, key, message: `${label}字段 ${key} 的区间值非法，已忽略并使用回退值` })
      continue
    }
    values[key] = normalized
  }
  return { values, warnings }
}

async function readGlobalFile(root: string): Promise<LoadedGlobal> {
  const path = globalWritingParamsPath(root)
  let rawText: string | null
  try {
    rawText = await readTextIfExists(path)
  } catch {
    return {
      rawState: 'invalid',
      params: {},
      revision: revisionOfParams({}),
      warnings: [{ code: 'INVALID_JSON', scope: 'global', message: '工作空间默认写作参数文件无法读取，已回退到出厂默认' }],
    }
  }
  if (rawText === null) {
    return { rawState: 'missing', params: {}, revision: revisionOfParams({}), warnings: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return {
      rawState: 'invalid',
      params: {},
      revision: revisionOfParams({}),
      warnings: [{ code: 'INVALID_JSON', scope: 'global', message: '工作空间默认写作参数文件不是合法 JSON，已回退到出厂默认' }],
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      rawState: 'invalid',
      params: {},
      revision: revisionOfParams({}),
      warnings: [{ code: 'INVALID_JSON', scope: 'global', message: '工作空间默认写作参数文件顶层必须是对象，已回退到出厂默认' }],
    }
  }
  if (parsed.schemaVersion !== WRITING_PARAMS_SCHEMA_VERSION) {
    return {
      rawState: 'unsupported',
      params: {},
      revision: revisionOfParams({}),
      warnings: [{
        code: 'UNSUPPORTED_SCHEMA',
        scope: 'global',
        message: `工作空间默认写作参数 schemaVersion=${String(parsed.schemaVersion)} 不受支持，已按出厂默认只读回退`,
      }],
    }
  }
  const picked = readParamObject(parsed.params, 'global', '工作空间默认写作参数')
  return {
    rawState: 'current',
    params: picked.values,
    revision: revisionOfParams(picked.values),
    warnings: picked.warnings,
  }
}

/** 读取工作空间默认（缺文件按出厂默认，不落盘） */
async function loadGlobal(): Promise<{ root: string | null; loaded: LoadedGlobal }> {
  const root = await getWorkspaceRoot().catch(() => null)
  if (!root) {
    return {
      root: null,
      loaded: { rawState: 'missing', params: {}, revision: revisionOfParams({}), warnings: [] },
    }
  }
  return { root, loaded: await readGlobalFile(root) }
}

function buildGlobalPayload(loaded: LoadedGlobal): GlobalWritingParamsPayload {
  const factory = factoryWritingParams()
  const params = {} as Record<WritingParamKey, WritingParamRange>
  const sources = {} as Record<WritingParamKey, 'global' | 'factory'>
  for (const key of WRITING_PARAM_KEYS) {
    const explicit = loaded.params[key]
    params[key] = explicit ?? factory[key]
    sources[key] = explicit ? 'global' : 'factory'
  }
  return {
    schemaVersion: WRITING_PARAMS_SCHEMA_VERSION,
    revision: loaded.revision,
    params,
    sources,
    factory,
    warnings: loaded.warnings,
  }
}

export async function getGlobalWritingParams(): Promise<GlobalWritingParamsPayload> {
  const { loaded } = await loadGlobal()
  return buildGlobalPayload(loaded)
}

/** 对外自服务 writing 段兼容读取：{ chapterWords: {min,max}, episodeSeconds: {min,max} } */
export async function readGlobalWritingParamsPlain(): Promise<Record<'chapterWords' | 'episodeSeconds', WritingParamRange>> {
  const payload = await getGlobalWritingParams()
  return {
    chapterWords: payload.params['novel.chapterWords'],
    episodeSeconds: payload.params['screenplay.episodeSeconds'],
  }
}

async function writeGlobalValues(
  root: string,
  values: Record<string, unknown>,
  expectedRevision?: string,
  mode: 'replace' | 'merge' = 'replace',
): Promise<GlobalWritingParamsPayload> {
  const keys = Object.keys(values)
  if (keys.length > 0) {
    const unknown = keys.filter(key => !isWritingParamKey(key))
    if (unknown.length > 0) throw new Error(`写作参数不支持字段：${unknown.join('、')}`)
  }
  return withSettingsFileLock(async () => {
    const current = await readGlobalFile(root)
    if (current.rawState === 'unsupported') {
      throw new Error('工作空间默认写作参数文件来自更高版本，拒绝覆盖；请升级软件或手动处理该文件')
    }
    if (current.rawState === 'invalid') await backupCorruptWritingParams(globalWritingParamsPath(root))
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw new Error('写作参数已在其他窗口或位置修改，请重新加载后再保存')
    }
    const next: ParamMap = mode === 'merge' ? { ...current.params } : {}
    for (const [key, raw] of Object.entries(values)) {
      if (!isWritingParamKey(key)) continue
      next[key] = validateSaveParam(key, raw)
    }
    await writeTextAtomically(globalWritingParamsPath(root), stringifyGlobalFile(next))
    return buildGlobalPayload({
      rawState: 'current',
      params: next,
      revision: revisionOfParams(next),
      warnings: [],
    })
  })
}

/** 保存工作空间默认（整组替换：未给字段恢复出厂默认；带 expectedRevision 做并发保护） */
export async function saveGlobalWritingParams(input: GlobalWritingParamsSaveRequest): Promise<GlobalWritingParamsPayload> {
  if (!isPlainObject(input) || !isPlainObject(input.params)) throw new Error('工作空间默认写作参数格式无效')
  const root = await getWorkspaceRoot()
  if (!root) throw new Error('工作空间未初始化')
  if (input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string') throw new Error('写作参数版本号无效')
  return writeGlobalValues(root, input.params, input.expectedRevision, 'replace')
}

/** 局部合并工作空间默认（对外自服务 set_setting 的单字段修改语义） */
export async function mergeGlobalWritingParams(params: Partial<Record<WritingParamKey, WritingParamRange>>): Promise<GlobalWritingParamsPayload> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error('工作空间未初始化')
  return writeGlobalValues(root, params as Record<string, unknown>, undefined, 'merge')
}

// ── 项目覆盖 ─────────────────────────────────────────────────────────────────

/** 损坏的写作参数文件在覆盖前留底（与工作空间配置修复同后缀）：一次坏编辑不该被下一次保存静默销毁。
 *  备份失败即拒绝覆盖——宁可让用户先处理文件，也不丢原始字节。 */
async function backupCorruptWritingParams(path: string): Promise<void> {
  const backup = `${path}${C().paths.configCorruptBackupSuffix}${Date.now()}`
  try {
    await copyFile(path, backup)
  } catch (error) {
    throw new Error(`写作参数文件已损坏且无法备份，拒绝覆盖（请手动处理该文件）：${path}（${(error as Error).message}）`)
  }
}

function hashProjectOverrides(overrides: ParamMap): string {
  return revisionOfParams(overrides)
}

function buildLoadedProject(
  rawState: FileState,
  overrides: ParamMap,
  warnings: WritingParamWarning[],
): LoadedProject {
  return {
    rawState,
    overrides,
    revision: hashProjectOverrides(overrides),
    warnings,
  }
}

async function readProjectFile(cwd: string): Promise<LoadedProject> {
  const path = projectWritingParamsPath(cwd)
  let rawText: string | null
  try {
    rawText = await readTextIfExists(path)
  } catch {
    return buildLoadedProject('invalid', {}, [{
      code: 'INVALID_JSON', scope: 'project', message: '项目写作参数文件无法读取，已回退到继承值',
    }])
  }
  if (rawText === null) return buildLoadedProject('missing', {}, [])
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return buildLoadedProject('invalid', {}, [{
      code: 'INVALID_JSON', scope: 'project', message: '项目写作参数文件不是合法 JSON，已回退到继承值',
    }])
  }
  if (!isPlainObject(parsed)) {
    return buildLoadedProject('invalid', {}, [{
      code: 'INVALID_JSON', scope: 'project', message: '项目写作参数文件顶层必须是对象，已回退到继承值',
    }])
  }
  if (parsed.schemaVersion !== WRITING_PARAMS_SCHEMA_VERSION) {
    if ('schemaVersion' in parsed) {
      return buildLoadedProject('unsupported', {}, [{
        code: 'UNSUPPORTED_SCHEMA',
        scope: 'project',
        message: `项目写作参数 schemaVersion=${String(parsed.schemaVersion)} 不受支持，已按继承值只读回退`,
      }])
    }
    return buildLoadedProject('invalid', {}, [{
      code: 'INVALID_JSON', scope: 'project', message: '项目写作参数文件缺少 schemaVersion，已回退到继承值',
    }])
  }
  const picked = readParamObject(parsed.overrides, 'project', '项目写作参数覆盖')
  return buildLoadedProject('current', picked.values, picked.warnings)
}

/** 保存项目覆盖（整组替换：未出现在 overrides 的字段 = 恢复继承；带并发保护） */
export async function saveProjectWritingParams(
  cwd: string,
  input: ProjectWritingParamsSaveRequest,
  kind?: WorkKind,
): Promise<ProjectWritingParamsPayload> {
  const resolvedKind = kind ?? detectProjectKind(cwd) ?? 'novel'
  if (!isPlainObject(input) || !isPlainObject(input.overrides)) throw new Error('项目写作参数格式无效')
  if (input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string') throw new Error('项目写作参数版本号无效')
  const rawOverrides = input.overrides
  assertKnownParamKeys(rawOverrides, '项目写作参数')
  const allowed = new Set(writingParamKeysForKind(resolvedKind))
  const next: ParamMap = {}
  for (const [key, raw] of Object.entries(rawOverrides)) {
    if (!isWritingParamKey(key)) continue
    if (!allowed.has(key)) throw new Error(`项目写作参数不支持字段：${key}（不适用于当前作品类型）`)
    if (raw === undefined || raw === null) continue
    next[key] = validateSaveParam(key, raw)
  }
  await withSettingsFileLock(async () => {
    const current = await readProjectFile(cwd)
    if (current.rawState === 'unsupported') {
      throw new Error('项目写作参数文件来自更高版本，拒绝覆盖；请升级软件或手动处理该文件')
    }
    if (current.rawState === 'invalid') await backupCorruptWritingParams(projectWritingParamsPath(cwd))
    // 版本号比对必须与下发给 UI 的 projectRevision 同口径（都只看当前作品类型的覆盖）：
    // 文件里残留另一类型的键时，用未过滤的 revision 比会让保存永远被判「已修改」
    const currentForKind = pickOverridesForKind(current.overrides, resolvedKind)
    if (input.expectedRevision !== undefined && input.expectedRevision !== revisionOfParams(currentForKind)) {
      throw new Error('项目写作参数已在其他窗口修改，请重新加载后再保存')
    }
    // 保留另一作品类型的覆盖（手工编辑 / 类型判定变化留下的键）：本次保存只整组替换当前类型，
    // 不因一次小说保存顺手删掉剧本的覆盖
    const foreign: ParamMap = {}
    for (const [key, value] of Object.entries(current.overrides)) {
      if (isWritingParamKey(key) && !allowed.has(key)) foreign[key] = value
    }
    const merged = { ...foreign, ...next }
    if (Object.keys(merged).length === 0) {
      await rm(projectWritingParamsPath(cwd), { force: true })
      return
    }
    await writeTextAtomically(projectWritingParamsPath(cwd), stringifyProjectFile(merged))
  })
  return resolveProjectWritingParams(cwd, resolvedKind)
}

// ── 生效解析 ─────────────────────────────────────────────────────────────────

function buildProjectPayload(
  kind: WorkKind,
  globalExplicit: ParamMap,
  projectOverrides: ParamMap,
  warnings: WritingParamWarning[],
): ProjectWritingParamsPayload {
  const factory = factoryWritingParams()
  const globalEffective = {} as Record<WritingParamKey, WritingParamRange>
  const globalSources = {} as Record<WritingParamKey, 'global' | 'factory'>
  for (const key of WRITING_PARAM_KEYS) {
    const explicit = globalExplicit[key]
    globalEffective[key] = explicit ?? factory[key]
    globalSources[key] = explicit ? 'global' : 'factory'
  }
  const keys = writingParamKeysForKind(kind)
  const project: ParamMap = {}
  const effective: ParamMap = {}
  const sources: Partial<Record<WritingParamKey, WritingParamSource>> = {}
  const inherited: ProjectWritingParamsPayload['inherited'] = {}
  for (const key of keys) {
    const own = projectOverrides[key]
    const inheritedValue = globalEffective[key]
    inherited[key] = { value: inheritedValue, source: globalSources[key] }
    if (own) {
      project[key] = own
      effective[key] = own
      sources[key] = 'project'
    } else {
      effective[key] = inheritedValue
      sources[key] = globalSources[key]
    }
  }
  return {
    schemaVersion: WRITING_PARAMS_SCHEMA_VERSION,
    kind,
    revision: overallRevision(globalExplicit, pickOverridesForKind(projectOverrides, kind)),
    globalRevision: revisionOfParams(globalExplicit),
    projectRevision: revisionOfParams(pickOverridesForKind(projectOverrides, kind)),
    project,
    global: globalEffective,
    effective,
    sources,
    inherited,
    warnings,
  }
}

function pickOverridesForKind(overrides: ParamMap, kind: WorkKind): ParamMap {
  const filtered: ParamMap = {}
  for (const key of writingParamKeysForKind(kind)) {
    const value = overrides[key]
    if (value) filtered[key] = value
  }
  return filtered
}

/** 解析项目生效写作参数（每字段独立回退），所有工具、外部 MCP 与界面读取同一真源 */
export async function resolveProjectWritingParams(cwd: string, kind?: WorkKind): Promise<ProjectWritingParamsPayload> {
  const resolvedKind = kind ?? detectProjectKind(cwd) ?? 'novel'
  const { loaded: globalLoaded } = await loadGlobal()
  const projectLoaded = await readProjectFile(cwd)
  const allowed = new Set(writingParamKeysForKind(resolvedKind))
  const warnings: WritingParamWarning[] = [...globalLoaded.warnings]
  for (const warning of projectLoaded.warnings) warnings.push(warning)
  // 当前类型不适用字段在读取时忽略并告警（文件保留，不擅自删改）
  const projectOverrides: ParamMap = {}
  for (const [key, value] of Object.entries(projectLoaded.overrides) as Array<[WritingParamKey, WritingParamRange]>) {
    if (allowed.has(key)) projectOverrides[key] = value
    else if (!warnings.some(item => item.scope === 'project' && item.key === key && item.code === 'UNKNOWN_FIELD')) {
      warnings.push({ code: 'UNKNOWN_FIELD', scope: 'project', key, message: `项目写作参数覆盖字段 ${key} 不适用于当前作品类型，已忽略` })
    }
  }
  return buildProjectPayload(resolvedKind, globalLoaded.params, projectOverrides, warnings)
}

/** 当前项目生效章节字数区间（无项目 cwd 时仅用工作空间默认/出厂） */
export async function resolveChapterWordRange(cwd?: string | null): Promise<WordRange> {
  if (!cwd) {
    const { loaded } = await loadGlobal()
    return loaded.params['novel.chapterWords'] ?? factoryWritingParamRange('novel.chapterWords')
  }
  const payload = await resolveProjectWritingParams(cwd)
  return payload.effective['novel.chapterWords'] ?? factoryWritingParamRange('novel.chapterWords')
}

/** 当前项目生效剧本单集时长区间（无项目 cwd 时仅用工作空间默认/出厂） */
export async function resolveScriptRanges(cwd?: string | null): Promise<ScriptRanges> {
  if (!cwd) {
    const { loaded } = await loadGlobal()
    const seconds = loaded.params['screenplay.episodeSeconds'] ?? factoryWritingParamRange('screenplay.episodeSeconds')
    return { seconds }
  }
  const payload = await resolveProjectWritingParams(cwd)
  const seconds = payload.effective['screenplay.episodeSeconds'] ?? factoryWritingParamRange('screenplay.episodeSeconds')
  return { seconds }
}

// ── 模型工具回执（内置 get_writing_params 与外部 MCP 共用） ──────────────────

function toolParam(key: WritingParamKey, range: WritingParamRange, source: WritingParamSource): WritingParamsToolParam {
  return { min: range.min, max: range.max, unit: writingParamSpec(key).unit, source }
}

/** 工作空间级会话（无当前项目）：返回工作空间默认/出厂的全部字段 */
export async function buildGlobalWritingParamsToolResult(): Promise<WritingParamsToolResult> {
  const payload = await getGlobalWritingParams()
  const params: Partial<Record<WritingParamKey, WritingParamsToolParam>> = {}
  for (const key of WRITING_PARAM_KEYS) {
    params[key] = toolParam(key, payload.params[key], payload.sources[key])
  }
  return {
    schemaVersion: WRITING_PARAMS_SCHEMA_VERSION,
    scope: 'global',
    revision: payload.revision,
    params,
    warnings: payload.warnings,
  }
}

/** 项目会话/外部 MCP：返回当前作品类型适用字段的生效值、单位与来源 */
export async function buildProjectWritingParamsToolResult(
  cwd: string,
  kind?: WorkKind,
  projectId?: string,
): Promise<WritingParamsToolResult> {
  const payload = await resolveProjectWritingParams(cwd, kind)
  const params: Partial<Record<WritingParamKey, WritingParamsToolParam>> = {}
  for (const key of writingParamKeysForKind(payload.kind)) {
    const range = payload.effective[key]
    if (range) params[key] = toolParam(key, range, payload.sources[key] ?? 'factory')
  }
  return {
    schemaVersion: WRITING_PARAMS_SCHEMA_VERSION,
    scope: 'project',
    ...(projectId ? { projectId } : {}),
    kind: payload.kind,
    revision: payload.revision,
    params,
    warnings: payload.warnings,
  }
}
