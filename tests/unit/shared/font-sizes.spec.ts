/**
 * shared/font-sizes 单元测试：归一化/钳制/区域 CSS 变量生成
 * （三区域字号的纯逻辑真源，main 落盘校验与渲染层 store 共用）
 */
import { describe, it, expect } from 'vitest'
import {
  defaultFontSizes,
  fontSizeRanges,
  areaFontVars,
  clampFontSize,
  normalizeFontSizes,
} from '../../../src/shared/font-sizes'

// 出厂默认与范围真源 defaults/constants.json editor 段（setup 已填充；与被测模块同源快照）
const DEFAULT_FONT_SIZES = defaultFontSizes()
const FONT_SIZE_RANGES = fontSizeRanges()

describe('normalizeFontSizes', () => {
  it('非对象/数组/空值回退三键默认', () => {
    for (const bad of [undefined, null, 'x', 42, [13, 18, 12]]) {
      expect(normalizeFontSizes(bad)).toEqual(DEFAULT_FONT_SIZES)
    }
  })

  it('逐区域宽容：非法字段回退默认，合法字段保留', () => {
    expect(normalizeFontSizes({ sidebar: 15, editor: '20', timeline: null }))
      .toEqual({ sidebar: 15, editor: DEFAULT_FONT_SIZES.editor, timeline: DEFAULT_FONT_SIZES.timeline })
  })

  it('越界与非整数被钳制取整', () => {
    expect(normalizeFontSizes({ sidebar: 999, editor: 0, timeline: 13.6 }))
      .toEqual({ sidebar: 22, editor: 12, timeline: 14 })
  })

  it('NaN/Infinity 回退默认（Number 类型但非有限值）', () => {
    expect(normalizeFontSizes({ sidebar: Number.NaN, editor: Number.POSITIVE_INFINITY, timeline: 12 }))
      .toEqual({ sidebar: 13, editor: 18, timeline: 12 })
  })
})

describe('clampFontSize', () => {
  it('三区域边界钳制', () => {
    expect(clampFontSize('sidebar', 1)).toBe(FONT_SIZE_RANGES.sidebar.min)
    expect(clampFontSize('sidebar', 100)).toBe(FONT_SIZE_RANGES.sidebar.max)
    expect(clampFontSize('editor', 1)).toBe(FONT_SIZE_RANGES.editor.min)
    expect(clampFontSize('editor', 100)).toBe(FONT_SIZE_RANGES.editor.max)
  })

  it('非有限值回退区域默认', () => {
    expect(clampFontSize('timeline', Number.NaN)).toBe(FONT_SIZE_RANGES.timeline.default)
  })
})

describe('areaFontVars', () => {
  it('sidebar/timeline 默认值返回空对象：出厂渲染零扰动（视觉基线不变）', () => {
    expect(areaFontVars('sidebar', FONT_SIZE_RANGES.sidebar.default)).toEqual({})
    expect(areaFontVars('timeline', FONT_SIZE_RANGES.timeline.default)).toEqual({})
  })

  it('editor 区恒下发正文字号与缩放比例（默认值也不例外：消费侧按当前值而非回退链取用）', () => {
    expect(areaFontVars('editor', FONT_SIZE_RANGES.editor.default)).toEqual({
      '--ink-fs-prose': `${FONT_SIZE_RANGES.editor.default}px`,
      '--ink-editor-zoom': '1',
    })
    expect(areaFontVars('editor', 24)).toEqual({
      '--ink-fs-prose': '24px',
      '--ink-editor-zoom': String(24 / FONT_SIZE_RANGES.editor.default),
    })
  })

  it('sidebar 区按 size/default 比例缩放整套 --ink-fs-* 阶梯', () => {
    // sidebar 默认 13、上限 22：scale=22/13≈1.6923 → base(13)→22、sm(12)→20、micro(11)→19
    const vars = areaFontVars('sidebar', 22)
    expect(vars['--ink-fs-base']).toBe('22px')
    expect(vars['--ink-fs-sm']).toBe('20px')
    expect(vars['--ink-fs-micro']).toBe('19px')
    expect(vars['--ink-fs-prose']).toBeUndefined()
  })

  it('缩小到极限时 token 不低于可读下限', () => {
    const vars = areaFontVars('sidebar', FONT_SIZE_RANGES.sidebar.min)
    for (const value of Object.values(vars)) {
      expect(parseInt(value, 10)).toBeGreaterThanOrEqual(9)
    }
  })

  it('越界入参先钳制再生成变量', () => {
    expect(areaFontVars('editor', 999)).toEqual({
      '--ink-fs-prose': `${FONT_SIZE_RANGES.editor.max}px`,
      '--ink-editor-zoom': String(FONT_SIZE_RANGES.editor.max / FONT_SIZE_RANGES.editor.default),
    })
  })
})
