// 思维导图画布的键盘导航纯函数：按渲染可见顺序（DFS 先序、跳过折叠节点的子树）在节点间移动。
// 折叠态由画布从 markmap 树上现读（payload.fold），本模块只消费谓词，不做任何 IO/DOM。
import type { MindmapNode } from '@shared/mindmap-format'

/** 路径键（"0/2/1"）；根为空串 */
export function mindPathKey(path: readonly number[]): string {
  return path.join('/')
}

/** 可见节点路径列表（DFS 先序；折叠节点的子树整段跳过；根恒在首） */
export function visibleMindPaths(root: MindmapNode, isFolded: (node: MindmapNode) => boolean): number[][] {
  const paths: number[][] = []
  const walk = (node: MindmapNode, path: number[]): void => {
    paths.push(path)
    if (isFolded(node)) return
    node.children.forEach((child, index) => walk(child, [...path, index]))
  }
  walk(root, [])
  return paths
}

/** 可见序里的相对邻居（delta=±1）；越界返回 null（不环绕） */
export function neighborMindPath(paths: readonly number[][], current: readonly number[], delta: number): number[] | null {
  const key = mindPathKey(current)
  const index = paths.findIndex(path => mindPathKey(path) === key)
  if (index < 0) return null
  const target = paths[index + delta]
  return target ? [...target] : null
}
