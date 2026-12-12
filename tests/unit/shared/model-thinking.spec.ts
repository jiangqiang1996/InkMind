/**
 * 精确思考档位单测（@shared/model-thinking）：能力推导 + 偏好归一 + 钳制 + 「能力 × 偏好 → 请求档位」真值表。
 *
 * 背景：档位能力是**目录事实**（pi-ai thinkingLevelMap / 适配器能力表派生，逐模型不同），
 * 用户选择是**偏好**（会话 > 模型 > 绑定 > 目录默认）。dsh-llm 会以
 * UNSUPPORTED_REASONING_EFFORT 拒绝一切未 advertised 的档位（含 off），故真值表的硬约束是
 * 「永不发明档位」：能力不可知不注入、指定档漂移钳制并回报、要关闭而无关闭档则不注入。
 */
import { describe, it, expect } from 'vitest'
import {
  THINKING_AUTO,
  clampThinkingLevel,
  normalizeThinkingPreference,
  resolveThinkingLevel,
  thinkingCapabilityOf,
} from '@shared/model-thinking'

describe('thinkingCapabilityOf（能力事实推导）', () => {
  it('档位表按键升序展开（目录派生表的 wire 拼写不影响档位集合）', () => {
    expect(thinkingCapabilityOf({ reasoningEfforts: { high: 'high', off: 'none', low: 'low' } })?.levels)
      .toEqual(['off', 'low', 'high'])
  })

  it('目录派生表里的 null 值已在派生侧剔除（不在本函数二次解释）', () => {
    expect(thinkingCapabilityOf({ reasoningEfforts: { off: null, minimal: null, low: 'low', high: 'high' } })?.levels)
      .toEqual(['off', 'low', 'high'])
  })

  it('仅含 off 的表（声明思考却无任何思考档）保留为只能关闭', () => {
    expect(thinkingCapabilityOf({ reasoningEfforts: { off: null } })?.levels).toEqual(['off'])
  })

  it('无表/非法表/仅未知键 → 能力不可知（UI 只给默认，装配不注入）', () => {
    expect(thinkingCapabilityOf(undefined)).toBeUndefined()
    expect(thinkingCapabilityOf({})).toBeUndefined()
    expect(thinkingCapabilityOf({ reasoningEfforts: null })).toBeUndefined()
    expect(thinkingCapabilityOf({ reasoningEfforts: [] })).toBeUndefined()
    expect(thinkingCapabilityOf({ reasoningEfforts: 'high' })).toBeUndefined()
    expect(thinkingCapabilityOf({ reasoningEfforts: { turbo: 'turbo' } })).toBeUndefined()
  })
})

describe('normalizeThinkingPreference（偏好归一）', () => {
  it('词表成员与 auto 原样保留', () => {
    expect(normalizeThinkingPreference('auto')).toBe('auto')
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(normalizeThinkingPreference(level)).toBe(level)
    }
  })

  it('非法/未知取值归 auto（手工改坏的偏好不得变成未知档位）', () => {
    expect(normalizeThinkingPreference(undefined)).toBe(THINKING_AUTO)
    expect(normalizeThinkingPreference(null)).toBe(THINKING_AUTO)
    expect(normalizeThinkingPreference('turbo')).toBe(THINKING_AUTO)
    expect(normalizeThinkingPreference(7)).toBe(THINKING_AUTO)
    expect(normalizeThinkingPreference(true)).toBe(THINKING_AUTO)
  })
})

describe('clampThinkingLevel（pi-ai clampThinkingLevel 同语义）', () => {
  const levels = ['off', 'low', 'high']

  it('命中即原样', () => {
    expect(clampThinkingLevel(levels, 'high')).toBe('high')
  })

  it('偏高 → 就近取更高一档；偏低 → 就近取更低一档', () => {
    expect(clampThinkingLevel(levels, 'medium')).toBe('high')
    expect(clampThinkingLevel(levels, 'minimal')).toBe('low')
  })

  it('请求档高于全部可用 → 就近取最高可用档；未知档名 / 空集合 → undefined（不注入）', () => {
    expect(clampThinkingLevel(levels, 'max')).toBe('high')
    // 未知档名不注入（沿供应商默认）：落到 levels[0] 会在其恰为 'off' 时静默关思考
    expect(clampThinkingLevel(levels, 'turbo')).toBeUndefined()
    expect(clampThinkingLevel([], 'high')).toBeUndefined()
  })

  it('只有 off 可用时，任何思考档都钳到 off（唯一可发档位）', () => {
    expect(clampThinkingLevel(['off'], 'max')).toBe('off')
  })
})

