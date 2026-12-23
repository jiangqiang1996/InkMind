/**
 * shared/search-regex 单元测试：主进程全局搜索与渲染端 CM6 面板共用的正则构建语义
 * 覆盖：纯文本转义、整词环视（CJK 成立）、flags、非法正则中文错误、countMatches 计数/当前序号/空匹配/上限
 */
import { describe, it, expect } from 'vitest'
import { buildSearchSource, buildSearchRegExp, countMatches, escapeRegExp, wrapWholeWord } from '../../../src/shared/search-regex.js'
import { C } from '../../../src/shared/app-config.js'
import type { SearchMatchOptions } from '../../../src/shared/types/search.js'

describe('buildSearchSource', () => {
  it('纯文本模式转义正则元字符', () => {
    expect(buildSearchSource('a.c', {})).toBe('a\\.c')
    expect(buildSearchSource('（甲）', {})).toBe('（甲）')
  })

  it('正则模式原样透传', () => {
    expect(buildSearchSource('a.c', { regex: true })).toBe('a.c')
  })

  it('整词包装环视：先转义后包装', () => {
    expect(buildSearchSource('眼', { wholeWord: true })).toBe(wrapWholeWord('眼'))
    expect(buildSearchSource('a.c', { wholeWord: true })).toBe(wrapWholeWord('a\\.c'))
    expect(buildSearchSource('a|b', { regex: true, wholeWord: true })).toBe('(?<![\\p{L}\\p{N}_])(?:a|b)(?![\\p{L}\\p{N}_])')
  })

  it('表达式长度超上限：中文拒绝（主进程搜索防挂死的第二道）', () => {
    const long = 'a'.repeat(C().search.maxQueryLength + 1)
    expect(() => buildSearchSource(long, {})).toThrow(/过长/)
  })

  it('嵌套量词（灾难性回溯形态）：正则模式中文拒绝，纯文本模式不受影响（已转义）', () => {
    expect(() => buildSearchSource('(a+)+', { regex: true })).toThrow(/嵌套量词/)
    expect(() => buildSearchSource('(.*)*', { regex: true })).toThrow(/嵌套量词/)
    expect(() => buildSearchSource('(a{2,}){3}', { regex: true })).toThrow(/嵌套量词/)
    // 纯文本模式里这些字符会被转义，不构成量词
    expect(buildSearchSource('(a+)+', {})).toBe('\\(a\\+\\)\\+')
  })

  it('重叠交替与相邻量词（灾难性/多项式回溯形态）：正则模式拒绝', () => {
    for (const query of ['(a|aa)+', '(?:a|aa)+', '(?<x>a|aa)+', '(foo|foobar)*', 'a*a*', '.*.*', '\\w+\\w*']) {
      expect(() => buildSearchSource(query, { regex: true }), query).toThrow(/高风险回溯形态/)
    }
  })

  it('普通交替与不同原子的量词不被误杀', () => {
    for (const query of [
      '(foo|bar)+', '(ab|cd)*', 'a+b+', '(?:甲|乙)',
      // 组体内的转义与字符类：`|`、`)` 在类内不切分支/不闭合组
      '(a\\|b|ab)+', '([a|b]|cc)+', '(a\\)b)+', '([)]a)+',
    ]) {
      expect(buildSearchSource(query, { regex: true }), query).toBe(query)
    }
  })
})

