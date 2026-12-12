// 对外 MCP 服务的内部模式工具注册层（薄壳）。
//
// 能力本体在 main/workspace-tools/capabilities.ts（对外 MCP 与内置全局助手共用的单一真源）：
// 本文件只把清单交给公共注册层（schema.ts），不复制参数校验或执行体。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { C } from '../../shared/app-config.js'
import { workspaceCapabilities } from '../workspace-tools/capabilities.js'
import { registerCapabilityTools } from './schema.js'

/** 全部对外 MCP 工具（能力清单同序；工具名与内置全局助手同名即同一能力） */
export function registerMcpTools(server: McpServer): void {
  registerCapabilityTools(server, workspaceCapabilities, C().mcpServer.maxOutputChars)
}
