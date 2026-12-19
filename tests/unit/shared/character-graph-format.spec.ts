/**
 * 角色关系图引用文件格式（shared/character-graph-format）：schema 校验、稳定序列化与扩展名判定。
 * 纯函数级用例即覆盖行为契约；本模块零 IO / 零 DOM，node 环境直接断言。
 */
import { describe, it, expect } from 'vitest'
import {
  createCharacterGraphDocument,
  isCharacterGraphFileName,
  normalizeGraphExcludePath,
  parseCharacterGraph,
  serializeCharacterGraph,
  setCharacterGraphExcludes,
  setCharacterGraphView,
} from '@shared/character-graph-format'

describe('createCharacterGraphDocument / serializeCharacterGraph', () => {
  it('空文档固定形态（version 1，无 view、无 exclude）', () => {
    const doc = createCharacterGraphDocument()
    expect(doc).toEqual({ version: 1, view: null, exclude: [] })
    expect(serializeCharacterGraph(doc)).toBe('{\n  "version": 1\n}\n')
  })

  it('含取景时键序 version → view 且 2 空格缩进', () => {
    const doc = createCharacterGraphDocument()
    setCharacterGraphView(doc, { x: 10, y: -20, zoom: 1.5 })
    const output = serializeCharacterGraph(doc)
    expect(output).toBe('{\n  "version": 1,\n  "view": {\n    "x": 10,\n    "y": -20,\n    "zoom": 1.5\n  }\n}\n')
  })

  it('排除清单键序在 view 之后、空数组省略', () => {
    const doc = createCharacterGraphDocument()
    setCharacterGraphView(doc, { x: 1, y: 2, zoom: 1 })
    setCharacterGraphExcludes(doc, ['人物关系网.md'])
    const output = serializeCharacterGraph(doc)
    expect(output.indexOf('"view"')).toBeLessThan(output.indexOf('"exclude"'))
    expect(output).toContain('"exclude": [\n    "人物关系网.md"\n  ]')
    setCharacterGraphExcludes(doc, [])
    expect(serializeCharacterGraph(doc)).not.toContain('exclude')
  })

  it('序列化 → 解析往返等价', () => {
    const doc = createCharacterGraphDocument()
    setCharacterGraphView(doc, { x: 1, y: 2, zoom: 0.8 })
    setCharacterGraphExcludes(doc, ['人物关系网.md', '子目录/关系笔记.md'])
    const parsed = parseCharacterGraph(serializeCharacterGraph(doc))
    if (!parsed.ok) throw new Error('应解析成功')
    expect(parsed.doc).toEqual(doc)
  })
})

describe('parseCharacterGraph', () => {
  it('最小合法文件（仅 version）解析成功', () => {
    const parsed = parseCharacterGraph('{"version": 1}\n')
    if (!parsed.ok) throw new Error('应解析成功')
    expect(parsed.doc.view).toBeNull()
  })

  it('JSON 语法错误给出中文消息', () => {
    const parsed = parseCharacterGraph('{ 坏掉的 JSON')
    if (parsed.ok) throw new Error('应解析失败')
    expect(parsed.errors[0]).toContain('JSON 语法错误')
  })

  it('根不是对象 / version 缺失或错误 / view 形状错误逐项报告', () => {
    const arrayRoot = parseCharacterGraph('[1, 2]')
    if (arrayRoot.ok) throw new Error('应失败')
    expect(arrayRoot.errors[0]).toContain('根必须是 JSON 对象')

    const noVersion = parseCharacterGraph('{"view": null}')
    if (noVersion.ok) throw new Error('应失败')
    expect(noVersion.errors[0]).toContain('version 必须为 1')

    const wrongVersion = parseCharacterGraph('{"version": 2}')
    if (wrongVersion.ok) throw new Error('应失败')
    expect(wrongVersion.errors[0]).toContain('version 必须为 1')

    const badView = parseCharacterGraph('{"version": 1, "view": {"x": 1, "y": 2}}')
    if (badView.ok) throw new Error('应失败')
    expect(badView.errors[0]).toContain('view 必须是')

    const badNumber = parseCharacterGraph('{"version": 1, "view": {"x": 1, "y": 2, "zoom": "大"}}')
    if (badNumber.ok) throw new Error('应失败')
    expect(badNumber.errors[0]).toContain('view 必须是')
  })

  it('未知字段静默忽略', () => {
    const parsed = parseCharacterGraph('{"version": 1, "未来字段": true}')
    if (!parsed.ok) throw new Error('应解析成功')
    expect(parsed.doc).toEqual({ version: 1, view: null, exclude: [] })
  })

  it('exclude：合法路径归一（反斜杠/前导 ./）、去重；非数组与超上限报错', () => {
    const parsed = parseCharacterGraph(JSON.stringify({
      version: 1,
      exclude: ['./人物关系网.md', '子目录\\关系笔记.md', '人物关系网.md'],
    }))
    if (!parsed.ok) throw new Error('应解析成功')
    expect(parsed.doc.exclude).toEqual(['人物关系网.md', '子目录/关系笔记.md'])

    const notArray = parseCharacterGraph('{"version": 1, "exclude": "人物关系网.md"}')
    if (notArray.ok) throw new Error('应失败')
    expect(notArray.errors[0]).toContain('exclude 必须是数组')

    const overLimit = parseCharacterGraph(JSON.stringify({
      version: 1,
      exclude: Array.from({ length: 201 }, (_, index) => `c${index}.md`),
    }))
    if (overLimit.ok) throw new Error('应失败')
    expect(overLimit.errors[0]).toContain('exclude 超过')
  })

  it('exclude：非法条目逐项报错（非文本/空/绝对路径/盘符/上溯/空段/超长）', () => {
    const longPath = `${'x'.repeat(241)}.md`
    const cases: unknown[][] = [
      [1],
      [''],
      ['/abs.md'],
      ['C:/abs.md'],
      ['../outside.md'],
      ['a//b.md'],
      [longPath],
    ]
    for (const entry of cases) {
      const parsed = parseCharacterGraph(JSON.stringify({ version: 1, exclude: entry }))
      if (parsed.ok) throw new Error(`应拒绝：${String(entry)}`)
      expect(parsed.errors[0]).toContain('exclude 第 1 项')
    }
  })
})

