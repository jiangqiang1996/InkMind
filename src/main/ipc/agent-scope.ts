// 代理作用域单点裁决（scope-matrix.json + custom-agents.json 真源，方案 §3.3 裁决点）：
// domain 按 sender 窗口推断——小说窗口注册的 sender = novel 域，其余（列表窗等）= list 域。
// SKILL_FOR_AGENT / AGENT_EFFECTIVE_MODEL 等两侧共用通道不得固定域参数（会误伤列表页查询
// 全局域代理），必须按发起窗口裁决；小说侧专属通道的 sender 恒为小说窗口，推断结果一致。
// 内置代理作用域取 scope-matrix.json，自定义代理作用域取 custom-agents.json 记录内 scope（缺省 novel）。
import { join } from 'node:path'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { agentLabels, type AgentScope, type AgentMeta } from '../../shared/types/agent.js'
import { agentDomainOf, domainMatchesKind, type WorkDomain, type WorkKind } from '../../shared/work-kind.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { projectKindOfEvent } from './project-kind-of.js'
import { effectiveScopes, defaultScopeFor } from '../fs/agent-config.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import type { WindowManager } from '../window-manager.js'

/** 发起方所在域（作用域矩阵的裁决面） */
type AgentDomain = 'list' | 'novel'

/** sender 窗口 → 域推断：小说窗口注册命中 = novel 域；列表窗/设置窗/未知 sender = list 域 */
export function domainOfSender(windowManager: WindowManager, event: { sender: Electron.WebContents } | null | undefined): AgentDomain {
  if (!event?.sender) return 'list'
  return windowManager.getNovelIdByWebContents(event.sender) ? 'novel' : 'list'
}

/** 工作空间 .inkmind 目录（未就绪返回 null，调用方各自按空处理） */
async function inkmindDirOrNull(): Promise<string | null> {
  const root = await getWorkspaceRoot()
  return root ? join(root, INKMIND_DIR) : null
}

/** 生效作用域矩阵读取：工作空间未就绪/读取失败一律回退空矩阵（按出厂默认域裁决）。
 *  裁决是通道自身前置校验（窗口归属/工作空间就绪）之上的附加层，不得抢先抛出
 *  「工作空间未初始化」掩盖通道专属错误文案 */
async function resolveScopes(): Promise<Record<string, AgentScope>> {
  const dir = await inkmindDirOrNull()
  if (!dir) return {}
  return effectiveScopes(dir).catch(err => {
    console.warn('[agent-scope] 作用域矩阵读取失败，按出厂默认域裁决:', err)
    return {} as Record<string, AgentScope>
  })
}

/** 解析代理的作用域与展示名（内置走 scope-matrix + labels，自定义走 custom-agents.json 记录）：
 *  未命中任一侧按内置出厂默认域裁决，展示名回退 id 原文 */
async function resolveScopeAndLabel(agentId: string): Promise<{ scope: AgentScope; label: string; domain: WorkDomain }> {
  const dir = await inkmindDirOrNull()
  if (dir) {
    const custom = await listCustomAgents(dir).catch(err => {
      console.warn('[agent-scope] 自定义代理清单读取失败（按内置裁决）:', err)
      return []
    })
    const record = custom.find(item => item.id === agentId)
    if (record) return { scope: record.scope ?? 'novel', label: record.name, domain: record.domain }
  }
  const scopes = await resolveScopes()
  const labels = agentLabels()
  const builtinDomain = agentDomainOf(agentId)
  const domain: WorkDomain = builtinDomain ?? ((scopes[agentId] ?? defaultScopeFor(agentId)) === 'list' ? 'global' : 'novel')
  return { scope: scopes[agentId] ?? defaultScopeFor(agentId), label: labels[agentId as keyof typeof labels] ?? agentId, domain }
}

/** 作用域裁决（agentId 形状校验后的第二道）：scope=both 两侧放行；与发起域不符抛中文错误。
 *  作用域矩阵读取失败按出厂默认域裁决（defaultScopeFor），不因配置文件损坏锁死对话入口 */
