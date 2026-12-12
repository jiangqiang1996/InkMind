// 外部驱动模式的 MCP 服务装配（无内置模型）：
// initialize instructions + 确定性工具 + 流程提示词 + 只读资源。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { C } from '../../../shared/app-config.js'
import { registerCapabilityTools } from '../schema.js'
import { externalCapabilities } from './capabilities.js'
import { buildExternalInstructions } from './instructions.js'
import { registerExternalPrompts } from './prompts.js'
import { registerExternalResources } from './resources.js'

export async function createExternalMcpServer(name: string, version: string): Promise<McpServer> {
  const server = new McpServer({ name, version }, { instructions: await buildExternalInstructions() })
  registerCapabilityTools(server, externalCapabilities, C().mcpServer.external.maxOutputChars)
  registerExternalPrompts(server)
  registerExternalResources(server)
  return server
}

export { buildExternalInstructions }
