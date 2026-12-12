// 时间轴（.tl）JSON 存储格式：schema、校验、规范化、稳定序列化与锚点纯函数。
//
// 单一真源纪律：磁盘 JSON 即完整模型。**一份事件清单 + 两个视图**：
// - 章节视图（chapter）：按章号排布（`chapter` / `endChapter` 为 1 起的整数，每章一格）；
// - 编年视图（time）：按自定义时间刻度排布（`marks` 声明有序刻度，事件用 `from` / `to`
//   引用刻度 id）。刻度标签是自由文本（「天启三年」「星历 2177」…），适配任意架空纪年；
//   未声明刻度的时间区间不占画布宽度——长时间跨度不会被撑成大片空白。
//
// 两族锚点**允许并存于同一条事件**——倒叙/跨纪年叙述的标准表达：第 30 章回忆百年前那场
// 灭门 → 该条同时带 `chapter: 30` 与 `from: <洪武元年>`，在两个视图里各落其位；
// 同一章内时间不连续（当下→回忆→当下）＝同章多条、各带不同 `from`。
// 因此视图只是「按哪一族坐标排布」的读法，不是文件的种类：
// - `axis` 是文件声明的**默认视图提示**（非硬开关，不约束条目形状）；
// - 视图切换是纯读法切换：不改数据、不写盘、不做迁移转换。
//
// 条目形状共四种（解析期逐条判定，非法即中文报错）：仅章号 / 仅刻度 / 双锚 / 未定位。
// 序列化固定键序（version → axis → marks → items；item：id → title → time → chapter →
// endChapter → from → to → summary）与 2 空格缩进，空字段按规则省略，保证文件 diff
// 稳定、AI 可预期。取值真源 constants.timeline，C() 一律在函数内惰性读取。
import { C } from './app-config.js'
import { parseJsonSource } from './json-source.js'
import { isRecord } from './record.js'

/**
 * 视图轴：chapter=章节视图（按章号排布）；time=编年视图（按自定义时间刻度排布）。
 * 既是文件声明的默认视图提示，也是两个视图的坐标口径。
 */
export type TimelineAxis = 'chapter' | 'time'

/** 时间刻度：轴上的一格；id 供事件锚点引用，label 为自由文本（任意纪年写法） */
export interface TimelineMark {
  id: string
  label: string
}

/**
 * 时间轴事件项：两族锚点都可缺省（缺省＝该视图下未定位），**允许同时存在**——
 * 双锚条目即倒叙/跨纪年叙述：章节视图落在某章、编年视图落在某刻度。
 * `time` 为不解析的展示短语。
 */
export interface TimelineItem {
  id: string
  title: string
  time: string
  summary: string
  chapter: number | null
  endChapter: number | null
  /** 起始刻度 id（time 轴锚点） */
  from: string | null
  /** 结束刻度 id（可空；与 from 相同即单点） */
  to: string | null
}

/** 时间轴文件模型：`axis` ＝默认视图提示（不约束条目形状；条目可同时带两族锚点） */
export interface TimelineDocument {
  version: 1
  axis: TimelineAxis
  marks: TimelineMark[]
  items: TimelineItem[]
}

/** 解析结果：成功携带规范化文档，失败携带中文错误清单（最多保留前若干条） */
type TimelineParseResult =
  | { ok: true; doc: TimelineDocument }
  | { ok: false; errors: string[] }

/** 错误清单上限：一处损坏不刷屏 */
const MAX_ERRORS = 8

/** 是否为正整数（章号口径：1 起） */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/** 新建事件项（未定位） */
export function createTimelineItem(title = '新事件'): TimelineItem {
  return { id: '', title, time: '', summary: '', chapter: null, endChapter: null, from: null, to: null }
}

/** 新建刻度（id 由 nextMarkId 补齐） */
export function createTimelineMark(label: string): TimelineMark {
  return { id: '', label }
}

/** 新建空文档 */
export function createTimelineDocument(axis: TimelineAxis = 'chapter'): TimelineDocument {
  return { version: 1, axis, marks: [], items: [] }
}

/** 生成不与现有项冲突的下一个 `eN` 编号（新增项与解析补号共用） */
export function nextItemId(items: readonly TimelineItem[]): string {
  const used = new Set(items.map(item => item.id))
  let index = items.length + 1
  while (used.has(`e${index}`)) index += 1
  return `e${index}`
}

