// Pipeline 2.0 活动运行登记表
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PipelineRun } from '../../../src/shared/types/pipeline.js'
import {
  activeRunEntries,
  activeRunHandle,
  hasActiveRun,
  hasActiveRunForPipeline,
  liveRun,
  liveRunsForNovel,
  registerActiveRun,
  unregisterActiveRun,
  type ActiveRunEntry,
} from '../../../src/main/pipeline/run-registry.js'

const run = (status: PipelineRun['status']): PipelineRun => ({
  runId: 'r1', pipelineId: 'p1', novelId: 'n1', status, schemaVersion: 2,
  startedAt: '2026-01-01T00:00:00.000Z', units: {}, plannedUnitCount: 0,
  attempt: 1, resumeCount: 0, activeMs: 0,
  stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
})

function entry(live: PipelineRun | undefined, finished = false): ActiveRunEntry {
  return {
    novelId: 'n1', runId: 'r1', pipelineId: 'p1',
    isFinished: () => finished,
    handle: () => ({ runId: 'r1', abort: vi.fn(), pause: async () => true, status: () => live?.status ?? 'pending', settled: async () => undefined }),
    liveRun: () => live,
  }
}

beforeEach(() => {
  for (const item of activeRunEntries()) unregisterActiveRun(item)
})

describe('run-registry', () => {
  it('登记/读取/注销与活动判定', () => {
    const item = entry(run('running'))
    registerActiveRun(item)
    expect(activeRunEntries()).toHaveLength(1)
    expect(hasActiveRun('n1')).toBe(true)
    expect(hasActiveRunForPipeline('n1', 'p1')).toBe(true)
    expect(activeRunHandle('n1', 'r1')?.runId).toBe('r1')
    expect(liveRun('n1', 'r1')?.status).toBe('running')
    expect(liveRunsForNovel('n1')).toHaveLength(1)
    unregisterActiveRun(item)
    expect(activeRunEntries()).toHaveLength(0)
  })

  it('已收口登记不算活动，但可读实时快照', () => {
    const item = entry(run('completed'), true)
    registerActiveRun(item)
    expect(hasActiveRun('n1')).toBe(false)
    expect(hasActiveRunForPipeline('n1', 'p1')).toBe(false)
    expect(liveRun('n1', 'r1')?.status).toBe('completed')
  })
})
