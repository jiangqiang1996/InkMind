/**
 * global-delegate 单测：跨代理委派执行器（列表页全局助手与小说工作台内的代理共用）。
 *
 * - 前置校验：工作空间未就绪 / 小说不存在 / 代理非小说域 / 调用方未获委派能力 /
 *   目标小说域裁决失败（一律中文拒绝，不触碰会话层）
 * - 直做链路（dsh-runtime 会话桩化）：后台 cwd 登记→释放、直接落盘、事件中继、广播列表
 * - 空产出按失败处理；abortKey 在途可中止（放弃确认卡联动），终态后摘除
 *
 * mock 说明：createDshSession 桩返回可编程假会话（prompt 内可调 onWrite/抛错）；
 * promptWithContinuation 走真实实现（max-tokens 续写守卫同源）；版本仓库桩直写磁盘
 * （落盘断言真实，历史提交由 version-repository 自身单测覆盖）；工具绑定解析走桩
 * （绑定表 × 注册表求交的真实实现在 tool-binding.spec）。
 *
 * 权限模型（重构后）：委派权 = 调用方绑定面确含委派工具 delegate_task（宿主重读权威工具面
 * 复核，防手改配置后按陈旧快照放行），不再限于内置 global 身份；委派会话工具面 = 目标代理
 * 自身的绑定面 × 注册表，**刻意不与调用方取交集**——调用方的工具集说的是「它自己这个会话
 * 能直接调什么」，与「它允许目标在小说域用什么」是两个维度。目标小说按调用方会话域裁决：
 * 列表域经 novelId 定位（缺省即拒），小说域固定当前书（传 novelId 一律拒绝，不得跨书）。
 * 文件域不参与收窄——委派会话 cwd 就是目标小说目录，写入面由 cwd 围栏决定。写入一律直写，
 * 无提案队列。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type * as DshRuntime from '../../../src/main/agent/dsh-runtime.js'
import type * as WorkspaceInitModule from '../../../src/main/fs/workspace-init.js'
import type * as NovelOpsModule from '../../../src/main/fs/novel-ops.js'
import type * as AgentScopeModule from '../../../src/main/ipc/agent-scope.js'
import type * as ToolBindingModule from '../../../src/main/agent/tool-binding.js'
import type * as AgentPresetsModule from '../../../src/main/agent/agent-presets.js'
import type * as SkillsModule from '../../../src/main/skills/skills-manager.js'
import type * as VersionRepoModule from '../../../src/main/agent/version-repository.js'
import type { AgentFileCommit, SubSessionInternalEvent } from '../../../src/main/agent/dsh-tools.js'
import {
  abortDelegatedRun,
  attachGlobalDelegateWindowManager,
  registerDelegatedRun,
  releaseDelegatedRun,
  runDelegatedNovelTask,
} from '../../../src/main/agent/global-delegate.js'
import { beginChapterDraft, chapterDraftSnapshot } from '../../../src/main/agent/chapter-draft.js'
import { writeLog } from '../../../src/main/logger.js'
import { C } from '../../../src/shared/app-config.js'

/** 委派工具名（真源 constants agents.delegationToolName）：调用方绑定面含它才放行委派 */
const DELEGATE = C().agents.delegationToolName

/** buildAgentPersona 桩返回值（代理 persona 整份透传契约的断言基准；vi.mock 工厂在模块求值时即读取，故经 hoisted 提供） */
const PERSONA = vi.hoisted(() => ({ prefix: 'PERSONA', suffix: 'SYS', complete: false, includeRuntimeContext: true }))

/** 假会话句柄（createDshSession 桩产出）：用例经 __emit 驱动订阅回调、经 holders.session 取回 */
interface FakeSession {
  prompt: (text: string) => Promise<{ text: string; interrupted: boolean }>
  subscribe: (fn: (event: Record<string, unknown>) => void) => () => void
  abort: () => void
  dispose: () => Promise<void>
  lastRunError: () => { message: string; code?: string } | undefined
  lastTurnEndReason: () => string
  __emit: (event: Record<string, unknown>) => void
}

const holders = vi.hoisted(() => ({
  root: '',
  record: null as null | { id: string; name: string; path: string },
  novelAgents: [] as Array<{ agentId: string; domain: string }>,
  capturedOptions: null as null | Record<string, unknown>,
  promptImpl: null as null | ((text: string) => Promise<{ text: string; interrupted: boolean }>),
  /** 技能绑定桩（resolveSkillsForAgent 返回值）；skillsError 非空时绑定查询抛错 */
  skills: [] as Array<{ id: string; name: string; instruction: string }>,
  skillsError: null as null | Error,
  /** 版本仓库 write 返回空（契约破坏快速失败） */
  versionWriteMissing: false,
  /** 版本仓库 write 的完整入参快照（直写车道留版本历史：source/operation/agentId/taskId/CAS 期望） */
  versionWriteCalls: [] as Array<Record<string, unknown>>,
  /** createDshSession 建会话期间的一次性钩子（中止登记在装配期到达等场景） */
  onCreate: null as null | ((options: Record<string, unknown>) => void | Promise<void>),
  session: null as null | FakeSession,
  /** 句柄销毁抛错（finally 吞错留痕） */
  disposeError: null as null | Error,
  turnEndReason: 'completed',
  runError: null as null | { message: string; code?: string },
  abortCalls: 0,
  /** listScopedAgents 入参捕获（作用域过滤谓词与兜底工厂契约） */
  scopeFilter: null as null | ((scope: string) => boolean),
  scopeFallback: null as null | (() => unknown),
  /** 工具绑定解析桩：默认所有代理同一份绑定面；工具面收窄用例按 agentId 返回不同清单 */
  bindingsResolver: null as null | ((agentId: string) => string[]),
  /** 本次运行注册表桩（绑定求交的右操作数；默认放行桩里登记的全部工具名） */
  registeredNames: [] as string[],
  /** 绑定解析抛错用例：置位后 resolveAgentAllowedTools 一律抛错 */
  bindingsError: null as null | Error,
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd(), requestSingleInstanceLock: vi.fn(() => true) },
  utilityProcess: { fork: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn() },
}))

