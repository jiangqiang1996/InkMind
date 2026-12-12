// 供应商闸：按供应商分槽的并发档、限流退避、成功回升
//
// 同一本小说内多个单元可能并发打同一个 provider。闸按 providerId 各自记并发档：
// 起始取下限（保守），连续成功逐档回升，命中限流立即降档并进退避窗口。
import { describe, expect, it } from 'vitest'
import { ProviderGate, looksRateLimited } from '../../../src/main/pipeline/provider-gate.js'
import { C } from '../../../src/shared/app-config.js'

const CONFIG = C().pipeline.providerGate

const gate = (): ProviderGate => new ProviderGate({ ...CONFIG })

describe('looksRateLimited', () => {
  const markers = CONFIG.rateLimitMarkers

  it('命中任一标记即判限流（大小写不敏感）', () => {
    for (const marker of markers) {
      expect(looksRateLimited(`上游返回：${marker}`, markers)).toBe(true)
      expect(looksRateLimited(marker.toUpperCase(), markers)).toBe(true)
    }
  })

  it('无标记即不判限流', () => {
    expect(looksRateLimited('本轮正常完成', markers)).toBe(false)
    expect(looksRateLimited('', markers)).toBe(false)
  })

  it('标记表为空时恒不判限流（不因配置缺失误熔断）', () => {
    expect(looksRateLimited('429 too many requests', [])).toBe(false)
  })

  it('数字状态码按 token 边界匹配，1429/4290 与文件名中的 429 不误伤', () => {
    expect(looksRateLimited('HTTP 429 too many requests', ['429'])).toBe(true)
    expect(looksRateLimited('HTTP 1429 / 4290', ['429'])).toBe(false)
    expect(looksRateLimited('产物 正文/429-开端.txt 硬门禁失败', ['429'])).toBe(false)
  })

  it('标记按子串匹配（错误文本常夹杂其它信息）', () => {
    expect(looksRateLimited('Error: rate limit exceeded, retry after 30s', ['rate limit'])).toBe(true)
  })
})

describe('配置校验', () => {
  it.each([
    { ...CONFIG, minConcurrency: 0 },
    { ...CONFIG, maxConcurrency: 0 },
    { ...CONFIG, minConcurrency: CONFIG.maxConcurrency + 1 },
    { ...CONFIG, recoverAfterSuccesses: 0 },
    { ...CONFIG, rateLimitBackoffMs: -1 },
  ])('非法并发/退避配置 fail-fast', config => {
    expect(() => new ProviderGate(config)).toThrow('供应商并发闸配置无效')
  })
})

describe('并发档起始与放行', () => {
  it('起始并发取下限（保守起步，不一上来就打满）', () => {
    expect(gate().concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
  })

  it('在档位内放行，超出即拒', () => {
    const g = gate()
    expect(g.acquire('p1', 1000)).toBe(true)
    expect(g.acquire('p1', 1000)).toBe(true)
    // 默认 minConcurrency = 2
    expect(g.acquire('p1', 1000)).toBe(false)
  })

  it('归还名额后可再放行', () => {
    const g = gate()
    g.acquire('p1', 1000)
    g.acquire('p1', 1000)
    expect(g.acquire('p1', 1000)).toBe(false)
    g.release('p1', true)
    expect(g.acquire('p1', 1000)).toBe(true)
  })

  it('provider 之间互不影响（各自记槽）', () => {
    const g = gate()
    g.acquire('p1', 1000)
    g.acquire('p1', 1000)
    expect(g.acquire('p1', 1000)).toBe(false)
    expect(g.acquire('p2', 1000)).toBe(true)
  })

  it('归还数超过在途数时不越界为负（用失败归还避免与回升链耦合）', () => {
    const g = gate()
    g.release('p1', false)
    g.release('p1', false)
    g.release('p1', false)
    // 在途数恒为 0，并发档仍是下限 → 可放行数等于下限
    expect(g.acquire('p1', 1000)).toBe(true)
    expect(g.acquire('p1', 1000)).toBe(true)
    expect(g.acquire('p1', 1000)).toBe(false)
  })
})

describe('限流惩罚与退避窗口', () => {
  it('降并发不低于下限', () => {
    const g = gate()
    g.penalize('p1', 1000)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
    g.penalize('p1', 1000)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
  })

  it('退避窗口内一律拒放行（不限并发档）', () => {
    const g = gate()
    g.penalize('p1', 1000)
    expect(g.acquire('p1', 1000 + CONFIG.rateLimitBackoffMs - 1)).toBe(false)
  })

  it('退避窗口过后恢复放行', () => {
    const g = gate()
    g.penalize('p1', 1000)
    expect(g.acquire('p1', 1000 + CONFIG.rateLimitBackoffMs)).toBe(true)
  })

  it('惩罚清空成功累计（回升要重新攒）', () => {
    const g = gate()
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    g.penalize('p1', 0)
    // 惩罚后需重新累计满一轮才回升
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
  })

  it('并发档已到上限时惩罚降到上限以下（可真的降档）', () => {
    const g = gate()
    // 先回升到上限
    for (let round = 0; round < CONFIG.maxConcurrency + 2; round += 1) {
      g.release('p1', true)
    }
    expect(g.concurrencyOf('p1')).toBe(CONFIG.maxConcurrency)
    g.penalize('p1', 0)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.maxConcurrency - 1)
  })
})

