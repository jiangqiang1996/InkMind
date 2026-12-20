/**
 * 集成测试：章节事务的宿主侧全链路（真实临时工作空间 + 真实文件系统 + 真实版本仓库）。
 * 真源 src/main/agent/chapter-draft.ts。
 *
 * 覆盖契约（每条都对应一次真实故障模式）：
 * - 部分受理：含字符坏点的段落被拒收，其余段落照常入库（损失以段落计，不以章计）
 * - 提交前磁盘不动：任何阶段失败都不会破坏既有章节文件（这是事务存在的根本理由）
 * - 允许提交残章：已受理段落落盘，未写成的部分不出现
 * - 硬停：连续拒收达上限即终止接受，阻止「越改越糟」的死循环
 * - 装配输出合规：格式由宿主施加（模型不必输出缩进/空行/标题行）
 * - abort 与任务收口：暂存态清理，磁盘不受影响
 * - 幂等：同一文件重复 begin 丢弃旧草稿，不留两份互相覆盖
 */
import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const appState = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => appState.path),
    requestSingleInstanceLock: vi.fn(() => true),
  },
}))

import {
  appendChapterBlocks,
  beginChapterDraft,
  chapterDraftSnapshot,
  chapterDraftWriteTarget,
  commitChapterDraft,
  discardChapterDraft,
  discardDraftsForTask,
} from '../../src/main/agent/chapter-draft.js'
import { releaseVersionRepository } from '../../src/main/agent/version-repository.js'
import { countWords } from '../../src/shared/word-count.js'
import { C } from '../../src/shared/app-config.js'
import { rmWithRetry } from '../helpers/cleanup'

let userData: string
let novelId: string
let novelPath: string

const BODY_REL = '正文/0004-二十六.txt'
const BODY_ABS = (): string => join(novelPath, BODY_REL)

function draftOwner(): { novelId: string; cwd: string; ownerTaskId: string } {
  return { novelId, cwd: novelPath, ownerTaskId: 't-chapter-transaction' }
}

async function beginOk(relPath = BODY_REL): Promise<string> {
  const owner = draftOwner()
  const begun = beginChapterDraft(owner, { novelId: owner.novelId, cwd: owner.cwd }, relPath)
  if (!begun.ok) throw new Error(begun.reason)
  return begun.draftId
}

/** commit 的归属默认值：本任务本小说。跨任务 / 跨书 / 跨 cwd 的拒绝由归属用例单独覆盖 */
function commitOptions(extra: Record<string, unknown> = {}): {
  agentId: string
  taskId: string
  range?: { min: number; max: number } | null
  owner: { novelId: string; cwd: string; ownerTaskId: string }
} {
  return { agentId: 'novel-writer', taskId: 'task-1', owner: draftOwner(), ...extra }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'inkmind-chapter-'))
  appState.path = userData
  novelId = 'nv-chapter-test'
  novelPath = join(userData, 'workspace', novelId)
  // 小说根：正文目录是章节事务的唯一落点；.inkmind 配置目录由版本仓库按需自建，此处不预置
  await mkdir(join(novelPath, C().dirNames.mainText), { recursive: true })
})

afterEach(async () => {
  discardDraftsForTask('t-chapter-transaction')
  releaseVersionRepository(novelPath, novelId)
  await rmWithRetry(userData)
})

describe('章节事务 · 提交前磁盘不动', () => {
  it('begin 与 append 都不触碰磁盘文件', async () => {
    // 预置上一版内容：任何失败都不该改变它
    const previous = '第4章 二十六\n\n　　上一版的第一段。\n'
    await writeFile(BODY_ABS(), previous, 'utf-8')

    const draftId = await beginOk()
    const appended = appendChapterBlocks(draftId, ['第4章 二十六', '新写的第一段。', '新写的第二段。'], draftOwner())
    expect(appended.ok).toBe(true)
    expect(await readFile(BODY_ABS(), 'utf-8')).toBe(previous)
    expect(await fileExists(BODY_ABS())).toBe(true)
  })

  it('abort 后磁盘保持原样', async () => {
    const previous = '第4章 二十六\n\n　　保留我。\n'
    await writeFile(BODY_ABS(), previous, 'utf-8')
    const draftId = await beginOk()
    appendChapterBlocks(draftId, ['第4章 二十六', '不会被写入的段落。'], draftOwner())
    discardChapterDraft(draftId, draftOwner())
    expect(await readFile(BODY_ABS(), 'utf-8')).toBe(previous)
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })

  it('begin 拒绝非正文路径（只接受 正文/ 下的 .txt）', () => {
    const owner = draftOwner()
    const domain = { novelId: owner.novelId, cwd: owner.cwd }
    expect(beginChapterDraft(owner, domain, '总纲/00-总纲.md').ok).toBe(false)
    expect(beginChapterDraft(owner, domain, '正文/0004-二十六.md').ok).toBe(false)
    expect(beginChapterDraft(owner, domain, '../越界.txt').ok).toBe(false)
    expect(beginChapterDraft(owner, domain, BODY_REL).ok).toBe(true)
  })
})

