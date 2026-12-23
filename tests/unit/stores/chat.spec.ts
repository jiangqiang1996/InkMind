/**
 * 04-chat-window Pinia store 单元测试
 *
 * 覆盖设计用例（unit 层）：
 * - TC-04-SC2-001：代理下拉列表展示（loadAgents 加载代理列表）
 * - TC-04-SC2-002：无对话历史时直接切换代理
 * - TC-04-SC2-003：有对话历史时切换代理需确认（hasActiveChat 判断）
 * - TC-04-SC2-004：有进行中任务时拒绝切换
 * - TC-04-SC2-010：切换后保留 fileScope
 * - TC-04-SC2-011：切换后清空 taskId
 * - TC-04-SC3-006：文件合并去重
 * - TC-04-SC3-015：文件范围标签移除
 * - TC-04-SC4-001：流式输出逐字显示（sendMessage + appendDelta）
 * - TC-04-SC4-002：流式输出完成（markStreamingDone）
 * - TC-04-SC4-003：流式输出错误（markStreamingError）
 * - TC-04-SC4-004：用户中止对话（abortChat）
 * - TC-04-SC4-007：代理越权写入外部文件提示（error 状态）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useChatStore } from '../../../src/renderer/stores/chat'
import { useAiModeStore } from '../../../src/renderer/stores/aiMode'
import type { AgentMeta, AgentId } from '../../../src/shared/types/agent'
import type { FileScopeItem } from '../../../src/shared/types'
import { discreteMessage } from '../../../src/renderer/composables/discrete'

// chat store 依赖 discrete（naive-ui 需要真实 DOM），统一 mock 掉（同 renderer/stores/chat-extra.spec.ts 约定）
vi.mock('../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

/** UUID 模板字面量类型（与 lib.dom randomUUID 返回值一致）：mock 序列中的非 UUID 字符串需显式断言为该类型 */
type UuidString = `${string}-${string}-${string}-${string}-${string}`

/** 构造测试用 AgentMeta */
function makeAgent(agentId: AgentId, label: string, directory: string | null = null): AgentMeta {
  return { agentId, label, directory, trigger: directory ? 'auto' : 'manual', kind: 'builtin', domain: 'novel' }
}

/** 设置 window.inkmind IPC mock */
// mock 对象按用例灵活覆盖方法，字段均为 vi.fn，故用宽松的 unknown 值类型
function setupInkmindMock(agentMock: Record<string, unknown> = {}) {
  const defaultAgentMock = {
    list: vi.fn(),
    chat: vi.fn(),
    switch: vi.fn(),
    abort: vi.fn(),
    // 按 AgentNewSessionResponse 契约返回（shared/types/agent.ts）：resolve undefined 会让 store 读 result.rotated 抛 TypeError，
    // 用例将经「轮换闸门失败仍本地轮换」兜底路径而非成功分支；失败兜底由「newSession IPC error」专例覆盖
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
  }
  const defaultWorkspaceMock = {
    prepareContextSelection: vi.fn(async ({ paths }: { paths: string[] }) => ({ files: paths, skipped: [], selectionId: 'selection-1' })),
  }
  // 用 stubGlobal 替换，保证 afterEach 可统一还原
  vi.stubGlobal('window', {
    inkmind: { agent: { ...defaultAgentMock, ...agentMock }, workspace: defaultWorkspaceMock },
  })
  // Node.js 中 globalThis.crypto 是只读 getter，使用 spy 替换 randomUUID
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000')
  return globalThis.window.inkmind.agent
}

