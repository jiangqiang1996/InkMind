// Pipeline 2.0 硬门禁与风格指标纯函数
import { describe, expect, it } from 'vitest'
import {
  evaluateProgramCheck,
  evaluateStyleMetrics,
  mergeDefects,
  placeholderDefects,
  programChecksPassed,
  type CheckFileTable,
} from '../../../src/shared/pipeline/checks.js'
import type { FlavorLexicon } from '../../../src/shared/pipeline/body-inspect.js'

const files = (entries: Record<string, { exists: boolean; content?: string; entries?: number; files?: string[] }>): CheckFileTable =>
  new Map(Object.entries(entries))

const lexicon: FlavorLexicon = {
  hitsPer1000Max: 1,
  maxIssuesPerFile: 20,
  phrases: [{ word: '不禁', suggestion: '删掉' }],
  frequent: [],
}

describe('evaluateProgramCheck', () => {
  it('文件存在 / 目录非空', () => {
    expect(evaluateProgramCheck({ kind: 'file-exists', path: 'a.md' }, files({ 'a.md': { exists: true } })).passed).toBe(true)
    expect(evaluateProgramCheck({ kind: 'file-exists', path: 'a.md' }, files({ 'a.md': { exists: false } })).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'dir-nonempty', path: '章纲/' }, files({ '章纲/': { exists: true, entries: 2 } })).passed).toBe(true)
    expect(evaluateProgramCheck({ kind: 'dir-nonempty', path: '章纲/', minEntries: 3 }, files({ '章纲/': { exists: true, entries: 2 } })).passed).toBe(false)
  })

  it('章纲目录内标题唯一：章号不同也算重复，跨卷同样查', () => {
    const unique = evaluateProgramCheck(
      { kind: 'chapter-title-unique', path: '章纲/' },
      files({ '章纲/': { exists: true, entries: 3, files: ['0001-开端.md', '第一卷/0002-转折.md', '第二卷/0003-归乡.md'] } }),
    )
    expect(unique.passed).toBe(true)

    const duplicates = evaluateProgramCheck(
      { kind: 'chapter-title-unique', path: '章纲/' },
      files({ '章纲/': { exists: true, entries: 3, files: ['0001-雨夜.md', '第一卷/0008-第八章 雨夜.tl', '0003-晴天.md'] } }),
    )
    expect(duplicates.passed).toBe(false)
    expect(duplicates.reason).toContain('章纲标题重复')
    expect(duplicates.defects[0]?.subject).toContain('雨夜')
    expect(duplicates.defects[0]?.excerpt).toContain('第一卷/0008-第八章 雨夜.tl')

    // 章纲与正文同章同名不算重复：只扫描传入目录内的文件
    const bodyOnly = evaluateProgramCheck(
      { kind: 'chapter-title-unique', path: '章纲/' },
      files({ '章纲/': { exists: true, entries: 1, files: ['0001-开端.md'] } }),
    )
    expect(bodyOnly.passed).toBe(true)
  })

  it('章纲目录缺失或空标题不阻塞', () => {
    expect(evaluateProgramCheck({ kind: 'chapter-title-unique', path: '章纲/' }, files({ '章纲/': { exists: false } })).passed).toBe(false)
    expect(evaluateProgramCheck(
      { kind: 'chapter-title-unique', path: '章纲/' },
      files({ '章纲/': { exists: true, entries: 2, files: ['0001-.md', '0002-.md'] } }),
    ).passed).toBe(true)
  })

  it('非空 / 占位 / 正文格式 / 字数', () => {
    expect(evaluateProgramCheck({ kind: 'file-nonempty', path: 'a.md' }, files({ 'a.md': { exists: true, content: '内容' } })).passed).toBe(true)
    expect(evaluateProgramCheck({ kind: 'file-nonempty', path: 'a.md', minWords: 10 }, files({ 'a.md': { exists: true, content: '内容' } })).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'no-placeholder', path: 'a.md', patterns: ['TODO'] }, files({ 'a.md': { exists: true, content: 'TODO' } })).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'body-format' }, files({ '正文/0001.txt': { exists: true, content: '第1章 开端\n\n　　正文。\n' } })).passed).toBe(true)
    expect(evaluateProgramCheck({ kind: 'body-format' }, files({ '正文/0001.txt': { exists: true, content: '第1章 开端\n\n　　正文。\n\n' } })).passed).toBe(false)
    // 段落之间出现空白行同样是硬性问题：第 2 行之后只允许连续自然段
    expect(evaluateProgramCheck({ kind: 'body-format' }, files({ '正文/0001.txt': { exists: true, content: '第1章 开端\n\n　　第一段。\n\n　　第二段。\n' } })).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'word-count', min: 1, max: 2 }, files({ '正文/0001.txt': { exists: true, content: '正文' } })).passed).toBe(true)
    expect(evaluateProgramCheck({ kind: 'word-count', min: 5, max: 6 }, files({ '正文/0001.txt': { exists: true, content: '正文' } })).passed).toBe(false)
  })

  it('文件缺失与无主产物都判不通过', () => {
    expect(evaluateProgramCheck({ kind: 'file-nonempty', path: 'a.md' }, files({ 'a.md': { exists: false } })).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'body-format' }, new Map()).passed).toBe(false)
  })

  it('剧本格式判定：结构合法通过，场次头错误/未落盘失败并带行号', () => {
    const good = '〔集〕第1集 夜雨\n\n场1 内景 房间 夜\n△ 甲。\n'
    expect(evaluateProgramCheck({ kind: 'script-format' }, files({ '剧本/正文/0001.script': { exists: true, content: good } })).passed).toBe(true)
    const bad = evaluateProgramCheck(
      { kind: 'script-format', path: '剧本/正文/0001.script' },
      files({ '剧本/正文/0001.script': { exists: true, content: '〔集〕第1集 夜雨\n\n场X 内景 房间 夜\n△ 甲。\n' } }),
    )
    expect(bad.passed).toBe(false)
    expect(bad.defects[0]).toMatchObject({ line: 3, subject: 'scene-heading-invalid' })
    expect(evaluateProgramCheck({ kind: 'script-format' }, files({ '剧本/正文/0001.script': { exists: false } })).passed).toBe(false)
  })

  it('未知判定项兜底失败', () => {
    expect(evaluateProgramCheck({ kind: 'unknown' } as never, new Map()).passed).toBe(false)
    expect(evaluateProgramCheck({ kind: 'unknown' } as never, files({ 'a.md': { exists: true, content: '内容' } })).passed).toBe(false)
  })
})

