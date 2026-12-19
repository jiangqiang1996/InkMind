/**
 * SKILL.md frontmatter 解析单元测试（src/shared/skill-frontmatter.ts）
 * 通用 Agent Skills 约定的格式基座：跨软件技能包互换时元数据可解析、正文无围栏残留。
 */
import { describe, it, expect } from 'vitest'
import { parseSkillFrontmatter } from '../../../src/shared/skill-frontmatter'

describe('parseSkillFrontmatter', () => {
  it('解析标准围栏块的顶层标量字段', () => {
    const { fields, body } = parseSkillFrontmatter('---\nname: demo-skill\ndescription: 演示技能\n---\n\n# 正文\n')
    expect(fields.name).toBe('demo-skill')
    expect(fields.description).toBe('演示技能')
    expect(body).toBe('# 正文\n')
  })

  it('无 frontmatter 的文本原样返回（旧格式兼容）', () => {
    const text = '# 封面提示词\n\n把设定转化为提示词。\n'
    const { fields, body } = parseSkillFrontmatter(text)
    expect(fields).toEqual({})
    expect(body).toBe(text)
  })

  it('围栏未闭合视为无 frontmatter（正文含 --- 分隔线的 Markdown 不被误伤）', () => {
    const text = '---\nname: broken\n\n正文里的水平线\n'
    const { fields, body } = parseSkillFrontmatter(text)
    expect(fields).toEqual({})
    expect(body).toBe(text)
  })

  it('首行非围栏时即使后文有 --- 也不解析', () => {
    const text = '# 标题\n\n---\nname: not-frontmatter\n---\n'
    const { fields, body } = parseSkillFrontmatter(text)
    expect(fields).toEqual({})
    expect(body).toBe(text)
  })

  it('去成对引号且双引号形态反转义 \\" 与 \\\\', () => {
    const { fields } = parseSkillFrontmatter('---\ndescription: "含\\"引号\\"与\\\\反斜杠"\nname: \'单引号名\'\n---\n正文')
    expect(fields.description).toBe('含"引号"与\\反斜杠')
    expect(fields.name).toBe('单引号名')
  })

  it('CRLF 行尾与围栏尾随空白均可解析（正文行尾归一为 LF）', () => {
    const { fields, body } = parseSkillFrontmatter('---\t\r\nname: crlf-demo\r\n---\r\n\r\n正文\r\n')
    expect(fields.name).toBe('crlf-demo')
    expect(body).toBe('正文\n')
  })

  it('空值字段与非标量行跳过，不产生空字段', () => {
    const { fields } = parseSkillFrontmatter('---\nname: ok\nempty:\n- list item\n  nested: value\n---\n正文')
    expect(fields).toEqual({ name: 'ok' })
  })

  it('未知字段原样保留（跨软件扩展字段不丢失）', () => {
    const { fields } = parseSkillFrontmatter('---\nname: demo\nlicense: MIT\nallowed-tools: read, write\n---\n正文')
    expect(fields.license).toBe('MIT')
    expect(fields['allowed-tools']).toBe('read, write')
  })

  it('围栏块后无正文时 body 为空串', () => {
    const { body } = parseSkillFrontmatter('---\nname: only-meta\n---\n')
    expect(body).toBe('')
  })

  it('UTF-8 BOM 开头仍可解析 frontmatter，正文不含 BOM', () => {
    const { fields, body } = parseSkillFrontmatter('\uFEFF---\nname: bom-skill\ndescription: 带 BOM 的技能\n---\n\n# 正文\n')
    expect(fields).toEqual({ name: 'bom-skill', description: '带 BOM 的技能' })
    expect(body).toBe('# 正文\n')
    const plain = parseSkillFrontmatter('\uFEFF# 无围栏正文')
    expect(plain.fields).toEqual({})
    expect(plain.body).toBe('# 无围栏正文')
  })

  it('切分结果无任何行时按无 frontmatter 兜底（防御分支）', () => {
    // 真实字符串 split 恒返回至少一行；构造无行输入走 lines[0] ?? '' 的缺省侧
    const text = { split: () => [] } as unknown as string
    const { fields, body } = parseSkillFrontmatter(text)
    expect(fields).toEqual({})
    expect(body).toBe(text)
  })
})