vi.mock('../../../src/main/logger.js', async importOriginal => {
  const mod = await importOriginal<{ writeLog: (...args: unknown[]) => void }>()
  return { ...mod, writeLog: vi.fn() }
})

vi.mock('../../../src/main/fs/workspace-init.js', async importOriginal => {
  const mod = await importOriginal<typeof WorkspaceInitModule>()
  return { ...mod, getWorkspaceRoot: vi.fn(async () => holders.root || null), getAppConfigPath: vi.fn(() => '/cfg/app.json') }
})

vi.mock('../../../src/main/fs/novel-ops.js', async importOriginal => {
  const mod = await importOriginal<typeof NovelOpsModule>()
  return { ...mod, getNovelRecord: vi.fn(async () => holders.record) }
})

vi.mock('../../../src/main/ipc/agent-scope.js', async importOriginal => {
  const mod = await importOriginal<typeof AgentScopeModule>()
  return {
    ...mod,
    listScopedAgents: vi.fn(async (filter: (scope: string) => boolean, fallback: () => unknown) => {
      holders.scopeFilter = filter
      holders.scopeFallback = fallback
      return holders.novelAgents
    }),
  }
})

// 工具绑定解析桩：绑定表 × 本次运行注册表求交（真实求交见 tool-binding.ts）
vi.mock('../../../src/main/agent/tool-binding.js', async importOriginal => {
  const mod = await importOriginal<typeof ToolBindingModule>()
  return {
    ...mod,
    resolveAgentAllowedTools: vi.fn(async (_agentDir: string, agentId: string) => {
      if (holders.bindingsError) throw holders.bindingsError
      // 缺省绑定面含委派工具自身：调用方门禁要求它出现在调用方工具面里，缺省解析器对所有
      // 代理返回同一份面，故连同目标代理的缺省面一并放行（工具面收窄用例自带 bindingsResolver）
      const bindings = holders.bindingsResolver?.(agentId)
        ?? ['read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'inspect_body', 'delegate_task']
      const available = new Set(holders.registeredNames)
      return bindings.filter(name => available.has(name))
    }),
  }
})

// 代理 persona 组装桩：委派会话经 buildAgentPersona 直取整份 persona（组合规则见 agent-presets.spec）
vi.mock('../../../src/main/agent/agent-presets.js', async importOriginal => {
  const mod = await importOriginal<typeof AgentPresetsModule>()
  return { ...mod, buildAgentPersona: vi.fn(async () => PERSONA) }
})

vi.mock('../../../src/main/skills/skills-manager.js', async importOriginal => {
  const mod = await importOriginal<typeof SkillsModule>()
  return {
    ...mod,
    resolveSkillsForAgent: vi.fn(async () => {
      if (holders.skillsError) throw holders.skillsError
      return holders.skills
    }),
  }
})

vi.mock('../../../src/main/agent/version-repository.js', async importOriginal => {
  const mod = await importOriginal<typeof VersionRepoModule>()
  return {
    ...mod,
    getVersionRepository: vi.fn((cwd: string) => ({
      write: vi.fn(async (input: { filePath: string; content: string }) => {
        holders.versionWriteCalls.push({ ...input })
        if (holders.versionWriteMissing) return undefined
        const { filePath, content } = input
        const full = join(cwd, filePath)
        mkdirSync(dirname(full), { recursive: true })
        const { writeFile } = await import('node:fs/promises')
        await writeFile(full, content, 'utf-8')
        return { filePath }
      }),
    })),
  }
})

vi.mock('../../../src/main/agent/dsh-runtime.js', async importOriginal => {
  const mod = await importOriginal<typeof DshRuntime>()
  return {
    ...mod,
    // 注册面出口（绑定求交的右操作数）：与本文件的注册表桩同源
    runtimeToolNames: vi.fn(() => [...holders.registeredNames]),
    createDshSession: vi.fn(async (options: Record<string, unknown>) => {
      holders.capturedOptions = options
      if (holders.onCreate) await holders.onCreate(options)
      let listener: ((event: Record<string, unknown>) => void) | null = null
      const session: FakeSession = {
        prompt: async (text: string) => holders.promptImpl!(text),
        subscribe: vi.fn((fn: (event: Record<string, unknown>) => void) => {
          listener = fn
          return () => { listener = null }
        }),
        abort: vi.fn(() => { holders.abortCalls += 1 }),
        dispose: vi.fn(async () => {
          if (holders.disposeError) throw holders.disposeError
        }),
        lastRunError: () => holders.runError ?? undefined,
        lastTurnEndReason: () => holders.turnEndReason,
        __emit: (event: Record<string, unknown>) => listener?.(event),
      }
      holders.session = session
      return session
    }),
  }
})

const sent: Array<{ channel: string; payload: unknown }> = []
const mockWindowManager = {
  registerBackgroundCwd: vi.fn(),
  unregisterBackgroundCwd: vi.fn(),
  broadcastNovelsChanged: vi.fn(),
  getWebContents: vi.fn(() => ({ send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) } })),
}

