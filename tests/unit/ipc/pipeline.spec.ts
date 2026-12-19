// 流水线 IPC 契约：入口校验、归属隔离、编排前置、并发互斥、续跑复核
//
// 编排合法性必须在烧 token 之前一次性给出：PLAN 与 RUN 走同一条 compilePlan，
// 因此本组用例对两个频道用同一组输入断言同一类拒绝，不允许出现「预览能过、运行才炸」。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, data: unknown) => Promise<unknown>>()
const engineState = {
  activeRuns: new Map<string, string>(),
  handles: new Map<string, { status: () => string; abort: () => void; settled: () => Promise<void>; pause?: (mode: string) => Promise<boolean> }>(),
  liveRuns: new Map<string, Record<string, unknown>>(),
  begins: [] as Array<Record<string, unknown>>,
  resumes: [] as Array<Record<string, unknown>>,
}

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, data: unknown) => Promise<unknown>) => { handlers.set(channel, handler) },
  },
}))

// 守卫走轻量登记表（engine 只在真正启动时动态加载）；运行启动仍断言到 engine.begin
vi.mock('../../../src/main/pipeline/run-registry.js', () => ({
  hasActiveRun: (novelId: string) => engineState.activeRuns.has(novelId),
  hasActiveRunForPipeline: (novelId: string, pipelineId: string) => engineState.activeRuns.get(novelId) === pipelineId,
  activeRunHandle: (novelId: string, runId: string) => engineState.handles.get(`${novelId}::${runId}`) ?? null,
  liveRun: (novelId: string, runId: string) => engineState.liveRuns.get(`${novelId}::${runId}`) ?? null,
  liveRunsForNovel: (novelId: string) => [...engineState.liveRuns.entries()]
    .filter(([key]) => key.startsWith(`${novelId}::`))
    .map(([, run]) => run),
}))

vi.mock('../../../src/main/pipeline/engine.js', () => ({
  cancelPipelineAutoResume: () => undefined,
  Engine: {
    begin: (input: Record<string, unknown>) => {
      engineState.begins.push(input)
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
    resume: (input: Record<string, unknown>) => {
      engineState.resumes.push(input)
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
  },
}))

const workspaceRoot = { current: null as string | null }
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: async () => workspaceRoot.current,
  getAppConfigPath: () => '/fake/config.json',
}))

const novelCwd = new Map<string, string>()
const senderNovel = new Map<object, string>()
// 窗口查询脚本：用于构造「首次查得到、再次查不到」的竞态（真实场景＝窗口在调用间隙被关掉）
const novelCwdScript = new Map<string, Array<string | null>>()
const rendererTrust = { known: true }
const windowManager = {
  getNovelCwd: (novelId: string) => {
    const script = novelCwdScript.get(novelId)
    if (script && script.length > 0) return script.shift() ?? null
    return novelCwd.get(novelId) ?? null
  },
  getNovelIdByWebContents: (sender: unknown) => senderNovel.get(sender as object) ?? null,
  isKnownRenderer: () => rendererTrust.known,
} as never

const { registerPipelineIpc } = await import('../../../src/main/ipc/pipeline.js')
const { C } = await import('../../../src/shared/app-config.js')
const { unitShardFileName } = await import('../../../src/main/pipeline/records.js')

const CH = {} as Record<string, string>
for (const key of Object.keys(C().ipcChannels)) CH[key] = (C().ipcChannels as unknown as Record<string, string>)[key]

let cwd: string
let agentDir: string

const task = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'task', id, goal: '做点事', agentId: 'writer', ...extra,
})

/** 可编译的单任务流水线：显式声明输出（判定与读取由编译期派生） */
const validBlock = (): Record<string, unknown> => task('a', {
  writes: ['总纲/00-总纲.md'],
})

const authoringBlocks = (): Record<string, unknown>[] => [
  ...(['worldview', 'characters', 'outline', 'review', 'publish'] as const).map(id => task(id, { writes: [`${id}/result.md`] })),
  {
    kind: 'group', id: 'body', mode: 'parallel', children: [
      task('body-a', { writes: ['正文/0001.md'] }),
      task('body-b', { writes: ['正文/0001.md'] }),
    ],
  },
  task('assessment', { agentId: 'general', mode: 'readonly' }),
  task('completion', { agentId: 'general', mode: 'readonly' }),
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

const call = (channel: string, data: unknown = {}, sender?: object): Promise<unknown> => {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`频道未注册：${channel}`)
  return handler({ sender }, data)
}

