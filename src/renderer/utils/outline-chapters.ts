/**
 * 时间轴「引用已有章」：从编辑区文件树构建「章号 → 章纲 / 正文文件」索引。
 *
 * 用于时间轴编辑器：章号徽标悬停显示章标题、点击跳转对应文件、填入 `[0001]` 时自动带出章标题。
 * 纯函数、零 IO（文件树由宿主传入）；键为归一后的十进制章号（去前导零，`0001` 与 `1` 同键）。
 * 同号优先取章纲（规划层），章纲缺失时才取正文。
 */
import { C } from '@shared/app-config'
import { splitChapterFileName } from '@shared/chapter-title'
import type { FileTreeNodeData } from '@shared/types'

/** 章号索引条目：章标题 + 工作空间相对路径 */
export interface ChapterIndexEntry {
  title: string
  path: string
}

/** 章号输入归一：纯数字去前导零（`0001` → `1`）；非纯数字或归零（`0`/`000`）返回 null */
export function normalizeChapterKey(raw: string): string | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return value > 0 ? String(value) : null
}

/** 文件树 → 章号索引：仅收 章纲/ 与 正文/ 下、文件名符合 `NNNN-标题` 契约的文件。
 *  同号时章纲优先于正文（已有正文条目被章纲覆盖，已有章纲条目不被正文覆盖）。 */
export function buildChapterIndex(tree: readonly FileTreeNodeData[]): Record<string, ChapterIndexEntry> {
  const dirs = C().dirNames
  const outlineDir = dirs.chapterOutline
  const index: Record<string, ChapterIndexEntry> = {}
  const walk = (nodes: readonly FileTreeNodeData[]): void => {
    for (const node of nodes) {
      if (node.type === 'directory') {
        walk(node.children ?? [])
        continue
      }
      const top = node.path.replace(/\\/g, '/').split('/')[0]
      if (top !== outlineDir && top !== dirs.mainText) continue
      const { number, title } = splitChapterFileName(node.name)
      if (number === null) continue
      const key = String(number)
      if (index[key] && top !== outlineDir) continue
      index[key] = { title, path: node.path }
    }
  }
  walk(tree)
  return index
}
