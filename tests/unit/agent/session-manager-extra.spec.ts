/**
 * SessionManager 补充单元测试（DeepSeek Harness 运行时）
 *
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import type * as FsPromises from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { C } from '../../../src/shared/app-config'
import type { AgentId, AgentPersonaConfig, AgentTurnResponse } from '../../../src/shared/types/agent'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段；setup 已填充出厂常量）
const IPC_CHANNELS = C().ipcChannels


/** 同 acceptedChat 语义的调用形助手：仅替换 callee，调用闭合括号无需改动 */
function chatN(manager: SessionManager, novelId: string, data: Parameters<SessionManager['chat']>[1]): Promise<AgentTurnResponse> {
  return manager.chat(novelId, data).then(result => {
    expect(result).toMatchObject({ accepted: true })
    return result as AgentTurnResponse
  })
}

// ============================================================
// Hoisted mocks（复用既有测试的 mock 体系）
// ============================================================
const {
  mockGetWorkspaceRoot,
  mockReadJson,
  mockCreateDshSession,
  mockReadFile,
  mockWriteFile,
  mockReaddir,
  mockStat,
  mockMkdir,
  mockPrunePersistedSession,
  mockBuildAgentPersona,
} = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadJson: vi.fn(),
  mockCreateDshSession: vi.fn(),
  mockReadFile: vi.fn(),
  mockWriteFile: vi.fn(),
  mockReaddir: vi.fn(),
  mockStat: vi.fn(),
  mockMkdir: vi.fn(),
  mockPrunePersistedSession: vi.fn().mockResolvedValue(undefined),
  // agent-presets 已是函数式 API（buildAgentPersona）：签名 (inkmindDir, agentId) → persona 配置
  mockBuildAgentPersona: vi.fn(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
    prefix: `persona for ${agentId}`,
    suffix: '',
    complete: false,
    includeRuntimeContext: true,
  })),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') }
}))

vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val.startsWith('plain:') ? val.slice(6) : `decrypted-${val}`),
    encrypt: vi.fn((val: string) => `encrypted-${val}`),
    isAvailable: vi.fn(() => true)
  }
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigDir: vi.fn(() => '/fake/config'),
  getAppConfigPath: vi.fn(() => '/fake/config/config.json')
}))

vi.mock('../../../src/main/fs/json-ops', () => ({
  readJson: mockReadJson,
  writeJson: vi.fn(),
  writeTextAtomically: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../../src/main/agent/agent-presets', () => ({
  buildAgentPersona: mockBuildAgentPersona,
}))


// importOriginal 展开保留真实 promptWithContinuation（纯会话逻辑，由 mock 会话驱动）：
// 整体替换会让 session-manager 的新导入解析为 undefined；prunePersistedSession 替换为 mock
// （持久会话产物修剪是清理链的可观测出口，用例按调用参数断言）
vi.mock('../../../src/main/agent/dsh-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/dsh-runtime')>()
  return { ...actual, createDshSession: mockCreateDshSession, prunePersistedSession: mockPrunePersistedSession }
})

// 拦截 mkdir：StatusStore.load 等否则会在真实磁盘上于 /fake/cwd 下建目录（单测不得污染宿主机）
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    readFile: mockReadFile,
    writeFile: mockWriteFile,
    readdir: mockReaddir,
    stat: mockStat,
    mkdir: mockMkdir
  }
})

import { SessionManager, toAgentError } from '../../../src/main/agent/session-manager'
import type { DonePayload } from '../../../src/shared/types/agent'
import type { WindowManager } from '../../../src/main/window-manager'

// max-tokens 续写参数（与 dsh-runtime promptWithContinuation 同源 defaults/constants.json；setup 已填充出厂常量）
const OUTPUT_CONTINUATION_PROMPT = C().limits.outputContinuationPrompt
const MAX_OUTPUT_CONTINUATIONS = C().agentContext.maxOutputContinuations


interface MockWindowManager {
  getNovelCwd: Mock
  getWebContents: Mock
  onNovelWindowClosed: Mock
  send: Mock
}

function createMockWindowManager(): MockWindowManager {
  const send = vi.fn()
  return {
    getNovelCwd: vi.fn(),
    getWebContents: vi.fn(() => ({ send })),
    onNovelWindowClosed: vi.fn(),
    send
  }
}

