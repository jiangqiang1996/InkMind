/**
 * SessionManager 覆盖率补充单测（第三分片）：聚焦既有两份 spec 未触达的分支——
 * 持久会话修剪链（clearSession/newSession/switchAgent 的 prunePersistedSession 与留痕推送）、
 * 任务互斥与 abort/dispose 回调失败留痕、直写车道 onWrite 全分支、批量生成进度收口、
 * 内容改写指令注入与选区直写、上下文收集（相邻章节/材料四件/围栏降级）、
 * sub_session/turn_end/context_usage 事件转发矩阵。
 *
 * mock 体系与 session-manager-extra.spec.ts 同款（SDK 会话桩 + WindowManager 桩 + 路由化 fs 桩），
 * 另按需 mock content-splice（内容改写判定）/ skills-manager / version-repository。
 * 写入一律直写（agent-write 单一写入车道）：无提案 store、无免审阅策略、无提案提交桩。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock, type MockInstance } from 'vitest'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type * as FsPromises from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type * as SkillsModule from '../../../src/main/skills/skills-manager'
import { C } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import type { AgentId, AgentPersonaConfig, AgentTurnResponse } from '../../../src/shared/types/agent'

const IPC = C().ipcChannels

/** chat() 正常受理分支：先断言 accepted 再收窄取 taskId */
function acceptedChat(result: AgentTurnResponse): AgentTurnResponse {
  expect(result).toMatchObject({ accepted: true })
  return result
}

/** 同 acceptedChat 语义的调用形助手：仅替换 callee，调用闭合括号无需改动 */
function chatN(manager: SessionManager, novelId: string, data: Parameters<SessionManager['chat']>[1]): Promise<AgentTurnResponse> {
  return manager.chat(novelId, data).then(result => {
    expect(result).toMatchObject({ accepted: true })
    return result as AgentTurnResponse
  })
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
  mockResolveSkillsForAgent,
  mockWriteLog,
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
    mockWriteTextAtomically: vi.fn(),
    mockBuildAgentPersona: vi.fn(),
    mockPrunePersistedSession: vi.fn(),
    mockResolveSkillsForAgent: vi.fn(),
    // 日志留痕可观测：上下文围栏降级只经 writeLog 留痕，不抛也不改控制台
    mockWriteLog: vi.fn(),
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

// 主进程文件日志：单测只断言留痕内容，不落盘（logAgentWarn 的 warn 行是上下文围栏降级的唯一可观测出口）
vi.mock('../../../src/main/logger', () => ({ writeLog: mockWriteLog }))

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

vi.mock('../../../src/main/skills/skills-manager', async importOriginal => {
  const actual = await importOriginal<typeof SkillsModule>()
  return { ...actual, resolveSkillsForAgent: mockResolveSkillsForAgent }
})

// 内容改写判定：真实实现（shared/content-splice）保留，仅判定结果替换为 mock，
// 以便用例驱动「改写 / 非改写」两条指令分支
vi.mock('../../../src/shared/content-splice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/content-splice')>()
  return { ...actual, isContentMutationRequest: mockIsContentMutationRequest }
})

// importOriginal 展开保留真实 promptWithContinuation（纯会话逻辑，由 mock 会话驱动）；
// prunePersistedSession 替换为 mock（持久会话产物修剪是清理链的可观测出口）
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  createDshSession: mockCreateDshSession,
  prunePersistedSession: mockPrunePersistedSession,
}))

// 拦截 fs：单测不得在宿主机真实磁盘建目录/写文件
// lstat/realpath/open 一并拦截：任务级 grant（上下文挂载授权）走 lstat 身份、realpath 规范化与
// open 句柄读取三条路径，不拦截会打到宿主机真实磁盘（夹具路径不存在 → 授权恒空）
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

import { SessionManager } from '../../../src/main/agent/session-manager'
import { writeLog } from '../../../src/main/logger'
import type { DshSessionEvent } from '../../../src/main/agent/dsh-stream'
import type { WindowManager } from '../../../src/main/window-manager'

// ============================================================
// 类型 & 工具
// ============================================================
interface MockWindowManager {
  getNovelCwd: Mock
  getWebContents: Mock
  onNovelWindowClosed: Mock
  send: Mock<(channel: string, payload?: unknown) => void>
  closedHandler: ((novelId: string) => void) | undefined
}

function createMockWindowManager(): MockWindowManager {
  const send = vi.fn<(channel: string, payload?: unknown) => void>()
  const wm: MockWindowManager = {
    getNovelCwd: vi.fn(),
    getWebContents: vi.fn(() => ({ send })),
    // 捕获窗口关闭回调：构造器注册的 handler 需在用例中显式触发（覆盖 dispose 联动）
    onNovelWindowClosed: vi.fn((handler: (novelId: string) => void) => {
      wm.closedHandler = handler
      return () => {}
    }),
    send,
    closedHandler: undefined,
  }
  return wm
}

/** createDshSession 的入参快照（onWrite/scope 在用例内手工驱动） */
interface SessionOptions {
  agentDir: string
  cwd: string
  agentId?: AgentId
  scope?: { novelId: string; sessionId: string; taskId: string }
  allowedTargetPath?: string
  selection?: { text: string; range?: { startLine: number; endLine: number } }
  persistentId?: string
  modelOverride?: string
  thinkingLevel?: string
  persona?: AgentPersonaConfig
  onWrite?: (params: { relPath: string; content: string; agentId: AgentId; taskId: string }) => Promise<{ filePath: string }>
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  onFileCommitted?: (params: {
    relPath: string
    filePath: string
    cwd: string
    content: string
    operation: 'create' | 'replace'
    fileChange: { versionId: string; filePath: string; operation: 'replace'; addedLines: number; removedLines: number; lineChanges: number; taskId?: string }
  }) => void
}

/** 会话 persona 全文本（prefix + suffix 两段拼接）：技能块/文件产出规则不该出现在任何一段 */
function personaText(options: SessionOptions | undefined): string {
  return [options?.persona?.prefix ?? '', options?.persona?.suffix ?? ''].join('\n')
}

interface MockSession {
  subscribe: Mock
  prompt: Mock
  steer: Mock
  followup: Mock
  removePending: Mock
  pending: Mock
  abort: Mock
  dispose: Mock
  lastRunError: Mock
  lastTurnEndReason: Mock
  sessionSeq: Mock
  forkSeedThrough: Mock
  snapshotPrefix: Mock
  anchorSeqOfUserMessage: Mock
  applySandboxMode: Mock
  currentSandboxMode: Mock
}

/** 组装 dsh 会话 mock；promptImpl 覆写默认「派发 events 后返回 finalText」的行为 */
function makeDshSession(overrides: Partial<{
  events: Array<unknown>
  finalText: string
  promptImpl: (prompt: string, emit: (event: unknown) => void) => Promise<unknown>
  abortImpl: () => unknown
  runError: { message: string; code?: string }
}> = {}): MockSession {
  const { events = [], finalText = '' } = overrides
  let subscriber: ((event: DshSessionEvent) => void) | null = null
  const emit = (event: unknown) => subscriber?.(event as DshSessionEvent)
  return {
    subscribe: vi.fn((cb: (event: DshSessionEvent) => void) => {
      subscriber = cb
      return () => { subscriber = null }
    }),
    prompt: vi.fn(async (prompt: string) => {
      const impl = overrides.promptImpl ?? (async () => {
        for (const event of events) emit(event)
        return { text: finalText, interrupted: false }
      })
      return impl(prompt, emit)
    }),
    abort: vi.fn(overrides.abortImpl ?? (() => undefined)),
    // 官方 inbox 待送达投递（插话 next-step / 排队 next-turn）：返回 dsh 消息标识供认领匹配
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => {}),
    // 对齐源码：finally 中先读 lastRunError 再 dispose
    lastRunError: vi.fn(() => overrides.runError),
    // 'completed' 表示无截断、不触发续写
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退锚点：runChat 建会话后读日志长度（空会话 0 → 不留锚点）；种子与消息锚点不参与既有用例
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    snapshotPrefix: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
    // 权限模式的沙箱轴：建会话与切模式时宿主会向会话写 `sandbox/mode`
    applySandboxMode: vi.fn(() => true),
    currentSandboxMode: vi.fn(() => 'danger-full-access'),
  }
}

let lastSessionOptions: SessionOptions | undefined

/** 捕获 createDshSession 入参并按工厂产出会话（onWrite 驱动直写入口） */
function captureSession(factory: (options: SessionOptions) => MockSession): void {
  lastSessionOptions = undefined
  mockCreateDshSession.mockImplementation(async (options: SessionOptions) => {
    lastSessionOptions = options
    return factory(options)
  })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

type FakeDirent = { name: string; isDirectory(): boolean; isFile(): boolean }
function dirEnt(name: string): FakeDirent { return { name, isDirectory: () => true, isFile: () => false } }
function fileEnt(name: string): FakeDirent { return { name, isDirectory: () => false, isFile: () => true } }
function ghostEnt(name: string): FakeDirent { return { name, isDirectory: () => false, isFile: () => false } }

// 捆绑 defaults/ 目录需真实读盘（出厂值单一真源）：模块顶层取未 mock 实现供路由复用
const realReadFile = (await vi.importActual<typeof FsPromises>('node:fs/promises')).readFile as (p: string, enc: string) => Promise<string>

function enoentError(): Error { return Object.assign(new Error('missing'), { code: 'ENOENT' }) }

type ReadRoute = { includes: string; result: string | Error | (() => string | Promise<string>) }

/** readFile 路由桩：defaults/ 走真实磁盘（支持按捆绑内相对路径覆盖出厂文件），
 *  其余按 includes 首中即答；兜底返回 'file content' */
// 落盘内容登记：StatusStore 的 save/重建走「写入 → 读回 → 内容哈希必须逐字相符」的自校验，
// 桩若永远返回固定文本会把自校验打成「状态文件读取期间发生变化」。写入按路径登记真实字节，
// 后续同路径 readFile 直接回放（路由桩仍优先，用于注入业务文件内容）。
const writtenFiles = new Map<string, string>()

/** 记录一次写入内容（writeFile(path, data) / writeTextAtomically(path, text)） */
function recordWrite(path: unknown, content: unknown): void {
  const normalized = String(path).replace(/\\/g, '/')
  writtenFiles.set(normalized, typeof content === 'string' ? content : String(content ?? ''))
  recordStatusWrite(path)
}

function stubReadFile(routes: ReadRoute[] = [], defaultsOverrides: Record<string, string> = {}): void {
  bumpFixtureGeneration()
  mockReadFile.mockImplementation(async (p: unknown, enc: unknown) => {
    const normalized = String(p).replace(/\\/g, '/')
    if (normalized.includes('/defaults/')) {
      for (const [relPath, text] of Object.entries(defaultsOverrides)) {
        if (normalized.endsWith(`/defaults/${relPath}`)) return text
      }
      return realReadFile(p as string, enc as string)
    }
    for (const route of routes) {
      if (normalized.includes(route.includes)) {
        const result = typeof route.result === 'function' ? await route.result() : route.result
        if (result instanceof Error) throw result
        return result
      }
    }
    if (writtenFiles.has(normalized)) return writtenFiles.get(normalized)!
    return isStatusFilePath(normalized)
      ? JSON.stringify({ schemaVersion: 3, files: {}, directories: {} })
      : 'file content'
  })
}

// StatusStore 现状：load 走「读前 stat → readFile → 读后 stat」三元组稳定性校验，
// 任一元数据（mtime/ctime/size）在读窗口内漂移即抛「状态文件读取期间发生变化」。
// stat 桩因此不能「每调一次就变一次」：mtime 只随夹具重新装配或写入变化，
// 读窗口内保持稳定；读到的内容随夹具代际推进而变化，保证 StatusStore 缓存失配重载。
let mtimeClock = 1_000_000
let fixtureGeneration = 0
const statusWriteCounts = new Map<string, number>()
const statusStamps = new Map<string, number>()

/** 夹具（stat/readFile 路由）重新装配：等价于磁盘内容整体被外部改写，StatusStore 缓存必然失配 */
function bumpFixtureGeneration(): void {
  fixtureGeneration += 1
  statusWriteCounts.clear()
  writtenFiles.clear()
}

function isStatusFilePath(normalized: string): boolean {
  return normalized.endsWith(`/${INKMIND_DIR}/${C().paths.novelStatusFile}`)
}

/** 状态文件的稳定元数据：同一夹具代际 + 同一写入次数 → 同一 mtime/ctime/size */
function stableStatusMeta(normalized: string): { size: number; mtimeMs: number; ctimeMs: number } {
  const writes = statusWriteCounts.get(normalized) ?? 0
  const key = `${fixtureGeneration}:${writes}`
  let stamp = statusStamps.get(key)
  if (stamp === undefined) {
    stamp = ++mtimeClock
    statusStamps.set(key, stamp)
  }
  return { size: 8, mtimeMs: stamp, ctimeMs: stamp }
}

/** 记录一次写入：写入后 mtime 必须变化（否则 StatusStore 缓存会命中旧内容） */
function recordStatusWrite(path: unknown): void {
  const normalized = String(path).replace(/\\/g, '/')
  if (!isStatusFilePath(normalized)) return
  statusWriteCounts.set(normalized, (statusWriteCounts.get(normalized) ?? 0) + 1)
}

/** stat 路由桩：状态文件走稳定元数据（读窗口内不可漂移），其余路径 size 8 + 单调递增 mtime */
function stubStat(routes: Array<{ includes: string; size?: number; error?: Error }> = []): void {
  mockStat.mockImplementation(async (p: unknown) => {
    const normalized = String(p).replace(/\\/g, '/')
    if (isStatusFilePath(normalized)) return stableStatusMeta(normalized) as unknown as Stats
    for (const route of routes) {
      if (normalized.includes(route.includes)) {
        if (route.error) throw route.error
        return { size: route.size ?? 8, mtimeMs: ++mtimeClock, ctimeMs: mtimeClock } as unknown as Stats
      }
    }
    return { size: 8, mtimeMs: ++mtimeClock, ctimeMs: mtimeClock } as unknown as Stats
  })
}

/** readdir 路由桩：按归一化目录后缀首中即答，未命中返回空目录 */
function stubReaddir(routes: Record<string, FakeDirent[] | Error>): void {
  mockReaddir.mockImplementation(async (dir: unknown) => {
    const normalized = String(dir).replace(/\\/g, '/')
    for (const [suffix, entries] of Object.entries(routes)) {
      if (normalized.endsWith(suffix)) {
        if (entries instanceof Error) throw entries
        return entries
      }
    }
    return []
  })
}

/** 挂载路径形态表（grant 物化按实盘形态分档：目录 / 普通文件 / 缺失） */
interface GrantPathRoute {
  includes: string
  directory?: boolean
  error?: Error
}

/**
 * grant 三条 fs 路径桩：lstat（身份 + 形态）、realpath（恒等）、open（句柄读取转 readFile 路由）。
 * 身份必须逐次稳定（grant 在签发/读取两处比对 dev:ino:size:mtimeMs:mode），
 * 故按「路径 + 夹具代际」缓存，与 status stat 桩同一纪律。
 */
function stubGrantFs(routes: GrantPathRoute[] = [], cwd = '/fake/cwd'): void {
  const identities = new Map<string, Record<string, number | boolean>>()
  // 路由按挂载清单的相对形态给出，先按会话 cwd 解析成绝对形态再匹配（授权链路走绝对路径）
  const resolved = routes.map(route => ({ ...route, full: String(resolve(cwd, route.includes)).replace(/\\/g, '/') }))
  mockLstat.mockImplementation(async (p: unknown) => {
    const normalized = String(p).replace(/\\/g, '/')
    const route = resolved.find(item => item.full === normalized)
    if (route) {
      if (route.error) throw route.error
      return grantStat(normalized, identities, route.directory === true)
    }
    // 链接守卫逐段向上走到盘符根：挂载目标的祖先按「存在的目录」放行（盘符根归一为带尾斜杠形态），其余按缺失处理
    const ancestorPrefix = normalized.endsWith('/') ? normalized : `${normalized}/`
    if (resolved.some(item => item.full.startsWith(ancestorPrefix))) return grantStat(normalized, identities, true)
    throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${normalized}'`), { code: 'ENOENT' })
  })
  mockRealpath.mockImplementation(async (p: unknown) => String(p))
  mockOpen.mockImplementation(async (p: unknown) => {
    const normalized = String(p).replace(/\\/g, '/')
    return {
      // 句柄 stat 必须与 lstat 同一身份且带 isFile：grant 在读前/读后各比对一次身份
      stat: async () => grantStat(normalized, identities, false),
      readFile: async () => String(await mockReadFile(p, 'utf8')),
      close: async () => undefined,
    }
  })
}

/** grant 身份：按路径 + 夹具代际缓存，夹具重装即整体失效（等价磁盘内容被外部改写） */
function grantIdentity(normalized: string, cache: Map<string, Record<string, number | boolean>>, directory: boolean): Record<string, number | boolean> {
  const key = `${fixtureGeneration}:${normalized}`
  let identity = cache.get(key)
  if (!identity) {
    identity = { dev: 1, ino: cache.size + 1, size: directory ? 0 : 8, mtimeMs: ++mtimeClock, mode: directory ? 0o040755 : 0o100644 }
    cache.set(key, identity)
  }
  return identity
}

/** grant 用 lstat 桩的返回形态：身份 + isFile/isDirectory/isSymbolicLink 三判 */
function grantStat(normalized: string, cache: Map<string, Record<string, number | boolean>>, directory: boolean): Record<string, unknown> {
  return {
    ...grantIdentity(normalized, cache, directory),
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  }
}

function makeFileChange(filePath: string) {
  return { versionId: 'a'.repeat(40), filePath, addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace' as const }
}

function resetAllMocks(): void {
  vi.clearAllMocks()
  lastSessionOptions = undefined
  mockGetWorkspaceRoot.mockResolvedValue('/fake/workspace')
  mockCreateDshSession.mockResolvedValue(makeDshSession({ finalText: 'ok' }))
  mockIsContentMutationRequest.mockReturnValue(false)
  mockPrunePersistedSession.mockResolvedValue(undefined)
  mockResolveSkillsForAgent.mockResolvedValue([])
  history.write.mockReset()
  history.write.mockResolvedValue(makeFileChange('正文/a.txt'))
  history.listVersions.mockReset()
  history.getVersionDiff.mockReset()
  history.rollbackVersion.mockReset()
  mockReadJson.mockImplementation(async (path: string, defaultValue: unknown) => {
    if (String(path).includes('model-bindings.json')) return { defaultModelId: 'openai:gpt-4', bindings: [] }
    if (String(path).includes('models.json')) return { providers: [{ id: 'openai', apiKey: 'test-key', baseUrl: 'https://api.openai.com', models: [] }] }
    if (String(path).includes('auth.json')) return { openai: 'plain:test-key' }
    // 工作空间全量文件按缺失处理 → 触发出厂捆绑回退链（与生产「未种子工作空间」同口径）
    return defaultValue
  })
  stubReadFile([])
  stubStat([])
  stubGrantFs()
  mockReaddir.mockResolvedValue([])
  mockWriteFile.mockImplementation(async (p: unknown, data: unknown) => { recordWrite(p, data) })
  mockMkdir.mockResolvedValue(undefined)
  mockWriteTextAtomically.mockImplementation(async (p: unknown, text: unknown) => { recordWrite(p, text) })
  mockBuildAgentPersona.mockImplementation(async (_inkmindDir: string, agentId: string): Promise<AgentPersonaConfig> => ({
    prefix: `persona for ${agentId}`,
    suffix: '',
    complete: false,
    includeRuntimeContext: true,
  }))
}

function createTestManager(): { wm: MockWindowManager; manager: SessionManager } {
  resetAllMocks()
  const wm = createMockWindowManager()
  const manager = new SessionManager(wm as unknown as WindowManager)
  wm.getNovelCwd.mockReturnValue('/fake/cwd')
  return { wm, manager }
}

/** 白盒访问私有 sessions Map：仅用于构造公开 API 无法到达的防御分支前置态（逐处注释理由） */
interface WhiteboxState {
  cwd?: string
  sessionAgents: Map<string, string>
  liveSessions: Map<string, unknown>
  /** 轮换尾巴（注入已拒绝实例以覆盖 startPendingTask 浮动兜底 catch 的防御分支） */
  rotating?: Promise<void> | null
}
function sessionState(manager: SessionManager, novelId: string): WhiteboxState | undefined {
  return (manager as unknown as { sessions: Map<string, WhiteboxState> }).sessions.get(novelId)
}

function sendPayloads(calls: ReadonlyArray<readonly [channel: string, payload?: unknown]>, channel: string): Array<Record<string, unknown>> {
  return calls
    .filter(c => c[0] === channel)
    .map(c => c[1])
    .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
}

/** 修剪调用面：prunePersistedSession 收到的持久会话 ID 清单（清理链可观测出口） */
function prunedIds(): string[] {
  return mockPrunePersistedSession.mock.calls.map(call => String(call[0]))
}

/** AGENT_SESSION_PRUNED 推送载荷（渲染层 toast 消费） */
function prunedPayloads(wm: MockWindowManager): Array<Record<string, unknown>> {
  return sendPayloads(wm.send.mock.calls, IPC.AGENT_SESSION_PRUNED)
}

async function waitForDone(wm: MockWindowManager, taskId?: string): Promise<void> {
  await vi.waitFor(() => {
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining(taskId ? { taskId } : {}))
  }, { timeout: 5000 })
}

async function waitForError(wm: MockWindowManager, messagePart: string): Promise<void> {
  await vi.waitFor(() => {
    const payloads = sendPayloads(wm.send.mock.calls, IPC.AGENT_ERROR)
    expect(payloads.some(p => {
      const error = p.error as { message?: string } | undefined
      return typeof error?.message === 'string' && error.message.includes(messagePart)
    })).toBe(true)
  }, { timeout: 5000 })
}

/** 跑完一轮对话（chat → AGENT_DONE），返回 taskId */
async function runChatToDone(wm: MockWindowManager, manager: SessionManager, data: Parameters<SessionManager['chat']>[1]): Promise<string> {
  const { taskId } = await chatN(manager, 'novel1', data)
  await waitForDone(wm, taskId)
  return taskId
}

const WRITER = 'novel-writer' as AgentId
const GENERAL = 'novel-general' as AgentId
const CHARACTER = 'novel-character' as AgentId
const WORLDVIEW = 'novel-worldview' as AgentId

let warnSpy: MockInstance

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

function expectLogged(spy: MockInstance, part: string): void {
  expect(spy.mock.calls.some(call => call.some(arg => typeof arg === 'string' && arg.includes(part)))).toBe(true)
}

// ============================================================
// 1. 持久会话修剪链：prunePersistedSession / AGENT_SESSION_PRUNED
// ============================================================
describe('持久会话修剪链', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('runChat 以稳定持久会话 ID 建会话（persistentId 契约）', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello' })
    expect(lastSessionOptions!.persistentId).toBe('inkmind:novel1::agent:novel-writer')
    // 会话键登记（回落共享键同样登记）：清理面枚举与命令面临时会话的代理解析共用
    expect(sessionState(manager, 'novel1')!.sessionAgents.get('agent:novel-writer')).toBe('novel-writer')
  })

  it('自定义 sessionId 派生持久会话 ID（不回落共享键）', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello', sessionId: 'panel-1' })
    expect(lastSessionOptions!.persistentId).toBe('inkmind:novel1::panel-1')
  })

  it('批量一次性会话收尾：不保留句柄、立即剪持久产物并清台账登记', async () => {
    const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
    captureSession(() => session)
    const key = `${C().paths.batchSessionPrefix}${WRITER}:once`
    await runChatToDone(wm, manager, { agentId: WRITER, text: '批量', sessionId: key, batchTargets: [{ path: '正文/a.txt' }] })
    expect(lastSessionOptions!.persistentId).toBe(`inkmind:novel1::${key}`)
    // 不进入空闲保留面：句柄立即销毁，产物剪除、台账/会话归属清理（多批互不续接、不残留）
    expect(session.dispose).toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(mockPrunePersistedSession).toHaveBeenCalledWith(`inkmind:novel1::${key}`, '/fake/cwd')
    })
    const state = sessionState(manager, 'novel1') as unknown as {
      retainedSessions: Map<string, unknown>
      liveSessions: Map<string, unknown>
      activePersistKeys: Map<string, string>
      sessionAgents: Map<string, string>
    }
    expect(state.retainedSessions.has(key)).toBe(false)
    expect(state.liveSessions.has(key)).toBe(false)
    expect(state.activePersistKeys.has(key)).toBe(false)
    expect(state.sessionAgents.has(key)).toBe(false)
  })

  it('批量会话产物清理失败：留痕不掀翻任务终态', async () => {
    const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
    captureSession(() => session)
    mockPrunePersistedSession.mockRejectedValueOnce(new Error('清理通道断开'))
    const key = `${C().paths.batchSessionPrefix}${WRITER}:fail-prune`
    await runChatToDone(wm, manager, { agentId: WRITER, text: '批量', sessionId: key, batchTargets: [{ path: '正文/a.txt' }] })
    await vi.waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('批量会话产物清理失败'), expect.any(Error))
    })
  })

  it('discardSessions 修剪持久产物并推送 reason=history-discard', async () => {
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hi', sessionId: 's1' })
    const result = await manager.discardSessions('novel1', ['s1'])
    expect(result).toEqual({ discarded: ['s1'] })
    expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::s1', '/fake/cwd')
    expect(prunedPayloads(wm)).toEqual([{ novelId: 'novel1', sessionId: 's1', reason: 'history-discard' }])
    // 内存登记同步删除（重复销毁不再修剪同一键以外的残留）
    expect(sessionState(manager, 'novel1')!.sessionAgents.has('s1')).toBe(false)
  })

  it('discardSessions 不依赖内存登记（重启后删除历史契约：磁盘产物仍可修剪）', async () => {
    // 全新 manager（无 chat 前置）：sessionAgents 为空，修剪照常执行
    expect(await manager.discardSessions('novel1', ['floating:正文/a.txt'])).toEqual({ discarded: ['floating:正文/a.txt'] })
    expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::floating:正文/a.txt', '/fake/cwd')
  })

  it('discardSessions 窗口未打开时仍修剪：cwd 按工作空间根推导兜底（产物不得经 resume 复活）', async () => {
    wm.getNovelCwd.mockReturnValue(null)
    expect(await manager.discardSessions('novel1', ['s1'])).toEqual({ discarded: ['s1'] })
    expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::s1', join('/fake/workspace', 'novel1'))
    expect(prunedPayloads(wm)).toHaveLength(1)
  })

  it('switchAgent 只换代理身份，不修剪任何持久会话产物', async () => {
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'a' })
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'c', sessionId: 'floating:正文/f.txt' })
    const result = await manager.switchAgent('novel1', 'novel-character' as AgentId)
    expect(result).toEqual({ agentId: 'novel-character', switched: true })
    // 旧会话沉淀为历史条目（可切回续聊），产物一律保留
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
  })

  it('newSession 只轮换会话标识，不修剪任何持久会话产物', async () => {
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'a' })
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'b', sessionId: 'panel-1' })
    await runChatToDone(wm, manager, { agentId: 'novel-character' as AgentId, text: 'x', sessionId: 'other-panel' })
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'c', sessionId: 'floating:正文/a.txt' })
    const result = await manager.newSession('novel1', WRITER)
    expect(result).toEqual({ agentId: WRITER, rotated: true })
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
    expect(prunedPayloads(wm)).toEqual([])
  })

  it('活动任务运行中：discardSessions 延后到收口后补剪，newSession/switchAgent 一律拒绝', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hi', sessionId: 'busy' })
    await vi.waitFor(() => {
      expect(mockCreateDshSession).toHaveBeenCalled()
    }, { timeout: 5000 })
    // 运行中删除历史：受理但延后（产物在途时不能剪），不得静默丢弃
    expect(await manager.discardSessions('novel1', ['busy'])).toEqual({ discarded: [] })
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
    expect(await manager.newSession('novel1')).toEqual({ agentId: WRITER, rotated: false, reason: 'task_running' })
    expect(await manager.switchAgent('novel1', 'novel-character' as AgentId)).toEqual({ agentId: 'novel-character', switched: false, reason: 'task_running' })
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    // 任务收口后补剪登记的历史键（UI 已删除 → 上下文不得经 resume 复活）
    await vi.waitFor(() => {
      expect(mockPrunePersistedSession).toHaveBeenCalledWith('inkmind:novel1::busy', expect.any(String))
    }, { timeout: 5000 })
  })
})

