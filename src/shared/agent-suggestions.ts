// 代理空态快捷建议动态配置：右侧对话面板、全局助手抽屉与悬浮窗空态的预设提示词按代理区分，
// 切换代理即切换展示集合；名称与内容均可用户自定义，支持增删与排序。
// 存储：工作空间 .inkmind/agent-suggestions.json（settings IPC 持久化）。
// 键域 = 代理 id 字符串：内置代理键恒在，自定义代理键按注册表存续（主进程读/写两侧经
// customAgentIds 过滤掉已删除代理的残留键；渲染层无注册表视图，缺省不过滤，原样透传主进程结果）。
import type { AgentId } from './types/agent.js'
import { agentIds } from './types/agent.js'
import { C } from './app-config.js'

import type { AgentSuggestionEntry } from './app-constants.js'

/** 一条快捷建议：空态按钮展示 text，点击后原文发送（与 app-constants AgentSuggestionEntry 同一契约，禁止双份结构定义） */
export type AgentSuggestionConfig = AgentSuggestionEntry

/** 内置默认快捷建议（用户未配置/配置损坏时按代理回退；取值真源 defaults/constants.json defaultAgentSuggestions 段） */
function defaultSuggestionsTable(): Readonly<Record<AgentId, readonly AgentSuggestionConfig[]>> {
  return C().defaultAgentSuggestions
}

/** 内置代理判定：内置 id 集合真源 agents.labels 键集，自定义代理 id 不在其中 */
export function isBuiltinAgentId(agentId: string): agentId is AgentId {
  return agentIds().has(agentId)
}

/** 自定义代理的建议出厂种子：内置「通用代理」表（自定义代理无出厂专属表，取通用表作可编辑起点） */
function customAgentSeed(): readonly AgentSuggestionConfig[] {
  return defaultSuggestionsTable()[C().agents.novelGeneralId] ?? []
}

/** 默认配置的元素级拷贝（仅浅拷贝数组会让消费方原地修改污染配置快照；
 *  覆盖层致键漂移时 ?? [] 兜底，不 TypeError 崩掉整条设置加载链）。
 *  自定义代理无出厂专属表，按通用代理种子回退（agentId 域含自定义 id 字符串） */
export function defaultAgentSuggestions(agentId: string): AgentSuggestionConfig[] {
  const list = isBuiltinAgentId(agentId) ? defaultSuggestionsTable()[agentId] : customAgentSeed()
  return (list ?? []).map(item => ({ ...item }))
}

/** 全部内置代理的默认配置表（元素级拷贝；新工作空间的出厂种子，自定义代理键按需由归一化补齐） */
export function defaultAgentSuggestionsMap(): AgentSuggestionsMap {
  const result: AgentSuggestionsMap = {}
  for (const agentId of agentIds()) result[agentId] = defaultAgentSuggestions(agentId)
  return result
}

/** 代理 → 快捷建议列表 的完整配置表（落盘形态，仅此一种）：键为代理 id（内置或自定义） */
export type AgentSuggestionsMap = Record<string, AgentSuggestionConfig[]>

/** 校验并归一化一条配置（宽容解析：字段缺失/超长的处理） */
export function normalizeAgentSuggestion(value: unknown, index: number): AgentSuggestionConfig | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  // 兜底 id 用 \u0000 前缀（用户不可输入）：与用户自定义 id 恒不碰撞，去重不会误删用户条目
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `\u0000suggestion-${index}`
  const rawText = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (!rawText) return null
  return {
    id,
    text: truncateSuggestionText(rawText, C().limits.agentSuggestionTextLimit),
  }
}

/** 按上限截断建议文案；截断点落在增补平面字符（emoji/扩展汉字）中间时回退一位，
 *  剔除孤立高位代理项（否则落盘后显示为替换字符）——与渲染层 utils/text-truncate 的
 *  truncateHead 代理对回退同口径（shared 不得反向依赖渲染层，此处独立实现） */
function truncateSuggestionText(text: string, limit: number): string {
  // limit 非正/非有限：视为不设限直接返回原文（覆盖层误配负数时不静默清空；渲染层镜像同守卫）
  if (!Number.isFinite(limit) || limit <= 0) return text
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  // 末码元为高位代理（0xd800-0xdbff）：其配对的低位代理被截掉，回退一位
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, limit - 1) : text.slice(0, limit)
}

/** 归一化单个代理的建议列表（去重 id、过滤非法项；全空/非数组时回退该代理默认） */
export function normalizeAgentSuggestions(value: unknown, agentId: string): AgentSuggestionConfig[] {
  if (!Array.isArray(value)) return defaultAgentSuggestions(agentId)
  const seen = new Set<string>()
  const result: AgentSuggestionConfig[] = []
  for (let i = 0; i < value.length; i++) {
    const item = normalizeAgentSuggestion(value[i], i)
    if (item && !seen.has(item.id)) {
      seen.add(item.id)
      result.push(item)
    }
    if (result.length >= C().limits.agentSuggestionsLimit) break // 上限防滥用
  }
  return result.length > 0 ? result : defaultAgentSuggestions(agentId)
}

/** 归一化整表：内置代理键恒在（缺失/非法回退默认）。
 *  customAgentIds 传入（主进程口径，按自定义代理注册表裁剪）：键集恒等于「内置 ∪ 已注册自定义代理」，
 *  已注册代理在盘面无表时按通用代理种子补齐，代理删除后的残留键不再进入响应与磁盘；
 *  缺省（渲染层口径，无注册表视图）：透传载荷里的全部自定义代理键。 */
export function normalizeAgentSuggestionsMap(value: unknown, customAgentIds?: ReadonlySet<string>): AgentSuggestionsMap {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const result: AgentSuggestionsMap = {}
  for (const agentId of agentIds()) result[agentId] = normalizeAgentSuggestions(raw[agentId], agentId)
  if (customAgentIds) {
    for (const agentId of customAgentIds) result[agentId] = normalizeAgentSuggestions(raw[agentId], agentId)
    return result
  }
  for (const key of Object.keys(raw)) {
    if (isBuiltinAgentId(key)) continue // 内置键已在上一步归一
    result[key] = normalizeAgentSuggestions(raw[key], key)
  }
  return result
}
