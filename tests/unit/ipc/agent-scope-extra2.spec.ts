/**
 * ipc/agent-scope 单点裁决单元测试（补充 agent-scope-extra.spec.ts 未触达的域推断/回退分支）
 *
 * 覆盖：
 * - domainOfSender：无事件（null/undefined）按 list 域；sender 命中小说窗口注册表为 novel 域
 * - resolveScopes：作用域矩阵读取失败按出厂默认域裁决（不锁死对话入口）
 * - resolveScopeAndLabel：自定义代理清单读取失败回退内置裁决；注册记录命中取记录内 scope/name
 * - assertAgentScopeForList：固定 list 域裁决（全局通道只服务列表窗）
 * - listScopedAgents：内置按矩阵/出厂默认域过滤 + 自定义按记录 scope（缺省 novel）+ decorate 注入，
 *   清单读取失败按内置清单处理
 *
 * mock 说明：本文件直调导出函数（不经 IPC），桩化工作空间就绪、作用域矩阵与自定义代理清单三个真源，
 * 只验证 agent-scope 自身的裁决与回退语义；矩阵文件解析与注册表解析由各自模块的 spec 覆盖。
 */
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '../../../src/shared/app-config'
import { agentLabels, type AgentScope } from '../../../src/shared/types/agent'

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({ mockGetWorkspaceRoot: vi.fn() }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: mockGetWorkspaceRoot }))

const { mockEffectiveScopes, mockDefaultScopeFor } = vi.hoisted(() => ({
  mockEffectiveScopes: vi.fn(),
  mockDefaultScopeFor: vi.fn(),
}))
vi.mock('../../../src/main/fs/agent-config.js', () => ({
  effectiveScopes: mockEffectiveScopes,
  defaultScopeFor: mockDefaultScopeFor,
}))

const { mockListCustomAgents } = vi.hoisted(() => ({ mockListCustomAgents: vi.fn() }))
vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({ listCustomAgents: mockListCustomAgents }))

import { assertAgentScopeForList, assertAgentScopeForNovel, assertAgentScopeForSender, domainOfSender, listScopedAgents } from '../../../src/main/ipc/agent-scope.js'

const WORKSPACE_ROOT = '/ws'
/** 出厂默认域：全局助手 list，其余 novel（与 agent-config.defaultScopeFor 同语义的桩） */
const GLOBAL_ID = C().globalAssistant.agentId

const novelWc = { id: 'wc-novel' }
const listWc = { id: 'wc-list' }
const windowManager = {
  getNovelIdByWebContents: (sender: unknown) => (sender === novelWc ? 'novel-1' : null),
} as unknown as WindowManager

/** 内置代理 ID（labels 键集，真源 shared/types/agent） */
const BUILTIN_IDS = Object.keys(agentLabels())
const WRITER_ID = BUILTIN_IDS.find(id => id !== GLOBAL_ID)!

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  mockGetWorkspaceRoot.mockResolvedValue(WORKSPACE_ROOT)
  mockEffectiveScopes.mockResolvedValue({})
  mockListCustomAgents.mockResolvedValue([])
  mockDefaultScopeFor.mockImplementation((agentId: string): AgentScope => (agentId === GLOBAL_ID ? 'list' : 'novel'))
})

describe('domainOfSender 域推断', () => {
  it('无事件（null/undefined）按 list 域裁决', () => {
    expect(domainOfSender(windowManager, null)).toBe('list')
    expect(domainOfSender(windowManager, undefined)).toBe('list')
  })

  it('sender 命中小说窗口注册表为 novel 域，未命中为 list 域', () => {
    expect(domainOfSender(windowManager, { sender: novelWc as never })).toBe('novel')
    expect(domainOfSender(windowManager, { sender: listWc as never })).toBe('list')
  })
})

