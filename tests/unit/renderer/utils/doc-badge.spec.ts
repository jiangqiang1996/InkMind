/**
 * 文档类型徽章取色/文案单测（src/renderer/utils/doc-badge.ts）
 * 覆盖：三种文本模式与三种大纲格式的色位映射、文案来源（constants 单源）、
 * 目录/未登记类型返回 null、类名拼接。
 * 该模块是「颜色即数据」的文件类型单一真源：目录树、标签条、编辑器徽标共用同一张表。
 */
import { describe, it, expect } from 'vitest'
import { docBadgeClass, docBadgeOf } from '@/renderer/utils/doc-badge'
import { C } from '@shared/app-config'

describe('docBadgeOf', () => {
  it('文本模式映射到各自色位，文案取 constants editor.modeLabels', () => {
    expect(docBadgeOf({ fileType: 'txt' })).toEqual({ kind: 'txt', label: C().editor.modeLabels.txt })
    expect(docBadgeOf({ fileType: 'markdown' })).toEqual({ kind: 'md', label: C().editor.modeLabels.markdown })
    expect(docBadgeOf({ fileType: 'json' })).toEqual({ kind: 'json', label: C().editor.modeLabels.json })
  })

  it('大纲图格式映射到各自色位，文案取扩展名（大写、去点）', () => {
    expect(docBadgeOf({ outlineKind: 'mind' })).toEqual({ kind: 'mind', label: 'MIND' })
    expect(docBadgeOf({ outlineKind: 'timeline' })).toEqual({ kind: 'tl', label: 'TL' })
    expect(docBadgeOf({ outlineKind: 'characterGraph' })).toEqual({ kind: 'rel', label: 'REL' })
  })

  it('大纲图格式优先于 fileType（.mind/.tl 的 fileType 也是 json，但徽章要读作格式名）', () => {
    expect(docBadgeOf({ fileType: 'json', outlineKind: 'mind' })?.kind).toBe('mind')
    expect(docBadgeOf({ fileType: 'json', outlineKind: 'timeline' })?.kind).toBe('tl')
  })

  it('markdown 大纲格式走 .md 文本色位（不是图格式）', () => {
    expect(docBadgeOf({ fileType: 'markdown', outlineKind: 'markdown' })?.kind).toBe('md')
  })

  it('未登记类型与无类型返回 null（不渲染徽章）', () => {
    expect(docBadgeOf({})).toBeNull()
    expect(docBadgeOf({ fileType: undefined, outlineKind: undefined })).toBeNull()
  })
})

describe('docBadgeClass', () => {
  it('类名由色位拼出，落在全局徽章基类上', () => {
    expect(docBadgeClass('rel')).toBe('ink-doc-badge ink-doc-badge--rel')
    expect(docBadgeClass('json')).toContain('ink-doc-badge--json')
  })
})
