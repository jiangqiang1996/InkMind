// 分类色板取色（「颜色即数据」的单一取色入口）。
// 色相值本体在 variables.scss 的 L4 段（--ink-cat-*），本模块只负责「谁取哪个色相」：
//   ① 有序取色（categoricalHueAt）：列表/分支/区块按序号取色，相邻序号色相相距 ≥100°（色盲友好）；
//   ② 稳定取色（categoricalHueOf）：阵营名一类自由文本按内容哈希取色，同一取值恒同色、跨会话稳定。
// 组件侧一律经 categoricalVar() 取 CSS 变量名，禁止在组件里写裸 hex（design-system.spec 会扫）。

import { fnv1a32 } from './stable-hash'

/** 全部色相（与 variables.scss 的 --ink-cat-* 一一对应） */
export const CATEGORICAL_HUES = [
  'red', 'orange', 'amber', 'lime', 'green', 'emerald',
  'teal', 'sky', 'blue', 'violet', 'fuchsia', 'pink',
] as const

export type CategoricalHue = typeof CATEGORICAL_HUES[number]

/** 有序取色序列：手排使相邻序号色相相距 ≥100°，连续条目不会糊成一片（原生色相序做不到） */
export const CATEGORICAL_ORDER: readonly CategoricalHue[] = [
  'red', 'sky', 'amber', 'violet', 'emerald', 'orange',
  'blue', 'lime', 'fuchsia', 'teal', 'pink', 'green',
]

/** 按序号取色（负数与超界均安全回卷） */
export function categoricalHueAt(index: number): CategoricalHue {
  const safe = Number.isFinite(index) ? Math.trunc(index) : 0
  return CATEGORICAL_ORDER[((safe % CATEGORICAL_ORDER.length) + CATEGORICAL_ORDER.length) % CATEGORICAL_ORDER.length]
}

/** 按自由文本取色：同一文本恒同色（阵营/势力/标签一类无固定序的取值） */
export function categoricalHueOf(keyword: string): CategoricalHue {
  const trimmed = keyword.trim()
  if (!trimmed) return CATEGORICAL_ORDER[0]
  return CATEGORICAL_ORDER[fnv1a32(trimmed.toLowerCase()) % CATEGORICAL_ORDER.length]
}

/** 取 CSS 变量引用：fg（文字/描边）或 soft（浅底） */
export function categoricalVar(hue: CategoricalHue, tone: 'fg' | 'soft' = 'fg'): string {
  return tone === 'soft' ? `var(--ink-cat-${hue}-soft)` : `var(--ink-cat-${hue})`
}
