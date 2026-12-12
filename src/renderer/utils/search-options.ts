// 查找/替换面板的匹配选项 UI 契约（单一来源）：文件内 CM6 面板（search-panel.ts）与
// 全局搜索面板（GlobalSearchPanel.vue）共用选项定义与 Alt 快捷键映射，消除双写漂移
import type { SearchMatchOptions } from '@shared/types/search'

/** 匹配选项键（与 SearchMatchOptions 的三个布尔字段一一对应） */
export type MatchOptionKey = keyof Required<SearchMatchOptions>

interface MatchOptionDef {
  key: MatchOptionKey
  /** 切换按钮文案 */
  label: string
  /** 悬浮提示（含快捷键说明） */
  title: string
  /** Alt 组合键按键名（小写）：Alt 快捷键映射由此派生，与 key 同源免双写 */
  altKey: string
}

/** 选项定义工厂：title 的快捷键后缀由 altKey 派生（单一来源，改键位时悬浮提示自动跟随） */
function def(key: MatchOptionKey, label: string, text: string, altKey: string): MatchOptionDef {
  return { key, label, title: `${text}（Alt+${altKey.toUpperCase()}）`, altKey }
}

export const MATCH_OPTION_DEFS: readonly MatchOptionDef[] = [
  def('caseSensitive', 'Aa', '区分大小写', 'c'),
  def('wholeWord', 'W', '整词匹配', 'w'),
  def('regex', '.*', '正则表达式', 'x'),
]

/** Alt 按键名（小写）→ 匹配选项键：模块级常量，由 MATCH_OPTION_DEFS 推导（键位与选项定义同源，免双写漂移） */
const ALT_KEY_TO_OPTION: Readonly<Record<string, MatchOptionKey>> = Object.fromEntries(
  // 注意：回调参数不得命名为 def——会遮蔽本模块的工厂函数 def
  MATCH_OPTION_DEFS.map(option => [option.altKey, option.key] as const),
)

/** Alt+C/W/X → 匹配选项键；其余按键返回 null（调用方继续默认分支）。
 *  Object.hasOwn 守卫（与 chat-cards.ts 同口径）：Record 对象继承原型链，
 *  'constructor'/'toString' 等按键名不得命中继承属性 */
export function matchOptionForAltKey(key: string): MatchOptionKey | null {
  const lower = key.toLowerCase()
  return Object.hasOwn(ALT_KEY_TO_OPTION, lower) ? ALT_KEY_TO_OPTION[lower] : null
}
