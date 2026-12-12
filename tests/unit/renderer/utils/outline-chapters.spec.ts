/**
 * 时间轴章号索引（renderer/utils/outline-chapters.ts）单元测试：
 * 章号归一、文件树 → 索引（目录围栏、章号契约、章纲优先于正文、卷子目录递归）。
 */
import { describe, it, expect } from 'vitest'
import { buildChapterIndex, normalizeChapterKey } from '../../../../src/renderer/utils/outline-chapters'
import type { FileTreeNodeData } from '../../../../src/shared/types'

const file = (path: string): FileTreeNodeData => ({ type: 'file', name: path.split('/').pop()!, path })
const dir = (path: string, children: FileTreeNodeData[]): FileTreeNodeData => ({
  type: 'directory',
  name: path.split('/').pop()!,
  path,
  children,
})

describe('normalizeChapterKey 章号归一', () => {
  it('纯数字去前导零（0001 与 1 同键）', () => {
    expect(normalizeChapterKey('0001')).toBe('1')
    expect(normalizeChapterKey('1')).toBe('1')
    expect(normalizeChapterKey('  0012  ')).toBe('12')
  })

  it('非纯数字（含 `[0001]` 形态与章纲文件名）一律 null', () => {
    expect(normalizeChapterKey('[0001]')).toBeNull()
    expect(normalizeChapterKey('0001-开端')).toBeNull()
    expect(normalizeChapterKey('abc')).toBeNull()
    expect(normalizeChapterKey('')).toBeNull()
  })

  it('归零（0 / 000）不是有效章号', () => {
    expect(normalizeChapterKey('0')).toBeNull()
    expect(normalizeChapterKey('000')).toBeNull()
  })
})

describe('buildChapterIndex 文件树 → 章号索引', () => {
  it('收取 章纲/ 与 正文/ 下符合章号契约的文件，键为归一后章号', () => {
    const index = buildChapterIndex([
      dir('章纲', [file('章纲/0001-开端.md')]),
      dir('正文', [file('正文/0002-承接.txt')]),
    ])
    expect(index).toEqual({
      '1': { title: '开端', path: '章纲/0001-开端.md' },
      '2': { title: '承接', path: '正文/0002-承接.txt' },
    })
  })

  it('章纲优先于正文：同号先收正文、后收章纲时被章纲覆盖；先收章纲、后收正文时保留章纲', () => {
    const bodyFirst = buildChapterIndex([
      dir('正文', [file('正文/0001-正文名.txt')]),
      dir('章纲', [file('章纲/0001-章纲名.md')]),
    ])
    expect(bodyFirst['1']).toEqual({ title: '章纲名', path: '章纲/0001-章纲名.md' })

    const outlineFirst = buildChapterIndex([
      dir('章纲', [file('章纲/0001-章纲名.md')]),
      dir('正文', [file('正文/0001-正文名.txt')]),
    ])
    expect(outlineFirst['1']).toEqual({ title: '章纲名', path: '章纲/0001-章纲名.md' })
  })

  it('递归子目录：卷子目录内的章节照常收录（章号全书连续）', () => {
    const index = buildChapterIndex([
      dir('正文', [
        file('正文/第一卷/0003-入局.tl'),
        dir('正文/第一卷', []),
      ]),
    ])
    expect(index['3']).toEqual({ title: '入局', path: '正文/第一卷/0003-入局.tl' })
  })

  it('非章号契约文件与围栏外目录一律不收', () => {
    const index = buildChapterIndex([
      dir('章纲', [file('章纲/随笔.md'), file('章纲/0001-开端.md')]),
      dir('资料库', [file('资料库/0009-参考资料.md')]),
      file('0008-顶层.md'),
    ])
    expect(Object.keys(index)).toEqual(['1'])
  })

  it('目录节点无 children 时安全跳过；空树返回空索引', () => {
    expect(buildChapterIndex([])).toEqual({})
    expect(buildChapterIndex([{ type: 'directory', name: '章纲', path: '章纲' }])).toEqual({})
  })
})
