/**
 * 真实模型集成测试：工作流画布引擎全链路（真实 dsh 会话 + 真实模型 HTTP）。
 *
 * 验证：
 *  - 执行节点（写模式）在独立全新会话中调用 write 落盘声明产物；
 *  - 审查节点在独立只读会话中读取交接包并输出严格 JSON 结论（pass=true）；
 *  - 运行自动推进到终态 completed，交接包/尝试详情/事件日志落盘；
 *  - 每次节点尝试的 sessionKey 唯一，且无审批/问答卡推送（无人值守宿主 seam）。
 *
 * 模型来源：tests/helpers/model-preflight 环境注入 provider；未配置/不可用整组跳过。
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup.js'
import {
  identityCipher,
  probeRealModel,
  resolveRealModelTarget,
  seedRealModelProvider,
  writeRealModelBindings,
} from '../helpers/model-preflight.js'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { C } from '../../src/shared/app-config.js'
import type { WorkflowGraph } from '../../src/shared/types/workflow.js'
import type { WindowManager } from '../../src/main/window-manager.js'

const target = await resolveRealModelTarget()
const configured = target !== null
beforeEach(async (ctx) => {
  const probe = await probeRealModel()
  if (!probe.ready) ctx.skip(probe.reason)
}, 120_000)
const describeReal = configured ? describe : describe.skip

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: vi.fn(() => fakeUserData.path), getAppPath: vi.fn(() => process.cwd()) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

const NOVEL_ID = '工作流真模型小说'
let root = ''
let novelDir = ''
let agentDir = ''
const sent: Array<{ channel: string; payload: unknown }> = []
const windowManager = {
  getWebContents: () => ({
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
  }),
} as unknown as WindowManager

beforeAll(async () => {
  if (!configured) return
  root = await mkdtemp(join(tmpdir(), 'inkmind-wf-real-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-wf-real-ud-'))
  novelDir = join(root, NOVEL_ID)
  agentDir = join(root, '.inkmind')
  await Promise.all([
    mkdir(join(novelDir, '正文'), { recursive: true }),
    mkdir(join(novelDir, '资料'), { recursive: true }),
    mkdir(join(novelDir, '.inkmind'), { recursive: true }),
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    mkdir(join(agentDir, 'skills'), { recursive: true }),
  ])
  await writeRealModelBindings(agentDir, target!, { agentIds: ['novel-writer', 'novel-general'] })
  await seedRealModelProvider(agentDir, target!, identityCipher)
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: {
      ...factoryBindings,
      'novel-writer': ['read', 'write', 'count_words'],
      'novel-general': ['read', 'write', 'count_words', 'inspect_body'],
    },
  }), 'utf-8')
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
    base: '你是中文小说写作与审稿助手。',
    agents: factoryPresets.agents,
  }), 'utf-8')
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describeReal('真实模型：工作流引擎（独立会话/交接/审查/无人值守）', () => {
  it('执行节点写入产物 → 审查节点通过 → 运行 completed，会话键唯一且无交互卡', { timeout: 240_000, retry: 2 }, async () => {
    const { createWorkflow } = await import('../../src/main/workflow/definition-store.js')
    const { WorkflowEngine, createFreshRun } = await import('../../src/main/workflow/engine.js')
    const { readRun, readAttemptDetail, writeGraphSnapshot, writeRun } = await import('../../src/main/workflow/run-store.js')
    const { getVersionRepository } = await import('../../src/main/agent/version-repository.js')

    const base = await createWorkflow(novelDir, { novelId: NOVEL_ID, name: '真模型工作流', projectKind: 'novel', agentDir })
    const promptId = base.graph.nodes.find(node => node.kind === 'prompt')!.id
    const reviewId = 'd-1'
    const graph: WorkflowGraph = {
      entryNodeId: promptId,
      nodes: [
        {
          id: promptId,
          kind: 'prompt',
          title: '写雨夜开头',
          position: { x: 80, y: 160 },
          instruction: '本次选题：{{topic}}。请调用 write 工具，把一段约 80 字的中文小说开头写入文件 资料/雨夜开头.md，内容必须包含雨夜、剑客、酒馆三个元素。写完后用一句话总结你写了什么。',
          agentId: 'novel-writer',
          outputMode: 'write',
          writes: ['资料/雨夜开头.md'],
        },
        {
          id: reviewId,
          kind: 'decision',
          title: '判断开头文件',
          position: { x: 460, y: 160 },
          instruction: '检查 资料/雨夜开头.md 是否已写入且内容是一段包含雨夜、剑客/酒馆元素的中文小说开头。只要文件存在且内容相关就判定 pass=true；仅当内容明显缺失或完全无关时 pass=false 并给出 defects 与 requiredFixes。',
          agentId: 'novel-general',
        },
      ],
      edges: [
        { id: 'e-pair', from: promptId, to: reviewId, when: 'always' },
      ],
    }
    // 通过 updateWorkflow 写回图，确保定义落盘校验通过
    const { updateWorkflow } = await import('../../src/main/workflow/definition-store.js')
    const workflow = await updateWorkflow(novelDir, {
      novelId: NOVEL_ID, workflowId: base.id, graph,
      parameters: [{ key: 'topic', label: '选题', required: true }],
    })
    expect(workflow.graph.nodes).toHaveLength(2)
    expect(workflow.parameters).toEqual([{ key: 'topic', label: '选题', required: true }])

    await getVersionRepository(novelDir, NOVEL_ID).initialize()

    const runId = 'run-real-' + Date.now().toString(36)
    const run = createFreshRun({
      runId,
      workflowId: workflow.id,
      novelId: NOVEL_ID,
      workflowName: workflow.name,
      graph,
      input: '开头节奏要快',
      params: { topic: '雨夜剑客' },
    })
    await writeGraphSnapshot(novelDir, runId, graph)
    await writeRun(novelDir, run)

    const entry = WorkflowEngine.start({
      windowManager,
      cwd: novelDir,
      novelId: NOVEL_ID,
      agentDir,
      run,
      graph,
      fresh: true,
      projectKind: 'novel',
    })
    await entry.settled

    const stored = await readRun(novelDir, NOVEL_ID, runId)
    expect(stored).not.toBeNull()
    // 诊断输出：运行失败时给出原因，便于定位真实模型输出形态
    if (stored!.status !== 'completed') {
      const detailPath = join(novelDir, '.inkmind', C().paths.workflowRunsDir, runId)
      throw new Error(`工作流未完成：status=${stored!.status} reason=${stored!.terminalReason ?? ''} dir=${detailPath}`)
    }
    expect(stored!.status).toBe('completed')
    expect(stored!.params).toEqual({ topic: '雨夜剑客' })
    expect(stored!.stats.nodeRuns).toBe(2)
    expect(stored!.transitions.map(t => `${t.from}>${t.to ?? 'END'}:${t.when}`)).toEqual([
      `${promptId}>${reviewId}:always`,
      `${reviewId}>END:pass`,
    ])

    const promptDetail = await readAttemptDetail(novelDir, runId, promptId, 1, 1)
    const reviewDetail = await readAttemptDetail(novelDir, runId, reviewId, 1, 1)
    expect(promptDetail).not.toBeNull()
    expect(reviewDetail).not.toBeNull()
    expect(promptDetail!.status).toBe('completed')
    expect(reviewDetail!.status).toBe('completed')
    expect(promptDetail!.sessionKey).toMatch(new RegExp(`^wf:${runId}:${promptId}:v1:a1:`))
    expect(reviewDetail!.sessionKey).toMatch(new RegExp(`^wf:${runId}:${reviewId}:v1:a1:`))
    expect(promptDetail!.sessionKey).not.toBe(reviewDetail!.sessionKey)
    expect(promptDetail!.prompt).toContain('【无人值守执行规则】')
    expect(promptDetail!.prompt).toContain('本次选题：雨夜剑客')
    expect(promptDetail!.prompt).not.toContain('{{topic}}')
    expect(promptDetail!.prompt).toContain('【运行参数】\n- topic：雨夜剑客')
    expect(reviewDetail!.prompt).toContain('【无人值守判断规则】')
    expect(reviewDetail!.prompt).toContain('【上下游上下文】')
    expect(reviewDetail!.verdict).toMatchObject({ pass: true })

    // 产物已写入且交接/审查落盘
    const content = await readFile(join(novelDir, '资料', '雨夜开头.md'), 'utf-8')
    expect(content.trim().length).toBeGreaterThan(10)
    expect(content).toMatch(/剑客|酒馆/)
    expect(content).toMatch(/雨|夜/)
    expect(promptDetail!.handoff!.artifacts[0]).toMatchObject({ path: '资料/雨夜开头.md', exists: true })
    expect(promptDetail!.handoff!.artifacts[0]!.bytes).toBeGreaterThan(0)

    // 运行事件日志完整
    const eventsRaw = await readFile(join(novelDir, '.inkmind', C().paths.workflowRunsDir, runId, 'events.jsonl'), 'utf-8')
    const eventTypes = eventsRaw.trim().split('\n').map(line => (JSON.parse(line) as { type: string }).type)
    expect(eventTypes[0]).toBe('run-started')
    expect(eventTypes.at(-1)).toBe('run-finished')
    expect(eventTypes).toContain('attempt-started')
    expect(eventTypes).toContain('edge-taken')

    // 无人值守：全程不得推送审批/问答卡
    const interactiveChannels = sent.filter(item =>
      item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED || item.channel === C().ipcChannels.AGENT_QUESTION_ASKED)
    expect(interactiveChannels).toEqual([])
    // 实时事件有节点开始/结束/完成
    const channels = sent.map(item => item.channel)
    expect(channels).toContain(C().ipcChannels.WORKFLOW_NODE_START)
    expect(channels).toContain(C().ipcChannels.WORKFLOW_NODE_SETTLED)
    expect(channels).toContain(C().ipcChannels.WORKFLOW_COMPLETE)
  })
})