beforeEach(async () => {
  handlers.clear()
  engineState.activeRuns.clear()
  engineState.handles.clear()
  engineState.liveRuns.clear()
  engineState.begins = []
  engineState.resumes = []
  novelCwdScript.clear()
  rendererTrust.known = true
  senderNovel.clear()
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-pip-'))
  novelCwd.set('n1', cwd)
  agentDir = join(cwd, '.inkmind')
  workspaceRoot.current = cwd
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(agentDir, 'agents', 'custom-agents.json'), '{"agents":[]}', 'utf-8')
  registerPipelineIpc(windowManager)
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

const createPipeline = async (blocks: unknown[] = [validBlock()], name = '写章'): Promise<string> => {
  const result = await call(CH.PIPELINE_CREATE, { novelId: 'n1', name, blocks }) as { pipeline: { id: string } }
  return result.pipeline.id
}

/** 直接落一份运行摘要与单元分片（续跑来源与运行历史读取都靠它；单元结论恒在分片里）。
 *  分片文件名与读取侧同源（可读前缀 + 键哈希）；fingerprints 给定时写入单元指纹（复用裁决用）。 */
const seedRun = async (
  runId: string,
  pipelineId: string,
  units: Record<string, string>,
  fingerprints: Record<string, string> = {},
  authoring?: Record<string, unknown>,
  unitMeta: Record<string, { blockPath: string[]; itemLabel?: string }> = {},
): Promise<void> => {
  const dir = join(cwd, '.inkmind', C().paths.pipelineRunsDir, runId)
  await mkdir(join(dir, 'units'), { recursive: true })
  await writeFile(join(dir, 'run.json'), JSON.stringify({
    runId,
    pipelineId,
    novelId: 'n1',
    status: 'partial',
    schemaVersion: 2,
    startedAt: '2026-01-01T00:00:00.000Z',
    pipelineName: '写章',
    ...(authoring ? { authoring } : {}),
    units: {},
    plannedUnitCount: Object.keys(units).length,
    attempt: 1,
    resumeCount: 0,
    activeMs: 0,
    stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
  }), 'utf-8')
  for (const [key, status] of Object.entries(units)) {
    await writeFile(join(dir, 'units', `${unitShardFileName(key)}.json`), JSON.stringify({
      key, status, label: key, agentId: 'writer', output: `${key} 的产出`,
      ...(fingerprints[key] ? { fingerprint: fingerprints[key] } : {}),
      ...(unitMeta[key]?.itemLabel ? { itemLabel: unitMeta[key].itemLabel } : {}),
      blockPath: unitMeta[key]?.blockPath ?? ['a'],
    }), 'utf-8')
  }
}

describe('归属隔离', () => {
  it('小说窗口未打开即拒绝', async () => {
    await expect(call(CH.PIPELINE_LIST, { novelId: 'nX' })).rejects.toThrow(/小说窗口未打开/)
  })

  it('全局伪会话不是小说文件域：直接拒绝（运行记录/正文不会落到工作空间根）', async () => {
    novelCwd.set(C().globalAssistant.sessionId, cwd)
    await expect(call(CH.PIPELINE_LIST, { novelId: C().globalAssistant.sessionId }))
      .rejects.toThrow('流水线只能在小说的文件域内操作')
  })

  it('参数非对象即拒绝', async () => {
    await expect(call(CH.PIPELINE_LIST, null)).rejects.toThrow(/参数无效/)
  })

  it('发送方归属与参数 novelId 不一致即拒绝（跨书越权）', async () => {
    novelCwd.set('n2', cwd)
    const sender = {}
    senderNovel.set(sender, 'n2')
    await expect(call(CH.PIPELINE_LIST, { novelId: 'n1' }, sender)).rejects.toThrow(/无权操作其它小说/)
  })

  it('novelId 缺省时按发送方窗口归属（渲染端不回传也可用）', async () => {
    const sender = {}
    senderNovel.set(sender, 'n1')
    const result = await call(CH.PIPELINE_LIST, {}, sender) as { pipelines: unknown[] }
    expect(result.pipelines).toEqual([])
  })

  it('显式 novelId 未打开窗口时 fail-closed，绝不回落到发送方小说', async () => {
    const sender = {}
    senderNovel.set(sender, 'n1')
    await expect(call(CH.PIPELINE_LIST, { novelId: 'nX' }, sender)).rejects.toThrow(/小说窗口未打开/)
    await expect(call(CH.PIPELINE_LIST, { novelId: 123 }, sender)).rejects.toThrow(/小说窗口未打开/)
    await expect(call(CH.PIPELINE_LIST, { novelId: '' }, sender)).rejects.toThrow(/小说窗口未打开/)
  })

  it('跨小说不可见同一 id 的流水线', async () => {
    const id = await createPipeline()
    novelCwd.set('n2', await mkdtemp(join(tmpdir(), 'inkmind-pip2-')))
    const other = await call(CH.PIPELINE_LIST, { novelId: 'n2' }) as { pipelines: unknown[] }
    expect(other.pipelines).toEqual([])
    expect(await call(CH.PIPELINE_DELETE, { novelId: 'n2', pipelineId: id })).toEqual({ deleted: false })
    await rm(novelCwd.get('n2') as string, { recursive: true, force: true })
  })

  it('归属成立但工作空间在调用间隙消失即拒绝（不放行到无根目录的写入）', async () => {
    // 首次查询拿到 cwd（归属成立），再次查询时窗口已被关掉
    novelCwdScript.set('n1', [cwd, null])
    await expect(call(CH.PIPELINE_LIST, { novelId: 'n1' })).rejects.toThrow(/小说窗口未打开/)
  })
})

describe('创建与更新', () => {
  it('创建返回落盘后的定义', async () => {
    const result = await call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '写章', description: '说明', blocks: [validBlock()] }) as {
      pipeline: { id: string; name: string; description?: string; blocks: unknown[] }
    }
    expect(result.pipeline.name).toBe('写章')
    expect(result.pipeline.description).toBe('说明')
    expect(result.pipeline.blocks).toHaveLength(1)
  })

  it('名称为空 / 缺省 / 超长 / 含 NUL 即拒绝', async () => {
    const blocks = [validBlock()]
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '  ', blocks })).rejects.toThrow(/名称无效/)
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', blocks })).rejects.toThrow(/参数无效/)
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: 'x'.repeat(C().pipeline.nameMaxLength + 1), blocks })).rejects.toThrow(/名称无效/)
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: 'x\0y', blocks })).rejects.toThrow(/名称无效/)
  })

  it('名称首尾空白被裁掉', async () => {
    const result = await call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '  写章  ', blocks: [validBlock()] }) as { pipeline: { name: string } }
    expect(result.pipeline.name).toBe('写章')
  })

  it('区块树非法即拒绝（唯一实现：definition-store 校验）；空区块树是合法的编排中间态', async () => {
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: 'x', blocks: [{ kind: '未知' }] })).rejects.toThrow()
    // 空树 = 「还没编排」：编排页的新建入口建出的就是它，必须能创建、能读回
    const created = await call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '空树', blocks: [] }) as { pipeline: { id: string, blocks: unknown[] } }
    expect(created.pipeline.blocks).toEqual([])
    const listed = await call(CH.PIPELINE_LIST, { novelId: 'n1' }) as { pipelines: Array<{ id: string, blocks: unknown[] }> }
    expect(listed.pipelines.find(item => item.id === created.pipeline.id)?.blocks).toEqual([])
  })

  it('引用未登记代理即拒绝创建', async () => {
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: 'x', blocks: [task('a', { agentId: '查无此代理' })] }))
      .rejects.toThrow(/代理无效/)
  })

  it('运行中改区块定义即拒绝（引擎用启动快照，改了口径会分叉）', async () => {
    const id = await createPipeline()
    engineState.activeRuns.set('n1', id)
    await expect(call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: id, blocks: [validBlock()] }))
      .rejects.toThrow(/正在运行/)
  })

  it('运行中改名称与说明允许（只改标签不影响引擎快照），改区块即拒绝', async () => {
    const id = await createPipeline()
    engineState.activeRuns.set('n1', id)
    const renamed = await call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: id, name: '改名' }) as { pipeline: { name: string } }
    expect(renamed.pipeline.name).toBe('改名')
    await expect(call(CH.PIPELINE_DELETE, { novelId: 'n1', pipelineId: id })).rejects.toThrow(/正在运行/)
  })

  it('非法 id 形态即拒绝（防路径穿越）', async () => {
    await expect(call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: '../越界', name: 'x' })).rejects.toThrow(/ID 无效/)
    await expect(call(CH.PIPELINE_DELETE, { novelId: 'n1', pipelineId: '../../越界' })).rejects.toThrow(/ID 无效/)
  })

  it('说明非字符串即拒绝（创建与更新同口径）', async () => {
    await expect(call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '写章', description: 42, blocks: [validBlock()] }))
      .rejects.toThrow(/流水线描述无效/)
    const id = await createPipeline()
    await expect(call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: id, description: 42 }))
      .rejects.toThrow(/流水线描述无效/)
  })

  it('持续创作配置经创建、读取与更新保留，显式 null 拒绝', async () => {
    const authoring = authoringConfig()
    const created = await call(CH.PIPELINE_CREATE, { novelId: 'n1', name: '持续创作', blocks: authoringBlocks(), authoring }) as {
      pipeline: { id: string; authoring: unknown }
    }
    expect(created.pipeline.authoring).toEqual(authoring)
    const listed = await call(CH.PIPELINE_LIST, { novelId: 'n1' }) as { pipelines: Array<{ id: string; authoring: unknown }> }
    expect(listed.pipelines.find(item => item.id === created.pipeline.id)?.authoring).toEqual(authoring)
    const renamed = await call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: created.pipeline.id, name: '持续创作改名' }) as {
      pipeline: { authoring: unknown }
    }
    expect(renamed.pipeline.authoring).toEqual(authoring)
    await expect(call(CH.PIPELINE_UPDATE, { novelId: 'n1', pipelineId: created.pipeline.id, authoring: null }))
      .rejects.toThrow('自动创作配置无效')
  })

  it('未运行时改区块定义放行（代理成员资格逐次复核）', async () => {
    const id = await createPipeline()
    const updated = await call(CH.PIPELINE_UPDATE, {
      novelId: 'n1', pipelineId: id, blocks: [task('b', { writes: ['总纲/01-总纲.md'] })],
    }) as { pipeline: { blocks: Array<{ id: string }> } }
    expect(updated.pipeline.blocks.map(block => block.id)).toEqual(['b'])
  })

  it('删除已存在的流水线即返回 deleted: true', async () => {
    const id = await createPipeline()
    expect(await call(CH.PIPELINE_DELETE, { novelId: 'n1', pipelineId: id })).toEqual({ deleted: true })
    expect(await call(CH.PIPELINE_DELETE, { novelId: 'n1', pipelineId: id })).toEqual({ deleted: false })
  })
})

