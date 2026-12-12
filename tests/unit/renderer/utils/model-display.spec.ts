/**
 * 模型 ID 展示归一化单测（src/renderer/utils/model-display.ts）
 *
 * 背景：完整引用恒为 `<providerId>:<modelId>`，解析端一律按**首个冒号**切分，
 * 因此模型段可以自带冒号（网关模型名常见形态）。展示层剥前缀的判据只有一条：
 * 剥完不得为空——前缀匹配本身不足以区分「真前缀」与「模型段恰好同名前缀」。
 */
import { describe, it, expect } from 'vitest'
import { displayModelId } from '../../../../src/renderer/utils/model-display'

describe('displayModelId', () => {
  it('剥掉真正的 providerId 前缀', () => {
    expect(displayModelId('p1', 'p1:gpt-4')).toBe('gpt-4')
    expect(displayModelId('p1', 'p1:m1')).toBe('m1')
  })

  it('模型段含冒号时只剥一层前缀，内部冒号原样保留', () => {
    // 真机报障形态：发现接口返回 `<providerId>:commandcode/.../flint-v1.0:free`
    expect(displayModelId('magpie', 'magpie:commandcode/recursive/flint-v1.0:free'))
      .toBe('commandcode/recursive/flint-v1.0:free')
    expect(displayModelId('magpie', 'magpie:vendor/x-v1.0:free:beta'))
      .toBe('vendor/x-v1.0:free:beta')
  })

  it('模型段恰好以同名 providerId 开头时也只剥一层', () => {
    // provider 叫 p，模型叫 `p:x:free` → 完整引用 `p:p:x:free`，
    // 剥一层后仍以 `p:` 开头，但那是模型段的一部分，不得继续剥
    expect(displayModelId('p', 'p:p:x:free')).toBe('p:x:free')
  })

  it('无前缀时原样返回', () => {
    expect(displayModelId('p1', 'gpt-4')).toBe('gpt-4')
    expect(displayModelId('p1', 'other:gpt-4')).toBe('other:gpt-4')
    expect(displayModelId('p1', 'commandcode/x:free')).toBe('commandcode/x:free')
  })

  it('剥完为空的半截形态原样返回（交给上层报「请输入模型 ID」）', () => {
    expect(displayModelId('p1', 'p1:')).toBe('p1:')
    expect(displayModelId('p1', '')).toBe('')
  })

  it('前缀按完整 providerId 比对，不做子串匹配', () => {
    // `p10:m` 不应被 provider `p1` 吃到首字符
    expect(displayModelId('p1', 'p10:m1')).toBe('p10:m1')
  })

  it('展示后再拼回完整引用可还原原名（提交路径的实际做法）', () => {
    // ProviderCard 提交：modelId 存展示形态，再拼 `${provider.id}:${展示形态}`
    const providerId = 'magpie'
    const original = 'magpie:commandcode/recursive/flint-v1.0:free'
    const shown = displayModelId(providerId, original)
    expect(`${providerId}:${shown}`).toBe(original)
  })
})
