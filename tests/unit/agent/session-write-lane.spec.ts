/**
 * 会话直写车道单测（src/main/agent/session-write-lane.ts）：
 * - 正常直写后回读内容回填观察台账、记账并下发文件变更；
 * - 回读故障时退回请求内容回填并留痕（保守拒绝下一次写入，不静默丢观察）；
 * - 任务已中止拒绝新写入；不安全相对路径拒绝入队。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  writeAgentFile: vi.fn(),
  readTextIfExists: vi.fn(),
  writeLog: vi.fn(),
}))

vi.mock('../../../src/main/agent/agent-write.js', () => ({
  writeAgentFile: h.writeAgentFile,
  WriteOkHistoryFailedError: class WriteOkHistoryFailedError extends Error {
    fileChange = { id: 'fc', filePath: 'x', operation: 'replace', linesAdded: 0, linesRemoved: 0 }
    cwd = '/ws/novel'
  },
}))
vi.mock('../../../src/main/fs/read-text.js', () => ({ readTextIfExists: h.readTextIfExists }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))

import { createSessionWriteLane } from '../../../src/main/agent/session-write-lane.js'
import type { AgentFileCommit, AgentWriteRequest } from '../../../src/main/agent/dsh-tools.js'

const baseChange = { id: 'fc-1', filePath: '正文/001.md', operation: 'create', linesAdded: 1, linesRemoved: 0 }

function makeLane() {
  const observations = new Map<string, string | null>()
  const recorded: Array<{ change: unknown; notice: AgentFileCommit; owner: string }> = []
  const lane = createSessionWriteLane({
    novelId: 'novel-1',
    cwd: '/ws/novel',
    observations,
    taskIdRef: { taskId: 'task-1' },
    onRecorded: (change, notice, owner) => recorded.push({ change, notice, owner }),
  })
  return { lane, observations, recorded }
}

beforeEach(() => {
  h.writeAgentFile.mockReset()
  h.readTextIfExists.mockReset()
  h.writeLog.mockReset()
})

describe('createSessionWriteLane', () => {
  it('直写成功：回读磁盘内容回填观察台账并记账转发', async () => {
    h.writeAgentFile.mockResolvedValue({
      filePath: '正文/001.md',
      cwd: '/ws/novel',
      fileChange: baseChange,
      content: '请求内容',
    })
    h.readTextIfExists.mockResolvedValue('磁盘装配后内容')
    const { lane, observations, recorded } = makeLane()

    const result = await lane.onWrite({ relPath: '正文/001.md', content: '请求内容', agentId: 'novel-writer' } as AgentWriteRequest)
    expect(result).toEqual({ filePath: '正文/001.md' })
    expect(observations.get('正文/001.md')).toBe('磁盘装配后内容')
    expect(await lane.getWriteBaseline('正文/001.md')).toBe('磁盘装配后内容')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.owner).toBe('task-1')
    expect(recorded[0]!.notice).toMatchObject({ relPath: '正文/001.md', content: '磁盘装配后内容', operation: 'create' })
  })

  it('回读磁盘失败：退回请求内容回填观察并留痕，不使已成功的写入失败', async () => {
    h.writeAgentFile.mockResolvedValue({
      filePath: '角色/a.md',
      cwd: '/ws/novel',
      fileChange: { ...baseChange, id: 'fc-2', filePath: '角色/a.md' },
      content: 'x',
    })
    h.readTextIfExists.mockRejectedValue(new Error('EACCES'))
    const { lane, observations, recorded } = makeLane()

    await expect(lane.onWrite({ relPath: '角色/a.md', content: '角色外形', agentId: 'novel-writer' } as AgentWriteRequest))
      .resolves.toEqual({ filePath: '角色/a.md' })
    expect(observations.get('角色/a.md')).toBe('角色外形')
    expect(recorded[0]!.notice.content).toBe('角色外形')
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('chat_write_backfill_read_failed'))
  })

  it('已中止会话拒绝新写入；非法路径直接拒绝且不调用写盘', async () => {
    const observations = new Map<string, string | null>()
    const lane = createSessionWriteLane({
      novelId: 'novel-1',
      cwd: '/ws/novel',
      observations,
      taskIdRef: { taskId: 'task-1' },
      aborted: () => true,
      onRecorded: vi.fn(),
    })
    await expect(lane.onWrite({ relPath: '正文/001.md', content: 'x', agentId: 'novel-writer' } as AgentWriteRequest))
      .rejects.toThrow('任务已中止')
    expect(() => lane.onWrite({ relPath: '../escape.md', content: 'x', agentId: 'novel-writer' } as AgentWriteRequest))
      .toThrow('写入目标路径无效')
    expect(h.writeAgentFile).not.toHaveBeenCalled()
  })
})
