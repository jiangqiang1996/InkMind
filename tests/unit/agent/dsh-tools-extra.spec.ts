/**
 * dsh-tools 补充覆盖（镜像 src/main/agent/dsh-tools.ts）：
 * - getAgentIdentity / errorMessageOf 的边界分支（路径围栏见 tests/unit/fs/path-fence.spec.ts）；
 * - registerInkMindGlobalTools 注册数量、dispose 链与 permissionDenyReason guard 全分支；
 * - read 的 offset/limit 切片与错误形态；
 * - write 的直写车道（onWrite 回调）、选区拼接、正文改道与写执法链拒绝分支；
 * - run_skill_script 的参数守卫、脚本越界、路径参数围栏与成功路径；
 * - generate_image 的作者名解析、参数映射与错误形态（image-service 按契约以桩替换）。
 * node:fs/promises 以委托包装替换：仅 stat 可注入一次性故障。
 *
 * 权限模型（重构后）：工具可用性只有一条授权面 = 代理的工具绑定清单 identity.allowedTools
 * （绑定表 × 本次运行注册表求交，见 main/agent/tool-binding.ts）；文件可达范围恒为会话 cwd
 * 围栏 + 用户选择票据，没有按代理区分的读/写路径范围，提案车道（propose_file_change）已退役。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock, MockInstance } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { symlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockRunSkillScript, mockFs, mockFsPromises, mockImage, mockWorkspaceRoot } = vi.hoisted(() => ({
  mockRunSkillScript: vi.fn(),
  mockFs: { realpathSync: vi.fn() },
  mockFsPromises: { stat: vi.fn() },
  mockImage: {
    generateImages: vi.fn(),
    hasImageModelConfigured: vi.fn(),
    getEffectiveNovelMeta: vi.fn(),
    emitGeneratedImages: vi.fn(),
  },
  mockWorkspaceRoot: { current: null as string | null },
}))

vi.mock('../../../src/main/agent/skill-script-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/skill-script-runner')>()
  // 保留真实 SkillScriptBoundaryError：dsh-tools 按实例判定把路径参数越权转成 EAGENT_PERM
  return { ...actual, runSkillScript: mockRunSkillScript }
})

// run_skill_script 的绑定门控经 resolveSkillsForAgent 读技能绑定与该代理的工具绑定，
// 工作空间根随用例临时目录切换
vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => mockWorkspaceRoot.current }
})

vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: mockImage.generateImages,
  hasImageModelConfigured: mockImage.hasImageModelConfigured,
  getEffectiveNovelMeta: mockImage.getEffectiveNovelMeta,
  emitGeneratedImages: mockImage.emitGeneratedImages,
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

// 委托包装：默认转发真实实现，测试内用 mockImplementationOnce 注入一次性故障
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  mockFs.realpathSync.mockImplementation(actual.realpathSync as never)
  return { ...actual, default: actual, realpathSync: mockFs.realpathSync }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  mockFsPromises.stat.mockImplementation(actual.stat as never)
  return { ...actual, default: actual, stat: mockFsPromises.stat }
})

import {
  createGenerateImageTool,
  createRunSkillScriptTool,
  getAgentIdentity,
  registerInkMindGlobalTools,
  setAgentIdentity,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { resolveAllowedTools } from '../../../src/main/agent/tool-binding'
import { WorkspaceBoundaryError } from '../../../src/main/fs/path-fence'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

// ---------------------------------------------------------------------------
// 公共脚手架
// ---------------------------------------------------------------------------

const skillTool = createRunSkillScriptTool()
const imageTool = createGenerateImageTool()

/** 默认绑定面：文件工具 + 章节事务 + 技能族 + 图像 + 委派族（guard 逐条判定用） */
const DEFAULT_TOOLS = [
  'read',
  'write',
  'chapter_begin',
  'chapter_append',
  'chapter_commit',
  'chapter_abort',
  'run_skill_script',
  'skill',
  'generate_image',
  'subagent',
  'fork_subagent',
]

let warnSpy: MockInstance
let logSpy: MockInstance

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  mockRunSkillScript.mockReset()
  mockImage.generateImages.mockReset()
  mockImage.hasImageModelConfigured.mockReset().mockResolvedValue(true)
  mockImage.getEffectiveNovelMeta.mockReset().mockResolvedValue({ title: '书名甲', author: '墨客' })
  mockImage.emitGeneratedImages.mockReset()
  mockWorkspaceRoot.current = null
})

afterEach(() => {
  warnSpy.mockRestore()
  logSpy.mockRestore()
  // 清掉可能未消费的一次性故障队列，防止泄漏到后续用例（默认委托实现保留）
  mockFs.realpathSync.mockClear()
  mockFsPromises.stat.mockClear()
})

function makeIdentity(cwd: string, overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: 'n-dsh', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: DEFAULT_TOOLS,
    skillToolsVisible: true,
    ...overrides,
  }
}

