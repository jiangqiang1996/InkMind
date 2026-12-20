// 章节草稿提交前的装配兜底闸门（main/agent/chapter-draft.ts）
//
// 提交路径上有两道装配器兜底：草稿车道（assembleDraft → commitChapterDraft）与
// 修补车道（prepareBodyText 落盘前再收一次）。两者的失败态只能由装配器给出
// （字符完整性 findings / 装配结果为空白），正常输入走不到——本份把这两个兜底态
// 钉成可执行契约：提交一律拒绝、给出可读中文原因、磁盘不动、草稿仍在（模型可改策略重来）。
//
// 装配器经 vi.mock 换成可编程桩（真实装配器的行为由 tests/unit/shared/body-format.spec.ts 覆盖），
// 其余依赖（版本仓库、路径围栏、状态机）全为真实实现。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TextIntegrityFinding } from '../../../src/shared/text-integrity'

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

const { mockPrepareBodyText, real } = vi.hoisted(() => ({
  mockPrepareBodyText: vi.fn(),
  // 真实装配器（mock 工厂内填充，供「兜底闸门不误伤正常草稿」一例回落到真实行为）
  real: { prepareBodyText: undefined as unknown },
}))

vi.mock('../../../src/shared/body-format.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/body-format.js')>()
  real.prepareBodyText = actual.prepareBodyText
  return { ...actual, prepareBodyText: mockPrepareBodyText }
})

import {
  appendChapterBlocks,
  beginChapterDraft,
  commitChapterDraft,
  discardDraftsForTask,
} from '../../../src/main/agent/chapter-draft.js'
import { releaseVersionRepository } from '../../../src/main/agent/version-repository.js'
import { inspectText, textIntegrityMessage } from '../../../src/shared/text-integrity.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

const NOVEL_ID = 'novel-draft-assembler'
const BODY = `${C().dirNames.mainText}/第1章.txt`
const BROKEN = ''

let cwd = ''

/** 完整性 findings（真实闸门算出，不手编 findings 结构） */
function findingsOf(text: string): TextIntegrityFinding[] {
  return inspectText(text)
}

type PrepareBodyText = (relPath: string, content: string) =>
  { ok: true; content: string } | { ok: false; findings: TextIntegrityFinding[] }

/** 装配器回落真实行为 */
function useRealAssembler(): void {
  mockPrepareBodyText.mockImplementation(real.prepareBodyText as PrepareBodyText)
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-draft-assembler-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
  mockPrepareBodyText.mockReset()
  useRealAssembler()
})

afterEach(async () => {
  discardDraftsForTask('t1')
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

/** 草稿归属：本任务本小说（跨任务 / 跨书的拒绝由 chapter-draft.spec.ts 的归属组覆盖） */
function identity(): { novelId: string; cwd: string; ownerTaskId: string } {
  return { novelId: NOVEL_ID, cwd, ownerTaskId: 't1' }
}

/** commit 的归属默认值：本任务本小说 */
function commitOptions(extra: Record<string, unknown> = {}): {
  agentId: string
  taskId: string
  range?: { min: number; max: number } | null
  owner: { novelId: string; cwd: string; ownerTaskId: string }
} {
  return { agentId: 'novel-writer', taskId: 't1', owner: identity(), ...extra }
}

/** 建一个已受理两个段落的草稿（标题 = 首段） */
function beginWithBlocks(): string {
  const begun = beginChapterDraft(identity(), identity(), BODY)
  if (!begun.ok) throw new Error(`begin 失败：${begun.reason}`)
  appendChapterBlocks(begun.draftId, ['第1章 起风', '第一段。'], identity())
  return begun.draftId
}

describe('提交前的装配兜底闸门', () => {
  it('装配器拒绝（字符完整性命中）：提交拒绝、原因转可读文案、磁盘不动、草稿仍在', async () => {
    const draftId = beginWithBlocks()
    const issues = findingsOf(`含坏点${BROKEN}的段`)
    mockPrepareBodyText.mockReturnValue({ ok: false, findings: issues })

    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))
    expect(committed.ok).toBe(false)
    expect(committed.reason).toBe(issues.map(textIntegrityMessage).join('；'))
    // 磁盘零触碰：草稿内容从未落盘过
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
    // 草稿未销毁：模型可换策略重试（提交失败不吞掉在途暂存态）
    const again = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))
    expect(again.ok).toBe(false)
  })

  it('装配器给出空白内容（无标题行可装配）：按「草稿为空」拒绝，不落一个空文件', async () => {
    const draftId = beginWithBlocks()
    mockPrepareBodyText.mockReturnValue({ ok: true, content: '   \n  ' })

    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))
    expect(committed.ok).toBe(false)
    expect(committed.reason).toBe(C().uiMessages.chapterDraftEmpty)
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
  })

  it('装配通过时提交照常落盘并留版本节点（兜底闸门不误伤正常草稿）', async () => {
    const draftId = beginWithBlocks()
    useRealAssembler()

    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))
    expect(committed.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('　　第一段。')
    // 提交后草稿销毁（二次提交查无此草稿）
    expect((await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))).reason)
      .toBe(C().uiMessages.chapterDraftNotFound)
  })

  it('既有正文的提交同样过兜底闸门：拒绝时旧内容逐字节保留', async () => {
    const original = '第1章 起风\n\n　　旧的第一段。\n'
    await writeFile(join(cwd, BODY), original, 'utf-8')
    const draftId = beginWithBlocks()
    mockPrepareBodyText.mockReturnValue({ ok: false, findings: findingsOf(BROKEN) })

    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 't'  }))
    expect(committed.ok).toBe(false)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(original)
  })
})
