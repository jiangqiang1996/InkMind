/**
 * dsh-tools 补充覆盖（三）：技能资源定位容错、目录清单条目围栏、任务级授权读取失效、
 * 角色设计文档写入车道、技能族可见性执法、参考图配置目录黑名单。
 *
 * 与 dsh-tools-extra/extra2 同款 mock 手法（委托包装 + 真实临时工作空间 + seedWorkspaceDefaults）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockFs, mockWorkspaceRoot, mockResolveSkillDir, realFs, realSkills } = vi.hoisted(() => ({
  mockFs: { realpathSync: vi.fn() },
  mockWorkspaceRoot: { current: null as string | null },
  mockResolveSkillDir: vi.fn(),
  realFs: {} as { realpathSync?: (p: string) => string },
  realSkills: { resolveSkillDir: null as unknown as (agentDir: string, id: string) => Promise<string | null> },
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: async () => mockWorkspaceRoot.current }
})

// node:fs 委托包装：realpathSync 可注入故障（技能目录解析容错）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  realFs.realpathSync = actual.realpathSync
  mockFs.realpathSync.mockImplementation(actual.realpathSync as never)
  return { ...actual, default: actual, realpathSync: mockFs.realpathSync }
})

// 技能目录定位：默认委托真实实现，用例可对个别 id 注入「定位不到」
vi.mock('../../../src/main/skills/skills-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/skills/skills-manager.js')>()
  realSkills.resolveSkillDir = actual.resolveSkillDir
  mockResolveSkillDir.mockImplementation((agentDir: string, id: string) => realSkills.resolveSkillDir(agentDir, id))
  return { ...actual, resolveSkillDir: mockResolveSkillDir }
})

import {
  createGenerateImageTool,
  readonlyDeniedTool,
  registerInkMindGlobalTools,
  setAgentIdentity,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

const imageTool = createGenerateImageTool()

let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mockFs.realpathSync.mockReset()
  mockFs.realpathSync.mockImplementation(realFs.realpathSync as never)
  mockResolveSkillDir.mockReset()
  mockResolveSkillDir.mockImplementation((agentDir: string, id: string) => realSkills.resolveSkillDir(agentDir, id))
  mockWorkspaceRoot.current = null
})

afterEach(() => {
  warnSpy.mockRestore()
  vi.restoreAllMocks()
})

function execWith(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

function bindAgent(cwd: string, overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: 'n-dsh3', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['read', 'write', 'generate_image', 'run_skill_script'],
    ...overrides,
  } as AgentIdentity)
  return agent
}

describe('guard 技能族可见性执法', () => {
  type GuardFn = (exec: Readonly<ToolExecution>) => string | undefined

  function captureGuard(): GuardFn {
    const register = vi.fn(() => vi.fn() as Mock)
    let guardFn: GuardFn | undefined
    const guard = vi.fn((fn: GuardFn) => { guardFn = fn; return vi.fn() })
    const dispose = registerInkMindGlobalTools({ tools: { register: register as never, guard: guard as never } })
    const captured = guardFn!
    dispose()
    return captured
  }

  it('会话未绑定任何技能（skillToolsVisible 非真）：skill 与 run_skill_script 一律被 guard 拒绝', () => {
    const guardFn = captureGuard()
    const agent = bindAgent('/ws', {
      allowedTools: ['read', 'skill', 'run_skill_script'],
      skillToolsVisible: false,
    })
    for (const name of ['skill', 'run_skill_script']) {
      expect(guardFn({ name, agent } as unknown as Readonly<ToolExecution>))
        .toBe(`EAGENT_PERM: 当前会话未授权技能工具，拒绝执行 ${name}`)
    }
  })

  it('只读会话：MCP / 系统命令 / 技能脚本一律拒绝（它们能绕过写入执法）', () => {
    const guardFn = captureGuard()
    const agent = bindAgent('/ws', {
      allowedTools: ['read', 'mcp__demo__mutate', 'pwsh', 'run_skill_script'],
      readonlySession: true,
      skillToolsVisible: true,
    })
    for (const name of ['mcp__demo__mutate', 'pwsh', 'run_skill_script']) {
      expect(guardFn({ name, agent } as unknown as Readonly<ToolExecution>))
        .toBe(`EAGENT_PERM: 只读会话无权使用工具 ${name}`)
    }
    // 只读读取不受影响
    expect(guardFn({ name: 'read', agent } as unknown as Readonly<ToolExecution>)).toBeUndefined()
  })

  it('只读会话：统一 script 按 action 分权，inspect 放行、write/patch 拒绝', () => {
    const guardFn = captureGuard()
    const agent = bindAgent('/ws', { allowedTools: ['read', 'script'], readonlySession: true })
    expect(guardFn({
      name: 'script',
      arguments: { action: 'inspect', paths: '正文/0001-开端.script' },
      agent,
    } as unknown as Readonly<ToolExecution>)).toBeUndefined()
    for (const action of ['write', 'patch', 'unknown', undefined]) {
      expect(guardFn({
        name: 'script',
        arguments: { action, file_path: '正文/0001-开端.script' },
        agent,
      } as unknown as Readonly<ToolExecution>)).toBe('EAGENT_PERM: 只读会话无权使用工具 script')
    }
  })

  it('代理不适用于当前作品类型时 guard 拒绝（作品类型隔离先于工具绑定）', () => {
    const guardFn = captureGuard()
    const agent = bindAgent('/ws', { agentId: 'novel-writer', projectKind: 'screenplay' })
    expect(guardFn({ name: 'read', agent } as unknown as Readonly<ToolExecution>))
      .toBe('EAGENT_PERM: 代理 novel-writer 不适用于当前作品类型')
  })

  it('代理适用但工具不适用于当前作品类型时 guard 拒绝', () => {
    const guardFn = captureGuard()
    const agent = bindAgent('/ws', { agentId: 'novel-general', projectKind: 'novel', allowedTools: ['script'] })
    expect(guardFn({ name: 'script', agent } as unknown as Readonly<ToolExecution>))
      .toBe('EAGENT_PERM: 工具 script 不适用于当前作品类型')
  })

  it('自定义代理按身份携带的 agentDomain 校验作品域：匹配放行、不匹配拒绝', () => {
    const guardFn = captureGuard()
    const allowed = bindAgent('/ws', {
      agentId: 'custom-novel-editor',
      agentDomain: 'novel',
      projectKind: 'novel',
      allowedTools: ['read'],
    })
    expect(guardFn({ name: 'read', agent: allowed } as unknown as Readonly<ToolExecution>)).toBeUndefined()
    const mismatch = bindAgent('/ws', {
      agentId: 'custom-novel-editor',
      agentDomain: 'screenplay',
      projectKind: 'novel',
      allowedTools: ['read'],
    })
    expect(guardFn({ name: 'read', agent: mismatch } as unknown as Readonly<ToolExecution>))
      .toBe('EAGENT_PERM: 代理 custom-novel-editor 不适用于当前作品类型')
  })
})

describe('generate_image 参考图配置目录黑名单', () => {
  let workspaceRoot: string

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-dsh3-img-'))
    await mkdir(join(workspaceRoot, INKMIND_DIR), { recursive: true })
    await writeFile(join(workspaceRoot, INKMIND_DIR, 'constants.json'), '{"app":{}}', 'utf-8')
  })

  afterEach(async () => {
    await rmWithRetry(workspaceRoot)
  })

  it('参考图指向 .inkmind 配置目录：按 EAGENT_PERM 拒绝（配置内容不得经图像链路外流）', async () => {
    const agent = bindAgent(workspaceRoot, {
      agentId: 'cover',
      allowedTools: ['read', 'generate_image'],
    })
    const refPath = `${INKMIND_DIR}/constants.json`
    expect(await readFile(join(workspaceRoot, refPath), 'utf-8')).toBe('{"app":{}}')

    const text = await imageTool.execute({ prompt: '封面', reference_images: [refPath] } as never, execWith(agent)) as string

    expect(JSON.parse(text)).toMatchObject({
      code: 'EAGENT_PERM',
      message: `${INKMIND_DIR} 配置目录不可读取: ${refPath}`,
    })
  })
})

describe('只读会话硬拒绝工具族', () => {
  it('保留技能加载器（只读审阅仍要读技能正文），收回脚本执行与写盘工具', () => {
    // 一致性巡查/伏笔对账在只读工作流单元里必须能加载技能正文；脚本执行会写盘，仍拒绝
    expect(readonlyDeniedTool('skill')).toBe(false)
    expect(readonlyDeniedTool('run_skill_script')).toBe(true)
    expect(readonlyDeniedTool('write')).toBe(true)
    expect(readonlyDeniedTool('chapter_write')).toBe(true)
    expect(readonlyDeniedTool('pwsh')).toBe(true)
    // 统一 script 工具不整项封禁：inspect 供只读审查单元使用，write/patch 由 guard 调参拒绝
    expect(readonlyDeniedTool('script')).toBe(false)
  })
})
