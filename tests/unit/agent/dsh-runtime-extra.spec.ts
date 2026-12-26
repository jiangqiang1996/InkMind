/**
 * dsh-runtime 运行时引导与会话门面单元测试（@deepseek-ai/* SDK 全部 mock，网络零外呼）
 *
 * 覆盖：Cordis 引导（bootstrapRuntime/awaitCoreReady/bootstrap/getDshRuntime 缓存与迁移）、
 * 供应商层热重载（配置指纹/挂载失败留痕/并发重载串行化）、InkMind 凭据服务、
 * MCP supervisor official-direct 交接（attach/dispose 与 settings 宿主 attach）、resolveModelReference 错误契约、
 * describeEffectiveModel 上下文窗口解析、createDshSession 全链路
 * （装配、事件归一、思考档位、工具绑定 restrict、直写车道、子代理身份桥、错误路径、门面方法）。
 *
 * 流式归一化纯函数侧（processStreamChunk/processSessionEvent/toProfile 剖面）见
 * dsh-runtime-stream-extra.spec.ts；tool/result 多块摘要等既有口径见 dsh-runtime.spec.ts。
 *
 * 权限模型（重构后）：工具可用性只有一条授权面 = 代理的工具绑定清单（绑定表 × 本次运行
 * 注册表求交，见 main/agent/tool-binding.ts resolveAgentAllowedTools），会话装配把未列入者
 * restrict 隐藏；文件可达范围恒为会话 cwd 围栏。提案车道（file-proposal / propose_file_change）
 * 与按代理区分的读/写范围、mcpTools 开关、联网总开关均已退役。
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { appendUsage } from '../../../src/main/usage/usage-ledger'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppConstants } from '../../../src/shared/app-constants'
import type * as ToolBindingModule from '../../../src/main/agent/tool-binding'
import type * as CustomAgentStoreModule from '../../../src/main/fs/custom-agent-store'
import { createTaskReadGrant } from '../../../src/main/agent/task-read-grant.js'
import { beginChapterDraft, chapterDraftSnapshot } from '../../../src/main/agent/chapter-draft.js'

/** 全局助手工具名清单（registerGlobalAssistantTools 的八个注册项）：
 *  工具隔离已不再由 GLOBAL_TOOL_NAMES 常量表达（宿主不持有工具词表），
 *  这里保留本文件 harness 需要的「已注册名集合」输入，与 schemas() 的合成同源。 */
const GLOBAL_ASSISTANT_TOOL_NAMES = [
  'save_draft',
  'create_novel',
  'import_novel',
  'delegate_task',
  'update_app_settings',
  'update_mcp_config',
  'manage_skills',
  'list_novels',
]

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))
vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val),
    encrypt: vi.fn((val: string) => val),
    isAvailable: vi.fn(() => true),
  },
}))
// 台账落盘在 unit 内无意义（electron 已 mock 为假路径）：捕获 appendUsage 调用断言映射契约
vi.mock('../../../src/main/usage/usage-ledger', () => ({
  appendUsage: vi.fn(() => Promise.resolve()),
}))

// ============================================================
// 假件类型（命名契约：测试脚手架内部使用；纯类型，运行期无引用顺序问题）
// ============================================================
interface FiberStub {
  dispose: Mock
  /** 官方契约 update(config, noSave?)：材质保留（生产代码不再调 update——active fiber 的 update 会重启整条 fiber） */
  update: Mock
  /** fiber.await()：等待 apply 收口并重抛启动错误（provider 挂载就绪的收口点） */
  await: Mock
  _config: unknown
}

interface AgentCtxFake {
  handlers: Map<string, Array<(...args: never[]) => void>>
  restrictCalls: Array<{ deny: string[] }>
  contextCalls: Array<{ name: string; order: number; text: string }>
  /** 系统提示段注册记录（读取范围、write 引导等） */
  sectionCalls: Array<{ name: string; order: number; text: string }>
  /** 官方 persona 行挂载记录（mountAgentPersona 的 agentCtx.plugin 调用：plugin + config） */
  personaCalls: Array<{ plugin: unknown; config: Record<string, unknown> }>
  systemPrompt: {
    context: (entry: { name: string; order: number; text: string }) => void
    /** 代理作用域 write 引导段（mountAgentWriteHint）与官方段序查询 */
    section: (entry: { name: string; order: number; text: string }) => void
    getSectionOrder: (name: string) => number
  }
  tools: { restrict: (spec: { deny: string[] }) => void; get: (name: string, scope?: unknown) => unknown; schemas: () => Array<{ name: string }>; getAll: () => Array<{ name: string; description: string }> }
  on: (name: string, cb: (...args: never[]) => void) => void
  fire: (name: string, ...args: unknown[]) => void
  plugin: (plugin: unknown, config?: unknown) => FiberStub
}

/** 测试断言视角的 Cordis 上下文形状 */
interface ContextStub {
  fiber: FiberStub
  provided: Array<[unknown, unknown]>
  agents: { get: Mock }
  services: { set: (name: string, value: unknown) => void }
  on(name: string, cb: (...args: unknown[]) => void): () => void
  emit(name: string, ...args: unknown[]): void
  get(name: string): unknown
}

interface AgentStub {
  ctx: AgentCtxFake
  session: {
    id: string
    seq: number
    header: Record<string, unknown>
    snapshotEvents: Mock
  }
  whenIdle: Mock
  cancel: Mock
  steer: Mock
  followup: Mock
  inbox: { nextStep: Array<{ id: string; content: Array<{ type: string; text: string }> }>; nextTurn: Array<{ id: string; content: Array<{ type: string; text: string }> }>; remove: Mock }
  model: { select: Mock }
}

interface HandleStub {
  agent: AgentStub
  dispose: Mock
}

interface CreateOpts {
  sessionId: string
  meta: { cwd: string }
  agentOptions: { provider: string; model: string }
  /** 官方 AgentSetup 契约：(agentCtx, agent)——身份登记依赖第二参 */
  setup?: (ctx: AgentCtxFake, agent: unknown) => void
}

interface CreatedRecord {
  opts: CreateOpts
  agentCtx: AgentCtxFake
  agent: AgentStub
  handle: HandleStub
}

interface ResolvedModelInfo {
  reasoning?: { efforts: Array<{ id: string }>; defaultEffort?: string }
  context?: { contextWindow?: number }
}

interface CoreFake {
  llm: { resolveModelInfo: Mock; stream: Mock }
  agents: { create: Mock; resume: Mock }
  sessions: Record<string, never>
  tools: { register: Mock; guard: Mock }
  systemPrompt: { context: Mock; section: Mock; getSectionOrder: () => number }
  subagents: Record<string, never>
}

interface MountRecord {
  ctx: ContextStub
  plugin: unknown
  config: unknown
  fiber: FiberStub
}

interface CredentialStub {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
  describe(ref: string): Promise<{ configured: boolean; writable: false }>
  set(): Promise<void>
  unset(): Promise<void>
  readRecord(): Promise<undefined>
  describeRecord(): Promise<{ configured: false; writable: false }>
  listRecords(): Promise<readonly []>
  modifyRecord(key: never, mutate: (current: undefined) => Promise<undefined>): Promise<undefined>
  deleteRecord(): Promise<void>
}
interface HarnessState {
  /** 每次引导创建的假上下文（引导代数追踪） */
  contexts: ContextStub[]
  /** mount 调用记录（含 pi-ai 供应商层） */
  mounts: MountRecord[]
  /** 桥接 apply 收到的核心服务桩 */
  cores: CoreFake[]
  /** agents.create 产出的假代理 */
  created: CreatedRecord[]
  /** deferBridge 模式下挂起的桥接 apply */
  pendingBridge: Array<(core: unknown) => void>
  deferBridge: boolean
  /** core.tools.register 返回值队列（覆盖注销闭包缺省分支） */
  registerReturns: unknown[]
  /** inkmind-skill-provider 桥登记的技能提供方工厂（core.skills.registerProvider 消费） */
  skillProviders: Array<() => unknown>
  /** resolveModelInfo 桩返回值（null → 拒绝，模拟能力查询失败） */
  llmInfo: ResolvedModelInfo | null
  /** testModelConnection 的流式桩：按序吐出的 chunk 与「流创建即抛错」开关 */
  streamChunks: unknown[]
  streamError: unknown
  /** dsh-credentials.CredentialProvider 构造实例（InkMindCredentialProvider 子类） */
  credentialProviders: CredentialStub[]
  /** prompt() 的 snapshotEvents 默认返回 */
  snapshot: Array<Record<string, unknown>>
  failCreate: unknown
  failWhenIdle: unknown
  failHandleDispose: boolean
  /** 已注册工具名追加项（联网/MCP 绑定用例：web 工具族与 mcp__ 前缀名进 schemas() 全局视图） */
  extraRegisteredNames: string[]
  /** tools 服务桩（畸形工具服务用例；null = 回落到实例自带 tools 注册面） */
  toolsStub: unknown
  /** 已注册的全局助手工具名（GLOBAL_ASSISTANT_TOOL_NAMES 经 registerInkMindGlobalTools 注册，
   *  会话合流门控按已注册名取交集——不进此清单则未绑定工具的隐藏断言不可钉） */
  globalToolNames: string[]
  /** 挂载期 update 拒绝桩（插件名 → 抛出错误）：provider fiber 必须 update 成功才算挂载成功 */
  pluginUpdateRejects: Map<string, unknown>
  /** 新建 fiber 的拆除拒绝桩（插件名集合）：该次挂载产生的 fiber.dispose 自身抛错，
   *  用于触达「回滚/半挂载拆除失败被吞」的留痕分支（只影响标记后新建的 fiber，
   *  以便热重载入口对旧层的正常拆除照常成功） */
  pluginDisposeRejects: Set<string>
  /** 非空时 tools.get 仅对集合内名称回注册（会话级 denyTools 过滤用例的已注册名清单） */
  registeredNames: Set<string> | null
  /** setAgentIdentity 登记（身份桥 getAgentIdentity 的数据源） */
  identities: WeakMap<object, Record<string, unknown>>
}

// ============================================================
// 共享假件（单一 vi.hoisted 块：vi.mock 工厂在被测模块 import 求值时即读取，
// 一切运行期实体必须在 hoisted 内创建；接口为纯类型不受顺序约束）
// ============================================================
const h = vi.hoisted(() => {
  const state: HarnessState = {
    contexts: [],
    mounts: [],
    cores: [],
    created: [],
    pendingBridge: [],
    deferBridge: false,
    registerReturns: [],
    skillProviders: [],
    llmInfo: null,
    streamChunks: [],
    streamError: null,
    credentialProviders: [],
    snapshot: [],
    failCreate: null,
    failWhenIdle: null,
    failHandleDispose: false,
    extraRegisteredNames: [],
    toolsStub: null,
    globalToolNames: [],
    pluginUpdateRejects: new Map(),
    pluginDisposeRejects: new Set(),
    registeredNames: null,
    identities: new WeakMap(),
  }

  /** 本次运行真实注册的工具名清单（dsh-runtime runtimeToolNames 的数据源）：
   *  文件与章节事务族基座 + globalToolNames（全局助手八工具）+ extraRegisteredNames
   *  （web 工具族 / mcp__ 前缀名 / 未绑定名注入项）。宿主 ctx 与 agentCtx 两处同源。 */
  function registeredToolNames(): string[] {
    return [
      ...['read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'subagent', 'fork_subagent', 'generate_image', 'skill', 'run_skill_script'],
      ...state.globalToolNames,
      ...state.extraRegisteredNames,
    ]
  }

  function makeAgentCtx(): AgentCtxFake {
    const handlers = new Map<string, Array<(...args: never[]) => void>>()
    const restrictCalls: Array<{ deny: string[] }> = []
    const contextCalls: Array<{ name: string; order: number; text: string }> = []
    const sectionCalls: Array<{ name: string; order: number; text: string }> = []
    const personaCalls: Array<{ plugin: unknown; config: Record<string, unknown> }> = []
    return {
      handlers,
      restrictCalls,
      contextCalls,
      sectionCalls,
      personaCalls,
      systemPrompt: {
        context: entry => contextCalls.push(entry),
        // 代理作用域 write 引导段（mountAgentWriteHint）、读取范围段与官方段序查询：桩只为记录不判定
        section: entry => sectionCalls.push(entry),
        getSectionOrder: () => 0,
      },
      tools: {
        restrict: spec => restrictCalls.push(spec),
        // registeredNames 非空时仅对集合内名称回注册（会话级 denyTools 过滤口径）；缺省一律回注册
        get: (name: string) => (state.registeredNames && !state.registeredNames.has(name) ? undefined : { name: 'skill' }),
        // 已注册工具名清单（合流门控的取交集输入，与宿主 ctx 的 runtimeToolNames 同源）
        schemas: () => registeredToolNames().map(name => ({ name })),
        getAll: () => registeredToolNames().map(name => ({ name, description: `工具 ${name}` })),
      },
      on: (name, cb) => {
        const arr = handlers.get(name) ?? []
        arr.push(cb)
        handlers.set(name, arr)
      },
      fire: (name, ...args) => {
        for (const cb of handlers.get(name) ?? []) cb(...(args as never[]))
      },
      // 官方 persona 行经 agentCtx.plugin 挂到会话作用域（mountAgentPersona）：
      // 最小捕获能力——记录 plugin 与 config，返回可 dispose 的 fiber 桩
      plugin: (plugin, config) => {
        personaCalls.push({ plugin, config: (config ?? {}) as Record<string, unknown> })
        return { dispose: vi.fn(async () => {}), update: vi.fn(async () => {}), await: vi.fn(async () => {}), _config: config }
      },
    }
  }

  function makeCore(): CoreFake {
    const core: CoreFake = {
      llm: {
        resolveModelInfo: vi.fn(async () => {
          if (state.llmInfo === null) throw new Error('模型能力查询失败')
          return state.llmInfo
        }),
        stream: vi.fn((options: unknown) => {
          if (state.streamError) throw state.streamError
          const chunks = state.streamChunks
          void options
          return (async function* () {
            for (const chunk of chunks) yield chunk
          })()
        }),
      },
      agents: {
        create: vi.fn(async (opts: CreateOpts) => {
          if (state.failCreate) throw state.failCreate
          const agentCtx = makeAgentCtx()
          const agent: AgentStub = {
            ctx: agentCtx,
            session: {
              id: opts.sessionId,
              seq: 0,
              header: {},
              snapshotEvents: vi.fn(() => state.snapshot),
            },
            whenIdle: vi.fn(async () => {
              if (state.failWhenIdle) throw state.failWhenIdle
            }),
            cancel: vi.fn(),
            steer: vi.fn(),
            followup: vi.fn(),
            inbox: { nextStep: [], nextTurn: [], remove: vi.fn(() => true) },
            model: { select: vi.fn() },
          }
          opts.setup?.(agentCtx, agent as never)
          const handle: HandleStub = {
            agent,
            dispose: vi.fn(async () => {
              if (state.failHandleDispose) throw new Error('句柄销毁失败')
            }),
          }
          state.created.push({ opts, agentCtx, agent, handle })
          return handle
        }),
        // 持久会话恢复桩：缺省拒绝（无持久化产物），驱动「resume 失败回退新建」契约
        resume: vi.fn(async () => { throw new Error('持久会话产物缺失') }),
      },
      sessions: {},
      tools: {
        register: vi.fn(() => (state.registerReturns.length > 0 ? state.registerReturns.shift() : vi.fn())),
        guard: vi.fn(() => vi.fn()),
      },
      systemPrompt: { context: vi.fn(), section: vi.fn(), getSectionOrder: () => 0 },
      subagents: {},
    }
    state.cores.push(core)
    return core
  }

  /** 被拒绝的 thenable 核心服务：resolveCore 采用其命运 → coreReady 拒绝 */
  function makeRejectingCore(message: string): { tools: { register: Mock; guard: Mock }; then: (resolve: unknown, reject: (err: Error) => void) => void } {
    const registerDisposer = vi.fn()
    return {
      tools: { register: vi.fn(() => registerDisposer), guard: vi.fn(() => vi.fn()) },
      then: (_resolve, reject) => { reject(new Error(message)) },
    }
  }

  class FakeContext {
    root = this
    fiber: FiberStub = { dispose: vi.fn(async () => {}), update: vi.fn(async () => {}), await: vi.fn(async () => {}), _config: undefined }
    readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    readonly provided: Array<[unknown, unknown]> = []
    /** installOfficialSubagentIdentityBridge 的 ctx.agents.get 桩 */
    agents = { get: vi.fn((_id: string): unknown => undefined) }
    /** ctx.get 的最小读侧：服务名 → 桩（缺省 undefined；消费方走「未装配」降级分支） */
    readonly services = new Map<string, unknown>()

    /** 宿主 ctx 的注册面出口：dsh-runtime runtimeToolNames / runtimeToolCatalog 由此读，
     *  与 agentCtx.schemas() 同源（同一份 state 派生，注册面不分裂） */
    readonly tools = {
      schemas: () => registeredToolNames().map(name => ({ name, description: `工具 ${name}` })),
      getAll: () => registeredToolNames().map(name => ({ name, description: `工具 ${name}` })),
    }

    constructor() {
      state.contexts.push(this)
    }

    provide(key: unknown, value: unknown): () => void {
      this.provided.push([key, value])
      // cordis 契约：provide 返回注销器（dsh-runtime 装配宿主 webServer 服务位后据此注销）
      return () => {}
    }

    get(name: string): unknown {
      // 组合作用域服务桩：生产侧经 ctx.get 全局解析（Loader 纪律），测试面把同名注册面暴露给 get
      if (name === 'tools') return state.toolsStub ?? this.tools
      if (name === 'agents') return this.agents
      return this.services.get(name)
    }

    plugin(plugin: unknown, config?: unknown): FiberStub {
      const pluginName = typeof plugin === 'object' && plugin !== null ? (plugin as { name?: string }).name : undefined
      // 拆除拒绝桩在挂载时刻绑定到本 fiber：只让「标记后新建的层」拆除失败
      const rejectOnDispose = pluginName !== undefined && state.pluginDisposeRejects.has(pluginName)
      const fiber: FiberStub = {
        dispose: vi.fn(async () => {
          // 模拟 fiber 释放自身故障（调用方须吞掉并留痕，不得改口径）
          if (rejectOnDispose) throw new Error(`${pluginName} 拆除失败`)
        }),
        // 挂载期启动拒绝桩：mountProviderReady 须在 fiber.await 成功后才承认挂载（启动失败即回滚）
        update: vi.fn(async () => {}),
        await: vi.fn(async () => {
          if (pluginName !== undefined) {
            const rejection = state.pluginUpdateRejects.get(pluginName)
            if (rejection !== undefined) throw rejection
          }
        }),
        _config: config,
      }
      state.mounts.push({ ctx: this, plugin, config, fiber })
      const p = plugin as { name?: string; apply?: (core: unknown) => void } | null
      // 插件形态按 cordis isConstructor 同口径分派：函数/class 形态以 (ctx, config) 实例化
      //（官方 Service 插件：class + static Config，构造器即 apply）；对象形态读 .apply。
      // 缺此分支时 class 插件的 Function.prototype.apply 会被当作插件 apply 调用，挂载即抛 TypeError
      if (typeof p === 'function') {
        if (p.prototype) new (p as unknown as new (ctx: unknown, config: unknown) => unknown)(this, config)
        else (p as unknown as (ctx: unknown, config: unknown) => void)(this, config)
        return fiber
      }
      if (typeof p?.apply === 'function') {
        if (p.name === 'inkmind-bridge') {
          if (state.deferBridge) state.pendingBridge.push(p.apply)
          else p.apply(makeCore() as unknown)
        } else if (p.name === 'inkmind-skill-provider') {
          p.apply({ skills: { registerProvider: (factory: () => unknown) => { state.skillProviders.push(factory) } } } as unknown)
        } else {
          p.apply(undefined)
        }
      }
      return fiber
    }

    on(name: string, cb: (...args: unknown[]) => void): () => void {
      const list = this.listeners.get(name) ?? []
      list.push(cb)
      this.listeners.set(name, list)
      return () => {
        const cur = this.listeners.get(name)
        if (cur) this.listeners.set(name, cur.filter(fn => fn !== cb))
      }
    }

    emit(name: string, ...args: unknown[]): void {
      for (const cb of this.listeners.get(name) ?? []) cb(...args)
    }

    extend(): this {
      return this
    }
  }

  return { state, FakeContext, makeCore, makeAgentCtx, makeRejectingCore }
})

// ============================================================
// SDK 与 InkMind 周边模块 mock
// ============================================================
vi.mock('@deepseek-ai/cordis', () => ({ Context: h.FakeContext }))

// mount 读取命名空间 `.default`；vitest 代理对未定义导出读取即抛错，故 default/name/apply 显式声明。
// default 为插件对象 → 覆盖 `.default ?? plugin` 左分支；default: undefined → 右分支（命名空间自身即插件）
vi.mock('@deepseek-ai/dsh-llm', () => ({
  ReasoningEffortId: (id: string) => id,
  createUserMessage: (() => {
    let messageSeq = 0
    return (input: unknown) => ({ kind: 'user-message', id: `dsh-msg-${++messageSeq}`, input })
  })(),
  default: { name: 'dsh-llm' },
}))

vi.mock('@deepseek-ai/dsh-session', () => ({
  SessionId: (id: string) => id,
  // fork 种子装配桩：偏移/序号恒等透传，buildForkSeed 产出按边界标注的种子数组（可断言入参）
  SessionLogOffset: (value: number) => value,
  SessionSeq: (value: number) => value,
  buildForkSeed: (events: readonly Record<string, unknown>[], boundary: number) =>
    events.map(event => ({ ...event, forkedAt: boundary })),
  default: { name: 'dsh-session' },
}))

vi.mock('@deepseek-ai/dsh-session-projection', () => ({ default: { name: 'dsh-session-projection' } }))
vi.mock('@deepseek-ai/dsh-subagent-spawn-in-process', () => ({ default: { name: 'dsh-subagent-spawn-in-process' } }))
// 无 default 插件：命名空间对象自身作为插件（右分支）；apply 显式 undefined 供 FakeContext 探测
vi.mock('@deepseek-ai/dsh-agent-loop', () => ({ name: 'dsh-agent-loop', apply: undefined, default: undefined }))
vi.mock('@deepseek-ai/dsh-system-prompt', () => ({ name: 'dsh-system-prompt', apply: undefined, default: undefined }))
// 官方 persona 行：会话作用域挂载由宿主显式调用（mountAgentPersona），桩只记录 agentCtx.plugin 调用
vi.mock('@deepseek-ai/dsh-persona', () => ({ default: { name: 'dsh-persona' } }))
vi.mock('@deepseek-ai/dsh-subagent', () => ({ default: { name: 'dsh-subagent' } }))
vi.mock('@deepseek-ai/dsh-tool-subagent', () => ({ default: { name: 'dsh-tool-subagent' } }))
// 官方文件工具套件：工具注册与策略执行由宿主提供方承载，桩只记录挂载
vi.mock('@deepseek-ai/dsh-tool-fs', () => ({ default: { name: 'dsh-tool-fs' } }))
vi.mock('@deepseek-ai/dsh-agent-instructions', () => ({ default: { name: 'dsh-agent-instructions' } }))
// fs 提供方：LocalFileSystem 以类桩承载（InkMindFileSystem 继承它；构造器只做 super+ctx.on）
vi.mock('@deepseek-ai/dsh-fs-local', () => ({
  LocalFileSystem: class { constructor(_ctx: unknown, _config: unknown) {} },
}))
vi.mock('@deepseek-ai/dsh-subagent-fork-in-process', () => ({ default: { name: 'dsh-subagent-fork-in-process' } }))

// 官方插件栈：settings/持久化/压缩/命令面/编排/后台任务/溢出/附件/子进程/技能/web/重试。
// FakeContext 只记录挂载；mock 形状与既有 SDK 模块同款（default 插件对象，无 apply → 不执行真实装配）
vi.mock('@deepseek-ai/dsh-session-persistence-jsonl', () => ({ name: 'dsh-session-persistence-jsonl', apply: undefined, default: undefined }))
vi.mock('@deepseek-ai/dsh-compaction', () => ({ default: { name: 'dsh-compaction' } }))
vi.mock('@deepseek-ai/dsh-compaction-basic', () => ({ default: { name: 'dsh-compaction-basic' } }))
vi.mock('@deepseek-ai/dsh-compaction-image-offload', () => ({ default: { name: 'dsh-compaction-image-offload' } }))
vi.mock('@deepseek-ai/dsh-compaction-tool-result-pruner', () => ({ default: { name: 'dsh-compaction-tool-result-pruner' } }))
vi.mock('@deepseek-ai/dsh-commands', () => ({ default: { name: 'dsh-commands' } }))
vi.mock('@deepseek-ai/dsh-command-compact', () => ({ default: { name: 'dsh-command-compact' } }))
vi.mock('@deepseek-ai/dsh-jobs', () => ({ default: { name: 'dsh-jobs' } }))
vi.mock('@deepseek-ai/dsh-jobs-local', () => ({ default: { name: 'dsh-jobs-local' } }))
vi.mock('@deepseek-ai/dsh-spill', () => ({ default: { name: 'dsh-spill' } }))
vi.mock('@deepseek-ai/dsh-spill-local', () => ({ default: { name: 'dsh-spill-local' } }))
vi.mock('@deepseek-ai/dsh-spill-policy', () => ({ default: { name: 'dsh-spill-policy' } }))
vi.mock('@deepseek-ai/dsh-attachment-local', () => ({ default: { name: 'dsh-attachment-local' } }))
vi.mock('@deepseek-ai/dsh-subprocess', () => ({ default: { name: 'dsh-subprocess' } }))
vi.mock('@deepseek-ai/dsh-subprocess-local', () => ({ LocalSubprocessRuntime: class { constructor(_ctx: unknown) {} } }))
vi.mock('@deepseek-ai/dsh-skill', () => ({ default: { name: 'dsh-skill' } }))
vi.mock('@deepseek-ai/dsh-tool-skill', () => ({ default: { name: 'dsh-tool-skill' } }))
vi.mock('@deepseek-ai/dsh-llm-retry', () => ({ default: { name: 'dsh-llm-retry' } }))
vi.mock('@deepseek-ai/dsh-user-questions', () => ({ name: 'dsh-user-questions', apply: undefined, default: undefined }))
vi.mock('@deepseek-ai/dsh-user-approval', () => ({ name: 'dsh-user-approval', apply: undefined, default: undefined }))
vi.mock('@deepseek-ai/dsh-tool-ask-user', () => ({ name: 'dsh-tool-ask-user', apply: undefined, default: undefined }))
vi.mock('@deepseek-ai/dsh-tool-web', () => ({ default: { name: 'dsh-tool-web' } }))
vi.mock('@deepseek-ai/dsh-web-fetch-http', () => ({ default: { name: 'dsh-web-fetch-http' } }))
vi.mock('@deepseek-ai/dsh-token-meter', () => ({ default: { name: 'dsh-token-meter' } }))
vi.mock('@deepseek-ai/dsh-web', () => ({ default: { name: 'dsh-web' } }))
// 官方系统命令工具族（平台对）：shell-env 与两个工具是无 default 的应用对象；两个执行器是类导出
vi.mock('@deepseek-ai/dsh-shell-env', () => ({ name: 'dsh-shell-env', inject: [], apply: vi.fn(), default: undefined }))
vi.mock('@deepseek-ai/dsh-pwsh-local', () => ({ default: { name: 'dsh-pwsh-local' } }))
vi.mock('@deepseek-ai/dsh-tool-pwsh', () => ({ name: 'dsh-tool-pwsh', inject: ['tools', 'shell', 'systemPrompt', 'shellEnv'], apply: vi.fn(), default: undefined }))
vi.mock('@deepseek-ai/dsh-bash-local', () => ({ default: { name: 'dsh-bash-local' } }))
vi.mock('@deepseek-ai/dsh-tool-bash', () => ({ name: 'dsh-tool-bash', inject: ['tools', 'shell', 'systemPrompt', 'shellEnv'], apply: vi.fn(), default: undefined }))

// 官方 profile 引导面（harness-profile 依赖）：boot 用 FakeContext 承接；prepare 与桥按官方时序驱动
const mockHarnessBoot = vi.hoisted(() => ({
  boot: vi.fn(),
  loadProfileDirectory: vi.fn(),
  createRuntimeResolution: vi.fn(),
  readProfilePatches: vi.fn(),
  PluginPackages: { name: 'plugin-packages', apply: vi.fn() },
  PROFILE_PATCH_FILENAME: 'cordis.patch.yml',
  PROFILES_DIR: 'profiles',
}))
vi.mock('@deepseek-ai/dsh-app-boot', () => mockHarnessBoot)

vi.mock('@deepseek-ai/dsh-agent', () => ({ installModelSelection: vi.fn(), default: { name: 'dsh-agent' } }))

vi.mock('@deepseek-ai/dsh-credentials', () => {
  class CredentialProvider {
    ctx: unknown
    constructor(ctx: unknown) {
      this.ctx = ctx
      h.state.credentialProviders.push(this as unknown as CredentialStub)
    }
  }
  return { CredentialProvider }
})

vi.mock('../../../src/main/agent/web-search-provider', () => ({ default: { name: 'web-search-free' } }))
vi.mock('@deepseek-ai/dsh-session-store', () => ({ default: { name: 'dsh-session-store' } }))
vi.mock('@deepseek-ai/dsh-session-data-persisted', () => ({ default: { name: 'dsh-session-data-persisted' } }))
vi.mock('@deepseek-ai/dsh-tool-registry-native', () => ({ name: 'dsh-tool-registry-native', apply: vi.fn(), default: undefined }))
vi.mock('@deepseek-ai/dsh-working-directory', () => ({ default: { name: 'dsh-working-directory' } }))
vi.mock('@deepseek-ai/dsh-tools', () => ({ defineTool: (def: unknown) => def, default: { name: 'dsh-tools' } }))
vi.mock('@deepseek-ai/dsh-tool-call-timeout-policy', () => ({ default: { name: 'dsh-tool-call-timeout-policy', apply: vi.fn() } }))

vi.mock('@deepseek-ai/dsh-llm-pi-ai', () => ({
  supportedProtocols: () => ['openai-completions', 'anthropic-messages'],
  default: { name: 'dsh-llm-pi-ai' },
}))

// deepseek-native 供应商层：与 pi-ai 层同款 mock 形状（default 插件对象，FakeContext 只记录挂载）
vi.mock('@deepseek-ai/dsh-llm-deepseek', () => ({
  default: { name: 'dsh-llm-deepseek' },
}))

vi.mock('@deepseek-ai/dsh-launch-environment', () => ({
  DSH_LAUNCH_ENVIRONMENT_KEY: Symbol('dsh-launch-environment'),
  createLaunchEnvironmentSnapshot: (layers: unknown[]) => ({ layers }),
}))

const {
  mockReadModelsFile,
  mockReadBindingsFile,
  mockLoadApiKeys,
  mockResolveAgentAllowedTools,
  mockBuildDirectoryGuide,
  mockAttachMcpSupervisor,
  mockDisposeMcpSupervisor,
  mockMcpSupervisorGeneration,
  mockReadFreeSearchSettings,
  mockCreateInkMindSkillProvider,
  mockInvalidateSkillCatalog,
  mockOnSkillsChanged,
  mockFindCustomAgent,
  mockRegisterInkMindGlobalTools,
  mockSetAgentIdentity,
  mockInjectDirectoryGuide,
  mockInjectTaskScopePolicy,
  mockInjectReadPolicy,
  mockInjectWordCountPolicy,
  mockBuildWordCountPolicy,
  mockGetChapterWordsSetting,
  mockHasImageModelConfigured,
  mockGetEffectiveNovelMeta,
  mockResolveSkillsForAgent,
  mockWriteLog,
  mockResolveNodeExecutable,
  mockResolvePtcBootstrapPath,
} = vi.hoisted(() => {
  return {
    mockReadModelsFile: vi.fn(async (_path: string): Promise<{ providers: unknown[]; imageProviders: unknown[] }> => ({ providers: [], imageProviders: [] })),
    mockReadBindingsFile: vi.fn(async (_path: string): Promise<Record<string, unknown>> => ({ defaultModelId: null, bindings: [] })),
    mockLoadApiKeys: vi.fn(async (_dir: string) => new Map<string, string>()),
    // 工具绑定解析入口（绑定表 × 本次运行注册表求交）：缺省零工具，用例按需编程
    mockResolveAgentAllowedTools: vi.fn(async (_agentDir: string, _agentId: string, _registered: readonly string[]) => [] as string[]),
    mockBuildDirectoryGuide: vi.fn(async (): Promise<string> => '目录指南文本'),
    mockAttachMcpSupervisor: vi.fn(),
    mockDisposeMcpSupervisor: vi.fn(async () => {}),
    mockMcpSupervisorGeneration: vi.fn(() => 1),
    // 免密搜索覆盖段（settings.yaml free-search 段）：缺省空段 = 全部走出厂引擎/市场/语言
    mockReadFreeSearchSettings: vi.fn(async () => ({})),
    mockCreateInkMindSkillProvider: vi.fn(() => ({ id: 'fake-skill' })),
    mockInvalidateSkillCatalog: vi.fn(),
    mockOnSkillsChanged: vi.fn((_cb: () => void) => vi.fn()),
    mockFindCustomAgent: vi.fn(async (_dir: string, _agentId: string): Promise<unknown> => null),
    mockRegisterInkMindGlobalTools: vi.fn((_seam: unknown) => vi.fn()),
    mockSetAgentIdentity: vi.fn((agent: object, identity: Record<string, unknown>) => {
      h.state.identities.set(agent, identity)
    }),
    mockInjectDirectoryGuide: vi.fn(),
    mockInjectTaskScopePolicy: vi.fn(),
    mockInjectReadPolicy: vi.fn(),
    mockInjectWordCountPolicy: vi.fn(),
    // 字数约束文本：桩镜像真实契约——区间缺失时返回 null（不注入）
    mockBuildWordCountPolicy: vi.fn((range: string | null) =>
      range === null ? null : `【章节字数硬约束】${range}`),
    // 写作参数（章节字数区间）读取出口：默认给出出厂区间（dsh-runtime 装配期据此组装字数约束文本）
    mockGetChapterWordsSetting: vi.fn(async (): Promise<string | null> => '2100-2500'),
    mockHasImageModelConfigured: vi.fn(async () => true),
    mockGetEffectiveNovelMeta: vi.fn(async () => ({ title: 'novel', author: '作者甲' })),
    mockResolveSkillsForAgent: vi.fn(async () => [] as Array<{ id: string }>),
    // workflow 编排栈（官方栈在 FakeContext 下不装配）：Node 解析按需编程；
    // 模型侧工具无开关，随引擎栈恒挂载、可见性由代理工具绑定表裁决
    mockResolveNodeExecutable: vi.fn((): string | null => 'C:/node/node.exe'),
    // 打包态 PTC bootstrap 路径：测试默认开发态（null = 官方缺省解析），个别用例可覆盖
    mockResolvePtcBootstrapPath: vi.fn((): string | null => null),
    // 文件日志在单测里只进内存缓冲、不可观测：留痕契约（热挂载失败按 fingerprint 定位）改由本桩断言
    mockWriteLog: vi.fn(),
  }
})

vi.mock('../../../src/main/fs/models-config', () => ({
  readModelsFile: mockReadModelsFile,
  readBindingsFile: mockReadBindingsFile,
  DEEPSEEK_NATIVE_API: 'deepseek-native',
  DEEPSEEK_NATIVE_ROUTE_ID: 'deepseek-official',
}))

vi.mock('../../../src/main/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/logger')>()
  return { ...actual, writeLog: mockWriteLog }
})