describe('成功回升', () => {
  it('失败不累计成功（失败即打断回升链）', () => {
    const g = gate()
    for (let index = 0; index < CONFIG.recoverAfterSuccesses * 3; index += 1) g.release('p1', false)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
  })

  it('已有成功累计后失败会清零，后续成功不得提前升档', () => {
    const g = gate()
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    g.release('p1', false)
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
    g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency + 1)
  })

  it('连续成功达阈值后升一档，并重置累计', () => {
    const g = gate()
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
    g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency + 1)
    // 累计已重置：再来 threshold-1 次不再升
    for (let index = 0; index < CONFIG.recoverAfterSuccesses - 1; index += 1) g.release('p1', true)
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency + 1)
  })

  it('回升不超过上限', () => {
    const g = gate()
    for (let round = 0; round < (CONFIG.maxConcurrency + 3) * CONFIG.recoverAfterSuccesses; round += 1) {
      g.release('p1', true)
    }
    expect(g.concurrencyOf('p1')).toBe(CONFIG.maxConcurrency)
  })

  it('已到上限时成功不再升档（累计持续清零，不空转累积）', () => {
    const g = gate()
    for (let round = 0; round < (CONFIG.maxConcurrency + 3) * CONFIG.recoverAfterSuccesses; round += 1) {
      g.release('p1', true)
    }
    g.penalize('p1', 0)
    for (let round = 0; round < (CONFIG.maxConcurrency + 3) * CONFIG.recoverAfterSuccesses; round += 1) {
      g.release('p1', true)
    }
    expect(g.concurrencyOf('p1')).toBe(CONFIG.maxConcurrency)
  })

  it('升档后实际可放行数随之增加', () => {
    const g = gate()
    g.acquire('p1', 0)
    g.acquire('p1', 0)
    expect(g.acquire('p1', 0)).toBe(false)
    g.release('p1', true)
    for (let index = 0; index < CONFIG.recoverAfterSuccesses; index += 1) g.release('p1', true)
    // 归还了两个在途名额且档位上升 → 可再放行
    expect(g.acquire('p1', 0)).toBe(true)
    expect(g.acquire('p1', 0)).toBe(true)
    expect(g.acquire('p1', 0)).toBe(true)
  })
})

describe('reset', () => {
  it('清空全部 provider 状态（回到初始档）', () => {
    const g = gate()
    for (let round = 0; round < CONFIG.recoverAfterSuccesses; round += 1) g.release('p1', true)
    g.acquire('p2', 0)
    g.reset()
    expect(g.concurrencyOf('p1')).toBe(CONFIG.minConcurrency)
    expect(g.acquire('p2', 0)).toBe(true)
  })

  it('blockedForMs 报告退避剩余与零值', () => {
    const g = gate()
    expect(g.blockedForMs('p1', 1000)).toBe(0)
    g.penalize('p1', 1000)
    expect(g.blockedForMs('p1', 1000)).toBe(CONFIG.rateLimitBackoffMs)
    expect(g.blockedForMs('p1', 1000 + CONFIG.rateLimitBackoffMs)).toBe(0)
  })
})

describe('缺省配置', () => {
  it('构造不给配置即取 constants 出厂值', () => {
    const g = new ProviderGate()
    expect(g.concurrencyOf('p1')).toBe(C().pipeline.providerGate.minConcurrency)
  })
})