let root: string
let novelDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-gd-ws-'))
  novelDir = join(root, 'nv-1')
  mkdirSync(novelDir, { recursive: true })
  holders.root = root
  holders.record = { id: 'nv-1', name: '委派书', path: novelDir }
  holders.novelAgents = [{ agentId: 'novel-writer', domain: 'novel' }]
  holders.capturedOptions = null
  holders.skills = []
  holders.skillsError = null
  holders.registeredNames = ['read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'inspect_body', DELEGATE]
  holders.bindingsError = null
  holders.versionWriteMissing = false
  holders.versionWriteCalls = []
  holders.onCreate = null
  holders.session = null
  holders.disposeError = null
  holders.turnEndReason = 'completed'
  holders.runError = null
  holders.abortCalls = 0
  holders.scopeFilter = null
  holders.scopeFallback = null
  holders.bindingsResolver = null
  holders.promptImpl = async () => ({ text: 'Done', interrupted: false })
  sent.length = 0
  vi.clearAllMocks()
  attachGlobalDelegateWindowManager(mockWindowManager as never)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function relayCollector(): { events: Array<{ subTaskId: string; agentId: string; event: SubSessionInternalEvent }>; fn: (subTaskId: string, agentId: string, event: SubSessionInternalEvent) => void } {
  const events: Array<{ subTaskId: string; agentId: string; event: SubSessionInternalEvent }> = []
  return { events, fn: (subTaskId, agentId, event) => { events.push({ subTaskId, agentId, event }) } }
}

describe('前置校验（fail-closed，会话层零触碰）', () => {
  it('工作空间未就绪拒绝', async () => {
    holders.root = ''
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })).rejects.toThrow(
      C().uiMessages.workspaceNotReady,
    )
  })

  it('小说不存在拒绝', async () => {
    holders.record = null
    await expect(runDelegatedNovelTask({ novelId: 'nv-x', agentId: 'novel-writer', task: '写' })).rejects.toThrow('小说不存在: nv-x')
  })

  it('非小说域代理拒绝', async () => {
    holders.novelAgents = [{ agentId: 'novel-general', domain: 'novel' }]
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })).rejects.toThrow(
      '代理「novel-writer」不可在工作台使用',
    )
  })

  it('代理不适用于当前作品类型时拒绝（剧本项目不可委派小说专属 writer）', async () => {
    const screenplayDir = join(root, 'nv-screenplay')
    await mkdir(join(screenplayDir, C().dirNames.design, C().dirNames.screenplaySettingsDir), { recursive: true })
    holders.record = { id: 'nv-screenplay', name: '委派剧本', path: screenplayDir }
    await expect(runDelegatedNovelTask({ novelId: 'nv-screenplay', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('代理「novel-writer」不适用于当前剧本项目')
    expect(holders.capturedOptions).toBeNull()
  })

  // 委派权口径（重构后）：与其它工具完全一致——绑定表勾了委派工具即可委派，不再限于内置
  // global 身份；没勾即 fail-closed（宿主执行前重读调用方权威工具面复核），且不创建目标
  // 会话、不登记后台 cwd。
  it('调用方绑定面未含委派工具即 fail-closed，且不创建目标会话', async () => {
    holders.bindingsResolver = () => ['read', 'write', 'chapter_commit']
    await expect(runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '写',
      callerAgentId: 'custom-list-agent',
    })).rejects.toThrow('该代理未获得委派能力（在「设置 → 代理配置 → 工具绑定」里勾选后重试）')
    expect(holders.capturedOptions).toBeNull()
    expect(mockWindowManager.registerBackgroundCwd).not.toHaveBeenCalled()
  })

  it('任意代理绑定面含委派工具即可委派（不再限于内置 global 身份）', async () => {
    holders.bindingsResolver = agentId => (agentId === 'custom-list-agent'
      ? ['read', DELEGATE]
      : ['read', 'write', 'chapter_commit'])
    holders.promptImpl = promptWithDelta('完成')
    const result = await runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '写',
      callerAgentId: 'custom-list-agent',
    })
    expect(result.novelId).toBe('nv-1')
    expect(holders.capturedOptions?.allowedTools).toEqual(['read', 'write', 'chapter_commit'])
  })

  // 委派工具面 = 目标代理自身的绑定表 × 注册表，**刻意不与调用方取交集**：
  // 调用方的工具集说的是「它自己这个会话能直接调什么」，与「它允许目标在小说域用什么」是两个维度。
  // 取交集会把调用方没绑的工具从目标面里整体削掉（如调用方未绑章节事务动词时，目标写作代理的
  // 正文车道随之消失——write 对 正文/*.txt 一律 EAGENT_PATH 拒绝，四个 chapter_* 又不在交集里，
  // 委派写作代理一字也写不进）。
  it('委派工具面以目标代理绑定表为准，不与调用方取交集（章节事务车道原样保留）', async () => {
    // 目标绑定面里的 subagent 未登记在本次运行注册表（桩注册表），按「绑定表 × 注册表求交」自然出局；
    // 调用方独有的 delegate_task 同样不泄漏（目标未绑定）
    holders.bindingsResolver = agentId => (agentId === C().globalAssistant.agentId
      ? ['read', 'write', 'inspect_body', DELEGATE]
      : ['read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'subagent'])
    holders.promptImpl = promptWithDelta('完成')
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    // 章节事务四动词逐条保留——它们不在调用方绑定面里，取交集会把它们整体削掉（正文写不进去）
    expect(holders.capturedOptions?.allowedTools).toEqual([
      'read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort',
    ])
    // delegate_tool_face 的 effectiveTools 即「目标代理在委派会话里真正能看到的工具集」：
    // 日志载荷与传入会话的 allowedTools 同源，工具面收窄问题据此定位
    expect(vi.mocked(writeLog)).toHaveBeenCalledWith(
      'info', 'agent',
      expect.stringContaining(
        '[delegate-security] delegate_tool_face novel=nv-1 target=novel-writer effectiveTools=["read","write","chapter_begin","chapter_append","chapter_commit","chapter_abort"]',
      ),
    )
  })

  // 调用方绑定面不含正文事务四动词时（用户可逐代理收回工具），事务车道仍不该被削——
  // 这正是「不取交集」的直接后果，目标写作代理写正文不依赖调用方恰好授权。
  it('出厂调用方未绑事务四动词时，事务车道仍原样进委派会话', async () => {
    const transaction = ['chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort']
    // 调用方绑定面不含正文事务四动词，但必须含委派工具本身（缺它门禁即拒）
    holders.bindingsResolver = agentId => (agentId === C().globalAssistant.agentId
      ? ['read', 'write', DELEGATE]
      : ['read', 'write', ...transaction, 'subagent'])
    holders.promptImpl = promptWithDelta('完成')
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    // 事务四动词逐条保留，顺序即目标绑定面顺序
    expect(holders.capturedOptions?.allowedTools).toEqual(['read', 'write', ...transaction])
  })

  it('调用方传入的工具面快照只入审计日志，不裁剪目标工具面（委派不缩小目标代理的绑定面）', async () => {
    holders.bindingsResolver = agentId => (agentId === C().globalAssistant.agentId
      ? ['read', 'write', 'inspect_body', DELEGATE]
      : ['read', 'write', 'inspect_body'])
    holders.promptImpl = promptWithDelta('完成')
    await runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '写',
      callerAgentId: C().globalAssistant.agentId,
      callerTools: ['read', 'inspect_body'],
    })
    expect(holders.capturedOptions?.allowedTools).toEqual(['read', 'write', 'inspect_body'])
    // 调用方面仍留痕：委派发起点是谁、它当时握着什么工具，排障时据此回溯
    expect(vi.mocked(writeLog)).toHaveBeenCalledWith(
      'info', 'agent',
      expect.stringContaining('[delegate-security] delegate_caller'),
    )
  })

  // callerAgentId 缺省按内置全局助手口径裁决（宿主确认卡路径即此形态）：工具面快照单独传入
  // 不再触发「身份缺失」拒绝，只与权威读取的结果取交集留痕。
  it('callerAgentId 缺省按内置全局助手口径裁决：快照只入审计，目标面不因之收窄', async () => {
    holders.bindingsResolver = agentId => (agentId === C().globalAssistant.agentId
      ? ['read', 'write', DELEGATE]
      : ['read', 'write', 'chapter_commit'])
    holders.promptImpl = promptWithDelta('完成')
    const result = await runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '写',
      callerTools: ['read'],
    })
    expect(result.novelId).toBe('nv-1')
    expect(holders.capturedOptions?.allowedTools).toEqual(['read', 'write', 'chapter_commit'])
  })

  // 目标小说裁决按调用方会话域分流：列表域（缺省）必须经 novelId 定位目标书
  it('列表域缺 novelId 拒绝（先用 list_novels 查询）', async () => {
    await expect(runDelegatedNovelTask({ agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('缺少 novelId 参数（先用 list_novels 查询）')
    expect(holders.capturedOptions).toBeNull()
    expect(mockWindowManager.registerBackgroundCwd).not.toHaveBeenCalled()
  })

  // 小说工作台内的委派固定当前书：显式传 novelId 一律拒绝——否则小说内会话可借委派
  // 跨书改写别人的作品（目标书由 callerNovelId 一处裁决，调用方无从指定）
  it('小说域委派不得跨书：显式传 novelId 一律拒绝', async () => {
    await expect(runDelegatedNovelTask({
      novelId: 'nv-2',
      agentId: 'novel-writer',
      task: '写',
      callerDomain: 'novel',
      callerNovelId: 'nv-1',
    })).rejects.toThrow('小说工作台内的委派不需要指定小说（目标就是当前书）')
    expect(holders.capturedOptions).toBeNull()
    expect(mockWindowManager.registerBackgroundCwd).not.toHaveBeenCalled()
  })

  it('小说域委派缺 callerNovelId 拒绝（调用方小说上下文缺失）', async () => {
    await expect(runDelegatedNovelTask({
      agentId: 'novel-writer',
      task: '写',
      callerDomain: 'novel',
    })).rejects.toThrow('调用方小说上下文缺失，无法委派')
    expect(holders.capturedOptions).toBeNull()
    expect(mockWindowManager.registerBackgroundCwd).not.toHaveBeenCalled()
  })

  it('小说域委派目标即当前书：会话 scope、后台 cwd 与回执 novelId 都取 callerNovelId', async () => {
    holders.promptImpl = promptWithDelta('完成')
    const result = await runDelegatedNovelTask({
      agentId: 'novel-writer',
      task: '写',
      callerDomain: 'novel',
      callerNovelId: 'nv-1',
    })
    expect(result.novelId).toBe('nv-1')
    expect(holders.capturedOptions).toMatchObject({ cwd: novelDir, scope: { novelId: 'nv-1' }, domain: 'novel' })
    expect(mockWindowManager.registerBackgroundCwd).toHaveBeenCalledWith('nv-1', novelDir)
    expect(mockWindowManager.unregisterBackgroundCwd).toHaveBeenCalledWith('nv-1')
  })

  it('调用方绑定面读取失败时拒绝委派', async () => {
    holders.bindingsError = new Error('绑定表损坏')
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('委派调用者能力读取失败，已拒绝执行')
    expect(holders.capturedOptions).toBeNull()
  })

  // 回归钉：调用方（内置 global）的出厂绑定清单必须含委派工具（否则它一个任务也委派不出去）；
  // 目标写作代理的写入与章节事务动词来自它自己的绑定表——委派会话工具面与调用方刻意不取
  // 交集（调用方没绑正文事务时目标仍原样保有，见上方「出厂调用方未绑事务四动词」用例），
  // 取交集会让目标代理的写入能力受调用方绑定状态牵制。直接比对出厂绑定表，防台账漂移。
  it('出厂绑定表下调用方可委派、目标代理保有写入与章节事务', async () => {
    const { readFile } = await import('node:fs/promises')
    const defaultsDir = resolve(__dirname, '../../../defaults/agents')
    const bindings = (JSON.parse(await readFile(join(defaultsDir, 'tool-bindings.json'), 'utf-8')) as {
      bindings: Record<string, string[]>
    }).bindings
    const globalId = C().globalAssistant.agentId
    // 委派权真源：调用方绑定面含委派工具才放行（内置 global 与通用代理同表逐项维护）
    expect(bindings[globalId]).toContain(DELEGATE)
    expect(bindings[C().agents.novelGeneralId]).toContain(DELEGATE)
    // 通用代理与其余内置代理同表维护 general 行（绑定表是工具能力的唯一真源，无全集豁免旁路）
    expect(C().agents.novelGeneralId in bindings).toBe(true)
    // 目标写作代理自绑写入与正文事务：委派会话工具面取自它自己的绑定表
    expect(bindings['novel-writer']).toContain('write')
    expect(bindings['novel-writer']).toContain('chapter_commit')
    // 列表页全局组工具只出现在 global 行，小说域代理不绑定建书/导入/清单能力
    expect(bindings[globalId]).toContain('create_novel')
    expect(bindings[globalId]).toContain('list_novels')
    expect(bindings['novel-writer']).not.toContain('create_novel')
  })

  it('非流式回复（只有最终快照文本、无 text_delta）：按可见产出成功返回并回填中继', async () => {
    holders.promptImpl = async () => ({ text: '第一季概要设计包已交付', interrupted: false })
    const relay = relayCollector()
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: 'x', onSubSessionEvent: relay.fn })
    expect(result.text).toBe('第一季概要设计包已交付')
    expect(result.fileChanges).toEqual([])
    expect(relay.events.map(item => item.event.type)).toEqual(['start', 'text_delta', 'done'])
    expect(relay.events[1].event).toEqual({ type: 'text_delta', delta: '第一季概要设计包已交付' })
  })

  it('模型调用失败且无产出：透传真实失败原因而非泛化空产出', async () => {
    holders.promptImpl = async () => ({ text: '', interrupted: false })
    holders.runError = { message: 'Free usage limit reached', code: 'RATE_LIMIT' }
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('模型调用失败：Free usage limit reached')
  })

  it('max-tokens 截断续写仍无产出：上报截断而非泛化空产出', async () => {
    holders.promptImpl = async () => ({ text: '', interrupted: false })
    holders.turnEndReason = 'max-tokens'
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('模型输出达到长度上限被截断')
  })

  it('空产出错误带有效工具集诊断', async () => {
    // 调用方绑定面只留委派工具自身，目标绑定面只有 read（缺 write 时错误文案要能直接看出）
    holders.bindingsResolver = agentId => (agentId === C().globalAssistant.agentId ? [DELEGATE] : ['read'])
    holders.promptImpl = async () => ({ text: '   ', interrupted: false })
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('委派任务未产生任何输出（有效工具集: read；')
  })
})

