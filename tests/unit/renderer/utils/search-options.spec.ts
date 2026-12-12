/**
 * 查找匹配选项契约单测（src/renderer/utils/search-options.ts）
 *
 * 覆盖：MATCH_OPTION_DEFS 与 SearchMatchOptions 三字段一一对应、
 * title 快捷键后缀由 altKey 派生（大写）、matchOptionForAltKey 大小写不敏感命中与未命中 null。
 */
import { describe, it, expect } from 'vitest'
import { MATCH_OPTION_DEFS, matchOptionForAltKey } from '@renderer/utils/search-options'

describe('MATCH_OPTION_DEFS', () => {
  it('三个选项与 SearchMatchOptions 的布尔字段一一对应，altKey 互不重复', () => {
    expect(MATCH_OPTION_DEFS.map(def => def.key).sort()).toEqual(['caseSensitive', 'regex', 'wholeWord'])
    expect(new Set(MATCH_OPTION_DEFS.map(def => def.altKey)).size).toBe(MATCH_OPTION_DEFS.length)
  })

  it('title 快捷键后缀由 altKey 派生（大写形态），改键位提示自动跟随', () => {
    for (const def of MATCH_OPTION_DEFS) {
      expect(def.title.endsWith(`（Alt+${def.altKey.toUpperCase()}）`)).toBe(true)
      expect(def.label.length).toBeGreaterThan(0)
    }
  })
})

describe('matchOptionForAltKey', () => {
  it('每个定义的 altKey 大小写形态都映射回自身选项键', () => {
    for (const def of MATCH_OPTION_DEFS) {
      expect(matchOptionForAltKey(def.altKey)).toBe(def.key)
      expect(matchOptionForAltKey(def.altKey.toUpperCase())).toBe(def.key)
    }
  })

  it('未注册按键返回 null（调用方继续默认分支）', () => {
    expect(matchOptionForAltKey('z')).toBeNull()
    expect(matchOptionForAltKey('Enter')).toBeNull()
    expect(matchOptionForAltKey('')).toBeNull()
  })
})
