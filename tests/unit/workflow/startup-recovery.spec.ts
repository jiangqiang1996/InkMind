// 启动期工作流自动恢复：扫描未终态运行、活动运行跳过、多条仅恢复最新、代际取消与失败留痕
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { join } from 'node:path'
import { C } from '../../../src/shared/app-config.js'
import type { WorkflowRun } from '../../../src/shared/types/workflow.js'

const mocks = vi.hoisted(() => {
  class WorkflowStartBlockedError extends Error {}
  return {
    WorkflowStartBlockedError,
    listNovelRecords: vi.fn(),
    listRuns: vi.fn(),
    writeRun: vi.fn(async () => undefined),
    hasActiveWorkflowRun: vi.fn((_novelId: string) => false),
    resumeWorkflow: vi.fn(async () => ({})),
    writeLog: vi.fn(),
  }
})

vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getAppConfigPath: () => '/cfg/app.json' }))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({ listNovelRecords: mocks.listNovelRecords }))
vi.mock('../../../src/main/workflow/run-store.js', () => ({ listRuns: mocks.listRuns, writeRun: mocks.writeRun }))
vi.mock('../../../src/main/workflow/run-registry.js', () => ({ hasActiveWorkflowRun: mocks.hasActiveWorkflowRun }))
vi.mock('../../../src/main/workflow/command-bus.js', () => ({ resumeWorkflow: mocks.resumeWorkflow, WorkflowStartBlockedError: mocks.WorkflowStartBlockedError }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))

import { resumeIncompleteWorkflows, stopWorkflowRecovery, workflowActiveHint } from '../../../src/main/workflow/startup-recovery.js'

const windowManager = {} as never

function run(runId: string, status: WorkflowRun['status'], startedAt: string): WorkflowRun {
  return {
    schemaVersion: 2, runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试',
    status, startedAt, entryNodeId: 'p-1', nodeStates: {}, transitions: [], loopStack: [], stats: { nodeRuns: 0, attempts: 0 },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  stopWorkflowRecovery()
  mocks.hasActiveWorkflowRun.mockReturnValue(false)
  mocks.writeRun.mockResolvedValue(undefined)
  mocks.resumeWorkflow.mockResolvedValue({})
  mocks.listNovelRecords.mockResolvedValue([
    { id: 'nv-1', name: '书甲', path: '/ws/nv-1' },
    { id: 'nv-2', name: '书乙', path: '/ws/nv-2' },
  ])
})

