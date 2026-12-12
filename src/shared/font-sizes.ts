// 三区域独立字号配置（IDEA 式 Ctrl+滚轮缩放）：左侧文件树 sidebar / 编辑区 editor / 底部版本时间轴 timeline。
// 持久化：工作空间 .inkmind/font-sizes.json（settings IPC 落盘）；文件缺失/损坏经 normalizeFontSizes 回退出厂默认，
// 删除工作空间内容即恢复出厂设置。main 落盘校验与渲染层 store 共用本模块，禁止双写。

import { C } from './app-config.js'

/** 可独立缩放的三个区域 */
export type FontSizeArea = 'sidebar' | 'editor' | 'timeline'

/** 三区域字号集合（px，落盘形态即此结构的 JSON 对象） */
export type FontSizes = Record<FontSizeArea, number>

/** 每区域的取值范围与出厂默认（取值真源 defaults/constants.json editor 段；惰性读取，禁止模块顶层求值） */
export function fontSizeRanges(): Record<FontSizeArea, { min: number; max: number; default: number }> {
  const editor = C().editor
  return {
    sidebar: { min: editor.sidebarFontSizeMin, max: editor.sidebarFontSizeMax, default: editor.sidebarFontSizeDefault },
    editor: { min: editor.editorFontSizeMin, max: editor.editorFontSizeMax, default: editor.editorFontSizeDefault },
    timeline: { min: editor.timelineFontSizeMin, max: editor.timelineFontSizeMax, default: editor.timelineFontSizeDefault },
  }
}

const FONT_SIZE_AREAS: readonly FontSizeArea[] = ['sidebar', 'editor', 'timeline']

/** 三区域出厂默认字号（惰性读取 editor 段默认值） */
export function defaultFontSizes(): FontSizes {
  const ranges = fontSizeRanges()
  return {
    sidebar: ranges.sidebar.default,
    editor: ranges.editor.default,
    timeline: ranges.timeline.default,
  }
}

/** 钳制到区域合法范围并取整（NaN/非有限值回退默认） */
export function clampFontSize(area: FontSizeArea, value: number): number {
  const range = fontSizeRanges()[area]
  if (!Number.isFinite(value)) return range.default
  return Math.min(range.max, Math.max(range.min, Math.round(value)))
}

/** 宽容归一化整个字号集合：非对象/字段缺失/非数值/越界的区域逐项回退默认，
 *  消费方（main 落盘前、渲染层 store 加载后）拿到的永远是三键齐全的合法值 */
export function normalizeFontSizes(value: unknown): FontSizes {
  const raw = (value && typeof value === 'object' && !Array.isArray(value)) ? value as Record<string, unknown> : {}
  const result = defaultFontSizes()
  for (const area of FONT_SIZE_AREAS) {
    const candidate = raw[area]
    if (typeof candidate === 'number') result[area] = clampFontSize(area, candidate)
  }
  return result
}

/** 字号阶梯基准（px）：与 variables.scss 语义层 --ink-fs-* 出厂值同源。
 *  结构性重复（与 theme 背景色的双副本同模式）：修改 variables.scss 字号梯度须同步本表 */
const FS_TOKEN_LADDER: ReadonlyArray<readonly [token: string, basePx: number]> = [
  ['--ink-fs-micro', 11],
  ['--ink-fs-xs', 11],
  ['--ink-fs-sm', 12],
  ['--ink-fs-base', 13],
  ['--ink-fs-lg', 14],
  ['--ink-fs-xl', 16],
  ['--ink-fs-title', 20],
  ['--ink-fs-display', 22],
  ['--ink-fs-hero', 28],
]

/** 区域容器的 CSS 变量覆写（挂 :style 用）：
 *  - editor 区驱动正文排版 --ink-fs-prose 与全内容缩放 --ink-editor-zoom（源码面/预览面
 *    按各自基准字号等比缩放，标签页/工具栏等 chrome 保持原字号）；
 *  - sidebar/timeline 区按 size/default 比例缩放整套 --ink-fs-* 阶梯（别名 token card-title/meta
 *    经 var() 引用链自动跟随）；
 *  - sidebar/timeline 等于默认值时返回空对象：不产生覆写，渲染结果与出厂完全一致（e2e 视觉基线零扰动） */
export function areaFontVars(area: FontSizeArea, size: number): Record<string, string> {
  const px = clampFontSize(area, size)
  const defaultPx = fontSizeRanges()[area].default
  if (area === 'editor') {
    // editor 恒下发两键（默认值也不例外）：--ink-fs-prose 是「当前值」而非回退链的一部分，
    // --ink-editor-zoom 为相对出厂默认的比例（1 = 未缩放，消费侧 calc 乘各自基准字号）
    return { '--ink-fs-prose': `${px}px`, '--ink-editor-zoom': String(px / defaultPx) }
  }
  const scale = px / defaultPx
  if (scale === 1) return {}
  const vars: Record<string, string> = {}
  // 缩放后 token 的像素下限（极小值在中文渲染下不可读且布局塌陷）：真源 constants editor.scaledTokenMinPx
  const minPx = C().editor.scaledTokenMinPx
  for (const [token, basePx] of FS_TOKEN_LADDER) {
    vars[token] = `${Math.max(minPx, Math.round(basePx * scale))}px`
  }
  return vars
}
