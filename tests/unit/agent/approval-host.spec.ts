/**
 * 权限模式宿主桥单元测试：官方 dsh-user-approval seam 的派发前闸与应答面。
 * 四档与官方权限预设一致：read-only 逐次询问（写入另由沙箱拒绝）；
 * workspace-write 放行工作区内文件操作、范围外交人工；danger-full-access 全放行；
 * auto 交给逐调用模型审查（审查不可用时 fail-closed 转人工）。
 * pre-execute 返回 ask 不推卡，只有 approval/request 应答者才推送审批卡。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  attachApprovalAnswerer,
  attachApprovalWindowManager,
  cancelApprovalsForNovel,
  pendingApprovalHostSurfaceOf,
  pendingApprovalNovelOf,
  resetApprovalHostForTests,
  resolveApproval,
} from '../../../src/main/agent/approval-host.js'
import { readonlyDeniedTool, setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import { getApprovalMode } from '../../../src/main/settings/runtime-settings.js'
import type { ApprovalAskedPayload, ApprovalMode } from '../../../src/shared/types/approval.js'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'

const mocks = vi.hoisted(() => ({
  mode: 'workspace-write' as ApprovalMode,
  modeError: null as Error | null,
  settingsListener: null as ((namespace: string) => void) | null,
  /** auto 档的模型审查裁决（测试注入；默认 ask 走 fail-closed） */
  review: 'ask' as 'allow' | 'ask',
  /** 最近一次审查收到的参数摘要（断言摘要只取短标量） */
  lastReviewParams: null as string | null,
  /** 最近一次审查收到的会话模型路由（selection 投影优先） */
  lastReviewModel: null as { provider: string; model: string } | null,
}))

// auto 档的审查器在派发热路径上调用：单测不让它真去打模型，只按 mocks.review 作答，
// 并把收到的参数摘要记下来供断言（真实审查器行为由 auto-review.spec.ts 覆盖）。
vi.mock('../../../src/main/agent/auto-review.js', () => ({
  reviewToolCall: vi.fn(async (_ctx: unknown, subject: { paramsSummary?: string; model?: { provider: string; model: string } }) => {
    mocks.lastReviewParams = subject.paramsSummary ?? null
    mocks.lastReviewModel = subject.model ?? null
    return mocks.review
  }),
  attachReviewRouteResolver: vi.fn(),
  resetAutoReviewForTests: vi.fn(),
}))

vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  // capabilities 等模块求值期消费的公开段名单，全量 mock 须保留该导出。
  PUBLIC_SETTINGS_SECTION_NAMES: ['writing', 'websearch', 'builtin-tools', 'mcp'] as const,
  getApprovalMode: vi.fn(async () => {
    if (mocks.modeError) throw mocks.modeError
    return mocks.mode
  }),
  onSettingsUpdated: vi.fn((listener: (namespace: string) => void) => {
    mocks.settingsListener = listener
    return () => undefined
  }),
}))

vi.mock('../../../src/main/renderer-events.js', () => ({
  sendRendererEvent: (
    target: { isDestroyed?: () => boolean; send: (channel: string, payload?: unknown) => void },
    channel: string,
    payload?: unknown,
  ) => {
    if (!target || target.isDestroyed?.()) return false
    try {
      target.send(channel, payload)
      return true
    } catch {
      return false
    }
  },
}))

vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

type Listener = (first: unknown, second?: unknown) => unknown
type PreExecuteResult = { kind: string; reason?: string; origin?: string; displayReason?: { zh: string } }

let WORKSPACE = ''
let NOVEL = ''
let NOVEL_TWO = ''
let OUTSIDE = ''
const MUTATING_TOOLS = [
  'write',
  'edit',
  'chapter_write',
  'chapter_patch',
  'chapter_commit',
  'generate_image',
] as const

/** 非文件副作用：沙箱轴不裁决它们，read-only 下照常进审批面 */
const NON_FILE_SIDE_EFFECT_TOOLS = [
  ...C().agents.shellToolNames,
  ...C().agents.skillScriptToolNames,
  C().dsh.workflow.toolName,
  'mcp__demo__mutate',
] as const