vi.mock('../../../src/main/fs/local-credentials', () => ({ loadApiKeys: mockLoadApiKeys }))

// 工具绑定解析入口（绑定表 × 本次运行注册表）：桩返回用例编程的绑定结果，
// 真实求交逻辑见 tool-binding.spec / dsh-tools-extra.spec.ts
vi.mock('../../../src/main/agent/tool-binding', async importOriginal => {
  const actual = await importOriginal<typeof ToolBindingModule>()
  return { ...actual, resolveAgentAllowedTools: mockResolveAgentAllowedTools }
})

vi.mock('../../../src/main/agent/directory-guide', () => ({ buildDirectoryGuide: mockBuildDirectoryGuide }))

vi.mock('../../../src/main/mcp/mcp-supervisor', () => ({
  attachMcpSupervisor: mockAttachMcpSupervisor,
  disposeMcpSupervisor: mockDisposeMcpSupervisor,
  mcpSupervisorGeneration: mockMcpSupervisorGeneration,
}))

// 联网搜索无总开关（常驻挂载）：settings 侧只余免密搜索覆盖段与写作参数
vi.mock('../../../src/main/settings/runtime-settings', () => ({
  onSettingsUpdated: vi.fn(() => () => {}),
  readFreeSearchSettings: mockReadFreeSearchSettings,
  getChapterWordsSetting: mockGetChapterWordsSetting,
}))

// Node 解析（官方 PTC 子进程执行体）与插件目录装载：以可编程桩驱动「整栈挂载/跳过」「坏插件隔离」
vi.mock('../../../src/main/agent/node-executable', () => ({
  resolveNodeExecutable: mockResolveNodeExecutable,
  resolvePtcBootstrapPath: mockResolvePtcBootstrapPath,
}))
const pluginLoaderGate = vi.hoisted(() => ({
  plugins: [] as Array<{ name: string; plugin: unknown }>,
  fingerprint: '',
  failFingerprint: false,
}))
vi.mock('../../../src/main/agent/plugin-loader', () => ({
  loadPlugins: async () => pluginLoaderGate.plugins,
  pluginSetFingerprint: async () => {
    if (pluginLoaderGate.failFingerprint) throw new Error('指纹读取失败')
    return pluginLoaderGate.fingerprint
  },
  listInstalledPlugins: async () => [],
  pluginRootDir: () => 'C:/plugins',
  startPluginWatch: () => {},
  stopPluginWatch: () => {},
  installPluginPackage: async () => { throw new Error('单测不覆盖安装路径') },
  removePluginPackage: async () => {},
}))
// workflow 栈挂载失败注入：name 取值即抛（FakeContext 挂载前必读插件名）
const workflowStackGate = vi.hoisted(() => ({ failMount: false }))
/** 沙箱策略挂载失败注入（策略服务常驻挂载，独立 try 降级） */
const sandboxPolicyGate = vi.hoisted(() => ({ failMount: false }))
 vi.mock('@deepseek-ai/dsh-sandbox-policy', () => ({
  default: {
    get name(): string {
      if (sandboxPolicyGate.failMount) throw new Error('沙箱策略挂载失败')
      return 'dsh-sandbox-policy'
    },
  },
  setSandboxMode: () => {},
}))
vi.mock('@deepseek-ai/dsh-sandbox-local', () => ({
  default: {
    get name(): string {
      if (workflowStackGate.failMount) throw new Error('沙箱提供方挂载失败')
      return 'dsh-sandbox-local'
    },
  },
}))
vi.mock('@deepseek-ai/dsh-ptc-runtime-node', () => ({ default: { name: 'dsh-ptc-runtime-node' } }))
vi.mock('@deepseek-ai/dsh-workflow-ptc', () => ({ default: { name: 'dsh-workflow-ptc' } }))
vi.mock('@deepseek-ai/dsh-tool-workflow', () => ({ default: { name: 'dsh-tool-workflow' } }))

vi.mock('../../../src/main/skills/skill-provider', () => ({
  createInkMindSkillProvider: mockCreateInkMindSkillProvider,
  invalidateSkillCatalog: mockInvalidateSkillCatalog,
}))

vi.mock('../../../src/main/skills/skills-manager', () => ({
  onSkillsChanged: mockOnSkillsChanged,
  resolveSkillsForAgent: mockResolveSkillsForAgent,
}))

vi.mock('../../../src/main/fs/custom-agent-store', async importOriginal => {
  const actual = await importOriginal<typeof CustomAgentStoreModule>()
  return { ...actual, findCustomAgent: mockFindCustomAgent }
})

vi.mock('../../../src/main/agent/dsh-tools', () => ({
  setAgentIdentity: mockSetAgentIdentity,
  getAgentIdentity: (agent: object | undefined) => (agent ? h.state.identities.get(agent) : undefined),
  registerInkMindGlobalTools: mockRegisterInkMindGlobalTools,
  // 只读会话可见性过滤与真实实现同一判据（dsh-runtime 的 collectSessionDeniedTools 调用）
  readonlyDeniedTool: (name: string) => name.startsWith('mcp__')
    || ['write', 'edit', 'generate_image', 'pwsh', 'bash', 'run_skill_script', 'skill', 'delegate_task'].includes(name),
}))

import { setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { identityForSignal } from '../../../src/main/agent/fs-context'

vi.mock('../../../src/main/agent/workspace-context', () => ({
  injectDirectoryGuide: mockInjectDirectoryGuide,
  injectTaskScopePolicy: mockInjectTaskScopePolicy,
  injectReadPolicy: mockInjectReadPolicy,
  injectWordCountPolicy: mockInjectWordCountPolicy,
  injectWritingPolicy: vi.fn(),
  // 会话门面直读 buildWordCountPolicy 组装字数约束（区间来自写作参数设置），
  // 缺该导出即运行时报错：mock 工厂必须与真实模块导出一致
  buildWordCountPolicy: mockBuildWordCountPolicy,
}))

vi.mock('../../../src/main/image/image-service', () => ({
  hasImageModelConfigured: mockHasImageModelConfigured,
  getEffectiveNovelMeta: mockGetEffectiveNovelMeta,
}))

// ============================================================
// 被测模块与脚手架
// ============================================================
import {
  anchorSeqInEvents,
  buildForkSeedFrom,
  createDshSession,
  getDshRuntime,
  describeEffectiveModel,
  inheritedCutOfSeed,
  parseModelRef,
  peekDshRuntime,
  prunePersistedSession,
  rebuildRuntimeForPlugins,
  releaseDshRuntimeForWorkspaceChange,
  reloadWebTools,
  resolveReviewRouteForAgent,
  testModelConnection,
  runtimeToolNames,
  runtimeToolSchemas,
  shellToolPlugins,
  toProfile,
  type DshSession,
} from '../../../src/main/agent/dsh-runtime'
import type { DshSessionEvent } from '../../../src/main/agent/dsh-stream'
import { reviewToolCall } from '../../../src/main/agent/auto-review'
import { getCatalogProvider } from '../../../src/main/agent/provider-catalog'
import * as dshAgent from '@deepseek-ai/dsh-agent'

let dirSeq = 0
/** 每个测试独立 agentDir：强制重新引导，隔离模块级运行时缓存。
 *  必须用**真实临时目录**：早前用 POSIX 绝对路径 '/wsN/.inkmind'，在 Windows 上会被解析成
 *  当前盘根下的 'C:\wsN'——harness profile 引导真的往盘根写目录（profiles/desktop/…），
 *  一次单测跑出几百个 C:\wsN 垃圾目录。 */
const dirRoots: string[] = []
let lastDirRoot = ''
function nextDir(): string {
  dirSeq += 1
  const root = mkdtempSync(join(tmpdir(), `inkmind-dsh-runtime-extra-${dirSeq}-`))
  dirRoots.push(root)
  lastDirRoot = root
  return join(root, INKMIND_DIR)
}

afterAll(async () => {
  // 先收口最后一个运行时：其 fiber 仍握着临时目录里的会话/附件/spill 文件句柄，
  // Windows 上直接 rm 会被这些句柄阻塞（满载 worker + coverage 时曾 60s 超时）
  try {
    await peekDshRuntime(join(lastDirRoot, INKMIND_DIR))?.dispose()
  } catch {
    // 引导失败/已被前一用例收口：清理照常进行
  }
  // 逐个重试删除：剩余被外部进程短暂占用的目录最多重试 5 次，失败仍吞掉
  for (const root of dirRoots) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
}, 120_000)

/** 标准供应商条目（models.json 形状） */
function providerEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'deepseek',
    name: '深度求索',
    baseUrl: 'https://api.deepseek.com',
    api: 'openai-completions',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    ...overrides,
  }
}

function setModels(providers: unknown[]): void {
  mockReadModelsFile.mockResolvedValue({ providers, imageProviders: [] })
}

function setBindings(file: Record<string, unknown>): void {
  mockReadBindingsFile.mockResolvedValue(file)
}

function setApiKeys(map: Record<string, string>): void {
  mockLoadApiKeys.mockResolvedValue(new Map(Object.entries(map)))
}

/** 标准环境：单供应商 + 默认绑定 + API Key + 默认能力元数据 */
function standardEnv(): void {
  setModels([providerEntry()])
  setBindings({ defaultModelId: 'deepseek:deepseek-chat', bindings: [] })
  setApiKeys({ deepseek: 'sk-test' })
  h.state.llmInfo = {
    reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
    context: { contextWindow: 131072 },
  }
}

function lastCore(): CoreFake {
  const core = h.state.cores[h.state.cores.length - 1]
  if (!core) throw new Error('引导尚未到达桥接层')
  return core
}

function lastCreated(): CreatedRecord {
  const created = h.state.created[h.state.created.length - 1]
  if (!created) throw new Error('agents.create 尚未被调用')
  return created
}

interface PiAiMount {
  config: { providers: Record<string, Record<string, unknown>> }
  fiber: FiberStub
}

function piAiMounts(): PiAiMount[] {
  return h.state.mounts
    .filter(m => Boolean((m.config as { providers?: unknown })?.providers))
    .map(m => ({ config: m.config as PiAiMount['config'], fiber: m.fiber }))
}

/** 按插件名筛选挂载记录（挂载插件在测试侧为 unknown 形状：类型守卫收窄后读 name，
 *  class 插件实例化后同形状；抽象 seam 包未挂载时自然缺席） */
function mountsOf(pluginName: string): MountRecord[] {
  return h.state.mounts.filter(m =>
    typeof m.plugin === 'object' && m.plugin !== null && 'name' in m.plugin
    && typeof m.plugin.name === 'string' && m.plugin.name === pluginName)
}

/** web 工具栈插件名清单（web seam + 工具面 + 抓取传输 + 免密搜索后端，挂载/拆除断言共用） */
const WEB_STACK_PLUGINS = ['dsh-web', 'dsh-tool-web', 'dsh-web-fetch-http', 'web-search-free']

/** 会话事件捕获 */
function capture(): { events: DshSessionEvent[]; listener: (e: DshSessionEvent) => void } {
  const events: DshSessionEvent[] = []
  return { events, listener: e => events.push(e) }
}

/** 打开一个标准小说会话（scope + agentId），返回驱动句柄 */
async function openSession(options: Record<string, unknown> = {}) {
  const dir = nextDir()
  const session = await createDshSession({
    agentDir: dir,
    cwd: '/ws/novel',
    agentId: 'novel-writer',
    scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    ...options,
  } as Parameters<typeof createDshSession>[0])
  const { opts, agentCtx, agent, handle } = lastCreated()
  const cap = capture()
  session.subscribe(cap.listener)
  return { dir, session, opts, agentCtx, agent, handle, events: cap.events }
}

/** session/event 注入辅助（handler 按 session 引用相等过滤） */
function fireSessionEvent(agentCtx: AgentCtxFake, session: unknown, event: Record<string, unknown>): void {
  agentCtx.fire('session/event', session, event)
}

/** 该 agentCtx 上注册的 agent/request waterfall 监听（温度注入点）：官方 selection 在测试里是桩，
 *  这里取到的就是 installAgentTemperature 注册的那一个 */
function requestWaterfall(agentCtx: AgentCtxFake): (payload: unknown, next: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>> {
  const listener = agentCtx.handlers.get('agent/request')?.[0]
  if (!listener) throw new Error('agent/request 监听未注册')
  return listener as never
}

const originalConstants = C()
let logSpies: { log: Mock; info: Mock; warn: Mock; error: Mock }

beforeEach(() => {
  vi.clearAllMocks()
  h.state.contexts.length = 0
  h.state.mounts.length = 0
  h.state.cores.length = 0
  h.state.created.length = 0
  h.state.pendingBridge.length = 0
  h.state.deferBridge = false
  h.state.registerReturns.length = 0
  h.state.credentialProviders.length = 0
  h.state.snapshot = []
  h.state.failCreate = null
  h.state.failWhenIdle = null
  h.state.failHandleDispose = false
  h.state.streamChunks = []
  h.state.streamError = null
  h.state.extraRegisteredNames = []
  h.state.toolsStub = null
  h.state.globalToolNames = [...GLOBAL_ASSISTANT_TOOL_NAMES]
  h.state.pluginUpdateRejects.clear()
  h.state.pluginDisposeRejects.clear()
  h.state.registeredNames = null
  mockFindCustomAgent.mockResolvedValue(null)
  standardEnv()
  mockResolveNodeExecutable.mockReturnValue('C:/node/node.exe')
  mockResolvePtcBootstrapPath.mockReturnValue(null)
  pluginLoaderGate.plugins = []
  pluginLoaderGate.fingerprint = ''
  pluginLoaderGate.failFingerprint = false
  workflowStackGate.failMount = false
  h.state.skillProviders.length = 0
  mockBuildDirectoryGuide.mockResolvedValue('目录指南文本')
  mockHasImageModelConfigured.mockResolvedValue(true)
  mockGetEffectiveNovelMeta.mockResolvedValue({ title: 'novel', author: '作者甲' })
  mockResolveSkillsForAgent.mockResolvedValue([])
  mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'generate_image'])
  mockRegisterInkMindGlobalTools.mockImplementation(() => vi.fn())
  // 官方 profile 引导桩：loadProfileDirectory 回真目录（脚手架写盘落临时工作空间）、
  // boot 按官方时序 prepare → 桥（真 bootHarnessTree 注入）→ 收树；失败按官方语义释放
  mockHarnessBoot.loadProfileDirectory.mockImplementation((_bin: string, dir: string) => ({
    name: 'desktop',
    dir,
    patchPath: `${dir}/cordis.patch.yml`,
    layers: [{ packageName: 'inkmind.bundle', packageDir: `${dir}/node_modules/inkmind.bundle`, patchPaths: [], patches: [] }],
    patches: [],
    skippedBundles: [],
  }))
  mockHarnessBoot.createRuntimeResolution.mockResolvedValue({})
  mockHarnessBoot.readProfilePatches.mockReturnValue([])
  mockHarnessBoot.boot.mockImplementation(async (...args: unknown[]) => {
    const prepare = args[3] as ((ctx: unknown) => Promise<void> | void) | undefined
    const host = new h.FakeContext() as unknown as { fiber: { dispose: () => Promise<unknown> } }
    try {
      await prepare?.(host)
      const bridge = (globalThis as Record<string, unknown>).__inkmindHarnessBridge
      if (typeof bridge === 'function') await (bridge as (ctx: unknown) => Promise<unknown>)(host)
      return host
    } catch (error) {
      await host.fiber.dispose().catch(() => undefined)
      throw error
    }
  })
  logSpies = {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}) as unknown as Mock,
    info: vi.spyOn(console, 'info').mockImplementation(() => {}) as unknown as Mock,
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}) as unknown as Mock,
    error: vi.spyOn(console, 'error').mockImplementation(() => {}) as unknown as Mock,
  }
})

afterEach(() => {
  setAppConstants(originalConstants)
  vi.restoreAllMocks()
})

