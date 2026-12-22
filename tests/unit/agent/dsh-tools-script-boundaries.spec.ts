/**
 * script 工具覆盖补充（dsh-tools.ts）：
 * - 仅限制每集时长，不限制单场时长（长场次不触发区间失败，单集时长越界 notes 给出明细）；
 * - inspect 在全局会话下跨两个项目 cwd 时重置并刷新项目汇总（ranges/project 跟随最后一个项目）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockScript, mockNovelTargets } = vi.hoisted(() => ({
  mockScript: {
    ranges: { seconds: { min: 1, max: 20000 } } as {
      seconds: { min: number; max: number }
    },
    perProject: new Map<string, { seconds: { min: number; max: number } }>(),
  },
  mockNovelTargets: new Map<string, { cwd: string; relPath: string; novelId: string }>(),
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/settings/writing-params', () => ({
  resolveScriptRanges: async (cwdArg?: string | null) => mockScript.perProject.get(cwdArg ?? '') ?? mockScript.ranges,
  resolveProjectWritingParams: async (cwdArg?: string | null) => {
    const resolved = mockScript.perProject.get(cwdArg ?? '') ?? mockScript.ranges
    return {
      schemaVersion: 1,
      kind: 'screenplay',
      revision: 'rev-test',
      effective: { 'screenplay.episodeSeconds': resolved.seconds },
      sources: { 'screenplay.episodeSeconds': 'global' },
    }
  },
  resolveChapterWordRange: async () => ({ min: 2100, max: 2500 }),
  buildProjectWritingParamsToolResult: async () => ({}),
  buildGlobalWritingParamsToolResult: async () => ({}),
}))

vi.mock('../../../src/main/agent/novel-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/novel-path.js')>()
  return {
    ...actual,
    resolveNovelTarget: vi.fn(async (
      _cwd: string,
      relPath: string,
      sessionNovelId?: string | null,
    ) => {
      if (sessionNovelId) return null
      const first = relPath.replace(/\\/g, '/').split('/')[0] ?? ''
      return mockNovelTargets.get(first) ?? null
    }),
  }
})

import { createScriptTool, setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository'
import { C } from '../../../src/shared/app-config'
import { screenplaySettingsPath } from '../../../src/shared/screenplay-settings'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'n-script-boundaries'
const SCRIPT_REL = `${C().dirNames.screenplayBody}/0001-夜雨.script`
const SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点密密麻麻地砸在窗棂上，屋里的灯影摇晃不定，沈砚站在门口望着院中积水，许久没有出声。
> 管家提着灯笼从廊下快步走来，低声禀报说门外来了一群不速之客。

沈砚（低声）：把灯点上。
管家：是。
`

let cwd = ''

function makeIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'screenplay-writer',
    cwd,
    agentDir: join(cwd, '.inkmind'),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['script'],
    skillToolsVisible: true,
    ...overrides,
  }
}

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = { session: { id: 'sandbox-session-stub' } } as unknown as Agent
  setAgentIdentity(agent, makeIdentity(overrides))
  return agent
}

function execWith(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function writeProjectSettings(projectDir: string, markdown: string): Promise<void> {
  const rel = screenplaySettingsPath()
  const file = join(projectDir, ...rel.split('/'))
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, markdown, 'utf-8')
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  mockScript.ranges = { seconds: { min: 1, max: 20000 } }
  mockScript.perProject.clear()
  mockNovelTargets.clear()
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-script-boundaries-'))
  await mkdir(join(cwd, C().dirNames.screenplayBody), { recursive: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('script write：仅限制每集时长，不限制单场时长', () => {
  it('单场预计时长超过 30 秒不会触发区间失败', async () => {
    mockScript.ranges = { seconds: { min: 1, max: 20000 } }
    const tool = createScriptTool()
    const longLines = Array.from({ length: 10 }, () => `> ${'雨点砸在窗棂上，屋里灯影摇晃，沈砚站在门口望着院中积水许久没有说话。'.repeat(3)}\n`).join('')
    const content = SAMPLE.replace('沈砚（低声）：把灯点上。', `${longLines}\n沈砚（低声）：把灯点上。`)
    const out = JSON.parse(await tool.execute(
      { action: 'write', file_path: SCRIPT_REL, content } as never,
      execWith(bindAgent()),
    ) as string) as {
      range: { ok: boolean; sceneSeconds?: unknown; seconds: { actual: number; ok: boolean } }
      sceneDurations?: Array<{ seconds: number }>
    }
    expect(out.range.ok).toBe(true)
    expect(out.range.seconds.ok).toBe(true)
    expect(out.range).not.toHaveProperty('sceneSeconds')
    expect(out.sceneDurations?.[0]?.seconds).toBeGreaterThan(30)
  })

  it('单集时长越界时回执 notes 列出时长明细与区间', async () => {
    mockScript.ranges = { seconds: { min: 1, max: 2 } }
    const tool = createScriptTool()
    const out = JSON.parse(await tool.execute(
      { action: 'write', file_path: SCRIPT_REL, content: SAMPLE } as never,
      execWith(bindAgent()),
    ) as string) as {
      range: { ok: boolean; seconds: { ok: boolean; actual: number; min: number | null; max: number | null } }
      notes?: string[]
    }
    expect(out.range.ok).toBe(false)
    expect(out.range.seconds.ok).toBe(false)
    expect(out.notes!.some(note => /单集时长约 .*不在 1–2 秒区间/.test(note))).toBe(true)
    expect(out.notes!.some(note => /高于上限/.test(note))).toBe(true)
  })

  it('script action=limits 返回单集时长唯一硬约束与上限，明确单场不校验', async () => {
    mockScript.ranges = { seconds: { min: 60, max: 120 } }
    const tool = createScriptTool()
    const out = JSON.parse(await tool.execute(
      { action: 'limits' } as never,
      execWith(bindAgent()),
    ) as string) as {
      episodeSeconds: { min: number; max: number }
      maxSeconds: number
      enforced: boolean
      sceneSeconds: { enforced: boolean }
      source: string
      note: string
    }
    expect(out.episodeSeconds).toEqual({ min: 60, max: 120 })
    expect(out.maxSeconds).toBe(120)
    expect(out.enforced).toBe(true)
    expect(out.sceneSeconds.enforced).toBe(false)
    expect(out.source).toBe('global')
    expect(out.note).toContain('唯一硬约束')
    expect(out).not.toHaveProperty('words')
  })
})

describe('script inspect：跨项目 cwd 切换重置并刷新项目汇总', () => {
  it('全局会话依次检查两个项目的剧本：逐文件区间各取所属项目，顶层汇总取最后一个项目', async () => {
    const projectA = join(cwd, 'projects', 'a')
    const projectB = join(cwd, 'projects', 'b')
    await writeProjectSettings(projectA, [
      '- 形态：剧集',
      '- 总集数：10',
      '- 单集时长：1-5 秒',
      '- 大纲分组：每 2 集一纲',
    ].join('\n'))
    await writeProjectSettings(projectB, [
      '- 形态：短剧',
      '- 总集数：24',
      '- 单集时长：100-200 秒',
      '- 大纲分组：每 3 集一纲',
      '- 集纲文件：每批一个',
    ].join('\n'))

    mockScript.perProject.set(projectA, { seconds: { min: 1, max: 5 } })
    mockScript.perProject.set(projectB, { seconds: { min: 100, max: 200 } })

    const bookA = join(cwd, '书甲')
    const bookB = join(cwd, '书乙')
    await mkdir(join(bookA, C().dirNames.screenplayBody), { recursive: true })
    await mkdir(join(bookB, C().dirNames.screenplayBody), { recursive: true })
    await writeFile(join(bookA, ...SCRIPT_REL.split('/')), SAMPLE, 'utf-8')
    await writeFile(join(bookB, ...SCRIPT_REL.split('/')), SAMPLE, 'utf-8')
    mockNovelTargets.set('书甲', { cwd: projectA, relPath: SCRIPT_REL, novelId: 'n-book-a' })
    mockNovelTargets.set('书乙', { cwd: projectB, relPath: SCRIPT_REL, novelId: 'n-book-b' })

    const tool = createScriptTool()
    const globalAgent = bindAgent({
      scope: {
        novelId: C().globalAssistant.sessionId,
        sessionId: 's-global',
        taskId: 't-global',
        hostSurface: 'list',
      },
    })
    const raw = await tool.execute({
      action: 'inspect',
      paths: `书甲/${SCRIPT_REL},书乙/${SCRIPT_REL}`,
    } as never, execWith(globalAgent)) as string
    const out = JSON.parse(raw) as {
      files: Array<{ error?: string; range: { seconds: { min: number | null; max: number | null } } }>
      range: { seconds: { min: number | null; max: number | null } }
      project?: { form: string; episodeCount: string; outlineBatch: number; outlineFileMode: 'per-episode' | 'per-batch' }
    }

    expect(out.files).toHaveLength(2)
    expect(out.files.map(file => file.error)).toEqual([undefined, undefined])
    // 每个文件按各自项目 cwd 核对区间（不串用上一个项目的设定）
    expect(out.files[0]!.range.seconds).toMatchObject({ min: 1, max: 5 })
    expect(out.files[1]!.range.seconds).toMatchObject({ min: 100, max: 200 })
    // 第二次 cwd 切换重置 summaryFromProject 后顶层汇总刷新为项目 B
    expect(out.range.seconds).toMatchObject({ min: 100, max: 200 })
    expect(out.project).toMatchObject({ form: '短剧', episodeCount: '24', outlineBatch: 3, outlineFileMode: 'per-batch' })
  })
})
