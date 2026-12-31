// 统一 MCP 的「软件内部信息 + 设置」能力（无内置模型）：
// - 记忆：全局 AGENTS.md 与项目 AGENTS.md 的读写（get_memory / set_memory）；
// - 代理/工具/技能/插件：目录清单、人设与指令内容、绑定配置、自定义代理与技能管理；
// - 设置：公开设置段读写、应用配置覆盖层、MCP 服务器配置与自身启停/认证开关。
//
// 与 GUI 设置页、内置全局助手共用同一底层模块与落盘口径，不另立配置来源；
// 所有回执路径一律为完整绝对路径。
import { readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { INKMIND_DIR } from '../../../shared/protocol.js'
import { agentIds, agentLabels } from '../../../shared/types/agent.js'
import { toolGroupOf, toolLabelOf } from '../../../shared/tool-catalog.js'
import { normalizeSkillDomain, normalizeWorkDomain } from '../../../shared/work-kind.js'
import { describeError } from '../../../shared/error-text.js'
import { requireWorkspace } from '../../workspace-tools/basic-ops.js'
import { getAppConfigPath } from '../../fs/workspace-init.js'
import { settingsFilePath } from '../../settings/runtime-settings.js'
import { readAgentPresetsFile } from '../../agent/agent-presets.js'
import { customAgentsPath, listCustomAgents, saveCustomAgent } from '../../fs/custom-agent-store.js'
import { deleteCustomAgentChecked } from '../../fs/custom-agent-delete.js'
import { updateAgentToolBindings } from '../../fs/tool-binding-edit.js'
import { createSkill, listSkillFiles, resolveSkillDir, resolveSkillEnableStates } from '../../skills/skills-manager.js'
import { invalidateFlavorLexiconCache } from '../../skills/body-inspect-context.js'
import { installPluginPackage, listInstalledPlugins, pluginRootDir, removePluginPackage, startPluginWatch } from '../../agent/plugin-loader.js'
import { broadcastConfigChanged } from '../broadcast.js'
import { getPublicSettingsSection, PUBLIC_SETTINGS_SECTION_NAMES, savePublicSettingsSection } from '../../settings/runtime-settings.js'
import {
  manageSkillsOperation,
  rebuildPluginRuntime,
  reloadWebSearchTools,
  updateAppSettingsOperation,
  updateMcpConfigOperation,
} from '../../workspace-tools/governance-ops.js'
import { resolveNovelContext } from './context.js'
import type { ToolCapability } from '../../workspace-tools/capability-types.js'

const AGENT_CONFIG_FILES = [
  'agent-presets.yml',
  'agents/tool-bindings.json',
  'agents/skill-bindings.json',
  'agents/scope-matrix.json',
  'agents/directory-mapping.json',
  'custom-agents.json',
] as const

function str(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  return value.trim()
}

async function fileInfo(absPath: string, includeContent: boolean, maxChars: number): Promise<{
  absPath: string
  exists: boolean
  bytes: number
  content?: string
  truncated?: boolean
}> {
  const info = await stat(absPath).catch(() => null)
  if (!info?.isFile()) return { absPath, exists: false, bytes: 0 }
  if (!includeContent) return { absPath, exists: true, bytes: info.size }
  const raw = await readFile(absPath, 'utf-8')
  return {
    absPath,
    exists: true,
    bytes: info.size,
    content: raw.length > maxChars ? raw.slice(0, maxChars) : raw,
    ...(raw.length > maxChars ? { truncated: true } : {}),
  }
}

// ── 记忆（全局 / 项目 AGENTS.md）─────────────────────────────────────────────

async function getMemoryTool(args: Record<string, unknown>): Promise<unknown> {
  const { root } = await requireWorkspace()
  const scope = args.scope === 'global' || args.scope === 'project' ? args.scope : 'all'
  const includeContent = args.includeContent !== false
  const maxChars = Number.isInteger(args.maxChars) && Number(args.maxChars) > 0
    ? Math.min(Number(args.maxChars), C().mcpServer.external.maxOutputChars)
    : C().mcpServer.external.maxOutputChars
  const globalPath = join(root, C().paths.workspaceInstructionsFile)
  const result: Record<string, unknown> = {
    workspaceRoot: root,
    scope,
    global: await fileInfo(globalPath, includeContent, maxChars),
    note: '全局记忆 = 工作空间根 AGENTS.md；项目记忆 = 作品目录 AGENTS.md；优先级：作者当轮指令 > 项目记忆 > 全局记忆。',
  }
  if (scope === 'all' || scope === 'project') {
    const novelId = str(args.novelId, 'novelId')
    const context = await resolveNovelContext(novelId)
    result.novelId = context.novelId
    result.novelName = context.novel.name
    result.project = await fileInfo(context.projectInstructionsPath, includeContent, maxChars)
  }
  return result
}

async function setMemoryTool(args: Record<string, unknown>): Promise<unknown> {
  const scope = args.scope === 'global' || args.scope === 'project' ? args.scope : ''
  if (!scope) throw new Error('scope 必须是 global 或 project')
  if (typeof args.content !== 'string') throw new Error('content 必须是字符串（留空表示删除该记忆文件）')
  const { root } = await requireWorkspace()
  let absPath = join(root, C().paths.workspaceInstructionsFile)
  if (scope === 'project') {
    const context = await resolveNovelContext(args.novelId)
    absPath = context.projectInstructionsPath
  }
  const content = args.content
  if (content === '') {
    await writeFile(absPath, '', 'utf-8')
  } else {
    await writeFile(absPath, content.endsWith('\n') ? content : `${content}\n`, 'utf-8')
  }
  broadcastConfigChanged()
  return { ok: true, scope, absPath, bytes: Buffer.byteLength(content, 'utf-8'), emptied: content === '' }
}

// ── 代理 / 工具 / 技能 / 插件 ────────────────────────────────────────────────

async function listAgentsTool(_args: Record<string, unknown>): Promise<unknown> {
  const { root, agentDir } = await requireWorkspace()
  const presets = await readAgentPresetsFile(agentDir)
  const custom = await listCustomAgents(agentDir)
  const labels = agentLabels() as Readonly<Record<string, string>>
  const builtins = [...agentIds()].map(id => ({
    id,
    name: labels[id] ?? id,
    kind: 'builtin',
    personaAbsPath: join(agentDir, C().paths.agentPresetsFile),
    personaPrefix: presets.agents[id]?.prefix ?? '',
    personaSuffix: presets.agents[id]?.suffix ?? '',
  }))
  return {
    ok: true,
    workspaceRoot: root,
    configFiles: AGENT_CONFIG_FILES.map(name => join(agentDir, ...name.split('/'))),
    basePersona: presets.base,
    builtins,
    custom: custom.map(agent => ({
      ...agent,
      configAbsPath: customAgentsPath(agentDir),
    })),
    note: '本 MCP 不调用这些代理或内置模型；此处仅提供代理定义、人设、绑定与配置路径，供外部 AI 工具读取与维护。',
  }
}

async function getAgentTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const id = str(args.agentId, 'agentId')
  const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === id)
  if (custom) {
    return { ok: true, kind: 'custom', ...custom, configAbsPath: customAgentsPath(agentDir) }
  }
  if (!agentIds().has(id)) throw new Error(`代理不存在：${id}（可用 list_agents 查看）`)
  const presets = await readAgentPresetsFile(agentDir)
  return {
    ok: true,
    kind: 'builtin',
    id,
    name: (agentLabels() as Readonly<Record<string, string>>)[id] ?? id,
    personaAbsPath: join(agentDir, C().paths.agentPresetsFile),
    basePersona: presets.base,
    persona: presets.agents[id] ?? null,
    toolBindingsAbsPath: join(agentDir, C().paths.agentDir, 'tool-bindings.json'),
    skillBindingsAbsPath: join(agentDir, C().paths.agentDir, 'skill-bindings.json'),
    scopeMatrixAbsPath: join(agentDir, C().paths.agentDir, 'scope-matrix.json'),
  }
}

