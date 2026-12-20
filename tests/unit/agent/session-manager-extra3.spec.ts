/**
 * session-manager 补充覆盖三批（镜像 src/main/agent/session-manager.ts 未触达分支）：
 * - resolveUsageFeature 的 rewrite 前缀 / floating / chat 三分支（经 createDshSession 的 feature 参数观测）；
 * - abort() 跳过修剪占位（pruneGuards 登记项不可中止，占位保留至 prune 收口）；
 * - 全局会话任务终态：成功路径排空在途导入登记并广播列表；失败路径同款收口；
 * - 全局会话直写归属重键：首段命中小说目录剥首段归该书（版本历史/变更推送同口径），
 *   未命中小说目录保持会话自身归属；未登记目标按「文件应不存在」裁决（expectMissing）。
 * 桩口径与 session-manager.spec.ts 同源（dsh 会话 / fs / json-ops 桩），
 * mock 体系与 session-manager-extra.spec.ts 同款（SDK 会话桩 + WindowManager 桩 + 路由化 fs 桩）。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { C } from '../../../src/shared/app-config'
import type { AgentPersonaConfig, AgentTurnResponse } from '../../../src/shared/types/agent'
import type { DshSessionEvent } from '../../../src/main/agent/dsh-stream'
import type { createDshSession } from '../../../src/main/agent/dsh-runtime'
import type * as FsPromises from 'node:fs/promises'
import type { WindowManager } from '../../../src/main/window-manager'

const {
  mockGetWorkspaceRoot,
  mockReadJson,
  mockCreateDshSession,
  mockSend,
  mockReadFile,
  mockWriteFile,
  mockReaddir,
  mockStat,
  mockMkdir,
  mockWriteTextAtomically,
  mockBuildAgentPersona,
  mockPrunePersistedSession,
  mockSettleImportTurnEnd,
  mockBindImportTask,
  mockAssertImportTaskArtifacts,
} = vi.hoisted(() => {
  return {
    mockGetWorkspaceRoot: vi.fn(),
    mockReadJson: vi.fn(),
    mockCreateDshSession: vi.fn(),
    // 事件转发出口（AGENT_FILE_CHANGE / AGENT_DONE 等）：直写推送的可观测面
    mockSend: vi.fn(),
    mockReadFile: vi.fn(),
    mockWriteFile: vi.fn(),
    mockReaddir: vi.fn(),
    mockStat: vi.fn(),
    mockMkdir: vi.fn(),
    mockWriteTextAtomically: vi.fn<(filePath: string, content: string) => Promise<void>>().mockResolvedValue(undefined),
    mockBuildAgentPersona: vi.fn(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
      prefix: `persona for ${agentId}`,
      suffix: '',
      complete: false,
      includeRuntimeContext: true,
    })),
    mockPrunePersistedSession: vi.fn().mockResolvedValue(undefined),
    mockSettleImportTurnEnd: vi.fn().mockReturnValue(false),
    mockBindImportTask: vi.fn().mockReturnValue(true),
    mockAssertImportTaskArtifacts: vi.fn().mockResolvedValue(undefined),
  }
})

const history = vi.hoisted(() => ({
  write: vi.fn(),
  listVersions: vi.fn(),
  getVersionDiff: vi.fn(),
  rollbackVersion: vi.fn(),
}))
// importOriginal 展开保留真实导出：直写车道（agent-write.ts）经 isVersionRepoPath 分流、
// 经 lineChanges 记账；整体替换只留 getVersionRepository 会让直写恒抛「无该导出」
vi.mock('../../../src/main/agent/version-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/agent/version-repository')>()),
  getVersionRepository: vi.fn(() => history),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))

vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => (val.startsWith('plain:') ? val.slice(6) : `decrypted-${val}`)),
    encrypt: vi.fn((val: string) => `encrypted-${val}`),
    isAvailable: vi.fn(() => true),
  },
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigDir: vi.fn(() => '/fake/config'),
  getAppConfigPath: vi.fn(() => '/fake/config/config.json'),
}))

vi.mock('../../../src/main/fs/json-ops', () => ({
  readJson: mockReadJson,
  writeJson: vi.fn(),
  writeTextAtomically: mockWriteTextAtomically,
}))

vi.mock('../../../src/main/agent/agent-presets', () => ({
  buildAgentPersona: mockBuildAgentPersona,
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  createDshSession: mockCreateDshSession,
  prunePersistedSession: mockPrunePersistedSession,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    readFile: mockReadFile,
    writeFile: mockWriteFile,
    readdir: mockReaddir,
    stat: mockStat,
    mkdir: mockMkdir,
  }
})

import { SessionManager } from '../../../src/main/agent/session-manager'

/** 版本仓库 write 的兑现值（直写车道据此推送 AGENT_FILE_CHANGE） */
function fileChangeFor(filePath: string) {
  return { versionId: 'a'.repeat(40), filePath, addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace' as const }
}

const GLOBAL = C().globalAssistant.sessionId
const NOVEL_ID = `nv-${'f'.repeat(16)}`

function acceptedChat(result: AgentTurnResponse): AgentTurnResponse {
  expect(result).toMatchObject({ accepted: true })
  return result
}

function makeDshSession(overrides: Partial<{ events: Array<DshSessionEvent>; finalText: string; promptImpl: (prompt: string) => Promise<unknown> }> = {}) {
  const { events = [], finalText = '' } = overrides
  let subscriber: ((event: DshSessionEvent) => void) | null = null
  return {
    subscribe: vi.fn((cb: (event: DshSessionEvent) => void) => { subscriber = cb; return () => { subscriber = null } }),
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
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退锚点：runChat 建会话后读日志长度（空会话 0 → 不留锚点）；种子与消息锚点不参与既有用例
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    snapshotPrefix: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
  }
}

function makeWindowManager(): WindowManager {
  return {
    getNovelCwd: vi.fn((novelId: string) => (novelId === GLOBAL ? '/fake/ws' : `/fake/ws/${novelId}`)),
    getWebContents: vi.fn(() => ({ send: mockSend })),
    forward: vi.fn(),
    broadcastNovelsChanged: vi.fn(),
    hasNovelWindow: vi.fn(() => false),
    onNovelWindowClosed: vi.fn(() => () => {}),
  } as unknown as WindowManager
}

let manager: SessionManager
let wm: WindowManager
let configFixture: Record<string, unknown>

beforeEach(() => {
  vi.clearAllMocks()
  configFixture = { novels: [{ id: NOVEL_ID, name: '书甲', path: `/fake/ws/${NOVEL_ID}` }] }
  mockReadJson.mockImplementation(async (p: string) => {
    const normalized = String(p).replace(/\\/g, '/')
    if (normalized.endsWith('/config.json')) return configFixture
    return {}
  })
  mockGetWorkspaceRoot.mockResolvedValue('/fake/ws')
  mockReadFile.mockImplementation(async (p: string) => {
    const normalized = String(p).replace(/\\/g, '/')
    // 小说记录真源经 node:fs/promises readFile（readLocalRecords）：配置路径返回记录夹具
    if (normalized.endsWith('/config/config.json')) return JSON.stringify(configFixture)
    if (normalized.includes('/defaults/')) {
      const actual = await vi.importActual<typeof FsPromises>('node:fs/promises')
      return (actual.readFile as (path: string, enc: string) => Promise<string>)(p, 'utf-8')
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  mockReaddir.mockResolvedValue([])
  mockStat.mockImplementation(async (path: unknown) => {
    // 锁台账不存在：写执法按空台账放行（与真实文件系统一致；其余路径照常返回文件 stat）
    if (String(path).replace(/\\/g, '/').endsWith('/.inkmind/status.json')) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    }
    return { isDirectory: () => false, isFile: () => true, size: 10 } as never
  })
  mockMkdir.mockResolvedValue(undefined)
  mockWriteFile.mockResolvedValue(undefined)
  mockCreateDshSession.mockResolvedValue(makeDshSession({ finalText: '完成' }))
  wm = makeWindowManager()
  manager = new SessionManager(wm as never)
})

describe('resolveUsageFeature 三分支（createDshSession feature 参数）', () => {
  it('rewrite 前缀会话键 → feature=rewrite', async () => {
    const result = acceptedChat(await manager.chat('n1', { agentId: 'novel-writer', text: '改', sessionId: `${C().paths.rewriteSessionPrefix}正文/a.md` } as never))
    expect(result.accepted).toBe(true)
    await vi.waitFor(() => expect(mockCreateDshSession).toHaveBeenCalled())
    expect(mockCreateDshSession.mock.calls[0][0].feature).toBe('rewrite')
  })

  it('浮窗会话 → feature=floating；普通右侧对话 → feature=chat', async () => {
    acceptedChat(await manager.chat('n1', { agentId: 'novel-writer', text: '改', floating: true, sourcePath: '正文/a.md' } as never))
    await vi.waitFor(() => expect(mockCreateDshSession).toHaveBeenCalledTimes(1))
    expect(mockCreateDshSession.mock.calls[0][0].feature).toBe('floating')
    mockCreateDshSession.mockClear()
    acceptedChat(await manager.chat('n1', { agentId: 'novel-writer', text: '聊' } as never))
    await vi.waitFor(() => expect(mockCreateDshSession).toHaveBeenCalledTimes(1))
    expect(mockCreateDshSession.mock.calls[0][0].feature).toBe('chat')
  })
})

describe('abort 跳过修剪占位', () => {
  it('prune 在途时 abort 全量枚举跳过占位（占位保留至收口）', async () => {
    const { promise: pruneGate, resolve: releasePrune } = Promise.withResolvers<void>()
    mockPrunePersistedSession.mockImplementation(() => pruneGate)
    const switching = manager.switchAgent('n1', C().agents.novelWriterId)
    // 占位登记是同步的：等一个微任务批次后 abort 必命中占位枚举
    await new Promise(resolve => setTimeout(resolve, 20))
    const aborted = await manager.abort('n1')
    expect(aborted.taskIds).toEqual([])
    releasePrune()
    await expect(switching).resolves.toMatchObject({ switched: true })
  })
})

describe('全局会话任务终态收口', () => {
  // 导入已改为宿主侧无人值守工作流（import-staging 的 in-flight 登记），对话轮不再承载导入门禁：
  // 本组只钉「全局会话终态不再触碰导入登记面」与「提案自动提交不受影响」。

  it('成功路径：全局会话终态不再调导入登记面（工作流自管收口）', async () => {
    const result = acceptedChat(await manager.chat(GLOBAL, { agentId: C().globalAssistant.agentId, text: '全局收尾' } as never))
    expect(result.taskId).toBeTruthy()
    // 同会话互斥在终态释放：后续对话可正常启动
    await vi.waitFor(async () => {
      await expect(manager.chat(GLOBAL, { agentId: C().globalAssistant.agentId, text: '再聊' } as never))
        .resolves.toMatchObject({ accepted: true })
    })
    expect(mockSettleImportTurnEnd).not.toHaveBeenCalled()
    expect(mockAssertImportTaskArtifacts).not.toHaveBeenCalled()
    expect(mockBindImportTask).not.toHaveBeenCalled()
    expect(wm.broadcastNovelsChanged).not.toHaveBeenCalled()
  })

  it('失败路径：任务错误终态释放互斥且不触碰导入登记面', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => { throw new Error('模型桩故障') } }))
    await manager.chat(GLOBAL, { agentId: C().globalAssistant.agentId, text: '全局失败收尾' } as never)
    await vi.waitFor(async () => {
      await expect(manager.chat(GLOBAL, { agentId: C().globalAssistant.agentId, text: '失败后重试' } as never))
        .resolves.toMatchObject({ accepted: true })
    })
    expect(mockSettleImportTurnEnd).not.toHaveBeenCalled()
    expect(wm.broadcastNovelsChanged).not.toHaveBeenCalled()
  })
})

