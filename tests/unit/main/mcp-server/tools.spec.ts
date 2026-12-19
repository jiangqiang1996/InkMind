// 对外 MCP 工具集单元测试（src/main/mcp-server/tools.ts）
//
// 覆盖手法：官方 SDK 的 McpServer.registerTool 注入的是闭包 handler，本文件用一个只收集
// handler 的假 server（registerTool 即注册即返回）逐个工具调用，因此断言落在工具返回值与
// 拒绝原因文案上，而不是「调了没抛错」。
//
// 边界策略：
// - 真实实现：工作空间路径围栏（fs/workspace-path-guard）、相对路径守卫（shared/rel-path）、
//   出厂常量。越界 / 配置目录 / 不存在 / 不是文件四类拒绝因此是真行为，配真实临时工作空间。
// - mock 边界：dsh 会话、直写车道、版本仓、流水线引擎与记录、代理清单、目录清单、小说台账。
//   严禁真实外网与真实模型调用；流水线引擎 begin 只登记不真跑。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { C, setAppConstants } from '../../../../src/shared/app-config.js'
import { rmWithRetry } from '../../../helpers/cleanup.js'

// ── 测试内可编排的外部边界状态 ────────────────────────────────────────────

interface NovelStub {
  id: string
  name: string
  author: string
  path: string
}

interface AgentStub {
  agentId: string
  label: string
  scope: 'list' | 'novel' | 'both'
}

interface PipelineStub {
  id: string
  name: string
  description?: string
  blocks: unknown[]
}

interface WriteResultStub {
  filePath: string
  novelId: string
  cwd: string
  fileChange: { versionId: string }
}

interface SessionOptionsStub {
  agentDir: string
  cwd: string
  agentId?: string
  scope?: { novelId: string; sessionId: string; taskId: string; hostSurface: string }
  feature?: string
  persona?: { prefix: string; suffix: string; complete: boolean; includeRuntimeContext: boolean }
  persistentId?: string
  onWrite?: (params: { relPath: string; content: string; baseline?: string | null }) => Promise<{ filePath: string }>
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  onRead?: (observation: { relPath: string; content: string }) => void
  onFileCommitted?: (params: {
    relPath: string
    filePath: string
    cwd: string
    content: string
    operation: 'create' | 'replace'
    fileChange: { versionId: string; filePath: string; operation: 'replace'; addedLines: number; removedLines: number; lineChanges: number; taskId?: string }
  }) => void
}

interface PromptGuards {
  hasOutput: () => boolean
  aborted: () => boolean
}

interface HandleStub {
  status: () => string
  abort: () => void
  settled: () => Promise<void>
  pause?: (mode: string) => Promise<boolean>
}

const state = {
  workspaceRoot: null as string | null,
  appConfigPath: 'C:/inkmind-app/config.json',
  // 小说台账
  novels: [] as NovelStub[],
  novelRecords: new Map<string, NovelStub>(),
  listNovelsError: null as unknown,
  // 代理清单
  agents: [] as AgentStub[],
  listAgentsError: null as unknown,
  // 目录清单
  entryNames: [] as string[],
  entryNamesCalls: [] as Array<{ cwd: string; dir: string }>,
  textFiles: [] as string[],
  textFilesCalls: [] as Array<{ cwd: string; dir: string }>,
  // 直写车道
  writeCalls: [] as Array<Record<string, unknown>>,
  writeError: null as unknown,
  // 工具面与系统提示词
  toolCalls: [] as Array<{ inkmindDir: string; agentId: string; registered: readonly string[] }>,
  allowedTools: ['read', 'write', 'count_words'] as string[],
  systemPrompts: [] as Array<{ agentDir: string; agentId: string }>,
  // 对话会话
  sessionOptions: null as SessionOptionsStub | null,
  emit: null as ((event: { type: string; delta?: string }) => void) | null,
  unsubscribed: 0,
  sessionAborts: 0,
  abortError: false,
  promptCalls: [] as Array<{ text: string; guards: PromptGuards }>,
  guardProbe: null as { hasOutput: boolean; aborted: boolean } | null,
  promptGate: null as Promise<void> | null,
  promptError: null as unknown,
  disposeError: null as unknown,
  // 流水线
  pipelines: [] as PipelineStub[],
  pipelineById: new Map<string, PipelineStub>(),
  compileCalls: [] as Array<Record<string, unknown>>,
  compileError: null as unknown,
  compiledUnits: [{ key: 'u1' }, { key: 'u2' }] as Array<{ key: string }>,
  activeNovels: new Set<string>(),
  begins: [] as Array<Record<string, unknown>>,
  liveRuns: new Map<string, unknown>(),
  handles: new Map<string, HandleStub>(),
  runId: 'run-1',
  // 运行记录
  runs: [] as Array<Record<string, unknown>>,
  runById: new Map<string, unknown>(),
  // 版本仓
  versionListCalls: [] as Array<Record<string, unknown>>,
  versionItems: [] as unknown[],
  versionListError: null as unknown,
  versionDiffError: null as unknown,
  rollbackError: null as unknown,
  // 日志
  logLines: [] as Array<{ level: string; scope: string; message: string }>,
  taskSeq: 0,
}

// ── 模块 mock（外部边界）──────────────────────────────────────────────────

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

vi.mock('../../../../src/main/logger.js', () => ({
  writeLog: (level: string, scope: string, message: string) => { state.logLines.push({ level, scope, message }) },
}))

vi.mock('../../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: async () => state.workspaceRoot,
  getAppConfigPath: () => state.appConfigPath,
}))

// 权限模式的沙箱轴：建会话时读当前档位。本套件只验证 MCP 工具面，档位固定按出厂缺省。
vi.mock('../../../../src/main/settings/runtime-settings.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/main/settings/runtime-settings.js')>()
  return { ...actual, getApprovalMode: async () => 'workspace-write' }
})

vi.mock('../../../../src/main/fs/novel-ops.js', () => ({
  listNovels: async () => {
    if (state.listNovelsError) throw state.listNovelsError
    return state.novels
  },
  listNovelRecords: async () => {
    if (state.listNovelsError) throw state.listNovelsError
    return state.novels
  },
  getNovelRecord: async (_root: string, novelId: string) => state.novelRecords.get(novelId) ?? null,
  resolveNovelByDirName: async (_root: string, dirName: string) => state.novelRecords.get(dirName) ?? null,
}))

vi.mock('../../../../src/main/fs/dir-listing.js', () => ({
  listEntryNames: async (cwd: string, dir: string) => {
    state.entryNamesCalls.push({ cwd, dir })
    return state.entryNames
  },
  listTextFiles: async (cwd: string, dir: string) => {
    state.textFilesCalls.push({ cwd, dir })
    return state.textFiles
  },
}))

