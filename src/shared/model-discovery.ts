// 模型发现结果的元数据归一（跨进程纯逻辑：main 的 /models 发现链路消费，renderer 的获取模型列表只展示）。
// 上游清单形态不统一（OpenAI/Anthropic/Google/vLLM/OpenRouter/本地网关等），只认明确的数值/数组形状：
// 取不到就回退调用方给的默认上下文，绝不猜测思考档位或输出上限。
// 无 Electron/Node 依赖，可直接单测。

import { THINKING_LEVELS } from './reasoning-efforts.js'

/** 归一后的发现条目：id 已按 Google `models/` 前缀剥离；name 为展示名。 */
export interface DiscoveredModelEntry {
  id: string
  name: string
  /** 上下文窗口：上游优先，缺失时由调用方给的默认值填充 */
  contextWindow: number
  /** 单次输出上限：上游明确给出才落，缺失保持未配置 */
  maxTokens?: number
  /** 思考档位表：只保留 pi-ai 七档里的合法档位，上游没给就不声明 */
  reasoningEfforts?: Record<string, string | null>
}

type UnknownRecord = Record<string, unknown>

/** 上下文窗口字段（按优先级；先查顶层，再查常见嵌套） */
const CONTEXT_PATHS: ReadonlyArray<readonly string[]> = [
  ['context_window'],
  ['context_length'],
  ['max_input_tokens'],
  ['max_context_length'],
  ['max_model_len'],
  ['n_ctx'],
  ['context_size'],
  ['inputTokenLimit'],
  ['top_provider', 'context_length'],
  ['top_provider', 'context_window'],
  ['limits', 'context_window'],
  ['limits', 'context_length'],
  ['architecture', 'context_length'],
]

/** 单次输出上限字段（语义必须明确是「输出」；不拿 context 类字段冒充） */
const MAX_TOKENS_PATHS: ReadonlyArray<readonly string[]> = [
  ['max_output_tokens'],
  ['max_completion_tokens'],
  ['max_tokens'],
  ['outputTokenLimit'],
  ['top_provider', 'max_completion_tokens'],
  ['top_provider', 'max_output_tokens'],
  ['limits', 'max_output_tokens'],
]

/** 思考档位候选字段：数组元素可为字符串或 { effort/id/level } 对象 */
const THINKING_LEVEL_KEYS = ['supported_reasoning_levels', 'reasoning_levels', 'thinking_levels', 'reasoning_efforts'] as const

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function readPath(record: UnknownRecord, path: readonly string[]): unknown {
  let current: unknown = record
  for (const key of path) {
    const step = asRecord(current)
    if (!step) return undefined
    current = step[key]
  }
  return current
}

function firstPositiveInt(record: UnknownRecord, paths: ReadonlyArray<readonly string[]>): number | undefined {
  for (const path of paths) {
    const value = positiveInt(readPath(record, path))
    if (value !== undefined) return value
  }
  return undefined
}

/** 从数组元素读取档位名（兼容字符串与 { effort/id/level } 三种对象形态） */
function reasoningLevelsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const levels: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      levels.push(item)
      continue
    }
    const record = asRecord(item)
    if (!record) continue
    const level = nonEmptyString(record.effort) ?? nonEmptyString(record.id) ?? nonEmptyString(record.level)
    if (level) levels.push(level)
  }
  return levels
}

function collectReasoningLevels(record: UnknownRecord): string[] {
  const levels: string[] = []
  for (const key of THINKING_LEVEL_KEYS) levels.push(...reasoningLevelsFrom(record[key]))
  const capabilities = asRecord(record.capabilities)
  if (capabilities) {
    for (const key of THINKING_LEVEL_KEYS) levels.push(...reasoningLevelsFrom(capabilities[key]))
    levels.push(...reasoningLevelsFrom(capabilities.reasoning))
  }
  return levels
}

/**
 * 上游档位名 → pi-ai 档位表。只认七档字面量（大小写与首尾空白归一），
 * 其余名字（如 extra-high / none / default）不猜；没有合法档位即返回 undefined。
 * wire 值取档位名本身：上游清单给出的是可选档位，通常也就是请求里发送的枚举值。
 */
function reasoningEffortsFrom(record: UnknownRecord): Record<string, string | null> | undefined {
  const raw = new Set(collectReasoningLevels(record).map(level => level.trim().toLowerCase()))
  const table: Record<string, string | null> = {}
  for (const level of THINKING_LEVELS) {
    if (level === 'off') continue
    if (raw.has(level)) table[level] = level
  }
  return Object.keys(table).length > 0 ? table : undefined
}

/**
 * 归一单条 /models 清单元素。
 * @param entry 上游数组元素（不可信输入）
 * @param listKey 清单键：Google 的 `models` 用 `name: 'models/<id>'` + `displayName`，其余用 `data`
 * @param fallbackContextWindow 上游未声明上下文时的默认值（调用方传常量）
 */
export function normalizeDiscoveredModelEntry(
  entry: unknown,
  listKey: 'data' | 'models',
  fallbackContextWindow: number,
): DiscoveredModelEntry | null {
  const record = asRecord(entry)
  if (!record) return null
  const rawName = typeof record.name === 'string' ? record.name : ''
  const googleId = listKey === 'models' && rawName.startsWith('models/') ? rawName.slice('models/'.length) : ''
  const id = (googleId || nonEmptyString(record.id) || '').trim()
  if (!id) return null
  const name = nonEmptyString(record.display_name)
    ?? nonEmptyString(record.displayName)
    ?? (googleId ? undefined : nonEmptyString(record.name))
    ?? nonEmptyString(record.label)
    ?? id
  const contextWindow = firstPositiveInt(record, CONTEXT_PATHS) ?? fallbackContextWindow
  const maxTokens = firstPositiveInt(record, MAX_TOKENS_PATHS)
  const reasoningEfforts = reasoningEffortsFrom(record)
  return {
    id,
    name,
    contextWindow,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  }
}
