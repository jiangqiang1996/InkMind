// chapter_commit 落盘期异常的收口契约（main/agent/dsh-tools 的 chapter_commit catch 段）。
//
// 为什么单独一份：两条收口分支（围栏异常 → EAGENT_PATH、其它异常 → EAGENT_MODEL）只在
// version-repository 写入抛错时触发，而真实仓库仅在真实故障（EACCES / 磁盘满 / 完整性闸门）
// 时才抛——在单测里构造磁盘级故障既不可靠也不该做。这里把 getVersionRepository 桩成抛错面，
// 只验「异常不会被裸 throw 给模型」这一件事（错误码与中文前缀都在，模型能自纠）。
//
// 其余章节工具层契约在 tests/unit/agent/chapter-tools.spec.ts，状态机在 chapter-draft.spec.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: () => process.cwd() },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  utilityProcess: { fork: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}))

const { mockWriteOutcome } = vi.hoisted(() => ({
  mockWriteOutcome: { error: null as Error | null },
}))

// 只替换版本仓库的取用面：写入抛 mockWriteOutcome.error
vi.mock('../../../src/main/agent/version-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/version-repository')>()
  return {
    ...actual,
    getVersionRepository: () => ({
      write: async () => {
        if (mockWriteOutcome.error) throw mockWriteOutcome.error
        return { versionId: 'v1', addedLines: 1, removedLines: 0 }
      },
      loadHistory: async () => null,
    }),
  }
})

import { createChapterAppendTool, createChapterBeginTool, createChapterCommitTool, createChapterPatchTool, createChapterWriteTool, setAgentIdentity } from '../../../src/main/agent/dsh-tools'
import { discardDraftsForTask, chapterDraftSnapshot } from '../../../src/main/agent/chapter-draft'
import { WorkspaceBoundaryError } from '../../../src/main/fs/path-fence'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'n-commit-errors'
const BODY = `${C().dirNames.mainText}/第1章.txt`

const beginTool = createChapterBeginTool()
const appendTool = createChapterAppendTool()
const commitTool = createChapterCommitTool()
const writeTool = createChapterWriteTool()
const patchTool = createChapterPatchTool()

let cwd = ''

function bindAgent(): Agent {
  const agent = {} as Agent
  setAgentIdentity(agent, {
    agentId: 'novel-writer',
    cwd,
    agentDir: join(cwd, '.inkmind'),
    scope: { novelId: NOVEL_ID, sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['chapter_begin', 'chapter_append', 'chapter_commit'],
    skillToolsVisible: true,
  })
  return agent
}

function exec(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

async function draftWithBlocks(agent: Agent): Promise<string> {
  const begun = JSON.parse(await beginTool.execute({ file_path: BODY } as never, exec(agent)) as string) as { draftId: string }
  await appendTool.execute({ draft_id: begun.draftId, blocks: ['第1章 起', '段落。'] } as never, exec(agent))
  return begun.draftId
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-commit-errors-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  mockWriteOutcome.error = null
})

afterEach(async () => {
  discardDraftsForTask('t1')
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('chapter_commit 落盘期异常收口', () => {
  it('落盘抛围栏异常（WorkspaceBoundaryError）→ EAGENT_PATH + 外部文件引导语', async () => {
    const agent = bindAgent()
    const draftId = await draftWithBlocks(agent)
    mockWriteOutcome.error = new WorkspaceBoundaryError('目标超出工作空间')
    const out = JSON.parse(await commitTool.execute({ draft_id: draftId } as never, exec(agent)) as string) as { code: string; message: string }
    expect(out.code).toBe('EAGENT_PATH')
    expect(out.message).toContain('目标超出工作空间')
    expect(out.message).toContain('外部文件最多只读')
  })

  it('落盘抛其它异常（EACCES 等）→ EAGENT_MODEL + 中文前缀，不裸 throw 丢错误码', async () => {
    const agent = bindAgent()
    const draftId = await draftWithBlocks(agent)
    mockWriteOutcome.error = new Error('EACCES: permission denied')
    const out = JSON.parse(await commitTool.execute({ draft_id: draftId } as never, exec(agent)) as string) as { code: string; message: string }
    expect(out.code).toBe('EAGENT_MODEL')
    expect(out.message).toContain('提交章节失败')
    expect(out.message).toContain('EACCES')
    // 失败不吞掉在途暂存态：草稿仍在，模型可换策略重试
    const again = JSON.parse(await commitTool.execute({ draft_id: draftId } as never, exec(agent)) as string) as { code: string }
    expect(again.code).toBe('EAGENT_MODEL')
  })

  it('版本历史部分成功：提交按成功收口、草稿丢弃、notes 如实说明历史失败', async () => {
    const agent = bindAgent()
    const draftId = await draftWithBlocks(agent)
    mockWriteOutcome.error = new Error(`${C().uiMessages.writeOkHistoryFailed}：模拟故障`)
    const out = JSON.parse(await commitTool.execute({ draft_id: draftId } as never, exec(agent)) as string) as {
      filePath?: string
      notes?: string[]
      code?: string
    }
    expect(out.code).toBeUndefined()
    expect(out.filePath).toBe(BODY)
    expect(out.notes?.[0]).toContain('版本历史更新失败')
    // 磁盘已是新正文（本桩未真写，但事务语义按已落盘收口）：草稿不得继续占住目标
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })

  it('章节整篇写入遇到历史部分成功：仍返回成功回执并带历史失败备注', async () => {
    const agent = bindAgent()
    mockWriteOutcome.error = new Error(`${C().uiMessages.writeOkHistoryFailed}：模拟故障`)
    const out = JSON.parse(await writeTool.execute({ file_path: BODY, content: '第1章 起风\n第一段。' } as never, exec(agent)) as string) as {
      filePath?: string
      notes?: string[]
      code?: string
    }
    expect(out.code).toBeUndefined()
    expect(out.filePath).toBe(BODY)
    expect(out.notes?.[0]).toContain('版本历史更新失败')
  })

  it('章节定向修补遇到历史部分成功：仍返回成功回执并带历史失败备注', async () => {
    const agent = bindAgent()
    await writeFile(join(cwd, BODY), '第1章 起\n\n　　段。\n', 'utf-8')
    mockWriteOutcome.error = new Error(`${C().uiMessages.writeOkHistoryFailed}：模拟故障`)
    const out = JSON.parse(await patchTool.execute({
      file_path: BODY,
      patches: [{ start_line: 3, end_line: 3, text: '新段。' }],
    } as never, exec(agent)) as string) as {
      filePath?: string
      notes?: string[]
      code?: string
    }
    expect(out.code).toBeUndefined()
    expect(out.filePath).toBe(BODY)
    expect(out.notes?.[0]).toContain('版本历史更新失败')
  })
})
