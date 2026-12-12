// 思维导图键盘导航（renderer/utils/mindmap-nav）：可见路径展开与邻居移动纯函数。
import { describe, it, expect } from 'vitest'
import { createMindmapDocument, type MindmapNode } from '@shared/mindmap-format'
import { mindPathKey, neighborMindPath, visibleMindPaths } from '../../../../src/renderer/utils/mindmap-nav'

function tree(): MindmapNode {
  const doc = createMindmapDocument('根')
  doc.children = [
    { title: 'A', body: '', children: [{ title: 'A1', body: '', children: [] }] },
    { title: 'B', body: '', children: [] },
  ]
  return doc
}

describe('mindPathKey', () => {
  it('根为空串、逐段拼接', () => {
    expect(mindPathKey([])).toBe('')
    expect(mindPathKey([0, 2, 1])).toBe('0/2/1')
  })
})

describe('visibleMindPaths', () => {
  it('DFS 先序，折叠节点的子树整段跳过', () => {
    const root = tree()
    const all = visibleMindPaths(root, () => false)
    expect(all.map(path => mindPathKey(path))).toEqual(['', '0', '0/0', '1'])
    const foldedA = visibleMindPaths(root, node => node.title === 'A')
    expect(foldedA.map(path => mindPathKey(path))).toEqual(['', '0', '1'])
    const foldedRoot = visibleMindPaths(root, node => node === root)
    expect(foldedRoot.map(path => mindPathKey(path))).toEqual([''])
  })
})

describe('neighborMindPath', () => {
  it('按可见序前后移动；越界返回 null（不环绕）', () => {
    const root = tree()
    const paths = visibleMindPaths(root, () => false)
    expect(neighborMindPath(paths, [0, 0], -1)).toEqual([0])
    expect(neighborMindPath(paths, [0, 0], 1)).toEqual([1])
    expect(neighborMindPath(paths, [], -1)).toBeNull()
    expect(neighborMindPath(paths, [1], 1)).toBeNull()
  })

  it('当前路径不在可见列表（如被折叠在子树里）返回 null', () => {
    const root = tree()
    const folded = visibleMindPaths(root, node => node.title === 'A')
    expect(neighborMindPath(folded, [0, 0], 1)).toBeNull()
  })
})
