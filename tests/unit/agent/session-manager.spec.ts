/**
 * SessionManager 单元测试（DeepSeek Harness 运行时）
 *
 * 覆盖 SessionManager 类的公开方法及私有辅助函数。
 * dsh 会话经 mock createDshSession 替换；模型绑定/供应商用真实 readJson 路径模拟。
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { C } from '../../../src/shared/app-config'
import type { AgentId, AgentPersonaConfig, AgentTurnResponse } from '../../../src/shared/types/agent'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段；setup 已填充出厂常量）
const IPC_CHANNELS = C().ipcChannels

/** chat() 正常受理分支：先断言 accepted 再收窄 */
function acceptedChat(result: AgentTurnResponse): AgentTurnResponse {
  expect(result).toMatchObject({ accepted: true })
  return result
}

// ============================================================
// Hoisted mocks
// ============================================================
const {
  mockGetWorkspaceRoot,
  mockReadJson,
  mockCreateDshSession,
  mockIsContentMutationRequest,
  mockReadFile,
  mockWriteFile,
  mockReaddir,
  mockStat,
  mockLstat,
  mockRealpath,
  mockOpen,
  mockMkdir,
  mockWriteTextAtomically,
  mockBuildAgentPersona,
  mockPrunePersistedSession,
} = vi.hoisted(() => {
  return {
    mockGetWorkspaceRoot: vi.fn(),
    mockReadJson: vi.fn(),
    mockCreateDshSession: vi.fn(),
    mockIsContentMutationRequest: vi.fn(),
    mockReadFile: vi.fn(),
    mockWriteFile: vi.fn(),
    mockReaddir: vi.fn(),
    mockStat: vi.fn(),
    mockLstat: vi.fn(),
    mockRealpath: vi.fn(),
    mockOpen: vi.fn(),
    mockMkdir: vi.fn(),
    mockWriteTextAtomically: vi.fn<(filePath: string, content: string) => Promise<void>>().mockResolvedValue(undefined),
    // agent-presets 已是函数式 API（buildAgentPersona）：签名 (inkmindDir, agentId) → persona 配置
    mockBuildAgentPersona: vi.fn(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
      prefix: `persona for ${agentId}`,
      suffix: '',
      complete: false,
      includeRuntimeContext: true,
    })),
    mockPrunePersistedSession: vi.fn().mockResolvedValue(undefined),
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
  app: { getPath: vi.fn(() => '/fake/userData') }
}))

// 导入收尾按任务收口在 finishTask 里 fire-and-forget：默认成功，单测按需注入拒绝以覆盖留痕 catch
const mockSettleStagedImportsForTask = vi.hoisted(() => vi.fn(async (_taskId: string) => {}))
vi.mock('../../../src/main/agent/import-staging.js', () => ({ settleStagedImportsForTask: mockSettleStagedImportsForTask }))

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
  writeTextAtomically: mockWriteTextAtomically,
}))

vi.mock('../../../src/main/agent/agent-presets', () => ({
  buildAgentPersona: mockBuildAgentPersona,
}))

// 写工具的文件锁闸读 StatusStore：本套件 fs 全桩，锁状态经本桩给定（无锁）
vi.mock('../../../src/main/fs/status-store', () => ({
  StatusStore: {
    load: vi.fn(async () => ({ isLocked: () => false, lockSourceOf: () => null, hasLockedUnder: () => false })),
    loadForRead: vi.fn(async () => ({ isLocked: () => false, lockSourceOf: () => null, hasLockedUnder: () => false })),
  },
}))

// 只替换会话装配/产物修剪两个真正需要桩的出口：promptWithContinuation 与回退种子构造已拆到
// 轻量模块（session-prompt / session-events），由真实实现驱动 mock 会话；动态加载缝也不再需要
// importOriginal 把整套 dsh 运行时拉进测试进程。
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  createDshSession: mockCreateDshSession,
  prunePersistedSession: mockPrunePersistedSession,
}))

// 拦截 mkdir：file-ops.writeFile/StatusStore.load 否则会在真实磁盘上于 /fake/cwd 下建目录（单测不得污染宿主机）
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    readFile: mockReadFile,
    writeFile: mockWriteFile,
    readdir: mockReaddir,
    stat: mockStat,
    lstat: mockLstat,
    realpath: mockRealpath,
    open: mockOpen,
    mkdir: mockMkdir,
  }
})

import { SessionManager, toAgentError } from '../../../src/main/agent/session-manager'
import type { DshSessionEvent } from '../../../src/main/agent/dsh-stream'

import { mkdirSync, rmSync, type Stats } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import type { WindowManager } from '../../../src/main/window-manager'
import { writeJson } from '../../../src/main/fs/json-ops.js'
import { getAgentIdentity, setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import { InkMindFileSystem } from '../../../src/main/agent/inkmind-fs'
import { rememberCallIdentity } from '../../../src/main/agent/fs-context'
import { resolveAgentAllowedTools } from '../../../src/main/agent/tool-binding'
import { consumeSelectionTicket, issueContextSelectionTicket, type TaskReadSelection } from '../../../src/main/agent/task-read-grant'
import type { createDshSession } from '../../../src/main/agent/dsh-runtime'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ============================================================
// Helpers
// ============================================================

function makeDirEnt(name: string, isDir: boolean): { name: string; isDirectory(): boolean; isFile(): boolean } {
  return { name, isDirectory: () => isDir, isFile: () => !isDir }
}

// 捆绑 defaults/ 目录需真实读盘（constants.json/tool-bindings.json 等出厂值单一真源）：模块顶层取未mock实现，供 stub 复用
const realReadFile = (await vi.importActual<typeof FsPromises>('node:fs/promises')).readFile as (p: string, enc: string) => Promise<string>
// grant 三条 fs 路径的真实实现（stubGrantFs 以「真实优先、抛错回落」方式复用，见其注释）
const realLstat = (await vi.importActual<typeof FsPromises>('node:fs/promises')).lstat
const realRealpath = (await vi.importActual<typeof FsPromises>('node:fs/promises')).realpath
const realOpen = (await vi.importActual<typeof FsPromises>('node:fs/promises')).open

/** mockReadFile 统一入口：捆绑 defaults/ 目录走真实磁盘（出厂值单一真源，工具绑定/目录映射/上下文预算与生产同口径），
 *  工作空间路径返回给定内容；defaultsOverrides 按捆绑内相对路径拦截个别出厂文件（注入定制目录映射等场景）。
 *  已登记的写入按原字节回放（writtenFiles 优先）：StatusStore 的 save/重建走
 *  「写入 → 读回 → 内容哈希必须逐字相符」自校验，桩若永远返回固定文本会把自校验打成
 *  「状态文件读取期间发生变化」，写权限执法链随之抛错、直写车道整条链失效。 */
function stubWorkspaceFileContent(content: string, defaultsOverrides: Record<string, string> = {}, missingPaths: readonly string[] = []): void {
  mockReadFile.mockImplementation(async (p: string, enc: string) => {
    const normalized = String(p).replace(/\\/g, '/')
    // 直写基线以「实盘是否存在」裁决：命中 missingPaths 的路径按 ENOENT 抛，
    // 使任务开始时未登记的目标落入 expectMissing 分支（与磁盘上真不存在同口径）
    if (missingPaths.some(fragment => normalized.includes(fragment))) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${normalized}'`), { code: 'ENOENT' })
    }
    if (normalized.includes('/defaults/')) {
      for (const [relPath, text] of Object.entries(defaultsOverrides)) {
        if (normalized.endsWith(`/defaults/${relPath}`)) return text
      }
      return realReadFile(p, enc)
    }
    return writtenFiles.get(normalized) ?? content
  })
  // collectWriterContext 的 stat 预筛按 size 估 token 下界：stub 内容须同步给出 size，
  // 否则预筛拿到 undefined 直接抛错、自动上下文整树落空（溢出/去重用例钉的正是自动收集路径）
  mockStat.mockResolvedValue({ size: Buffer.byteLength(content), mtimeMs: Date.now() } as unknown as Stats)
  stubGrantFs()
}

/**
 * 挂载授权（task-read-grant）的三条 fs 路径桩：lstat 身份与形态、realpath 恒等、open 句柄读取。
 * 三条桩都是「真实实现优先、抛错再回落」：本文件混用真实临时工作空间（票据快照用例）与
 * 纯桩工作空间（/fake/cwd），真实存在的路径必须走真读盘，否则会把真实文件内容换成桩文本。
 * 身份按路径缓存，保证签发/读取两处比对一致；open 的 stat 与 lstat 同一身份且带 isFile。
 */