describe('直做链路', () => {
  it('直接落盘 + 中继 start/done + 广播 + 后台 cwd 释放', async () => {
    holders.promptImpl = async text => {
      const options = holders.capturedOptions as unknown as {
        onWrite: (params: { relPath: string; content: string }) => Promise<{ filePath: string }>
      }
      // 代理 persona 由 buildAgentPersona 统一组装后整份透传（挂载经官方 dsh-persona 行，不在委派层拼装）
      expect(holders.capturedOptions?.persona).toEqual(PERSONA)
      expect(text).toContain('续写第一章')
      await options.onWrite({ relPath: '正文/001-开篇.txt', content: '正文内容' })
      return { text: '已续写', interrupted: false }
    }
    const relay = relayCollector()
    const result = await runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '续写第一章',
      onSubSessionEvent: relay.fn,
    })
    // 落盘断言真实文件
    await expect(readFile(join(novelDir, '正文/001-开篇.txt'), 'utf-8')).resolves.toBe('正文内容')
    // 写入一律直写：回执只带 fileChanges 与 novelId，无提案提交计数；
    // 非流式通道的最终文本同样回填（不再因「无 text_delta」被判空产出）
    expect(result).toMatchObject({ novelId: 'nv-1', text: '已续写', fileChanges: [{ filePath: '正文/001-开篇.txt', operation: 'create' }] })
    expect(result).not.toHaveProperty('proposalsCommitted')
    expect(result.text).toBe('已续写')
    // 会话装配：小说域 scope + 全局 feature（用量归全局助手）
    expect(holders.capturedOptions).toMatchObject({
      cwd: novelDir,
      agentId: 'novel-writer',
      scope: { novelId: 'nv-1' },
      feature: 'global-assistant',
    })
    // 中继 start→text_delta→done（无流式帧时用最终快照文本补齐，done 只带摘要）
    expect(relay.events.map(item => item.event.type)).toEqual(['start', 'text_delta', 'done'])
    expect(relay.events[1].event).toEqual({ type: 'text_delta', delta: '已续写' })
    expect(relay.events[2].event).toEqual({ type: 'done', summary: '已续写' })
    // 直写车道的另一半是版本快照：source='ai' + 落盘代理与任务标识 + 新建文件的 CAS 期望。
    // 统一走 writeAgentFile 后 baseline=null 落成 expectMissing（不再另带空串 expectedContent），
    // 两者同为「落盘前确认目标不存在」的同一表达
    expect(holders.versionWriteCalls).toHaveLength(1)
    expect(holders.versionWriteCalls[0]).toMatchObject({
      filePath: '正文/001-开篇.txt',
      content: '正文内容',
      source: 'ai',
      operation: 'replace',
      agentId: 'novel-writer',
      expectMissing: true,
    })
    expect(holders.versionWriteCalls[0].expectedContent).toBeUndefined()
    expect(String(holders.versionWriteCalls[0].taskId)).toContain('delegate-')
    // 直写车道同样推小说窗口的文件变更事件
    expect(sent.map(item => item.channel)).toContain(C().ipcChannels.AGENT_FILE_CHANGE)
    // 后台 cwd 成对登记释放 + 列表广播
    expect(mockWindowManager.registerBackgroundCwd).toHaveBeenCalledWith('nv-1', novelDir)
    expect(mockWindowManager.unregisterBackgroundCwd).toHaveBeenCalledWith('nv-1')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalled()
  })

  it('章节事务接入委派车道：基线取观察台账（先读后写），落盘后回填，文件变更记账', async () => {
    mkdirSync(join(novelDir, '正文'), { recursive: true })
    await writeFile(join(novelDir, '正文/001-开篇.txt'), '旧内容', 'utf-8')
    holders.promptImpl = async () => {
      const options = holders.capturedOptions as unknown as {
        getWriteBaseline: (relPath: string) => Promise<string | null | undefined>
        onRead: (observation: { relPath: string; content: string }) => void
        onFileCommitted: (notice: AgentFileCommit) => void
      }
      // 未观察的既有章节按「必须仍不存在」裁决（与对话车道同口径），不再退化为写时现读盘
      expect(await options.getWriteBaseline('正文/001-开篇.txt')).toBeNull()
      // read 工具读到内容即建观察：基线随观察走
      options.onRead({ relPath: '正文/001-开篇.txt', content: '旧内容' })
      expect(await options.getWriteBaseline('正文/001-开篇.txt')).toBe('旧内容')
      options.onFileCommitted({
        relPath: '正文/001-开篇.txt',
        filePath: '正文/001-开篇.txt',
        cwd: novelDir,
        content: '新内容',
        operation: 'replace',
        fileChange: {
          versionId: 'version-1',
          filePath: '正文/001-开篇.txt',
          lineChanges: 1,
          operation: 'replace',
          addedLines: 1,
          removedLines: 1,
          taskId: 'delegate-task',
        },
      })
      // 写成功以落盘内容回填台账：下一次写同一文件的基线跟着磁盘走
      expect(await options.getWriteBaseline('正文/001-开篇.txt')).toBe('新内容')
      return { text: '完成', interrupted: false }
    }
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(result.fileChanges).toContainEqual({ filePath: '正文/001-开篇.txt', operation: 'replace' })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_FILE_CHANGE
      && (item.payload as { filePath?: string }).filePath === '正文/001-开篇.txt')).toBe(true)
  })

  it('直写车道基线取观察台账：未观察既有文件直接拒绝（不覆盖），读到即以观察内容为期望', async () => {
    mkdirSync(join(novelDir, '设计'), { recursive: true })
    await writeFile(join(novelDir, '设计/总纲.md'), '用户写的大纲', 'utf-8')
    holders.promptImpl = async () => {
      const options = holders.capturedOptions as unknown as {
        onWrite: (params: { relPath: string; content: string }) => Promise<{ filePath: string }>
        onRead: (observation: { relPath: string; content: string }) => void
      }
      // 未观察的既有文件：统一写入车道按 writeTargetNotObserved 拒绝——委派期间的
      // 用户并发编辑不会被无条件覆盖（与对话车道同一裁决），模型先读一次即可继续
      await expect(options.onWrite({ relPath: '设计/总纲.md', content: 'AI 覆盖' }))
        .rejects.toThrow(C().uiMessages.writeTargetNotObserved)
      expect(holders.versionWriteCalls).toHaveLength(0)
      // read 一次后基线 = 观察到的内容，写入放行且 CAS 期望随之落地
      options.onRead({ relPath: '设计/总纲.md', content: '用户写的大纲' })
      await options.onWrite({ relPath: '设计/总纲.md', content: 'AI 覆盖2' })
      expect(holders.versionWriteCalls).toHaveLength(1)
      expect(holders.versionWriteCalls[0]).toMatchObject({ filePath: '设计/总纲.md', expectedContent: '用户写的大纲' })
      expect(holders.versionWriteCalls[0].expectMissing).toBeUndefined()
      return { text: '完成', interrupted: false }
    }
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(result.fileChanges).toEqual([{ filePath: '设计/总纲.md', operation: 'replace' }])
  })

  it('任务终态释放本任务名下的在途章节草稿（残留会让该章此后整篇写入被拒）', async () => {
    let draftId = ''
    holders.promptImpl = async () => {
      const scope = (holders.capturedOptions as { scope: { taskId: string } }).scope
      const owner = { novelId: 'nv-1', cwd: novelDir, ownerTaskId: scope.taskId }
      const begun = beginChapterDraft(owner, owner, '正文/001-开篇.txt')
      if (!begun.ok) throw new Error(begun.reason)
      draftId = begun.draftId
      // 任务运行期草稿在册：同文件的整篇写入/打补丁此刻会被 chapterWriteDraftInFlight 拒绝
      expect(chapterDraftSnapshot(draftId)).not.toBeNull()
      holders.session?.__emit({ type: 'text_delta', delta: '完成' })
      return { text: '完成', interrupted: false }
    }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    // 委派任务终态即释放：不释放则该文件在进程内永久「有未提交草稿」
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })

  it('abortKey 在途可中止，终态后摘除', async () => {
    holders.promptImpl = async () => {
      expect(abortDelegatedRun('card-1')).toBe(true)
      const options = holders.capturedOptions as unknown as {
        onWrite: (params: { relPath: string; content: string }) => Promise<{ filePath: string }>
      }
      await expect(options.onWrite({ relPath: '正文/a.txt', content: 'x' })).rejects.toThrow('任务已中止')
      return { text: '', interrupted: true }
    }
    const relay = relayCollector()
    await expect(
      runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', onSubSessionEvent: relay.fn, abortKey: 'card-1' }),
    ).rejects.toThrow()
    expect(relay.events.at(-1)?.event.type).toBe('error')
    // 终态摘除：再次中止返回 false
    expect(abortDelegatedRun('card-1')).toBe(false)
    expect(abortDelegatedRun('never-registered')).toBe(false)
  })
})