describe('buildSearchRegExp', () => {
  it('flags 恒含 g/m/u，默认大小写不敏感', () => {
    const re = buildSearchRegExp('abc', {})
    expect(re.global).toBe(true)
    expect(re.multiline).toBe(true)
    expect(re.unicode).toBe(true)
    expect(re.ignoreCase).toBe(true)
  })

  it('caseSensitive 时去掉 i', () => {
    expect(buildSearchRegExp('abc', { caseSensitive: true }).ignoreCase).toBe(false)
  })

  it('非法正则抛中文错误', () => {
    expect(() => buildSearchRegExp('([', { regex: true })).toThrow('正则表达式无效')
  })

  it('整词对中文成立：独立「眼」命中，「眼睛」「眼帘」不命中', () => {
    const re = buildSearchRegExp('眼', { wholeWord: true })
    const content = '眼睛\n眼\n眼帘'
    const matches = [...content.matchAll(re)].map(m => m[0])
    expect(matches).toEqual(['眼'])
  })

  it('非整词时「眼睛」「眼帘」均命中', () => {
    const re = buildSearchRegExp('眼', {})
    expect([...'眼睛\n眼\n眼帘'.matchAll(re)].length).toBe(3)
  })

  it('跨行命中：[\\s\\S] 与 ^ 行首（m flag）', () => {
    const cross = buildSearchRegExp('旧上\\n旧下', { regex: true })
    expect(cross.test('前\n旧上\n旧下\n后')).toBe(true)
    const anchor = buildSearchRegExp('^行', { regex: true })
    expect([...'行一\n行二'.matchAll(anchor)].length).toBe(2)
  })

  it('escapeRegExp 覆盖全部元字符', () => {
    const raw = '.*+?^${}()|[]\\'
    expect(new RegExp(escapeRegExp(raw)).test(raw)).toBe(true)
  })
})

describe('countMatches', () => {
  it('total 为全文档命中数，current 为包含 head 偏移命中的 1 基序号', () => {
    const re = buildSearchRegExp('眼', {})
    const content = '眼 a 眼 b 眼'
    expect(countMatches(content, re, 0)).toEqual({ total: 3, current: 1, capped: false })
    // head 落在第二个命中区间内（偏移 4）
    expect(countMatches(content, re, 4)).toEqual({ total: 3, current: 2, capped: false })
    // head 不在任何命中内
    expect(countMatches(content, re, 2)).toEqual({ total: 3, current: 0, capped: false })
  })

  it('空匹配不死循环且计数正确', () => {
    const re = buildSearchRegExp('x*', { regex: true })
    const { total } = countMatches('abc', re, 0)
    expect(total).toBe(4)
  })

  it('空匹配落在代理对中间：按码点前进，不被 V8 回退原地打转到 cap', () => {
    // 😀 是代理对：旧实现 lastIndex++ 落在低代理项，exec 回退到对首并重置 lastIndex → 恒同一命中
    const content = String.fromCodePoint(0x1F600) + 'hello'
    const result = countMatches(content, /a*/gu, 0, 10)
    // 空匹配位置：0、2..7（😀 占 2 个码元）= 7 次；旧实现会在代理对中间原地打转直到 cap
    expect(result).toEqual({ total: 7, current: 1, capped: false })
  })

  it('达 cap 即停并置 capped', () => {
    const re = buildSearchRegExp('a', {})
    const { total, capped } = countMatches('a'.repeat(50), re, 0, 10)
    expect(total).toBe(10)
    expect(capped).toBe(true)
  })

  it('正则非法传入不可能发生（构建期已抛错），无命中返回全零', () => {
    const re = buildSearchRegExp('zzz', {})
    expect(countMatches('abc', re, 0)).toEqual({ total: 0, current: 0, capped: false })
  })
})

describe('防御分支', () => {
  it('构建期抛出非 Error 值时详情回退「未知错误」', () => {
    // new RegExp 只会抛 SyntaxError（Error 实例）；经 options 访问器注入非 Error 抛出物走回退侧
    const evil = { get regex(): boolean { throw '裸字符串异常' } } as unknown as SearchMatchOptions
    expect(() => buildSearchRegExp('q', evil)).toThrow('正则表达式无效：未知错误')
  })

  it('非全局正则自动补 g：全文计数完整且入参对象不被改写', () => {
    const re = /眼/
    expect(countMatches('眼 a 眼', re, 0)).toEqual({ total: 2, current: 1, capped: false })
    expect(re.global).toBe(false)
    expect(re.lastIndex).toBe(0)
  })
})