vi.mock('../../../../src/main/agent/agent-write.js', () => ({
  WriteOkHistoryFailedError: class WriteOkHistoryFailedError extends Error {},
  writeAgentFile: async (params: Record<string, unknown>) => {
    state.writeCalls.push(params)
    if (state.writeError) throw state.writeError
    const current = await readFile(join(String(params.cwd), String(params.relPath)), 'utf-8').catch(() => null)
    if (params.baseline === null && current !== null) throw new Error(C().uiMessages.writeTargetNotObserved)
    if (typeof params.baseline === 'string' && current !== params.baseline) throw new Error(C().uiMessages.writeConflictDetected)
    return {
      filePath: params.relPath,
      novelId: params.novelId,
      cwd: params.cwd,
      fileChange: { versionId: 'v-1' },
    } as WriteResultStub
  },
}))

vi.mock('../../../../src/main/agent/version-repository.js', () => ({
  getVersionRepository: () => ({
    listVersions: async (request: Record<string, unknown>) => {
      state.versionListCalls.push(request)
      if (state.versionListError) throw state.versionListError
      return { items: state.versionItems }
    },
    getVersionDiff: async (versionId: string) => {
      if (state.versionDiffError) throw state.versionDiffError
      return { versionId, beforeContent: '旧', afterContent: '新' }
    },
    rollbackVersion: async (versionId: string, force: boolean, content?: string) => {
      if (state.rollbackError) throw state.rollbackError
      return { success: true, versionId, forced: force, restored: content ?? null }
    },
  }),
}))

vi.mock('../../../../src/main/agent/dsh-runtime.js', () => ({
  runtimeToolNames: () => ['read', 'write', 'count_words'],
  createDshSession: async (options: SessionOptionsStub) => {
    state.sessionOptions = options
    const listeners: Array<(event: { type: string; delta?: string }) => void> = []
    state.emit = (event) => { for (const listener of listeners) listener(event) }
    return {
      prompt: async () => ({ text: '', interrupted: false }),
      steer: () => 'dsh-steer-1',
      followup: () => 'dsh-followup-1',
      removePending: () => true,
      pending: () => ({ nextStep: [], nextTurn: [] }),
      subscribe: (listener: (event: { type: string; delta?: string }) => void) => {
        listeners.push(listener)
        return () => { state.unsubscribed += 1 }
      },
      abort: () => { state.sessionAborts += 1; if (state.abortError) throw new Error('会话已销毁') },
      dispose: async () => {
        if (state.disposeError) throw state.disposeError
      },
      lastRunError: () => undefined,
      lastTurnEndReason: () => 'completed',
      runCommand: async () => ({ success: true }),
    }
  },
  promptWithContinuation: async (_session: unknown, text: string, guards: PromptGuards) => {
    state.promptCalls.push({ text, guards })
    state.emit?.({ type: 'text_delta', delta: '模型答复' })
    if (state.promptGate) await state.promptGate
    state.guardProbe = { hasOutput: guards.hasOutput(), aborted: guards.aborted() }
    if (state.promptError) throw state.promptError
    return { text: '', interrupted: false, truncated: false, continuations: 0 }
  },
}))

vi.mock('../../../../src/main/agent/tool-binding.js', () => ({
  resolveAgentAllowedTools: async (inkmindDir: string, agentId: string, registered: readonly string[]) => {
    state.toolCalls.push({ inkmindDir, agentId, registered })
    return state.allowedTools
  },
}))

vi.mock('../../../../src/main/agent/agent-presets.js', () => ({
  buildAgentPersona: async (agentDir: string, agentId: string) => {
    state.systemPrompts.push({ agentDir, agentId })
    return { prefix: `你是${agentId}`, suffix: '代理收尾段', complete: false, includeRuntimeContext: true }
  },
}))

vi.mock('../../../../src/main/ipc/agent-scope.js', () => ({
  // keep/decorate 两个回调由本 mock 真实调用（产品内同款语义：作用域过滤 + 目录映射注入）
  listScopedAgents: async (
    keep: (scope: 'list' | 'novel' | 'both') => boolean,
    decorate: (agentId: string) => { directory: string | null; trigger: 'auto' | 'manual' },
  ) => {
    if (state.listAgentsError) throw state.listAgentsError
    return state.agents
      .filter(agent => keep(agent.scope))
      .map(agent => ({ ...agent, ...decorate(agent.agentId) }))
  },
}))

vi.mock('../../../../src/main/pipeline/definition-store.js', () => ({
  listPipelines: async () => state.pipelines,
  getPipeline: async (_cwd: string, _novelId: string, pipelineId: string) => state.pipelineById.get(pipelineId) ?? null,
}))

vi.mock('../../../../src/main/pipeline/compile.js', () => ({
  compilePlan: async (definition: unknown, cwd: string, params: unknown) => {
    state.compileCalls.push({ definition, cwd, params })
    if (state.compileError) throw state.compileError
    return { plan: { units: state.compiledUnits }, warnings: [] }
  },
}))

vi.mock('../../../../src/main/pipeline/engine.js', () => ({
  cancelPipelineAutoResume: () => undefined,
  Engine: {
    hasActiveRun: (novelId: string) => state.activeNovels.has(novelId),
    begin: (input: Record<string, unknown>) => {
      state.begins.push(input)
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
    liveRun: (novelId: string, runId: string) => state.liveRuns.get(`${novelId}::${runId}`),
    handleOf: (novelId: string, runId: string) => state.handles.get(`${novelId}::${runId}`),
    resume: (input: Record<string, unknown>) => {
      state.begins.push(input)
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
  },
}))

vi.mock('../../../../src/main/pipeline/run-registry.js', () => ({
  hasActiveRun: (novelId: string) => state.activeNovels.has(novelId),
  activeRunHandle: (novelId: string, runId: string) => state.handles.get(`${novelId}::${runId}`),
  liveRun: (novelId: string, runId: string) => state.liveRuns.get(`${novelId}::${runId}`) ?? null,
  liveRunsForNovel: (novelId: string) => [...state.liveRuns.entries()]
    .filter(([key]) => key.startsWith(`${novelId}::`))
    .map(([, run]) => run),
}))

vi.mock('../../../../src/main/agent/import-staging.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../src/main/agent/import-staging.js')>()),
  isImportRunning: () => false,
  isImportBusy: async () => false,
}))

vi.mock('../../../../src/main/pipeline/records.js', () => ({
  listRuns: async () => state.runs,
  readRun: async (_cwd: string, _novelId: string, runId: string) => state.runById.get(runId) ?? null,
  readAuthoringState: async () => undefined,
  readPlanSnapshot: async () => ({ units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }),
  abortPausedRun: async () => false,
  hasPausedRun: async () => false,
  hasForeignLiveLease: async () => false,
  isRunLeaseLive: () => false,
  // 恢复路径租约先行（command-bus 取得启动锁后立即起租约）：桩为无操作
  startRunLease: () => undefined,
  endRunLease: () => undefined,
  stripRunConversations: (run: unknown) => run,
  newRunId: () => state.runId,
}))
vi.mock('../../../../src/main/pipeline/start-lock.js', () => ({
  acquirePipelineStartLock: () => true,
  releasePipelineStartLock: () => undefined,
}))

