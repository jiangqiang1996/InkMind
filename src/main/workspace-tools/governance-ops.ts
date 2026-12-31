// 全局治理类内部工具的 MCP 适配执行体（内部模式能力清单使用）：
// update_app_settings / update_mcp_config / manage_skills 在 MCP 侧直接执行（与内置全局助手
// 确认卡执行器共用同一底层模块：app-config / mcp-config / skills-manager），不另写落盘口径。
import { join, isAbsolute } from 'node:path'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { assertCanonicalWorkspacePath } from '../fs/workspace-path-guard.js'
import { parseMcpConfigStrict, saveMcpConfigText } from '../mcp/mcp-config.js'
import { createSkill, installSkillsFromDirectory, resolveBindableSkillIds, saveSkillBindings, uninstallSkill } from '../skills/skills-manager.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { agentLabels } from '../../shared/types/agent.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import { isGeneralAgentId, normalizeSkillDomain } from '../../shared/work-kind.js'
import { broadcastConfigChanged } from '../mcp-server/broadcast.js'
import { APP_SETTINGS_BROADCAST_KINDS, applyAppSettingsOverlay } from '../fs/app-settings-overlay.js'
import { writeLog } from '../logger.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'

async function workspaceRoot(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  return root
}

/** 插件热重引导（配置面维护插件后刷新已挂载工具栈；不触发内置模型或代理对话） */
export async function rebuildPluginRuntime(): Promise<void> {
  const { rebuildRuntimeForPlugins } = await import('../agent/dsh-runtime.js')
  await rebuildRuntimeForPlugins()
}

/** 联网搜索工具栈热重载（设置段 websearch 写入后即时生效） */
export async function reloadWebSearchTools(): Promise<void> {
  const { reloadWebTools } = await import('../agent/dsh-runtime.js')
  await reloadWebTools()
}

export async function updateAppSettingsOperation(args: Record<string, unknown>): Promise<unknown> {
  const result = await applyAppSettingsOverlay(args.patch)
  for (const kind of APP_SETTINGS_BROADCAST_KINDS) broadcastConfigChanged(kind)
  writeLog('info', 'mcp-server', `update_app_settings keys=${result.keys.join(',')}`)
  return { success: true, keys: result.keys }
}

export async function updateMcpConfigOperation(args: Record<string, unknown>): Promise<unknown> {
  if (typeof args.content !== 'string' || !args.content.trim()) throw new Error('content 不能为空')
  const raw = args.content.trim()
  parseMcpConfigStrict(raw)
  // 与设置页保存/迁移/恢复出厂共用 settings 写锁，避免把旧根或并发快照写活
  return withSettingsFileLock(async () => {
    const accepted = await saveMcpConfigText(raw)
    writeLog('info', 'mcp-server', `update_mcp_config servers=${Object.keys(accepted).join(',') || '（空）'}`)
    return { success: true, servers: Object.keys(accepted) }
  })
}

function stringArrayArg(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} 必须是字符串数组`)
  }
  return [...new Set(value.map(item => (item as string).trim()))]
}

export async function manageSkillsOperation(args: Record<string, unknown>): Promise<unknown> {
  const operation = typeof args.operation === 'string' ? args.operation.trim() : ''
  if (operation !== 'install' && operation !== 'uninstall' && operation !== 'bind' && operation !== 'create') {
    throw new Error('operation 必须是 install / uninstall / bind / create')
  }
  const root = await workspaceRoot()
  const agentDir = join(root, INKMIND_DIR)
  if (operation === 'create') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    const description = typeof args.description === 'string' ? args.description.trim() : ''
    const content = typeof args.content === 'string' ? args.content.trim() : ''
    if (!id) throw new Error('缺少 id 参数（技能 ID）')
    if (!description) throw new Error('缺少 description 参数（写清什么情况下应使用该技能）')
    if (!content) throw new Error('缺少 content 参数（SKILL.md 正文）')
    const projectKind = normalizeSkillDomain(args.projectKind)
    if (!projectKind) throw new Error('projectKind 必须是 common / novel / screenplay / global 之一')
    const bindAgentIds = args.bindAgentIds === undefined ? [] : stringArrayArg(args.bindAgentIds, 'bindAgentIds')
    const files = Array.isArray(args.files)
      ? args.files as Array<{ path: string; content: string }>
      : undefined
    const created = await createSkill(agentDir, {
      id,
      ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
      description,
      content,
      projectKind,
      ...(files && files.length > 0 ? { files } : {}),
      ...(bindAgentIds.length > 0 ? { bindAgentIds } : {}),
    })
    invalidateFlavorLexiconCache()
    broadcastConfigChanged('skillBindings')
    return { id: created.id, path: created.path, boundAgents: created.boundAgents }
  }
  if (operation === 'install') {
    const sourceDir = typeof args.sourceDir === 'string' ? args.sourceDir.trim() : ''
    if (!sourceDir) throw new Error('缺少 sourceDir 参数')
    if (!isAbsolute(sourceDir)) throw new Error(`sourceDir 仅接受绝对路径: ${sourceDir}`)
    // 能力清单可经对外/内部 MCP 直接调用（无挂载票据）：仅允许工作空间内的真实目录作为技能源，
    // 拒绝模型指定任意宿主目录并把其中文件复制进工作区后读取（目录穿越/越权读取面）。
    // 桌面设置页的目录安装走 IPC（用户亲手选择），不受此限。
    const checked = assertCanonicalWorkspacePath(root, sourceDir, { kind: 'directory', blockConfig: true })
    const installed = await installSkillsFromDirectory(agentDir, checked.absPath)
    invalidateFlavorLexiconCache()
    broadcastConfigChanged('skillBindings')
    return installed
  }
  if (operation === 'uninstall') {
    const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
    if (!skillId) throw new Error('缺少 skillId 参数')
    await uninstallSkill(agentDir, skillId)
    invalidateFlavorLexiconCache()
    broadcastConfigChanged('skillBindings')
    return { success: true, skillId }
  }
  const agentId = typeof args.agentId === 'string' ? args.agentId.trim() : ''
  if (!agentId) throw new Error('缺少 agentId 参数')
  if (isGeneralAgentId(agentId)) throw new Error('领域通用代理的技能绑定不可配置（恒为全部本领域技能）')
  const skillIds = stringArrayArg(args.skillIds, 'skillIds')
  if (skillIds.length > C().validation.maxSkillIds
    || skillIds.some(id => !compiledRegex(C().validation.kebabSkillIdPattern).test(id))) {
    throw new Error('技能绑定格式无效')
  }
  const builtin = agentLabels()
  if (!Object.hasOwn(builtin, agentId)) {
    const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === agentId)
    if (custom) throw new Error(`自定义代理「${custom.name}」的技能集在「设置 → 自定义代理」中维护`)
    throw new Error(`代理 ID 无效: ${agentId}`)
  }
  // 与运行时同口径：已停用技能不进绑定；不存在或跨领域技能直接拒绝，不落幽灵绑定
  const usable = await resolveBindableSkillIds(agentDir, agentId, skillIds)
  // 绑定写入收敛到 skills-manager.saveSkillBindings：skill→settings 锁内读改写（与安装/卸载/重种子串行）
  // 并触发 onSkillsChanged，失效官方技能目录缓存；不能绕过该入口直写持久层。
  await saveSkillBindings(agentDir, current => ({ ...current, [agentId]: usable }))
  broadcastConfigChanged('skillBindings')
  return { success: true, agentId, skillIds: usable }
}
