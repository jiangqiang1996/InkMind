// 作品类型与领域隔离（纯逻辑，无 Electron / Node 依赖，主进程与渲染层共用）：
// - 作品只有 novel / screenplay 两类，创建后不可互相转换；
// - 内置代理、技能、节点预设严格归属 novel / screenplay / global 三个领域之一，不跨域共用；
// - 全局助手只使用 global 领域能力，不加载任何小说或剧本领域的技能与代理。
export type WorkKind = 'novel' | 'screenplay'
export type WorkDomain = WorkKind | 'global'

/** 设置页分类维度（任务/能力面）：通用能力对所有界面可用，其余三类仅对应领域可见 */
export type CapabilityCategory = 'common' | 'global' | 'novel' | 'screenplay'
/** 设置页标签页固定顺序：通用 / 全局 / 小说 / 剧本 */
export const CAPABILITY_CATEGORIES: readonly CapabilityCategory[] = ['common', 'global', 'novel', 'screenplay']

/** 技能领域：在代理领域（小说 / 剧本 / 全局）之外增加 common（通用）——
 *  通用技能在列表页、小说工作空间、剧本工作空间共同可用；
 *  novel / screenplay / global 技能仅对应领域可用。 */
export type SkillDomain = WorkDomain | 'common'

export function normalizeWorkKind(value: unknown): WorkKind | null {
  return value === 'novel' || value === 'screenplay' ? value : null
}

export function normalizeWorkDomain(value: unknown): WorkDomain | null {
  return value === 'novel' || value === 'screenplay' || value === 'global' ? value : null
}

/** 技能领域归一：接受 common / novel / screenplay / global；兼容旧值 shared（归一为 common） */
export function normalizeSkillDomain(value: unknown): SkillDomain | null {
  if (value === 'shared') return 'common'
  return value === 'common' || value === 'novel' || value === 'screenplay' || value === 'global' ? value : null
}

/** 技能分类（未声明/非法历史值按小说处理，与运行时缺省口径一致） */
export function skillDomainOf(value: unknown): SkillDomain {
  return normalizeSkillDomain(value) ?? 'novel'
}

/** 技能是否允许绑定到指定代理领域：通用技能所有领域可用，其余仅同领域可用 */
export function skillDomainAllowedForAgentDomain(skillDomain: SkillDomain, agentDomain: WorkDomain): boolean {
  return skillDomain === 'common' || skillDomain === agentDomain
}

/** 技能是否适用于指定作品类型：通用技能与同类型技能可用；全局技能不在作品工作空间可用 */
export function skillDomainAllowedForWorkKind(skillDomain: SkillDomain, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  return skillDomain === 'common' || skillDomain === projectKind
}

/** 技能/模板/预设的领域归属：只允许 novel / screenplay / global（缺省非法回落 novel） */
export function normalizeContentDomain(value: unknown): WorkDomain {
  return normalizeWorkDomain(value) ?? 'novel'
}

/** 领域与当前作品类型是否匹配（未指定作品类型 = 设置页/全局视图，不过滤） */
export function domainMatchesKind(domain: WorkDomain | undefined, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  return domain === projectKind
}

/** 内置代理领域：每个代理只属于一个领域，彻底隔离小说与剧本能力 */
export const AGENT_DOMAINS: Readonly<Record<string, WorkDomain>> = {
  'novel-general': 'novel',
  'novel-worldview': 'novel',
  'novel-character': 'novel',
  'novel-outline': 'novel',
  'novel-writer': 'novel',
  'novel-research': 'novel',
  'novel-publish': 'novel',
  'screenplay-general': 'screenplay',
  'screenplay-setting': 'screenplay',
  'screenplay-character': 'screenplay',
  'screenplay-assets': 'screenplay',
  'screenplay-outline': 'screenplay',
  'screenplay-writer': 'screenplay',
  'screenplay-research': 'screenplay',
  'screenplay-publish': 'screenplay',
  global: 'global',
}

/** 通用代理：覆盖所属领域全部技能（不逐条维护技能绑定） */
export const GENERAL_AGENT_IDS: ReadonlySet<string> = new Set(['novel-general', 'screenplay-general', 'global'])

export function isGeneralAgentId(agentId: string): boolean {
  return GENERAL_AGENT_IDS.has(agentId)
}

export function agentDomainOf(agentId: string): WorkDomain | undefined {
  return AGENT_DOMAINS[agentId]
}

/** 内置代理与作品类型匹配（自定义代理在调用方按记录 domain 裁决） */
export function agentMatchesKind(agentId: string, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  return AGENT_DOMAINS[agentId] === projectKind
}

export function agentDomainMatches(domain: WorkDomain | undefined, projectKind: WorkKind | null | undefined): boolean {
  if (!projectKind) return true
  return domain === projectKind
}

/** 作品根引用目录（跨类型参考副本，使用中性目录名避免在单轨模式里出现另一轨术语） */
export const SOURCE_REFERENCE_DIR = '资料库/来源参考'
export const SOURCE_REFERENCE_DIRS = {
  novel: SOURCE_REFERENCE_DIR,
  screenplay: SOURCE_REFERENCE_DIR,
} as const