// ============================================================
// 2. 窗口关闭与 dispose
// ============================================================
describe('窗口关闭清理', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('构造器注册的窗口关闭回调触发 dispose（状态摘除）', async () => {
    await manager.switchAgent('novel1', WRITER)
    expect(wm.closedHandler).toBeDefined()
    wm.closedHandler!('novel1')
    // 状态已摘除：迟到的 abort 不再命中任何任务，也不重建幽灵状态
    expect(await manager.abort('novel1')).toEqual({ aborted: false, taskIds: [] })
  })

  it('dispose 未知小说：无会话状态即直接返回，不触发修剪', async () => {
    manager.dispose('ghost-novel')
    // 会话状态缺失代表该小说从未注册（或已收尾释放）：延迟释放路径不经手，修剪不得发生
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
  })

  it('dispose 中止运行中任务；中止会话回调失败仅留痕不阻断关闭', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({
        promptImpl: () => promptGate.promise,
        abortImpl: () => Promise.reject(new Error('cancel failed')),
      })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    await vi.waitFor(() => {
      expect(session?.prompt).toHaveBeenCalled()
    }, { timeout: 5000 })

    manager.dispose('novel1')
    // 回调拒绝经 Promise 链留痕（微任务），轮询等待
    await vi.waitFor(() => {
      expectLogged(warnSpy, 'dispose 中止会话回调失败')
    }, { timeout: 5000 })
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    // 会话句柄随任务收尾摘除：命令面不得复用已 dispose 的会话
    expect(manager.getLiveSession('novel1', 'agent:novel-writer')).toBeUndefined()
  })
})

// ============================================================
// 3. 任务互斥与 abort
// ============================================================
describe('任务互斥与中止', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('任务运行中再次发起同会话 chat 排入待送达台账（插话投 next-step）', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: () => promptGate.promise })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' })
    // 受理并带独立待送达标识（渲染层消息归属单元），宿主任务不变
    expect(pending).toMatchObject({ accepted: true, pending: 'steer' })
    expect((pending as { taskId: string }).taskId).not.toBe(taskId)
    // 建会话窗口内的插话由 runChat 登记存活会话后补投官方 inbox 的 next-step 边界
    await vi.waitFor(() => {
      expect(session?.steer).toHaveBeenCalledWith('second')
    }, { timeout: 5000 })
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('任务运行中发起异会话 chat 仍按互斥拒绝（不污染浮窗/批量等旁路会话）', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    // 异会话键（浮窗按文件派生）：无宿主任务可挂靠，追问无处投递
    await expect(manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 'floating:正文/b.txt', floating: true, sourcePath: '正文/b.txt' }))
      .rejects.toThrow(C().uiMessages.aiMutexBusy)
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('待送达上限：超出 maxPendingMessages 后按互斥拒绝', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    for (let i = 0; i < C().limits.maxPendingMessages; i += 1) {
      await manager.chat('novel1', { agentId: WRITER, text: `q${i}`, sessionId: 's1' })
    }
    await expect(manager.chat('novel1', { agentId: WRITER, text: 'overflow', sessionId: 's1' }))
      .rejects.toThrow(C().uiMessages.pendingQueueFull)
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('待送达拒绝不支持的请求形态（内容改写/批量/临时模型）', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    // 内容改写：isContentMutationRequest 在本套件为 mock，按真实判定形态置真
    mockIsContentMutationRequest.mockReturnValueOnce(true)
    await expect(manager.chat('novel1', { agentId: WRITER, text: '改写', sessionId: 's1', actionType: 'rewrite', sourcePath: '正文/a.txt' }))
      .rejects.toThrow(C().uiMessages.pendingNeedsIdle)
    await expect(manager.chat('novel1', { agentId: WRITER, text: '批量', sessionId: 's1', batchTargets: [{ path: '正文/a.txt' }] }))
      .rejects.toThrow(C().uiMessages.pendingNeedsIdle)
    await expect(manager.chat('novel1', { agentId: WRITER, text: '换模型', sessionId: 's1', modelId: 'p:m' }))
      .rejects.toThrow(C().uiMessages.pendingNeedsIdle)
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('abort 不带 taskId 时中止全部活动任务', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: () => promptGate.promise })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    await vi.waitFor(() => {
      expect(session?.prompt).toHaveBeenCalled()
    }, { timeout: 5000 })
    const result = await manager.abort('novel1')
    expect(result).toEqual({ aborted: true, taskIds: [taskId] })
    expect(session!.abort).toHaveBeenCalled()
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('abort 指定未活动的 taskId：跳过且不影响状态', async () => {
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello' })
    const result = await manager.abort('novel1', 'ghost-task')
    expect(result).toEqual({ aborted: false, taskIds: [] })
  })

  it('abort 的会话中止回调失败仅留痕，任务照常按中止收尾', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({
        promptImpl: () => promptGate.promise,
        abortImpl: () => Promise.reject(new Error('cancel failed')),
      })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    await vi.waitFor(() => {
      expect(session?.prompt).toHaveBeenCalled()
    }, { timeout: 5000 })
    const result = await manager.abort('novel1', taskId)
    expect(result.aborted).toBe(true)
    expectLogged(warnSpy, '中止会话回调失败')
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('会话创建前 abort：任务照常注销，创建完成后在 prompt 前直接中止', async () => {
    const sessionGate = deferred<MockSession>()
    mockCreateDshSession.mockImplementation(() => sessionGate.promise)
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    // 此刻 taskAbortSessions 尚无条目：abort 的可选调用短路、互斥立即释放
    const result = await manager.abort('novel1', taskId)
    expect(result).toEqual({ aborted: true, taskIds: [taskId] })
    const session = makeDshSession({ promptImpl: async () => ({ text: '', interrupted: true }) })
    sessionGate.resolve(session)
    await waitForDone(wm, taskId)
    // 注册竞态兜底：prompt 前信号检查直接抛出，整轮模型调用不再执行
    expect(session.prompt).not.toHaveBeenCalled()
    // 新语义：非浮窗/改写会话收尾进入空闲保留（fork 回退读内存日志），不在此处 dispose
    expect(session.dispose).not.toHaveBeenCalled()
  })
})

// ============================================================
// 4. resolveByPath 守卫
// ============================================================
describe('resolveByPath 守卫', () => {
  let manager: SessionManager

  beforeEach(() => {
    ({ manager } = createTestManager())
  })

  it('最长前缀已命中时，后评估的更短匹配前缀不替换结果', async () => {
    stubReadFile([], {
      'agents/directory-mapping.json': JSON.stringify({ novel: { '正文/卷1/': 'novel-writer', '正文/': 'novel-character' }, screenplay: {} }),
    })
    const result = await manager.resolveByPath('novel1', '正文/卷1/c.txt')
    expect(result).toEqual({ agentId: 'novel-writer', matchedPrefix: '正文/卷1/' })
  })
})

// ============================================================
// 6. runChat 装配与守卫
// ============================================================
describe('runChat 装配与守卫', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('工作空间未初始化：chat 以 AGENT_ERROR 上报且不创建会话', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await manager.chat('novel1', { agentId: WRITER, text: 'hello' })
    await waitForError(wm, '工作空间未初始化')
    expect(mockCreateDshSession).not.toHaveBeenCalled()
  })

  it('浮窗对话按目录映射改写代理并同步会话键归属', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: 'novel-character' as AgentId,
      text: 'fix',
      sourcePath: '正文/a.txt',
      floating: true,
      sessionId: 'floating:正文/a.txt',
    })
    await waitForDone(wm, taskId)
    // 客户端传值 character 被映射解析结果 writer 覆盖（会话键/人设/能力同源）
    expect(lastSessionOptions!.agentId).toBe('novel-writer')
    expect(lastSessionOptions!.persistentId).toBe('inkmind:novel1::floating:正文/a.txt')
    expect(sessionState(manager, 'novel1')!.sessionAgents.get('floating:正文/a.txt')).toBe('novel-writer')
  })

  it('浮窗对话映射未命中时兜底客户端传值代理', async () => {
    stubReadFile([], { 'agents/directory-mapping.json': JSON.stringify({ novel: {}, screenplay: {} }) })
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: 'novel-character' as AgentId,
      text: 'fix',
      sourcePath: '正文/a.txt',
      floating: true,
    })
    await waitForDone(wm, taskId)
    expect(lastSessionOptions!.agentId).toBe('novel-character')
  })

  it('浮窗对话注入绑定文件上下文：宿主直接给出路径，不依赖当前文件工具', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '优化台词',
      sourcePath: '正文/a.txt',
      floating: true,
    })
    await waitForDone(wm, taskId)
    const prefix = (lastSessionOptions!.persona as { prefix?: string } | undefined)?.prefix ?? ''
    expect(prefix).toContain('【浮窗绑定文件】')
    expect(prefix).toContain('正文/a.txt')
  })

  it('右栏对话即使带打开文件 sourcePath 也不注入浮窗绑定上下文', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '优化正文台词',
      sourcePath: '正文/a.txt',
    })
    await waitForDone(wm, taskId)
    const prefix = (lastSessionOptions!.persona as { prefix?: string } | undefined)?.prefix ?? ''
    expect(prefix).not.toContain('【浮窗绑定文件】')
  })

  it('浮窗 + 选中文本：选区随会话装配传递', async () => {
    captureSession(() => makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: 'polish',
      sourcePath: '正文/a.txt',
      floating: true,
      selectedText: 'SEL',
      selectionRange: { startLine: 3, endLine: 4 },
    })
    await waitForDone(wm, taskId)
    expect(lastSessionOptions!.selection).toEqual({ text: 'SEL', range: { startLine: 3, endLine: 4 } })
    expect(lastSessionOptions!.allowedTargetPath).toBe('正文/a.txt')
  })

  it('斜杠技能不注入指令块（技能正文由官方 dsh-tool-skill 手势监听器注入）', async () => {
    let promptText = ''
    captureSession(() => {
      const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
      const original = session.prompt
      session.prompt = vi.fn(async (prompt: string) => {
        promptText = prompt
        return original(prompt)
      })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '/de-ai-flavor 第三章' })
    await waitForDone(wm, taskId)
    // 会话层零技能拼装：手势逐字透传给官方监听器，正文注入不在产品侧发生
    expect(promptText).not.toContain('【技能｜')
    expect(promptText).toContain('/de-ai-flavor 第三章')
  })

  it('未知事件类型被忽略，不影响后续事件与终态', async () => {
    captureSession(() => makeDshSession({
      events: [{ type: 'mystery-event' }, { type: 'text_delta', delta: 'ok' }],
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    await waitForDone(wm, taskId)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_TEXT_DELTA, expect.objectContaining({ delta: 'ok' }))
  })
})