async function listToolsTool(args: Record<string, unknown>): Promise<unknown> {
  const { root, agentDir } = await requireWorkspace()
  const names = Object.keys(C().agents.groupOf)
  const catalog = names
    .filter(name => args.query === undefined || typeof args.query !== 'string' || name.toLowerCase().includes(args.query.toLowerCase()))
    .map(name => ({ name, label: toolLabelOf(name), group: toolGroupOf(name), category: C().agents.groupOf[name] }))
  const { externalCapabilities } = await import('./capabilities.js')
  return {
    ok: true,
    workspaceRoot: root,
    builtinTools: catalog,
    mcpTools: externalCapabilities.map(capability => ({ name: capability.name, title: capability.title, description: capability.description })),
    configFiles: {
      toolBindingsAbsPath: join(agentDir, C().paths.agentDir, 'tool-bindings.json'),
      skillBindingsAbsPath: join(agentDir, C().paths.agentDir, 'skill-bindings.json'),
      settingsAbsPath: await settingsFilePath(),
      appConfigAbsPath: getAppConfigPath(),
    },
    note: 'builtinTools 是软件定义的内部工具目录（本 MCP 不执行依赖内置模型的工具）；mcpTools 是当前 MCP 暴露的全部工具，也可通过标准 tools/list 获取。',
  }
}

