// 持久层：定义校验、CRUD、模板管理、运行记录与修剪
//
// 落盘形态单一真源：定义 = `.inkmind/pipelines/<id>.json`，运行 = `.inkmind/pipeline-runs/<runId>/`
// （events.jsonl + plan.json + units/<key>.json + run.json）。事件流是运行的历史事实，
// 单元分片是详情按需读取面，运行摘要只由聚合得出。
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  assertBlockAgentsRegistered,
  createPipeline,
  deletePipeline,
  getPipeline,
  getPipelinesDir,
  listPipelines,
  updatePipeline,
  validatePipelineBlocks,
} from '../../../src/main/pipeline/definition-store.js'
import {
  createPipelineFromTemplate,
  deleteTemplate,
  getTemplateFilePath,
  listAllTemplates,
  resetTemplatesToDefaults,
  saveTemplate,
  validatePipelineTemplate,
} from '../../../src/main/pipeline/template-store.js'
import {
  appendEvent,
  listRuns,
  newRunId,
  pruneRunDirs,
  readAllUnitShards,
  readEvents,
  readRun,
  readUnitShard,
  runDir,
  unitShardFileName,
  unitShardPath,
  writeRunSummary,
  writeUnitShard,
} from '../../../src/main/pipeline/records.js'
import { C } from '../../../src/shared/app-config.js'
import type { PipelineBlock, PipelineRun, PipelineRunEvent, PipelineUnitResult } from '../../../src/shared/types/pipeline.js'

let cwd: string
let inkmindDir: string

const task = (id: string, extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'task',
  id,
  goal: '做点事',
  agentId: 'writer',
  ...extra,
} as PipelineBlock)

const authoringBlocks = (): PipelineBlock[] => [
  ...(['worldview', 'characters', 'outline', 'body', 'review', 'publish'] as const)
    .map(id => task(id, { writes: [`${id}/result.md`] })),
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

const unit = (key: string, status: PipelineUnitResult['status'] = 'completed'): PipelineUnitResult => ({
  key,
  status,
  label: key,
  agentId: 'writer',
  blockPath: ['write', key],
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
})

const run = (runId: string, status: PipelineRun['status'] = 'completed'): PipelineRun => ({
  runId,
  pipelineId: 'p1',
  novelId: 'n1',
  status,
  schemaVersion: 2,
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:10:00.000Z',
  pipelineName: '测试流水线',
  attempt: 1,
  resumeCount: 0,
  activeMs: 0,
  units: { [unit('a').key]: unit('a') },
  plannedUnitCount: 1,
  stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 1, repairRounds: 0, failedUnits: 0 },
})

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-pstore-'))
  inkmindDir = join(cwd, '.inkmind')
  await mkdir(inkmindDir, { recursive: true })
  await mkdir(join(inkmindDir, 'agents'), { recursive: true })
  await writeFile(join(inkmindDir, 'agents', 'custom-agents.json'), '[]', 'utf-8')
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('区块树校验', () => {
  it('合法三种形态原样通过', () => {
    const blocks = [
      task('a'),
      { kind: 'loop', id: 'l', source: { kind: 'chapters', from: 'outline' }, children: [task('b')] },
      { kind: 'group', id: 'g', mode: 'sequence', children: [task('c')] },
    ] as PipelineBlock[]
    expect(validatePipelineBlocks(blocks).map(block => block.id)).toEqual(['a', 'l', 'g'])
  })

  it('非数组、null、缺字段即抛中文错误', () => {
    expect(() => validatePipelineBlocks(null)).toThrow()
    expect(() => validatePipelineBlocks({})).toThrow()
    expect(() => validatePipelineBlocks([{ kind: 'task' }])).toThrow()
  })

  it('输出声明路径在保存期即拒绝绝对路径、盘符与上溯（与编译期同一把尺）', () => {
    for (const bad of ['../越界.md', '/绝对.md', 'C:\\tmp\\x.md', 'a\\..\\b.md']) {
      expect(() => validatePipelineBlocks([task('a', { writes: [bad] })])).toThrow(/必须是工作空间相对路径/)
    }
    expect(() => validatePipelineBlocks([task('a', { writes: ['.inkmind/x.md'] })])).toThrow(/配置目录/)
  })

  it('工作项来源目录/匹配式同样拒绝越界路径', () => {
    expect(() => validatePipelineBlocks([
      { kind: 'loop', id: 'l', source: { kind: 'files', baseDir: '../外', match: '*.md' }, children: [task('a')] },
    ])).toThrow(/必须是工作空间相对路径/)
  })

  it('未知 kind 即拒绝（不静默丢弃）', () => {
    expect(() => validatePipelineBlocks([{ kind: 'subroutine', id: 'x' }])).toThrow()
  })

  it('id 形态非法即拒绝', () => {
    expect(() => validatePipelineBlocks([task('带 空格 的 id')])).toThrow()
  })

  it('空数组：默认拒绝，模板层显式放行', () => {
    expect(() => validatePipelineBlocks([])).toThrow()
    expect(validatePipelineBlocks([], { allowEmpty: true })).toEqual([])
  })

  it('循环缺 source 即拒绝', () => {
    expect(() => validatePipelineBlocks([{ kind: 'loop', id: 'l', children: [task('a')] }])).toThrow()
  })

  it('区块数超上限即拒绝', () => {
    const many = Array.from({ length: C().pipeline.blocksMaxLength + 1 }, (_, index) => task(`t${index}`))
    expect(() => validatePipelineBlocks(many)).toThrow()
  })
})

