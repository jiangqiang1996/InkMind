// 预设目录清单（DesignDirectoryCatalog）
// 清单即软件认定的目录级别（规划三层 + 设计三目录 + 资料库 + 伏笔），仅作「预设建议」消费：
// 新建目录对话框的候选项、目录树 tooltip 描述、系统提示词目录指南、新建小说的初始目录模板。
// 不构成任何创建/重命名/移动约束——文件树为 IDEA 同构的真实全量树，任意层级可自由增删改。
// novel-ops、file-ops、AI 工具和文件树只能读取这一份清单。
//
// 取值真源 defaults/constants.json designCatalog 段（工作空间可覆盖），禁止代码内出现目录名字面量。
import { C } from './app-config.js'
import type { CatalogNode } from './catalog-types.js'
import type { WorkKind } from './work-kind.js'

// ============================================================
// 清单数据（惰性读取配置快照——禁止模块顶层 C()，快照替换后自动生效）
// ============================================================

function novelRootCatalog(): CatalogNode[] {
  return C().designCatalog
}

/** 按作品类型取根目录清单：小说项目走设计清单（不含剧集层），剧本项目走剧本清单
 *  （顶层与小说同构：设计/总纲/集纲/正文/伏笔/资料库，没有 剧本/ 这一层） */
function rootCatalog(kind?: WorkKind | null): CatalogNode[] {
  return kind === 'screenplay' ? C().screenplayCatalog : novelRootCatalog()
}

/** 小说与剧本两套顶层目录名集合（无尾部斜杠，供「按目录结构识别作品目录」消费） */
export function topLevelDirectoryBaseNames(): Set<string> {
  return new Set([
    ...novelRootCatalog().map(node => node.name),
    ...C().screenplayCatalog.map(node => node.name),
  ])
}

// ============================================================
// 查询函数
// ============================================================

function normalizeRelPath(relPath: string): string | null {
  let normalized = relPath.replace(/\\/g, '/').replace(/\/+$/, '')
  // 去除开头的 '/' 与 './' 段，避免绝对路径前缀误判
  normalized = normalized.replace(/^(?:\/|\.\/)+/, '')
  const segments = normalized.split('/')
  // 按路径段拒绝 '..'，防止目录遍历；不误伤 第1..2卷 这类合法名。
  // 非法路径显式返回 null（与合法根路径 '' 语义分离：前者不得静默返回顶层清单）
  if (segments.some(segment => segment === '..')) return null
  // 过滤中间冗余的 '.' 段与空段（'设计/./角色设计'、'设计//角色设计' 均等价于 '设计/角色设计'），避免误判为不在清单中
  return segments.filter(segment => segment !== '.' && segment !== '').join('/')
}

/**
 * 按路径段查找清单节点
 * 返回最后一个匹配的节点，或 null（路径不在清单中）
 */
function findNode(segments: string[], root: CatalogNode[] = rootCatalog()): CatalogNode | null {
  let children: CatalogNode[] | undefined = root
  let found: CatalogNode | null = null
  for (const segment of segments) {
    if (!children) return null
    const node: CatalogNode | undefined = children.find(n => n.name === segment)
    if (!node) return null
    found = node
    children = node.children
  }
  return found
}

/** 拼接为预设子目录项列表 */
function toChildInfos(nodes: CatalogNode[] | undefined): CatalogChildInfo[] {
  if (!nodes) return []
  return nodes.map(n => ({ name: n.name, description: n.description || '' }))
}

/**
 * 深度优先遍历清单（「拼接路径」递归的共享实现）
 * 对每个节点按前序调用 visit(node, 完整相对路径, 层级)；visit 返回 false 剪枝（不下钻子树）
 */
function walkCatalog(
  visit: (node: CatalogNode, fullPath: string, depth: number) => void | false,
  root: CatalogNode[] = rootCatalog(),
): void {
  function walk(nodes: CatalogNode[], prefix: string, depth: number): void {
    for (const node of nodes) {
      const fullPath = prefix ? `${prefix}/${node.name}` : node.name
      if (visit(node, fullPath, depth) === false) continue
      if (node.children) walk(node.children, fullPath, depth + 1)
    }
  }
  walk(root, '', 0)
}

/** 预设子目录项（含作用描述） */
interface CatalogChildInfo {
  name: string
  description: string
}

/**
 * 获取目录清单中指定父目录下的预设子目录及描述（新建目录对话框候选项）
 * 根级别（''/'.'）返回顶层清单节点
 */
