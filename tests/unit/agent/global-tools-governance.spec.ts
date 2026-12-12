/**
 * global-tools 治理与编排工具的单测（工具权限 / 恢复出厂 / 流水线族）。
 *
 * 覆盖各工具自身的契约面（会话守卫 → 参数校验 → 建卡 → 预览文案）：
 * - update_tool_bindings：未知代理与非法工具名在建卡前就拒（不浪费用户一次确认）；
 *   合法入参建卡（卡种 = 工具权限），工具清单经归一后落进卡片参数；
 * - factory_reset：建卡且预览必须同时写明「清除」与「保留」（小说产物保留）；
 * - create_pipeline：blocks 非 JSON 直接拒；tasks 快捷形态转成扁平任务区块树再建卡；
 * - run_pipeline / list_pipelines / pipeline_status：缺参与未知小说一律中文拒绝。
 *
 * mock 说明：
 * - dsh-tools 的 defineTool 以恒等替换（同 global-tools.spec.ts：被测对象是工具自身的
 *   防御分支，SDK 包装层的 schema 校验会先一步抛错，恒等直通才能触达这些分支）；
 * - fs/tool-binding-edit 的归一实现整体替身：本文件只测工具契约，条目归一细则由
 *   fs/tool-binding-edit 的专属单测与设置页保存路径覆盖；
 * - agent/tool-binding 的存量读取桩：预览「将移除」按该代理的真实落点求差（自定义代理
 *   的绑定在注册表记录内，读绑定矩阵会恒得空集）；
 * - fs/novel-ops 的 getNovelRecord 桩：按 novelId 返回记录或 null（未知小说分支）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type * as DshTools from '@deepseek-ai/dsh-tools'
import type * as NovelOps from '../../../src/main/fs/novel-ops.js'
import type * as WorkspaceInit from '../../../src/main/fs/workspace-init.js'
import { setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import {
  createUpdateToolBindingsTool,
  createFactoryResetTool,
  createListPipelinesTool,
  createCreatePipelineTool,
  createRunPipelineTool,
  createPipelineStatusTool,
  summarizePipelineRun,
} from '../../../src/main/agent/global-tools.js'
import { clearGlobalActions, getGlobalAction, listGlobalActions } from '../../../src/main/agent/global-action-store.js'
import { C } from '../../../src/shared/app-config.js'

const holders = vi.hoisted(() => ({
  workspaceRoot: '',
  mockGetNovelRecord: vi.fn(),
  mockNormalize: vi.fn(),
  mockLoadBindings: vi.fn(),
}))

vi.mock('@deepseek-ai/dsh-tools', async (importOriginal) => {
  const mod = await importOriginal<typeof DshTools>()
  return { ...mod, defineTool: (options: unknown) => options }
})

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd(), requestSingleInstanceLock: vi.fn(() => true) },
  utilityProcess: { fork: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  screen: { getPrimaryDisplay: vi.fn() },
}))

vi.mock('../../../src/main/fs/workspace-init.js', async (importOriginal) => {
  const mod = await importOriginal<typeof WorkspaceInit>()
  return { ...mod, getWorkspaceRoot: vi.fn(async () => holders.workspaceRoot || null) }
})

vi.mock('../../../src/main/fs/novel-ops.js', async (importOriginal) => {
  const mod = await importOriginal<typeof NovelOps>()
  return { ...mod, getNovelRecord: holders.mockGetNovelRecord }
})

vi.mock('../../../src/main/fs/tool-binding-edit.js', () => ({
  normalizeAgentToolBindings: holders.mockNormalize,
}))

// 存量读取桩：预览的「将移除」按该代理的真实落点求差（自定义代理在注册表记录内）
vi.mock('../../../src/main/agent/tool-binding.js', () => ({
  loadAgentToolBindings: holders.mockLoadBindings,
}))

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../src/main/logger.js')>()
  return { ...mod, writeLog: vi.fn() }
})

/** 恒等 defineTool 产物的最小契约面 */
interface RawTool {
  name: string
  output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>
}

const toolBindingsTool = createUpdateToolBindingsTool() as unknown as RawTool
const factoryResetTool = createFactoryResetTool() as unknown as RawTool
const listPipelinesTool = createListPipelinesTool() as unknown as RawTool
const createPipelineTool = createCreatePipelineTool() as unknown as RawTool
const runPipelineTool = createRunPipelineTool() as unknown as RawTool
const pipelineStatusTool = createPipelineStatusTool() as unknown as RawTool