function stubGrantFs(): void {
  const identities = new Map<string, Record<string, unknown>>()
  const stat = (normalized: string): Record<string, unknown> => {
    let identity = identities.get(normalized)
    if (!identity) {
      identity = { dev: 1, ino: identities.size + 1, size: 8, mtimeMs: 1_000, mode: 0o100644 }
      identities.set(normalized, identity)
    }
    return { ...identity, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }
  }
  mockLstat.mockImplementation(async (p: unknown) => {
    try { return await realLstat(p as string) } catch { /* 落到纯桩工作空间形态 */ }
    return stat(String(p).replace(/\\/g, '/'))
  })
  mockRealpath.mockImplementation(async (p: unknown) => {
    try { return await realRealpath(p as string) } catch { return String(p) }
  })
  mockOpen.mockImplementation(async (p: unknown, flags?: unknown) => {
    try { return await realOpen(p as string, flags as never) } catch { /* 落到桩句柄 */ }
    const normalized = String(p).replace(/\\/g, '/')
    return {
      stat: async () => stat(normalized),
      readFile: async () => String(await mockReadFile(p, 'utf8')),
      close: async () => undefined,
    }
  })
}

// 落盘内容登记：writeFile / writeTextAtomically 写入的字节按路径留档，供 mockReadFile 回放
const writtenFiles = new Map<string, string>()

/** 记录一次写入内容（writeFile(path, data) / writeTextAtomically(path, text)） */
function recordWrite(path: unknown, content: unknown): void {
  const normalized = String(path).replace(/\\/g, '/')
  writtenFiles.set(normalized, typeof content === 'string' ? content : String(content ?? ''))
}

type IpcSend = (channel: string, payload?: unknown) => void

interface MockWindowManager {
  getNovelCwd: Mock<(novelId: string) => string | null>
  getWebContents: Mock<(novelId: string) => { send: Mock<IpcSend> } | null>
  onNovelWindowClosed: Mock<(handler: (novelId: string) => void) => () => void>
  send: Mock<IpcSend>
}

function createMockWindowManager(): MockWindowManager {
  const send = vi.fn<IpcSend>()
  return {
    getNovelCwd: vi.fn<(novelId: string) => string | null>(),
    getWebContents: vi.fn<(novelId: string) => { send: Mock<IpcSend> } | null>(() => ({ send })),
    onNovelWindowClosed: vi.fn<(handler: (novelId: string) => void) => () => void>(),
    send
  }
}

/** 从 send 调用中提取指定频道的 payload（收窄为对象，便于断言字段） */
function sendPayloads(calls: ReadonlyArray<readonly [channel: string, payload?: unknown]>, channel: string): Array<Record<string, unknown>> {
  return calls
    .filter(c => c[0] === channel)
    .map(c => c[1])
    .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
}

/** 组装 dsh 会话 mock（DshSession 接口） */
function makeDshSession(overrides: Partial<{
  events: Array<DshSessionEvent>
  finalText: string
  promptImpl: (prompt: string) => Promise<unknown>
}> = {}) {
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
    // 对齐源码：runChat 在 finally 中先读 lastRunError 再 dispose（dispose 会清空会话内部状态）
    lastRunError: vi.fn(() => undefined),
    // promptWithContinuation 读取最近 turn 结束原因：'completed' 表示无截断、不触发续写
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退锚点：runChat 建会话后读日志长度（空会话 0 → 不留锚点）；种子与消息锚点不参与既有用例
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    snapshotPrefix: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
  }
}

/** 包装 dsh 会话：拦截 prompt 捕获提示词文本后转发原实现（prompt 断言用例共用） */
function makePromptCapturingSession(onPrompt: (text: string) => void) {
  const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
  const originalPrompt = session.prompt
  session.prompt = vi.fn(async (text: string) => {
    onPrompt(text)
    return originalPrompt(text)
  })
  return session
}

function resetAllMocks() {
  vi.clearAllMocks()
  mockSettleStagedImportsForTask.mockResolvedValue(undefined)
  writtenFiles.clear()
  history.rollbackVersion.mockReset()
  history.write.mockResolvedValue({ versionId: 'a'.repeat(40), filePath: 'test.txt', addedLines: 1, removedLines: 1, lineChanges: 2, operation: 'replace' })
  mockGetWorkspaceRoot.mockResolvedValue('/fake/workspace')
  mockCreateDshSession.mockResolvedValue(makeDshSession())
  mockIsContentMutationRequest.mockReturnValue(false)
  mockReadJson.mockImplementation(async (path: string, defaultValue: unknown) => {
    if (String(path).includes('model-bindings.json')) return { defaultModelId: 'openai:gpt-4', bindings: [] }
    if (String(path).includes('models.json')) return { providers: [{ id: 'openai', apiKey: 'test-key', baseUrl: 'https://api.openai.com', models: [] }] }
    if (String(path).includes('auth.json')) return { openai: 'plain:test-key' }
    // 工作空间全量文件（agents/tool-bindings.json、directory-mapping.json 等）按缺失处理：
    // 返回调用方传入的默认值（agent-config 传 null）→ 触发出厂捆绑回退链，
    // 绑定/映射由 builtin-defaults 直读真实 defaults/（与生产「未种子工作空间」同口径），spec 不双写工具授权。
    // 不得返回 {}：{} 是合法的空全量文件，会让 effectiveToolBindings 得到空绑定表而非回退出厂
    return defaultValue
  })
  stubWorkspaceFileContent('file content')
  mockWriteFile.mockImplementation(async (p: unknown, data: unknown) => { recordWrite(p, data) })
  mockReaddir.mockResolvedValue([])
  // mockStat 的 size+mtimeMs 由 stubWorkspaceFileContent 统一播种（与 stub 内容同尺寸）；
  // 同一轮播种返回同一份元数据对象，读前/读后 stat 天然一致，满足 StatusStore 的稳定性校验
  mockMkdir.mockResolvedValue(undefined)
  mockWriteTextAtomically.mockImplementation(async (p: unknown, text: unknown) => { recordWrite(p, text) })
  mockBuildAgentPersona.mockImplementation(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
    prefix: `persona for ${agentId}`,
    suffix: '',
    complete: false,
    includeRuntimeContext: true,
  }))
  mockPrunePersistedSession.mockResolvedValue(undefined)
}

/** 一站式初始化：重置 mock → 组装 WindowManager 与 SessionManager（getNovelCwd 默认返回 /fake/cwd，用例可覆写为 null 模拟窗口未打开） */
function setupManager(): { wm: MockWindowManager; manager: SessionManager } {
  resetAllMocks()
  const wm = createMockWindowManager()
  const manager = new SessionManager(wm as unknown as WindowManager)
  wm.getNovelCwd.mockReturnValue('/fake/cwd')
  return { wm, manager }
}

