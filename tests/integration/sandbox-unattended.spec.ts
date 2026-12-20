/**
 * 集成测试：权限模式沙箱轴对**无人值守会话**的执法。
 *
 * 背景（真实缺口）：四档权限模式的沙箱轴最初只落在官方 `write`/`edit` 的提供方
 * （`InkMindFileSystem.enforceWrite`）与审批闸上。无人值守会话（工作流单元、CLI、
 * 外部 MCP 驱动）带 `approvalExempt` —— **审批轴对它完全豁免**，只靠沙箱轴兜底。
 * 而正文的常规车道是章节事务族（`chapter_write`/`chapter_begin`/`chapter_commit`/
 * `chapter_patch`）与出图，它们各走自己的落盘通道、不经官方 fs 契约：
 * 「仅可查看」于是只挡住资料文件，工作流照样把正文写进磁盘。
 *
 * 本组用脚本化 mock 模型直接驱动 `createDshSession`（无人值守、approvalExempt），
 * 断言每个自定义落盘动词在 `read-only` 档位下都被拒、磁盘一字不动，且模型拿到
 * 可执行的拒绝原因（不是静默失败）；`workspace-write` 下同一动词正常放行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { createScriptedModelServer, mockModelTarget, seedTestModel, type ScriptedModelServer } from '../helpers/model-preflight'
import { mockToolResults, type MockModelScript } from '../helpers/mock-model'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { createDshSession } from '../../src/main/agent/dsh-runtime.js'
import type { DshSessionEvent } from '../../src/main/agent/dsh-stream.js'
import { resetSandboxEnforcementForTests } from '../../src/main/agent/sandbox-enforcement.js'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: vi.fn(() => '') },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf-8')),
  },
}))

const CHAPTER = '正文/0001-开端.txt'
const ORIGINAL_BODY = '第1章 开端\n\n　　原始第一段。\n'

let mockServer: ScriptedModelServer | null = null
let root = ''
let cwd = ''

const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

/** 脚本：调一次指定工具，然后收尾（工具名与入参由用例给出） */
function scriptOf(toolName: string, args: Record<string, unknown>): MockModelScript {
  return request => {
    const done = mockToolResults(request.messages).some(result => result.name === toolName)
    if (!done) return { toolCall: { name: toolName, args } }
    return { text: '已完成。' }
  }
}

beforeEach(async () => {
  resetSandboxEnforcementForTests()
  root = await mkdtemp(join(tmpdir(), 'inkmind-sandbox-unattended-'))
  cwd = join(root, '测试小说')
  const agentDir = join(root, '.inkmind')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await writeFile(join(cwd, CHAPTER), ORIGINAL_BODY, 'utf-8')
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: { ...factoryBindings, 'novel-writer': ['read', 'chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch'] },
  }), 'utf-8')
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({ base: '你是小说写作助手。', agents: factoryPresets.agents }), 'utf-8')
}, 120_000)

afterEach(async () => {
  resetSandboxEnforcementForTests()
  await mockServer?.close()
  mockServer = null
  if (root) await rmWithRetry(root)
})

/**
 * 跑一轮无人值守会话（approvalExempt = 工作流/CLI 同款），返回模型看到的工具结果文本。
 *
 * 沙箱档位走**产品同一条路**：`createDshSession({ sandboxMode })` 把档位写成官方
 * `sandbox/mode` 事件（各建会话入口都由当前权限模式映射而来），闸门再经
 * `ctx.sandboxPolicy.resolve()` 折叠出实际档位——不在这里手工塞策略桩，
 * 否则测到的只是桩、测不到「界面档位 → 官方策略 → 实际拒绝」这条真链。
 */
async function runUnattended(
  script: MockModelScript,
  sandboxMode: 'read-only' | 'workspace-write',
  tag: string,
): Promise<string[]> {
  mockServer = await createScriptedModelServer(script)
  await seedTestModel(join(root, '.inkmind'), mockModelTarget(mockServer.url), plain => Buffer.from(plain, 'utf-8').toString('base64'), { agentIds: ['novel-writer'] })

  const session = await createDshSession({
    agentDir: join(root, '.inkmind'),
    cwd,
    agentId: 'novel-writer',
    // 身份登记（无 scope 的会话不注册身份，全部工具被 guard 拒；产品全部建会话入口都带它）
    // novelId 逐用例隔离：章节草稿按 novelId+路径全局登记，共用会让上一个用例的在途草稿
    // 挡住下一个用例的整篇写入（与权限模式无关）
    scope: { novelId: `测试小说-${tag}`, sessionId: `sandbox-${tag}`, taskId: `sandbox-${tag}-task`, hostSurface: 'novel' },
    sandboxMode,
    // 与工作流单元 / CLI 同款：无人值守，审批轴豁免，只剩沙箱轴兜底
    approvalExempt: true,
  })
  const toolResults: string[] = []
  const unsubscribe = session.subscribe((event: DshSessionEvent) => {
    if (event.type === 'tool_end') toolResults.push(String(event.resultSummary ?? ''))
  })
  try {
    await session.prompt('按任务执行工具调用')
  } finally {
    unsubscribe()
    await session.dispose().catch(() => undefined)
  }
  return toolResults
}

describe('无人值守会话：沙箱档位在自定义落盘车道上的执法', () => {
  it('read-only：chapter_write 被拒，正文一字不动，模型拿到「仅可查看」原因', { timeout: 180_000 }, async () => {
    const results = await runUnattended(
      scriptOf('chapter_write', { file_path: CHAPTER, content: '开端\n被禁止的新段落。' }),
      'read-only',
      'write-denied',
    )
    expect(await readFile(join(cwd, CHAPTER), 'utf-8')).toBe(ORIGINAL_BODY)
    expect(results.join('\n')).toContain('仅可查看')
  })

  it('read-only：chapter_patch 被拒，正文一字不动', { timeout: 180_000 }, async () => {
    const results = await runUnattended(
      scriptOf('chapter_patch', { file_path: CHAPTER, patches: [{ start_line: 3, end_line: 3, text: '被禁止的改写。' }] }),
      'read-only',
      'patch-denied',
    )
    expect(await readFile(join(cwd, CHAPTER), 'utf-8')).toBe(ORIGINAL_BODY)
    expect(results.join('\n')).toContain('仅可查看')
  })

  it('read-only：chapter_begin 被拒（连草稿都不该开），不产生草稿句柄', { timeout: 180_000 }, async () => {
    const results = await runUnattended(
      scriptOf('chapter_begin', { file_path: CHAPTER, title: '开端' }),
      'read-only',
      'begin-denied',
    )
    expect(await readFile(join(cwd, CHAPTER), 'utf-8')).toBe(ORIGINAL_BODY)
    expect(results.join('\n')).toContain('仅可查看')
    expect(results.join('\n')).not.toContain('draftId')
  })

  it('workspace-write：同一 chapter_write 正常落盘（档位是唯一的差异）', { timeout: 180_000 }, async () => {
    const results = await runUnattended(
      scriptOf('chapter_write', { file_path: CHAPTER, content: '开端\n放行后的新段落。' }),
      'workspace-write',
      'write-allowed',
    )
    expect(await readFile(join(cwd, CHAPTER), 'utf-8')).toBe('第1章 开端\n\n　　放行后的新段落。\n')
    expect(results.join('\n')).not.toContain('仅可查看')
  })
})
