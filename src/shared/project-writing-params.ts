// 写作参数（小说/剧本共用契约）：字段注册表、结构化 JSON 存储形状、校验与工具/IPC 载荷。
//
// 存储（均为主进程管理的固定 JSON 文件，不再使用 YAML 文本或 00-剧本设定.md 数字）：
// - 工作空间默认：<工作空间>/.inkmind/writing-params.json  → { schemaVersion, params }
// - 项目覆盖：<项目>/.inkmind/writing-params.json          → { schemaVersion, overrides }
//
// 生效优先级（按字段独立）：项目覆盖 > 工作空间默认 > 出厂默认。
// 值恒为 JSON 原生数字区间 { min, max }（min == max 表示固定目标），单位由字段注册表定义。
import { C } from './app-config.js'
import type { WorkKind } from './work-kind.js'
import { parseWordRange } from './writing-range.js'

export const WRITING_PARAMS_SCHEMA_VERSION = 1

export const WRITING_PARAM_KEYS = [
  'novel.chapterWords',
  'screenplay.episodeSeconds',
] as const

export type WritingParamKey = typeof WRITING_PARAM_KEYS[number]
export type WritingParamDomain = 'novel' | 'screenplay'
export type WritingParamSource = 'project' | 'global' | 'factory'
export type WritingParamUnit = 'word' | 'second'

/** 结构化区间值：JSON 直接存储，不使用 "min-max" 文本 */
export interface WritingParamRange {
  min: number
  max: number
}

export interface WritingParamSpec {
  key: WritingParamKey
  domain: WritingParamDomain
  /** 界面短键（沿用既有 DOM testid/兼容命名：chapterWords / seconds） */
  field: 'chapterWords' | 'seconds'
  label: string
  unit: WritingParamUnit
  unitLabel: string
  desc: string
  /** 取值下限（正整数；0 仅用于未来可空配置） */
  minValue: number
  /** 是否允许 min === max（固定目标值） */
  allowExact: boolean
}

export const WRITING_PARAM_SPECS: readonly WritingParamSpec[] = [
  {
    key: 'novel.chapterWords',
    domain: 'novel',
    field: 'chapterWords',
    label: '章节字数区间',
    unit: 'word',
    unitLabel: '字',
    desc: '单章正文的合法字数区间；小说章节写入、提交、字数统计与校验共用。',
    minValue: 1,
    allowExact: true,
  },
  {
    key: 'screenplay.episodeSeconds',
    domain: 'screenplay',
    field: 'seconds',
    label: '单集时长',
    unit: 'second',
    unitLabel: '秒',
    desc: '剧本单集总时长的唯一硬约束区间；按全部场次的自动估算之和核对，单场时长只估算展示、不设门槛。',
    minValue: 1,
    allowExact: true,
  },
]

export function writingParamSpec(key: WritingParamKey): WritingParamSpec {
  const spec = WRITING_PARAM_SPECS.find(item => item.key === key)
  if (!spec) throw new Error(`未知写作参数：${String(key)}`)
  return spec
}

export function isWritingParamKey(value: unknown): value is WritingParamKey {
  return typeof value === 'string' && (WRITING_PARAM_KEYS as readonly string[]).includes(value)
}

export function writingParamKeysForDomain(domain: WritingParamDomain): WritingParamKey[] {
  return WRITING_PARAM_SPECS.filter(spec => spec.domain === domain).map(spec => spec.key)
}

export function writingParamKeysForKind(kind: WorkKind): WritingParamKey[] {
  return writingParamKeysForDomain(kind === 'screenplay' ? 'screenplay' : 'novel')
}

/** 出厂默认区间（真源 defaults/constants.json writing 段；非法配置按取值上限兜底，不阻断读写） */
export function factoryWritingParamRange(key: WritingParamKey): WritingParamRange {
  const cfg = C().writing
  const fallback = (): WritingParamRange => ({ min: 1, max: cfg.rangeMaxValue })
  if (key === 'novel.chapterWords') return parseWordRange(cfg.defaultChapterWords) ?? fallback()
  return parseWordRange(cfg.screenplay.defaultEpisodeSeconds) ?? fallback()
}

