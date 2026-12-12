// 角色关系图投影类型（主进程读取 → IPC → 渲染层画布共用）：
// 卡片节点 / 边记录 / 损坏与悬空报告。数据真源在角色卡文件自身（.md front matter），
// 本层只是同目录扫描后的聚合形态，不含任何持久化字段。
import type { CharacterCard, RelationStage } from '../character-card-format.js'

/** 卡片节点：registered=false 表示无元数据块（未登记角色文档，id/name 按文件名推定） */
export interface CharacterGraphCardNode {
  path: string
  registered: boolean
  card: CharacterCard
  /** 正文（registered 时为 front matter 之后的原文；未登记时为整份原文），登记/写回时原样保留 */
  body: string
  mtimeMs: number
  hash: string
  warnings: string[]
}

/** 边记录：id 为关系记录自身 id（对称类型两端同 id 双写时去重只留一条） */
export interface CharacterGraphEdgeRecord {
  id: string
  from: string
  to: string
  stages: RelationStage[]
  sourcePath: string
}

/** 解析失败的文件（fail-closed：不进节点集，但列进报告供修复） */
export interface CharacterGraphBrokenEntry {
  path: string
  errors: string[]
}

/** 悬空引用：relation.to 未命中任何卡片 id */
export interface CharacterGraphUnresolvedEntry {
  sourcePath: string
  relationId: string
  to: string
}

/** 重复 id 检查：同一 id 出现在多张卡（投影时只有第一张可作边端点） */
interface CharacterGraphDuplicateEntry {
  id: string
  paths: string[]
}

/** 读取结果（渲染层画布一次 IPC 拿全量投影数据） */
export interface CharacterGraphReadResult {
  graphPath: string
  /** 扫描根目录（图文件所在目录；'.' 表示小说根） */
  dir: string
  nodes: CharacterGraphCardNode[]
  edges: CharacterGraphEdgeRecord[]
  broken: CharacterGraphBrokenEntry[]
  unresolved: CharacterGraphUnresolvedEntry[]
  duplicateIds: CharacterGraphDuplicateEntry[]
  /** 边 id 冲突（同 id 指向不同关系对；同对同 id 的双写不算冲突） */
  edgeIdConflicts: Array<{ id: string; pairs: string[] }>
  /** 图文件里声明排除的路径（相对图文件所在目录；读侧已据此过滤节点集） */
  excluded: string[]
  /** 角色卡数量超过上限被截断 */
  truncated: boolean
}