// ============================================================
// 7. 事件转发矩阵（tool 可选字段 / sub_session 全相位 / context_usage 形态）
// ============================================================
describe('runChat 事件转发矩阵', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('tool 事件可选字段齐备/缺省两种形态的载荷契约', async () => {
    captureSession(() => makeDshSession({
      events: [
        { type: 'tool_start', tool: 't1', callId: 'c1', paramsSummary: 'ps' },
        { type: 'tool_start', tool: 't2' },
        { type: 'tool_end', tool: 't1', callId: 'c1', resultSummary: 'rs', success: true },
        { type: 'tool_end', tool: 't2' },
        { type: 'tool_end', tool: 't3', success: false },
        { type: 'text_delta', delta: 'ok' },
      ],
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'go' })
    await waitForDone(wm, taskId)
    const payloads = sendPayloads(wm.send.mock.calls, IPC.AGENT_TOOL_EVENT)
    expect(payloads[0]).toEqual({ taskId, tool: 't1', phase: 'start', callId: 'c1', paramsSummary: 'ps' })
    // 缺省字段被省略而非伪造（callId/paramsSummary/resultSummary/success）
    expect(payloads[1]).toEqual({ taskId, tool: 't2', phase: 'start' })
    expect(payloads[2]).toEqual({ taskId, tool: 't1', phase: 'end', callId: 'c1', resultSummary: 'rs', success: true })
    expect(payloads[3]).toEqual({ taskId, tool: 't2', phase: 'end' })
    expect(payloads[4]).toEqual({ taskId, tool: 't3', phase: 'end', success: false })
  })

  it('compaction 事件转发 AGENT_COMPACTION：按会话键归属，字段原样透传', async () => {
    captureSession(() => makeDshSession({
      events: [
        { type: 'compaction', compactionId: 'cmp-1', shadowedCount: 3, shadowedTokens: 900, provider: 'deepseek', model: 'deepseek-chat' },
        { type: 'text_delta', delta: 'ok' },
      ],
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'go', sessionId: 'panel-c' })
    await waitForDone(wm, taskId)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_COMPACTION, {
      sessionId: 'panel-c',
      taskId,
      compactionId: 'cmp-1',
      shadowedCount: 3,
      shadowedTokens: 900,
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
  })

  it('sub_session 全相位转发：start 登记子任务，delta/reasoning/tool/done/error 载荷按需省略', async () => {
    captureSession(() => makeDshSession({
      events: [
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: 'd1' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: 'r1' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read_file', toolPhase: 'start', callId: 'c1', paramsSummary: 'ps' },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read_file', toolPhase: 'end', resultSummary: 'rs', success: false },
        { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: 'sum' },
        { type: 'sub_session', subTaskId: 'sub-2', agentId: 'novel-writer', phase: 'error', error: 'boom' },
        { type: 'turn_end', reason: 'completed' },
        { type: 'text_delta', delta: 'ok' },
      ],
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'go' })
    await waitForDone(wm, taskId)
    const payloads = sendPayloads(wm.send.mock.calls, IPC.AGENT_SUB_SESSION_EVENT)
    expect(payloads[0]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start' })
    expect(payloads[1]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta', delta: 'd1' })
    expect(payloads[2]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'delta' })
    expect(payloads[3]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: 'r1' })
    expect(payloads[4]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'reasoning' })
    expect(payloads[5]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read_file', toolPhase: 'start', callId: 'c1', paramsSummary: 'ps' })
    expect(payloads[6]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read_file', toolPhase: 'end', resultSummary: 'rs', success: false })
    // done 只带摘要（提案路径字段已随提案车道退役）
    expect(payloads[7]).toEqual({ taskId, subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: 'sum' })
    expect(payloads[8]).toEqual({ taskId, subTaskId: 'sub-2', agentId: 'novel-writer', phase: 'error', error: 'boom' })
  })

  it('context_usage 最小形态：缺省字段一律省略，不伪造用量', async () => {
    captureSession(() => makeDshSession({
      events: [
        { type: 'context_usage' },
        { type: 'context_usage', usage: { inputTokens: 7, outputTokens: 8 } },
        { type: 'text_delta', delta: 'ok' },
      ],
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'go' })
    await waitForDone(wm, taskId)
    const payloads = sendPayloads(wm.send.mock.calls, IPC.AGENT_CONTEXT_USAGE)
    expect(payloads[0]).toEqual({ taskId })
    expect(payloads[1]).toEqual({ taskId, inputTokens: 7, outputTokens: 8 })
  })

  it('turn 非正常结束且零产出：按结束原因报明确文案', async () => {
    const cases: Array<[reason: string | undefined, messagePart: string]> = [
      ['blocked', '安全策略拦截'],
      ['interrupted', '本轮被中断'],
      ['error', '模型运行出错'],
      [undefined, '未收到 AI 回复内容'],
    ]
    for (const [reason, messagePart] of cases) {
      const { wm: caseWm, manager: caseManager } = createTestManager()
      captureSession(() => makeDshSession({
        events: reason ? [{ type: 'turn_end', reason }] : [],
        finalText: '',
      }))
      await caseManager.chat('novel1', { agentId: WRITER, text: 'go' })
      await waitForError(caseWm, messagePart)
      void caseWm
    }
  })
})

// ============================================================
// 8. 直写车道 onWrite
// ============================================================
describe('直写车道 onWrite', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('直写成功：基线校验通过、版本写入、文件变更事件推送', async () => {
    stubReadFile([{ includes: '正文/a.txt', result: 'OLD' }])
    let writeOutcome: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        writeOutcome = await options.onWrite!({
          relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId,
        })
        return { text: '写了', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect(writeOutcome).toEqual({ filePath: '正文/a.txt' })
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '正文/a.txt',
      content: 'NEW',
      expectedContent: 'OLD',
      source: 'ai',
      operation: 'replace',
    }))
    // 基线非 null → 只按内容 CAS 裁决，expectMissing 键整体省略（不伪造「文件缺失」语义）
    expect(history.write.mock.calls.at(-1)![0]).not.toHaveProperty('expectMissing')
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_FILE_CHANGE, expect.objectContaining(makeFileChange('正文/a.txt')))
    // 文件产出规则不在本层拼装：由 dsh-runtime 按会话实际工具面生成并注入（write 未授权时不注入）
    expect(personaText(lastSessionOptions)).not.toContain(C().fileOutputInstructions.chat)
  })

  it('章节事务接入对话车道：观察基线读取与文件变更记账', async () => {
    stubReadFile([{ includes: '正文/a.txt', result: 'OLD' }])
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        expect(await options.getWriteBaseline!('正文/a.txt')).toBe('OLD')
        options.onFileCommitted!({
          relPath: '正文/a.txt',
          filePath: '正文/a.txt',
          cwd: options.cwd,
          content: 'NEW',
          operation: 'replace',
          fileChange: {
            versionId: 'v-chapter',
            filePath: '正文/a.txt',
            operation: 'replace',
            addedLines: 1,
            removedLines: 1,
            lineChanges: 2,
            taskId: options.scope!.taskId,
          },
        })
        return { text: '写了', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_FILE_CHANGE, expect.objectContaining({
      filePath: '正文/a.txt',
      taskId,
      versionId: 'v-chapter',
    }))
  })

  it('目标文件不存在：expectMissing 写入（readExistingContent 失败臂）', async () => {
    stubReadFile([{ includes: '正文/new.txt', result: enoentError() }])
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        await options.onWrite!({ relPath: '正文/new.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId })
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入' })
    await waitForDone(wm, taskId)
    // 缺失基线以「无 expectedContent + expectMissing」表达（不再退化为空串内容 CAS）
    expect(history.write).toHaveBeenCalledWith(expect.objectContaining({
      filePath: '正文/new.txt', expectedContent: undefined, expectMissing: true,
    }))
  })

  it('同任务多次写入：变更列表累积、逐次推送文件变更事件', async () => {
    // 磁盘内容随写入演进：第二次写入的写前冲突校验须以第一次落盘后的内容为基线
    const disk: Record<string, string> = { '正文/a.txt': 'OLD' }
    history.write.mockImplementation(async (params: { filePath: string; content: string }) => {
      disk[params.filePath] = params.content
      return makeFileChange(params.filePath)
    })
    stubReadFile([{ includes: '正文/a.txt', result: () => disk['正文/a.txt'] ?? 'OLD' }])
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        await options.onWrite!({ relPath: '正文/a.txt', content: 'V1', agentId: WRITER, taskId: options.scope!.taskId })
        await options.onWrite!({ relPath: '正文/a.txt', content: 'V2', agentId: WRITER, taskId: options.scope!.taskId })
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect(history.write).toHaveBeenCalledTimes(2)
    // 第二次写入的基线已更新为第一次的内容（写前冲突校验以最新落盘为准）
    expect(history.write).toHaveBeenLastCalledWith(expect.objectContaining({ expectedContent: 'V1' }))
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_FILE_CHANGE)).toHaveLength(2)
  })

  it('写入目标路径非法（越界）被拒绝，任务照常收尾', async () => {
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        // 词法校验在入队前同步抛出（不占用 per-target 写入队列）
        try {
          await options.onWrite!({ relPath: '../evil.txt', content: 'X', agentId: WRITER, taskId: options.scope!.taskId })
        } catch (e) {
          captured = e
        }
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入' })
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('写入目标路径无效')
    expect(history.write).not.toHaveBeenCalled()
  })

  it('任务中止后写入被拒绝（aborted 守卫）', async () => {
    const gate = deferred<void>()
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        await gate.promise
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'X', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: '', interrupted: true }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入' })
    await vi.waitFor(() => {
      expect(mockCreateDshSession).toHaveBeenCalled()
    }, { timeout: 5000 })
    await manager.abort('novel1', taskId)
    gate.resolve()
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('任务已中止')
    expect(history.write).not.toHaveBeenCalled()
  })

  it('窗口关闭后写入被拒绝（closing 守卫）', async () => {
    const gate = deferred<void>()
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        await gate.promise
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'X', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: '', interrupted: true }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入' })
    await vi.waitFor(() => {
      expect(mockCreateDshSession).toHaveBeenCalled()
    }, { timeout: 5000 })
    manager.dispose('novel1')
    gate.resolve()
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('任务已中止')
    expect(history.write).not.toHaveBeenCalled()
  })

  it('基线冲突：文件在生成期间被外部修改时阻止覆盖', async () => {
    stubReadFile([{ includes: '正文/a.txt', result: 'OLD' }])
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        // 生成期间磁盘内容被外部改动
        stubReadFile([{ includes: '正文/a.txt', result: 'MODIFIED' }])
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    // 漂移拒绝走直写文案单一来源（C().uiMessages.writeConflictDetected）
    expect((captured as Error).message).toBe(C().uiMessages.writeConflictDetected)
    expect(history.write).not.toHaveBeenCalled()
  })

  it('版本写入抛哨兵错误（文件已落盘仅历史失败）：原样上抛', async () => {
    history.write.mockRejectedValueOnce(new Error(`${C().uiMessages.writeOkHistoryFailed}：历史提交失败`))
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toContain(C().uiMessages.writeOkHistoryFailed)
  })

  it('哨兵错误按落盘事实记账：观察台账回填新内容（同一文件再次写入不误判外部改动）且照常推送变更', async () => {
    let disk = 'OLD'
    stubReadFile([{ includes: '正文/a.txt', result: () => disk }])
    history.write.mockImplementationOnce(async () => {
      // 版本仓库真实语义 = 先写盘后提交历史：历史失败时磁盘已是新内容
      disk = 'ONE'
      throw new Error(`${C().uiMessages.writeOkHistoryFailed}：历史提交失败`)
    })
    history.write.mockImplementationOnce(async () => ({
      versionId: 'v9', filePath: '正文/a.txt', operation: 'replace' as const,
      addedLines: 1, removedLines: 1, lineChanges: 2, taskId: 't',
    }))
    let first: unknown
    let second: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        const scope = options.scope!
        first = await options.onWrite!({ relPath: '正文/a.txt', content: 'ONE', agentId: WRITER, taskId: scope.taskId }).catch((e: unknown) => e)
        second = await options.onWrite!({ relPath: '正文/a.txt', content: 'TWO', agentId: WRITER, taskId: scope.taskId }).catch((e: unknown) => e)
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    // 第一次如实回报历史失败；第二次基于回填后的观察放行（旧实现会以 OLD 基线判「外部改动」误拒）
    expect((first as Error).message).toContain(C().uiMessages.writeOkHistoryFailed)
    expect(second).toMatchObject({ filePath: '正文/a.txt' })
    expect(history.write).toHaveBeenCalledTimes(2)
    // 已落盘就照常进文件变更推送（界面能看到这次写入，而不是只在错误文案里出现）
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_FILE_CHANGE)).toHaveLength(2)
  })

  it('版本写入普通失败：原样上抛不计入已写集合', async () => {
    history.write.mockRejectedValueOnce(new Error('disk full'))
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('disk full')
  })

  it('版本写入未返回变更摘要：契约破坏快速失败', async () => {
    history.write.mockResolvedValueOnce(undefined)
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        captured = await options.onWrite!({ relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('版本写入未返回变更摘要')
  })

  it('文件变更事件发送失败仅留痕；终态转发异常同样被兜住（forward try/catch）', async () => {
    // 目标在工作空间内确实不存在：直写按「生成时文件缺失」语义放行（expectMissing），
    // 未知目标只在「已存在」时才按漂移拒绝
    stubReadFile([{ includes: '正文/a.txt', result: enoentError() }])
    wm.getWebContents.mockReturnValue({
      send: () => { throw new Error('Object has been destroyed') },
    })
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        // 直写车道：文件变更推送失败只留痕，工具本身照常成功（写入已提交）
        await options.onWrite!({ relPath: '正文/a.txt', content: 'NEW', agentId: WRITER, taskId: options.scope!.taskId })
        return { text: 'ok', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: '正文/a.txt' })
    // 全部 send 抛错：任务仍须走完（转发失败只留痕，互斥照常释放），错误不上抛。
    // 观测面是事件出口的留痕：forward 经 sendRendererEvent 统一投递，发送异常在该出口内
    // catch 后 writeLog 留痕（send 从未成功，wm.send 无任何调用记录）
    await vi.waitFor(() => {
      expectLogged(mockWriteLog, `[main] renderer 事件发送失败 ${C().ipcChannels.AGENT_DONE}`)
    }, { timeout: 5000 })
    // 文件变更推送同走该出口：失败同样只留痕，不阻断工具成功（写入已提交）
    expectLogged(mockWriteLog, `[main] renderer 事件发送失败 ${C().ipcChannels.AGENT_FILE_CHANGE}`)
    // 互斥已释放：新任务可继续受理
    wm.getWebContents.mockReturnValue({ send: wm.send })
    const next = await chatN(manager, 'novel1', { agentId: WRITER, text: 'again' })
    expect(next.accepted).toBe(true)
    await waitForDone(wm, next.taskId)
    void taskId
  })
})

// ============================================================
// 9. 批量生成（batchTargets）
// ============================================================
describe('批量生成进度收口', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('批量直写：逐文件进度推送，终态按实际落盘区分 done/error（无待审提案可等）', async () => {
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        const taskId = options.scope!.taskId
        await options.onWrite!({ relPath: '正文/a.txt', content: 'A', agentId: WRITER, taskId })
        return { text: '完成', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '批量生成',
      batchTargets: [{ path: '正文/a.txt' }, { path: '正文/b.txt' }],
    })
    await waitForDone(wm, taskId)
    const frames = sendPayloads(wm.send.mock.calls, IPC.AGENT_BATCH_PROGRESS)
    // 过程帧：当前文件 a 已直写落盘 done、b 尚未处理 pending、无 settled 标记
    expect(frames[0]).toEqual(expect.objectContaining({
      taskId, totalFiles: 2, completedFiles: 1, currentFile: '正文/a.txt',
      results: [
        { path: '正文/a.txt', status: 'done' },
        { path: '正文/b.txt', status: 'pending' },
      ],
    }))
    expect(frames[0]!.settled).toBeUndefined()
    // 终态帧：settled=true 下未落盘的目标一律 error（消除「已完成 1/2」与产出缺失的自相矛盾）
    const final = frames[frames.length - 1]!
    expect(final).toEqual(expect.objectContaining({
      taskId, settled: true, completedFiles: 1,
      results: [
        { path: '正文/a.txt', status: 'done' },
        { path: '正文/b.txt', status: 'error' },
      ],
    }))
  })

  it('批量失败兜底帧：哨兵错误的已落盘目标标 done，其余标 error', async () => {
    history.write.mockRejectedValueOnce(new Error(`${C().uiMessages.writeOkHistoryFailed}：历史提交失败`))
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        const error = await options.onWrite!({ relPath: '正文/a.txt', content: 'A', agentId: WRITER, taskId: options.scope!.taskId }).catch((e: unknown) => e)
        throw error
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '批量生成',
      batchTargets: [{ path: '正文/a.txt' }, { path: '正文/b.txt' }],
    })
    await waitForError(wm, C().uiMessages.writeOkHistoryFailed)
    const frames = sendPayloads(wm.send.mock.calls, IPC.AGENT_BATCH_PROGRESS)
    expect(frames[frames.length - 1]!).toEqual(expect.objectContaining({
      taskId, settled: true, completedFiles: 1,
      results: [
        { path: '正文/a.txt', status: 'done' },
        { path: '正文/b.txt', status: 'error' },
      ],
    }))
  })

  it('批量直写目标全部成功：终态帧逐目标 done，不经任何提案提交', async () => {
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        const taskId = options.scope!.taskId
        await options.onWrite!({ relPath: '正文/a.txt', content: 'A', agentId: WRITER, taskId })
        await options.onWrite!({ relPath: '正文/b.txt', content: 'B', agentId: WRITER, taskId })
        return { text: '完成', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '批量生成',
      batchTargets: [{ path: '正文/a.txt' }, { path: '正文/b.txt' }],
    })
    await waitForDone(wm, taskId)
    const frames = sendPayloads(wm.send.mock.calls, IPC.AGENT_BATCH_PROGRESS)
    expect(frames[frames.length - 1]!).toEqual(expect.objectContaining({
      taskId, settled: true, completedFiles: 2,
      results: [
        { path: '正文/a.txt', status: 'done' },
        { path: '正文/b.txt', status: 'done' },
      ],
    }))
  })

  it('批量任务被中止：settled 兜底帧 + aborted 终态', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '批量生成',
      batchTargets: [{ path: '正文/a.txt' }],
    })
    await vi.waitFor(() => {
      expect(mockCreateDshSession).toHaveBeenCalled()
    }, { timeout: 5000 })
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    const frames = sendPayloads(wm.send.mock.calls, IPC.AGENT_BATCH_PROGRESS)
    expect(frames[frames.length - 1]!).toEqual(expect.objectContaining({
      taskId, settled: true,
      results: [{ path: '正文/a.txt', status: 'error' }],
    }))
  })

  it('批量任务会话创建失败：兜底帧全部 error 并走 AGENT_ERROR', async () => {
    mockCreateDshSession.mockRejectedValue(new Error('未配置默认模型'))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '批量生成',
      batchTargets: [{ path: '正文/a.txt' }],
    })
    await waitForError(wm, '未配置默认模型')
    const frames = sendPayloads(wm.send.mock.calls, IPC.AGENT_BATCH_PROGRESS)
    expect(frames[frames.length - 1]!).toEqual(expect.objectContaining({
      taskId, settled: true,
      results: [{ path: '正文/a.txt', status: 'error' }],
    }))
  })
})