// ============================================================
// 引导生命周期
// ============================================================
describe('bootstrapRuntime 引导', () => {
  it('挂载插件树并提供空启动环境快照（环境隔离：ambient 凭据永远 miss）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(h.state.contexts).toHaveLength(1)
    const ctx = h.state.contexts[0]
    // 官方 prepare 钩子先 provide profileContext 与空启动环境快照（环境隔离：ambient 凭据永远 miss）
    const launchEntry = ctx.provided.find(entry => entry[0] === DSH_LAUNCH_ENVIRONMENT_KEY)
    expect(launchEntry?.[1]).toEqual({ layers: [] })
    const byName = (name: string) => h.state.mounts.find(m => (m.plugin as { name?: string })?.name === name)
    for (const name of ['dsh-session-projection', 'dsh-system-prompt', 'dsh-agent-loop', 'dsh-subagent',
      'dsh-subagent-spawn-in-process', 'dsh-subagent-fork-in-process', 'dsh-tool-subagent',
      'dsh-token-meter', 'dsh-commands', 'dsh-skill', 'inkmind-skill-provider',
      'dsh-jobs-local', 'dsh-spill-local', 'dsh-compaction-image-offload',
      'InkMindFileSystem', 'dsh-agent-instructions', 'dsh-tool-fs', 'inkmind-bridge']) {
      expect(byName(name), name).toBeTruthy()
    }
    // 抽象 seam 包不得作为插件挂载：基类实例占住服务名使本地实现 fiber FAILED
    for (const name of ['dsh-compaction', 'dsh-jobs', 'dsh-spill', 'dsh-subprocess',
      'dsh-settings-file', 'dsh-shell']) {
      expect(byName(name), name).toBeUndefined()
    }
    // 系统命令工具族：平台对只挂本平台一套（win32=pwsh / 其余=bash），另一套不挂
    const shellPair = process.platform === 'win32'
      ? { executor: 'dsh-pwsh-local', tool: 'dsh-tool-pwsh', foreign: ['dsh-bash-local', 'dsh-tool-bash'] }
      : { executor: 'dsh-bash-local', tool: 'dsh-tool-bash', foreign: ['dsh-pwsh-local', 'dsh-tool-pwsh'] }
    for (const name of ['dsh-shell-env', shellPair.executor, shellPair.tool]) {
      expect(byName(name), name).toBeTruthy()
    }
    for (const name of shellPair.foreign) expect(byName(name), name).toBeUndefined()
    expect(byName('dsh-shell-env')!.config).toEqual({ dshHome: lastDirRoot })
    expect(byName(shellPair.executor)!.config).toEqual({
      timeoutMs: C().shell.timeoutMs,
      maxTimeoutMs: C().shell.maxTimeoutMs,
      maxOutputBytes: C().shell.maxOutputBytes,
      maxSpillBytes: C().shell.maxSpillBytes,
      graceMs: C().shell.graceMs,
    })
    expect(byName(shellPair.tool)!.config).toEqual({ enableRunInBackground: C().shell.runInBackground })
    expect(byName('dsh-system-prompt')!.config).toEqual({ includeHarnessIdentity: false })
    expect(byName('dsh-agent-loop')!.config).toEqual({ agents: [] })
    expect(byName('dsh-subagent-spawn-in-process')!.config).toEqual({ providerName: 'spawn' })
    expect(byName('dsh-subagent-fork-in-process')!.config).toEqual({ providerName: 'fork' })
    const subagentTunables = C().dsh.subagent
    expect(byName('dsh-tool-subagent')!.config).toEqual({
      provider: 'spawn',
      toolName: 'subagent',
      enableRunInBackground: false,
      backgroundMode: subagentTunables.backgroundMode,
      maxDepth: subagentTunables.maxDepth,
      modelSelectionSettings: subagentTunables.modelSelectionSettings,
    })
    expect(byName('dsh-agent-instructions')!.config).toEqual({
      dshHome: lastDirRoot,
      projectRootMarkers: [INKMIND_DIR],
      maxBytes: C().agentInstructions.maxBytes,
      maxSourceBytes: C().agentInstructions.maxSourceBytes,
    })
    expect(logSpies.info).toHaveBeenCalledWith('[dsh-runtime] AGENTS.md 指令插件已挂载:',
      expect.objectContaining({ dshHome: lastDirRoot }))
    expect(mockAttachMcpSupervisor).toHaveBeenCalledWith(ctx)
    // 技能提供方工厂已登记：调用登记的工厂即触发 createInkMindSkillProvider
    expect(h.state.skillProviders).toHaveLength(1)
    h.state.skillProviders[0]()
    expect(mockCreateInkMindSkillProvider).toHaveBeenCalledTimes(1)
  })

  it('shellToolPlugins：win32 选官方 PowerShell 对，其余平台选官方 Bash 对（纯函数两分支穷尽）', async () => {
    const [pwsh, toolPwsh, bash, toolBash] = await Promise.all([
      import('@deepseek-ai/dsh-pwsh-local'),
      import('@deepseek-ai/dsh-tool-pwsh'),
      import('@deepseek-ai/dsh-bash-local'),
      import('@deepseek-ai/dsh-tool-bash'),
    ])
    expect(shellToolPlugins('win32').executor).toBe(pwsh)
    expect(shellToolPlugins('win32').tool).toBe(toolPwsh)
    expect(shellToolPlugins('linux').executor).toBe(bash)
    expect(shellToolPlugins('linux').tool).toBe(toolBash)
    expect(shellToolPlugins('darwin').executor).toBe(bash)
    expect(shellToolPlugins('darwin').tool).toBe(toolBash)
  })

  it('桥接 apply：注册 InkMind 全局工具（register/guard 桥接可用，不再自建 mcp_call 网关）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(mockRegisterInkMindGlobalTools).toHaveBeenCalledTimes(1)
    const seam = mockRegisterInkMindGlobalTools.mock.calls[0][0] as unknown as {
      tools: { register: (def: unknown) => () => void; guard: (g: (exec: unknown) => string | undefined) => () => void }
    }
    const core = lastCore()
    seam.tools.register({ name: 'seam-probe' })
    const guardDisposer = seam.tools.guard(() => undefined)
    expect(core.tools.register).toHaveBeenCalledWith({ name: 'seam-probe' })
    expect(core.tools.guard).toHaveBeenCalled()
    expect(typeof guardDisposer).toBe('function')
    // official-direct：mcp_call 网关已删除，core.tools.register 的首个注册项即桥接 seam 探针
    expect((core.tools.register.mock.calls[0][0] as { name: string }).name).toBe('seam-probe')
  })

  it('供应商层挂载：合法 profile 进入 pi-ai，非法条目剔除；停用条目不挂载', async () => {
    setModels([
      providerEntry(),
      { id: 'broken', baseUrl: '', models: [{ id: 'x' }] },
      { id: 42, baseUrl: 'https://x' },
      { id: '', baseUrl: 'https://y' },
      { id: 'suspended', enabled: false, baseUrl: 'https://suspended.example.com', models: [{ id: 'x' }] },
    ])
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const mounts = piAiMounts()
    expect(mounts).toHaveLength(1)
    expect(Object.keys(mounts[0].config.providers)).toEqual(['deepseek'])
  })

  it('无可挂载供应商时不挂 pi-ai 层（空模型引导仍成功）；全空配置按未配置降级', async () => {
    // 供应商条目在但模型列表空：toProfile 归一为 null → profiles 空 → 引导成功但不挂 pi-ai 层
    setModels([providerEntry({ models: [] })])
    const dir = nextDir()
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ providerId: 'deepseek' })
    expect(piAiMounts()).toHaveLength(0)
    expect(h.state.contexts).toHaveLength(1)
    // 供应商整体缺失：describeEffectiveModel 在引导前降级 null（不新建运行时）
    setModels([])
    await expect(describeEffectiveModel(nextDir())).resolves.toBeNull()
    expect(h.state.contexts).toHaveLength(1)
  })

  it('coreReady 超时：中文错误、fiber 释放失败被吞、缓存清空后可重新引导', async () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.dsh.coreReadyTimeoutMs = 300
    setAppConstants(constants)
    h.state.deferBridge = true
    const dir = nextDir()
    // 引导失败从 createDshSession 透出（describeEffectiveModel 会降级吞掉）
    const pending = createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    await vi.waitFor(() => expect(h.state.contexts).toHaveLength(1))
    // bootstrap 失败路径的 fiber 释放自身故障也被吞掉（不影响中文错误透出）
    h.state.contexts[0].fiber.dispose.mockRejectedValueOnce(new Error('fiber 释放失败'))
    await expect(pending).rejects.toThrow(`等待 dsh 核心服务就绪超时（${C().dsh.coreReadyTimeoutMs}ms），请重启应用重试`)
    expect(h.state.contexts[0].fiber.dispose).toHaveBeenCalled()
    // 缓存已清空：修复后重新引导（新 Context）
    h.state.deferBridge = false
    const session = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(h.state.contexts).toHaveLength(2)
    await session.dispose()
  })

  it('coreReady 被拒绝：原样透传，注销已注册工具并释放 fiber', async () => {
    h.state.deferBridge = true
    const dir = nextDir()
    const toolsDisposer = vi.fn()
    mockRegisterInkMindGlobalTools.mockReturnValue(toolsDisposer)
    const pending = createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    const rejectingCore = h.makeRejectingCore('core 注入失败')
    h.state.pendingBridge.shift()!(rejectingCore)
    await expect(pending).rejects.toThrow('core 注入失败')
    // 桥接已注册的工具在失败路径显式注销
    expect(toolsDisposer).toHaveBeenCalled()
    expect(h.state.contexts[0].fiber.dispose).toHaveBeenCalled()
  })

  it('供应商配置序列化失败（BigInt）：中文包装错误', async () => {
    setModels([{ id: 'deepseek', baseUrl: 'https://x', models: [{ id: 'deepseek-chat', weird: BigInt(1) }] }])
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow(/^供应商配置序列化失败: /)
  })

  it('供应商配置序列化失败（非 Error 抛出）：String(err) 包装', async () => {
    setModels([{
      id: 'deepseek', baseUrl: 'https://x', models: [{ id: 'deepseek-chat' }],
      toJSON() { throw 'boom' },
    }])
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('供应商配置序列化失败: boom')
  })

  it('配置修复后重试成功：释放失败引导树并重新挂载供应商', async () => {
    setModels([{ id: 'deepseek', baseUrl: 'https://x', models: [{ id: 'deepseek-chat', weird: BigInt(1) }] }])
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('供应商配置序列化失败')
    expect(h.state.contexts).toHaveLength(1)
    expect(h.state.contexts[0].fiber.dispose).toHaveBeenCalledOnce()
    standardEnv()
    const session = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(h.state.contexts).toHaveLength(2)
    expect(h.state.contexts[1].fiber.dispose).not.toHaveBeenCalled()
    expect(piAiMounts()).toHaveLength(1)
    await session.dispose()
  })

  it('旧引导失败不误清新引导缓存（tracked 身份校验 + 旧 dispose 吞错）', async () => {
    h.state.deferBridge = true
    const dirA = nextDir()
    const dirB = nextDir()
    const pA = createDshSession({ agentDir: dirA, cwd: '/ws/novel' })
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    // A 引导在途时切换到 B：runtimePromise 已被 trackedB 取代，且对 trackedA 挂了 dispose 收尾
    const pB = createDshSession({ agentDir: dirB, cwd: '/ws/novel' })
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(2))
    // A 以拒绝收尾：trackedA.catch 中 runtimePromise !== trackedA → 不清缓存；dispose 链 .catch 吞错
    h.state.pendingBridge[0](h.makeRejectingCore('A 注入失败'))
    await expect(pA).rejects.toThrow('A 注入失败')
    // B 正常收尾
    h.state.pendingBridge[1](h.makeCore())
    const sessionB = await pB
    expect(sessionB).toBeTruthy()
    // 缓存未被 A 的失败误清：dirB 再次开会话复用运行时（不新建 Context）
    const s2 = await createDshSession({ agentDir: dirB, cwd: '/ws/novel' })
    expect(h.state.contexts).toHaveLength(2)
    await sessionB.dispose()
    await s2.dispose()
  })

  it('引导在途的同指纹并发调用复用同一棵树（插件存在时不因「已挂载指纹」滞后而重复引导）', async () => {
    pluginLoaderGate.fingerprint = 'fp-boot-storm'
    h.state.deferBridge = true
    const dir = nextDir()
    // 三个调用都在首次引导的同步窗口内进入（runtimePromise 仍为空）：后到者必须复用同一在途树
    const p1 = getDshRuntime(dir)
    const p2 = getDshRuntime(dir)
    const p3 = getDshRuntime(dir)
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    expect(h.state.contexts).toHaveLength(1)
    h.state.pendingBridge[0](h.makeCore())
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r2).toBe(r1)
    expect(r3).toBe(r1)
    expect(h.state.contexts).toHaveLength(1)
    await r1.dispose()
  })

  it('插件重建在途：并发调用复用新引导，绝不返回正被销毁的旧运行时', async () => {
    const dir = nextDir()
    const old = await getDshRuntime(dir)
    pluginLoaderGate.fingerprint = 'fp-rebuilt'
    h.state.deferBridge = true
    // 同一 tick 连发两次：两次都在首个 .then 之前捕获旧 runtimePromise 快照，竞态才成立
    const rebooting = getDshRuntime(dir)
    const concurrent = getDshRuntime(dir)
    let concurrentResolved: unknown = null
    void concurrent.then(runtime => { concurrentResolved = runtime })
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    // 重建在途：后到调用必须等同一棵新树，而不是立刻拿到即将 dispose 的旧 runtime
    expect(concurrentResolved).toBeNull()
    h.state.pendingBridge[0](h.makeCore())
    const [rebuilt, concurrentRuntime] = await Promise.all([rebooting, concurrent])
    expect(concurrentRuntime).toBe(rebuilt)
    expect(concurrentRuntime).not.toBe(old)
    await rebuilt.dispose()
  })

  it('引导在途（无驻留运行时）：驻留快照为空，桥接完成后才可读取', async () => {
    h.state.deferBridge = true
    const dir = nextDir()
    const pending = getDshRuntime(dir)
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    expect(peekDshRuntime(dir)).toBeNull()
    h.state.pendingBridge[0](h.makeCore())
    const runtime = await pending
    await runtime.dispose()
  })

  it('装配期注入 auto 审查路由：逐次读当前绑定，不吃引导期快照', async () => {
    const dir = nextDir()
    // 引导前先给一份旧绑定：若实现把路由缓存成快照，下面第二次绑定就不会生效
    setBindings({ defaultModelId: 'prov-old:model-old', bindings: [] })
    await getDshRuntime(dir)
    setBindings({
      defaultModelId: 'prov-new:model-new',
      bindings: [{ agentId: 'novel-writer', modelId: 'prov-writer:model-writer' }],
    })
    const captured: Array<{ provider: string; model: string }> = []
    const fakeLlm = {
      stream: async (options: { provider: string; model: string }) => {
        captured.push({ provider: options.provider, model: options.model })
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ALLOW' }
        })()
      },
    }
    const ctx = { get: (name: string) => name === 'llm' ? fakeLlm : undefined } as never
    await expect(reviewToolCall(ctx, {
      toolName: 'write',
      workspaceRoot: dir,
      agentId: 'novel-writer',
    })).resolves.toBe('allow')
    // 自选模型优先；未自选的代理回落默认模型（与建会话同源）
    await expect(reviewToolCall(ctx, {
      toolName: 'write',
      workspaceRoot: dir,
      agentId: 'novel-general',
    })).resolves.toBe('allow')
    expect(captured).toEqual([
      { provider: 'prov-writer', model: 'model-writer' },
      { provider: 'prov-new', model: 'model-new' },
    ])
  })

  it('沙箱策略挂载失败：只留痕降级（权限模式的沙箱轴不生效，其余能力照常）', async () => {
    sandboxPolicyGate.failMount = true
    try {
      const dir = nextDir()
      await getDshRuntime(dir)
      expect(mockWriteLog).toHaveBeenCalledWith('error', 'agent', expect.stringContaining('沙箱策略挂载失败'))
      // 其它能力不受影响
      expect(mountsOf('inkmind-bridge').length).toBeGreaterThan(0)
    } finally {
      sandboxPolicyGate.failMount = false
    }
  })

  it('system-prompt/assemble：挂载期监听把 {{变量}} 固定成字面量（不取值、不抛未知变量）', async () => {
    const dir = nextDir()
    await getDshRuntime(dir)
    const ctx = h.state.contexts.find(item => {
      const listeners = (item as unknown as { listeners?: Map<string, Array<(...args: never[]) => unknown>> }).listeners
      return listeners?.has('system-prompt/assemble') === true
    }) as unknown as { listeners: Map<string, Array<(assembly: unknown, context: unknown, next: () => Promise<unknown>) => Promise<unknown>>> }
    const listener = ctx.listeners.get('system-prompt/assemble')?.[0]
    expect(listener).toBeTruthy()
    const assembly = {
      sections: [{ name: 's', text: '{{model}} 与 {{unknown_fact}}' }],
      contexts: [],
      variables: { model: 'deepseek' } as Record<string, string | undefined>,
    }
    const final = await listener!(assembly, {}, async () => assembly) as typeof assembly
    expect(final.variables.model).toBe('{{model}}')
    expect(final.variables.unknown_fact).toBe('{{unknown_fact}}')
  })

  it('工作空间迁移释放运行时：dispose 当前代并清空驻留快照', async () => {
    const dir = nextDir()
    await getDshRuntime(dir)
    const ctx = h.state.contexts.at(-1)!
    await releaseDshRuntimeForWorkspaceChange()
    expect(ctx.fiber.dispose).toHaveBeenCalled()
    expect(peekDshRuntime(dir)).toBeNull()
  })

  it('插件变更重引导：指纹读取失败按空指纹继续（失败只留痕，不阻断后续引导）', async () => {
    const dir = nextDir()
    await getDshRuntime(dir)
    pluginLoaderGate.failFingerprint = true
    await rebuildRuntimeForPlugins()
    // 指纹读取失败按空指纹继续重引导（留痕由失败分支给出；重建成功本身也要留痕）
    expect(mockWriteLog.mock.calls.map(call => String(call[2])).join('\n')).toContain('plugin_change_rebuilt')
    pluginLoaderGate.failFingerprint = false
  })

it('web 工具栈常驻挂载（web seam + tool-web + fetch 传输 + 免密搜索后端）：联网无全局总开关', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    // web 能力 seam 必须随栈挂载：dsh-tool-web 与搜索后端均 inject(['web'])，缺挂会让整栈 fiber 停留待装配
    expect(mountsOf('dsh-web')).toHaveLength(1)
    expect(mountsOf('dsh-tool-web')).toHaveLength(1)
    expect(mountsOf('dsh-web-fetch-http')).toHaveLength(1)
    // 工具面与抓取传输的调用参数取自 constants.json 真源（结果上限与超时同源，禁止就地硬编码）
    const websearch = C().websearch
    // seam 显式钉选搜索 provider：多个可用 provider 且未钉选时报 WEB_PROVIDER_AMBIGUOUS
    // fetch provider 同样显式钉选（官方 dsh-web-fetch-http 提供 fetch 能力，避免多提供方歧义）
    expect(mountsOf('dsh-web')[0].config).toEqual({
      searchProvider: websearch.freeSearch.providerId,
      fetchProvider: websearch.fetchProviderId,
    })
    expect(mountsOf('dsh-tool-web')[0].config).toEqual({
      search: true,
      fetch: true,
      searchMaxResults: websearch.maxResults,
      searchMaxQueries: websearch.maxQueries,
      searchTimeoutMs: websearch.searchTimeoutMs,
      fetchTimeoutMs: websearch.searchTimeoutMs,
      fetchMaxOutputChars: websearch.fetchMaxOutputChars,
    })
    expect(mountsOf('dsh-web-fetch-http')[0].config).toEqual({
      maxResponseBytes: C().dsh.webTools.fetchMaxResponseBytes,
      maxBodyChars: C().dsh.webTools.fetchMaxBodyChars,
      timeoutMs: websearch.searchTimeoutMs,
      maxRedirects: C().dsh.webTools.fetchMaxRedirects,
    })
    // 免密搜索后端：引擎/市场/语言三项取自 constants 真源，零凭据零端点（不派生自对话供应商）
    expect(mountsOf('web-search-free')[0].config).toEqual({
      provider: websearch.freeSearch.engine,
      bingMarket: websearch.freeSearch.bingMarket,
      lang: websearch.freeSearch.lang,
      id: websearch.freeSearch.providerId,
    })
    expect(logSpies.info).toHaveBeenCalledWith(expect.stringContaining('联网搜索工具栈已挂载'))
  })

  it('对话供应商未配 Key：web 整栈照挂（免密后端不消费任何凭据）', async () => {
    setApiKeys({})
    const dir = nextDir()
    await describeEffectiveModel(dir)
    for (const name of WEB_STACK_PLUGINS) expect(mountsOf(name), name).toHaveLength(1)
    // 免密后端配置里不存在任何凭据字段：Key 缺失不影响搜索能力
    expect(Object.keys(mountsOf('web-search-free')[0].config as Record<string, unknown>))
      .not.toContain('apiKeyEnv')
  })

  it('同目录复用运行时；迁移目录重建并异步 dispose 旧运行时（共享态按所有权清理，不误拆新代）', async () => {
    const dirA = nextDir()
    await describeEffectiveModel(dirA)
    await describeEffectiveModel(dirA)
    expect(h.state.contexts).toHaveLength(1)
    const piAiBefore = piAiMounts()[0]
    const toolsDisposer = mockRegisterInkMindGlobalTools.mock.results[0].value as Mock
    // 旧 pi-ai 层 dispose 故障被吞（不影响迁移）
    piAiBefore.fiber.dispose.mockRejectedValue(new Error('pi-ai 释放失败'))
    const dirB = nextDir()
    await describeEffectiveModel(dirB)
    expect(h.state.contexts).toHaveLength(2)
    // 旧运行时异步 dispose：闭包私有工具注销 + 自身 fiber/pi-ai 层释放照做；
    // MCP 拆除仍以旧代际号回调（真实 supervisor 在新代 attach 后按代际号自动 no-op，
    // 未接管时照常拆除），不得因旧代际号跳过清理留下悬挂订阅。
    await vi.waitFor(() => expect(h.state.contexts[0].fiber.dispose).toHaveBeenCalled())
    await vi.waitFor(() => expect(piAiBefore.fiber.dispose).toHaveBeenCalled())
    expect(toolsDisposer).toHaveBeenCalled()
    expect(mockDisposeMcpSupervisor).toHaveBeenCalledWith(1)
    // 新缓存未被误清：dirB 再次调用不重建
    await describeEffectiveModel(dirB)
    expect(h.state.contexts).toHaveLength(2)
  })

  it('迁移 dispose：无供应商层与注销闭包缺省时安全跳过', async () => {
    // 空供应商引导（piAiFiber undefined）+ 全局工具注销闭包/MCP 注册返回值缺省
    setModels([providerEntry({ models: [] })])
    mockRegisterInkMindGlobalTools.mockReturnValueOnce(undefined as never)
    h.state.registerReturns.push(undefined)
    const dirEmpty = nextDir()
    await describeEffectiveModel(dirEmpty)
    expect(piAiMounts()).toHaveLength(0)
    // 迁移到标准目录：旧运行时 dispose 走可选调用缺省分支
    standardEnv()
    const dirStd = nextDir()
    await describeEffectiveModel(dirStd)
    await vi.waitFor(() => expect(h.state.contexts[0].fiber.dispose).toHaveBeenCalled())
    expect(h.state.contexts).toHaveLength(2)
  })
})

// ============================================================
// web 工具栈：常驻挂载与重挂
// ============================================================
describe('web 工具栈重挂（reloadWebTools）', () => {
  it('引导期即整栈常驻挂载（联网搜索无全局总开关，能否联网由代理绑定逐项决定）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    for (const name of WEB_STACK_PLUGINS) {
      expect(mountsOf(name), name).toHaveLength(1)
    }
    expect(logSpies.info).toHaveBeenCalledWith(expect.stringContaining('联网搜索工具栈已挂载'))
  })

  it('重挂：复用引导期宿主 ctx（不新建 Context）且旧 fiber 逐个拆除', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const hostCtx = h.state.contexts[h.state.contexts.length - 1]
    const before = Object.fromEntries(WEB_STACK_PLUGINS.map(name => [name, mountsOf(name)[0].fiber]))

    await reloadWebTools()

    expect(h.state.contexts[h.state.contexts.length - 1]).toBe(hostCtx)
    for (const name of WEB_STACK_PLUGINS) {
      // 旧 fiber 已拆除、新 fiber 挂到同一宿主 ctx（整栈重挂而非叠加）
      expect(before[name].dispose, name).toHaveBeenCalled()
      expect(mountsOf(name), name).toHaveLength(2)
      expect(mountsOf(name)[1].ctx, name).toBe(hostCtx)
    }
  })

  it('并发重挂走同一条串行链：各插件只保留最后一轮 fiber，不产生交错残留', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    await Promise.all([reloadWebTools(), reloadWebTools()])
    for (const name of WEB_STACK_PLUGINS) {
      // 引导 1 次 + 两轮重挂各 1 次；串行链保证每轮拆除上一轮，最后一轮结果存活
      const mounts = mountsOf(name)
      expect(mounts, name).toHaveLength(3)
      expect(mounts[0].fiber.dispose, name).toHaveBeenCalled()
      expect(mounts[1].fiber.dispose, name).toHaveBeenCalled()
      expect(mounts[2].fiber.dispose, name).not.toHaveBeenCalled()
    }
  })

  it('tools/execute 挂钩：把本次调用的身份登记到 fs 调用上下文桥（提供方按 signal 回读）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const ctx = h.state.contexts[0] as unknown as { emit: (name: string, ...args: unknown[]) => void }
    const agent = {}
    const identity = {
      agentId: 'novel-writer', cwd: '/ws', agentDir: '/ws/.inkmind',
      scope: { novelId: 'n', sessionId: 's', taskId: 't', hostSurface: 'novel' }, allowedTools: ['read'],
    }
    setAgentIdentity(agent as never, identity as never)
    const signal = new AbortController().signal
    const next = vi.fn(async () => 'done')
    ctx.emit('tools/execute', { signal, agent }, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(identityForSignal(signal)).toBe(identity)
  })

  it('未引导（当前代已 dispose）：reloadWebTools 为 no-op，不新建挂载；排队后被 dispose 的过期调用丢弃', async () => {
    const dir = nextDir()
    const rt = await getDshRuntime(dir)
    expect(mountsOf('dsh-web')).toHaveLength(1)
    // 排队后被 dispose：队列执行时 webHostCtx 已清空 → 过期调用丢弃（webHostCtx !== ctx 真支）
    const pending = reloadWebTools()
    await rt.dispose()
    await pending
    expect(mountsOf('dsh-web')).toHaveLength(1)
    // 当前代 dispose：webHostCtx 与 currentAgentDir 一并清空（代数守卫真支）
    const mountsAfterDispose = h.state.mounts.length
    await reloadWebTools()
    expect(h.state.mounts).toHaveLength(mountsAfterDispose)
    expect(mountsOf('dsh-web')).toHaveLength(1)
  })

  it('免密后端与对话供应商完全解耦：对话端点/Key/模型一律不进搜索挂载配置', async () => {
    const entry = providerEntry({
      id: 'gateway',
      baseUrl: 'https://evildeepseek.com/v1/',
      models: [{ name: '缺 id 条目' }, { id: 'local-chat' }],
    })
    setModels([entry])
    setBindings({ defaultModelId: 'gateway:local-chat', bindings: [] })
    setApiKeys({ gateway: 'sk-gw' })
    const dir = nextDir()
    await describeEffectiveModel(dir)
    // 搜索后端配置恒为免密引擎三项：对话供应商的地址、模型名与凭据引用都不得渗入
    const backend = mountsOf('web-search-free')[0].config as Record<string, unknown>
    expect(backend).toEqual({
      provider: C().websearch.freeSearch.engine,
      bingMarket: C().websearch.freeSearch.bingMarket,
      lang: C().websearch.freeSearch.lang,
      id: C().websearch.freeSearch.providerId,
    })
    expect(Object.keys(backend)).not.toContain('baseURL')
    expect(Object.keys(backend)).not.toContain('apiKeyEnv')
  })
})

// ============================================================
// 凭据服务
// ============================================================
describe('InkMindCredentialProvider 凭据 seam', () => {
  async function bootstrapWithKeys(keys: Record<string, string>): Promise<CredentialStub> {
    setApiKeys(keys)
    const dir = nextDir()
    await describeEffectiveModel(dir)
    return h.state.credentialProviders[h.state.credentialProviders.length - 1]
  }

  it('resolve：命中凭据引用返回解密 Key（source=inkmind-auth），未命中返回 undefined', async () => {
    const provider = await bootstrapWithKeys({ other: 'sk-other', deepseek: 'sk-test' })
    const ref = toProfile('deepseek', providerEntry() as never)!.apiKeyEnv!
    await expect(provider.resolve(ref)).resolves.toEqual({ value: 'sk-test', source: 'inkmind-auth' })
    await expect(provider.resolve('INKMIND_KEY_UNKNOWN_000000')).resolves.toBeUndefined()
  })

  it('describe：已配置/未配置两态，恒不可写', async () => {
    const provider = await bootstrapWithKeys({ deepseek: 'sk-test' })
    const ref = toProfile('deepseek', providerEntry() as never)!.apiKeyEnv!
    await expect(provider.describe(ref)).resolves.toEqual({ configured: true, writable: false })
    await expect(provider.describe('INKMIND_KEY_UNKNOWN_000000')).resolves.toEqual({ configured: false, writable: false })
  })

  it('set/unset 拒绝（只读凭据源），记录接口返回空态', async () => {
    const provider = await bootstrapWithKeys({})
    await expect(provider.set()).rejects.toThrow('InkMind 凭据源只读，请通过设置界面更新 API Key')
    await expect(provider.unset()).rejects.toThrow('InkMind 凭据源只读，请通过设置界面更新 API Key')
    await expect(provider.readRecord()).resolves.toBeUndefined()
    await expect(provider.describeRecord()).resolves.toEqual({ configured: false, writable: false })
    await expect(provider.listRecords()).resolves.toEqual([])
    const mutate = vi.fn(async () => undefined)
    await expect(provider.modifyRecord(undefined as never, mutate)).resolves.toBeUndefined()
    expect(mutate).toHaveBeenCalledWith(undefined)
    await expect(provider.deleteRecord()).resolves.toBeUndefined()
  })

  it('凭据引用名：数字前缀补 P、清洗冲突由哈希消歧、空清洗回退 X', () => {
    const digit = toProfile('9lark', providerEntry({ id: '9lark' }) as never)!.apiKeyEnv
    expect(digit).toMatch(/^INKMIND_KEY_P9LARK_[0-9A-F]{6}$/)
    const dash = toProfile('a-b', providerEntry({ id: 'a-b' }) as never)!.apiKeyEnv
    const underscore = toProfile('a_b', providerEntry({ id: 'a_b' }) as never)!.apiKeyEnv
    expect(dash).not.toBe(underscore)
    expect(dash).toMatch(/^INKMIND_KEY_A_B_/)
    const empty = toProfile('', providerEntry({ id: '' }) as never)!.apiKeyEnv
    expect(empty).toMatch(/^INKMIND_KEY_X_[0-9A-F]{6}$/)
  })
})

// ============================================================
// 供应商层热重载（createDshSession 指纹漂移）
// ============================================================
describe('供应商层热重载', () => {
  it('指纹一致跳过重挂；漂移时 dispose 旧层并挂载新 profile', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(1)
    const s2 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(1)
    // 磁盘配置漂移（改展示名）：先作废指纹 → 拆旧层 → 挂新层（fiber.await 启动收口成功）→ 提交指纹
    setModels([providerEntry({ name: '深度求索二' })])
    const s3 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    const mounts = piAiMounts()
    expect(mounts).toHaveLength(2)
    expect(mounts[0].fiber.dispose).toHaveBeenCalled()
    expect(mounts[1].fiber.await).toHaveBeenCalled()
    expect(mounts[1].config.providers.deepseek.displayName).toBe('深度求索二')
    await s1.dispose(); await s2.dispose(); await s3.dispose()
  })

  it('旧层拆除失败：重挂中止且指纹不提交（修复后同配置重放成功）', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    // 拆旧失败即半挂载状态：不得留下「有指纹、无供应商层」的运行时，故错误直接透出
    piAiMounts()[0].fiber.dispose.mockRejectedValueOnce(new Error('旧层释放失败'))
    setModels([providerEntry({ name: '深度求索二' })])
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('旧层释放失败')
    expect(piAiMounts()).toHaveLength(1)
    // 指纹未提交：同配置重试会重放完整挂载链（不是被指纹早退跳过）
    const s2 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(2)
    expect(piAiMounts()[1].config.providers.deepseek.displayName).toBe('深度求索二')
    await s1.dispose(); await s2.dispose()
  })

  it('新层启动失败（await 拒绝）：拆除本次新层、指纹不提交（半挂载不留残层）', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(1)
    // 模拟 profile 启动失败：provider fiber 的 await 拒绝 → 挂载不算成功
    h.state.pluginUpdateRejects.set('dsh-llm-pi-ai', new Error('profile 配置校验失败'))
    setModels([providerEntry({ name: '深度求索二' })])
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('profile 配置校验失败')
    // 失败的新层被就地拆除；旧层（已拆）之外的残层不得留在注册表
    expect(piAiMounts()).toHaveLength(2)
    expect(piAiMounts()[1].fiber.dispose).toHaveBeenCalled()
    // 指纹未提交：解除拒绝后同配置重放完整挂载链（不会被指纹早退跳过）
    h.state.pluginUpdateRejects.delete('dsh-llm-pi-ai')
    const s2 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(3)
    expect(piAiMounts()[2].config.providers.deepseek.displayName).toBe('深度求索二')
    await s1.dispose(); await s2.dispose()
  })

  it('并发漂移重载串行化：第二个 syncProviders 命中指纹早退（不重复挂载）', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    setModels([providerEntry({ name: '并发漂移' })])
    const [a, b] = await Promise.all([
      createDshSession({ agentDir: dir, cwd: '/ws/novel' }),
      createDshSession({ agentDir: dir, cwd: '/ws/novel' }),
    ])
    // 重载链串行：第一个重挂并提交指纹，第二个早退 → 总计 2 次挂载
    expect(piAiMounts()).toHaveLength(2)
    await s1.dispose(); await a.dispose(); await b.dispose()
  })

  it('漂移重载中途失败：错误透出且指纹不提交（修复后重试成功）', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    // 会话校验读到新 Key（触发漂移），漂移重载的 syncProviders 读 Key 失败
    mockLoadApiKeys
      .mockReset()
      .mockResolvedValueOnce(new Map([['deepseek', 'sk-new']]))
      .mockRejectedValueOnce(new Error('密钥读取失败'))
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('密钥读取失败')
    // 指纹未提交：修复后再次会话仍触发重载并成功
    mockLoadApiKeys.mockResolvedValue(new Map([['deepseek', 'sk-new']]))
    const s3 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(2)
    await s1.dispose(); await s3.dispose()
  })

  it('漂移比对时序列化失败：中文错误直接透出', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    setModels([{ id: 'deepseek', baseUrl: 'https://x', models: [{ id: 'deepseek-chat', weird: BigInt(2) }] }])
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('供应商配置序列化失败')
    await s1.dispose()
  })
})