async function saveCustomAgentTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const domain = normalizeWorkDomain(args.domain)
  if (!domain) throw new Error('domain 必须是 novel / screenplay / global 之一')
  const record = await saveCustomAgent(agentDir, {
    id: str(args.id, 'id'),
    name: str(args.name, 'name'),
    ...(args.description !== undefined ? { description: String(args.description) } : {}),
    instructions: str(args.instructions, 'instructions'),
    ...(Array.isArray(args.tools) ? { tools: args.tools.map(String) } : {}),
    ...(Array.isArray(args.skills) ? { skills: args.skills.map(String) } : {}),
    domain,
  }, typeof args.originalId === 'string' && args.originalId ? args.originalId : undefined)
  broadcastConfigChanged('customAgents')
  return { ok: true, id: record.id, name: record.name, domain: record.domain, configAbsPath: customAgentsPath(agentDir) }
}

async function deleteCustomAgentTool(args: Record<string, unknown>): Promise<unknown> {
  const { root, agentDir } = await requireWorkspace()
  const id = str(args.id, 'id')
  await deleteCustomAgentChecked(root, agentDir, id)
  broadcastConfigChanged('customAgents')
  return { ok: true, id, configAbsPath: customAgentsPath(agentDir) }
}

async function updateToolBindingsTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const agentId = str(args.agentId, 'agentId')
  const entries = args.toolNames
  if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string')) {
    throw new Error('toolNames 必须是字符串数组（全量替换，空数组表示零工具）')
  }
  const updated = await updateAgentToolBindings(agentDir, agentId, entries)
  broadcastConfigChanged(updated.target === 'custom' ? 'customAgents' : 'skillBindings')
  return { ok: true, agentId: updated.agentId, toolNames: updated.toolNames, configAbsPath: join(agentDir, ...AGENT_CONFIG_FILES[1].split('/')) }
}

async function listAllSkillsTool(args: Record<string, unknown>): Promise<unknown> {
  const { root, agentDir } = await requireWorkspace()
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const [files, states] = await Promise.all([listSkillFiles(agentDir), resolveSkillEnableStates(agentDir)])
  const includeDisabled = args.includeDisabled === true
  const skills = await Promise.all(files
    .filter(skill => includeDisabled || states.get(skill.id)?.enabled !== false)
    .map(async skill => {
      const dir = await resolveSkillDir(agentDir, skill.id)
      const absPath = dir ?? join(skillsDir, `${skill.id}.md`)
      return {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        enabled: states.get(skill.id)?.enabled !== false,
        form: dir ? 'dir' : 'single-file',
        absPath,
        scripts: (skill.scripts ?? []).map(item => ({ absPath: join(absPath, item.path) })),
      }
    }))
  return { ok: true, workspaceRoot: root, skillsDir, count: skills.length, skills }
}