// ============================================================
// 10. 写作上下文四件（collectWriterContext / buildContextText / walkTree）
// 材料恰好四件（完整总纲 / 本章所属卷纲 / 本章章纲 /
// 四件推导（同 session-manager 口径）：前后两章正文，由作者选中的正文文件纯路径推导，缺省 = 不存在，无扫描无截断无注入窗口。
// 创作宪章是与四件并列的约束注入层，仍随读范围注入。
// ============================================================
describe('写作上下文四件', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  async function promptOf(data: Parameters<SessionManager['chat']>[1], novelId = 'novel1'): Promise<string> {
    let promptText = ''
    captureSession(() => {
      const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
      const original = session.prompt
      session.prompt = vi.fn(async (prompt: string) => {
        promptText = prompt
        return original(prompt)
      })
      return session
    })
    const { taskId } = acceptedChat(await manager.chat(novelId, data))
    await waitForDone(wm, taskId)
    return promptText
  }

  it('screenwriter 在剧本锚点上注入剧本设定/本集大纲/角色表/连续性/来源章节', async () => {
    stubReaddir({
      '剧本': [fileEnt('0001-夜雨.script')],
      '集纲': [fileEnt('0001-夜雨.md')],
      '设计/剧本设定': [fileEnt('00-剧本设定.md')],
      '设计/角色设计': [fileEnt('角色表.md')],
      '伏笔': [fileEnt('连续性台账.md')],
      '总纲': [fileEnt('主线.md')],
    })
    stubReadFile([
      { includes: '0001-夜雨.script', result: '〔集〕第1集 夜雨\n〔改编自〕正文/0001-开端.txt abc12345\n\n场1 内景 房间 夜\n△ 甲。\n' },
      { includes: '00-剧本设定.md', result: '剧本设定内容' },
      { includes: '0001-夜雨.md', result: '本集大纲内容' },
      { includes: '角色表.md', result: '角色表内容' },
      { includes: '连续性台账.md', result: '连续性内容' },
      { includes: '主线.md', result: '总纲内容' },
      { includes: '0001-开端.txt', result: '来源章节内容' },
    ])
    const prompt = await promptOf({
      agentId: 'screenplay-writer' as AgentId,
      text: 'go',
      sourcePath: '剧本/0001-夜雨.script',
    })
    expect(prompt).toContain('【scriptSettings｜设计/剧本设定/00-剧本设定.md】')
    expect(prompt).toContain('剧本设定内容')
    expect(prompt).toContain('【episodeOutline｜集纲/0001-夜雨.md】')
    expect(prompt).toContain('本集大纲内容')
    expect(prompt).toContain('【scriptCharacters｜设计/角色设计/角色表.md】')
    expect(prompt).toContain('角色表内容')
    expect(prompt).toContain('【scriptContinuity｜伏笔/连续性台账.md】')
    expect(prompt).toContain('连续性内容')
    expect(prompt).toContain('【scriptSources｜正文/0001-开端.txt】')
    expect(prompt).toContain('来源章节内容')
    expect(prompt).toContain('【mainOutline｜总纲/主线.md】')
  })

  it('writer 在剧本锚点上注入剧本上下文（小说化），并过滤头部越界/.inkmind 来源', async () => {
    stubReaddir({
      '剧本': [fileEnt('0001-夜雨.script')],
      '集纲': [fileEnt('0001-夜雨.md')],
      '设计/剧本设定': [fileEnt('00-剧本设定.md')],
      '设计/角色设计': [fileEnt('角色表.md')],
      '伏笔': [fileEnt('连续性台账.md')],
      '总纲': [fileEnt('主线.md')],
    })
    stubReadFile([
      { includes: '0001-夜雨.script', result: '〔集〕第1集 夜雨\n〔改编自〕正文/0001-开端.txt abc12345\n〔改编自〕../../越界.txt\n〔改编自〕.inkmind/local/auth.json\n\n场1 内景 房间 夜\n△ 甲。\n' },
      { includes: '00-剧本设定.md', result: '剧本设定内容' },
      { includes: '0001-夜雨.md', result: '本集大纲内容' },
      { includes: '角色表.md', result: '角色表内容' },
      { includes: '连续性台账.md', result: '连续性内容' },
      { includes: '主线.md', result: '总纲内容' },
      { includes: '0001-开端.txt', result: '来源章节内容' },
    ])
    const prompt = await promptOf({
      agentId: WRITER,
      text: '小说化',
      sourcePath: '剧本/0001-夜雨.script',
    })
    expect(prompt).toContain('【scriptSettings｜设计/剧本设定/00-剧本设定.md】')
    expect(prompt).toContain('【episodeOutline｜集纲/0001-夜雨.md】')
    expect(prompt).toContain('【scriptSources｜正文/0001-开端.txt】')
    expect(prompt).not.toContain('越界.txt')
    expect(prompt).not.toContain('auth.json')
  })

  it('screenwriter 大纲锚点：按同集号取剧本正文读取来源；来源/局部文件缺失不阻断', async () => {
    stubReaddir({
      '剧本': [fileEnt('0001-夜雨.script')],
      '集纲': [fileEnt('0001-夜雨.md')],
    })
    stubReadFile([
      { includes: '0001-夜雨.script', result: '〔集〕第1集 夜雨\n〔改编自〕正文/9999-缺失.txt abc12345\n\n场1 内景 房间 夜\n△ 甲。\n' },
    ])
    const outlinePrompt = await promptOf({
      agentId: 'screenplay-writer' as AgentId,
      text: 'go',
      sourcePath: '集纲/0001-夜雨.md',
    })
    expect(outlinePrompt).toContain('【scriptNeighbors｜剧本/0001-夜雨.script】')

    const missingPrompt = await promptOf({
      agentId: 'screenplay-writer' as AgentId,
      text: 'go',
      sourcePath: '剧本/9999-不存在.script',
    })
    expect(missingPrompt).toContain('【scriptSettings｜设计/剧本设定/00-剧本设定.md】')
    expect(missingPrompt).not.toContain('来源章节内容')
  })

  it('general 代理（读范围 *）注入创作宪章', async () => {
    const prompt = await promptOf({ agentId: 'novel-general' as AgentId, text: 'go' })
    expect(prompt).toContain(`【charter｜设计/${C().dirNames.designCharterFile}】`)
  })

  it('四件齐备：总纲全部文件 + 本章所属卷纲 + 本章章纲 + 前后两章正文按章号推导', async () => {
    const anchor = '正文/卷1/0002-转折.txt'
    stubReaddir({
      '总纲': [fileEnt('主线.md'), fileEnt('角色弧.md')],
      '卷纲': [fileEnt('卷1.md'), dirEnt('卷2')],
      '卷纲/卷2': [fileEnt('v2.md')],
      '章纲': [dirEnt('卷1')],
      '章纲/卷1': [fileEnt('0002-转折.md'), fileEnt('0009-其它.md')],
      '正文': [dirEnt('卷1')],
      '正文/卷1': [fileEnt('0001-开端.txt'), fileEnt('0002-转折.txt'), fileEnt('0010-收束.txt'), fileEnt('封面.png'), ghostEnt('ghost')],
    })
    stubReadFile([{ includes: anchor, result: 'CHAPTER2' }])
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: anchor })
    // 1) 完整总纲：目录下全部文件
    expect(prompt).toContain('【mainOutline｜总纲/主线.md】')
    expect(prompt).toContain('【mainOutline｜总纲/角色弧.md】')
    // 2) 本章所属卷纲：按卷名取同名条目，不牵连其它卷
    expect(prompt).toContain('【volumeOutline｜卷纲/卷1.md】')
    expect(prompt).not.toContain('卷纲/卷2/v2.md')
    // 3) 本章章纲：同 stem 同卷子目录
    expect(prompt).toContain('【chapterOutline｜章纲/卷1/0002-转折.md】')
    expect(prompt).not.toContain('0009-其它.md')
    // 4) 前后两章：章号严格大于 / 严格小于本章的最近已写章（0010 而非 0003，章号空洞按最近已写章取）
    expect(prompt).toContain('【bodyNeighbors｜正文/卷1/0001-开端.txt】')
    expect(prompt).toContain('【bodyNeighbors｜正文/卷1/0010-收束.txt】\n')
    // 非文本与幽灵条目不构成章节
    expect(prompt).not.toContain('封面.png')
    expect(prompt).not.toContain('ghost')
  })

  it('章纲/总纲的 .mind/.tl 形态照常注入（与工作流同一大纲扩展名表）', async () => {
    const anchor = '正文/0002-转折.txt'
    stubReaddir({
      '总纲': [fileEnt('主线.tl')],
      '章纲': [fileEnt('0002-转折.mind'), fileEnt('0009-草稿.txt')],
      '正文': [fileEnt('0001-开端.txt'), fileEnt('0002-转折.txt')],
    })
    stubReadFile([{ includes: anchor, result: 'CHAPTER2' }])
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: anchor })
    // 大纲三目录走大纲扩展名表（dir-listing.listOutlineFiles）：.mind 章纲、.tl 总纲与 .md 同权；
    // 旧实现用文本口径（contextTextFilePattern）枚举，.mind/.tl 章纲会在 GUI 车道被当成「缺章纲」
    // 而工作流车道（工作流节点输入）照常注入——同一产物两条车道两个答案
    expect(prompt).toContain('【mainOutline｜总纲/主线.tl】')
    expect(prompt).toContain('【chapterOutline｜章纲/0002-转折.mind】')
    // 章纲目录下的非大纲文件不注入（章纲口径只认 .md/.mind/.tl）
    expect(prompt).not.toContain('0009-草稿.txt')
    // 正文仍走文本口径（.txt），前后章照常推导
    expect(prompt).toContain('【bodyNeighbors｜正文/0001-开端.txt】')
  })

  it('不扫描世界观/角色设计/资料库（材料恰好四件）', async () => {
    stubReaddir({
      '设计/世界观': [fileEnt('w.md')],
      '设计/角色设计': [fileEnt('c.json')],
      '资料库': [dirEnt('writings')],
      '正文': [fileEnt('0001-开端.txt')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    expect(prompt).not.toContain('设计/世界观/w.md')
    expect(prompt).not.toContain('设计/角色设计/c.json')
    expect(prompt).not.toContain('资料库')
    expect(mockReaddir.mock.calls.some(c => String(c[0]).includes('世界观'))).toBe(false)
  })

  it('无卷形态不推导卷纲：卷纲目录不被读取', async () => {
    stubReaddir({
      '卷纲': [fileEnt('卷1.md')],
      '正文': [fileEnt('0001-开端.txt')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    expect(prompt).not.toContain('volumeOutline')
    expect(mockReaddir.mock.calls.some(c => String(c[0]).includes('卷纲'))).toBe(false)
  })

  it('首章无前章：该侧缺省，其余三件照常（前后取严格小于/大于，锚点自身不入前后件）', async () => {
    stubReaddir({
      '总纲': [fileEnt('主线.md')],
      '正文': [fileEnt('0001-开端.txt'), fileEnt('0002-承接.txt')],
      '章纲': [fileEnt('0001-开端.md')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    expect(prompt).toContain('【bodyNeighbors｜正文/0002-承接.txt】')
    expect(prompt).not.toContain('【bodyNeighbors｜正文/0001-开端.txt】')
    expect(prompt).toContain('【mainOutline｜总纲/主线.md】')
    expect(prompt).toContain('【chapterOutline｜章纲/0001-开端.md】')
  })

  it('缺省检测留痕：四件各自的推导结果与落空原因写入日志', async () => {
    stubReaddir({ '正文': [fileEnt('0001-开端.txt')] })
    await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    const logged = vi.mocked(writeLog).mock.calls.map(call => String(call[2]))
    const trace = logged.find(text => text.includes('writing_context_planned'))
    expect(trace).toBeDefined()
    expect(trace).toContain('chapter=1')
    expect(trace).toContain('mainOutline[0]')
    expect(trace).toContain('缺省：总纲/ 不存在或为空')
    expect(trace).toContain('不适用：本章无卷子目录')
  })

  it('非正文锚点（文件名解析不出章号）：总纲与创作宪章照常，章纲与前后两章不推导', async () => {
    stubReaddir({ '总纲': [fileEnt('主线.md')], '正文': [fileEnt('正文.txt')] })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/正文.txt' })
    // 完整总纲是 总纲/ 下的全部文件，与锚点无关（§5.2），成篇稿形态下仍注入
    expect(prompt).toContain('【mainOutline｜总纲/主线.md】')
    // 章纲与前后两章都锚在章号上，解析不出章号的文件不是章节
    expect(prompt).not.toContain('chapterOutline｜')
    expect(prompt).not.toContain('bodyNeighbors｜')
    expect(prompt).toContain('【charter｜')
  })

  it('写作上下文按代理收敛：只有 general/writer 在正文锚点上注入四件与创作宪章', async () => {
    stubReaddir({
      '总纲': [fileEnt('主线.md')],
      '卷纲': [fileEnt('卷1.md')],
      '章纲': [dirEnt('卷1')],
      '章纲/卷1': [fileEnt('0001-开端.md')],
      '正文': [dirEnt('卷1')],
      '正文/卷1': [fileEnt('0001-开端.txt'), fileEnt('0002-承接.txt')],
    })
    const anchor = `${C().dirNames.mainText}/卷1/0001-开端${C().dirNames.bodyFileExt}`
    for (const agentId of [WRITER, GENERAL]) {
      const prompt = await promptOf({ agentId, text: 'go', sourcePath: anchor })
      expect(prompt, `${agentId} 应注入总纲`).toContain('【mainOutline｜')
      expect(prompt, `${agentId} 应注入卷纲`).toContain('【volumeOutline｜')
      expect(prompt, `${agentId} 应注入章纲`).toContain('【chapterOutline｜')
      expect(prompt, `${agentId} 应注入前后章`).toContain('【bodyNeighbors｜')
      expect(prompt, `${agentId} 应注入创作宪章`).toContain('【charter｜')
    }
    for (const agentId of [CHARACTER, WORLDVIEW, 'novel-research' as AgentId, 'novel-publish' as AgentId]) {
      const prompt = await promptOf({ agentId, text: 'go', sourcePath: anchor })
      expect(prompt, `${agentId} 不应注入写作上下文`).not.toContain('【mainOutline｜')
      expect(prompt, `${agentId} 不应注入写作上下文`).not.toContain('【chapterOutline｜')
      expect(prompt, `${agentId} 不应注入写作上下文`).not.toContain('【bodyNeighbors｜')
      expect(prompt, `${agentId} 不应注入创作宪章`).not.toContain('【charter｜')
    }
  })

  it('非正文锚点不注入总纲四件，但创作宪章恒注入（开着设定说「接着写」也要有语言基线）', async () => {
    stubReaddir({
      '总纲': [fileEnt('主线.md')],
      '设计/世界观': [fileEnt('核心设定.md')],
      '正文': [fileEnt('0001-开端.txt')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '设计/世界观/核心设定.md' })
    expect(prompt).not.toContain('【mainOutline｜')
    expect(prompt).not.toContain('【chapterOutline｜')
    expect(prompt).not.toContain('【bodyNeighbors｜')
    expect(prompt).toContain('【charter｜')
  })

  it('读取竞态（读盘失败）的文件跳过注入，不产出空块', async () => {
    stubReaddir({
      '总纲': [fileEnt('ok.md'), fileEnt('gone.md')],
      '正文': [fileEnt('0001-开端.txt')],
    })
    stubReadFile([
      { includes: 'gone.md', result: new Error('EACCES') },
      { includes: 'ok.md', result: 'OKCTX' },
    ])
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    expect(prompt).toContain('【mainOutline｜总纲/ok.md】\nOKCTX')
    expect(prompt).not.toContain('gone.md')
  })

  it('win32 大小写等价路径在上下文文本中去重（contextPathKey 折叠口径）', async () => {
    stubReaddir({
      '总纲': [fileEnt('A.md'), fileEnt('a.md')],
      '正文': [fileEnt('0001-开端.txt')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    const chunkCount = (prompt.match(/【mainOutline｜/g) ?? []).length
    // win32 下 contextPathKey 小写折叠 → 两键合一仅注入一次；POSIX 区分大小写 → 各注入一次
    expect(chunkCount).toBe(process.platform === 'win32' ? 1 : 2)
  })

  it('全局助手挂载：文件内容随上下文注入，非文本/缺失条目忽略，文件夹只给路径，AGENTS.md 去重', async () => {
    stubReadFile([
      { includes: '素材/ref.md', result: 'REF' },
      { includes: '素材/gone.md', result: new Error('EACCES') },
    ])
    // 挂载路径形态：文本文件 / 非文本文件 / 不可读文件 / 目录 / 缺失（无路由即 ENOENT）
    stubGrantFs([
      { includes: '素材/ref.md' },
      { includes: '素材/图.png' },
      { includes: '素材/gone.md' },
      { includes: '素材/参考稿', directory: true },
      { includes: 'AGENTS.md' },
    ])
    try {
      const prompt = await promptOf({
        agentId: WRITER, text: 'go',
        userContextFiles: ['素材/ref.md', '素材/图.png', '素材/gone.md', '素材/参考稿', '素材/已删.md', 'AGENTS.md'],
      }, C().globalAssistant.sessionId)
      expect(prompt).toContain('【用户选择｜素材/ref.md】\nREF')
      // 非文本文件不进上下文注入（模型自行 read），缺失条目静默丢弃
      expect(prompt).not.toContain('图.png')
      expect(prompt).not.toContain('gone.md')
      expect(prompt).not.toContain('已删.md')
      // 目录挂载只给路径与按需读取提示，内层文件不预注入
      expect(prompt).toContain('【用户选择的文件夹｜素材/参考稿】')
      expect(prompt).not.toContain('【用户选择｜素材/参考稿】')
      // AGENTS.md 由工作空间指令基线承担，不作为用户挂载重复注入
      expect(prompt).not.toContain('【用户选择｜AGENTS.md')
    } finally {
      vi.restoreAllMocks()
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'log').mockImplementation(() => {})
    }
  })

  it('collectWriterContext 契约形态容错：内容 Map 缺失的文件跳过注入', async () => {
    // 防御分支按声明契约注入（返回类型将 files/fileContents 标注为名义独立）：
    // 真实实现两者恒配对，此臂仅在契约被上游破坏时兜底，故以私有方法桩驱动
    const target = manager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    vi.spyOn(target, 'collectWriterContext').mockResolvedValue({
      files: [
        { path: 'p1.md', category: 'c1' },
        { path: 'p2.md', category: 'c2' },
      ],
      fileContents: new Map([['p1.md', 'P1']]),
      truncated: false,
    })
    let promptText = ''
    captureSession(() => {
      const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
      const original = session.prompt
      session.prompt = vi.fn(async (prompt: string) => {
        promptText = prompt
        return original(prompt)
      })
      return session
    })
    const { taskId } = acceptedChat(await manager.chat('novel1', { agentId: WRITER, text: 'go' }))
    await waitForDone(wm, taskId)
    expect(promptText).toContain('【c1｜p1.md】\nP1')
    expect(promptText).not.toContain('p2.md')
  })

  it('材料四件不按体量裁剪：总纲 12 份全部注入，且不发任何上下文类帧', async () => {
    stubReaddir({
      '总纲': Array.from({ length: 12 }, (_, i) => fileEnt(`big-${i}.md`)),
      '正文': [fileEnt('0001-开端.txt')],
    })
    const prompt = await promptOf({ agentId: WRITER, text: 'go', sourcePath: '正文/0001-开端.txt' })
    for (let i = 0; i < 12; i++) expect(prompt).toContain(`【mainOutline｜总纲/big-${i}.md】`)
    // 溢出帧与用量帧都不发（材料层无预算、无统计）
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_CONTEXT_USAGE)).toEqual([])
  })
})

// ============================================================
// 11. 版本查询入口
// ============================================================
describe('版本查询入口', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('窗口未打开时版本查询拒绝（运行时按需加载，守卫以 rejection 返回）', async () => {
    wm.getNovelCwd.mockReturnValue(null)
    await expect(manager.listVersions('novel1')).rejects.toThrow('小说窗口未打开')
    await expect(manager.getVersionDiff('novel1', 'v1')).rejects.toThrow('小说窗口未打开')
  })

  it('版本查询委托版本仓库', async () => {
    history.listVersions.mockReturnValue([{ versionId: 'v1' }])
    history.getVersionDiff.mockReturnValue({ before: 'a', after: 'b' })
    await expect(manager.listVersions('novel1', { filePath: '正文/a.txt' })).resolves.toEqual([{ versionId: 'v1' }])
    expect(history.listVersions).toHaveBeenCalledWith({ filePath: '正文/a.txt' })
    await expect(manager.getVersionDiff('novel1', 'v1')).resolves.toEqual({ before: 'a', after: 'b' })
    expect(history.getVersionDiff).toHaveBeenCalledWith('v1')
  })
})

// ============================================================
// chat 临时模型覆盖：modelId → createDshSession modelOverride，
// 同一会话换模型续聊时 persistentId 不变（历史经 resume 延续）
// ============================================================
describe('chat 临时模型覆盖', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('modelId 透传为 modelOverride', async () => {
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello', sessionId: 'panel-1', modelId: 'moonshot:kimi' })
    expect(lastSessionOptions!.modelOverride).toBe('moonshot:kimi')
    expect(lastSessionOptions!.persistentId).toBe('inkmind:novel1::panel-1')
  })

  it('缺省 modelId 时不携带 modelOverride（走生效绑定逻辑）', async () => {
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello', sessionId: 'panel-1' })
    expect('modelOverride' in lastSessionOptions!).toBe(false)
  })

  it('同一会话先默认模型后覆盖模型：两轮 persistentId 相同（换模型续聊历史不断）', async () => {
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'Q1', sessionId: 'panel-1' })
    const firstOptions = lastSessionOptions!
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'Q2', sessionId: 'panel-1', modelId: 'moonshot:kimi' })
    expect('modelOverride' in firstOptions).toBe(false)
    expect(lastSessionOptions!.modelOverride).toBe('moonshot:kimi')
    expect(lastSessionOptions!.persistentId).toBe(firstOptions.persistentId)
  })
})

// ============================================================
// chat 临时思考档位：thinkingLevel → createDshSession thinkingLevel，
// 会话层偏好（三层取值链「会话 > 绑定 > 目录默认」的最高层）
// ============================================================
describe('chat 临时思考档位', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('thinkingLevel 透传为 createDshSession thinkingLevel（会话层不静默丢弃）', async () => {
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello', sessionId: 'panel-1', thinkingLevel: 'high' })
    expect(lastSessionOptions!.thinkingLevel).toBe('high')
  })

  it('缺省 thinkingLevel 时不携带该键（走绑定级与目录默认档）', async () => {
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hello', sessionId: 'panel-1' })
    expect('thinkingLevel' in lastSessionOptions!).toBe(false)
  })
})

// ============================================================
// 命令面代理解析 / 技能注入 / 防线二门禁 / 销毁容错（补边）
// ============================================================
describe('resolveSessionAgent 命令面代理解析', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('会话键登记映射优先，未登记会话回退当前代理，无状态回退通用代理', async () => {
    expect(manager.resolveSessionAgent('ghost', 's1')).toBe(C().agents.novelGeneralId)
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hi', sessionId: 'panel-1' })
    expect(manager.resolveSessionAgent('novel1', 'panel-1')).toBe(WRITER)
    expect(manager.resolveSessionAgent('novel1', '未登记会话')).toBe(WRITER)
  })
})