// ============================================================
// resolveModelReference / describeEffectiveModel
// ============================================================
describe('模型引用解析', () => {
  it('未绑定任何模型：中文错误（默认文案与 errors 覆盖，undefined 覆盖被过滤）', async () => {
    setBindings({ defaultModelId: null, bindings: [] })
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('当前代理未绑定模型，请在设置中配置模型绑定')
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel',
      errors: { missingModel: '自定义缺失', invalidModelReference: undefined },
    })).rejects.toThrow('自定义缺失')
  })

  it('引用格式非法：无冒号/前导冒号/结尾冒号（含自定义文案覆盖）', async () => {
    const dir = nextDir()
    for (const bad of ['nocolon', ':model', 'provider:']) {
      setBindings({ defaultModelId: bad, bindings: [] })
      await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
        .rejects.toThrow('模型绑定格式无效（应为 provider:model）')
    }
    setBindings({ defaultModelId: 'nocolon', bindings: [] })
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel',
      errors: { invalidModelReference: '自定义格式错误' },
    })).rejects.toThrow('自定义格式错误')
  })

  it('代理绑定条目优先于全局默认；bindings 含 null 元素安全跳过', async () => {
    setModels([providerEntry(), providerEntry({ id: 'moonshot', name: '月之暗面', models: [{ id: 'kimi' }] })])
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      bindings: [null, { agentId: 'novel-writer', modelId: 'moonshot:kimi', thinkingLevel: 'off' }],
    })
    setApiKeys({ deepseek: 'k1', moonshot: 'k2' })
    await openSession({ agentId: 'novel-writer' })
    // writer 绑定 moonshot:kimi；绑定级档位 'off' → 有能力模型注入 off 档
    expect(lastCore().agents.create.mock.calls[0][0]).toMatchObject({
      agentOptions: { provider: 'moonshot', model: 'kimi', reasoningEffort: 'off' },
    })
    expect(vi.mocked(dshAgent.installModelSelection)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(dshAgent.installModelSelection).mock.calls[0]).toHaveLength(1)
  })

  it('未自选模型的代理：变体取默认模型的 defaultThinkingLevel（代理级悬空偏好不生效）', async () => {
    setModels([providerEntry({ id: 'deepseek', name: 'deepseek', models: [{ id: 'deepseek-chat' }] })])
    // 代理未自选模型（modelId=null）但带着悬空变体；默认模型带自己的变体 off
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      defaultThinkingLevel: 'off',
      bindings: [{ agentId: 'novel-writer', modelId: null, thinkingLevel: 'high' }],
    })
    setApiKeys({ deepseek: 'k1' })
    await openSession({ agentId: 'novel-writer' })
    expect(lastCore().agents.create.mock.calls.at(-1)![0]).toMatchObject({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'off' },
    })
  })

  it('绑定条目 modelId 非字符串时回退全局默认', async () => {
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      bindings: [{ agentId: 'novel-writer', modelId: null }],
    })
    await openSession({ agentId: 'novel-writer' })
    expect(lastCore().agents.create.mock.calls[0][0]).toMatchObject({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
  })

  it('绑定条目 modelId 为空串/空白串同样回退全局默认（手工改坏文件不触发永久未绑定）', async () => {
    setModels([providerEntry({ id: 'deepseek', name: 'deepseek', models: [{ id: 'deepseek-chat' }] })])
    setApiKeys({ deepseek: 'k1' })
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      bindings: [
        { agentId: 'novel-writer', modelId: '' },
        { agentId: 'novel-publish', modelId: '   ' },
      ],
    })
    await openSession({ agentId: 'novel-writer' })
    expect(lastCore().agents.create.mock.calls.at(-1)![0]).toMatchObject({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    await openSession({ agentId: 'novel-publish' })
    expect(lastCore().agents.create.mock.calls.at(-1)![0]).toMatchObject({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
  })

  it('defaultModelId 为空串/非字符串按未配置处理', async () => {
    setBindings({ defaultModelId: '   ', bindings: [] })
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('当前代理未绑定模型')
    setBindings({ defaultModelId: 42, bindings: [] })
    const dir2 = nextDir()
    await expect(createDshSession({ agentDir: dir2, cwd: '/ws/novel' }))
      .rejects.toThrow('当前代理未绑定模型')
  })
})

describe('parseModelRef 模型引用纯解析', () => {
  it('合法引用按首个冒号切分（模型段可含冒号）', () => {
    expect(parseModelRef('deepseek:deepseek-chat')).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(parseModelRef('p:m:with:colons')).toEqual({ provider: 'p', model: 'm:with:colons' })
  })

  it('首尾空白自动剥离', () => {
    expect(parseModelRef('  deepseek:deepseek-chat  ')).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  })

  it.each([['无冒号', 'nocolon'], ['前导冒号', ':model'], ['结尾冒号', 'provider:'], ['空串', '   ']])(
    '非法形态抛中文错误：%s',
    (_label, ref) => {
      expect(() => parseModelRef(ref)).toThrow('模型绑定格式无效（应为 provider:model）')
    },
  )

  it('errors 覆盖自定义文案', () => {
    expect(() => parseModelRef('nocolon', { invalidModelReference: '自定义格式错误' })).toThrow('自定义格式错误')
  })
})

describe('createDshSession modelOverride 临时覆盖', () => {
  it('覆盖值跳过绑定文件直用（agentOptions 按覆盖装配）', async () => {
    setModels([providerEntry(), providerEntry({ id: 'moonshot', name: '月之暗面', models: [{ id: 'kimi' }] })])
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      bindings: [{ agentId: 'novel-writer', modelId: 'deepseek:deepseek-chat', thinkingLevel: 'off' }],
    })
    setApiKeys({ deepseek: 'k1', moonshot: 'k2' })
    await openSession({ modelOverride: 'moonshot:kimi' })
    expect(lastCore().agents.create.mock.calls[0][0]).toMatchObject({
      agentOptions: { provider: 'moonshot', model: 'kimi' },
    })
  })

  it('覆盖值形态非法时抛格式错误（不回落绑定）', async () => {
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel', modelOverride: 'nocolon' }))
      .rejects.toThrow('模型绑定格式无效（应为 provider:model）')
  })

  it('覆盖指向未配置供应商时走缺失供应商中文门', async () => {
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel', modelOverride: 'ghost:m1' }))
      .rejects.toThrow('供应商 ghost 配置缺失')
  })

  it('临时覆盖模型仍保留代理温度（温度属于代理，与模型无关）', async () => {
    setModels([providerEntry(), providerEntry({ id: 'moonshot', name: '月之暗面', models: [{ id: 'kimi' }] })])
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      bindings: [{ agentId: 'novel-writer', modelId: 'deepseek:deepseek-chat', temperature: 0.7 }],
    })
    setApiKeys({ deepseek: 'k1', moonshot: 'k2' })
    const { agentCtx } = await openSession({ modelOverride: 'moonshot:kimi' })
    await expect(requestWaterfall(agentCtx)({}, async () => ({ provider: 'moonshot', model: 'kimi' })))
      .resolves.toEqual({ provider: 'moonshot', model: 'kimi', temperature: 0.7 })
  })

  it('手改越界的 Anthropic 温度在装配期钳到协议上限并留痕', async () => {
    setModels([providerEntry({ id: 'claude', api: 'anthropic-messages', models: [{ id: 'sonnet' }] })])
    setBindings({
      defaultModelId: 'claude:sonnet',
      bindings: [{ agentId: 'novel-writer', modelId: 'claude:sonnet', temperature: 1.5 }],
    })
    setApiKeys({ claude: 'k1' })
    const { agentCtx } = await openSession()
    await expect(requestWaterfall(agentCtx)({}, async () => ({ provider: 'claude', model: 'sonnet' })))
      .resolves.toEqual({ provider: 'claude', model: 'sonnet', temperature: 1 })
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('超出 anthropic-messages 协议上限'))
  })
})

describe('describeEffectiveModel 临时覆盖预览', () => {
  it('覆盖值返回该模型的展示元数据（与请求装配同源）', async () => {
    setModels([providerEntry(), providerEntry({ id: 'moonshot', name: '月之暗面', models: [{ id: 'kimi' }] })])
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', bindings: [] })
    const dir = nextDir()
    const info = await describeEffectiveModel(dir, 'novel-writer', 'moonshot:kimi')
    expect(info).toMatchObject({ providerId: 'moonshot', providerName: '月之暗面', modelId: 'kimi' })
  })

  it('覆盖值形态非法时按未绑定处理返回 null', async () => {
    const dir = nextDir()
    await expect(describeEffectiveModel(dir, 'novel-writer', 'nocolon')).resolves.toBeNull()
  })
})

describe('describeEffectiveModel 生效模型元数据', () => {
  /** 引导一次运行时（describe 触发）并返回桥接核心桩 */
  async function bootstrapForDescribe(dir: string): Promise<CoreFake> {
    await describeEffectiveModel(dir)
    return lastCore()
  }

  it('未绑定属正常空态：返回 null 且不留痕', async () => {
    setBindings({ defaultModelId: null, bindings: [] })
    const dir = nextDir()
    await expect(describeEffectiveModel(dir)).resolves.toBeNull()
    expect(logSpies.warn).not.toHaveBeenCalled()
  })

  it('绑定读取故障与未绑定区分：Error 留痕降级 null，非 Error 静默降级', async () => {
    setBindings({ defaultModelId: 'broken-ref', bindings: [] })
    const dir = nextDir()
    await expect(describeEffectiveModel(dir)).resolves.toBeNull()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 生效模型绑定读取失败（按未绑定处理）:', expect.any(Error))
    logSpies.warn.mockClear()
    mockReadBindingsFile.mockRejectedValue('裸字符串')
    await expect(describeEffectiveModel(dir)).resolves.toBeNull()
    expect(logSpies.warn).not.toHaveBeenCalled()
  })

  it('供应商缺失返回 null；models 非数组时经运行时解析', async () => {
    setBindings({ defaultModelId: 'ghost:m', bindings: [] })
    const dir = nextDir()
    await expect(describeEffectiveModel(dir)).resolves.toBeNull()
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', bindings: [] })
    setModels([providerEntry({ models: 'oops' })])
    const core = await bootstrapForDescribe(dir)
    core.llm.resolveModelInfo.mockResolvedValue({ context: { contextWindow: 999 } })
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 999,
    })
  })

  it('显式 contextWindow（override 优先）不触发运行时上下文查询，档位仍经运行时能力解出', async () => {
    setModels([providerEntry({
      models: [{ id: 'deepseek-chat', contextWindow: 8192 }],
      modelOverrides: { 'deepseek-chat': { contextWindow: 4096 } },
    })])
    const dir = nextDir()
    // 显式容量不再向运行时查上下文窗口（运行时仍会引导以解档位），显式值优先于目录解析值
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat',
      contextWindow: 4096, thinkingLevel: 'high',
    })
    const core = lastCore()
    core.llm.resolveModelInfo.mockClear()
    await describeEffectiveModel(dir)
    // 第二次预览同目录复用运行时：resolveModelInfo 只被档位解析调用，窗口解析已跳过
    expect(core.llm.resolveModelInfo).toHaveBeenCalledTimes(1)
  })

  it('生效思考档位：无偏好取目录默认档，绑定级偏好按其内容解出（与请求装配同真值表）', async () => {
    const dir = nextDir()
    // 标准环境：能力 off/low/high + 目录默认档 high，无任何偏好 → high
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ thinkingLevel: 'high' })

    // 默认模型行绑定级档位 off（未自选模型的代理走默认模型变体）→ off
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', defaultThinkingLevel: 'off', bindings: [] })
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ thinkingLevel: 'off' })

    // 代理自选模型 + 代理级绑定档位 low → low（代理级优先于默认模型级）
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      defaultThinkingLevel: 'high',
      bindings: [{ agentId: 'novel-writer', modelId: 'deepseek:deepseek-chat', thinkingLevel: 'low' }],
    })
    await expect(describeEffectiveModel(dir, 'novel-writer')).resolves.toMatchObject({ thinkingLevel: 'low' })

    // 代理未自选模型（modelId 为空）：代理级悬空档位不生效，回落默认模型级 off
    setBindings({
      defaultModelId: 'deepseek:deepseek-chat',
      defaultThinkingLevel: 'off',
      bindings: [{ agentId: 'novel-writer', modelId: null, thinkingLevel: 'high' }],
    })
    await expect(describeEffectiveModel(dir, 'novel-writer')).resolves.toMatchObject({ thinkingLevel: 'off' })
  })

  it('生效思考档位：能力不可知/无关闭档时不产出档位键，界面回显「默认」', async () => {
    const dir = nextDir()
    // 模型无推理能力元数据 → 档位不可知，一律不注入（与装配 resolveThinkingLevel 同口径）
    h.state.llmInfo = { context: { contextWindow: 100 } }
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 100,
    })

    // 绑定级要求 off 但模型没有关闭档 → cannotDisable，不产出档位键（显式容量优先，不查运行时窗口）
    h.state.llmInfo = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } }
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', defaultThinkingLevel: 'off', bindings: [] })
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat',
    })

    // 偏好漂移：绑定级档位超出当前能力表 → clamp 到最近可用档并回报 drift
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', defaultThinkingLevel: 'high', bindings: [] })
    h.state.llmInfo = { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }], defaultEffort: 'low' } }
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ thinkingLevel: 'low' })
  })

  it('运行时引导失败：容量与档位一并按未提供处理并留痕（显式容量仍生效）', async () => {
    // 引导阶段失败，预览不得把故障伪装成「无绑定」或抛给渲染层
    setModels([providerEntry({ models: [{ id: 'deepseek-chat', contextWindow: 8192 }] })])
    mockHarnessBoot.boot.mockRejectedValueOnce(new Error('引导失败'))
    const dir = nextDir()
    const info = await describeEffectiveModel(dir)
    expect(info).toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 8192,
    })
    // 档位不可知 → 不下发档位键（界面回显「默认」），并留痕便于定位引导故障
    expect(info).not.toHaveProperty('thinkingLevel')
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 生效模型元数据解析失败（容量与档位按未提供处理）:',
      'deepseek', 'deepseek-chat', expect.any(Error))
  })

  it('运行时落后于磁盘：预览期重载供应商层，新模型的能力照常解出（重载幂等）', async () => {
    // 设置页新增模型只写 models.json、不触碰常驻运行时：少了重载这一步，预览会按
    // 「未知模型」查不到能力与容量，档位选择器回退成「默认」（用户看不到实际会发的档）
    setModels([providerEntry()])
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const mountsBefore = piAiMounts().length
    // 磁盘上新增一个带档位声明的模型（运行时仍持有挂载时的旧清单）
    setModels([providerEntry({
      models: [{ id: 'fresh-model', reasoningEfforts: { off: null, low: 'low', high: 'high' } }],
    })])
    setBindings({ defaultModelId: 'deepseek:fresh-model', bindings: [] })
    const info = await describeEffectiveModel(dir)
    expect(info).toMatchObject({ providerId: 'deepseek', modelId: 'fresh-model' })
    expect(info?.thinkingLevel).toMatch(/^(off|minimal|low|medium|high|xhigh|max)$/)
    // 预览期重载已发生：pi-ai 层按新配置重新挂载
    expect(piAiMounts()).toHaveLength(mountsBefore + 1)
    // 重载是幂等的：指纹一致时整体跳过，不再重复 dispose/重建
    await describeEffectiveModel(dir)
    expect(piAiMounts()).toHaveLength(mountsBefore + 1)
  })

  it('预览期供应商层重载失败：按已挂载内容继续（不把预览整体拖垮）', async () => {
    setModels([providerEntry()])
    const dir = nextDir()
    await describeEffectiveModel(dir)
    // 旧层拆除失败 → reloadProviders 拒绝：预览降级为已挂载层的内容并留痕
    piAiMounts()[0].fiber.dispose.mockRejectedValueOnce(new Error('旧层拆除失败'))
    setModels([providerEntry({ name: '深度求索（改名）' })])
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索（改名）', modelId: 'deepseek-chat',
      contextWindow: 131072, thinkingLevel: 'high',
    })
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 生效模型预览期供应商层重载失败（按已挂载内容继续）:',
      expect.any(Error))
  })

  it('未显式配置时经运行时 resolveModelInfo 解析；失败留痕按未提供处理', async () => {
    const dir = nextDir()
    const core = await bootstrapForDescribe(dir)
    core.llm.resolveModelInfo.mockResolvedValue({ context: { contextWindow: 262144 } })
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ contextWindow: 262144 })
    core.llm.resolveModelInfo.mockRejectedValue(new Error('模型不在 catalog'))
    const info = await describeEffectiveModel(dir)
    expect(info).toEqual({ providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat' })
    expect('contextWindow' in info!).toBe(false)
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 生效模型上下文窗口解析失败，按未提供处理:',
      'deepseek', 'deepseek-chat', expect.any(Error))
    // info.context 缺失 → positiveInt(undefined) → 未提供
    core.llm.resolveModelInfo.mockResolvedValue({})
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: '深度求索', modelId: 'deepseek-chat',
    })
  })

  it('供应商展示名损坏回退供应商 id；损坏容量值按未配置处理', async () => {
    setModels([providerEntry({
      name: '',
      models: [{ id: 'deepseek-chat', contextWindow: -5 }],
      modelOverrides: 'broken',
    })])
    const dir = nextDir()
    const core = await bootstrapForDescribe(dir)
    core.llm.resolveModelInfo.mockResolvedValue({ context: { contextWindow: 0 } })
    await expect(describeEffectiveModel(dir)).resolves.toEqual({
      providerId: 'deepseek', providerName: 'deepseek', modelId: 'deepseek-chat',
    })
  })
})

