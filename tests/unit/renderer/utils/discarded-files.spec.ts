/**
 * 「丢弃对话会回滚哪些文件」单测（src/renderer/utils/discarded-files.ts）
 * 覆盖：目标消息及其之后的范围、只统计助手消息的版本化写入、同一文件按出现序聚合、
 * 目标消息不在列表时返回空计划；两宿主 store 共用本实现。
 */
import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { planDiscardedFiles } from '@/renderer/utils/discarded-files'

function message(overrides: Partial<ChatMessage> & { id: string; role: ChatMessage['role'] }): ChatMessage {
  return {
    content: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    streamState: 'done',
    ...overrides,
  }
}

const change = (filePath: string, versionId: string, addedLines: number, removedLines: number) => ({
  versionId,
  filePath,
  lineChanges: addedLines + removedLines,
  operation: 'replace' as const,
  addedLines,
  removedLines,
})

describe('planDiscardedFiles', () => {
  it('目标消息不在列表：返回空计划（messageCount=0）', () => {
    const messages = [message({ id: 'u1', role: 'user' })]
    expect(planDiscardedFiles(messages, message({ id: 'missing', role: 'user' }))).toEqual({
      messageCount: 0,
      entries: [],
      files: [],
    })
  })

  it('只统计目标消息之后（含）的助手消息版本化写入，用户气泡与无版本写入被忽略', () => {
    const messages = [
      message({ id: 'u0', role: 'user' }),
      message({ id: 'a0', role: 'assistant', fileChanges: [change('旧.md', 'v0', 9, 9)] }),
      message({ id: 'u1', role: 'user' }),
      message({ id: 'a1', role: 'assistant', fileChanges: [change('a.md', 'v1', 2, 1)] }),
      message({ id: 'a2', role: 'assistant', fileChanges: [{ ...change('a.md', '', 5, 5), versionId: '' }] }),
    ]
    const plan = planDiscardedFiles(messages, messages[2]!)
    expect(plan.messageCount).toBe(3)
    expect(plan.entries.map(entry => entry.versionId)).toEqual(['v1'])
    expect(plan.files).toEqual([{ path: 'a.md', added: 2, removed: 1 }])
  })

  it('同一路径按首次出现序聚合增删行数；entries 保持逆时间执行序', () => {
    const messages = [
      message({ id: 'u1', role: 'user' }),
      message({
        id: 'a1',
        role: 'assistant',
        fileChanges: [change('a.md', 'v1', 1, 0), change('b.md', 'v2', 3, 3)],
      }),
      message({ id: 'a2', role: 'assistant', fileChanges: [change('a.md', 'v3', 4, 2)] }),
    ]
    const plan = planDiscardedFiles(messages, messages[0]!)
    // 逆时间：最后一条消息的变更在前，同一消息内 fileChanges 也逆序
    expect(plan.entries.map(entry => entry.versionId)).toEqual(['v3', 'v2', 'v1'])
    expect(plan.files).toEqual([
      { path: 'a.md', added: 5, removed: 2 },
      { path: 'b.md', added: 3, removed: 3 },
    ])
  })
})
