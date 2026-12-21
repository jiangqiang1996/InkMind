// 字数区间纯逻辑层（解析/拼装/校验单一真源，供历史旧文本兼容与 display 用）。
// 结构化写作参数真源 = 工作空间/项目 .inkmind/writing-params.json（writing-params.ts 读写）；
// 消费面 = count_words / 章节事务 / script（action=inspect）/ get_writing_params 工具；
// （dsh-tools）、正文体检与工作流判定；
// 取值域/文案真源 = defaults/constants.json 的 writing 段。
import { C } from './app-config.js'
import { replacePlaceholder } from './text-template.js'

/** 字数区间取值结果（平台口径，计数真源 shared/word-count 的 countWords） */
export interface WordRange {
  min: number
  max: number
}

/** 区间分隔符（真源 constants writing.rangeSeparator） */
function rangeSeparator(): string {
  return C().writing.rangeSeparator
}

/** 区间上限的合法最大值（真源 constants writing.rangeMaxValue） */
function rangeMaxValue(): number {
  return C().writing.rangeMaxValue
}

/**
 * 区间值解析：值恒为「下限-上限」，两端都须是非负整数（无符号、无小数点），
 * 下限须严格小于上限，上限须不超过 rangeMaxValue。任一条不满足即返回 null（本函数不抛错）。
 */
export function parseWordRange(value: string | null | undefined): WordRange | null {
  if (typeof value !== 'string') return null
  const parts = value.trim().split(rangeSeparator())
  if (parts.length !== 2) return null
  const [rawMin, rawMax] = parts
  if (!/^\d+$/.test(rawMin) || !/^\d+$/.test(rawMax)) return null
  const min = Number(rawMin)
  const max = Number(rawMax)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return null
  if (min >= max) return null
  if (max > rangeMaxValue()) return null
  return { min, max }
}

/** 区间值的落盘/渲染形态（唯一拼装口径；parseWordRange 的逆运算） */
export function formatWordRange(range: WordRange): string {
  return `${range.min}${rangeSeparator()}${range.max}`
}

/** 区间值的失败原因（真源 constants writing.ui 文案）；合法返回 null */
export function validateWordRange(min: number | undefined, max: number | undefined): string | null {
  const ui = C().writing.ui
  if (min === undefined || max === undefined) return ui.rangeEmpty
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < 0) return ui.rangeNotInteger
  if (min >= max) return ui.rangeOrder
  if (max > rangeMaxValue()) return replacePlaceholder(ui.rangeTooLarge, '{max}', String(rangeMaxValue()))
  return null
}

/**
 * 生效区间（消费面统一入口）：落盘值可解析时用它，否则回退出厂默认值；
 * 出厂默认值自身不可解析属配置损坏，按缺省区间兜底但保持硬约束文本可注入。
 */
export function effectiveChapterWords(raw: string | null | undefined): WordRange {
  const parsed = parseWordRange(raw) ?? parseWordRange(C().writing.defaultChapterWords)
  if (parsed) return parsed
  return { min: 0, max: rangeMaxValue() }
}