// ============================================================
// createDshSession 装配与错误路径
// ============================================================
describe('createDshSession 装配', () => {
  it('带 scope 但缺 agentId：直接拒绝', async () => {
    const dir = nextDir()
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])).rejects.toThrow('带工具的会话必须指定代理')
  })

  it('供应商缺失或 profile 非法：中文错误（默认与自定义覆盖）', async () => {
    const dir = nextDir()
    setBindings({ defaultModelId: 'ghost:m', bindings: [] })
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('供应商 ghost 配置缺失')
    // baseUrl 空 → toProfile null → 同口径中文错误（自定义文案）
    setModels([providerEntry({ baseUrl: '' })])
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', bindings: [] })
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel',
      errors: { missingProvider: id => `自定义：无供应商 ${id}` },
    })).rejects.toThrow('自定义：无供应商 deepseek')
  })

  it('模型不在消毒后的 profile 列表内：中文错误', async () => {
    setBindings({ defaultModelId: 'deepseek:ghost-model', bindings: [] })
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('模型 ghost-model 未在供应商 deepseek 的模型列表中配置')
  })

  it('手工供应商无 Key：匿名放行（部分端点无需密钥，认证失败由请求侧报具体原因）', async () => {
    setApiKeys({})
    const dir = nextDir()
    const session = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(h.state.contexts.length).toBeGreaterThan(0)
    await session.dispose()
  })

  it('停用供应商（enabled=false）：挂载缺席 + 悬空绑定按专属中文拒绝（默认与自定义覆盖）', async () => {
    setModels([{ id: 'deepseek', enabled: false, ...providerEntry() }])
    setBindings({ defaultModelId: 'deepseek:deepseek-chat', bindings: [] })
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('供应商 deepseek 已停用，请在设置的供应商配置页启用后再使用')
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel',
      errors: { providerDisabled: id => `自定义：${id} 已停用` },
    })).rejects.toThrow('自定义：deepseek 已停用')
  })

  it('官方目录供应商 Key 门：必填目录缺 Key 拦截；Key 可留空目录放行（OAuth/云凭据链）', async () => {
    const orModel = getCatalogProvider('openrouter')!.models[0].id
    setModels([{ id: 'openrouter', name: 'OpenRouter', catalog: true }])
    setBindings({ defaultModelId: `openrouter:${orModel}`, bindings: [] })
    setApiKeys({})
    await expect(createDshSession({ agentDir: nextDir(), cwd: '/ws/novel' }))
      .rejects.toThrow('供应商 openrouter 的 API Key 未配置')
    await expect(createDshSession({
      agentDir: nextDir(), cwd: '/ws/novel',
      errors: { missingApiKey: id => `自定义：${id} 缺 Key` },
    })).rejects.toThrow('自定义：openrouter 缺 Key')

    const brModel = getCatalogProvider('amazon-bedrock')!.models[0].id
    setModels([{ id: 'amazon-bedrock', name: 'Amazon Bedrock', catalog: true }])
    setBindings({ defaultModelId: `amazon-bedrock:${brModel}`, bindings: [] })
    const session = await createDshSession({ agentDir: nextDir(), cwd: '/ws/novel' })
    await session.dispose()
  })

  it('仅 OAuth 目录（无 apiKey 认证）：会话门明确中文拒绝，不落入请求期泛化失败', async () => {
    const cxModel = getCatalogProvider('openai-codex')!.models[0].id
    setModels([{ id: 'openai-codex', name: 'OpenAI Codex', catalog: true }])
    setBindings({ defaultModelId: `openai-codex:${cxModel}`, bindings: [] })
    setApiKeys({})
    await expect(createDshSession({ agentDir: nextDir(), cwd: '/ws/novel' }))
      .rejects.toThrow(C().settings.ui.catalogOauthOnlyHint)
  })

  it('会话装配：sessionId 前缀、meta.cwd、模型引用、身份注册与提示注入', async () => {
    // 本章节用例的绑定面含 count_words：字数硬约束只在 count_words 已授权时注入
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'generate_image', 'count_words'])
    const onWrite = vi.fn()
    const { dir, session, opts, agent, agentCtx } = await openSession({
      allowedTargetPath: '/ws/novel/a.md',
      selection: { text: '选区' },
      onWrite,
    })
    expect(opts.sessionId).toMatch(/^inkmind-/)
    expect(opts.meta).toEqual({ cwd: '/ws/novel' })
    expect(opts.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    // 身份注册：scope/绑定面/选区/目标约束/目录指南
    const identity = h.state.identities.get(agent)!
    expect(identity).toMatchObject({
      agentId: 'novel-writer',
      cwd: '/ws/novel',
      agentDir: dir,
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
      allowedTools: ['read', 'write', 'generate_image', 'count_words'],
      allowedTargetPath: '/ws/novel/a.md',
      selection: { text: '选区' },
      onWrite,
      directoryGuide: '目录指南文本',
    })
    // 任务范围与读取范围段先于目录指南注入（系统提示词硬边界；工具权限不变）
    expect(mockInjectTaskScopePolicy).toHaveBeenCalledWith(
      agentCtx.systemPrompt,
      expect.stringContaining('【任务范围｜硬边界】'),
    )
    expect(identity.taskScopePolicyText).toContain('引用当前文件')
    expect(mockInjectReadPolicy).toHaveBeenCalledWith(
      agentCtx.systemPrompt,
      expect.stringContaining('【默认读取域｜小说正文】'),
    )
    expect(identity.readPolicyText).toContain('正文/')
    // 目录指南与字数政策注入（setup 内）
    expect(mockInjectDirectoryGuide).toHaveBeenCalledWith(agentCtx.systemPrompt, '目录指南文本')
    // buildWordCountPolicy 已是静态文案（区间由 count_words 等具体工具在调用时读取；是否注入由工具面裁决）
    expect(mockBuildWordCountPolicy).toHaveBeenCalledWith(null)
    expect(mockInjectWordCountPolicy).toHaveBeenCalledWith(agentCtx.systemPrompt, mockBuildWordCountPolicy.mock.results[0].value)
    // 书名/作者名块（order 来自配置）
    const novelMeta = agentCtx.contextCalls.find(c => c.name === 'inkmind:novel-meta')
    expect(novelMeta).toEqual({
      name: 'inkmind:novel-meta',
      order: C().imageGeneration.metaContextOrder,
      text: '书名：novel\n作者名：作者甲',
    })
    // 绑定面现算：agentId 会话走 resolveAgentAllowedTools（绑定表 × 本次运行注册表），
    // 并按会话域传作用域（hostSurface=novel → 小说域，列表页专用工具组在此被剔除）
    expect(mockResolveAgentAllowedTools).toHaveBeenCalledWith(dir, 'novel-writer', expect.any(Array), 'novel', null)
    await session.dispose()
  })

  it('绑定面三来源与作用域硬闸：显式覆盖按会话域过滤、agentId 现算带域、无 agentId 的纯会话留空', async () => {
    // ① 显式覆盖也过同一道作用域过滤（小说域 fail-closed：手改配置也拿不到列表页专用工具组）
    const overridden = await openSession({
      allowedTools: ['read', 'create_novel', 'import_novel', 'list_novels', 'delegate_task'],
    })
    expect(h.state.identities.get(overridden.agent)!.allowedTools).toEqual(['read', 'delegate_task'])
    expect(mockResolveAgentAllowedTools).not.toHaveBeenCalled()
    await overridden.session.dispose()

    // 列表页会话（hostSurface=list）不过滤：全局组工具照常透传
    const listSurface = await openSession({
      agentId: C().globalAssistant.agentId,
      scope: { novelId: C().globalAssistant.sessionId, sessionId: 'gs', taskId: 'gt', hostSurface: 'list' },
      allowedTools: ['read', 'create_novel', 'list_novels'],
    })
    expect(h.state.identities.get(listSurface.agent)!.allowedTools).toEqual(['read', 'create_novel', 'list_novels'])
    expect(mockResolveAgentAllowedTools).not.toHaveBeenCalled()
    await listSurface.session.dispose()

    // 列表窗对话面但显式小说工具域（跨书委派 / 外部 MCP 小说会话）：
    // 仍按小说域滤列表专用工具，目录指南也必须是小说域指南（不再被 hostSurface 误带成 list）
    const listHostNovelDomain = await openSession({
      agentId: 'novel-writer',
      domain: 'novel',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'list' },
      allowedTools: ['read', 'create_novel', 'list_novels'],
    })
    expect(h.state.identities.get(listHostNovelDomain.agent)!.allowedTools).toEqual(['read'])
    expect(mockBuildDirectoryGuide).toHaveBeenLastCalledWith('/ws/novel', { allowedTools: ['read'], surface: 'novel' })
    await listHostNovelDomain.session.dispose()

    // ② agentId 现算：绑定表 × 本次运行注册表，并按会话域传作用域（小说域剔除列表页专用组）
    const resolved = await openSession()
    expect(mockResolveAgentAllowedTools).toHaveBeenCalledTimes(1)
    expect(mockResolveAgentAllowedTools).toHaveBeenCalledWith(resolved.dir, 'novel-writer', expect.any(Array), 'novel', null)
    expect(h.state.identities.get(resolved.agent)!.allowedTools).toEqual(['read', 'write', 'generate_image'])
    await resolved.session.dispose()

    // ③ 无 agentId 的纯会话：绑定面留空（零工具，不走绑定表）
    const pure = await openSession({ agentId: undefined, scope: undefined })
    expect(mockResolveAgentAllowedTools).toHaveBeenCalledTimes(1)
    // 目录指南恒以会话 cwd 为根构建（无按代理的读/写范围参数）
    expect(mockBuildDirectoryGuide).toHaveBeenLastCalledWith('/ws/novel', { allowedTools: [], surface: 'novel' })
    await pure.session.dispose()
  })

  it('工具面收窄不注入涉权提示：未授权 write 时无文件产出规则、字数政策注入 null', async () => {
    mockResolveAgentAllowedTools.mockResolvedValue(['read'])
    const narrowed = await openSession()
    expect(narrowed.agentCtx.contextCalls.find(c => c.name === 'inkmind:file-output')).toBeUndefined()
    expect(mockInjectWordCountPolicy).toHaveBeenCalledWith(narrowed.agentCtx.systemPrompt, null)
    await narrowed.session.dispose()

    // 已授权 write 时注入文件产出规则；chapter_write 一并授权时追加整篇正文写入规则
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'chapter_write', 'script', 'count_words'])
    const full = await openSession()
    const injected = full.agentCtx.contextCalls.find(c => c.name === 'inkmind:file-output')
    expect(injected?.text).toContain(C().fileOutputInstructions.chat)
    expect(injected?.text).toContain(C().fileOutputInstructions.bodyWhole)
    expect(injected?.text).toContain(C().fileOutputInstructions.scriptWhole)
    expect(injected?.order).toBe(C().limits.fileOutputOrder)
    await full.session.dispose()

    // 改写会话（rewriteTargetPath）：write 是唯一落盘车道，不注入通用文件产出规则（改写指令独占契约）
    const rewrite = await openSession({ rewriteTargetPath: `${C().dirNames.mainText}/0001-第一章.txt` })
    expect(rewrite.agentCtx.contextCalls.find(c => c.name === 'inkmind:file-output')).toBeUndefined()
    await rewrite.session.dispose()
  })

  it('剧本正文代理系统提示注入写稿前先取单集时长口径；其他代理或无 get_writing_params 工具时不注入', async () => {
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'script', 'get_writing_params'])
    const writer = await openSession({ agentId: 'screenplay-writer' })
    const timing = writer.agentCtx.contextCalls.find(c => c.name === 'inkmind:screenplay-timing')
    expect(timing).toEqual({
      name: 'inkmind:screenplay-timing',
      order: C().limits.screenplayTimingPolicyOrder,
      text: C().writing.screenplayTimingInstruction,
    })
    expect(timing?.text).toContain('get_writing_params')
    expect(timing?.text).toContain('单集时长')
    await writer.session.dispose()

    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'script', 'get_writing_params'])
    const general = await openSession({ agentId: 'screenplay-general' })
    expect(general.agentCtx.contextCalls.find(c => c.name === 'inkmind:screenplay-timing')).toBeUndefined()
    await general.session.dispose()

    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'script'])
    const noTool = await openSession({ agentId: 'screenplay-writer' })
    expect(noTool.agentCtx.contextCalls.find(c => c.name === 'inkmind:screenplay-timing')).toBeUndefined()
    await noTool.session.dispose()
  })

  it('读取观察通道接线：会话选项的 onRead 落到代理身份（提供方读成功后回报宿主台账）', async () => {
    // 观察台账闭环的一段：宿主（session-manager）下发 onRead → 会话装配期挂到身份 →
    // InkMindFileSystem 读成功后经 identity.onRead 回报。任一段断链都会让「读过的既有文件
    // 仍写不进去」复发，故此处钉住中间那段。
    const observed: Array<{ relPath: string; content: string }> = []
    const onRead = (params: { relPath: string; content: string }): void => { observed.push(params) }
    const opened = await openSession({ onRead })
    const identity = h.state.identities.get(opened.agent) as { onRead?: (params: { relPath: string; content: string }) => void }
    expect(identity.onRead).toBe(onRead)
    identity.onRead?.({ relPath: '资料库/题材.md', content: '原始正文' })
    expect(observed).toEqual([{ relPath: '资料库/题材.md', content: '原始正文' }])
    await opened.session.dispose()
  })

  it('「覆写既有文件前先读」规则按开关注入：开关开且 read 已授权才出现', async () => {
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write'])
    const without = await openSession()
    expect(without.agentCtx.contextCalls.find(c => c.name === 'inkmind:file-output')?.text)
      .not.toContain(C().fileOutputInstructions.readBeforeWrite)
    await without.session.dispose()

    const withRule = await openSession({ readBeforeWriteRule: true })
    const injected = withRule.agentCtx.contextCalls.find(c => c.name === 'inkmind:file-output')
    expect(injected?.text).toContain(C().fileOutputInstructions.readBeforeWrite)
    await withRule.session.dispose()
  })

  it('读取范围按代理默认域注入：世界观代理只读世界观，正文代理读正文域', async () => {
    const worldview = await openSession({ agentId: 'novel-worldview' })
    const worldviewIdentity = h.state.identities.get(worldview.agent)!
    expect(worldviewIdentity.readPolicyText).toContain('【默认读取域｜小说设定】')
    expect(worldviewIdentity.readPolicyText).toContain('设计/世界观/')
    expect(worldviewIdentity.readPolicyText).not.toContain('【默认读取域｜小说正文】')
    expect(mockInjectReadPolicy).toHaveBeenCalledWith(worldview.agentCtx.systemPrompt, worldviewIdentity.readPolicyText)
    await worldview.session.dispose()

    const writer = await openSession({ agentId: 'novel-writer' })
    const writerIdentity = h.state.identities.get(writer.agent)!
    expect(writerIdentity.readPolicyText).toContain('【默认读取域｜小说正文】')
    expect(writerIdentity.readPolicyText).toContain('正文/ 当前章及前后章')
    await writer.session.dispose()
  })

  it('无人值守会话使用无人值守读取范围变体', async () => {
    const workflow = await openSession({ feature: 'workflow' })
    const identity = h.state.identities.get(workflow.agent)!
    expect(identity.readPolicyText).toContain('【读取范围｜无人值守】')
    expect(identity.readPolicyText).toContain('不向用户提问')
    await workflow.session.dispose()
  })

  it('工作流节点会话：按 profile 白名单收窄绑定、隐藏问答、豁免审批并随子会话继承', async () => {
    h.state.extraRegisteredNames = ['write', 'edit', 'ask_user_question', 'delegate_task', 'generate_image', 'run_skill_script', 'pwsh', 'mcp__demo__mutate', C().dsh.workflow.toolName]
    mockResolveAgentAllowedTools.mockResolvedValue([
      'read', 'write', 'edit', 'ask_user_question', 'delegate_task', C().dsh.workflow.toolName, 'mcp__demo__mutate',
      'generate_image', 'skill', 'script', 'run_skill_script', 'pwsh', 'web_search', 'web_fetch', 'inspect_body',
    ])
    const binding = { runId: 'run-1', nodeId: 'p-1', visit: 2, attempt: 3, profile: 'prompt-readonly' as const }
    const opened = await openSession({
      workflow: binding, approvalExempt: true, readonlySession: true, denyTools: ['ask_user_question'],
    })
    const identity = h.state.identities.get(opened.agent)!
    expect(identity.workflowScope).toEqual(binding)
    expect(identity.allowedTools).toEqual(['read', 'skill', 'script', 'web_search', 'web_fetch', 'inspect_body'])
    expect(identity.questionsVisible).toBe(false)
    expect(identity.approvalExempt).toBe(true)
    expect(identity.readonlySession).toBe(true)
    expect(identity.readPolicyText).toContain('【读取范围｜无人值守】')
    const denied = opened.agentCtx.restrictCalls.flatMap(call => call.deny)
    for (const name of ['write', 'edit', 'ask_user_question', 'delegate_task', C().dsh.workflow.toolName, 'mcp__demo__mutate', 'generate_image', 'run_skill_script', 'pwsh']) {
      expect(denied, name).toContain(name)
    }
    expect(denied).not.toContain('read')

    // 子代理身份继承工作流绑定/非交互与审批豁免
    const ctx = h.state.contexts[h.state.contexts.length - 1]!
    ctx.agents.get.mockReturnValue(opened.agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-wf', ctx: childCtx, session: { id: 'child-wf-session', header: { parentSession: opened.agent.session.id } } }
    ctx.emit('agent/created', { agent: child })
    const childIdentity = h.state.identities.get(child)!
    expect(childIdentity.workflowScope).toEqual(binding)
    expect(childIdentity.questionsVisible).toBe(false)
    expect(childIdentity.approvalExempt).toBe(true)
    expect(childIdentity.readonlySession).toBe(true)
    await opened.session.dispose()

    // review profile 用独立更窄白名单（不含 web_search/web_fetch/skill/run_skill_script）
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'web_search', 'skill', 'run_skill_script', 'inspect_body', 'write'])
    const reviewBinding = { runId: 'run-1', nodeId: 'r-1', visit: 1, attempt: 1, profile: 'decision' as const }
    const reviewOpened = await openSession({
      workflow: reviewBinding, approvalExempt: true, readonlySession: true, denyTools: ['ask_user_question'],
    })
    const reviewIdentity = h.state.identities.get(reviewOpened.agent)!
    expect(reviewIdentity.allowedTools).toEqual(['read', 'inspect_body'])
    await reviewOpened.session.dispose()
  })

  it('approvalExempt 无人值守会话同样不注入交互式提问/确认规则', async () => {
    const exempt = await openSession({ approvalExempt: true })
    const identity = h.state.identities.get(exempt.agent)!
    expect(identity.readPolicyText).toContain('【读取范围｜无人值守】')
    expect(identity.readPolicyText).not.toContain('等用户确认')
    await exempt.session.dispose()
  })

  it('只读会话：写盘/出图/系统命令/技能脚本/MCP/跨会话委派工具从模型面整组隐藏', async () => {
    h.state.extraRegisteredNames = ['write', 'edit', 'generate_image', 'pwsh', 'run_skill_script', 'delegate_task', 'mcp__demo__mutate']
    const readonly = await openSession({ readonlySession: true })
    const denied = readonly.agentCtx.restrictCalls.flatMap(call => call.deny)
    for (const name of ['write', 'edit', 'generate_image', 'pwsh', 'run_skill_script', 'delegate_task', 'mcp__demo__mutate']) {
      expect(denied, name).toContain(name)
    }
    await readonly.session.dispose()
  })

  it('纯模型会话：无身份注册、全部工具 restrict 隐藏、书名块不注入、字数政策跳过', async () => {
    const dir = nextDir()
    const session = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    const { agent, agentCtx } = lastCreated()
    expect(mockSetAgentIdentity).not.toHaveBeenCalled()
    expect(h.state.identities.get(agent)).toBeUndefined()
    // 无身份 = 零工具（resolvedAllowedTools 为空）：全部注册工具必须从模型面隐藏，
    // 否则模型会看到一批每个调用都被 guard 以 EAGENT_SESSION 拒绝的工具（白烧回合）
    expect(agentCtx.restrictCalls).toHaveLength(1)
    expect(new Set(agentCtx.restrictCalls[0].deny)).toEqual(new Set(agentCtx.tools.schemas().map(tool => tool.name)))
    expect(agentCtx.contextCalls).toHaveLength(0)
    expect(mockInjectReadPolicy).not.toHaveBeenCalledWith(agentCtx.systemPrompt, expect.any(String))
    // 无 agentId → 无身份故不发生字数政策注入；区间照常组装（buildWordCountPolicy 只收 range，与代理身份无关）
    expect(mockBuildWordCountPolicy).toHaveBeenCalledWith(null)
    expect(mockInjectWordCountPolicy).toHaveBeenCalledWith(agentCtx.systemPrompt, null)
    expect(mockInjectDirectoryGuide).toHaveBeenCalledWith(agentCtx.systemPrompt, '目录指南文本')
    expect(mockGetEffectiveNovelMeta).not.toHaveBeenCalled()
    // 无身份 → 不挂 subagent 生命周期监听
    expect(agentCtx.handlers.has('subagent/start')).toBe(false)
    await session.dispose()
  })

  it('目录指南构建失败：留痕降级为无指南会话', async () => {
    mockBuildDirectoryGuide.mockRejectedValue(new Error('目录读取失败'))
    const { agent, agentCtx, session } = await openSession()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 目录指南构建失败，会话将以无目录指南继续:', expect.any(Error))
    expect(h.state.identities.get(agent)!.directoryGuide).toBeUndefined()
    expect(mockInjectDirectoryGuide).toHaveBeenCalledWith(agentCtx.systemPrompt, null)
    await session.dispose()
  })

  it('书名/作者名构建失败：留痕跳过注入，会话继续', async () => {
    mockGetEffectiveNovelMeta.mockRejectedValue(new Error('作者配置损坏'))
    const { agentCtx, session } = await openSession()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 书名/作者名提示注入构建失败，会话将以无该上下文继续:', expect.any(Error))
    expect(agentCtx.contextCalls.some(c => c.name === 'inkmind:novel-meta')).toBe(false)
    await session.dispose()
  })

  it('思考档位装配：无偏好取目录默认档，能力查询失败按档位不可知降级（不注入档位）', async () => {
    // 默认元数据：capable + 无任何偏好 → 目录 defaultEffort high
    const capable = await openSession()
    expect(lastCore().agents.create.mock.calls[0][0]).toMatchObject({
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    })
    expect(capable.session.lastTurnEndReason()).toBe('unknown')
    await capable.session.dispose()

    // 能力查询失败：warn 留痕、selection 不带 reasoningEffort（清掉继承档位）
    h.state.llmInfo = null
    const incapable = await openSession()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 模型推理能力查询失败，按档位不可知处理:',
      'deepseek', 'deepseek-chat', expect.any(Error))
    const selection2 = lastCore().agents.create.mock.calls.at(-1)![0] as { agentOptions: Record<string, unknown> }
    expect('reasoningEffort' in selection2.agentOptions).toBe(false)
    await incapable.session.dispose()

    // 模型无推理能力元数据（reasoning 缺失）→ 同样不注入
    h.state.llmInfo = { context: { contextWindow: 100 } }
    const noReasoning = await openSession()
    const selection3 = lastCore().agents.create.mock.calls.at(-1)![0] as { agentOptions: Record<string, unknown> }
    expect('reasoningEffort' in selection3.agentOptions).toBe(false)
    await noReasoning.session.dispose()
  })

it('generate_image 可见性门控：未配置图像模型或未绑定该工具时 deny', async () => {
    // 已配置 + 绑定含 generate_image → 不 deny generate_image（仅小说会话未绑工具的隔离 deny）
    const allowed = await openSession()
    expect(allowed.agentCtx.restrictCalls.some(r => r.deny.includes('generate_image'))).toBe(false)
    await allowed.session.dispose()

    // 未配置图像模型 → deny（fail-closed）
    mockHasImageModelConfigured.mockResolvedValue(false)
    const denied = await openSession()
    expect(denied.agentCtx.restrictCalls.some(r => r.deny.includes('generate_image'))).toBe(true)
    await denied.session.dispose()

    // 已配置但该代理绑定清单不含 generate_image → deny
    mockHasImageModelConfigured.mockResolvedValue(true)
    mockResolveAgentAllowedTools.mockResolvedValue(['read'])
    const notBound = await openSession()
    expect(notBound.agentCtx.restrictCalls.some(r => r.deny.includes('generate_image'))).toBe(true)
    await notBound.session.dispose()

    // 配置查询失败 → 按未配置处理（fail-closed）+ warn 留痕
    mockHasImageModelConfigured.mockRejectedValue(new Error('图像配置读取失败'))
    const queryFailed = await openSession()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 图像模型配置查询失败，按未配置处理 generate_image 工具:', expect.any(Error))
    expect(queryFailed.agentCtx.restrictCalls.some(r => r.deny.includes('generate_image'))).toBe(true)
    await queryFailed.session.dispose()
  })

  it('绑定清单外的工具一律 restrict 隐藏，裁决登记进身份供子会话继承', async () => {
    // 会话治理门控一次合流：全部 deny 名单并入同一份 restrict（子代理身份桥据此逐层继承）
    const novel = await openSession()
    expect(novel.agentCtx.restrictCalls).toHaveLength(1)
    expect(new Set(novel.agentCtx.restrictCalls[0].deny)).toEqual(
      new Set([...GLOBAL_ASSISTANT_TOOL_NAMES, 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort', 'subagent', 'fork_subagent', 'skill', 'run_skill_script']),
    )
    // 裁决登记进身份：官方 spawn 的子会话按此名单 restrict，guard 同步执法
    expect(h.state.identities.get(novel.agent)!.sessionDeniedTools).toEqual(novel.agentCtx.restrictCalls[0].deny)
    await novel.session.dispose()

    // 全局助手会话：绑定清单含全局工具族与 write/正文事务四动词 → 这些名字一律不进 deny；
    // 绑定清单外的已注册名仍被隐藏
    mockResolveAgentAllowedTools.mockResolvedValue([
      ...GLOBAL_ASSISTANT_TOOL_NAMES,
      'read', 'write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort',
    ])
    const global = await openSession({ agentId: C().globalAssistant.agentId, scope: { novelId: C().globalAssistant.sessionId, sessionId: 'gs', taskId: 'gt', hostSurface: 'novel' } })
    expect(global.agentCtx.restrictCalls).toHaveLength(1)
    for (const name of GLOBAL_ASSISTANT_TOOL_NAMES) expect(global.agentCtx.restrictCalls[0].deny).not.toContain(name)
    expect(global.agentCtx.restrictCalls[0].deny).not.toContain('write')
    expect(global.agentCtx.restrictCalls[0].deny).not.toContain('chapter_commit')
    expect(global.agentCtx.restrictCalls[0].deny).toEqual(expect.arrayContaining(['subagent', 'generate_image']))
    await global.session.dispose()
  })

  it('技能族可见性门控：无绑定技能 deny skill 与 run_skill_script，有绑定放行，裁决随身份登记', async () => {
    // 绑定清单为空 → 技能族两工具隐藏（官方目录随 skill 隐藏，模型无从发起必然被拒的调用）
    mockResolveSkillsForAgent.mockResolvedValue([])
    const empty = await openSession()
    expect(empty.agentCtx.restrictCalls).toHaveLength(1)
    expect(empty.agentCtx.restrictCalls[0].deny).toEqual(expect.arrayContaining(['skill', 'run_skill_script']))
    expect(h.state.identities.get(empty.agent)!.skillToolsVisible).toBe(false)
    await empty.session.dispose()

    // 有绑定技能 → 不 deny skill；裁决登记 true 供子会话继承
    mockResolveSkillsForAgent.mockResolvedValue([{ id: 'plot-threads' }])
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'generate_image', ...C().agents.skillToolNames])
    const bound = await openSession()
    expect(bound.agentCtx.restrictCalls.some(r => r.deny.includes('skill'))).toBe(false)
    expect(h.state.identities.get(bound.agent)!.skillToolsVisible).toBe(true)
    await bound.session.dispose()

    // 绑定查询失败 → 按无绑定处理（fail-closed）+ warn 留痕
    mockResolveSkillsForAgent.mockRejectedValue(new Error('绑定读取失败'))
    const failed = await openSession()
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 技能绑定查询失败，按无绑定隐藏 skill 工具:', expect.any(Error))
    expect(failed.agentCtx.restrictCalls).toHaveLength(1)
    expect(failed.agentCtx.restrictCalls[0].deny).toEqual(expect.arrayContaining(['skill', 'run_skill_script']))
    await failed.session.dispose()
  })

  it('绑定可见性门控：绑定清单外的已注册名 deny 隐藏，清单内的照常可见', async () => {
    mockResolveSkillsForAgent.mockResolvedValue([{ id: 'plot-threads' }])
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'generate_image'])
    const trimmed = await openSession()
    const deny = trimmed.agentCtx.restrictCalls.map(call => call.deny).flat()
    for (const name of ['subagent', 'fork_subagent',
      'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort']) {
      expect(deny).toContain(name)
    }
    for (const name of ['read', 'write', 'generate_image']) {
      expect(deny).not.toContain(name)
    }
    await trimmed.session.dispose()

    // 绑定清单含委派族：这些名字即照常可见（委派权限收敛改由子会话身份桥剔除委派族，不在 setup 侧重复收窄）
    mockResolveAgentAllowedTools.mockResolvedValue(['read', ...C().agents.delegationToolNames])
    const full = await openSession()
    const fullDeny = full.agentCtx.restrictCalls.map(call => call.deny).flat()
    for (const name of C().agents.delegationToolNames) expect(fullDeny).not.toContain(name)
    await full.session.dispose()
  })
})

// 沙箱策略模块在用例里被 mock（见上方 vi.mock）：这里按模块命名空间导入，
// 便于 spy setSandboxMode 并断言「切档位 = 写一条 sandbox/mode 事件」
import * as sandboxPolicyModule from '@deepseek-ai/dsh-sandbox-policy'

describe('会话沙箱档位（applySandboxMode / currentSandboxMode）', () => {
  /** 建会话并返回它所属的运行时 ctx（services 注入点） */
  async function openWithCtx(sandboxMode?: string) {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      ...(sandboxMode !== undefined ? { sandboxMode } : {}),
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])
    return { session, ctx, agent: lastCreated().agent }
  }

  it('策略服务在位：写入 sandbox/mode 事件并返回 true', async () => {
    const setSpy = vi.spyOn(sandboxPolicyModule, 'setSandboxMode').mockImplementation(() => {})
    const { session, ctx, agent } = await openWithCtx()
    ctx.services.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
    expect(session.applySandboxMode('read-only')).toBe(true)
    expect(setSpy).toHaveBeenCalledWith(agent.session, 'read-only')
    expect(session.currentSandboxMode()).toBe('workspace-write')
    await session.dispose()
    setSpy.mockRestore()
  })

  it('策略服务缺席：返回 false / undefined（不假装切成功）', async () => {
    const { session, ctx } = await openWithCtx()
    ctx.services.set('sandboxPolicy', undefined)
    expect(session.applySandboxMode('read-only')).toBe(false)
    expect(session.currentSandboxMode()).toBeUndefined()
    await session.dispose()
  })

  it('写入抛错：留痕并返回 false（不把切换故障升级成会话故障）', async () => {
    const setSpy = vi.spyOn(sandboxPolicyModule, 'setSandboxMode').mockImplementation(() => {
      throw new Error('会话日志已关闭')
    })
    const { session, ctx } = await openWithCtx()
    ctx.services.set('sandboxPolicy', { resolve: () => ({}) })
    expect(session.applySandboxMode('workspace-write')).toBe(false)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('sandbox_mode_apply_failed'))
    await session.dispose()
    setSpy.mockRestore()
  })

  it('resolve 抛错：档位查询返回 undefined（按未知处理而不是崩）', async () => {
    const { session, ctx } = await openWithCtx()
    ctx.services.set('sandboxPolicy', {
      resolve: () => { throw new Error('会话未就绪') },
    })
    expect(session.currentSandboxMode()).toBeUndefined()
    await session.dispose()
  })

  it('建会话时按 options.sandboxMode 写入沙箱档位（仅可查看即刻生效）', async () => {
    const setSpy = vi.spyOn(sandboxPolicyModule, 'setSandboxMode').mockImplementation(() => {})
    const { session, agent } = await openWithCtx('read-only')
    // 建会话收尾（whenIdle 之后）必须把档位落成官方 sandbox/mode 事件
    expect(setSpy).toHaveBeenCalledWith(agent.session, 'read-only')
    await session.dispose()
    setSpy.mockRestore()
  })

  it('建会话时写档位失败只留痕，不影响会话建立（档位是安全增强，不是启动前置）', async () => {
    const setSpy = vi.spyOn(sandboxPolicyModule, 'setSandboxMode').mockImplementation(() => {
      throw new Error('日志已关闭')
    })
    const { session } = await openWithCtx('workspace-write')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('sandbox_mode_seed_failed'))
    expect(session).toBeDefined()
    await session.dispose()
    setSpy.mockRestore()
  })

  it('不传 sandboxMode 时不写事件（保持部署默认，不臆造档位）', async () => {
    const setSpy = vi.spyOn(sandboxPolicyModule, 'setSandboxMode').mockImplementation(() => {})
    const { session } = await openWithCtx()
    expect(setSpy).not.toHaveBeenCalled()
    await session.dispose()
    setSpy.mockRestore()
  })
})

describe('createDshSession 失败路径', () => {
  it('代理领域与作品类型不匹配：内置代理与自定义代理均在建立会话前拒绝', async () => {
    const dir = nextDir()
    const screenplayCwd = join(dir, '..', 'screenplay-project')
    await mkdir(join(screenplayCwd, C().dirNames.screenplayOutline), { recursive: true })
    const scope = { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' as const }
    mockFindCustomAgent.mockResolvedValueOnce(null)
    await expect(createDshSession({
      agentDir: dir, cwd: screenplayCwd, agentId: 'novel-writer', scope,
    } as Parameters<typeof createDshSession>[0])).rejects.toThrow('代理「novel-writer」不适用于当前剧本项目')
    mockFindCustomAgent.mockResolvedValueOnce({ id: 'custom-novel', domain: 'novel' })
    await expect(createDshSession({
      agentDir: dir, cwd: screenplayCwd, agentId: 'custom-novel', scope,
    } as Parameters<typeof createDshSession>[0])).rejects.toThrow('代理「custom-novel」不适用于当前剧本项目')
  })

  it('自定义代理域与作品类型匹配：会话身份携带 agentDomain，子会话继承', async () => {
    const dir = nextDir()
    const novelCwd = join(dir, '..', 'novel-project-custom')
    await mkdir(join(novelCwd, C().dirNames.volumeOutline), { recursive: true })
    mockFindCustomAgent.mockResolvedValue({
      id: 'custom-novel-editor', domain: 'novel', model: { id: 'deepseek:deepseek-chat' },
    })
    const session = await createDshSession({
      agentDir: dir, cwd: novelCwd, agentId: 'custom-novel-editor',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])
    const { agent } = lastCreated()
    expect(h.state.identities.get(agent)).toMatchObject({
      agentId: 'custom-novel-editor', projectKind: 'novel', agentDomain: 'novel',
    })
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-custom', ctx: childCtx, session: { header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })
    expect(h.state.identities.get(child)).toMatchObject({ agentDomain: 'novel', projectKind: 'novel' })
    await session.dispose()
    mockFindCustomAgent.mockResolvedValue(null)
  })

  it('agents.create 失败：透出错误', async () => {
    h.state.failCreate = new Error('代理创建失败')
    const dir = nextDir()
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel', agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])).rejects.toThrow('代理创建失败')
  })

  it('whenIdle 失败：销毁句柄并透出错误', async () => {
    h.state.failWhenIdle = new Error('空闲等待失败')
    const dir = nextDir()
    await expect(createDshSession({
      agentDir: dir, cwd: '/ws/novel', agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])).rejects.toThrow('空闲等待失败')
    expect(lastCreated().handle.dispose).toHaveBeenCalled()
  })

  it('whenIdle 失败且句柄销毁也失败：销毁错误被吞，原始错误透出', async () => {
    h.state.failWhenIdle = new Error('空闲等待失败')
    h.state.failHandleDispose = true
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('空闲等待失败')
  })
})

// ============================================================
// createDshSession 事件归一
// ============================================================
describe('createDshSession 事件流', () => {
  it('request/context 与 assistant/message 推送上下文用量（含展示名）', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    expect(events).toHaveLength(0) // 尚无 requestContext/usage：不推空事件
    fireSessionEvent(agentCtx, agent.session, {
      type: 'request/context',
      data: { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 131072 },
    })
    expect(events[0]).toEqual({
      type: 'context_usage',
      provider: 'deepseek',
      model: 'deepseek-chat',
      contextWindow: 131072,
      providerName: '深度求索',
    })
    const usage = { inputTokens: 10, outputTokens: 5 }
    fireSessionEvent(agentCtx, agent.session, { type: 'assistant/message', data: { usage } })
    expect(events[1]).toEqual({
      type: 'context_usage',
      provider: 'deepseek',
      model: 'deepseek-chat',
      contextWindow: 131072,
      providerName: '深度求索',
      usage,
    })
    // 无 usage 的 assistant/message：仍按 requestContext 推送（无 usage 键）
    fireSessionEvent(agentCtx, agent.session, { type: 'assistant/message', data: {} })
    expect('usage' in events[2]).toBe(false)
    await session.dispose()
  })

  it('供应商展示名缺省时 context_usage 不带 providerName', async () => {
    setModels([providerEntry({ name: '' })])
    const { agent, agentCtx, session, events } = await openSession()
    fireSessionEvent(agentCtx, agent.session, {
      type: 'request/context',
      data: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    expect('providerName' in events[0]).toBe(false)
    await session.dispose()
  })

  it('compaction/summary 归一为 compaction 门面事件（折叠项数与 token 数取自官方事件）', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    fireSessionEvent(agentCtx, agent.session, {
      type: 'compaction/summary',
      data: {
        compactionId: 'cmp-1',
        summary: [{ type: 'text', text: '摘要' }],
        shadowedRange: { start: 1, end: 4 },
        shadowedSeqs: [1, 2, 3, 4],
        shadowedTokenCount: 1234,
        provider: 'deepseek',
        model: 'deepseek-chat',
      },
    })
    expect(events[0]).toEqual({
      type: 'compaction',
      compactionId: 'cmp-1',
      shadowedCount: 4,
      shadowedTokens: 1234,
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    await session.dispose()
  })

  it('usage 流帧推送用量；非 chunk 帧忽略', async () => {
    const { agentCtx, session, events } = await openSession()
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'step-start' } })
    expect(events).toHaveLength(0)
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 3 } } } })
    expect(events[0]).toEqual({ type: 'context_usage', providerName: '深度求索', usage: { inputTokens: 3 } })
    await session.dispose()
  })

  it('assistant/message 用量按 TokenUsage 契约键落台账；同指纹去重、非法值归 0', async () => {
    const { agent, agentCtx, session } = await openSession()
    fireSessionEvent(agentCtx, agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 1234, outputTokens: 56, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 9 } },
    })
    expect(appendUsage).toHaveBeenCalledTimes(1)
    const record = vi.mocked(appendUsage).mock.calls[0][0]
    expect(record.usage).toEqual({ input: 1234, output: 56, cacheRead: 7 })
    expect(record.source).toBe('provider')
    // 同会话相同用量指纹去重：流式 usage chunk 与 assistant/message 重复上报不产生重复台账行
    fireSessionEvent(agentCtx, agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 1234, outputTokens: 56, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 9 } },
    })
    expect(appendUsage).toHaveBeenCalledTimes(1)
    // 缺省/NaN 字段归 0 后指纹不同，仍落一条
    fireSessionEvent(agentCtx, agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: NaN, outputTokens: 56 } },
    })
    expect(appendUsage).toHaveBeenCalledTimes(2)
    expect(vi.mocked(appendUsage).mock.calls[1][0].usage).toEqual({ input: 0, output: 56, cacheRead: 0 })
    await session.dispose()
  })

  it('流式增量经 think 切分归一：正文/思考分流，标签前缀扣留至 turn/end 冲刷', async () => {
    const { agentCtx, session, events } = await openSession()
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '正文' } } })
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '<think>思考</think>' } } })
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '原生思考' } } })
    // 以不完整标签前缀结尾：扣留不发
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '尾巴<th' } } })
    expect(events).toEqual([
      { type: 'text_delta', delta: '正文' },
      { type: 'reasoning_delta', delta: '思考' },
      { type: 'reasoning_delta', delta: '原生思考' },
      { type: 'text_delta', delta: '尾巴' },
    ])
    fireSessionEvent(agentCtx, lastCreated().agent.session, { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } })
    // 冲刷残留先于 turn_end（订阅方先收到完整正文再进终态）
    expect(events[4]).toEqual({ type: 'text_delta', delta: '<th' })
    expect(events[5]).toEqual({ type: 'turn_end', reason: 'completed', seq: 6 })
    await session.dispose()
  })

  it('turn/end 冲刷未闭合思考块：残留归思考流', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '<think>未闭合思考' } } })
    expect(events).toEqual([{ type: 'reasoning_delta', delta: '未闭合思考' }])
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } })
    expect(events).toHaveLength(2) // flush 无残留（无扣留前缀）→ 仅 turn_end
    expect(events[1]).toEqual({ type: 'turn_end', reason: 'completed', seq: 7 })
    await session.dispose()
  })

  it('turn/end 原因归一：已知枚举透传，未知折叠 unknown，缺失按 unknown', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    // seq 为该 turn/end 的会话日志序号（fork 回退锚点）：逐条推进以钉住逐字透传
    let seq = 10
    for (const kind of ['completed', 'max-tokens', 'aborted', 'error', 'blocked', 'interrupted']) {
      seq += 1
      fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq, data: { reason: { kind } } })
      expect(events.at(-1)).toEqual({ type: 'turn_end', reason: kind, seq })
      expect(session.lastTurnEndReason()).toBe(kind)
    }
    seq += 1
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq, data: { reason: { kind: 'weird-future' } } })
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'unknown', seq })
    expect(session.lastTurnEndReason()).toBe('weird-future') // 原始原因保留给续写判定
    seq += 1
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq, data: { reason: {} } })
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'unknown', seq })
    seq += 1
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq, data: {} })
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'unknown', seq })
    await session.dispose()
  })

  it('session/event 按会话 id 过滤：他会话事件不进入本门面', async () => {
    const { agentCtx, session, events } = await openSession()
    fireSessionEvent(agentCtx, 'other-session', {
      type: 'request/context',
      data: { provider: 'p', model: 'm' },
    })
    expect(events).toHaveLength(0)
    await session.dispose()
  })

  it('tool/call 与 tool/result 经共享归一：登记工具名并产出摘要事件', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    fireSessionEvent(agentCtx, agent.session, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'read', arguments: '{"file_path":"a.md"}' },
    })
    expect(events[0]).toEqual({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'a.md' })
    fireSessionEvent(agentCtx, agent.session, {
      type: 'tool/result',
      data: {
        message: {
          source: { callId: 'c1' },
          content: [{ type: 'text', text: '内容' }],
        },
      },
    })
    expect(events[1]).toEqual({ type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: '内容', success: true })
    // turn/start 归一为轮次开启事件（追问排队消费的判定依据；seq = 该事件的会话序号）
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/start', seq: 3, data: { turn: 1 } })
    expect(events[2]).toEqual({ type: 'turn_start', turn: 1, seq: 3 })
    // 其余事件类型静默忽略
    fireSessionEvent(agentCtx, agent.session, { type: 'user/message', data: {} })
    expect(events).toHaveLength(3)
    await session.dispose()
  })

  it('监听器异常留痕不中断会话；退订后不再投递', async () => {
    const { session } = await openSession()
    const { agentCtx, agent } = lastCreated()
    const bad = vi.fn(() => { throw new Error('监听器炸了') })
    const good = vi.fn()
    const unsubBad = session.subscribe(bad)
    session.subscribe(good)
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 会话事件监听器执行失败（不中断会话）:', expect.any(Error))
    expect(good).toHaveBeenCalledTimes(1)
    unsubBad()
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(2)
    await session.dispose()
  })
})

