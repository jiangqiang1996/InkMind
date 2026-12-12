/**
 * toolSignature 单元测试
 * 覆盖契约：undefined/空数组回退空串、逐项拼接 phase:resultSummary.length、
 * resultSummary 缺省按 0 计（可选链两侧语义）
 */
import { describe, it, expect } from 'vitest'
import type { ToolEventSummary } from '@shared/types'
import { toolSignature } from '@/renderer/components/chat/tool-signature'

function tool(phase: 'start' | 'end', resultSummary?: string): ToolEventSummary {
  return { id: 'x', tool: 'read', phase, resultSummary, loading: false }
}

describe('toolSignature', () => {
  it('tools 为 undefined 时返回空串（可选链回退分支）', () => {
    expect(toolSignature(undefined)).toBe('')
  })

  it('空数组返回空串', () => {
    expect(toolSignature([])).toBe('')
  })

  it('逐项拼接 phase 与 resultSummary 长度，缺省长度按 0', () => {
    expect(toolSignature([tool('start'), tool('end', 'ab')])).toBe('start:0,end:2')
    expect(toolSignature([tool('start'), tool('end', '')])).toBe('start:0,end:0')
  })
})
