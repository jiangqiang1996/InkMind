/**
 * 文件树遍历工具单测（src/renderer/utils/tree.ts）
 *
 * 覆盖：findTreeNode 深度优先命中/未命中/嵌套命中。
 */
import { describe, it, expect } from 'vitest'
import { findTreeNode } from '@renderer/utils/tree'
import type { FileTreeNodeData } from '@shared/types'

function file(path: string): FileTreeNodeData {
  return { type: 'file', name: path.split('/').pop()!, path }
}

function dir(path: string, children: FileTreeNodeData[]): FileTreeNodeData {
  return { type: 'directory', name: path.split('/').pop()!, path, children }
}

const tree: FileTreeNodeData[] = [
  file('/root/AGENTS.md'),
  dir('/root/src', [
    file('/root/src/a.ts'),
    dir('/root/src/nested', [file('/root/src/nested/b.ts')]),
  ]),
  file('/root/tail.md'),
]

describe('findTreeNode', () => {
  it('顶层文件命中返回节点本身', () => {
    expect(findTreeNode('/root/AGENTS.md', tree)).toBe(tree[0])
  })

  it('嵌套目录与目录内文件均按路径命中', () => {
    expect(findTreeNode('/root/src', tree)?.type).toBe('directory')
    expect(findTreeNode('/root/src/nested/b.ts', tree)?.name).toBe('b.ts')
  })

  it('未命中返回 null（含前缀相似路径不误命中）', () => {
    expect(findTreeNode('/root/missing.md', tree)).toBeNull()
    expect(findTreeNode('/root/src/a', tree)).toBeNull()
    expect(findTreeNode('/anything', [])).toBeNull()
  })
})