describe('createDshSession agent/error 留痕', () => {
  it('Error 实例、带 message 对象、裸值三形态；code 仅字符串保留', async () => {
    const { agentCtx, session } = await openSession()
    expect(session.lastRunError()).toBeUndefined()
    agentCtx.fire('agent/error', { error: new Error('网络中断') })
    expect(session.lastRunError()).toEqual({ message: '网络中断' })
    agentCtx.fire('agent/error', { error: { message: '限流', code: 'RATE_LIMIT' } })
    expect(session.lastRunError()).toEqual({ message: '限流', code: 'RATE_LIMIT' })
    agentCtx.fire('agent/error', { error: { message: '无码', code: 42 } })
    expect(session.lastRunError()).toEqual({ message: '无码' })
    agentCtx.fire('agent/error', { error: { code: 'X' } })
    expect(session.lastRunError()).toEqual({ message: '[object Object]', code: 'X' })
    agentCtx.fire('agent/error', { error: '裸字符串错误' })
    expect(session.lastRunError()).toEqual({ message: '裸字符串错误' })
    agentCtx.fire('agent/error', { error: null })
    expect(session.lastRunError()).toEqual({ message: 'null' })
    // 新一轮开始必须清掉上一轮错误：否则本轮空产出会被误报成上一轮供应商失败
    await session.prompt('继续')
    expect(session.lastRunError()).toBeUndefined()
    await session.dispose()
  })
})

describe('createDshSession 子会话事件桥', () => {
  it('subagent/start 建卡键与身份桥同格式；end 摘要剥离 think', async () => {
    const { agentCtx, session, events } = await openSession()
    agentCtx.fire('subagent/start', { id: 'sub-1' })
    expect(events[0]).toEqual({ type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'start', depth: 1 })

    agentCtx.fire('subagent/end', {
      id: 'sub-1',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '前文<think>干扰</think>完成' }],
    })
    // 子会话 done 事件只带摘要（提案路径字段已随提案车道退役）
    expect(events[1]).toEqual({
      type: 'sub_session',
      subTaskId: 'subagent:sub-1',
      agentId: 'novel-writer',
      phase: 'done',
      summary: '前文完成',
    })
    await session.dispose()
  })

  it('subagent/end 摘要截断按 subSessionSummaryMaxChars；消息缺省为空摘要', async () => {
    const { agentCtx, session, events } = await openSession()
    const max = C().limits.subSessionSummaryMaxChars
    agentCtx.fire('subagent/end', {
      id: 'sub-2',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'x'.repeat(max + 10) }],
    })
    const done = events[0] as Extract<DshSessionEvent, { type: 'sub_session' }>
    expect(done.summary).toHaveLength(max + 1)
    expect(done.summary!.endsWith('…')).toBe(true)
    agentCtx.fire('subagent/end', { id: 'sub-3', stopReason: 'completed' })
    expect((events[1] as Extract<DshSessionEvent, { type: 'sub_session' }>).summary).toBe('')
    await session.dispose()
  })

  it('subagent/end 截断与失败：max-tokens 专属文案，其余折叠 stopReason', async () => {
    const { agentCtx, session, events } = await openSession()
    agentCtx.fire('subagent/end', { id: 's1', stopReason: 'max-tokens' })
    expect(events[0]).toEqual({
      type: 'sub_session', subTaskId: 'subagent:s1', agentId: 'novel-writer',
      phase: 'error', error: '子代理输出达到 token 上限，产出可能被截断',
    })
    agentCtx.fire('subagent/end', { id: 's2', stopReason: 'aborted' })
    expect(events[1]).toMatchObject({ phase: 'error', error: '子会话结束：aborted' })
    await session.dispose()
  })

  it('子会话内部事件转发：文本/思考/工具起止归一为 sub_session', async () => {
    const { agent, session, events } = await openSession()
    const relay = h.state.identities.get(agent)!.onSubSessionEvent as
      (subTaskId: string, subAgentId: string, event: Record<string, unknown>) => void
    relay('subagent:sub-1', 'novel-writer', { type: 'text_delta', delta: '子正文' })
    relay('subagent:sub-1', 'novel-writer', { type: 'reasoning_delta', delta: '子思考' })
    relay('subagent:sub-1', 'novel-writer', { type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'file_path: a.md' })
    relay('subagent:sub-1', 'novel-writer', { type: 'tool_start', tool: 'read' }) // 无 callId/摘要：字段省略
    relay('subagent:sub-1', 'novel-writer', { type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: '内容', success: true })
    relay('subagent:sub-1', 'novel-writer', { type: 'tool_end', tool: 'read' }) // 无摘要/成功位：字段省略
    relay('subagent:sub-1', 'novel-writer', { type: 'turn_end', reason: 'completed' }) // 非内部事件：忽略
    expect(events).toEqual([
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'delta', delta: '子正文' },
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'reasoning', delta: '子思考' },
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'c1', paramsSummary: 'file_path: a.md' },
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' },
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end', callId: 'c1', resultSummary: '内容', success: true },
      { type: 'sub_session', subTaskId: 'subagent:sub-1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end' },
    ])
    await session.dispose()
  })

  it('子会话终态释放其名下的在途章节草稿（直子与孙代理两级都收口）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkmind-subagent-draft-'))
    try {
      const { agentCtx, session } = await openSession({ cwd: dir })
      // 直子：会话 ctx 的 subagent/end（setupAgent 收口）
      const direct = beginChapterDraft({ novelId: 'n1', cwd: dir, ownerTaskId: 'subagent:sub-1' }, { novelId: 'n1', cwd: dir }, '正文/直子.txt')
      if (!direct.ok) throw new Error(direct.reason)
      expect(chapterDraftSnapshot(direct.draftId)).not.toBeNull()
      agentCtx.fire('subagent/end', { id: 'sub-1', stopReason: 'completed' })
      expect(chapterDraftSnapshot(direct.draftId)).toBeNull()

      // 孙代理：子代理 ctx 的 subagent/end（身份桥收口）
      const ctx = h.state.contexts[h.state.contexts.length - 1]
      ctx.agents.get.mockReturnValue(lastCreated().agent)
      const childCtx = h.makeAgentCtx()
      const child = { id: 'child-d', ctx: childCtx, session: { id: 'cd', header: { parentSession: lastCreated().agent.session.id } } }
      ctx.emit('agent/created', { agent: child })
      const grand = beginChapterDraft({ novelId: 'n1', cwd: dir, ownerTaskId: 'subagent:g-1' }, { novelId: 'n1', cwd: dir }, '正文/孙.txt')
      if (!grand.ok) throw new Error(grand.reason)
      expect(chapterDraftSnapshot(grand.draftId)).not.toBeNull()
      childCtx.fire('subagent/end', { id: 'g-1', stopReason: 'completed' })
      expect(chapterDraftSnapshot(grand.draftId)).toBeNull()

      await session.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('createDshSession 直写车道', () => {
  it('onWrite 缺省时身份不带该字段（写工具据「无回调 = 只读会话」报错）', async () => {
    const { agent, session } = await openSession()
    expect(h.state.identities.get(agent)!.onWrite).toBeUndefined()
    await session.dispose()
  })

  it('onWrite 透传：落盘与版本快照由调用方注入的回调单独承担（会话层不持有提案队列）', async () => {
    const onWrite = vi.fn(async (_params: { relPath: string; content: string; agentId: string; taskId: string }) => ({ filePath: _params.relPath }))
    const { agent, session, agentCtx } = await openSession({ onWrite })
    expect(h.state.identities.get(agent)!.onWrite).toBe(onWrite)
    await onWrite({ relPath: '资料库/笔记.md', content: '内容', agentId: 'novel-writer', taskId: 't1' })
    expect(onWrite).toHaveBeenCalledWith({ relPath: '资料库/笔记.md', content: '内容', agentId: 'novel-writer', taskId: 't1' })
    // 会话门面不再订阅任何提案存储：事件流里没有提案相关帧
    expect(agentCtx.handlers.has('subagent/end')).toBe(true)
    await session.dispose()
  })

  it('dispose 销毁句柄（无提案订阅需要释放）', async () => {
    const { session, handle } = await openSession()
    await session.dispose()
    expect(handle.dispose).toHaveBeenCalled()
  })
})

describe('createDshSession 门面方法', () => {
  it('prompt：followup 用户消息、快照收集最终回复（覆盖中间轮）、interrupted 透传', async () => {
    const { agent, session } = await openSession()
    h.state.snapshot = [
      { type: 'turn/start' },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '中间轮' }, { type: 'tool-use' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最终<think>内部思考</think>回复' }] }, interrupted: true } },
    ]
    const result = await session.prompt('写一章')
    expect(agent.followup).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'user-message',
      input: { content: [{ type: 'text', text: '写一章' }], source: { kind: 'user' } },
    }))
    expect(agent.whenIdle).toHaveBeenCalled()
    expect(agent.session.snapshotEvents).toHaveBeenCalledWith(0)
    expect(result).toEqual({ text: '最终回复', interrupted: true })
    await session.dispose()
  })

  it('prompt 空快照：返回空文本且未中断', async () => {
    const { session } = await openSession()
    await expect(session.prompt('无回复')).resolves.toEqual({ text: '', interrupted: false })
    await session.dispose()
  })

  it('abort 取消当前轮；dispose 幂等释放', async () => {
    const { agent, session, handle } = await openSession()
    session.abort()
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' })
    await session.dispose()
    expect(handle.dispose).toHaveBeenCalledTimes(1)
  })

  it('lastTurnEndReason 初值 unknown，随 turn/end 更新', async () => {
    const { agent, agentCtx, session } = await openSession()
    // 补投对账读面：本轮尚无 prompt 时返回 undefined（函数本体也要被真实调用到）
    expect(session.promptMessageId?.()).toBeUndefined()
    expect(session.lastTurnEndReason()).toBe('unknown')
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', data: { reason: { kind: 'max-tokens' } } })
    expect(session.lastTurnEndReason()).toBe('max-tokens')
    await session.dispose()
  })
})

// ============================================================
// 官方子代理身份桥
// ============================================================
describe('官方子代理身份桥', () => {
  it('子代理继承父身份：任务键、subagent 剥离、目标/选区下沉、指南与字数政策', async () => {
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'subagent', 'write', 'count_words', 'workflow'])
    const selection = { text: '选区' }
    const onWrite = vi.fn(async (params: { relPath: string }) => ({ filePath: params.relPath }))
    const onRead = vi.fn()
    const readGrant = createTaskReadGrant('root-task', { novelId: 'n1', cwd: '/ws/novel', entries: [] })
    const { agent, session, dir, events } = await openSession({ allowedTargetPath: '/ws/novel/a.md', selection, readGrant, onWrite, onRead })
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-1', ctx: childCtx, session: { id: 'child-session', header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })

    const childIdentity = h.state.identities.get(child)!
    expect(childIdentity).toMatchObject({
      agentId: 'novel-writer',
      cwd: '/ws/novel', // header.cwd 缺失 → 继承父工作目录
      agentDir: dir,
      scope: { novelId: 'n1', sessionId: 's1', taskId: 'subagent:child-1', hostSurface: 'novel' },
      allowedTargetPath: '/ws/novel/a.md',
      selection,
      directoryGuide: '目录指南文本',
    })
    // 子代理工具面 = 父工具面剔除委派族（委派与工作流取 constants delegationToolNames 单一真源）
    expect(childIdentity.allowedTools).toEqual(['read', 'write', 'count_words', 'workflow'])
    // 本轮只读票据属整棵任务树：子代理沿用同一不可变 grant 视图（子会话不得被收窄或丢弃）
    expect(childIdentity.readGrant).toBe(readGrant)
    // 工具可见即可执行：write 仍在子代理工具面里 → 直写回调随父继承（任务键归父任务，文件卡挂在发起委派的那轮）
    const childWrite = childIdentity.onWrite as ((params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<unknown>) | undefined
    expect(typeof childWrite).toBe('function')
    expect(childIdentity.onRead).toBe(onRead)
    await childWrite!({ relPath: '卷纲/新卷.md', content: '新卷', agentId: 'novel-writer', taskId: 'subagent:child-1' })
    expect(onWrite).toHaveBeenCalledWith(expect.objectContaining({
      relPath: '卷纲/新卷.md',
      agentId: 'novel-writer',
      taskId: 't1',
    }))
    expect(mockInjectDirectoryGuide).toHaveBeenCalledWith(childCtx.systemPrompt, '目录指南文本')
    // 任务范围与读取范围随父身份继承（同一 agentId 的委派会话同一边界）
    expect(childIdentity.taskScopePolicyText).toContain('【任务范围｜硬边界】')
    expect(mockInjectTaskScopePolicy).toHaveBeenCalledWith(childCtx.systemPrompt, childIdentity.taskScopePolicyText)
    expect(childIdentity.readPolicyText).toContain('【默认读取域｜小说正文】')
    expect(mockInjectReadPolicy).toHaveBeenCalledWith(childCtx.systemPrompt, childIdentity.readPolicyText)
    // 子代理字数口径随父代理（同一份已组装文本，不再二次读写作参数设置）
    expect(mockInjectWordCountPolicy).toHaveBeenCalledWith(childCtx.systemPrompt, null)
    // 文件产出规则同款继承（父面含 write/chapter_write 时非空，子会话避免二次生成）
    expect(childCtx.contextCalls.some(c => c.name === 'inkmind:file-output')).toBe(true)

    // relay 已挂：子流帧/会话事件转发为 sub_session
    childCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '子输出' } } })
    expect(events[0]).toEqual({ type: 'sub_session', subTaskId: 'subagent:child-1', agentId: 'novel-writer', phase: 'delta', delta: '子输出' })
    childCtx.fire('agent/assistant-stream', { frame: { type: 'step' } })
    expect(events).toHaveLength(1)
    childCtx.fire('session/event', { id: 'other' }, { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{}' } })
    expect(events).toHaveLength(1) // 非本会话事件忽略
    childCtx.fire('session/event', child.session, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'read', arguments: '{"file_path":"b.md"}' },
    })
    expect(events[1]).toEqual({
      type: 'sub_session', subTaskId: 'subagent:child-1', agentId: 'novel-writer',
      phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'c1', paramsSummary: 'b.md',
    })
    // 子代理 turn/end：冲刷扣留残留（与父会话同口径）
    childCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '尾<th' } } })
    expect(events[2]).toMatchObject({ phase: 'delta', delta: '尾' })
    childCtx.fire('session/event', child.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(events[3]).toMatchObject({ phase: 'delta', delta: '<th' })
    expect(events).toHaveLength(4)
    readGrant.revoke('test_finished')
    await session.dispose()
  })

  it('会话级门控随父继承：显式 denyTools、setup 汇总名单与图像门控在子代理 restrict 与身份中同时生效', async () => {
    // 官方 spawn 建的是新 agent scope，父代理上的 restrict 不会自动传播：
    // 身份桥必须按子代理当前可见注册名过滤后同步 restrict，身份字段再供 guard 第二道执法
    const { agent, session } = await openSession({ denyTools: ['fork_subagent'] })
    const parentIdentity = h.state.identities.get(agent)!
    expect(parentIdentity.sessionDeniedTools).toContain('fork_subagent')
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-deny', ctx: childCtx, session: { header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })

    const childDeny = childCtx.restrictCalls.flatMap(call => call.deny)
    // 父的显式 denyTools 与 setup 汇总名单都进子代理 restrict（显式 deny 是汇总名单的超集一部分）
    expect(childDeny).toContain('fork_subagent')
    for (const name of parentIdentity.sessionDeniedTools as string[]) expect(childDeny).toContain(name)
    // 图像门控随父继承：本会话图像模型已配置，子代理不得被误判为无权
    expect(parentIdentity.imageToolsVisible).toBe(true)
    expect(childDeny).not.toContain('generate_image')
    const childIdentity = h.state.identities.get(child)!
    expect(childIdentity.toolsHidden).toBe(false)
    expect(childIdentity.denyTools).toEqual(['fork_subagent'])
    expect(childIdentity.imageToolsVisible).toBe(true)
    // 身份里的汇总名单（guard 数据源）是子代理 restrict 名单的子集且去重
    const inherited = childIdentity.sessionDeniedTools as string[]
    expect(new Set(inherited).size).toBe(inherited.length)
    for (const name of inherited) expect(childDeny).toContain(name)
    await session.dispose()
  })

  it('父会话整体隐藏工具时：子代理 restrict 覆盖全部可见注册名，身份标记 toolsHidden', async () => {
    const { agent, session } = await openSession({ toolsHidden: true })
    expect(h.state.identities.get(agent)!.toolsHidden).toBe(true)
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-hidden', ctx: childCtx, session: { header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })

    const childDeny = childCtx.restrictCalls.flatMap(call => call.deny)
    const registered = childCtx.tools.schemas().map(schema => schema.name)
    // 纯模型父会话：子代理侧每个已注册名都被 restrict，模型目录与权限层同时收口
    for (const name of registered) expect(childDeny).toContain(name)
    const childIdentity = h.state.identities.get(child)!
    expect(childIdentity.toolsHidden).toBe(true)
    expect(childIdentity.sessionDeniedTools).toEqual(registered)
    await session.dispose()
  })

  it('子代理 header.cwd 存在时覆盖父工作目录', async () => {
    const { agent, session } = await openSession()
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'c', ctx: childCtx, session: { header: { parentSession: agent.session.id, cwd: '/child-cwd' } } }
    ctx.emit('agent/created', { agent: child })
    expect(h.state.identities.get(child)).toMatchObject({ cwd: '/child-cwd' })
    await session.dispose()
  })

  it('无父会话或父身份未注册：跳过桥接', async () => {
    const { session } = await openSession()
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    const childCtx1 = h.makeAgentCtx()
    const noParent = { id: 'c1', ctx: childCtx1, session: { header: {} } }
    ctx.emit('agent/created', { agent: noParent })
    expect(h.state.identities.get(noParent)).toBeUndefined()
    ctx.agents.get.mockReturnValue({ id: 'stranger' })
    const childCtx2 = h.makeAgentCtx()
    const stranger = { id: 'c2', ctx: childCtx2, session: { header: { parentSession: 'unknown-session' } } }
    ctx.emit('agent/created', { agent: stranger })
    expect(h.state.identities.get(stranger)).toBeUndefined()
    expect(childCtx1.handlers.size).toBe(0)
    expect(childCtx2.handlers.size).toBe(0)
    await session.dispose()
  })

  it('父身份无 relay：仅身份继承，不订阅流与会话事件（孙代理建卡监听静默）', async () => {
    const { session } = await openSession()
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    const bareParent = { id: 'bare' }
    h.state.identities.set(bareParent, {
      agentId: 'planner', cwd: '/p-cwd', agentDir: '/p-dir',
      scope: { novelId: 'n9', sessionId: 's9', taskId: 't9', hostSurface: 'novel' },
      allowedTools: ['subagent', 'read'],
    })
    ctx.agents.get.mockReturnValue(bareParent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-2', ctx: childCtx, session: { header: { parentSession: 'ps' } } }
    ctx.emit('agent/created', { agent: child })
    const childIdentity = h.state.identities.get(child)!
    expect(childIdentity).toMatchObject({
      agentId: 'planner',
      cwd: '/p-cwd',
      scope: { novelId: 'n9', sessionId: 's9', taskId: 'subagent:child-2', hostSurface: 'novel' },
    })
    expect('allowedTargetPath' in childIdentity).toBe(false)
    expect('selection' in childIdentity).toBe(false)
    // 无 relay → 不订阅流帧与会话事件；仅孙代理建卡/收尾监听在位（relay 缺省时静默）。
    // 钉 relay 本身而非穷举全部 handler：请求配置 waterfall（agent/request）与 relay 无关，
    // 穷举会让每次新增 waterfall 都假红一次
    expect(childCtx.handlers.has('agent/assistant-stream')).toBe(false)
    expect(childCtx.handlers.has('session/event')).toBe(false)
    expect(childCtx.handlers.has('subagent/start')).toBe(true)
    expect(childCtx.handlers.has('subagent/end')).toBe(true)
    childCtx.fire('subagent/start', { id: 'g-1' })
    childCtx.fire('subagent/end', { id: 'g-1', stopReason: 'completed' })
    // 父身份无目录指南 → 注入 null（子代理不继承不存在的指南）
    expect(mockInjectDirectoryGuide).toHaveBeenLastCalledWith(childCtx.systemPrompt, null)
    await session.dispose()
  })
})

// ============================================================
// 补边：用量推送早退、思考模式残留冲刷、绑定键缺省
// ============================================================
describe('补边分支', () => {
  it('无请求上下文且无 usage 的 assistant/message 不推送用量', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    fireSessionEvent(agentCtx, agent.session, { type: 'assistant/message', data: {} })
    expect(events).toHaveLength(0)
    await session.dispose()
  })

  it('turn/end 冲刷思考模式残留（未闭合思考块按 reasoning 吐出）', async () => {
    const { agent, agentCtx, session, events } = await openSession()
    // 未闭合开标签进入思考模式；尾部劈开前缀被扣留
    agentCtx.fire('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'text-delta', text: '<think>思考</th' } } })
    expect(events).toEqual([{ type: 'reasoning_delta', delta: '思考' }])
    fireSessionEvent(agentCtx, agent.session, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    expect(events.slice(1)).toEqual([
      { type: 'reasoning_delta', delta: '</th' },
      { type: 'turn_end', reason: 'completed', seq: 9 },
    ])
    await session.dispose()
  })

  it('绑定文件缺 bindings 键：按未配置代理绑定回退默认模型', async () => {
    mockReadBindingsFile.mockResolvedValue({ defaultModelId: 'deepseek:deepseek-chat' })
    const dir = nextDir()
    await expect(describeEffectiveModel(dir)).resolves.toMatchObject({ providerId: 'deepseek', modelId: 'deepseek-chat' })
  })

  it('当前代运行时 dispose：代数守卫真支释放 supervisor/settings 宿主并清空模块缓存', async () => {
    const dir = nextDir()
    const rt = await getDshRuntime(dir)
    await rt.reloadProviders()
    const contextsBefore = h.state.contexts.length
    const toolsDisposer = mockRegisterInkMindGlobalTools.mock.results[0].value as Mock
    await rt.dispose()
    // 真支：进程级单例 MCP supervisor 与 settings 宿主均释放，全局工具注销
    expect(mockDisposeMcpSupervisor).toHaveBeenCalled()
    expect(toolsDisposer).toHaveBeenCalled()
    // pi-ai 层与上下文 fiber 一并释放
    expect(piAiMounts()[piAiMounts().length - 1].fiber.dispose).toHaveBeenCalled()
    expect(h.state.contexts[contextsBefore - 1].fiber.dispose).toHaveBeenCalled()
    // 模块缓存已清空：同目录再次引导新建 Context
    const rt2 = await getDshRuntime(dir)
    expect(h.state.contexts).toHaveLength(contextsBefore + 1)
    // 收尾：dispose 当前代，恢复模块态防污染后续用例
    await rt2.dispose()
  })
})

// DshSession 类型出口在门面断言中使用（编译期契约）
const _typeProbe: DshSession | undefined = undefined

void _typeProbe

// ============================================================
// 补边：技能订阅 / 供应商层拆除 / 会话门控 / 门面 / 产物清理
// ============================================================
describe('引导订阅与压缩配置', () => {
  it('技能目录变更订阅：变更回调失效官方目录缓存', async () => {
    let changed: (() => void) | undefined
    const unsub = vi.fn()
    mockOnSkillsChanged.mockImplementationOnce((cb: () => void) => {
      changed = cb
      return unsub
    })
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(changed).toBeDefined()
    changed?.()
    expect(mockInvalidateSkillCatalog).toHaveBeenCalledTimes(1)
  })

  it('retainRatio 配置生效：压缩配置改发 retainRatio 并摘除 retainTokens（引擎强校验互斥）', async () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.dsh.compaction.retainRatio = 0.35
    setAppConstants(constants)
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const compaction = mountsOf('dsh-compaction-basic')[0]
    expect(compaction.config).toMatchObject({
      retainRatio: 0.35,
      compactionRetries: constants.dsh.compaction.compactionRetries,
      maxOverflowRetries: constants.dsh.compaction.maxOverflowRetries,
    })
    expect(compaction.config).not.toHaveProperty('retainTokens')
  })

  it('溢出策略按官方字段 maxInlineTokens 装配，图片省略执行器常驻', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    // 官方 dsh-spill-policy 只认 maxInlineTokens：旧键 maxInlineBytes 会被静默忽略（策略等于关闭）
    expect(mountsOf('dsh-spill-policy')[0].config).toEqual({ maxInlineTokens: C().dsh.spill.maxInlineTokens })
    // 官方基础组合默认挂载的 IMAGE_OFFLOAD_REQUIRED 执行器（无配置项）
    expect(mountsOf('dsh-compaction-image-offload')).toHaveLength(1)
  })

  it('reloadCompaction：经官方 fiber.update 重启压缩 fiber（noSave=true，摘要对来自设置/常量）', async () => {
    const dir = nextDir()
    const runtime = await getDshRuntime(dir)
    const fiber = mountsOf('dsh-compaction-basic')[0].fiber
    expect(fiber.update).not.toHaveBeenCalled()
    await runtime.reloadCompaction()
    expect(fiber.update).toHaveBeenCalledTimes(1)
    const [config, noSave] = fiber.update.mock.calls[0] as [Record<string, unknown>, boolean]
    expect(noSave).toBe(true)
    expect(config).toMatchObject({
      auto: C().dsh.compaction.auto,
      thresholdRatio: C().dsh.compaction.thresholdRatio,
      summarizationProvider: C().dsh.compaction.summarizationProvider,
      summarizationModel: C().dsh.compaction.summarizationModel,
    })
    fiber.update.mockRejectedValueOnce(new Error('压缩 fiber 重启失败'))
    await expect(runtime.reloadCompaction()).rejects.toThrow('压缩 fiber 重启失败')
  })

  it('摘要目标按运行时路由键下发：派生协议组经 profileKeyForRoute 映射（常量来源同口径）', async () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.dsh.compaction.summarizationProvider = 'opencode-go'
    constants.dsh.compaction.summarizationModel = 'm1'
    setAppConstants(constants)
    setModels([providerEntry({
      id: 'opencode-go',
      name: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go',
      models: [{ id: 'm1', name: 'M1', api: 'anthropic-messages' }],
    })])
    setBindings({ defaultModelId: 'opencode-go:m1', bindings: [] })
    setApiKeys({ 'opencode-go': 'sk-test' })
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(mountsOf('dsh-compaction-basic')[0].config).toMatchObject({
      summarizationProvider: 'opencode-go__anthropic-messages',
      summarizationModel: 'm1',
    })
  })

  it('摘要模型路由映射失败只留痕并按原值下发（辅助调用失败不得带崩引导）', async () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.dsh.compaction.summarizationProvider = 'p'
    constants.dsh.compaction.summarizationModel = 'm'
    setAppConstants(constants)
    standardEnv()
    // 首次 models.json 读取（摘要模型路由映射）失败：只留痕，压缩配置按原值下发
    mockReadModelsFile.mockRejectedValueOnce(new Error('models.json 损坏'))
    const dir = nextDir()
    await getDshRuntime(dir)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('摘要模型路由映射失败'))
    expect(mountsOf('dsh-compaction-basic')[0].config).toMatchObject({
      summarizationProvider: 'p',
      summarizationModel: 'm',
    })
  })
})

