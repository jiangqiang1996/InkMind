// 全局助手会话（cwd = 工作空间根、scope.novelId = 全局助手伪 id）的章节事务工具层契约。
//
// 列表页全局助手按 `<小说目录>/正文/….txt` 形态路径起草与整章写入：写入域必须按首段命中
// 小说记录重键入书域（草稿索引、版本历史、落盘都在书里），而草稿归属仍是发起会话自己。
// 写执法（尤其 status.json 的文件锁）必须在书域坐标系内裁决——拿工作空间相对路径去查
// 小说域的锁表恒不命中，锁形同虚设。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const { appState, mockWriting } = vi.hoisted(() => ({
  appState: { userData: '' },
  mockWriting: { chapterWords: null as string | null },
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => appState.userData), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

vi.mock('../../../src/main/settings/writing-params', () => ({
  resolveChapterWordRange: async () => {
    const matched = /^(\d+)-(\d+)$/.exec(mockWriting.chapterWords ?? '')
    const min = Number(matched?.[1])
    const max = Number(matched?.[2])
    return matched && Number.isSafeInteger(min) && Number.isSafeInteger(max) && min < max
      ? { min, max }
      : { min: 2100, max: 2500 }
  },
  resolveScriptRanges: async () => ({ seconds: { min: 60, max: 120 } }),
  resolveProjectWritingParams: async () => ({}),
  buildProjectWritingParamsToolResult: async () => ({}),
  buildGlobalWritingParamsToolResult: async () => ({}),
}))

import {
  createChapterAppendTool,
  createChapterBeginTool,
  createChapterCommitTool,
  createChapterPatchTool,
  createChapterWriteTool,
  setAgentIdentity,
  type AgentIdentity,
} from '../../../src/main/agent/dsh-tools'
import { discardDraftsForTask } from '../../../src/main/agent/chapter-draft'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository'
import { evictStatusStoreCache, StatusStore } from '../../../src/main/fs/status-store'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = `nv-${'b'.repeat(16)}`
const BODY = `${C().dirNames.mainText}/第1章.txt`
const LOCKED_BODY = `${C().dirNames.mainText}/第9章.txt`

const beginTool = createChapterBeginTool()
const appendTool = createChapterAppendTool()
const commitTool = createChapterCommitTool()
const patchTool = createChapterPatchTool()
const writeTool = createChapterWriteTool()

let root = ''
let workspace = ''
let novelDir = ''

function globalIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId: 'global-assistant',
    cwd: workspace,
    agentDir: join(workspace, '.inkmind'),
    scope: { novelId: C().globalAssistant.sessionId, sessionId: 'g-session', taskId: 'g1', hostSurface: 'list' },
    allowedTools: ['chapter_write', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_patch', 'chapter_abort'],
    skillToolsVisible: true,
    ...overrides,
  }
}

function bindAgent(overrides: Partial<AgentIdentity> = {}): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, globalIdentity(overrides))
  return agent
}

function execWith(agent: Agent | undefined): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function run(tool: typeof beginTool, agent: Agent | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return JSON.parse(await tool.execute(params as never, execWith(agent)) as string)
}

async function lockChapter(relPath: string): Promise<void> {
  const store = await StatusStore.load(novelDir)
  store.setStatus(relPath, 'file', 'locked')
  await store.save(novelDir)
}

beforeEach(async () => {
  mockWriting.chapterWords = null
  root = await mkdtemp(join(tmpdir(), 'inkmind-chapter-tools-global-'))
  workspace = join(root, 'workspace')
  novelDir = join(workspace, NOVEL_ID)
  appState.userData = join(root, 'userData')
  await mkdir(join(novelDir, C().dirNames.mainText), { recursive: true })
  await mkdir(appState.userData, { recursive: true })
  // 小说记录是全局会话路径归属的唯一真源：目录名即记录 id（书号解耦）
  await writeFile(
    join(appState.userData, 'config.json'),
    JSON.stringify({ novels: [{ id: NOVEL_ID, name: '书甲', path: novelDir }] }),
    'utf-8',
  )
})

afterEach(async () => {
  discardDraftsForTask('g1')
  releaseVersionRepository(novelDir, NOVEL_ID)
  evictStatusStoreCache(novelDir)
  await rmWithRetry(root)
})

