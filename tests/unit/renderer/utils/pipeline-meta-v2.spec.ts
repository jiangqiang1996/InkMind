// Pipeline 2.0 渲染层状态元数据
import { describe, expect, it } from 'vitest'
import { C } from '../../../../src/shared/app-config.js'
import {
  formatRunClock,
  historyTime,
  isActiveRunStatus,
  isPausedRunStatus,
  isTerminalRunStatus,
  pauseReasonLabel,
  pipelineRunMeta,
  pipelineUnitMeta,
  prefillRunInput,
  timelineType,
} from '../../../../src/renderer/utils/pipeline-meta.js'

describe('pipeline-meta', () => {
  it('单元/运行状态都有中文标签与颜色', () => {
    for (const status of ['pending', 'running', 'completed', 'failed', 'skipped', 'satisfied', 'interrupted'] as const) {
      expect(pipelineUnitMeta(status).label).toBeTruthy()
      expect(timelineType(status)).toBeTruthy()
    }
    for (const status of ['pending', 'running', 'paused', 'completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline'] as const) {
      expect(pipelineRunMeta(status).label).toBeTruthy()
    }
  })

  it('终态/活动/暂停判定', () => {
    expect(isTerminalRunStatus('completed')).toBe(true)
    expect(isTerminalRunStatus('completed_with_warnings')).toBe(true)
    expect(isTerminalRunStatus('deadline')).toBe(true)
    expect(isTerminalRunStatus('paused')).toBe(false)
    expect(isActiveRunStatus('running')).toBe(true)
    expect(isActiveRunStatus('paused')).toBe(false)
    expect(isPausedRunStatus('paused')).toBe(true)
  })

  it('暂停原因与时长/时间格式', () => {
    expect(pauseReasonLabel('user')).toBe(C().pipeline.ui.pauseUser)
    expect(pauseReasonLabel('network')).toBe(C().pipeline.ui.pauseNetwork)
    expect(pauseReasonLabel('auth')).toBe(C().pipeline.ui.pauseAuth)
    expect(pauseReasonLabel('recovery')).toBe(C().pipeline.ui.pauseRecovery)
    expect(pauseReasonLabel(undefined)).toBe(C().pipeline.ui.runPaused)
    expect(formatRunClock(63)).toBe('01分03秒')
    expect(formatRunClock(3663)).toBe('1小时01分03秒')
    expect(formatRunClock(-1)).toBe('00分00秒')
    expect(historyTime('invalid')).toBe('invalid')
    expect(historyTime(new Date().toISOString())).not.toBe('')
  })

  it('未知状态走缺省元数据', () => {
    expect(pipelineUnitMeta('unknown' as never).label).toBeTruthy()
    expect(pipelineRunMeta('unknown' as never).label).toBeTruthy()
    expect(timelineType('unknown' as never)).toBeTruthy()
  })

  it('运行输入预填取最近一次同流水线输入', () => {
    expect(prefillRunInput([{ pipelineId: 'p1', params: { input: '甲' } }], 'p1')).toBe('甲')
    expect(prefillRunInput([{ pipelineId: 'p2', params: { input: '乙' } }], 'p1')).toBe('')
  })
})
