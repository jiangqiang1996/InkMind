// 作品类型（小说 / 剧本）的磁盘事实判定单一实现。
// 新项目创建后目录结构完全分离：小说项目有 正文/ 无 剧本/；剧本项目有 剧本/ 无 正文/。
// 记录中持久化 kind 字段；旧记录缺失时按目录事实回退判定（小说优先兜底）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { normalizeWorkKind, type WorkKind } from '../../shared/work-kind.js'

/** 按项目目录判定类型：仅剧本/ => screenplay；仅正文/ => novel；都没有/都有时返回 undefined（由调用方决定兜底） */
export function detectProjectKind(projectPath: string): WorkKind | undefined {
  const dirs = C().dirNames
  const hasScreenplay = existsSync(join(projectPath, dirs.screenplay))
  const hasNovel = existsSync(join(projectPath, dirs.mainText))
  if (hasScreenplay && !hasNovel) return 'screenplay'
  if (hasNovel && !hasScreenplay) return 'novel'
  if (hasScreenplay) return 'screenplay'
  if (hasNovel) return 'novel'
  return undefined
}

/** 记录 + 磁盘联合裁决作品类型：记录 kind 优先（创建时固化），缺失时按目录事实，最后兜底小说 */
export function resolveProjectKind(record: { kind?: unknown } | null | undefined, projectPath: string): WorkKind {
  return normalizeWorkKind(record?.kind) ?? detectProjectKind(projectPath) ?? 'novel'
}