describe('章节事务 · 逐块受理', () => {
  it('坏块拒收并给出行列码位，其余块照常入库', async () => {
    const draftId = await beginOk()
    const outcome = appendChapterBlocks(draftId, [
      '第4章 二十六',
      '这是一段有�坏点的文字。',
      '这是一段完全正常的文字。',
    ], draftOwner())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('应成功')
    expect(outcome.acceptedCount).toBe(2)
    expect(outcome.receipts.map(r => r.accepted)).toEqual([true, false, true])
    const rejected = outcome.receipts[1]
    expect(rejected.accepted).toBe(false)
    expect(rejected.findings?.[0].code).toBe('replacement-char')
    expect(rejected.reason).toContain('U+FFFD')
    // 已受理块数：标题 + 正常段 = 2
    expect(chapterDraftSnapshot(draftId)?.blockCount).toBe(2)
  })

  it('空段落与超长段落被拒收', async () => {
    const draftId = await beginOk()
    const max = C().chapterDraft.maxBlockChars
    const outcome = appendChapterBlocks(draftId, ['第4章 二十六', '　　', '字'.repeat(max + 1)], draftOwner())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('应成功')
    expect(outcome.acceptedCount).toBe(1)
    expect(outcome.receipts[1].accepted).toBe(false)
    expect(outcome.receipts[2].accepted).toBe(false)
    expect(outcome.receipts[2].reason).toContain('上限')
  })

  it('单次提交整章量级段落全部入库（不限段数）', async () => {
    // 段数闸门已删：一章几千字按每段一两百字算是几十上百段，模型应一次交完。
    // 部分受理语义不变——坏块拒收、好块入库，无需段数上限逼模型多轮。
    const draftId = await beginOk()
    const many = Array.from({ length: 150 }, (_, i) => `段落${i}。`)
    const outcome = appendChapterBlocks(draftId, ['第4章 二十六', ...many], draftOwner())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('应成功')
    // acceptedCount 含标题块（首块即标题）
    expect(outcome.acceptedCount).toBe(151)
    expect(chapterDraftSnapshot(draftId)?.blockCount).toBe(151)
    // 落盘后磁盘上是完整一章（宿主装配：标题 / 唯一空行 / 逐段两全角空格缩进）
    const committed = await commitChapterDraft(draftId, commitOptions())
    expect(committed.ok).toBe(true)
    const onDisk = await readFile(BODY_ABS(), 'utf-8')
    expect(onDisk.startsWith('第4章 二十六\n\n　　段落0。')).toBe(true)
    expect(onDisk.trimEnd().endsWith('　　段落149。')).toBe(true)
  })

  it('退化输出不回灌上下文：拒收块原文不出现在任何回执里', async () => {
    const draftId = await beginOk()
    const bad = '坏段落里有�这个字符，还有很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长的尾巴'
    const outcome = appendChapterBlocks(draftId, ['第4章 二十六', bad], draftOwner())
    if (!outcome.ok) throw new Error('应成功')
    const serialized = JSON.stringify(outcome.receipts)
    // 回执只给定位与摘要，不回显整段退化文本
    expect(serialized).not.toContain(bad)
    expect(serialized).toContain('U+FFFD')
  })
})