/** 注册一个新代理身份并返回其 agent 句柄 */
function bindAgent(cwd: string, overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, makeIdentity(cwd, overrides))
  return agent
}

function execWith(agent: Agent, signal: AbortSignal = new AbortController().signal): ToolRunContext {
  return { agent, signal } as unknown as ToolRunContext
}

/** dsh defineTool 的 SDK 包装器在工具体之前做 schema 校验（非法类型直接 ToolArgsError），
 *  体内 typeof 守卫是校验之外的兜底分支。构造「相位翻转」args：校验相位读到合法值，
 *  工具体首个动作是读 exec.agent（getAgentIdentity）——以该读取为界翻转到非法值 */
function invalidTypeArgs(agent: Agent, valid: Record<string, unknown>, invalid: Record<string, unknown>): { args: Record<string, unknown>; exec: ToolRunContext } {
  const state = { body: false }
  const current = (): Record<string, unknown> => (state.body ? invalid : valid)
  const args = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => current()[key as string],
    has: (_target, key) => key in current(),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_target, key) =>
      key in current() ? { value: current()[key as string], enumerable: true, configurable: true, writable: true } : undefined,
  })
  const exec = {
    get agent() { state.body = true; return agent },
    signal: new AbortController().signal,
  } as unknown as ToolRunContext
  return { args, exec }
}

async function parseError(text: string): Promise<{ code: string; message: string; details?: Record<string, unknown> }> {
  return JSON.parse(text)
}

// ---------------------------------------------------------------------------
// getAgentIdentity / render
// ---------------------------------------------------------------------------

describe('getAgentIdentity 与工具 render', () => {
  it('agent 为 undefined 时返回 undefined（不触碰注册表）', () => {
    expect(getAgentIdentity(undefined)).toBeUndefined()
  })

  it('两个工具的 output.render 都按 SDK 契约把结果包装为 text 块', () => {
    for (const tool of [skillTool, imageTool]) {
      const render = tool.output.render as (args: unknown, value: unknown) => Array<{ type: string; text: string }>
      expect(render({}, '结果文本')).toEqual([{ type: 'text', text: '结果文本' }])
    }
  })
})

// ---------------------------------------------------------------------------
// registerInkMindGlobalTools + permissionDenyReason guard
// ---------------------------------------------------------------------------