vi.mock('../../../../src/main/mcp-server/task-id.js', () => ({
  newMcpTaskId: () => `mcp-task-${(state.taskSeq += 1)}`,
}))

vi.mock('../../../../src/main/window-manager.js', () => ({ WindowManager: class {} }))

const { registerMcpTools } = await import('../../../../src/main/mcp-server/tools.js')
const { attachMcpServerWindowManager, detachMcpServerWindowManager } =
  await import('../../../../src/main/mcp-server/window-manager.js')
const { getWorkspaceChatTask: getMcpChatTask, abortWorkspaceChatTask: abortMcpChatTask } =
  await import('../../../../src/main/workspace-tools/capabilities.js')
const { beginChapterDraft, chapterDraftSnapshot } = await import('../../../../src/main/agent/chapter-draft.js')

// ── 假 server：逐工具收集 handler ──────────────────────────────────────────

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>

const tools = new Map<string, ToolHandler>()

registerMcpTools({
  registerTool: (name: string, _config: unknown, handler: ToolHandler) => { tools.set(name, handler) },
} as unknown as McpServer)

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const handler = tools.get(name)
  if (!handler) throw new Error(`工具未注册：${name}`)
  return handler(args)
}

/** 成功响应文本（结构化数据为 JSON 文本） */
function text(result: ToolResult): string {
  return result.content[0]?.text ?? ''
}

/** 成功响应的 JSON 载荷 */
function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(text(result)) as Record<string, unknown>
}

/** 拒绝响应文本（isError 必为 true） */
function rejection(result: ToolResult): string {
  expect(result.isError).toBe(true)
  return text(result)
}

/** 排空后台任务与微任务（对话任务是「函数返回即带 taskId」的异步链路） */
async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

/** 起一轮对话并取回执 taskId */
async function startTask(args: Record<string, unknown>): Promise<string> {
  const result = await call('chat', args)
  expect(result.isError).toBeUndefined()
  const body = payload(result) as { taskId: string; status: string }
  expect(body.taskId).toMatch(/^mcp-task-\d+$/)
  // 长任务语义：回执只带 taskId 与当时态，后台轮转可能在返回前已经跑完
  expect(['running', 'done']).toContain(body.status)
  return body.taskId
}

let root: string
let novelDir: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-tools-'))
  novelDir = join(root, 'n1')
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(novelDir, C().dirNames.design, C().dirNames.worldview), { recursive: true })
  await mkdir(join(root, '资料'), { recursive: true })
  await mkdir(join(root, '.inkmind'), { recursive: true })
  await writeFile(join(root, '总纲.md'), '# 总纲\n', 'utf-8')
  await writeFile(join(novelDir, '正文', '第1章.txt'), '第一章正文\n', 'utf-8')
})

afterAll(async () => {
  await rmWithRetry(root)
})

beforeEach(() => {
  state.workspaceRoot = root
  state.novels = []
  state.novelRecords = new Map([['n1', { id: 'n1', name: '甲书', author: '作者甲', path: novelDir } satisfies NovelStub]])
  state.listNovelsError = null
  state.agents = []
  state.listAgentsError = null
  state.entryNames = []
  state.entryNamesCalls = []
  state.textFiles = []
  state.textFilesCalls = []
  state.writeCalls = []
  state.writeError = null
  state.toolCalls = []
  state.systemPrompts = []
  state.sessionOptions = null
  state.emit = null
  state.unsubscribed = 0
  state.sessionAborts = 0
  state.abortError = false
  state.promptCalls = []
  state.guardProbe = null
  state.promptGate = null
  state.promptError = null
  state.disposeError = null
  state.pipelines = []
  state.pipelineById = new Map()
  state.compileCalls = []
  state.compileError = null
  state.compiledUnits = [{ key: 'u1' }, { key: 'u2' }]
  state.activeNovels = new Set()
  state.begins = []
  state.liveRuns = new Map()
  state.handles = new Map()
  state.runs = []
  state.runById = new Map()
  state.versionListCalls = []
  state.versionItems = []
  state.versionListError = null
  state.versionDiffError = null
  state.rollbackError = null
  state.logLines = []
})

// ── 一、小说清单与文件面（与窗口管理器无关）────────────────────────────────

