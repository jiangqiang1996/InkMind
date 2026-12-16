// 工具目录分类（设置页展示层与绑定表的分类单一真源）：
//
// 工具全集来自本次运行的注册表，宿主无法为第三方插件注入的工具预置清单，
// 因此分组按「名字形态 + 常量归类表」推导：
// 1. `mcp__<服务器>__<工具>` → mcp 组（服务器名从名字解析，绑定表按整台服务器通配勾选）；
// 2. `constants.agents.groupOf` 命中的内置与宿主工具 → 该表声明的组；
// 3. 其余（官方栈插件、免密后端插件等）→ host 组（对用户而言就是「宿主提供的其它工具」）。
import { C, compiledRegex } from './app-config.js'
import { replacePlaceholder } from './text-template.js'
import type { AgentScope } from './types/agent.js'

type ToolGroupId = string

/** 图像生成 / 编辑工具族（会话级图像模型门控、只读硬拒绝与聊天图片结果卡共用同一名单） */
export const IMAGE_TOOL_NAMES = ['generate_image', 'edit_image'] as const

export function isImageToolName(toolName: string): boolean {
  return toolName === 'generate_image' || toolName === 'edit_image'
}

/** MCP 工具名的服务器段：`mcp__<server>__<tool>` → `<server>`；非 MCP 名返回 null */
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

/** 会话域：小说工作台（novel）或列表页（list）。列表页专用工具组在小说域一律剔除。 */
export type ToolDomain = 'list' | 'novel'

/**
 * 列表页专用分组（真源 constants.agents.listOnlyToolGroups，当前为 global 组）。
 * 「小说工作台内的代理不能创建新书」是作用域硬闸：展示侧整组隐藏、保存侧拒绝、
 * 装配侧按会话域剔除，三道同源。
 */
export function listOnlyToolGroups(): readonly string[] {
  return C().agents.listOnlyToolGroups
}

/** 该工具是否列表页专用（小说域会话一律拿不到） */
export function isListOnlyTool(toolName: string): boolean {
  const listOnly = C().agents.listOnlyToolGroups
  if (listOnly.length === 0) return false
  return listOnly.includes(toolGroupOf(toolName))
}

/**
 * 作用域硬闸（保存侧单一实现）：列表页专用工具只能授予作用域含 list 的代理。
 * 三个写入入口（设置页保存 / 对话确认卡执行器 / 对外 MCP 能力）共用本裁决，
 * 装配期还会按会话域再滤一遍——这里提前拒绝，避免用户/调用方误信「勾上就能用」。
 * 拒绝文案真源 constants.agents.bindingRejectListOnly。
 */
export function assertToolsAllowedForScope(scope: AgentScope, toolNames: readonly string[]): void {
  if (scope === 'list' || scope === 'both') return
  const blocked = toolNames.find(name => isListOnlyTool(name))
  if (blocked !== undefined) throw new Error(replacePlaceholder(C().agents.bindingRejectListOnly, '{tool}', blocked))
}

/** 按会话域过滤工具面：小说域剔除列表页专用工具（fail-closed，手改配置也无效） */
export function filterToolsForDomain(toolNames: readonly string[], domain: ToolDomain): string[] {
  if (domain !== 'novel' || C().agents.listOnlyToolGroups.length === 0) return [...toolNames]
  return toolNames.filter(name => !isListOnlyTool(name))
}
