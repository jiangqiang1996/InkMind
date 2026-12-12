import { describe, expect, it } from 'vitest'
import { createDefaultPersona } from '../../../src/shared/agent-persona'

describe('createDefaultPersona', () => {
  it('产出官方 persona 四字段缺省值，且每次返回新对象', () => {
    const first = createDefaultPersona()
    expect(first).toEqual({ prefix: '', suffix: '', complete: false, includeRuntimeContext: true })
    const second = createDefaultPersona()
    expect(second).not.toBe(first)
    first.prefix = '改动'
    expect(second.prefix).toBe('')
  })
})