describe('对外 MCP 工具：工作空间与文件面', () => {
  it('工作空间未初始化时列小说按中文原因拒绝', async () => {
    state.workspaceRoot = null
    expect(rejection(await call('list_novels'))).toBe(C().uiMessages.workspaceNotReady)
  })

  it('列小说透出 id、名称、作者、目录与作品类型五个字段', async () => {
    state.novels = [{ id: 'n1', name: '甲书', author: '作者甲', path: novelDir }]
    expect(payload(await call('list_novels'))).toEqual([{ id: 'n1', name: '甲书', author: '作者甲', path: novelDir, kind: 'novel' }])
  })

  it('列小说遇到 Error 与非 Error 抛值都转成拒绝文本', async () => {
    state.listNovelsError = new Error('台账读取失败')
    expect(rejection(await call('list_novels'))).toBe('台账读取失败')
    state.listNovelsError = '字符串原因'
    expect(rejection(await call('list_novels'))).toBe('字符串原因')
  })

  it('列目录缺省路径按工作空间根展开，空串同样归根', async () => {
    state.entryNames = ['总纲.md', 'n1']
    expect(payload(await call('list_files'))).toEqual({ path: '.', entries: ['总纲.md', 'n1'] })
    expect(payload(await call('list_files', { path: '' }))).toEqual({ path: '.', entries: ['总纲.md', 'n1'] })
    expect(state.entryNamesCalls).toEqual([
      { cwd: root, dir: '.' },
      { cwd: root, dir: '.' },
    ])
  })

  it('列目录逐层下钻子目录', async () => {
    state.entryNames = ['第1章.txt']
    expect(payload(await call('list_files', { path: 'n1/正文' }))).toEqual({ path: 'n1/正文', entries: ['第1章.txt'] })
    expect(state.entryNamesCalls).toEqual([{ cwd: root, dir: 'n1/正文' }])
  })

  it('列目录命中文件、越界路径与应用配置目录一律拒绝', async () => {
    expect(rejection(await call('list_files', { path: '总纲.md' }))).toBe('总纲.md 不是目录')
    expect(rejection(await call('list_files', { path: '../逃逸' }))).toContain('越界')
    expect(rejection(await call('list_files', { path: '.inkmind' }))).toContain('应用配置目录')
  })

  it('列小说文件按小说目录列自然序文本文件，未命中记录按中文原因拒绝', async () => {
    state.textFiles = ['正文/第1章.txt', '设计/封面设计/封面提示词.md']
    expect(payload(await call('list_novel_files', { novelId: 'n1' }))).toEqual({ files: state.textFiles })
    expect(state.textFilesCalls).toEqual([{ cwd: novelDir, dir: '.' }])
    expect(rejection(await call('list_novel_files', { novelId: 'nope' }))).toBe('小说不存在：nope')
  })

  it('读文件返回工作空间相对路径与全文，超长内容按上限截断', async () => {
    expect(payload(await call('read_file', { path: '总纲.md' }))).toEqual({ path: '总纲.md', content: '# 总纲\n' })
    const limit = C().mcpServer.maxOutputChars
    await writeFile(join(root, '资料', '长文.md'), '甲'.repeat(limit + 500), 'utf-8')
    const clipped = text(await call('read_file', { path: '资料/长文.md' }))
    expect(clipped).toContain('…（已截断，原文 ')
    expect(clipped.length).toBeLessThan(limit + 200)
  })

  it('读文件对非法相对路径、目录形态与不存在路径给出各自的中文原因', async () => {
    expect(rejection(await call('read_file', { path: '../逃逸.md' }))).toBe('路径无效')
    expect(rejection(await call('read_file', { path: '资料' }))).toBe('文件不存在：资料')
    expect(rejection(await call('read_file', { path: '资料/缺失.md' }))).toContain('路径不存在')
  })

  it('读文件超过读取上限：中文拒绝（与桌面端 read 工具同一常量）', async () => {
    await writeFile(join(root, '资料', '超大.md'), Buffer.alloc(C().limits.readMaxBytes + 1, 0x61))
    expect(rejection(await call('read_file', { path: '资料/超大.md' }))).toContain('文件过大')
  })

  it('写文件恒按直写车道的小说重键规则归属（工具不预解析小说台账）', async () => {
    const result = await call('write_file', { path: 'n1/设计/角色设计/新卡.md', content: '角色\n' })
    expect(payload(result)).toEqual({ filePath: 'n1/设计/角色设计/新卡.md', versionId: 'v-1' })
    expect(state.writeCalls[0]).toMatchObject({
      cwd: root,
      novelId: C().globalAssistant.sessionId,
      relPath: 'n1/设计/角色设计/新卡.md',
      content: '角色\n',
      agentId: C().globalAssistant.agentId,
    })
    expect(state.writeCalls[0]?.taskId).toMatch(/^mcp-task-\d+$/)
  })

  it('正文路径按小说重键后改道章节事务（write_file 不是正文写入车道）', async () => {
    const result = await call('write_file', { path: 'n1/正文/第2章.txt', content: '第二章\n' })
    expect(rejection(result)).toBe(C().uiMessages.writeRefusesBodyPath)
    expect(state.writeCalls).toHaveLength(0)
  })

  it('剧本正文路径同样改道 script 事务（write_file 不做整集覆盖）', async () => {
    const result = await call('write_file', { path: `${C().dirNames.screenplayBody}/0001-夜雨.script`, content: 'x' })
    expect(rejection(result)).toBe(C().uiMessages.writeRefusesScriptPath)
    expect(state.writeCalls).toHaveLength(0)
  })

  it('写文件未命中小说目录名与空路径都按工作空间根会话归属（非法形态由直写车道自己拒）', async () => {
    await call('write_file', { path: '临时/草稿.md', content: '草稿\n' })
    expect(state.writeCalls[0]).toMatchObject({ cwd: root, novelId: C().globalAssistant.sessionId })
    await call('write_file', { path: '', content: '空路径\n' })
    expect(state.writeCalls[1]).toMatchObject({ cwd: root, novelId: C().globalAssistant.sessionId, relPath: '' })
  })

  it('写文件失败按拒绝文本回报，直写车道的异常不外泄为堆栈', async () => {
    state.writeError = new Error('写入目标路径无效')
    expect(rejection(await call('write_file', { path: 'x.md', content: 'x' }))).toBe('写入目标路径无效')
  })

  it('列代理按作用域过滤并透出 id 与名称', async () => {
    state.agents = [
      { agentId: 'writer', label: '执笔', scope: 'novel' },
      { agentId: 'global', label: '全局助手', scope: 'both' },
      { agentId: 'clerk', label: '列表专属', scope: 'list' },
    ]
    expect(payload(await call('list_agents'))).toEqual([
      { id: 'writer', label: '执笔' },
      { id: 'global', label: '全局助手' },
    ])
  })

  it('列代理传 novelId 时按作品类型过滤；chat 拒绝不适用于当前项目类型的代理', async () => {
    state.agents = [
      { agentId: 'writer', label: '执笔', scope: 'novel' },
      { agentId: 'screenwriter', label: '编剧', scope: 'novel' },
      { agentId: 'global', label: '全局助手', scope: 'both' },
    ]
    // 小说项目：不出现剧本专属代理 screenwriter
    expect(payload(await call('list_agents', { novelId: 'n1' }))).toEqual([
      { id: 'writer', label: '执笔' },
      { id: 'global', label: '全局助手' },
    ])
    // 剧本项目：不出现小说专属代理 writer
    const screenplayDir = join(root, 'sc-1')
    await mkdir(join(screenplayDir, '集纲'), { recursive: true })
    state.novelRecords.set('n2', { id: 'n2', name: '剧本甲', author: '', path: screenplayDir })
    expect(payload(await call('list_agents', { novelId: 'n2' }))).toEqual([
      { id: 'screenwriter', label: '编剧' },
      { id: 'global', label: '全局助手' },
    ])
    expect(rejection(await call('chat', { novelId: 'n2', agentId: 'writer', text: '在吗' })))
      .toBe('代理「writer」不适用于当前剧本项目')
    expect(rejection(await call('chat', { novelId: 'n1', agentId: 'screenwriter', text: '在吗' })))
      .toBe('代理「screenwriter」不适用于当前小说项目')
  })

  it('列代理失败按拒绝文本回报', async () => {
    state.listAgentsError = new Error('代理清单读取失败')
    expect(rejection(await call('list_agents'))).toBe('代理清单读取失败')
  })
})

// ── 二、窗口管理器尚未登记时的启动前置门 ───────────────────────────────────

