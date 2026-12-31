// 外部驱动模式的只读资源（MCP Resources）：
// - 全局/项目 AGENTS.md；
// - 小说布局；
// - 格式规范总览与逐 kind 规范。
//
// 资源只是把“提示词/路径”以客户端可挂载的形式暴露；不替代工具，也不写文件。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { join } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { formatSpec, formatSpecKinds, type FormatSpecKind } from './format-specs.js'
import { novelLayout, resolveNovelContext, workspaceRoot } from './context.js'
import { readInlineInstruction } from './instructions-inline.js'

function text(uri: string, value: string, mimeType = 'text/plain'): { contents: Array<{ uri: string; mimeType: string; text: string }> } {
  return { contents: [{ uri, mimeType, text: value }] }
}

/** AGENTS.md 资源读取复用外部模式的有界指令读取器：超大文件只取有界前缀，不把整份读入内存。 */
async function readFileText(path: string): Promise<string> {
  const info = await readInlineInstruction(path, C().mcpServer.external.instructionsInlineMaxChars)
  if (info.content === undefined) throw new Error(`文件不存在或不可读：${path}`)
  return info.truncated ? `${info.content}\n\n…（内容已截断，原文 ${info.bytes} 字节）` : info.content
}

export function registerExternalResources(server: McpServer): void {
  server.registerResource(
    'workspace-instructions',
    'inkmind://instructions/workspace',
    { title: '工作空间 AGENTS.md', description: '全局工作空间指令（所有小说共用）', mimeType: 'text/markdown' },
    async (uri) => {
      const root = await workspaceRoot()
      const path = join(root, C().paths.workspaceInstructionsFile)
      return text(uri.toString(), await readFileText(path), 'text/markdown')
    },
  )

  server.registerResource(
    'format-overview',
    'inkmind://formats',
    { title: '格式规范总览', description: '全部可创建格式的规范与创建位置', mimeType: 'application/json' },
    async (uri) => {
      const root = await workspaceRoot()
      return text(uri.toString(), JSON.stringify({ kinds: formatSpecKinds, specs: formatSpecKinds.map(kind => formatSpec(kind, { novelPath: root })) }, null, 2), 'application/json')
    },
  )

  server.registerResource(
    'format-spec',
    new ResourceTemplate('inkmind://formats/{kind}', {
      list: async () => {
        const root = await workspaceRoot()
        return {
          resources: formatSpecKinds.map(kind => ({
            uri: `inkmind://formats/${kind}`,
            name: kind,
            description: formatSpec(kind, { novelPath: root }).title,
            mimeType: 'application/json',
          })),
        }
      },
    }),
    { title: '单个格式规范', description: '按 kind 返回 schema/example/目标目录/校验方式', mimeType: 'application/json' },
    async (uri, variables) => {
      const kind = String(variables.kind ?? '')
      if (!formatSpecKinds.includes(kind as FormatSpecKind)) throw new Error(`未知格式：${kind}`)
      const root = await workspaceRoot()
      return text(uri.toString(), JSON.stringify(formatSpec(kind as FormatSpecKind, { novelPath: root }), null, 2), 'application/json')
    },
  )

  server.registerResource(
    'novel-instructions',
    new ResourceTemplate('inkmind://novels/{novelId}/instructions', {
      list: async () => ({ resources: [] }),
    }),
    { title: '小说 AGENTS.md', description: '指定小说的项目级指令', mimeType: 'text/markdown' },
    async (uri, variables) => {
      const context = await resolveNovelContext(String(variables.novelId ?? ''))
      return text(uri.toString(), await readFileText(context.projectInstructionsPath), 'text/markdown')
    },
  )

  server.registerResource(
    'novel-layout',
    new ResourceTemplate('inkmind://novels/{novelId}/layout', {
      list: async () => ({ resources: [] }),
    }),
    { title: '小说布局', description: '指定小说的目录、AGENTS.md、下一章章号与写作参数', mimeType: 'application/json' },
    async (uri, variables) => {
      const context = await resolveNovelContext(String(variables.novelId ?? ''))
      return text(uri.toString(), JSON.stringify(await novelLayout(context), null, 2), 'application/json')
    },
  )
}
