// 思维导图（.mind）JSON 存储格式：schema、校验、规范化、稳定序列化与节点变更纯函数。
//
// 单一真源纪律：磁盘 JSON 即完整模型。画布（markmap 渲染）与源码编辑器共用本模块的
// 解析/序列化，不存在第二套语法；解析失败一律 fail-closed 并给中文原因。
// 序列化固定键序（version → title → body → children）与 2 空格缩进，空 body 与空 children
// 按规则省略，保证文件 diff 稳定、AI 可预期。
import { parseJsonSource } from './json-source.js'
import { isRecord } from './record.js'

/** 思维导图节点：title 为节点标题（可为空串），body 为可选多行正文，children 为子节点 */
export interface MindmapNode {
  title: string
  body: string
  children: MindmapNode[]
}

/** 思维导图文件模型：根节点字段平铺在文档根（version 是唯一额外字段） */
export interface MindmapDocument extends MindmapNode {
  version: 1
}

/** 解析结果：成功携带规范化文档，失败携带中文错误清单（最多保留前若干条） */
type MindmapParseResult =
  | { ok: true; doc: MindmapDocument }
  | { ok: false; errors: string[] }

/** 嵌套深度上限：防超深文件递归栈溢出（正常大纲远达不到） */
const MAX_NODE_DEPTH = 64
/** 错误清单上限：深树一次损坏不刷屏 */
const MAX_ERRORS = 8

/** 新建节点（仅标题） */
export function createMindmapNode(title: string): MindmapNode {
  return { title, body: '', children: [] }
}

/** 新建空文档（根标题默认空串；空态由界面引导补第一个节点） */
export function createMindmapDocument(title = ''): MindmapDocument {
  return { version: 1, title, body: '', children: [] }
}

/**
 * 解析磁盘内容：JSON 语法错误给行列信息；结构错误给节点路径与字段名。
 * 未知字段静默忽略（不进入模型，保存时随之丢弃）。
 */
export function parseMindmap(content: string): MindmapParseResult {
  const parsed = parseJsonSource(content)
  if (!parsed.ok) return { ok: false, errors: [parsed.message] }
  const errors: string[] = []
  if (!isRecord(parsed.value)) return { ok: false, errors: ['根必须是 JSON 对象'] }
  if (parsed.value.version !== 1) errors.push('version 必须为 1')
  const doc = createMindmapDocument('')
  readNode(parsed.value, doc, '根', errors, 0)
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_ERRORS) }
  return { ok: true, doc }
}

function readNode(source: Record<string, unknown>, target: MindmapNode, label: string, errors: string[], depth: number): void {
  if (depth > MAX_NODE_DEPTH) {
    errors.push(`${label}：嵌套超过 ${MAX_NODE_DEPTH} 层`)
    return
  }
  if (typeof source.title !== 'string') errors.push(`${label}：title 必须是字符串`)
  else target.title = source.title
  if (source.body !== undefined) {
    if (typeof source.body !== 'string') errors.push(`${label}：body 必须是字符串`)
    else target.body = source.body
  }
  if (source.children !== undefined) {
    if (!Array.isArray(source.children)) {
      errors.push(`${label}：children 必须是数组`)
      return
    }
    source.children.forEach((child, index) => {
      const childLabel = `${label}/${index + 1}`
      if (!isRecord(child)) {
        errors.push(`${childLabel}：节点必须是对象`)
        return
      }
      const node = createMindmapNode('')
      readNode(child, node, childLabel, errors, depth + 1)
      target.children.push(node)
    })
  }
}

/** 节点 → 可序列化对象（固定键序；空 body/空 children 省略） */
function nodeToJson(node: MindmapNode): Record<string, unknown> {
  const out: Record<string, unknown> = { title: node.title }
  if (node.body !== '') out.body = node.body
  if (node.children.length > 0) out.children = node.children.map(child => nodeToJson(child))
  return out
}

/** 稳定序列化：2 空格缩进 + 尾随换行；parse→serialize 往返等价由单测钉死 */
export function serializeMindmap(doc: MindmapDocument): string {
  return `${JSON.stringify({ version: 1, ...nodeToJson(doc) }, null, 2)}\n`
}

/** 按索引路径定位节点及其父与同级下标（根为 []，父为 null、index 为 -1）；越界返回 null */
export function locateMindNode(node: MindmapNode, path: readonly number[]): { node: MindmapNode; parent: MindmapNode | null; index: number } | null {
  if (path.length === 0) return { node, parent: null, index: -1 }
  let parent: MindmapNode = node
  for (let depth = 0; depth < path.length - 1; depth += 1) {
    const next = parent.children[path[depth]]
    if (!next) return null
    parent = next
  }
  const index = path[path.length - 1]
  const found = parent.children[index]
  if (!found) return null
  return { node: found, parent, index }
}

/** 按索引路径取节点；越界返回 null */
export function mindNodeAt(doc: MindmapNode, path: readonly number[]): MindmapNode | null {
  return locateMindNode(doc, path)?.node ?? null
}