describe('章节事务 · 硬停', () => {
  it('连续拒收达上限即硬停，终止一切后续 append', async () => {
    const draftId = await beginOk()
    const limit = C().chapterDraft.maxConsecutiveRejections
    // 每次只提交一个坏块，连续触发上限
    let hardStopped = false
    for (let i = 0; i < limit + 1; i += 1) {
      const outcome = appendChapterBlocks(draftId, [`坏段${i}有�点`], draftOwner())
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) throw new Error('应成功')
      hardStopped = outcome.hardStopped
      if (hardStopped) break
    }
    expect(hardStopped).toBe(true)
    // 硬停后即使提交正常块也不再受理
    const after = appendChapterBlocks(draftId, ['这一段完全正常。'], draftOwner())
    if (!after.ok) throw new Error('应成功')
    expect(after.hardStopped).toBe(true)
    expect(after.acceptedCount).toBe(0)
    expect(chapterDraftSnapshot(draftId)?.hardStopped).toBe(true)
  })

  it('成功受理会重置连续拒收计数', async () => {
    const draftId = await beginOk()
    appendChapterBlocks(draftId, ['第4章 二十六'], draftOwner())
    appendChapterBlocks(draftId, ['坏段有�点'], draftOwner())
    const recovered = appendChapterBlocks(draftId, ['这一段正常，应当清零。'], draftOwner())
    if (!recovered.ok) throw new Error('应成功')
    expect(recovered.hardStopped).toBe(false)
    appendChapterBlocks(draftId, ['又一段正常。'], draftOwner())
    const stillFine = appendChapterBlocks(draftId, ['再来一个坏段有�点'], draftOwner())
    if (!stillFine.ok) throw new Error('应成功')
    expect(stillFine.hardStopped).toBe(false)
  })
})

describe('章节事务 · 提交落盘', () => {
  it('提交后格式由宿主装配：标题行、唯一空行、全角缩进、尾随换行', async () => {
    const draftId = await beginOk()
    // 模型提交的块不带缩进与空行（宿主装配）
    appendChapterBlocks(draftId, ['第4章 二十六', '第一段内容。', '第二段内容。'], draftOwner())
    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 'task-1'  }))
    expect(committed.ok).toBe(true)
    expect(await readFile(BODY_ABS(), 'utf-8')).toBe(
      '第4章 二十六\n\n　　第一段内容。\n　　第二段内容。\n',
    )
  })

  it('提交后草稿即销毁（二次提交查无此草稿）', async () => {
    const draftId = await beginOk()
    appendChapterBlocks(draftId, ['第4章 二十六', '内容。'], draftOwner())
    await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 'task-1'  }))
    expect(chapterDraftSnapshot(draftId)).toBeNull()
    expect(chapterDraftWriteTarget(draftId)).toBeNull()
  })

  it('允许提交残章：被拒段落不出现，其余段落完整落盘', async () => {
    const draftId = await beginOk()
    appendChapterBlocks(draftId, [
      '第4章 二十六',
      '完好的第一段。',
      '坏掉的段落有�字符。',
      '完好的第二段。',
    ], draftOwner())
    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 'task-1'  }))
    expect(committed.ok).toBe(true)
    const content = await readFile(BODY_ABS(), 'utf-8')
    expect(content).toContain('完好的第一段。')
    expect(content).toContain('完好的第二段。')
    expect(content).not.toContain('坏掉的段落')
    expect(content).not.toContain('�')
  })

  it('空草稿提交被拒，磁盘不动', async () => {
    const previous = '第4章 二十六\n\n　　上一版。\n'
    await writeFile(BODY_ABS(), previous, 'utf-8')
    const draftId = await beginOk()
    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 'task-1'  }))
    expect(committed.ok).toBe(false)
    expect(await readFile(BODY_ABS(), 'utf-8')).toBe(previous)
  })

  it('字数区间核对只报告不阻塞：区间外的章节仍落盘', async () => {
    const draftId = await beginOk()
    appendChapterBlocks(draftId, ['第4章 二十六', '短。'], draftOwner())
    const committed = await commitChapterDraft(draftId, commitOptions({
      agentId: 'novel-writer',
      taskId: 'task-1',
      range: { min: 2000, max: 2500 },
    }))
    expect(committed.ok).toBe(true)
    expect(committed.range?.within).toBe(false)
    expect(committed.words).toBeLessThan(2000)
    expect(await fileExists(BODY_ABS())).toBe(true)
  })

  it('字数区间符合时 within 为真', async () => {
    const draftId = await beginOk()
    const body = '字'.repeat(120)
    appendChapterBlocks(draftId, ['第4章 二十六', body], draftOwner())
    const committed = await commitChapterDraft(draftId, commitOptions({
      agentId: 'novel-writer',
      taskId: 'task-1',
      range: { min: 100, max: 200 },
    }))
    expect(committed.range?.within).toBe(true)
  })

  it('提交回执字数走平台口径：英文整词与数字串各计 1，空白不计', async () => {
    const draftId = await beginOk()
    // 'abc def 2024。'：abc=1 def=1 2024=1 句号=1 → 4 字（全角空格与换行不计）
    appendChapterBlocks(draftId, ['第4章 二十六', 'abc def 2024。'], draftOwner())
    const committed = await commitChapterDraft(draftId, commitOptions({ agentId: 'novel-writer', taskId: 'task-1'  }))
    expect(committed.words).toBe(countWords('第4章 二十六\n\n　　abc def 2024。\n'))
  })
})

