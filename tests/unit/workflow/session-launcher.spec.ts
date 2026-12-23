// 工作流节点会话启动器：每次尝试全新瞬态会话、无 persistentId/resume、写入契约与产物记录
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'

const mocks = vi.hoisted(() => ({
  createDshSession: vi.fn(),
  buildAgentPersona: vi.fn(async () => ({ base: 'persona' })),
  currentSessionSandboxMode: vi.fn(async () => 'workspace-write'),
  repoWrite: vi.fn(),
  discardDraftsForTask: vi.fn(),
  writeLog: vi.fn(),
  getVersionRepository: vi.fn(),
  asyncWriteJsonError: null as Error | null,
  syncWriteJsonError: null as Error | null,
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({ createDshSession: mocks.createDshSession }))
vi.mock('../../../src/main/agent/agent-presets.js', () => ({ buildAgentPersona: mocks.buildAgentPersona }))
vi.mock('../../../src/main/agent/sandbox-enforcement.js', () => ({ currentSessionSandboxMode: mocks.currentSessionSandboxMode }))
vi.mock('../../../src/main/agent/version-repository.js', () => ({ getVersionRepository: mocks.getVersionRepository }))
vi.mock('../../../src/main/agent/chapter-draft.js', () => ({ discardDraftsForTask: mocks.discardDraftsForTask }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))
vi.mock('../../../src/main/fs/json-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/json-ops.js')>()
  return {
    ...actual,
    writeJson: async (filePath: string, data: unknown) => {
      if (mocks.asyncWriteJsonError) {
        const error = mocks.asyncWriteJsonError
        mocks.asyncWriteJsonError = null
        throw error
      }
      return actual.writeJson(filePath, data)
    },
    writeJsonSync: (filePath: string, data: unknown) => {
      if (mocks.syncWriteJsonError) {
        const error = mocks.syncWriteJsonError
        mocks.syncWriteJsonError = null
        throw error
      }
      actual.writeJsonSync(filePath, data)
    },
  }
})

import { C } from '../../../src/shared/app-config.js'
import {
  disposeWorkflowNodeSession,
  openWorkflowNodeSession,
  workflowSessionKey,
  type OpenNodeSessionInput,
} from '../../../src/main/workflow/session-launcher.js'

let cwd = ''

function makeInput(overrides: Partial<OpenNodeSessionInput> = {}): OpenNodeSessionInput {
  return {
    cwd,
    novelId: 'nv-1',
    agentDir: join(cwd, '.inkmind'),
    runId: 'run-1',
    nodeId: 'p-1',
    nodeTitle: '执行节点',
    visit: 1,
    attempt: 1,
    profile: 'prompt-write',
    agentId: 'novel-writer',
    declaredWrites: ['正文/001.txt'],
    sessionKey: 'wf:run-1:p-1:v1:a1:fixed',
    signal: new AbortController().signal,
    onProgress: vi.fn(),
    ...overrides,
  }
}

function fakeSession() {
  return { dispose: vi.fn(async () => undefined) }
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.asyncWriteJsonError = null
  mocks.syncWriteJsonError = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wf-launcher-'))
  mocks.currentSessionSandboxMode.mockResolvedValue('workspace-write')
  mocks.repoWrite.mockImplementation(async (input: { filePath: string; expectMissing?: boolean }) => ({
    filePath: input.filePath,
    operation: input.expectMissing ? 'create' : 'replace',
  }))
  mocks.getVersionRepository.mockReturnValue({ write: mocks.repoWrite })
  mocks.createDshSession.mockResolvedValue(fakeSession())
})

afterEach(async () => {
  await rmWithRetry(cwd)
})

describe('workflowSessionKey', () => {
  it('格式为 wf:<runId>:<nodeId>:v<visit>:a<attempt>:<uuid>，同参多次调用互不相同', () => {
    const a = workflowSessionKey('run-1', 'p-1', 2, 3)
    const b = workflowSessionKey('run-1', 'p-1', 2, 3)
    expect(a).toMatch(/^wf:run-1:p-1:v2:a3:[0-9a-f-]{36}$/)
    expect(b).toMatch(/^wf:run-1:p-1:v2:a3:[0-9a-f-]{36}$/)
    expect(a).not.toBe(b)
  })
})