/** 节点总数（含根） */
export function countMindNodes(node: MindmapNode): number {
  let total = 1
  for (const child of node.children) total += countMindNodes(child)
  return total
}

/** 子树相对高度（节点自身为 1）：写侧深度守卫用，保证产出仍能被 readNode 的深度上限接受 */
function subtreeHeight(node: MindmapNode): number {
  let deepest = 0
  for (const child of node.children) deepest = Math.max(deepest, subtreeHeight(child))
  return deepest + 1
}

/** 在 path 节点下追加子节点（path=[] 表示根），返回新子节点路径；path 越界或超深度返回 null */
export function addMindChild(doc: MindmapNode, path: readonly number[], title: string): number[] | null {
  const parent = mindNodeAt(doc, path)
  if (!parent) return null
  // path 节点深度 = path.length；新子节点再深一层，超上限的文件保存后无法再打开
  if (path.length + 1 > MAX_NODE_DEPTH) return null
  parent.children.push(createMindmapNode(title))
  return [...path, parent.children.length - 1]
}

/** 在 path 节点之后插入兄弟（根无兄弟返回 null），返回新节点路径 */
export function addMindSibling(doc: MindmapNode, path: readonly number[], title: string): number[] | null {
  const located = locateMindNode(doc, path)
  if (!located || located.parent === null) return null
  located.parent.children.splice(located.index + 1, 0, createMindmapNode(title))
  return [...path.slice(0, -1), located.index + 1]
}

/**
 * 在 path 节点与原父节点之间插入新上级（根无上级返回 null），返回新上级节点路径。
 * 原节点（连同其整棵子树）成为新上级的唯一子节点，同级顺序保持原位。
 */
export function addMindParent(doc: MindmapNode, path: readonly number[], title: string): number[] | null {
  const located = locateMindNode(doc, path)
  if (!located || located.parent === null) return null
  // 新上级占据原节点位置（深度 path.length），原子树整体下沉一层：最深节点 = path.length + 子树高度
  if (path.length + subtreeHeight(located.node) > MAX_NODE_DEPTH) return null
  const parent = createMindmapNode(title)
  parent.children.push(located.node)
  located.parent.children.splice(located.index, 1, parent)
  return [...path.slice(0, -1), located.index]
}

/** 更新节点标题/正文（只写传入的字段）；越界返回 false */
export function updateMindNode(doc: MindmapNode, path: readonly number[], patch: { title?: string; body?: string }): boolean {
  const node = mindNodeAt(doc, path)
  if (!node) return false
  if (patch.title !== undefined) node.title = patch.title
  if (patch.body !== undefined) node.body = patch.body
  return true
}

/** 删除整棵子树；根不可删（返回 false） */
export function removeMindSubtree(doc: MindmapNode, path: readonly number[]): boolean {
  const located = locateMindNode(doc, path)
  if (!located || located.parent === null) return false
  located.parent.children.splice(located.index, 1)
  return true
}

/** 按节点引用找索引路径（DFS，先序；未命中返回 null） */
export function mindPathOf(root: MindmapNode, target: MindmapNode): number[] | null {
  const stack: Array<{ node: MindmapNode; path: number[] }> = [{ node: root, path: [] }]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.node === target) return current.path
    for (let index = current.node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: current.node.children[index], path: [...current.path, index] })
    }
  }
  return null
}

/**
 * 拖拽换父：把 fromPath 子树移动为 targetParentPath 的最后一个子节点，返回移动后的新路径。
 * - 根不可移动；fromPath 越界、目标不存在返回 null；
 * - 目标是自身或自身后代（含与自身同路径）时拒绝（成环）；
 * - 目标就是当前父节点 = 挪到同级末尾（合法重排）。
 */
export function moveMindSubtree(doc: MindmapNode, fromPath: readonly number[], targetParentPath: readonly number[]): number[] | null {
  if (fromPath.length === 0) return null
  const located = locateMindNode(doc, fromPath)
  if (!located || located.parent === null) return null
  if (targetParentPath.length >= fromPath.length && fromPath.every((segment, index) => targetParentPath[index] === segment)) return null
  const target = mindNodeAt(doc, targetParentPath)
  if (!target) return null
  // 目标深度 = targetParentPath.length，移动子树的最深节点不得超过读侧上限
  if (targetParentPath.length + subtreeHeight(located.node) > MAX_NODE_DEPTH) return null
  const moving = located.node
  located.parent.children.splice(located.index, 1)
  target.children.push(moving)
  return mindPathOf(doc, moving)
}

/** 同级重排：与相邻兄弟交换位置（delta=±1，越界或根返回 null），返回新路径 */
export function moveMindSibling(doc: MindmapNode, path: readonly number[], delta: number): number[] | null {
  const located = locateMindNode(doc, path)
  if (!located || located.parent === null) return null
  const target = located.index + delta
  if (target < 0 || target >= located.parent.children.length) return null
  const siblings = located.parent.children
  const [moving] = siblings.splice(located.index, 1)
  siblings.splice(target, 0, moving)
  return [...path.slice(0, -1), target]
}