describe('章节事务 · 幂等与收口', () => {
  it('同一文件重复 begin 丢弃旧草稿，不留两份互相覆盖', async () => {
    const first = await beginOk()
    appendChapterBlocks(first, ['第4章 二十六', '第一次写的段落。'], draftOwner())
    const second = await beginOk()
    expect(chapterDraftSnapshot(first)).toBeNull()
    expect(chapterDraftSnapshot(second)?.blockCount).toBe(0)
  })

  it('任务收口丢弃该任务名下全部在途草稿', async () => {
    const a = await beginOk('正文/0001-一.txt')
    const b = await beginOk('正文/0002-二.txt')
    discardDraftsForTask('t-chapter-transaction')
    expect(chapterDraftSnapshot(a)).toBeNull()
    expect(chapterDraftSnapshot(b)).toBeNull()
  })

  it('查无此草稿时四个动词都给出中文原因而非抛栈', async () => {
    expect(appendChapterBlocks('missing-draft', ['段'], draftOwner()).ok).toBe(false)
    const committed = await commitChapterDraft('missing-draft', commitOptions({ agentId: 'novel-writer', taskId: 't' }))
    expect(committed.ok).toBe(false)
    expect(committed.reason).toBe(C().uiMessages.chapterDraftNotFound)
    // abort 对不存在的草稿幂等（不抛、返回 false 让调用方给出可读原因）
    expect(discardChapterDraft('missing-draft', draftOwner())).toBe(false)
  })

  it('草稿归属不符时三个动词都拒绝（draftId 跨任务 / 跨书流转的防线）', async () => {
    // 可达性：全局助手在同一轮里对两本书分别委派，两个子会话的 chapter_begin 返回值
    // 都进同一份对话，模型完全可能拿 A 的 draftId 去 B 的会话里操作
    const otherOwner = { novelId: 'nv-别的书', cwd: novelPath, ownerTaskId: 't-other-task' }
    const body = '正文/0005-别章.txt'
    const begun = beginChapterDraft(otherOwner, { novelId: otherOwner.novelId, cwd: otherOwner.cwd }, body)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    expect(appendChapterBlocks(begun.draftId, ['第5章 起', '段。'], otherOwner).ok).toBe(true)

    // append 越权
    const deniedAppend = appendChapterBlocks(begun.draftId, ['追加。'], draftOwner())
    expect(deniedAppend.ok).toBe(false)
    if (!deniedAppend.ok) expect(deniedAppend.reason).toBe(C().uiMessages.chapterDraftNotOwned)
    // commit 越权：磁盘不动
    const deniedCommit = await commitChapterDraft(begun.draftId, commitOptions())
    expect(deniedCommit.ok).toBe(false)
    expect(await fileExists(join(novelPath, body))).toBe(false)
    // abort 越权：草稿仍在（abort 是静默数据丢失）
    expect(discardChapterDraft(begun.draftId, draftOwner())).toBe(false)
    expect(chapterDraftSnapshot(begun.draftId)).not.toBeNull()
    // 归属正确的一方照常收口
    expect(discardChapterDraft(begun.draftId, otherOwner)).toBe(true)
  })
})