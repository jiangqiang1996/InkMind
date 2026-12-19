// 作品类型（小说 / 剧本）的磁盘事实判定单一实现。
// 两种目录顶层同构（都没有 剧本/ 这一层）：
// - 小说项目：设计/世界观、设计/角色设计、总纲/、卷纲/、章纲/、正文/、伏笔/、资料库/；
// - 剧本项目：设计/剧本设定、设计/角色设计、设计/视觉资产、总纲/、集纲/、正文/、伏笔/、资料库/。
// 记录中持久化 kind 字段；旧记录缺失时按目录事实回退判定。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { normalizeWorkKind, type WorkKind } from '../../shared/work-kind.js'

/** 按项目目录判定类型：剧本专属目录/文件存在即 screenplay；小说专属目录存在即 novel；都没有返回 undefined */
export function detectProjectKind(projectPath: string): WorkKind | undefined {
  const dirs = C().dirNames
  const hasScreenplay = existsSync(join(projectPath, dirs.design, dirs.screenplaySettingsDir))
    || existsSync(join(projectPath, dirs.screenplayOutline))
    || existsSync(join(projectPath, dirs.foreshadow, dirs.screenplayContinuityFile))
  const hasNovel = existsSync(join(projectPath, dirs.design, dirs.worldview))
    || existsSync(join(projectPath, dirs.volumeOutline))
    || existsSync(join(projectPath, dirs.chapterOutline))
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
