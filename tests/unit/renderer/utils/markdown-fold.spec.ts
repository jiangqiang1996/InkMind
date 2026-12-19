import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { foldable } from '@codemirror/language'
import { computeMarkdownFoldLines, computeMarkdownFoldMap, markdownFoldExtension } from '../../../../src/renderer/utils/markdown-fold'

const lines = (text: string): string[] => text.split('\n')

describe('computeMarkdownFoldLines：标题', () => {
  it('H2 折叠到下一个同级 H2 之前（更深的 H3 纳入本小节）', () => {
    const doc = lines('# T\n## A\ntext\n### A1\nmore\n## B\nx')
    // 索引 1 是 `## A`：折叠到 `## B` 之前（索引 4）
    expect(computeMarkdownFoldLines(doc, 1)).toEqual({ startLine: 1, endLine: 4 })
  })

  it('H1 折叠到下一 H1 之前', () => {
    const doc = lines('# A\nx\n# B\ny')
    expect(computeMarkdownFoldLines(doc, 0)).toEqual({ startLine: 0, endLine: 1 })
  })

  it('末节标题折叠到文末', () => {
    const doc = lines('# A\n## B\nx\ny')
    expect(computeMarkdownFoldLines(doc, 1)).toEqual({ startLine: 1, endLine: 3 })
  })

  it('孤立标题（其后无内容）返回 null', () => {
    expect(computeMarkdownFoldLines(lines('# A'), 0)).toBeNull()
    expect(computeMarkdownFoldLines(lines('## A\n## B'), 0)).toBeNull()
  })
})

describe('computeMarkdownFoldLines：列表项', () => {
  it('折叠深缩进的子项', () => {
    const doc = lines('- A\n  - A1\n    - A11\n- B')
    expect(computeMarkdownFoldLines(doc, 0)).toEqual({ startLine: 0, endLine: 2 })
  })

  it('无子项的列表项返回 null', () => {
    expect(computeMarkdownFoldLines(lines('- A\n- B'), 0)).toBeNull()
  })

  it('有序列表同样可折叠', () => {
    const doc = lines('1. A\n   continuation\n2. B')
    expect(computeMarkdownFoldLines(doc, 0)).toEqual({ startLine: 0, endLine: 1 })
  })

  it('空行终止列表折叠', () => {
    const doc = lines('- A\n  - A1\n\n- B')
    expect(computeMarkdownFoldLines(doc, 0)).toEqual({ startLine: 0, endLine: 1 })
  })
})

describe('computeMarkdownFoldLines：非折叠行与越界', () => {
  it('普通段落返回 null', () => {
    expect(computeMarkdownFoldLines(lines('plain text\nmore'), 0)).toBeNull()
  })

  it('越界下标返回 null', () => {
    expect(computeMarkdownFoldLines(lines('# A'), 5)).toBeNull()
  })
})

describe('computeMarkdownFoldMap：一次扫描与逐行结果等价', () => {
  it('混合标题/列表/空行/续行文档逐行一致', () => {
    const doc = lines([
      '# T',
      '## A',
      'text',
      '### A1',
      '- item',
      '  - child',
      '    continuation',
      '',
      '## B',
      '- x',
      '  - y',
      '- z',
      'tail',
    ].join('\n'))
    const map = computeMarkdownFoldMap(doc)
    for (let i = 0; i < doc.length; i += 1) {
      expect(map.get(i) ?? null).toEqual(computeMarkdownFoldLines(doc, i))
    }
  })
})

describe('markdownFoldExtension：接入 CM6 foldService', () => {
  it('标题行可折叠，折叠区间覆盖整节', () => {
    const doc = '# T\n## A\nx\ny\n## B\nz'
    const state = EditorState.create({ doc, extensions: [markdownFoldExtension()] })
    const range = foldable(state, state.doc.line(2).from, state.doc.line(2).to)
    expect(range).not.toBeNull()
    expect(range!.from).toBe(state.doc.line(2).to)
    expect(range!.to).toBe(state.doc.line(4).to)
  })

  it('不可折叠行返回 null', () => {
    const state = EditorState.create({ doc: 'plain paragraph', extensions: [markdownFoldExtension()] })
    expect(foldable(state, state.doc.line(1).from, state.doc.line(1).to)).toBeNull()
  })
})