describe('registerInkMindGlobalTools 注册与 guard', () => {
  type GuardFn = (exec: Readonly<ToolExecution>) => string | undefined

  function setupRegistration() {
    const registerDisposers: Mock[] = []
    const register = vi.fn(() => {
      const disposer = vi.fn()
      registerDisposers.push(disposer)
      return disposer
    })
    let guardDisposer: Mock | undefined
    let guardFn: GuardFn | undefined
    const guard = vi.fn((fn: GuardFn) => {
      guardFn = fn
      guardDisposer = vi.fn()
      return guardDisposer
    })
    const dispose = registerInkMindGlobalTools({ tools: { register: register as never, guard: guard as never } })
    return {
      register,
      guard,
      registerDisposers,
      getGuardDisposer: () => guardDisposer!,
      guardFn: guardFn!,
      dispose,
    }
  }

  it('注册自研工具 47 个（14 个 dsh-tools + 32 个全局助手 + 1 个改名扫描）；另注册 guard 1 个，dispose 逐一调用', () => {
    const ctx = setupRegistration()
    // 改名车道只向模型注册扫描工具（实际替换由宿主确认 IPC 独占）；系统命令工具由官方
    // shell 插件直注（不占 InkMind 注册位，见 dsh-runtime 的 shell 工具族挂载）
    expect(ctx.register).toHaveBeenCalledTimes(47)
    expect(ctx.guard).toHaveBeenCalledTimes(1)
    expect(ctx.registerDisposers).toHaveLength(47)
    for (const disposer of ctx.registerDisposers) expect(disposer).not.toHaveBeenCalled()
    expect(ctx.getGuardDisposer()).not.toHaveBeenCalled()
    ctx.dispose()
    for (const disposer of ctx.registerDisposers) expect(disposer).toHaveBeenCalledTimes(1)
    expect(ctx.getGuardDisposer()).toHaveBeenCalledTimes(1)
  })

  describe('permissionDenyReason（经 guard 捕获）', () => {
    let guardFn: GuardFn

    beforeEach(() => {
      guardFn = setupRegistration().guardFn
      warnSpy.mockClear()
    })

    /** identity 省略 = 注册默认小说会话身份；传 null = 不注册（匿名代理） */
    function deny(name: string, identity?: (Partial<AgentIdentity> & { cwd?: string }) | null, args: Record<string, unknown> = {}): string | undefined {
      const agent = {} as Agent
      if (identity !== null) {
        setAgentIdentity(agent, makeIdentity(identity?.cwd ?? '/ws', identity ?? {}))
      }
      return guardFn({ name, agent, arguments: args } as unknown as Readonly<ToolExecution>)
    }

    it('未注册身份的代理一律拒绝并留痕日志', () => {
      const reason = deny('read', null)
      expect(reason).toBe('EAGENT_SESSION: 会话未初始化（代理身份未注册），拒绝执行工具 read')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[dsh-tools] 工具调用被 guard 拒绝: tool=read'))
    })

    it('绑定清单含该工具即放行，不含即拒绝（唯一授权面）', () => {
      expect(deny('read')).toBeUndefined()
      expect(deny('read', { allowedTools: ['write'] }))
        .toBe('EAGENT_PERM: 代理 novel-writer 未绑定工具 read')
    })

    it('绑定表 × 注册表求交：指向未注册工具的条目静默失效，MCP 通配按服务器展开', () => {
      const bindings = ['read', 'write', 'mcp__probe__*', '不存在的工具']
      const registered = ['read', 'write', 'mcp__probe__echo', 'mcp__probe__list']
      const allowed = resolveAllowedTools(bindings, registered)
      expect(allowed.sort()).toEqual(['mcp__probe__echo', 'mcp__probe__list', 'read', 'write'])
      // 求交后的清单直接进 guard：命中的通配展开项放行，未注册项对模型根本不存在
      expect(deny('mcp__probe__echo', { allowedTools: allowed })).toBeUndefined()
      expect(deny('mcp__probe__exec', { allowedTools: allowed }))
        .toBe('EAGENT_PERM: 代理 novel-writer 未绑定工具 mcp__probe__exec')
      // 未注册工具名落在同一份清单上时静默失效，不产生「配置里配了但模型看不到」的反向错觉
      expect(resolveAllowedTools(['不存在的工具'], registered)).toEqual([])
    })

    it('write 与正文事务四动词按自身名判定绑定：未绑定即拒，绑定即放行', () => {
      const denied = ['read']
      for (const name of ['write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort']) {
        expect(deny(name, { allowedTools: denied }), name).toBe(`EAGENT_PERM: 代理 novel-writer 未绑定工具 ${name}`)
      }
      const granted = ['write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort']
      for (const name of granted) {
        expect(deny(name, { allowedTools: granted }), name).toBeUndefined()
      }
    })

    it('委派工具族与其它工具同权：绑定即放行（子会话侧收窄由 dsh-runtime 身份桥承担）', () => {
      // 绑定即授权：委派族（subagent / fork_subagent / delegate_task）与其它工具同一把尺
      const allDelegation = [...C().agents.delegationToolNames]
      for (const name of allDelegation) {
        expect(deny(name, { allowedTools: allDelegation }), name).toBeUndefined()
        expect(deny(name, { allowedTools: ['read'] }), name).toBe(`EAGENT_PERM: 代理 novel-writer 未绑定工具 ${name}`)
      }
    })

    it('web 工具族不再有 guard 豁免：逐项按绑定清单判定', () => {
      // 联网搜索无全局总开关（工具栈常驻挂载），能否联网只由绑定清单逐项勾选决定
      const withoutWeb = { allowedTools: ['read'] }
      for (const name of C().agents.webToolNames) {
        expect(deny(name, withoutWeb), name).toBe(`EAGENT_PERM: 代理 novel-writer 未绑定工具 ${name}`)
      }
      const withWeb = { allowedTools: ['read', ...C().agents.webToolNames] }
      for (const name of C().agents.webToolNames) {
        expect(deny(name, withWeb), name).toBeUndefined()
      }
    })

    it('系统命令工具族（官方 shell 栈）逐项按绑定清单判定：本平台名在 allowedTools 即放行', () => {
      // allowedTools 已是「绑定表 × 本平台注册表」求交结果：对侧名不会出现在名单里，
      // guard 按名字单调裁决（与官方工具注册名 pwsh/bash 逐字一致）
      const without = { allowedTools: ['read'] }
      for (const name of C().agents.shellToolNames) {
        expect(deny(name, without), name).toBe(`EAGENT_PERM: 代理 novel-writer 未绑定工具 ${name}`)
      }
      const platformName = process.platform === 'win32' ? 'pwsh' : 'bash'
      expect(deny(platformName, { allowedTools: ['read', platformName] })).toBeUndefined()
    })

    it('MCP 工具不再有独立能力开关：通配展开后的名字按绑定清单判定', () => {
      const off = { allowedTools: ['read'] }
      expect(deny('mcp__probe__echo', off)).toBe('EAGENT_PERM: 代理 novel-writer 未绑定工具 mcp__probe__echo')
      expect(deny('web_search', off)).toBe('EAGENT_PERM: 代理 novel-writer 未绑定工具 web_search')
      const on = { allowedTools: ['mcp__probe__echo'] }
      expect(deny('mcp__probe__echo', on)).toBeUndefined()
    })

    it('会话整体隐藏（toolsHidden）：任何工具一律拒绝，绑定再全也不放行', () => {
      // 纯模型/核验会话：绑定再宽也不得让模型看到工具（官方 spawn 子会话同样继承该裁决）
      for (const name of ['read', 'write', 'subagent', 'generate_image', 'save_draft']) {
        expect(deny(name, { toolsHidden: true })).toBe(`EAGENT_PERM: 当前会话已隐藏全部工具，拒绝执行 ${name}`)
      }
    })

    it('会话级 denyTools 与 setup 汇总名单：逐名拒绝，两者合流去重', () => {
      expect(deny('subagent', { denyTools: ['subagent'] })).toBe('EAGENT_PERM: 当前会话已隐藏工具 subagent')
      expect(deny('fork_subagent', { sessionDeniedTools: ['fork_subagent'] })).toBe('EAGENT_PERM: 当前会话已隐藏工具 fork_subagent')
      // 两份名单都命中同一工具时仍只给一条拒绝
      expect(deny('generate_image', { denyTools: ['generate_image'], sessionDeniedTools: ['generate_image'] }))
        .toBe('EAGENT_PERM: 当前会话已隐藏工具 generate_image')
      // 名单外的工具照常走绑定判定
      expect(deny('read', { denyTools: ['subagent'] })).toBeUndefined()
    })

    it('会话级图像门控（imageToolsVisible=false）：generate_image 在绑定授权之上再被拒', () => {
      // 会话装配期图像模型探测/绑定/隐藏合流后的裁决；绑定含 generate_image 也被会话门覆盖
      expect(deny('generate_image', { imageToolsVisible: false }))
        .toBe('EAGENT_PERM: 当前会话无权使用工具 generate_image')
      expect(deny('generate_image', { imageToolsVisible: true })).toBeUndefined()
    })

    it('会话级问答门控（questionsVisible=false）：ask_user_question 在绑定授权之上再被拒', () => {
      const granted = [...DEFAULT_TOOLS, 'ask_user_question']
      expect(deny('ask_user_question', { allowedTools: granted, questionsVisible: false }))
        .toBe('EAGENT_PERM: 当前会话为非交互运行，无权使用工具 ask_user_question')
      expect(deny('ask_user_question', { allowedTools: granted, questionsVisible: true })).toBeUndefined()
    })

    it('工作流会话白名单硬执法：profile 之外一律 EWORKFLOW_TOOL_DENIED，绑定再宽也不能绕过', () => {
      const scope = { runId: 'r1', nodeId: 'p1', visit: 1, attempt: 1, profile: 'decision' as const }
      const granted = [...DEFAULT_TOOLS, 'chapter_write', 'script', 'ask_user_question', 'delegate_task', 'web_search', 'run_skill_script', 'mcp__demo__x', C().dsh.workflow.toolName]
      for (const name of ['write', 'ask_user_question', 'delegate_task', 'web_search', 'skill', 'run_skill_script', 'mcp__demo__x', C().dsh.workflow.toolName]) {
        expect(deny(name, { allowedTools: granted, workflowScope: scope }), name)
          .toBe(`EWORKFLOW_TOOL_DENIED: 工作流会话禁止调用工具 ${name}`)
      }
      // 白名单内工具仍需通过绑定授权
      expect(deny('read', { allowedTools: granted, workflowScope: scope })).toBeUndefined()
      expect(deny('read', { allowedTools: [], workflowScope: scope }))
        .toBe('EAGENT_PERM: 代理 novel-writer 未绑定工具 read')
      // prompt-write 白名单放行 write，但 shell/委派/嵌套 workflow 与未声明产物路径一律拒绝
      const writeScope = {
        ...scope, profile: 'prompt-write' as const, allowedWrites: ['资料/片段.md'],
      }
      expect(deny('write', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { file_path: '资料/片段.md' })).toBeUndefined()
      expect(deny('write', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { file_path: '资料/其他.md' }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止写入未声明产物 资料/其他.md')
      expect(deny('chapter_write', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { file_path: '正文/001.txt' }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止写入未声明产物 正文/001.txt')
      expect(deny('chapter_write', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { file_path: '资料/片段.md' })).toBeUndefined()
      expect(deny('script', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { action: 'write', file_path: '剧本/正文/0001.script' }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止写入未声明产物 剧本/正文/0001.script')
      expect(deny('script', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { action: 'inspect', paths: ['剧本/正文/0001.script'] })).toBeUndefined()
      // 读取未声明路径不受产物白名单影响（read 不是写入工具）
      expect(deny('read', { allowedTools: granted, workflowScope: writeScope, cwd: '/ws' }, { file_path: '资料/任意.md' })).toBeUndefined()
      expect(deny('pwsh', { allowedTools: granted, workflowScope: writeScope }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止调用工具 pwsh')
      expect(deny('delegate_task', { allowedTools: granted, workflowScope: writeScope }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止调用工具 delegate_task')
      // 目录级声明（以 / 结尾）覆盖该目录下运行期才确定文件名的产物，但不越出该目录
      const dirScope = { ...writeScope, allowedWrites: ['集纲/'] }
      expect(deny('write', { allowedTools: granted, workflowScope: dirScope, cwd: '/ws' }, { file_path: '集纲/0001-0010.md' })).toBeUndefined()
      expect(deny('write', { allowedTools: granted, workflowScope: dirScope, cwd: '/ws' }, { file_path: '集纲/第一卷/0001.md' })).toBeUndefined()
      expect(deny('write', { allowedTools: granted, workflowScope: dirScope, cwd: '/ws' }, { file_path: '集纲之外/0001.md' }))
        .toBe('EWORKFLOW_TOOL_DENIED: 工作流会话禁止写入未声明产物 集纲之外/0001.md')
    })
  })
})

// ---------------------------------------------------------------------------
// run_skill_script 工具补充分支
// ---------------------------------------------------------------------------

describe('run_skill_script 工具补充分支', () => {
  let wsRoot: string
  let agentDir: string

  beforeEach(async () => {
    wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-dsh-skill-'))
    agentDir = join(wsRoot, INKMIND_DIR)
    mockWorkspaceRoot.current = wsRoot
    await mkdir(join(agentDir, C().paths.skillsDir, 'test-skill', 'scripts'), { recursive: true })
    await writeFile(join(agentDir, C().paths.skillsDir, 'test-skill', 'scripts', 'ok.mjs'), 'console.log(1)', 'utf-8')
    // 技能清单（readSkillFile 解析口径）：无 SKILL.md 的目录不入技能列表，绑定门控视其为未安装
    await writeFile(join(agentDir, C().paths.skillsDir, 'test-skill', 'SKILL.md'), '---\nname: test-skill\ndescription: 单测脚本技能\n---\n正文', 'utf-8')
    await writeFile(join(agentDir, C().paths.skillsDir, 'escape.mjs'), 'console.log(2)', 'utf-8')
    // 绑定门控（run_skill_script 第二道执法）：writer 绑定 test-skill 后才可执行其脚本
    await mkdir(join(agentDir, C().paths.agentDir), { recursive: true })
    await writeFile(join(agentDir, C().paths.agentDir, C().paths.skillBindingsFile), JSON.stringify({ bindings: { 'novel-writer': ['test-skill'] } }), 'utf-8')
  })

  afterEach(async () => {
    await rmWithRetry(wsRoot)
  })

  function runSkill(params: Record<string, unknown>): Promise<string> {
    const agent = bindAgent(wsRoot)
    return skillTool.execute(params as never, execWith(agent)) as Promise<string>
  }

  it('未注册身份 → EAGENT_SESSION', async () => {
    const text = await skillTool.execute({ skillId: 'test-skill', script: 'scripts/ok.mjs' } as never, execWith({} as Agent)) as string
    expect(await parseError(text)).toMatchObject({ code: 'EAGENT_SESSION', message: '会话未初始化' })
  })

  it('skillId / script 非字符串或空白 → EAGENT_MODEL 中文参数错误', async () => {
    const agent = bindAgent(wsRoot)
    const runInvalid = (invalid: Record<string, unknown>): Promise<string> => {
      const { args, exec } = invalidTypeArgs(agent, { skillId: 'test-skill', script: 'scripts/ok.mjs' }, invalid)
      return skillTool.execute(args as never, exec) as Promise<string>
    }
    expect(await parseError(await runInvalid({ skillId: 42, script: 'a.mjs' }))).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 skillId 参数' })
    expect(await parseError(await runInvalid({ skillId: '   ', script: 'a.mjs' }))).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 skillId 参数' })
    expect(await parseError(await runInvalid({ skillId: 'test-skill', script: 42 }))).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 script 参数' })
    expect(await parseError(await runInvalid({ skillId: 'test-skill', script: '  ' }))).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 script 参数' })
    expect(mockRunSkillScript).not.toHaveBeenCalled()
  })

  it('扩展名不在白名单 → EAGENT_PATH', async () => {
    expect(C().limits.skillScriptExtensions).not.toContain('.sh')
    const parsed = await parseError(await runSkill({ skillId: 'test-skill', script: 'tool.sh' }))
    expect(parsed.code).toBe('EAGENT_PATH')
    expect(parsed.message).toContain('仅支持执行')
    expect(parsed.message).toContain('tool.sh')
  })

  it('脚本不存在 → EAGENT_PATH（realpathSync ENOENT 由 existsSync 兜底报中文错误）', async () => {
    const parsed = await parseError(await runSkill({ skillId: 'test-skill', script: 'scripts/missing.mjs' }))
    expect(parsed.code).toBe('EAGENT_PATH')
    expect(parsed.message).toContain('脚本不存在或越出技能目录: scripts/missing.mjs')
  })

  it('脚本经 ../ 越出技能目录 → EAGENT_PATH（realpath 包含性拒绝）', async () => {
    const parsed = await parseError(await runSkill({ skillId: 'test-skill', script: '../escape.mjs' }))
    expect(parsed.code).toBe('EAGENT_PATH')
    expect(parsed.message).toContain('脚本不存在或越出技能目录: ../escape.mjs')
  })

  it('成功路径：args 过滤非字符串条目，透传运行器参数并留痕两条日志', async () => {
    mockRunSkillScript.mockResolvedValue({ exitCode: 0, stdout: 'DONE', stderr: '' })
    // 非字符串条目经相位翻转注入：SDK schema 校验看到合法数组，工具体内的 filter 兜底剔除
    const agent = bindAgent(wsRoot)
    const { args, exec } = invalidTypeArgs(agent, { skillId: 'test-skill', script: 'scripts/ok.mjs', args: ['a', 'b'] }, { skillId: 'test-skill', script: 'scripts/ok.mjs', args: ['a', 42, 'b'] })
    const text = await skillTool.execute(args as never, exec) as string
    expect(JSON.parse(text)).toEqual({ exitCode: 0, stdout: 'DONE', stderr: '' })
    expect(mockRunSkillScript).toHaveBeenCalledTimes(1)
    const options = mockRunSkillScript.mock.calls[0][0] as { scriptPath: string; args: string[]; cwd: string; timeoutMs: number; maxOutputBytes: number }
    expect(options.scriptPath.split(sep).join('/')).toContain(`${C().paths.skillsDir}/test-skill/scripts/ok.mjs`)
    expect(options.args).toEqual(['a', 'b'])
    expect(options.cwd).toBe(wsRoot)
    expect(options.timeoutMs).toBe(C().skillScript.timeoutMs)
    expect(options.maxOutputBytes).toBe(C().skillScript.maxOutputBytes)
    const logs = logSpy.mock.calls.map(call => String(call[0]))
    expect(logs.some(line => line.includes('[dsh-tools] run_skill_script skillId=test-skill script=scripts/ok.mjs args=["a","b"]'))).toBe(true)
    expect(logs.some(line => line.includes('[dsh-tools] run_skill_script 完成 skillId=test-skill exitCode=0'))).toBe(true)
  })

  it('args 非数组 → 回退空数组', async () => {
    mockRunSkillScript.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const agent = bindAgent(wsRoot)
    const { args, exec } = invalidTypeArgs(agent, { skillId: 'test-skill', script: 'scripts/ok.mjs', args: [] }, { skillId: 'test-skill', script: 'scripts/ok.mjs', args: '不是数组' })
    await skillTool.execute(args as never, exec) as string
    const options = mockRunSkillScript.mock.calls[0][0] as { args: string[] }
    expect(options.args).toEqual([])
  })

  it('运行器抛非 Error（字符串）→ EAGENT_MODEL 技能脚本执行失败', async () => {
    mockRunSkillScript.mockRejectedValue('boom')
    const parsed = await parseError(await runSkill({ skillId: 'test-skill', script: 'scripts/ok.mjs' }))
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toBe('技能脚本执行失败: boom')
  })

  it('路径参数越出会话文件域（SkillScriptBoundaryError）→ EAGENT_PERM 而非脚本故障', async () => {
    // 第三道执法：声明型路径参数过会话 cwd 围栏（validatePath），越界时按权限错误呈现，
    // 让模型据此自纠。夹具让运行器同步抛出围栏错误（真实 SkillScriptBoundaryError 类型）
    mockRunSkillScript.mockImplementation((options: {
      authorizePathArg?: (path: string) => void
    }) => {
      options.authorizePathArg?.('../越界.md')
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
    })
    const agent = bindAgent(wsRoot)
    const parsed = await parseError(await skillTool.execute(
      { skillId: 'test-skill', script: 'scripts/ok.mjs' } as never,
      execWith(agent),
    ) as string)
    expect(parsed.code).toBe('EAGENT_PERM')
    expect(parsed.message).toContain('路径越出当前文件域: ../越界.md')
    expect(parsed.details).toMatchObject({ agentId: 'novel-writer', tool: 'run_skill_script' })
  })

  it('.inkmind 路径参数 → EAGENT_PERM（脚本不能成为配置旁路）', async () => {
    mockRunSkillScript.mockImplementation((options: {
      authorizePathArg?: (path: string, mode: 'read' | 'write') => void
    }) => {
      options.authorizePathArg?.(`${INKMIND_DIR}/local/auth.json`, 'read')
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
    })
    const parsed = await parseError(await skillTool.execute(
      { skillId: 'test-skill', script: 'scripts/ok.mjs' } as never,
      execWith(bindAgent(wsRoot)),
    ) as string)
    expect(parsed.code).toBe('EAGENT_PERM')
    expect(parsed.message).toContain('配置目录不可访问')
  })

  it('写模式参数指向正文 → EAGENT_PERM（正文只走章节事务）', async () => {
    mockRunSkillScript.mockImplementation((options: {
      authorizePathArg?: (path: string, mode: 'read' | 'write') => void
    }) => {
      options.authorizePathArg?.(`${C().dirNames.mainText}/0001-开端${C().dirNames.bodyFileExt}`, 'write')
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
    })
    const parsed = await parseError(await skillTool.execute(
      { skillId: 'test-skill', script: 'scripts/ok.mjs' } as never,
      execWith(bindAgent(wsRoot)),
    ) as string)
    expect(parsed.code).toBe('EAGENT_PERM')
    expect(parsed.message).toContain(C().uiMessages.writeRefusesBodyPath)
  })

  it('未绑定技能 → EAGENT_PERM 且运行器不被调用（绑定门控第二道）', async () => {
    mockRunSkillScript.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const agent = bindAgent(wsRoot, { agentId: 'novel-research' })
    const text = await skillTool.execute({ skillId: 'test-skill', script: 'scripts/ok.mjs' } as never, execWith(agent)) as string
    const parsed = await parseError(text)
    expect(parsed.code).toBe('EAGENT_PERM')
    expect(parsed.message).toContain('未绑定技能')
    expect(mockRunSkillScript).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// generate_image 工具
// ---------------------------------------------------------------------------

describe('generate_image 工具', () => {
  // 真实临时工作空间：validatePath 经 realpath 边界校验，cwd 必须真实存在（fake 路径会让
  // nearestExistingRealPath 上溯到根、判定越界抛 WorkspaceBoundaryError）
  let cwd: string
  let agentDir: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-dsh-img-'))
    agentDir = join(cwd, INKMIND_DIR)
    await mkdir(agentDir, { recursive: true })
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  function runImage(params: Record<string, unknown>, signal: AbortSignal = new AbortController().signal): Promise<string> {
    const agent = {} as Agent
    setAgentIdentity(agent, {
      agentId: 'cover',
      cwd,
      agentDir,
      scope: { novelId: 'n-img', sessionId: 's', taskId: 't', hostSurface: 'novel' },
      allowedTools: ['read', 'generate_image'],
    })
    return imageTool.execute(params as never, { agent, signal } as unknown as ToolRunContext) as Promise<string>
  }

  it('未注册身份 → EAGENT_SESSION', async () => {
    const text = await imageTool.execute({ prompt: 'x' } as never, execWith({} as Agent)) as string
    expect(await parseError(text)).toMatchObject({ code: 'EAGENT_SESSION', message: '会话未初始化' })
  })

  it('prompt 非字符串或空白 → EAGENT_MODEL 缺少 prompt 参数', async () => {
    const agent = bindAgent(cwd, { agentId: 'cover', allowedTools: ['read', 'generate_image'] })
    const { args, exec } = invalidTypeArgs(agent, { prompt: 'p' }, { prompt: 42 })
    expect(await parseError(await imageTool.execute(args as never, exec) as string)).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 prompt 参数' })
    expect(await parseError(await runImage({ prompt: '   ' }))).toMatchObject({ code: 'EAGENT_MODEL', message: '缺少 prompt 参数' })
    expect(mockImage.generateImages).not.toHaveBeenCalled()
  })

  it('未配置图像模型 → EAGENT_CONFIG 且不触碰底层生成', async () => {
    mockImage.hasImageModelConfigured.mockResolvedValue(false)
    const parsed = await parseError(await runImage({ prompt: '赛博城市' }))
    expect(parsed.code).toBe('EAGENT_CONFIG')
    expect(parsed.message).toBe(C().imageGeneration.notConfiguredMessage)
    expect(mockImage.hasImageModelConfigured).toHaveBeenCalledWith(agentDir)
    expect(mockImage.generateImages).not.toHaveBeenCalled()
  })

  it('author 显式提供 → 生成入参取显式值（meta 仍为 title 回退源）', async () => {
    mockImage.generateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await runImage({ prompt: 'p', author: '署名' })
    expect(mockImage.generateImages.mock.calls[0][0]).toMatchObject({ author: '署名', title: '书名甲' })
  })

  it('author 缺省 → 经 getEffectiveNovelMeta 解析展示名与作者名', async () => {
    mockImage.generateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await runImage({ prompt: 'p' })
    expect(mockImage.getEffectiveNovelMeta).toHaveBeenCalledWith('n-img')
    expect(mockImage.generateImages.mock.calls[0][0]).toMatchObject({ author: '墨客', title: '书名甲' })
  })

  it('getEffectiveNovelMeta 解析失败 → 留痕并按未提供处理', async () => {
    mockImage.getEffectiveNovelMeta.mockRejectedValue(new Error('解析失败'))
    mockImage.generateImages.mockResolvedValue({ files: [], model: 'm', warnings: [] })
    await runImage({ prompt: 'p' })
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[dsh-tools] generate_image 书名/作者名解析失败'), expect.any(Error))
    expect(mockImage.generateImages.mock.calls[0][0].author).toBe('')
  })

  it('成功路径：完整参数映射 + IMAGE_GENERATED 推送（source=tool）+ JSON 结果', async () => {
    const files = [{ path: '封面设计/a.png' }]
    mockImage.generateImages.mockResolvedValue({ files, model: 'prov:model', warnings: ['w1'] })
    const signal = new AbortController().signal
    const text = await runImage({
      prompt: 'p',
      title: '书名',
      author: '作者',
      model: 'prov:model',
      size: '1024x1024',
      n: 2,
      seed: 7,
      reference_images: ['ref/a.png'],
      output_dir: '封面设计',
    }, signal)
    expect(mockImage.generateImages).toHaveBeenCalledWith({
      novelId: 'n-img',
      prompt: 'p',
      title: '书名',
      author: '作者',
      modelId: 'prov:model',
      size: '1024x1024',
      n: 2,
      seed: 7,
      referencePaths: ['ref/a.png'],
      outputDir: '封面设计',
      signal,
    })
    expect(mockImage.emitGeneratedImages).toHaveBeenCalledWith('n-img', files, 'prov:model', 'tool')
    expect(JSON.parse(text)).toEqual({ files, model: 'prov:model', warnings: ['w1'] })
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[dsh-tools] generate_image novelId=n-img'))
  })

  it('底层抛 WorkspaceBoundaryError → EAGENT_PATH 参考图文案', async () => {
    mockImage.generateImages.mockRejectedValue(new WorkspaceBoundaryError('ref/x.png'))
    const parsed = await parseError(await runImage({ prompt: 'p', author: 'a' }))
    expect(parsed.code).toBe('EAGENT_PATH')
    expect(parsed.message).toContain('文件操作只允许影响当前工作空间内的文件: ref/x.png')
    expect(parsed.message).toContain('参考图与输出目录必须在当前工作空间内')
  })

  it('output_dir 经工作空间内 junction 指向外部 → EAGENT_PATH 且不触碰底层（realpath 围栏不被词法回退绕过）', async () => {
    const external = await mkdtemp(join(tmpdir(), 'inkmind-dsh-img-ext-'))
    try {
      // Windows 目录 junction 无需管理员权限；realpathSync 解析到外部真实路径，validatePath 判越界。
      // 回归点：resolveImagePath 曾对 WorkspaceBoundaryError 回退纯词法 normalize，使 junction 路径
      // 通过校验、output_dir 写到工作空间外——现必须原样抛出映射为 EAGENT_PATH。
      symlinkSync(external, join(cwd, 'escape'), 'junction')
      const parsed = await parseError(await runImage({ prompt: 'p', output_dir: 'escape' }))
      expect(parsed.code).toBe('EAGENT_PATH')
      expect(parsed.message).toContain('参考图与输出目录必须在当前工作空间内')
      expect(mockImage.generateImages).not.toHaveBeenCalled()
    } finally {
      await rmWithRetry(external)
    }
  })

  it('参考图越出 cwd 围栏 → EAGENT_PATH 且不触碰底层', async () => {
    const parsed = await parseError(await runImage({ prompt: 'p', reference_images: ['../外部图.png'] }))
    expect(parsed.code).toBe('EAGENT_PATH')
    expect(parsed.message).toContain('参考图与输出目录必须在当前工作空间内')
    expect(mockImage.generateImages).not.toHaveBeenCalled()
  })

  it('reference_images 含非字符串条目 → EAGENT_MODEL 参考图路径参数无效', async () => {
    const agent = bindAgent(cwd, { agentId: 'cover', allowedTools: ['read', 'generate_image'] })
    const { args, exec } = invalidTypeArgs(agent, { prompt: 'p' }, { prompt: 'p', reference_images: [42] })
    const parsed = await parseError(await imageTool.execute(args as never, exec) as string)
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toContain('参考图路径参数无效')
  })

  it('底层抛普通 Error → EAGENT_MODEL 图片生成失败', async () => {
    mockImage.generateImages.mockRejectedValue(new Error('超时'))
    const parsed = await parseError(await runImage({ prompt: 'p', author: 'a' }))
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toBe('图片生成失败: 超时')
  })

  it('底层抛非 Error（字符串）→ String(err) 形态', async () => {
    mockImage.generateImages.mockRejectedValue('boom')
    const parsed = await parseError(await runImage({ prompt: 'p', author: 'a' }))
    expect(parsed.code).toBe('EAGENT_MODEL')
    expect(parsed.message).toBe('图片生成失败: boom')
  })
})