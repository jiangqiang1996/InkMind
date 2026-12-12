// 选区 AI 快捷操作动态配置：按钮名与提示词均可用户自定义，支持增删。
// 存储：工作空间 .inkmind/selection-actions.json（settings IPC 持久化）。

import { C } from './app-config.js'
import { replacePlaceholder } from './text-template.js'

/** 提示词模板中的选区占位符（校验/实例化/设置面板共用单一字面量） */
export const SELECTION_PLACEHOLDER = '{selection}'

/** 一条快捷操作配置 */
export interface SelectionActionConfig {
  /** 稳定 ID（用于保存/删除定位；内置项固定 ID，自定义项用 uuid） */
  id: string
  /** 按钮显示名（如“缩句”“扩写”） */
  label: string
  /** 发给模型的提示词模板；{selection} 占位符替换为选中文本 */
  prompt: string
}

/** 内置默认快捷操作（用户未配置/配置损坏时回退）：真源 defaults/constants.json selectionActions.defaultActions。
 *  惰性求值并缓存冻结副本（禁止模块顶层调 C()）；元素级深冻结：消费方原地改写抛 TypeError
 *  而非静默污染模块级默认值。 */
let defaultSelectionActionsCache: readonly SelectionActionConfig[] | null = null
let defaultSelectionActionsSource: unknown = null
export function defaultSelectionActions(): readonly SelectionActionConfig[] {
  const source = C()
  if (!defaultSelectionActionsCache || defaultSelectionActionsSource !== source) {
    defaultSelectionActionsSource = source
    defaultSelectionActionsCache = Object.freeze(
      source.selectionActions.defaultActions.map(action => Object.freeze({ ...action })),
    )
  }
  return defaultSelectionActionsCache
}

/** 校验并归一化一条配置（宽容解析：字段缺失/超长的处理） */
export function normalizeSelectionAction(value: unknown, index: number): SelectionActionConfig | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  // id 先 trim 再判空：来自工作空间文件/设置导入包的配置可携带空白（' a' 与 'a' 会被当两个键保留），
  // 而 id 是落盘稳定键与设置面板行定位键——不做长度截断（自定义项 id 为 uuid，截断会破坏稳定键）
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
  const id = rawId || `action-${index}`
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  const rawPrompt = typeof raw.prompt === 'string' ? raw.prompt : ''
  if (!label || !rawPrompt) return null
  // 先截断再校验占位符：超长提示词若把 {selection} 截掉，实例化时选区内容会静默丢失，视为非法配置拒绝
  const prompt = rawPrompt.slice(0, C().selectionActions.promptMaxLength)
  if (!prompt.includes(SELECTION_PLACEHOLDER)) return null
  return {
    id,
    label: label.slice(0, C().selectionActions.labelMaxLength),
    prompt,
  }
}

/** 归一化整个配置列表（去重 id、过滤非法项；全空时回退默认；落盘形态为裸数组，仅此一种）。
 * 默认回退为元素级拷贝（与 stores/selectionActions 同口径）：仅浅拷贝数组会让消费方原地修改污染模块级默认值 */
export function normalizeSelectionActions(value: unknown): SelectionActionConfig[] {
  if (!Array.isArray(value)) return defaultSelectionActions().map(action => ({ ...action }))
  const seen = new Set<string>()
  const result: SelectionActionConfig[] = []
  for (let i = 0; i < value.length; i++) {
    const action = normalizeSelectionAction(value[i], i)
    if (action && !seen.has(action.id)) {
      seen.add(action.id)
      result.push(action)
    }
    if (result.length >= C().selectionActions.maxItems) break // 上限防滥用（真源 defaults/constants.json selectionActions 段，设置面板同源展示）
  }
  return result.length > 0 ? result : defaultSelectionActions().map(action => ({ ...action }))
}

/** 用选中文本实例化提示词模板（占位符替换单源 replacePlaceholder：选中文本含 $&/$' 等序列时不被解释为替换模式） */
export function instantiatePrompt(template: string, selection: string): string {
  return replacePlaceholder(template, SELECTION_PLACEHOLDER, selection)
}

/** 内置润色重写预设（选区栏 ⚡ 按钮 / 右键菜单共用入口）：经悬浮写作助手以当前选区发送，
 *  与用户可配置的默认快捷操作分离——该入口不可在设置面板删改。
 *  真源 defaults/constants.json selectionActions.builtinPolishRewriteAction（惰性冻结副本）。 */
export function builtinPolishRewriteAction(): Readonly<SelectionActionConfig> {
  return Object.freeze({ ...C().selectionActions.builtinPolishRewriteAction })
}

