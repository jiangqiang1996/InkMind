import { describe, it, expect } from 'vitest'
import {
  sanitizeModelReasoningEfforts,
  sanitizeReasoningEfforts,
  validateReasoningEffortsDeclaration,
} from '@shared/reasoning-efforts'

describe('sanitizeReasoningEfforts', () => {
  it('非对象输入（原始值/null/数组）一律视为未配置', () => {
    expect(sanitizeReasoningEfforts('high')).toBeUndefined()
    expect(sanitizeReasoningEfforts(42)).toBeUndefined()
    expect(sanitizeReasoningEfforts(null)).toBeUndefined()
    expect(sanitizeReasoningEfforts(undefined)).toBeUndefined()
    expect(sanitizeReasoningEfforts([{ high: 'h' }])).toBeUndefined()
  })

  it('只认 pi-ai 七档：未知档位键剔除，已知档位保留', () => {
    expect(sanitizeReasoningEfforts({ turbo: 'x', light: '2k', high: 'veryHigh' })).toEqual({ high: 'veryHigh' })
  })

  it('仅 off 档允许 null wire；非 off 档 null 剔除', () => {
    expect(sanitizeReasoningEfforts({ off: null, minimal: null, high: 'h' })).toEqual({ off: null, high: 'h' })
  })

  it('非字符串、空串与纯空白 wire 剔除，合法 wire 去首尾空白', () => {
    expect(sanitizeReasoningEfforts({ high: 42, medium: '', low: 'low-wire' })).toEqual({ low: 'low-wire' })
    expect(sanitizeReasoningEfforts({ high: '   ', minimal: null, medium: ' medium ', low: 'low' }))
      .toEqual({ medium: 'medium', low: 'low' })
  })

  it('off 档字符串 wire 保留，但自身不构成思考档位', () => {
    expect(sanitizeReasoningEfforts({ off: 'disabled', high: 'h' })).toEqual({ off: 'disabled', high: 'h' })
  })

  it('消毒后仅剩 off 档（无任何非 off 思考档位）视为未配置', () => {
    expect(sanitizeReasoningEfforts({ off: null })).toBeUndefined()
    expect(sanitizeReasoningEfforts({ off: 'disabled' })).toBeUndefined()
    expect(sanitizeReasoningEfforts({})).toBeUndefined()
  })

  it('正常混合输入完整消毒：损坏条目剔除、合法条目原样保留', () => {
    expect(sanitizeReasoningEfforts({ off: null, low: 'low', high: 'high', bogus: 1 })).toEqual({
      off: null,
      low: 'low',
      high: 'high',
    })
  })
})

describe('sanitizeModelReasoningEfforts', () => {
  it('与能力表消毒同口径，未知档位键剔除', () => {
    expect(sanitizeModelReasoningEfforts({ off: null, high: 'high', light: '2k', deep: 'max' }))
      .toEqual({ off: null, high: 'high' })
  })

  it('只声明 off 的表等同未声明（官方桥拒绝这种声明，运行期无法执行）', () => {
    expect(sanitizeModelReasoningEfforts({ off: null })).toBeUndefined()
    expect(sanitizeModelReasoningEfforts({ off: 'none' })).toBeUndefined()
  })

  it('非 off 档 null / 空串剔除，off 字符串保留', () => {
    expect(sanitizeModelReasoningEfforts({ off: 'none', minimal: null, low: '', high: 'high' }))
      .toEqual({ off: 'none', high: 'high' })
  })
})

describe('validateReasoningEffortsDeclaration', () => {
  it('off 允许留空（不发送参数），wire 去首尾空白', () => {
    expect(validateReasoningEffortsDeclaration({ off: null, high: ' high ' }))
      .toEqual({ ok: true, table: { off: null, high: 'high' } })
  })

  it('词表只认 pi-ai 七档：生态键与未知键都拒绝', () => {
    expect(validateReasoningEffortsDeclaration({ light: '2k', high: 'high' }))
      .toEqual({ ok: false, problem: 'unknown-level', level: 'light' })
    expect(validateReasoningEffortsDeclaration({ turbo: 'x' }))
      .toEqual({ ok: false, problem: 'unknown-level', level: 'turbo' })
  })

  it('非 off 档必须填非空 wire（null / 空串 / 非字符串都拒绝）', () => {
    expect(validateReasoningEffortsDeclaration({ high: null }))
      .toEqual({ ok: false, problem: 'missing-wire', level: 'high' })
    expect(validateReasoningEffortsDeclaration({ high: '   ' }))
      .toEqual({ ok: false, problem: 'missing-wire', level: 'high' })
    expect(validateReasoningEffortsDeclaration({ high: 42 }))
      .toEqual({ ok: false, problem: 'missing-wire', level: 'high' })
  })

  it('只有 off 档 = 没有声明（桥明确拒绝），空表 = 清除声明', () => {
    expect(validateReasoningEffortsDeclaration({ off: null }))
      .toEqual({ ok: false, problem: 'no-thinking-level' })
    expect(validateReasoningEffortsDeclaration({ off: 'none' }))
      .toEqual({ ok: false, problem: 'no-thinking-level' })
    expect(validateReasoningEffortsDeclaration({}))
      .toEqual({ ok: true, table: {} })
  })
})
