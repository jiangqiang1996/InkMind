// 作品类型（小说 / 剧本）与资源适用面：
// - 每个作品创建时固定为 novel 或 screenplay，两种列表完全独立，创建后不能互相转换；
// - 技能、代理与流水线模板按适用面过滤：小说项目不出现剧本专属项，剧本项目不出现小说专属项，
//   shared / 缺省视为两轨共用。
// 本文件为纯逻辑（无 Electron / Node 依赖），主进程与渲染层共用同一裁决。

export type WorkKind = 'novel' | 'screenplay'
export type ProjectKindScope = WorkKind | 'shared'

export const WORK_KINDS: readonly WorkKind[] = ['novel', 'screenplay']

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

/** 出厂技能在旧工作空间副本缺少 projectKind frontmatter 时的兼容兜底 */
const FACTORY_SKILL_KINDS: Readonly<Record<string, ProjectKindScope>> = {
  'write-script': 'screenplay',
  'adapt-to-script': 'screenplay',
  'script-doctor': 'screenplay',
  'extract-visual-assets': 'screenplay',
  'write-body': 'novel',
  'webnovel-style': 'novel',
  'golden-three-chapters': 'novel',
  'de-ai-flavor': 'novel',
  'import-novel': 'novel',
  'plot-threads': 'novel',
  'novelize-script': 'novel',
  'build-worldview': 'novel',
  'build-character': 'novel',
  'build-outline': 'novel',
  'consistency-guard': 'novel',
  'build-cover': 'novel',
  'build-publish': 'novel',
}

export function skillScopeOf(skillId: string, declared?: unknown): ProjectKindScope {
  if (declared === 'novel' || declared === 'screenplay' || declared === 'shared') return declared
  return FACTORY_SKILL_KINDS[skillId] ?? 'shared'
}

/** 出厂流水线模板适用面（所属 JSON 的 kind 字段；缺省用本表，用户自建模板缺省 shared） */
const FACTORY_TEMPLATE_KINDS: Readonly<Record<string, ProjectKindScope>> = {
  'template-short-drama-adapt': 'screenplay',
  'template-short-drama-original': 'screenplay',
  'template-script-outline': 'screenplay',
  'template-script-writing': 'screenplay',
  'template-script-polish': 'screenplay',
  'template-script-review': 'screenplay',
  'template-script-assets': 'screenplay',
  'template-script-continuity': 'screenplay',
  'template-script-novelize': 'novel',
  'template-design-backfill': 'novel',
  'template-cover-publish': 'novel',
  'template-genre-hotlist-teardown': 'shared',
  'template-genre-research-input': 'shared',
  'template-genre-benchmark': 'shared',
  'template-blank-skeleton': 'shared',
}

export function templateScopeOf(templateId: string, declared?: unknown): ProjectKindScope {
  if (declared === 'novel' || declared === 'screenplay' || declared === 'shared') return declared
  return FACTORY_TEMPLATE_KINDS[templateId] ?? 'shared'
}

/** 项目根引用目录名（只作文档/复制来源用，实际目录名仍以 C().dirNames 为准的业务字面量集中于此） */
export const SOURCE_REFERENCE_DIRS = {
  novel: '资料库/来源小说',
  screenplay: '资料库/来源剧本',
} as const
