// 代理展示名解析（内置 + 自定义注册表同权）：设置页、确认卡与对外 MCP 都用它把
// 代理 ID 翻译成人可读名称。未知 ID 返回 null——静默落一个不存在的代理只会留下永远不生效的绑定。
import { agentLabels } from '../../shared/types/agent.js'
import { listCustomAgents } from './custom-agent-store.js'

/**
 * 代理展示名（内置代理查 labels，自定义代理查注册表）。
 * 未知 id 返回 null（调用方按自身面向用户的文案报错）。
 */
export async function resolveAgentLabel(agentDir: string, agentId: string): Promise<string | null> {
  const builtin = agentLabels()
  if (Object.hasOwn(builtin, agentId)) return builtin[agentId as keyof typeof builtin]
  const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === agentId)
  return custom ? custom.name : null
}
