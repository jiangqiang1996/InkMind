// MCP 工具注册的公共薄层（内部模式与外部驱动模式共用）：
// - 能力参数规格 → zod raw shape（官方 MCP SDK 的 inputSchema 形态）；
// - 能力回执 → MCP 文本（结构化 JSON，按模式上限截断）；
// - 统一错误出口（含带结构化载荷的 ToolCallError）。
//
// 能力语义、校验与落盘一律在各自能力清单里；本文件只做协议适配，不复制业务逻辑。
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { describeError } from '../../shared/error-text.js'
import type { ToolCapability } from '../workspace-tools/capability-types.js'
import { capabilityResultText } from '../workspace-tools/result-text.js'
export { capabilityResultText } from '../workspace-tools/result-text.js'

/** 结构化工具错误：payload 会以 JSON 文本回给外部模型（如 NOVEL_REQUIRED 的可选小说列表） */
export class ToolCallError extends Error {
  constructor(message: string, readonly payload?: unknown) {
    super(message)
    this.name = 'ToolCallError'
  }
}

function respond(data: unknown, limit: number): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: capabilityResultText(data, limit) }] }
}

function fail(reason: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: reason }], isError: true }
}

/**
 * 能力参数规格 → zod（官方 MCP SDK 的 inputSchema 形态）。
 * 规格真源在能力清单（dsh ParameterSchemaSpec 形），这里只做形转换，不另写一份 schema。
 */
function zodOf(spec: ValueSchemaSpec): z.ZodType {
  // oneOf 变体没有 type 字段：先把它摘出去（能力清单用不到联合类型）
  if ('oneOf' in spec) return z.unknown()
  let node: z.ZodType
  switch (spec.type) {
    case 'string':
      node = spec.enum
        ? z.enum(spec.enum as [string, ...string[]])
        : z.string()
      break
    case 'number':
      node = z.number()
      break
    case 'integer':
      node = z.number().int()
      break
    case 'boolean':
      node = z.boolean()
      break
    case 'array':
      node = z.array(spec.items ? zodOf(spec.items) : z.unknown())
      break
    case 'object': {
      const shape: Record<string, z.ZodType> = {}
      for (const [key, prop] of Object.entries(spec.properties ?? {})) {
        const inner = zodOf(prop)
        shape[key] = prop.required ? inner : inner.optional()
      }
      node = spec.additionalProperties ? z.object(shape).passthrough() : z.object(shape).strict()
      break
    }
    default:
      node = z.unknown()
      break
  }
  return spec.description ? node.describe(spec.description) : node
}

/** 参数规格 → zod raw shape（MCP 的 inputSchema 形态） */
export function zodShapeOf(parameters: ParameterSchemaSpec): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {}
  for (const [key, spec] of Object.entries(parameters)) {
    const inner = zodOf(spec)
    // 顶层逐属性的 `required: true` 标注 → zod 的必填属性；未标注即可选
    shape[key] = spec.required ? inner : inner.optional()
  }
  return shape
}

/** 注册一组能力（内部模式与外部模式共用；上限由调用方按模式传入） */
export function registerCapabilityTools(
  server: McpServer,
  capabilities: readonly ToolCapability[],
  limit: number,
): void {
  for (const capability of capabilities) {
    server.registerTool(capability.name, {
      title: capability.title,
      description: capability.description,
      // 未知字段必须拒绝，不能被 SDK 静默剥离后把限定范围扩大为全量运行。
      inputSchema: z.object(zodShapeOf(capability.parameters)).strict(),
    }, async (args) => {
      try {
        return respond(await capability.run(args as Record<string, unknown>), limit)
      } catch (error) {
        if (error instanceof ToolCallError && error.payload !== undefined) {
          return fail(typeof error.payload === 'string' ? error.payload : JSON.stringify(error.payload, null, 2))
        }
        return fail(describeError(error))
      }
    })
  }
}
