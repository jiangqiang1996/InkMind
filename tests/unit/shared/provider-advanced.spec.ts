/**
 * 供应商高级字段结构化表单纯逻辑单测（shared/provider-advanced.ts）
 *
 * 钉住行编辑 ↔ 落盘形态的双向口径：回填丢弃脏值、落盘空组删键、数字收紧正整数。
 * 主进程白名单（settings MODEL_SAVE / PROVIDER_SAVE）与渲染层表单经本模块同源消费，
 * 任一侧漂移都会让用户配置无声失效或保存时被拒。
 */
import { describe, it, expect } from 'vitest'
import {
  parseAdvancedJson,
  headerRowsFrom,
  overrideRowsFrom,
  validateHeaderRows,
  headersFromRows,
  validateOverrideRows,
  overridesFromRows,
  parseCapacityInput,
  parseJsonObjectInput,
  isReasoningEffortsShape,
} from '@shared/provider-advanced'

describe('parseAdvancedJson', () => {
  it('空串视为空对象（留空即无高级配置）', () => {
    expect(parseAdvancedJson('')).toEqual({ ok: true, value: {} })
    expect(parseAdvancedJson('  \n ')).toEqual({ ok: true, value: {} })
  })
  it('非法 JSON 与非对象分别报错', () => {
    expect(parseAdvancedJson('{oops')).toEqual({ ok: false, error: 'invalid-json' })
    expect(parseAdvancedJson('[1,2]')).toEqual({ ok: false, error: 'not-object' })
    expect(parseAdvancedJson('null')).toEqual({ ok: false, error: 'not-object' })
  })
  it('合法对象透传', () => {
    expect(parseAdvancedJson('{"headers":{"a":"b"}}')).toEqual({ ok: true, value: { headers: { a: 'b' } } })
  })
})

describe('请求头行编辑', () => {
  it('回填仅保留字符串值条目', () => {
    expect(headerRowsFrom({ a: 'b', n: 42, o: {} })).toEqual([{ key: 'a', value: 'b' }])
    expect(headerRowsFrom('oops')).toEqual([])
    expect(headerRowsFrom(undefined)).toEqual([])
  })
  it('键空值非空即形状错误，全空行丢弃', () => {
    expect(validateHeaderRows([{ key: '', value: '' }])).toBe('ok')
    expect(validateHeaderRows([{ key: '', value: 'v' }])).toBe('bad-shape')
    expect(validateHeaderRows([{ key: 'k', value: '' }])).toBe('ok')
  })
  it('落盘去空行去空白键，无有效行返回删键语义', () => {
    expect(headersFromRows([{ key: ' a ', value: 'b' }, { key: '', value: '' }])).toEqual({ a: 'b' })
    expect(headersFromRows([])).toBeUndefined()
    expect(headersFromRows([{ key: '', value: '' }])).toBeUndefined()
  })
})

describe('容量覆盖行编辑', () => {
  it('回填非对象条目丢弃，数字转原文', () => {
    expect(overrideRowsFrom({
      m1: { contextWindow: 200000, maxTokens: 4096 },
      broken: 'x',
    })).toEqual([{ modelId: 'm1', contextWindow: '200000', maxTokens: '4096' }])
    expect(overrideRowsFrom(undefined)).toEqual([])
  })
  it('有数无 ID 即坏 ID，非正整数即坏数字', () => {
    expect(validateOverrideRows([{ modelId: '', contextWindow: '', maxTokens: '' }])).toBe('ok')
    expect(validateOverrideRows([{ modelId: '', contextWindow: '', maxTokens: '100' }])).toBe('bad-id')
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      expect(validateOverrideRows([{ modelId: 'm', contextWindow: bad, maxTokens: '' }])).toBe('bad-number')
    }
    expect(validateOverrideRows([{ modelId: 'm', contextWindow: '200000', maxTokens: '4096' }])).toBe('ok')
  })
  it('落盘空串字段省略，无有效行返回删键语义', () => {
    expect(overridesFromRows([{ modelId: 'm', contextWindow: '', maxTokens: '4096' }])).toEqual({ m: { maxTokens: 4096 } })
    expect(overridesFromRows([{ modelId: '', contextWindow: '', maxTokens: '' }])).toBeUndefined()
  })

  it('仅有模型 ID 而无任何容量数字的行丢弃，不写空对象覆盖已有配置', () => {
    expect(overridesFromRows([{ modelId: 'm', contextWindow: ' ', maxTokens: '' }])).toBeUndefined()
    expect(overridesFromRows([
      { modelId: 'empty', contextWindow: '', maxTokens: '' },
      { modelId: 'm', contextWindow: '200000', maxTokens: '' },
    ])).toEqual({ m: { contextWindow: 200000 } })
  })
})

describe('模型对话框字段解析', () => {
  it('容量空串=未配置，非正整数=NaN（调用方 inline 报错）', () => {
    expect(parseCapacityInput('')).toBeUndefined()
    expect(parseCapacityInput('200000')).toBe(200000)
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      expect(Number.isNaN(parseCapacityInput(bad))).toBe(true)
    }
  })
  it('JSON 空串=未配置，非对象=invalid', () => {
    expect(parseJsonObjectInput('')).toEqual({ empty: true })
    expect(parseJsonObjectInput('{oops')).toEqual({ invalid: true })
    expect(parseJsonObjectInput('[]')).toEqual({ invalid: true })
    expect(parseJsonObjectInput('{"thinkingFormat":"qwen"}')).toEqual({ value: { thinkingFormat: 'qwen' } })
  })
  it('档位表与主进程 MODEL_SAVE 校验同口径：值 string|null、合法档位与至少一个思考档', () => {
    expect(isReasoningEffortsShape({ low: 'low', off: null })).toBe(true)
    expect(isReasoningEffortsShape({ low: 42 })).toBe(false)
    expect(isReasoningEffortsShape({})).toBe(true)
    expect(isReasoningEffortsShape(null)).toBe(false)
    expect(isReasoningEffortsShape([])).toBe(false)
    expect(isReasoningEffortsShape({ bogus: 'x' })).toBe(false)
    expect(isReasoningEffortsShape({ low: null })).toBe(false)
    expect(isReasoningEffortsShape({ low: '   ' })).toBe(false)
    expect(isReasoningEffortsShape({ off: null })).toBe(false)
  })
})