describe('resumeIncompleteWorkflows', () => {
  it('跳过有活动运行的小说；每个小说只恢复最新未完成运行，其余未完成标记失败', async () => {
    mocks.hasActiveWorkflowRun.mockImplementation((novelId: string) => novelId === 'nv-2')
    mocks.listRuns.mockImplementation(async (_cwd: string, novelId: string) => novelId === 'nv-1'
      ? [
        run('run-a', 'completed', '2026-01-01T00:00:00Z'),
        run('run-b', 'running', '2026-01-02T00:00:00Z'),
        run('run-c', 'pending', '2026-01-03T00:00:00Z'),
        run('run-d', 'failed', '2026-01-04T00:00:00Z'),
      ]
      : [run('run-x', 'running', '2026-01-01T00:00:00Z')])
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.listRuns).toHaveBeenCalledTimes(1)
    expect(mocks.listRuns).toHaveBeenCalledWith('/ws/nv-1', 'nv-1', Number.POSITIVE_INFINITY)
    expect(mocks.resumeWorkflow).toHaveBeenCalledTimes(1)
    expect(mocks.resumeWorkflow).toHaveBeenCalledWith(
      { windowManager, cwd: '/ws/nv-1', novelId: 'nv-1', projectKind: 'novel', agentDir: join('/ws', '.inkmind') },
      'run-c',
    )
    // 旧未完成运行被收口为 failed
    expect(mocks.writeRun).toHaveBeenCalledTimes(1)
    const [pathArg, staleArg] = mocks.writeRun.mock.calls[0] as unknown as [string, WorkflowRun]
    expect(pathArg).toBe('/ws/nv-1')
    expect(staleArg).toMatchObject({
      runId: 'run-b', novelId: 'nv-1', status: 'failed', terminalReason: '启动恢复时存在多条未完成运行，本运行已停止',
      currentNodeId: undefined,
    })
    expect(staleArg!.finishedAt).toBeTruthy()
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining('startup_resume_started novel=nv-1 run=run-c'))
  })

  it('无未完成运行不调用恢复；listRuns 抛错留痕后继续下一本', async () => {
    mocks.listRuns.mockImplementation(async (_cwd: string, novelId: string) => {
      if (novelId === 'nv-1') throw new Error('目录损坏')
      return [run('run-2', 'running', '2026-01-01T00:00:00Z')]
    })
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws', agentDir: '/custom-agent' })
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('startup_scan_failed novel=nv-1'))
    expect(mocks.resumeWorkflow).toHaveBeenCalledWith(
      { windowManager, cwd: '/ws/nv-2', novelId: 'nv-2', projectKind: 'novel', agentDir: '/custom-agent' },
      'run-2',
    )
  })

  it('全部终态/空运行列表均不恢复', async () => {
    mocks.listRuns.mockResolvedValue([run('run-a', 'completed', 't'), run('run-b', 'aborted', 't'), run('run-c', 'failed', 't')])
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.resumeWorkflow).not.toHaveBeenCalled()
    mocks.listRuns.mockResolvedValue([])
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.resumeWorkflow).not.toHaveBeenCalled()
  })

  it('resumeWorkflow 抛错留痕不阻断后续小说；代际停止后不再处理', async () => {
    mocks.listRuns.mockResolvedValue([run('run-1', 'pending', '2026-01-01T00:00:00Z')])
    mocks.resumeWorkflow.mockRejectedValueOnce(new Error('模型未配置'))
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('startup_resume_failed novel=nv-1'))
    expect(mocks.resumeWorkflow).toHaveBeenCalledTimes(2)
    // 恢复失败的最新运行落终态 failed（保证不会每次启动重复卡住）
    const failedWrites = (mocks.writeRun.mock.calls as unknown as Array<[string, WorkflowRun]>).map(call => call[1])
    expect(failedWrites.some(run => run.runId === 'run-1' && run.status === 'failed' && run.terminalReason?.includes('启动恢复失败'))).toBe(true)

    mocks.resumeWorkflow.mockClear()
    mocks.listRuns.mockImplementation(async (_cwd: string, novelId: string) => {
      if (novelId === 'nv-1') {
        stopWorkflowRecovery()
        return [run('run-1', 'running', 't')]
      }
      return [run('run-2', 'running', 't')]
    })
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.resumeWorkflow).not.toHaveBeenCalled()
  })

  it('中间收口选最新但同 startedAt 时按排序稳定；mark stale 写入失败不影响恢复目标', async () => {
    mocks.listRuns.mockResolvedValue([
      run('run-old', 'running', '2026-01-01T00:00:00Z'),
      run('run-new', 'running', '2026-01-05T00:00:00Z'),
    ])
    mocks.writeRun.mockRejectedValueOnce(new Error('磁盘只读'))
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.resumeWorkflow).toHaveBeenCalledWith(expect.anything(), 'run-new')
  })

  it('恢复入口返回 null（已终态/快照缺失被收口）时不记录已启动', async () => {
    mocks.listRuns.mockResolvedValue([run('run-skip', 'running', '2026-01-01T00:00:00Z')])
    mocks.resumeWorkflow.mockResolvedValue(null as never)
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining('startup_resume_skipped novel=nv-1 run=run-skip'))
    expect(mocks.writeLog).not.toHaveBeenCalledWith('info', 'workflow', expect.stringContaining('startup_resume_started'))
  })

  it('启动条件暂时不满足（导入/已有运行）时延后保留可恢复，不误标失败', async () => {
    mocks.listRuns.mockResolvedValue([run('run-deferred', 'running', '2026-01-01T00:00:00Z')])
    mocks.resumeWorkflow.mockRejectedValueOnce(new mocks.WorkflowStartBlockedError('已有运行'))
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.writeRun).not.toHaveBeenCalled()
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining('startup_resume_deferred novel=nv-1 run=run-deferred'))
  })

  it('剧本项目恢复时传递 screenplay 领域', async () => {
    mocks.listNovelRecords.mockResolvedValue([{ id: 'nv-s', name: '剧本甲', path: '/ws/nv-s', kind: 'screenplay' }])
    mocks.listRuns.mockResolvedValue([run('run-s', 'running', '2026-01-01T00:00:00Z')])
    await resumeIncompleteWorkflows({ windowManager, workspaceRoot: '/ws' })
    expect(mocks.resumeWorkflow).toHaveBeenCalledWith(expect.objectContaining({ projectKind: 'screenplay' }), 'run-s')
  })

  it('workflowActiveHint 取自常量文案', () => {
    expect(workflowActiveHint()).toBe(C().workflow.ui.activeRunHint)
  })
})
