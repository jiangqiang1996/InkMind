/**
 * read 工具 limit 钳制单测：
 * - clampReadLimitArgs：超限正整数钳到上限；非对象/数组/非整数/非正数/未超限原样返回
 * - wrapReadToolLimit：execute / output.render / presentCall 三入口同步钳制，且重复包装幂等
 * - installReadToolLimitClamp：立即包装已注册 read、订阅 tools/change 跟踪后注册，缺服务时安全降级
 */
import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { C } from '../../../src/shared/app-config.js'
import { clampReadLimitArgs, installReadToolLimitClamp, wrapReadToolLimit } from '../../../src/main/agent/read-limit.js'

function makeReadTool(options: { withPresentCall?: boolean } = {}): {
  tool: ToolDefinition
  execute: ReturnType<typeof vi.fn>
  render: ReturnType<typeof vi.fn>
  presentCall: ReturnType<typeof vi.fn> | undefined
} {
  const execute = vi.fn(async () => ({}))
  const render = vi.fn(() => [])
  const presentCall = options.withPresentCall === false ? undefined : vi.fn(() => undefined)
  const tool = {
    name: 'read',
    description: 'Read a file',
    parameters: {},
    output: { schema: {}, render },
    execute,
    ...(presentCall ? { presentCall } : {}),
  } as unknown as ToolDefinition
  return { tool, execute, render, presentCall }
}

describe('clampReadLimitArgs', () => {
  it('超限正整数 limit 钳到上限且不修改原参数对象', () => {
    const input = { file_path: 'a.txt', offset: 1, limit: 5000 }
    const output = clampReadLimitArgs(input, 2000)
    expect(output).toEqual({ file_path: 'a.txt', offset: 1, limit: 2000 })
    expect(output).not.toBe(input)
    expect(input.limit).toBe(5000)
  })

  it('未超限或非正整数/非数字 limit 原样返回', () => {
    expect(clampReadLimitArgs({ limit: 2000 }, 2000)).toEqual({ limit: 2000 })
    expect(clampReadLimitArgs({ limit: 100 }, 2000)).toEqual({ limit: 100 })
    expect(clampReadLimitArgs({ limit: 2000.5 }, 2000)).toEqual({ limit: 2000.5 })
    expect(clampReadLimitArgs({ limit: 0 }, 2000)).toEqual({ limit: 0 })
    expect(clampReadLimitArgs({ limit: Number.POSITIVE_INFINITY }, 2000)).toEqual({ limit: Number.POSITIVE_INFINITY })
    expect(clampReadLimitArgs({ limit: '5000' }, 2000)).toEqual({ limit: '5000' })
  })

  it('非对象参数（null/原始值/数组）原样返回', () => {
    expect(clampReadLimitArgs(null, 2000)).toBeNull()
    expect(clampReadLimitArgs('read', 2000)).toBe('read')
    expect(clampReadLimitArgs([5000], 2000)).toEqual([5000])
  })
})

describe('wrapReadToolLimit', () => {
  it('execute / output.render / presentCall 均收到钳制后的 limit', async () => {
    const { tool, execute, render, presentCall } = makeReadTool()
    const wrapped = wrapReadToolLimit(tool, 2000)
    expect(wrapped).toBe(tool)
    await tool.execute({ file_path: 'a.txt', limit: 9000 }, {} as never)
    expect(execute).toHaveBeenCalledWith({ file_path: 'a.txt', limit: 2000 }, expect.anything())
    tool.output.render({ file_path: 'a.txt', limit: 9000 }, {})
    expect(render).toHaveBeenCalledWith({ file_path: 'a.txt', limit: 2000 }, {})
    tool.presentCall?.({ file_path: 'a.txt', limit: 9000 })
    expect(presentCall).toHaveBeenCalledWith({ file_path: 'a.txt', limit: 2000 })
  })

  it('无 presentCall 的定义只包装 execute/render', async () => {
    const { tool, execute, render } = makeReadTool({ withPresentCall: false })
    wrapReadToolLimit(tool, 1500)
    await tool.execute({ file_path: 'b.txt', limit: 3000 }, {} as never)
    tool.output.render({ file_path: 'b.txt', limit: 3000 }, {})
    expect(execute).toHaveBeenCalledWith({ file_path: 'b.txt', limit: 1500 }, expect.anything())
    expect(render).toHaveBeenCalledWith({ file_path: 'b.txt', limit: 1500 }, {})
    expect(tool.presentCall).toBeUndefined()
  })

  it('重复包装同一工具定义幂等（不叠加执行层）', async () => {
    const { tool, execute } = makeReadTool()
    wrapReadToolLimit(tool, 2000)
    const once = tool.execute
    expect(wrapReadToolLimit(tool, 1000)).toBe(tool)
    expect(tool.execute).toBe(once)
    await tool.execute({ limit: 5000 }, {} as never)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith({ limit: 2000 }, expect.anything())
  })
})

describe('installReadToolLimitClamp', () => {
  it('立即包装已注册的 read，并在 tools/change 后包装新注册的 read', async () => {
    const initial = makeReadTool()
    const late = makeReadTool()
    let current: ToolDefinition | undefined = initial.tool
    const listeners: Array<() => void> = []
    const get = vi.fn((name: string) => (name === 'read' ? current : undefined))
    const ctx = {
      get: vi.fn((name: string) => (name === 'tools' ? { get } : undefined)),
      on: vi.fn((_name: 'tools/change', listener: () => void) => {
        listeners.push(listener)
      }),
    }
    installReadToolLimitClamp(ctx)
    expect(ctx.get).toHaveBeenCalledWith('tools')
    expect(listeners).toHaveLength(1)
    await initial.tool.execute({ limit: 5000 }, {} as never)
    expect(initial.execute).toHaveBeenCalledWith({ limit: C().limits.readLimit }, expect.anything())

    current = late.tool
    listeners[0]()
    await late.tool.execute({ limit: 6000 }, {} as never)
    expect(late.execute).toHaveBeenCalledWith({ limit: C().limits.readLimit }, expect.anything())
  })

  it('tools 服务缺失、无 get 方法或 read 未注册时安全跳过', () => {
    const noService = { get: vi.fn(() => undefined), on: vi.fn() }
    expect(() => installReadToolLimitClamp(noService)).not.toThrow()
    const noGet = { get: vi.fn(() => ({})), on: vi.fn() }
    expect(() => installReadToolLimitClamp(noGet)).not.toThrow()
    const noRead = { get: vi.fn(() => ({ get: vi.fn(() => undefined) })), on: vi.fn() }
    expect(() => installReadToolLimitClamp(noRead)).not.toThrow()
  })
})