describe('干跑预览与运行共用同一条编译路径', () => {
  it('PLAN 返回单元数与单元键，不启动引擎', async () => {
    const id = await createPipeline()
    const result = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id }) as {
      plan: { units: Array<{ key: string }>; estimate: { unitCount: number } }
    }
    expect(result.plan.estimate.unitCount).toBe(1)
    expect(result.plan.units[0].key).toBe('a')
    expect(engineState.begins).toHaveLength(0)
  })

  it('PLAN 对非法编排的拒绝与 RUN 完全一致（同一 compilePlan，不允许口径分叉）', async () => {
    // 定义层已拒绝无法解析的路径占位符；此处手工改写落盘定义模拟外部破坏/旧定义，
    // 钉住 PLAN 与 RUN 读定义/编译/拒绝的对外口径不得分叉
    const id = await createPipeline([validBlock()], '坏编排')
    const definitionFile = join(cwd, '.inkmind', C().paths.pipelinesDir, `${id}.json`)
    const raw = JSON.parse(await readFile(definitionFile, 'utf-8')) as { blocks: Array<{ writes?: string[] }> }
    raw.blocks[0].writes = ['资料库/{{bad}}.md']
    await writeFile(definitionFile, JSON.stringify(raw), 'utf-8')
    const planError = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id }).catch((error: Error) => error.message)
    const runError = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id }).catch((error: Error) => error.message)
    expect(typeof planError).toBe('string')
    expect(runError).toBe(planError)
  })

  it('流水线不存在即拒绝', async () => {
    await expect(call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: '11111111-1111-4111-8111-111111111111' })).rejects.toThrow(/不存在/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: '11111111-1111-4111-8111-111111111111' })).rejects.toThrow(/不存在/)
  })

  it('范围参数逐项校验（limit 允许 0 空集、from 必须为正整数、only 限三值）', async () => {
    const id = await createPipeline()
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { limit: -1 } })).rejects.toThrow(/范围数量无效/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { limit: 1.5 } })).rejects.toThrow(/范围数量无效/)
    await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { limit: 0 } })
    expect(engineState.begins[0].params).toEqual({ limit: 0 })
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { from: 0 } })).rejects.toThrow(/范围起点无效/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { from: 2.5 } })).rejects.toThrow(/范围起点无效/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { only: '随便' } })).rejects.toThrow(/范围模式无效/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { input: 'x'.repeat(C().pipeline.inputMaxLength + 1) } })).rejects.toThrow(/任务输入无效/)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { input: 'x\0y' } })).rejects.toThrow(/任务输入无效/)
  })

  it('运行参数非对象、数组或含未知字段即拒绝，不得静默扩大为全量运行', async () => {
    const id = await createPipeline()
    for (const params of [null, [], 'missing', { limt: 3 }]) {
      await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params })).rejects.toThrow(/运行参数/)
    }
    expect(engineState.begins).toHaveLength(0)
  })

  it('任务输入非字符串即拒绝（渲染层传参形态由 IPC 层兜住）', async () => {
    const id = await createPipeline()
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { input: 42 } })).rejects.toThrow(/任务输入无效/)
  })

  it('任务输入 trim 后为空即视为缺省（等价于不填）', async () => {
    const id = await createPipeline()
    await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { input: '   ' } })
    expect(engineState.begins[0].params).toEqual({})
  })

  it('合法任务输入与范围参数原样传给引擎（trim 后的输入 + limit + only）', async () => {
    const id = await createPipeline()
    await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, params: { input: '  一段灵感  ', limit: 3, only: 'missing' } })
    expect(engineState.begins[0].params).toEqual({ input: '一段灵感', limit: 3, only: 'missing' })
  })

  it('运行受理后返回 runId 与权威单元键序（面板时间线直接种子）', async () => {
    const id = await createPipeline()
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id }) as {
      runId: string; accepted: boolean; unitKeys: string[]; reused?: unknown[]
    }
    expect(result.accepted).toBe(true)
    expect(result.runId).toBeTruthy()
    expect(result.unitKeys).toEqual(['a'])
    expect(result.reused).toBeUndefined()
    expect(engineState.begins).toHaveLength(1)
    expect(engineState.begins[0].pipelineId).toBe(id)
  })

  it('同一小说已有运行即拒绝新运行（并发互斥）', async () => {
    const id = await createPipeline()
    engineState.activeRuns.set('n1', id)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id })).rejects.toThrow(C().pipeline.ui.activeRunHint)
  })

  it('工作空间未初始化即拒绝（不猜目录跑流水线）', async () => {
    const id = await createPipeline()
    workspaceRoot.current = null
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id })).rejects.toThrow(new RegExp(C().uiMessages.workspaceNotReady))
  })
})

