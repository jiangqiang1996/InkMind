/**
 * 全局助手的确认卡执行器（ipc/global-assistant）单测：
 *
 * 「模型永远无法静默改全局配置」这条产品姿态的执行半边——建卡后由用户确认，
 * 执行器在确认时刻才落盘/创建/清除。本文件钉住九类变更型执行器的行为：
 *   · 参数非法 → 执行失败（failed + 中文原因），不落盘；
 *   · 作用域硬闸（列表页专用工具不得授予非列表作用域代理）；
 *   · 成功 → 落盘/创建 + 广播（技能绑定 / 模型清单）；
 *   · 忙判定（流水线在途 / 导入在途 → 恢复出厂被拒）。
 *
 * 真实 global-action-store 单例（建卡 → 确认 → 异步终态）走产品同一条链路。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '@shared/app-config'
import type { GlobalActionCard, GlobalActionKind } from '@shared/types/global-assistant'

const h = vi.hoisted(() => ({
  root: '',
  novel: { id: 'nv-1', name: '书甲', path: '/ws/nv-1' } as { id: string; name: string; path: string } | null,
  resetReport: { removedEntries: ['a', 'b'] },
  createNovel: vi.fn(async (_root: string, args: { name?: string; kind?: 'novel' | 'screenplay'; sourceNovelId?: string }): Promise<Record<string, unknown>> => ({
    id: 'nv-new', name: args.name ?? '新书', path: '/ws/nv-new', kind: args.kind ?? 'novel',
  })),
  updateToolBindings: vi.fn(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  })),
  capabilities: new Map<string, { run: (args: Record<string, unknown>) => Promise<unknown> }>(),
  pipeline: { id: 'pl-1', name: '章节流水线', blocks: [{ kind: 'task', id: 't1', goal: '写', agentId: 'writer' }] } as Record<string, unknown> | null,
  run: { runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'completed', startedAt: 1, plannedUnitCount: 1, units: {} } as Record<string, unknown> | null,
  liveRun: { runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'completed', startedAt: 1, plannedUnitCount: 1, units: {} } as Record<string, unknown> | null,
  activeRun: false,
  resetCalls: [] as string[],
  closedWindows: 0,
  reloadConstants: 0,
  invalidateSkills: 0,
  createPipeline: vi.fn(async (_cwd: string, args: { name: string; blocks: unknown[]; authoring?: unknown }) => ({
    id: 'pl-new', name: args.name, blocks: args.blocks, ...(args.authoring ? { authoring: args.authoring } : {}),
  })),
  getPipeline: vi.fn(async () => h.pipeline),
  compilePlan: vi.fn(async () => ({ plan: { units: [] } })),
  createAuthoringPlan: vi.fn(() => ({
    units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] },
  })),
  assertPipelineRunInput: vi.fn(),
  engineBegin: vi.fn(() => ({ settled: async () => undefined })),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { isPackaged: false, getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => h.root),
  getAppConfigPath: vi.fn(() => '/cfg/app.json'),
  readAppConfigStrict: vi.fn(async () => ({
    workspaceRoot: h.root,
    novels: [{ id: 'nv-1', name: '书甲', path: join(h.root, 'nv-1') }],
  })),
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  getNovelRecord: vi.fn(async () => h.novel),
  createNovel: h.createNovel,
  listNovels: vi.fn(async () => []),
}))

vi.mock('../../../src/main/pipeline/definition-store.js', () => ({
  validatePipelineBlocks: vi.fn((blocks: unknown) => blocks),
  assertBlockAgentsRegistered: vi.fn(async () => undefined),
  createPipeline: h.createPipeline,
  getPipeline: h.getPipeline,
  assertPipelineRunInput: h.assertPipelineRunInput,
  createAuthoringPlan: h.createAuthoringPlan,
}))

vi.mock('../../../src/main/pipeline/compile.js', () => ({
  compilePlan: h.compilePlan,
}))

vi.mock('../../../src/main/pipeline/run-registry.js', () => ({
  hasActiveRun: vi.fn(() => h.activeRun),
  hasActiveRunForPipeline: vi.fn(() => false),
  activeRunHandle: vi.fn(() => undefined),
  liveRun: vi.fn(() => h.liveRun),
}))

vi.mock('../../../src/main/pipeline/engine.js', () => ({
  Engine: {
    begin: h.engineBegin,
  },
  cancelPipelineAutoResume: vi.fn(),
}))

vi.mock('../../../src/main/pipeline/records.js', () => ({
  newRunId: vi.fn(() => 'run-1'),
  readRun: vi.fn(async () => h.run),
  hasForeignLiveLease: vi.fn(async () => false),
  hasPausedRun: vi.fn(async () => false),
  // 恢复路径租约先行（command-bus 取得启动锁后立即起租约）：流水线执行器经总线起跑会触达
  startRunLease: vi.fn(() => undefined),
  endRunLease: vi.fn(() => undefined),
}))
// 本文件只验确认卡执行器；跨进程内核锁由 start-lock 自己的单测负责，不在执行器用例里真实竞争。
vi.mock('../../../src/main/pipeline/start-lock.js', () => ({
  acquirePipelineStartLock: vi.fn(() => true),
  releasePipelineStartLock: vi.fn(),
}))
vi.mock('../../../src/main/fs/factory-reset.js', () => ({
  resetWorkspaceToFactory: vi.fn(async (root: string) => {
    h.resetCalls.push(root)
    return h.resetReport
  }),
}))

vi.mock('../../../src/main/fs/agent-config.js', () => ({
  effectiveScopes: vi.fn(async () => ({})),
  defaultScopeFor: vi.fn(() => 'both'),
  effectiveToolBindings: vi.fn(async () => ({})),
  persistToolBindings: vi.fn(async () => undefined),
  persistSkillBindings: vi.fn(async () => undefined),
}))

vi.mock('../../../src/main/fs/tool-binding-edit.js', () => ({
  updateAgentToolBindings: h.updateToolBindings,
}))

vi.mock('../../../src/main/agent/import-staging.js', () => ({
  isImportRunning: vi.fn(() => false),
  isImportBusy: vi.fn(async () => false),
  resolveImportSources: vi.fn(async () => []),
  attachImportStagingWindowManager: vi.fn(),
}))

vi.mock('../../../src/main/active-window-manager.js', () => ({
  getActiveWindowManager: vi.fn(() => ({
    registerBackgroundCwd: vi.fn(),
    unregisterBackgroundCwd: vi.fn(),
    broadcastRendererConfigChanged: vi.fn(),
    getListWebContents: vi.fn(() => ({ send: vi.fn() })),
    getNovelWebContents: vi.fn(() => ({ send: vi.fn() })),
  })),
}))

vi.mock('../../../src/main/agent/global-capability-tools.js', () => ({
  capabilityOf: (name: string) => h.capabilities.get(name),
}))

vi.mock('../../../src/main/app-config.js', () => ({
  reloadAppConstants: vi.fn(() => { h.reloadConstants += 1 }),
  isLoaderProtectedConfigPath: vi.fn(() => false),
}))

vi.mock('../../../src/main/theme.js', () => ({ initThemeFromConfig: vi.fn(async () => undefined) }))
vi.mock('../../../src/main/skills/skill-provider.js', () => ({ invalidateSkillCatalog: vi.fn(() => { h.invalidateSkills += 1 }) }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

import { registerGlobalAssistantIpc } from '../../../src/main/ipc/global-assistant.js'
import { clearGlobalActions, getGlobalAction, saveGlobalAction, startGlobalAction } from '../../../src/main/agent/global-action-store.js'
import type { WindowManager } from '../../../src/main/window-manager'

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
  broadcastNovelsChanged: vi.fn(),
  closeAllNovelWindows: vi.fn(async () => { h.closedWindows += 1 }),
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  onNovelWindowClosed: vi.fn(),
} as unknown as WindowManager

/** 建卡 → 确认 → 等终态（真实 store 链路） */
async function confirmAndRun(kind: GlobalActionKind, params: unknown): Promise<GlobalActionCard> {
  const card = saveGlobalAction({ kind, params: params as never, preview: [] })
  startGlobalAction(card.id)
  for (let i = 0; i < 200; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    const current = getGlobalAction(card.id)
    if (current !== null && (current.status === 'executed' || current.status === 'failed')) return current
  }
  throw new Error(`确认卡未收口：${kind}`)
}