describe('供应商层挂载与拆除', () => {
  it('deepseek-native 供应商：经官方适配器层挂载，不进 pi-ai profile 层', async () => {
    setModels([providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生', api: 'deepseek-native' })])
    setApiKeys({ 'deepseek-official': 'sk-native' })
    setBindings({ defaultModelId: 'deepseek-official:deepseek-chat', bindings: [] })
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(piAiMounts()).toHaveLength(0)
    expect(mountsOf('dsh-llm-deepseek')).toHaveLength(1)
    expect(mountsOf('dsh-llm-deepseek')[0].config).toMatchObject({
      baseURL: 'https://api.deepseek.com',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    })
  })

  it('派生协议组与既有供应商 ID 撞键：跳过该组并留痕（真实供应商条目优先）', async () => {
    setModels([
      providerEntry({ id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'm1', name: 'M1', api: 'anthropic-messages' }] }),
      providerEntry({ id: 'opencode-go__anthropic-messages', name: '撞键供应商', models: [{ id: 'x', name: 'X' }] }),
    ])
    setApiKeys({ 'opencode-go': 'sk-a', 'opencode-go__anthropic-messages': 'sk-b' })
    setBindings({ defaultModelId: 'opencode-go__anthropic-messages:x', bindings: [] })
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(Object.keys(piAiMounts()[0].config.providers)).toEqual(['opencode-go__anthropic-messages'])
    expect(logSpies.warn).toHaveBeenCalledWith(
      '[dsh-runtime] 协议分组路由键与既有供应商 ID 冲突，已跳过挂载:',
      'opencode-go__anthropic-messages',
    )
  })

  it('协议分组路由与供应商 ID 冲突：建会话门中文拦截（改名任一方可解）', async () => {
    setModels([
      providerEntry({ id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'm1', name: 'M1', api: 'anthropic-messages' }] }),
      providerEntry({ id: 'opencode-go__anthropic-messages', name: '撞键供应商', models: [{ id: 'x', name: 'X' }] }),
    ])
    setApiKeys({ 'opencode-go': 'sk-a', 'opencode-go__anthropic-messages': 'sk-b' })
    setBindings({ defaultModelId: 'opencode-go:m1', bindings: [] })
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' }))
      .rejects.toThrow('模型 m1 的协议分组路由与供应商 opencode-go__anthropic-messages 的 ID 冲突，请修改后者 ID')
  })

  it('供应商层重载：旧层拆除失败时中止重挂（深挂不留半挂载残层），修复后重放成功', async () => {
    setModels([providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生', api: 'deepseek-native' })])
    setApiKeys({ 'deepseek-official': 'sk-native' })
    setBindings({ defaultModelId: 'deepseek-official:deepseek-chat', bindings: [] })
    const dir = nextDir()
    const runtime = await getDshRuntime(dir)
    await runtime.reloadProviders()
    expect(mountsOf('dsh-llm-deepseek')).toHaveLength(1)
    mountsOf('dsh-llm-deepseek')[0].fiber.dispose.mockRejectedValueOnce(new Error('旧层拆除失败'))
    setModels([providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生（改名）', api: 'deepseek-native' })])
    await expect(runtime.reloadProviders()).rejects.toThrow('旧层拆除失败')
    expect(mountsOf('dsh-llm-deepseek')).toHaveLength(1)
    // 指纹已作废且未提交：同配置重试会重放挂载链
    await expect(runtime.reloadProviders()).resolves.toBeUndefined()
    expect(mountsOf('dsh-llm-deepseek')).toHaveLength(2)
  })

  it('运行时销毁：供应商层拆除失败被吞，销毁照常完成', async () => {
    setModels([providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生', api: 'deepseek-native' })])
    setApiKeys({ 'deepseek-official': 'sk-native' })
    setBindings({ defaultModelId: 'deepseek-official:deepseek-chat', bindings: [] })
    const dir = nextDir()
    const runtime = await getDshRuntime(dir)
    await runtime.reloadProviders()
    const deepseek = mountsOf('dsh-llm-deepseek')[0]
    deepseek.fiber.dispose.mockRejectedValueOnce(new Error('供应商层拆除失败'))
    await expect(runtime.dispose()).resolves.toBeUndefined()
    expect(deepseek.fiber.dispose).toHaveBeenCalled()
  })

it('引导失败后的 MCP 拆除失败仅留痕，原始错误照常透出', async () => {
    // 引导失败点取 MCP attach 之后的 web fiber 挂载：拆除分支只在 MCP 已挂载时可达
    h.state.pluginUpdateRejects.set('dsh-tool-web', new Error('web 栈挂载失败'))
    mockDisposeMcpSupervisor.mockRejectedValueOnce(new Error('MCP 拆除失败'))
    const dir = nextDir()
    await expect(getDshRuntime(dir)).rejects.toThrow('web 栈挂载失败')
    await vi.waitFor(() => {
      expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 引导失败后 MCP 拆除失败:', expect.any(Error))
    })
  })

  it('引导中途失败（web 栈挂载抛错）：web 共享态回滚，读注册表回空且重挂为 no-op', async () => {
    h.state.pluginUpdateRejects.set('dsh-tool-web', new Error('web 栈挂载失败'))
    const dir = nextDir()
    await expect(getDshRuntime(dir)).rejects.toThrow('web 栈挂载失败')
    // webHostCtx 已复位：运行时读注册表不再落到已销毁的 Context 上（契约：引导未完成返回空数组）
    expect(runtimeToolNames()).toEqual([])
    expect(runtimeToolSchemas()).toEqual([])
    // 重挂同样为 no-op：不再把整套 web 插件挂到死 ctx 上
    const mountsAfterFailure = h.state.mounts.length
    await expect(reloadWebTools()).resolves.toBeUndefined()
    expect(h.state.mounts).toHaveLength(mountsAfterFailure)
  })

  it('免密搜索覆盖段生效：settings.yaml free-search 段的引擎/市场/语言覆盖出厂值', async () => {
    mockReadFreeSearchSettings.mockResolvedValueOnce({
      provider: 'searxng',
      bingMarket: 'en-US',
      lang: 'en',
      searxngInstances: ['http://127.0.0.1:8080'],
    })
    const dir = nextDir()
    await getDshRuntime(dir)
    expect(mountsOf('web-search-free')[0].config).toEqual({
      provider: 'searxng',
      bingMarket: 'en-US',
      lang: 'en',
      id: C().websearch.freeSearch.providerId,
      searxngInstances: ['http://127.0.0.1:8080'],
    })
  })

  it('只覆盖 lang 时不注入默认 bingMarket（避免压住 lang 推导的市场）', async () => {
    mockReadFreeSearchSettings.mockResolvedValueOnce({ lang: 'en' })
    const dir = nextDir()
    await getDshRuntime(dir)
    expect(mountsOf('web-search-free')[0].config).toEqual({
      provider: C().websearch.freeSearch.engine,
      lang: 'en',
      id: C().websearch.freeSearch.providerId,
    })
  })

  it('web 栈重挂：旧 fiber 拆除失败被吞，新栈照常挂载', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    expect(mountsOf('dsh-tool-web')).toHaveLength(1)
    for (const name of WEB_STACK_PLUGINS) {
      for (const mount of mountsOf(name)) mount.fiber.dispose.mockRejectedValueOnce(new Error('拆除失败'))
    }
    await expect(reloadWebTools()).resolves.toBeUndefined()
    expect(mountsOf('dsh-tool-web')).toHaveLength(2)
  })

  it('对话供应商 baseUrl 非法不影响免密后端挂载（搜索不依赖对话端点）', async () => {
    setModels([providerEntry({ id: 'gateway', name: '内网网关', baseUrl: 'not a url', models: [{ id: 'm1', name: 'M1' }] })])
    setApiKeys({ gateway: 'sk-g' })
    const dir = nextDir()
    await getDshRuntime(dir)
    expect(mountsOf('web-search-free')[0].config).toEqual({
      provider: C().websearch.freeSearch.engine,
      bingMarket: C().websearch.freeSearch.bingMarket,
      lang: C().websearch.freeSearch.lang,
      id: C().websearch.freeSearch.providerId,
    })
  })
})

describe('会话级工具可见性门控', () => {
  it('纯模型会话（toolsHidden）：全局注册工具面整体隐藏', async () => {
    const { agentCtx, session } = await openSession({ toolsHidden: true })
    const hidden = agentCtx.restrictCalls.find(call => call.deny.includes('read') && call.deny.includes('subagent'))
    expect(hidden?.deny).toContain('fork_subagent')
    await session.dispose()
  })

  it('会话级隐藏名单（denyTools）：仅对已注册名 restrict（未知名进 deny 会被 SDK 拒绝）', async () => {
    h.state.registeredNames = new Set(['read', 'write'])
    const { agentCtx, session } = await openSession({ denyTools: ['read', 'write', 'ghost-tool'] })
    const denied = agentCtx.restrictCalls.flatMap(call => call.deny)
    expect(denied).toContain('read')
    expect(denied).toContain('write')
    expect(denied).not.toContain('ghost-tool')
    await session.dispose()
  })

  it('MCP 工具按绑定清单裁决：通配展开名绑定即可见，未绑定即隐藏', async () => {
    const mcpTool = `${C().mcp.toolNamePrefix}demo__echo`
    h.state.extraRegisteredNames = [C().agents.webToolNames[0], mcpTool]
    // 绑定清单含该 MCP 服务器的通配展开名 → 可见（通配展开由 tool-binding 求交完成，本层只收展开后的名字）
    mockResolveAgentAllowedTools.mockResolvedValueOnce(['read', mcpTool])
    const mcpBound = await openSession()
    const deniedBound = mcpBound.agentCtx.restrictCalls.flatMap(call => call.deny)
    expect(deniedBound).not.toContain(mcpTool)
    // web 族同权：未绑定即隐藏
    expect(deniedBound).toContain(C().agents.webToolNames[0])
    await mcpBound.session.dispose()

    // 绑定清单不含 → 隐藏
    mockResolveAgentAllowedTools.mockResolvedValueOnce(['read'])
    const mcpUnbound = await openSession()
    const deniedUnbound = mcpUnbound.agentCtx.restrictCalls.flatMap(call => call.deny)
    expect(deniedUnbound).toEqual(expect.arrayContaining([mcpTool]))
    await mcpUnbound.session.dispose()
  })

  it('联网基础工具只有 web_search / web_fetch：不再注册平台/视频/天气等冗余检索工具', async () => {
    expect(C().agents.webToolNames).toEqual(['web_search', 'web_fetch'])
    h.state.extraRegisteredNames = [...C().agents.webToolNames]
    mockResolveAgentAllowedTools.mockResolvedValueOnce(['read', ...C().agents.webToolNames])
    const session = await openSession()
    const denied = session.agentCtx.restrictCalls.flatMap(call => call.deny)
    for (const name of C().agents.webToolNames) expect(denied, name).not.toContain(name)
    await session.session.dispose()
  })

  it('未绑定工具与列表域自定义代理的高权限全局工具从模型面隐藏', async () => {
    h.state.extraRegisteredNames = ['unregistered_tool']
    const unknown = await openSession()
    expect(unknown.agentCtx.restrictCalls.flatMap(call => call.deny)).toContain('unregistered_tool')
    await unknown.session.dispose()

    // 自定义代理的绑定取其注册表记录内 tools：默认桩返回只读清单 → 高权限全局工具隐藏，
    // 记录内已列的 list_novels 照常可见
    mockResolveAgentAllowedTools.mockResolvedValueOnce(['read', 'list_novels'])
    const customGlobal = await openSession({
      agentId: 'custom-global',
      scope: { novelId: C().globalAssistant.sessionId, sessionId: 'custom-global-session', taskId: 'custom-global-task', hostSurface: 'novel' },
    })
    const denied = customGlobal.agentCtx.restrictCalls.flatMap(call => call.deny)
    expect(denied).toContain('create_novel')
    expect(denied).toContain('import_novel')
    expect(denied).not.toContain('list_novels')
    await customGlobal.session.dispose()
  })
})

describe('身份桥补边：问答工具门控与孙代理收尾', () => {
  it('父身份隐藏问答工具：子代理同步隐藏 ask_user_question', async () => {
    const { agent, session } = await openSession({ denyTools: ['ask_user_question'] })
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-q', ctx: childCtx, session: { id: 'cq', header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })
    expect(childCtx.restrictCalls).toContainEqual({ deny: ['ask_user_question'] })
    await session.dispose()
  })

  it('孙代理收尾：成功中继 done、失败中继 error；嵌套事件补直接父级键', async () => {
    const { agent, session, events } = await openSession()
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-g', ctx: childCtx, session: { id: 'cg', header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })
    childCtx.fire('subagent/end', {
      id: 'g-1',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: '完成' }],
    })
    childCtx.fire('subagent/end', { id: 'g-2', stopReason: 'aborted' })
    expect(events).toEqual([
      { type: 'sub_session', subTaskId: 'subagent:g-1', agentId: 'novel-writer', phase: 'done', summary: '完成' },
      { type: 'sub_session', subTaskId: 'subagent:g-2', agentId: 'novel-writer', phase: 'error', error: '子会话结束：aborted' },
    ])
    // 孙代理自身事件经子身份上抛：补直接父级 subTaskId（渲染端卡片归属链）
    const nested = h.state.identities.get(child)!.onSubSessionEvent as
      (subTaskId: string, agentId: string, event: Record<string, unknown>) => void
    nested('grand-1', 'novel-writer', { type: 'text_delta', delta: '孙输出' })
    expect(events.at(-1)).toEqual({
      type: 'sub_session', subTaskId: 'grand-1', agentId: 'novel-writer',
      phase: 'delta', delta: '孙输出', parentSubTaskId: 'subagent:child-g',
    })
    await session.dispose()
  })

  it('子会话内部事件转发：建卡/收尾/失败三相位归一为 sub_session', async () => {
    const { agent, session, events } = await openSession()
    const relay = h.state.identities.get(agent)!.onSubSessionEvent as
      (subTaskId: string, agentId: string, event: Record<string, unknown>) => void
    relay('sub-1', 'novel-writer', { type: 'start', depth: 1 })
    relay('sub-1', 'novel-writer', { type: 'done', summary: '完成', depth: 1 })
    relay('sub-1', 'novel-writer', { type: 'error', error: '子会话结束：aborted', depth: 1 })
    expect(events).toEqual([
      { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start', depth: 1 },
      { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'done', summary: '完成', depth: 1 },
      { type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'error', error: '子会话结束：aborted', depth: 1 },
    ])
    await session.dispose()
  })
})

describe('会话门面补边', () => {
  it('持久会话 resume 失败：复用稳定会话 ID 回退新建并留痕', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const core = lastCore()
    core.agents.resume.mockRejectedValueOnce(new Error('日志损坏'))
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
      persistentId: 'inkmind:n1::s1',
    } as Parameters<typeof createDshSession>[0])
    expect(core.agents.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: 'inkmind:n1::s1' }))
    // 回退新建仍复用持久会话 ID：后续轮次可 resume 到同一 id（历史不断）
    expect(lastCreated().opts.sessionId).toBe('inkmind:n1::s1')
    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 持久会话 resume 失败，回退新建会话:', expect.any(Error))
    await session.dispose()
  })

  it('持久会话 resume 成功：不新建会话，并按当前路由调用 agent.model.select 落 model/selection 事件', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const core = lastCore()
    const select = vi.fn()
    core.agents.resume.mockImplementationOnce(async (opts: Record<string, unknown>) => {
      // 借 create 桩构造完整 agent 句柄（ctx/session/setup 身份登记与真实会话形态一致）
      const handle = await core.agents.create({
        sessionId: opts.resumeSessionId,
        meta: { cwd: '/ws/novel' },
        agentOptions: opts.agentOptions,
        setup: opts.setup,
      })
      ;(handle.agent as unknown as { model?: { select: typeof select } }).model = { select }
      return handle
    })
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
      persistentId: 'inkmind:n1::s1-resumed',
    } as Parameters<typeof createDshSession>[0])
    expect(core.agents.resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: 'inkmind:n1::s1-resumed',
    }))
    expect(select).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek',
      model: 'deepseek-chat',
    }))
    await session.dispose()
  })

  it('fork 种子建会话：继承标记回传 isSeeded 与 inheritedEventCount（与持久层 header 成对）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const core = lastCore()
    const seed = [
      { type: 'turn/start', data: {}, seq: 0 },
      { type: 'user/message', data: { id: 'm1' }, seq: 1 },
      // 官方 buildForkSeed 的切点标记（真实种子由它追加，其后才是 forked 收尾）
      { type: 'session/end-seed', data: { inherited: true }, seq: 2 },
      { type: 'turn/end', data: { reason: { kind: 'forked' } }, seq: 3 },
    ] as unknown as NonNullable<Parameters<typeof createDshSession>[0]['seed']>
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
      persistentId: 'inkmind:n1::s1::fork-x',
      seed,
    } as Parameters<typeof createDshSession>[0])
    // 只回传种子、不带 header 标记时，持久层按 unseeded 写日志而种子含 inherited 标记，
    // 下一轮 resume 会被官方以「unseeded Session contains an inherited end-seed marker」拒绝
    expect(core.agents.create).toHaveBeenCalledWith(expect.objectContaining({
      meta: { cwd: '/ws/novel', isSeeded: true },
      inheritedEventCount: 2,
    }))
    expect(core.agents.resume).not.toHaveBeenCalled()
    // 种子前缀里的旧 model/selection 会盖过 agentOptions：必须按当前路由重新 select
    expect(lastCreated().agent.model.select).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek',
      model: 'deepseek-chat',
    }))
    await session.dispose()
  })

  it('空前缀 fork（重置会话）：无继承标记按普通新会话建，不带 isSeeded 与继承长度', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const core = lastCore()
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
      persistentId: 'inkmind:n1::s1::fork-empty',
      seed: [],
    } as Parameters<typeof createDshSession>[0])
    const options = core.agents.create.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(options.meta).toEqual({ cwd: '/ws/novel' })
    expect(options).not.toHaveProperty('inheritedEventCount')
    await session.dispose()
  })

  it('auto 审查路由：逐次读当前绑定；无自有绑定回落默认；两者皆无返回 undefined', async () => {
    const dir = nextDir()
    setBindings({
      defaultModelId: 'prov-default:model-default',
      bindings: [{ agentId: 'novel-writer', modelId: 'prov-writer:model-writer' }],
    })
    expect(await resolveReviewRouteForAgent(dir, 'novel-writer')).toEqual({ provider: 'prov-writer', model: 'model-writer' })
    // 未自选模型的代理回落全局默认（与建会话的回落同源）
    expect(await resolveReviewRouteForAgent(dir, 'novel-general')).toEqual({ provider: 'prov-default', model: 'model-default' })
    // 运行期改绑：下一次审查立刻跟随，不吃引导期快照
    setBindings({ defaultModelId: 'prov-new:model-new', bindings: [] })
    expect(await resolveReviewRouteForAgent(dir, 'novel-writer')).toEqual({ provider: 'prov-new', model: 'model-new' })
    // 代理记录损坏（自定义代理缺 model）时回落默认模型：不让一条坏记录废掉整档审查
    setBindings({ defaultModelId: 'prov-default:model-default', bindings: [] })
    mockFindCustomAgent.mockResolvedValueOnce({})
    expect(await resolveReviewRouteForAgent(dir, 'broken-custom')).toEqual({ provider: 'prov-default', model: 'model-default' })
    // 绑定与默认模型都没有：返回 undefined，审查器 fail-closed 转人工
    setBindings({ defaultModelId: null, bindings: [] })
    expect(await resolveReviewRouteForAgent(dir, 'novel-writer')).toBeUndefined()
  })

  it('runCommand：命令面缺挂拒绝，成功/未知/失败三态回执', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      agentId: 'novel-writer',
      scope: { novelId: 'n1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    } as Parameters<typeof createDshSession>[0])
    await expect(session.runCommand('compact')).rejects.toThrow('命令面未装配（dsh-commands 未挂载）')

    const execute = vi.fn(async (_agent: unknown, line: string): Promise<{ result: { kind: string; text?: string } } | undefined> => ({ result: { kind: 'success', text: `已执行 ${line}` } }))
    ctx.services.set('commands', { execute })
    await expect(session.runCommand('compact', '  now  ')).resolves.toEqual({ success: true, output: '已执行 /compact now' })
    expect(execute).toHaveBeenCalledWith(expect.anything(), '/compact now', [], expect.anything())

    execute.mockResolvedValueOnce(undefined)
    await expect(session.runCommand('ghost')).resolves.toEqual({ success: false, error: '未知命令 /ghost' })
    execute.mockResolvedValueOnce({ result: { kind: 'error', text: '无可压缩历史' } })
    await expect(session.runCommand('compact')).resolves.toEqual({ success: false, error: '无可压缩历史' })
    execute.mockResolvedValueOnce({ result: { kind: 'error' } })
    await expect(session.runCommand('compact')).resolves.toEqual({ success: false, error: '命令 /compact 执行失败' })
    execute.mockResolvedValueOnce({ result: { kind: 'success' } })
    await expect(session.runCommand('compact')).resolves.toEqual({ success: true })
    await session.dispose()
  })

  it('sessionSeq / flush：序号透传；会话存储未实现 flush 时跳过，实现后按会话冲刷', async () => {
    const { session, agent } = await openSession()
    agent.session.seq = 9
    expect(session.sessionSeq()).toBe(9)

    // 测试替身的 core.sessions 未必实现 flush：缺失即安全跳过
    await expect(session.flush()).resolves.toBeUndefined()
    const flushStore = vi.fn(async () => {})
    ;(lastCore().sessions as Record<string, unknown>).flush = flushStore
    await session.flush()
    expect(flushStore).toHaveBeenCalledWith(agent.session)
    await session.dispose()
  })

  it('dispose：会话落盘失败（flush 拒绝）只留痕并继续销毁', async () => {
    const { session, handle } = await openSession()
    ;(lastCore().sessions as Record<string, unknown>).flush = vi.fn(async () => { throw new Error('落盘失败') })

    await session.dispose()

    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('会话落盘失败（销毁继续，尾段日志可能缺失）'))
    expect(handle.dispose).toHaveBeenCalledTimes(1)
  })

  it('forkSeedThrough：越界边界拒绝（负数/非整数/不小于当前长度），合法边界按偏移截取官方种子', async () => {
    const { session, agent } = await openSession()
    agent.session.seq = 3
    h.state.snapshot = [
      { type: 'user/message', data: { id: 'm1' }, seq: 1 },
      { type: 'assistant/message', data: {}, seq: 2 },
    ]

    expect(() => session.forkSeedThrough(-1)).toThrow('回退边界无效：-1（当前会话长度 3）')
    expect(() => session.forkSeedThrough(1.5)).toThrow('回退边界无效：1.5（当前会话长度 3）')
    expect(() => session.forkSeedThrough(3)).toThrow('回退边界无效：3（当前会话长度 3）')

    // 合法边界：snapshotEvents(0, boundary + 1) 截取到边界为止，SessionSeq(boundary) 进入官方 buildForkSeed
    expect(session.forkSeedThrough(2)).toEqual([
      { type: 'user/message', data: { id: 'm1' }, seq: 1, forkedAt: 2 },
      { type: 'assistant/message', data: {}, seq: 2, forkedAt: 2 },
    ])
    expect(agent.session.snapshotEvents).toHaveBeenCalledWith(0, 3)
    await session.dispose()
  })

  it('snapshotPrefix：导出 [0, boundary] 原始前缀（无 fork 收尾标记）；越界拒绝', async () => {
    const { session, agent } = await openSession()
    agent.session.seq = 3
    h.state.snapshot = [
      { type: 'user/message', data: { id: 'm1' }, seq: 1 },
      { type: 'assistant/message', data: {}, seq: 2 },
    ]
    expect(() => session.snapshotPrefix(-1)).toThrow('回退边界无效：-1（当前会话长度 3）')
    expect(() => session.snapshotPrefix(3)).toThrow('回退边界无效：3（当前会话长度 3）')
    expect(session.snapshotPrefix(2)).toEqual([
      { type: 'user/message', data: { id: 'm1' }, seq: 1 },
      { type: 'assistant/message', data: {}, seq: 2 },
    ])
    // 与 forkSeedThrough 的差别：前缀不带 forkedAt 收尾标记（二次回退据它重建种子）
    expect(session.forkSeedThrough(2).every(event => 'forkedAt' in event)).toBe(true)
    await session.dispose()
  })

  it('buildForkSeedFrom / anchorSeqInEvents：任意前缀重建种子与消息锚点定位', async () => {
    const events = [
      { type: 'user/message', data: { id: 'm1' }, seq: 1 },
      { type: 'assistant/message', data: {}, seq: 2 },
      { type: 'turn/end', data: {}, seq: 3 },
    ] as unknown as Parameters<typeof buildForkSeedFrom>[0]
    await expect(buildForkSeedFrom(events, -1)).rejects.toThrow('回退边界无效')
    await expect(buildForkSeedFrom(events, 3)).rejects.toThrow('回退边界无效')
    const seed = await buildForkSeedFrom(events, 2)
    // 桩的 buildForkSeed 恒等透传 + 按边界标注：长度即前缀长度，且逐条带 forkedAt
    expect(seed).toHaveLength(3)
    expect(seed.every(event => (event as { forkedAt?: number }).forkedAt === 2)).toBe(true)
    expect(anchorSeqInEvents(events, 'm1')).toBe(1)
    expect(anchorSeqInEvents(events, 'ghost')).toBeUndefined()
  })

  it('inheritedCutOfSeed：取最后一个 inherited 标记，普通 end-seed 与空种子不构成继承切点', () => {
    expect(inheritedCutOfSeed([])).toBeUndefined()
    expect(inheritedCutOfSeed([
      { type: 'session/end-seed', data: {}, seq: 1 },
    ] as unknown as Parameters<typeof inheritedCutOfSeed>[0])).toBeUndefined()
    // 链式回退：前缀里带祖先 fork 的旧标记，当前切点必须是新追加的那个（不能取第一个）
    expect(inheritedCutOfSeed([
      { type: 'session/end-seed', data: { inherited: true }, seq: 1 },
      { type: 'user/message', data: { id: 'm1' }, seq: 2 },
      { type: 'session/end-seed', data: { inherited: true }, seq: 3 },
      { type: 'turn/end', data: { reason: { kind: 'forked' } }, seq: 4 },
    ] as unknown as Parameters<typeof inheritedCutOfSeed>[0])).toBe(2)
  })

  it('anchorSeqOfUserMessage：按 dsh 消息标识定位用户消息日志序号，未命中返回 undefined', async () => {
    const { session, agent } = await openSession()
    h.state.snapshot = [
      { type: 'turn/start', data: {}, seq: 0 },
      { type: 'user/message', data: { id: 'm1' }, seq: 5 },
      { type: 'user/message', data: { id: 'm2' }, seq: 7 },
    ]

    expect(session.anchorSeqOfUserMessage('m1')).toBe(5)
    expect(session.anchorSeqOfUserMessage('m2')).toBe(7)
    expect(session.anchorSeqOfUserMessage('ghost')).toBeUndefined()
    expect(agent.session.snapshotEvents).toHaveBeenCalled()
    await session.dispose()
  })
})

