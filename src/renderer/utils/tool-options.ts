// 工具下拉选项派生（工具目录 → n-select 分组选项；MCP 服务器整台通配单列）
//
// 分组形态必须与 naive-ui 的 SelectGroupOption 契约一致：`{ type: 'group', label, children }`。
// 踩坑记录（本面板「所有选项只能选中一个、选哪个都是同一个」的真因）：早前这里产出的是
// `{ label, options }`——naive 判定分组只看 `option.type === 'group'`（见其
// select/src/utils.mjs 的 getIsGroup），子项则从 `childrenField`（默认 `children`）取。
// 少了 type 与 children 两个字段，分组对象就被当成**叶子选项**：子项一个都不渲染，
// 而叶子选项的 value 恒为 undefined，于是点任意一行都在勾选同一个 undefined。
// 故此处直接用 SelectGroupOption 类型约束，naive 改契约时由类型检查当场拦下。
import type { SelectGroupOption, SelectOption } from 'naive-ui'
import type { ToolBindingMcpRow, ToolBindingToolRow } from '@shared/types/plan-features'

/**
 * 内置工具选项：按分组 id 归拢，选项 label 展示名、value 为工具名（写回绑定清单的形态）。
 * MCP 工具不进内建选项（其可见性由整台通配项裁决，见 mcpOptions）。
 * `listOnlyGroups` 真源 constants.agents.listOnlyToolGroups：小说作用域的代理不出现这些分组
 * （作用域硬闸的展示侧；保存侧与装配侧各有一道，见 main/ipc/settings.ts、main/agent/tool-binding.ts）。
 */
export function toolSelectOptions(
  tools: readonly ToolBindingToolRow[],
  mcpServers: readonly ToolBindingMcpRow[],
  groups: Record<string, string>,
  listOnlyGroups: readonly string[] = [],
): SelectGroupOption[] {
  const blocked = new Set(listOnlyGroups)
  const byGroup = new Map<string, SelectOption[]>()
  for (const tool of tools) {
    if (tool.mcp) continue
    if (blocked.has(tool.group)) continue
    const bucket = byGroup.get(tool.group)
    const option: SelectOption = { label: tool.label && tool.label !== tool.name ? `${tool.name}（${tool.label}）` : tool.name, value: tool.name }
    if (bucket) bucket.push(option)
    else byGroup.set(tool.group, [option])
  }
  const options: SelectGroupOption[] = [...byGroup.entries()].map(([group, children]) => ({
    type: 'group',
    label: groups[group] ?? group,
    children,
  }))
  if (mcpServers.length === 0) return options
  const groupLabel = groups.mcp ?? 'mcp'
  return [...options, { type: 'group', label: groupLabel, children: mcpServers.map(server => ({ label: mcpServerLabel(server), value: server.wildcard })) }]
}

/** MCP 服务器行展示文案：工具数随外部进程装载结果变化，未连通时如实标注 */
export function mcpServerLabel(server: ToolBindingMcpRow): string {
  return server.connected ? `${server.name}（${server.tools.length} 个工具）` : `${server.name}（未连接）`
}