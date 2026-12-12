// 章节字数区间纯逻辑层（shared/writing-range）单测：解析/拼装/校验/生效值四条契约。
//
// 覆盖：
// - parseWordRange：非字符串/段数不符/非数字/非安全整数/下限≥上限/上限越界一律 null；合法值 trim 后解析。
// - formatWordRange：唯一拼装口径（parse 的逆运算）。
// - validateWordRange：缺项/负数/非整数/大小序/上限越界的逐条中文原因；合法返回 null。
// - effectiveChapterWords：落盘值优先；落盘非法回退出厂默认；出厂默认自身损坏时按缺省区间兜底。
//
// 依赖边界：纯函数 + C() 常量快照（setup 已装载出厂 constants.json；用例内按需覆盖 writing 段注入边界值）。
import { afterEach, describe, expect, it } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import {
  effectiveChapterWords,
  formatWordRange,
  parseWordRange,
  validateWordRange,
} from '../../../src/shared/writing-range.js'

const originalConstants = C()
afterEach(() => { setAppConstants(originalConstants) })

describe('parseWordRange 取值解析', () => {
  it('非字符串（null/undefined）返回 null', () => {
    expect(parseWordRange(null)).toBeNull()
    expect(parseWordRange(undefined)).toBeNull()
  })

  it('段数不符返回 null（无分隔符 / 多分隔符 / 空段）', () => {
    expect(parseWordRange('2100')).toBeNull()
    expect(parseWordRange('2100-2500-3000')).toBeNull()
    expect(parseWordRange('-2500')).toBeNull()
    expect(parseWordRange('2100-')).toBeNull()
  })

  it('含非数字字符返回 null（小数点/符号/全角）', () => {
    expect(parseWordRange('2100.5-2500')).toBeNull()
    expect(parseWordRange('+2100-2500')).toBeNull()
    expect(parseWordRange('２１００-２５００')).toBeNull()
  })

  it('两端必须是非负整数且下限严格小于上限', () => {
    expect(parseWordRange('2500-2100')).toBeNull()
    expect(parseWordRange('2100-2100')).toBeNull()
  })

  it('上限不得超过 writing.rangeMaxValue', () => {
    expect(parseWordRange(`100-${C().writing.rangeMaxValue + 1}`)).toBeNull()
    setAppConstants({ ...C(), writing: { ...C().writing, rangeMaxValue: 3000 } })
    expect(parseWordRange('2100-2500')).toEqual({ min: 2100, max: 2500 })
    expect(parseWordRange('2100-3001')).toBeNull()
  })

  it('超出安全整数范围返回 null', () => {
    expect(parseWordRange(`1-${'9'.repeat(20)}`)).toBeNull()
  })

  it('合法值（含首尾空白）解析为区间', () => {
    expect(parseWordRange(' 2100-2500 ')).toEqual({ min: 2100, max: 2500 })
  })
})

describe('formatWordRange 拼装', () => {
  it('与 parseWordRange 互为逆运算（分隔符真源 constants）', () => {
    const range = { min: 2100, max: 2500 }
    expect(formatWordRange(range)).toBe(`2100${C().writing.rangeSeparator}2500`)
    expect(parseWordRange(formatWordRange(range))).toEqual(range)
  })
})

describe('validateWordRange 校验文案', () => {
  const ui = C().writing.ui

  it('缺项返回 rangeEmpty', () => {
    expect(validateWordRange(undefined, 2500)).toBe(ui.rangeEmpty)
    expect(validateWordRange(2100, undefined)).toBe(ui.rangeEmpty)
  })

  it('负数/非整数/非安全整数返回 rangeNotInteger', () => {
    expect(validateWordRange(-1, 2500)).toBe(ui.rangeNotInteger)
    expect(validateWordRange(2100, 2500.5)).toBe(ui.rangeNotInteger)
    expect(validateWordRange(2100, Number.MAX_SAFE_INTEGER + 1)).toBe(ui.rangeNotInteger)
  })

  it('下限不小于上限返回 rangeOrder', () => {
    expect(validateWordRange(2500, 2500)).toBe(ui.rangeOrder)
    expect(validateWordRange(2600, 2500)).toBe(ui.rangeOrder)
  })

  it('上限越界返回 rangeTooLarge（含上限数值）', () => {
    const max = C().writing.rangeMaxValue
    expect(validateWordRange(2100, max + 1)).toBe(ui.rangeTooLarge.replace('{max}', String(max)))
  })

  it('合法区间返回 null', () => {
    expect(validateWordRange(2100, 2500)).toBeNull()
  })
})

describe('effectiveChapterWords 生效区间', () => {
  it('落盘值可解析时优先使用', () => {
    expect(effectiveChapterWords('1800-2200')).toEqual({ min: 1800, max: 2200 })
  })

  it('落盘值缺失/非法回退出厂默认区间', () => {
    const fallback = parseWordRange(C().writing.defaultChapterWords)
    expect(fallback).not.toBeNull()
    expect(effectiveChapterWords(null)).toEqual(fallback)
    expect(effectiveChapterWords('oops')).toEqual(fallback)
  })

  it('出厂默认值自身损坏时按缺省区间兜底（写作硬约束区恒可用）', () => {
    setAppConstants({ ...C(), writing: { ...C().writing, defaultChapterWords: 'broken' } })
    expect(effectiveChapterWords(null)).toEqual({ min: 0, max: C().writing.rangeMaxValue })
  })
})
