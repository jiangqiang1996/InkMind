/**
 * 作品类型适用面纯函数（src/shared/work-kind.ts）：
 * - 归一/匹配；技能/模板适用面只认声明值，缺失或未知一律回落 shared（两轨共用）。
 */
import { describe, it, expect } from 'vitest'
import {
  normalizeWorkKind,
  normalizeKindScope,
  scopeMatchesKind,
  agentMatchesKind,
  skillScopeOf,
  templateScopeOf,
} from '../../../src/shared/work-kind.js'

describe('work-kind 适用面', () => {
  it('归一与匹配：未知值回退 null / shared，未指定项目类型全部放行', () => {
    expect(normalizeWorkKind('novel')).toBe('novel')
    expect(normalizeWorkKind('screenplay')).toBe('screenplay')
    expect(normalizeWorkKind('other')).toBeNull()
    expect(normalizeKindScope('screenplay')).toBe('screenplay')
    expect(normalizeKindScope(undefined)).toBe('shared')
    expect(scopeMatchesKind('novel', null)).toBe(true)
    expect(scopeMatchesKind('novel', 'novel')).toBe(true)
    expect(scopeMatchesKind('novel', 'screenplay')).toBe(false)
    expect(scopeMatchesKind('shared', 'screenplay')).toBe(true)
    expect(agentMatchesKind('writer', 'novel')).toBe(true)
    expect(agentMatchesKind('writer', 'screenplay')).toBe(false)
  })

  it('技能/模板适用面只认声明值：缺失或未知值兜底 shared（两轨共用）', () => {
    expect(skillScopeOf()).toBe('shared')
    expect(skillScopeOf('bogus')).toBe('shared')
    expect(skillScopeOf('screenplay')).toBe('screenplay')
    expect(skillScopeOf('novel')).toBe('novel')
    expect(templateScopeOf()).toBe('shared')
    expect(templateScopeOf('bogus')).toBe('shared')
    expect(templateScopeOf('screenplay')).toBe('screenplay')
    expect(templateScopeOf('shared')).toBe('shared')
  })
})