describe('斜杠技能：主进程零注入（官方 dsh-tool-skill 手势注入）', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  /** 跑完一轮对话并返回注入模型的完整 prompt */
  async function runChatCapturingPrompt(data: Parameters<SessionManager['chat']>[1]): Promise<string> {
    let promptText = ''
    captureSession(() => {
      const session = makeDshSession({ events: [{ type: 'text_delta', delta: 'ok' }] })
      const original = session.prompt
      session.prompt = vi.fn(async (prompt: string) => {
        promptText = prompt
        return original(prompt)
      })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', data)
    await waitForDone(wm, taskId)
    return promptText
  }

  it('带斜杠手势的一轮：系统层无技能块，手势逐字进入用户消息（官方监听器的注入前提）', async () => {
    mockResolveSkillsForAgent.mockResolvedValue([
      { id: 'de-ai-flavor', name: '去AI味', instruction: '消除模型腔' },
      { id: 'ghost', name: '幽灵', instruction: '越权正文' },
    ])
    const prompt = await runChatCapturingPrompt({ agentId: WRITER, text: '/de-ai-flavor 第三章' })
    // 产品侧不再拼装技能块：正文注入归官方手势监听器（<skill_content> 形态、绑定门控在内）
    expect(personaText(lastSessionOptions)).not.toContain('【技能｜')
    expect(personaText(lastSessionOptions)).not.toContain('消除模型腔')
    expect(prompt).toContain('/de-ai-flavor 第三章')
    // 绑定查询不是会话层职责：技能可见性由注册表 provider 按身份裁决
    expect(mockResolveSkillsForAgent).not.toHaveBeenCalled()
  })

  it('普通对话：用户消息逐字透传，不掺入任何技能痕迹', async () => {
    const prompt = await runChatCapturingPrompt({ agentId: WRITER, text: '第三章讲了什么' })
    expect(prompt).toContain('第三章讲了什么')
    expect(prompt).not.toContain('【技能｜')
    expect(personaText(lastSessionOptions)).not.toContain('<skill_content')
  })
})

describe('会话销毁失败容错', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('浮窗对话轮 dispose 失败仅留痕，终态照常转发', async () => {
    const session = makeDshSession({ finalText: 'ok' })
    session.dispose.mockRejectedValueOnce(new Error('句柄已释放'))
    captureSession(() => session)
    // 浮窗会话不提供 fork 回退：任务收尾即 dispose；dispose 失败只留痕不吞终态
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: 'hello',
      floating: true,
      sessionId: `${C().paths.floatingSessionPrefix}正文/第一章.txt:test-uuid`,
    })
    await waitForDone(wm, taskId)
    expectLogged(warnSpy, '会话 dispose 失败')
  })
})

describe('幽灵 state 与中止回调同步抛错', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('窗口关闭期迟到的轮换被拒绝；窗口恢复后销毁历史按实时 cwd 定位产物', async () => {
    // 迟到的轮换 IPC 不得经 getOrCreateState 重建幽灵 state 永久滞留（与 abort/discardSessions
    // 同口径）：窗口已关且 state 已销毁时直接拒绝，state 表不残留无 cwd 的半成品
    wm.getNovelCwd.mockReturnValue(null)
    await expect(manager.newSession('novel1')).rejects.toThrow('小说窗口未打开')
    expect(sessionState(manager, 'novel1')).toBeUndefined()
    // 窗口恢复：销毁历史不依赖内存登记（此时仍为空），按窗口实时 cwd 定位磁盘产物
    wm.getNovelCwd.mockReturnValue('/fake/cwd')
    expect(await manager.discardSessions('novel1', ['s1'])).toEqual({ discarded: ['s1'] })
    expect(prunedIds()).toEqual(['inkmind:novel1::s1'])
  })

  it('中止回调同步抛错：就地捕获留痕，循环其余任务不受影响', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({
        promptImpl: () => promptGate.promise,
        abortImpl: () => { throw new Error('cancel failed') },
      })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hello' })
    await vi.waitFor(() => {
      expect(session?.prompt).toHaveBeenCalled()
    }, { timeout: 5000 })
    expect(await manager.abort('novel1', taskId)).toEqual({ aborted: true, taskIds: [taskId] })
    expectLogged(warnSpy, '中止会话回调失败')
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })
})

// ============================================================
// 门禁补边：追问队列的失败回滚与轮次归属、上下文树扫描失败降级、基线读取故障上抛、
// preflight 写作任务的目标判定、state 的 cwd 准入
// ============================================================
/** 真实临时目录（围栏与小说记录真源要求根真实存在）：逐条登记并在用例后清理 */
const realRoots: string[] = []
afterEach(async () => {
  while (realRoots.length > 0) {
    const dir = realRoots.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('追问队列补边', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('官方 inbox 投递抛错：回滚该条台账并按中文错误回绝（不留下幽灵条目）', async () => {
    const promptGate = deferred<unknown>()
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: () => promptGate.promise })
      session.steer.mockImplementation(() => { throw new Error('驱动器已收口') })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    // 等驱动器就绪（存活会话已登记），否则插话只会入账待补投、不会走到 inbox 投递
    await vi.waitFor(() => expect(session!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    // 投递失败必须回滚台账：否则该条永远占着待送达深度且永远不会消费
    await expect(manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' }))
      .rejects.toThrow('待送达消息投递失败：驱动器已收口')
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('排队消息被认领：切到条目任务 id，turn_end 即定格该轮气泡', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    // 排队经官方 inbox 的 next-turn 边界排给同一驱动器
    await vi.waitFor(() => expect(session!.followup).toHaveBeenCalledWith('second'), { timeout: 5000 })
    // 驱动侧认领：本轮归属切到条目 id，并通知渲染层物化气泡（asTurn）
    emit!({ type: 'pending_claimed', messageId: 'dsh-followup-second', turn: 2 } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_PENDING_DELIVERED, expect.objectContaining({ pendingId, asTurn: true, taskId: pendingId }))
    emit!({ type: 'text_delta', delta: '第二轮正文' } as DshSessionEvent)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_TEXT_DELTA).some(p => p.taskId === pendingId && p.delta === '第二轮正文')).toBe(true)
    // 该轮收尾即向渲染层投递 DONE 定格气泡（finishReason 固定 stop，不带宿主轮 diff）
    emit!({ type: 'turn_end', turn: 2, reason: 'completed' } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining({ taskId: pendingId, finishReason: 'stop' }))
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('排队认领先于 turn_start：turn_start 不覆盖条目归属（气泡仍能收到终态帧）', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(session!.followup).toHaveBeenCalledWith('second'), { timeout: 5000 })
    // 官方事件序不保证先 turn_start：认领已把本轮接管给条目时，随后的 turn_start 不得改回宿主任务
    emit!({ type: 'pending_claimed', messageId: 'dsh-followup-second', turn: 2 } as DshSessionEvent)
    emit!({ type: 'turn_start', turn: 2 } as DshSessionEvent)
    emit!({ type: 'text_delta', delta: '第二轮正文' } as DshSessionEvent)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_TEXT_DELTA).some(p => p.taskId === pendingId && p.delta === '第二轮正文')).toBe(true)
    emit!({ type: 'turn_end', turn: 2, reason: 'completed' } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining({ taskId: pendingId, finishReason: 'stop' }))
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('排队轮被 max-tokens 截断：该轮 DONE 携带 truncated 标记（与宿主轮同口径，不报「已正常完成」）', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(session!.followup).toHaveBeenCalledWith('second'), { timeout: 5000 })
    emit!({ type: 'pending_claimed', messageId: 'dsh-followup-second', turn: 2 } as DshSessionEvent)
    emit!({ type: 'text_delta', delta: '写到一半被截断' } as DshSessionEvent)
    emit!({ type: 'turn_end', turn: 2, reason: 'max-tokens' } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining({ taskId: pendingId, finishReason: 'stop', truncated: true }))
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('排队轮失败：按该轮收尾原因转 AGENT_ERROR（不伪装成正常完成）', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(session!.followup).toHaveBeenCalledWith('second'), { timeout: 5000 })
    emit!({ type: 'pending_claimed', messageId: 'dsh-followup-second', turn: 2 } as DshSessionEvent)
    emit!({ type: 'turn_end', turn: 2, reason: 'error' } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_ERROR, expect.objectContaining({
      taskId: pendingId,
      error: '模型运行出错，未产生回复：请重试或检查供应商配置',
    }))
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('插话被认领：并入当前轮（不新起气泡），仅通知渲染层清待插入徽标', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(session!.steer).toHaveBeenCalledWith('second'), { timeout: 5000 })
    emit!({ type: 'pending_claimed', messageId: 'dsh-steer-second', turn: 1 } as DshSessionEvent)
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_PENDING_DELIVERED, expect.objectContaining({ pendingId, asTurn: false, text: 'second' }))
    emit!({ type: 'text_delta', delta: '纠偏后继续' } as DshSessionEvent)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_TEXT_DELTA).some(p => p.taskId === taskId && p.delta === '纠偏后继续')).toBe(true)
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })
})

describe('state 的 cwd 准入', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('建态入口都带 cwd：无 cwd 的首轮换被拒绝，正常建态后 cwd 即刻在场', async () => {
    // 幽灵防御：窗口未开且无内存登记的轮换直接拒绝（不建无 cwd 半成品 state）
    wm.getNovelCwd.mockReturnValue(null as unknown as string)
    await expect(manager.newSession('novel1')).rejects.toThrow('小说窗口未打开')
    expect(sessionState(manager, 'novel1')).toBeUndefined()
    // 窗口开着时首次轮换照常建态，cwd 即刻在场（不再有「先建幽灵、后续补齐」的两段式）
    wm.getNovelCwd.mockReturnValue('/fake/cwd')
    await manager.newSession('novel1')
    expect(sessionState(manager, 'novel1')?.cwd).toBe('/fake/cwd')
    captureSession(() => makeDshSession({ finalText: '完成' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hi' })
    expect(sessionState(manager, 'novel1')?.cwd).toBe('/fake/cwd')
  })
})

describe('目标路径围栏拒绝', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('真实 cwd 下 realpath 指向根外：按「目标路径越出当前工作空间」拒绝（不放行词法形态）', async () => {
    // 词法相对路径合法但 realpath 逃出根（工作区内的链接指到根外）：必须拒绝而不是照词法放行
    const realRoot = await mkdtemp(join(tmpdir(), 'inkmind-sm-fence-'))
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-sm-outside-'))
    realRoots.push(realRoot, outside)
    await writeFile(join(outside, 'secret.md'), '根外内容', 'utf-8')
    try {
      await symlink(outside, join(realRoot, C().dirNames.mainText), 'junction')
    } catch {
      return
    }
    wm.getNovelCwd.mockReturnValue(realRoot)
    // cwd 真实存在 → 不走「仅测试替身」豁免，必须走真实围栏并拒绝
    await expect(manager.chat('novel1', {
      agentId: WRITER,
      text: '读',
      sourcePath: `${C().dirNames.mainText}/secret.md`,
    })).rejects.toThrow('目标路径越出当前工作空间或包含不安全链接')
  })
})


describe('上下文收集降级', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('真实 cwd 下目录围栏不可解析：四件材料清单双双降级，正文轮照常收口', async () => {
    // 真实空目录作 cwd：正文/ 总纲/ 等目录都不存在 → validatePath 的 realpath 围栏必然抛错。
    // 两条兜底（材料文件清单、卷纲条目清单）各自按「本清单跳过」降级，不把整轮写作带崩。
    const realCwd = await mkdtemp(join(tmpdir(), 'inkmind-sm-ctx-'))
    realRoots.push(realCwd)
    wm.getNovelCwd.mockReturnValue(realCwd)
    // 能力矩阵读范围取 '*'（放行全部目录）：保证 addTree 不被目录级剪枝提前短路，
    // 从而真正走到 validatePath 的 realpath 围栏上
    captureSession(() => makeDshSession({ finalText: '完成' }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '续写',
      sourcePath: `${C().dirNames.mainText}/0001-开篇${C().dirNames.bodyFileExt}`,
    })
    await waitForDone(wm, taskId)
    // 上下文全部缺席但主链不受影响：会话照常创建并收口
    expect(mockCreateDshSession).toHaveBeenCalled()
  })

  it('真实 cwd 下目录链接指向根外：四件材料清单双双降级并留痕，正文轮照常收口', async () => {
    // 围栏只在「realpath 逃出工作空间根」时才抛错（不存在目录会回退最近存在祖先，不抛）。
    // 工作区内的 总纲/ 章纲/ 与 正文/ 目录是指向根外的 junction：validatePath 的 realpath 围栏必然拒绝，
    // 两条兜底（材料文件清单、卷纲条目清单）各自按「本清单跳过」降级，不把整轮写作带崩。
    const realCwd = await mkdtemp(join(tmpdir(), 'inkmind-sm-ctxlink-'))
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-sm-ctxout-'))
    realRoots.push(realCwd, outside)
    try {
      await symlink(outside, join(realCwd, C().dirNames.mainOutline), 'junction')
      await symlink(outside, join(realCwd, C().dirNames.mainText), 'junction')
    } catch {
      // 环境不允许建 junction：无法制造 realpath 逃逸形态，直接跳过
      return
    }
    wm.getNovelCwd.mockReturnValue(realCwd)
    // 正面路径会先被写入基线围栏拒绝（正文/ 是指向根外的链接），故直接驱动写作上下文收集器，
    // 验证两条目录清单的降级留痕；chat 主链另以无锚点请求验证照常收口。
    const collect = (manager as unknown as {
      collectWriterContext: (cwd: string, sourcePath?: string) => Promise<unknown>
    }).collectWriterContext.bind(manager)
    await collect(realCwd, `${C().dirNames.mainText}/0001-开篇${C().dirNames.bodyFileExt}`)

    // 两条兜底各自留痕：被跳过的清单带具体目录标识（正文走文本口径清单，总纲走大纲口径清单——
    // 大纲三目录自 .mind/.tl 章纲对齐修复起改用 listOutlineFiles，降级标签相应为 outline_file_list_skipped）
    const warns = vi.mocked(writeLog).mock.calls
      .filter(call => call[0] === 'warn')
      .map(call => String(call[2]))
    expect(warns.some(line => line.includes(`outline_file_list_skipped dir=${C().dirNames.mainOutline}`))).toBe(true)
    expect(warns.some(line => line.includes(`context_file_list_skipped dir=${C().dirNames.mainText}`))).toBe(true)

    captureSession(() => makeDshSession({ finalText: '完成' }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '续写' })
    await waitForDone(wm, taskId)
    // 降级不抛错也不阻断：会话照常创建并收口，上下文为空
    expect(mockCreateDshSession).toHaveBeenCalled()
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' }))
  })

  it('卷纲条目清单读取失败：该件按缺省留痕降级，同轮其余三件与主链不受影响', async () => {
    // 锚点带卷子目录（有卷形态）→ 卷纲条目清单才会被读取；该目录 readdir 故障
    // （EACCES 形态，非目录不存在）→ 按「本清单跳过」降级为缺省，不把整轮写作带崩。
    stubReaddir({
      [C().dirNames.mainOutline]: [fileEnt('主线.md')],
      [C().dirNames.volumeOutline]: new Error('卷纲目录不可读'),
      [C().dirNames.chapterOutline]: [fileEnt(`${C().chapterLayout.numberDigits}-开篇${C().dirNames.defaultFileExt}`.padStart(C().chapterLayout.numberDigits + 2, '0'))],
      [C().dirNames.mainText]: [fileEnt('0002-承接.txt')],
    })
    stubReadFile([
      { includes: `${C().dirNames.mainText}/卷1/0001-开篇${C().dirNames.bodyFileExt}`, result: 'CHAPTER1' },
    ])
    captureSession(() => makeDshSession({ finalText: '完成' }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '续写',
      sourcePath: `${C().dirNames.mainText}/卷1/0001-开篇${C().dirNames.bodyFileExt}`,
    })
    await waitForDone(wm, taskId)

    // 卷纲条目清单的兜底留痕带具体目录标识；材料文件清单（总纲/）另走自己的通道，不受牵连
    const warns = vi.mocked(writeLog).mock.calls
      .filter(call => call[0] === 'warn')
      .map(call => String(call[2]))
    expect(warns.some(line => line.includes(`context_entry_list_skipped dir=${C().dirNames.volumeOutline}`))).toBe(true)
    // 降级不抛错也不阻断：会话照常创建并收口
    expect(mockCreateDshSession).toHaveBeenCalled()
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_DONE, expect.objectContaining({ taskId, finishReason: 'stop' }))
    // 缺省检测留痕写明卷纲落空原因（条目清单为空 → 同名条目查不到）
    const trace = vi.mocked(writeLog).mock.calls.map(call => String(call[2])).find(line => line.includes('writing_context_planned'))
    expect(trace).toContain('volumeOutline[0]')
  })
})