/** 生成不与现有刻度冲突的下一个 `mN` 编号（新增刻度与解析补号共用） */
export function nextMarkId(marks: readonly TimelineMark[]): string {
  const used = new Set(marks.map(mark => mark.id))
  let index = marks.length + 1
  while (used.has(`m${index}`)) index += 1
  return `m${index}`
}

/** 刻度 id → 下标（不存在返回 -1） */
export function markIndexOf(marks: readonly TimelineMark[], id: string | null): number {
  if (id === null) return -1
  return marks.findIndex(mark => mark.id === id)
}

/** 项在指定视图下是否有定位（章节视图看 chapter，编年视图看 from 是否命中刻度） */
export function isPositioned(item: TimelineItem, view: TimelineAxis, marks: readonly TimelineMark[]): boolean {
  return view === 'chapter' ? item.chapter !== null : markIndexOf(marks, item.from) >= 0
}

/** 文档中在指定视图下未定位的条目数量 */
export function countPendingItems(doc: TimelineDocument, view: TimelineAxis): number {
  return doc.items.filter(item => !isPositioned(item, view, doc.marks)).length
}

/**
 * 打开文件时的默认视图：
 * - 优先取调用方给的偏好（用户上次在该文件选过的视图）；
 * - 否则取文件声明的 `axis` 提示；
 * - 提示视图一条都定位不了、而另一视图有定位条目时取另一视图（提示过期不空转）。
 */
export function resolveTimelineView(doc: TimelineDocument, preferred?: TimelineAxis): TimelineAxis {
  if (preferred) return preferred
  const hinted = doc.axis
  if (doc.items.some(item => isPositioned(item, hinted, doc.marks))) return hinted
  const other: TimelineAxis = hinted === 'chapter' ? 'time' : 'chapter'
  if (doc.items.some(item => isPositioned(item, other, doc.marks))) return other
  return hinted
}

/** 项在指定视图下的槽位区间（0 起、闭区间；该视图下未定位返回 null）——画布排布的唯一几何真源 */
export function itemSlotSpan(item: TimelineItem, view: TimelineAxis, marks: readonly TimelineMark[]): { start: number; end: number } | null {
  if (view === 'chapter') {
    if (item.chapter === null) return null
    return { start: item.chapter - 1, end: (item.endChapter ?? item.chapter) - 1 }
  }
  const start = markIndexOf(marks, item.from)
  if (start < 0) return null
  const endIndex = markIndexOf(marks, item.to)
  return { start, end: endIndex >= start ? endIndex : start }
}

/** 项锚点的显示文案（检查器与提示共用；该视图下未定位给明确字面） */
export function itemSpanLabel(item: TimelineItem, view: TimelineAxis, marks: readonly TimelineMark[]): string {
  if (view === 'chapter') {
    if (item.chapter === null) return '未定位'
    return item.endChapter !== null ? `第${item.chapter}–${item.endChapter}章` : `第${item.chapter}章`
  }
  const start = markIndexOf(marks, item.from)
  if (start < 0) return '未定位'
  const end = markIndexOf(marks, item.to)
  if (end <= start) return marks[start].label
  return `${marks[start].label} ~ ${marks[end].label}`
}

/** 清空章号族锚点（移出章节视图时「移入未定位」用；只清对应族字段） */
export function clearChapterAnchor(item: TimelineItem): void {
  item.chapter = null
  item.endChapter = null
}

/** 清空刻度族锚点 */
export function clearTimeAnchor(item: TimelineItem): void {
  item.from = null
  item.to = null
}

/** 删除刻度：命中返回 true；引用它的事件锚点一并清空（from 被删则 to 一并清空） */
export function removeMark(doc: TimelineDocument, markId: string): boolean {
  const index = doc.marks.findIndex(mark => mark.id === markId)
  if (index < 0) return false
  doc.marks.splice(index, 1)
  for (const item of doc.items) {
    if (item.from === markId) clearTimeAnchor(item)
    else if (item.to === markId) item.to = null
  }
  return true
}

