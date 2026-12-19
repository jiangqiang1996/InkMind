// 能力清单的变更类执行体（workspace-tools/capabilities）单测：
// 钉住「能力本体只定义一次」的落点——建书、建流水线、配置工具权限三个执行体的行为：
// 参数校验 → 委派 → 落盘/创建 → 按变更域广播 → 回执形状。
// 工具绑定的归一/作用域/落点分权由 fs/tool-binding-edit 自己钉住，此处只验适配层。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  root: '/ws',
  novel: { id: 'nv-1', name: '书甲', path: '/ws/nv-1' } as { id: string; name: string; path: string } | null,
  createNovel: vi.fn(async (_root: string, args: { name?: string; author?: string }) => ({
    id: 'nv-new', name: args.name ?? '未命名小说', path: '/ws/nv-new',
  })),
  createPipeline: vi.fn(async (_cwd: string, args: { name: string; blocks: unknown[]; authoring?: unknown }) => ({
    id: 'pl-1', name: args.name, blocks: args.blocks, ...(args.authoring ? { authoring: args.authoring } : {}),
  })),
  broadcastConfig: vi.fn(),
  broadcastNovels: vi.fn(),
  validateBlocks: vi.fn((blocks: unknown) => blocks as unknown[]),
  assertAgents: vi.fn(async () => undefined),
  updateToolBindings: vi.fn(async (_dir: string, agentId: string, entries: readonly string[]) => ({
    agentId,
    label: agentId === 'general' ? '通用代理' : '我的代理',
    toolNames: [...entries],
    target: 'builtin' as 'builtin' | 'custom',
  })),
  pipeline: null as Record<string, unknown> | null,
  getPipeline: vi.fn(async () => h.pipeline),
  startPipeline: vi.fn(async () => ({ runId: 'run-1', unitKeys: [], handle: {} })),
  compilePlan: vi.fn(async () => ({ plan: { units: [{ key: 'static' }] } })),
  assertPipelineRunInput: vi.fn(),
  createAuthoringPlan: vi.fn(() => ({
    units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] },
  })),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => h.root),
  getAppConfigPath: vi.fn(() => '/cfg/app.json'),
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  listNovels: vi.fn(async () => []),
  getNovelRecord: vi.fn(async () => h.novel),
  createNovel: h.createNovel,
}))

vi.mock('../../../src/main/pipeline/definition-store.js', () => ({
  validatePipelineBlocks: h.validateBlocks,
  assertBlockAgentsRegistered: h.assertAgents,
  createPipeline: h.createPipeline,
  getPipeline: h.getPipeline,
  assertPipelineRunInput: h.assertPipelineRunInput,
  createAuthoringPlan: h.createAuthoringPlan,
}))

vi.mock('../../../src/main/pipeline/command-bus.js', () => ({
  ensurePipelineStartAllowed: vi.fn(async () => undefined),
  startPipeline: h.startPipeline,
  resumePipeline: vi.fn(async () => null),
  pausePipeline: vi.fn(async () => true),
  abortPipeline: vi.fn(async () => true),
}))

vi.mock('../../../src/main/pipeline/compile.js', () => ({ compilePlan: h.compilePlan }))
vi.mock('../../../src/main/workspace-tools/window-manager.js', () => ({ getWorkspaceWindowManager: vi.fn(() => ({})) }))

vi.mock('../../../src/main/fs/tool-binding-edit.js', () => ({
  updateAgentToolBindings: h.updateToolBindings,
}))

vi.mock('../../../src/main/mcp-server/broadcast.js', () => ({
  attachBroadcastWindowManager: vi.fn(),
  broadcastConfigChanged: h.broadcastConfig,
  broadcastNovelsChanged: h.broadcastNovels,
}))

import { capabilityOf } from '../../../src/main/workspace-tools/capabilities.js'
import { C } from '../../../src/shared/app-config.js'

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