describe('assertAgentScopeForNovel（CLI run 小说域裁决）', () => {
  it('novel 域代理放行；列表专用代理拒绝', async () => {
    expect(BUILTIN_IDS).toContain('novel-writer')
    expect(BUILTIN_IDS).toContain('screenplay-writer')
    await expect(assertAgentScopeForNovel('novel-writer', 'novel')).resolves.toBeUndefined()
    await expect(assertAgentScopeForNovel(GLOBAL_ID, 'novel')).rejects.toThrow(/不可在小说工作台使用/)
  })

  it('按作品类型隔离：小说专属代理不可用于剧本项目，剧本专属代理不可用于小说项目', async () => {
    await expect(assertAgentScopeForNovel('novel-writer', 'screenplay')).rejects.toThrow(/不适用于当前剧本项目/)
    await expect(assertAgentScopeForNovel('screenplay-writer', 'novel')).rejects.toThrow(/不适用于当前小说项目/)
    await expect(assertAgentScopeForNovel('screenplay-writer', 'screenplay')).resolves.toBeUndefined()
    // 类型缺省（旧记录未解析）只做作用域裁决
    await expect(assertAgentScopeForNovel('novel-writer', undefined)).resolves.toBeUndefined()
  })

  it('自定义代理按领域隔离：scope=both 只放行所属领域', async () => {
    mockListCustomAgents.mockResolvedValue([{ id: 'custom-both', name: '双域代理', scope: 'both', domain: 'novel' }])
    await expect(assertAgentScopeForNovel('custom-both', 'novel')).resolves.toBeUndefined()
    await expect(assertAgentScopeForNovel('custom-both', 'screenplay')).rejects.toThrow(/不适用于当前剧本项目/)
  })
})

describe('作用域矩阵读取失败回退', () => {
  it('矩阵读取失败按出厂默认域裁决，不锁死对话入口', async () => {
    mockEffectiveScopes.mockRejectedValue(new Error('scope-matrix.json 损坏'))
    // 列表域放行 list 域代理；小说域拒绝 list 域代理（回退出厂默认域仍生效）
    await expect(assertAgentScopeForSender(windowManager, null, GLOBAL_ID)).resolves.toBeUndefined()
    await expect(assertAgentScopeForSender(windowManager, { sender: novelWc as never }, GLOBAL_ID))
      .rejects.toThrow(`代理「${agentLabels()[GLOBAL_ID as keyof ReturnType<typeof agentLabels>]}」不可在${C().agents.scopeLabels.novel}使用`)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('作用域矩阵读取失败'), expect.any(Error))
  })

  it('工作空间未就绪时按出厂默认域裁决且不读矩阵', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(assertAgentScopeForList(GLOBAL_ID)).resolves.toBeUndefined()
    expect(mockEffectiveScopes).not.toHaveBeenCalled()
    expect(mockListCustomAgents).not.toHaveBeenCalled()
  })

  it('代理不适用于当前作品类型时拒绝（剧本项目不可用小说专属 writer）', async () => {
    const screenplayDir = await mkdtemp(join(tmpdir(), 'inkmind-scope-kind-'))
    try {
      await mkdir(join(screenplayDir, C().dirNames.design, C().dirNames.screenplaySettingsDir), { recursive: true })
      const scopedWindowManager = {
        ...windowManager,
        getNovelCwd: (novelId: string) => (novelId === 'novel-1' ? screenplayDir : null),
      } as unknown as WindowManager
      await expect(assertAgentScopeForSender(scopedWindowManager, { sender: novelWc as never }, 'novel-writer'))
        .rejects.toThrow(`代理「${agentLabels()['novel-writer']}」不适用于当前剧本项目`)
    } finally {
      await rm(screenplayDir, { recursive: true, force: true })
    }
  })
})

