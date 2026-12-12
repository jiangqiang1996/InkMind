// JSON 源码解析助手（shared/json-source）：偏移→行列换算与语法错误中文化。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { offsetToLineColumn, parseJsonSource } from '@shared/json-source'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('offsetToLineColumn', () => {
  it('按换行切分换算 1 基行列', () => {
    const content = '{\n  "a": 1,\n  "b": 2\n}'
    expect(offsetToLineColumn(content, 0)).toEqual({ line: 1, column: 1 })
    expect(offsetToLineColumn(content, 1)).toEqual({ line: 1, column: 2 })
    expect(offsetToLineColumn(content, 2)).toEqual({ line: 2, column: 1 })
    expect(offsetToLineColumn(content, 12)).toEqual({ line: 3, column: 1 })
  })

  it('偏移越界钳到文档末尾；负数钳到开头', () => {
    const content = 'ab\ncd'
    expect(offsetToLineColumn(content, 999)).toEqual({ line: 2, column: 3 })
    expect(offsetToLineColumn(content, -5)).toEqual({ line: 1, column: 1 })
  })
})

describe('parseJsonSource', () => {
  it('合法 JSON 返回解析值', () => {
    const result = parseJsonSource('{"a": [1, 2]}')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toEqual({ a: [1, 2] })
  })

  it('带行列信息的引擎消息直接取行列（V8 新版形态）', () => {
    const result = parseJsonSource('{')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toBe('JSON 语法错误：第 1 行第 2 列附近')
  })

  it('只有 position 偏移的引擎消息按偏移换算（V8 旧版形态）', () => {
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new SyntaxError('Unexpected token x in JSON at position 12')
    })
    const result = parseJsonSource('{\n  "a": 1,\n  "b": 2\n}')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toBe('JSON 语法错误：第 3 行第 1 列附近')
  })

  it('无位置信息的语法错误退回通用信息', () => {
    expect(parseJsonSource('')).toEqual({ ok: false, message: 'JSON 语法错误：无法解析内容' })
  })

  it('非 Error 抛出物走字符串分支', () => {
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw 'plain failure'
    })
    const result = parseJsonSource('[]')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toBe('JSON 语法错误：无法解析内容')
  })
})