describe('能力清单 · 变更类执行体', () => {
  beforeEach(() => {
    h.root = '/ws'
    h.novel = { id: 'nv-1', name: '书甲', path: '/ws/nv-1' }
    h.broadcastConfig.mockClear()
    h.broadcastNovels.mockClear()
    h.createPipeline.mockClear()
    h.createNovel.mockClear()
    h.updateToolBindings.mockClear()
    h.updateToolBindings.mockImplementation(async (_dir: string, agentId: string, entries: readonly string[]) => ({
      agentId,
      label: agentId === 'general' ? '通用代理' : '我的代理',
      toolNames: [...entries],
      target: 'builtin' as 'builtin' | 'custom',
    }))
    h.pipeline = { id: 'pl-1', name: '全书流水线', blocks: [] }
  })

  it('create_novel：建书后广播小说列表变更（不是配置面板）并回执 id/name/path', async () => {
    const capability = capabilityOf('create_novel')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ name: '新书', author: '作者甲' }) as { id: string; name: string; path: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '新书', author: '作者甲' }, '/cfg/app.json')
    expect(h.broadcastNovels).toHaveBeenCalledTimes(1)
    expect(h.broadcastConfig).not.toHaveBeenCalled()
    expect(result.id).toBe('nv-new')
    expect(result.name).toBe('新书')
  })

  it('create_novel 支持 kind/sourceNovelId 跨类型参考；create_screenplay 固定建剧本', async () => {
    const createNovelCap = capabilityOf('create_novel')
    const novelResult = await createNovelCap!.run({ name: '剧甲', kind: 'screenplay', sourceNovelId: 'nv-src' }) as { id: string; kind: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '剧甲', kind: 'screenplay', sourceNovelId: 'nv-src' }, '/cfg/app.json')
    expect(novelResult).toMatchObject({ id: 'nv-new', kind: 'screenplay' })
    await expect(createNovelCap!.run({ kind: 'bad' })).rejects.toThrow('kind 只能是')
    await expect(createNovelCap!.run({ kind: 'invalid-type' })).rejects.toThrow('kind 只能是')

    const screenplayCap = capabilityOf('create_screenplay')
    expect(screenplayCap).toBeTruthy()
    const screenplayResult = await screenplayCap!.run({ name: '短剧甲', author: '作者甲', sourceNovelId: 'nv-src' }) as { id: string; kind: string }
    expect(h.createNovel).toHaveBeenCalledWith('/ws', { name: '短剧甲', author: '作者甲', kind: 'screenplay', sourceNovelId: 'nv-src' }, '/cfg/app.json')
    expect(screenplayResult).toMatchObject({ id: 'nv-new', kind: 'screenplay' })
  })

  it('创作事务与治理能力执行体可直接调用（同名能力转发到既有事务实现）', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['script', { action: 'bad' }],
      ['chapter_write', {}],
      ['chapter_patch', {}],
      ['chapter_begin', {}],
      ['chapter_append', {}],
      ['chapter_commit', {}],
      ['chapter_abort', {}],
      ['generate_image', {}],
      ['count_words', {}],
      ['inspect_body', {}],
      ['check_chapter_titles', { scope: 'bad' }],
      ['save_draft', {}],
      ['run_skill_script', {}],
      ['rename_scan', {}],
      ['update_app_settings', {}],
      ['update_mcp_config', {}],
      ['manage_skills', {}],
    ]
    for (const [name, input] of cases) {
      const capability = capabilityOf(name)
      expect(capability, `缺少能力 ${name}`).toBeTruthy()
      await expect(capability!.run(input), name).rejects.toThrow()
    }
  })

  it('create_pipeline：校验区块树 → 建流水线 → 广播配置变更', async () => {
    const capability = capabilityOf('create_pipeline')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ novelId: 'nv-1', name: '章节流水线', blocks: [{ kind: 'task', goal: '写一章', agentId: 'writer' }] }) as { id: string; name: string; blockCount: number }
    expect(h.validateBlocks).toHaveBeenCalled()
    expect(h.assertAgents).toHaveBeenCalled()
    expect(h.createPipeline).toHaveBeenCalledWith('/ws/nv-1', expect.objectContaining({ name: '章节流水线' }))
    expect(h.broadcastConfig).toHaveBeenCalledWith()
    expect(result).toMatchObject({ id: 'pl-1', name: '章节流水线', blockCount: 1 })
  })

  it('create_pipeline：持续创作配置校验后透传创建层并原样回执', async () => {
    const capability = capabilityOf('create_pipeline')
    const authoring = authoringConfig()
    const result = await capability!.run({ novelId: 'nv-1', name: '持续创作', blocks: authoringBlocks(), authoring }) as {
      id: string; authoring: unknown
    }
    expect(h.createPipeline).toHaveBeenCalledWith('/ws/nv-1', expect.objectContaining({ name: '持续创作', authoring }))
    expect(result.authoring).toEqual(authoring)
  })

  it('create_pipeline：持续创作配置显式 null 在建流水线前拒绝', async () => {
    const capability = capabilityOf('create_pipeline')
    await expect(capability!.run({ novelId: 'nv-1', name: '持续创作', blocks: authoringBlocks(), authoring: null }))
      .rejects.toThrow('自动创作配置无效')
    expect(h.createPipeline).not.toHaveBeenCalled()
  })

  it('create_pipeline：小说不存在 → 中文原因（不建流水线）', async () => {
    h.novel = null
    const capability = capabilityOf('create_pipeline')
    await expect(capability!.run({ novelId: 'nv-x', name: 'x', blocks: [] })).rejects.toThrow(/小说不存在/)
    expect(h.createPipeline).not.toHaveBeenCalled()
  })

  it('run_pipeline：范围参数非法在编排前拒绝（能力体自身的第二道裁决，全局工具层之外直达入口仍被拦）', async () => {
    const capability = capabilityOf('run_pipeline')
    expect(capability).toBeTruthy()
    await expect(capability!.run({ novelId: 'nv-1', pipelineId: 'pl-1', limit: 1.5 }))
      .rejects.toThrow('limit 必须为非负整数')
    await expect(capability!.run({ novelId: 'nv-1', pipelineId: 'pl-1', limit: -1 }))
      .rejects.toThrow('limit 必须为非负整数')
    await expect(capability!.run({ novelId: 'nv-1', pipelineId: 'pl-1', from: 0 }))
      .rejects.toThrow('from 必须为正整数')
    await expect(capability!.run({ novelId: 'nv-1', pipelineId: 'pl-1', only: 'bogus' }))
      .rejects.toThrow('only 必须为 all / missing / unsatisfied')
  })

  it('run_pipeline：持续创作不静态编译，传空计划与作者定义并返回空 unitKeys', async () => {
    const pipeline = { id: 'pl-continuous', name: '持续创作', blocks: [], authoring: authoringConfig() }
    h.pipeline = pipeline
    const capability = capabilityOf('run_pipeline')
    const result = await capability!.run({ novelId: 'nv-1', pipelineId: pipeline.id, input: '继续创作' }) as {
      runId: string; unitKeys: string[]
    }
    expect(result).toEqual({ runId: expect.any(String), unitKeys: [] })
    expect(h.compilePlan).not.toHaveBeenCalled()
    expect(h.createAuthoringPlan).toHaveBeenCalledTimes(1)
    expect(h.assertPipelineRunInput).toHaveBeenCalledWith({ input: '继续创作' })
    expect(h.startPipeline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      pipelineId: pipeline.id,
      params: { input: '继续创作' },
      compiled: { plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } } },
      authoringDefinition: pipeline,
    }))
  })

  it('run_pipeline：limit=0（本轮不产出章节）合法并原样透传', async () => {
    const pipeline = { id: 'pl-zero', name: '持续创作', blocks: [], authoring: authoringConfig() }
    h.pipeline = pipeline
    const capability = capabilityOf('run_pipeline')
    await capability!.run({ novelId: 'nv-1', pipelineId: pipeline.id, limit: 0 })
    expect(h.assertPipelineRunInput).toHaveBeenCalledWith({ limit: 0 })
    expect(h.startPipeline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      params: { limit: 0 },
    }))
  })

  it('update_tool_bindings：委派统一编排器并广播工具绑定变更', async () => {
    const capability = capabilityOf('update_tool_bindings')
    expect(capability).toBeTruthy()
    const result = await capability!.run({ agentId: 'general', toolNames: ['read', 'write'] }) as { agentId: string; toolNames: string[] }
    expect(h.updateToolBindings).toHaveBeenCalledWith(join('/ws', '.inkmind'), 'general', ['read', 'write'])
    expect(h.broadcastConfig).toHaveBeenCalledWith('skillBindings')
    expect(result).toEqual({ agentId: 'general', toolNames: ['read', 'write'] })
  })

  it('update_tool_bindings：自定义代理按 customAgents 广播（面板刷新域不同）', async () => {
    h.updateToolBindings.mockResolvedValueOnce({
      agentId: 'my-agent', label: '我的代理', toolNames: ['read'], target: 'custom',
    })
    const capability = capabilityOf('update_tool_bindings')
    const result = await capability!.run({ agentId: 'my-agent', toolNames: ['read'] })
    expect(result).toEqual({ agentId: 'my-agent', toolNames: ['read'] })
    expect(h.broadcastConfig).toHaveBeenCalledWith('customAgents')
  })

  it('update_tool_bindings：代理 ID 无效 → 中文原因（不广播）', async () => {
    h.updateToolBindings.mockRejectedValueOnce(new Error('代理 ID 无效: nope'))
    const capability = capabilityOf('update_tool_bindings')
    await expect(capability!.run({ agentId: 'nope', toolNames: [] })).rejects.toThrow(/代理 ID 无效/)
    expect(h.broadcastConfig).not.toHaveBeenCalled()
  })

  it('update_tool_bindings：缺 toolNames / 非字符串数组即拒绝（不得静默清空该代理绑定）', async () => {
    const capability = capabilityOf('update_tool_bindings')
    await expect(capability!.run({ agentId: 'general' })).rejects.toThrow(/工具名清单无效/)
    await expect(capability!.run({ agentId: 'general', toolNames: 'read' })).rejects.toThrow(/工具名清单无效/)
    await expect(capability!.run({ agentId: 'general', toolNames: ['read', 1] })).rejects.toThrow(/工具名清单无效/)
    expect(h.updateToolBindings).not.toHaveBeenCalled()
  })

  it('list_files / list_novel_files 不暴露 .inkmind 配置树', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-cap-files-'))
    const novelPath = join(root, 'nv-1')
    await mkdir(join(root, '.inkmind'), { recursive: true })
    await mkdir(join(novelPath, '.inkmind'), { recursive: true })
    await mkdir(join(novelPath, C().dirNames.mainText), { recursive: true })
    await writeFile(join(root, '总纲.md'), '总纲', 'utf-8')
    await writeFile(join(root, '.inkmind', 'secret.md'), '配置', 'utf-8')
    await writeFile(join(novelPath, '.inkmind', 'secret.md'), '配置', 'utf-8')
    await writeFile(join(novelPath, C().dirNames.mainText, '0001-甲.txt'), '正文', 'utf-8')
    const savedRoot = h.root
    const savedNovel = h.novel
    h.root = root
    h.novel = { id: 'nv-1', name: '书甲', path: novelPath }
    try {
      const entries = await capabilityOf('list_files')!.run({}) as { entries: string[] }
      expect(entries.entries).toContain('总纲')
      expect(entries.entries).not.toContain('.inkmind')
      const files = await capabilityOf('list_novel_files')!.run({ novelId: 'nv-1' }) as { files: string[] }
      expect(files.files).toContain(`${C().dirNames.mainText}/0001-甲.txt`)
      expect(files.files.every(path => !path.split('/').some(segment => segment.toLowerCase() === '.inkmind'))).toBe(true)
    } finally {
      h.root = savedRoot
      h.novel = savedNovel
      await rm(root, { recursive: true, force: true })
    }
  })

  it('list_skills withTree 隐藏停用的单文件技能（不泄漏停用包）并带出启用态', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkmind-cap-skills-'))
    const agentDir = join(root, '.inkmind')
    const skillsDir = join(agentDir, C().paths.skillsDir)
    const agentsDir = join(agentDir, C().paths.agentDir)
    await mkdir(skillsDir, { recursive: true })
    await mkdir(agentsDir, { recursive: true })
    await writeFile(join(skillsDir, 'active-skill.md'), '---\nname: 启用技能\ndescription: 启用\n---\n正文', 'utf-8')
    await writeFile(join(skillsDir, 'offline-skill.md'), '---\nname: 停用技能\ndescription: 停用\n---\n正文', 'utf-8')
    await writeFile(join(agentsDir, C().paths.skillBindingsFile), JSON.stringify({
      bindings: {}, disabled: ['offline-skill'],
    }), 'utf-8')
    const savedRoot = h.root
    h.root = root
    try {
      const tree = await capabilityOf('list_skills')!.run({ withTree: true }) as {
        skills: Array<{ key: string; path: string; skill?: { disabledState?: string } }>
      }
      expect(tree.skills.map(node => node.key)).toEqual(['active-skill'])
      expect(tree.skills[0]).toMatchObject({ path: 'active-skill.md', skill: { disabledState: 'on' } })
    } finally {
      h.root = savedRoot
      await rm(root, { recursive: true, force: true })
    }
  })
})