describe('自定义代理解析', () => {
  it('注册记录命中：取记录内 scope 与 name（不读内置矩阵）', async () => {
    mockListCustomAgents.mockResolvedValue([{ id: 'custom-a', name: '自定义甲', scope: 'list', domain: 'global' }])
    await expect(assertAgentScopeForList('custom-a')).resolves.toBeUndefined()
    await expect(assertAgentScopeForSender(windowManager, { sender: novelWc as never }, 'custom-a'))
      .rejects.toThrow(`代理「自定义甲」不可在${C().agents.scopeLabels.novel}使用`)
    expect(mockEffectiveScopes).not.toHaveBeenCalled()
  })

  it('注册记录缺省 scope 按 novel 裁决', async () => {
    mockListCustomAgents.mockResolvedValue([{ id: 'custom-b', name: '自定义乙', domain: 'novel' }])
    await expect(assertAgentScopeForList('custom-b')).rejects.toThrow('代理「自定义乙」不可在列表页使用')
  })

  it('自定义清单读取失败回退内置裁决（展示名回退 id 原文）', async () => {
    mockListCustomAgents.mockRejectedValue(new Error('custom-agents.json 损坏'))
    mockDefaultScopeFor.mockReturnValue('novel')
    await expect(assertAgentScopeForList('custom-c')).rejects.toThrow('代理「custom-c」不可在列表页使用')
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('自定义代理清单读取失败（按内置裁决）'), expect.any(Error))
  })
})

describe('listScopedAgents 清单过滤', () => {
  const decorate = (agentId: string) => ({ directory: `目录/${agentId}`, trigger: 'manual' as const })

  it('内置按生效矩阵过滤并注入目录映射，自定义按记录 scope 入选（缺省 novel）', async () => {
    mockEffectiveScopes.mockResolvedValue({ [GLOBAL_ID]: 'both', [WRITER_ID]: 'novel' })
    mockListCustomAgents.mockResolvedValue([
      { id: 'custom-list', name: '列表自定义', scope: 'list', domain: 'global' },
      { id: 'custom-default', name: '缺省自定义', domain: 'novel' },
    ])
    const agents = await listScopedAgents(scope => scope !== 'list', decorate)
    const byId = new Map(agents.map(agent => [agent.agentId, agent]))
    // list 域被 keep 过滤：全局助手（both）保留、列表自定义（list）剔除
    expect(byId.has('custom-list')).toBe(false)
    expect(byId.get(GLOBAL_ID)).toEqual({
      agentId: GLOBAL_ID,
      label: agentLabels()[GLOBAL_ID as keyof ReturnType<typeof agentLabels>],
      directory: `目录/${GLOBAL_ID}`,
      trigger: 'manual',
      kind: 'builtin',
      domain: 'global',
    })
    expect(byId.get(WRITER_ID)).toMatchObject({ kind: 'builtin', directory: `目录/${WRITER_ID}` })
    // 自定义缺省 scope=novel：不过滤，kind 与展示名取注册记录
    expect(byId.get('custom-default')).toEqual({
      agentId: 'custom-default',
      label: '缺省自定义',
      directory: '目录/custom-default',
      trigger: 'manual',
      kind: 'custom',
      domain: 'novel',
    })
  })

  it('自定义清单读取失败：按内置清单处理并留痕，仍返回内置过滤结果', async () => {
    mockListCustomAgents.mockRejectedValue(new Error('custom-agents.json 损坏'))
    mockEffectiveScopes.mockResolvedValue({})
    const agents = await listScopedAgents(scope => scope === 'list', decorate)
    expect(agents.map(agent => agent.agentId)).toEqual([GLOBAL_ID])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('自定义代理清单读取失败（按内置清单处理）'), expect.any(Error))
  })

  it('工作空间未就绪：只出内置清单且不读自定义注册表', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const agents = await listScopedAgents(scope => scope === 'list', decorate)
    expect(agents.map(agent => agent.agentId)).toEqual([GLOBAL_ID])
    expect(mockListCustomAgents).not.toHaveBeenCalled()
  })
})