// ============================================================
// 直写车道接线（写入一律直写：onWrite → writeAgentFile → 版本快照 → AGENT_FILE_CHANGE）
// ============================================================
describe('SessionManager 直写车道接线', () => {
  /** 直写回调签名（AgentIdentity.onWrite，由 runChat 的 writeDirectTarget 提供） */
  type DirectWrite = (params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>

  /** 跑一轮对话并取回装配到会话上的直写回调（chat 同步受理、runChat 异步装配，
   *  装配完成以 waitFor 等待，不阻塞在返回点断言）。extra 决定本轮是否登记写入基线 */
  async function captureDirectWrite(manager: SessionManager, extra: Partial<Parameters<SessionManager['chat']>[1]> = {}): Promise<DirectWrite> {
    let captured: DirectWrite | undefined
    mockCreateDshSession.mockImplementation(async (options: Parameters<typeof createDshSession>[0]) => {
      captured = options.onWrite as unknown as DirectWrite
      return makeDshSession({ finalText: '已完成' })
    })
    await manager.chat('novel1', { agentId: 'novel-writer', text: '写一章', ...extra })
    await vi.waitFor(() => expect(captured).toBeTypeOf('function'))
    return captured as DirectWrite
  }

  it('装配面：createDshSession 收到 onWrite（直写车道接线到会话，无提案/免审阅回调）', async () => {
    const { manager } = setupManager()
    await captureDirectWrite(manager)
    expect(mockCreateDshSession).toHaveBeenCalledWith(
      expect.objectContaining({ onWrite: expect.any(Function) }),
    )
    // 会话面不存在任何审阅回调：模型调 write 即落盘
    const options = mockCreateDshSession.mock.calls[0]![0] as Record<string, unknown>
    expect('onAutoApprove' in options).toBe(false)
    expect('onProposalCreated' in options).toBe(false)
  })

  it('直写成功：按任务开始快照做 CAS、留版本快照并推送 AGENT_FILE_CHANGE，不经任何提案事件', async () => {
    const { wm, manager } = setupManager()
    // sourcePath 在任务开始时登记基线（登记早于耗时的上下文收集，先于任何写入）
    stubWorkspaceFileContent('OLD')
    const directWrite = await captureDirectWrite(manager, { sourcePath: '伏笔/base.md', actionType: 'rewrite' })
    wm.send.mockClear()

    // onWrite 的宿主任务归属以任务开始登记的本轮 id 为准
    const taskId = (mockCreateDshSession.mock.calls.at(-1)![0] as { scope?: { taskId?: string } }).scope?.taskId ?? ''
    expect(taskId).toMatch(/^task-/)
    await expect(directWrite({ relPath: '伏笔/base.md', content: '新内容', agentId: 'novel-writer', taskId: 't1' }))
      .resolves.toEqual({ filePath: '伏笔/base.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '伏笔/base.md',
      content: '新内容',
      expectedContent: 'OLD',
      source: 'ai',
      agentId: 'novel-writer',
      taskId,
      operation: 'replace',
    }))
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_FILE_CHANGE, expect.objectContaining({ filePath: 'test.txt' }))
    // 提案队列与免审阅策略已整体退役：直写不产生任何提案频道推送
    expect(wm.send.mock.calls.some(call => call[0] === 'agent:proposal-created')).toBe(false)
  })

  it('基线三态·未登记目标：按「文件应不存在」裁决（expectMissing 独占创建，不带 expectedContent）', async () => {
    const { manager } = setupManager()
    // 模型自造路径未在任务开始登记：磁盘上确实不存在 → baseline 为 null → expectMissing
    stubWorkspaceFileContent('file content', {}, ['伏笔/新建.md'])
    const directWrite = await captureDirectWrite(manager)
    await expect(directWrite({ relPath: '伏笔/新建.md', content: '全新内容', agentId: 'novel-writer', taskId: 't2' }))
      .resolves.toEqual({ filePath: '伏笔/新建.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '伏笔/新建.md',
      content: '全新内容',
      expectMissing: true,
    }))
    expect(history.write.mock.calls.at(-1)![0].expectedContent).toBeUndefined()
  })

  it('基线三态·漂移即拒：文件在本轮期间被外部改动时不覆盖（文案真源 uiMessages.writeConflictDetected）', async () => {
    const { manager } = setupManager()
    stubWorkspaceFileContent('OLD')
    const directWrite = await captureDirectWrite(manager, { sourcePath: '伏笔/base.md', actionType: 'rewrite' })
    // 生成期间磁盘内容被外部改动：基线 CAS 拒绝，绝不覆盖用户的编辑
    stubWorkspaceFileContent('MODIFIED')
    await expect(directWrite({ relPath: '伏笔/base.md', content: '新内容', agentId: 'novel-writer', taskId: 't3' }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(history.write).not.toHaveBeenCalled()
  })
})