/** 上移/下移刻度（delta=±1，越界无操作）；顺序即轴的几何顺序 */
export function moveMark(doc: TimelineDocument, markId: string, delta: number): boolean {
  const index = doc.marks.findIndex(mark => mark.id === markId)
  if (index < 0) return false
  const target = index + delta
  if (target < 0 || target >= doc.marks.length) return false
  const [mark] = doc.marks.splice(index, 1)
  doc.marks.splice(target, 0, mark)
  return true
}

/** 解析磁盘内容：JSON 语法错误给行列信息；结构错误给段名与项序号（未知字段忽略） */
export function parseTimeline(content: string): TimelineParseResult {
  const parsed = parseJsonSource(content)
  if (!parsed.ok) return { ok: false, errors: [parsed.message] }
  if (!isRecord(parsed.value)) return { ok: false, errors: ['根必须是 JSON 对象'] }
  const limits = C().timeline
  const errors: string[] = []
  if (parsed.value.version !== 1) errors.push('version 必须为 1')
  const axis = parsed.value.axis
  if (axis !== 'chapter' && axis !== 'time') errors.push('axis 必须为 "chapter" 或 "time"')
  const doc = createTimelineDocument(axis === 'time' ? 'time' : 'chapter')
  const rawMarks = parsed.value.marks
  if (rawMarks !== undefined && rawMarks !== null) {
    if (!Array.isArray(rawMarks)) {
      errors.push('marks 必须是数组')
    } else {
      readMarks(rawMarks, doc, errors)
    }
  }
  if (doc.marks.length > limits.maxMarks) errors.push(`marks 超过 ${limits.maxMarks} 条上限`)
  const rawItems = parsed.value.items
  if (!Array.isArray(rawItems)) {
    errors.push('items 必须是数组')
  } else if (rawItems.length > limits.maxItems) {
    errors.push(`items 超过 ${limits.maxItems} 条上限`)
  } else {
    readItems(rawItems, doc, errors)
    validateItemAnchors(doc.items, doc.marks, errors)
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_ERRORS) }
  return { ok: true, doc }
}

/** 刻度解析：缺 id 统一补号（避免与后文显式 id 抢号）；label 必须是非空文本 */
function readMarks(rawMarks: unknown[], doc: TimelineDocument, errors: string[]): void {
  const drafts: Array<{ mark: TimelineMark; label: string }> = []
  rawMarks.forEach((raw, index) => {
    const label = `第 ${index + 1} 个刻度`
    if (!isRecord(raw)) {
      errors.push(`${label}：必须是对象`)
      return
    }
    let id = ''
    if (raw.id !== undefined && raw.id !== null && raw.id !== '') {
      if (typeof raw.id !== 'string' || raw.id.trim() === '') {
        errors.push(`${label}：id 必须是非空字符串`)
        return
      }
      id = raw.id.trim()
    }
    if (typeof raw.label !== 'string' || raw.label.trim() === '') {
      errors.push(`${label}：label 必须是非空文本`)
      return
    }
    drafts.push({ mark: { id, label: raw.label.trim() }, label })
  })
  const used = new Set(drafts.filter(draft => draft.mark.id !== '').map(draft => draft.mark.id))
  let counter = 1
  const seen = new Set<string>()
  for (const draft of drafts) {
    const mark = draft.mark
    if (mark.id === '') {
      while (used.has(`m${counter}`)) counter += 1
      mark.id = `m${counter}`
      used.add(mark.id)
      counter += 1
    }
    if (seen.has(mark.id)) errors.push(`${draft.label}：id「${mark.id}」与其他刻度重复`)
    seen.add(mark.id)
    doc.marks.push(mark)
  }
}

/** 事件解析：先读全量再统一复核 from/to 引用（刻度已全部就位） */
function readItems(rawItems: unknown[], doc: TimelineDocument, errors: string[]): void {
  const drafts: Array<{ item: TimelineItem; label: string }> = []
  rawItems.forEach((raw, index) => {
    const label = `第 ${index + 1} 项`
    if (!isRecord(raw)) {
      errors.push(`${label}：必须是对象`)
      return
    }
    drafts.push({ item: readItem(raw, label, errors), label })
  })
  // 缺 id 统一在全部显式 id 就位后补号（避免与后文显式 id 抢号）；显式 id 重复即错误
  const used = new Set(drafts.filter(draft => draft.item.id !== '').map(draft => draft.item.id))
  let counter = 1
  const seen = new Set<string>()
  for (const draft of drafts) {
    const item = draft.item
    if (item.id === '') {
      while (used.has(`e${counter}`)) counter += 1
      item.id = `e${counter}`
      used.add(item.id)
      counter += 1
    }
    if (seen.has(item.id)) errors.push(`${draft.label}：id「${item.id}」与其他项重复`)
    seen.add(item.id)
    doc.items.push(item)
  }
}