const authoringConfig = () => ({
  version: 1,
  mode: 'continuous',
  assessmentBlockId: 'assessment',
  assessmentAgentId: 'general',
  completionBlockId: 'completion',
  completionAgentId: 'general',
  stages: (['worldview', 'characters', 'outline', 'body', 'review', 'publish'] as const)
    .map(phase => ({ phase, blockIds: [phase], batchSize: 1 })),
  maxGenerations: 5,
  noProgressLimit: 2,
})

beforeEach(async () => {
  vi.clearAllMocks()
  clearGlobalActions()
  h.root = await mkdtemp(join(tmpdir(), 'inkmind-executors-'))
  await mkdir(join(h.root, '.inkmind'), { recursive: true })
  h.novel = { id: 'nv-1', name: '书甲', path: join(h.root, 'nv-1') }
  h.updateToolBindings.mockImplementation(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  }))
  h.capabilities = new Map()
  h.pipeline = { id: 'pl-1', name: '章节流水线', blocks: [{ kind: 'task', id: 't1', goal: '写', agentId: 'writer' }] }
  h.run = { runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'completed', startedAt: 1, plannedUnitCount: 1, units: {} }
  h.liveRun = h.run
  h.activeRun = false
  h.resetCalls = []
  h.closedWindows = 0
  h.reloadConstants = 0
  h.invalidateSkills = 0
  registerGlobalAssistantIpc(mockWindowManager)
})