export function factoryWritingParams(): Record<WritingParamKey, WritingParamRange> {
  return {
    'novel.chapterWords': factoryWritingParamRange('novel.chapterWords'),
    'screenplay.episodeSeconds': factoryWritingParamRange('screenplay.episodeSeconds'),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 结构化区间校验（唯一口径，前后端/工具共用）：返回中文错误；合法返回 null。
 * 入参必须已经是 { min, max } 对象——不接受 "2100-2500" 文本。
 */
export function validateWritingParamRange(key: WritingParamKey, value: unknown): string | null {
  const spec = writingParamSpec(key)
  if (!isPlainObject(value)) return `${spec.label}必须是 { min, max } 形式的区间对象`
  const unknown = Object.keys(value).filter(field => field !== 'min' && field !== 'max')
  if (unknown.length > 0) return `${spec.label}区间不支持字段：${unknown.join('、')}`
  const { min, max } = value
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
    return `${spec.label}下限与上限必须都是整数`
  }
  if (min < spec.minValue) return `${spec.label}下限不能小于 ${spec.minValue}`
  const maxValue = C().writing.rangeMaxValue
  if (max > maxValue) return `${spec.label}上限不能大于 ${maxValue}`
  if (spec.allowExact ? min > max : min >= max) return `${spec.label}下限不能${spec.allowExact ? '大于' : '大于等于'}上限`
  return null
}

export function normalizeWritingParamRange(key: WritingParamKey, value: unknown): WritingParamRange | null {
  if (validateWritingParamRange(key, value) !== null) return null
  const range = value as WritingParamRange
  return { min: range.min, max: range.max }
}

/**
 * 历史/自服务入口兼容解析：接受结构化对象或旧「下限-上限」文本，返回规范化区间或错误。
 * 仅用于迁移与 get_settings/set_setting 兼容；落盘一律写结构化对象，IPC 保存入口只接受对象。
 */
export function parseWritingParamInput(value: unknown, key: WritingParamKey): { range: WritingParamRange } | { error: string } {
  const spec = writingParamSpec(key)
  if (typeof value === 'string') {
    const parsed = parseLegacyWritingParamRange(value)
    if (!parsed) return { error: `${spec.label}必须是 { min, max } 形式的区间对象（旧文本形如 ${formatWritingParamRangeText(factoryWritingParamRange(key))}）` }
    return { range: parsed }
  }
  const error = validateWritingParamRange(key, value)
  if (error) return { error }
  const range = value as WritingParamRange
  return { range: { min: range.min, max: range.max } }
}

/** 解析旧版「下限-上限」整数文本（迁移与旧接口兼容专用；允许 min == max） */
export function parseLegacyWritingParamRange(text: string, separator = '-'): WritingParamRange | null {
  if (typeof text !== 'string') return null
  const parts = text.trim().split(separator)
  if (parts.length !== 2) return null
  const [rawMin, rawMax] = parts
  if (!/^\d+$/.test(rawMin) || !/^\d+$/.test(rawMax)) return null
  const min = Number(rawMin)
  const max = Number(rawMax)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return null
  if (min > max) return null
  if (max > C().writing.rangeMaxValue) return null
  return { min, max }
}

/** 展示文本（仅 UI 文案/说明用；工具回执给数字，不要求模型解析此文本） */
export function formatWritingParamRangeText(range: WritingParamRange): string {
  return range.min === range.max ? `${range.min}（固定）` : `${range.min}-${range.max}`
}

export interface WritingParamWarning {
  code: 'INVALID_JSON' | 'INVALID_FIELD' | 'UNSUPPORTED_SCHEMA' | 'UNKNOWN_FIELD' | 'MIGRATION_FAILED'
  scope: 'global' | 'project'
  key?: string
  message: string
}

/** 项目/工作空间载荷中每个字段的继承值与来源（UI 展示与来源解释共用） */
export interface WritingParamInheritedEntry {
  value: WritingParamRange
  source: 'global' | 'factory'
}

/** 工作台「项目写作参数」弹窗载荷：全局默认 / 项目覆盖 / 最终生效与来源 */
export interface ProjectWritingParamsPayload {
  schemaVersion: number
  kind: WorkKind
  /** 生效值整体摘要（工作空间 + 项目，配置变动即变化；工具回执同源） */
  revision: string
  globalRevision: string
  projectRevision: string
  /** 项目显式覆盖（只含当前作品类型适用字段） */
  project: Partial<Record<WritingParamKey, WritingParamRange>>
  /** 工作空间默认生效值（全部字段，缺失项已回退出厂默认） */
  global: Record<WritingParamKey, WritingParamRange>
  /** 当前作品类型生效值（只含适用字段） */
  effective: Partial<Record<WritingParamKey, WritingParamRange>>
  sources: Partial<Record<WritingParamKey, WritingParamSource>>
  /** 去掉项目覆盖后的继承值与来源（未覆盖时即生效值） */
  inherited: Partial<Record<WritingParamKey, WritingParamInheritedEntry>>
  warnings: WritingParamWarning[]
}

/** 设置页「工作空间默认写作参数」载荷 */
export interface GlobalWritingParamsPayload {
  schemaVersion: number
  revision: string
  params: Record<WritingParamKey, WritingParamRange>
  sources: Record<WritingParamKey, 'global' | 'factory'>
  factory: Record<WritingParamKey, WritingParamRange>
  warnings: WritingParamWarning[]
}

/** 保存项目覆盖（整组替换语义：未出现在 overrides 的字段 = 清除覆盖、恢复继承） */
export interface ProjectWritingParamsSaveRequest {
  expectedRevision?: string
  overrides: Partial<Record<WritingParamKey, unknown>>
}

/** 保存工作空间默认（整组替换语义：未出现在 params 的字段 = 恢复出厂默认） */
export interface GlobalWritingParamsSaveRequest {
  expectedRevision?: string
  params: Partial<Record<WritingParamKey, unknown>>
}

/** get_writing_params 工具的单项回执：数字区间 + 单位 + 来源 */
export interface WritingParamsToolParam extends WritingParamRange {
  unit: WritingParamUnit
  source: WritingParamSource
}

/** get_writing_params 工具回执（内置代理与对外 MCP 共用同一形状） */
export interface WritingParamsToolResult {
  schemaVersion: number
  scope: 'project' | 'global'
  projectId?: string
  kind?: WorkKind
  revision: string
  params: Partial<Record<WritingParamKey, WritingParamsToolParam>>
  warnings: WritingParamWarning[]
}