/** 组装 dsh 会话 mock（DshSession 接口） */
function makeDshSession(overrides: Partial<{
  events: Array<Record<string, unknown>>
  finalText: string
  promptImpl: (prompt: string) => Promise<unknown>
}> = {}) {
  const { events = [], finalText = '' } = overrides
  let subscriber: ((event: Record<string, unknown>) => void) | null = null
  return {
    subscribe: vi.fn((cb: (event: Record<string, unknown>) => void) => { subscriber = cb; return () => { subscriber = null } }),
    prompt: vi.fn(overrides.promptImpl ?? (async () => {
      for (const event of events) subscriber?.(event)
      return { text: finalText, interrupted: false }
    })),
    abort: vi.fn(),
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => {}),
    // 对齐源码：runChat 在 finally 中先读 lastRunError 再 dispose（dispose 会清空会话内部状态）
    lastRunError: vi.fn((): { message: string; code?: string } | undefined => undefined),
    // promptWithContinuation 读取最近 turn 结束原因：'completed' 表示无截断、不触发续写
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退锚点：runChat 建会话后读日志长度（空会话 0 → 不留锚点）；种子与消息锚点不参与既有用例
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    snapshotPrefix: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
  }
}

// 捆绑 defaults/ 目录需真实读盘（出厂值单一真源）：模块顶层取未mock实现供 stub 复用
const realReadFile = (await vi.importActual<typeof FsPromises>('node:fs/promises')).readFile as (p: string, enc: string) => Promise<string>

function resetAllMocks() {
  vi.clearAllMocks()
  mockGetWorkspaceRoot.mockResolvedValue('/fake/workspace')
  mockCreateDshSession.mockResolvedValue(makeDshSession())
  mockReadJson.mockImplementation(async (path: string, defaultValue: unknown) => {
    if (String(path).includes('model-bindings.json')) return { defaultModelId: 'openai:gpt-4', bindings: [] }
    if (String(path).includes('models.json')) return { providers: [{ id: 'openai', apiKey: 'test-key', baseUrl: 'https://api.openai.com', models: [] }] }
    if (String(path).includes('auth.json')) return { openai: 'plain:test-key' }
    // 工作空间全量文件（agents/tool-bindings.json、directory-mapping.json 等）按缺失处理：
    // 返回调用方传入的默认值（agent-config 传 null）→ 触发出厂捆绑回退链，
    // 绑定/映射由 builtin-defaults 直读真实 defaults/（与生产「未种子工作空间」同口径）。
    // 不得返回 {}：{} 是合法的空全量文件，会让 effectiveToolBindings 得到空绑定表而非回退出厂
    return defaultValue
  })
  // 捆绑 defaults/ 目录走真实磁盘（工具绑定/目录映射/上下文预算与生产同口径），工作空间路径返回给定内容
  mockReadFile.mockImplementation(async (p: string, enc: string) => {
    if (String(p).replace(/\\/g, '/').includes('/defaults/')) return realReadFile(p, enc)
    return 'file content'
  })
  mockWriteFile.mockResolvedValue(undefined)
  mockReaddir.mockResolvedValue([])
  mockStat.mockResolvedValue({ mtimeMs: Date.now() } as unknown as Stats)
  mockBuildAgentPersona.mockImplementation(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
    prefix: `persona for ${agentId}`,
    suffix: '',
    complete: false,
    includeRuntimeContext: true,
  }))
  mockPrunePersistedSession.mockResolvedValue(undefined)
}

/** 一站式初始化：重置 mock → 组装 WindowManager 与 SessionManager（各 describe 的公共样板收敛于此） */
function createTestManager(): { wm: MockWindowManager; manager: SessionManager } {
  resetAllMocks()
  const wm = createMockWindowManager()
  const manager = new SessionManager(wm as unknown as WindowManager)
  wm.getNovelCwd.mockReturnValue('/fake/cwd')
  return { wm, manager }
}


// ============================================================
// 命令面临时会话登记
// ============================================================
describe('registerCommandSession', () => {
  it('登记会话代理与稳定持久键，currentPersistKey 读出稳定键且不重复覆盖', async () => {
    const { manager } = createTestManager()
    manager.registerCommandSession('novel-cmd', 'cmd-session-1', '/fake/cwd', 'novel-general')
    await expect(manager.currentPersistKey('novel-cmd', 'cmd-session-1')).resolves.toContain('cmd-session-1')
    // 已登记稳定键的会话再次登记不覆盖原有持久键
    manager.registerCommandSession('novel-cmd', 'cmd-session-1', '/fake/cwd', 'novel-writer')
    await expect(manager.currentPersistKey('novel-cmd', 'cmd-session-1')).resolves.toContain('cmd-session-1')
  })
})

