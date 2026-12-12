// 代理配置文件（agent-presets.yml）解析与序列化：官方 dsh 组合条目形态的 YAML。
//
// 文件结构 = 官方 Cordis 条目列表：
//   - `@deepseek-ai/dsh-system-prompt` 条目：部署级 persona 承载面，config.personaSuffix 为全局基础提示词；
//   - `@deepseek-ai/dsh-agent-preset` 条目（每代理一个，config.id = 代理 id）：plugins 内挂
//     `@deepseek-ai/dsh-persona` 条目承载该代理人设（prefix/suffix/complete/includeRuntimeContext，
//     与 shared/types/agent.ts 的 AgentPersonaConfig 逐字段同义）。
// 纯函数模块，无 fs/、agent/ 本地依赖（仅导入 shared 类型与 agentIds 真源）——供
// agent-presets 加载器（读写真源）与 workspace-seed / workspace-repair 共用，避免 fs/ ↔ agent/ 循环导入。
import YAML from 'yaml'
import { agentIds, type AgentPersonaConfig } from '../../shared/types/agent.js'
import { isRecord } from '../../shared/record.js'

/** 官方行名（本文件认得的两种组合条目；其余条目忽略并留痕） */
export const SYSTEM_PROMPT_ROW = '@deepseek-ai/dsh-system-prompt'
export const AGENT_PRESET_ROW = '@deepseek-ai/dsh-agent-preset'
export const PERSONA_ROW = '@deepseek-ai/dsh-persona'

/** agent-presets.yml 归一结构 */
export interface AgentPresetsConfig {
  /** 全局基础提示词（部署级 personaSuffix，作用于全部代理；渲染在首方指导之后） */
  base: string
  /** 代理 id → persona 配置（含全部内置代理；缺项即该代理无 persona 段） */
  agents: Record<string, AgentPersonaConfig>
}

/** 空 persona（缺省形状：仅身份段为空，其余取官方缺省值） */
import { createDefaultPersona } from '../../shared/agent-persona.js'

import { describeError } from '../../shared/error-text.js'
/** 官方 persona 缺省形状：与渲染层共用 shared/agent-persona（禁止第二份字面量） */
export function defaultPersona(): AgentPersonaConfig {
  return createDefaultPersona()
}

