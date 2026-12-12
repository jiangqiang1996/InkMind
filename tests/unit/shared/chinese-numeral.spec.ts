// chinese-numeral 单测：字表派生的字符集与解析算法（章号前缀与自然序共用的同一份真源）
import { describe, it, expect } from 'vitest'
import { chineseNumeralChars, parseChineseNumeral } from '../../../src/shared/chinese-numeral'
import { C } from '../../../src/shared/app-config'

describe('chineseNumeralChars', () => {
  it('字表三段（数位/节内单位/节单位）的键并集，章号正则字符类由它派生', () => {
    const cfg = C().chineseNumerals
    const expected = [...Object.keys(cfg.digits), ...Object.keys(cfg.units), ...Object.keys(cfg.sectionUnits)].join('')
    expect(chineseNumeralChars()).toBe(expected)
    expect(chineseNumeralChars()).toContain('零')
    expect(chineseNumeralChars()).toContain('万')
    expect(chineseNumeralChars()).not.toContain('a')
  })
})

describe('parseChineseNumeral', () => {
  it('单位制数字', () => {
    expect(parseChineseNumeral('一')).toBe(1)
    expect(parseChineseNumeral('十')).toBe(10)
    expect(parseChineseNumeral('十二')).toBe(12)
    expect(parseChineseNumeral('二十')).toBe(20)
    expect(parseChineseNumeral('一百二十三')).toBe(123)
    expect(parseChineseNumeral('一千零一')).toBe(1001)
    expect(parseChineseNumeral('两万三千')).toBe(23000)
    // 节单位嵌套（亿/万节上再挂节单位）：口径钉桩，防解析器回归
    expect(parseChineseNumeral('一万亿')).toBe(1e12)
    expect(parseChineseNumeral('一亿二千万')).toBe(1.2e8)
    expect(parseChineseNumeral('三千万亿')).toBe(3e15)
  })

  it('纯数字字符按位值（年份式）', () => {
    expect(parseChineseNumeral('二零二四')).toBe(2024)
    expect(parseChineseNumeral('〇')).toBe(0)
  })

  it('非法字符与空串返回 null（调用方据此判定「不是中文数字」）', () => {
    expect(parseChineseNumeral('')).toBeNull()
    expect(parseChineseNumeral('开端')).toBeNull()
    expect(parseChineseNumeral('12')).toBeNull()
    // 前缀合法、后缀混入非法字符：整串判非法，不做部分解析
    expect(parseChineseNumeral('十二三x')).toBeNull()
  })

  it('字表覆盖层生效：删掉某数位后该字符即非法、字符集同步收窄；新增数位即生效', () => {
    const cfg = C().chineseNumerals
    const snapshot = { ...cfg.digits }
    delete cfg.digits.七
    cfg.digits.廿 = 20
    try {
      expect(chineseNumeralChars()).not.toContain('七')
      expect(parseChineseNumeral('七')).toBeNull()
      expect(parseChineseNumeral('十七')).toBeNull()
      expect(parseChineseNumeral('廿')).toBe(20)
    } finally {
      for (const key of Object.keys(cfg.digits)) delete cfg.digits[key]
      Object.assign(cfg.digits, snapshot)
    }
  })
})
