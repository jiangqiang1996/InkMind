// 对外 MCP 任务 id 生成器（轻量模块）：
// 供能力清单与 MCP 服务端共用，但绝不能经 mcp-server/index 取——那个模块静态引入
// @modelcontextprotocol/sdk，而能力清单随全局助手的 IPC 在首窗前装配；从 index 取 id
// 会把 MCP SDK 的模块求值（~0.25s）拖进启动热路径。
import { randomUUID } from 'node:crypto'

export function newMcpTaskId(): string {
  return `mcp-task-${Date.now()}-${randomUUID().slice(0, 8)}`
}