let listeners: Map<string, Listener>
let send: ReturnType<typeof vi.fn>
let getHost: ReturnType<typeof vi.fn>

function installHost(windowAvailable = true): void {
  listeners = new Map()
  const ctx = {
    on: (name: string, listener: Listener) => {
      listeners.set(name, listener)
      return () => undefined
    },
  } as unknown as Context
  attachApprovalAnswerer(ctx)
  const webContents = { isDestroyed: () => false, send }
  getHost = vi.fn(() => windowAvailable ? webContents as unknown as Electron.WebContents : null)
  attachApprovalWindowManager({ getConversationHostWebContents: getHost } as unknown as WindowManager)
}

function identity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'novel-writer',
    cwd: NOVEL,
    agentDir: resolve(NOVEL, '.inkmind'),
    scope: { novelId: 'nv-1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: [...MUTATING_TOOLS, ...NON_FILE_SIDE_EFFECT_TOOLS, 'read', 'chapter_begin', 'chapter_append', 'chapter_abort'],
    ...overrides,
  }
}

function registerAgent(config: AgentIdentity = identity()): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, config)
  return agent
}

function listenerOf(name: string): Listener {
  const listener = listeners.get(name)
  if (!listener) throw new Error(`未注册 ${name}`)
  return listener
}

async function preExecute(agent: Agent, name: string, args: unknown = {}): Promise<{ result: PreExecuteResult; next: ReturnType<typeof vi.fn> }> {
  const next = vi.fn(async () => ({ kind: 'allow' }))
  const result = await listenerOf('tools/pre-execute')({ name, agent, callId: 'call-1', arguments: args }, next)
  return { result: result as PreExecuteResult, next }
}

function request(requestInput: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve(listenerOf('approval/request')(requestInput))
}

function askedCalls(): Array<[string, ApprovalAskedPayload]> {
  return send.mock.calls.filter(([channel]) => channel === C().ipcChannels.AGENT_APPROVAL_ASKED) as Array<[string, ApprovalAskedPayload]>
}

function askPayload(index = 0): ApprovalAskedPayload {
  const call = askedCalls()[index]
  if (!call) throw new Error('未推送审批请求')
  return call[1]
}

function settledCalls(): Array<[string, { requestId: string; reason: string }]> {
  return send.mock.calls.filter(([channel]) => channel === C().ipcChannels.AGENT_APPROVAL_SETTLED) as Array<[string, { requestId: string; reason: string }]>
}

