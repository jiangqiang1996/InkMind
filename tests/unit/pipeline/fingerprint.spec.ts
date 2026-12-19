// 单元指纹：稳定序列化、构成项与变更传播
import { describe, expect, it, vi } from 'vitest'
import { planFingerprintOf, hashJson, hashString, stableStringify } from '../../../src/shared/pipeline/fingerprint.js'

const base = {
  goal: '写正文',
  agentId: 'writer',
  checks: [{ kind: 'word-count', min: 2000, max: 4000 }],
  inputs: [{ path: '章纲/0001-开端.md', hash: 'aaa' }],
}

describe('hashString', () => {
  it('同输入恒同输出，不同输入不同输出', () => {
    expect(hashString('abc')).toBe(hashString('abc'))
    expect(hashString('abc')).not.toBe(hashString('abd'))
  })

  it('输出定长 16 位十六进制', () => {
    expect(hashString('')).toMatch(/^[0-9a-f]{16}$/)
    expect(hashString('一段很长的中文内容'.repeat(20))).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('stableStringify', () => {
  it('键序不同得到同一字符串（同一语义不因书写顺序变指纹）', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }))
  })

  it('数组保序', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]))
  })

  it('undefined 归 null（键直接省略）、函数与非有限数字归 null', () => {
    expect(stableStringify(undefined)).toBe('null')
    // 对象里的 undefined 字段不参与序列化（与 JSON 同形）
    expect(stableStringify({ a: undefined })).toBe('{}')
    expect(stableStringify({ a: null })).toBe('{"a":null}')
    expect(stableStringify(Number.NaN)).toBe('null')
    expect(stableStringify(() => 1)).toBe('null')
  })

  it('hashJson 走稳定序列化', () => {
    expect(hashJson({ b: 1, a: 2 })).toBe(hashJson({ a: 2, b: 1 }))
  })
})

describe('planFingerprintOf', () => {
  it('同一构成项得到同一指纹', () => {
    expect(planFingerprintOf(base)).toBe(planFingerprintOf({ ...base }))
  })

  it('目标变更 → 指纹变', () => {
    expect(planFingerprintOf(base)).not.toBe(planFingerprintOf({ ...base, goal: '写正文（改）' }))
  })

  it('运行时任务输入进指纹：目标不含 {{input}} 时改输入也要重跑', () => {
    expect(planFingerprintOf({ ...base, runtimeInput: '按这个方向写' }))
      .not.toBe(planFingerprintOf(base))
    expect(planFingerprintOf({ ...base, runtimeInput: '按这个方向写' }))
      .not.toBe(planFingerprintOf({ ...base, runtimeInput: '换个方向' }))
  })

  it('目标正文任一字符变化 → 指纹变（同提示词去重的判据就是这条指纹）', () => {
    const original = '写本章正文，保持既有设定不变'
    const mutated = [...original]
    // 只改一个标点：语义等价到肉眼难辨，指纹必须变
    mutated[8] = '，'
    expect(planFingerprintOf({ ...base, goal: original }))
      .not.toBe(planFingerprintOf({ ...base, goal: mutated.join('') }))
    // 末尾多一个空格同样算变
    expect(planFingerprintOf({ ...base, goal: original }))
      .not.toBe(planFingerprintOf({ ...base, goal: `${original} ` }))
    // 空目标与原目标也不同
    expect(planFingerprintOf({ ...base, goal: '' }))
      .not.toBe(planFingerprintOf({ ...base, goal: original }))
  })

  it('代理绑定变更 → 指纹变（能力集变了）', () => {
    expect(planFingerprintOf(base)).not.toBe(planFingerprintOf({ ...base, agentId: 'consistency' }))
  })

  it('判定项变更 → 指纹变（门禁口径变了）', () => {
    expect(planFingerprintOf(base)).not.toBe(planFingerprintOf({ ...base, checks: [{ kind: 'word-count', min: 2500, max: 4000 }] }))
  })

  it('声明输入内容变更 → 指纹变（上游产物一改，下游标 stale）', () => {
    expect(planFingerprintOf(base)).not.toBe(planFingerprintOf({ ...base, inputs: [{ path: '章纲/0001-开端.md', hash: 'bbb' }] }))
  })

  it('输入路径变更 → 指纹变（输入重命名即视为变更）', () => {
    expect(planFingerprintOf(base)).not.toBe(planFingerprintOf({ ...base, inputs: [{ path: '章纲/0002-开端.md', hash: 'aaa' }] }))
  })

  it('判定项顺序无关（checks 先稳定序列化再排序）', () => {
    const reordered = { ...base, checks: [{ kind: 'file-exists', path: 'a.md' }, ...base.checks] }
    const same = { ...base, checks: [...base.checks, { kind: 'file-exists', path: 'a.md' }] }
    expect(planFingerprintOf(reordered)).toBe(planFingerprintOf(same))
  })

  it('判定项排序使用确定性码元序，不依赖 localeCompare', () => {
    const checks = [{ label: 'a' }, { label: 'B' }, { label: '中' }]
    const sorted = [{ label: 'B' }, { label: 'a' }, { label: '中' }]
    expect(planFingerprintOf({ ...base, checks })).toBe(hashJson({
      v: 1,
      goal: base.goal,
      agentId: base.agentId,
      checks: sorted,
      inputs: base.inputs.map(item => `${item.path}#${item.hash}`),
    }))
    const spy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(() => {
      throw new Error('planFingerprintOf 不得依赖 localeCompare')
    })
    try {
      expect(() => planFingerprintOf({ ...base, checks })).not.toThrow()
    } finally {
      spy.mockRestore()
    }
  })

  it('输入顺序无关（指纹输入按 path#hash 排序）', () => {
    const one = { ...base, inputs: [{ path: 'a.md', hash: 'x' }, { path: 'b.md', hash: 'y' }] }
    const two = { ...base, inputs: [{ path: 'b.md', hash: 'y' }, { path: 'a.md', hash: 'x' }] }
    expect(planFingerprintOf(one)).toBe(planFingerprintOf(two))
  })
})