describe('全局会话的写入域重键', () => {
  it('chapter_write：<小说目录>/正文 路径可写，落盘在书里且回执回显同一坐标系路径', async () => {
    const out = await run(writeTool, bindAgent(), { file_path: `${NOVEL_ID}/${BODY}`, content: '第1章 起风\n第一段。' })
    expect(out.code).toBeUndefined()
    // 回执路径是模型可直接复用的调用者坐标系路径：拿它再调一次本族工具必须仍落在书里，
    // 回显书域相对路径（正文/…）会让第二次写入落到工作空间根的 正文/ 下
    expect(out).toMatchObject({ filePath: `${NOVEL_ID}/${BODY}`, blocks: 2 })
    const again = await run(writeTool, bindAgent(), { file_path: out.filePath, content: '第1章 起风\n第一段。' })
    expect(again).toMatchObject({ filePath: `${NOVEL_ID}/${BODY}` })
    expect(await readFile(join(novelDir, BODY), 'utf-8')).toBe('第1章 起风\n\n　　第一段。\n')
    await expect(readFile(join(workspace, BODY), 'utf-8')).rejects.toThrow()
  })

  it('列表页写入小说产物未带 <小说目录>/ 前缀：拒绝而非落到工作空间根', async () => {
    const out = await run(writeTool, bindAgent(), {
      file_path: `${C().dirNames.mainText}/0009-越界${C().dirNames.bodyFileExt}`,
      content: '第9章 越界\n段。',
    })
    expect(JSON.stringify(out)).toContain(C().uiMessages.novelPathNeedsPrefix)
    await expect(readFile(join(workspace, C().dirNames.mainText, `0009-越界${C().dirNames.bodyFileExt}`), 'utf-8')).rejects.toThrow()
  })

  it('chapter_begin → append → commit：全局会话自己发起、自己提交，正文落进目标小说', async () => {
    const agent = bindAgent()
    const begun = await run(beginTool, agent, { file_path: `${NOVEL_ID}/${BODY}` })
    expect(begun).toMatchObject({ filePath: `${NOVEL_ID}/${BODY}` })
    const draftId = begun.draftId as string

    const appended = await run(appendTool, agent, { draft_id: draftId, blocks: ['第1章 起', '段。'] })
    expect(appended).toMatchObject({ accepted: 2, rejected: 0 })

    const committed = await run(commitTool, agent, { draft_id: draftId })
    expect(committed.code).toBeUndefined()
    expect(committed).toMatchObject({ filePath: `${NOVEL_ID}/${BODY}` })
    expect(await readFile(join(novelDir, BODY), 'utf-8')).toBe('第1章 起\n\n　　段。\n')
  })

  it('归属仍是发起会话：另一全局会话拿同一 draftId 追加被拒（写入域相同也不接手）', async () => {
    const agent = bindAgent()
    const begun = await run(beginTool, agent, { file_path: `${NOVEL_ID}/${BODY}` })
    const draftId = begun.draftId as string
    const intruder = bindAgent({
      cwd: join(root, '另一个工作空间'),
      scope: { ...globalIdentity().scope, sessionId: 'other', taskId: 'g2' },
    })
    const denied = await run(appendTool, intruder, { draft_id: draftId, blocks: ['段。'] })
    expect(denied.code).toBe('EAGENT_PERM')
    // 归属正确的一方照常完成
    expect((await run(appendTool, agent, { draft_id: draftId, blocks: ['第1章 起', '段。'] })).accepted).toBe(2)
  })
})

describe('写执法按书域裁决（锁定不被路径坐标错位绕过）', () => {
  it('chapter_write 命中书域锁：EAGENT_PERM 且磁盘不动', async () => {
    await lockChapter(LOCKED_BODY)
    const out = await run(writeTool, bindAgent(), { file_path: `${NOVEL_ID}/${LOCKED_BODY}`, content: '第9章 新\n新段。' })
    expect(out.code).toBe('EAGENT_PERM')
    expect(String(out.message)).toContain('锁定')
    await expect(readFile(join(novelDir, LOCKED_BODY), 'utf-8')).rejects.toThrow()
  })

  it('chapter_begin 与 chapter_patch 同样命中书域锁', async () => {
    await writeFile(join(novelDir, LOCKED_BODY), '第9章 旧\n\n　　旧段。\n', 'utf-8')
    await lockChapter(LOCKED_BODY)
    const begun = await run(beginTool, bindAgent(), { file_path: `${NOVEL_ID}/${LOCKED_BODY}` })
    expect(begun.code).toBe('EAGENT_PERM')
    const patched = await run(patchTool, bindAgent(), {
      file_path: `${NOVEL_ID}/${LOCKED_BODY}`,
      patches: [{ start_line: 3, end_line: 3, text: '改写段。' }],
    })
    expect(patched.code).toBe('EAGENT_PERM')
    expect(await readFile(join(novelDir, LOCKED_BODY), 'utf-8')).toBe('第9章 旧\n\n　　旧段。\n')
  })

  it('chapter_commit 在提交时刻复核锁：起草后文件被锁定，提交被拒且磁盘不动', async () => {
    await writeFile(join(novelDir, BODY), '第1章 旧\n\n　　旧段。\n', 'utf-8')
    const agent = bindAgent()
    const begun = await run(beginTool, agent, { file_path: `${NOVEL_ID}/${BODY}` })
    const draftId = begun.draftId as string
    await run(appendTool, agent, { draft_id: draftId, blocks: ['第1章 新', '新段。'] })
    await lockChapter(BODY)
    const committed = await run(commitTool, agent, { draft_id: draftId })
    expect(committed.code).toBe('EAGENT_PERM')
    expect(await readFile(join(novelDir, BODY), 'utf-8')).toBe('第1章 旧\n\n　　旧段。\n')
  })
})
