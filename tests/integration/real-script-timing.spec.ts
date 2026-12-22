/**
 * 真实模型集成测试：剧本正文代理写稿前先调用 get_writing_params 取单集时长口径（结构化 JSON 真源），并在区间内落盘整集剧本。
 *
 * 模型来源：tests/helpers/model-preflight 注入 provider；未注入自动跳过。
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
import { createNovel } from '../../src/main/fs/novel-ops.js'
import { getAppConfigPath } from '../../src/main/fs/workspace-init.js'
import { checkScriptRanges, effectiveScriptRanges, parseScript } from '../../src/shared/script-format.js'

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
let project: Awaited<ReturnType<typeof createNovel>> | null = null
const factoryBindings = await readBundledToolBindings()
const factoryPresets = await readFactoryAgentPresets()

beforeAll(async () => {
  if (!configured) return
  root = await mkdtemp(join(tmpdir(), 'inkmind-real-script-timing-'))
  mockRoot.current = root
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-real-script-timing-ud-'))
  agentDir = join(root, '.inkmind')
  await Promise.all([
    mkdir(join(agentDir, 'agents'), { recursive: true }),
    mkdir(join(agentDir, 'skills'), { recursive: true }),
  ])
  await writeRealModelBindings(agentDir, target!, { agentIds: ['screenplay-writer'] })
  await seedRealModelProvider(agentDir, target!, identityCipher)
  project = await createNovel(root, { name: '真实时长测试', kind: 'screenplay' }, getAppConfigPath())
  await mkdir(join(project.path, '剧本'), { recursive: true })
  await mkdir(join(project.path, '设计', '剧本设定'), { recursive: true })
  await writeFile(join(project.path, '设计', '剧本设定', '00-剧本设定.md'), [
    '# 剧本设定',
    '- 形态：短剧',
    '- 画幅：横屏',
    '',
  ].join('\n'), 'utf-8')
  // 单集时长写作参数固定存项目 .inkmind/writing-params.json（结构化 JSON；不写进设定文件）
  await mkdir(join(project.path, '.inkmind'), { recursive: true })
  await writeFile(join(project.path, '.inkmind', 'writing-params.json'), JSON.stringify({
    schemaVersion: 1,
    overrides: { 'screenplay.episodeSeconds': { min: 20, max: 40 } },
    migrations: { screenplayMarkdown: true },
  }, null, 2), 'utf-8')
  await writeFile(join(agentDir, 'agents', 'tool-bindings.json'), JSON.stringify({
    bindings: {
      ...factoryBindings,
      'screenplay-writer': ['read', 'write', 'edit', 'script', 'get_writing_params', 'ask_user_question'],
    },
  }), 'utf-8')
  await writeFile(join(agentDir, 'agent-presets.yml'), serializeAgentPresets({
    base: '你是中文剧本创作助手。',
    agents: factoryPresets.agents,
  }), 'utf-8')
})

afterAll(async () => {
  if (root) await rmWithRetry(root)
  if (fakeUserData.path) await rmWithRetry(fakeUserData.path)
})

describeReal('真实模型：剧本正文代理先取单集时长口径再写稿', () => {
  it('先调用 get_writing_params 取 20–40 秒口径，再用 script 写入整集且估算时长落在区间内', { timeout: 300_000, retry: 2 }, async () => {
    const scriptPath = join(project!.path, '剧本', '0001-限时试稿.script')
    expect(existsSync(scriptPath)).toBe(false)
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const toolEvents: string[] = []
    const session = await createDshSession({
      agentDir,
      cwd: project!.path,
      agentId: 'screenplay-writer',
      scope: { novelId: project!.id, sessionId: 'real-script-timing', taskId: 'real-script-timing-task', hostSurface: 'novel' },
    })
    const unsubscribe = session.subscribe((event: { type?: string; tool?: string }) => {
      if (event.type === 'tool_start' && event.tool) toolEvents.push(event.tool)
    })
    try {
      const outcome = await session.prompt([
        '为这个短剧项目写第 1 集《限时试稿》，必须按以下顺序完成并落盘，不要询问、不要写代码围栏：',
        '1. 先按系统要求调用 get_writing_params 读取当前项目生效的单集时长口径（结构化参数）；',
        '2. 再调用 script（action=write）写入 剧本/0001-限时试稿.script：首行「〔集〕第1集 限时试稿」，正文至少一场「场1 内景 茶馆 夜」，人物：甲、乙；包含一段可见动作与至少 4 轮简短口语对白，必要时补一句美术/镜头/造型自包含描述；',
        '3. 调用 script（action=inspect）检查整集估算时长是否落在生效区间内，不在区间就继续修改后再检查；',
        '4. 完成后只回复一句确认与最终 estimatedSeconds。',
      ].join('\n'))
      const paramsCall = toolEvents.indexOf('get_writing_params')
      const firstScriptCall = toolEvents.indexOf('script')
      expect(paramsCall, `未调用 get_writing_params：${toolEvents.join(',')}`).toBeGreaterThanOrEqual(0)
      expect(firstScriptCall, `未调用 script：${toolEvents.join(',')}`).toBeGreaterThan(paramsCall)
      expect(toolEvents.filter(tool => tool === 'script').length).toBeGreaterThanOrEqual(2)
      expect(existsSync(scriptPath), `剧本未落盘：${outcome.text.slice(0, 300)}`).toBe(true)
      const doc = parseScript(await readFile(scriptPath, 'utf-8'), { fileName: '0001-限时试稿.script' })
      const check = checkScriptRanges(doc.stats, effectiveScriptRanges('20-40'))
      expect(doc.issues.filter(issue => issue.severity === 'error')).toEqual([])
      expect(check.ok, `estimatedSeconds=${doc.stats.estimatedSeconds} outcome=${outcome.text.slice(0, 300)}`).toBe(true)
      expect(doc.stats.estimatedSeconds).toBeGreaterThanOrEqual(20)
      expect(doc.stats.estimatedSeconds).toBeLessThanOrEqual(40)
    } finally {
      unsubscribe()
      await session.dispose()
    }
  })
})