// ============================================================
// 2. toAgentError — 直接测试
// ============================================================
describe('toAgentError', () => {
  it('API Key 相关错误返回 EAGENT_NO_KEY', () => {
    expect(toAgentError(new Error('API Key is invalid'))).toEqual({
      code: 'EAGENT_NO_KEY',
      message: 'API Key is invalid'
    })
  })

  it('未配置 相关错误返回 EAGENT_NO_KEY', () => {
    expect(toAgentError(new Error('模型未配置'))).toEqual({
      code: 'EAGENT_NO_KEY',
      message: '模型未配置'
    })
  })

  it('权限 相关错误返回 EAGENT_PERM', () => {
    expect(toAgentError(new Error('权限不足'))).toEqual({
      code: 'EAGENT_PERM',
      message: '权限不足'
    })
  })

  it('路径 相关错误返回 EAGENT_PATH', () => {
    expect(toAgentError(new Error('路径不存在'))).toEqual({
      code: 'EAGENT_PATH',
      message: '路径不存在'
    })
  })

  it('其他 Error 使用默认 fallback EAGENT_MODEL', () => {
    expect(toAgentError(new Error('something went wrong'))).toEqual({
      code: 'EAGENT_MODEL',
      message: 'something went wrong'
    })
  })

  it('非 Error 类型（字符串）返回 EAGENT_MODEL', () => {
    expect(toAgentError('plain string error')).toEqual({
      code: 'EAGENT_MODEL',
      message: 'plain string error'
    })
  })

  it('非 Error 类型（数字）返回 EAGENT_MODEL', () => {
    expect(toAgentError(42)).toEqual({
      code: 'EAGENT_MODEL',
      message: '42'
    })
  })

  it('显式 fallback EAGENT_CONFIG 优先生效', () => {
    expect(toAgentError(new Error('config parse error'), 'EAGENT_CONFIG')).toEqual({
      code: 'EAGENT_CONFIG',
      message: 'config parse error'
    })
  })

  it('API Key 匹配优先于其他模式', () => {
    expect(toAgentError(new Error('API Key 权限验证失败'))).toEqual({
      code: 'EAGENT_NO_KEY',
      message: 'API Key 权限验证失败'
    })
  })

  it('权限匹配优先于路径和 fallback', () => {
    expect(toAgentError(new Error('权限和路径问题'))).toEqual({
      code: 'EAGENT_PERM',
      message: '权限和路径问题'
    })
  })
})

// ============================================================
// 3. SessionManager — newSession（轮换闸门；不删除任何持久会话产物）
// ============================================================
describe('SessionManager newSession', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('无先前状态且无 currentAgent 时 rotated=true（无闸门可挡，渲染层继续本地清理）', async () => {
    const result = await manager.newSession('nonexistent')
    expect(result.rotated).toBe(true)
    expect(result.agentId).toBeNull()
  })

  it('有状态无活动任务时正常轮换', async () => {
    await manager.switchAgent('novel1', 'novel-writer' as AgentId)
    const result = await manager.newSession('novel1', 'novel-writer' as AgentId)
    expect(result.rotated).toBe(true)
    expect(result.agentId).toBe('novel-writer')
  })

  it('有活动任务时返回 task_running', async () => {
    const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
    mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
    const chatResult = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })
    const result = await manager.newSession('novel1')
    expect(result.rotated).toBe(false)
    expect(result.reason).toBe('task_running')
    await manager.abort('novel1', chatResult.taskId)
    promptResolve({ text: '', interrupted: true })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId, finishReason: 'aborted' }))
    }, { timeout: 60000 })
  })

  it('不传 agentId 时使用 currentAgent 轮换', async () => {
    await manager.switchAgent('novel1', 'novel-writer' as AgentId)
    const result = await manager.newSession('novel1')
    expect(result.rotated).toBe(true)
    expect(result.agentId).toBe('novel-writer')
  })

  it('轮换不修剪任何持久会话产物（含 floating: 前缀键与右侧面板键）', async () => {
    // 会话轮换只换标识：旧会话沉淀为历史条目，切回即 resume 原上下文，产物不得删除
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hi', sessionId: 'floating:正文/a.txt', floating: true, sourcePath: '正文/a.txt' })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.anything())
    }, { timeout: 60000 })
    mockPrunePersistedSession.mockClear()
    await manager.switchAgent('novel1', 'novel-character' as AgentId)
    const result = await manager.newSession('novel1', 'novel-writer' as AgentId)
    expect(result.rotated).toBe(true)
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
  })
})