describe('对外 MCP 工具：窗口管理器未就绪', () => {
  it('run_pipeline 在窗口管理器未登记时拒绝启动（不静默半启动）', async () => {
    state.pipelineById.set('p1', { id: 'p1', name: '流水线', blocks: [{ id: 'a' }] })
    expect(rejection(await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' }))).toBe('窗口管理器未就绪')
    expect(state.compileCalls).toHaveLength(1)
    expect(state.begins).toEqual([])
  })

  it('登记后可启动，解除登记后同一守卫再次生效（单向赋值必须有复位口）', async () => {
    state.pipelineById.set('p1', { id: 'p1', name: '流水线', blocks: [{ id: 'a' }] })
    attachMcpServerWindowManager({ registerBackgroundCwd: () => undefined, unregisterBackgroundCwd: () => undefined } as never)
    expect(payload(await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' })).runId).toBeTruthy()
    expect(state.begins).toHaveLength(1)
    // 退出流程解除登记后，同进程内该拒绝分支必须还能再次被构造出来
    detachMcpServerWindowManager()
    expect(rejection(await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' }))).toBe('窗口管理器未就绪')
    expect(state.begins).toHaveLength(1)
  })
})

// ── 三、对话任务（窗口管理器登记前后两种形态）──────────────────────────────

describe('对外 MCP 工具：对话任务', () => {
  it('chat 命中小说域代理即回执 taskId，后台跑完给出文本与终态', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({
      taskId,
      novelId: 'n1',
      agentId: 'writer',
      status: 'done',
      text: '模型答复',
    })
    expect(payload(await call('chat_status', { taskId })).finishedAt).toEqual(expect.any(String))
    // 会话面：绑定表工具面 × 运行注册表求交 + 代理 persona（经官方 persona 行聚合）+ 会话身份
    expect(state.toolCalls[0]).toMatchObject({
      inkmindDir: join(root, '.inkmind'),
      agentId: 'writer',
      registered: ['read', 'write', 'count_words'],
    })
    expect(state.systemPrompts).toEqual([{ agentDir: join(root, '.inkmind'), agentId: 'writer' }])
    expect(state.sessionOptions).toMatchObject({
      cwd: novelDir,
      agentId: 'writer',
      // 「同一 sessionId 续聊同一上下文」：persistentId 经 chat 能力专属前缀派生（不与渲染层会话键撞键）
      persistentId: `inkmind:n1::${C().paths.chatCapabilitySessionPrefix}${C().paths.agentSessionPrefix}writer`,
      scope: { novelId: 'n1', sessionId: `${C().paths.agentSessionPrefix}writer`, taskId, hostSurface: 'list' },
      domain: 'novel',
      persona: { prefix: '你是writer', suffix: '代理收尾段', complete: false, includeRuntimeContext: true },
    })
    expect(state.promptCalls[0]?.text).toBe('写第一章')
    // 续接守卫：已有可见产出（流式文本）→ hasOutput 为真、未中止
    expect(state.guardProbe).toEqual({ hasOutput: true, aborted: false })
    expect(state.unsubscribed).toBe(1)
    expect(state.logLines.some(line => line.message.includes('chat_start novel=n1 agent=writer tools=3'))).toBe(true)
  })

  it('chat 任务终态释放本任务名下的在途章节草稿（残留会让该章此后整篇写入被拒）', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    const scope = state.sessionOptions!.scope!
    expect(scope.taskId).toBe(taskId)
    const begun = beginChapterDraft({ novelId: 'n1', cwd: novelDir, ownerTaskId: scope.taskId }, { novelId: 'n1', cwd: novelDir }, '正文/第1章.txt')
    if (!begun.ok) throw new Error(begun.reason)
    // 任务在途：草稿在册，同文件整篇写入此刻会被 chapterWriteDraftInFlight 拒绝
    expect(chapterDraftSnapshot(begun.draftId)).not.toBeNull()
    releasePrompt()
    await flush()
    // 任务终态即释放：不释放则该文件在进程内永久「有未提交草稿」
    expect(chapterDraftSnapshot(begun.draftId)).toBeNull()
  })

  it('chat 章节事务记账：未观察基线为 null，read 后建立观察台账', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    const options = state.sessionOptions!
    expect(await options.getWriteBaseline?.('正文/第1章.txt')).toBeNull()
    options.onRead?.({ relPath: '正文/第1章.txt', content: '第一章正文\n' })
    expect(await options.getWriteBaseline?.('正文/第1章.txt')).toBe('第一章正文\n')
    options.onFileCommitted?.({
      relPath: '正文/第1章.txt',
      filePath: '正文/第1章.txt',
      cwd: novelDir,
      content: '第一章正文\n（章节事务提交）',
      operation: 'replace',
      fileChange: {
        versionId: 'v-chapter',
        filePath: '正文/第1章.txt',
        operation: 'replace',
        addedLines: 1,
        removedLines: 0,
        lineChanges: 1,
        taskId,
      },
    })
    expect(await options.getWriteBaseline?.('正文/第1章.txt')).toBe('第一章正文\n（章节事务提交）')
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({
      fileChanges: [{ filePath: '正文/第1章.txt', operation: 'replace' }],
    })
  })

  it('chat 同一 sessionId 续聊时沿用该会话键', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '继续', sessionId: 'inkmind:n1::续聊键' })
    await flush()
    expect(state.sessionOptions?.scope?.sessionId).toBe('inkmind:n1::续聊键')
    expect(state.sessionOptions?.persistentId)
      .toBe(`inkmind:n1::${C().paths.chatCapabilitySessionPrefix}inkmind:n1::续聊键`)
    expect(getMcpChatTask(taskId)?.status).toBe('done')
  })

  it('chat 同一会话已有在途任务时拒绝并发（持久会话不容同键并跑），他键与收尾后不受影响', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    await startTask({ novelId: 'n1', agentId: 'writer', text: '第一轮', sessionId: 's1' })
    await flush()
    // 同键在途：中文拒绝且不登记新任务
    expect(rejection(await call('chat', { novelId: 'n1', agentId: 'writer', text: '插话', sessionId: 's1' })))
      .toContain('已有在途对话任务')
    // 异键不受闸影响
    const otherTask = await startTask({ novelId: 'n1', agentId: 'writer', text: '另一会话', sessionId: 's2' })
    expect(otherTask).toBeTruthy()
    // 在途任务收尾后同键可再次发起（续聊同一持久上下文）
    releasePrompt()
    await flush()
    const resumedTaskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '第二轮', sessionId: 's1' })
    await flush()
    expect(getMcpChatTask(resumedTaskId)?.status).toBe('done')
  })

  it('chat 的代理不在小说域时按中文原因拒绝，不登记任务', async () => {
    state.agents = [{ agentId: 'clerk', label: '列表专属', scope: 'list' }]
    expect(rejection(await call('chat', { novelId: 'n1', agentId: 'clerk', text: '在吗' })))
      .toBe('代理「clerk」不可在小说工作台使用')
    expect(getMcpChatTask('mcp-task-999')).toBeUndefined()
  })

  it('chat 未命中小说与运行期失败分别落到拒绝与任务 error 终态', async () => {
    expect(rejection(await call('chat', { novelId: 'nope', agentId: 'writer', text: '在吗' }))).toBe('小说不存在：nope')
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    state.promptError = new Error('模型请求失败')
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({ status: 'error', error: '模型请求失败' })
    expect(state.logLines.some(line => line.message.includes('chat_failed novel=n1 agent=writer: 模型请求失败'))).toBe(true)
  })

  it('chat_status 对未知或已淘汰的任务给出过期文案', async () => {
    expect(rejection(await call('chat_status', { taskId: 'mcp-task-不存在' }))).toBe('任务不存在或已过期：mcp-task-不存在')
  })

  it('chat_abort 只对在途任务回执中止成功，终态任务回执 false', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    expect(payload(await call('chat_abort', { taskId: 'mcp-task-不存在' }))).toEqual({ aborted: false })
    expect(abortMcpChatTask('mcp-task-不存在')).toBe(false)

    // 在途任务：对话停在 prompt 闸门时中止，回执成功且终态为 aborted（不冒充完成）
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    expect(abortMcpChatTask(taskId)).toBe(true)
    // 中止必须真正落到在途会话（只设标志不会让挂起的模型调用返回）
    expect(state.sessionAborts).toBeGreaterThanOrEqual(1)
    releasePrompt()
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({ status: 'aborted' })
    expect(state.guardProbe).toEqual({ hasOutput: true, aborted: true })
    // 终态任务的控制器已在收尾释放 → 再中止回执 false
    expect(payload(await call('chat_abort', { taskId }))).toEqual({ aborted: false })
  })

  it('会话已销毁时中止抛错只留痕：任务仍按中止收口', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    state.abortError = true
    expect(abortMcpChatTask(taskId)).toBe(true)
    expect(state.logLines.some(line => line.message.includes('chat_abort_failed'))).toBe(true)
    state.abortError = false
    releasePrompt()
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({ status: 'aborted' })
  })

  it('chat 中止与运行期失败同时发生时终态以中止为准（不冒充失败）', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    state.promptError = new Error('模型请求失败')
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    expect(abortMcpChatTask(taskId)).toBe(true)
    releasePrompt()
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({ status: 'aborted', error: '模型请求失败' })
  })

  it('任务超过 chatTimeoutMs 自动中止并按超时错误收口（不永久占用任务表）', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const previous = C()
    setAppConstants({ ...previous, mcpServer: { ...previous.mcpServer, chatTimeoutMs: 20 } })
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    try {
      const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
      await flush()
      await new Promise(resolve => setTimeout(resolve, 60))
      // 到点必须真正中止在途会话，否则挂起的调用永远不会返回
      expect(state.sessionAborts).toBeGreaterThanOrEqual(1)
      releasePrompt()
      await flush()
      expect(payload(await call('chat_status', { taskId }))).toMatchObject({
        status: 'error',
        error: expect.stringContaining('自动中止'),
      })
    } finally {
      setAppConstants(previous)
    }
  })

  it('会话销毁失败不外泄：任务终态照常落定', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    state.disposeError = new Error('销毁失败')
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({ status: 'done' })
  })

  it('任务表只保留最近若干条，超出上限的旧任务按 taskId 淘汰', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const keep = C().mcpServer.chatTaskRetentionLimit
    const taskIds: string[] = []
    for (let index = 0; index <= keep; index += 1) {
      // 逐会话独立 sessionId：持久会话同键并发被并发闸拒绝（见 chat 并发闸用例），淘汰语义只看任务表
      taskIds.push(await startTask({ novelId: 'n1', agentId: 'writer', text: `第${index}轮`, sessionId: `trim-${index}` }))
    }
    await flush()
    expect(getMcpChatTask(taskIds[0]!)).toBeUndefined()
    expect(getMcpChatTask(taskIds[taskIds.length - 1]!)).toMatchObject({ status: 'done' })
  })

  it('运行中的任务不淘汰：表暂时超限也保住控制面，全部终态后才按上限收口', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const keep = C().mcpServer.chatTaskRetentionLimit
    let releasePrompt!: () => void
    state.promptGate = new Promise<void>(resolve => { releasePrompt = resolve })
    const taskIds: string[] = []
    for (let index = 0; index <= keep; index += 1) {
      // 逐会话独立 sessionId：多个在途任务并存属不同会话，同键并发会被并发闸拒绝
      taskIds.push(await startTask({ novelId: 'n1', agentId: 'writer', text: `第${index}轮`, sessionId: `retain-${index}` }))
    }
    // 在途（prompt 闸未放行）：运行中的任务被裁掉会让外部客户端失去 abort/status 控制面
    for (const taskId of taskIds) expect(getMcpChatTask(taskId)?.status).toBe('running')
    releasePrompt()
    await flush()
    expect(getMcpChatTask(taskIds[0]!)).toBeUndefined()
    expect(getMcpChatTask(taskIds[taskIds.length - 1]!)).toMatchObject({ status: 'done' })
  })
})