describe('流水线 CRUD', () => {
  it('只读任务整体忽略 writes，即使声明配置目录路径也可保存与读回', async () => {
    const created = await createPipeline(cwd, {
      novelId: 'n1', name: '只读巡查',
      blocks: [task('audit', { mode: 'readonly', writes: ['.inkmind/ignored.md'] })],
    })
    const loaded = await getPipeline(cwd, 'n1', created.id)
    expect(loaded?.blocks[0]).toMatchObject({ kind: 'task', mode: 'readonly' })
    expect((loaded?.blocks[0] as { writes?: unknown }).writes).toBeUndefined()
  })

  it('定义文件名与记录 id 不一致时拒绝读取，不得覆盖另一条定义', async () => {
    const dir = getPipelinesDir(cwd)
    await mkdir(dir, { recursive: true })
    const now = '2026-01-01T00:00:00.000Z'
    const record = { id: 'b', novelId: 'old', name: '冒名', blocks: [], createdAt: now, updatedAt: now }
    await writeFile(join(dir, 'a.json'), JSON.stringify(record), 'utf-8')
    await writeFile(join(dir, 'b.json'), JSON.stringify({ ...record, name: '正主' }), 'utf-8')
    expect(await getPipeline(cwd, 'n1', 'a')).toBeNull()
    expect((await listPipelines(cwd, 'n1')).map(item => item.id)).toEqual(['b'])
    expect((await getPipeline(cwd, 'n1', 'b'))?.name).toBe('正主')
  })

  it('创建后可列出与按 id 读取', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', blocks: [task('a')] })
    expect(await getPipeline(cwd, 'n1', created.id)).toEqual(created)
    expect((await listPipelines(cwd, 'n1')).map(item => item.id)).toEqual([created.id])
  })

  it('持续创作配置创建、读取、列出与缺省更新均保留', async () => {
    const authoring = authoringConfig()
    const created = await createPipeline(cwd, { novelId: 'n1', name: '持续创作', blocks: authoringBlocks(), authoring })
    expect(created.authoring).toEqual(authoring)
    expect((await getPipeline(cwd, 'n1', created.id))?.authoring).toEqual(authoring)
    expect((await listPipelines(cwd, 'n1'))[0].authoring).toEqual(authoring)
    const renamed = await updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, name: '改名' })
    expect(renamed.authoring).toEqual(authoring)
    expect((await getPipeline(cwd, 'n1', created.id))?.authoring).toEqual(authoring)
  })

  it('持续创作配置显式 null 在创建与更新时均拒绝，且不破坏原定义', async () => {
    await expect(createPipeline(cwd, { novelId: 'n1', name: '非法', blocks: authoringBlocks(), authoring: null }))
      .rejects.toThrow('自动创作配置无效')
    expect(await listPipelines(cwd, 'n1')).toEqual([])
    const created = await createPipeline(cwd, { novelId: 'n1', name: '持续创作', blocks: authoringBlocks(), authoring: authoringConfig() })
    await expect(updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, authoring: null }))
      .rejects.toThrow('自动创作配置无效')
    expect(await getPipeline(cwd, 'n1', created.id)).toEqual(created)
  })

  it.each(['assessment', 'completion'] as const)('持续创作保存期拒绝停用的 %s 回执任务', async (receiptId) => {
    const blocks = authoringBlocks().map(block => block.id === receiptId ? { ...block, enabled: false } : block)
    await expect(saveTemplate(inkmindDir, {
      id: 'disabled-receipt', name: '停用回执', blocks, authoring: authoringConfig(),
    })).rejects.toThrow('回执区块必须是匹配代理的只读任务')
    expect((await listAllTemplates(inkmindDir)).some(item => item.id === 'disabled-receipt')).toBe(false)
  })

  it('持续创作保存期拒绝零批量与非法代次/无进展上限', async () => {
    const invalid = [
      { stages: authoringConfig().stages.map(stage => stage.phase === 'body' ? { ...stage, batchSize: 0 } : stage) },
      { maxGenerations: 0 },
      { maxGenerations: 1.5 },
      { noProgressLimit: -1 },
      { noProgressLimit: C().pipeline.unitCountMax + 1 },
    ]
    for (const patch of invalid) {
      await expect(createPipeline(cwd, {
        novelId: 'n1', name: '非法上限', blocks: authoringBlocks(), authoring: { ...authoringConfig(), ...patch },
      })).rejects.toThrow(/批量|代次上限|无进展上限/)
    }
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('持续创作阶段循环的零 limit 也在保存期拒绝', async () => {
    const blocks = authoringBlocks().map(block => block.id === 'body' ? {
      kind: 'loop' as const, id: 'body', source: { kind: 'items' as const, items: ['章节'] },
      select: { limit: 0 }, children: [task('body-write', { writes: ['正文/章节.txt'] })],
    } : block)
    await expect(createPipeline(cwd, {
      novelId: 'n1', name: '零批量', blocks, authoring: authoringConfig(),
    })).rejects.toThrow('阶段批量不能为 0')
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('区块变化时按新区块树复验旧持续创作配置，悬空引用拒绝且不落盘', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '持续创作', blocks: authoringBlocks(), authoring: authoringConfig() })
    const withoutBody = authoringBlocks().filter(block => block.id !== 'body')
    await expect(updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, blocks: withoutBody }))
      .rejects.toThrow(/自动创作阶段区块无效或重复：body/)
    expect(await getPipeline(cwd, 'n1', created.id)).toEqual(created)
  })

  it('持续创作阶段不能把祖先子树与子阶段同时分配给两个阶段', async () => {
    const blocks = authoringBlocks()
    const worldview = blocks.find(block => block.id === 'worldview')!
    const characters = blocks.find(block => block.id === 'characters')!
    blocks.splice(0, 2, { kind: 'group', id: 'design', mode: 'sequence', children: [worldview, characters] })
    for (const stages of [
      authoringConfig().stages.map(stage => stage.phase === 'worldview' ? { ...stage, blockIds: ['design'] } : stage),
      [...authoringConfig().stages].reverse().map(stage => stage.phase === 'worldview' ? { ...stage, blockIds: ['design'] } : stage),
    ]) {
      await expect(createPipeline(cwd, {
        novelId: 'n1', name: '重叠阶段', blocks, authoring: { ...authoringConfig(), stages },
      })).rejects.toThrow('自动创作阶段区块与回执或其它阶段重叠')
    }
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('流水线定义按所在目录归属（书号在读出时归一为当前小说）', async () => {
    // 归属判据是定义文件所在目录（<小说>/.inkmind/pipelines），不是记录里的书号：导出→导入必然换新书号
    // （书号解耦：目录=新随机 ID），以书号归属会让导入后的流水线定义整组被忽略
    const created = await createPipeline(cwd, { novelId: 'n1', name: '甲', blocks: [task('a')] })
    const listed = await listPipelines(cwd, 'n2')
    expect(listed.map(item => item.id)).toEqual([created.id])
    expect(listed[0].novelId).toBe('n2')
  })

  it('空区块树是合法的「还没编排」中间态（创建可落盘、可读回）', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '空', blocks: [] })
    expect(created.blocks).toEqual([])
    // 读回同样要认它：编排页的自动落盘会把「作者删光了所有区块」这一状态写进磁盘
    expect((await getPipeline(cwd, 'n1', created.id))?.blocks).toEqual([])
    expect((await listPipelines(cwd, 'n1')).map(item => item.id)).toContain(created.id)
  })

  it('更新只覆盖给定字段（未给的字段保持原值）', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', description: '说明', blocks: [task('a')] })
    const updated = await updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, name: '新名' })
    expect(updated.name).toBe('新名')
    expect(updated.description).toBe('说明')
    expect(updated.blocks).toEqual(created.blocks)
    expect(updated.updatedAt >= created.updatedAt).toBe(true)
  })

  it('描述传空串即清除（字段缺省才是「保持原值」）', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', description: '说明', blocks: [task('a')] })
    const updated = await updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, description: '' })
    expect(updated.description).toBe('')
    const kept = await updatePipeline(cwd, { novelId: 'n1', pipelineId: created.id, name: '改名' })
    expect(kept.description).toBe('')
  })

  it('更新不存在的流水线即报错', async () => {
    await expect(updatePipeline(cwd, { novelId: 'n1', pipelineId: '11111111-1111-4111-8111-111111111111', name: 'x' }))
      .rejects.toThrow(/不存在/)
  })

  it('删除后不可再读；重复删除返回 false', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', blocks: [task('a')] })
    expect(await deletePipeline(cwd, 'n1', created.id)).toBe(true)
    expect(await getPipeline(cwd, 'n1', created.id)).toBeNull()
    expect(await deletePipeline(cwd, 'n1', created.id)).toBe(false)
  })

  it('非法 id 形态即拒绝（防路径穿越：../.. 永不参与路径拼接）', async () => {
    await expect(getPipeline(cwd, 'n1', '../../越界')).rejects.toThrow(/流水线 ID 无效/)
    await expect(deletePipeline(cwd, 'n1', '../越界')).rejects.toThrow(/流水线 ID 无效/)
  })

  it('定义目录落在工作空间 .inkmind 下', () => {
    expect(getPipelinesDir(cwd)).toBe(join(cwd, '.inkmind', C().paths.pipelinesDir))
  })

  it('损坏的单个定义文件不阻断其余读取', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', blocks: [task('a')] })
    await writeFile(join(getPipelinesDir(cwd), '坏文件.json'), '{ 不是合法 JSON', 'utf-8')
    const list = await listPipelines(cwd, 'n1')
    expect(list.map(item => item.id)).toEqual([created.id])
  })
})

