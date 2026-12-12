/**
 * 技能下拉「不可用项」呈现（renderer/utils/skill-option.ts）
 *
 * 内置代理配置面板与自定义代理面板共用同一实现：两处若各写一份，改一处忘另一处
 * 就会出现「一处置灰、一处照选」。本文件钉住该实现的门控口径与呈现方式：
 * - on：可选、无原因后缀
 * - off：置灰 + 「已停用」
 * - 原因文案取 constants skills.ui（禁硬编码）
 * - 呈现走选项的 label 渲染函数而非 render-option：后者会整体替换 naive-ui 的选项壳，
 *   连带丢掉内边距与悬停底色，选项退化成一列没有交互反馈的裸文字。
 *   本文件用「壳由 naive 负责、label 只出内容」这条契约把它钉住。
 */
import { describe, it, expect } from 'vitest'
import { renderSkillLabel, skillSelectOptions } from '@renderer/utils/skill-option'
import { C } from '@shared/app-config'
import type { SkillManifest } from '@shared/types/skills'

function skill(id: string, name: string, disabledState: SkillManifest['disabledState']): SkillManifest {
  return { id, name, description: '描述', disabledState } as SkillManifest
}

/** 把 VNode 摊平成可断言的文本与 class 串 */
function flatten(node: unknown): { text: string; classes: string[] } {
  const vnode = node as { children?: unknown; props?: Record<string, unknown> }
  const own = typeof vnode.children === 'string' ? (vnode.children as string) : ''
  const cls = typeof vnode.props?.class === 'string' ? (vnode.props.class as string) : ''
  let text = own
  const classes = cls ? cls.split(/\s+/).filter(Boolean) : []
  for (const kid of Array.isArray(vnode.children) ? vnode.children : []) {
    const part = flatten(kid)
    text += part.text
    classes.push(...part.classes)
  }
  return { text, classes }
}

describe('skillSelectOptions 两态门控', () => {
  const skills = [
    skill('on-skill', '启用技能', 'on'),
    skill('off-skill', '已停技能', 'off'),
  ]

  it('启用项可选且无原因后缀', () => {
    const option = skillSelectOptions(skills).find(item => item.value === 'on-skill')!
    expect(option.disabled).toBe(false)
    const { text } = flatten(option.label())
    expect(text).toBe('启用技能')
  })

  it('已停用项置灰并带「已停用」后缀', () => {
    const option = skillSelectOptions(skills).find(item => item.value === 'off-skill')!
    expect(option.disabled).toBe(true)
    const { text } = flatten(option.label())
    expect(text).toContain('已停技能')
    expect(text).toContain(C().skills.ui.bindingOptionOff)
  })

  it('原因文案与展示名取自常量与技能元数据，不硬编码', () => {
    const options = skillSelectOptions(skills)
    expect(options.map(item => item.disabled)).toEqual([false, true])
    expect(options.map(item => flatten(item.label()).text)).toEqual([
      '启用技能',
      `已停技能${C().skills.ui.bindingOptionOff}`,
    ])
  })
})

describe('选项内容渲染形态', () => {
  it('可用项：只有展示名，无原因后缀节点', () => {
    const { text, classes } = flatten(renderSkillLabel('甲', '')())
    expect(text).toBe('甲')
    expect(classes).toEqual(['skill-option', 'skill-option-name'])
  })

  it('不可用项：原因后缀独立成节点，class 与文案分离', () => {
    const { text, classes } = flatten(renderSkillLabel('乙', C().skills.ui.bindingOptionOff)())
    expect(classes).toEqual(['skill-option', 'skill-option-name', 'skill-option-reason'])
    expect(text).toBe(`乙${C().skills.ui.bindingOptionOff}`)
  })

  it('内容根是 inline-flex 的 span（外壳交给 naive，壳内只排布一行内容）', () => {
    const vnode = renderSkillLabel('丙', '')() as { type: unknown; props: Record<string, unknown> }
    expect(vnode.type).toBe('span')
    expect(vnode.props.class).toBe('skill-option')
  })
})