describe('normalizeGraphExcludePath', () => {
  it('相对路径归一；空/绝对/盘符/上溯/空段/超长返回 null', () => {
    expect(normalizeGraphExcludePath(' 人物关系网.md ')).toBe('人物关系网.md')
    expect(normalizeGraphExcludePath('./子目录\\关系.md')).toBe('子目录/关系.md')
    expect(normalizeGraphExcludePath('././a.md')).toBe('a.md')
    expect(normalizeGraphExcludePath(null)).toBeNull()
    expect(normalizeGraphExcludePath('')).toBeNull()
    expect(normalizeGraphExcludePath('/a.md')).toBeNull()
    expect(normalizeGraphExcludePath('d:a.md')).toBeNull()
    expect(normalizeGraphExcludePath('a/../b.md')).toBeNull()
    expect(normalizeGraphExcludePath('a//b.md')).toBeNull()
    expect(normalizeGraphExcludePath(`${'x'.repeat(241)}.md`)).toBeNull()
  })

  it('与 isSafePathSegment 同口径：拒绝控制字符、Windows 非法字符、冒号与保留设备名', () => {
    for (const value of ['a\u0007b.md', 'a?b.md', 'a*b.md', 'a<b>.md', 'a|b.md', 'a"b.md', 'a:b.md', 'CON.md', 'NUL/a.md', 'a ./b.md']) {
      expect(normalizeGraphExcludePath(value), JSON.stringify(value)).toBeNull()
    }
    expect(normalizeGraphExcludePath('console.md')).toBe('console.md')
  })
})

describe('setCharacterGraphExcludes', () => {
  it('规范化、去重、非法项跳过、按上限截断', () => {
    const doc = createCharacterGraphDocument()
    setCharacterGraphExcludes(doc, ['./a.md', 'a.md', '../bad.md', ...Array.from({ length: 205 }, (_, index) => `c${index}.md`)])
    expect(doc.exclude[0]).toBe('a.md')
    expect(doc.exclude).toHaveLength(200)
    expect(doc.exclude).not.toContain('../bad.md')
  })
})

describe('setCharacterGraphView', () => {
  it('合法值写入、非法值落 null', () => {
    const doc = createCharacterGraphDocument()
    setCharacterGraphView(doc, { x: 1, y: 2, zoom: 3 })
    expect(doc.view).toEqual({ x: 1, y: 2, zoom: 3 })
    setCharacterGraphView(doc, { x: Number.NaN, y: 2, zoom: 3 })
    expect(doc.view).toBeNull()
    setCharacterGraphView(doc, { x: 1, y: 2, zoom: 3 })
    setCharacterGraphView(doc, null)
    expect(doc.view).toBeNull()
  })
})

describe('isCharacterGraphFileName', () => {
  it('.rel 命中（大小写不敏感），其余不命中', () => {
    expect(isCharacterGraphFileName('角色关系图.rel')).toBe(true)
    expect(isCharacterGraphFileName('A.REL')).toBe(true)
    expect(isCharacterGraphFileName('a.md')).toBe(false)
    expect(isCharacterGraphFileName('a.mind')).toBe(false)
    expect(isCharacterGraphFileName('rel')).toBe(false)
    expect(isCharacterGraphFileName('.rel')).toBe(false)
  })
})