describe('持续创作：动态规划不静态编译全树', () => {
  const createAuthoringPipeline = async (): Promise<{ id: string; authoring: unknown }> => {
    const created = await call(CH.PIPELINE_CREATE, {
      novelId: 'n1', name: '持续创作', blocks: authoringBlocks(), authoring: authoringConfig(),
    }) as { pipeline: { id: string; authoring: unknown } }
    return created.pipeline
  }

  it('同一区块树静态编译会拒绝并行同产物，确认动态用例不是可静态编译树', async () => {
    const id = await createPipeline(authoringBlocks(), '静态冲突')
    await expect(call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id })).rejects.toThrow(/并行分支不得写同一产物/)
    expect(engineState.begins).toHaveLength(0)
  })

  it('PLAN 返回说明性空计划，不冒充实际执行清单，也不启动引擎', async () => {
    const pipeline = await createAuthoringPipeline()
    const result = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: pipeline.id }) as {
      plan: { units: unknown[]; edges: unknown[]; warnings: Array<{ message: string }>; estimate: { unitCount: number } }
    }
    expect(result.plan.units).toEqual([])
    expect(result.plan.edges).toEqual([])
    expect(result.plan.estimate.unitCount).toBe(0)
    expect(result.plan.warnings).toHaveLength(1)
    expect(result.plan.warnings[0].message).toContain('不代表静态区块树会执行')
    expect(engineState.begins).toHaveLength(0)
  })

  it('RUN 绕过静态编译，传空计划与作者定义，并返回可用空 unitKeys', async () => {
    const pipeline = await createAuthoringPipeline()
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: pipeline.id, params: { input: '继续创作' } }) as {
      accepted: boolean; runId: string; unitKeys: string[]
    }
    expect(result).toMatchObject({ accepted: true, unitKeys: [] })
    expect(result.runId).toBeTruthy()
    expect(engineState.begins).toHaveLength(1)
    expect(engineState.begins[0]).toMatchObject({
      pipelineId: pipeline.id,
      params: { input: '继续创作' },
      compiled: { plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } } },
      authoringDefinition: { id: pipeline.id, authoring: pipeline.authoring },
    })
  })

  it('RUN 仍校验动态创作运行输入，非法输入不启动引擎', async () => {
    const pipeline = await createAuthoringPipeline()
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: pipeline.id, params: { input: 42 } }))
      .rejects.toThrow(/任务输入无效/)
    expect(engineState.begins).toHaveLength(0)
  })
})