function readItem(raw: Record<string, unknown>, label: string, errors: string[]): TimelineItem {
  const item = createTimelineItem('')
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id.trim() === '') errors.push(`${label}：id 必须是非空字符串`)
    else item.id = raw.id.trim()
  }
  if (typeof raw.title !== 'string') errors.push(`${label}：title 必须是字符串`)
  else item.title = raw.title
  if (raw.time !== undefined) {
    if (typeof raw.time !== 'string') errors.push(`${label}：time 必须是字符串`)
    else item.time = raw.time
  }
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') errors.push(`${label}：summary 必须是字符串`)
    else item.summary = raw.summary
  }
  if (raw.chapter !== undefined && raw.chapter !== null) {
    if (!isPositiveInteger(raw.chapter)) errors.push(`${label}：chapter 必须是 1 起的整数`)
    else item.chapter = raw.chapter
  }
  if (raw.endChapter !== undefined && raw.endChapter !== null) {
    if (!isPositiveInteger(raw.endChapter)) errors.push(`${label}：endChapter 必须是 1 起的整数`)
    else if (item.chapter === null) errors.push(`${label}：endChapter 需要同时提供 chapter`)
    else if (raw.endChapter < item.chapter) errors.push(`${label}：endChapter 不能小于 chapter`)
    else if (raw.endChapter > item.chapter) item.endChapter = raw.endChapter
  }
  if (raw.from !== undefined && raw.from !== null) {
    if (typeof raw.from !== 'string' || raw.from.trim() === '') errors.push(`${label}：from 必须是刻度 id（非空字符串）`)
    else item.from = raw.from.trim()
  }
  if (raw.to !== undefined && raw.to !== null) {
    if (typeof raw.to !== 'string' || raw.to.trim() === '') errors.push(`${label}：to 必须是刻度 id（非空字符串）`)
    else item.to = raw.to.trim()
  }
  return item
}

/** from/to 引用复核（在读完全部刻度后调用）：悬空引用与顺序错误进 errors，同刻度归一为 null */
export function validateItemAnchors(items: readonly TimelineItem[], marks: readonly TimelineMark[], errors: string[]): void {
  items.forEach((item, index) => {
    const label = `第 ${index + 1} 项`
    const start = markIndexOf(marks, item.from)
    if (item.from !== null && start < 0) errors.push(`${label}：from 指向不存在的刻度「${item.from}」`)
    if (item.to !== null) {
      if (item.from === null) {
        errors.push(`${label}：to 需要同时提供 from`)
      } else {
        const end = markIndexOf(marks, item.to)
        if (item.to !== item.from && end < 0) errors.push(`${label}：to 指向不存在的刻度「${item.to}」`)
        else if (end >= 0 && end < start) errors.push(`${label}：to 的位置不能早于 from`)
        else if (end === start) item.to = null
      }
    }
  })
}

/** 项 → 可序列化对象（固定键序；空字段省略） */
function itemToJson(item: TimelineItem): Record<string, unknown> {
  const out: Record<string, unknown> = { id: item.id, title: item.title }
  if (item.time !== '') out.time = item.time
  if (item.chapter !== null) out.chapter = item.chapter
  if (item.endChapter !== null) out.endChapter = item.endChapter
  if (item.from !== null) out.from = item.from
  if (item.to !== null) out.to = item.to
  if (item.summary !== '') out.summary = item.summary
  return out
}

/** 稳定序列化：2 空格缩进 + 尾随换行；marks 为空省略；项顺序即数组顺序 */
export function serializeTimeline(doc: TimelineDocument): string {
  const payload: Record<string, unknown> = { version: 1, axis: doc.axis }
  if (doc.marks.length > 0) {
    payload.marks = doc.marks.map(mark => ({ id: mark.id, label: mark.label }))
  }
  payload.items = doc.items.map(itemToJson)
  return `${JSON.stringify(payload, null, 2)}\n`
}