// 观察台账（读即观察）：模型最近一次观察到的内容即写入基线。
// 任务开始只登记已知目标（打开的文件 / 批量目标），其余文件靠官方 read 工具的观察回报入账——
// 未观察过的既有文件按「本轮没读到过」拒绝（官方 FS_NOT_OBSERVED 同口径），读过一次即可写。
describe('SessionManager 观察台账（读即观察）', () => {
  type DirectWrite = (params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<{ filePath: string }>
  type Observe = (params: { relPath: string; content: string }) => void

  /** 同时取回直写回调与观察回报回调（观察回报经会话选项 onRead 下发） */
  async function captureLane(manager: SessionManager, extra: Partial<Parameters<SessionManager['chat']>[1]> = {}): Promise<{ directWrite: DirectWrite; observe: Observe }> {
    let captured: DirectWrite | undefined
    let observe: Observe | undefined
    mockCreateDshSession.mockImplementation(async (options: Parameters<typeof createDshSession>[0]) => {
      captured = options.onWrite as unknown as DirectWrite
      observe = options.onRead as unknown as Observe
      return makeDshSession({ finalText: '已完成' })
    })
    await manager.chat('novel1', { agentId: 'novel-writer', text: '写一章', ...extra })
    await vi.waitFor(() => expect(captured).toBeTypeOf('function'))
    return { directWrite: captured as DirectWrite, observe: observe as Observe }
  }

  it('读过的既有文件：观察回报后写入放行，基线取模型读到的那份内容', async () => {
    const { manager } = setupManager()
    stubWorkspaceFileContent('原始正文')
    const { directWrite, observe } = await captureLane(manager)
    // 模型读了资料库里的既有文件（该文件既不是编辑器打开的文件，也不在批量目标里）
    observe({ relPath: '资料库/参考资料/题材.md', content: '原始正文' })
    await expect(directWrite({ relPath: '资料库/参考资料/题材.md', content: 'AI 改写稿', agentId: 'novel-writer', taskId: 't-read' }))
      .resolves.toEqual({ filePath: '资料库/参考资料/题材.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '资料库/参考资料/题材.md',
      content: 'AI 改写稿',
      expectedContent: '原始正文',
    }))
    expect(history.write.mock.calls.at(-1)![0].expectMissing).toBeUndefined()
  })

  it('未观察过的既有文件：按「本轮没读到过」拒绝（文案分流），磁盘一字不动', async () => {
    const { manager } = setupManager()
    stubWorkspaceFileContent('原始正文')
    const { directWrite } = await captureLane(manager)
    await expect(directWrite({ relPath: '资料库/参考资料/题材.md', content: 'AI 改写稿', agentId: 'novel-writer', taskId: 't-unread' }))
      .rejects.toThrow(C().uiMessages.writeTargetNotObserved)
    expect(history.write).not.toHaveBeenCalled()
  })

  it('观察之后被外部改动：按漂移拒绝（真并发保护），重新观察后恢复可写', async () => {
    const { manager } = setupManager()
    stubWorkspaceFileContent('原始正文')
    const { directWrite, observe } = await captureLane(manager)
    observe({ relPath: '资料库/参考资料/题材.md', content: '原始正文' })
    // 用户在本轮任务期间改了同一文件：观察失效，写入被拒
    stubWorkspaceFileContent('用户改过的正文')
    await expect(directWrite({ relPath: '资料库/参考资料/题材.md', content: 'AI 改写稿', agentId: 'novel-writer', taskId: 't-drift' }))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(history.write).not.toHaveBeenCalled()
    // 模型按错误文案的指引重新读取：观察刷新为最新内容，写入恢复放行
    observe({ relPath: '资料库/参考资料/题材.md', content: '用户改过的正文' })
    await expect(directWrite({ relPath: '资料库/参考资料/题材.md', content: 'AI 改写稿', agentId: 'novel-writer', taskId: 't-retry' }))
      .resolves.toEqual({ filePath: '资料库/参考资料/题材.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({ expectedContent: '用户改过的正文' }))
  })

  it('任务开始登记的打开文件：观察回报覆盖初始快照（最近一次观察胜出）', async () => {
    const { manager } = setupManager()
    stubWorkspaceFileContent('OLD')
    const { directWrite, observe } = await captureLane(manager, { sourcePath: '伏笔/base.md', actionType: 'rewrite' })
    // 模型读到的是更新后的内容（用户此前改过）：观察比任务开始快照新，应以观察为准
    stubWorkspaceFileContent('NEW')
    observe({ relPath: '伏笔/base.md', content: 'NEW' })
    await expect(directWrite({ relPath: '伏笔/base.md', content: 'AI 改写', agentId: 'novel-writer', taskId: 't-open' }))
      .resolves.toEqual({ filePath: '伏笔/base.md' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({ expectedContent: 'NEW' }))
  })
})

describe('SessionManager 版本恢复事件', () => {
  it('成功后发布新的回滚节点，保留恢复内容供编辑器同步', async () => {
    const { wm, manager } = setupManager()
    const fileChange = { versionId: 'b'.repeat(40), restoredFromVersionId: 'a'.repeat(40), filePath: '正文/a.txt', addedLines: 1, removedLines: 1, lineChanges: 2, operation: 'rollback' }
    history.rollbackVersion.mockResolvedValue({ success: true, filePath: '正文/a.txt', content: '恢复内容', fileChange })
    const result = await manager.rollbackVersion('novel1', 'a'.repeat(40))
    expect(result).toMatchObject({ success: true, content: '恢复内容' })
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_FILE_CHANGE, fileChange)
  })

  it('冲突返回当前与目标内容且不发布文件变更事件', async () => {
    const { wm, manager } = setupManager()
    const conflict = { success: false, reason: 'working-tree-changed', currentContent: '手动修改', targetContent: '旧文', baseContent: 'AI文' }
    history.rollbackVersion.mockResolvedValue(conflict)
    expect(await manager.rollbackVersion('novel1', 'a'.repeat(40))).toEqual(conflict)
    expect(wm.send).not.toHaveBeenCalled()
  })
})

const basicStreamingEvents: Array<DshSessionEvent> = [
  { type: 'text_delta', delta: 'Hello world' },
]

// ============================================================
// Tests
// ============================================================

describe('SessionManager', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = setupManager())
  })

  describe('constructor', () => {
    it('注册窗口关闭事件处理器', () => {
      expect(wm.onNovelWindowClosed).toHaveBeenCalled()
    })
  })

  describe('chat', () => {
    it('导入收尾失败只留痕：任务终态照常推送（收尾是旁路，不得影响对话收口）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/fake/workspace')
      mockCreateDshSession.mockResolvedValue(makeDshSession({ finalText: 'ok' }))
      mockSettleStagedImportsForTask.mockRejectedValueOnce(new Error('收尾炸裂'))
      const result = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: result.taskId }))
        expect(mockSettleStagedImportsForTask).toHaveBeenCalledWith(result.taskId)
      }, { timeout: 5000 })
      // 给 catch 微任务一拍，确保拒绝被吞掉而不是成为未处理拒绝
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    it('小说窗口未打开时抛出错误', async () => {
      wm.getNovelCwd.mockReturnValue(null)
      await expect(manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
        .rejects.toThrow('小说窗口未打开')
    })

    it('小说域裸 userContextFiles 拒绝，不进入内容读取', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      await expect(manager.chat('novel1', {
        agentId: 'novel-writer' as AgentId,
        text: 'hello',
        userContextFiles: ['正文/裸路径.md'],
      })).rejects.toThrow('上下文文件必须通过选择票据提交')
      expect(mockReadFile).not.toHaveBeenCalledWith(expect.stringContaining('裸路径.md'), 'utf-8')
    })

    it('正常发起对话返回 taskId', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
      const result = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      expect(result.taskId).toContain('task-')
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.anything())
      }, { timeout: 5000 })
    })


    it('未配置默认模型时 chat 仍返回 taskId（错误异步处理）', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      // 模型解析在 dsh-runtime.createDshSession 内部完成（readJson 覆写在本套件不可达），
      // 以会话创建失败模拟「未配置默认模型」（会话创建即失败，无法进入模型调用）
      mockCreateDshSession.mockRejectedValue(new Error('未配置默认模型，请先在设置中选择模型'))
      acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_ERROR, expect.anything())
      }, { timeout: 5000 })
    })
  })

  describe('浮窗对话（floating）', () => {
    it('chat 传 floating=true 时按浮窗语义装配会话', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
      acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'fix this', sourcePath: '正文/a.txt', floating: true }))
      // 浮窗语义钉住（session-manager.ts runChat）：allowedTargetPath 绑定 sourcePath、
      // feature=floating；写入一律直写故 onWrite 为函数（浮窗仅锁定单一目标文件）。
      // 会话创建发生在异步任务内，须先等 AGENT_DONE 再断言入参（同步断言会竞态）
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.anything())
      }, { timeout: 5000 })
      expect(mockCreateDshSession).toHaveBeenCalledWith(expect.objectContaining({
        allowedTargetPath: '正文/a.txt',
        feature: 'floating',
        onWrite: expect.any(Function),
      }))
    })
  })

  describe('switchAgent', () => {
    it('无任务时切换代理成功', async () => {
      const result = await manager.switchAgent('novel1', 'novel-character' as AgentId)
      expect(result.switched).toBe(true)
    })

    it('窗口已关且 state 已销毁：迟到的切换拒绝，不重建幽灵 state', async () => {
      wm.getNovelCwd.mockReturnValue(null)
      await expect(manager.switchAgent('novel1', 'novel-character' as AgentId)).rejects.toThrow('小说窗口未打开')
      await expect(manager.newSession('novel1')).rejects.toThrow('小说窗口未打开')
    })

    it('窗口关闭收尾中（closing state）的迟到切换同样拒绝', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      // 兑现值须符合 prompt 契约（同上用例注释）
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      // 窗口关闭 → dispose 置 closing 并中止在途任务；任务收尾前 state 仍登记（closing=true）
      manager.dispose('novel1')
      wm.getNovelCwd.mockReturnValue(null)
      await expect(manager.switchAgent('novel1', 'novel-character' as AgentId)).rejects.toThrow('小说窗口未打开')
      await expect(manager.newSession('novel1')).rejects.toThrow('小说窗口未打开')
      promptResolve({ text: '', interrupted: true })
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId, finishReason: 'aborted' }))
      }, { timeout: 5000 })
    })

    it('有任务运行时切换失败', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      // 兑现值必须符合 DshSession.prompt 契约 { text, interrupted }：undefined 会让源码读 outcome.text 抛 TypeError，
      // 走 catch-all 兜底而非设计的「signal.aborted → 任务已中止」干净中止路径（session-manager.ts runChat 末尾的 signal.aborted 检查）
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      const result = await manager.switchAgent('novel1', 'novel-character' as AgentId)
      expect(result.switched).toBe(false)
      expect(result.reason).toBe('task_running')
      await manager.abort('novel1', chatResult.taskId)
      promptResolve({ text: '', interrupted: true })
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId, finishReason: 'aborted' }))
      }, { timeout: 5000 })
    })
  })

  describe('newSession', () => {
    it('无会话时接受轮换（渲染层继续本地清理）', async () => {
      const result = await manager.newSession('nonexistent')
      // 确定行为：无 currentAgent → targetAgent 为 null → 主进程侧无闸门可挡，回报 rotated=true
      expect(result.rotated).toBe(true)
      expect(result.agentId).toBeNull()
    })

    it('有任务运行时返回 task_running', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      // 兑现值须符合 prompt 契约（同上 switchAgent 用例注释）
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      const result = await manager.newSession('novel1')
      expect(result.rotated).toBe(false)
      expect(result.reason).toBe('task_running')
      await manager.abort('novel1', chatResult.taskId)
      promptResolve({ text: '', interrupted: true })
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId }))
      }, { timeout: 5000 })
    })

    it('轮换不删除任何 dsh 持久会话产物（旧会话沉淀为历史条目可切回续聊）', async () => {
      await manager.switchAgent('novel1', 'novel-writer' as AgentId)
      const result = await manager.newSession('novel1', 'novel-writer' as AgentId)
      expect(result.rotated).toBe(true)
      expect(mockPrunePersistedSession).not.toHaveBeenCalled()
    })
  })

  describe('discardSessions（历史条目销毁）', () => {
    it('小说窗口已关闭仍修剪：cwd 按工作空间根推导兜底（删除历史后上下文不得经 resume 复活）', async () => {
      wm.getNovelCwd.mockReturnValue(null)
      const result = await manager.discardSessions('novel1', ['no-session'])
      expect(result.discarded).toEqual(['no-session'])
      // 小说目录名 = 小说 id（书号解耦契约）：产物定位不依赖窗口登记
      expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::no-session', join('/fake/workspace', 'novel1'))
    })

    it('工作空间未初始化（窗口登记与兜底都不可用）：如实返回未修剪', async () => {
      wm.getNovelCwd.mockReturnValue(null)
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const result = await manager.discardSessions('novel1', ['no-session'])
      expect(result.discarded).toEqual([])
      expect(mockPrunePersistedSession).not.toHaveBeenCalled()
      mockGetWorkspaceRoot.mockResolvedValue('/fake/workspace')
    })

    it('销毁会话修剪持久会话产物并推送 AGENT_SESSION_PRUNED（reason=history-discard）', async () => {
      // 修剪不依赖内存登记（prunePersistedSession 对不存在的产物 no-op）：重启后删除历史仍生效
      const result = await manager.discardSessions('novel1', ['panel-1'])
      expect(result.discarded).toEqual(['panel-1'])
      expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::panel-1', '/fake/cwd')
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_SESSION_PRUNED, { novelId: 'novel1', sessionId: 'panel-1', reason: 'history-discard' })
    })

    it('重启后按磁盘台账的生效键剪除（切代理/回退重铸键不得回落稳定键剪空）', async () => {
      // 无内存登记（应用重启后）：wm 登记的 cwd 下有台账，'a' 的生效键已重铸为 ::novel-writer
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      const ledgerPath = join('/fake/cwd', '.inkmind', C().paths.sessionPersistLedgerFile).replaceAll(String.fromCharCode(92), '/')
      writtenFiles.set(ledgerPath, JSON.stringify({
        a: { persistKey: 'inkmind:novel1::a::novel-writer', agentId: 'novel-writer' },
        b: { persistKey: 'inkmind:novel1::b', agentId: 'novel-writer' },
      }))
      const result = await manager.discardSessions('novel1', ['a', 'b'])
      expect(result.discarded).toEqual(['a', 'b'])
      // 剪产物按台账生效键；'b' 台账缺失回落稳定键
      expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::a::novel-writer', '/fake/cwd')
      expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::b', '/fake/cwd')
      // 台账条目随销毁同步删除落盘（两条都被本次销毁，重写为空台账）
      const ledgerWrite = (writeJson as Mock).mock.calls.find(([p]) => String(p).replaceAll(String.fromCharCode(92), '/') === ledgerPath)
      expect(ledgerWrite).toBeDefined()
      const written = ledgerWrite![1] as Record<string, { persistKey: string }>
      expect(written.a).toBeUndefined()
      expect(written.b).toBeUndefined()
    })

    it('批量销毁去重且逐键修剪', async () => {
      const result = await manager.discardSessions('novel1', ['a', 'b', 'a', ' '])
      expect(result.discarded).toEqual(['a', 'b'])
      expect(mockPrunePersistedSession).toHaveBeenCalledTimes(2)
    })

    it('有任务运行时延后销毁（受理但推迟到收口后剪产物）', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      // 兑现值须符合 prompt 契约（同上 switchAgent 用例注释）
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sessionId: 's1' }))
      const result = await manager.discardSessions('novel1', ['s1'])
      // 产物在途时不能剪，但删除请求不得静默丢弃：受理并登记，任务收口后补剪；
      // 对调用方而言本次未销毁任何会话（discarded 为空），挂载授权不得提前释放
      expect(result.discarded).toEqual([])
      expect(mockPrunePersistedSession).not.toHaveBeenCalled()
      await manager.abort('novel1', chatResult.taskId)
      promptResolve({ text: '', interrupted: true })
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId }))
      }, { timeout: 5000 })
      await vi.waitFor(() => {
        expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::s1', expect.any(String))
      }, { timeout: 5000 })
    })
  })

  describe('abort', () => {
    it('abort 不存在的 taskId 返回 aborted=false', async () => {
      const result = await manager.abort('novel1', 'nonexistent-task')
      expect(result.aborted).toBe(false)
    })

    it('abort 所有任务（无任务时 aborted=false）', async () => {
      const result = await manager.abort('novel1')
      expect(result.aborted).toBe(false)
    })
  })

  describe('resolveByPath', () => {
    it('小说窗口未打开时抛出错误', async () => {
      wm.getNovelCwd.mockReturnValue(null)
      await expect(manager.resolveByPath('novel1', '正文/chapter1.txt'))
        .rejects.toThrow('小说窗口未打开')
    })

    it('工作空间未初始化时目录映射按空处理（不抛错）', async () => {
      // 新契约（session-manager.ts directoryMapping）：映射真源在工作空间副本，
      // getWorkspaceRoot 为 null → 留痕按空映射处理；resolveByPath 守卫只要求小说窗口已打开
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const result = await manager.resolveByPath('novel1', '正文/chapter1.txt')
      expect(result.agentId).toBeNull()
      expect(result.matchedPrefix).toBeNull()
    })

    it('匹配到代理目录映射', async () => {
      // 工作空间映射文件缺失（readJson mock 返回默认值 null）→ 回退出厂捆绑
      // （defaults/agents/directory-mapping.json 经 mockReadFile 直读真实磁盘）：正文/ → writer
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      const result = await manager.resolveByPath('novel1', '正文/chapter1.txt')
      expect(result.agentId).toBe('novel-writer')
      expect(result.matchedPrefix).toBe('正文/')
    })

    it('最长前缀匹配', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      stubWorkspaceFileContent('file content', {
        'agents/directory-mapping.json': JSON.stringify({ novel: { '正文/': 'novel-character', '正文/卷1/': 'novel-writer' }, screenplay: {} }),
      })
      const result = await manager.resolveByPath('novel1', '正文/卷1/chapter.txt')
      expect(result).toEqual({ agentId: 'novel-writer', matchedPrefix: '正文/卷1/' })
    })

    it('无匹配时返回 null', async () => {
      wm.getNovelCwd.mockReturnValue('/fake/cwd')
      stubWorkspaceFileContent('file content', { 'agents/directory-mapping.json': JSON.stringify({ novel: {}, screenplay: {} }) })
      const result = await manager.resolveByPath('novel1', '正文/chapter1.txt')
      expect(result.agentId).toBeNull()
    })

    it('剧本项目把小说专属目录映射改派为 screenwriter', async () => {
      const projectDir = join(tmpdir(), `inkmind-session-kind-${process.pid}-${Date.now()}`)
      mkdirSync(join(projectDir, C().dirNames.design, C().dirNames.screenplaySettingsDir), { recursive: true })
      try {
        wm.getNovelCwd.mockReturnValue(projectDir)
        const result = await manager.resolveByPath('novel1', '正文/0001-夜雨.script')
        expect(result).toEqual({ agentId: 'screenplay-writer', matchedPrefix: '正文/' })
      } finally {
        rmSync(projectDir, { recursive: true, force: true })
      }
    })
  })


  describe('listAgents', () => {
    it('返回代理列表（含通用代理）', async () => {
      const result = await manager.listAgents()
      expect(result.agents.length).toBeGreaterThan(0)
      expect(result.agents.some(a => a.agentId === 'novel-general')).toBe(true)
    })

    it('目录映射的代理 directory 非空且 trigger=auto', async () => {
      stubWorkspaceFileContent('file content', {
        'agents/directory-mapping.json': JSON.stringify({ novel: { '正文/': 'novel-writer' }, screenplay: {} }),
      })
      const result = await manager.listAgents()
      const writer = result.agents.find(a => a.agentId === 'novel-writer')
      expect(writer!.directory).toBe('正文')
      expect(writer!.trigger).toBe('auto')
    })

    it('手动触发代理 directory 为 null', async () => {
      const result = await manager.listAgents()
      // 通用代理不对应任何作品目录：手动触发（目录映射只覆盖领域代理）
      const general = result.agents.find(a => a.agentId === 'novel-general')
      expect(general!.directory).toBeNull()
      expect(general!.trigger).toBe('manual')
    })

    it('剧本项目代理清单只保留剧本轨道，并把正文目录映射归属到 screenwriter', async () => {
      const result = await manager.listAgents('screenplay')
      const ids = result.agents.map(a => a.agentId)
      expect(ids).toContain('screenplay-writer')
      expect(ids).not.toContain('novel-writer')
      expect(ids).not.toContain('novel-outline')
      const screenwriter = result.agents.find(a => a.agentId === 'screenplay-writer')
      expect(screenwriter!.directory).toBe('正文')
      expect(screenwriter!.trigger).toBe('auto')
    })
  })


  describe('dispose', () => {
    it('清理会话并注销小说', async () => {
      // 兑现值须符合 prompt 契约（见 switchAgent 用例注释）：dispose 中止控制器后走干净的「任务已中止」路径
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      await vi.waitFor(() => {
        expect(mockCreateDshSession).toHaveBeenCalled()
      }, { timeout: 5000 })

      manager.dispose('novel1')
      promptResolve({ text: '', interrupted: true })

      // 有状态分支的可观测效果：dispose 中止任务控制器 → runChat 按中止收尾并清理会话登记
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId, finishReason: 'aborted' }))
      }, { timeout: 5000 })
      await vi.waitFor(() => {
        expect(manager.getLiveSession('novel1', `${C().paths.agentSessionPrefix}writer`)).toBeUndefined()
      }, { timeout: 5000 })
    })
  })

  describe('hasActiveTasks（恢复出厂设置的忙判定）', () => {
    it('空闲为 false；任务在途为 true；任务收尾后回落 false', async () => {
      expect(manager.hasActiveTasks()).toBe(false)
      // 挂起的 prompt 让任务停在在途态；兑现值须符合 prompt 契约（见 switchAgent 用例注释）
      const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
      mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))
      const chatResult = acceptedChat(await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' }))
      // chat() 在 runChat 之前同步登记任务：受理返回即在途
      expect(manager.hasActiveTasks()).toBe(true)
      promptResolve({ text: '完成', interrupted: false })
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: chatResult.taskId }))
        expect(manager.hasActiveTasks()).toBe(false)
      }, { timeout: 5000 })
    })
  })
})