const SESSION = 'sess-governance-1'
const NO_IDENTITY_PAYLOAD = { code: 'EAGENT_SESSION', message: '会话未初始化' }

let agentDir: string
let workspaceRoot: string

function identity(): AgentIdentity {
  return {
    agentId: C().globalAssistant.agentId,
    cwd: workspaceRoot,
    agentDir,
    scope: {
      novelId: C().globalAssistant.sessionId,
      sessionId: SESSION,
      taskId: 'task-1',
      hostSurface: 'list',
    },
    allowedTools: [],
  }
}

function run(tool: RawTool, args: Record<string, unknown>): Promise<string> {
  // 身份经 dsh-tools 的身份桥登记在 agent 对象上（与产品同口径）
  const agent = {} as Agent
  setAgentIdentity(agent, identity())
  return tool.execute(args, { agent } as unknown as ToolRunContext)
}

function parsed(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>
}

const authoringBlocks = (): Array<Record<string, unknown>> => [
  ...(['worldview', 'characters', 'outline', 'body', 'review', 'publish'] as const)
    .map(id => ({ kind: 'task', id, goal: '创作', agentId: 'writer', writes: [`${id}/result.md`] })),
  { kind: 'task', id: 'assessment', goal: '评估', agentId: 'general', mode: 'readonly' },
  { kind: 'task', id: 'completion', goal: '核验', agentId: 'general', mode: 'readonly' },
]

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
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-governance-tools-'))
  agentDir = join(workspaceRoot, '.inkmind')
  await mkdir(agentDir, { recursive: true })
  holders.workspaceRoot = workspaceRoot
  holders.mockGetNovelRecord.mockReset()
  holders.mockGetNovelRecord.mockImplementation(async (_root: string, novelId: string) => (
    novelId === 'novel-1'
      ? { id: 'novel-1', name: '测试书', path: join(workspaceRoot, 'novel-1') }
      : null
  ))
  holders.mockNormalize.mockReset()
  holders.mockNormalize.mockImplementation(async (_dir: string, _agentId: string, entries: readonly string[]) => [...entries])
  holders.mockLoadBindings.mockReset()
  holders.mockLoadBindings.mockResolvedValue([])
  clearGlobalActions()
})

afterEach(async () => {
  const { rmWithRetry } = await import('../../helpers/cleanup')
  await rmWithRetry(workspaceRoot).catch(() => undefined)
})

describe('会话守卫（无身份一律拒）', () => {
  it('六个治理与编排工具都返回 EAGENT_SESSION', async () => {
    for (const tool of [toolBindingsTool, factoryResetTool, listPipelinesTool, createPipelineTool, runPipelineTool, pipelineStatusTool]) {
      const result = parsed(await tool.execute({}, { agent: {} } as unknown as ToolRunContext))
      expect(result, tool.name).toEqual(NO_IDENTITY_PAYLOAD)
    }
  })
})

