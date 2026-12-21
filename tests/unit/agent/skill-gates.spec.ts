import { describe, expect, it } from 'vitest'
import { skillGateDeniedTools } from '../../../src/main/agent/skill-gates'

describe('skillGateDeniedTools', () => {
  it('只合并显式 deny 与技能专用只读拒绝：图像/问答会话门控不隐藏技能（技能自带降级路径）', () => {
    expect(skillGateDeniedTools({
      denyTools: ['write'],
      skillDeniedTools: ['run_skill_script'],
    })).toEqual(['write', 'run_skill_script'])
  })

  it('未声明 deny 时不产生额外条目；旧 sessionDeniedTools 字段不再参与技能门控', () => {
    expect(skillGateDeniedTools({})).toEqual([])
    expect(skillGateDeniedTools({ denyTools: ['chapter_write'] })).toEqual(['chapter_write'])
    const withSessionGates = { denyTools: ['write'], sessionDeniedTools: ['write', 'generate_image', 'ask_user_question'] }
    expect(skillGateDeniedTools(withSessionGates)).toEqual(['write'])
  })

  it('技能专用拒绝名单与显式 deny 合并去重（只读单元隐藏的工具不发布依赖它的技能）', () => {
    expect(skillGateDeniedTools({
      denyTools: ['write'],
      skillDeniedTools: ['write', 'run_skill_script'],
    })).toEqual(['write', 'run_skill_script'])
  })
})
