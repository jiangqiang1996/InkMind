// 工作项集的纯逻辑：排序、范围控制、占位符派生
//
// 拆分理由：枚举源要读盘（main/pipeline/work-set-resolver.ts），而范围控制的语义
// （自然序 / 前 N 项 / 仅缺失 / 逐级覆盖顺序）是纯函数，必须可脱离 IO 单测。
//
// 范围是数据不是分支：前三章 / 整书 / 不写章节 / 续写缺失
// 全部落在 select.limit / select.only 上，同一份模板不改一行代码。

import type { PipelineRunParams, PipelineWorkItem, PipelineWorkSetSelect } from '../types/pipeline.js'
import { compareNaturalName } from '../natural-sort.js'

/** 枚举源产出的候选工作项（path 缺省表示该项无文件实体，如常量目录枚举出的主题） */
export interface WorkItemCandidate {
  /** 项标签：章节相对路径去扩展名 / 卷名 / 清单行 */
  label: string
  /** 工作空间相对路径（POSIX 分隔） */
  path?: string
  /** 本次枚举序列中的序号（1 起；selectWorkItems 排序后标注，范围过滤不移位） */
  ordinal?: number
  /** 本次枚举的项总数（selectWorkItems 排序后标注） */
  total?: number
}

/** 标签去扩展名：章节项标签形态（`正文/第一卷/0003-开端.txt` → `第一卷/0003-开端`） */
export function normalizeWorkLabel(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/')
  return posix.replace(/\.[^./]+$/, '')
}

/** 自然序排序（范围语义恒定自然序，没有反序/区间配置） */
export function sortWorkItems(items: readonly WorkItemCandidate[]): WorkItemCandidate[] {
  return [...items].sort((a, b) => compareNaturalName(a.label, b.label))
}

/** 前 N 项（limit 缺省 = 全部；limit = 0 = 空集；负值与非整数按 0 处理，即空集） */
export function applyLimit(items: readonly WorkItemCandidate[], limit?: number): WorkItemCandidate[] {
  if (limit === undefined) return [...items]
  const normalized = Number.isInteger(limit) && limit > 0 ? limit : 0
  return items.slice(0, normalized)
}

/** 范围求值（纯函数）：按 `from`（1 基起点）与 `limit`（数量）从已排序、已过滤的项中切片。
 *
 *  三种位置区间的数据形态（与运行弹窗「范围」控件一一对应）：
 *  - 前 N 项：`limit = N`、`from` 缺省 → 切片 [0, N)
 *  - 后 N 项：只给 `from = N`（`limit` 缺省）→ 切片 [总项数-N, 总项数)（N ≥ 总项数即全量）
 *  - 第 M–N 项：`from = M`、`limit = N-M+1` → 切片 [M-1, N)
 *  越界一律钳到合法区间（M 超过总数 = 空集；N 超过总数 = 到末尾）。
 *  **`limit = 0`（或负值/非整数）恒为空集**——保留「本次不写任何章节」的既有语义（D1 先产设计层
 *  章节时正文循环显式置 0 即靠它）；没有任何位置键时返回全量（与「全部」同义）。 */
export function resolveRange(
  items: readonly WorkItemCandidate[],
  range: { from?: number; limit?: number } | undefined,
): WorkItemCandidate[] {
  const total = items.length
  const positive = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined
  // limit 显式给了但 ≤0 / 非整数：空集（「不写任何章节」）
  const limitGiven = range?.limit !== undefined
  const limit = positive(range?.limit)
  if (limitGiven && limit === undefined) return []
  const from = positive(range?.from)
  if (from === undefined && limit === undefined) return [...items]
  // 只有 from（后 N 项）：末 from 项
  if (from !== undefined && limit === undefined) return items.slice(Math.max(0, total - from), total)
  // 只有 limit（前 N 项）
  if (from === undefined) return items.slice(0, limit!)
  // from + limit（第 M–N 项）
  const start = Math.min(from! - 1, total)
  return items.slice(start, start + limit!)
}

/**
 * 范围模式过滤。
 * - all：全部项
 * - missing：仅目标产物缺失的项（续写）
 * - unsatisfied：仅产物在但程序判定不过的项（返工）
 * isSatisfied 由编译器注入（按该项声明式输出 + 程序判定现读判定），本函数不碰 IO。
 */
export function applyOnly(
  items: readonly WorkItemCandidate[],
  only: PipelineWorkSetSelect['only'],
  isSatisfied: (item: WorkItemCandidate) => boolean,
): WorkItemCandidate[] {
  if (only === 'all' || only === undefined) return [...items]
  return items.filter(item => !isSatisfied(item))
}