// 清单缺失不再拒绝：PLAN 给空计划 + 警告，RUN 接受并直接以 0 单元完成。
describe('清单缺失：空计划 + 警告，不阻断运行', () => {
  const manifestLoop = (): Record<string, unknown> => ({
    kind: 'loop',
    id: 'chapters',
    source: { kind: 'manifest', file: '总纲/章节清单.md' },
    children: [task('body', { writes: ['正文/{{item.name}}.txt'] })],
  })

  it('PLAN 返回空计划与可执行警告', async () => {
    const id = await createPipeline([manifestLoop()], '续写缺失章节')
    const result = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id }) as {
      plan: { units: unknown[]; warnings: Array<{ message: string }> }
    }
    expect(result.plan.units).toEqual([])
    expect(result.plan.warnings.some(warning => warning.message.includes('清单文件'))).toBe(true)
  })

  it('RUN 照常受理（0 单元计划合法）', async () => {
    const id = await createPipeline([manifestLoop()], '续写缺失章节')
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id }) as { accepted: boolean; unitKeys: string[] }
    expect(result.accepted).toBe(true)
    expect(result.unitKeys).toEqual([])
    expect(engineState.begins).toHaveLength(1)
  })

  it('清单在场时同一流水线正常编译（拒绝只由缺失触发，不误伤在场场景）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '0001-开端\n', 'utf-8')
    const id = await createPipeline([manifestLoop()], '续写缺失章节')
    const result = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id }) as {
      plan: { units: Array<{ item?: { label?: string } }> }
    }
    expect(result.plan.units).toHaveLength(1)
    expect(result.plan.units[0].item?.label).toBe('0001-开端')
  })
})