describe('resolveThinkingLevel 真值表', () => {
  const levels = ['off', 'low', 'medium', 'high']

  it('默认：目录默认档（非 off 且可用）优先', () => {
    expect(resolveThinkingLevel({ levels, defaultEffort: 'medium' })).toEqual({ effort: 'medium', source: 'catalog' })
  })

  it('默认：默认档为 off 或不可用时回落最低可用档（成本可控，不吃最贵档）', () => {
    expect(resolveThinkingLevel({ levels, defaultEffort: 'off' }).effort).toBe('low')
    expect(resolveThinkingLevel({ levels, defaultEffort: 'max' }).effort).toBe('low')
    expect(resolveThinkingLevel({ levels }).effort).toBe('low')
  })

  it('指定档命中 → 原样注入，来源标记为该级', () => {
    expect(resolveThinkingLevel({ levels, sessionPreference: 'high' })).toEqual({ effort: 'high', source: 'session' })
    expect(resolveThinkingLevel({ levels, modelPreference: 'medium' })).toEqual({ effort: 'medium', source: 'model' })
    expect(resolveThinkingLevel({ levels, bindingPreference: 'low' })).toEqual({ effort: 'low', source: 'binding' })
  })

  it('偏好优先级：会话 > 模型 > 绑定 > 目录默认', () => {
    const all = { levels, sessionPreference: 'high', modelPreference: 'medium', bindingPreference: 'low', defaultEffort: 'low' }
    expect(resolveThinkingLevel(all).effort).toBe('high')
    expect(resolveThinkingLevel({ ...all, sessionPreference: undefined }).effort).toBe('medium')
    expect(resolveThinkingLevel({ ...all, sessionPreference: undefined, modelPreference: undefined }).effort).toBe('low')
  })

  it('所选档目录已不支持 → 钳到最近可用档并回报原值（钳制方向同 pi-ai：先取更高档）', () => {
    expect(resolveThinkingLevel({ levels, sessionPreference: 'max' }))
      .toEqual({ effort: 'high', source: 'session', degradedFrom: 'max' })
    expect(resolveThinkingLevel({ levels, bindingPreference: 'minimal' }))
      .toEqual({ effort: 'low', source: 'binding', degradedFrom: 'minimal' })
    expect(resolveThinkingLevel({ levels: ['off', 'max'], modelPreference: 'xhigh' }))
      .toEqual({ effort: 'max', source: 'model', degradedFrom: 'xhigh' })
  })

  it('不思考：有关闭档才注入 off', () => {
    expect(resolveThinkingLevel({ levels, sessionPreference: 'off' })).toEqual({ effort: 'off', source: 'session' })
  })

  it('不思考：无关闭档则不注入并回报无法关闭（发 off 会被 dsh-llm 拒整轮）', () => {
    expect(resolveThinkingLevel({ levels: ['high'], sessionPreference: 'off' }))
      .toEqual({ source: 'session', cannotDisable: true })
  })

  it('能力不可知：任何思考档都不注入；要关闭等价于不注入', () => {
    expect(resolveThinkingLevel({ levels: undefined, sessionPreference: 'high' })).toEqual({ source: 'session' })
    expect(resolveThinkingLevel({ levels: undefined, bindingPreference: 'off' }))
      .toEqual({ source: 'binding', cannotDisable: true })
    expect(resolveThinkingLevel({})).toEqual({ source: 'catalog' })
  })

  it('只有 off 可用（声明思考却无思考档）：默认不注入，指定关闭可注入', () => {
    expect(resolveThinkingLevel({ levels: ['off'] }).effort).toBeUndefined()
    expect(resolveThinkingLevel({ levels: ['off'], sessionPreference: 'off' }).effort).toBe('off')
  })

  it('非法偏好按 auto 处理（不发明未知档位）', () => {
    expect(resolveThinkingLevel({ levels, sessionPreference: 'turbo' }).effort).toBe('low')
  })
})
