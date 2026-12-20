/**
 * 浮窗写作助手 store 单元测试（src/renderer/stores/floatingAssistant.ts）
 *
 * 覆盖：文件绑定与代理锁定 / 选区同步 / 斜杠技能解析 / 流式事件 / 子会话卡片 / 中止
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useFloatingAssistantStore } from '../../../src/renderer/stores/floatingAssistant'
import { useAiModeStore } from '../../../src/renderer/stores/aiMode'
import { C } from '../../../src/shared/app-config'

// store 在互斥冲突/请求未受理时经离散消息提示；mock 避免在 Node 环境加载 naive-ui（同 renderer/stores/floatingAssistant-extra.spec.ts 约定）
vi.mock('../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

// 悬浮助手会话键前缀单一来源（store 派生口径同源，禁止硬编码业务常量）
const SESSION_PREFIX = C().paths.floatingSessionPrefix

/** 顺序化 UUID 桩：会话键/消息 id 随调用次数递增，轮换断言可精确比对 */
let uuidSeq = 0

// overrides 覆盖 agent 命名空间内的任意方法桩，字段形状由各用例自定，故用宽松 unknown 值类型（同 stores/chat.spec.ts 约定）
function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const agentMock = {
    chat: vi.fn().mockResolvedValue({ taskId: 'ftask-1' }),
    abort: vi.fn().mockResolvedValue({ aborted: true }),
    resolveByPath: vi.fn().mockResolvedValue({ agentId: 'novel-writer', matchedPrefix: '正文/' }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
    ...overrides,
  }
  const skillsMock = {
    forAgent: vi.fn().mockResolvedValue({ skills: [{ id: 'webnovel-style', name: '网文爽感写作', description: 'x' }] }),
  }
  // stubGlobal 与 afterEach 的 unstubAllGlobals 配对：直接赋值不受 unstubAllGlobals 管理，会误导清理
  vi.stubGlobal('window', { inkmind: { agent: agentMock, skills: skillsMock } })
  // randomUUID 返回值是 UUID 模板字面量类型：桩值取合法形态（序号嵌进末段，断言用 testUuid 同式拼装）
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`)
  return { agent: agentMock, skills: skillsMock }
}

/** 派生的浮窗会话键：前缀 + 文件路径 + UUID（单一形态真源由 store 决定，此处只作断言拼装） */
function sessionKey(path: string, uuid: string): string {
  return `${SESSION_PREFIX}${path}:${uuid}`
}

/** 从 chat 调用记录取出各轮实际使用的会话键 */
function chatSessionIds(chat: ReturnType<typeof vi.fn>): string[] {
  return (chat.mock.calls as Array<[{ sessionId: string }]>).map(call => call[0].sessionId)
}

/** 从 clearSession 调用记录取出被通知清理的会话键 */
function clearedSessionIds(clearSession: ReturnType<typeof vi.fn>): string[] {
  return (clearSession.mock.calls as Array<[{ sessionId: string }]>).map(call => call[0].sessionId)
}

describe('floatingAssistant store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    uuidSeq = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('bindToTab', () => {
    it('按目录映射解析代理并锁定（general 兜底除外）', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      expect(mock.agent.resolveByPath).toHaveBeenCalledWith({ path: '正文/第一章.txt' })
      expect(store.boundAgent).toMatchObject({ agentId: 'novel-writer', matchedPrefix: '正文/', locked: true })
    })

    it('目录未映射时兜底为通用代理（locked=false）', async () => {
      setupInkmindMock({ resolveByPath: vi.fn().mockResolvedValue({ agentId: null, matchedPrefix: null }) })
      const store = useFloatingAssistantStore()
      await store.bindToTab('AGENTS.md')
      expect(store.boundAgent?.agentId).toBe('novel-general')
      expect(store.boundAgent?.locked).toBe(false)
    })

    it('path 为 null 时解除绑定', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.bindToTab(null)
      expect(store.boundPath).toBeNull()
      expect(store.boundAgent).toBeNull()
    })

    it('绑定后加载该代理可用技能（斜杠提示数据源）', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      // 技能加载结果的行为观测由「斜杠技能」用例覆盖（skillsForAgent 为内部状态，不再导出）
      expect(mock.skills.forAgent).toHaveBeenCalledWith({ agentId: 'novel-writer' })
    })
  })

  describe('send', () => {
    it('发送携带 sourcePath、floating=true 与绑定代理', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('帮我润色这一段')
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'novel-writer',
        // 会话键为「前缀:文件路径:UUID」单文件单键形态：同文件复用、跨文件隔离
        sessionId: sessionKey('正文/第一章.txt', '00000000-0000-4000-8000-000000000001'),
        sourcePath: '正文/第一章.txt',
        floating: true,
        text: '帮我润色这一段',
      }))
      expect(store.chatState).toBe('streaming')
      expect(store.messages).toHaveLength(2)
    })

    it('带选区时自动携带 rewrite 动作与选区上下文', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      store.setSelection({ text: '选中内容', startLine: 2, endLine: 4 })
      await store.send('改写它')
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({
        actionType: 'rewrite',
        selectedText: '选中内容',
        selectionRange: { startLine: 3, endLine: 5 },
      }))
    })

    it('斜杠技能：命中时手势原样携带（官方 dsh-tool-skill 注入入口）', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('/webnovel-style 强化这段')
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '/webnovel-style 强化这段',
      }))
      expect(mock.agent.chat.mock.calls[0][0]).not.toHaveProperty('skillIds')
    })

    it('斜杠命令未匹配技能时原样发送', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('/no-such-skill 内容')
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ text: '/no-such-skill 内容' }))
      expect(mock.agent.chat.mock.calls[0][0]).not.toHaveProperty('skillIds')
    })

    it('空输入不发送', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('   ')
      expect(mock.agent.chat).not.toHaveBeenCalled()
    })
  })

  describe('流式事件与子会话卡片', () => {
    it('appendDelta 追加到对应消息', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      store.appendDelta({ taskId: 'ftask-1', delta: '你好', cumulativeOffset: 2 })
      expect(store.messages[1].content).toBe('你好')
    })

    it('子会话事件构建卡片：start→delta→done（终态无提案路径）', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('编排任务')
      store.appendSubSessionEvent({ taskId: 'ftask-1', subTaskId: 'sub-1', agentId: 'outline-main', phase: 'start' })
      store.appendSubSessionEvent({ taskId: 'ftask-1', subTaskId: 'sub-1', agentId: 'outline-main', phase: 'delta', delta: '子代理输出' })
      store.appendSubSessionEvent({ taskId: 'ftask-1', subTaskId: 'sub-1', agentId: 'outline-main', phase: 'done' })
      const card = store.messages[1].subSessions?.[0]
      expect(card).toMatchObject({ subTaskId: 'sub-1', status: 'done', text: '子代理输出' })
      // 审阅/提案面已整体退役：写入直写，卡片不再携带提案路径
      expect(card).not.toHaveProperty('proposalPaths')
    })

    it('子会话失败时卡片标记 error', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('编排任务')
      store.appendSubSessionEvent({ taskId: 'ftask-1', subTaskId: 'sub-2', agentId: 'novel-writer', phase: 'error', error: '子会话执行失败' })
      expect(store.messages[1].subSessions?.[0]).toMatchObject({ status: 'error', error: '子会话执行失败' })
    })

    it('markStreamingDone 收尾并释放 aiMode', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      const aiMode = useAiModeStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      expect(store.hasActiveTask).toBe(true)
      // 发送占用了互斥槽位
      expect(aiMode.activeMode).toBe('assistant')
      expect(aiMode.isRunning).toBe(true)
      store.appendDelta({ taskId: 'ftask-1', delta: '回答', cumulativeOffset: 2 })
      store.markStreamingDone('ftask-1', 'stop')
      expect(store.hasActiveTask).toBe(false)
      expect(store.chatState).toBe('done')
      expect(store.messages[1].streamState).toBe('done')
      // 收尾必须释放互斥槽位，否则其他面板无法发起任务
      expect(aiMode.activeMode).toBeNull()
      expect(aiMode.taskId).toBeNull()
    })
  })

  describe('abort / newSession', () => {
    it('abort 调用 IPC 并转为 aborted', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      await store.abort()
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'ftask-1' })
      expect(store.chatState).toBe('aborted')
    })

    it('newSession 清空当前文件对话并轮换 sessionId', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      store.markStreamingDone('ftask-1')
      await store.newSession()
      expect(store.messages).toEqual([])
      expect(store.chatState).toBe('idle')
      // 轮换验证：newSession 后再次 send，chat 收到的 sessionId 必须不同于首轮
      //（实现写入 floating:<path>:<uuid>；复用旧 id 会导致过期响应无法被中止）
      await store.send('again')
      const ids = chatSessionIds(mock.agent.chat)
      expect(ids[0]).toBe(sessionKey('正文/第一章.txt', '00000000-0000-4000-8000-000000000001'))
      expect(ids[1]).not.toBe(ids[0])
      expect(ids[1].startsWith(`${SESSION_PREFIX}正文/第一章.txt:`)).toBe(true)
    })

    it('newSession 通知主进程清空旧会话键历史', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      store.markStreamingDone('ftask-1')
      const abandoned = chatSessionIds(mock.agent.chat)[0]
      await store.newSession()
      // 旧键为首轮发送时登记的带 UUID 键：主进程该键历史必须随本地一并清除，
      // 否则重启后恢复出同一键时已清空的历史复活注入模型上下文
      expect(clearedSessionIds(mock.agent.clearSession)).toEqual([abandoned])
      expect(abandoned.startsWith(`${SESSION_PREFIX}正文/第一章.txt:`)).toBe(true)
    })

    it('sending 窗口期（请求未受理）abort 发不带 taskId 的全量中止并转为 aborted', async () => {
      // chat 挂起（resolver 永不调用）：dispatch 停在 sending 窗口期，activeTaskId 尚未登记。
      // C4：本窗口任务归属当前文件（ownsRunningTask），全量中止必命中本任务（单任务互斥），
      // 停止按钮在受理前真正取消在途请求（对齐 chat.ts abortChat 口径）
      const { promise: hangingChat } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({
        chat: vi.fn().mockReturnValue(hangingChat),
      })
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      void store.send('hello')
      expect(store.chatState).toBe('sending')
      await store.abort()
      expect(mock.agent.abort).toHaveBeenCalledWith({})
      expect(store.chatState).toBe('aborted')
      expect(store.hasActiveTask).toBe(false)
      // 互斥已释放：后续任务可受理
      expect(useAiModeStore().isRunning).toBe(false)
    })
  })

  describe('abort failure path', () => {
    it('abort IPC 失败：本地终态先行落 aborted', async () => {
      const mock = setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('IPC 中断')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('hello')
      await store.abort()
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'ftask-1' })
      // 新契约：本地终态先行（点击即落 aborted），IPC 失败只留痕、不回滚 error 态
      await vi.waitFor(() => {
        expect(store.chatState).toBe('aborted')
        expect(store.hasActiveTask).toBe(false)
        // send 后消息结构固定为 [user, assistant]，最后一条即被中止的助手消息
        const lastMsg = store.messages[store.messages.length - 1]
        expect(lastMsg.role).toBe('assistant')
        expect(lastMsg.aborted).toBe(true)
      })
    })
  })

  describe('文件变更摘要（已写入/已回滚）', () => {
    it('attachFileChange 把落盘摘要挂到对应任务消息', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('润色')
      store.attachFileChange('ftask-1', { versionId: 'ver-1', filePath: '正文/第一章.txt', addedLines: 2, removedLines: 0, lineChanges: 2, operation: 'replace', taskId: 'ftask-1' })
      const assistant = store.messages.find(m => m.taskId === 'ftask-1')
      expect(assistant?.fileChanges).toEqual([{ versionId: 'ver-1', filePath: '正文/第一章.txt', addedLines: 2, removedLines: 0, lineChanges: 2, operation: 'replace', taskId: 'ftask-1' }])
    })

    it('appendRollbackChange 保留原条目并追加新回滚节点', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab('正文/第一章.txt')
      await store.send('润色')
      store.attachFileChange('ftask-1', { versionId: 'ver-1', filePath: '正文/第一章.txt', addedLines: 2, removedLines: 0, lineChanges: 2, operation: 'replace', taskId: 'ftask-1' })
      store.appendRollbackChange('ver-1', { versionId: 'ver-2', filePath: '正文/第一章.txt', addedLines: 0, removedLines: 2, lineChanges: 2, operation: 'rollback', taskId: 'ftask-1', restoredFromVersionId: 'ver-1' })
      const assistant = store.messages.find(m => m.taskId === 'ftask-1')
      expect(assistant?.fileChanges).toHaveLength(2)
      expect(assistant?.fileChanges?.map(change => change.versionId)).toEqual(['ver-1', 'ver-2'])
    })

    it('任务消息不存在时 attachFileChange 静默忽略', () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      store.attachFileChange('unknown-task', { versionId: 'ver-x', filePath: '正文/第一章.txt', addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace' })
      expect(store.messages).toHaveLength(0)
    })
  })
})