describe('续跑复核', () => {
  it('来源运行不存在即拒绝', async () => {
    const id = await createPipeline()
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: '11111111-1111-4111-8111-111111111111' }))
      .rejects.toThrow(/来源运行记录不存在/)
  })

  it('来源运行 id 形态非法即拒绝', async () => {
    const id = await createPipeline()
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: '../../越界' }))
      .rejects.toThrow(/来源运行 ID 无效/)
  })

  it('来源运行属于另一条流水线即拒绝（续跑不得跨定义复用）', async () => {
    const id = await createPipeline()
    await seedRun('r-source', '别的流水线', { a: 'failed' })
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' }))
      .rejects.toThrow(/来源运行与当前流水线不一致/)
  })

  it('来源运行没有失败、被中断或已跳过的单元即拒绝（无从续跑）', async () => {
    const id = await createPipeline()
    await seedRun('r-source', id, { a: 'completed' })
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' }))
      .rejects.toThrow(/来源运行没有失败、被中断或已跳过的单元/)
  })

  it('skipped 单元计入可重试集合（deadline 收口的残留单元靠续跑找回）', async () => {
    const id = await createPipeline()
    await seedRun('r-source', id, { a: 'skipped', b: 'completed' })
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' })).resolves.toBeTruthy()
  })

  it('续跑受理：来源单元结论交给引擎，复用清单只列指纹一致的已完成单元', async () => {
    const id = await createPipeline([validBlock(), task('b', { writes: ['总纲/01-总纲.md'] })])
    const plan = await call(CH.PIPELINE_PLAN, { novelId: 'n1', pipelineId: id }) as { plan: { units: Array<{ key: string; fingerprint: string }> } }
    await seedRun('r-source', id, { a: 'completed', b: 'failed' }, { a: plan.plan.units[0].fingerprint })
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' }) as {
      runId: string; reused?: Array<{ key: string; status: string }>
    }
    expect(result.runId).toBeTruthy()
    // 复用清单只列本轮计划里「已完成 + 指纹一致」的单元键（b 不在计划内，故不列）
    expect(result.reused).toEqual([{ key: 'a', status: 'completed' }])
    const reuseFrom = engineState.begins[0].reuseFrom as Record<string, { status: string }> | undefined
    expect(reuseFrom?.a.status).toBe('completed')
    expect(reuseFrom?.b.status).toBe('failed')
  })

  it('循环下游失败续跑：首任务产物已非空时仍把失败单元纳入计划', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '开端章纲', 'utf-8')
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '已有非空正文', 'utf-8')
    const id = await createPipeline([{
      kind: 'loop', id: 'write-chapters', source: { kind: 'chapters', from: 'outline' },
      select: { only: 'missing' }, concurrency: 1,
      children: [
        task('draft-chapter', { writes: ['正文/{{item.name}}.txt'] }),
        task('polish-language', { writes: ['正文/{{item.name}}.txt'] }),
      ],
    }], '正文流水线')
    const failedKey = 'write-chapters::0001-开端::polish-language'
    await seedRun('r-source', id, { [failedKey]: 'failed' }, {}, undefined, {
      [failedKey]: { blockPath: ['write-chapters'], itemLabel: '0001-开端' },
    })
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' }) as { unitKeys: string[] }
    expect(result.unitKeys).toEqual(['write-chapters::0001-开端::draft-chapter', failedKey])
    expect(engineState.begins[0].reuseFrom).toMatchObject({ [failedKey]: { status: 'failed' } })
  })

  it('持续创作续跑保留来源代次历史，并校验作者定义一致', async () => {
    const id = await createPipeline(authoringBlocks(), '自动创作')
    await call(CH.PIPELINE_UPDATE, {
      novelId: 'n1', pipelineId: id, blocks: authoringBlocks(), authoring: authoringConfig(),
    })
    const sourceAuthoring = {
      generation: 2,
      definition: { id, authoring: authoringConfig() },
      currentPlan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } },
      history: [{ generation: 1 }],
      noProgressCount: 0,
      selectedStages: [],
      batchIndex: 0,
      inventoryHash: 'h1',
      completionRequested: false,
      completionVerificationPending: false,
    }
    await seedRun('r-source', id, { 'g1::body-a': 'failed' }, {}, sourceAuthoring)
    await expect(call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' })).resolves.toBeTruthy()
    expect(engineState.begins[0]).toMatchObject({
      reuseAuthoring: sourceAuthoring,
      reuseFrom: { 'g1::body-a': expect.objectContaining({ status: 'failed' }) },
    })
  })

  it('续跑复用清单不列指纹已变的单元（来源运行后指令被编辑，引擎会重跑）', async () => {
    const id = await createPipeline([validBlock(), task('b', { writes: ['总纲/01-总纲.md'] })])
    await seedRun('r-source', id, { a: 'completed', b: 'failed' }, { a: 'stale-fingerprint' })
    const result = await call(CH.PIPELINE_RUN, { novelId: 'n1', pipelineId: id, resumeFromRunId: 'r-source' }) as {
      runId: string; reused?: Array<{ key: string; status: string }>
    }
    expect(result.runId).toBeTruthy()
    expect(result.reused).toEqual([])
  })
})

describe('中止', () => {
  it('运行不在引擎内存中即 aborted: false（由面板提示，不静默）', async () => {
    expect(await call(CH.PIPELINE_ABORT, { novelId: 'n1', runId: 'r1' })).toEqual({ aborted: false })
  })

  it('活动运行可中止', async () => {
    let aborted = false
    engineState.handles.set('n1::r1', { status: () => 'running', abort: () => { aborted = true }, settled: async () => undefined })
    expect(await call(CH.PIPELINE_ABORT, { novelId: 'n1', runId: 'r1' })).toEqual({ aborted: true })
    expect(aborted).toBe(true)
  })

  it('已终态的运行不中止', async () => {
    engineState.handles.set('n1::r1', { status: () => 'completed', abort: () => { throw new Error('不该被调用') }, settled: async () => undefined })
    expect(await call(CH.PIPELINE_ABORT, { novelId: 'n1', runId: 'r1' })).toEqual({ aborted: false })
  })

  it('runId 形态非法即拒绝', async () => {
    await expect(call(CH.PIPELINE_ABORT, { novelId: 'n1', runId: '../越界' })).rejects.toThrow(/运行 ID 无效/)
  })
})

