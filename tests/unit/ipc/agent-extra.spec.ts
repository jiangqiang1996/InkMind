/**
 * 03-agent-engine IPC 处理器补充单元测试（覆盖 agent.spec.ts 未触及的解析分支）
 *
 * 覆盖：
 * - optionalRecord 的 data === undefined 分支（new-session）
 * - parseChatRequest：sourcePath/floating/selectionId/旧 userContextFiles 拒绝/selectionRange/actionType 校验
 * - agent:version-list data === undefined 的 {} 默认分支
 * - agent:version-rollback content 校验与透传
 * - agent:fork-session 消息操作参数解析（targetId/sessionId/targetSessionId 透传与校验）
 * - buildBatchGenerateInstruction 的 description/instruction 空值分支
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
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
    clearSession: vi.fn(),
    abort: vi.fn(),
    updatePending: vi.fn(),
    forkSession: vi.fn(),
    resolveByPath: vi.fn(),
    listAgents: vi.fn(),
    listVersions: vi.fn(),
    getVersionDiff: vi.fn(),
    rollbackVersion: vi.fn(),
    getLiveSession: vi.fn(),
    resolveSessionAgent: vi.fn(),
    registerCommandSession: vi.fn(),
    createCommandSession: vi.fn(),
    releaseCommandSessionState: vi.fn(),
    currentPersistKey: vi.fn((novelId: string, sessionId: string) => `inkmind:${novelId}::${sessionId}`),
    releaseRetainedSession: vi.fn(async () => {}),
    // 命令执行窗占用：默认放行并返回释放函数（占用语义单测在 session-manager-extra2）
    acquireCommandSlot: vi.fn<() => (() => void) | null>(() => () => {})
  }
}))

vi.mock('../../../src/main/agent/session-manager.js', () => {
  const MockSessionManager = function MockSessionManager(this: unknown) {
    return mockSessionManager
  }
  return {
    SessionManager: MockSessionManager,
    // 持久会话 ID 拼装为纯函数：桩同构保留（command-run 装配临时会话时消费）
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

const { mockConsumeSelectionTicket } = vi.hoisted(() => ({
  mockConsumeSelectionTicket: vi.fn(),
}))
vi.mock('../../../src/main/agent/task-read-grant.js', () => ({
  peekSelectionTicket: mockConsumeSelectionTicket,
  consumeSelectionTicket: mockConsumeSelectionTicket,
}))

import { registerAgentIpc, getSessionManager } from '../../../src/main/ipc/agent.js'

const getNovelIdByWebContents = vi.fn<() => string | null>()
const getNovelCwd = vi.fn<() => string | null>()
const mockWindowManager = {
  getNovelIdByWebContents,
  getNovelCwd,
  getWebContents: vi.fn(() => null),
  onNovelWindowClosed: vi.fn(() => () => undefined)
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

describe('registerAgentIpc 补充覆盖', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    getNovelIdByWebContents.mockReturnValue('novel-1')
    mockConsumeSelectionTicket.mockReturnValue({ novelId: 'novel-1', cwd: '/novel', entries: [] })
    registerAgentIpc(mockWindowManager)
  })

  it('注册后 getSessionManager 返回构造的会话管理器单例（跨模块清理钩子消费契约）', () => {
    expect(getSessionManager()).toBe(mockSessionManager)
  })

  describe('agent:new-session', () => {
    it('data 为 undefined 时 agentId 解析为 undefined（optionalRecord 短路分支）', async () => {
      mockSessionManager.newSession.mockResolvedValue({ sessionId: 's1' })
      const result = await getHandler(C().ipcChannels.AGENT_NEW_SESSION)({ sender: {} }, undefined)
      expect(result).toEqual({ sessionId: 's1' })
      expect(mockSessionManager.newSession).toHaveBeenCalledWith('novel-1', undefined, undefined)
    })
  })

  describe('agent:chat 浮动助手参数', () => {
    it('sourcePath 与 floating=true 合法时透传给 chat', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', sourcePath: '正文/a.md', floating: true,
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        sourcePath: '正文/a.md',
        floating: true,
      }))
    })

    it('floating 非布尔时拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', floating: 'x',
      })).rejects.toThrow('浮动助手参数无效')
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
    })

    it('floating=true 但缺少 sourcePath 时拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', floating: true,
      })).rejects.toThrow('浮动助手必须指定源文件')
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
    })
  })

  describe('agent:chat 上下文文件与技能参数', () => {
    it('selectionId 透传并消费主进程票据', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: { id: 9 } }, {
        agentId: 'novel-general', text: 'hi', selectionId: 'ticket-1',
      })
      expect(mockConsumeSelectionTicket).toHaveBeenCalledWith('ticket-1', 9, 'novel-1')
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        selection: { novelId: 'novel-1', cwd: '/novel', entries: [] },
      }))
      expect(mockSessionManager.chat.mock.calls[0][1]).not.toHaveProperty('selectionId')
    })

    it('selectedText 按字面透传：保留缩进/换行与纯空白选区；非法形态拒绝', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      const literal = '  第一段\n    缩进行  '
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectedText: literal,
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ selectedText: literal }))

      mockSessionManager.chat.mockClear()
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectedText: '   ',
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ selectedText: '   ' }))

      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectedText: 42,
      })).rejects.toThrow('选中文本无效')
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectedText: 'x'.repeat(C().validation.chatTextMaxLength + 1),
      })).rejects.toThrow('选中文本无效')
    })

    it('userContextFiles 裸路径拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: { id: 9 } }, {
        agentId: 'novel-general', text: 'hi', userContextFiles: ['a.md', 'b.md'],
      })).rejects.toThrow('上下文文件必须通过选择票据提交')
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
    })

    it('旧 userContextFiles 非数组同样拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: { id: 9 } }, {
        agentId: 'novel-general', text: 'hi', userContextFiles: 'nope',
      })).rejects.toThrow('上下文文件必须通过选择票据提交')
    })

    it('skillIds 通道已移除：请求载荷里的 skillIds 一律忽略，正文逐字透传（官方手势入口）', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: '/de-ai-flavor 处理第三章', skillIds: ['de-ai-flavor'],
      })
      // 技能正文由官方 dsh-tool-skill 手势监听器按注册表注入，主进程不接收技能清单
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        text: '/de-ai-flavor 处理第三章',
      }))
      const data = mockSessionManager.chat.mock.calls[0][1] as Record<string, unknown>
      expect(data).not.toHaveProperty('skillIds')
    })
  })

  describe('agent:chat selectionRange 校验', () => {
    it('合法选区透传', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: { startLine: 1, endLine: 3 },
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        selectionRange: { startLine: 1, endLine: 3 },
      }))
    })

    it('非对象选区拒绝（requireRecord）', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: 'x',
      })).rejects.toThrow('选区范围无效')
    })

    it('startLine 非整数拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: { startLine: 1.5, endLine: 2 },
      })).rejects.toThrow('选区范围无效')
    })

    it('endLine 非整数拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: { startLine: 1, endLine: 1.5 },
      })).rejects.toThrow('选区范围无效')
    })

    it('startLine 小于 1 拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: { startLine: 0, endLine: 1 },
      })).rejects.toThrow('选区范围无效')
    })

    it('endLine 小于 startLine 拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', selectionRange: { startLine: 2, endLine: 1 },
      })).rejects.toThrow('选区范围无效')
    })
  })

  describe('agent:chat actionType 校验', () => {
    it('合法 actionType 透传', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', actionType: 'rewrite',
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        actionType: 'rewrite',
      }))
    })

    it('白名单外的字符串 actionType 拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', actionType: 'bogus',
      })).rejects.toThrow('操作类型无效')
    })

    it('非字符串 actionType 拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', actionType: 123,
      })).rejects.toThrow('操作类型无效')
    })
  })

  describe('agent:version-list / agent:version-rollback', () => {
    it('version-list data 为 undefined 时使用 {} 默认值（全部筛选项 undefined）', async () => {
      mockSessionManager.listVersions.mockResolvedValue({ items: [] })
      await getHandler(C().ipcChannels.AGENT_VERSION_LIST)({ sender: {} }, undefined)
      expect(mockSessionManager.listVersions).toHaveBeenCalledWith('novel-1', {
        filePath: undefined, cursor: undefined, limit: undefined, source: undefined,
      })
    })

    it('rollback content 非字符串时拒绝', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_VERSION_ROLLBACK)({ sender: {} }, {
        versionId: 'a'.repeat(40), content: 123,
      })).rejects.toThrow('恢复内容参数无效')
      expect(mockSessionManager.rollbackVersion).not.toHaveBeenCalled()
    })

    it('rollback content 合法时与 versionId 一并透传（force 缺省为 undefined）', async () => {
      mockSessionManager.rollbackVersion.mockResolvedValue({ success: true })
      await getHandler(C().ipcChannels.AGENT_VERSION_ROLLBACK)({ sender: {} }, {
        versionId: 'a'.repeat(40), content: 'abc',
      })
      expect(mockSessionManager.rollbackVersion).toHaveBeenCalledWith('novel-1', 'a'.repeat(40), undefined, 'abc')
    })
  })

  describe('agent:chat 临时模型与思考档位参数', () => {
    it('合法 modelId 透传给 chat', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', modelId: 'deepseek:deepseek-chat',
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        modelId: 'deepseek:deepseek-chat',
      }))
    })
    it('合法 thinkingLevel 透传给 chat（会话临时变体不静默丢弃）', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', thinkingLevel: 'high',
      })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        thinkingLevel: 'high',
      }))
    })
    it('缺省 modelId 与 thinkingLevel 时透传 undefined（走生效绑定逻辑）', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, { agentId: 'novel-general', text: 'hi' })
      const payload = mockSessionManager.chat.mock.calls.at(-1)![1] as Record<string, unknown>
      expect(payload.modelId).toBeUndefined()
      expect(payload.thinkingLevel).toBeUndefined()
    })

    it.each([
      ['无冒号形态', 'nodeepseek-chat'],
      ['非字符串', 123],
      ['空白串', '   '],
      ['超长', `${'p'.repeat(100)}:${'m'.repeat(200)}`],
    ])('非法 modelId 拒绝：%s', async (_label, modelId) => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', modelId,
      })).rejects.toThrow('临时模型参数无效')
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
    })

    it.each([
      ['词表外档位', 'turbo'],
      ['非字符串', 7],
      ['空白串', '   '],
    ])('非法 thinkingLevel 拒绝：%s', async (_label, thinkingLevel) => {
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, {
        agentId: 'novel-general', text: 'hi', thinkingLevel,
      })).rejects.toThrow('思考档位参数无效')
      expect(mockSessionManager.chat).not.toHaveBeenCalled()
    })
  })

  describe('agent:effective-model 临时覆盖预览', () => {
    it('modelId 透传给 describeEffectiveModel', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockDescribeEffectiveModel.mockResolvedValue({ model: null })
      await getHandler(C().ipcChannels.AGENT_EFFECTIVE_MODEL)({ sender: {} }, {
        agentId: 'novel-general', modelId: 'deepseek:deepseek-chat',
      })
      expect(mockDescribeEffectiveModel).toHaveBeenCalledWith(expect.any(String), 'novel-general', 'deepseek:deepseek-chat')
    })

    it('缺省 modelId 时覆盖参为 undefined（按生效绑定预览）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/ws')
      mockDescribeEffectiveModel.mockResolvedValue({ model: null })
      await getHandler(C().ipcChannels.AGENT_EFFECTIVE_MODEL)({ sender: {} }, { agentId: 'novel-general' })
      expect(mockDescribeEffectiveModel).toHaveBeenCalledWith(expect.any(String), 'novel-general', undefined)
    })

    it('非法 modelId 拒绝且不触达 describeEffectiveModel', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_EFFECTIVE_MODEL)({ sender: {} }, {
        agentId: 'novel-general', modelId: 'nocolon',
      })).rejects.toThrow('临时模型参数无效')
      expect(mockDescribeEffectiveModel).not.toHaveBeenCalled()
    })
  })

  describe('agent:switch 自定义代理注册表', () => {
    it('工作空间注册的自定义代理 ID 放行到 switchAgent', async () => {
      const root = await mkdtemp(join(tmpdir(), 'inkmind-agent-extra-'))
      try {
        const agentDir = join(root, INKMIND_DIR, C().paths.agentDir)
        await mkdir(agentDir, { recursive: true })
        await writeFile(join(agentDir, C().paths.customAgentsFile), JSON.stringify({
          agents: [{ id: 'custom-a', name: '自定义甲', instructions: '写正文' }],
        }), 'utf-8')
        mockGetWorkspaceRoot.mockResolvedValue(root)
        mockSessionManager.switchAgent.mockResolvedValue({ success: true })
        const result = await getHandler(C().ipcChannels.AGENT_SWITCH)({ sender: {} }, { agentId: 'custom-a' })
        expect(result).toEqual({ success: true })
        expect(mockSessionManager.switchAgent).toHaveBeenCalledWith('novel-1', 'custom-a', undefined)
      } finally {
        await rmWithRetry(root)
      }
    })

    it('未注册 ID 仍被拒绝（注册表外一律不放行）', async () => {
      const root = await mkdtemp(join(tmpdir(), 'inkmind-agent-extra-'))
      try {
        await mkdir(join(root, INKMIND_DIR, C().paths.agentDir), { recursive: true })
        mockGetWorkspaceRoot.mockResolvedValue(root)
        await expect(getHandler(C().ipcChannels.AGENT_SWITCH)({ sender: {} }, { agentId: 'custom-a' }))
          .rejects.toThrow('代理 ID 无效')
        expect(mockSessionManager.switchAgent).not.toHaveBeenCalled()
      } finally {
        await rmWithRetry(root)
      }
    })
  })

  describe('agent:command-run 临时会话装配', () => {
    // 命令 id 集合真源 shared/types/agent 的 SESSION_COMMANDS（main 入口与渲染层内置命令表同源）：compact
    const run = (data: unknown) => getHandler(C().ipcChannels.AGENT_COMMAND_RUN)({ sender: {} }, data)
    const base = { sessionId: 's1', command: 'compact' }

    it('无存活会话且窗口已关：以失败结果回报「小说窗口未打开」', async () => {
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      getNovelCwd.mockReturnValue(null)
      await expect(run(base)).resolves.toEqual({ success: false, error: '小说窗口未打开' })
      // 建临时会话前即释放同键保留句柄（防 SessionAlreadyOwned → already exists 同名冲突）
      expect(mockSessionManager.releaseRetainedSession).toHaveBeenCalledWith('novel-1', 's1')
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
    })

    it('工作空间未初始化：以失败结果回报工作空间文案', async () => {
      mockSessionManager.getLiveSession.mockReturnValue(undefined)
      getNovelCwd.mockReturnValue('/novel')
      mockGetWorkspaceRoot.mockResolvedValue(null)
      await expect(run(base)).resolves.toEqual({ success: false, error: '工作空间未初始化' })
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
    })

    it('存活会话优先：直接复用其 runCommand，不另建会话', async () => {
      const live = { runCommand: vi.fn(async () => ({ success: true })) }
      mockSessionManager.getLiveSession.mockReturnValue(live)
      await expect(run({ ...base, input: '摘要' })).resolves.toEqual({ success: true })
      expect(live.runCommand).toHaveBeenCalledWith('compact', '摘要')
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
      // 存活会话直用：不触碰保留句柄
      expect(mockSessionManager.releaseRetainedSession).not.toHaveBeenCalled()
    })

    it('同键在途任务：执行窗占用返回 null 即按忙拒绝（不建会话不触碰保留句柄）', async () => {
      // 命令临时会话不登记 liveSessions：放行并发会让同键 chat 对同一持久键 resume 失败后
      // 被运行时静默回退成空会话（消息失忆）——占用拒绝是命令面与任务互斥的合流点
      mockSessionManager.acquireCommandSlot.mockReturnValueOnce(null)
      getNovelCwd.mockReturnValue('/novel')
      await expect(run(base)).resolves.toEqual({ success: false, error: C().uiMessages.aiMutexBusy })
      expect(mockSessionManager.getLiveSession).not.toHaveBeenCalled()
      expect(mockSessionManager.releaseRetainedSession).not.toHaveBeenCalled()
      expect(mockSessionManager.createCommandSession).not.toHaveBeenCalled()
      expect(mockCreateDshSession).not.toHaveBeenCalled()
    })

    it('建会话失败：留痕并回报 Error.message（IPC 契约不抛错）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        mockSessionManager.getLiveSession.mockReturnValue(undefined)
        getNovelCwd.mockReturnValue('/novel')
        mockGetWorkspaceRoot.mockResolvedValue('/ws')
        mockSessionManager.resolveSessionAgent.mockReturnValue('novel-writer')
        mockSessionManager.createCommandSession.mockRejectedValue(new Error('模型供应商未配置'))
        await expect(run(base)).resolves.toEqual({ success: false, error: '模型供应商未配置' })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[agent:command-run]'), expect.any(Error))
        expect(mockSessionManager.releaseCommandSessionState).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })
  })

  describe('agent:batch-generate 章节门禁装配', () => {
    const batch = (data: unknown) => getHandler(C().ipcChannels.AGENT_BATCH_GENERATE)({ sender: { id: 9 } }, data)
    const mainText = C().dirNames.mainText

    it('批量生成消费 selectionId，裸上下文路径拒绝', async () => {
      getNovelCwd.mockReturnValue('/novel')
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await batch({ agentId: 'novel-general', targets: [{ path: '设定/人物.md' }], selectionId: 'batch-ticket' })
      expect(mockConsumeSelectionTicket).toHaveBeenCalledWith('batch-ticket', 9, 'novel-1')
      await expect(batch({ agentId: 'novel-general', targets: [{ path: '设定/人物.md' }], userContextFiles: ['裸路径.md'] }))
        .rejects.toThrow('上下文文件必须通过选择票据提交')
    })

    it('正文与非正文目标统一提交（章节级门禁已随图谱移除）', async () => {
      getNovelCwd.mockReturnValue('/novel')
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      const targets = [{ path: '设定/人物.md' }, { path: `${mainText}/第一章.md` }, { path: `${mainText}/第二章.md` }]
      await batch({ agentId: 'novel-general', targets })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({
        batchTargets: targets.map(target => ({ path: target.path })),
      }))
    })
    it('文章重写消费 selectionId，拒绝裸上下文路径', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      const result = await getHandler(C().ipcChannels.AGENT_ARTICLE_REWRITE)({ sender: { id: 9 } }, {
        agentId: 'novel-general',
        sourcePath: '正文/第一章.md',
        options: { style: 'preserve', perspective: 'preserve', tense: 'preserve', lengthControl: 'preserve' },
        selectionId: 'rewrite-ticket',
      })
      expect(result).toEqual({ accepted: true })
      expect(mockConsumeSelectionTicket).toHaveBeenCalledWith('rewrite-ticket', 9, 'novel-1')
      await expect(getHandler(C().ipcChannels.AGENT_ARTICLE_REWRITE)({ sender: { id: 9 } }, {
        agentId: 'novel-general',
        sourcePath: '正文/第一章.md',
        options: { style: 'preserve', perspective: 'preserve', tense: 'preserve', lengthControl: 'preserve' },
        userContextFiles: ['裸路径.md'],
      })).rejects.toThrow('上下文文件必须通过选择票据提交')
    })
  })

  describe('agent:chat 投递方式与待送达管理', () => {
    it('delivery 合法值透传（steer/queue/after）；非法值在入口拒绝', async () => {
      mockSessionManager.chat.mockResolvedValue({ accepted: true })
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, { agentId: 'novel-general', text: 'hi', delivery: 'queue' })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ delivery: 'queue' }))
      await getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, { agentId: 'novel-general', text: 'hi', delivery: 'after' })
      expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ delivery: 'after' }))
      await expect(getHandler(C().ipcChannels.AGENT_CHAT)({ sender: {} }, { agentId: 'novel-general', text: 'hi', delivery: 'now' }))
        .rejects.toThrow('投递方式无效')
    })

    it('pending-update 透传三动作；动作与标识非法在入口拒绝', async () => {
      mockSessionManager.updatePending.mockResolvedValue({ ok: true })
      await expect(getHandler(C().ipcChannels.AGENT_PENDING_UPDATE)({ sender: {} }, { pendingId: 'p1', action: 'promote' }))
        .resolves.toEqual({ ok: true })
      expect(mockSessionManager.updatePending).toHaveBeenCalledWith('novel-1', 'p1', 'promote')
      await expect(getHandler(C().ipcChannels.AGENT_PENDING_UPDATE)({ sender: {} }, { pendingId: 'p1', action: 'raise' }))
        .rejects.toThrow('待送达操作无效')
      await expect(getHandler(C().ipcChannels.AGENT_PENDING_UPDATE)({ sender: {} }, { action: 'cancel' }))
        .rejects.toThrow('待送达标识无效')
    })
  })

  describe('agent:fork-session 回退/分支参数解析', () => {
    it('透传 targetId 与可选 sessionId；targetSessionId 透传（在新对话中分支）', async () => {
      mockSessionManager.forkSession.mockResolvedValue({ success: true })
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, { targetId: 'm1', sessionId: 's1' }))
        .resolves.toEqual({ success: true })
      expect(mockSessionManager.forkSession).toHaveBeenCalledWith('novel-1', { sessionId: 's1', targetId: 'm1' })

      // sessionId 缺省不进载荷（会话管理器按当前代理回落共享键）
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, { targetId: 'task-2' }))
        .resolves.toEqual({ success: true })
      expect(mockSessionManager.forkSession).toHaveBeenLastCalledWith('novel-1', { targetId: 'task-2' })

      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, { targetId: 'm1', sessionId: 's1', targetSessionId: 's2' }))
        .resolves.toEqual({ success: true })
      expect(mockSessionManager.forkSession).toHaveBeenLastCalledWith('novel-1', { sessionId: 's1', targetId: 'm1', targetSessionId: 's2' })
    })

    it('缺 targetId / 非字符串 sessionId 与 targetSessionId / 非对象载荷在入口拒绝（不透传会话管理器）', async () => {
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, {}))
        .rejects.toThrow(C().uiMessages.forkNoTarget)
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, { targetId: 'm1', sessionId: 7 }))
        .rejects.toThrow('会话 ID 无效')
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, { targetId: 'm1', targetSessionId: 7 }))
        .rejects.toThrow('分支目标会话 ID 无效')
      await expect(getHandler(C().ipcChannels.AGENT_FORK_SESSION)({ sender: {} }, 'x'))
        .rejects.toThrow('回退参数无效')
      expect(mockSessionManager.forkSession).not.toHaveBeenCalled()
    })
  })

})