export function getCatalogChildren(parentRelPath: string, projectKind?: WorkKind | null): CatalogChildInfo[] {
  const path = normalizeRelPath(parentRelPath)
  // 非法路径（含 '..'）返回空清单：不与根路径混淆返回顶层清单
  if (path === null) return []
  const root = rootCatalog(projectKind)
  if (path === '') return toChildInfos(root)
  const node = findNode(path.split('/'), root)
  return toChildInfos(node?.children)
}

/**
 * 文件树目录排序顺序（产出顺序）：作品根目录按创作动线声明，其它层级沿用该作品类型的目录清单顺序。
 * 返回的列表只含「按固定顺序排列」的目录；资料库等资料目录由调用方排在所有目录之后。
 * 使用 dirNames 配置而非目录名字面量，工作空间覆盖目录名后排序仍成立。
 */
export function getDirectorySortOrder(parentRelPath: string, projectKind?: WorkKind | null): string[] {
  const path = normalizeRelPath(parentRelPath)
  if (path === null) return []
  const d = C().dirNames
  if (path === '') {
    const root = projectKind === 'screenplay'
      ? [d.design, d.mainOutline, d.screenplayOutline, d.screenplayBody, d.foreshadow]
      : [d.design, d.mainOutline, d.volumeOutline, d.chapterOutline, d.mainText, d.foreshadow]
    return [...new Set(root)]
  }
  const names = getCatalogChildren(path, projectKind).map(child => child.name).filter(name => name !== d.material)
  return [...new Set(names)]
}

/**
 * 获取全部清单目录路径→描述映射，用于前端目录树 tooltip
 * 返回 Record<规范化路径, 描述>
 */
export function getAllCatalogDescriptions(projectKind?: WorkKind | null): Record<string, string> {
  // 空原型对象：目录名含 __proto__/toString 等键时不撞 Object.prototype（designCatalog 工作空间可覆盖）
  const result: Record<string, string> = Object.create(null)
  walkCatalog((node, fullPath) => {
    if (node.description) result[fullPath] = node.description
  }, rootCatalog(projectKind))
  return result
}

/** 目录树条目（系统提示词目录指南渲染用） */
export interface CatalogTreeEntry {
  /** 相对小说根目录的路径（/ 分隔，不含末尾斜杠） */
  path: string
  /** 目录层级（0 = 顶层） */
  depth: number
  /** 目录作用描述 */
  description: string
}

/**
 * 获取完整目录清单的扁平树，用于渲染系统提示词中的目录结构指南。
 */
export function getCatalogTree(projectKind?: WorkKind | null): CatalogTreeEntry[] {
  const entries: CatalogTreeEntry[] = []
  walkCatalog((node, fullPath, depth) => {
    entries.push({ path: fullPath, depth, description: node.description ?? '' })
  }, rootCatalog(projectKind))
  return entries
}

/**
 * 获取新建小说时自动创建的目录路径（仅 autoCreate 标记的节点）
 * 返回相对于小说根目录的路径列表；目录一律创建为空（无任何种子文件）
 */
export function getTemplateDirectoryPaths(): string[] {
  const result: string[] = []
  walkCatalog((node, fullPath) => {
    if (node.autoCreate === true) result.push(fullPath)
    return undefined
  })
  return result
}

/**
 * 按作品类型生成初始目录（小说 / 剧本两套结构完全独立，不再混用）：
 * - 小说项目：完整沿用小说目录清单（设计/总纲/卷纲/章纲/正文/资料库）；
 * - 剧本项目：按剧本创作组织——剧本/（设定、角色表、连续性台账、大纲/、正文/、视觉资产/）与 资料库/，
 *   不创建小说专属的设计/总纲/卷纲/章纲/正文/伏笔目录。
 */
function autoCreatePathsOf(nodes: CatalogNode[]): string[] {
  const result: string[] = []
  walkCatalog((node, fullPath) => {
    if (node.autoCreate === true) result.push(fullPath)
    return undefined
  }, nodes)
  return result
}

/** 自动创建目录：小说为设计/总纲/卷纲/章纲/正文/资料库；剧本为设计（含剧本设定、角色设计、
 *  视觉资产与三类资产子目录）/总纲/集纲/正文/伏笔/资料库，顶层没有 剧本/ 这一层 */
export function getTemplateDirectoryPathsForKind(kind: WorkKind): string[] {
  return autoCreatePathsOf(rootCatalog(kind))
}