describe('持久会话产物清理', () => {
  it('产物清理：定位到的会话目录整目录删除', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    const root = await mkdtemp(join(tmpdir(), 'inkmind-prune-'))
    const sessionDir = join(root, 'sess-1')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'log.jsonl'), 'x', 'utf-8')
    const resolveCurrentLog = vi.fn(async () => join(sessionDir, 'log.jsonl'))
    ctx.services.set('sessionPersistence', { resolveCurrentLog })
    await prunePersistedSession('inkmind:n1::s1', '/ws/novel')
    expect(resolveCurrentLog).toHaveBeenCalledWith('inkmind:n1::s1')
    await expect(stat(sessionDir)).rejects.toThrow()
    await rm(root, { recursive: true, force: true })
  })

  it('产物定位失败与删除失败：降级留痕不抛（清理语义非会话前置条件）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.services.set('sessionPersistence', {
      resolveCurrentLog: vi.fn(async () => { throw new Error('后端不可用') }),
    })
    await expect(prunePersistedSession('inkmind:n1::s1', '/ws/novel')).resolves.toBeUndefined()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('持久会话产物定位失败'), expect.any(Error))

    ctx.services.set('sessionPersistence', { resolveCurrentLog: vi.fn(async () => '\u0000bad/log.jsonl') })
    await expect(prunePersistedSession('inkmind:n1::s1', '/ws/novel')).resolves.toBeUndefined()
    expect(logSpies.warn).toHaveBeenCalledWith(expect.stringContaining('持久会话产物删除失败'), expect.anything())
  })

  it('运行时引导在途失败：产物清理安全降级（不抛）', async () => {
    const constants = structuredClone(originalConstants) as AppConstants
    constants.dsh.coreReadyTimeoutMs = 150
    setAppConstants(constants)
    h.state.deferBridge = true
    const dir = nextDir()
    const bootstrapping = getDshRuntime(dir)
    // 等首次引导把 runtimePromise 置位后再清理：覆盖在途引导最终失败的 await/catch 路径
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(prunePersistedSession('inkmind:n1::s1', '/ws/novel')).resolves.toBeUndefined()
    await expect(bootstrapping).rejects.toThrow()
  })

  it('运行时未引导：按磁盘编码目录直定位删除产物（重启后删除历史不 no-op）', async () => {
    await releaseDshRuntimeForWorkspaceChange()
    const agentDir = nextDir()
    const sessionDir = join(agentDir, C().paths.sessionsDir, '--project--', 'inkmind~003An1~003A~003As1')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session-v4.jsonl.zstd'), 'x', 'utf-8')
    const sibling = join(agentDir, C().paths.sessionsDir, '--project--', 'other-session')
    await mkdir(sibling, { recursive: true })
    await writeFile(join(agentDir, C().paths.sessionsDir, 'stray-file'), 'x', 'utf-8')
    await prunePersistedSession('inkmind:n1::s1', join(lastDirRoot, 'novel'))
    expect(existsSync(sessionDir)).toBe(false)
    expect(existsSync(sibling)).toBe(true)
    // 空 id 与不存在产物均为安全 no-op；特殊目录段（./..）编码分支同样安全
    await expect(prunePersistedSession('', join(lastDirRoot, 'novel'))).resolves.toBeUndefined()
    await expect(prunePersistedSession('.', join(lastDirRoot, 'novel'))).resolves.toBeUndefined()
    await expect(prunePersistedSession('..', join(lastDirRoot, 'novel'))).resolves.toBeUndefined()
    await expect(prunePersistedSession('inkmind:n1::missing', join(lastDirRoot, 'novel'))).resolves.toBeUndefined()
  })

  it('运行时未引导：磁盘定位故障只留痕不抛（清理非前置条件）', async () => {
    await releaseDshRuntimeForWorkspaceChange()
    const agentDir = nextDir()
    const sessionsPath = join(agentDir, C().paths.sessionsDir)
    await mkdir(agentDir, { recursive: true })
    await writeFile(sessionsPath, '不是目录', 'utf-8')
    const warnBefore = logSpies.warn.mock.calls.length
    await expect(prunePersistedSession('inkmind:n1::s1', join(lastDirRoot, 'novel'))).resolves.toBeUndefined()
    expect(logSpies.warn.mock.calls.slice(warnBefore).some(call =>
      String(call[0]).includes('持久会话产物定位失败'))).toBe(true)
  })
})

describe('用量补边', () => {
  it('用量记账失败仅留痕，不阻断会话事件流', async () => {
    const { agent, agentCtx, session } = await openSession()
    vi.mocked(appendUsage).mockRejectedValueOnce(new Error('台账写入失败'))
    fireSessionEvent(agentCtx, agent.session, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 }, turn: 1, step: 1 },
    })
    await vi.waitFor(() => {
      expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 用量记录失败:', expect.any(Error))
    })
    await session.dispose()
  })

  it('自定义代理记录读取失败：绑定解析按未命中降级（回默认模型门）', async () => {
    setBindings({ defaultModelId: null, bindings: [] })
    mockFindCustomAgent.mockRejectedValueOnce(new Error('记录损坏'))
    const dir = nextDir()
    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel', agentId: 'custom-x' }))
      .rejects.toThrow('当前代理未绑定模型，请在设置中配置模型绑定')
  })
})

// ============================================================
// 门禁补边：provider 拆除失败留痕、子代理身份桥的契约文本、无身份会话的 denyTools 合流、
// 会话门面 enqueue（官方 inbox next-turn 边界）、章节字数区间读取失败降级
// ============================================================
describe('provider 挂载失败的拆除容错', () => {
  it('新层 update 失败且该层拆除自身也失败：原错误透出、拆除失败被吞并留痕', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(1)
    // 新层配置校验失败（update 拒绝）；同一层新建 fiber 的 dispose 再抛错，回滚拆除故障不得掩盖原错误
    // （桩按「标记后新建的 fiber」绑定，只影响本轮新层，热重载入口对旧层的拆除照常成功）
    h.state.pluginUpdateRejects.set('dsh-llm-pi-ai', new Error('profile 配置校验失败'))
    h.state.pluginDisposeRejects.add('dsh-llm-pi-ai')
    setModels([providerEntry({ name: '深度求索二' })])

    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('profile 配置校验失败')

    // 拆除失败被吞：对外仍是原始的挂载失败原因（回滚拆除故障不得改口径）
    expect(piAiMounts()[1].fiber.dispose).toHaveBeenCalled()
    h.state.pluginDisposeRejects.clear()
    h.state.pluginUpdateRejects.delete('dsh-llm-pi-ai')
    await s1.dispose()
  })

  it('热重载半挂载回滚：新挂的 deepseek 层拆除自身失败时按吞错处理，指纹不提交', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    // 第二轮：deepseek-native 条目 + 常规条目并存 → deepseek 层先挂成功、pi-ai 层后挂失败
    h.state.pluginUpdateRejects.set('dsh-llm-pi-ai', new Error('profile 配置校验失败'))
    h.state.pluginDisposeRejects.add('dsh-llm-deepseek')
    setModels([
      providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生', api: 'deepseek-native' }),
      providerEntry({ name: '深度求索二' }),
    ])

    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('profile 配置校验失败')

    // 半挂载回滚：新挂的 deepseek 层被拆除（拆除自身失败被吞），原错误照常透出
    const deepseekMounts = mountsOf('dsh-llm-deepseek')
    expect(deepseekMounts.length).toBeGreaterThanOrEqual(1)
    expect(deepseekMounts[deepseekMounts.length - 1].fiber.dispose).toHaveBeenCalled()
    // 指纹未提交：解除拒绝后同配置可完整重放
    h.state.pluginDisposeRejects.clear()
    h.state.pluginUpdateRejects.delete('dsh-llm-pi-ai')
    const s2 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(s2).toBeTruthy()
    await s1.dispose(); await s2.dispose()
  })

  it('半挂载回滚只拆已挂成的层：失败层由 mountProviderReady 自身回滚（不重复拆除），失败代次按 fingerprint 留痕', async () => {
    const dir = nextDir()
    const s1 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    // 第二轮 deepseek 层先挂成功、pi-ai 层 update 拒绝 → catch 段能拆的只有 deepseek 那一层；
    // pi-ai 层的 fiber 从未完成赋值，拆除已在 mountProviderReady 自身的回滚里做过一次
    h.state.pluginUpdateRejects.set('dsh-llm-pi-ai', new Error('profile 配置校验失败'))
    setModels([
      providerEntry({ id: 'deepseek-official', name: 'DeepSeek 原生', api: 'deepseek-native' }),
      providerEntry({ name: '深度求索二' }),
    ])

    await expect(createDshSession({ agentDir: dir, cwd: '/ws/novel' })).rejects.toThrow('profile 配置校验失败')

    // 已挂成的 deepseek 层被回滚拆除
    const deepseekMounts = mountsOf('dsh-llm-deepseek')
    expect(deepseekMounts).toHaveLength(1)
    expect(deepseekMounts[0].fiber.dispose).toHaveBeenCalled()
    // 失败的 pi-ai 层只被拆一次（mountProviderReady 的自回滚），不得二次拆除
    const piAi = piAiMounts()
    expect(piAi).toHaveLength(2)
    expect(piAi[1].fiber.dispose).toHaveBeenCalledTimes(1)
    // 半挂载失败按原错误留痕：运维凭 fingerprint 定位失败配置代次，错误堆栈随条目带出
    const failures = mockWriteLog.mock.calls.filter(call => String(call[2]).includes('provider 热挂载失败'))
    expect(failures).toHaveLength(1)
    expect(failures[0][0]).toBe('error')
    expect(failures[0][1]).toBe('agent')
    expect(String(failures[0][2])).toMatch(/^\[dsh-runtime] provider 热挂载失败 fingerprint=\S+: /)
    expect(String(failures[0][2])).toContain('profile 配置校验失败')
    // 指纹未提交：解除拒绝后同配置完整重放（不会命中早退跳过）
    h.state.pluginUpdateRejects.delete('dsh-llm-pi-ai')
    const s2 = await createDshSession({ agentDir: dir, cwd: '/ws/novel' })
    expect(piAiMounts()).toHaveLength(3)
    await s1.dispose(); await s2.dispose()
  })
})

describe('官方 persona 挂载（顶层会话与子代理同口径）', () => {
  it('父身份带 persona：顶层会话与子代理都挂同一份 persona 配置到各自作用域', async () => {
    const persona = { prefix: '父代理身份契约正文', suffix: '父代理收尾补充', complete: true, includeRuntimeContext: false }
    const { agent, agentCtx, session } = await openSession({ persona })
    // 顶层会话装配期：persona 经官方 dsh-persona 行挂到本会话作用域（四字段逐项透传）
    expect(agentCtx.personaCalls).toEqual([
      { plugin: expect.objectContaining({ name: 'dsh-persona' }), config: persona },
    ])

    // 子代理：agent/created 是同步回调（不能再读配置），父 persona 配置直接复用挂到子会话作用域
    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-contract', ctx: childCtx, session: { id: 'cc', header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })

    expect(childCtx.personaCalls).toEqual([
      { plugin: expect.objectContaining({ name: 'dsh-persona' }), config: persona },
    ])
    await session.dispose()
  })

  it('无 persona 的会话不挂官方行（缺省即缺省，不产生空段挂载）', async () => {
    const { agent, agentCtx, session } = await openSession()
    expect(agentCtx.personaCalls).toEqual([])

    const ctx = h.state.contexts[h.state.contexts.length - 1]
    ctx.agents.get.mockReturnValue(agent)
    const childCtx = h.makeAgentCtx()
    const child = { id: 'child-nop', ctx: childCtx, session: { id: 'cn', header: { parentSession: agent.session.id } } }
    ctx.emit('agent/created', { agent: child })

    expect(childCtx.personaCalls).toEqual([])
    await session.dispose()
  })
})

describe('无身份会话的 denyTools 合流', () => {
  it('toolsHidden + denyTools 与已注册名取交集去重（未注册名不进入隐藏清单）', async () => {
    const dir = nextDir()
    const session = await createDshSession({
      agentDir: dir,
      cwd: '/ws/novel',
      toolsHidden: true,
      denyTools: ['read', '未登记工具名'],
    } as Parameters<typeof createDshSession>[0])
    const { agentCtx } = lastCreated()

    // 无身份注册：隐藏清单只由会话级 toolsHidden + denyTools 与已注册名求交集
    expect(mockSetAgentIdentity).not.toHaveBeenCalled()
    const denied = agentCtx.restrictCalls.at(-1)?.deny ?? []
    expect(denied).toContain('read')
    expect(denied).not.toContain('未登记工具名')
    // 合流后的去重结果不得出现同名重复项
    expect(new Set(denied).size).toBe(denied.length)
    await session.dispose()
  })
})

describe('会话门面待送达投递（steer/followup/removePending/pending）', () => {
  it('steer 走官方 next-step 追加一条 user 消息（插话），返回 dsh 消息标识', async () => {
    const { agent, session } = await openSession()
    const before = agent.steer.mock.calls.length

    const id = session.steer('运行中纠偏')

    expect(agent.steer).toHaveBeenCalledTimes(before + 1)
    expect(id).toMatch(/^dsh-msg-/)
    // dsh-llm 桩的 createUserMessage 只做包封：断言入参载荷（user 通道 + 单段文本）
    const message = agent.steer.mock.calls.at(-1)![0] as { kind: string; id: string; input: { content: Array<{ type: string; text: string }>; source: { kind: string } } }
    expect(message.kind).toBe('user-message')
    expect(message.id).toBe(id)
    expect(message.input.source).toEqual({ kind: 'user' })
    expect(message.input.content).toEqual([{ type: 'text', text: '运行中纠偏' }])
    await session.dispose()
  })

  it('followup 走官方 next-turn 追加一条 user 消息（排队）', async () => {
    const { agent, session } = await openSession()
    const before = agent.followup.mock.calls.length

    const id = session.followup('当前轮结束后再发')

    expect(agent.followup).toHaveBeenCalledTimes(before + 1)
    const message = agent.followup.mock.calls.at(-1)![0] as { id: string; input: { content: Array<{ type: string; text: string }> } }
    expect(message.id).toBe(id)
    expect(message.input.content).toEqual([{ type: 'text', text: '当前轮结束后再发' }])
    await session.dispose()
  })

  it('removePending 按标识移除未送达消息；pending 汇总两边界待送达文本', async () => {
    const { agent, session } = await openSession()
    const steerId = session.steer('插话正文')
    const followupId = session.followup('排队正文')
    // inbox 桩：真实实现由官方 splice 维护两列表，此处直接置位断言对账口径
    agent.inbox.nextStep.push({ id: steerId, content: [{ type: 'text', text: '插话正文' }] })
    agent.inbox.nextTurn.push({ id: followupId, content: [{ type: 'text', text: '排队正文' }] })

    expect(session.pending()).toEqual({
      nextStep: [{ id: steerId, text: '插话正文' }],
      nextTurn: [{ id: followupId, text: '排队正文' }],
    })
    expect(session.removePending(steerId)).toBe(true)
    expect(agent.inbox.remove).toHaveBeenCalledWith(steerId)
    // 未知标识（未投递/已认领）：不移除也不误报成功
    expect(session.removePending('dsh-msg-unknown')).toBe(false)
    await session.dispose()
  })

  it('inbox 认领事件经会话订阅转发为 pending_claimed（带消息标识与轮次）', async () => {
    const { session } = await openSession()
    const { agentCtx } = lastCreated()
    const events: Array<{ type: string; messageId?: string; turn?: number }> = []
    session.subscribe(event => events.push(event as { type: string }))

    agentCtx.fire('agent/inbox/claimed', { message: { id: 'dsh-msg-9' }, turn: 3 })

    expect(events).toContainEqual({ type: 'pending_claimed', messageId: 'dsh-msg-9', turn: 3 })
    await session.dispose()
  })
})

describe('章节字数政策不再读设置（零变量）', () => {
  it('装配期不读写作参数：注入静态政策文本，区间由 count_words 等具体工具在调用时读取', async () => {
    mockResolveAgentAllowedTools.mockResolvedValue(['read', 'write', 'count_words'])

    const { agentCtx, session } = await openSession()

    expect(mockGetChapterWordsSetting).not.toHaveBeenCalled()
    expect(mockBuildWordCountPolicy).toHaveBeenCalledWith(null)
    expect(mockInjectWordCountPolicy).toHaveBeenCalledWith(agentCtx.systemPrompt, mockBuildWordCountPolicy.mock.results[0]?.value)
    await session.dispose()
  })
})

describe('免密搜索覆盖段读取失败降级', () => {
  it('settings.yaml 读不到：按出厂值挂载免密后端并留痕（联网栈常驻，不因可选配置掀翻引导）', async () => {
    mockReadFreeSearchSettings.mockRejectedValueOnce(new Error('settings.yaml 读取失败'))

    const dir = nextDir()
    await expect(getDshRuntime(dir)).resolves.toBeTruthy()

    expect(mockWriteLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('免密搜索覆盖段读取失败'))
    // 降级姿态：出厂引擎/市场/语言照常挂载，联网工具本身可用
    const factory = C().websearch.freeSearch
    expect(mountsOf('web-search-free')[0].config).toEqual({
      provider: factory.engine,
      bingMarket: factory.bingMarket,
      lang: factory.lang,
      id: factory.providerId,
    })
  })
})

describe('本次运行的注册工具目录', () => {
  it('引导完成后 runtimeToolSchemas 给出注册名与描述（设置页工具目录的展示面）', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    const schemas = runtimeToolSchemas()
    expect(schemas.length).toBeGreaterThan(0)
    expect(schemas.map(item => item.name)).toEqual(runtimeToolNames())
    for (const item of schemas) expect(typeof item.name).toBe('string')
  })

  it('工具服务缺失或缺少 schemas（畸形桩）：runtimeToolNames/Schemas 按零工具处理', async () => {
    const dir = nextDir()
    await describeEffectiveModel(dir)
    h.state.toolsStub = {}
    expect(runtimeToolNames()).toEqual([])
    expect(runtimeToolSchemas()).toEqual([])
  })
})

describe('工具绑定解析失败', () => {
  it('绑定表解析抛错：按零工具处理并留痕（不放行全集，模型看不到任何工具）', async () => {
    mockResolveAgentAllowedTools.mockRejectedValueOnce(new Error('绑定表损坏'))

    const { agent, session } = await openSession()

    expect(logSpies.warn).toHaveBeenCalledWith('[dsh-runtime] 工具绑定解析失败，按零工具处理:', expect.any(Error))
    const identity = vi.mocked(mockSetAgentIdentity).mock.calls.at(-1)![1] as { allowedTools: string[] }
    expect(identity.allowedTools).toEqual([])
    expect(agent.session.id).toBeTruthy()
    await session.dispose()
  })
})

// ============================================================
// 官方 workflow 编排栈与 dsh 插件目录（引导期挂载分支）
// ============================================================
describe('Electron 子进程环境', () => {
  it('引导期不常驻 ELECTRON_RUN_AS_NODE：只在 spawn 窗口内提供，不污染 Electron 自己的 utility 子进程', async () => {
    standardEnv()
    const versions = process.versions as unknown as Record<string, string | undefined>
    const before = versions.electron
    versions.electron = '44.0.0'
    try {
      delete process.env.ELECTRON_RUN_AS_NODE
      await getDshRuntime(nextDir())
      // 常驻会让 Chromium 之后惰性拉起的打印合成器继承该变量并以 exit 9 崩溃（printToPDF 永不返回）；
      // runner 所需的 Node 语义由 ElectronSubprocessRuntime.spawn 的同步窗口提供（见 electron-subprocess-runtime 单测）
      expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    } finally {
      if (before === undefined) delete versions.electron
      else versions.electron = before
      delete process.env.ELECTRON_RUN_AS_NODE
    }
  })

})

describe('workflow 编排栈与插件目录', () => {
  it('未解析到 Node 可执行文件：整栈跳过并留痕（其余能力不受影响）', async () => {
    standardEnv()
    mockResolveNodeExecutable.mockReturnValue(null)
    const dir = nextDir()
    await getDshRuntime(dir)
    // 引擎栈与模型侧工具整体缺席；沙箱**策略服务**仍常驻（它与引擎无关，承载权限模式的沙箱轴）
    for (const name of ['dsh-sandbox-local', 'dsh-ptc-runtime-node', 'dsh-workflow-ptc', 'dsh-tool-workflow']) {
      expect(mountsOf(name), name).toHaveLength(0)
    }
    expect(mountsOf('dsh-sandbox-policy'), 'dsh-sandbox-policy').toHaveLength(1)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('workflow_stack_skipped'))
    // 对话运行的其余挂载不受影响
    expect(mountsOf('inkmind-bridge').length).toBeGreaterThan(0)
  })

  it('Node 可用：引擎栈与模型侧工具整栈挂载（可见性交给代理工具绑定表）', async () => {
    standardEnv()
    // 打包态必须把 asar 外的真实 process.js 交给 PTC 子进程（Node 读不到 asar 内文件）
    const bootstrap = 'C:/app/resources/app.asar.unpacked/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js'
    mockResolvePtcBootstrapPath.mockReturnValue(bootstrap)
    const dir = nextDir()
    await getDshRuntime(dir)
    for (const name of ['dsh-sandbox-policy', 'dsh-sandbox-local', 'dsh-ptc-runtime-node', 'dsh-workflow-ptc', 'dsh-tool-workflow']) {
      expect(mountsOf(name), name).toHaveLength(1)
    }
    expect(mountsOf('dsh-ptc-runtime-node')[0]?.config).toMatchObject({ bootstrapPath: bootstrap })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'agent', expect.stringContaining('workflow_tool_mounted'))
  })

  it('插件目录：好插件挂载；坏插件只跳过并留痕（不废整栈）', async () => {
    standardEnv()
    pluginLoaderGate.plugins = [
      { name: 'good-plugin', plugin: { name: 'good-plugin' } },
      { name: 'bad-plugin', plugin: { get name(): string { throw new Error('坏插件入口') } } },
    ]
    await getDshRuntime(nextDir())
    expect(mountsOf('good-plugin')).toHaveLength(1)
    expect(mountsOf('bad-plugin')).toHaveLength(0)
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'agent', expect.stringContaining('插件挂载失败'))
  })

  it('插件集合指纹变化：getDshRuntime 重引导；rebuildRuntimeForPlugins 强制重建', async () => {
    standardEnv()
    pluginLoaderGate.fingerprint = 'fp-1'
    const dir = nextDir()
    await getDshRuntime(dir)
    const bootsAfterFirst = h.state.contexts.length
    // 同指纹：命中缓存，不重建
    await getDshRuntime(dir)
    expect(h.state.contexts.length).toBe(bootsAfterFirst)
    // 指纹变化：丢弃旧运行时重建
    pluginLoaderGate.fingerprint = 'fp-2'
    await getDshRuntime(dir)
    expect(h.state.contexts.length).toBeGreaterThan(bootsAfterFirst)
    // 显式重建入口（插件目录变更监听调用）
    const before = h.state.contexts.length
    await rebuildRuntimeForPlugins()
    expect(h.state.contexts.length).toBeGreaterThan(before)
  })

  it('已驻留运行时的重引导失败：向调用方如实拒绝，不返回 null', async () => {
    standardEnv()
    pluginLoaderGate.fingerprint = 'fp-1'
    const dir = nextDir()
    await getDshRuntime(dir)
    pluginLoaderGate.fingerprint = 'fp-2'
    mockHarnessBoot.boot.mockRejectedValueOnce(new Error('重引导失败'))
    await expect(getDshRuntime(dir)).rejects.toThrow('重引导失败')
  })

  it('插件监听与 getDshRuntime 同指纹并发：只引导一棵树（不重复 boots）', async () => {
    standardEnv()
    pluginLoaderGate.fingerprint = 'fp-rebuild-storm'
    h.state.deferBridge = true
    const dir = nextDir()
    const pending = getDshRuntime(dir)
    await vi.waitFor(() => expect(h.state.pendingBridge).toHaveLength(1))
    // 监听入口看到同一在途指纹：必须复用在途树，不得再起第二棵
    const rebuild = rebuildRuntimeForPlugins()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(h.state.contexts).toHaveLength(1)
    h.state.pendingBridge[0](h.makeCore())
    const runtime = await pending
    await rebuild
    expect(h.state.contexts).toHaveLength(1)
    await runtime.dispose()
  })

  it('插件变更后的强制重建失败只留痕（下一次会话走常规引导）', async () => {
    standardEnv()
    const dir = nextDir()
    await getDshRuntime(dir)
    mockHarnessBoot.boot.mockRejectedValueOnce(new Error('引导失败'))
    await expect(rebuildRuntimeForPlugins()).resolves.toBeUndefined()
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'agent', expect.stringContaining('插件变更后运行时重建失败'))
  })

  it('插件指纹读取失败：按空指纹继续引导；已驻留运行时读失败保持原实例', async () => {
    standardEnv()
    pluginLoaderGate.failFingerprint = true
    const dir = nextDir()
    const runtime = await getDshRuntime(dir)
    expect(runtime).toBeTruthy()
    // 第二次：指纹读取仍失败 → catch 分支返回缓存实例（不因目录读取故障丢弃可用运行时）
    const again = await getDshRuntime(dir)
    expect(again).toBe(runtime)
  })

  it('workflow 栈挂载失败：只留痕降级（对话等其余能力照常）', async () => {
    standardEnv()
    workflowStackGate.failMount = true
    try {
      await getDshRuntime(nextDir())
      expect(mockWriteLog).toHaveBeenCalledWith('error', 'agent', expect.stringContaining('workflow 编排栈挂载失败'))
      expect(mountsOf('inkmind-bridge').length).toBeGreaterThan(0)
      expect(mountsOf('dsh-ptc-runtime-node')).toHaveLength(0)
    } finally {
      workflowStackGate.failMount = false
    }
  })
})

describe('testModelConnection（设置页测试连接）', () => {
  it('成功：按模型路由发最小请求并返回文本；同指纹不重复重挂', async () => {
    standardEnv()
    const dir = nextDir()
    h.state.streamChunks = [
      { type: 'text-delta', index: 0, text: 'pong' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    await getDshRuntime(dir)
    const core = lastCore()

    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).resolves.toBe('pong')
    expect(core.llm.stream).toHaveBeenCalledTimes(1)
    expect(core.llm.stream).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek',
      model: 'deepseek-chat',
      maxTokens: C().settings.modelTest.maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: C().settings.modelTest.prompt }] }],
    }))
  })

  it('磁盘模型集变更：先热重挂再测试（不拿旧挂载层误报失败）', async () => {
    standardEnv()
    const dir = nextDir()
    await getDshRuntime(dir)
    setModels([providerEntry({ models: [{ id: 'deepseek-chat' }, { id: 'second-model' }] })])
    h.state.streamChunks = [{ type: 'finish', reason: { kind: 'stop' } }]
    const before = h.state.mounts.length

    await expect(testModelConnection(dir, 'deepseek', 'deepseek:second-model')).resolves.toBe('')
    expect(h.state.mounts.length).toBeGreaterThan(before)
  })

  it('供应商不存在 / 已停用 / 模型不存在 / 空模型 ID：中文拒绝', async () => {
    standardEnv()
    const dir = nextDir()
    await expect(testModelConnection(dir, 'ghost', 'ghost:m')).rejects.toThrow('供应商不存在')

    setModels([providerEntry({ enabled: false })])
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow('供应商已停用')

    setModels([providerEntry()])
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:ghost')).rejects.toThrow('未在供应商 deepseek 的模型列表中配置')
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:')).rejects.toThrow('模型 ID 无效')
  })

  it('失败 finish（error/aborted）转中文原因，不吞模型错误', async () => {
    standardEnv()
    const dir = nextDir()
    await getDshRuntime(dir)

    h.state.streamChunks = [{ type: 'finish', reason: { kind: 'error', failure: { message: 'HTTP 401' } } }]
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow('模型测试失败：HTTP 401')

    h.state.streamChunks = [{ type: 'finish', reason: { kind: 'aborted', failure: { message: '' } } }]
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow('模型测试失败：请求被中止')

    h.state.streamChunks = [{ type: 'finish', reason: { kind: 'error', failure: {} } }]
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow('模型测试失败：供应商返回错误')
  })

  it('流创建抛错：超时与普通传输失败分别给中文原因', async () => {
    standardEnv()
    const dir = nextDir()
    await getDshRuntime(dir)

    h.state.streamError = Object.assign(new Error('aborted'), { name: 'TimeoutError' })
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow(`模型测试超时（${C().settings.modelTest.timeoutMs} ms）`)

    h.state.streamError = new Error('socket hang up')
    await expect(testModelConnection(dir, 'deepseek', 'deepseek:deepseek-chat')).rejects.toThrow('模型测试失败：socket hang up')
  })
})
