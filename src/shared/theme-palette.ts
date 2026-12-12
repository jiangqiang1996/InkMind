// 主题配色归一（两轴主题的配色轴）：主进程建窗底色与渲染层切配色共用同一判定。
// 未知/缺失值一律回退出厂默认配色；取值清单真源 constants theme.palettes。
import { C } from './app-config.js'
import type { ThemePalette } from './types/theme.js'

export function normalizeThemePalette(value: unknown): ThemePalette {
  const { palettes, defaultPalette } = C().theme
  return typeof value === 'string' && palettes.includes(value) ? value : defaultPalette
}