// ── 四、窗口管理器登记后的对话写入车道与流水线启动 ─────────────────────────

describe('对外 MCP 工具：后台 cwd 登记与直写车道', () => {
  const registeredCwds: Array<[string, string]> = []
  const unregisteredCwds: string[] = []
  const sent: string[] = []

  beforeEach(() => {
    registeredCwds.length = 0
    unregisteredCwds.length = 0
    sent.length = 0
    attachMcpServerWindowManager({
      registerBackgroundCwd: (novelId: string, cwd: string) => { registeredCwds.push([novelId, cwd]) },
      unregisterBackgroundCwd: (novelId: string) => { unregisteredCwds.push(novelId) },
      getWebContents: () => ({ send: (channel: string) => { sent.push(channel) } }),
    } as never)
  })

  it('chat 启动时后台登记 cwd，收尾时注销', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    expect(registeredCwds).toEqual([['n1', novelDir]])
    await flush()
    expect(unregisteredCwds).toEqual(['n1'])
  })

  it('直写车道按写入前存在性回执新建或覆盖，并向窗口推送文件变更', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    const onWrite = state.sessionOptions?.onWrite
    expect(onWrite).toBeTypeOf('function')

    // 新建：目标此前不存在，未观察基线 = null
    expect(await onWrite!({ relPath: '正文/第2章.txt', content: '第二章\n' })).toEqual({ filePath: '正文/第2章.txt' })
    // 覆盖：模型必须先 read 建立观察基线，不能按写入时刻现值无条件覆盖
    state.sessionOptions?.onRead?.({ relPath: '正文/第1章.txt', content: '第一章正文\n' })
    expect(await onWrite!({ relPath: '正文/第1章.txt', content: '第一章改写\n' })).toEqual({ filePath: '正文/第1章.txt' })

    expect(state.writeCalls).toHaveLength(2)
    expect(state.writeCalls[0]).toMatchObject({
      cwd: novelDir,
      novelId: 'n1',
      relPath: '正文/第2章.txt',
      content: '第二章\n',
      agentId: 'writer',
      taskId,
      baseline: null,
    })
    expect(state.writeCalls[1]).toMatchObject({ relPath: '正文/第1章.txt', baseline: '第一章正文\n' })
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({
      fileChanges: [
        { filePath: '正文/第2章.txt', operation: 'create' },
        { filePath: '正文/第1章.txt', operation: 'replace' },
      ],
    })
    expect(sent).toEqual([C().ipcChannels.AGENT_FILE_CHANGE, C().ipcChannels.AGENT_FILE_CHANGE])
  })

  it('直写车道未观察既有文件时拒绝覆盖，read 后允许写', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    const onWrite = state.sessionOptions?.onWrite!
    await expect(onWrite({ relPath: '正文/第1章.txt', content: '未观察覆盖\n' })).rejects.toThrow(C().uiMessages.writeTargetNotObserved)
    expect(await readFile(join(novelDir, '正文', '第1章.txt'), 'utf-8')).toBe('第一章正文\n')
    state.sessionOptions?.onRead?.({ relPath: '正文/第1章.txt', content: '第一章正文\n' })
    await expect(onWrite({ relPath: '正文/第1章.txt', content: '观察后覆盖\n' })).resolves.toEqual({ filePath: '正文/第1章.txt' })
  })

  it('直写车道在任务收尾之后仍可记账（写入清单按 taskId 归集）', async () => {
    state.agents = [{ agentId: 'writer', label: '执笔', scope: 'novel' }]
    const taskId = await startTask({ novelId: 'n1', agentId: 'writer', text: '写第一章' })
    await flush()
    sent.length = 0
    await state.sessionOptions?.onWrite!({ relPath: '正文/第3章.txt', content: '第三章\n' })
    expect(sent).toEqual([C().ipcChannels.AGENT_FILE_CHANGE])
    expect(payload(await call('chat_status', { taskId }))).toMatchObject({
      fileChanges: [{ filePath: '正文/第3章.txt', operation: 'create' }],
    })
  })

  it('run_pipeline 编译通过后启动运行并回执 runId 与单元键', async () => {
    state.pipelineById.set('p1', { id: 'p1', name: '长篇流水线', description: '逐章推进', blocks: [{ id: 'a' }] })
    const result = await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1', input: '续写第一章', limit: 3 })
    expect(payload(result)).toEqual({ runId: 'run-1', unitKeys: ['u1', 'u2'] })
    expect(state.compileCalls[0]).toMatchObject({
      definition: { id: 'p1' },
      cwd: novelDir,
      params: { input: '续写第一章', limit: 3 },
    })
    expect(state.begins[0]).toMatchObject({
      runId: 'run-1',
      pipelineId: 'p1',
      pipelineName: '长篇流水线',
      cwd: novelDir,
      novelId: 'n1',
      agentDir: join(root, '.inkmind'),
      params: { input: '续写第一章', limit: 3 },
    })
    // 后台 cwd 登记由引擎统一持有/释放（本文件桩化 Engine，登记成对性由 engine.spec 钉住）
    expect(state.logLines.some(line => line.message.includes('pipeline_run_started novel=n1 pipeline=p1 run=run-1'))).toBe(true)
  })

  it('run_pipeline 省略输入与 limit 时不向编排层塞空参数', async () => {
    state.pipelineById.set('p1', { id: 'p1', name: '流水线', blocks: [] })
    await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' })
    expect((state.compileCalls[0] as { params: unknown }).params).toEqual({})
  })

  it('run_pipeline 的任务输入原样透传编排层（上限硬拒收敛在 compilePlan 入口，本层不再截断）', async () => {
    state.pipelineById.set('p1', { id: 'p1', name: '流水线', blocks: [] })
    const input = '甲'.repeat(C().pipeline.inputMaxLength + 300)
    await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1', input })
    const params = (state.compileCalls[0] as { params: { input: string } }).params
    expect(params.input).toBe(input)
  })

  it('run_pipeline 的并发互斥、定义缺失、编排失败与小说缺失逐条拒绝', async () => {
    state.activeNovels.add('n1')
    expect(rejection(await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' }))).toBe('同一部作品同时只允许一条流水线运行')
    state.activeNovels.delete('n1')

    expect(rejection(await call('run_pipeline', { novelId: 'n1', pipelineId: 'missing' }))).toBe('流水线不存在')

    state.pipelineById.set('p1', { id: 'p1', name: '流水线', blocks: [] })
    state.compileError = new Error('流水线没有可执行单元')
    expect(rejection(await call('run_pipeline', { novelId: 'n1', pipelineId: 'p1' }))).toBe('流水线没有可执行单元')
    state.compileError = null

    expect(rejection(await call('run_pipeline', { novelId: 'nope', pipelineId: 'p1' }))).toBe('小说不存在：nope')
  })
})

