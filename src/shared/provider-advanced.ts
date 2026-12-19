// 供应商高级字段的结构化表单支撑纯逻辑（ProviderFormDialog 请求头/容量覆盖行编辑与
// ProviderCard 模型容量/JSON 字段共用同一口径，禁止任一侧自写判定导致提示与落盘漂移）。
// 无 Electron/Node 依赖，可直接单测。
import { validateReasoningEffortsDeclaration } from './reasoning-efforts.js'

/** 请求头行编辑形态（键值均为输入框原文） */
export interface HeaderRow {
  key: string
  value: string
}

/** 通用键值行编辑形态（请求头与环境变量行共用） */
type KeyValueRow = HeaderRow

/** 模型容量覆盖行编辑形态（数字均为输入框原文，空串 = 未配置） */
export interface OverrideRow {
  modelId: string
  contextWindow: string
  maxTokens: string
}

export function isAdvancedObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** JSON 对象文本解析内核（两个渲染层输入框共用）：
 *  空串 = 未配置；解析失败 = invalid-json；非纯对象 = not-object。 */
function parseJsonObjectText(text: string): 'empty' | 'invalid-json' | 'not-object' | { value: Record<string, unknown> } {
  if (!text.trim()) return 'empty'
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'invalid-json'
  }
  if (!isAdvancedObject(parsed)) return 'not-object'
  return { value: parsed }
}

/** 解析高级 JSON 文本：空串视为 {}（与 ProviderFormDialog 留空语义一致） */
export function parseAdvancedJson(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: 'invalid-json' | 'not-object' } {
  const parsed = parseJsonObjectText(text)
  if (parsed === 'empty') return { ok: true, value: {} }
  if (parsed === 'invalid-json' || parsed === 'not-object') return { ok: false, error: parsed }
  return { ok: true, value: parsed.value }
}

/** 已落盘键值映射回填行编辑（非字符串值丢弃；请求头与环境变量共用同一实现） */
export function keyValueRowsFrom(value: unknown): KeyValueRow[] {
  if (!isAdvancedObject(value)) return []
  return Object.entries(value)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, val]) => ({ key, value: val }))
}

/** 键值行校验：全空行视为未填写（调用方丢弃）；键空值非空即形状错误（请求头/环境变量共用） */
export function validateKeyValueRows(rows: KeyValueRow[]): 'ok' | 'bad-shape' {
  for (const row of rows) {
    if (!row.key.trim() && !row.value) continue
    if (!row.key.trim()) return 'bad-shape'
  }
  return 'ok'
}

/** 键值行落盘形态：全空行丢弃；无有效行返回 undefined（删键语义；请求头/环境变量共用） */
export function keyValueFromRows(rows: KeyValueRow[]): Record<string, string> | undefined {
  const result: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    result[key] = row.value
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** 已落盘 headers 回填行编辑（非字符串值已在主进程消毒口径外，同样回填原文供用户修正） */
export function headerRowsFrom(value: unknown): HeaderRow[] {
  return keyValueRowsFrom(value)
}

/** 已落盘 modelOverrides 回填行编辑（数字转原文，非对象条目丢弃） */
export function overrideRowsFrom(value: unknown): OverrideRow[] {
  if (!isAdvancedObject(value)) return []
  const rows: OverrideRow[] = []
  for (const [modelId, override] of Object.entries(value)) {
    if (!isAdvancedObject(override)) continue
    const contextWindow = override.contextWindow
    const maxTokens = override.maxTokens
    rows.push({
      modelId,
      contextWindow: typeof contextWindow === 'number' ? String(contextWindow) : '',
      maxTokens: typeof maxTokens === 'number' ? String(maxTokens) : '',
    })
  }
  return rows
}

/** 请求头行校验：全空行视为未填写（调用方丢弃）；键空值非空即形状错误 */
export function validateHeaderRows(rows: HeaderRow[]): 'ok' | 'bad-shape' {
  return validateKeyValueRows(rows)
}

/** 请求头行落盘形态：全空行丢弃；无有效行返回 undefined（删键语义） */
export function headersFromRows(rows: HeaderRow[]): Record<string, string> | undefined {
  return keyValueFromRows(rows)
}

/** 容量覆盖行校验：全空行视为未填写；有数无 ID 即坏 ID；非正整数即坏数字 */
export function validateOverrideRows(rows: OverrideRow[]): 'ok' | 'bad-id' | 'bad-number' {
  for (const row of rows) {
    const hasId = Boolean(row.modelId.trim())
    const hasNumbers = row.contextWindow.trim() !== '' || row.maxTokens.trim() !== ''
    if (!hasId && !hasNumbers) continue
    if (!hasId) return 'bad-id'
    for (const text of [row.contextWindow, row.maxTokens]) {
      if (text.trim() === '') continue
      const num = Number(text)
      if (!Number.isInteger(num) || num <= 0) return 'bad-number'
    }
  }
  return 'ok'
}

/** 容量覆盖行落盘形态：无有效数字的行丢弃（避免写空对象覆盖已有容量配置）；无有效行返回 undefined（删键语义） */
export function overridesFromRows(rows: OverrideRow[]): Record<string, { contextWindow?: number; maxTokens?: number }> | undefined {
  const overrides: Record<string, { contextWindow?: number; maxTokens?: number }> = {}
  for (const row of rows) {
    const modelId = row.modelId.trim()
    if (!modelId) continue
    const hasContextWindow = row.contextWindow.trim() !== ''
    const hasMaxTokens = row.maxTokens.trim() !== ''
    if (!hasContextWindow && !hasMaxTokens) continue
    const entry: { contextWindow?: number; maxTokens?: number } = {}
    if (hasContextWindow) entry.contextWindow = Number(row.contextWindow)
    if (hasMaxTokens) entry.maxTokens = Number(row.maxTokens)
    overrides[modelId] = entry
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined
}

/** 容量输入框解析：空串 = 未配置（删键）；NaN = 非法（调用方 inline 报错）；其余为正整数 */
export function parseCapacityInput(text: string): number | undefined {
  if (text.trim() === '') return undefined
  const num = Number(text)
  if (!Number.isInteger(num) || num <= 0) return NaN
  return num
}

/** JSON 对象输入框解析：空串 = 未配置（删键）；invalid = 非法（调用方 inline 报错） */
export function parseJsonObjectInput(text: string): { empty: true } | { value: Record<string, unknown> } | { invalid: true } {
  const parsed = parseJsonObjectText(text)
  if (parsed === 'empty') return { empty: true }
  if (parsed === 'invalid-json' || parsed === 'not-object') return { invalid: true }
  return { value: parsed.value }
}

/** 手写思考档位表校验（与主进程 MODEL_SAVE 同口径：纯对象、值为 string 或 null、
 *  档位限 pi-ai 七档、非 off 档须填非空 wire 且至少含一个非 off 思考档） */
export function isReasoningEffortsShape(value: unknown): boolean {
  if (!isAdvancedObject(value)) return false
  if (!Object.values(value).every(v => typeof v === 'string' || v === null)) return false
  return validateReasoningEffortsDeclaration(value).ok
}