describe('临时读取授权创建失败', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('授权载荷形态非法导致建授权对象抛错：释放任务互斥占位并把错误上抛（后续同会话可再发）', async () => {
    // selection 直达 IPC 载荷（TaskReadGrant 构造体直接读 entries）；entries 非数组时构造抛错，
    // chat 入口必须先释放 activeTaskIds/taskControllers/taskHistoryKeys 再上抛，
    // 否则该小说会话会被「已有任务运行中」永久锁死
    wm.getNovelCwd.mockReturnValue('/fake/cwd-select')
    captureSession(() => makeDshSession({ finalText: '完成' }))
    const malformed = { novelId: 'novel1', cwd: '/fake/cwd-select', entries: '非法载荷' } as unknown as Parameters<SessionManager['chat']>[1]['selection']

    await expect(manager.chat('novel1', { agentId: WRITER, text: '改写', selection: malformed })).rejects.toThrow(TypeError)

    // 占位已释放：同会话下一轮正常受理并收口（未被互斥拒绝）
    await runChatToDone(wm, manager, { agentId: WRITER, text: '再来一轮' })
  })

  it('建授权失败时身份回滚：会话不被静默切到失败请求的代理', async () => {
    wm.getNovelCwd.mockReturnValue('/fake/cwd-select')
    captureSession(() => makeDshSession({ finalText: '完成' }))
    const general = await runChatToDone(wm, manager, { agentId: C().agents.novelGeneralId, text: '先说话', sessionId: 's-restore' })
    expect(general).toBeTruthy()
    const malformed = { novelId: 'novel1', cwd: '/fake/cwd-select', entries: '非法载荷' } as unknown as Parameters<SessionManager['chat']>[1]['selection']

    await expect(manager.chat('novel1', {
      agentId: WRITER,
      text: '改写',
      sessionId: 's-restore',
      selection: malformed,
    })).rejects.toThrow(TypeError)

    const state = sessionState(manager, 'novel1') as unknown as {
      currentAgent: string | null
      sessionAgents: Map<string, string>
    }
    expect(state.currentAgent).toBe(C().agents.novelGeneralId)
    expect(state.sessionAgents.get('s-restore')).toBe(C().agents.novelGeneralId)
  })
})

describe('直写基线读取故障', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('基线文件读取报非 ENOENT 故障：原样上抛（不得伪装成「文件不存在」触发覆写）', async () => {
    const targetPath = `${C().dirNames.mainText}/003-基线${C().dirNames.bodyFileExt}`
    // 直写前先读基线；ENOTDIR 等故障必须上抛（伪装成缺失会静默覆盖既有内容）
    stubReadFile([{ includes: targetPath, result: Object.assign(new Error('父级不是目录'), { code: 'ENOTDIR' }) }])
    let captured: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        captured = await options.onWrite!({
          relPath: targetPath, content: '新内容', agentId: WRITER, taskId: options.scope!.taskId,
        }).catch((e: unknown) => e)
        return { text: '写了', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入' })
    await waitForDone(wm, taskId)
    expect((captured as Error).message).toBe('父级不是目录')
    // 读不到基线就不许覆写：版本仓库一次都没被调用
    expect(history.write).not.toHaveBeenCalled()
  })

  it('同一目标连续两次直写：前一次失败不阻断后一次（串行队列两侧都继续）', async () => {
    const targetPath = `${C().dirNames.mainText}/004-串行${C().dirNames.bodyFileExt}`
    let readCount = 0
    stubReadFile([{
      includes: targetPath,
      // 第 1 次是 chat 入口的基线快照（须放行），第 2 次是首次直写的基线校验（注入故障）
      result: (() => (++readCount === 2 ? Object.assign(new Error('首次读取失败'), { code: 'EIO' }) : '基线内容')) as () => string | Promise<string>,
    }])
    let firstErr: unknown
    let secondOut: unknown
    captureSession(options => makeDshSession({
      promptImpl: async () => {
        const call = options.onWrite!({ relPath: targetPath, content: '第一版', agentId: WRITER, taskId: options.scope!.taskId })
        firstErr = await call.catch((e: unknown) => e)
        secondOut = await options.onWrite!({ relPath: targetPath, content: '第二版', agentId: WRITER, taskId: options.scope!.taskId })
        return { text: '写了', interrupted: false }
      },
    }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '写入', sourcePath: targetPath })
    await waitForDone(wm, taskId)
    // 同目标写入串行：前一次失败照常回传，后一次仍真正执行（不被前一次失败吞掉）
    expect((firstErr as Error).message).toBe('首次读取失败')
    expect(secondOut).toEqual({ filePath: targetPath })
    // 读盘次序：① 任务开始登记 sourcePath 的基线快照 ② 首次直写的基线校验（注入故障）
    // ③ 第二次直写的基线校验 ④ 写成功后回填基线的落盘回读（观察台账取实际落盘内容）
    expect(readCount).toBe(4)
  })
})

describe('preflight 写作任务目标判定', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('generate 动作的 batch 目标落在章纲目录：按写作任务进入 preflight 门禁', async () => {
    const outlinePath = `${C().dirNames.chapterOutline}/003-章纲${C().dirNames.bodyFileExt}`
    let options: SessionOptions | undefined
    captureSession(o => { options = o; return makeDshSession({ finalText: '完成' }) })
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER,
      text: '按章纲批量生成',
      actionType: 'generate',
      batchTargets: [{ path: outlinePath }],
    })
    await waitForDone(wm, taskId)
    // 章纲目标既命中 outlineTarget 也命中写作任务判定：门禁链完整跑完并起会话
    expect(options).toBeDefined()
    expect(mockCreateDshSession).toHaveBeenCalled()
  })
})
// ============================================================
// 门禁补边二：目标路径载荷形态拒绝、目录映射的作用域过滤、会话销毁空清单、
// 追问补投的跨宿主轮跳过、基线读取非 ENOENT 故障、两条上下文注入的成功路径
// ============================================================
type ChatData = Parameters<SessionManager['chat']>[1]

/** 绕过载荷静态类型构造非法形态（被测入口按运行时形状拒绝） */
function malformedChat(data: Record<string, unknown>): ChatData {
  return data as unknown as ChatData
}

/** writeLog 的 error 留痕文本（破坏性失败与故障上抛的唯一可观测出口） */
function errorTraces(): string[] {
  return vi.mocked(writeLog).mock.calls
    .filter(call => call[0] === 'error')
    .map(call => String(call[2]))
}

describe('目标路径载荷形态拒绝', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('sourcePath 含上溯段：warn 留痕并同步拒绝（不建任务、不留状态）', async () => {
    await expect(manager.chat('novel1', { agentId: WRITER, text: '越界', sourcePath: '../越界.md' }))
      .rejects.toThrow('sourcePath 必须是工作空间内的相对路径')
    // 批量目标同一守卫：条目标签带下标，越界值原样进留痕
    await expect(manager.chat('novel1', malformedChat({
      agentId: WRITER, text: '批量', batchTargets: [{ path: '../越界.md' }],
    }))).rejects.toThrow('batchTargets[0] 必须是工作空间内的相对路径')
    const warns = vi.mocked(writeLog).mock.calls
      .filter(call => call[0] === 'warn')
      .map(call => String(call[2]))
    expect(warns.some(line => line.includes('chat_target_path_rejected kind=sourcePath reason=unsafe_relative_path value=../越界.md'))).toBe(true)
    expect(warns.some(line => line.includes('chat_target_path_rejected kind=batchTargets[0] reason=unsafe_relative_path value=../越界.md'))).toBe(true)
    // 拒绝发生在建任务之前：既无互斥占位也无会话状态，更不会有流式事件
    expect(sessionState(manager, 'novel1')).toBeUndefined()
    expect(mockCreateDshSession).not.toHaveBeenCalled()
    expect(wm.send).not.toHaveBeenCalled()
  })

  it('batchTargets 非数组：同步拒绝（不得按单项解析）', async () => {
    await expect(manager.chat('novel1', malformedChat({ agentId: WRITER, text: '批量', batchTargets: '正文/a.txt' })))
      .rejects.toThrow('批量目标格式无效')
    expect(sessionState(manager, 'novel1')).toBeUndefined()
  })

  it('batchTargets 元素非对象：同步拒绝（不静默丢弃非法条目）', async () => {
    await expect(manager.chat('novel1', malformedChat({ agentId: WRITER, text: '批量', batchTargets: [null] })))
      .rejects.toThrow('批量目标格式无效')
    await expect(manager.chat('novel1', malformedChat({ agentId: WRITER, text: '批量', batchTargets: ['正文/a.txt'] })))
      .rejects.toThrow('批量目标格式无效')
    expect(mockCreateDshSession).not.toHaveBeenCalled()
  })

  it('拒绝后同一会话仍可正常发起（入口守卫不残留占位）', async () => {
    await expect(manager.chat('novel1', malformedChat({ agentId: WRITER, text: '批量', batchTargets: {} })))
      .rejects.toThrow('批量目标格式无效')
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    await runChatToDone(wm, manager, { agentId: WRITER, text: '正常一轮' })
  })
})

describe('目录映射的作用域过滤', () => {
  let manager: SessionManager

  beforeEach(() => {
    ({ manager } = createTestManager())
  })

  it('列表页作用域代理的映射条目被剔除，小说域条目照常命中', async () => {
    stubReadFile([], {
      'agents/directory-mapping.json': JSON.stringify({
        novel: {
          [C().dirNames.mainText + '/']: 'novel-writer',
          [C().dirNames.mainText + '/卷1/']: 'novel-character',
        },
        screenplay: {},
      }),
      'agents/scope-matrix.json': JSON.stringify({ 'novel-writer': 'list' }),
    })
    // 列表页代理不得被小说窗口的目录自动绑定消费面拉进来（映射条目按作用域剔除）
    await expect(manager.resolveByPath('novel1', C().dirNames.mainText + '/a.txt'))
      .resolves.toEqual({ agentId: null, matchedPrefix: null })
    // 同批次里小说域条目不受影响：过滤是逐条目而非整体回退
    await expect(manager.resolveByPath('novel1', C().dirNames.mainText + '/卷1/c.txt'))
      .resolves.toEqual({ agentId: 'novel-character', matchedPrefix: C().dirNames.mainText + '/卷1/' })
  })
})

describe('会话销毁空清单', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('全空白/空数组零销毁；重复键去重后按单键销毁', async () => {
    await runChatToDone(wm, manager, { agentId: WRITER, text: 'hi', sessionId: 's1' })
    expect(await manager.discardSessions('novel1', [])).toEqual({ discarded: [] })
    expect(await manager.discardSessions('novel1', ['   ', '', '\t'])).toEqual({ discarded: [] })
    expect(mockPrunePersistedSession).not.toHaveBeenCalled()
    expect(prunedPayloads(wm)).toHaveLength(0)
    // 空清单不得误删任何会话登记
    expect(sessionState(manager, 'novel1')!.sessionAgents.get('s1')).toBe('novel-writer')
    expect(await manager.discardSessions('novel1', [' s1 ', 's1'])).toEqual({ discarded: ['s1'] })
    expect(prunedIds()).toEqual(['inkmind:novel1::s1'])
    expect(prunedPayloads(wm)).toEqual([{ novelId: 'novel1', sessionId: 's1', reason: 'history-discard' }])
  })
})

describe('resolveByPath 目标路径守卫', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('词法非法的目标一律同步拒绝，且拒绝发生在目录映射读取之前', async () => {
    stubReadFile([], { 'agents/directory-mapping.json': JSON.stringify({ [C().dirNames.mainText + '/']: 'novel-writer' }) })
    for (const bad of ['../越界.md', '/绝对路径.md', '正文/a.txt\u0000', C().dirNames.mainText + '/a.txt/']) {
      await expect(manager.resolveByPath('novel1', bad)).rejects.toThrow('路径必须是工作空间内的相对路径')
    }
    // 越界路径不得进入目录自动绑定裁决面
    expect(mockReadJson.mock.calls.some(call => String(call[0]).includes('directory-mapping.json'))).toBe(false)
  })

  it('守卫顺序：窗口未打开先于路径合法性裁决', async () => {
    wm.getNovelCwd.mockReturnValue(null)
    await expect(manager.resolveByPath('novel1', '../越界.md')).rejects.toThrow('小说窗口未打开')
  })
})

describe('待送达台账的跨宿主轮续投', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('宿主轮在建会话前失败：其遗留的待送达条目停放，下一轮建会话时按台账补投（不丢消息）', async () => {
    // 代理 persona 装配是建会话前真实存在的 await 点：此窗口内到达的消息先入账等待补投
    const promptGate = deferred<AgentPersonaConfig>()
    mockBuildAgentPersona.mockImplementationOnce(() => promptGate.promise)
    const sessions: MockSession[] = []
    captureSession(() => {
      const created = makeDshSession({ finalText: 'ok' })
      sessions.push(created)
      return created
    })
    const { taskId: ownerTaskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => {
      expect(mockBuildAgentPersona).toHaveBeenCalled()
    }, { timeout: 5000 })
    await expect(manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' }))
      .resolves.toMatchObject({ accepted: true, pending: 'steer' })
    // 宿主轮在会话创建前失败：台账保留条目（停放），不随失败静默丢弃
    promptGate.reject(new Error('代理配置装配失败'))
    await waitForError(wm, '代理配置装配失败')
    // 失败任务从未建会话：条目停放且不自动续跑（异常收尾不连环开任务）
    expect(sessions.length).toBe(0)
    // 互斥已释放：同一会话键可发起新一轮，停放条目按台账补投进新会话的 next-step
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'third', sessionId: 's1' })
    await vi.waitFor(() => {
      expect(sessions.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 5000 })
    await vi.waitFor(() => {
      expect(sessions[0]!.steer).toHaveBeenCalledWith('second')
    }, { timeout: 5000 })
    await waitForDone(wm, taskId)
    expect(ownerTaskId).not.toBe(taskId)
  })
})

describe('直写基线读取非 ENOENT 故障', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('EACCES 故障：error 留痕并原样上抛（不得当成文件不存在而放行覆写）', async () => {
    const targetPath = C().dirNames.mainText + '/006-基线故障' + C().dirNames.bodyFileExt
    stubReadFile([{
      includes: targetPath,
      result: Object.assign(new Error('文件被占用，无读取权限'), { code: 'EACCES' }),
    }])
    captureSession(() => makeDshSession({ finalText: '完成' }))
    await chatN(manager, 'novel1', { agentId: WRITER, text: '改写', sourcePath: targetPath })
    await waitForError(wm, '文件被占用，无读取权限')
    // 读不到基线就不许起会话：直写车道从未装配，绝不落到「文件不存在」的 expectMissing 放行
    expect(mockCreateDshSession).not.toHaveBeenCalled()
    expect(history.write).not.toHaveBeenCalled()
    const traces = errorTraces()
    expect(traces.some(line => line.startsWith('write_baseline_read_failed path=') && line.includes('无读取权限'))).toBe(true)
    expect(traces.some(line => line.includes('chat_run_failed'))).toBe(true)
  })
})

describe('上下文与指令注入的成功路径', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('内容改写 + 选中片段：注入片段改写指令且写回同一 sourcePath', async () => {
    mockIsContentMutationRequest.mockReturnValue(true)
    const sourcePath = C().dirNames.mainText + '/0007-改写' + C().dirNames.bodyFileExt
    captureSession(() => makeDshSession({ finalText: 'ok' }))
    const { taskId } = await chatN(manager, 'novel1', {
      agentId: WRITER, text: '把这段改得更利落', actionType: 'rewrite', sourcePath, selectedText: '原句',
    })
    await waitForDone(wm, taskId)
    // 改写指令并进 persona.prefix（身份段）：随 persona 下发，不经用户消息通道
    const injected = lastSessionOptions!.persona!.prefix
    expect(injected).toContain('这是针对源文件 ' + sourcePath + ' 选中片段的内容改写请求')
    expect(injected).toContain('file_path 必须为 ' + sourcePath)
    // 有选区时不得混入整篇替换那一支的指令
    expect(injected).not.toContain('的内容写入请求。')
  })
})

