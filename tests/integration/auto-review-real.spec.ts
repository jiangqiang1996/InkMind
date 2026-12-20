/**
 * `auto`（自动审查）审查链的真实模型集成：真 dsh 运行时 + 真实免费网关。
 *
 * 为什么必须走真实模型：审查请求的形状（official `RequestMessage.content` = ContentBlock[]）
 * 与 token 预算只有经过官方 pi-ai 适配器才会暴露——单测里的桩 `llm.stream` 不校验消息形状，
 * 裸字符串 content 会被适配器的 `content.some(...)` 抛错、再被审查器的 fail-closed 吞掉，
 * 表现为「自动审查永远转人工」而没有任何报错（功能退化不可见）。
 *
 * 仅在注入真实模型目标时执行（`npm run test:real -- test:integration -- auto-review-real.spec.ts`）；
 * 目标缺失/不可服务整组跳过，与其它真实模型套件同口径。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { identityCipher, probeRealModel, REAL_TEST_PROVIDER_ID, resolveRealModelTarget, seedTestModel, type RealModelTarget } from '../helpers/model-preflight'

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path), getVersion: vi.fn(() => '0.0.0-test') },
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

import { getDshRuntime } from '../../src/main/agent/dsh-runtime.js'
import { attachReviewRouteResolver, resetAutoReviewForTests, reviewToolCall } from '../../src/main/agent/auto-review.js'

let root = ''
let agentDir = ''
let novelDir = ''
let runtime: Awaited<ReturnType<typeof getDshRuntime>> | null = null
let target: RealModelTarget | null = null

beforeAll(async () => {
  target = await resolveRealModelTarget()
  const probe = target ? await probeRealModel() : { ready: false, reason: '未注入真实模型目标' }
  if (!target || !probe.ready) {
    console.log(`[auto-review-real] 跳过：${probe.reason}`)
    return
  }
  root = await mkdtemp(join(tmpdir(), 'inkmind-auto-review-real-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-auto-review-real-ud-'))
  agentDir = join(root, '.inkmind')
  novelDir = join(root, 'novel')
  await mkdir(join(agentDir, 'agents'), { recursive: true })
  await mkdir(join(agentDir, 'skills'), { recursive: true })
  await mkdir(join(agentDir, 'local'), { recursive: true })
  await mkdir(join(novelDir, '资料库'), { recursive: true })
  await writeFile(join(novelDir, '资料库', '题材.md'), '原始素材', 'utf-8')
  await seedTestModel(agentDir, target, identityCipher, { agentIds: ['novel-general'] })
  runtime = await getDshRuntime(agentDir)
}, 180_000)

afterEach(() => {
  resetAutoReviewForTests()
})

afterAll(async () => {
  await runtime?.dispose().catch(() => undefined)
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describe('auto 审查器（真实模型）', () => {
  it('工作区内改写请求 → 审查请求走真实适配器并给出可解析裁决（不静默 fail-closed）', async ({ skip }) => {
    if (!target || !runtime) skip('未注入可用的真实模型目标（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）')
    attachReviewRouteResolver(() => ({ provider: REAL_TEST_PROVIDER_ID, model: target!.modelId }))
    const verdict = await reviewToolCall(runtime!.ctx, {
      toolName: 'write',
      paramsSummary: 'file_path=资料库/题材.md content=改写后的素材',
      workspaceRoot: novelDir,
      agentId: 'novel-general',
    })
    console.log(`[auto-review-real] 真实模型裁决=${verdict}`)
    // 审查链可用时只可能给出 allow/ask；这里断言「不是因请求形状/预算退化而恒 ask」：
    // 真实模型对工作区内常规写入应放行（官方审查准则的第一条）。
    expect(verdict).toBe('allow')
  }, 180_000)
})
