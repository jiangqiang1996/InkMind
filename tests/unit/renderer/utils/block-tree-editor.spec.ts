// 区块树编辑器纯逻辑单测（renderer/utils/block-tree-editor.ts）：
// 本文件只补两处「既有 spec 未触达」的构造面：未命中 id 的移动兜底、
// 占号表耗尽后的 id 回落。校验/派生子块/移动语义等主契约见 pipeline-meta.spec.ts。
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  draftBlockId,
  moveBlock,
  takenBlockIds,
} from '../../../../src/renderer/utils/block-tree-editor.js'
import { C } from '../../../../src/shared/app-config.js'
import type { PipelineBlock } from '../../../../src/shared/types/pipeline.js'

function task(id: string): PipelineBlock {
  return { kind: 'task', id, goal: `写${id}`, agentId: 'writer' }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('moveBlock：未命中 id 的兜底', () => {
  it('id 不存在：原样返回同序副本（不误删也不误插）', () => {
    const base = [task('a'), task('b')]
    const next = moveBlock(base, 'zzz', -1)
    expect(next.map(item => item.id)).toEqual(['a', 'b'])
    expect(next).not.toBe(base)
  })
})

describe('draftBlockId：占号表耗尽的回落', () => {
  it('1..pool 号全被占用时回落为时间戳 id（保证永不与既有 id 相撞）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const pool = C().pipeline.blockIdFallbackPool
    const taken = new Set(Array.from({ length: pool }, (_, index) => `task-${index + 1}`))
    const id = draftBlockId('task', taken)
    expect(id).toBe('task-1767225600000')
    expect(taken.has(id)).toBe(false)
  })

  it('未占满时仍取最小可用序号（回落只是兜底，不改常态口径）', () => {
    const taken = takenBlockIds([task('task-1'), task('task-2')])
    expect(draftBlockId('task', taken)).toBe('task-3')
  })
})