// ============================================================
// runChat integration tests (exercise private runChat through chat)
// ============================================================
describe('runChat (via chat)', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = setupManager())
  })

  it('草稿批量的真实 write 工具经直写车道落盘并留版本快照，批量进度目标终态 done', async () => {
    const fs = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const cwd = await fs.mkdtemp(join(tmpdir(), 'inkmind-draft-'))
    // 目标刻意取非正文目录：正文（正文/ 下的 .txt）只接受章节事务四动词，write 一律拒绝
    const targetPath = `${C().dirNames.material}/draft.md`
    const originalContent = 'file content'
    try {
      await fs.mkdir(join(cwd, C().dirNames.material))
      await fs.writeFile(join(cwd, targetPath), originalContent, 'utf-8')
      wm.getNovelCwd.mockReturnValue(cwd)
      let writeResult = ''
      let allowedTools: readonly string[] = []
      mockCreateDshSession.mockImplementation(async (options: Parameters<typeof createDshSession>[0]) => {
        const agent = {} as Agent
        if (!options.agentId || !options.scope) throw new Error('Missing loaded identity')
        // 工具面按「绑定表 × 本次运行注册表」求交（会话装配的唯一授权面）：
        // 写作代理未绑定 shell，注册表里有也拿不到
        allowedTools = await resolveAgentAllowedTools(options.agentDir, options.agentId, ['read', 'write', 'count_words', 'shell'])
        setAgentIdentity(agent, { ...options, agentId: options.agentId, scope: options.scope, allowedTools } as never)
        return makeDshSession({
          promptImpl: async () => {
            // read/write 已是官方 dsh-tool-fs 工具：这里直接驱动宿主策略层（InkMindFileSystem
            // 提供方），落盘经同一 identity.onWrite 直写车道（版本快照与广播不再有第二条路径）
            const provider = new InkMindFileSystem(new Context(), { diffBasisMaxBytes: 10 * 1024 * 1024 })
            const signal = new AbortController().signal
            rememberCallIdentity(signal, getAgentIdentity(agent))
            const target = await provider.resolve(targetPath, { cwd, signal })
            const outcome = await provider.writeText(target, '直写落盘的初稿', undefined, signal)
            writeResult = outcome.operation
            return { text: '初稿已写入', interrupted: false }
          },
        })
      })
      const { taskId } = (await manager.chat('novel1', {
        agentId: 'novel-writer', text: '生成初稿', actionType: 'generate',
        batchTargets: [{ path: targetPath }],
      })) as AgentTurnResponse
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId }))
      }, { timeout: 5000 })
      expect(writeResult, `直写 outcome：${writeResult}`).toBe('update')
      // 直写车道留版本快照：版本仓库 write 收到目标路径与新内容
      expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
        filePath: targetPath, content: '直写落盘的初稿', source: 'ai',
      }))
      // 文件变更事件随写入推送（版本历史是唯一撤销面，无提案队列）
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_FILE_CHANGE, expect.anything())
      // 绑定表求交：出厂写作代理绑 read/write/count_words，未绑 shell 即便注册表里有也不可见
      expect(allowedTools).toEqual(expect.arrayContaining(['read', 'write', 'count_words']))
      expect(allowedTools).not.toContain('shell')
      // 批量进度收口：已落盘目标终态 done
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_BATCH_PROGRESS, expect.objectContaining({
        taskId, settled: true, completedFiles: 1, results: [{ path: targetPath, status: 'done' }],
      }))
    } finally {
      await fs.rm(cwd, { recursive: true, force: true })
    }
  })

  it('选择票据快照注入用户上下文，任务完成后 grant 立即失效', async () => {
    const fs = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const cwd = await fs.mkdtemp(join(tmpdir(), 'inkmind-grant-session-'))
    try {
      await fs.mkdir(join(cwd, '设计'), { recursive: true })
      await fs.writeFile(join(cwd, '设计', '矩阵外.md'), '票据快照内容', 'utf8')
      wm.getNovelCwd.mockReturnValue(cwd)
      const selectionId = await issueContextSelectionTicket({
        novelId: 'novel1',
        senderId: 701,
        cwd,
        files: ['设计/矩阵外.md'],
      })
      const selection: TaskReadSelection = consumeSelectionTicket(selectionId, 701, 'novel1')
      let promptText = ''
      let capturedGrant: { isActive: () => boolean } | undefined
      mockCreateDshSession.mockImplementation(async options => {
        capturedGrant = options.readGrant
        return makePromptCapturingSession(text => { promptText = text })
      })

      const { taskId } = (await manager.chat('novel1', {
        agentId: 'novel-writer' as AgentId,
        text: '读取选择内容',
        selection,
      })) as AgentTurnResponse
      await vi.waitFor(() => {
        expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' }))
      }, { timeout: 5000 })
      expect(promptText).toContain('票据快照内容')
      expect(capturedGrant?.isActive()).toBe(false)
    } finally {
      await fs.rm(cwd, { recursive: true, force: true })
    }
  })

  it('建会话失败时任务 grant 仍被幂等撤销', async () => {
    const fs = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const cwd = await fs.mkdtemp(join(tmpdir(), 'inkmind-grant-fail-'))
    try {
      await fs.mkdir(join(cwd, '资料'), { recursive: true })
      await fs.writeFile(join(cwd, '资料', 'ref.txt'), '快照', 'utf8')
      wm.getNovelCwd.mockReturnValue(cwd)
      const selectionId = await issueContextSelectionTicket({ novelId: 'novel1', senderId: 702, cwd, files: ['资料/ref.txt'] })
      const selection = consumeSelectionTicket(selectionId, 702, 'novel1')
      let capturedGrant: { isActive: () => boolean } | undefined
      mockCreateDshSession.mockImplementation(async options => {
        capturedGrant = options.readGrant
        throw new Error('建会话失败')
      })
      const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', selection })) as AgentTurnResponse
      await vi.waitFor(() => expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_ERROR, expect.objectContaining({ taskId })), { timeout: 5000 })
      expect(capturedGrant?.isActive()).toBe(false)
    } finally {
      await fs.rm(cwd, { recursive: true, force: true })
    }
  })

  it('完整流式对话流程：text_delta → AGENT_DONE', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'text_delta', delta: 'Hello' },
      { type: 'text_delta', delta: ' world' },
    ] }))

    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })) as AgentTurnResponse

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' }))
    }, { timeout: 5000 })

    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TEXT_DELTA, expect.objectContaining({ delta: 'Hello' }))
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TEXT_DELTA, expect.objectContaining({ delta: ' world' }))
  })


  it('材料层无预算截断：不转发 AGENT_CONTEXT_OVERFLOW，超量内容仍全量注入', async () => {
    mockReaddir.mockImplementation(async (dir: string) => {
      if (String(dir).includes('总纲')) return [makeDirEnt('world.md', false)]
      return []
    })
    const big = 'x'.repeat(50000) // 远超任何预算口径
    stubWorkspaceFileContent(big)
    let promptText = ''
    mockCreateDshSession.mockImplementation(async () => {
      const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
      const original = session.prompt
      session.prompt = vi.fn(async (text: string) => {
        promptText = text
        return original(text)
      })
      return session
    })

    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sourcePath: '正文/0001-开端.txt' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    // agent:context-overflow 通道已随预算截断整体删除
    expect(wm.send).not.toHaveBeenCalledWith('agent:context-overflow', expect.anything())
    expect(promptText).toContain('【mainOutline｜总纲/world.md】')
    expect(promptText).toContain(big)
  })
  it('context_usage 事件转发携带供应商展示名（用量条显示名字而非 id）', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'context_usage', provider: 'mock', providerName: 'Mock 供应商', model: 'test', contextWindow: 128000 },
      { type: 'text_delta', delta: 'ok' },
    ] }))

    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })) as AgentTurnResponse

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_CONTEXT_USAGE, expect.objectContaining({ taskId }))
    }, { timeout: 5000 })

    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_CONTEXT_USAGE, expect.objectContaining({
      taskId,
      provider: 'mock',
      providerName: 'Mock 供应商',
      model: 'test',
      contextWindow: 128000,
    }))
  })

  it('reasoning_delta 事件转发 AGENT_REASONING', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'reasoning_delta', delta: 'Let me think...' },
      { type: 'text_delta', delta: 'Answer' },
    ] }))

    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'question' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_REASONING, expect.objectContaining({ delta: 'Let me think...' }))
  })

  it('tool_start/tool_end 事件转发 AGENT_TOOL_EVENT', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'tool_start', tool: 'read_file', callId: 'c1' },
      { type: 'tool_end', tool: 'read_file', callId: 'c1' },
      { type: 'text_delta', delta: 'Done' },
    ] }))

    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'read file' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TOOL_EVENT, expect.objectContaining({ tool: 'read_file', phase: 'start' }))
    expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_TOOL_EVENT, expect.objectContaining({ tool: 'read_file', phase: 'end' }))
  })

  it('无 text_delta 时 prompt 返回文本兜底', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ finalText: 'Hello world' }))

    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    const deltas = sendPayloads(wm.send.mock.calls, IPC_CHANNELS.AGENT_TEXT_DELTA)
      .map(p => (typeof p.delta === 'string' ? p.delta : ''))
    expect(deltas.join('')).toBe('Hello world')
  })

  it('runChat 错误（无模型配置）→ AGENT_ERROR', async () => {
    // 模型解析在 dsh-runtime.createDshSession 内部完成（readJson 覆写在本套件不可达），
    // 以会话创建失败模拟「无模型配置」
    mockCreateDshSession.mockRejectedValue(new Error('未配置默认模型，请先在设置中选择模型'))

    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })) as AgentTurnResponse

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_ERROR, expect.objectContaining({ taskId }))
    }, { timeout: 5000 })

    // 任务登记已摘除：同一会话可立即再次发送（提案树清理已随提案车道退役）
    const retry = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: '再来一轮' })) as AgentTurnResponse
    expect(retry.taskId).not.toBe(taskId)
  })

  it('abort 中止正在运行的 runChat → AGENT_DONE finishReason=aborted', async () => {
    // 兑现值须符合 prompt 契约（见 switchAgent 用例注释）：使 runChat 走末尾 signal.aborted 检查的设计中止路径
    const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
    mockCreateDshSession.mockResolvedValue(makeDshSession({ promptImpl: async () => promptPromise }))

    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello' })) as AgentTurnResponse

    // 轮询确认 runChat 已启动（会话已创建），再执行中止
    await vi.waitFor(() => {
      expect(mockCreateDshSession).toHaveBeenCalled()
    }, { timeout: 5000 })
    await manager.abort('novel1', taskId)

    promptResolve({ text: '', interrupted: true })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'aborted' }))
    }, { timeout: 5000 })
  })

  it('全局助手挂载文件：经任务级 grant 进入本轮上下文', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'text_delta', delta: 'ok' },
    ] }))

    await manager.chat(C().globalAssistant.sessionId, { agentId: 'novel-writer' as AgentId, text: 'hello', userContextFiles: ['正文/extra.md'] })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    // 挂载授权走 grant 的 open 句柄读取（不再由宿主裸 readFile 拼上下文）
    expect(mockReadFile).toHaveBeenCalledWith(expect.stringContaining('extra.md'), 'utf8')
  })

  it('自动上下文与用户选择去重，AGENTS.md 不进入普通 prompt', async () => {
    let promptText = ''
    mockReaddir.mockImplementation(async () => [])
    stubWorkspaceFileContent('context content')
    mockCreateDshSession.mockImplementation(async () => makePromptCapturingSession(text => { promptText = text }))
    // 创作宪章是与四件并列的约束注入层，无需锚点即随读范围注入，用它钉去重
    const charterPath = `${C().dirNames.design}/${C().dirNames.designCharterFile}`

    await manager.chat(C().globalAssistant.sessionId, {
      agentId: 'novel-writer' as AgentId,
      text: 'hello',
      userContextFiles: ['AGENTS.md', charterPath.replace(/\//g, '\\')],
    })
    await vi.waitFor(() => expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object)), { timeout: 5000 })

    expect(promptText).toContain(`【charter｜${charterPath}】`)
    // 去重真实钉住：反斜杠形态经 normalizeContextPath 归一后与自动上下文同键，
    // 若 seen 去重失效，用户选择块会以归一后的正斜杠形态出现（旧断言钉反斜杠形态恒真）
    expect(promptText).not.toContain(`【用户选择｜${charterPath}】`)
    expect(promptText).not.toContain('AGENTS.md')
  })

  it('selectedText 不再拼进 prompt：改随身份下发，由 get_selection 工具读取', async () => {
    let promptText = ''
    mockCreateDshSession.mockImplementation(async () => makePromptCapturingSession(text => { promptText = text }))

    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'improve', selectedText: 'selected portion' })

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })

    // 提示词只保留用户指令：选中文本不进入 user prompt，避免成为隐式变量
    expect(promptText).toContain('improve')
    expect(promptText).not.toContain('selected portion')
    // 选区事实仍随会话选项下沉到身份，get_selection 工具据此返回
    const options = mockCreateDshSession.mock.calls.at(-1)?.[0] as { selection?: { text: string; range?: unknown } }
    expect(options.selection).toMatchObject({ text: 'selected portion' })
  })

  it('sessionId 即持久会话键：createDshSession 收到稳定 persistentId', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: [
      { type: 'text_delta', delta: 'Reply' },
    ] }))

    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sessionId: 'custom-session' })) as AgentTurnResponse

    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId }))
    }, { timeout: 5000 })

    // 传入的 sessionId 即历史键：持久会话 ID 按该键派生（不再回落 agent:writer 共享键）
    expect(mockCreateDshSession).toHaveBeenCalledWith(expect.objectContaining({
      persistentId: 'inkmind:novel1::custom-session',
    }))
  })
})