// ============================================================
// 中止登记、装配期竞态与写入/中继契约（补边）
// ============================================================

/** 会话装配入参快照的读写契约面（onWrite 用例驱动入口） */
interface SessionAssembly {
  onWrite: (params: { relPath: string; content: string }) => Promise<{ filePath: string }>
}

/** 取回当前假会话装配时的入参（未经装配即抛错，避免静默读到空形状） */
function assembly(): SessionAssembly {
  const options = holders.capturedOptions
  if (!options) throw new Error('会话尚未装配')
  return options as unknown as SessionAssembly
}

/** prompt 桩：派发一段正文增量（「有可见产出」判定通过）后返回最终文本 */
function promptWithDelta(delta: string, capture?: (text: string) => void) {
  return async (text: string) => {
    capture?.(text)
    holders.session?.__emit({ type: 'text_delta', delta })
    return { text: delta, interrupted: false }
  }
}

describe('中止登记生命周期', () => {
  it('registerDelegatedRun 幂等：同键复用同一控制器；release 后不再可中止', () => {
    const first = registerDelegatedRun('card-x')
    expect(registerDelegatedRun('card-x')).toBe(first)
    expect(abortDelegatedRun('card-x')).toBe(true)
    expect(first.signal.aborted).toBe(true)
    releaseDelegatedRun('card-x')
    expect(abortDelegatedRun('card-x')).toBe(false)
  })

  it('执行器未接入窗口管理器：中文拒绝且不触达会话层', async () => {
    attachGlobalDelegateWindowManager(null as never)
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' }))
      .rejects.toThrow('委派执行器未就绪')
    expect(holders.capturedOptions).toBeNull()
  })

  it('传入已中止的 signal：不建会话直接以中止错误收口，后台 cwd 成对释放', async () => {
    const controller = new AbortController()
    controller.abort()
    const relay = relayCollector()
    await expect(runDelegatedNovelTask({
      novelId: 'nv-1',
      agentId: 'novel-writer',
      task: '写',
      signal: controller.signal,
      onSubSessionEvent: relay.fn,
    })).rejects.toThrow('任务已中止')
    expect(holders.capturedOptions).toBeNull()
    expect(mockWindowManager.unregisterBackgroundCwd).toHaveBeenCalledWith('nv-1')
    expect(relay.events.map(item => item.event.type)).toEqual(['start', 'error'])
  })

  it('中止在装配期到达（会话已建）：补一次判定并中止会话，不再发起模型轮', async () => {
    // 装配期 abort 对空闲代理 cancel 是 no-op：入口检查必须拦住（否则照常烧满一轮模型调用）
    holders.onCreate = () => { abortDelegatedRun('card-race') }
    holders.promptImpl = promptWithDelta('已中止')
    await expect(runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', abortKey: 'card-race' }))
      .rejects.toThrow('任务已中止')
    expect(holders.abortCalls).toBe(1)
    expect(mockWindowManager.unregisterBackgroundCwd).toHaveBeenCalledWith('nv-1')
  })

  it('在途 signal 中止：转发到会话 abort，执行体照常收口', async () => {
    const controller = new AbortController()
    holders.promptImpl = async () => {
      controller.abort()
      holders.session?.__emit({ type: 'text_delta', delta: '收尾' })
      return { text: '收尾', interrupted: true }
    }
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', signal: controller.signal })
    expect(holders.abortCalls).toBe(1)
    expect(result.text).toBe('收尾')
  })
})

describe('技能手势前缀与写入契约', () => {
  it('skillIds 绑定命中转为官方 `/name` 手势前缀；未绑定跳过留痕、空白 id 剔除', async () => {
    holders.skills = [{ id: 'style', name: '文风', instruction: '  保持简洁  ' }]
    let promptText = ''
    holders.promptImpl = (text: string) => { promptText = text; return promptWithDelta('完成')(text) }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', skillIds: ['style', 'ghost', '   '] })
    // 技能正文注入归官方手势监听器：委派层只把绑定命中的 id 还原成手势 token 并入任务正文；
    // persona 必须与 buildAgentPersona 的整份结果一致——技能块不混入系统提示词面
    expect(promptText).toBe('/style\n写')
    expect(holders.capturedOptions?.persona).toEqual(PERSONA)
    expect(vi.mocked(writeLog)).toHaveBeenCalledWith(
      'warn', 'agent', expect.stringContaining('delegate_skill_skipped agent=novel-writer skill=ghost'),
    )
  })

  it('多个绑定技能按请求序拼成一行手势', async () => {
    holders.skills = [
      { id: 'style', name: '文风', instruction: '简洁' },
      { id: 'plot', name: '伏笔', instruction: '埋线' },
    ]
    let promptText = ''
    holders.promptImpl = (text: string) => { promptText = text; return promptWithDelta('完成')(text) }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', skillIds: ['style', 'plot'] })
    expect(promptText).toBe('/style /plot\n写')
  })

  it('技能绑定查询失败：留痕降级空手势，任务照常执行', async () => {
    holders.skillsError = new Error('绑定文件损坏')
    let promptText = ''
    holders.promptImpl = (text: string) => { promptText = text; return promptWithDelta('完成')(text) }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', skillIds: ['style'] })
    expect(promptText).toBe('写')
    expect(vi.mocked(writeLog)).toHaveBeenCalledWith(
      'warn', 'agent', expect.stringContaining('delegate_skill_failed agent=novel-writer: 绑定文件损坏'),
    )
  })

  it('无 skillIds：任务正文逐字透传，不加任何手势', async () => {
    let promptText = ''
    holders.promptImpl = (text: string) => { promptText = text; return promptWithDelta('完成')(text) }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写第一章' })
    expect(promptText).toBe('写第一章')
  })

  it('写入目标越界被拒绝（路径守卫）', async () => {
    let rejected: string | undefined
    holders.promptImpl = async () => {
      rejected = await assembly().onWrite({ relPath: '../越界.txt', content: 'x' })
        .then(() => undefined, (err: Error) => err.message)
      holders.session?.__emit({ type: 'text_delta', delta: '已拒绝' })
      return { text: '已拒绝', interrupted: false }
    }
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(rejected).toBe('写入目标路径无效')
    expect(result.fileChanges).toEqual([])
  })

  it('版本仓库未返回变更摘要：契约破坏快速失败', async () => {
    holders.versionWriteMissing = true
    let rejected: string | undefined
    holders.promptImpl = async () => {
      rejected = await assembly().onWrite({ relPath: '正文/a.txt', content: 'x' })
        .then(() => undefined, (err: Error) => err.message)
      holders.session?.__emit({ type: 'text_delta', delta: '写入失败' })
      return { text: '写入失败', interrupted: false }
    }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(rejected).toBe('版本写入未返回变更摘要')
  })

  it('读取既有内容遇真实 IO 错误上抛，不伪装为新建文件车道', async () => {
    mkdirSync(join(novelDir, '目录目标'), { recursive: true })
    let rejectedCode: string | undefined
    holders.promptImpl = async () => {
      rejectedCode = await assembly().onWrite({ relPath: '目录目标', content: 'x' })
        .then(() => undefined, (err: NodeJS.ErrnoException) => err.code)
      holders.session?.__emit({ type: 'text_delta', delta: '失败' })
      return { text: '失败', interrupted: false }
    }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(rejectedCode).toBe('EISDIR')
  })

  it('父路径是文件（不是目录）：写入前即拒绝并说明原因', async () => {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(novelDir, '父文件.txt'), 'x', 'utf-8')
    let rejected: string | undefined
    holders.promptImpl = async () => {
      rejected = await assembly().onWrite({ relPath: '父文件.txt/子.txt', content: 'x' })
        .then(() => undefined, (err: Error) => err.message)
      holders.session?.__emit({ type: 'text_delta', delta: '已拒绝' })
      return { text: '已拒绝', interrupted: false }
    }
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(rejected).toContain('路径父级不是目录')
  })

  it('会话销毁失败被吞：执行结果照常返回、后台 cwd 照常释放', async () => {
    holders.disposeError = new Error('句柄已释放')
    holders.promptImpl = promptWithDelta('完成')
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(result.text).toBe('完成')
    expect(mockWindowManager.unregisterBackgroundCwd).toHaveBeenCalledWith('nv-1')
  })
})