describe('风格指标', () => {
  it('正文可读性只出 advisory', () => {
    const result = evaluateStyleMetrics(
      [{ kind: 'body-readability' }],
      files({ '正文/0001.txt': { exists: true, content: '第1章 开端\n\n　　他说"走吧"。🙂\n' } }),
    )
    expect(result[0]?.count).toBeGreaterThan(0)
    expect(result[0]?.details.every(item => item.advisory === true)).toBe(true)
  })

  it('AI 味词库可用与不可用', () => {
    const content = files({ '正文/0001.txt': { exists: true, content: '第1章 开端\n\n　　他不禁走了。' } })
    const available = evaluateStyleMetrics(
      [{ kind: 'ai-flavor', lexicon: 'x.md' }],
      content,
      { lexicons: new Map([['x.md', { available: true, lexicon }]]) },
    )
    expect(available[0]?.label).toBe('AI 味')
    const unavailable = evaluateStyleMetrics([{ kind: 'ai-flavor', lexicon: 'x.md' }], content, { lexicons: new Map() })
    expect(unavailable[0]?.count).toBe(0)
  })

  it('无内容时跳过指标', () => {
    expect(evaluateStyleMetrics([{ kind: 'body-readability' }], new Map())).toEqual([])
  })
})

describe('缺陷工具', () => {
  it('占位缺陷与合并去重', () => {
    const defects = placeholderDefects('第一行\nTODO 待补', ['TODO', '待补'])
    expect(defects).toHaveLength(2)
    expect(mergeDefects(defects, defects)).toHaveLength(2)
  })

  it('全过判定', () => {
    expect(programChecksPassed([{ kind: 'file-exists', passed: true, defects: [] }])).toBe(true)
    expect(programChecksPassed([{ kind: 'file-exists', passed: false, defects: [] }])).toBe(false)
    expect(programChecksPassed([{ kind: 'file-exists', passed: false, unavailable: true, defects: [] }])).toBe(true)
  })
})
