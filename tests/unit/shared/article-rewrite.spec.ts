/**
 * 文章重写指令拼装单元测试（src/shared/article-rewrite.ts）
 * 覆盖：buildArticleRewriteInstruction 的固定结构、custom 百分比钳制域 [50, 200]、
 * 非有限值（NaN/Infinity）兜底缺省、缺省百分比、标签映射与合法值集合的派生一致性。
 */
import { describe, it, expect } from 'vitest'
import {
  buildArticleRewriteInstruction,
  styleLabels, perspectiveLabels, tenseLabels, lengthLabels,
  styleValues, perspectiveValues, tenseValues, lengthValues,
  customLengthMin, customLengthMax, customLengthDefault,
} from '../../../src/shared/article-rewrite'
import type { ArticleRewriteOptions } from '../../../src/shared/types/writing'

/** 全部选项取 preserve 的基线（各用例只改动关心的键） */
function options(overrides: Partial<ArticleRewriteOptions> = {}): ArticleRewriteOptions {
  return { style: 'preserve', perspective: 'preserve', tense: 'preserve', lengthControl: 'preserve', ...overrides }
}

describe('buildArticleRewriteInstruction', () => {
  it('preserve 全选项：五个字段按固定顺序以分号连接，首行为固定指令', () => {
    const instruction = buildArticleRewriteInstruction(options())
    const lines = instruction.split('；')
    expect(lines).toHaveLength(5)
    expect(lines[0]).toBe('请重写以下文章')
    expect(lines[1]).toBe(`风格：${styleLabels().preserve}`)
    expect(lines[2]).toBe(`视角：${perspectiveLabels().preserve}`)
    expect(lines[3]).toBe(`时态：${tenseLabels().preserve}`)
    expect(lines[4]).toBe(`长度：${lengthLabels().preserve}`)
  })

  it('每个枚举取值都映射到指令中对应的中文标签', () => {
    const style = styleLabels()
    for (const key of Object.keys(style) as ArticleRewriteOptions['style'][]) {
      expect(buildArticleRewriteInstruction(options({ style: key }))).toContain(`风格：${style[key]}`)
    }
    const perspective = perspectiveLabels()
    for (const key of Object.keys(perspective) as ArticleRewriteOptions['perspective'][]) {
      expect(buildArticleRewriteInstruction(options({ perspective: key }))).toContain(`视角：${perspective[key]}`)
    }
    const tense = tenseLabels()
    for (const key of Object.keys(tense) as ArticleRewriteOptions['tense'][]) {
      expect(buildArticleRewriteInstruction(options({ tense: key }))).toContain(`时态：${tense[key]}`)
    }
    const length = lengthLabels()
    for (const key of Object.keys(length) as Exclude<ArticleRewriteOptions['lengthControl'], 'custom'>[]) {
      expect(buildArticleRewriteInstruction(options({ lengthControl: key }))).toContain(`长度：${length[key]}`)
    }
  })

  it('custom 长度：生效域内的百分比原样插值', () => {
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: 75 })))
      .toContain(`长度：长度调整为75%`)
  })

  it('custom 长度：越界百分比钳制到生效域边界', () => {
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: customLengthMin() - 1 })))
      .toContain(`长度调整为${customLengthMin()}%`)
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: customLengthMax() + 50 })))
      .toContain(`长度调整为${customLengthMax()}%`)
  })

  it('custom 长度：缺省与非有限值（NaN/Infinity）兜底为缺省百分比，不产出「NaN%」注入指令', () => {
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom' })))
      .toContain(`长度调整为${customLengthDefault()}%`)
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: NaN })))
      .toContain(`长度调整为${customLengthDefault()}%`)
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: Infinity })))
      .toContain(`长度调整为${customLengthDefault()}%`)
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: -Infinity })))
      .toContain(`长度调整为${customLengthDefault()}%`)
  })

  it('非 custom 长度控制时 customLengthPercent 不进入指令', () => {
    const instruction = buildArticleRewriteInstruction(options({ lengthControl: 'shorten', customLengthPercent: 88 }))
    expect(instruction).toContain(`长度：${lengthLabels().shorten}`)
    expect(instruction).not.toContain('88')
  })

  it('边界百分比取值恰好落在生效域内不被钳制', () => {
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: customLengthMin() })))
      .toContain(`长度调整为${customLengthMin()}%`)
    expect(buildArticleRewriteInstruction(options({ lengthControl: 'custom', customLengthPercent: customLengthMax() })))
      .toContain(`长度调整为${customLengthMax()}%`)
  })
})

describe('合法值集合（由标签映射键派生）', () => {
  it('各集合与对应标签映射键一一对应；lengthValues 额外包含 custom', () => {
    expect([...styleValues()].sort()).toEqual(Object.keys(styleLabels()).sort())
    expect([...perspectiveValues()].sort()).toEqual(Object.keys(perspectiveLabels()).sort())
    expect([...tenseValues()].sort()).toEqual(Object.keys(tenseLabels()).sort())
    expect(lengthValues().has('custom')).toBe(true)
    expect([...lengthValues()].filter(v => v !== 'custom').sort()).toEqual(Object.keys(lengthLabels()).sort())
  })

  it('钳制域常量满足 MIN < DEFAULT < MAX（滑块域自洽）', () => {
    expect(customLengthMin()).toBeLessThan(customLengthDefault())
    expect(customLengthDefault()).toBeLessThan(customLengthMax())
  })
})
