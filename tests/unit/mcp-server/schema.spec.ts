/** MCP 公共注册层：回执截断、ToolCallError 结构化载荷、普通错误文本。 */
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { registerCapabilityTools, ToolCallError, zodShapeOf } from '../../../src/main/mcp-server/schema.js'
import { capabilityResultText } from '../../../src/main/workspace-tools/result-text.js'
import type { ToolCapability } from '../../../src/main/workspace-tools/capability-types.js'

interface Registered {
  name: string
  inputSchema: z.ZodType
  callback: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>
}

function fakeServer(): { server: never; registered: Registered[] } {
  const registered: Registered[] = []
  const server = {
    registerTool: (name: string, config: { inputSchema: z.ZodType }, callback: Registered['callback']) => {
      registered.push({ name, inputSchema: config.inputSchema, callback })
    },
  }
  return { server: server as never, registered }
}

function capability(name: string, run: ToolCapability['run']): ToolCapability {
  return {
    name,
    title: name,
    description: name,
    parameters: {},
    mutation: 'direct',
    run,
  }
}

describe('mcp-server/schema', () => {
  it('回执文本按上限结构化截断并标注原文长度，始终产出可解析 JSON', () => {
    expect(capabilityResultText({ ok: true }, 1000)).toContain('"ok": true')
    const truncated = capabilityResultText({ text: 'x'.repeat(100) }, 20)
    expect(truncated).toContain('已截断')
    expect(() => JSON.parse(truncated)).not.toThrow()
    expect(JSON.parse(truncated).truncated).toBe(true)
    const big = capabilityResultText(
      { absPath: 'C:/workspace/a.txt', content: '长文本'.repeat(20000), hits: Array.from({ length: 100 }, (_, i) => ({ absPath: `C:/workspace/${i}.txt` })) },
      400,
    )
    const parsed = JSON.parse(big) as { absPath: string; truncated: boolean }
    expect(parsed.truncated).toBe(true)
    expect(parsed.absPath).toBe('C:/workspace/a.txt')
  })

  it('未识别的类型退化为 unknown（不臆造 schema）', () => {
    const shape = zodShapeOf({ weird: { type: 'mystery' } as never })
    expect(shape.weird.safeParse({ any: true }).success).toBe(true)
  })

  it('顶层与嵌套未知字段 fail-closed，不能被静默剥离', () => {
    const { server, registered } = fakeServer()
    registerCapabilityTools(server, [{
      ...capability('strict', async () => ({})),
      parameters: {
        known: { type: 'string', required: true },
        nested: { type: 'object', properties: { value: { type: 'string', required: true } }, additionalProperties: false, required: true },
      },
    }], 1000)
    const schema = registered[0].inputSchema
    expect(schema.safeParse({ known: 'x', nested: { value: 'y' } }).success).toBe(true)
    expect(schema.safeParse({ known: 'x', nested: { value: 'y' }, limt: 3 }).success).toBe(false)
    expect(schema.safeParse({ known: 'x', nested: { value: 'y', limt: 3 } }).success).toBe(false)
  })

  it('注册能力：成功回执、结构化 ToolCallError、普通错误三条出口', async () => {
    const { server, registered } = fakeServer()
    registerCapabilityTools(server, [
      capability('ok', async () => ({ value: 1 })),
      capability('structured', async () => {
        throw new ToolCallError('需要小说', { code: 'NOVEL_REQUIRED', novels: [] })
      }),
      capability('string-error', async () => {
        throw new ToolCallError('字符串载荷', 'plain')
      }),
      capability('plain-error', async () => {
        throw new Error('普通失败')
      }),
    ], 1000)

    expect(registered.map(item => item.name)).toEqual(['ok', 'structured', 'string-error', 'plain-error'])
    const ok = await registered[0].callback({})
    expect(ok.content[0].text).toContain('"value": 1')
    const structured = await registered[1].callback({})
    expect(structured.isError).toBe(true)
    expect(JSON.parse(structured.content[0].text)).toEqual({ code: 'NOVEL_REQUIRED', novels: [] })
    const stringError = await registered[2].callback({})
    expect(stringError.content[0].text).toBe('plain')
    const plain = await registered[3].callback({})
    expect(plain.isError).toBe(true)
    expect(plain.content[0].text).toContain('普通失败')
  })
})