describe('代理成员资格', () => {
  const writeCustomAgents = async (agents: unknown): Promise<void> => {
    await writeFile(join(inkmindDir, 'agents', 'custom-agents.json'), JSON.stringify({ agents }), 'utf-8')
  }
  const customAgent = (id: string, scope: 'list' | 'novel' | 'both'): Record<string, unknown> => ({
    id, name: id, instructions: '你是测试代理', scope,
  })

  it('出厂代理直接放行', async () => {
    await expect(assertBlockAgentsRegistered(inkmindDir, [task('a')])).resolves.toBeUndefined()
  })

  it('既非出厂也未登记的代理即拒绝建流水线', async () => {
    await writeCustomAgents([])
    await expect(assertBlockAgentsRegistered(inkmindDir, [task('a', { agentId: '查无此代理' })]))
      .rejects.toThrow(/区块代理无效/)
  })

  it('自建代理登记后放行', async () => {
    await writeCustomAgents([customAgent('my-agent', 'novel')])
    await expect(assertBlockAgentsRegistered(inkmindDir, [task('a', { agentId: 'my-agent' })])).resolves.toBeUndefined()
  })

  it('作用域非小说的代理不可用于流水线（产物需要有落点）', async () => {
    await writeCustomAgents([customAgent('list-only', 'list')])
    await expect(assertBlockAgentsRegistered(inkmindDir, [task('a', { agentId: 'list-only' })]))
      .rejects.toThrow(/不可用于流水线/)
  })

  it('递归校验子树（容器里的 task 同样受检）', async () => {
    await writeCustomAgents([])
    await expect(assertBlockAgentsRegistered(inkmindDir, [{
      kind: 'group', id: 'g', mode: 'sequence', children: [task('a', { agentId: '查无此代理' })],
    }])).rejects.toThrow(/区块代理无效/)
  })
})