async function createSkillTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const projectKind = normalizeSkillDomain(args.projectKind)
  if (!projectKind) throw new Error('projectKind 必须是 common / novel / screenplay / global 之一')
  const created = await createSkill(agentDir, {
    id: str(args.id, 'id'),
    projectKind,
    ...(args.name !== undefined ? { name: String(args.name) } : {}),
    ...(args.description !== undefined ? { description: String(args.description) } : {}),
    content: str(args.content, 'content'),
    ...(Array.isArray(args.files) && args.files.length > 0 ? { files: args.files as Array<{ path: string; content: string }> } : {}),
    ...(Array.isArray(args.bindAgentIds) ? { bindAgentIds: args.bindAgentIds.map(String) } : {}),
  })
  invalidateFlavorLexiconCache()
  broadcastConfigChanged()
  const absPath = join(agentDir, created.path)
  return { ok: true, ...created, path: absPath, absPath }
}

async function listPluginsTool(_args: Record<string, unknown>): Promise<unknown> {
  const pluginDir = pluginRootDir()
  return { ok: true, pluginDir, plugins: await listInstalledPlugins() }
}

async function installPluginTool(args: Record<string, unknown>): Promise<unknown> {
  if (!Array.isArray(args.files)) throw new Error('files 必须是文件数组（每项含 path 与 content）')
  const installed = await installPluginPackage(str(args.name, 'name'), args.files as Array<{ path: string; content: string }>)
  startPluginWatch()
  try {
    await rebuildPluginRuntime()
  } catch (error) {
    broadcastConfigChanged()
    throw error
  }
  broadcastConfigChanged()
  return { ok: true, ...installed, pluginDir: pluginRootDir() }
}

async function removePluginTool(args: Record<string, unknown>): Promise<unknown> {
  const name = str(args.name, 'name')
  await removePluginPackage(name)
  startPluginWatch()
  try {
    await rebuildPluginRuntime()
  } catch (error) {
    broadcastConfigChanged()
    throw error
  }
  broadcastConfigChanged()
  return { ok: true, name, pluginDir: pluginRootDir() }
}

// ── 设置 ─────────────────────────────────────────────────────────────────────

async function getSettingsTool(args: Record<string, unknown>): Promise<unknown> {
  const namespace = typeof args.namespace === 'string' ? args.namespace : undefined
  const result = namespace
    ? { [namespace]: await getPublicSettingsSection(namespace) }
    : Object.fromEntries(await Promise.all(PUBLIC_SETTINGS_SECTION_NAMES.map(async item => [item, await getPublicSettingsSection(item)])))
  const { getMcpServerSettings } = await import('../../settings/runtime-settings.js')
  const { mcpServerRuntime } = await import('../index.js')
  const { token: _token, ...runtimeWithoutToken } = mcpServerRuntime()
  return {
    ...result,
    sections: [...PUBLIC_SETTINGS_SECTION_NAMES],
    settingsAbsPath: await settingsFilePath(),
    appConfigAbsPath: getAppConfigPath(),
    mcpServer: { ...(await getMcpServerSettings()), ...runtimeWithoutToken },
  }
}

async function setSettingTool(args: Record<string, unknown>): Promise<unknown> {
  const namespace = str(args.namespace, 'namespace')
  await savePublicSettingsSection(namespace, (args.section ?? {}) as Record<string, unknown>)
  if (namespace === 'websearch') {
    try {
      await reloadWebSearchTools()
    } catch (error) {
      broadcastConfigChanged()
      throw error
    }
  } else {
    broadcastConfigChanged(namespace === 'writing' || namespace === 'builtin-tools' ? 'writingParams' : 'skillBindings')
  }
  return { ok: true, namespace, settingsAbsPath: await settingsFilePath() }
}

async function getMcpServerStatusTool(): Promise<unknown> {
  const { getMcpServerSettings } = await import('../../settings/runtime-settings.js')
  const { mcpServerRuntime } = await import('../index.js')
  const { token: _token, ...runtimeWithoutToken } = mcpServerRuntime()
  return { ok: true, ...(await getMcpServerSettings()), ...runtimeWithoutToken, settingsAbsPath: await settingsFilePath() }
}

