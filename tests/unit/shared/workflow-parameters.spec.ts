/** 工作流参数纯函数：定义校验、运行值收敛、占位符单遍解析。 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import {
  hasUnresolvedWorkflowPlaceholder,
  isReservedWorkflowParameterKey,
  normalizeWorkflowParameters,
  resolveWorkflowParameterValues,
  resolveWorkflowTemplateValues,
  workflowParameterPlaceholder,
} from '../../../src/shared/workflow/parameters.js'

describe('normalizeWorkflowParameters', () => {
  it('未定义/空数组合法，合法定义归一保留可选字段', () => {
    expect(normalizeWorkflowParameters(undefined)).toEqual({ parameters: [], errors: [] })
    expect(normalizeWorkflowParameters(null)).toEqual({ parameters: [], errors: [] })
    expect(normalizeWorkflowParameters([])).toEqual({ parameters: [], errors: [] })
    expect(normalizeWorkflowParameters([
      { key: 'topic', label: ' 选题 ', required: true, multiline: true, defaultValue: '雨夜', description: '说明' },
      { key: 'style', label: '风格', required: false, defaultValue: '' },
    ])).toEqual({
      parameters: [
        { key: 'topic', label: '选题', required: true, multiline: true, defaultValue: '雨夜', description: '说明' },
        { key: 'style', label: '风格' },
      ],
      errors: [],
    })
  })

  it('拒绝非数组、保留名、重复、非法 key、非法字段与超上限', () => {
    expect(normalizeWorkflowParameters('x').errors).toEqual(['运行参数定义无效'])
    expect(normalizeWorkflowParameters([null]).errors[0]).toContain('结构无效')
    expect(normalizeWorkflowParameters([{ key: 'item', label: '保留' }]).errors[0]).toContain('保留占位符')
    expect(normalizeWorkflowParameters([{ key: 'input', label: '保留' }]).errors[0]).toContain('保留占位符')
    // 原型键：普通对象赋值不会产生自有属性，占位符永远解析不到（参数值静默丢失）
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(normalizeWorkflowParameters([{ key, label: '保留' }]).errors[0]).toContain('保留占位符')
    }
    expect(normalizeWorkflowParameters([
      { key: 'topic', label: '选题' },
      { key: 'topic', label: '重复' },
    ]).errors[0]).toContain('参数名重复')
    expect(normalizeWorkflowParameters([{ key: 'bad key', label: 'x' }]).errors[0]).toContain('参数名无效')
    expect(normalizeWorkflowParameters([{ key: ' topic ', label: 'x' }]).errors[0]).toContain('参数名无效')
    expect(normalizeWorkflowParameters([{ key: 'a'.repeat(C().workflow.parameterKeyMaxLength + 1), label: 'x' }]).errors[0]).toContain('参数名无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: '' }]).errors[0]).toContain('显示名称无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: 'x'.repeat(C().workflow.parameterLabelMaxLength + 1) }]).errors[0]).toContain('显示名称无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: 'x', description: 'd\0' }]).errors[0]).toContain('说明无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: 'x', defaultValue: 'd'.repeat(C().workflow.parameterValueMaxLength + 1) }]).errors[0]).toContain('默认值无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: 'x', required: 'yes' }]).errors[0]).toContain('required 标记无效')
    expect(normalizeWorkflowParameters([{ key: 'k', label: 'x', multiline: 1 }]).errors[0]).toContain('multiline 标记无效')
    const tooMany = Array.from({ length: C().workflow.parametersMaxLength + 1 }, (_, index) => ({ key: `p${index}`, label: `参数${index}` }))
    expect(normalizeWorkflowParameters(tooMany).errors[0]).toContain('不能超过')
  })

  it('保留名判定与占位符构造', () => {
    expect(isReservedWorkflowParameterKey('item')).toBe(true)
    expect(isReservedWorkflowParameterKey('input')).toBe(true)
    expect(isReservedWorkflowParameterKey('topic')).toBe(false)
    expect(workflowParameterPlaceholder('topic')).toBe('{{topic}}')
  })
})

describe('resolveWorkflowParameterValues', () => {
  const definitions = [
    { key: 'topic', label: '选题', required: true },
    { key: 'style', label: '风格', defaultValue: '克制' },
  ]

  it('无定义无输入返回 undefined；无定义却传值拒绝', () => {
    expect(resolveWorkflowParameterValues(undefined, undefined)).toBeUndefined()
    expect(resolveWorkflowParameterValues([], {})).toBeUndefined()
    expect(() => resolveWorkflowParameterValues(undefined, { topic: 'x' })).toThrow('该工作流没有定义运行参数')
  })

  it('补默认值、保留空可选值、必填校验与未知键/非法值拒绝', () => {
    expect(resolveWorkflowParameterValues(definitions, { topic: '雨夜剑客' })).toEqual({ topic: '雨夜剑客', style: '克制' })
    expect(resolveWorkflowParameterValues(definitions, { topic: 'x', style: '口语' })).toEqual({ topic: 'x', style: '口语' })
    expect(resolveWorkflowParameterValues(definitions, { topic: 'x', style: '' })).toEqual({ topic: 'x', style: '克制' })
    expect(() => resolveWorkflowParameterValues(definitions, {})).toThrow('请填写必填参数：选题')
    expect(() => resolveWorkflowParameterValues(definitions, { topic: '   ' })).toThrow('请填写必填参数：选题')
    expect(() => resolveWorkflowParameterValues(definitions, { topic: 'x', ghost: 'y' })).toThrow('未知运行参数：ghost')
    expect(() => resolveWorkflowParameterValues(definitions, { topic: 1 })).toThrow('值无效')
    expect(() => resolveWorkflowParameterValues(definitions, { topic: 'x'.repeat(C().workflow.parameterValueMaxLength + 1) })).toThrow('过长')
    expect(() => resolveWorkflowParameterValues(definitions, { topic: 'a\0b' })).toThrow('值无效')
    expect(() => resolveWorkflowParameterValues(definitions, 'bad')).toThrow('运行参数格式无效')
  })
})

describe('resolveWorkflowTemplateValues', () => {
  it('只替换已知键，单遍扫描不级联展开，$ 序列不被解释', () => {
    expect(resolveWorkflowTemplateValues('{{topic}}/{{style}}/{{unknown}}', { topic: 'A', style: '{{topic}}' }))
      .toBe('A/{{topic}}/{{unknown}}')
    expect(resolveWorkflowTemplateValues('{{topic}}', { topic: "$& $' $1" })).toBe("$& $' $1")
    expect(resolveWorkflowTemplateValues('无占位符', {})).toBe('无占位符')
    expect(hasUnresolvedWorkflowPlaceholder('{{topic}}')).toBe(true)
    expect(hasUnresolvedWorkflowPlaceholder('{{topic')).toBe(false)
    expect(hasUnresolvedWorkflowPlaceholder('已解析')).toBe(false)
  })
})