describe('确认卡执行器 · 工具权限（updateToolBindings）', () => {
  it('参数非法 → 失败并给中文原因（不落盘）', async () => {
    const card = await confirmAndRun('updateToolBindings', { agentId: 123 })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('工具权限参数无效')
  })

  it('代理 ID 无效 → 失败（不广播）', async () => {
    h.updateToolBindings.mockRejectedValueOnce(new Error('代理 ID 无效: ghost'))
    const card = await confirmAndRun('updateToolBindings', { agentId: 'ghost', toolNames: ['read'] })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('代理 ID 无效')
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('成功：委派统一编排器并按落点广播（绑定矩阵 ↔ 自定义代理注册表）', async () => {
    const card = await confirmAndRun('updateToolBindings', { agentId: 'general', toolNames: ['read', 'write'] })
    expect(card.status).toBe('executed')
    expect(h.updateToolBindings).toHaveBeenCalledWith(join(h.root, '.inkmind'), 'general', ['read', 'write'])
    expect(card.result?.message).toContain('通用代理')
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('自定义代理：广播 customAgents（自定义代理面板据此刷新）', async () => {
    h.updateToolBindings.mockResolvedValueOnce({
      agentId: 'my-agent', label: '我的代理', toolNames: ['read'], target: 'custom',
    })
    const card = await confirmAndRun('updateToolBindings', { agentId: 'my-agent', toolNames: ['read'] })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('我的代理')
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('作用域硬闸：列表页专用工具不得授予非列表作用域代理（错误原样上报）', async () => {
    h.updateToolBindings.mockRejectedValueOnce(
      new Error(C().agents.bindingRejectListOnly.replace('{tool}', 'list_novels')),
    )
    const card = await confirmAndRun('updateToolBindings', { agentId: 'general', toolNames: ['list_novels'] })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('list_novels')
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })
})

describe('确认卡执行器 · 建作品（createNovel / createScreenplay）', () => {
  beforeEach(() => {
    h.createNovel.mockClear()
    h.createNovel.mockImplementation(async (_root, args) => ({
      id: args.kind === 'screenplay' ? 'sp-new' : 'nv-new',
      name: args.name ?? '新书',
      path: args.kind === 'screenplay' ? '/ws/sp-new' : '/ws/nv-new',
      kind: args.kind ?? 'novel',
    }))
  })

  it('createNovel 保持小说类型与既有回执文案', async () => {
    const card = await confirmAndRun('createNovel', { name: '新书', drafts: [] })
    expect(card.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(h.root, { name: '新书' }, '/cfg/app.json')
    expect(card.result?.message).toContain('小说「新书」已创建')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
  })

  it('createScreenplay：按剧本类型建项目，并透传 sourceNovelId（基于已有小说转换）', async () => {
    h.createNovel.mockResolvedValueOnce({
      id: 'sp-new', name: '改编剧本', path: '/ws/sp-new', kind: 'screenplay',
      derivedFrom: { id: 'nv-1', name: '书甲', kind: 'novel' },
    })
    const card = await confirmAndRun('createScreenplay', {
      name: '改编剧本', kind: 'screenplay', sourceNovelId: 'nv-1', drafts: [],
    })
    expect(card.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(
      h.root,
      { name: '改编剧本', kind: 'screenplay', sourceNovelId: 'nv-1' },
      '/cfg/app.json',
    )
    expect(card.result?.message).toContain('剧本「改编剧本」已创建')
    expect(card.result?.message).toContain('来源小说《书甲》参考已复制到 资料库/来源小说/')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('create_novel + kind=screenplay 同样按剧本类型执行；sourceNovelId 非字符串在执行期拒绝', async () => {
    const viaNovelKind = await confirmAndRun('createNovel', { name: '短剧', kind: 'screenplay', drafts: [] })
    expect(viaNovelKind.status).toBe('executed')
    expect(h.createNovel).toHaveBeenCalledWith(h.root, { name: '短剧', kind: 'screenplay' }, '/cfg/app.json')
    const invalid = await confirmAndRun('createScreenplay', { name: '坏参数', sourceNovelId: 123, drafts: [] })
    expect(invalid.status).toBe('failed')
    expect(invalid.result?.message).toContain('来源作品参数无效')
  })
})

describe('确认卡执行器 · 恢复出厂（factoryReset）', () => {
  it('成功：清盘 + 重载常量 + 技能目录失效 + 广播', async () => {
    const card = await confirmAndRun('factoryReset', {})
    expect(card.status).toBe('executed')
    expect(h.resetCalls).toEqual([h.root])
    expect(h.closedWindows).toBe(1)
    expect(h.reloadConstants).toBe(1)
    expect(h.invalidateSkills).toBe(1)
    expect(card.result?.message).toContain('全部小说产物')
  })

  it('忙判定：流水线在途 → 拒绝清盘（不关窗、不清盘）', async () => {
    h.activeRun = true
    const card = await confirmAndRun('factoryReset', {})
    expect(card.status).toBe('failed')
    expect(card.result?.message).toBe(C().factoryReset.ui.busy)
    expect(h.resetCalls).toEqual([])
    expect(h.closedWindows).toBe(0)
  })
})

describe('确认卡执行器 · 流水线（createPipeline / runPipeline）', () => {
  it('create_pipeline 参数非法 → 失败（不建流水线）', async () => {
    const card = await confirmAndRun('createPipeline', { novelId: 1 })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('流水线创建参数无效')
  })

  it('create_pipeline 小说不存在 → 失败', async () => {
    h.novel = null
    const card = await confirmAndRun('createPipeline', { novelId: 'ghost', name: 'p', blocks: [] })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('小说不存在')
  })

  it('create_pipeline 成功：建流水线并回报区块数', async () => {
    const card = await confirmAndRun('createPipeline', { novelId: 'nv-1', name: '新流水线', blocks: [{ kind: 'task', id: 't1', goal: '写', agentId: 'writer' }] })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('新流水线')
  })

  it('create_pipeline 持续创作配置透传创建层，并按动态模式回报', async () => {
    const authoring = authoringConfig()
    const blocks = [{}]
    const card = await confirmAndRun('createPipeline', { novelId: 'nv-1', name: '持续创作', blocks, authoring })
    expect(card.status).toBe('executed')
    expect(h.createPipeline).toHaveBeenCalledWith(join(h.root, 'nv-1'), expect.objectContaining({ blocks, authoring }))
    expect(card.result?.message).toContain('实际执行单元将按代次动态规划')
  })

  it('create_pipeline 持续创作配置显式 null 由创建层拒绝，卡片失败', async () => {
    h.createPipeline.mockRejectedValueOnce(new Error('自动创作配置无效'))
    const card = await confirmAndRun('createPipeline', { novelId: 'nv-1', name: '持续创作', blocks: [], authoring: null })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('自动创作配置无效')
    expect(h.createPipeline).toHaveBeenCalledWith(join(h.root, 'nv-1'), expect.objectContaining({ authoring: null }))
  })

  it('run_pipeline 参数非法 / 小说不存在 / 流水线不存在 → 失败', async () => {
    expect((await confirmAndRun('runPipeline', { novelId: 1 })).status).toBe('failed')
    h.novel = null
    expect((await confirmAndRun('runPipeline', { novelId: 'ghost', pipelineId: 'pl-1' })).status).toBe('failed')
    h.novel = { id: 'nv-1', name: '书甲', path: join(h.root, 'nv-1') }
    h.pipeline = null
    expect((await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-x' })).status).toBe('failed')
  })

  it('run_pipeline 成功：等运行收口后回报终态与单元数', async () => {
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-1' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('运行 ID：run-1')
  })

  it('run_pipeline 持续创作不静态编译，传空计划与作者定义并等待收口', async () => {
    h.pipeline = {
      id: 'pl-continuous', name: '持续创作', blocks: [], authoring: authoringConfig(),
    }
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-continuous', input: '继续创作' })
    expect(card.status).toBe('executed')
    expect(h.compilePlan).not.toHaveBeenCalled()
    expect(h.createAuthoringPlan).toHaveBeenCalledTimes(1)
    expect(h.assertPipelineRunInput).toHaveBeenCalledWith({ input: '继续创作' })
    expect(h.engineBegin).toHaveBeenCalledWith(expect.objectContaining({
      pipelineId: 'pl-continuous',
      params: { input: '继续创作' },
      compiled: { plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } } },
      authoringDefinition: h.pipeline,
    }))
    expect(card.result?.message).toContain('运行 ID：run-1')
  })

  it('run_pipeline 成功且有失败单元：回执逐状态计数、失败单元、产物与终止原因完整', async () => {
    h.run = {
      runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'failed', startedAt: 1, finishedAt: 2,
      plannedUnitCount: 7, terminalReason: '失败即停',
      units: {
        u1: { key: 'u1', status: 'completed', agentId: 'writer', fileChanges: [{ filePath: '正文/0001.txt' }] },
        u2: { key: 'u2', status: 'failed', agentId: 'writer', error: '写盘失败' },
        u3: { key: 'u3', status: 'satisfied', agentId: 'writer' },
        u4: { key: 'u4', status: 'skipped', agentId: 'writer' },
        u5: { key: 'u5', status: 'interrupted', agentId: 'writer' },
        u6: { key: 'u6', status: 'running', agentId: 'writer' },
        u7: { key: 'u7', status: 'pending', agentId: 'writer' },
      },
    }
    h.liveRun = h.run
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-1' })
    expect(card.status).toBe('failed')
    const message = card.result?.message ?? ''
    expect(message).toContain('终止原因：失败即停')
    expect(message).toContain('失败单元：u2（写盘失败）')
    expect(message).toContain('产物：正文/0001.txt')
    expect(message).toContain('单元：7 个（等待中 1，进行中 1，已完成 1，已满足 1，失败 1，已跳过 1，被中断 1）')
  })

  it('run_pipeline completed_with_warnings 算成功，只读 reportPath 计入产物', async () => {
    h.run = {
      runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'completed_with_warnings', startedAt: 1, finishedAt: 2,
      plannedUnitCount: 2,
      units: {
        u1: { key: 'u1', status: 'completed', agentId: 'writer', reportPath: 'pipeline-runs/run-1/reports/u1.md' },
        u2: {
          key: 'u2', status: 'satisfied', agentId: 'writer',
          acceptance: { reportPath: 'pipeline-runs/run-1/reports/u2.md' },
        },
      },
    }
    h.liveRun = h.run
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-1' })
    expect(card.status).toBe('executed')
    const message = card.result?.message ?? ''
    expect(message).toContain('运行完成（有警告）')
    expect(message).toContain('产物：pipeline-runs/run-1/reports/u1.md、pipeline-runs/run-1/reports/u2.md')
  })

  it('run_pipeline 暂停回执带原因与下次重试时间', async () => {
    h.run = {
      runId: 'run-1', pipelineId: 'pl-1', novelId: 'nv-1', status: 'paused', startedAt: 1,
      pauseReason: 'network', retryAt: '2026-11-29T12:34:00.000Z', plannedUnitCount: 1,
      units: { u1: { key: 'u1', status: 'interrupted', agentId: 'writer' } },
    }
    h.liveRun = h.run
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-1' })
    expect(card.status).toBe('failed')
    const message = card.result?.message ?? ''
    expect(message).toContain('运行已暂停')
    expect(message).toContain(`暂停原因：${C().pipeline.ui.pauseNetwork}`)
    expect(message).toContain('下次重试：')
    expect(message).toContain('2026')
  })

  it('run_pipeline 运行记录读不出来：如实回报（请到流水线抽屉查看）', async () => {
    h.liveRun = null
    h.run = null
    const card = await confirmAndRun('runPipeline', { novelId: 'nv-1', pipelineId: 'pl-1' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('运行记录读取失败')
  })
})

describe('确认卡执行器 · 设置段与自定义代理、插件（能力清单同一执行体）', () => {
  it('set_setting 参数非法 → 失败', async () => {
    const card = await confirmAndRun('setSetting', { namespace: 1 })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('设置段参数无效')
  })

  it('set_setting 成功：调能力清单同一执行体并回报已更新', async () => {
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('set_setting', { run })
    const card = await confirmAndRun('setSetting', { namespace: 'writing', section: { chapterWords: '2100-2500' } })
    expect(card.status).toBe('executed')
    expect(run).toHaveBeenCalledWith({ namespace: 'writing', section: { chapterWords: '2100-2500' } })
    expect(card.result?.message).toContain('设置段「writing」已更新')
  })

  it('save_custom_agent：参数非法 → 失败；成功 → 回报代理名', async () => {
    expect((await confirmAndRun('saveCustomAgent', { id: 1 })).status).toBe('failed')
    h.capabilities.set('save_custom_agent', { run: vi.fn(async () => ({ id: 'c1', name: '自定义甲' })) })
    const card = await confirmAndRun('saveCustomAgent', { id: 'c1', name: '自定义甲', instructions: '做点事' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('自定义甲')
  })

  it('delete_custom_agent：参数非法 → 失败；成功 → 回报已删除', async () => {
    expect((await confirmAndRun('deleteCustomAgent', {})).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('delete_custom_agent', { run })
    const card = await confirmAndRun('deleteCustomAgent', { id: 'c1' })
    expect(card.status).toBe('executed')
    expect(run).toHaveBeenCalledWith({ id: 'c1' })
    expect(card.result?.message).toContain('已删除')
  })

  it('install_plugin：参数非法 → 失败；成功 → 回报已安装', async () => {
    expect((await confirmAndRun('installPlugin', { name: 'p' })).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('install_plugin', { run })
    const card = await confirmAndRun('installPlugin', { name: 'demo', files: [] })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('已安装')
  })

  it('remove_plugin：参数非法 → 失败；成功 → 回报已移除', async () => {
    expect((await confirmAndRun('removePlugin', {})).status).toBe('failed')
    const run = vi.fn(async () => ({ ok: true }))
    h.capabilities.set('remove_plugin', { run })
    const card = await confirmAndRun('removePlugin', { name: 'demo' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toContain('已移除')
  })

  it('能力清单缺项 → 失败（不静默放行）', async () => {
    const card = await confirmAndRun('setSetting', { namespace: 'writing', section: {} })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('能力清单缺少 set_setting')
  })

  it('确认卡状态广播失败不掀翻落盘回执（窗口销毁竞态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const manager = mockWindowManager as unknown as { getListWebContents: () => { send: () => void } }
    const original = manager.getListWebContents
    manager.getListWebContents = () => ({ send: () => { throw new Error('destroyed') } })
    try {
      const card = saveGlobalAction({ kind: 'setSetting', params: { namespace: 'writing', section: { chapterWords: '2000-3000' } } as never, preview: [] })
      expect(card.id).toBeTruthy()
      expect(warn).toHaveBeenCalled()
    } finally {
      manager.getListWebContents = original
      warn.mockRestore()
    }
  })
})

describe('确认卡执行器 · 版本回滚（rollbackVersion）', () => {
  it('参数非法与能力清单缺项：失败并给中文原因', async () => {
    const invalid = await confirmAndRun('rollbackVersion', { novelId: '', versionId: 'v1' })
    expect(invalid.status).toBe('failed')
    expect(invalid.result?.message).toContain('版本回滚参数无效')

    const missing = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1' })
    expect(missing.status).toBe('failed')
    expect(missing.result?.message).toContain('能力清单缺少 rollback_version')
  })

  it('回滚未执行（目标内容已变）：失败并提示重新查看版本', async () => {
    const run = vi.fn(async () => ({ success: false, reason: 'target changed' }))
    h.capabilities.set('rollback_version', { run })
    const card = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1' })
    expect(card.status).toBe('failed')
    expect(card.result?.message).toContain('回滚未执行（target changed）')
    expect(run).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v1' })
  })

  it('回滚成功：透传可选 content，回执附带落盘文件路径', async () => {
    const run = vi.fn(async () => ({ success: true, filePath: '正文/第一章.md' }))
    h.capabilities.set('rollback_version', { run })
    const card = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v1', content: '回滚后的正文' })
    expect(card.status).toBe('executed')
    expect(card.result?.message).toBe('版本已回滚：正文/第一章.md')
    expect(run).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v1', content: '回滚后的正文' })

    const noPath = vi.fn(async () => ({ success: true }))
    h.capabilities.set('rollback_version', { run: noPath })
    const plain = await confirmAndRun('rollbackVersion', { novelId: 'nv-1', versionId: 'v2' })
    expect(plain.status).toBe('executed')
    expect(plain.result?.message).toBe('版本已回滚')
    expect(noPath).toHaveBeenCalledWith({ novelId: 'nv-1', versionId: 'v2' })
  })
})