async function setMcpServerEnabledTool(args: Record<string, unknown>): Promise<unknown> {
  if (typeof args.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
  if (args.requireAuth !== undefined && typeof args.requireAuth !== 'boolean') throw new Error('requireAuth 必须是布尔值')
  const { saveMcpServerSettings, getMcpServerSettings } = await import('../../settings/runtime-settings.js')
  await saveMcpServerSettings({
    enabled: args.enabled,
    ...(typeof args.requireAuth === 'boolean' ? { requireAuth: args.requireAuth } : {}),
  })
  let userDataDir: string
  try {
    const { app } = await import('electron')
    userDataDir = app.getPath('userData')
  } catch (error) {
    throw new Error(`无法定位应用数据目录：${describeError(error)}`)
  }
  const { syncMcpServerEnabledWithWorkspace } = await import('../index.js')
  const runtime = await syncMcpServerEnabledWithWorkspace(userDataDir)
  const { token: _token, ...runtimeWithoutToken } = runtime
  return { ok: runtime.running === args.enabled, ...(await getMcpServerSettings()), ...runtimeWithoutToken }
}

/** 软件内部信息（记忆/代理/工具/技能/插件）与设置能力（全部绝对路径回执） */
export const configCapabilities: readonly ToolCapability[] = [
  {
    name: 'get_memory',
    title: '读取全局/项目记忆',
    description: '读取软件全局记忆（工作空间 AGENTS.md）与项目级记忆（作品目录 AGENTS.md）的绝对路径、大小与全文；支持 scope=global/project/all，缺省附带全文（可用 includeContent=false 只取路径）。',
    parameters: {
      scope: { type: 'string', enum: ['global', 'project', 'all'], description: '读取范围（缺省 all）' },
      novelId: { type: 'string', description: 'scope=project 或 all 时必填的作品 ID' },
      includeContent: { type: 'boolean', description: '是否附带全文（缺省 true）' },
      maxChars: { type: 'integer', description: '单份记忆的最大返回字符数' },
    },
    mutation: 'direct',
    run: getMemoryTool,
  },
  {
    name: 'set_memory',
    title: '写入全局/项目记忆',
    description: '写入或清空软件全局记忆（工作空间 AGENTS.md）/项目级记忆（作品 AGENTS.md）；scope=global|project，content 为空串即清空。返回记忆文件的完整绝对路径。',
    parameters: {
      scope: { type: 'string', required: true, enum: ['global', 'project'], description: '记忆范围' },
      novelId: { type: 'string', description: 'scope=project 时必填的作品 ID' },
      content: { type: 'string', required: true, description: '记忆全文（空串表示清空）' },
    },
    mutation: 'direct',
    run: setMemoryTool,
  },
  {
    name: 'list_agents',
    title: '列出软件代理',
    description: '列出全部内置与自定义代理（id、名称、人设、绑定与完整绝对路径配置文件）。本 MCP 不调用内置模型或代理对话。',
    parameters: {},
    mutation: 'direct',
    run: listAgentsTool,
  },
  {
    name: 'get_agent',
    title: '读取代理定义',
    description: '按 agentId 读取内置代理的人设/提示词或自定义代理的完整定义与配置绝对路径。',
    parameters: {
      agentId: { type: 'string', required: true, description: '代理 ID（来自 list_agents）' },
    },
    mutation: 'direct',
    run: getAgentTool,
  },
  {
    name: 'list_tools',
    title: '列出软件定义的工具',
    description: '列出软件内置工具目录（名称、标签、分组）、当前 MCP 暴露工具清单以及相关配置文件的完整绝对路径。可用 query 过滤。',
    parameters: {
      query: { type: 'string', description: '工具名子串过滤（可选）' },
    },
    mutation: 'direct',
    run: listToolsTool,
  },
  {
    name: 'save_custom_agent',
    title: '创建或更新自定义代理',
    description: '创建或按 originalId 更新工作空间自定义代理，返回自定义代理配置文件的完整绝对路径。',
    parameters: {
      id: { type: 'string', required: true, description: '代理 ID' },
      name: { type: 'string', required: true, description: '代理名称' },
      description: { type: 'string', description: '代理说明' },
      instructions: { type: 'string', required: true, description: '代理指令正文' },
      tools: { type: 'array', items: { type: 'string' }, description: '工具清单' },
      skills: { type: 'array', items: { type: 'string' }, description: '技能清单' },
      domain: { type: 'string', required: true, enum: ['novel', 'screenplay', 'global'], description: '代理领域' },
      originalId: { type: 'string', description: '更新既有代理时指定原 ID' },
    },
    mutation: 'direct',
    run: saveCustomAgentTool,
  },
  {
    name: 'delete_custom_agent',
    title: '删除自定义代理',
    description: '按 id 删除工作空间自定义代理（内置代理不可删）。',
    parameters: { id: { type: 'string', required: true, description: '自定义代理 ID' } },
    mutation: 'direct',
    run: deleteCustomAgentTool,
  },
  {
    name: 'update_tool_bindings',
    title: '配置代理工具绑定',
    description: '全量替换指定代理可见的工具清单（工具绑定表唯一真源），返回绑定配置文件绝对路径。',
    parameters: {
      agentId: { type: 'string', required: true, description: '代理 ID' },
      toolNames: { type: 'array', required: true, items: { type: 'string' }, description: '工具名完整清单' },
    },
    mutation: 'direct',
    run: updateToolBindingsTool,
  },
  {
    name: 'list_all_skills',
    title: '列出软件技能包目录',
    description: '列出工作空间与出厂技能包（含启用态、说明与技能目录完整绝对路径）；与 list_skills 的流程视角互补。',
    parameters: {
      includeDisabled: { type: 'boolean', description: '是否包含已停用技能（缺省 false）' },
    },
    mutation: 'direct',
    run: listAllSkillsTool,
  },
  {
    name: 'create_skill',
    title: '创建软件技能',
    description: '按 id + 正文创建技能包（标准 SKILL.md + skill.json），可选附加文件与代理绑定，返回技能绝对路径。',
    parameters: {
      id: { type: 'string', required: true, description: '技能 ID（kebab-case）' },
      projectKind: { type: 'string', required: true, enum: ['common', 'novel', 'screenplay', 'global'], description: '技能分类' },
      name: { type: 'string', description: '展示名' },
      description: { type: 'string', required: true, description: '技能描述' },
      content: { type: 'string', required: true, description: 'SKILL.md 正文' },
      files: {
        type: 'array',
        description: '附加文件 [{ path, content }]',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '技能包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文' },
          },
        },
      },
      bindAgentIds: { type: 'array', items: { type: 'string' }, description: '绑定的内置代理 ID' },
    },
    mutation: 'direct',
    run: createSkillTool,
  },
  {
    name: 'list_plugins',
    title: '列出已装插件',
    description: '列出插件目录与已安装的 dsh 插件（返回插件目录完整绝对路径）。',
    parameters: {},
    mutation: 'direct',
    run: listPluginsTool,
  },
  {
    name: 'install_plugin',
    title: '安装插件',
    description: '按包内文件清单安装 dsh 插件并返回插件目录完整绝对路径（安装后自动重引导运行时）。',
    parameters: {
      name: { type: 'string', required: true, description: '插件目录名' },
      files: {
        type: 'array',
        required: true,
        description: '包内文件 [{ path, content }]',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文' },
          },
        },
      },
    },
    mutation: 'direct',
    run: installPluginTool,
  },
  {
    name: 'remove_plugin',
    title: '移除插件',
    description: '按目录名移除已安装插件（移除后自动重引导运行时）。',
    parameters: { name: { type: 'string', required: true, description: '插件目录名' } },
    mutation: 'direct',
    run: removePluginTool,
  },
  {
    name: 'manage_skills',
    title: '管理技能安装与绑定',
    description: '技能管理：operation=install（sourceDir 绝对路径）、uninstall（skillId）、bind（agentId + skillIds 全量绑定内置代理）、create（id + projectKind + description + content）。返回涉及的绝对路径。',
    parameters: {
      operation: { type: 'string', required: true, enum: ['install', 'uninstall', 'bind', 'create'], description: '操作类型' },
      projectKind: { type: 'string', enum: ['common', 'novel', 'screenplay', 'global'], description: 'create：技能分类' },
      sourceDir: { type: 'string', description: 'install：技能源目录绝对路径' },
      skillId: { type: 'string', description: 'uninstall：技能 ID' },
      agentId: { type: 'string', description: 'bind：代理 ID' },
      skillIds: { type: 'array', items: { type: 'string' }, description: 'bind：技能 ID 全量列表' },
      id: { type: 'string', description: 'create：技能 ID' },
      name: { type: 'string', description: 'create：展示名' },
      description: { type: 'string', description: 'create：技能描述' },
      content: { type: 'string', description: 'create：SKILL.md 正文' },
      files: {
        type: 'array',
        description: 'create：附加文件 [{ path, content }]',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '技能包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文' },
          },
        },
      },
      bindAgentIds: { type: 'array', items: { type: 'string' }, description: 'create：绑定的内置代理 ID' },
    },
    mutation: 'direct',
    run: async (args) => {
      const result = await manageSkillsOperation(args) as Record<string, unknown>
      if (typeof result.path === 'string' && result.path && !isAbsolute(result.path)) {
        const { agentDir } = await requireWorkspace()
        const absPath = join(agentDir, result.path)
        return { ...result, path: absPath, absPath }
      }
      return result
    },
  },
  {
    name: 'get_settings',
    title: '读取软件设置',
    description: '读取工作空间公开设置段（writing/websearch/builtin-tools/mcp）、MCP 服务启停与认证状态，以及 settings.yaml / app.json 的完整绝对路径。密钥类配置不回传明文。',
    parameters: {
      namespace: { type: 'string', enum: [...PUBLIC_SETTINGS_SECTION_NAMES], description: '指定设置段（缺省全部）' },
    },
    mutation: 'direct',
    run: getSettingsTool,
  },
  {
    name: 'set_setting',
    title: '修改软件设置段',
    description: '按段写入工作空间设置：writing（{ chapterWords/episodeSeconds: { min, max } }）、builtin-tools（enabled 映射）、websearch、mcp（servers）。未知键与非法值整单拒绝。',
    parameters: {
      namespace: { type: 'string', required: true, enum: [...PUBLIC_SETTINGS_SECTION_NAMES], description: '设置段' },
      section: { type: 'object', required: true, additionalProperties: true, description: '该段内容' },
    },
    mutation: 'direct',
    run: setSettingTool,
  },
  {
    name: 'update_app_settings',
    title: '修改应用全局设置',
    description: '以点路径 → 新值映射修改应用全局设置覆盖层并热重载；受保护配置键与安全锚点不可触碰。',
    parameters: {
      patch: { type: 'object', required: true, additionalProperties: true, description: '点路径 → 新值映射' },
    },
    mutation: 'direct',
    run: updateAppSettingsOperation,
  },
  {
    name: 'update_mcp_config',
    title: '修改入站 MCP 服务器配置',
    description: '写入外部 MCP 服务器配置（settings.yaml 的 inkmind-mcp 段）并热重载；content 为完整 JSON 文本。',
    parameters: {
      content: { type: 'string', required: true, description: '完整 MCP 服务器配置 JSON 文本' },
    },
    mutation: 'direct',
    run: updateMcpConfigOperation,
  },
  {
    name: 'get_mcp_server_status',
    title: '读取对外 MCP 服务状态',
    description: '读取本对外 MCP 服务的启停意图、认证开关、运行实况、端点与 settings.yaml 绝对路径。',
    parameters: {},
    mutation: 'direct',
    run: getMcpServerStatusTool,
  },
  {
    name: 'set_mcp_server_enabled',
    title: '启停或配置对外 MCP 服务',
    description: '启停本对外 MCP 服务或切换接入令牌认证开关（立即生效，不需要重启应用）。',
    parameters: {
      enabled: { type: 'boolean', required: true, description: '是否开启服务' },
      requireAuth: { type: 'boolean', description: '是否要求 Bearer 令牌' },
    },
    mutation: 'direct',
    run: setMcpServerEnabledTool,
  },
]

export { INKMIND_DIR }
