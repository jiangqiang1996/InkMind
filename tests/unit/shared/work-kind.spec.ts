/**
 * 作品类型适用面纯函数（src/shared/work-kind.ts）：
 * - 归一/匹配；未知技能/模板缺省 shared 兜底（旧工作空间缺 frontmatter 时两轨通用）。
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

  it('未知技能/模板 ID 且未声明适用面时兜底 shared（两轨共用）', () => {
    expect(skillScopeOf('unknown-skill-id')).toBe('shared')
    expect(skillScopeOf('write-script')).toBe('screenplay')
    expect(skillScopeOf('write-script', 'novel')).toBe('novel')
    expect(templateScopeOf('unknown-template-id')).toBe('shared')
    expect(templateScopeOf('template-script-writing')).toBe('screenplay')
    expect(templateScopeOf('template-script-writing', 'shared')).toBe('shared')
  })
})
