import { describe, expect, it } from 'vitest'

import {
  isEditorViewMode,
  parseEditorViewMode,
  resolveEffectiveViewMode,
  resolveSplitActive,
  type EditorViewMode,
} from '../../../../src/renderer/utils/editor-view-mode'

describe('isEditorViewMode', () => {
  it('识别三种合法模式', () => {
    expect(isEditorViewMode('edit')).toBe(true)
    expect(isEditorViewMode('preview')).toBe(true)
    expect(isEditorViewMode('split')).toBe(true)
  })

  it('拒绝非字符串与未登记字符串', () => {
    expect(isEditorViewMode(null)).toBe(false)
    expect(isEditorViewMode(undefined)).toBe(false)
    expect(isEditorViewMode(42)).toBe(false)
    expect(isEditorViewMode('SPLIT')).toBe(false)
    expect(isEditorViewMode('')).toBe(false)
  })
})

describe('parseEditorViewMode', () => {
  it('合法字符串原样返回', () => {
    expect(parseEditorViewMode('preview')).toBe('preview')
    expect(parseEditorViewMode('split')).toBe('split')
  })

  it('非法/空/缺省回落 edit', () => {
    expect(parseEditorViewMode(null)).toBe('edit')
    expect(parseEditorViewMode(undefined)).toBe('edit')
    expect(parseEditorViewMode('')).toBe('edit')
    expect(parseEditorViewMode('other')).toBe('edit')
  })
})

describe('resolveSplitActive', () => {
  const threshold = 624
  const hysteresis = 24

  it('未分屏时需达到阈值 + 迟滞才进入', () => {
    expect(resolveSplitActive(647, threshold, hysteresis, false)).toBe(false)
    expect(resolveSplitActive(648, threshold, hysteresis, false)).toBe(true)
    expect(resolveSplitActive(700, threshold, hysteresis, false)).toBe(true)
  })

  it('已分屏时低于阈值才退化（迟滞区间内维持）', () => {
    // 已分屏：宽度落在迟滞区间 [624, 648) 内仍维持分屏
    expect(resolveSplitActive(630, threshold, hysteresis, true)).toBe(true)
    expect(resolveSplitActive(624, threshold, hysteresis, true)).toBe(true)
    expect(resolveSplitActive(623, threshold, hysteresis, true)).toBe(false)
  })

  it('阈值线两侧不抖动：1px 步进不产生反复进退', () => {
    // 未分屏 → 越过进入线后才激活；激活后回落到退化线以下才关闭
    let active = resolveSplitActive(600, threshold, hysteresis, false)
    expect(active).toBe(false)
    active = resolveSplitActive(649, threshold, hysteresis, active)
    expect(active).toBe(true)
    active = resolveSplitActive(640, threshold, hysteresis, active)
    expect(active).toBe(true)
    active = resolveSplitActive(622, threshold, hysteresis, active)
    expect(active).toBe(false)
  })
})

describe('resolveEffectiveViewMode', () => {
  const threshold = 624
  const hysteresis = 24

  it('非 split 请求原样返回（不测宽）', () => {
    expect(resolveEffectiveViewMode('edit', 100, threshold, hysteresis, false, 'edit')).toBe('edit')
    expect(resolveEffectiveViewMode('preview', 100, threshold, hysteresis, false, 'preview')).toBe('preview')
  })

  it('split 请求且宽度足够时进入分屏', () => {
    expect(resolveEffectiveViewMode('split', 800, threshold, hysteresis, false, 'edit')).toBe('split')
  })

  it('split 请求但宽度不足时退化为活跃侧', () => {
    expect(resolveEffectiveViewMode('split', 300, threshold, hysteresis, false, 'preview')).toBe('preview')
    expect(resolveEffectiveViewMode('split', 300, threshold, hysteresis, false, 'edit')).toBe('edit')
  })

  it('已在分屏状态时，宽度落在迟滞区间仍维持分屏', () => {
    const mode: EditorViewMode = 'split'
    expect(resolveEffectiveViewMode(mode, 630, threshold, hysteresis, true, 'edit')).toBe('split')
  })
})
