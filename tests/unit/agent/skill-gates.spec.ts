import { describe, expect, it } from 'vitest'
import { skillGateDeniedTools } from '../../../src/main/agent/skill-gates'

describe('skillGateDeniedTools', () => {
  it('只合并会话 deny：图像/问答门控不隐藏技能（技能自带降级路径）', () => {
    expect(skillGateDeniedTools({
      denyTools: ['write'],
    })).toEqual(['write'])
  })

  it('未声明 deny 时不产生额外条目', () => {
    expect(skillGateDeniedTools({})).toEqual([])
    expect(skillGateDeniedTools({ denyTools: ['chapter_write'] })).toEqual(['chapter_write'])
  })

  it('会话 deny 与装配期收窄名单合并去重（只读单元隐藏的工具不发布依赖它的技能）', () => {
    expect(skillGateDeniedTools({
      denyTools: ['write'],
      sessionDeniedTools: ['write', 'run_skill_script'],
    })).toEqual(['write', 'run_skill_script'])
  })
})
