// 代理身份登记（会话身份桥的单一真源）：
//
// 工具执行期拿不到调用方身份（官方工具签名不带 actor），故由会话装配期把身份登记在
// Agent 对象上，工具执行时反查。独立成模块是为了让「注册身份的一方」与「读身份的一方」
// 不必互相 import（dsh-tools 与全局工具注册层同属一个装配环）。
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentIdentity } from './dsh-tools.js'

const identities = new WeakMap<Agent, AgentIdentity>()

/** 注册/读取代理身份；guard 与工具执行共用 */
export function setAgentIdentity(agent: Agent, identity: AgentIdentity): void {
  identities.set(agent, identity)
}

export function getAgentIdentity(agent: Agent | undefined): AgentIdentity | undefined {
  return agent ? identities.get(agent) : undefined
}