describe('approval host', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    WORKSPACE = mkdtempSync(join(tmpdir(), 'inkmind-approval-'))
    NOVEL = join(WORKSPACE, 'novel-one')
    NOVEL_TWO = join(WORKSPACE, 'novel-two')
    OUTSIDE = resolve(WORKSPACE, '..', 'inkmind-approval-outside')
    mkdirSync(join(NOVEL, '.inkmind'), { recursive: true })
    mkdirSync(join(NOVEL_TWO, '.inkmind'), { recursive: true })
    send = vi.fn()
    mocks.mode = 'workspace-write'
    mocks.modeError = null
    mocks.settingsListener = null
    mocks.review = 'ask'
    mocks.lastReviewParams = null
    installHost()
  })

  afterEach(() => {
    resetApprovalHostForTests()
    if (WORKSPACE) rmSync(WORKSPACE, { recursive: true, force: true })
  })

  describe('workspace-write 模式', () => {
    it.each([
      ['write', { file_path: '资料库/设定.md' }],
      ['edit', () => ({ file_path: resolve(NOVEL, '资料库/设定.md') })],
      ['chapter_write', { file_path: '正文/0001-开端.txt' }],
      ['chapter_patch', { file_path: '正文/0001-开端.txt', patches: [] }],
      ['chapter_commit', { draft_id: 'draft-1' }],
      ['generate_image', { output_dir: '设计/封面设计' }],
    ])('%s 的工作空间内文件操作直接放行', async (name, args) => {
      const { result, next } = await preExecute(registerAgent(), name, typeof args === 'function' ? args() : args)
      expect(result).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it('generate_image 未指定 output_dir 时按工作空间内默认目录放行', async () => {
      const { result } = await preExecute(registerAgent(), 'generate_image', { prompt: '封面' })
      expect(result).toEqual({ kind: 'allow' })
      expect(send).not.toHaveBeenCalled()
    })

    it.each([
      ['write', () => ({ file_path: resolve(OUTSIDE, '资料.md') })],
      ['edit', { file_path: '../外部.md' }],
      ['chapter_write', () => ({ file_path: resolve(OUTSIDE, '0001-开端.txt') })],
      ['chapter_patch', () => ({ file_path: resolve(NOVEL + '-sibling', '0001-开端.txt'), patches: [] })],
      ['generate_image', () => ({ output_dir: resolve(OUTSIDE, '封面') })],
      ['write', { file_path: '资料.md\0非法' }],
      ['write', { file_path: '' }],
      ['write', { file_path: 42 }],
      ['write', null],
    ])('%s 的非法或工作空间外路径转为 ask（%j）', async (name, args) => {
      const { result, next } = await preExecute(registerAgent(), name, typeof args === 'function' ? args() : args)
      expect(result.kind).toBe('ask')
      expect(result.displayReason?.zh).toContain('需要你的批准')
      expect(next).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it.each([
      ...NON_FILE_SIDE_EFFECT_TOOLS,
    ])('%s 无法证明影响范围，即使参数在工作空间内也 ask', async name => {
      const { result, next } = await preExecute(registerAgent(), name, { file_path: '资料库/设定.md' })
      expect(result.kind).toBe('ask')
      expect(next).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('global 列表会话以 dirname(agentDir) 为根，目标为其它小说目录也直接放行', async () => {
      const global = registerAgent(identity({
        agentId: 'global',
        cwd: NOVEL_TWO,
        agentDir: resolve(WORKSPACE, '.inkmind'),
        scope: { novelId: C().globalAssistant.sessionId, sessionId: 'global-session', taskId: 'global-task', hostSurface: 'list' },
      }))
      for (const filePath of [resolve(NOVEL, '资料库/设定.md'), resolve(WORKSPACE, 'novel-one/正文/0001-开端.txt')]) {
        const { result, next } = await preExecute(global, 'write', { file_path: filePath })
        expect(result).toEqual({ kind: 'allow' })
        expect(next).toHaveBeenCalledOnce()
      }
      const outside = await preExecute(global, 'write', { file_path: resolve(OUTSIDE, '资料.md') })
      expect(outside.result.kind).toBe('ask')
      expect(outside.next).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('列表窗对话面的小说域会话（跨书委派 / 外部 MCP）以目标小说 cwd 为自动审批根', async () => {
      const delegated = registerAgent(identity({
        cwd: NOVEL,
        toolDomain: 'novel',
        scope: { novelId: 'nv-1', sessionId: 'delegated-session', taskId: 'delegated-task', hostSurface: 'list' },
      }))
      const inside = await preExecute(delegated, 'write', { file_path: resolve(NOVEL, '资料库/设定.md') })
      expect(inside.result).toEqual({ kind: 'allow' })
      // 同工作空间里的其它小说目录不在本会话文件域内：不得因 hostSurface=list 被自动放行
      const otherNovel = await preExecute(delegated, 'write', { file_path: resolve(NOVEL_TWO, '资料库/设定.md') })
      expect(otherNovel.result.kind).toBe('ask')
    })

    it('script 按 action 分权：工作区内 write/patch 直接放行，工作区外转 ask', async () => {
      const agent = registerAgent(identity({ allowedTools: [...identity().allowedTools, 'script'] }))
      for (const action of ['write', 'patch'] as const) {
        const inside = await preExecute(agent, 'script', { action, file_path: '正文/0001-开端.script', content: 'x' })
        expect(inside.result, `${action} inside`).toEqual({ kind: 'allow' })
        expect(inside.next).toHaveBeenCalledOnce()
      }
      const outside = await preExecute(agent, 'script', { action: 'write', file_path: resolve(OUTSIDE, '0001-开端.script'), content: 'x' })
      expect(outside.result.kind).toBe('ask')
      expect(outside.next).not.toHaveBeenCalled()
    })

    it('pre-execute 的 ask 不自动弹卡，官方 approval/request 应答时才推送', async () => {
      const agent = registerAgent()
      const { result } = await preExecute(agent, 'write', { file_path: resolve(OUTSIDE, '资料.md') })
      expect(result.kind).toBe('ask')
      expect(send).not.toHaveBeenCalled()

      const pending = request({ agent, toolName: 'write', callId: 'call-1', reason: '写入工作空间外资料' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      expect(askPayload()).toMatchObject({
        toolName: 'write',
        agentId: 'novel-writer',
        ownerNovelId: 'nv-1',
        hostSurface: 'novel',
        taskId: 't1',
        reason: '写入工作空间外资料',
      })
      expect(resolveApproval(askPayload().requestId, 'allow')).toBe(true)
      await expect(pending).resolves.toBe('allowed-once')
    })
  })

  describe('auto（自动审查）模式', () => {
    it('审查放行：直接执行，不推审批卡', async () => {
      mocks.mode = 'auto'
      mocks.review = 'allow'
      const { result, next } = await preExecute(registerAgent(), 'write', { file_path: '资料库/设定.md' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
      expect(result).toEqual({ kind: 'allow' })
    })

    it('会话模型路由可用时随审查请求下发（selection 投影优先于绑定）', async () => {
      mocks.mode = 'auto'
      mocks.review = 'allow'
      const agent = registerAgent()
      ;(agent as unknown as { model: unknown }).model = { current: () => ({ provider: 'p1', model: 'm1' }) }
      await preExecute(agent, 'write', { file_path: '资料库/设定.md' })
      expect(mocks.lastReviewModel).toEqual({ provider: 'p1', model: 'm1' })
    })

    it('审查拒绝：转人工确认，卡片标注来由是自动审查', async () => {
      mocks.mode = 'auto'
      mocks.review = 'ask'
      const { result, next } = await preExecute(registerAgent(), 'write', { file_path: '资料库/设定.md' })
      expect(next).not.toHaveBeenCalled()
      expect(result.kind).toBe('ask')
      expect(result.origin).toBe('auto-review')
      expect(result.reason).toContain('自动审查')
      expect(result.displayReason?.zh).toContain('自动审查')

      // 应答者路径同样带上来由（用户在卡上看到的就是这句）
      const pending = request({ agent: registerAgent(), toolName: 'write' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      expect(askPayload().origin).toBe('auto-review')
      resolveApproval(askPayload().requestId, 'allow')
      await expect(pending).resolves.toBe('allowed-once')
    })

    it('参数摘要只取短标量，大块内容被截断（不把正文灌进审查调用）', async () => {
      mocks.mode = 'auto'
      mocks.review = 'allow'
      const long = 'x'.repeat(500)
      await preExecute(registerAgent(), 'write', {
        file_path: '资料库/设定.md',
        content: long,
        nested: { deep: 'ignored' },
        count: 3,
        flag: true,
      })
      const summary = mocks.lastReviewParams ?? ''
      // 路径与标量字段在，嵌套对象不在；长串被截到 200 字符 + 省略号
      expect(summary).toContain('file_path=')
      expect(summary).toContain('count=3')
      expect(summary).toContain('flag=true')
      expect(summary).not.toContain('nested')
      expect(summary).toContain('…')
      expect(summary.length).toBeLessThan(600)
    })

    it('工具不在审批面（read/list_files 等只读工具）时根本不进入审查', async () => {
      mocks.mode = 'auto'
      mocks.review = 'ask'
      for (const tool of ['read', 'list_files']) {
        const { result, next } = await preExecute(registerAgent(), tool, { file_path: '资料库/设定.md' })
        expect(next, tool).toHaveBeenCalledOnce()
        expect(result, tool).toEqual({ kind: 'allow' })
        expect(mocks.lastReviewParams, tool).toBeNull()
      }
    })

    it('script action 分权：inspect 只读免审，write/patch 必须进入自动审查且拒绝时转人工', async () => {
      mocks.mode = 'auto'
      mocks.review = 'ask'
      const agent = registerAgent(identity({ allowedTools: [...identity().allowedTools, 'script'] }))
      const inspect = await preExecute(agent, 'script', { action: 'inspect', paths: '正文/0001-开端.script' })
      expect(inspect.result).toEqual({ kind: 'allow' })
      expect(inspect.next).toHaveBeenCalledOnce()
      expect(mocks.lastReviewParams).toBeNull()
      for (const action of ['write', 'patch'] as const) {
        const result = await preExecute(agent, 'script', { action, file_path: '正文/0001-开端.script', content: 'x' })
        expect(result.result.kind, action).toBe('ask')
        expect(result.result.origin, action).toBe('auto-review')
        expect(result.next, action).not.toHaveBeenCalled()
        expect(mocks.lastReviewParams, action).toContain('action=' + action)
      }
    })

    it('非 manualToolNames 的写入族（delegate_task/import_novel）在 auto 档也必须审查', async () => {
      mocks.mode = 'auto'
      mocks.review = 'ask'
      for (const tool of ['delegate_task', 'import_novel', 'save_draft']) {
        const agent = registerAgent(identity({ allowedTools: [tool] }))
        const { result, next } = await preExecute(agent, tool, {})
        expect(result.kind, tool).toBe('ask')
        expect(next, tool).not.toHaveBeenCalled()
      }
    })
  })

  describe('read-only 模式', () => {
    // 文件写入动词在 read-only 下不进审批面：沙箱在落盘入口无条件拒绝，
    // 再弹一张只会被拒的卡既拖慢模型也误导用户（与「被隐藏的工具不打扰用户」同一条纪律）。
    // 非文件副作用（shell/MCP/技能脚本）仍走审批面——沙箱对它们没有裁决权。
    it.each(MUTATING_TOOLS)('%s 无论目标在内外都不进入审批面（交由沙箱在落盘入口拒绝）', async name => {
      mocks.mode = 'read-only'
      for (const filePath of [resolve(NOVEL, '资料库/设定.md'), resolve(OUTSIDE, '资料.md')]) {
        send.mockClear()
        const { result, next } = await preExecute(registerAgent(), name, { file_path: filePath })
        expect(result).toEqual({ kind: 'allow' })
        expect(next).toHaveBeenCalledOnce()
        expect(send).not.toHaveBeenCalled()
      }
    })

    it.each([...NON_FILE_SIDE_EFFECT_TOOLS])(
      '非文件副作用 %s 仍进入审批面（沙箱无裁决权，用户可逐次授权）',
      async name => {
        mocks.mode = 'read-only'
        const { result, next } = await preExecute(registerAgent(), name)
        expect(result.kind).toBe('ask')
        expect(next).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()
      },
    )

    it('文件写入的提权请求直接拒绝且不推卡（仅可查看不是可逐次豁免的档位）', async () => {
      // 官方工具会为受限后端广告 sandbox_permissions；模型提权重试时走 approval/request。
      // 这类请求既不询问也不放行——否则一次「允许本次」就把硬档位降成了逐次确认。
      mocks.mode = 'read-only'
      for (const toolName of ['write', 'edit', 'chapter_write', 'chapter_commit', 'chapter_patch', 'script', 'generate_image']) {
        await expect(request({ agent: registerAgent(), toolName, reason: 'escalate sandbox to workspace-write' }))
          .resolves.toBe('rejected')
      }
      expect(askedCalls()).toHaveLength(0)
    })

    it('allow → allowed-once，推送审批卡且可查询待答归属', async () => {
      mocks.mode = 'read-only'
      const pending = request({ agent: registerAgent(), toolName: 'mcp__demo__mutate', reason: '外部工具副作用', displayReason: { en: 'mutate', zh: '写入外部数据' } })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      const payload = askPayload()
      expect(payload.displayReason).toBe('写入外部数据')
      expect(pendingApprovalNovelOf(payload.requestId)).toBe('nv-1')
      expect(pendingApprovalHostSurfaceOf(payload.requestId)).toBe('novel')
      expect(resolveApproval(payload.requestId, 'allow')).toBe(true)
      await expect(pending).resolves.toBe('allowed-once')
      expect(pendingApprovalNovelOf(payload.requestId)).toBeNull()
      expect(resolveApproval(payload.requestId, 'reject')).toBe(false)
    })

    it('reject → rejected', async () => {
      mocks.mode = 'read-only'
      const pending = request({ agent: registerAgent(), toolName: 'run_skill_script' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      expect(resolveApproval(askPayload().requestId, 'reject')).toBe(true)
      await expect(pending).resolves.toBe('rejected')
    })

    it('审批卡按 list hostSurface 推送到列表窗', async () => {
      mocks.mode = 'read-only'
      const global = registerAgent(identity({
        agentId: 'global',
        scope: { novelId: 'nv-target', sessionId: 'global-session', taskId: 'global-task', hostSurface: 'list' },
      }))
      const pending = request({ agent: global, toolName: 'mcp__demo__mutate' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      expect(getHost).toHaveBeenCalledWith('nv-target', 'list')
      expect(askPayload().hostSurface).toBe('list')
      expect(pendingApprovalHostSurfaceOf(askPayload().requestId)).toBe('list')
      cancelApprovalsForNovel('nv-target')
      expect(pendingApprovalNovelOf(askPayload().requestId)).toBe('nv-target')
      expect(resolveApproval(askPayload().requestId, 'allow')).toBe(true)
      await expect(pending).resolves.toBe('allowed-once')
    })
  })

  describe('danger-full-access 模式', () => {
    beforeEach(() => { mocks.mode = 'danger-full-access' })

    const cases: Array<[string, unknown]> = [
      ['write', { file_path: resolve(OUTSIDE, '资料.md') }],
      ['edit', { file_path: resolve(OUTSIDE, '资料.md') }],
      ['chapter_write', { file_path: resolve(OUTSIDE, '0001-开端.txt') }],
      ['chapter_patch', { file_path: resolve(OUTSIDE, '0001-开端.txt') }],
      ['chapter_commit', { draft_id: 'draft-1' }],
      ['generate_image', { output_dir: resolve(OUTSIDE, '封面') }],
      ...C().agents.shellToolNames.map(name => [name, { command: 'echo ok' }] as [string, unknown]),
      ['run_skill_script', { skillId: 'demo', script: 'scripts/demo.mjs' }],
      [C().dsh.workflow.toolName, { script: 'return 1', meta: {} }],
      ['mcp__demo__mutate', { value: 1 }],
    ]

    it.each(cases)('%s 直接放行，不询问也不推卡', async (name, args) => {
      const { result, next } = await preExecute(registerAgent(), name, args)
      expect(result).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it.each([true, false])('直接权限提升 allowed-once，不依赖窗口（窗口可用=%s）', async windowAvailable => {
      installHost(windowAvailable)
      await expect(request({ agent: registerAgent(), toolName: 'sandbox', reason: 'escalate sandbox to dangerous' })).resolves.toBe('allowed-once')
      expect(getHost).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })
  })

  describe('失败、中止与关窗收口', () => {
    it('manual 无归属窗口时 unavailable', async () => {
      mocks.mode = 'read-only'
      installHost(false)
      await expect(request({ agent: registerAgent(), toolName: 'mcp__demo__mutate' })).resolves.toBe('unavailable')
      expect(send).not.toHaveBeenCalled()
    })

    it('请求 signal 中止 → cancelled，推送终态并清理待答', async () => {
      mocks.mode = 'read-only'
      const controller = new AbortController()
      const pending = request({ agent: registerAgent(), toolName: 'mcp__demo__mutate', signal: controller.signal })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      const requestId = askPayload().requestId
      controller.abort()
      await expect(pending).resolves.toBe('cancelled')
      expect(settledCalls()).toContainEqual([C().ipcChannels.AGENT_APPROVAL_SETTLED, { requestId, reason: 'cancelled' }])
      expect(pendingApprovalNovelOf(requestId)).toBeNull()
      expect(resolveApproval(requestId, 'allow')).toBe(false)
    })

    it('请求已中止时直接 cancelled，不推送卡片', async () => {
      mocks.mode = 'read-only'
      const controller = new AbortController()
      controller.abort()
      await expect(request({ agent: registerAgent(), toolName: 'mcp__demo__mutate', signal: controller.signal })).resolves.toBe('cancelled')
      expect(send).not.toHaveBeenCalled()
    })

    it('关窗只取消目标小说的审批，其它小说不受影响', async () => {
      mocks.mode = 'read-only'
      const first = request({ agent: registerAgent(), toolName: 'mcp__demo__mutate' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(1))
      const firstId = askPayload(0).requestId
      const second = request({ agent: registerAgent(identity({ scope: { novelId: 'nv-2', sessionId: 's2', taskId: 't2', hostSurface: 'novel' } })), toolName: 'run_skill_script' })
      await vi.waitFor(() => expect(askedCalls()).toHaveLength(2))
      const secondId = askPayload(1).requestId

      cancelApprovalsForNovel('other-novel')
      expect(pendingApprovalNovelOf(firstId)).toBe('nv-1')
      cancelApprovalsForNovel('nv-1')
      await expect(first).resolves.toBe('cancelled')
      expect(pendingApprovalNovelOf(secondId)).toBe('nv-2')
      expect(settledCalls()).toEqual([[C().ipcChannels.AGENT_APPROVAL_SETTLED, { requestId: firstId, reason: 'cancelled' }]])
      expect(resolveApproval(secondId, 'allow')).toBe(true)
      await expect(second).resolves.toBe('allowed-once')
    })

    it('审批卡推送失败按 cancelled 收口', async () => {
      mocks.mode = 'read-only'
      send.mockImplementationOnce(() => { throw new Error('窗口已销毁') })
      await expect(request({ agent: registerAgent(), toolName: 'mcp__demo__mutate' })).resolves.toBe('cancelled')
      expect(settledCalls()).toHaveLength(1)
    })

    it('设置读取失败时派发前闸 fail-closed 拒绝，不继续执行', async () => {
      mocks.modeError = new Error('settings unavailable')
      const { result, next } = await preExecute(registerAgent(), 'write', { file_path: '资料库/设定.md' })
      expect(result).toEqual({ kind: 'deny', reason: '审批裁决失败，已拒绝本次工具调用' })
      expect(next).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('设置缓存仅在对应 namespace 更新时失效', async () => {
      const agent = registerAgent()
      await preExecute(agent, 'write', { file_path: resolve(OUTSIDE, '资料.md') })
      mocks.mode = 'danger-full-access'
      mocks.settingsListener?.('unrelated-settings')
      expect((await preExecute(agent, 'write', { file_path: resolve(OUTSIDE, '资料.md') })).result.kind).toBe('ask')
      expect(vi.mocked(getApprovalMode)).toHaveBeenCalledTimes(1)

      mocks.settingsListener?.(C().approval.settingsNamespace)
      expect((await preExecute(agent, 'write', { file_path: resolve(OUTSIDE, '资料.md') })).result).toEqual({ kind: 'allow' })
      expect(vi.mocked(getApprovalMode)).toHaveBeenCalledTimes(2)
      expect(send).not.toHaveBeenCalled()
    })

    it('设置更新从 auto 切到 read-only 后立即生效', async () => {
      mocks.mode = 'auto'
      mocks.review = 'allow'
      const agent = registerAgent()
      expect((await preExecute(agent, 'write', { file_path: '资料库/设定.md' })).result).toEqual({ kind: 'allow' })
      mocks.mode = 'read-only'
      mocks.settingsListener?.(C().approval.settingsNamespace)
      // read-only：文件写入不进审批面（沙箱在落盘入口拒绝），非文件副作用才是 ask
      expect((await preExecute(agent, 'mcp__demo__mutate')).result.kind).toBe('ask')
      expect(vi.mocked(getApprovalMode)).toHaveBeenCalledTimes(2)
    })
    it('读盘途中切换模式：迟到的旧读取不得回写缓存，下一次调用按新模式裁决', async () => {
      const deferred = Promise.withResolvers<ApprovalMode>()
      vi.mocked(getApprovalMode).mockImplementationOnce(() => deferred.promise)
      const agent = registerAgent()
      const first = preExecute(agent, 'write', { file_path: '资料库/设定.md' })
      await vi.waitFor(() => expect(getApprovalMode).toHaveBeenCalledOnce())
      mocks.mode = 'read-only'
      mocks.settingsListener?.(C().approval.settingsNamespace)
      deferred.resolve('workspace-write')
      expect((await first).result).toEqual({ kind: 'allow' })
      expect((await preExecute(agent, 'mcp__demo__mutate')).result.kind).toBe('ask')
      expect(getApprovalMode).toHaveBeenCalledTimes(2)
    })
  })

  describe('不打扰与单调拒绝', () => {
    it('草稿 begin/append/abort 不审批，落盘动词交由沙箱拒绝（read-only 不进审批面）', async () => {
      mocks.mode = 'read-only'
      const agent = registerAgent()
      for (const name of ['chapter_begin', 'chapter_append', 'chapter_abort']) {
        expect((await preExecute(agent, name)).result).toEqual({ kind: 'allow' })
      }
      for (const name of ['chapter_write', 'chapter_patch', 'chapter_commit']) {
        expect((await preExecute(agent, name)).result).toEqual({ kind: 'allow' })
      }
      expect(send).not.toHaveBeenCalled()
    })

    it.each([
      ['未绑定', { allowedTools: ['read'] }],
      ['整体隐藏', { allowedTools: ['write'], toolsHidden: true }],
      ['会话显式拒绝', { allowedTools: ['write'], denyTools: ['write'] }],
      ['会话隐藏', { allowedTools: ['write'], sessionDeniedTools: ['write'] }],
      ['只读会话拒绝', { allowedTools: ['write'], readonlySession: true, sessionDeniedTools: ['write'] }],
    ] as Array<[string, Partial<AgentIdentity>]>)('%s 的工具不打扰用户，交给单调 guard 拒绝', async (_label, overrides) => {
      mocks.mode = 'read-only'
      const { result, next } = await preExecute(registerAgent(identity(overrides)), 'write', { file_path: '资料库/设定.md' })
      expect(result).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it.each([
      ...C().agents.shellToolNames,
      ...C().agents.skillScriptToolNames,
      'mcp__demo__mutate',
    ])('只读会话被拒的 %s 不进入审批面', async name => {
      mocks.mode = 'read-only'
      expect(readonlyDeniedTool(name)).toBe(true)
      const agent = registerAgent(identity({ readonlySession: true, sessionDeniedTools: [...MUTATING_TOOLS, ...NON_FILE_SIDE_EFFECT_TOOLS] }))
      const { result, next } = await preExecute(agent, name)
      expect(result).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it('只读工具不进入审批面', async () => {
      mocks.mode = 'read-only'
      const { result, next } = await preExecute(registerAgent(), 'read')
      expect(result).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it.each(['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const)('%s 下 approvalExempt 会话不询问、不推卡', async mode => {
      mocks.mode = mode
      const agent = registerAgent(identity({ approvalExempt: true }))
      for (const name of MUTATING_TOOLS) {
        expect((await preExecute(agent, name)).result).toEqual({ kind: 'allow' })
      }
      await expect(request({ agent, toolName: 'pwsh' })).resolves.toBe('allowed-once')
      expect(send).not.toHaveBeenCalled()
    })

    it.each(['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const)('%s 下工作流会话不询问、不推卡', async mode => {
      mocks.mode = mode
      const agent = registerAgent(identity({
        workflowScope: { runId: 'r1', nodeId: 'p1', visit: 1, attempt: 1, profile: 'prompt-write' },
      }))
      for (const name of MUTATING_TOOLS) {
        expect((await preExecute(agent, name)).result).toEqual({ kind: 'allow' })
      }
      await expect(request({ agent, toolName: 'pwsh' })).resolves.toBe('allowed-once')
      expect(send).not.toHaveBeenCalled()
    })

    it('派发前无代理身份时不打扰用户', async () => {
      const next = vi.fn(async () => ({ kind: 'allow' }))
      expect(await listenerOf('tools/pre-execute')({ name: 'write', arguments: {} }, next)).toEqual({ kind: 'allow' })
      expect(next).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
    })

    it('缺代理或缺身份的审批请求按 unavailable 关闭', async () => {
      mocks.mode = 'read-only'
      await expect(request({ toolName: 'write' })).resolves.toBe('unavailable')
      await expect(request({ agent: {}, toolName: 'write' })).resolves.toBe('unavailable')
      expect(send).not.toHaveBeenCalled()
    })
  })
})