describe('模板管理', () => {
  it('出厂模板随捆绑读取（四套且形态合法）', async () => {
    const bundled = await listAllTemplates(inkmindDir)
    expect(bundled.length).toBeGreaterThanOrEqual(4)
    for (const template of bundled) validatePipelineTemplate(template)
  })

  it('出厂模板的每个 task 都能通过区块校验（空白骨架除外）', async () => {
    const bundled = await listAllTemplates(inkmindDir)
    for (const template of bundled) {
      if (template.blocks.length === 0) continue
      expect(validatePipelineBlocks(template.blocks).length).toBe(template.blocks.length)
    }
  })

  it('出厂模板只引用已登记的出厂代理', async () => {
    const bundled = await listAllTemplates(inkmindDir)
    for (const template of bundled) await assertBlockAgentsRegistered(inkmindDir, template.blocks)
  })

  it('保存后覆盖同 id 模板', async () => {
    await saveTemplate(inkmindDir, { id: 't1', name: '甲', description: '说明', blocks: [task('a')] })
    const updated = await saveTemplate(inkmindDir, { id: 't1', name: '乙', description: '', blocks: [task('b')] })
    expect(updated.name).toBe('乙')
    expect((await listAllTemplates(inkmindDir)).filter(item => item.id === 't1')).toHaveLength(1)
  })

  it('空白模板合法（零区块 = 建书不建流水线）', async () => {
    const saved = await saveTemplate(inkmindDir, { id: 'blank', name: '空白骨架', description: '', blocks: [] })
    expect(saved.blocks).toEqual([])
  })

  it('删除后不再出现', async () => {
    await saveTemplate(inkmindDir, { id: 't1', name: '甲', blocks: [task('a')] })
    expect((await deleteTemplate(inkmindDir, 't1')).deleted).toBe(true)
    expect((await listAllTemplates(inkmindDir)).some(item => item.id === 't1')).toBe(false)
  })

  it('删除不存在的模板返回 deleted: false', async () => {
    expect((await deleteTemplate(inkmindDir, '不存在')).deleted).toBe(false)
  })

  it('恢复出厂模板：以捆绑内容全量覆盖', async () => {
    await saveTemplate(inkmindDir, { id: 'my-template', name: '自建模板', blocks: [task('a')] })
    const restored = await resetTemplatesToDefaults(inkmindDir)
    expect(restored.some(item => item.id === 'my-template')).toBe(false)
    expect(restored.length).toBeGreaterThanOrEqual(4)
  })

  it('工作空间模板文件损坏时回退出厂模板（不抛错、不空列表）', async () => {
    await writeFile(getTemplateFilePath(inkmindDir), '{ 坏 JSON', 'utf-8')
    const list = await listAllTemplates(inkmindDir)
    expect(list.length).toBeGreaterThanOrEqual(4)
  })

  it('从模板创建流水线：名称带日期后缀且不超长上限', async () => {
    const templates = await listAllTemplates(inkmindDir)
    const source = templates.find(item => item.blocks.length > 0)
    expect(source).toBeTruthy()
    await createPipelineFromTemplate(cwd, inkmindDir, 'n1', '测试小说', source!.id)
    const created = await listPipelines(cwd, 'n1')
    expect(created).toHaveLength(1)
    expect(created[0].name.length).toBeLessThanOrEqual(C().pipeline.nameMaxLength)
  })

  it('持续创作模板保存、读取与实例化均保留配置，实例不共享引用', async () => {
    const authoring = authoringConfig()
    const saved = await saveTemplate(inkmindDir, { id: 'continuous', name: '持续创作', blocks: authoringBlocks(), authoring })
    expect(saved.authoring).toEqual(authoring)
    const template = (await listAllTemplates(inkmindDir)).find(item => item.id === 'continuous')
    expect(template?.authoring).toEqual(authoring)
    await createPipelineFromTemplate(cwd, inkmindDir, 'n1', '测试小说', template!.id)
    const [created] = await listPipelines(cwd, 'n1')
    expect(created.authoring).toEqual(authoring)
    expect(created.authoring).not.toBe(template!.authoring)
    expect(created.blocks).not.toBe(template!.blocks)
    expect(created.blocks[0]).not.toBe(template!.blocks[0])
  })

  it('空白骨架模板只建书不建流水线', async () => {
    const templates = await listAllTemplates(inkmindDir)
    const blank = templates.find(item => item.blocks.length === 0)
    await createPipelineFromTemplate(cwd, inkmindDir, 'n1', '测试小说', blank!.id)
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('模板不存在即不建流水线（不留半成品）', async () => {
    await createPipelineFromTemplate(cwd, inkmindDir, 'n1', '测试小说', '不存在')
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('专用模板与目标作品类型不匹配时拒绝实例化', async () => {
    await mkdir(join(cwd, C().dirNames.chapterOutline), { recursive: true })
    await saveTemplate(inkmindDir, { id: 'screenplay-only', name: '剧本专用模板', kind: 'screenplay', blocks: [task('sp')] })
    await expect(createPipelineFromTemplate(cwd, inkmindDir, 'n1', '测试小说', 'screenplay-only'))
      .rejects.toThrow('模板「剧本专用模板」不适用于当前作品类型')
    expect(await listPipelines(cwd, 'n1')).toEqual([])
  })

  it('模板校验拒绝缺字段与未知字段形态', () => {
    expect(() => validatePipelineTemplate({ id: 'a', name: '甲' })).toThrow()
    expect(() => validatePipelineTemplate({ id: 'a', name: '甲', blocks: '不是数组' })).toThrow()
  })
})

describe('运行记录', () => {
  it('运行目录与分片路径都在 .inkmind 下', () => {
    expect(runDir(cwd, 'r1')).toBe(join(cwd, '.inkmind', C().paths.pipelineRunsDir, 'r1'))
    expect(unitShardPath(cwd, 'r1', 'a')).toBe(join(cwd, '.inkmind', C().paths.pipelineRunsDir, 'r1', 'units', `${unitShardFileName('a')}.json`))
  })

  it('分片文件名有界且不同键不碰撞（超长键与二次折名）', () => {
    const longKey = `写章::${'很长的卷名'.repeat(100)}::正文`
    expect(unitShardFileName(longKey).length).toBeLessThan(255)
    expect(unitShardFileName('a-b::c')).not.toBe(unitShardFileName('a::b::c'))
    expect(unitShardFileName('同一个键')).toBe(unitShardFileName('同一个键'))
  })

  it('事件按追加顺序落盘并可回读', async () => {
    const events: PipelineRunEvent[] = [
      { runId: 'r1', at: '2026-01-01T00:00:00.000Z', type: 'run-started' },
      { runId: 'r1', at: '2026-01-01T00:00:01.000Z', type: 'unit-started', unitKey: 'a' },
    ]
    for (const event of events) await appendEvent(cwd, event)
    expect(await readEvents(cwd, 'r1')).toEqual(events)
  })

  it('事件文件缺失返回空数组（不抛错）', async () => {
    expect(await readEvents(cwd, '不存在')).toEqual([])
  })

  it('事件流尾部半行（进程被杀）被丢弃而不是让整轮不可读', async () => {
    await appendEvent(cwd, { runId: 'r1', at: '2026-01-01T00:00:00.000Z', type: 'run-started' })
    const { appendFile } = await import('node:fs/promises')
    await appendFile(join(runDir(cwd, 'r1'), 'events.jsonl'), '{"type":"unit-star', 'utf-8')
    expect(await readEvents(cwd, 'r1')).toHaveLength(1)
  })

  it('单元分片按 key 存取', async () => {
    await writeUnitShard(cwd, 'r1', unit('a'))
    expect((await readUnitShard(cwd, 'r1', 'a'))?.key).toBe('a')
    expect(await readAllUnitShards(cwd, 'r1')).toEqual({ a: unit('a') })
  })

  it('损坏的单元分片不阻断其余分片读取', async () => {
    await writeUnitShard(cwd, 'r1', unit('a'))
    await writeUnitShard(cwd, 'r1', unit('b'))
    await writeFile(unitShardPath(cwd, 'r1', 'b'), '{ 坏 JSON', 'utf-8')
    expect(Object.keys(await readAllUnitShards(cwd, 'r1'))).toEqual(['a'])
  })

  it('运行摘要落盘后可按 novelId 列出（按开始时间倒序）', async () => {
    const older = { ...run('r1'), startedAt: '2026-01-01T00:00:00.000Z' }
    const newer = { ...run('r2'), startedAt: '2026-01-02T00:00:00.000Z' }
    await writeRunSummary(cwd, older)
    await writeRunSummary(cwd, newer)
    const list = await listRuns(cwd, 'n1')
    expect(list.map(item => item.runId)).toEqual(['r2', 'r1'])
  })

  it('listRuns 限流到主进程返回上限（面板再按可见上限折叠）', async () => {
    const total = C().pipeline.runtime.runListLimit + 3
    for (let index = 0; index < total; index += 1) {
      await writeRunSummary(cwd, {
        ...run(`r${String(index).padStart(3, '0')}`),
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      })
    }
    expect((await listRuns(cwd, 'n1')).length).toBe(C().pipeline.runtime.runListLimit)
  })

  it('运行记录按所在目录归属（书号在读出时归一为当前小说）', async () => {
    await writeRunSummary(cwd, run('r1'))
    const listed = await listRuns(cwd, 'n2')
    expect(listed.map(item => item.runId)).toEqual(['r1'])
    expect(listed[0].novelId).toBe('n2')
    expect((await readRun(cwd, 'n2', 'r1'))?.novelId).toBe('n2')
  })

  it('修剪按保留上限保留最近若干运行', async () => {
    const keep = C().pipeline.runtime.runRetentionLimit
    const total = keep + 2
    for (let index = 0; index < total; index += 1) {
      await writeRunSummary(cwd, {
        ...run(`r${String(index).padStart(3, '0')}`),
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      })
    }
    await pruneRunDirs(cwd)
    const remaining = await readdir(join(cwd, '.inkmind', C().paths.pipelineRunsDir))
    expect(remaining.length).toBeLessThanOrEqual(keep)
    expect(remaining).toContain(`r${String(total - 1).padStart(3, '0')}`)
  })

  it('修剪不会误删非运行目录的同级文件', async () => {
    await writeRunSummary(cwd, run('r1'))
    const sibling = join(cwd, '.inkmind', C().paths.pipelineRunsDir, '说明.txt')
    await writeFile(sibling, '不是运行目录', 'utf-8')
    await pruneRunDirs(cwd)
    expect((await readdir(join(cwd, '.inkmind', C().paths.pipelineRunsDir))).sort()).toEqual(['r1', '说明.txt'])
  })

  it('runId 唯一（毫秒时间 + 随机后缀）', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newRunId()))
    expect(ids.size).toBe(50)
    expect([...ids][0]).toMatch(/^[0-9a-zA-Z-]+$/)
  })
})