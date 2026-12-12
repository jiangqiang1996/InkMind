import { describe, expect, it } from 'vitest'
import { describeError, describeErrorDetail, errorCodeOf } from '../../../src/shared/error-text'

describe('共享错误文本化', () => {
  it('Error：取 message；空 message 回退 name；详情取完整堆栈', () => {
    const error = new Error('boom')
    expect(describeError(error)).toBe('boom')
    expect(describeErrorDetail(error)).toContain('boom')
    expect(describeErrorDetail(error)).toContain('error-text.spec')
    const nameless = new Error('')
    nameless.name = 'CustomError'
    expect(describeError(nameless)).toBe('CustomError')
  })

  it('非 Error：字符串原样、数字字符串化、对象走 JSON', () => {
    expect(describeError('纯文本')).toBe('纯文本')
    expect(describeError(42)).toBe('42')
    expect(describeError({ code: 'E1' })).toBe('{"code":"E1"}')
    expect(describeErrorDetail('纯文本')).toBe('纯文本')
  })

  it('循环引用对象：JSON 失败后回落 String，不二次抛错', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(describeError(circular)).toBe('[object Object]')
  })

  it('String 也抛错时给固定兜底文案', () => {
    const hostile = {
      toString(): string { throw new Error('toString 故障') },
      toJSON(): unknown { throw new Error('toJSON 故障') },
    }
    expect(describeError(hostile)).toBe('[无法序列化的值]')
    expect(describeErrorDetail(hostile)).toBe('[无法序列化的值]')
  })

  it('toJSON 返回 undefined：回落 String，不返回非字符串', () => {
    const value = { toJSON: () => undefined }
    expect(describeError(value)).toBe('[object Object]')
  })

  it('errno 提取：Node 错误码原样、非字符串码与无码统一 UNKNOWN', () => {
    expect(errorCodeOf(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT')
    expect(errorCodeOf(Object.assign(new Error('x'), { code: 1 }))).toBe('UNKNOWN')
    expect(errorCodeOf(undefined)).toBe('UNKNOWN')
    expect(errorCodeOf('ENOENT')).toBe('UNKNOWN')
  })
})
