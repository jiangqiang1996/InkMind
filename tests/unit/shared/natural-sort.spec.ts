// natural-sort 单测：自然序比较（中文数字解析单测见 chinese-numeral.spec.ts）
import { describe, it, expect, vi, afterEach } from 'vitest'
import { compareNaturalName } from '../../../src/shared/natural-sort'

describe('compareNaturalName', () => {
  it('中文数字章节名按数值排序', () => {
    const names = ['第十二章.txt', '第一章.txt', '第二十章.txt', '第三章.txt', '第二章.txt', '第十章.txt']
    expect(names.slice().sort(compareNaturalName)).toEqual([
      '第一章.txt', '第二章.txt', '第三章.txt', '第十章.txt', '第十二章.txt', '第二十章.txt',
    ])
  })

  it('ASCII 数字与中文数字混排均按数值', () => {
    expect(compareNaturalName('第2章', '第10章')).toBeLessThan(0)
    expect(compareNaturalName('第1章', '第二章')).toBeLessThan(0)
    expect(compareNaturalName('第9章', '第十章')).toBeLessThan(0)
  })

  it('文本段保持拼音序，前缀相同时短名在前', () => {
    expect(compareNaturalName('主线索甲.md', '主线索乙.md')).toBeLessThan(0)
    expect(compareNaturalName('aaa', 'zzz')).toBeLessThan(0)
    expect(compareNaturalName('正文', '正文.txt')).toBeLessThan(0)
  })

  it('相等与确定性：同名恒为 0，同值异写有稳定次序', () => {
    expect(compareNaturalName('第一章', '第一章')).toBe(0)
    // 「第1章」与「第一章」自然序相等 → 原始字符串兜底，结果确定且反对称
    const c = compareNaturalName('第1章', '第一章')
    expect(c).not.toBe(0)
    expect(compareNaturalName('第一章', '第1章')).toBe(-c)
  })
})

describe('compareNaturalName（分段与兜底分支）', () => {
  it('名称以数字段开头：首段即数字段', () => {
    expect(compareNaturalName('1章', '2章')).toBeLessThan(0)
  })

  it('名称以数字段结尾：尾段即数字段', () => {
    expect(compareNaturalName('章1', '章2')).toBeLessThan(0)
  })

  it('同位置数字段排在文本段之前（两个方向）', () => {
    expect(compareNaturalName('1a', 'a1')).toBeLessThan(0)
    expect(compareNaturalName('a1', '1a')).toBeGreaterThan(0)
  })

  it('共享段全等但分段数不同：段少者在前（两个方向）', () => {
    // '第1章' 与 '第1章2' 前三段（文本 第 / 数字 1 / 文本 章）完全相等，后者多一个数字段
    expect(compareNaturalName('第1章', '第1章2')).toBe(-1)
    expect(compareNaturalName('第1章2', '第1章')).toBe(1)
  })

  it('collator 判等但字面不同：按码点序给出确定性次序（NFD 分解形与组合形）', () => {
    // 'á'（U+00E1）与 'a'+组合锐音符（U+0301）在 zh-CN collator 下相等，但字符串不全等
    const combined = '\u00e1'
    const decomposed = 'a\u0301'
    const c = compareNaturalName(combined, decomposed)
    expect(c).not.toBe(0)
    // 反对称：交换参数结果取反，排序稳定
    expect(compareNaturalName(decomposed, combined)).toBe(-c)
  })
})

describe('compareNaturalName（match 对象缺 index 的防御回退）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('matchAll 结果缺失 index 时按 0 回退，数字段仍按数值参与比较', () => {
    const real = RegExp.prototype[Symbol.matchAll]
    vi.spyOn(RegExp.prototype, Symbol.matchAll).mockImplementation(function (this: RegExp, str: string) {
      const stripped = [...real.call(this, str)].map(m => {
        const arr = [...m] as string[] & { index?: number }
        arr.index = undefined
        return arr as unknown as RegExpExecArray
      })
      return stripped[Symbol.iterator]()
    })
    // index 缺失 → 数字段按位置 0 解析，数值序保持：'a2b' > 'a1b'
    expect(compareNaturalName('a2b', 'a1b')).toBe(1)
  })
})
