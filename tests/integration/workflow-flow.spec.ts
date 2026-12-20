// 工作流引擎集成（脚本化 mock 模型 + 真实 dsh 运行时/文件系统）：无人值守会话策略、写入落盘、审查重试与上下文交接
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup.js'
import { createScriptedModelServer, mockModelTarget, seedTestModel, type ScriptedModelServer } from '../helpers/model-preflight.js'
import { mockToolResults, type MockModelScript } from '../helpers/mock-model.js'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { C, setAppConstants } from '../../src/shared/app-config.js'
import type { WorkflowGraph, WorkflowPromptNode, WorkflowDecisionNode } from '../../src/shared/types/workflow.js'
import type { WindowManager } from '../../src/main/window-manager.js'
import { resetApprovalHostForTests } from '../../src/main/agent/approval-host.js'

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

const originalConstants = structuredClone(C())
const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

const NOVEL_ID = '工作流集成小说'
let mockServer: ScriptedModelServer | null = null
let root = ''
let novelDir = ''
let agentDir = ''
const sent: Array<{ channel: string; payload: unknown }> = []
const windowManager = {
  getWebContents: () => ({
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
  }),
} as unknown as WindowManager

beforeEach(async () => {
  resetApprovalHostForTests()
  setAppConstants({
    ...originalConstants,
    workflow: { ...originalConstants.workflow, retryBackoffMs: [10, 10] },
  })
  sent.length = 0
  root = await mkdtemp(join(tmpdir(), 'inkmind-wf-flow-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-wf-flow-ud-'))
  novelDir = join(root, NOVEL_ID)
  agentDir = join(root, '.inkmind')
  await Promise.all([
    mkdir(join(novelDir, '正文'), { recursive: true }),
    mkdir(join(novelDir, '资料'), { recursive: true }),
    mkdir(join(novelDir, '.inkmind'), { recursive: true }),
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    mkdir(join(agentDir, 'skills'), { recursive: true }),
  ])
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: {
      ...factoryBindings,
      'novel-writer': ['read', 'write', 'chapter_write', 'count_words'],
      'novel-general': ['read', 'write', 'count_words', 'inspect_body'],
    },
  }), 'utf-8')
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
    base: '你是中文小说写作与审稿助手。',
    agents: factoryPresets.agents,
  }), 'utf-8')
})

afterEach(async () => {
  resetApprovalHostForTests()
  setAppConstants(originalConstants)
  await mockServer?.close()
  mockServer = null
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

function makeGraph(): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [
      {
        id: 'p-1', kind: 'prompt', title: '写开头', position: { x: 0, y: 0 },
        instruction: '调用 write 工具写入 资料/片段.md，内容包含雨夜与剑客。',
        agentId: 'novel-writer', outputMode: 'write', writes: ['资料/片段.md'],
      },
      {
        id: 'd-1', kind: 'decision', title: '判断开头', position: { x: 400, y: 0 },
        instruction: '检查 资料/片段.md 存在且内容包含雨夜与剑客。', agentId: 'novel-general',
      },
    ],
    edges: [{ id: 'e-pair', from: 'p-1', to: 'd-1', when: 'always' }],
  }
}

