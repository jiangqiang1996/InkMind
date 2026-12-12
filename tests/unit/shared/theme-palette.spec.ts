import { describe, expect, it } from 'vitest'
import { normalizeThemePalette } from '../../../src/shared/theme-palette'
import { C } from '../../../src/shared/app-config'

describe('normalizeThemePalette', () => {
  it('合法配色原样返回', () => {
    for (const palette of C().theme.palettes) expect(normalizeThemePalette(palette)).toBe(palette)
  })

  it('未知值/非字符串一律回落出厂默认配色', () => {
    expect(normalizeThemePalette('not-a-palette')).toBe(C().theme.defaultPalette)
    expect(normalizeThemePalette(undefined)).toBe(C().theme.defaultPalette)
    expect(normalizeThemePalette(42)).toBe(C().theme.defaultPalette)
  })
})
