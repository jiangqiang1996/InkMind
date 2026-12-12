// Pipeline 2.0 运行策略：Forward-Only 聚合、token 预算、网络暂停语义
import { describe, expect, it } from 'vitest'
import { aggregateRunStatus, deadlineReason, isAchieved, isTerminal, networkAutoResumeDue } from '../../../src/shared/pipeline/policy.js'

describe('单元/作用域聚合', () => {
  it('达成态只认 completed / satisfied', () => {
    expect(isAchieved('completed')).toBe(true)
    expect(isAchieved('satisfied')).toBe(true)
    expect(isAchieved('failed')).toBe(false)
    expect(isAchieved('interrupted')).toBe(false)
  })

  it('终态不含 pending / running', () => {
    expect(isTerminal('pending')).toBe(false)
    expect(isTerminal('running')).toBe(false)
    expect(isTerminal('failed')).toBe(true)
    expect(isTerminal('interrupted')).toBe(true)
  })

  it('混合完成与失败 → partial（不再整条 failed）', () => {
    expect(aggregateRunStatus(['completed', 'failed'])).toBe('partial')
  })

  it('全部完成但有警告 → completed_with_warnings', () => {
    expect(aggregateRunStatus(['completed', 'satisfied'], 2)).toBe('completed_with_warnings')
    expect(aggregateRunStatus(['completed', 'satisfied'], 0)).toBe('completed')
  })

  it('全部单元失败 → partial（运行终态最多 partial，failed 只留给引擎故障）；全跳过 → completed', () => {
    expect(aggregateRunStatus(['failed', 'failed'])).toBe('partial')
    expect(aggregateRunStatus(['skipped', 'skipped'])).toBe('completed')
  })

  it('全中断等非失败非达成态按部分完成兜底', () => {
    expect(aggregateRunStatus(['interrupted', 'interrupted'])).toBe('partial')
  })
})

describe('token 预算', () => {
  it('只按 token 消耗判定，不设执行时长上限', () => {
    expect(deadlineReason({ maxTokens: 0 }, { tokens: 999 })).toBeUndefined()
    expect(deadlineReason({ maxTokens: 10 }, { tokens: 9 })).toBeUndefined()
    expect(deadlineReason({ maxTokens: 10 }, { tokens: 10 })).toContain('token')
  })

  it('token 上限为 0 按禁用处理，不触发零预算 deadline', () => {
    expect(deadlineReason({ maxTokens: 0 }, { tokens: 0 })).toBeUndefined()
    expect(deadlineReason({ maxTokens: 0 }, { tokens: 1_000_000 })).toBeUndefined()
  })
})

describe('网络自动恢复统一判据', () => {
  it('额度未满且退避表未走完时判定可恢复（failures 推进档位）', () => {
    expect(networkAutoResumeDue(0, 6, 20)).toBe(true)
    expect(networkAutoResumeDue(3, 6, 20)).toBe(true)
    expect(networkAutoResumeDue(3, 6, 20, 2)).toBe(true)
  })

  it('退避表走完即判不可恢复——retryAt 不再下发、定时器不重排、重启扫描不复活', () => {
    expect(networkAutoResumeDue(6, 6, 20)).toBe(false)
    expect(networkAutoResumeDue(5, 6, 20, 1)).toBe(false)
  })

  it('额度耗尽独立于退避表判不可恢复', () => {
    expect(networkAutoResumeDue(20, 6, 20)).toBe(false)
    expect(networkAutoResumeDue(21, 6, 20)).toBe(false)
  })
})