describe('openWorkflowNodeSession', () => {
  it('写入节点：以全新瞬态会话装配（无 persistentId/seed），无人值守只读轴与绑定齐备', async () => {
    const input = makeInput()
    const opened = await openWorkflowNodeSession(input)
    expect(mocks.createDshSession).toHaveBeenCalledTimes(1)
    const opts = mocks.createDshSession.mock.calls[0]![0] as Record<string, unknown>
    expect(opts).not.toHaveProperty('persistentId')
    expect(opts).not.toHaveProperty('seed')
    expect(opts).toMatchObject({
      cwd,
      agentDir: join(cwd, '.inkmind'),
      agentId: 'novel-writer',
      feature: 'workflow',
      workflow: { runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: 1, profile: 'prompt-write', allowedWrites: ['正文/001.txt'] },
      scope: {
        novelId: 'nv-1',
        sessionId: 'wf:run-1:p-1:v1:a1:fixed',
        hostSurface: 'novel',
      },
      persona: { base: 'persona' },
      sandboxMode: 'workspace-write',
      approvalExempt: true,
      readonlySession: false,
      denyTools: ['ask_user_question'],
    })
    expect((opts.scope as { taskId: string }).taskId).toBe(opened.taskId)
    expect(opened.taskId).toMatch(/^workflow-[0-9a-f]+$/)
    expect(opened.sessionKey).toBe('wf:run-1:p-1:v1:a1:fixed')
    expect(typeof opts.onWrite).toBe('function')
    expect(typeof opts.getWriteBaseline).toBe('function')
    expect(typeof opts.onFileCommitted).toBe('function')
    expect(typeof opts.onRead).toBe('undefined')
    const errors = opts.errors as { missingModel: string; missingProvider: (id: string) => string; missingApiKey: (id: string) => string }
    expect(errors.missingModel).toContain('执行节点')
    expect(errors.missingModel).toContain('novel-writer')
    expect(errors.missingProvider('p')).toContain('p')
    expect(errors.missingApiKey('p')).toContain('p')
    expect(mocks.buildAgentPersona).toHaveBeenCalledWith(join(cwd, '.inkmind'), 'novel-writer')
    expect(mocks.currentSessionSandboxMode).toHaveBeenCalledTimes(1)
  })

  it('只读/审查节点：readonlySession=true 且 onWrite 一律拒绝', async () => {
    for (const profile of ['prompt-readonly', 'decision'] as const) {
      mocks.createDshSession.mockClear()
      const opened = await openWorkflowNodeSession(makeInput({ profile, declaredWrites: [] }))
      const opts = mocks.createDshSession.mock.calls[0]![0] as Record<string, unknown>
      expect(opts.readonlySession).toBe(true)
      expect(opts.workflow).toMatchObject({ profile, allowedWrites: [] })
      await expect((opts.onWrite as (p: Record<string, unknown>) => Promise<unknown>)({
        relPath: '正文/001.txt', content: 'x', agentId: 'novel-writer', taskId: opened.taskId,
      })).rejects.toThrow('只读节点不得写入文件')
      expect(mocks.repoWrite).not.toHaveBeenCalled()
    }
  })

  it('写入契约：只允许声明路径（反斜杠归一），经版本仓库落盘并记录变更与进度', async () => {
    const progress = vi.fn()
    const opened = await openWorkflowNodeSession(makeInput({ onProgress: progress }))
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>
    }
    const result = await opts.onWrite({ relPath: '正文\\001.txt', content: '新内容', agentId: 'novel-writer', taskId: opened.taskId })
    expect(result).toEqual({ filePath: '正文/001.txt' })
    expect(mocks.repoWrite).toHaveBeenCalledWith({
      filePath: '正文/001.txt',
      content: '新内容',
      expectedContent: '',
      expectMissing: true,
      source: 'ai',
      agentId: 'novel-writer',
      taskId: opened.taskId,
      operation: 'replace',
    })
    expect(opened.fileChanges).toHaveLength(1)
    expect(opened.fileChanges[0]).toMatchObject({ filePath: '正文/001.txt', operation: 'create' })
    expect(progress).toHaveBeenCalledWith({ fileChange: expect.objectContaining({ filePath: '正文/001.txt' }) })
    // 未声明路径拒绝
    await expect(opts.onWrite({ relPath: '../escape.txt', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow('不得写入未声明路径')
    await expect(opts.onWrite({ relPath: '.inkmind/settings.yaml', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow('不得写入未声明路径')
    expect(mocks.repoWrite).toHaveBeenCalledTimes(1)
  })

  it('目录级声明（集纲/）：目录下任意产物可写，越出目录仍拒绝', async () => {
    const opened = await openWorkflowNodeSession(makeInput({ declaredWrites: ['集纲/'] }))
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>
    }
    await expect(opts.onWrite({ relPath: '集纲/0001-开端.md', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .resolves.toEqual({ filePath: '集纲/0001-开端.md' })
    await expect(opts.onWrite({ relPath: '集纲/第一卷/0002.md', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .resolves.toEqual({ filePath: '集纲/第一卷/0002.md' })
    // 前缀必须整段命中：相似目录名与目录外路径都拒绝
    await expect(opts.onWrite({ relPath: '集纲子目录/x.md', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow('不得写入未声明路径')
    await expect(opts.onWrite({ relPath: '正文/x.md', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow('不得写入未声明路径')
  })

  it('写入契约：已有文件走替换基线；中止后拒绝写入；onFileCommitted 也汇总变更', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '001.txt'), '旧内容', 'utf-8')
    const controller = new AbortController()
    const progress = vi.fn()
    const opened = await openWorkflowNodeSession(makeInput({ signal: controller.signal, onProgress: progress }))
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>
      onFileCommitted: (notice: { fileChange: Record<string, unknown> }) => void
    }
    await opts.onWrite({ relPath: '正文/001.txt', content: '新内容', agentId: 'novel-writer', taskId: opened.taskId })
    expect(mocks.repoWrite).toHaveBeenCalledWith(expect.objectContaining({
      expectedContent: '旧内容',
      expectMissing: false,
    }))
    opts.onFileCommitted({ fileChange: { filePath: '正文/001.txt', operation: 'replace' } })
    expect(opened.fileChanges).toHaveLength(2)
    expect(progress).toHaveBeenCalledTimes(2)
    controller.abort()
    await expect(opts.onWrite({ relPath: '正文/001.txt', content: 'x', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow('任务已中止')
  })

  it('版本写入历史失败（writeOkHistoryFailed）时落 write-recovery 恢复文件并继续抛出', async () => {
    const message = `${C().uiMessages.writeOkHistoryFailed} 细节`
    mocks.repoWrite.mockRejectedValueOnce(new Error(message))
    const opened = await openWorkflowNodeSession(makeInput())
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<unknown>
    }
    await expect(opts.onWrite({ relPath: '正文/001.txt', content: '待恢复', agentId: 'novel-writer', taskId: opened.taskId }))
      .rejects.toThrow(message)
    const dir = join(cwd, '.inkmind', C().paths.workflowRunsDir, 'run-1', 'write-recovery')
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    const saved = JSON.parse(await readFile(join(dir, files[0]!), 'utf-8')) as Record<string, unknown>
    expect(saved).toMatchObject({
      runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: 1, filePath: '正文/001.txt',
      operation: 'create', beforeContent: '', attemptedContent: '待恢复',
    })
  })

  it('write-recovery 异步落盘失败时同步兜底写入恢复文件', async () => {
    mocks.asyncWriteJsonError = new Error('async write boom')
    const message = `${C().uiMessages.writeOkHistoryFailed} 细节`
    mocks.repoWrite.mockRejectedValueOnce(new Error(message))
    await openWorkflowNodeSession(makeInput())
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<unknown>
    }
    await expect(opts.onWrite({ relPath: '正文/001.txt', content: '待恢复', agentId: 'novel-writer', taskId: 'workflow-task-sync' }))
      .rejects.toThrow(message)
    const dir = join(cwd, '.inkmind', C().paths.workflowRunsDir, 'run-1', 'write-recovery')
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    const saved = JSON.parse(await readFile(join(dir, files[0]!), 'utf-8')) as Record<string, unknown>
    expect(saved).toMatchObject({
      runId: 'run-1', nodeId: 'p-1', visit: 1, attempt: 1, filePath: '正文/001.txt',
      operation: 'create', attemptedContent: '待恢复',
    })
    expect(mocks.writeLog).not.toHaveBeenCalledWith('error', 'workflow', expect.stringContaining('write_recovery_failed'))
  })

  it('write-recovery 异步与同步落盘均失败时记录错误日志并继续抛出原错误', async () => {
    mocks.asyncWriteJsonError = new Error('async write boom')
    mocks.syncWriteJsonError = new Error('sync write boom')
    const message = `${C().uiMessages.writeOkHistoryFailed} 细节`
    mocks.repoWrite.mockRejectedValueOnce(new Error(message))
    await openWorkflowNodeSession(makeInput())
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      onWrite: (p: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<unknown>
    }
    await expect(opts.onWrite({ relPath: '正文/001.txt', content: '待恢复', agentId: 'novel-writer', taskId: 'workflow-task-fail' }))
      .rejects.toThrow(message)
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'error', 'workflow', expect.stringContaining('write_recovery_failed path='),
    )
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'error', 'workflow', expect.stringContaining('sync write boom'),
    )
    const dir = join(cwd, '.inkmind', C().paths.workflowRunsDir, 'run-1', 'write-recovery')
    expect(await readdir(dir)).toEqual([])
  })

  it('getWriteBaseline：存在文件返回原文，缺失/.inkmind 路径返回 null', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '001.txt'), '基线', 'utf-8')
    await openWorkflowNodeSession(makeInput())
    const opts = mocks.createDshSession.mock.calls[0]![0] as {
      getWriteBaseline: (relPath: string) => Promise<string | null>
    }
    expect(await opts.getWriteBaseline('正文/001.txt')).toBe('基线')
    expect(await opts.getWriteBaseline('正文/002.txt')).toBeNull()
    expect(await opts.getWriteBaseline('.inkmind/settings.yaml')).toBeNull()
  })
})

describe('disposeWorkflowNodeSession', () => {
  it('销毁会话并清理草稿；空会话安全返回', async () => {
    await disposeWorkflowNodeSession(undefined, { cwd })
    expect(mocks.writeLog).not.toHaveBeenCalled()
    const session = { dispose: vi.fn(async () => undefined) }
    await disposeWorkflowNodeSession(session as never, { cwd, taskId: 'task-x' })
    expect(session.dispose).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(mocks.discardDraftsForTask).toHaveBeenCalledWith('task-x'))
  })

  it('dispose 失败只留痕不抛错', async () => {
    const session = { dispose: vi.fn(async () => { throw new Error('dispose boom') }) }
    await expect(disposeWorkflowNodeSession(session as never, { cwd })).resolves.toBeUndefined()
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('node_session_dispose_failed'))
  })

  it('清理草稿抛错时只留痕不阻断销毁', async () => {
    const session = { dispose: vi.fn(async () => undefined) }
    mocks.discardDraftsForTask.mockImplementationOnce(() => { throw new Error('draft boom') })
    await expect(disposeWorkflowNodeSession(session as never, { cwd, taskId: 'task-fail' })).resolves.toBeUndefined()
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('node_draft_discard_failed'))
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('draft boom'))
  })
})
