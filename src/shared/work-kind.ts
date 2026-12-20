// 作品类型与领域隔离（纯逻辑，无 Electron / Node 依赖，主进程与渲染层共用）：
// - 作品只有 novel / screenplay 两类，创建后不可互相转换；
// - 内置代理、技能、节点预设严格归属 novel / screenplay / global 三个领域之一，不跨域共用；
// - 全局助手只使用 global 领域能力，不加载任何小说或剧本领域的技能与代理。
export type WorkKind = 'novel' | 'screenplay'
export type WorkDomain = WorkKind | 'global'

export function normalizeWorkKind(value: unknown): WorkKind | null {
  return value === 'novel' || value === 'screenplay' ? value : null
}

export function normalizeWorkDomain(value: unknown): WorkDomain | null {
  return value === 'novel' || value === 'screenplay' || value === 'global' ? value : null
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
