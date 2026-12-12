// 官方 persona 缺省形状（@deepseek-ai/dsh-persona 的四个 config 字段）。
// 主进程解析（fs/agent-presets-format）与设置页草稿（AgentsPromptPanel）共用一份：
// 此前两处各写一份同义字面量，字段增删时必然漂移。
import type { AgentPersonaConfig } from './types/agent.js'

export function createDefaultPersona(): AgentPersonaConfig {
  return { prefix: '', suffix: '', complete: false, includeRuntimeContext: true }
}
