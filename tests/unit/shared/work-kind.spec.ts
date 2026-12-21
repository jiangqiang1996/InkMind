/**
 * 作品领域隔离纯函数（src/shared/work-kind.ts）：
 * - 作品类型仅 novel / screenplay；代理与技能领域仅 novel / screenplay / global，三者严格隔离不跨域共享。
 */
import { describe, it, expect } from 'vitest'
import {
  normalizeWorkKind,
  normalizeWorkDomain,
  normalizeContentDomain,
  domainMatchesKind,
  agentDomainOf,
  agentDomainMatches,
  agentMatchesKind,
  isGeneralAgentId,
  normalizeSkillDomain,
  skillDomainOf,
  skillDomainAllowedForAgentDomain,
  skillDomainAllowedForWorkKind,
  SOURCE_REFERENCE_DIR,
  SOURCE_REFERENCE_DIRS,
} from '../../../src/shared/work-kind.js'

describe('work-kind 领域隔离', () => {
  it('归一与匹配：未知值回退 null / novel，未指定项目类型全部放行', () => {
    expect(normalizeWorkKind('novel')).toBe('novel')
    expect(normalizeWorkKind('screenplay')).toBe('screenplay')
    expect(normalizeWorkKind('other')).toBeNull()
    expect(normalizeWorkDomain('global')).toBe('global')
    expect(normalizeWorkDomain('shared')).toBeNull()
    expect(normalizeContentDomain(undefined)).toBe('novel')
    expect(normalizeContentDomain('bogus')).toBe('novel')
    expect(domainMatchesKind('novel', null)).toBe(true)
    expect(domainMatchesKind('novel', 'novel')).toBe(true)
    expect(domainMatchesKind('novel', 'screenplay')).toBe(false)
    expect(domainMatchesKind('global', 'screenplay')).toBe(false)
  })

  it('代理领域：15 个内置代理分属三个领域，领域通用代理为三个固定 ID', () => {
    expect(agentDomainOf('novel-writer')).toBe('novel')
    expect(agentDomainOf('novel-writer') && agentMatchesKind('novel-writer', 'novel')).toBe(true)
    expect(agentMatchesKind('novel-writer', 'screenplay')).toBe(false)
    expect(agentDomainOf('screenplay-writer')).toBe('screenplay')
    expect(agentDomainOf('global')).toBe('global')
    expect(agentDomainOf('custom-agent')).toBeUndefined()
    expect(agentDomainMatches('novel', 'novel')).toBe(true)
    expect(agentDomainMatches(undefined, null)).toBe(true)
    expect(isGeneralAgentId('novel-general')).toBe(true)
    expect(isGeneralAgentId('screenplay-general')).toBe(true)
    expect(isGeneralAgentId('global')).toBe(true)
    expect(isGeneralAgentId('novel-writer')).toBe(false)
  })

  it('通用技能（common）在所有领域可用，其他技能保持对应领域隔离', () => {
    expect(normalizeSkillDomain('common')).toBe('common')
    expect(normalizeSkillDomain('shared')).toBe('common')
    expect(normalizeSkillDomain('novel')).toBe('novel')
    expect(normalizeSkillDomain('bogus')).toBeNull()
    expect(skillDomainOf(undefined)).toBe('novel')
    expect(skillDomainAllowedForAgentDomain('common', 'novel')).toBe(true)
    expect(skillDomainAllowedForAgentDomain('common', 'screenplay')).toBe(true)
    expect(skillDomainAllowedForAgentDomain('common', 'global')).toBe(true)
    expect(skillDomainAllowedForAgentDomain('novel', 'screenplay')).toBe(false)
    expect(skillDomainAllowedForAgentDomain('global', 'novel')).toBe(false)
    expect(skillDomainAllowedForWorkKind('common', 'screenplay')).toBe(true)
    expect(skillDomainAllowedForWorkKind('global', 'novel')).toBe(false)
  })

  it('跨类型参考目录统一为中性 资料库/来源参考', () => {
    expect(SOURCE_REFERENCE_DIR).toBe('资料库/来源参考')
    expect(SOURCE_REFERENCE_DIRS.novel).toBe(SOURCE_REFERENCE_DIR)
    expect(SOURCE_REFERENCE_DIRS.screenplay).toBe(SOURCE_REFERENCE_DIR)
  })
})