describe('暂停与继续', () => {
  it('暂停在途运行：把模式交给引擎句柄', async () => {
    const pause = vi.fn(async () => true)
    engineState.handles.set('n1::r1', { status: () => 'running', abort: () => undefined, pause, settled: async () => undefined })
    expect(await call(CH.PIPELINE_PAUSE, { novelId: 'n1', runId: 'r1', mode: 'force' })).toEqual({ paused: true })
    expect(pause).toHaveBeenCalledWith('force')
  })

  it('非法暂停模式拒绝，不得静默降级为 graceful', async () => {
    await expect(call(CH.PIPELINE_PAUSE, { novelId: 'n1', runId: 'r1', mode: 'stop' })).rejects.toThrow('暂停模式无效')
  })

  it('无在途句柄时暂停回执 false', async () => {
    expect(await call(CH.PIPELINE_PAUSE, { novelId: 'n1', runId: 'r1' })).toEqual({ paused: false })
  })

  it('继续暂停运行：读计划快照并以同一 runId 交给引擎恢复', async () => {
    const runId = 'r-paused'
    const dir = join(cwd, '.inkmind', C().paths.pipelineRunsDir, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'run.json'), JSON.stringify({
      runId, pipelineId: 'p1', novelId: 'n1', status: 'paused', schemaVersion: 2,
      startedAt: '2026-01-01T00:00:00.000Z', pipelineName: '暂停测试', units: {},
      plannedUnitCount: 0, attempt: 1, resumeCount: 0, activeMs: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    }), 'utf-8')
    await writeFile(join(dir, 'plan.json'), JSON.stringify({
      units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] },
    }), 'utf-8')
    const { readRun } = await import('../../../src/main/pipeline/records.js')
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
    expect(await call(CH.PIPELINE_RESUME, { novelId: 'n1', runId })).toEqual({ resumed: true })
    expect(engineState.resumes).toHaveLength(1)
    expect(engineState.resumes[0]).toMatchObject({ runId, pipelineId: 'p1' })
  })

  it('非暂停运行拒绝继续', async () => {
    await seedRun('r-running', 'p1', { a: 'completed' })
    await expect(call(CH.PIPELINE_RESUME, { novelId: 'n1', runId: 'r-running' })).rejects.toThrow(/只有已暂停的运行可以继续/)
  })
})