// ============================================================

// ============================================================
// 9. SessionManager — runChat 空输出错误传播（lastRunError）
// ============================================================
describe('SessionManager runChat 错误传播', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('空输出且 lastRunError 存在时以 AGENT_ERROR 收尾（EAGENT_MODEL，携带模型错误信息）', async () => {
    // dsh 驱动层吞掉的限流/断网错误经 lastRunError 留痕：空回复必须带出该错误而非泛化文案
    const session = makeDshSession({ finalText: '' })
    session.lastRunError.mockReturnValue({ message: 'rate limited' })
    mockCreateDshSession.mockResolvedValue(session)

    const { taskId } = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_ERROR, expect.objectContaining({
        taskId,
        error: { code: 'EAGENT_MODEL', message: '模型调用失败：rate limited' },
      }))
    }, { timeout: 15000 })
  })
})

// ============================================================
// 10. SessionManager — runChat max-tokens 截断续写（推理吃满输出预算回归）
// ============================================================
describe('SessionManager runChat max-tokens 截断续写', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('首轮截断且无可见产出时同会话续写，续写产出后以 DONE 收尾（无截断标记）', async () => {
    const prompts: string[] = []
    const session = makeDshSession({
      promptImpl: async (text: string) => {
        prompts.push(text)
        // 首轮：推理吃满输出预算、正文为空；续写轮：产出正文
        return prompts.length === 1 ? { text: '', interrupted: false } : { text: '续写正文', interrupted: false }
      },
    })
    session.lastTurnEndReason.mockReturnValueOnce('max-tokens').mockReturnValue('completed')
    mockCreateDshSession.mockResolvedValue(session)

    const { taskId } = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' }))
    }, { timeout: 15000 })
    // 续写提示词进入同会话第二轮 prompt
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toBe(OUTPUT_CONTINUATION_PROMPT)
    // 续写正文经消息级兜底通道送达渲染层
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TEXT_DELTA, expect.objectContaining({ taskId, delta: '续写正文' }))
    // 续写成功后整轮视为完整产出：DONE 不带 truncated 标记
    // wm.send 的 payload 为 unknown：收敛为具名类型常量后断言（DONE 载荷契约即 DonePayload）
    const donePayloads = wm.send.mock.calls
      .filter(call => call[0] === IPC_CHANNELS.AGENT_DONE)
      .map(call => call[1] as DonePayload)
    expect(donePayloads.find(payload => payload.taskId === taskId)?.truncated).toBeUndefined()
  })

  it('续写达到上限仍无产出时以截断文案报 AGENT_ERROR（非泛化「未收到 AI 回复内容」）', async () => {
    const prompts: string[] = []
    const session = makeDshSession({
      promptImpl: async (text: string) => {
        prompts.push(text)
        return { text: '', interrupted: false }
      },
    })
    session.lastTurnEndReason.mockReturnValue('max-tokens')
    mockCreateDshSession.mockResolvedValue(session)

    const { taskId } = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_ERROR, expect.objectContaining({
        taskId,
        error: expect.objectContaining({ message: expect.stringContaining('模型输出达到长度上限被截断') }),
      }))
    }, { timeout: 15000 })
    // 首轮 + MAX_OUTPUT_CONTINUATIONS 次续写后停止，不再烧 token
    expect(prompts).toHaveLength(1 + MAX_OUTPUT_CONTINUATIONS)
  })

  it('已有可见产出时截断不续写：DONE 携带 truncated 标记且仅一次 prompt', async () => {
    const session = makeDshSession({ events: [{ type: 'text_delta', delta: '部分正文' }], finalText: '' })
    session.lastTurnEndReason.mockReturnValue('max-tokens')
    mockCreateDshSession.mockResolvedValue(session)

    const { taskId } = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop', truncated: true }))
    }, { timeout: 15000 })
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('无流式事件但首轮返回值携带正文时视为已有产出：max-tokens 不误触发续写', async () => {
    const session = makeDshSession({
      promptImpl: async () => ({ text: '返回值正文', interrupted: false }),
    })
    session.lastTurnEndReason.mockReturnValue('max-tokens')
    mockCreateDshSession.mockResolvedValue(session)

    const { taskId } = await chatN(manager, 'novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop', truncated: true }))
    }, { timeout: 15000 })
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TEXT_DELTA, expect.objectContaining({ taskId, delta: '返回值正文' }))
  })
})
