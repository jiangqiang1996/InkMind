/**
 * 代理采样温度跨进程纯逻辑（src/shared/model-temperature.ts）单元测试
 *
 * 钉住三条硬契约：
 * 1. 未设置 = 不注入（请求配置里不出现 temperature 键）；
 * 2. 取消设置必须把已存在的旧温度摘掉（resume 的种子配置来自上一轮持久化请求头）；
 * 3. 归一只认有限数 + 取值域（constants agents.temperature），其余一律按未设置。
 */
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config'
import { applyRequestTemperature, clampTemperatureForApi, normalizeAgentTemperature, temperatureRangeForApi } from '../../../src/shared/model-temperature'

describe('normalizeAgentTemperature', () => {
  it('取值域内的有限数原样返回', () => {
    const { min, max } = C().agents.temperature
    for (const value of [min, 0, 0.7, 1, max]) {
      expect(normalizeAgentTemperature(value)).toBe(value)
    }
  })

  it('未设置的各种形态一律归一到 undefined', () => {
    for (const value of [undefined, null, '', '0.7', Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      expect(normalizeAgentTemperature(value)).toBeUndefined()
    }
  })

  it('越界值按未设置处理（配置被手工改坏不得放行到请求上）', () => {
    const { min, max } = C().agents.temperature
    expect(normalizeAgentTemperature(min - 0.01)).toBeUndefined()
    expect(normalizeAgentTemperature(max + 0.01)).toBeUndefined()
    expect(normalizeAgentTemperature(-1)).toBeUndefined()
    expect(normalizeAgentTemperature(100)).toBeUndefined()
  })

  it('取值域真源是 constants（min < max 且 step > 0，面板与装配同读这一处）', () => {
    const { min, max, step } = C().agents.temperature
    expect(min).toBeLessThan(max)
    expect(step).toBeGreaterThan(0)
    expect(min).toBe(0)
    expect(max).toBe(2)
  })
})

describe('temperatureRangeForApi / clampTemperatureForApi', () => {
  it('未声明的协议沿用全局取值域（api 未知同口径）', () => {
    const { min, max, step } = C().agents.temperature
    expect(temperatureRangeForApi(undefined)).toEqual({ min, max, step })
    expect(temperatureRangeForApi('openai-completions')).toEqual({ min, max, step })
    expect(temperatureRangeForApi('no-such-api')).toEqual({ min, max, step })
  })

  it('Anthropic 协议上限为 1（上游硬约束，范围真源 constants maxByApi）', () => {
    expect(temperatureRangeForApi('anthropic-messages').max).toBe(1)
    expect(temperatureRangeForApi('anthropic-messages').min).toBe(C().agents.temperature.min)
  })

  it('越界按协议上限钳制，未设置保持未设置', () => {
    expect(clampTemperatureForApi(1.5, 'anthropic-messages')).toBe(1)
    expect(clampTemperatureForApi(0.7, 'anthropic-messages')).toBe(0.7)
    expect(clampTemperatureForApi(1.5, 'openai-completions')).toBe(1.5)
    expect(clampTemperatureForApi(undefined, 'anthropic-messages')).toBeUndefined()
  })
})

describe('applyRequestTemperature', () => {
  const config = { provider: 'p1', model: 'm1', reasoningEffort: 'high', maxTokens: 4096 }

  it('设置后注入该字段，其余字段原样保留', () => {
    const next = applyRequestTemperature(config, 0.7)
    expect(next).toEqual({ provider: 'p1', model: 'm1', reasoningEffort: 'high', maxTokens: 4096, temperature: 0.7 })
  })

  it('未设置时删除已存在的 temperature 键（原样返回会让取消的设置借种子复活）', () => {
    const withOld = { ...config, temperature: 1.4 }
    const next = applyRequestTemperature(withOld, undefined)
    expect('temperature' in next).toBe(false)
    expect(next).toEqual(config)
  })

  it('原本就没有该键时未设置是无操作', () => {
    const next = applyRequestTemperature(config, undefined)
    expect('temperature' in next).toBe(false)
    expect(next).toEqual(config)
  })

  it('不修改入参对象（请求配置在 dsh 侧是冻结对象）', () => {
    const input = { ...config, temperature: 0.2 }
    applyRequestTemperature(input, 0.9)
    expect(input.temperature).toBe(0.2)
  })
})