/**
 * 范围控制整体应用：自然序 → 逐级覆盖 → 模式过滤 → 位置区间（前/后/第 M–N 项）。
 * 运行参数（params.limit / params.from / params.only）逐级覆盖模板默认值，使同一模板可在一次运行内
 * 临时改范围而不必先改模板（运行确认弹窗的范围控件）。
 */
export function selectWorkItems(
  items: readonly WorkItemCandidate[],
  select: PipelineWorkSetSelect | undefined,
  params: PipelineRunParams | undefined,
  isSatisfied: (item: WorkItemCandidate) => boolean,
): WorkItemCandidate[] {
  const merged: PipelineWorkSetSelect = {
    ...select,
    ...(params?.limit !== undefined ? { limit: params.limit } : {}),
    ...(params?.from !== undefined ? { from: params.from } : {}),
    ...(params?.only !== undefined ? { only: params.only } : {}),
  }
  const ordered = sortWorkItems(items)
    .map((item, index, all) => ({ ...item, ordinal: index + 1, total: all.length }))
  const filtered = applyOnly(ordered, merged.only, isSatisfied)
  return resolveRange(filtered, merged)
}

/** 项占位符表：{{item.file}} / {{item.name}} / {{item.index}} / {{item.total}} */
export function itemPlaceholders(
  item: WorkItemCandidate,
  index: number,
  total: number,
): Record<string, string> {
  return {
    'item.file': item.path ?? item.label,
    'item.name': item.label,
    'item.index': String(index),
    'item.total': String(total),
  }
}

// ── 位置区间模式（运行弹窗「范围」控件 / 编排循环卡三模式共用一份读写规则） ──────────

/** 范围模式：全部 / 前 N 项 / 后 N 项 / 第 M–N 项 */
export type RangeMode = 'all' | 'first' | 'last' | 'range'

/** 控件态（模式 + 两个正整数输入；与持久化的 `from`/`limit` 一一对应） */
export interface RangeFormState {
  mode: RangeMode
  /** 前/后 N 项的 N；第 M–N 项的 N */
  count: number | null
  /** 第 M–N 项的 M（1 基） */
  start: number | null
}

/** 选择 → 控件态（反推模式：只有 limit = 前 N；只有 from = 后 N；两者都有 = 第 M–N，count 为终点 N） */
export function rangeFormFromSelect(select: { from?: number; limit?: number } | undefined): RangeFormState {
  const from = select?.from
  const limit = select?.limit
  if (from !== undefined && limit !== undefined) return { mode: 'range', count: from + limit - 1, start: from }
  if (from !== undefined) return { mode: 'last', count: from, start: null }
  if (limit !== undefined) return { mode: 'first', count: limit, start: null }
  return { mode: 'all', count: null, start: null }
}

/** 控件态 → 选择（全部 = 两个键都不写；前 N = 只写 limit；后 N = 只写 from；第 M–N = 写 from + limit 项数）。
 *  数量/起点缺失或非正整数时该键不写（与「全部」同义）。非法的第 M–N 区间（起点 > 终点）返回空选择，
 *  由 `rangeFormValid` 在界面上先挡住提交，避免把自相矛盾的范围发下去。 */
export function rangeSelectFromForm(form: RangeFormState): { from?: number; limit?: number } {
  const positive = (value: number | null): number | undefined =>
    value !== null && Number.isInteger(value) && value > 0 ? value : undefined
  if (form.mode === 'first') {
    const limit = positive(form.count)
    return limit !== undefined ? { limit } : {}
  }
  if (form.mode === 'last') {
    const from = positive(form.count)
    return from !== undefined ? { from } : {}
  }
  if (form.mode === 'range') {
    const start = positive(form.start)
    const count = positive(form.count)
    if (start === undefined || count === undefined || count < start) return {}
    return { from: start, limit: count - start + 1 }
  }
  return {}
}

/** 控件态是否可直接提交：第 M–N 项必须 1 ≤ M ≤ N；前/后 N 项必须 N ≥ 1 */
export function rangeFormValid(form: RangeFormState): boolean {
  const positive = (value: number | null): boolean => value !== null && Number.isInteger(value) && value > 0
  if (form.mode === 'all') return true
  if (form.mode === 'first' || form.mode === 'last') return positive(form.count)
  return positive(form.start) && positive(form.count) && form.count! >= form.start!
}

/** 候选项 → 工作项（补齐占位符） */
export function toWorkItem(
  candidate: WorkItemCandidate,
  index: number,
  total: number,
): PipelineWorkItem {
  return {
    label: candidate.label,
    ...(candidate.path ? { path: candidate.path } : {}),
    placeholders: itemPlaceholders(candidate, candidate.ordinal ?? index, candidate.total ?? total),
  }
}
