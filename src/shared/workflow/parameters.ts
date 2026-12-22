// 工作流参数：定义校验、运行值收敛与 {{key}} 占位符解析（主进程/渲染层共用纯函数真源）。
// 参数是流水线的对外输入（如选题、风格、目标字数）；节点指令与写入路径只是消费方。
import { C, compiledRegex } from '../app-config.js'
import type { WorkflowParameter } from '../types/workflow.js'
import { WORKFLOW_RESERVED_PARAMETER_KEYS } from '../types/workflow.js'

/** 占位符词法：{{key}}，key 与参数定义同一把尺（safeIdPattern） */
const PLACEHOLDER_PATTERN = /\{\{([A-Za-z0-9_-]{1,128})\}\}/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) return undefined
  return value
}

export function workflowParameterPlaceholder(key: string): string {
  return `{{${key}}}`
}

export function isReservedWorkflowParameterKey(key: string): boolean {
  return (WORKFLOW_RESERVED_PARAMETER_KEYS as readonly string[]).includes(key)
}

/**
 * 参数定义整表校验：返回规范化定义与聚合错误。
 * 空数组合法（表示没有参数）；重复 key、保留 key、非法 key/长度都报错。
 */
export function normalizeWorkflowParameters(raw: unknown): { parameters: WorkflowParameter[]; errors: string[] } {
  const errors: string[] = []
  if (raw === undefined || raw === null) return { parameters: [], errors }
  if (!Array.isArray(raw)) return { parameters: [], errors: ['运行参数定义无效'] }
  const config = C().workflow
  if (raw.length > config.parametersMaxLength) errors.push(`运行参数不能超过 ${config.parametersMaxLength} 个`)
  const parameters: WorkflowParameter[] = []
  const seen = new Set<string>()
  const keyPattern = compiledRegex(C().validation.safeIdPattern)
  for (const [index, item] of raw.entries()) {
    const label = `参数[${index + 1}]`
    if (!isRecord(item)) { errors.push(`${label}结构无效`); continue }
    // key 不做 trim：占位符必须与 UI 中显示/插入的完全一致，首尾空白直接判非法而不是静默改值
    const key = typeof item.key === 'string' ? item.key : ''
    if (!key || key !== key.trim() || key.length > config.parameterKeyMaxLength || !keyPattern.test(key)) {
      errors.push(`${label}参数名无效（需为字母/数字/_/-，无首尾空白，且不超过 ${config.parameterKeyMaxLength} 字符）`)
      continue
    }
    if (isReservedWorkflowParameterKey(key)) { errors.push(`${label}参数名「${key}」为保留占位符`); continue }
    if (seen.has(key)) { errors.push(`${label}参数名重复：${key}`); continue }
    seen.add(key)
    const name = typeof item.label === 'string' ? item.label.trim() : ''
    if (!name || name.length > config.parameterLabelMaxLength || name.includes('\0')) {
      errors.push(`${label}显示名称无效`)
      continue
    }
    const description = optionalText(item.description, config.parameterDescriptionMaxLength)
    if (item.description !== undefined && item.description !== null && description === undefined) {
      errors.push(`${label}说明无效`)
      continue
    }
    const defaultValue = optionalText(item.defaultValue, config.parameterValueMaxLength)
    if (item.defaultValue !== undefined && item.defaultValue !== null && defaultValue === undefined) {
      errors.push(`${label}默认值无效`)
      continue
    }
    for (const field of ['required', 'multiline'] as const) {
      if (item[field] !== undefined && typeof item[field] !== 'boolean') {
        errors.push(`${label}${field} 标记无效`)
      }
    }
    parameters.push({
      key,
      label: name,
      ...(description !== undefined && description !== '' ? { description } : {}),
      ...(defaultValue !== undefined && defaultValue !== '' ? { defaultValue } : {}),
      ...(item.required === true ? { required: true } : {}),
      ...(item.multiline === true ? { multiline: true } : {}),
    })
  }
  if (errors.length > 0) return { parameters: [], errors }
  return { parameters, errors }
}

/**
 * 运行值收敛：按定义过滤、补默认值、校验必填与未知键。
 * 无定义且无输入时返回 undefined；有定义时返回包含全部定义键的对象（空值也保留，占位符解析为空串）。
 */
export function resolveWorkflowParameterValues(
  definitions: readonly WorkflowParameter[] | undefined,
  rawValues: unknown,
): Record<string, string> | undefined {
  const defs = definitions ?? []
  if (rawValues !== undefined && rawValues !== null && !isRecord(rawValues)) throw new Error('运行参数格式无效')
  const input = isRecord(rawValues) ? rawValues : {}
  if (defs.length === 0) {
    if (Object.keys(input).length > 0) throw new Error('该工作流没有定义运行参数')
    return undefined
  }
  const byKey = new Map(defs.map(item => [item.key, item]))
  for (const [key, value] of Object.entries(input)) {
    if (!byKey.has(key)) throw new Error(`未知运行参数：${key}`)
    if (typeof value !== 'string') throw new Error(`运行参数「${key}」的值无效`)
    if (value.length > C().workflow.parameterValueMaxLength || value.includes('\0')) {
      throw new Error(`运行参数「${byKey.get(key)!.label}」的值无效或过长`)
    }
  }
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const def of defs) {
    const provided = input[def.key]
    const value = typeof provided === 'string' && provided !== '' ? provided : (def.defaultValue ?? '')
    if (def.required && value.trim() === '') missing.push(def.label)
    values[def.key] = value
  }
  if (missing.length > 0) throw new Error(`请填写必填参数：${missing.join('、')}`)
  return values
}

/**
 * 单遍占位符解析：只用 values 中已知键替换 {{key}}，未知占位符原样保留。
 * 单遍扫描保证参数值里出现的 {{其他键}} 不会被二次展开（无级联注入）。
 */
export function resolveWorkflowTemplateValues(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  if (!template.includes('{{')) return template
  return template.replace(PLACEHOLDER_PATTERN, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : match)
}

/** 解析后仍残留 {{...}}（用于写入路径等必须完全解析的位置） */
export function hasUnresolvedWorkflowPlaceholder(text: string): boolean {
  return /\{\{[^{}]+\}\}/.test(text)
}
