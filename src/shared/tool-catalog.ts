// 工具目录分类（设置页展示层与绑定表的分类单一真源）：
//
// 工具全集来自本次运行的注册表，宿主无法为第三方插件注入的工具预置清单，
// 因此分组按「名字形态 + 常量归类表」推导：
// 1. `mcp__<服务器>__<工具>` → mcp 组（服务器名从名字解析，绑定表按整台服务器通配勾选）；
// 2. `constants.agents.groupOf` 命中的内置与宿主工具 → 该表声明的组；
// 3. 其余（官方栈插件、免密后端插件等）→ host 组（对用户而言就是「宿主提供的其它工具」）。
import { C, compiledRegex } from './app-config.js'
import type { CapabilityCategory, WorkDomain } from './work-kind.js'

type ToolGroupId = string

/** 图像生成 / 编辑工具族（会话级图像模型门控、只读硬拒绝与聊天图片结果卡共用同一名单） */
export const IMAGE_TOOL_NAMES = ['generate_image'] as const

export function isImageToolName(toolName: string): boolean {
  return toolName === 'generate_image'
}

/** MCP 服务器配置名 → 实际工具命名空间（`mcp__<namespace>__<tool>`）：
 *  外部契约 dsh-mcp-client 要求 [A-Za-z0-9_-]{1,32}，非法字符替换为下划线并截断；
 *  归一为空回退 mcp.fallbackNamespace。配置名展示用原名，工具绑定/连通判定一律用命名空间。 */
export function mcpServerNamespace(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, C().mcp.namespaceMaxLength) || C().mcp.fallbackNamespace
}

/** MCP 工具名的服务器段：`mcp__<server>__<tool>` → `<server>`（归一后的命名空间）；非 MCP 名返回 null */
export function mcpServerOf(toolName: string): string | null {
  const prefix = C().mcp.toolNamePrefix
  if (!toolName.startsWith(prefix)) return null
  const rest = toolName.slice(prefix.length)
  const separator = rest.indexOf('__')
  return separator > 0 ? rest.slice(0, separator) : null
}

/**
 * 可绑定工具名形态判定（写盘侧与绑定表共用的单一裁决）：
 * 内置工具为小写下划线标识符；MCP 工具为 `mcp__<服务器>__<工具>`；整台通配为 `mcp__<服务器>__*`。
 * 正则形态真源 constants.customAgent.toolNamePattern（编译缓存走 app-config compiledRegex）。
 */
export function isBindableToolName(toolName: string): boolean {
  return compiledRegex(C().customAgent.toolNamePattern).test(toolName)
}

/** 整台服务器通配名：`mcp__<服务器>__*`（面板整台勾选时写入的形态） */
export function mcpWildcardOf(server: string): string {
  return `${C().mcp.toolNamePrefix}${server}__*`
}

/** 绑定项是否为「整台 MCP 服务器」通配（精确工具名一律返回 false）。 */
export function isMcpWildcard(entry: string): boolean {
  const prefix = C().mcp.toolNamePrefix
  return entry.startsWith(prefix) && entry.endsWith('__*')
}

/** 工具分组裁决（分类单一真源）：见模块头三条推导顺序 */
export function toolGroupOf(toolName: string): ToolGroupId {
  if (mcpServerOf(toolName) !== null) return 'mcp'
  return C().agents.groupOf[toolName] ?? 'host'
}

/** 工具展示标签（内置与宿主工具有中文标签；第三方工具回落工具名本身） */
export function toolLabelOf(toolName: string): string {
  return C().agents.toolLabels[toolName] ?? toolName
}

/** 会话域：作品工作台（novel）或列表页（list）。列表页专用工具组在工作台会话一律剔除。 */
export type ToolDomain = 'list' | 'novel'

/**
 * 列表页专用分组（真源 constants.agents.listOnlyToolGroups，当前为 global 组）。
 * 「小说工作台内的代理不能创建新书」是作用域硬闸：展示侧整组隐藏、保存侧拒绝、
 * 装配侧按会话域剔除，三道同源。
 */
export function listOnlyToolGroups(): readonly string[] {
  return C().agents.listOnlyToolGroups
}

/** 工具是否列表页专用（小说域会话一律拿不到） */
export function isListOnlyTool(toolName: string): boolean {
  const listOnly = C().agents.listOnlyToolGroups
  if (listOnly.length === 0) return false
  return listOnly.includes(toolGroupOf(toolName))
}

/** 领域专属工具：小说正文事务族与章节标题检查只允许小说领域代理使用 */
export const NOVEL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort',
  'check_chapter_titles',
])

/** 领域专属工具：剧本事务工具只允许剧本领域代理使用 */
export const SCREENPLAY_ONLY_TOOLS: ReadonlySet<string> = new Set(['script'])

/**
 * 设置页工具分类（单一真源，与运行时判定同源）：
 * - global：仅列表页可用（listOnlyToolGroups 命中）；
 * - novel：仅小说工作空间可用（NOVEL_ONLY_TOOLS）；
 * - screenplay：仅剧本工作空间可用（SCREENPLAY_ONLY_TOOLS）；
 * - common：其余工具（列表页 / 小说工作空间 / 剧本工作空间共同可用）。
 */
export function toolCategoryOf(toolName: string): CapabilityCategory {
  if (isListOnlyTool(toolName)) return 'global'
  if (NOVEL_ONLY_TOOLS.has(toolName)) return 'novel'
  if (SCREENPLAY_ONLY_TOOLS.has(toolName)) return 'screenplay'
  return 'common'
}

/** 工具分类是否允许绑定到指定代理领域：通用工具所有领域可用，其余仅同领域可用 */
export function toolCategoryAllowedForDomain(category: CapabilityCategory, domain: WorkDomain | undefined): boolean {
  if (!domain) return true
  return category === 'common' || category === domain
}

/** 工具是否适用于指定领域（通用工具各领域可用；领域专属工具仅同领域可用） */
export function toolAllowedForDomain(toolName: string, domain: WorkDomain | undefined): boolean {
  if (!domain) return true
  return toolCategoryAllowedForDomain(toolCategoryOf(toolName), domain)
}

/** 按会话域 + 作品类型过滤工具面（fail-closed，手改绑定配置也无效） */
export function filterToolsForDomain(toolNames: readonly string[], domain: ToolDomain, projectKind?: 'novel' | 'screenplay' | null): string[] {
  const effectiveDomain = projectKind ?? (domain === 'list' ? 'global' : undefined)
  return toolNames.filter(name => {
    if (domain === 'novel' && isListOnlyTool(name)) return false
    return effectiveDomain ? toolAllowedForDomain(name, effectiveDomain) : true
  })
}
