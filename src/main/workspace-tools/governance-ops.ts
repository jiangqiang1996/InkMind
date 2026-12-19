// 全局治理类内部工具的 MCP 适配执行体（内部模式能力清单使用）：
// update_app_settings / update_mcp_config / manage_skills 在 MCP 侧直接执行（与内置全局助手
// 确认卡执行器共用同一底层模块：app-config / mcp-config / skills-manager），不另写落盘口径。
import { join, isAbsolute } from 'node:path'
import { readFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { CONSTANTS_FILE } from '../../shared/protocol.js'
import { isLoaderProtectedConfigPath, overrideValueMismatch, reloadAppConstants } from '../app-config.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { assertCanonicalWorkspacePath } from '../fs/workspace-path-guard.js'
import { writeJson } from '../fs/json-ops.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'
import { parseMcpConfigStrict, saveMcpConfigText } from '../mcp/mcp-config.js'
import { createSkill, installSkillsFromDirectory, loadSkillBindings, uninstallSkill } from '../skills/skills-manager.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { persistSkillBindings } from '../fs/agent-config.js'
import { agentLabels } from '../../shared/types/agent.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import { broadcastConfigChanged } from '../mcp-server/broadcast.js'
import { describeError } from '../../shared/error-text.js'
import { writeLog } from '../logger.js'

async function workspaceRoot(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  return root
}

function readCurrentConfigValue(dottedKey: string): unknown {
  let current: unknown = C()
  for (const segment of dottedKey.split('.')) {
    if (Array.isArray(current)) throw new Error(`键路径穿过数组元素，不支持按下标修改: ${dottedKey}`)
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      throw new Error(`键不存在: ${dottedKey}（请核对配置键拼写；不支持新增键）`)
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function deepSetPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const segments = key.split('.')
    let node = target
    for (const segment of segments.slice(0, -1)) {
      const next = node[segment]
      if (next === undefined) node[segment] = {}
      else if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error(`设置键路径冲突（${segment} 不是对象）: ${key}`)
      node = node[segment] as Record<string, unknown>
    }
    node[segments[segments.length - 1]] = value
  }
}

async function readOverlayStrict(filePath: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`设置覆盖层 JSON 损坏，拒绝覆盖：${describeError(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('设置覆盖层文件形态无效，拒绝覆盖')
  }
  return parsed as Record<string, unknown>
}

export async function updateAppSettingsOperation(args: Record<string, unknown>): Promise<unknown> {
  const patch = args.patch
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是 JSON 对象')
  const entries = Object.entries(patch as Record<string, unknown>)
  if (entries.length === 0) throw new Error('patch 不能为空')
  const protectedKeys = new Set(C().globalAssistant.protectedConfigKeys)
  const normalizedEntries: Array<[string, unknown]> = []
  for (const [rawKey, value] of entries) {
    const key = rawKey.trim()
    const segments = key.split('.')
    if (!key || segments.some(segment => !segment)) throw new Error(`键路径无效: ${rawKey}`)
    if (segments.some(segment => segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
      throw new Error(`键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
    }
    const top = segments[0]
    if (protectedKeys.has(top)) throw new Error(`键 ${key} 属受保护配置（${top}），拒绝修改`)
    if (isLoaderProtectedConfigPath(key)) throw new Error(`键 ${key} 属装载期安全锚点，拒绝修改`)
    const current = readCurrentConfigValue(key)
    const mismatch = overrideValueMismatch(current, value, key, { strictUnknownKeys: true })
    if (mismatch) throw new Error(`新值形态与当前配置不符（${mismatch}），请修正后重试`)
    normalizedEntries.push([key, value])
  }
  const root = await workspaceRoot()
  return withSettingsFileLock(async () => {
    const overlayPath = join(root, INKMIND_DIR, CONSTANTS_FILE)
    const overlay = await readOverlayStrict(overlayPath)
    deepSetPatch(overlay, Object.fromEntries(normalizedEntries))
    await writeJson(overlayPath, overlay)
    reloadAppConstants()
    broadcastConfigChanged()
    writeLog('info', 'mcp-server', `update_app_settings keys=${normalizedEntries.map(([key]) => key).join(',')}`)
    return { success: true, keys: normalizedEntries.map(([key]) => key) }
  })
}

export async function updateMcpConfigOperation(args: Record<string, unknown>): Promise<unknown> {
  if (typeof args.content !== 'string' || !args.content.trim()) throw new Error('content 不能为空')
  const raw = args.content.trim()
  parseMcpConfigStrict(raw)
  const accepted = await saveMcpConfigText(raw)
  writeLog('info', 'mcp-server', `update_mcp_config servers=${Object.keys(accepted).join(',') || '（空）'}`)
  return { success: true, servers: Object.keys(accepted) }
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
    const bindAgentIds = args.bindAgentIds === undefined ? [] : stringArrayArg(args.bindAgentIds, 'bindAgentIds')
    const files = Array.isArray(args.files)
      ? args.files as Array<{ path: string; content: string }>
      : undefined
    const created = await createSkill(agentDir, {
      id,
      ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
      description,
      content,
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
  if (agentId === C().agents.generalId) throw new Error('通用代理的技能绑定不可配置（恒为全部技能）')
  const skillIds = stringArrayArg(args.skillIds, 'skillIds')
  const builtin = agentLabels()
  if (!Object.hasOwn(builtin, agentId)) {
    const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === agentId)
    if (custom) throw new Error(`自定义代理「${custom.name}」的技能集在「设置 → 自定义代理」中维护`)
    throw new Error(`代理 ID 无效: ${agentId}`)
  }
  return withSettingsFileLock(async () => {
    const bindings = await loadSkillBindings(agentDir)
    const next = { ...bindings, [agentId]: skillIds }
    await persistSkillBindings(agentDir, next)
    broadcastConfigChanged('skillBindings')
    return { success: true, agentId, skillIds }
  })
}