describe('update_tool_bindings（工具权限）', () => {
  it('未知代理 → EAGENT_MODEL（不建卡）', async () => {
    const result = parsed(await run(toolBindingsTool, { agentId: 'ghost-agent', toolNames: ['read'] }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('代理 ID 无效')
    expect(listGlobalActions()).toEqual([])
  })

  it('toolNames 非数组 → EAGENT_MODEL；含非字符串条目 → EAGENT_MODEL', async () => {
    expect(parsed(await run(toolBindingsTool, { agentId: 'research' })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(toolBindingsTool, { agentId: 'research', toolNames: ['read', 42] })).code).toBe('EAGENT_MODEL')
  })

  it('合法入参 → 建卡（卡种=工具权限）且工具清单取归一后的结果', async () => {
    holders.mockNormalize.mockResolvedValue(['read', 'write'])
    const result = parsed(await run(toolBindingsTool, { agentId: 'research', toolNames: ['read', 'write'] }))
    expect(result.ok).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('updateToolBindings')
    expect(card?.status).toBe('pending')
    expect(card?.params).toMatchObject({ agentId: 'research', toolNames: ['read', 'write'] })
    // 预览必须写明代理与工具数量（用户确认前要看清改什么）
    expect(card?.preview.join('\n')).toContain('research')
    expect(card?.preview.join('\n')).toContain('工具权限：2 个')
  })

  it('预览的「将移除」取该代理的真实存量（自定义代理在注册表记录内，矩阵里没有它的行）', async () => {
    holders.mockNormalize.mockResolvedValue(['read'])
    holders.mockLoadBindings.mockResolvedValueOnce(['read', 'write'])
    const result = parsed(await run(toolBindingsTool, { agentId: 'research', toolNames: ['read'] }))
    expect(result.ok).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.preview.join('\n')).toContain('将移除：write')
    expect(holders.mockLoadBindings).toHaveBeenCalledWith(agentDir, 'research')
  })

  it('归一失败（工具名非法）→ EAGENT_MODEL，不建卡', async () => {
    holders.mockNormalize.mockRejectedValue(new Error('工具不存在或当前不可用: nope'))
    const result = parsed(await run(toolBindingsTool, { agentId: 'research', toolNames: ['nope'] }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('工具不存在或当前不可用')
    expect(listGlobalActions()).toEqual([])
  })
})

describe('factory_reset（恢复出厂设置）', () => {
  it('建卡且预览写明清除范围与保留范围（小说产物保留）', async () => {
    const result = parsed(await run(factoryResetTool, {}))
    expect(result.ok).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('factoryReset')
    const preview = card?.preview.join('\n') ?? ''
    expect(preview).toContain('清除')
    expect(preview).toContain('保留')
    expect(preview).toContain('小说产物')
    expect(preview).toContain('小说产物')
  })
})

describe('create_pipeline（创建流水线）', () => {
  it('blocks 非 JSON 文本 → EAGENT_MODEL（不建卡）', async () => {
    const result = parsed(await run(createPipelineTool, { novelId: 'novel-1', name: 'p1', blocks: '{不是 JSON' }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('JSON')
  })

  it('未知小说 → EAGENT_MODEL', async () => {
    const result = parsed(await run(createPipelineTool, { novelId: 'ghost', name: 'p1', tasks: [] }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('小说不存在')
  })

  it('tasks 快捷形态 → 扁平任务区块树并建卡', async () => {
    const result = parsed(await run(createPipelineTool, {
      novelId: 'novel-1',
      name: '验收流水线',
      tasks: [{ goal: '写一行字', agentId: 'general', writes: ['资料库/x.txt'] }],
    }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('createPipeline')
    const params = card?.params as { blocks: Array<{ kind: string; goal: string; agentId: string; writes: string[] }> }
    expect(params.blocks).toHaveLength(1)
    expect(params.blocks[0]).toMatchObject({ kind: 'task', goal: '写一行字', agentId: 'general', writes: ['资料库/x.txt'] })
  })

  it('持续创作配置保留到确认卡，预览明确单元按代次动态生成', async () => {
    const authoring = authoringConfig()
    const result = parsed(await run(createPipelineTool, {
      novelId: 'novel-1', name: '持续创作', blocks: JSON.stringify(authoringBlocks()), authoring,
    }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('createPipeline')
    expect((card?.params as { authoring: unknown }).authoring).toEqual(authoring)
    expect(card?.preview.join('|')).toContain('执行单元按代次动态规划')
  })

  it('持续创作配置显式 null 在建卡前拒绝，不浪费确认次数', async () => {
    const result = parsed(await run(createPipelineTool, {
      novelId: 'novel-1', name: '持续创作', blocks: JSON.stringify(authoringBlocks()), authoring: null,
    }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('自动创作配置无效')
    expect(listGlobalActions()).toEqual([])
  })

  it('blocks 全功能形态（任务/循环/分组）→ 预览行逐区块给出形态', async () => {
    const blocks = [
      { kind: 'task', id: 't1', goal: '写第一章', agentId: 'writer' },
      {
        kind: 'loop',
        id: 'l1',
        source: { kind: 'chapters', from: 'body' },
        select: { only: 'missing' },
        children: [{ kind: 'task', id: 't2', goal: '续写', agentId: 'writer' }],
      },
      {
        kind: 'group',
        id: 'g1',
        mode: 'parallel',
        children: [{ kind: 'task', id: 't3', goal: '检查', agentId: 'general' }],
      },
    ]
    const result = parsed(await run(createPipelineTool, { novelId: 'novel-1', name: '全功能流水线', blocks: JSON.stringify(blocks) }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    const preview = card?.preview.join('|') ?? ''
    expect(preview).toContain('任务：写第一章（writer）')
    expect(preview).toContain('循环：来源 chapters（仅 missing）')
    expect(preview).toContain('分组：并发')
  })
})

describe('run_pipeline / list_pipelines / pipeline_status', () => {
  it('run_pipeline 缺 novelId / pipelineId → EAGENT_MODEL', async () => {
    expect(parsed(await run(runPipelineTool, { pipelineId: 'p1' })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(runPipelineTool, { novelId: 'novel-1' })).code).toBe('EAGENT_MODEL')
  })

  it('run_pipeline 的范围参数非法 → EAGENT_MODEL（limit 非整数 / only 非法）', async () => {
    expect(parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: 'p1', limit: 1.5 })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: 'p1', limit: 0 })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: 'p1', from: 0 })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: 'p1', only: 'nope' })).code).toBe('EAGENT_MODEL')
  })

  it('未知小说 → EAGENT_MODEL', async () => {
    expect(parsed(await run(runPipelineTool, { novelId: 'ghost', pipelineId: 'p1' })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(listPipelinesTool, { novelId: 'ghost' })).code).toBe('EAGENT_MODEL')
    expect(parsed(await run(pipelineStatusTool, { novelId: 'ghost', runId: 'r1' })).code).toBe('EAGENT_MODEL')
  })

  it('流水线存在 → 建卡（预览给出小说、流水线与区块数，运行由用户确认后启动）', async () => {
    const { createPipeline } = await import('../../../src/main/pipeline/definition-store.js')
    const novelPath = join(workspaceRoot, 'novel-1')
    await mkdir(novelPath, { recursive: true })
    const created = await createPipeline(novelPath, {
      novelId: 'novel-1',
      name: '章节流水线',
      blocks: [{ kind: 'task', id: 't1', goal: '写第一章', agentId: 'writer' }],
    })
    const result = parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: created.id }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('runPipeline')
    const preview = card?.preview.join('|') ?? ''
    expect(preview).toContain('小说：测试书')
    expect(preview).toContain('流水线：章节流水线')
    expect(preview).toContain('区块数：1')
  })

  it('持续创作流水线运行预览明确首次 unitKeys 为空、实际单元动态生成', async () => {
    const { createPipeline } = await import('../../../src/main/pipeline/definition-store.js')
    const novelPath = join(workspaceRoot, 'novel-1')
    await mkdir(novelPath, { recursive: true })
    const created = await createPipeline(novelPath, {
      novelId: 'novel-1', name: '持续创作', blocks: authoringBlocks(), authoring: authoringConfig(),
    })
    const result = parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: created.id }))
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const card = getGlobalAction(String(result.actionId))
    expect(card?.kind).toBe('runPipeline')
    const preview = card?.preview.join('|') ?? ''
    expect(preview).toContain('实际单元由规划器按代次生成')
    expect(preview).toContain('首次启动的 unitKeys 为空')
  })

  it('流水线不存在 → EAGENT_MODEL（不建卡）', async () => {
    const result = parsed(await run(runPipelineTool, { novelId: 'novel-1', pipelineId: 'no-such-pipeline' }))
    expect(result.code).toBe('EAGENT_MODEL')
    expect(String(result.message)).toContain('流水线不存在')
  })
})

describe('summarizePipelineRun（运行结果摘要）', () => {
  it('逐单元汇总状态/产物/错误/输出，并带运行级字段', () => {
    const summary = summarizePipelineRun({
      runId: 'run-1',
      pipelineId: 'pl-1',
      novelId: 'nv-1',
      status: 'completed',
      startedAt: 1,
      finishedAt: 2,
      plannedUnitCount: 2,
      units: {
        u1: { key: 'u1', status: 'completed', agentId: 'writer', fileChanges: [{ filePath: '正文/0001.txt' }], output: '产出内容' },
        u2: { key: 'u2', status: 'failed', agentId: 'writer', error: '写盘失败' },
      },
    } as never) as { runId: string; status: string; units: Array<{ key: string; status: string; files: string[]; error?: string; output?: string }> }
    expect(summary.runId).toBe('run-1')
    expect(summary.status).toBe('completed')
    expect(summary.units).toHaveLength(2)
    expect(summary.units[0]).toMatchObject({ key: 'u1', status: 'completed', files: ['正文/0001.txt'], output: '产出内容' })
    expect(summary.units[1]).toMatchObject({ key: 'u2', status: 'failed', error: '写盘失败' })
  })

  it('无单元时给空清单（运行记录读取失败的回执也据此成文）', () => {
    const summary = summarizePipelineRun({
      runId: 'run-2', pipelineId: 'pl-1', novelId: 'nv-1', status: 'running', startedAt: 1, plannedUnitCount: 0,
    } as never) as { units: unknown[]; finishedAt?: number }
    expect(summary.units).toEqual([])
    expect(summary.finishedAt).toBeUndefined()
  })
})
