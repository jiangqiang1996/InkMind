// 对外 MCP 的参数规格 → zod 形转换（mcp-server/tools）单测：
// 转换是薄壳（能力本体在 workspace-tools/capabilities.ts），此处钉住各类规格的 zod 形态：
// string / number / integer / boolean / enum / array / object / oneOf（未知），
// 以及「必填 vs 可选」的属性映射（required:true → 可选 .optional()）。
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

import { zodShapeOf } from '../../../src/main/mcp-server/schema.js'

describe('能力参数规格 → zod', () => {
  it('标量类型各转其对应 zod 节点', () => {
    const shape = zodShapeOf({
      s: { type: 'string', required: true },
      n: { type: 'number', required: true },
      i: { type: 'integer', required: true },
      b: { type: 'boolean', required: true },
    } as never)
    expect(shape.s?.safeParse('x').success).toBe(true)
    expect(shape.s?.safeParse(1).success).toBe(false)
    expect(shape.n?.safeParse(1.5).success).toBe(true)
    expect(shape.i?.safeParse(1.5).success).toBe(false)
    expect(shape.i?.safeParse(2).success).toBe(true)
    expect(shape.b?.safeParse(true).success).toBe(true)
    expect(shape.b?.safeParse('true').success).toBe(false)
  })

  it('enum 规格转 zod.enum（只认列出的取值）', () => {
    const shape = zodShapeOf({ mode: { type: 'string', enum: ['all', 'missing'], required: true } } as never)
    expect(shape.mode?.safeParse('all').success).toBe(true)
    expect(shape.mode?.safeParse('other').success).toBe(false)
  })

  it('array / object 规格递归转换', () => {
    const shape = zodShapeOf({
      list: { type: 'array', items: { type: 'string', required: true }, required: true },
      obj: { type: 'object', properties: { a: { type: 'string', required: true } }, required: true },
    } as never)
    expect(shape.list?.safeParse(['a']).success).toBe(true)
    expect(shape.list?.safeParse([1]).success).toBe(false)
    expect(shape.obj?.safeParse({ a: 'x' }).success).toBe(true)
    expect(shape.obj?.safeParse({}).success).toBe(false)
  })

  it('oneOf 变体无 type 字段 → 未知节点（不臆造联合类型）', () => {
    const shape = zodShapeOf({ u: { oneOf: [{ type: 'string', required: true }], required: true } } as never)
    expect(shape.u?.safeParse('anything').success).toBe(true)
    expect(shape.u?.safeParse(42).success).toBe(true)
  })

  it('required:false 的属性为可选（缺省不校验）', () => {
    const shape = zodShapeOf({
      need: { type: 'string', required: true },
      opt: { type: 'string', required: false },
    } as never)
    expect(shape.need?.safeParse(undefined).success).toBe(false)
    expect(shape.opt?.safeParse(undefined).success).toBe(true)
  })

  it('无 items 的数组退化为未知元素', () => {
    const shape = zodShapeOf({ any: { type: 'array', required: true } } as never)
    expect(shape.any?.safeParse([1, 'x']).success).toBe(true)
  })

  it('zod 节点类型可判定（转换产物是 zod 实例）', () => {
    const shape = zodShapeOf({ s: { type: 'string', required: true } } as never)
    expect(shape.s instanceof z.ZodType).toBe(true)
  })
})