describe('04-chat-window store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    // 还原 window/crypto/console 桩，避免跨用例泄漏
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('TC-04-SC2-001：代理下拉列表展示', () => {
    it('loadAgents 成功时设置 agents 列表', async () => {
      const agents = [
        makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/'),
        makeAgent('novel-character', '角色设计代理', '设计/角色设计/'),
        makeAgent('consistency' as AgentId, '一致性检查代理', null),
        makeAgent('brainstorm' as AgentId, '灵感脑暴代理', null),
      ]
      const ag = setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents }),
      })
      const store = useChatStore()

      await store.loadAgents()

      expect(ag.list).toHaveBeenCalledTimes(1)
      expect(store.agents).toHaveLength(4)
    })
  })

  describe('TC-04-SC2-002：无对话历史时直接切换代理', () => {
    it('hasActiveChat=false 时切换代理不阻塞', async () => {
      const agents = [
        makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/'),
        // 目标代理必须在本地列表中：否则 switchAgent 成功分支的 `if (agent)` 静默保留旧 currentAgent，用例走兜底路径而非正常切换路径
        makeAgent('novel-character', '角色设计代理', '设计/角色设计/'),
      ]
      setupInkmindMock({
        switch: vi.fn().mockResolvedValue({ agentId: 'novel-character', switched: true }),
        list: vi.fn().mockResolvedValue({ agents }),
      })
      const store = useChatStore()
      await store.loadAgents()
      store.currentAgent = store.agents[0]

      expect(store.hasActiveChat).toBe(false)

      await store.switchAgent('novel-character')

      expect(store.messages).toHaveLength(0)
      expect(store.chatState).toBe('idle')
    })
  })

  describe('TC-04-SC2-003：hasActiveChat 状态契约（组件层确认弹窗的判定依据）', () => {
    // 确认弹窗本身在组件层；store 契约是 sending/streaming 期间 hasActiveChat 为 true。
    // 逐个状态断言，防止计算属性定义回归
    it.each([
      ['sending', true],
      ['streaming', true],
      ['idle', false],
      ['done', false],
      ['error', false],
      ['aborted', false],
    ] as const)('chatState=%s 时 hasActiveChat=%s', (state, expected) => {
      const store = useChatStore()
      store.chatState = state
      expect(store.hasActiveChat).toBe(expected)
    })
  })

  describe('TC-04-SC2-004：switchAgent IPC 异常回退（任务运行中拒绝由 switched:false 分支覆盖，见「异步任务生命周期」小节）', () => {
    it('switchAgent IPC 失败时提示错误且代理不变', async () => {
      const agents = [makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/')]
      setupInkmindMock({
        switch: vi.fn().mockRejectedValue(new Error('task_running')),
        list: vi.fn().mockResolvedValue({ agents }),
      })
      const store = useChatStore()
      await store.loadAgents()
      store.currentAgent = store.agents[0]
      const originalAgent = store.currentAgent

      await store.switchAgent('novel-character')

      expect(discreteMessage.error).toHaveBeenCalledWith(expect.stringContaining('切换代理失败'))
      expect(store.currentAgent).toBe(originalAgent)
    })
  })

  describe('TC-04-SC2-010：切换后保留 fileScope', () => {
    it('switchAgent 成功后保留已选择的文件范围', async () => {
      const agents = [
        makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/'),
        makeAgent('novel-character', '角色设计代理', '设计/角色设计/'),
      ]
      setupInkmindMock({
        switch: vi.fn().mockResolvedValue({ agentId: 'novel-character', switched: true }),
        list: vi.fn().mockResolvedValue({ agents }),
      })
      const store = useChatStore()
      await store.loadAgents()
      store.currentAgent = store.agents[0]
      const fileItem: FileScopeItem = { path: '设计/世界观/地理.md', source: 'workspace', kind: 'file', label: '地理.md' }
      store.addFileScope([fileItem])
      expect(store.fileScope).toHaveLength(1)

      await store.switchAgent('novel-character')

      expect(store.fileScope).toEqual([fileItem])
    })
  })

  describe('TC-04-SC2-011：切换后清空 taskId', () => {
    it('switchAgent 成功后 activeTaskId 清空为 null', async () => {
      const agents = [
        makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/'),
        makeAgent('novel-character', '角色设计代理', '设计/角色设计/'),
      ]
      setupInkmindMock({
        switch: vi.fn().mockResolvedValue({ agentId: 'novel-character', switched: true }),
        list: vi.fn().mockResolvedValue({ agents }),
      })
      const store = useChatStore()
      await store.loadAgents()
      store.currentAgent = store.agents[0]
      store.activeTaskId = 'task-123'

      await store.switchAgent('novel-character')

      expect(store.activeTaskId).toBeNull()
    })
  })

  describe('TC-04-SC3-006：文件合并去重', () => {
    it('addFileScope 对重复路径静默丢弃', () => {
      const store = useChatStore()
      const item1: FileScopeItem = { path: '设计/世界观/地理.md', source: 'workspace', kind: 'file', label: '地理.md' }
      const item2: FileScopeItem = { path: '设计/世界观/地理.md', source: 'workspace', kind: 'file', label: '地理.md' }

      store.addFileScope([item1])
      store.addFileScope([item2])

      expect(store.fileScope).toHaveLength(1)
    })

    it('addFileScope 对不同路径保留全部', () => {
      const store = useChatStore()
      const items: FileScopeItem[] = [
        { path: '设计/世界观/地理.md', source: 'workspace', kind: 'file', label: '地理.md' },
        { path: '设计/世界观/历史.md', source: 'workspace', kind: 'file', label: '历史.md' },
      ]

      store.addFileScope(items)

      expect(store.fileScope).toHaveLength(2)
    })

    it('AGENTS.md 由 harness 固定注入，不加入用户附件', async () => {
      const ag = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-fixed-context', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = makeAgent('novel-general', '通用代理')
      store.addFileScope([{ path: 'AGENTS.md', source: 'workspace', kind: 'file', label: 'AGENTS.md' }])

      expect(store.fileScope).toHaveLength(0)
      await store.sendMessage('检查固定上下文')
      expect(ag.chat).toHaveBeenCalledWith(expect.not.objectContaining({ userContextFiles: expect.anything() }))
    })
  })

  describe('TC-04-SC3-015：文件范围标签移除', () => {
    it('removeFileScope 移除指定路径', () => {
      const store = useChatStore()
      const items: FileScopeItem[] = [
        { path: '设计/世界观/地理.md', source: 'workspace', kind: 'file', label: '地理.md' },
        { path: '设计/世界观/历史.md', source: 'workspace', kind: 'file', label: '历史.md' },
      ]
      store.addFileScope(items)

      store.removeFileScope('设计/世界观/地理.md')

      expect(store.fileScope).toHaveLength(1)
      expect(store.fileScope[0].path).toBe('设计/世界观/历史.md')
    })
  })

  describe('TC-04-SC4-001：流式输出逐字显示', () => {
    it('sendMessage 成功时 chatState 从 sending 转为 streaming 并创建 assistant 消息', async () => {
      const agent = makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('请帮我设计世界观')

      expect(store.chatState).toBe('streaming')
      expect(store.activeTaskId).toBe('task-1')
      expect(store.messages).toHaveLength(2)
      expect(store.messages[0].role).toBe('user')
      expect(store.messages[0].content).toBe('请帮我设计世界观')
      expect(store.messages[1].role).toBe('assistant')
      expect(store.messages[1].streamState).toBe('streaming')
    })

    it('appendDelta 追加内容到最后一条 assistant 消息', async () => {
      const store = useChatStore()
      const agent = makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      store.currentAgent = agent

      await store.sendMessage('测试')
      store.appendDelta('你好', 'task-1')
      store.appendDelta('世界', 'task-1')

      expect(store.messages[1].content).toBe('你好世界')
    })
  })

  describe('TC-04-SC4-002：流式输出完成', () => {
    it('markStreamingDone 将 chatState 转为 done 并清空 activeTaskId', async () => {
      const store = useChatStore()
      const agent = makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      store.currentAgent = agent

      await store.sendMessage('测试')
      store.appendDelta('AI 回复', 'task-1')

      store.markStreamingDone('task-1')

      expect(store.chatState).toBe('done')
      expect(store.activeTaskId).toBeNull()
      expect(store.messages[1].streamState).toBe('done')
    })
  })


  describe('TC-04-SC4-004：用户中止对话', () => {
    it('abortChat 调用 IPC 并将 chatState 转为 aborted，消息置中性 aborted 标记', async () => {
      const agent = makeAgent('novel-worldview', '世界观设计代理', '设计/世界观/')
      const ag = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
        abort: vi.fn().mockResolvedValue({ aborted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('测试')

      await store.abortChat()

      expect(ag.abort).toHaveBeenCalledWith({ taskId: 'task-1' })
      expect(store.chatState).toBe('aborted')
      // aborted 为中性终态：消息 done + aborted 标记，不误报「未收到 AI 回复内容」失败
      expect(store.messages[1].streamState).toBe('done')
      expect(store.messages[1].aborted).toBe(true)
      expect(store.messages[1].failureReason).toBeUndefined()
    })

    it('无 activeTaskId 且非 sending 时 abortChat 静默返回不调用 IPC', async () => {
      const ag = setupInkmindMock({
        abort: vi.fn(),
      })
      const store = useChatStore()

      await store.abortChat()

      expect(ag.abort).not.toHaveBeenCalled()
      expect(discreteMessage.info).not.toHaveBeenCalled()
    })

    it('sending 窗口期无 activeTaskId 时 abortChat 全量中止并转 aborted', async () => {
      const ag = setupInkmindMock({
        abort: vi.fn(),
      })
      const store = useChatStore()
      // sending 窗口期：IPC 尚未受理，activeTaskId 未登记
      store.chatState = 'sending'

      await store.abortChat()

      // 不带 taskId 的全量中止：主进程中止该小说全部活动任务（能力已存在，停止按钮在受理前也应真正取消）
      expect(ag.abort).toHaveBeenCalledWith({})
      expect(store.chatState).toBe('aborted')
    })

    it('sending 窗口期全量中止 IPC 失败仍转 aborted（本地中止语义不依赖主进程确认）', async () => {
      const ag = setupInkmindMock({
        abort: vi.fn().mockRejectedValue(new Error('ipc down')),
      })
      const store = useChatStore()
      store.chatState = 'sending'

      await store.abortChat()

      // 任务可能尚未在主进程注册：IPC 失败仅留痕，本地 aborted 语义仍成立；
      // 世代已递增，sendMessage 响应返回后据此丢弃响应并定向中止已受理任务
      expect(ag.abort).toHaveBeenCalledWith({})
      expect(store.chatState).toBe('aborted')
      expect(discreteMessage.info).not.toHaveBeenCalled()
    })
  })

  describe('可靠文件写入提案', () => {
    it('普通消息不携带写入上下文', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      const ag = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-normal', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('请分析这段文字')

      // 会话 ID 为 store 内部状态（不再导出）：crypto.randomUUID 桩值即当前会话键；
      // 空闲发送恒带投递方式（缺省插话，空闲时与普通发送等价）
      expect(ag.chat).toHaveBeenCalledWith({
        agentId: 'novel-writer',
        text: '请分析这段文字',
        sessionId: '00000000-0000-4000-8000-000000000000',
        delivery: 'steer',
      })
    })
  })

  describe('异步任务生命周期', () => {
    it('新建会话后拒绝旧 chat 响应并中止旧任务', async () => {
      let resolveChat!: (value: { taskId: string; accepted: true }) => void
      const ag = setupInkmindMock({
        chat: vi.fn().mockReturnValue(new Promise(resolve => { resolveChat = resolve })),
        abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: ['old-task'] }),
      })
      // 按实际消耗顺序分配：初始 sessionId → 用户消息 id → newSession 轮换后的 sessionId
      const uuidSequence = ['session-old', 'msg-user', 'session-new']
      let uuidIndex = 0
      vi.mocked(crypto.randomUUID).mockImplementation(() => uuidSequence[uuidIndex++] as UuidString)
      const store = useChatStore()
      store.currentAgent = makeAgent('novel-writer', '写作代理', '正文/')
      const pending = store.sendMessage('旧请求')

      await store.newSession()
      resolveChat({ taskId: 'old-task', accepted: true })
      await pending

      expect(ag.abort).toHaveBeenCalledWith({ taskId: 'old-task' })
      expect(store.messages).toHaveLength(0)
      expect(store.activeTaskId).toBeNull()
    })

    it('切换被拒绝时保留对话并回到 ready', async () => {
      setupInkmindMock({ switch: vi.fn().mockResolvedValue({ agentId: 'novel-character', switched: false, reason: 'task_running' }) })
      const store = useChatStore()
      store.currentAgent = makeAgent('novel-writer', '写作代理', '正文/')
      store.messages.push({ id: 'message', role: 'user', content: '保留', timestamp: '', streamState: 'done' })

      await store.switchAgent('novel-character')

      expect(store.messages).toHaveLength(1)
      expect(store.currentAgent?.agentId).toBe('novel-writer')
    })
  })

  describe('failureMessage', () => {
    it('sendMessage IPC 失败时设置 failureReason（超时）', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockRejectedValue(new Error('timeout: request timed out')),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')

      expect(store.chatState).toBe('error')
      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.failureReason).toContain('超时')
    })

    it('sendMessage IPC 失败时设置 failureReason（API key）', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockRejectedValue(new Error('api key 认证失败')),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')

      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.failureReason).toContain('配置')
    })

    it('sendMessage IPC 失败时设置 failureReason（普通错误）', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockRejectedValue(new Error('unknown error')),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')

      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.failureReason).toContain('失败')
    })

    it('markStreamingError 设置 failureReason', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')
      store.markStreamingError('EAGENT_PERM: 代理无权限', 'task-1')

      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.failureReason).toContain('失败')
    })
  })

  describe('TC-04-SC4-003：流式输出错误', () => {
    it('markStreamingError 将 chatState 转为 error', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')
      store.markStreamingError('EAGENT_MODEL: AI 调用失败', 'task-1')

      expect(store.chatState).toBe('error')
      expect(store.activeTaskId).toBeNull()
    })
  })

  describe('TC-04-SC4-007：代理越权写入外部文件提示', () => {
    it('markStreamingError 处理 EAGENT_PERM 错误码', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('hello')
      store.markStreamingError('EAGENT_PERM: 代理无权限', 'task-1')

      expect(store.chatState).toBe('error')
      // 与 failureMessage 小节的区分点：EAGENT_PERM 错误码需原样透传进用户可见的失败原因
      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.failureReason).toContain('EAGENT_PERM')
    })
  })

  describe('setContextUsage', () => {
    it('合并同一任务的窗口元数据与 usage', () => {
      const store = useChatStore()
      // 归属守卫（floating/global 同口径）：事件须归属当前活动任务
      store.activeTaskId = 't1'
      store.setContextUsage({ taskId: 't1', provider: 'deepseek', model: 'chat', contextWindow: 128000 })
      store.setContextUsage({ taskId: 't1', inputTokens: 3200, cacheReadTokens: 800, outputTokens: 120 })

      expect(store.contextUsage).toEqual({
        taskId: 't1',
        provider: 'deepseek',
        model: 'chat',
        contextWindow: 128000,
        inputTokens: 3200,
        cacheReadTokens: 800,
        outputTokens: 120,
      })
    })

    it('非活动任务的用量事件被丢弃（跨任务读数不串台）', () => {
      const store = useChatStore()
      store.activeTaskId = 't1'
      store.setContextUsage({ taskId: 't1', contextWindow: 128000, inputTokens: 100 })
      store.setContextUsage({ taskId: 't2', contextWindow: 64000 })

      // 迟到的旧任务事件不得把读数整体替换为旧任务的快照
      expect(store.contextUsage).toEqual({ taskId: 't1', contextWindow: 128000, inputTokens: 100 })
    })
  })
  describe('会话前模型预览', () => {
    it('loadAgents 后按生效模型填充预览（供应商名/模型/最大窗口，占用为空）', async () => {
      const ag = setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents: [makeAgent('novel-general', '通用代理')] }),
        effectiveModel: vi.fn().mockResolvedValue({
          model: { providerId: 'provider-1', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 128000 },
        }),
      })
      const store = useChatStore()
      await store.loadAgents()
      await vi.waitFor(() => expect(store.displayedContextUsage).not.toBeNull())

      expect(ag.effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-general' })
      expect(store.displayedContextUsage).toEqual({
        taskId: 'model-preview',
        provider: 'provider-1',
        providerName: '深度求索',
        model: 'deepseek-chat',
        contextWindow: 128000,
      })
      // 预览不携带任何 token 字段：用量条据此把请求数按 0 展示
      expect(store.displayedContextUsage?.inputTokens).toBeUndefined()
    })

    it('未绑定且无全局默认模型时预览为空', async () => {
      const ag = setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents: [makeAgent('novel-general', '通用代理')] }),
        effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      })
      const store = useChatStore()
      await store.loadAgents()
      await vi.waitFor(() => expect(ag.effectiveModel).toHaveBeenCalledTimes(1))
      // 冲刷预览 Promise 链：model=null 的落定与调用同一微任务批次完成，宏任务后必已落定
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 0)
      await promise
      expect(store.displayedContextUsage).toBeNull()
    })

    it('任务用量到达后展示源让位给任务快照', async () => {
      setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents: [makeAgent('novel-general', '通用代理')] }),
        effectiveModel: vi.fn().mockResolvedValue({
          model: { providerId: 'provider-1', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 128000 },
        }),
      })
      const store = useChatStore()
      await store.loadAgents()
      await vi.waitFor(() => expect(store.displayedContextUsage?.taskId).toBe('model-preview'))

      store.activeTaskId = 't1'
      store.setContextUsage({ taskId: 't1', provider: 'provider-1', providerName: '深度求索', model: 'deepseek-chat', contextWindow: 128000, inputTokens: 500 })
      expect(store.displayedContextUsage?.taskId).toBe('t1')
      expect(store.displayedContextUsage?.inputTokens).toBe(500)
    })

    it('切换代理后预览刷新为新代理的生效模型', async () => {
      const effectiveModel = vi.fn()
        .mockResolvedValueOnce({ model: { providerId: 'p1', providerName: '甲', modelId: 'm1' } })
        .mockResolvedValueOnce({ model: { providerId: 'p2', providerName: '乙', modelId: 'm2', contextWindow: 64000 } })
      setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents: [makeAgent('novel-general', '通用代理'), makeAgent('novel-character', '角色设计代理')] }),
        switch: vi.fn().mockResolvedValue({ agentId: 'novel-character', switched: true }),
        effectiveModel,
      })
      const store = useChatStore()
      await store.loadAgents()
      await vi.waitFor(() => expect(store.displayedContextUsage?.providerName).toBe('甲'))

      await store.switchAgent('novel-character')
      await vi.waitFor(() => expect(store.displayedContextUsage?.providerName).toBe('乙'))
      expect(store.displayedContextUsage?.contextWindow).toBe(64000)
    })
  })

  describe('retryMessage', () => {
    it('无 retryContext 时不做任何操作', () => {
      const ag = setupInkmindMock({ chat: vi.fn() })
      const store = useChatStore()
      store.currentAgent = makeAgent('novel-writer', '写作代理', '正文/')
      const msg = { id: '1', role: 'assistant' as const, content: 'hi', timestamp: '', streamState: 'done' as const }
      store.retryMessage(msg)
      // 未发起任何重试：不调用 chat，消息列表保持为空
      expect(ag.chat).not.toHaveBeenCalled()
      expect(store.messages).toHaveLength(0)
    })
  })

  describe('consistency check', () => {
    it('sendMessage with consistency agent', async () => {
      const agent = makeAgent('consistency' as AgentId, '一致性检查代理', null)
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'consistency', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      await store.sendMessage('检查一致性')
      expect(store.chatState).toBe('streaming')
      expect(store.activeTaskId).toBe('task-1')
      // aiMode 必须登记 taskId：否则 DONE 时 clear(mode, taskId) 无法命中，
      // 互斥残留会阻塞后续浮窗/对话任务（回归：consistency 分支曾遗漏 setTask）
      const aiMode = useAiModeStore()
      expect(aiMode.taskId).toBe('task-1')
      expect(aiMode.activeMode).toBe('chat')
    })

    it('sessionId 变化时中止一致性检查', async () => {
      const agent = makeAgent('consistency' as AgentId, '一致性检查代理', null)
      const { promise: deferredPromise, resolve: deferredResolve } = Promise.withResolvers<{ kind: 'consistency'; taskId: string; accepted: true }>()
      setupInkmindMock({
        chat: vi.fn().mockReturnValue(deferredPromise),
        abort: vi.fn().mockResolvedValue({ aborted: true }),
        newSession: vi.fn().mockResolvedValue({ rotated: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      // 覆盖 randomUUID 以返回不同的值（复用 setupInkmindMock 已建立的 spy，与本文件其他用例一致）
      let uuidCounter = 0
      vi.mocked(crypto.randomUUID).mockImplementation(() => {
        return `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}` as UuidString
      })

      const sendPromise = store.sendMessage('检查一致性')
      await store.newSession()
      deferredResolve({ kind: 'consistency', taskId: 'task-1', accepted: true })
      await sendPromise

      const ag = globalThis.window.inkmind.agent
      expect(ag.abort).toHaveBeenCalledWith({ taskId: 'task-1' })
    })
  })
  describe('switchAgent with loaded agents', () => {
    it('switchAgent 找到 agent 时设置 currentAgent', async () => {
      const agents = [
        makeAgent('novel-writer', '写作代理', '正文/'),
        makeAgent('novel-character', '角色设计代理', '设计/角色设计/'),
      ]
      setupInkmindMock({
        list: vi.fn().mockResolvedValue({ agents }),
        switch: vi.fn().mockResolvedValue({ switched: true, agentId: 'novel-character' }),
      })
      const store = useChatStore()
      await store.loadAgents()
      await store.switchAgent('novel-character')
      expect(store.currentAgent?.agentId).toBe('novel-character')
    })
  })

  describe('retryMessage with context', () => {
    it('有 retryContext 且无活跃对话时发起重试', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      const ag = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-2', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent

      const msg = {
        id: '1',
        role: 'assistant' as const,
        content: 'hi',
        timestamp: '',
        streamState: 'done' as const,
        // sessionId 与当前会话一致，重试响应才会被接受
        retryContext: { text: 'retry', agentId: 'novel-writer' as const, sessionId: '00000000-0000-4000-8000-000000000000', fileScope: [], options: {} }
      }
      // 真实入口只对列表中可见的消息发起重试：配对 user 气泡 + 助手错误气泡先放入列表
      store.messages.push(
        { id: 'u1', role: 'user', content: 'retry', timestamp: '', streamState: 'done' },
        msg,
      )
      store.retryMessage(msg)

      // 轮询等待重试完成（用户消息 + assistant 消息）
      await vi.waitFor(() => {
        expect(store.messages.length).toBe(2)
      })
      expect(ag.chat).toHaveBeenCalledWith(expect.objectContaining({ text: 'retry', sessionId: '00000000-0000-4000-8000-000000000000' }))
      expect(store.chatState).toBe('streaming')
    })
  })

  describe('newSession with active task', () => {
    it('有活跃任务时先中止再新建会话', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
        abort: vi.fn().mockResolvedValue({ aborted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')

      await store.newSession()

      expect(store.activeTaskId).toBeNull()
      expect(store.messages).toHaveLength(0)
    })
  })

  describe('abortChat error', () => {
    it('abort IPC 失败时保留本地 aborted 终态（本地终态先行，不回滚）', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
        abort: vi.fn().mockRejectedValue(new Error('abort failed')),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')

      await store.abortChat()

      expect(store.chatState).toBe('aborted')
      expect(store.activeTaskId).toBeNull()
    })
  })

  describe('markStreamingDone fallback', () => {
    it('无内容时标记为 error', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')
      // markStreamingDone with finishReason 'stop' and no content
      store.markStreamingDone('task-1', 'stop')
      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.streamState).toBe('error')
      expect(lastMsg.failureReason).toBe('未收到 AI 回复内容')
    })
  })

  describe('appendDelta buffered', () => {
    it('消息不存在时缓冲，消息创建后冲刷入消息', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      // 早到事件：消息尚未创建，应进入缓冲而非被丢弃
      store.appendDelta('hello ', 'task-1')
      store.appendDelta('world', 'task-1')

      await store.sendMessage('hi')

      // sendMessage 内部 flushPendingEvents：缓冲的增量应冲刷到 assistant 消息
      expect(store.messages[1].content).toBe('hello world')
    })
  })

  describe('appendReasoning buffered', () => {
    it('消息不存在时缓冲，消息创建后冲刷入消息', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      store.appendReasoning({ taskId: 'task-1', delta: 'thinking...' })

      await store.sendMessage('hi')

      expect(store.messages[1].reasoning?.content).toBe('thinking...')
    })
  })

  describe('appendToolEvent buffered', () => {
    it('消息不存在时缓冲，消息创建后冲刷入消息', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      store.appendToolEvent({ taskId: 'task-1', tool: 'read', phase: 'start', callId: 'c1' })

      await store.sendMessage('hi')

      expect(store.messages[1].toolEvents).toHaveLength(1)
      expect(store.messages[1].toolEvents![0]).toMatchObject({ tool: 'read', phase: 'start', loading: true })
    })
  })

  describe('appendToolEvent with message', () => {
    it('同 callId 的 start/end 合并为单卡片并回填终态', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')
      store.appendToolEvent({ taskId: 'task-1', tool: 'read', phase: 'start', callId: 'c1', paramsSummary: 'reading', resultSummary: '', success: true })
      store.appendToolEvent({ taskId: 'task-1', tool: 'read', phase: 'end', callId: 'c1', paramsSummary: 'reading', resultSummary: 'done', success: true })
      const lastMsg = store.messages[store.messages.length - 1]
      // callId 配对的核心契约：start/end 必须是同一张卡片，终态字段回填、loading 关闭
      expect(lastMsg.toolEvents).toHaveLength(1)
      expect(lastMsg.toolEvents![0]).toMatchObject({
        id: 'c1',
        tool: 'read',
        phase: 'end',
        paramsSummary: 'reading',
        resultSummary: 'done',
        loading: false,
      })
    })
  })

  describe('appendReasoning with message', () => {
    it('思考增量初始化 reasoning', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')
      store.appendReasoning({ taskId: 'task-1', delta: 'thinking...' })
      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.reasoning).toBeDefined()
      expect(lastMsg.reasoning!.content).toBe('thinking...')
    })

    it('连续思考增量追加到同一张卡', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('hello')
      store.appendReasoning({ taskId: 'task-1', delta: 'part1' })
      store.appendReasoning({ taskId: 'task-1', delta: 'part2' })
      const lastMsg = store.messages[store.messages.length - 1]
      expect(lastMsg.reasoning!.content).toContain('part1')
      expect(lastMsg.reasoning!.content).toContain('part2')
    })
  })

  describe('sendMessage with fileScope', () => {
    it('带 fileScope 发送消息', async () => {
      const agent = makeAgent('novel-writer', '写作代理', '正文/')
      const ag = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      store.addFileScope([{ path: '正文/ch1.txt', source: 'workspace', kind: 'file', label: 'ch1.txt' }])
      await store.sendMessage('hello')
      expect(store.chatState).toBe('streaming')
      // fileScope 先签发票据，聊天请求只携带 selectionId
      expect(globalThis.window.inkmind.workspace.prepareContextSelection).toHaveBeenCalledWith({ paths: ['正文/ch1.txt'] })
      expect(ag.chat).toHaveBeenCalledWith(expect.objectContaining({ selectionId: 'selection-1' }))
      expect(vi.mocked(ag.chat).mock.calls[0][0]).not.toHaveProperty('userContextFiles')
    })
  })

  describe('loadAgents error', () => {
    it('加载失败时提示错误消息', async () => {
      setupInkmindMock({
        list: vi.fn().mockRejectedValue(new Error('network error')),
      })
      const store = useChatStore()
      await store.loadAgents()
      expect(discreteMessage.error).toHaveBeenCalledWith(expect.stringContaining('加载代理列表失败'))
    })
  })

  describe('newSession IPC error', () => {
    it('newSession IPC 失败时本地新建会话仍完成并输出警告', async () => {
      setupInkmindMock({
        newSession: vi.fn().mockRejectedValue(new Error('backend error')),
      })
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const store = useChatStore()
      store.messages.push({ id: '1', role: 'user', content: '旧消息', timestamp: '', streamState: 'done' })

      await store.newSession()

      expect(store.messages).toHaveLength(0)
      expect(store.chatState).toBe('idle')
      expect(warnSpy).toHaveBeenCalledWith('会话轮换闸门失败，已完成本地新建会话:', expect.any(Error))
    })
  })

  describe('currentAgentId', () => {
    it('get 返回 currentAgent 的 agentId', () => {
      const store = useChatStore()
      expect(store.currentAgentId).toBeNull()
    })
  })

  describe('斜杠技能解析', () => {
    it('命中技能：手势原样发送（官方 dsh-tool-skill 据此注入技能正文）', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      const mock = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-slash', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      store.skillsForAgent = [{ id: 'translate-text', name: '翻译', description: '翻译' }]
      await store.sendMessage('/translate-text 把这段话翻译成英文')
      expect(mock.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '/translate-text 把这段话翻译成英文',
      }))
      expect(vi.mocked(mock.chat).mock.calls[0][0]).not.toHaveProperty('skillIds')
    })

    it('未匹配技能时原样发送', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      const mock = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-noskill', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('/no-such-skill 内容')
      const call = vi.mocked(mock.chat).mock.calls[0][0]
      expect(call.text).toBe('/no-such-skill 内容')
      expect(call).not.toHaveProperty('skillIds')
    })

    it('大小写变体命中技能：命令词归一为 manifest 精确 id', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      const mock = setupInkmindMock({
        chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-slash-case', accepted: true }),
      })
      const store = useChatStore()
      store.currentAgent = agent
      store.skillsForAgent = [{ id: 'build-outline', name: '大纲', description: '大纲' }]
      await store.sendMessage('/BUILD-OUTLINE 把这段话翻译成英文')
      expect(mock.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '/build-outline 把这段话翻译成英文',
      }))
    })
  })


  describe('appendSubSessionEvent', () => {
    it('消息不存在时缓冲，消息创建后冲刷入子会话卡片', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-1', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      // 早到事件：归属消息尚未创建，进入缓冲队列（stream-host pushSubSession）待补发
      store.appendSubSessionEvent({ taskId: 'task-1', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start' })
      store.appendSubSessionEvent({ taskId: 'task-1', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: 'text' })

      await store.sendMessage('hi')

      // sendMessage 内部 flushPendingEvents：缓冲严格按入队顺序回放 → start 建卡、delta 追加文本
      const subs = store.messages[1].subSessions
      expect(subs).toBeDefined()
      expect(subs![0]).toMatchObject({ subTaskId: 'sub-1', status: 'running', text: 'text' })
    })

    it('新建子会话卡片', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-sub', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-sub', subTaskId: 'sub-1', agentId: 'outline-main', phase: 'start' })
      const subs = store.messages[1].subSessions
      expect(subs).toBeDefined()
      expect(subs![0]).toMatchObject({ subTaskId: 'sub-1', status: 'running' })
    })

    it('delta 追加文本', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-delta', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-delta', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start' })
      store.appendSubSessionEvent({ taskId: 'task-delta', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: '子代理' })
      store.appendSubSessionEvent({ taskId: 'task-delta', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: '输出' })
      expect(store.messages[1].subSessions![0].text).toBe('子代理输出')
    })

    it('done 标记完成并把摘要并入正文（提案车道退役后终态无提案路径）', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-done', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-done', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: '完成' })
      const sub = store.messages[1].subSessions![0]
      expect(sub.status).toBe('done')
      // 摘要单独到达时并入卡片正文（与 delta 共用同一 text 字段，先到者为准）
      expect(sub.text).toBe('完成')
      // 审阅/提案面已整体退役：子会话终态不再携带待确认提案路径
      expect(sub).not.toHaveProperty('proposalPaths')
    })

    it('error 标记失败', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-err', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-err', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'error', error: '执行失败' })
      const sub = store.messages[1].subSessions![0]
      expect(sub.status).toBe('error')
      expect(sub.error).toBe('执行失败')
    })

    it('tool 阶段创建并更新工具事件', async () => {
      const agent = makeAgent('novel-writer', '写作代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-tool', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-tool', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
      store.appendSubSessionEvent({ taskId: 'task-tool', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end' })
      const tools = store.messages[1].subSessions![0].toolEvents
      expect(tools).toBeDefined()
      expect(tools!.length).toBe(1)
      expect(tools![0].phase).toBe('end')
      expect(tools![0].loading).toBe(false)
    })

    it('reasoning 阶段写入深度思考卡片，done 后 loading 置否', async () => {
      const agent = makeAgent('novel-general', '通用代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-think', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-think', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start' })
      store.appendSubSessionEvent({ taskId: 'task-think', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: '分析' })
      store.appendSubSessionEvent({ taskId: 'task-think', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: '结构' })
      let sub = store.messages[1].subSessions![0]
      expect(sub.reasoning).toMatchObject({ content: '分析结构', loading: true })
      store.appendSubSessionEvent({ taskId: 'task-think', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: '完成' })
      sub = store.messages[1].subSessions![0]
      expect(sub.reasoning?.loading).toBe(false)
      expect(sub.status).toBe('done')
    })

    it('tool end 相位携带 resultSummary 与 success', async () => {
      const agent = makeAgent('novel-general', '通用代理')
      setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'task-tool2', accepted: true }) })
      const store = useChatStore()
      store.currentAgent = agent
      await store.sendMessage('编排任务')
      store.appendSubSessionEvent({ taskId: 'task-tool2', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
      store.appendSubSessionEvent({ taskId: 'task-tool2', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end', resultSummary: '文件内容', success: true })
      const tool = store.messages[1].subSessions![0].toolEvents![0]
      expect(tool.resultSummary).toBe('文件内容')
      expect(tool.success).toBe(true)
      expect(tool.loading).toBe(false)
    })

  })
})
