/**
 * 03-agent-engine IPC 处理器单元测试
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '@shared/app-config'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockSessionManager } = vi.hoisted(() => ({
  mockSessionManager: {
    chat: vi.fn(),
    switchAgent: vi.fn(),
    newSession: vi.fn(),
    discardSessions: vi.fn(),
    abort: vi.fn(),
    resolveByPath: vi.fn(),
    listAgents: vi.fn(),
    listVersions: vi.fn(),
    getVersionDiff: vi.fn(),
    rollbackVersion: vi.fn(),
    getLiveSession: vi.fn(),
    getRetainedSession: vi.fn(),
    resolveSessionAgent: vi.fn(),
    registerCommandSession: vi.fn(),
    createCommandSession: vi.fn(),
    releaseCommandSessionState: vi.fn(),
    currentPersistKey: vi.fn((novelId: string, sessionId: string) => `inkmind:${novelId}::${sessionId}`),
    releaseRetainedSession: vi.fn(async () => {}),
    retainGoalSession: vi.fn(),
    // 命令执行窗占用：默认放行并返回释放函数（占用语义单测在 session-manager-extra2）
    acquireCommandSlot: vi.fn(() => () => {})
  }
}))

vi.mock('../../../src/main/agent/session-manager.js', () => {
  const MockSessionManager = function MockSessionManager(this: unknown) {
    return mockSessionManager
  }
  return {
    SessionManager: MockSessionManager,
    // 持久会话 ID 契约与生产实现同构（inkmind:${novelId}::${historyKey}）：断言按契约字面值钉住
    persistentSessionId: (novelId: string, historyKey: string) => `inkmind:${novelId}::${historyKey}`
  }
})

const { mockDescribeEffectiveModel, mockGetWorkspaceRoot, mockCreateDshSession } = vi.hoisted(() => ({
  mockDescribeEffectiveModel: vi.fn(),
  mockGetWorkspaceRoot: vi.fn(),
  mockCreateDshSession: vi.fn(),
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  describeEffectiveModel: mockDescribeEffectiveModel,
  createDshSession: mockCreateDshSession,
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
}))

import { registerAgentIpc } from '../../../src/main/ipc/agent.js'
import { getCurrentFile, resetCurrentFileState } from '../../../src/main/agent/current-file.js'

const getNovelIdByWebContents = vi.fn<() => string | null>()
const send = vi.fn<(channel: string, payload?: unknown) => void>()
const onNovelWindowClosed = vi.fn<(handler: (novelId: string) => void) => () => void>(() => () => undefined)
const mockWindowManager = {
  getNovelIdByWebContents,
  getNovelCwd: () => '/novel',
  getWebContents: () => ({ send }),
  onNovelWindowClosed
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

describe('registerAgentIpc', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    resetCurrentFileState()
    getNovelIdByWebContents.mockReturnValue('novel-1')
    registerAgentIpc(mockWindowManager)
  })

  describe('agent:chat', () => {
    it('novelId 为 null 时抛出异常', async () => {
      getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler('agent:chat')
      await expect(handler({ sender: {} }, { agentId: 'general', text: 'hello' })).rejects.toThrow('小说窗口未打开')
    })

    it('验证并调用 sessionManager.chat', async () => {
      mockSessionManager.chat.mockResolvedValue({ reply: 'hi' })
      const handler = getHandler('agent:chat')
      const result = await handler({ sender: {} }, { agentId: 'general', text: 'hello' })
      expect(result).toEqual({ reply: 'hi' })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ agentId: 'general', text: 'hello' }))
    })

    it('从自定义代理切走后的 handoff 不在入口被拒（fromAgentId 为自定义代理 id 形态）', async () => {
      // 渲染层用切换前的 currentAgent.agentId 组装 handoff；自定义代理是一等成员。
      // 入口若按内置词表裁决，这条 chat 会抛「上下文交接代理无效」，切代理后的第一条消息永远发不出去。
      mockSessionManager.chat.mockResolvedValue({ reply: 'ok' })
      const handler = getHandler('agent:chat')
      await handler({ sender: {} }, {
        agentId: 'writer',
        text: '继续写',
        handoff: { fromAgentId: 'my-novel-coach', text: '用户：上一轮的对话\n\n助手：上一轮的回复' },
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        handoff: { fromAgentId: 'my-novel-coach', text: '用户：上一轮的对话\n\n助手：上一轮的回复' },
      }))
    })
  })


  describe('agent:switch', () => {
    it('novelId 为 null 时抛出异常（窗口归属先于作用域裁决）', async () => {
      getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler('agent:switch')
      await expect(handler({ sender: {} }, { agentId: 'writer' })).rejects.toThrow('小说窗口未打开')
      expect(mockSessionManager.switchAgent).not.toHaveBeenCalled()
    })

    it('调用 sessionManager.switchAgent', async () => {
      mockSessionManager.switchAgent.mockResolvedValue({ success: true })
      const handler = getHandler('agent:switch')
      const result = await handler({ sender: {} }, { agentId: 'writer' })
      expect(result).toEqual({ success: true })
      expect(mockSessionManager.switchAgent).toHaveBeenCalledWith('novel-1', 'writer', undefined)
    })
  })

  describe('agent:new-session', () => {
    it('调用 sessionManager.newSession', async () => {
      mockSessionManager.newSession.mockResolvedValue({ sessionId: 's1' })
      const handler = getHandler('agent:new-session')
      const result = await handler({ sender: {} }, { agentId: 'writer' })
      expect(result).toEqual({ sessionId: 's1' })
      expect(mockSessionManager.newSession).toHaveBeenCalledWith('novel-1', 'writer', undefined)
    })

    it('agentId 可选', async () => {
      mockSessionManager.newSession.mockResolvedValue({ sessionId: 's1' })
      const handler = getHandler('agent:new-session')
      const result = await handler({ sender: {} }, {})
      expect(result).toEqual({ sessionId: 's1' })
      expect(mockSessionManager.newSession).toHaveBeenCalledWith('novel-1', undefined, undefined)
    })
  })

  describe('agent:clear-session', () => {
    it('单键销毁：调用 sessionManager.discardSessions', async () => {
      mockSessionManager.discardSessions.mockResolvedValue({ discarded: ['s1'] })
      const handler = getHandler('agent:clear-session')
      const result = await handler({ sender: {} }, { sessionId: 's1' })
      expect(result).toEqual({ discarded: ['s1'] })
      expect(mockSessionManager.discardSessions).toHaveBeenCalledWith('novel-1', ['s1'])
    })

    it('批量销毁：sessionIds 原样透传（免逐条往返）', async () => {
      mockSessionManager.discardSessions.mockResolvedValue({ discarded: ['s1', 's2'] })
      const handler = getHandler('agent:clear-session')
      const result = await handler({ sender: {} }, { sessionIds: ['s1', 's2'] })
      expect(result).toEqual({ discarded: ['s1', 's2'] })
      expect(mockSessionManager.discardSessions).toHaveBeenCalledWith('novel-1', ['s1', 's2'])
    })

    it('单键与批量同传时合并去重前的有序并集', async () => {
      mockSessionManager.discardSessions.mockResolvedValue({ discarded: [] })
      const handler = getHandler('agent:clear-session')
      await handler({ sender: {} }, { sessionId: 's1', sessionIds: ['s2'] })
      expect(mockSessionManager.discardSessions).toHaveBeenCalledWith('novel-1', ['s1', 's2'])
    })

    it('两个键都缺省时拒绝（空销毁恒为契约违约）', async () => {
      const handler = getHandler('agent:clear-session')
      await expect(handler({ sender: {} }, {})).rejects.toThrow('会话 ID 无效')
    })
  })

  describe('agent:abort', () => {
    it('调用 sessionManager.abort', async () => {
      mockSessionManager.abort.mockResolvedValue({ success: true })
      const handler = getHandler('agent:abort')
      const result = await handler({ sender: {} }, { taskId: 't1' })
      expect(result).toEqual({ success: true })
      expect(mockSessionManager.abort).toHaveBeenCalledWith('novel-1', 't1')
    })

    it('taskId 可选', async () => {
      mockSessionManager.abort.mockResolvedValue({ success: true })
      const handler = getHandler('agent:abort')
      const result = await handler({ sender: {} }, {})
      expect(result).toEqual({ success: true })
      expect(mockSessionManager.abort).toHaveBeenCalledWith('novel-1', undefined)
    })
  })

  describe('agent:resolve-by-path', () => {
    it('调用 sessionManager.resolveByPath', async () => {
      mockSessionManager.resolveByPath.mockResolvedValue({ agentId: 'writer' })
      const handler = getHandler('agent:resolve-by-path')
      const result = await handler({ sender: {} }, { path: '正文/ch1.md' })
      expect(result).toEqual({ agentId: 'writer' })
      expect(mockSessionManager.resolveByPath).toHaveBeenCalledWith('novel-1', '正文/ch1.md')
    })
  })


  describe('agent:current-file-set', () => {
    it('上报合法路径 → accepted=true 并落入该小说窗口的镜像', async () => {
      const handler = getHandler('agent:current-file-set')
      const result = await handler({ sender: {} }, { path: '正文/ch1.md' })
      expect(result).toEqual({ accepted: true })
      expect(getCurrentFile('novel-1')).toEqual({ path: '正文/ch1.md', initialized: true })
    })

    it('上报 null → accepted=true 且镜像记为「明确无选中」', async () => {
      await getHandler('agent:current-file-set')({ sender: {} }, { path: '正文/ch1.md' })
      const result = await getHandler('agent:current-file-set')({ sender: {} }, { path: null })
      expect(result).toEqual({ accepted: true })
      expect(getCurrentFile('novel-1')).toEqual({ path: null, initialized: true })
    })

    it('缺省 data（渲染层上报体为空）按「明确无选中」处理，不抛错', async () => {
      const result = await getHandler('agent:current-file-set')({ sender: {} }, undefined)
      expect(result).toEqual({ accepted: true })
      expect(getCurrentFile('novel-1')).toEqual({ path: null, initialized: true })
    })

    it('脏上报 → accepted=false 且不覆盖既有合法值（同步失败不打断用户编辑）', async () => {
      await getHandler('agent:current-file-set')({ sender: {} }, { path: '正文/ch1.md' })
      const result = await getHandler('agent:current-file-set')({ sender: {} }, { path: '/etc/passwd' })
      expect(result).toEqual({ accepted: false })
      expect(getCurrentFile('novel-1').path).toBe('正文/ch1.md')
    })

    it('关窗钩子清掉镜像：关窗后在途后台任务读不到已无对应的选中项', async () => {
      await getHandler('agent:current-file-set')({ sender: {} }, { path: '正文/ch1.md' })
      expect(onNovelWindowClosed.mock.calls.length).toBeGreaterThan(0)
      for (const [hook] of onNovelWindowClosed.mock.calls) hook('novel-1')
      expect(getCurrentFile('novel-1')).toEqual({ path: null, initialized: false })
    })
  })


  // 一致性检查不再有独立 IPC 入口：路由由主进程按 agentId 裁决，
  // 故此处只钉「该频道确已退役」——留着空壳频道会让下一个人以为还有第二条入口。
  describe('agent:consistency-check（已退役）', () => {
    it('频道不再注册', () => {
      expect(handlers.has('agent:consistency-check')).toBe(false)
    })
  })


  describe('agent:list', () => {
    it('调用 sessionManager.listAgents', async () => {
      const agents = [{ agentId: 'writer', label: '写作代理' }]
      mockSessionManager.listAgents.mockResolvedValue(agents)
      const handler = getHandler('agent:list')
      const result = await handler({ sender: {} })
      expect(result).toEqual(agents)
      expect(mockSessionManager.listAgents).toHaveBeenCalled()
    })
  })

  describe('版本历史 IPC', () => {
    it('列表支持文件筛选与分页参数', async () => {
      mockSessionManager.listVersions.mockResolvedValue({ items: [], nextCursor: 'next' })
      const handler = getHandler('agent:version-list')
      const result = await handler({ sender: {} }, { filePath: '正文/a.md', limit: 10, cursor: 'b'.repeat(40) })
      expect(result).toEqual({ items: [], nextCursor: 'next' })
      expect(mockSessionManager.listVersions).toHaveBeenCalledWith('novel-1', { filePath: '正文/a.md', limit: 10, cursor: 'b'.repeat(40), source: undefined })
    })

    it('来源筛选透传到会话管理器', async () => {
      mockSessionManager.listVersions.mockResolvedValue({ items: [], files: [] })
      await getHandler('agent:version-list')({ sender: {} }, { source: 'ai' })
      expect(mockSessionManager.listVersions).toHaveBeenCalledWith('novel-1', { filePath: undefined, cursor: undefined, limit: undefined, source: 'ai' })
    })

    it('diff 与回滚传递 versionId 和 force', async () => {
      mockSessionManager.getVersionDiff.mockResolvedValue({ versionId: 'a'.repeat(40) })
      mockSessionManager.rollbackVersion.mockResolvedValue({ success: false, reason: 'working-tree-changed' })
      const diff = await getHandler('agent:version-diff')({ sender: {} }, { versionId: 'a'.repeat(40) })
      const rollback = await getHandler('agent:version-rollback')({ sender: {} }, { versionId: 'a'.repeat(40), force: true })
      expect(diff).toEqual({ versionId: 'a'.repeat(40) })
      expect(rollback).toEqual({ success: false, reason: 'working-tree-changed' })
    })

    it.each([
      ['agent:version-list', { filePath: '../secret.md' }],
      ['agent:version-list', { cursor: 'invalid' }],
      ['agent:version-list', { limit: 0 }],
      ['agent:version-list', { source: 'system' }],
      ['agent:version-diff', { versionId: 'invalid' }],
      ['agent:version-rollback', { versionId: 'a'.repeat(40), force: 'yes' }],
    ])('拒绝非法参数 %s', async (channel, data) => {
      await expect(getHandler(channel as string)({ sender: {} }, data)).rejects.toThrow()
      expect(mockSessionManager.listVersions).not.toHaveBeenCalled()
      expect(mockSessionManager.getVersionDiff).not.toHaveBeenCalled()
      expect(mockSessionManager.rollbackVersion).not.toHaveBeenCalled()
    })
  })

  describe('agent:batch-generate', () => {
    it('正文目标直接受理，草稿/自动确认字段已下线（不再透传给会话）', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      // draftMode / autoConfirm 随审阅车道一并退役：即便请求携带也不得进入会话载荷
      const result = await getHandler('agent:batch-generate')({ sender: {} }, {
        agentId: 'writer', targets: [{ path: `${C().dirNames.mainText}/ch1.md`, description: '第一章简介 $&' }], draftMode: true, autoConfirm: true,
      })
      expect(result).toEqual({ accepted: true })
      const payload = mockSessionManager.chat.mock.calls[0][1] as Record<string, unknown>
      expect(payload).not.toHaveProperty('draftMode')
      expect(payload).not.toHaveProperty('autoConfirm')
      expect(payload).toMatchObject({ agentId: 'writer', actionType: 'generate', batchTargets: [{ path: `${C().dirNames.mainText}/ch1.md` }] })
      // 描述是自由文本：模板替换不得把 $& 当替换模式二次解释
      expect(String(payload.text)).toContain('第一章简介 $&')
    })

    it('设计目标同样直接受理（无任何章节级门禁）', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await expect(getHandler('agent:batch-generate')({ sender: {} }, {
        agentId: 'writer', targets: [{ path: '设计/世界观.md' }],
      })).resolves.toEqual({ accepted: true })
    })

    it('targets 为空时拒绝', async () => {
      const handler = getHandler('agent:batch-generate')
      await expect(handler({ sender: {} }, { agentId: 'writer', instruction: 'x', targets: [] }))
        .rejects.toThrow('批量目标参数无效')
    })

    it('targets 超过 50 个时拒绝', async () => {
      const handler = getHandler('agent:batch-generate')
      const targets = Array.from({ length: 51 }, (_, i) => ({ path: `正文/ch${i}.md` }))
      await expect(handler({ sender: {} }, { agentId: 'writer', instruction: 'x', targets }))
        .rejects.toThrow('批量目标参数无效')
    })

  })

  describe('agent:batch-generate 退役入参', () => {
    it('autoConfirm / draftMode 不再是受校验的入参（携带不报错也不生效）', async () => {
      const handler = getHandler('agent:batch-generate')
      // 请求直接受理，两个退役字段既不校验也不透传
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await expect(handler({ sender: {} }, {
        agentId: 'writer', instruction: 'x',
        targets: [{ path: '设计/世界观.md' }],
        autoConfirm: 'yes',
        draftMode: 'true',
      })).resolves.toEqual({ accepted: true })
      const payload = mockSessionManager.chat.mock.calls[0][1] as Record<string, unknown>
      expect(payload).not.toHaveProperty('autoConfirm')
      expect(payload).not.toHaveProperty('draftMode')
    })
  })

  describe('agent:article-rewrite', () => {
    it('文章重写', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      const handler = getHandler('agent:article-rewrite')
      const data = {
        agentId: 'writer',
        sourcePath: '正文/ch1.md',
        options: { style: 'preserve', perspective: 'preserve', tense: 'preserve', lengthControl: 'preserve' },
        instruction: 'rewrite article'
      }
      const result = await handler({ sender: {} }, data)
      expect(result).toEqual({ accepted: true })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        agentId: 'writer',
        actionType: 'rewrite',
        sourcePath: '正文/ch1.md',
        sessionId: 'rewrite:正文/ch1.md',
      }))
    })

    it('使用自定义长度百分比', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      const handler = getHandler('agent:article-rewrite')
      const data = {
        agentId: 'writer',
        sourcePath: '正文/ch1.md',
        options: { style: 'ornate', perspective: 'first-person', tense: 'past', lengthControl: 'custom', customLengthPercent: 200 }
      }
      const result = await handler({ sender: {} }, data)
      expect(result).toEqual({ accepted: true })
      const callArgs = mockSessionManager.chat.mock.calls[0] as unknown[]
      const chatData = callArgs[1] as Record<string, unknown>
      // customLengthPercent 映射到重写指令的「长度：」行，断言精确上下文而非孤立百分比
      expect(chatData.text).toContain('长度：长度调整为200%')
    })

    it('customLengthPercent 越界时拒绝（生效域 [50, 200]，与 UI 滑块一致）', async () => {
      const handler = getHandler('agent:article-rewrite')
      const base = { agentId: 'writer', sourcePath: '正文/ch1.md', options: { style: 'preserve', perspective: 'preserve', tense: 'preserve', lengthControl: 'custom' } }
      await expect(handler({ sender: {} }, { ...base, options: { ...base.options, customLengthPercent: 49 } }))
        .rejects.toThrow('自定义长度参数无效')
      await expect(handler({ sender: {} }, { ...base, options: { ...base.options, customLengthPercent: 201 } }))
        .rejects.toThrow('自定义长度参数无效')
    })

    it('非法枚举选项被拒绝', async () => {
      const handler = getHandler('agent:article-rewrite')
      await expect(handler({ sender: {} }, {
        agentId: 'writer', sourcePath: '正文/ch1.md',
        options: { style: 'invalid', perspective: 'preserve', tense: 'preserve', lengthControl: 'preserve' },
      })).rejects.toThrow('文章重写选项无效')
    })
  })

  describe('handler registration', () => {
    it('应该注册所有 agent handler', () => {
      const channels = [
        'agent:chat', 'agent:switch', 'agent:new-session',
        'agent:clear-session', 'agent:abort', 'agent:resolve-by-path', 'agent:effective-model',
        'agent:list',
        'agent:version-list', 'agent:version-diff', 'agent:version-rollback', 'agent:batch-generate',
        'agent:article-rewrite', 'agent:command-run'
      ]
      for (const channel of channels) {
        expect(handlers.has(channel)).toBe(true)
      }
    })
  })

  describe('agent:command-run', () => {
    it('白名单外命令被拒绝（仅支持 compact/goal）', async () => {
      const handler = getHandler('agent:command-run')
      await expect(handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'rm' }))
        .rejects.toThrow('不支持的会话命令')
      expect(mockSessionManager.getLiveSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
    })

    it('无存活会话：经 SessionManager 完整装配临时会话执行后销毁并清理写入归属，goal 变更转发渲染层', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('writer')
      const runCommand = vi.fn().mockResolvedValue({ success: true, output: '压缩完成' })
      const dispose = vi.fn().mockResolvedValue(undefined)
      let goalChanged: ((goal: unknown) => void) | undefined
      mockSessionManager.createCommandSession.mockImplementation(async (options: { onGoalChanged?: (goal: unknown) => void }) => {
        goalChanged = options.onGoalChanged
        return { runCommand, dispose }
      })
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'compact', input: '附加参数' })
      expect(result).toEqual({ success: true, output: '压缩完成' })
      // 建临时会话前先释放同键空闲保留句柄（否则 resume/create 同名冲突）
      expect(mockSessionManager.releaseRetainedSession).toHaveBeenCalledWith('novel-1', 's1')
      // 首个交互就是命令时也登记持久键，之后切代理不会 resume 到旧稳定键
      expect(mockSessionManager.registerCommandSession).toHaveBeenCalledWith('novel-1', 's1', '/novel', 'writer')
      // 完整身份装配（scope/身份/直写车道）交给 SessionManager，不在 IPC 层裸建会话
      expect(mockSessionManager.createCommandSession).toHaveBeenCalledWith(expect.objectContaining({
        novelId: 'novel-1',
        sessionId: 's1',
        cwd: '/novel',
        agentId: 'writer',
        persistentId: 'inkmind:novel-1::s1',
        sandboxMode: expect.any(String),
      }))
      expect(mockCreateDshSession).not.toHaveBeenCalled()
      expect(runCommand).toHaveBeenCalledWith('compact', '附加参数')
      // 执行后立即销毁（临时会话不驻留）并清理写入归属
      expect(dispose).toHaveBeenCalledOnce()
      expect(mockSessionManager.releaseCommandSessionState).toHaveBeenCalledWith('novel-1', 's1')
      // onGoalChanged 回调 → AGENT_GOAL_CHANGED 广播（载荷与 runChat 转发同构）
      const goal = { id: 'g1', objective: '写完第一章', phase: 'active', roundsStarted: 1, maxGoalRounds: 5 }
      goalChanged!(goal)
      expect(send).toHaveBeenCalledWith('agent:goal-changed', { novelId: 'novel-1', sessionId: 's1', goal })
    })

    it('存活会话优先：直接在其上执行命令，不创建临时会话', async () => {
      const runCommand = vi.fn().mockResolvedValue({ success: true, output: '目标已解除' })
      mockSessionManager.getLiveSession.mockReturnValue({ runCommand })
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'goal', input: '解除' })
      expect(result).toEqual({ success: true, output: '目标已解除' })
      expect(mockSessionManager.getLiveSession).toHaveBeenCalledWith('novel-1', 's1')
      expect(runCommand).toHaveBeenCalledWith('goal', '解除')
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
      // 存活会话直用：不触碰保留句柄
      expect(mockSessionManager.releaseRetainedSession).not.toHaveBeenCalled()
    })

    it('goal 命中空闲保留会话：直接执行且不释放，避免官方 Goal Round 被取消并 paused', async () => {
      const runCommand = vi.fn().mockResolvedValue({ success: true, output: 'Goal updated' })
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.getRetainedSession.mockReturnValue({ runCommand })
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'goal', input: '优化全书正文' })
      expect(result).toEqual({ success: true, output: 'Goal updated' })
      expect(runCommand).toHaveBeenCalledWith('goal', '优化全书正文')
      expect(mockSessionManager.releaseRetainedSession).not.toHaveBeenCalled()
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
    })

    it('goal 成功后转保留句柄而非销毁（否则激活态随句柄消失，第 1 轮永不执行）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.getRetainedSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('general')
      const dispose = vi.fn().mockResolvedValue(undefined)
      const runCommand = vi.fn().mockResolvedValue({ success: true, output: 'Goal created' })
      mockSessionManager.createCommandSession.mockResolvedValue({ runCommand, dispose })
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'goal', input: '写完第一章' })

      expect(result).toEqual({ success: true, output: 'Goal created' })
      // 关键：goal 的 activation / Goal Round 是 Session 对象的进程内状态，
      // dispose 会让第 1 轮永远不跑（目标建了、状态条也在，却零产出）。
      expect(dispose).not.toHaveBeenCalled()
      expect(mockSessionManager.releaseCommandSessionState).not.toHaveBeenCalled()
      expect(mockSessionManager.retainGoalSession).toHaveBeenCalledWith('novel-1', 's1', expect.objectContaining({ runCommand }))
    })

    it('goal 命令失败仍按原语义即时销毁临时会话', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.getRetainedSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('general')
      const dispose = vi.fn().mockResolvedValue(undefined)
      mockSessionManager.createCommandSession.mockResolvedValue({
        runCommand: vi.fn().mockResolvedValue({ success: false, error: 'A goal is already active' }),
        dispose,
      })
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'goal', input: 'x' })

      expect(result).toMatchObject({ success: false })
      expect(dispose).toHaveBeenCalledOnce()
      expect(mockSessionManager.releaseCommandSessionState).toHaveBeenCalledWith('novel-1', 's1')
      expect(mockSessionManager.retainGoalSession).not.toHaveBeenCalled()
    })

    it('compact 走临时会话且执行后销毁（与 goal 的保留语义区分）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('general')
      const dispose = vi.fn().mockResolvedValue(undefined)
      mockSessionManager.createCommandSession.mockResolvedValue({
        runCommand: vi.fn().mockResolvedValue({ success: true, output: '压缩完成' }),
        dispose,
      })
      const handler = getHandler('agent:command-run')
      await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'compact' })

      expect(dispose).toHaveBeenCalledOnce()
      expect(mockSessionManager.releaseCommandSessionState).toHaveBeenCalledWith('novel-1', 's1')
      expect(mockSessionManager.retainGoalSession).not.toHaveBeenCalled()
    })

    it('建会话失败不留下写入归属，也不销毁未建成的会话', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('general')
      mockSessionManager.createCommandSession.mockRejectedValueOnce(new Error('模型供应商未配置'))
      const handler = getHandler('agent:command-run')
      const result = await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'compact' })
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('模型供应商未配置') })
      expect(mockSessionManager.releaseCommandSessionState).not.toHaveBeenCalled()
    })

    it('无存活会话时 resume 的是当前生效持久键（切代理/回退后的键，不是稳定键）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      mockSessionManager.resolveSessionAgent.mockReturnValue('general')
      // 切代理后当前生效键已旋转；命令面若从 sessionId 反推稳定键，会 resume 旧身份的日志
      mockSessionManager.currentPersistKey.mockReturnValueOnce('inkmind:novel-1::s1::general')
      const runCommand = vi.fn().mockResolvedValue({ success: true })
      mockSessionManager.createCommandSession.mockResolvedValue({ runCommand, dispose: vi.fn().mockResolvedValue(undefined) })
      const handler = getHandler('agent:command-run')
      await handler({ sender: {} }, { novelId: 'novel-1', sessionId: 's1', command: 'compact' })
      expect(mockSessionManager.currentPersistKey).toHaveBeenCalledWith('novel-1', 's1')
      expect(mockSessionManager.createCommandSession).toHaveBeenCalledWith(expect.objectContaining({
        persistentId: 'inkmind:novel-1::s1::general',
      }))
    })
  })
  describe('agent:effective-model', () => {
    it('工作空间就绪时返回生效模型', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      const model = { providerId: 'p1', providerName: '深度求索', modelId: 'm1', contextWindow: 128000 }
      mockDescribeEffectiveModel.mockResolvedValue(model)
      const handler = getHandler('agent:effective-model')
      await expect(handler({ sender: {} }, { agentId: 'general' })).resolves.toEqual({ model })
      expect(mockDescribeEffectiveModel).toHaveBeenCalledWith(expect.stringContaining('.inkmind'), 'general', undefined)
    })

    it('未绑定且无全局默认模型时 model 为 null', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockDescribeEffectiveModel.mockResolvedValue(null)
      const handler = getHandler('agent:effective-model')
      await expect(handler({ sender: {} }, { agentId: 'general' })).resolves.toEqual({ model: null })
    })

    it('工作空间未初始化时抛出中文错误', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('agent:effective-model')
      await expect(handler({ sender: {} }, { agentId: 'general' })).rejects.toThrow('工作空间未初始化')
    })

    it('非法代理 ID 被拒绝', async () => {
      // 非法 ID 需真实读一次工作空间自定义代理注册表：canonical 路径守卫要求工作空间根与
      // .inkmind 目录真实存在（rootRealPath 对不存在根抛「工作空间根目录不存在」），
      // 故此处用 mkdtemp 建真实目录，注册表缺失（allowMissing）按空清单裁决。
      const root = await mkdtemp(join(tmpdir(), 'inkmind-agent-'))
      try {
        await mkdir(join(root, INKMIND_DIR), { recursive: true })
        mockGetWorkspaceRoot.mockResolvedValue(root)
        const handler = getHandler('agent:effective-model')
        await expect(handler({ sender: {} }, { agentId: 'no-such-agent' })).rejects.toThrow('代理 ID 无效')
        // 注册表为空 → 非法 ID 不放行，且不触达模型解析
        expect(mockDescribeEffectiveModel).not.toHaveBeenCalled()
      } finally {
        await rmWithRetry(root)
      }
    })
  })
})