describe('模板与运行记录读取', () => {
  it('工作空间无模板文件时回退出厂模板', async () => {
    const result = await call(CH.PIPELINE_TEMPLATES) as { templates: Array<{ id: string; blocks: unknown[] }> }
    expect(result.templates.length).toBeGreaterThanOrEqual(4)
  })

  it('工作空间有模板文件时以工作空间为准', async () => {
    await writeFile(join(agentDir, C().paths.pipelineTemplatesFile), JSON.stringify({
      templates: [{ id: 'only-one', name: '只有一个', description: '', blocks: [] }],
    }), 'utf-8')
    const result = await call(CH.PIPELINE_TEMPLATES) as { templates: Array<{ id: string }> }
    expect(result.templates.map(item => item.id)).toEqual(['only-one'])
  })

  it('工作空间未初始化时仍可读到出厂模板（选模板入口不因无工作空间而空）', async () => {
    workspaceRoot.current = null
    const result = await call(CH.PIPELINE_TEMPLATES) as { templates: Array<{ id: string }> }
    expect(result.templates.length).toBeGreaterThanOrEqual(4)
  })

  it('非受信渲染进程即拒绝（模板面不外泄给未知窗口）', async () => {
    rendererTrust.known = false
    await expect(call(CH.PIPELINE_TEMPLATES)).rejects.toThrow(/窗口未授权访问流水线模板/)
  })

  it('尚未落盘的运行也出现在历史列表（全局助手/MCP 启动的运行可见且可暂停）', async () => {
    engineState.liveRuns.set('n1::r-live', {
      runId: 'r-live', pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', plannedUnitCount: 1,
      units: {
        a: {
          key: 'a', status: 'running', label: 'a', agentId: 'writer', blockPath: ['a'],
          conversation: [{ id: 'm1', role: 'assistant', content: '进行中', timestamp: '2026-01-01T00:00:01.000Z' }],
        },
      },
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    const result = await call(CH.PIPELINE_RUNS_LIST, { novelId: 'n1' }) as {
      runs: Array<{ runId: string; units: Record<string, { conversation?: unknown }> }>
    }
    expect(result.runs.map(run => run.runId)).toContain('r-live')
    expect(result.runs.find(run => run.runId === 'r-live')?.units.a.conversation).toBeUndefined()
  })

  it('运行历史按 novelId 隔离，并以引擎内存态为准（终态落盘与推送存在毫秒级竞态）', async () => {
    expect(await call(CH.PIPELINE_RUNS_LIST, { novelId: 'n1' })).toEqual({ runs: [] })
    engineState.liveRuns.set('n1::r1', {
      runId: 'r1', pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', units: {}, plannedUnitCount: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    const live = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r1' }) as { run: { status: string } }
    expect(live.run.status).toBe('running')
  })

  it('单元详情：分片缺失返回无 unit 字段（面板给空态，不当错误）', async () => {
    const result = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r1', unitKey: 'a' }) as { run: unknown; unit?: unknown }
    expect(result.run).toBeNull()
    expect(result.unit).toBeUndefined()
  })

  it('运行历史以引擎内存态覆盖磁盘旧快照（含收尾时间）', async () => {
    await seedRun('r1', 'p1', { a: 'running' })
    engineState.liveRuns.set('n1::r1', {
      runId: 'r1', pipelineId: 'p1', novelId: 'n1', status: 'completed', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:05:00.000Z',
      units: {}, plannedUnitCount: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    const result = await call(CH.PIPELINE_RUNS_LIST, { novelId: 'n1' }) as { runs: Array<{ status: string; finishedAt?: string }> }
    expect(result.runs).toHaveLength(1)
    expect(result.runs[0].status).toBe('completed')
    expect(result.runs[0].finishedAt).toBe('2026-01-01T00:05:00.000Z')
  })

  it('运行历史里已收尾的运行保留磁盘终态（内存态已摘除时不得回退成 running）', async () => {
    await seedRun('r2', 'p1', { a: 'completed' })
    const result = await call(CH.PIPELINE_RUNS_LIST, { novelId: 'n1' }) as { runs: Array<{ runId: string; status: string }> }
    expect(result.runs.map(run => run.runId)).toEqual(['r2'])
    expect(result.runs[0].status).toBe('partial')
  })

  it('运行详情：内存态已摘除时回读磁盘记录（重启后仍可查）', async () => {
    await seedRun('r3', 'p1', { a: 'completed' })
    const result = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r3' }) as { run: { runId: string; units: Record<string, unknown> } }
    expect(result.run.runId).toBe('r3')
    expect(result.run.units).toEqual({ a: expect.objectContaining({ status: 'completed' }) })
  })

  it('单元详情：磁盘分片在场即回带该单元，缺分片则只回运行记录', async () => {
    await seedRun('r4', 'p1', { a: 'completed' })
    const hit = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r4', unitKey: 'a' }) as { unit?: { key: string; output: string } }
    expect(hit.unit?.output).toBe('a 的产出')
    const missing = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r4', unitKey: 'b' }) as { run: { runId: string }; unit?: unknown }
    expect(missing.run.runId).toBe('r4')
    expect(missing.unit).toBeUndefined()
  })

  it('内存态单元详情直接命中（不必等分片落盘）', async () => {
    engineState.liveRuns.set('n1::r1', {
      runId: 'r1', pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', units: { a: { key: 'a', status: 'running', label: 'a', agentId: 'writer', blockPath: ['a'] } },
      plannedUnitCount: 1,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    const result = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r1', unitKey: 'a' }) as { unit: { status: string } }
    expect(result.unit.status).toBe('running')
  })

  it('非法 id 形态即拒绝（runId 与 unitKey 都在路径拼接前校验）', async () => {
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: '../越界', unitKey: 'a' })).rejects.toThrow(/运行 ID 无效/)
    engineState.liveRuns.set('n1::r2', {
      runId: 'r2', pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', units: {}, plannedUnitCount: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: '../../越界' })).rejects.toThrow(/单元键无效/)
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: 'a/b' })).rejects.toThrow(/单元键无效/)
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: '..' })).rejects.toThrow(/单元键无效/)
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: 'a::..' })).rejects.toThrow(/单元键无效/)
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: '' })).rejects.toThrow(/单元键无效/)
    await expect(call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r2', unitKey: 'x'.repeat(C().pipeline.unitKeyMaxLength + 1) })).rejects.toThrow(/单元键无效/)
  })

  it('含中文与 :: 的真实单元键可读内存态与磁盘分片（单元键不得复用安全 ID 口径）', async () => {
    const key = '写章::第一卷-0003-开端::正文'
    engineState.liveRuns.set('n1::r6', {
      runId: 'r6', pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z', units: { [key]: { key, status: 'running', label: key, agentId: 'writer', blockPath: ['a'] } },
      plannedUnitCount: 1,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    const live = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r6', unitKey: key }) as { unit?: { key: string } }
    expect(live.unit?.key).toBe(key)

    await seedRun('r7', 'p1', { [key]: 'completed' })
    const disk = await call(CH.PIPELINE_RUN_DETAIL, { novelId: 'n1', runId: 'r7', unitKey: key }) as { unit?: { key: string; output: string } }
    expect(disk.unit?.key).toBe(key)
    expect(disk.unit?.output).toBe(`${key} 的产出`)
  })
})
