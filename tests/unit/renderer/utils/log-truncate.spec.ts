/**
 * truncateForForward 单测（src/renderer/utils/log-truncate.ts）
 *
 * 上限取自常量单一真源 C().validation.logForwardedMaxLength（setup 已填充出厂值），
 * 覆盖：不超长原样、恰好等于上限不截断、超长保留前缀 + 截断标记、空消息占位。
 */
import { describe, it, expect } from 'vitest'
import { truncateForForward } from '@renderer/utils/log-truncate'
import { C } from '@shared/app-config'

describe('truncateForForward', () => {
  const max = C().validation.logForwardedMaxLength

  it('短于上限的消息原样返回', () => {
    expect(truncateForForward('普通日志')).toBe('普通日志')
    expect(truncateForForward('x'.repeat(max - 1))).toBe('x'.repeat(max - 1))
  })

  it('恰好等于上限不截断（边界）', () => {
    const exact = 'y'.repeat(max)
    expect(truncateForForward(exact)).toBe(exact)
  })

  it('超过上限保留前缀并追加截断标记（标记计入预算，产物不超上限）', () => {
    const result = truncateForForward('z'.repeat(max + 1))
    expect(result.endsWith('…[已截断]')).toBe(true)
    expect(result).toContain('截断')
    expect(result.length).toBe(max)
    expect(result.startsWith('z'.repeat(max - '…[已截断]'.length))).toBe(true)
  })

  it('超长中文消息按长度截断：前缀 + 标记恒等于上限', () => {
    const result = truncateForForward('汉'.repeat(max + 100))
    expect(result.length).toBe(max)
    expect(result.endsWith('…[已截断]')).toBe(true)
    expect(result.startsWith('汉'.repeat(max - '…[已截断]'.length))).toBe(true)
  })
  it('空消息回退占位串（空串不落盘等于静默丢失）', () => {
    expect(truncateForForward('')).toBe('[空消息]')
  })
})