describe('待送达消息管理（插话/排队双通道）', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  /** 制造「任务运行中 + 一条待送达」前置态，返回宿主任务与条目标识 */
  async function admitPending(delivery: 'steer' | 'queue' | 'after', sessions: MockSession[] = []): Promise<{ taskId: string; pendingId: string; gate: ReturnType<typeof deferred<unknown>> }> {
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1', delivery })
    return { taskId, pendingId: (pending as { taskId: string }).taskId, gate }
  }

  it('提升为插话：运行中把排队消息改投 next-step（移除 next-turn 副本）', async () => {
    const sessions: MockSession[] = []
    const { taskId, pendingId, gate } = await admitPending('queue', sessions)
    await vi.waitFor(() => expect(sessions[0]!.followup).toHaveBeenCalledWith('second'), { timeout: 5000 })

    await expect(manager.updatePending('novel1', pendingId, 'promote')).resolves.toEqual({ ok: true })
    expect(sessions[0]!.removePending).toHaveBeenCalledWith('dsh-followup-second')
    expect(sessions[0]!.steer).toHaveBeenCalledWith('second')

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('改为排队：插话改投 next-turn；撤回：移除副本并推送取消；未知标识按已送达回绝', async () => {
    const sessions: MockSession[] = []
    const { taskId, pendingId, gate } = await admitPending('steer', sessions)
    await vi.waitFor(() => expect(sessions[0]!.steer).toHaveBeenCalledWith('second'), { timeout: 5000 })

    await expect(manager.updatePending('novel1', pendingId, 'demote')).resolves.toEqual({ ok: true })
    expect(sessions[0]!.removePending).toHaveBeenCalledWith('dsh-steer-second')
    expect(sessions[0]!.followup).toHaveBeenCalledWith('second')

    await expect(manager.updatePending('novel1', pendingId, 'cancel')).resolves.toEqual({ ok: true })
    expect(sessions[0]!.removePending).toHaveBeenCalledWith('dsh-followup-second')
    expect(wm.send).toHaveBeenCalledWith(IPC.AGENT_PENDING_CANCELLED, expect.objectContaining({ pendingId, cause: 'user', reason: C().uiMessages.pendingCancelled }))
    await expect(manager.updatePending('novel1', 'missing', 'cancel'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingAlreadyDelivered })

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('改投递失败（已被驱动认领）：按已送达回绝并保持原投递方式', async () => {
    const sessions: MockSession[] = []
    const { taskId, pendingId, gate } = await admitPending('steer', sessions)
    await vi.waitFor(() => expect(sessions[0]!.steer).toHaveBeenCalledWith('second'), { timeout: 5000 })
    sessions[0]!.removePending.mockReturnValueOnce(false)

    await expect(manager.updatePending('novel1', pendingId, 'demote'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingAlreadyDelivered })

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('中止后插话自动续跑：以最早一条为后继任务输入，条目退出台账', async () => {
    const sessions: MockSession[] = []
    let secondSession: MockSession | undefined
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '后继回复' })
      sessions.push(session)
      if (sessions.length === 2) secondSession = session
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(sessions[0]!.steer).toHaveBeenCalledWith('second'), { timeout: 5000 })

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    // 收尾后自动开后继任务：渲染层收到 asTurn 物化推送，后继会话以该插话为 prompt
    await vi.waitFor(() => {
      expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_DELIVERED)
        .some(p => p.asTurn === true && p.pendingId === pendingId)).toBe(true)
    }, { timeout: 5000 })
    await vi.waitFor(() => expect(secondSession).toBeDefined(), { timeout: 5000 })
    await vi.waitFor(() => {
      expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_DONE).some(p => p.taskId !== taskId)).toBe(true)
    }, { timeout: 5000 })
  })

  it('中止后排队停放：下一轮任务建会话时按台账补投（followup）', async () => {
    const sessions: MockSession[] = []
    let secondSession: MockSession | undefined
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '后继回复' })
      sessions.push(session)
      if (sessions.length === 2) secondSession = session
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'queued', sessionId: 's1', delivery: 'queue' })
    await vi.waitFor(() => expect(sessions[0]!.followup).toHaveBeenCalledWith('queued'), { timeout: 5000 })

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    // 无插话不自动续跑：排队条目停放等待下一次正常收尾
    expect(sessions).toHaveLength(1)

    await chatN(manager, 'novel1', { agentId: WRITER, text: 'third', sessionId: 's1' })
    await vi.waitFor(() => expect(secondSession!.followup).toHaveBeenCalledWith('queued'), { timeout: 5000 })
  })

  it('中止后插话自动续跑的浮动兜底：后继任务启动被拒时留痕收口（不炸 unhandled rejection）', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '后继回复' })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'second', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.steer).toHaveBeenCalledWith('second'), { timeout: 5000 })

    await manager.abort('novel1', taskId)
    // 白盒注入已拒绝的轮换尾巴（公开 API 无法到达的防御分支前置态）：startPendingTask 的
    // settleRotation await 在其内部 try 之外，拒绝沿浮动调用进入兜底 catch——必须留痕收口，
    // 不得成为 unhandled rejection，也不得再开后继会话
    const boom = Promise.reject(new Error('轮换尾巴被注入拒绝（测试）'))
    boom.catch(() => {})
    sessionState(manager, 'novel1')!.rotating = boom

    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    // 兜底 catch 命中：warn 留痕、后继会话未创建、无 asTurn 物化推送
    await vi.waitFor(() => {
      expect(vi.mocked(writeLog).mock.calls.some(call => String(call[2]).includes('chat_pending_resume_failed'))).toBe(true)
    }, { timeout: 5000 })
    expect(vi.mocked(writeLog).mock.calls.find(call => String(call[2]).includes('chat_pending_resume_failed'))?.[1]).toBe('agent')
    expect(sessions).toHaveLength(1)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_DELIVERED).some(p => p.asTurn === true)).toBe(false)
  })

  it('异常收尾不自动续跑：插话停放，后续任务建会话时补投', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '后继回复' })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'steered', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.steer).toHaveBeenCalledWith('steered'), { timeout: 5000 })

    gate.reject(new Error('模型调用失败'))
    await waitForError(wm, '模型调用失败')
    expect(sessions).toHaveLength(1)

    await chatN(manager, 'novel1', { agentId: WRITER, text: 'next', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[1]!.steer).toHaveBeenCalledWith('steered'), { timeout: 5000 })
    expect(taskId).toBeDefined()
  })

  it('结束后发送：运行中不入 inbox，整轮收尾后以同一会话键启动下一轮', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '下一轮回复' })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'after-turn', sessionId: 's1', delivery: 'after' })
    expect(pending).toMatchObject({ accepted: true, pending: 'after' })
    const pendingId = (pending as { taskId: string }).taskId
    // 结束后发送不参与当前轮：既不 steer 也不 followup
    expect(sessions[0]!.steer).not.toHaveBeenCalled()
    expect(sessions[0]!.followup).not.toHaveBeenCalled()

    gate.resolve({ text: 'first done', interrupted: false })
    await waitForDone(wm, taskId)

    // 第一轮彻底收尾后自动开独立下一轮：asTurn 物化推送 + 文本基于上一轮结果进入新会话
    await vi.waitFor(() => expect(sessions).toHaveLength(2), { timeout: 5000 })
    await vi.waitFor(() => expect(sessions[1]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    expect(String(sessions[1]!.prompt.mock.calls[0]![0])).toContain('after-turn')
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_DELIVERED)
      .some(p => p.asTurn === true && p.pendingId === pendingId)).toBe(true)
    await vi.waitFor(() => {
      expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_DONE).some(p => p.taskId !== taskId)).toBe(true)
    }, { timeout: 5000 })
  })

  it('结束后发送：改为排队后立即投 next-turn，再提升改投 next-step', async () => {
    const sessions: MockSession[] = []
    const { taskId, pendingId, gate } = await admitPending('after', sessions)
    expect(sessions[0]!.steer).not.toHaveBeenCalled()
    expect(sessions[0]!.followup).not.toHaveBeenCalled()

    await expect(manager.updatePending('novel1', pendingId, 'demote')).resolves.toEqual({ ok: true })
    expect(sessions[0]!.followup).toHaveBeenCalledWith('second')
    await expect(manager.updatePending('novel1', pendingId, 'promote')).resolves.toEqual({ ok: true })
    expect(sessions[0]!.removePending).toHaveBeenCalledWith('dsh-followup-second')
    expect(sessions[0]!.steer).toHaveBeenCalledWith('second')

    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('结束后发送：撤回只清台账并推送取消，不触碰 inbox；异常收尾不自动续跑', async () => {
    const sessions: MockSession[] = []
    const { pendingId, gate } = await admitPending('after', sessions)
    await expect(manager.updatePending('novel1', pendingId, 'cancel')).resolves.toEqual({ ok: true })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === pendingId && p.cause === 'user')).toBe(true)
    expect(sessions[0]!.removePending).not.toHaveBeenCalled()
    gate.reject(new Error('模型调用失败'))
    await waitForError(wm, '模型调用失败')
    expect(sessions).toHaveLength(1)

    const secondSessions: MockSession[] = []
    const secondGate = deferred<unknown>()
    captureSession(() => {
      const session = secondSessions.length === 0
        ? makeDshSession({ promptImpl: () => secondGate.promise })
        : makeDshSession({ finalText: '不应启动' })
      secondSessions.push(session)
      return session
    })
    const secondTask = await chatN(manager, 'novel1', { agentId: WRITER, text: 'retry', sessionId: 's2' })
    await vi.waitFor(() => expect(secondSessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'after-error', sessionId: 's2', delivery: 'after' })
    expect(secondSessions[0]!.steer).not.toHaveBeenCalled()
    expect(secondSessions[0]!.followup).not.toHaveBeenCalled()
    secondGate.reject(new Error('模型又失败'))
    await waitForError(wm, '模型又失败')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(secondSessions).toHaveLength(1)
    expect(secondTask.taskId).toBeTruthy()
  })

  it('空闲提升为插话：启动独立任务并推送 asTurn 物化', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = sessions.length === 0
        ? makeDshSession({ promptImpl: () => gate.promise })
        : makeDshSession({ finalText: '后继回复' })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'parked', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    await vi.waitFor(() => expect(sessions[0]!.followup).toHaveBeenCalledWith('parked'), { timeout: 5000 })
    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    await expect(manager.updatePending('novel1', pendingId, 'promote')).resolves.toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_DELIVERED)
        .some(p => p.asTurn === true && p.pendingId === pendingId)).toBe(true)
    }, { timeout: 5000 })
  })

  it('空闲提升但窗口已关（无 cwd）：推送取消失败原因，不启动任务', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const pending = await manager.chat('novel1', { agentId: WRITER, text: 'parked', sessionId: 's1', delivery: 'queue' })
    const pendingId = (pending as { taskId: string }).taskId
    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    wm.getNovelCwd.mockReturnValue(null)

    // 提升请求已处理但消息未送达（条目按 undeliverable 取消）：如实回报失败与原因
    await expect(manager.updatePending('novel1', pendingId, 'promote')).resolves.toEqual({ ok: false, reason: C().uiMessages.pendingResumeFailed })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === pendingId && p.cause === 'undeliverable' && p.reason === C().uiMessages.pendingResumeFailed)).toBe(true)
  })

  it('会话轮换只清本次轮换的会话键：其它会话的停放消息原样保留', async () => {
    const sessions: MockSession[] = []
    const gates: Array<ReturnType<typeof deferred<unknown>>> = []
    captureSession(() => {
      const gate = deferred<unknown>()
      gates.push(gate)
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const parked = await manager.chat('novel1', { agentId: WRITER, text: 'parked', sessionId: 's1', delivery: 'queue' })
    const parkedId = (parked as { taskId: string }).taskId
    await manager.abort('novel1', taskId)
    gates[0]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    // 轮换 s2：s1 的停放条目不属于本次轮换，不得被清退
    await expect(manager.newSession('novel1', WRITER, 's2')).resolves.toMatchObject({ rotated: true })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === parkedId)).toBe(false)
    // 轮换 s1：这才清退该会话的停放条目
    await expect(manager.newSession('novel1', WRITER, 's1')).resolves.toMatchObject({ rotated: true })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === parkedId && p.cause === 'purged')).toBe(true)
  })

  it('会话轮换/切换代理/历史销毁清退待送达台账并推送取消', async () => {
    const sessions: MockSession[] = []
    const gates: Array<ReturnType<typeof deferred<unknown>>> = []
    captureSession(() => {
      const gate = deferred<unknown>()
      gates.push(gate)
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const parked = await manager.chat('novel1', { agentId: WRITER, text: 'parked', sessionId: 's1', delivery: 'queue' })
    const parkedId = (parked as { taskId: string }).taskId
    await manager.abort('novel1', taskId)
    gates[0]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    // 轮换会话：停放条目清退
    await expect(manager.newSession('novel1')).resolves.toMatchObject({ rotated: true })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === parkedId && p.cause === 'purged')).toBe(true)

    // 切换代理：同一清退链（再制造一条停放条目）
    const second = await chatN(manager, 'novel1', { agentId: WRITER, text: 'second', sessionId: 's2' })
    await vi.waitFor(() => expect(sessions.length).toBe(2), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'parked2', sessionId: 's2', delivery: 'queue' })
    await manager.abort('novel1', second.taskId)
    gates[1]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, second.taskId)
    await expect(manager.switchAgent('novel1', WRITER)).resolves.toMatchObject({ switched: true })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED).length).toBeGreaterThanOrEqual(2)

    // 历史会话销毁：按 historyKey 清退（第三条停放条目，历史键命中）
    const third = await chatN(manager, 'novel1', { agentId: WRITER, text: 'third', sessionId: 's3' })
    await vi.waitFor(() => expect(sessions.length).toBe(3), { timeout: 5000 })
    await manager.chat('novel1', { agentId: WRITER, text: 'parked3', sessionId: 's3', delivery: 'queue' })
    await manager.abort('novel1', third.taskId)
    gates[2]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, third.taskId)
    const cancelledBefore = sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED).length
    await expect(manager.discardSessions('novel1', ['s3'])).resolves.toEqual({ discarded: ['s3'] })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED).length).toBe(cancelledBefore + 1)
  })

  it('建会话窗口内的待送达消息在订阅后、宿主消息入队后才补投（认领事件不丢）', async () => {
    const createGate = deferred<void>()
    const promptGate = deferred<unknown>()
    const order: string[] = []
    let subscriber: ((event: unknown) => void) | null = null
    const session = makeDshSession({})
    session.subscribe.mockImplementation((cb: (event: unknown) => void) => {
      subscriber = cb
      return () => { subscriber = null }
    })
    session.prompt.mockImplementation(async (text: string) => {
      order.push(`prompt:${text}`)
      return promptGate.promise
    })
    session.steer.mockImplementation((text: string) => {
      order.push(`steer:${text}`)
      const id = `dsh-steer-${text}`
      // 官方语义：idle 会话被 steer 唤醒后由驱动器在后续微任务认领 inbox，认领事件经订阅面派发
      queueMicrotask(() => subscriber?.({ type: 'pending_claimed', messageId: id, turn: 1 }))
      return id
    })
    mockCreateDshSession.mockImplementation(async () => {
      await createGate.promise
      return session
    })

    const first = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    // 建会话窗口内第二次发送：宿主任务在途、live session 尚未建立 → 只入台账
    const pending = await chatN(manager, 'novel1', { agentId: WRITER, text: 'second', sessionId: 's1' })
    expect(pending).toMatchObject({ accepted: true })

    createGate.resolve()
    await vi.waitFor(() => expect(order.some(entry => entry.startsWith('prompt:') && entry.includes('first'))).toBe(true), { timeout: 5000 })
    await vi.waitFor(() => expect(order.some(entry => entry === 'steer:second')).toBe(true), { timeout: 5000 })
    // 宿主消息先入队，插话才落在它之后（否则插话成为第 1 轮，回答归错气泡）
    expect(order.findIndex(entry => entry.startsWith('prompt:') && entry.includes('first'))).toBeLessThan(order.indexOf('steer:second'))
    // 认领事件必须被订阅面收到并结清台账；丢了会在收尾时把同一条消息再自动续跑一次
    const state = sessionState(manager, 'novel1') as unknown as { pendingMessages: Array<{ id: string }> }
    await vi.waitFor(() => expect(state.pendingMessages).toHaveLength(0), { timeout: 5000 })

    promptGate.resolve({ text: '答', interrupted: false })
    await waitForDone(wm, first.taskId)
    expect(mockCreateDshSession).toHaveBeenCalledTimes(1)
  })

  it('收尾窗口内入账的待送达消息不投给正在退订/销毁的会话（避免幽灵轮 + 重复续跑）', () => {
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => {
        pendingMessages: Array<Record<string, unknown>>
        activeTaskIds: Set<string>
        taskControllers: Map<string, AbortController>
        taskHistoryKeys: Map<string, string>
        liveSessions: Map<string, MockSession>
        finalizingSessions: Set<string>
      }
    }).getOrCreateState('novel1', '/fake/cwd')
    const session = makeDshSession({})
    state.liveSessions.set('s1', session)
    state.activeTaskIds.add('owner')
    state.taskControllers.set('owner', new AbortController())
    state.taskHistoryKeys.set('owner', 's1')
    // 收尾窗口：prompt 已结算、订阅已退订、session 尚未摘除
    state.finalizingSessions.add('s1')
    const result = (manager as unknown as {
      enqueuePending: (novelId: string, state: unknown, key: string, data: unknown) => { accepted: boolean }
    }).enqueuePending('novel1', state, 's1', { agentId: WRITER, text: '迟到的插话' })
    expect(result.accepted).toBe(true)
    expect(session.steer).not.toHaveBeenCalled()
    expect(session.followup).not.toHaveBeenCalled()
    // 台账保留，交给 finishTask 的续跑/停放路径处置
    expect(state.pendingMessages).toHaveLength(1)
  })

  it('收尾窗口内提升/改投递不向正在退订的会话投递（避免无订阅幽灵轮）', async () => {
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => {
        pendingMessages: Array<Record<string, unknown>>
        activeTaskIds: Set<string>
        taskControllers: Map<string, AbortController>
        taskHistoryKeys: Map<string, string>
        liveSessions: Map<string, MockSession>
        finalizingSessions: Set<string>
      }
    }).getOrCreateState('novel1', '/fake/cwd')
    const session = makeDshSession({})
    state.liveSessions.set('s1', session)
    state.activeTaskIds.add('owner')
    state.taskControllers.set('owner', new AbortController())
    state.taskHistoryKeys.set('owner', 's1')
    state.finalizingSessions.add('s1')
    state.pendingMessages.push({ id: 'p1', historyKey: 's1', ownerTaskId: '', delivery: 'queue', text: '待提升', data: { agentId: WRITER, text: '待提升' } })

    await expect(manager.updatePending('novel1', 'p1', 'promote')).resolves.toEqual({ ok: true })
    expect(session.steer).not.toHaveBeenCalled()
    expect(state.pendingMessages[0]).toMatchObject({ delivery: 'steer', ownerTaskId: 'owner' })

    await expect(manager.updatePending('novel1', 'p1', 'demote')).resolves.toEqual({ ok: true })
    expect(session.followup).not.toHaveBeenCalled()
    expect(state.pendingMessages[0]).toMatchObject({ delivery: 'queue' })
  })

  it('收尾窗口内改派带已投副本的条目：如实回报「将按原计划送达」，不误报已送达', async () => {
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => {
        pendingMessages: Array<Record<string, unknown>>
        activeTaskIds: Set<string>
        taskControllers: Map<string, AbortController>
        taskHistoryKeys: Map<string, string>
        liveSessions: Map<string, MockSession>
        finalizingSessions: Set<string>
      }
    }).getOrCreateState('novel1', '/fake/cwd')
    const session = makeDshSession({})
    state.liveSessions.set('s1', session)
    state.activeTaskIds.add('owner')
    state.taskControllers.set('owner', new AbortController())
    state.taskHistoryKeys.set('owner', 's1')
    state.finalizingSessions.add('s1')
    // 已投出的插话副本 + 收尾窗口（liveSessions 还挂着但 finalizing 在册）：removePending 不可达
    state.pendingMessages.push({ id: 'p2', historyKey: 's1', ownerTaskId: 'owner', delivery: 'steer', text: '待改派', dshMessageId: 'dsh-steer-待改派', data: { agentId: WRITER, text: '待改派' } })

    // demote 与 promote 都不得误报「已送达」：台账条目仍在，收尾后按插话补投
    await expect(manager.updatePending('novel1', 'p2', 'demote'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingFinalizing })
    expect(state.pendingMessages[0]).toMatchObject({ delivery: 'steer', dshMessageId: 'dsh-steer-待改派' })
    expect(session.followup).not.toHaveBeenCalled()

    state.pendingMessages[0]!.delivery = 'queue'
    await expect(manager.updatePending('novel1', 'p2', 'promote'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingFinalizing })
    expect(state.pendingMessages[0]).toMatchObject({ delivery: 'queue', dshMessageId: 'dsh-steer-待改派' })
    expect(session.steer).not.toHaveBeenCalled()
  })

  it('补剪历史会话失败只留痕：不阻断任务收口', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'hi', sessionId: 'busy-flush' })
    await vi.waitFor(() => { expect(mockCreateDshSession).toHaveBeenCalled() }, { timeout: 5000 })
    await manager.discardSessions('novel1', ['busy-flush'])
    const spy = vi.spyOn(manager, 'discardSessions').mockRejectedValueOnce(new Error('prune boom'))
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('history_discard_flush_failed'))
    }, { timeout: 5000 })
    spy.mockRestore()
  })

  it('删除一条历史会话只裁剪该会话的锚点：当前对话的编辑/回退/分支仍然可用', async () => {
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => {
        taskAnchors: Map<string, number>
        taskHistoryKeys: Map<string, string>
        messageAnchors: Map<string, { dshMessageId: string; historyKey: string }>
        activeTaskIds: Set<string>
      }
    }).getOrCreateState('novel1', '/fake/cwd')
    state.taskAnchors.set('task-keep', 4)
    state.taskHistoryKeys.set('task-keep', 's-keep')
    state.taskAnchors.set('task-drop', 7)
    state.taskHistoryKeys.set('task-drop', 's-drop')
    state.messageAnchors.set('pending-keep', { dshMessageId: 'm-keep', historyKey: 's-keep' })
    state.messageAnchors.set('pending-drop', { dshMessageId: 'm-drop', historyKey: 's-drop' })
    await manager.discardSessions('novel1', ['s-drop'])
    // 无关会话的锚点不得被连带清空（全表 clear 会让当前对话的 fork 报「没有可回退的历史」）
    expect(state.taskAnchors.get('task-keep')).toBe(4)
    expect(state.taskAnchors.has('task-drop')).toBe(false)
    expect(state.messageAnchors.get('pending-keep')?.dshMessageId).toBe('m-keep')
    expect(state.messageAnchors.has('pending-drop')).toBe(false)
    expect(state.taskHistoryKeys.get('task-keep')).toBe('s-keep')
    expect(state.taskHistoryKeys.has('task-drop')).toBe(false)
  })

  it('对账不清除本轮宿主消息（prompt 已入队但尚未被驱动认领）', () => {
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => { pendingMessages: Array<Record<string, unknown>>; activeTaskIds: Set<string> }
    }).getOrCreateState('novel1', '/fake/cwd')
    const session = {
      pending: vi.fn(() => ({ nextStep: [], nextTurn: [{ id: 'host-message', text: '本轮宿主' }] })),
      removePending: vi.fn(() => true),
      steer: vi.fn(() => 'dsh-steer'),
      followup: vi.fn(() => 'dsh-followup'),
      promptMessageId: vi.fn(() => 'host-message'),
    }
    ;(manager as unknown as {
      reconcilePending: (s: unknown, sess: unknown, taskId: string, key: string) => void
    }).reconcilePending(state, session, 'task-1', 's1')
    // 宿主消息没有台账条目，但它是本轮输入：误删会让本轮空跑（模型没有收到用户消息）
    expect(session.removePending).not.toHaveBeenCalled()
  })

  it('续跑任务在授权票据物化前同步占住任务位：用户新发送只能入队，不能并行起第二条任务', async () => {
    const globalId = C().globalAssistant.sessionId
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => {
        activeTaskIds: Set<string>
        taskHistoryKeys: Map<string, string>
        taskControllers: Map<string, AbortController>
        closing: boolean
      }
    }).getOrCreateState(globalId, '/fake/cwd')
    const gate = deferred<unknown>()
    // 授权票据物化卡在 lstat：任务位必须已经同步占住
    mockLstat.mockImplementationOnce(() => gate.promise as never)
    const entry = {
      id: 'pending-race', historyKey: globalId, ownerTaskId: '', delivery: 'steer', text: '续跑',
      data: { agentId: WRITER, text: '续跑', userContextFiles: ['/outside/ref.md'] },
    }
    const taskPromise = (manager as unknown as {
      startPendingTask: (novelId: string, state: unknown, entry: unknown, reason: 'resume') => Promise<void>
    }).startPendingTask(globalId, state, entry, 'resume')
    expect(state.activeTaskIds.size).toBe(1)

    // 此刻用户新发送：同会话必须走待送达入账，而不是另起一条并行任务
    const sent = await chatN(manager, globalId, { agentId: WRITER, text: '新消息', sessionId: globalId })
    expect(sent).toMatchObject({ accepted: true, pending: 'steer' })

    // 收口：窗口关闭分支释放同步占位（不把失败路径的占位留给后续 conversation）
    state.closing = true
    gate.reject(new Error('窗口关闭'))
    await taskPromise
    expect(state.activeTaskIds.size).toBe(0)
    expect(state.taskHistoryKeys.size).toBe(0)
  })

  it('对账清理：inbox 中无台账对应的孤儿消息被移除；投递方式与台账不符的副本一并移除', () => {
    // 白盒：直接驱动私有对账（重启后残留 inbox 与改投递后的错列副本只有此路径可达）
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => { pendingMessages: Array<Record<string, unknown>>; activeTaskIds: Set<string> }
    }).getOrCreateState('novel1', '/fake/cwd')
    state.pendingMessages.push({
      id: 'p1', historyKey: 's1', ownerTaskId: '', delivery: 'queue', text: 'x',
      data: { agentId: WRITER, text: 'x' }, dshMessageId: 'dsh-x',
    })
    const session = {
      pending: vi.fn(() => ({
        nextStep: [{ id: 'dsh-x', text: 'x' }, { id: 'orphan', text: '残留' }],
        nextTurn: [],
      })),
      removePending: vi.fn(() => true),
      steer: vi.fn(() => 'dsh-steer-new'),
      followup: vi.fn(() => 'dsh-followup-new'),
    }
    ;(manager as unknown as {
      reconcilePending: (s: unknown, sess: unknown, taskId: string, key: string) => void
    }).reconcilePending(state, session, 'task-1', 's1')
    // 错列副本（台账为 queue 却躺在 nextStep）与孤儿（无台账对应）都被移除
    expect(session.removePending).toHaveBeenCalledWith('dsh-x')
    expect(session.removePending).toHaveBeenCalledWith('orphan')
  })

  it('对账边界：异会话与在途他任务条目跳过、补投抛错留痕、nextTurn 错列副本移除', () => {
    // 白盒：三个分支（historyKey 不符 / 他任务在途 / 投递抛错）只有直接驱动对账才可达
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => { pendingMessages: Array<Record<string, unknown>>; activeTaskIds: Set<string> }
    }).getOrCreateState('novel1', '/fake/cwd')
    state.pendingMessages.push(
      { id: 'other-key', historyKey: 's-other', ownerTaskId: '', delivery: 'steer', text: 'o', data: { agentId: WRITER, text: 'o' } },
      { id: 'active-owner', historyKey: 's1', ownerTaskId: 'task-live', delivery: 'steer', text: 'a', data: { agentId: WRITER, text: 'a' } },
      { id: 'boom', historyKey: 's1', ownerTaskId: '', delivery: 'steer', text: 'b', data: { agentId: WRITER, text: 'b' } },
      { id: 'stay', historyKey: 's1', ownerTaskId: '', delivery: 'steer', text: 's', data: { agentId: WRITER, text: 's' }, dshMessageId: 'dsh-stay' },
      { id: 'stay-turn', historyKey: 's1', ownerTaskId: '', delivery: 'queue', text: 't', data: { agentId: WRITER, text: 't' }, dshMessageId: 'dsh-stay-turn' },
    )
    state.activeTaskIds.add('task-live')
    const session = {
      pending: vi.fn(() => ({
        nextStep: [{ id: 'dsh-stay', text: 's' }],
        nextTurn: [{ id: 'dsh-stay-turn', text: 't' }, { id: 'orphan-turn', text: '残留' }],
      })),
      removePending: vi.fn(() => true),
      steer: vi.fn((text: string) => {
        if (text === 'b') throw new Error('投递失败')
        return 'dsh-steer-new'
      }),
      followup: vi.fn(() => 'dsh-followup-new'),
    }
    ;(manager as unknown as {
      reconcilePending: (s: unknown, sess: unknown, taskId: string, key: string) => void
    }).reconcilePending(state, session, 'task-1', 's1')
    expect(session.steer).toHaveBeenCalledWith('b') // 投递抛错走 catch 留痕
    expect(session.steer).not.toHaveBeenCalledWith('o') // historyKey 不符跳过
    expect(session.steer).not.toHaveBeenCalledWith('a') // 他任务在途跳过
    expect(session.removePending).toHaveBeenCalledWith('orphan-turn') // nextTurn 孤儿移除
    expect(session.removePending).not.toHaveBeenCalledWith('dsh-stay') // 台账命中且投递方式一致：保留
    expect(session.removePending).not.toHaveBeenCalledWith('dsh-stay-turn') // nextTurn 台账命中：保留
  })

  it('max-tokens 续写轮（turn_start>1 无待送达认领）：输出仍归宿主任务，不投轮次 DONE', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    let session: MockSession | undefined
    captureSession(() => {
      session = makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } })
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    emit!({ type: 'turn_start', turn: 2 } as DshSessionEvent)
    emit!({ type: 'text_delta', delta: '续写正文' } as DshSessionEvent)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_TEXT_DELTA).some(p => p.taskId === taskId && p.delta === '续写正文')).toBe(true)
    emit!({ type: 'turn_end', turn: 2, reason: 'completed' } as DshSessionEvent)
    // 无轮次归属：不向渲染层投该轮的 DONE（宿主轮 DONE 在任务末尾统一投递）
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_DONE)).toEqual([])
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('认领未知消息标识：静默忽略（不改归属、不推送）', async () => {
    const promptGate = deferred<unknown>()
    let emit: ((event: DshSessionEvent) => void) | undefined
    captureSession(() => makeDshSession({ promptImpl: (_prompt, emitEvent) => { emit = emitEvent; return promptGate.promise } }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'), { timeout: 5000 })
    emit!({ type: 'pending_claimed', messageId: 'unknown', turn: 2 } as DshSessionEvent)
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_DELIVERED)).toEqual([])
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('收尾续接循环跳过停放条目（owner 非本任务），不启动后继', () => {
    // 白盒：直接驱动收尾续接，构造「停放条目 + 无关任务收尾」这一循环 continue 分支
    const state = (manager as unknown as {
      getOrCreateState: (novelId: string, cwd?: string) => { pendingMessages: Array<Record<string, unknown>> }
    }).getOrCreateState('novel1', '/fake/cwd')
    state.pendingMessages.push({ id: 'parked', historyKey: 's1', ownerTaskId: '', delivery: 'queue', text: 'p', data: { agentId: WRITER, text: 'p' } })
    ;(manager as unknown as {
      resumePendingAfterSettle: (novelId: string, s: unknown, settled: string, key: string, outcome: string) => void
    }).resumePendingAfterSettle('novel1', state, 'task-gone', 's1', 'stop')
    expect(state.pendingMessages).toHaveLength(1)
    expect(state.pendingMessages[0].ownerTaskId).toBe('')
  })

  it('管理动作幂等与跨会话拒绝', async () => {
    const sessions: MockSession[] = []
    const gate = deferred<unknown>()
    captureSession(() => {
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const queuePending = await manager.chat('novel1', { agentId: WRITER, text: 'queued', sessionId: 's1', delivery: 'queue' })
    const queueId = (queuePending as { taskId: string }).taskId
    const steerPending = await manager.chat('novel1', { agentId: WRITER, text: 'steered', sessionId: 's1' })
    const steerId = (steerPending as { taskId: string }).taskId
    // 幂等：已是排队再改排队、已是插话再提升，均直接 ok
    await expect(manager.updatePending('novel1', queueId, 'demote')).resolves.toEqual({ ok: true })
    await expect(manager.updatePending('novel1', steerId, 'promote')).resolves.toEqual({ ok: true })
    // 跨会话：停放条目（他会话键）在存在活动任务时提升被拒
    const state = (manager as unknown as {
      sessions: Map<string, { pendingMessages: Array<Record<string, unknown>> }>
    }).sessions.get('novel1')!
    state.pendingMessages.push({ id: 'cross', historyKey: 's-other', ownerTaskId: '', delivery: 'queue', text: 'c', data: { agentId: WRITER, text: 'c' } })
    await expect(manager.updatePending('novel1', 'cross', 'promote'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingCrossSession })
    // 提升时驱动侧已认领（removePending 失败）：按已送达回绝
    sessions[0]!.removePending.mockReturnValueOnce(false)
    await expect(manager.updatePending('novel1', queueId, 'promote'))
      .resolves.toEqual({ ok: false, reason: C().uiMessages.pendingAlreadyDelivered })
    await manager.abort('novel1', taskId)
    gate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
  })

  it('空闲提升的授权物化：选择票据基线重建与关窗收口', async () => {
    const sessions: MockSession[] = []
    const gates: Array<ReturnType<typeof deferred<unknown>>> = []
    captureSession(() => {
      const gate = deferred<unknown>()
      gates.push(gate)
      const session = makeDshSession({ promptImpl: () => gate.promise })
      sessions.push(session)
      return session
    })
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    await vi.waitFor(() => expect(sessions[0]!.prompt).toHaveBeenCalled(), { timeout: 5000 })
    const selPending = await manager.chat('novel1', {
      agentId: WRITER,
      text: '带选择',
      sessionId: 's1',
      selection: { novelId: 'novel1', cwd: '/fake/cwd', entries: [] },
      delivery: 'queue',
    })
    const selId = (selPending as { taskId: string }).taskId
    await manager.abort('novel1', taskId)
    gates[0]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)

    // 选择票据基线：startPendingTask 重建任务级 grant（1044 行）
    await expect(manager.updatePending('novel1', selId, 'promote')).resolves.toEqual({ ok: true })
    await vi.waitFor(() => expect(sessions.length).toBe(2), { timeout: 5000 })
    gates[1]!.resolve({ text: '后继', interrupted: false })
    await vi.waitFor(() => {
      expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_DONE).length).toBeGreaterThanOrEqual(2)
    }, { timeout: 5000 })

    // 关窗窗口：挂载物化 await 期间窗口关闭 → 复核分支收口（revoke + 取消推送）
    const globalId = C().globalAssistant.sessionId
    const g1 = await chatN(manager, globalId, { agentId: C().globalAssistant.agentId, text: 'g1' })
    await vi.waitFor(() => expect(sessions.length).toBe(3), { timeout: 5000 })
    const mountedPending = await manager.chat(globalId, {
      agentId: C().globalAssistant.agentId,
      text: '挂载',
      userContextFiles: [resolve('/ext/a.txt')],
      delivery: 'queue',
    })
    const mountedId = (mountedPending as { taskId: string }).taskId
    await manager.abort(globalId, g1.taskId)
    gates[2]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, g1.taskId)

    // 有效文件路由 + 首调 lstat 扣留：物化挂起期间置 closing，授予成功后在复核分支 revoke
    stubGrantFs([{ includes: resolve('/ext/a.txt') }])
    const hold = deferred<unknown>()
    mockLstat.mockImplementationOnce(() => hold.promise)
    const promotePromise = manager.updatePending(globalId, mountedId, 'promote')
    await Promise.resolve()
    const globalState = (manager as unknown as {
      sessions: Map<string, { closing: boolean }>
    }).sessions.get(globalId)!
    globalState.closing = true
    hold.resolve({
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      dev: 1, ino: 2, size: 3, mtimeMs: 4, mode: 5,
    })
    // 关窗收口路径同口径：处理完成但未送达，按失败与原因回报
    await expect(promotePromise).resolves.toEqual({ ok: false, reason: C().uiMessages.pendingResumeFailed })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === mountedId && p.reason === C().uiMessages.pendingResumeFailed)).toBe(true)

    // 物化抛错：catch 分支按原始错误取消（不启动任务）
    globalState.closing = false
    const g2 = await chatN(manager, globalId, { agentId: C().globalAssistant.agentId, text: 'g2' })
    await vi.waitFor(() => expect(sessions.length).toBe(4), { timeout: 5000 })
    const mountedPending2 = await manager.chat(globalId, {
      agentId: C().globalAssistant.agentId,
      text: '挂载二',
      userContextFiles: [resolve('/ext/b.txt')],
      delivery: 'queue',
    })
    const mountedId2 = (mountedPending2 as { taskId: string }).taskId
    await manager.abort(globalId, g2.taskId)
    gates[3]!.resolve({ text: '', interrupted: true })
    await waitForDone(wm, g2.taskId)

    stubGrantFs([{ includes: resolve('/ext/b.txt') }])
    mockRealpath.mockResolvedValueOnce(resolve('/ext/b.txt'))
    mockRealpath.mockRejectedValueOnce(new Error('realpath 失败'))
    // 物化抛错路径同口径：按原始错误原因如实回报失败（取消推送照常发出）
    await expect(manager.updatePending(globalId, mountedId2, 'promote')).resolves.toEqual({ ok: false, reason: 'realpath 失败' })
    expect(sendPayloads(wm.send.mock.calls, IPC.AGENT_PENDING_CANCELLED)
      .some(p => p.pendingId === mountedId2 && p.reason === 'realpath 失败')).toBe(true)
  })
})

