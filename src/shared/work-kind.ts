// 作品类型（小说 / 剧本）与资源适用面：
// - 每个作品创建时固定为 novel 或 screenplay，两种列表完全独立，创建后不能互相转换；
// - 技能、代理与流水线模板按适用面过滤：小说项目不出现剧本专属项，剧本项目不出现小说专属项，
//   shared / 缺省视为两轨共用。
// 本文件为纯逻辑（无 Electron / Node 依赖），主进程与渲染层共用同一裁决。

export type WorkKind = 'novel' | 'screenplay'
export type ProjectKindScope = WorkKind | 'shared'

/** 单个取值归一：仅接受 novel / screenplay，其它返回 null */
export function normalizeWorkKind(value: unknown): WorkKind | null {
  return value === 'novel' || value === 'screenplay' ? value : null
}

/** frontmatter / 清单里的适用面字段归一：未知值按 shared（双轨共用）处理 */
export function normalizeKindScope(value: unknown): ProjectKindScope {
  return value === 'novel' || value === 'screenplay' ? value : 'shared'
}

/** 技能 / 代理 / 模板等资源是否适用于指定作品类型（未指定类型=列表页或设置页，全部显示） */
export function scopeMatchesKind(scope: ProjectKindScope | undefined, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  if (!scope || scope === 'shared') return true
  return scope === projectKind
}

/** 代理角色的适用面（内置代理）：小说创作链代理只在小说项目出现，剧本创作代理只在剧本项目出现；通用/研究/全局助手共用 */
export const AGENT_PROJECT_KINDS: Readonly<Record<string, ProjectKindScope>> = {
  general: 'shared',
  worldview: 'novel',
  character: 'novel',
  outline: 'novel',
  writer: 'novel',
  screenwriter: 'screenplay',
  research: 'shared',
  publish: 'novel',
  global: 'shared',
}

export function agentMatchesKind(agentId: string, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  return scopeMatchesKind(AGENT_PROJECT_KINDS[agentId] ?? 'shared', projectKind)
}

/** 技能与流水线模板的适用面只认声明字段（SKILL.md frontmatter / 模板 kind）；
 *  缺失或未知值一律按 shared（两轨共用），不在代码内镜像出厂清单。 */
export function skillScopeOf(declared?: unknown): ProjectKindScope {
  return normalizeKindScope(declared)
}

export function templateScopeOf(declared?: unknown): ProjectKindScope {
  return normalizeKindScope(declared)
}

/** 项目根引用目录名（只作文档/复制来源用，实际目录名仍以 C().dirNames 为准的业务字面量集中于此） */
export const SOURCE_REFERENCE_DIRS = {
  novel: '资料库/来源小说',
  screenplay: '资料库/来源剧本',
} as const