/** 从一条 `@deepseek-ai/dsh-persona` 行里读 persona 配置（形状非法抛中文错误） */
function personaFromRow(row: Record<string, unknown>, agentId: string): AgentPersonaConfig {
  const config = row.config
  if (!isRecord(config)) throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona 条目缺少 config 对象`)
  const prefix = config.prefix
  const suffix = config.suffix
  const complete = config.complete
  const includeRuntimeContext = config.includeRuntimeContext
  if (prefix !== undefined && typeof prefix !== 'string') throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona.prefix 必须为字符串`)
  if (suffix !== undefined && typeof suffix !== 'string') throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona.suffix 必须为字符串`)
  if (complete !== undefined && typeof complete !== 'boolean') throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona.complete 必须为布尔`)
  if (includeRuntimeContext !== undefined && typeof includeRuntimeContext !== 'boolean') {
    throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona.includeRuntimeContext 必须为布尔`)
  }
  return {
    prefix: prefix ?? '',
    suffix: suffix ?? '',
    complete: complete ?? false,
    includeRuntimeContext: includeRuntimeContext ?? true,
  }
}

/** 解析一条 `@deepseek-ai/dsh-agent-preset` 行（形状非法抛中文错误；未知代理 id 只告警留痕） */
function presetFromRow(row: Record<string, unknown>): { agentId: string; persona: AgentPersonaConfig } | null {
  const config = row.config
  if (!isRecord(config)) throw new Error('代理配置格式无效：代理预设条目缺少 config 对象')
  const agentId = config.id
  if (typeof agentId !== 'string' || !agentId) throw new Error('代理配置格式无效：代理预设条目缺少 config.id')
  const plugins = config.plugins
  if (!Array.isArray(plugins)) throw new Error(`代理配置格式无效：代理 ${agentId} 的预设条目缺少 plugins 数组`)
  const personaRow = plugins.find(plugin => isRecord(plugin) && plugin.name === PERSONA_ROW)
  if (personaRow === undefined) return null
  if (!isRecord(personaRow)) throw new Error(`代理配置格式无效：代理 ${agentId} 的 persona 条目形状非法`)
  return { agentId, persona: personaFromRow(personaRow, agentId) }
}

/**
 * 解析并结构校验 agent-presets.yml 文本；非法时抛中文错误。
 * 未知条目（不认识的 name）、未知代理 id 只告警留痕不抛：消费方按已知键索引天然忽略它们，
 * 抛错会让整份配置因一条陈留条目失败。
 */
export function parseAgentPresetsText(raw: string): AgentPresetsConfig {
  let parsed: unknown
  try {
    // 手工编辑器保存的 UTF-8 BOM（U+FEFF）会让 YAML 解析器报错：入口先剥离
    parsed = YAML.parse(raw.replace(/^\uFEFF/, '')) as unknown
  } catch (err) {
    throw new Error(`agent-presets.yml 不是合法 YAML：${describeError(err)}`)
  }
  if (parsed === null || parsed === undefined) parsed = []
  if (!Array.isArray(parsed)) throw new Error('agent-presets.yml 格式无效：顶层必须为条目列表')
  const knownAgentIds = agentIds()
  const result: AgentPresetsConfig = { base: '', agents: {} }
  let hasSystemPrompt = false
  for (const row of parsed) {
    if (!isRecord(row)) throw new Error('agent-presets.yml 格式无效：每个条目必须为对象')
    if (row.name === SYSTEM_PROMPT_ROW) {
      if (hasSystemPrompt) throw new Error('agent-presets.yml 格式无效：system-prompt 条目重复')
      hasSystemPrompt = true
      const config = row.config
      if (!isRecord(config)) throw new Error('agent-presets.yml 格式无效：system-prompt 条目缺少 config 对象')
      if (config.personaSuffix !== undefined && typeof config.personaSuffix !== 'string') {
        throw new Error('agent-presets.yml 格式无效：personaSuffix 必须为字符串')
      }
      result.base = config.personaSuffix ?? ''
      continue
    }
    if (row.name === AGENT_PRESET_ROW) {
      const preset = presetFromRow(row)
      if (!preset) continue
      if (!knownAgentIds.has(preset.agentId)) {
        console.warn(`[agent-presets] agent-presets.yml 含未知代理 ID 条目，已忽略: ${preset.agentId}`)
        continue
      }
      result.agents[preset.agentId] = preset.persona
      continue
    }
    console.warn(`[agent-presets] agent-presets.yml 含无法识别的条目（name=${String(row.name)}），已忽略`)
  }
  return result
}

/** 序列化归一结构 → 官方组合条目 YAML（固定行序：system-prompt 在首位，代理按给定顺序） */
export function serializeAgentPresets(config: AgentPresetsConfig): string {
  const rows: Array<Record<string, unknown>> = [
    {
      id: 'inkmind-system-prompt',
      name: SYSTEM_PROMPT_ROW,
      config: { personaSuffix: config.base },
    },
  ]
  for (const [agentId, persona] of Object.entries(config.agents)) {
    rows.push({
      id: `inkmind-agent-${agentId}`,
      name: AGENT_PRESET_ROW,
      config: {
        id: agentId,
        plugins: [
          {
            name: PERSONA_ROW,
            config: {
              prefix: persona.prefix,
              suffix: persona.suffix,
              complete: persona.complete,
              includeRuntimeContext: persona.includeRuntimeContext,
            },
          },
        ],
      },
    })
  }
  return YAML.stringify(rows)
}