// ── 五、流水线运行面与运行记录 ─────────────────────────────────────────────

describe('对外 MCP 工具：流水线运行面', () => {
  beforeEach(() => {
    attachMcpServerWindowManager({ registerBackgroundCwd: () => undefined, unregisterBackgroundCwd: () => undefined } as never)
  })

  it('pipeline_status 运行中读内存态，终态读运行记录，两者皆无则回执未找到', async () => {
    state.liveRuns.set('n1::run-1', { runId: 'run-1', status: 'running', unitCount: 2 })
    expect(payload(await call('pipeline_status', { novelId: 'n1', runId: 'run-1' })))
      .toEqual({ runId: 'run-1', status: 'running', units: [] })

    state.liveRuns.delete('n1::run-1')
    state.runById.set('run-2', { runId: 'run-2', status: 'completed' })
    expect(payload(await call('pipeline_status', { novelId: 'n1', runId: 'run-2' })))
      .toEqual({ runId: 'run-2', status: 'completed', units: [] })

    expect(payload(await call('pipeline_status', { novelId: 'n1', runId: 'run-9' })))
      .toEqual({ found: false, runId: 'run-9' })

    expect(rejection(await call('pipeline_status', { novelId: 'nope', runId: 'run-1' }))).toBe('小说不存在：nope')
    expect(rejection(await call('pipeline_status', { novelId: 'n1', runId: '../outside' }))).toContain('运行 ID 无效')
  })

  it('pipeline_abort 对在途运行真中止，对已终态或无运行回执 false', async () => {
    const aborts: string[] = []
    state.handles.set('n1::run-1', { status: () => 'running', abort: () => { aborts.push('run-1') }, settled: async () => undefined })
    expect(payload(await call('pipeline_abort', { novelId: 'n1', runId: 'run-1' }))).toEqual({ aborted: true })
    expect(aborts).toEqual(['run-1'])

    state.handles.set('n1::run-2', { status: () => 'pending', abort: () => { aborts.push('run-2') }, settled: async () => undefined })
    expect(payload(await call('pipeline_abort', { novelId: 'n1', runId: 'run-2' }))).toEqual({ aborted: true })

    state.handles.set('n1::run-3', { status: () => 'completed', abort: () => { aborts.push('run-3') }, settled: async () => undefined })
    expect(payload(await call('pipeline_abort', { novelId: 'n1', runId: 'run-3' }))).toEqual({ aborted: false })

    expect(payload(await call('pipeline_abort', { novelId: 'n1', runId: 'run-4' }))).toEqual({ aborted: false })
    expect(aborts).toEqual(['run-1', 'run-2'])

    expect(rejection(await call('pipeline_abort', { novelId: 'nope', runId: 'run-1' }))).toBe('小说不存在：nope')
  })

  it('pause_pipeline 把模式交给句柄；无句柄回执 false', async () => {
    const pause = vi.fn(async () => true)
    state.handles.set('n1::run-p', { status: () => 'running', abort: () => undefined, pause, settled: async () => undefined })
    expect(payload(await call('pause_pipeline', { novelId: 'n1', runId: 'run-p', mode: 'force' }))).toEqual({ paused: true })
    expect(pause).toHaveBeenCalledWith('force')
    expect(payload(await call('pause_pipeline', { novelId: 'n1', runId: 'missing' }))).toEqual({ paused: false })
  })

  it('resume_pipeline 继续暂停记录；非暂停或缺失回执 false', async () => {
    state.runById.set('run-r', {
      runId: 'run-r', pipelineId: 'p1', novelId: 'n1', status: 'paused', schemaVersion: 2,
      startedAt: '2026-01-01T00:00:00.000Z', units: {}, plannedUnitCount: 0,
      attempt: 1, resumeCount: 0, activeMs: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    } as never)
    expect(payload(await call('resume_pipeline', { novelId: 'n1', runId: 'run-r' }))).toEqual({ resumed: true })
    expect(payload(await call('resume_pipeline', { novelId: 'n1', runId: 'missing' }))).toEqual({ resumed: false })
  })

  it('list_pipeline_runs 透出运行摘要，缺省字段归 null', async () => {
    state.runs = [
      { runId: 'run-1', pipelineId: 'p1', status: 'completed', startedAt: '2026-01-01T00:00:00.000Z' },
      {
        runId: 'run-2',
        pipelineId: 'p2',
        status: 'failed',
        startedAt: '2026-01-02T00:00:00.000Z',
        finishedAt: '2026-01-02T00:05:00.000Z',
        terminalReason: 'budget-exhausted',
        pauseReason: null,
        retryAt: null,
        lastError: null,
      },
    ]
    state.liveRuns.set('n1::run-live', {
      runId: 'run-live', pipelineId: 'p3', status: 'paused', startedAt: '2026-01-03T00:00:00.000Z',
      pauseReason: 'network', retryAt: '2026-01-03T00:01:00.000Z',
    })
    expect(payload(await call('list_pipeline_runs', { novelId: 'n1' }))).toEqual([
      {
        runId: 'run-live', pipelineId: 'p3', status: 'paused', startedAt: '2026-01-03T00:00:00.000Z',
        finishedAt: null, terminalReason: null, pauseReason: 'network', retryAt: '2026-01-03T00:01:00.000Z', lastError: null,
      },
      {
        runId: 'run-1',
        pipelineId: 'p1',
        status: 'completed',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
        terminalReason: null,
        pauseReason: null,
        retryAt: null,
        lastError: null,
      },
      {
        runId: 'run-2',
        pipelineId: 'p2',
        status: 'failed',
        startedAt: '2026-01-02T00:00:00.000Z',
        finishedAt: '2026-01-02T00:05:00.000Z',
        terminalReason: 'budget-exhausted',
        pauseReason: null,
        retryAt: null,
        lastError: null,
      },
    ])
    expect(rejection(await call('list_pipeline_runs', { novelId: 'nope' }))).toBe('小说不存在：nope')
  })

  it('list_pipelines 透出区块数，说明缺省归空串', async () => {
    state.pipelines = [
      { id: 'p1', name: '长篇', description: '逐章', blocks: [{ id: 'a' }, { id: 'b' }] },
      { id: 'p2', name: '空白骨架', blocks: [] },
    ]
    expect(payload(await call('list_pipelines', { novelId: 'n1' }))).toEqual([
      { id: 'p1', name: '长篇', description: '逐章', blockCount: 2 },
      { id: 'p2', name: '空白骨架', description: '', blockCount: 0 },
    ])
    expect(rejection(await call('list_pipelines', { novelId: 'nope' }))).toBe('小说不存在：nope')
  })
})