// ============================================================
// dsh 持久会话接管模型上下文（persistentId 契约 + 存活会话登记 + 修剪清理）
// ============================================================
describe('dsh 持久会话接管模型上下文', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = setupManager())
  })

  it('同会话键切换代理身份：持久键重铸（不 resume 外人文案）且交接块进本轮提示词', async () => {
    const prompts: string[] = []
    mockCreateDshSession.mockImplementation(async () => makePromptCapturingSession(text => prompts.push(text)))

    // 第一轮：writer 身份，稳定键
    const first = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: '写第三章', sessionId: 'handoff-1' })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: first.taskId }))
    }, { timeout: 5000 })

    // 同一会话键切到 general：身份变了 → 重铸持久键（旧键产物即弃即剪）
    const second = (await manager.chat('novel1', {
      agentId: 'novel-general' as AgentId,
      text: '按上面结论修',
      sessionId: 'handoff-1',
      handoff: { fromAgentId: 'novel-writer', text: '用户：写第三章\n\n助手：第三章的问题是时间线对不上。' },
    })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: second.taskId }))
    }, { timeout: 5000 })

    const calls = mockCreateDshSession.mock.calls.map(c => (c[0] as { persistentId?: string }).persistentId)
    expect(calls[0]).toBe('inkmind:novel1::handoff-1')
    expect(calls[1]).toBe('inkmind:novel1::handoff-1::novel-general')
    // 交接块带双方展示名与上轮文字稿，注入本轮提示词（第一轮没有交接块）
    expect(prompts[0]).not.toContain('上下文交接')
    expect(prompts[1]).toContain('上下文交接')
    expect(prompts[1]).toContain('小说正文')
    expect(prompts[1]).toContain('小说通用代理')
    expect(prompts[1]).toContain('第三章的问题是时间线对不上')

    // 旋转不能只生效一轮：切代理后的第二条消息必须继续用同一把 `::general` 键。
    // 回落稳定键会 resume 已被剪掉的旧身份日志（上下文断链/工具面 400），
    const third = (await manager.chat('novel1', {
      agentId: 'novel-general' as AgentId,
      text: '继续补充',
      sessionId: 'handoff-1',
    })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: third.taskId }))
    }, { timeout: 5000 })
    expect(mockCreateDshSession.mock.calls.at(-1)?.[0]).toMatchObject({
      persistentId: 'inkmind:novel1::handoff-1::novel-general',
    })
    // 命令面（/compact）读同一份当前生效键：切代理后不得再 resume 稳定键
    expect(await manager.currentPersistKey('novel1', 'handoff-1')).toBe('inkmind:novel1::handoff-1::novel-general')
    // 同一身份继续对话不触发剪枝（被剪的只应是切换前的旧键）
    expect(mockPrunePersistedSession).not.toHaveBeenCalledWith('inkmind:novel1::handoff-1::novel-general', expect.anything())
  })

  it('交接块按字面量注入：转录里的 $& / $\' 不被 String.replace 二次解释', async () => {
    const prompts: string[] = []
    mockCreateDshSession.mockImplementation(async () => makePromptCapturingSession(text => prompts.push(text)))
    const first = (await manager.chat('novel1', {
      agentId: 'novel-general' as AgentId,
      text: '接着修',
      sessionId: 'handoff-dollar',
      handoff: { fromAgentId: 'novel-writer', text: '用户：价格是 $& 与 $\' 两种写法' },
    })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: first.taskId }))
    }, { timeout: 5000 })
    expect(prompts[0]).toContain('价格是 $& 与 $\' 两种写法')
    expect(prompts[0]).not.toContain('{text}')
  })

  it('切换代理后旧会话产物修剪失败只留痕，不阻断本轮', async () => {
    mockPrunePersistedSession.mockRejectedValueOnce(new Error('EBUSY: 文件被占用'))
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: basicStreamingEvents }))
    // 第一轮：writer 身份（铸稳定键）
    const first = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sessionId: 'prune-fail' })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: first.taskId }))
    }, { timeout: 5000 })
    // 第二轮切 general：重铸新键并尝试剪旧键（这里让它失败）
    const second = (await manager.chat('novel1', { agentId: 'novel-general' as AgentId, text: '接着修', sessionId: 'prune-fail' })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId: second.taskId }))
    }, { timeout: 5000 })
    // 修剪失败被吞掉并留痕：本轮照常完成
    expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::prune-fail', '/fake/cwd')
  })

  it('同会话键同代理多轮不重铸（persistentId 恒定）', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: basicStreamingEvents }))
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q1', sessionId: 'stable-1' })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q2', sessionId: 'stable-1' })
    await vi.waitFor(() => {
      const doneCalls = wm.send.mock.calls.filter(c => c[0] === IPC_CHANNELS.AGENT_DONE)
      expect(doneCalls.length).toBeGreaterThanOrEqual(2)
    }, { timeout: 5000 })
    const ids = mockCreateDshSession.mock.calls.map(c => (c[0] as { persistentId?: string }).persistentId)
    expect(ids).toEqual(['inkmind:novel1::stable-1', 'inkmind:novel1::stable-1'])
  })

  it('同会话键多轮对话复用同一 persistentId（上下文经 dsh 持久化 resume 延续）', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: basicStreamingEvents }))
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q1', sessionId: 'panel-1' })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q2', sessionId: 'panel-1' })
    await vi.waitFor(() => {
      const doneCalls = wm.send.mock.calls.filter(c => c[0] === IPC_CHANNELS.AGENT_DONE)
      expect(doneCalls.length).toBeGreaterThanOrEqual(2)
    }, { timeout: 5000 })
    const persistentIds = mockCreateDshSession.mock.calls.map(([options]) => {
      // mock 入参即生产 DshSessionOptions 形状（createDshSession 被整体 mock，编译器丢失类型）
      const opts = options as Parameters<typeof createDshSession>[0]
      return opts.persistentId
    })
    expect(persistentIds).toEqual(['inkmind:novel1::panel-1', 'inkmind:novel1::panel-1'])
  })

  it('prompt 不再拼接历史回放块（历史回放已随持久会话接管删除）', async () => {
    let promptText = ''
    mockCreateDshSession.mockImplementation(async () => makePromptCapturingSession(text => { promptText = text }))
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q1', sessionId: 'panel-2' })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'Q2', sessionId: 'panel-2' })
    await vi.waitFor(() => {
      const doneCalls = wm.send.mock.calls.filter(c => c[0] === IPC_CHANNELS.AGENT_DONE)
      expect(doneCalls.length).toBeGreaterThanOrEqual(2)
    }, { timeout: 5000 })
    // 第二轮 prompt 只含本轮输入：上一轮内容不得以转录文本形式重复注入
    expect(promptText).not.toContain('对话历史')
    expect(promptText).not.toContain('Q1')
    expect(promptText).toContain('Q2')
  })

  it('运行期间登记存活会话（getLiveSession 命中），完成后摘除', async () => {
    const { promise: promptPromise, resolve: promptResolve } = Promise.withResolvers<{ text: string; interrupted: boolean }>()
    const session = makeDshSession({ promptImpl: async () => promptPromise })
    mockCreateDshSession.mockResolvedValue(session)
    const { taskId } = (await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sessionId: 'live-1' })) as AgentTurnResponse
    await vi.waitFor(() => {
      expect(manager.getLiveSession('novel1', 'live-1')).toBe(session)
    }, { timeout: 5000 })
    promptResolve({ text: '回复', interrupted: false })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.objectContaining({ taskId }))
    }, { timeout: 5000 })
    expect(manager.getLiveSession('novel1', 'live-1')).toBeUndefined()
  })

  it('newSession 只轮换会话标识：旧会话产物保留（切回即 resume 原上下文）', async () => {
    mockCreateDshSession.mockResolvedValue(makeDshSession({ events: basicStreamingEvents }))
    await manager.chat('novel1', { agentId: 'novel-writer' as AgentId, text: 'hello', sessionId: 'panel-3' })
    await vi.waitFor(() => {
      expect(wm.send).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_DONE, expect.any(Object))
    }, { timeout: 5000 })
    const result = await manager.newSession('novel1', 'novel-writer' as AgentId)
    expect(result).toEqual({ agentId: 'novel-writer', rotated: true })
    // 销毁只发生在历史条目删除/清空/容量淘汰（discardSessions），轮换不碰任何产物
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
    expect(sendPayloads(wm.send.mock.calls, IPC_CHANNELS.AGENT_SESSION_PRUNED)).toEqual([])
  })
})

// ============================================================
// toAgentError（真实实现函数，对照 src/main/agent/session-manager.ts 的映射规则）
// ============================================================
describe('toAgentError', () => {
  it('API Key 相关错误返回 EAGENT_NO_KEY', () => {
    expect(toAgentError(new Error('API Key 未配置'))).toEqual({
      code: 'EAGENT_NO_KEY',
      message: 'API Key 未配置',
    })
  })

  it('权限相关错误返回 EAGENT_PERM', () => {
    expect(toAgentError(new Error('权限不足')).code).toBe('EAGENT_PERM')
  })

  it('路径相关错误返回 EAGENT_PATH', () => {
    expect(toAgentError(new Error('路径不存在')).code).toBe('EAGENT_PATH')
  })

  it('其它错误回退到默认 EAGENT_MODEL', () => {
    expect(toAgentError(new Error('网络超时'))).toEqual({
      code: 'EAGENT_MODEL',
      message: '网络超时',
    })
  })

  it('可通过参数指定回退码', () => {
    expect(toAgentError(new Error('网络超时'), 'EAGENT_CONFIG').code).toBe('EAGENT_CONFIG')
  })

  it('非 Error 输入转为字符串消息', () => {
    expect(toAgentError('boom').message).toBe('boom')
  })
})