export async function assertAgentScopeForSender(
  windowManager: WindowManager,
  event: { sender: Electron.WebContents } | null | undefined,
  agentId: string
): Promise<void> {
  const domain = domainOfSender(windowManager, event)
  const { scope, label, domain: agentDomain } = await resolveScopeAndLabel(agentId)
  if (scope !== 'both' && scope !== domain) {
    // 文案由常量标签派生（agents.scopeLabels.list/novel）：域标签调整时主进程文案不漂移
    throw new Error(`代理「${label}」不可在${C().agents.scopeLabels[domain]}使用`)
  }
  // 领域隔离：工作台只允许本作品类型的专属代理，全局助手不进入作品工作台
  if (domain === 'novel') {
    if (agentDomain === 'global') throw new Error(`代理「${label}」不可在${C().agents.scopeLabels.novel}使用`)
    const novelId = event?.sender ? windowManager.getNovelIdByWebContents(event.sender) : null
    const cwd = novelId && typeof windowManager.getNovelCwd === 'function' ? windowManager.getNovelCwd(novelId) : null
    const projectKind = cwd ? await projectKindOfEvent(windowManager, event, cwd) : undefined
    if (projectKind && !domainMatchesKind(agentDomain, projectKind)) {
      throw new Error(`代理「${label}」不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
    }
  }
}

/** 列表页全局通道专用裁决（GLOBAL_CHAT/GLOBAL_SWITCH_AGENT/GLOBAL_NEW_SESSION）：
 *  固定 list 域——全局通道只服务列表窗（requireGlobalWindow 已挡小说窗借用），sender 推断冗余 */
export async function assertAgentScopeForList(agentId: string): Promise<void> {
  const { scope, label, domain: agentDomain } = await resolveScopeAndLabel(agentId)
  if (scope === 'novel' || agentDomain !== 'global') throw new Error(`代理「${label}」不可在${C().agents.scopeLabels.list}使用`)
}

/** 小说域专用裁决（CLI run 按目标小说落入 novel 域）：与 sender 推断版同口径——
 *  作用域拒绝列表专用代理；同时按作品类型隔离（小说项目不出现剧本专属代理，反之亦然） */
export async function assertAgentScopeForNovel(agentId: string, projectKind: WorkKind | null | undefined): Promise<void> {
  const { scope, label, domain: agentDomain } = await resolveScopeAndLabel(agentId)
  if (scope === 'list' || agentDomain === 'global') throw new Error(`代理「${label}」不可在${C().agents.scopeLabels.novel}使用`)
  if (projectKind && !domainMatchesKind(agentDomain, projectKind)) {
    throw new Error(`代理「${label}」不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
  }
}

/** 作用域过滤后的代理清单（AGENT_LIST 与 GLOBAL_LIST_AGENTS 共用单一实现）：
 *  keep 返回 true 的代理入选；内置取 scope-matrix（读取失败按出厂默认域），
 *  自定义取注册记录内 scope（缺省 novel）。目录映射语义仅小说窗存在，经 decorate 注入 */
export async function listScopedAgents(
  keep: (scope: AgentScope) => boolean,
  decorate: (agentId: string) => { directory: string | null; trigger: 'auto' | 'manual' },
): Promise<AgentMeta[]> {
  const dir = await inkmindDirOrNull()
  const scopes = await resolveScopes()
  const customs = dir
    ? await listCustomAgents(dir).catch(err => {
      console.warn('[agent-scope] 自定义代理清单读取失败（按内置清单处理）:', err)
      return []
    })
    : []
  const labels = agentLabels()
  const agents: AgentMeta[] = []
  for (const agentId of Object.keys(labels)) {
    const scope = scopes[agentId] ?? defaultScopeFor(agentId)
    if (!keep(scope)) continue
    const meta = decorate(agentId)
    agents.push({
      agentId,
      label: labels[agentId as keyof typeof labels] ?? agentId,
      directory: meta.directory,
      trigger: meta.trigger,
      kind: 'builtin',
      domain: agentDomainOf(agentId) ?? (scope === 'list' ? 'global' : 'novel'),
    })
  }
  for (const record of customs) {
    const scope = record.scope ?? 'novel'
    if (!keep(scope)) continue
    const meta = decorate(record.id)
    agents.push({ agentId: record.id, label: record.name, directory: meta.directory, trigger: meta.trigger, kind: 'custom', domain: record.domain })
  }
  return agents
}