// ── 六、版本历史与故事事实 ─────────────────────────────────────────────────

describe('对外 MCP 工具：版本历史与故事事实', () => {
  it('list_versions 缺省 limit 走出厂默认，显式 limit 按值透传', async () => {
    state.versionItems = [{ versionId: 'v-1', filePath: '正文/第1章.txt' }]
    expect(payload(await call('list_versions', { novelId: 'n1' }))).toEqual(state.versionItems)
    expect(state.versionListCalls[0]).toEqual({ limit: C().mcpServer.versionListDefaultLimit })

    await call('list_versions', { novelId: 'n1', limit: 5 })
    expect(state.versionListCalls[1]).toEqual({ limit: 5 })

    expect(rejection(await call('list_versions', { novelId: 'nope' }))).toBe('小说不存在：nope')
  })

  it('list_versions 读失败按拒绝文本回报', async () => {
    state.versionListError = new Error('版本索引损坏')
    expect(rejection(await call('list_versions', { novelId: 'n1' }))).toBe('版本索引损坏')
  })

  it('read_version_diff 透出前后内容，版本缺失按拒绝文本回报', async () => {
    expect(payload(await call('read_version_diff', { novelId: 'n1', versionId: 'v-1' })))
      .toEqual({ versionId: 'v-1', beforeContent: '旧', afterContent: '新' })
    state.versionDiffError = new Error('版本不存在：v-9')
    expect(rejection(await call('read_version_diff', { novelId: 'n1', versionId: 'v-9' }))).toBe('版本不存在：v-9')
    state.versionDiffError = null
    expect(rejection(await call('read_version_diff', { novelId: 'nope', versionId: 'v-1' }))).toBe('小说不存在：nope')
  })

  it('rollback_version 透传目标版本与可选目标内容', async () => {
    expect(payload(await call('rollback_version', { novelId: 'n1', versionId: 'v-1', content: '目标全文' })))
      .toEqual({ success: true, versionId: 'v-1', forced: false, restored: '目标全文' })
    expect(payload(await call('rollback_version', { novelId: 'n1', versionId: 'v-2' })))
      .toEqual({ success: true, versionId: 'v-2', forced: false, restored: null })
    state.rollbackError = new Error('版本内容为空')
    expect(rejection(await call('rollback_version', { novelId: 'n1', versionId: 'v-3' }))).toBe('版本内容为空')
  })
})
