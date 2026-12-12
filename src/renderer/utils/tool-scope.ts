// 工具绑定 × 代理作用域的联动纯逻辑（设置页「保存全部配置」与作用域变更共用）。
//
// 为什么需要它：列表页专用工具（constants agents.listOnlyToolGroups）只允许授予作用域含 list
// 的代理。设置页把作用域与工具绑定分成两次 IPC 保存，而主进程的工具绑定保存按**磁盘上已落盘**
// 的作用域裁决：若先保存工具绑定（旧 scope=novel）再保存作用域（改成 both），用户刚勾上的
// 列表页工具会被判非法导致整步失败；反过来把 scope 从 list 收窄到 novel 时，面板会整组隐藏
// 列表页工具，隐藏的旧勾选随全量提交再次触发拒绝，面板从此每次保存都失败（用户无法取消隐藏项）。
//
// 正确顺序与口径：
//   1) 先落作用域，再落工具绑定（主进程裁决读到的是新 scope）；
//   2) 工具绑定提交前按**提交的**作用域裁剪：不含 list 的代理丢弃列表页专用条目
//      （这是收窄作用域的必然结果，不是静默篡改——该权限在运行时本就不会被授予）。
import { isListOnlyTool } from '@shared/tool-catalog'
import type { AgentScope } from '@shared/types/agent'

/** 按提交的作用域裁剪代理的工具绑定：不含 list 的域移除列表页专用工具，其余原样保留（保序）。 */
export function pruneToolBindingsForScope(
  bindings: readonly string[],
  scope: AgentScope | undefined,
): string[] {
  if (scope === 'list' || scope === 'both') return [...bindings]
  return bindings.filter(entry => !isListOnlyTool(entry))
}