describe('全局会话直写归属重键', () => {
  // 归属重键经小说记录真源（config.json）+ 工作空间围栏（根必须真实存在）：
  // 本组改用真实临时工作空间根，避免虚拟根被围栏守卫判为「工作空间根目录不存在」
  const roots: string[] = []
  let novelPath: string

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-sm-extra3-'))
    roots.push(root)
    novelPath = join(root, NOVEL_ID)
    configFixture = { novels: [{ id: NOVEL_ID, name: '书甲', path: novelPath }] }
    mockGetWorkspaceRoot.mockResolvedValue(root)
    wm = makeWindowManager()
    ;(wm as unknown as { getNovelCwd: (novelId: string) => string }).getNovelCwd =
      (novelId: string) => (novelId === GLOBAL ? root : join(root, novelId))
    manager = new SessionManager(wm as never)
    history.write.mockResolvedValue(fileChangeFor('正文/自动.md'))
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop()
      if (root) await rm(root, { recursive: true, force: true })
    }
  })

  /** 跑一轮全局会话对话，在 prompt 内驱动一次直写；返回该次直写的结果（抛错时返回捕获到的错误） */
  async function runGlobalDirectWrite(relPath: string, content: string): Promise<unknown> {
    let outcome: unknown
    mockCreateDshSession.mockImplementation(async (options: Parameters<typeof createDshSession>[0]) => {
      return makeDshSession({
        promptImpl: async () => {
          outcome = await options.onWrite!({ relPath, content, agentId: C().globalAssistant.agentId, taskId: options.scope!.taskId })
            .catch((error: unknown) => error)
          return { text: '完成', interrupted: false }
        },
      })
    })
    const { taskId } = acceptedChat(await manager.chat(GLOBAL, { agentId: C().globalAssistant.agentId, text: '写' } as never))
    await vi.waitFor(() => expect(mockCreateDshSession).toHaveBeenCalled(), { timeout: 5000 })
    await vi.waitFor(() => expect(outcome).toBeDefined(), { timeout: 5000 })
    await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(C().ipcChannels.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' })), { timeout: 5000 })
    return outcome
  }

  it('路径首段命中小说目录 → 剥首段重键后落盘（版本历史归该小说）', async () => {
    const relPath = `${NOVEL_ID}/正文/自动.md`
    // 直写回执跟随归属重键：回执路径与版本写入、变更推送三处同口径，
    // 报会话侧原路径会让模型与工具卡指向一个并不存在的文件
    expect(await runGlobalDirectWrite(relPath, '跨书写入的内容')).toEqual({ filePath: '正文/自动.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '正文/自动.md',
      content: '跨书写入的内容',
      source: 'ai',
    }))
    // 模型自造路径未在任务开始登记 → 按「文件应不存在」裁决（expectMissing 独占创建）
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({ expectMissing: true }))
    // 直写随写随推：文件变更事件进渲染层版本历史（无提案事件）
    expect(mockSend).toHaveBeenCalledWith(C().ipcChannels.AGENT_FILE_CHANGE, expect.objectContaining(fileChangeFor('正文/自动.md')))
    expect(mockSend.mock.calls.some(call => call[0] === 'agent:proposal-created')).toBe(false)
  })

  it('路径首段未命中小说目录 → 保持会话自身归属与相对路径', async () => {
    const relPath = `${C().dirNames.temp}/全局自身.md`
    const outcome = await runGlobalDirectWrite(relPath, '临时稿')
    expect(outcome).toEqual({ filePath: relPath })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({ filePath: relPath, content: '临时稿' }))
  })
})