describe('事件中继与续写守卫', () => {
  it('文本/思考/工具起止/子会话建卡按帧转发，done 汇总正文', async () => {
    holders.promptImpl = async () => {
      const emit = holders.session!.__emit
      emit({ type: 'text_delta', delta: '正文' })
      emit({ type: 'reasoning_delta', delta: '思考' })
      emit({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'p' })
      emit({ type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: 'r', success: true })
      emit({ type: 'sub_session', subTaskId: 'sub-9', phase: 'start' })
      return { text: '', interrupted: false }
    }
    const relay = relayCollector()
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写', onSubSessionEvent: relay.fn })
    expect(relay.events.map(item => item.event.type)).toEqual(['start', 'text_delta', 'reasoning_delta', 'tool_start', 'tool_end', 'done'])
    expect(relay.events[1].event).toEqual({ type: 'text_delta', delta: '正文' })
    expect(relay.events[2].event).toEqual({ type: 'reasoning_delta', delta: '思考' })
    expect(relay.events[3].event).toEqual({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'p' })
    expect(relay.events[4].event).toEqual({ type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: 'r', success: true })
    expect(result.text).toBe('正文')
    // done 摘要取累积的流式正文（各 text_delta 依序拼接），非空路径同样钉住
    expect(relay.events.at(-1)?.event).toEqual({ type: 'done', summary: '正文' })
  })

  it('max-tokens 截断且无产出：经续写守卫补一轮', async () => {
    holders.turnEndReason = 'max-tokens'
    const prompts: string[] = []
    holders.promptImpl = async text => {
      prompts.push(text)
      if (text === C().limits.outputContinuationPrompt) {
        holders.turnEndReason = 'completed'
        holders.session?.__emit({ type: 'text_delta', delta: '续写产出' })
        return { text: '续写产出', interrupted: false }
      }
      return { text: '', interrupted: false }
    }
    const result = await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(prompts).toHaveLength(2)
    expect(result.text).toBe('续写产出')
    expect(result.truncated).toBe(false)
  })

  it('委派仅接受小说域代理，兜底工厂给出手动触发', async () => {
    holders.promptImpl = promptWithDelta('完成')
    await runDelegatedNovelTask({ novelId: 'nv-1', agentId: 'novel-writer', task: '写' })
    expect(holders.scopeFilter!('novel')).toBe(true)
    expect(holders.scopeFilter!('both')).toBe(true)
    expect(holders.scopeFilter!('list')).toBe(false)
    expect(holders.scopeFallback!()).toEqual({ directory: null, trigger: 'manual' })
  })
})