// ============================================================
// 命令执行窗占用（acquireCommandSlot）
// ============================================================
describe('命令执行窗占用（acquireCommandSlot）', () => {
  let wm: MockWindowManager
  let manager: SessionManager

  beforeEach(() => {
    ({ wm, manager } = createTestManager())
  })

  it('占用期间同键 chat 按互斥拒绝、同键二次占用返回 null；释放后恢复正常且释放幂等', async () => {
    captureSession(() => makeDshSession())
    const release = manager.acquireCommandSlot('novel1', 's1', '/fake/cwd')
    expect(typeof release).toBe('function')
    const releaseSlot = release ?? (() => {})
    // 占位无任务控制器：enqueuePending 按互斥拒绝——不放行去对同一持久键并发 resume
    // （放行的后果是 resume 冲突被运行时静默回退成空会话，消息失忆）
    await expect(manager.chat('novel1', { agentId: WRITER, text: '命令执行期间发消息', sessionId: 's1' }))
      .rejects.toThrow(C().uiMessages.aiMutexBusy)
    // 同键第二条命令：返回 null（调用方按忙拒绝），不得双重占位
    expect(manager.acquireCommandSlot('novel1', 's1', '/fake/cwd')).toBeNull()
    releaseSlot()
    releaseSlot()
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: '命令结束后发消息', sessionId: 's1' })
    await manager.abort('novel1', taskId)
    await waitForDone(wm, taskId)
  })

  it('cwd 缺省（窗口已关）：返回空释放函数，不建状态不占位', () => {
    // 生产调用形：cwd = getNovelCwd(novelId) 可能为 null（窗口已关）——此时命令随后按
    // 窗口校验自行失败，占用面必须无副作用
    const release = manager.acquireCommandSlot('novel1', 's1')
    expect(typeof release).toBe('function')
    release?.()
    expect(sessionState(manager, 'novel1')).toBeUndefined()
  })

  it('占用位不可中止：abort 全量扫描不把命令占位虚报成已中止', async () => {
    const release = manager.acquireCommandSlot('novel1', 's1', '/fake/cwd')
    try {
      // 合成占位无控制器：跳过而非计入 aborted（虚报会让界面呈现「已中止」而命令仍在跑）
      await expect(manager.abort('novel1')).resolves.toEqual({ aborted: false, taskIds: [] })
    } finally {
      release?.()
    }
  })

  it('同键在途 chat 任务期间 acquireCommandSlot 返回 null（命令面不与对话轮并发）', async () => {
    const promptGate = deferred<unknown>()
    captureSession(() => makeDshSession({ promptImpl: () => promptGate.promise }))
    const { taskId } = await chatN(manager, 'novel1', { agentId: WRITER, text: 'first', sessionId: 's1' })
    expect(manager.acquireCommandSlot('novel1', 's1', '/fake/cwd')).toBeNull()
    await manager.abort('novel1', taskId)
    promptGate.resolve({ text: '', interrupted: true })
    await waitForDone(wm, taskId)
    // 任务收尾后占用恢复可用
    const release = manager.acquireCommandSlot('novel1', 's1', '/fake/cwd')
    expect(typeof release).toBe('function')
    release?.()
  })
})