describe('工作流集成：真实 dsh 会话 + 脚本化 mock 模型', () => {
  it('写入节点无产物先失败重试 → 调用 write 落盘；审查非法 JSON 重试 → pass 完成；全程无交互卡', async () => {
    let promptSessions = 0
    let reviewAttempts = 0
    const script: MockModelScript = (request) => {
      const isReview = request.lastUserText.includes('【判断提示词】')
      if (isReview) {
        reviewAttempts += 1
        // 审查会话：不得出现 write/ask/delegate/workflow/MCP 等白名单外工具
        expect(request.toolNames).not.toContain('write')
        expect(request.toolNames).not.toContain('ask_user_question')
        expect(request.toolNames).not.toContain('delegate_task')
        expect(request.toolNames).not.toContain(C().dsh.workflow.toolName)
        expect(request.toolNames.some(name => name.startsWith('mcp__'))).toBe(false)
        expect(request.toolNames).toContain('read')
        if (reviewAttempts === 1) return { text: '审查通过（但不是 JSON）' }
        return { text: JSON.stringify({ pass: true, summary: '产物合格', defects: [], requiredFixes: [] }) }
      }
      const results = mockToolResults(request.messages)
      const writeDone = results.some(result => result.name === 'write')
      if (writeDone) return { text: '已写入 资料/片段.md，摘要：雨夜剑客走进酒馆。' }
      // 第一轮会话不调用工具（只有文本草稿），第二轮会话才调用 write：验证缺产物尝试失败重试
      if (!request.toolNames.includes('write')) {
        throw new Error(`写入节点工具面缺少 write：${request.toolNames.join(',')}`)
      }
      expect(request.toolNames).not.toContain('ask_user_question')
      expect(request.toolNames).not.toContain('delegate_task')
      expect(request.toolNames).not.toContain(C().dsh.workflow.toolName)
      expect(request.toolNames.some(name => name.startsWith('mcp__'))).toBe(false)
      expect(request.toolNames).not.toContain(C().agents.shellToolNames[0])
      // 第一会话仅出现一次请求；第二次请求进入这里说明是新会话重试
      const isFirstSession = !request.lastUserText.includes('【交接上下文】') || promptSessions === 0
      if (isFirstSession) {
        promptSessions += 1
        return { text: '只给了草稿文字，没有落盘。' }
      }
      promptSessions += 1
      return { toolCall: { name: 'write', args: { file_path: '资料/片段.md', content: '雨夜，剑客推门走进酒馆。' } } }
    }
    mockServer = await createScriptedModelServer(script)
    await seedTestModel(agentDir, mockModelTarget(mockServer.url), plain => Buffer.from(plain, 'utf-8').toString('base64'), { agentIds: ['novel-writer', 'novel-general'] })

    // 动态导入在模型/运行时装配前完成
    const { WorkflowEngine, createFreshRun } = await import('../../src/main/workflow/engine.js')
    const { readRun, readAttemptDetail } = await import('../../src/main/workflow/run-store.js')
    const { getVersionRepository } = await import('../../src/main/agent/version-repository.js')
    const graph = makeGraph()
    await getVersionRepository(novelDir, NOVEL_ID).initialize()
    const runId = 'run-mock-1'
    const run = createFreshRun({
      runId, workflowId: 'wf-1', novelId: NOVEL_ID, workflowName: '集成工作流', graph, input: '节奏紧凑',
    })
    const entry = WorkflowEngine.start({
      windowManager, cwd: novelDir, novelId: NOVEL_ID, agentDir, run, graph, fresh: true, projectKind: 'novel',
    })
    await entry.settled
    const stored = (await readRun(novelDir, NOVEL_ID, runId))!
    expect(stored.status, stored.terminalReason).toBe('completed')
    // 写入节点 2 次尝试（无产物失败→写入成功），审查节点 2 次尝试（非法 JSON→合法通过）
    expect(stored.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])
    expect(stored.nodeStates['p-1']!.visits[0]!.attempts[0]!.error).toContain('未产出任何声明产物')
    expect(stored.nodeStates['d-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])
    expect(stored.nodeStates['d-1']!.visits[0]!.attempts[0]!.error).toContain('判断结论无效')
    expect(stored.nodeStates['d-1']!.visits[0]!.verdict).toMatchObject({ pass: true, summary: '产物合格' })
    expect(stored.stats).toEqual({ nodeRuns: 2, attempts: 4 })

    // 产物真实落盘
    expect(await readFile(join(novelDir, '资料', '片段.md'), 'utf-8')).toBe('雨夜，剑客推门走进酒馆。')

    const promptFirst = await readAttemptDetail(novelDir, runId, 'p-1', 1, 1)
    const promptSecond = await readAttemptDetail(novelDir, runId, 'p-1', 1, 2)
    const reviewFirst = await readAttemptDetail(novelDir, runId, 'd-1', 1, 1)
    const reviewSecond = await readAttemptDetail(novelDir, runId, 'd-1', 1, 2)
    const keys = [promptFirst, promptSecond, reviewFirst, reviewSecond].map(detail => detail!.sessionKey)
    expect(new Set(keys).size).toBe(4)
    expect(keys.every(key => key.startsWith(`wf:${runId}:`))).toBe(true)
    // 第一次写入尝试失败、第二次成功且产物事实进入交接
    expect(promptSecond!.handoff!.artifacts[0]).toMatchObject({ path: '资料/片段.md', exists: true })
    // 审查会话提示词由宿主注入被审查节点交接（跨节点仅通过交接包）
    expect(reviewSecond!.prompt).toContain('【上下游上下文】')
    expect(reviewSecond!.prompt).toContain('雨夜，剑客推门走进酒馆。')
    expect(reviewSecond!.prompt).toContain('【历史判断结论】')

    // 全程无审批/问答卡推送
    const interactive = sent.filter(item =>
      item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED || item.channel === C().ipcChannels.AGENT_QUESTION_ASKED)
    expect(interactive).toEqual([])
  }, 120_000)

  it('正文产物经 chapter_write 落盘：白名单允许声明路径并进入交接事实', async () => {
    const script: MockModelScript = (request) => {
      if (request.lastUserText.includes('【判断提示词】')) {
        return { text: JSON.stringify({ pass: true, summary: '章节合格', defects: [], requiredFixes: [] }) }
      }
      const done = mockToolResults(request.messages).some(result => result.name === 'chapter_write')
      if (done) return { text: '章节已写入 正文/0001-雨夜.txt。' }
      return { toolCall: { name: 'chapter_write', args: { file_path: '正文/0001-雨夜.txt', content: '第一章 雨夜\n雨夜，剑客推门走进酒馆。' } } }
    }
    mockServer = await createScriptedModelServer(script)
    await seedTestModel(agentDir, mockModelTarget(mockServer.url), plain => Buffer.from(plain, 'utf-8').toString('base64'), { agentIds: ['novel-writer', 'novel-general'] })
    const { WorkflowEngine, createFreshRun } = await import('../../src/main/workflow/engine.js')
    const { readRun } = await import('../../src/main/workflow/run-store.js')
    const { getVersionRepository } = await import('../../src/main/agent/version-repository.js')
    const graph = makeGraph()
    graph.nodes[0] = {
      ...(graph.nodes[0] as WorkflowPromptNode),
      title: '写章节',
      instruction: '调用 chapter_write 写 正文/0001-雨夜.txt。',
      writes: ['正文/0001-雨夜.txt'],
    }
    graph.nodes[1] = {
      ...(graph.nodes[1] as WorkflowDecisionNode),
      instruction: '检查 正文/0001-雨夜.txt 是否写入。',
    }
    await getVersionRepository(novelDir, NOVEL_ID).initialize()
    const runId = 'run-mock-chapter'
    const run = createFreshRun({
      runId, workflowId: 'wf-1', novelId: NOVEL_ID, workflowName: '章节工作流', graph,
    })
    const entry = WorkflowEngine.start({
      windowManager, cwd: novelDir, novelId: NOVEL_ID, agentDir, run, graph, fresh: true, projectKind: 'novel',
    })
    await entry.settled
    const stored = (await readRun(novelDir, NOVEL_ID, runId))!
    expect(stored.status, stored.terminalReason).toBe('completed')
    const chapter = await readFile(join(novelDir, '正文', '0001-雨夜.txt'), 'utf-8')
    expect(chapter).toContain('雨夜，剑客推门走进酒馆。')
    expect(stored.nodeStates['p-1']!.visits[0]!.handoff!.artifacts[0]).toMatchObject({
      path: '正文/0001-雨夜.txt', exists: true,
    })
  }, 120_000)
})
