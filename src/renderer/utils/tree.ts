// 文件树遍历工具（单一来源）：节点查找收敛于此，避免多处递归口径漂移
import type { FileTreeNodeData } from '@shared/types'

/** 按路径查找节点（深度优先）；未命中返回 null */
export function findTreeNode(path: string, nodes: FileTreeNodeData[]): FileTreeNodeData | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findTreeNode(path, node.children)
      if (found) return found
    }
  }
  return null
}
