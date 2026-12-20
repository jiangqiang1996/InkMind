/**
 * 真实模型集成测试：全局助手通过对话创建剧本 / 把已有小说转换为剧本。
 *
 * 模型来源（tests/helpers/model-preflight 单一真源）：INKMIND_TEST_LLM_* 注入的 provider 车道。
 * 未注入即整组跳过。验证真实模型能按工具描述选择 create_screenplay 并携带 sourceNovelId；
 * 随后用确认卡参数调用 createNovel 验证新剧本项目落盘、来源小说复制到 资料库/来源小说/ 且源项目不变。
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import {
  identityCipher,
  probeRealModel,
  resolveRealModelTarget,
  seedRealModelProvider,
  writeRealModelBindings,
} from '../helpers/model-preflight'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { readFactoryAgentPresets } from '../../src/main/agent/agent-presets.js'
import { serializeAgentPresets } from '../../src/main/fs/agent-presets-format.js'
import { clearGlobalActions, listGlobalActions } from '../../src/main/agent/global-action-store.js'
import { createNovel } from '../../src/main/fs/novel-ops.js'
import { getAppConfigPath } from '../../src/main/fs/workspace-init.js'

const target = await resolveRealModelTarget()
const configured = target !== null
beforeEach(async (ctx) => {
  const probe = await probeRealModel()
  if (!probe.ready) ctx.skip(probe.reason)
}, 120_000)
const describeReal = configured ? describe : describe.skip

const { fakeUserData } = vi.hoisted(() => ({ fakeUserData: { path: '' } }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => fakeUserData.path), getAppPath: () => process.cwd(), isPackaged: false },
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

let root = ''
let agentDir = ''

const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

beforeAll(async () => {
  if (!configured) return
  root = await mkdtemp(join(tmpdir(), 'inkmind-real-screenplay-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-screenplay-ud-'))
  agentDir = join(root, '.inkmind')
  await Promise.all([
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    mkdir(join(agentDir, 'skills'), { recursive: true }),
  ])
  await writeRealModelBindings(agentDir, target!, { agentIds: ['global'] })
  await seedRealModelProvider(agentDir, target!, identityCipher)
  await Promise.all([
    writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({ bindings: factoryBindings }), 'utf-8'),
    writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
      base: '你是小说/剧本创作助手。',
      agents: factoryPresets.agents,
    }), 'utf-8'),
    writeFile(join(agentDir, 'config.json'), JSON.stringify({ novels: [] }), 'utf-8'),
  ])
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describeReal('真实模型：对话创建剧本与跨类型转换', () => {
  it('模型调用 create_screenplay 建剧本确认卡；基于已有小说转换时携带 sourceNovelId 并复制参考', { timeout: 240_000, retry: 1 }, async () => {
    clearGlobalActions()
    const source = await createNovel(root, { name: '转换源小说', kind: 'novel' }, getAppConfigPath())
    const sourceBody = '第1章 开端\n\n　　这是来源小说正文。\n'
    await mkdir(join(source.path, '正文'), { recursive: true })
    await writeFile(join(source.path, '正文', '0001-开端.txt'), sourceBody, 'utf-8')
    const sourceSnapshot = await readFile(join(source.path, '正文', '0001-开端.txt'), 'utf-8')

    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({
      agentDir,
      cwd: root,
      agentId: 'global',
      scope: { novelId: '__global__', sessionId: 'real-screenplay', taskId: 'real-screenplay-task', hostSurface: 'list' },
    })
    try {
      await session.prompt('请直接调用 create_screenplay 工具创建一部新剧本项目：name=真实模型建剧本，author=验收，drafts=[]。不要问我问题，直接调用工具；创建后只回复一句确认。')
      const firstCards = listGlobalActions()
      const direct = firstCards.find(card => card.kind === 'createScreenplay')
      expect(direct, `模型未创建 createScreenplay 确认卡；已有动作：${firstCards.map(card => `${card.kind}:${JSON.stringify(card.params)}`).join(' | ')}`).toBeTruthy()

      await session.prompt(`请把工作空间的指定小说《转换源小说》转换为剧本：先调用 list_novels 找到《转换源小说》的 id，再调用 create_screenplay 新建剧本项目 name=真实转换剧本，author=验收，sourceNovelId 传该小说 id，drafts=[]。不要询问，直接调用工具。`)
      const cards = listGlobalActions()
      const conversion = cards
        .filter(card => card.kind === 'createScreenplay' && typeof card.params === 'object'
          && (card.params as { name?: string }).name === '真实转换剧本')
        .at(-1)
      expect(conversion, `模型未创建转换剧本卡；已有动作：${cards.map(card => `${card.kind}:${JSON.stringify(card.params)}`).join(' | ')}`).toBeTruthy()
      const params = conversion!.params as { name?: string; kind?: string; sourceNovelId?: string }
      expect(params.kind).toBe('screenplay')
      expect(params.sourceNovelId).toBe(source.id)

      // 确认卡参数对应的真实建项目逻辑：新剧本落盘、来源复制到 资料库/来源小说/、源项目不变
      const converted = await createNovel(root, {
        name: params.name,
        kind: 'screenplay',
        sourceNovelId: params.sourceNovelId,
      }, getAppConfigPath())
      expect(converted.kind).toBe('screenplay')
      expect(converted.derivedFrom).toEqual({ id: source.id, name: '转换源小说', kind: 'novel' })
      expect(existsSync(join(converted.path, '设计', '剧本设定', '00-剧本设定.md'))).toBe(true)
      expect(await readFile(join(converted.path, '资料库', '来源小说', '正文', '0001-开端.txt'), 'utf-8')).toBe(sourceBody)
      expect(await readFile(join(source.path, '正文', '0001-开端.txt'), 'utf-8')).toBe(sourceSnapshot)
    } finally {
      await session.dispose()
    }
  })
})
