import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const { mockUserDataDir } = vi.hoisted(() => ({ mockUserDataDir: { current: '/fake/userData' } }))

vi.mock('electron', () => ({
  app: { getPath: vi.fn((name: string) => name === 'userData' ? mockUserDataDir.current : tmpdir()), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

import { createCheckChapterTitlesTool, setAgentIdentity, type AgentIdentity } from '../../../src/main/agent/dsh-tools.js'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { rmWithRetry } from '../../helpers/cleanup.js'

const tool = createCheckChapterTitlesTool()
const outline = C().dirNames.chapterOutline
const body = C().dirNames.mainText
let cwd: string

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'novel-outline',
    cwd,
    agentDir: join(cwd, INKMIND_DIR),
    scope: { novelId: 'novel-title-check', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['check_chapter_titles'],
    ...overrides,
  })
  return agent
}

function exec(agent: Agent | undefined): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function run(args: Record<string, unknown>, agent: Agent = bindAgent()): Promise<Record<string, unknown>> {
  return JSON.parse(await tool.execute(args as never, exec(agent)) as string) as Record<string, unknown>
}

async function put(path: string): Promise<void> {
  await mkdir(join(cwd, path, '..'), { recursive: true })
  await writeFile(join(cwd, path), '内容', 'utf-8')
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-check-chapter-titles-'))
  await put(`${outline}/0001-开端.md`)
  await put(`${outline}/0002-转折.mind`)
  await put(`${body}/0001-开端.txt`)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('check_chapter_titles 工具', () => {
  it('scope 缺省为 all，返回约定五字段 JSON', async () => {
    expect(await run({})).toEqual({
      scope: 'all', total: 3, unique: 3, hasDuplicates: false, duplicates: [],
    })
  })

  it('scope=outline 递归卷目录并返回归一后的重复标题与路径', async () => {
    await put(`${outline}/第一卷/0009-第九章 转折.tl`)
    expect(await run({ scope: 'outline' })).toEqual({
      scope: 'outline',
      total: 3,
      unique: 2,
      hasDuplicates: true,
      duplicates: [{ title: '转折', paths: [`${outline}/0002-转折.mind`, `${outline}/第一卷/0009-第九章 转折.tl`] }],
    })
  })

  it('scope=body 只查正文，scope=all 不把同章同名的章纲与正文算重复', async () => {
    expect(await run({ scope: 'body' })).toEqual({
      scope: 'body', total: 1, unique: 1, hasDuplicates: false, duplicates: [],
    })
    expect((await run({ scope: 'all' })).hasDuplicates).toBe(false)
  })

  it('非法 scope 返回 EAGENT_MODEL，未注册身份返回 EAGENT_SESSION', async () => {
    const invalid = await run({ scope: 'book' })
    expect(invalid.code).toBe('EAGENT_MODEL')
    expect(invalid.message).toContain('outline / body / all')

    const anonymous = JSON.parse(await tool.execute({} as never, exec(undefined)) as string) as Record<string, unknown>
    expect(anonymous.code).toBe('EAGENT_SESSION')
  })

  it('global 会话按工作空间小说记录逐书查重，书间同名不误报且路径带小说目录', async () => {
    await put('nv-a/章纲/0001-同名.md')
    await put('nv-a/章纲/0002-同名.mind')
    await put('nv-b/章纲/0001-同名.md')
    mockUserDataDir.current = join(cwd, 'userData')
    await mkdir(mockUserDataDir.current, { recursive: true })
    await writeFile(join(mockUserDataDir.current, 'config.json'), JSON.stringify({
      novels: [
        { id: 'nv-a', name: '甲书', path: join(cwd, 'nv-a') },
        { id: 'nv-b', name: '乙书', path: join(cwd, 'nv-b') },
      ],
    }), 'utf-8')
    const agent = bindAgent({
      scope: { novelId: C().globalAssistant.sessionId, sessionId: 'gs', taskId: 'gt', hostSurface: 'list' },
    })

    expect(await run({}, agent)).toEqual({
      scope: 'all',
      total: 3,
      unique: 2,
      hasDuplicates: true,
      duplicates: [{ title: '同名', paths: ['nv-a/章纲/0001-同名.md', 'nv-a/章纲/0002-同名.mind'] }],
    })
  })

  it('output.render 原样输出 JSON 文本', () => {
    expect(tool.output.render({}, '{"scope":"all"}')).toEqual([{ type: 'text', text: '{"scope":"all"}' }])
  })
})

describe('check_chapter_titles 可见性契约', () => {
  it('注册名与出厂绑定表一致，general/writer/outline/global 均已勾选', () => {
    const bindings = JSON.parse(
      readFileSync(new URL('../../../defaults/agents/tool-bindings.json', import.meta.url), 'utf-8'),
    ) as { bindings: Record<string, string[]> }
    expect(tool.name).toBe('check_chapter_titles')
    for (const agentId of ['novel-general', 'novel-writer', 'novel-outline']) {
      expect(bindings.bindings[agentId], `${agentId} 未绑定章节标题查重工具`).toContain(tool.name)
    }
    expect(bindings.bindings.global, '全局助手不得持有小说专属工具').not.toContain(tool.name)
  })

  it('工具描述与中文标签来自 constants，并归入文件读写组', () => {
    expect(tool.description).toBe(C().chapterTitleUniqueness.toolDescription)
    expect(C().agents.toolLabels.check_chapter_titles).toBeTruthy()
    expect(C().agents.groupOf.check_chapter_titles).toBe('files')
  })
})
