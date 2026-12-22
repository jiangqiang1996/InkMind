// 章节事务状态机（main/agent/chapter-draft）单元契约。
//
// 与 tests/integration/chapter-transaction.spec.ts 的分工：那份在真实临时目录上跑
// 端到端事务（begin/append/commit/abort + 版本快照 + 幂等），本份在单元层逐分支钉住
// 状态机判定——路径准入、尺寸闸门、完整性闸门、硬停计数、任务收口清理与只读快照面。
// 装配后的正文文本形态由 tests/unit/shared/body-format.spec.ts 与集成层共同覆盖。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendChapterBlocks,
  beginChapterDraft,
  chapterDraftSnapshot,
  chapterDraftWriteTarget,
  commitChapterDraft,
  discardChapterDraft,
  discardDraftsForTask,
  patchChapterBody,
  writeWholeChapter,
} from '../../../src/main/agent/chapter-draft.js'
import { getVersionRepository, releaseVersionRepository } from '../../../src/main/agent/version-repository.js'
import type { TextIntegrityFinding } from '../../../src/shared/text-integrity.js'
import { countWords } from '../../../src/shared/word-count.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

const NOVEL_ID = 'novel-chapter'
const BODY = `${C().dirNames.mainText}/第1章.txt`
/** 替换字符：字符完整性闸门的最小命中样本 */
const BROKEN = '�'

let cwd = ''

function identity(): { novelId: string; cwd: string; ownerTaskId: string } {
  return { novelId: NOVEL_ID, cwd, ownerTaskId: 't1' }
}

/** begin → 返回 draftId（断言成功，避免用例后续拿到 null 才报错） */
function begin(relPath = BODY): string {
  const begun = beginChapterDraft(identity(), identity(), relPath)
  if (!begun.ok) throw new Error(`begin 失败：${begun.reason}`)
  return begun.draftId
}

/** append 的成功态产物（失败态在用例内逐条断言 reason） */
function appendOk(draftId: string, blocks: string[], as = identity()): {
  acceptedCount: number
  receipts: Array<{ index: number; accepted: boolean; reason?: string; findings?: TextIntegrityFinding[] }>
  hardStopped: boolean
} {
  const outcome = appendChapterBlocks(draftId, blocks, as)
  if (!outcome.ok) throw new Error(`append 失败：${outcome.reason}`)
  return outcome
}

/** commit 的默认归属：本任务本小说（跨任务 / 跨书 / 跨 cwd 的拒绝由归属用例单独覆盖） */
function commitOptions(extra: Record<string, unknown> = {}): {
  agentId: string
  taskId: string
  range?: { min: number; max: number } | null
  owner: { novelId: string; cwd: string; ownerTaskId: string }
} {
  return { agentId: 'novel-writer', taskId: 't1', owner: identity(), ...extra }
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-chapter-draft-'))
  await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
})

afterEach(async () => {
  discardDraftsForTask('t1')
  discardDraftsForTask('t-other')
  discardDraftsForTask('g1')
  discardDraftsForTask('g2')
  releaseVersionRepository(cwd, NOVEL_ID)
  await rmWithRetry(cwd)
})

describe('章节提交回执的字数口径', () => {
  it('起草目标读不出来（非 ENOENT）：按路径失败拒绝，不建草稿', async () => {
    // 正文路径被同名目录占用：readFileSync 抛 EISDIR，begin 必须 fail-closed（不能当作「文件不存在」）
    await mkdir(join(cwd, BODY), { recursive: true })
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(false)
    if (!begun.ok) expect(begun.kind).toBe('path')
    expect(chapterDraftWriteTarget('未创建')).toBeNull()
  })
  it('起草期间正文被外部编辑：提交按 CAS 拒收（不静默覆盖）', async () => {
    await writeFile(join(cwd, BODY), '外部旧稿', 'utf-8')
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    appendChapterBlocks(begun.draftId, ['第1章 起', '段一。'], identity())
    await writeFile(join(cwd, BODY), '用户在草稿期间的手改', 'utf-8')
    const rejected = await commitChapterDraft(begun.draftId, commitOptions())
    expect(rejected.ok).toBe(false)
    expect(rejected.reason).toBe(C().uiMessages.chapterDraftConflictRebased)
    // 磁盘保留用户版本；草稿与已受理段落仍在（模型可显式重试）
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('用户在草稿期间的手改')
    const retried = await commitChapterDraft(begun.draftId, commitOptions())
    expect(retried.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).not.toBe('用户在草稿期间的手改')
  })
  it('提交回执的 words 走平台口径（与 countWords 同一个实现）', async () => {
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    // 「第1章 起」+「段一。」：标题 4 字 + 正文 3 字 + 句号 1 字
    appendChapterBlocks(begun.draftId, ['第1章 起', '段一。'], identity())
    const committed = await commitChapterDraft(begun.draftId, commitOptions())
    expect(committed.ok).toBe(true)
    expect(committed.words).toBe(countWords('第1章 起\n\n　　段一。\n'))
  })
})

describe('beginChapterDraft 路径准入', () => {
  it('只接受 正文/ 下的 .txt（扩展名大小写不敏感），其余给中文原因', () => {
    for (const bad of ['卷纲/第1章.md', `${C().dirNames.mainText}/第1章.md`, '第1章.txt', `${C().dirNames.mainText}第1章.txt`]) {
      const begun = beginChapterDraft(identity(), identity(), bad)
      expect(begun.ok, bad).toBe(false)
      if (!begun.ok) expect(begun.reason).toBe(C().uiMessages.chapterDraftBeginRefused)
    }
    expect(beginChapterDraft(identity(), identity(), `${C().dirNames.mainText}/第1章.TXT`).ok).toBe(true)
  })

  it('越界路径（../ 跳出工作空间）按围栏错误原因拒绝，不静默改写目标', () => {
    const begun = beginChapterDraft(identity(), identity(), `${C().dirNames.mainText}/../../逃逸.txt`)
    expect(begun.ok).toBe(false)
    // 原因取围栏的真实报错而非通用拒绝文案：模型据此知道是路径越界而非目录形态不对
    if (!begun.ok) expect(begun.reason).not.toBe(C().uiMessages.chapterDraftBeginRefused)
  })

  it('begin 不触碰磁盘：草稿建立后目标文件内容保持原样', async () => {
    await writeFile(join(cwd, BODY), '原有正文', 'utf-8')
    const draftId = begin()
    appendOk(draftId, ['第1章 新起'])
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('原有正文')
  })

  it('同一任务重复 begin 丢弃旧草稿，不留两份互相覆盖', () => {
    const first = begin()
    appendOk(first, ['第1章 甲'])
    const second = begin()
    // 旧草稿已从表里移除：四个动词都报「查无此草稿」而非操作到残留状态
    expect(appendChapterBlocks(first, ['段'], identity()).ok).toBe(false)
    expect(chapterDraftSnapshot(first)).toBeNull()
    expect(chapterDraftSnapshot(second)).not.toBeNull()
  })

  it('异任务对同一文件 begin 显式冲突：不静默顶掉他任务的在途草稿（内存数据丢失防线）', () => {
    const own = begin()
    appendOk(own, ['第1章 甲', '已写段落。'])
    const intruder = beginChapterDraft({ novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }, { novelId: NOVEL_ID, cwd }, BODY)
    expect(intruder.ok).toBe(false)
    if (intruder.ok) return
    expect(intruder.kind).toBe('conflict')
    expect(intruder.reason).toBe(C().uiMessages.chapterDraftBeginBusy)
    // 原草稿与已受理段落原样保留，归双方仍各自可用：owner 照常追加，异任务只能换文件
    expect(chapterDraftSnapshot(own)?.blockCount).toBe(2)
    expect(appendChapterBlocks(own, ['续写。'], identity()).ok).toBe(true)
    expect(beginChapterDraft({ novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }, { novelId: NOVEL_ID, cwd }, `${C().dirNames.mainText}/第2章.txt`).ok).toBe(true)
  })
})

describe('appendChapterBlocks 逐块受理', () => {
  it('首块作标题行、其余块入正文；块序号按入参下标', () => {
    const draftId = begin()
    const outcome = appendOk(draftId, ['第1章 起', '段一。', '段二。'])
    expect(outcome.acceptedCount).toBe(3)
    expect(outcome.receipts).toEqual([
      { index: 0, accepted: true },
      { index: 1, accepted: true },
      { index: 2, accepted: true },
    ])
    expect(outcome.hardStopped).toBe(false)
  })

  it('坏块拒收并给出行列码位，其余块照常入库（部分受理是常态）', () => {
    const draftId = begin()
    const outcome = appendOk(draftId, ['第1章 起', `段一${BROKEN}。`, '段二。'])
    expect(outcome.acceptedCount).toBe(2)
    expect(outcome.receipts[1].accepted).toBe(false)
    expect(outcome.receipts[1].reason).toContain('第 1 行')
    expect(outcome.receipts[1].findings).toBeTruthy()
    expect(outcome.receipts[2]).toEqual({ index: 2, accepted: true })
  })

  it('退化输出不回灌上下文：回执给定位摘录但不回显整段退化文本', () => {
    const draftId = begin()
    // 长退化段：摘录窗口有界，模型据此定位；整段原文不回显（否则退化内容会二次进上下文）
    const bad = `整段坏掉${BROKEN}` + '尾巴'.repeat(200)
    const outcome = appendOk(draftId, [bad])
    const serialized = JSON.stringify(outcome.receipts)
    expect(serialized).not.toContain(bad)
    expect(serialized.length).toBeLessThan(bad.length)
    // 码位与坐标给出即可，模型据此重新生成该段而不是修补残句
    expect(outcome.receipts[0].reason).toContain(BROKEN)
  })

  it('空段落与超长段落被拒收（尺寸闸门先于完整性闸门）', () => {
    const draftId = begin()
    const tooLong = '甲'.repeat(C().chapterDraft.maxBlockChars + 1)
    const outcome = appendOk(draftId, ['   ', '﻿', tooLong])
    expect(outcome.acceptedCount).toBe(0)
    expect(outcome.receipts[0].reason).toBe(C().uiMessages.chapterDraftBlockEmpty)
    expect(outcome.receipts[1].reason).toBe(C().uiMessages.chapterDraftBlockEmpty)
    expect(outcome.receipts[2].reason).toContain(String(C().chapterDraft.maxBlockChars))
  })

  it('单次提交整章量级段落全部受理（不限段数：模型应一次交完一章）', () => {
    // 一章几千字按每段一两百字算是几十上百段，曾被 maxBlocksPerCall=200 与
    // maxBlocksPerDraft=200 两道闸门逼成多轮。段数闸门已删：逐块受理本身就是
    // 「部分受理」语义，坏块拒收好块入库，不需要再叠段数上限把模型逼成多轮。
    const draftId = begin()
    const blocks = Array.from({ length: 150 }, (_, i) => `第${i + 2}段。`)
    const outcome = appendChapterBlocks(draftId, ['第1章 起', ...blocks], identity())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('应成功')
    // acceptedCount 含标题块（首块即标题）：150 段正文 + 1 个标题
    expect(outcome.acceptedCount).toBe(151)
    expect(outcome.receipts).toHaveLength(151)
    expect(chapterDraftSnapshot(draftId)?.blockCount).toBe(151)
  })

  it('草稿可跨多次调用无限追加（无累计段数闸门）', () => {
    const draftId = begin()
    for (let round = 0; round < 5; round++) {
      const outcome = appendChapterBlocks(draftId, [`第${round}轮。`], identity())
      expect(outcome.ok).toBe(true)
    }
    // 5 轮各 1 段：首块占标题位，blockCount 仍为 5
    expect(chapterDraftSnapshot(draftId)?.blockCount).toBe(5)
  })

  it('查无此草稿时给出中文原因而非抛栈', () => {
    expect(appendChapterBlocks('查无此草稿', ['段'], identity())).toEqual({ ok: false, reason: C().uiMessages.chapterDraftNotFound })
  })
})

describe('硬停', () => {
  it('连续拒收达上限即硬停，终止一切后续 append', () => {
    const draftId = begin()
    const limit = C().chapterDraft.maxConsecutiveRejections
    let outcome = appendOk(draftId, ['第1章 起'])
    for (let i = 0; i < limit - 1; i++) {
      outcome = appendOk(draftId, [BROKEN])
      expect(outcome.hardStopped, `第 ${i + 1} 次连续拒收`).toBe(false)
    }
    // 第 limit 次连续拒收触发硬停
    outcome = appendOk(draftId, [BROKEN])
    expect(outcome.hardStopped).toBe(true)
    // 硬停后任何 append 都零回执零受理，且不再累加计数
    const after = appendOk(draftId, ['段。'])
    expect(after.receipts).toEqual([])
    expect(after.acceptedCount).toBe(0)
    expect(after.hardStopped).toBe(true)
  })

  it('成功受理会重置连续拒收计数（好块能续命，不必一次用完机会）', () => {
    const draftId = begin()
    const limit = C().chapterDraft.maxConsecutiveRejections
    let outcome = appendOk(draftId, ['第1章 起'])
    for (let i = 0; i < limit - 1; i++) outcome = appendOk(draftId, [BROKEN])
    expect(outcome.hardStopped).toBe(false)
    // 好块把计数清零，再连拒 limit 次才硬停
    expect(appendOk(draftId, ['好段。']).hardStopped).toBe(false)
    expect(chapterDraftSnapshot(draftId)?.hardStopped).toBe(false)
  })

  it('同一批块内连续拒收达上限立即硬停：后续好块不得清零绕过', () => {
    const draftId = begin()
    const limit = C().chapterDraft.maxConsecutiveRejections
    const outcome = appendOk(draftId, [...Array.from({ length: limit }, () => BROKEN), '好段。'])
    expect(outcome.hardStopped).toBe(true)
    expect(outcome.acceptedCount).toBe(0)
    expect(outcome.receipts).toHaveLength(limit)
    expect(chapterDraftSnapshot(draftId)).toMatchObject({ hardStopped: true, blockCount: 0 })
    const after = appendOk(draftId, ['后续好段。'])
    expect(after.receipts).toEqual([])
    expect(after.hardStopped).toBe(true)
  })
})

describe('commitChapterDraft 落盘', () => {
  it('提交后草稿即销毁（二次提交查无此草稿）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起', '段一。'])
    const committed = await commitChapterDraft(draftId, commitOptions())
    expect(committed.ok).toBe(true)
    expect(chapterDraftSnapshot(draftId)).toBeNull()
    expect((await commitChapterDraft(draftId, commitOptions())).reason).toBe(C().uiMessages.chapterDraftNotFound)
  })

  it('空草稿提交被拒：未收到首块就没有标题行，磁盘不动', async () => {
    const draftId = begin()
    const committed = await commitChapterDraft(draftId, commitOptions())
    expect(committed.ok).toBe(false)
    expect(committed.reason).toBe(C().uiMessages.chapterDraftEmpty)
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
  })

  it('字数区间符合时 within 为真；区间外只报告不阻塞（残章照落）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起', '甲乙丙丁。'])
    const committed = await commitChapterDraft(draftId, commitOptions({ range: { min: 1, max: 999 } }))
    expect(committed.ok).toBe(true)
    expect(committed.range).toMatchObject({ min: 1, max: 999, within: true })
    expect(committed.words).toBeGreaterThan(0)
    expect(committed.filePath).toBe(BODY)

    // 区间不达标：区间外仍落盘，报告如实带回
    const next = begin()
    appendOk(next, ['第1章 短'])
    const miss = await commitChapterDraft(next, commitOptions({ range: { min: 5000, max: 6000 } }))
    expect(miss.ok).toBe(true)
    expect(miss.range).toMatchObject({ within: false })
    await expect(readFile(join(cwd, BODY), 'utf-8')).resolves.toContain('短')
  })

  it('区间缺省（range 为 null）不核对区间，回执 range 为 null', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起', '段。'])
    const committed = await commitChapterDraft(draftId, commitOptions({ range: null }))
    expect(committed.ok).toBe(true)
    expect(committed.range).toBeNull()
  })

  it('内容与磁盘完全一致时仍提交成功并留版本节点（每次提交都有回滚点）', async () => {
    const first = begin()
    appendOk(first, ['第1章 起', '段。'])
    const one = await commitChapterDraft(first, commitOptions())
    const before = await readFile(join(cwd, BODY), 'utf-8')

    const second = begin()
    appendOk(second, ['第1章 起', '段。'])
    const committed = await commitChapterDraft(second, commitOptions())
    expect(committed.ok).toBe(true)
    expect(one.addedLines).toBeGreaterThan(0)
    // 第二次零差异：磁盘不变，行级统计归零，但仍留下一个可回滚节点
    expect(committed.addedLines).toBe(0)
    expect(committed.removedLines).toBe(0)
    // 磁盘内容不变（零差异），但版本历史里多了一个可回滚节点
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(before)
    expect(chapterDraftSnapshot(second)).toBeNull()
  })

  it('起草期间空文件被外部删除：首次提交按冲突 rebase 为缺失基线，重试新建落盘', async () => {
    await writeFile(join(cwd, BODY), '', 'utf-8')
    const draftId = begin()
    appendOk(draftId, ['第1章 起', '段一。'])
    await rm(join(cwd, BODY))
    const first = await commitChapterDraft(draftId, commitOptions())
    expect(first.ok).toBe(false)
    expect(first.reason).toBe(C().uiMessages.chapterDraftConflictRebased)
    const retry = await commitChapterDraft(draftId, commitOptions())
    expect(retry.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('段一。')
  })
})

describe('草稿生命周期收口与只读面', () => {
  it('abort 只丢草稿，磁盘保持原样', async () => {
    await writeFile(join(cwd, BODY), '原有正文', 'utf-8')
    const draftId = begin()
    appendOk(draftId, ['第1章 新起', '段。'])
    expect(discardChapterDraft(draftId, identity())).toBe(true)
    expect(chapterDraftSnapshot(draftId)).toBeNull()
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('原有正文')
  })

  it('abort 未知草稿与二次 abort 均返回 false（幂等、不抛错、不误伤在途草稿）', () => {
    const draftId = begin()
    expect(discardChapterDraft('查无此草稿', identity())).toBe(false)
    expect(discardChapterDraft(draftId, identity())).toBe(true)
    expect(discardChapterDraft(draftId, identity())).toBe(false)
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })

  it('abort 他任务 / 跨书 / 跨工作空间的草稿被拒且草稿仍在（静默数据丢失防线）', () => {
    const own = begin(`${C().dirNames.mainText}/第1章.txt`)
    const concurrent = beginChapterDraft({ novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }, { novelId: NOVEL_ID, cwd }, `${C().dirNames.mainText}/第2章.txt`)
    expect(concurrent.ok).toBe(true)
    if (!concurrent.ok) return
    appendOk(concurrent.draftId, ['第2章 起', '段。'], { novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' })

    // 三种不匹配：并发他任务 / 另一本书 / 另一个工作空间
    expect(discardChapterDraft(concurrent.draftId, identity())).toBe(false)
    expect(discardChapterDraft(concurrent.draftId, { novelId: 'other-novel', cwd, ownerTaskId: 't-other' })).toBe(false)
    expect(discardChapterDraft(concurrent.draftId, { novelId: NOVEL_ID, cwd: join(cwd, '别处'), ownerTaskId: 't-other' })).toBe(false)
    // 草稿内容只在内存里：误 abort 即不可恢复的数据丢失，故三次拒绝后草稿必须还在
    expect(chapterDraftSnapshot(concurrent.draftId)).not.toBeNull()
    // 归属正确时照常丢弃
    expect(discardChapterDraft(concurrent.draftId, { novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' })).toBe(true)
    expect(discardChapterDraft(own, identity())).toBe(true)
  })
})

/**
 * 草稿归属（append / commit / abort 三个动词共用 draftBelongsTo）。
 *
 * draftId 经子会话卡片与对话上下文流转：全局助手在同一轮里对 A、B 两本书分别委派时，
 * 两个子会话的 chapter_begin 返回值都进同一份对话，模型完全可能拿 A 的 draftId 去 B 的
 * 会话里 commit。不校验归属的后果是任一代理可提交或丢弃他任务的在途草稿（abort 即静默
 * 数据丢失），commit 还会以草稿的 novelId 把内容落进另一本书。
 */
describe('草稿归属裁决', () => {
  function asOtherTask(): { novelId: string; cwd: string; ownerTaskId: string } {
    return { novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }
  }

  function beginAs(as: { novelId: string; cwd: string; ownerTaskId: string }, relPath: string): string {
    const begun = beginChapterDraft(as, as, relPath)
    if (!begun.ok) throw new Error(`begin 失败：${begun.reason}`)
    return begun.draftId
  }

  it('append 他任务的草稿被拒，原草稿内容不受影响', () => {
    const other = asOtherTask()
    const draftId = beginAs(other, `${C().dirNames.mainText}/第1章.txt`)
    appendOk(draftId, ['第1章 起', '段。'], other)
    const denied = appendChapterBlocks(draftId, ['追加段。'], identity())
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    expect(denied.reason).toBe(C().uiMessages.chapterDraftNotOwned)
    // 拒收不等于丢弃：已受理的段落仍在
    expect(chapterDraftSnapshot(draftId)?.blockCount).toBe(2)
    expect(discardChapterDraft(draftId, other)).toBe(true)
  })

  it('append 跨书与跨工作空间的草稿同样被拒', () => {
    const other = { novelId: 'novel-b', cwd, ownerTaskId: 't1' }
    const draftId = beginAs(other, `${C().dirNames.mainText}/第1章.txt`)
    expect(appendChapterBlocks(draftId, ['段。'], identity()).ok).toBe(false)
    expect(appendChapterBlocks(draftId, ['段。'], { ...other, cwd: join(cwd, '别处') }).ok).toBe(false)
    expect(discardChapterDraft(draftId, other)).toBe(true)
  })

  it('commit 他任务的草稿被拒且磁盘不动（不把内容落进草稿所属的那本书）', async () => {
    const other = { novelId: 'novel-b', cwd, ownerTaskId: 't1' }
    const body = `${C().dirNames.mainText}/第1章.txt`
    const draftId = beginAs(other, body)
    appendOk(draftId, ['第1章 起', '段。'], other)

    const denied = await commitChapterDraft(draftId, commitOptions({ owner: identity() }))
    expect(denied.ok).toBe(false)
    if (denied.ok) return
    expect(denied.reason).toBe(C().uiMessages.chapterDraftNotOwned)
    await expect(readFile(join(cwd, body), 'utf-8')).rejects.toThrow()
    // 草稿仍在，归属正确的一方仍可正常提交
    expect(chapterDraftSnapshot(draftId)).not.toBeNull()
    const ok = await commitChapterDraft(draftId, commitOptions({ owner: other }))
    expect(ok.ok).toBe(true)
    await expect(readFile(join(cwd, body), 'utf-8')).resolves.toContain('段。')
  })

  it('commit 跨工作空间的草稿被拒', async () => {
    const other = asOtherTask()
    const draftId = beginAs(other, `${C().dirNames.mainText}/第1章.txt`)
    appendOk(draftId, ['第1章 起', '段。'], other)
    const denied = await commitChapterDraft(draftId, commitOptions({
      owner: { novelId: NOVEL_ID, cwd: join(cwd, '别处'), ownerTaskId: 't-other' },
    }))
    expect(denied.ok).toBe(false)
    expect(discardChapterDraft(draftId, other)).toBe(true)
  })
})

/**
 * 归属（发起会话）与写入域（正文落盘的书域）分离：全局助手会话（cwd = 工作空间根）
 * 为某本书起草时两者不同。若把两者并成一个三元组，要么写入落进工作空间根，要么
 * 全局会话自己的 append/commit/abort 全部判成「草稿归属不符」——分段车道在列表页
 * 整条不可用（begin 成功、后续每个动词都被拒）。
 */
describe('归属与写入域分离（全局会话为书域起草）', () => {
  const GLOBAL_ID = C().globalAssistant.sessionId
  /** 全局会话的 cwd（工作空间根）：与书域 cwd 不同即可，用例从不往这里落盘 */
  const workspaceRoot = (): string => join(cwd, '..', '全局助手工作空间')

  function globalOwner(taskId = 'g1'): { novelId: string; cwd: string; ownerTaskId: string } {
    return { novelId: GLOBAL_ID, cwd: workspaceRoot(), ownerTaskId: taskId }
  }
  function bookDomain(): { novelId: string; cwd: string } {
    return { novelId: NOVEL_ID, cwd }
  }

  it('全局会话 begin 后 append / commit 仍归自己：不因写入域重键而失配，且落盘在书里', async () => {
    const owner = globalOwner()
    const begun = beginChapterDraft(owner, bookDomain(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    // 写入目标按书域解析：草稿索引与落盘都在小说目录，不在工作空间根
    expect(chapterDraftWriteTarget(begun.draftId)).toEqual({ novelId: NOVEL_ID, cwd, normalizedRel: BODY })
    expect(appendChapterBlocks(begun.draftId, ['第1章 起', '段。'], owner).ok).toBe(true)
    const committed = await commitChapterDraft(begun.draftId, commitOptions({ owner }))
    expect(committed.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 起\n\n　　段。\n')
    await expect(readFile(join(workspaceRoot(), BODY), 'utf-8')).rejects.toThrow()
  })

  it('写入域相同但换了发起会话：三个动词都拒绝（同一本书也不得接手他人草稿）', async () => {
    const owner = globalOwner()
    const begun = beginChapterDraft(owner, bookDomain(), BODY)
    expect(begun.ok).toBe(true)
    if (!begun.ok) return
    expect(appendChapterBlocks(begun.draftId, ['第1章 起'], owner).ok).toBe(true)
    // 同一任务 id、同一本书：只有发起会话的 cwd / 小说域不同，也必须判为他人草稿
    const intruder = { ...owner, cwd: join(cwd, '另一个工作空间') }
    const deniedAppend = appendChapterBlocks(begun.draftId, ['追加。'], intruder)
    expect(deniedAppend.ok).toBe(false)
    if (!deniedAppend.ok) expect(deniedAppend.reason).toBe(C().uiMessages.chapterDraftNotOwned)
    const deniedCommit = await commitChapterDraft(begun.draftId, commitOptions({ owner: intruder }))
    expect(deniedCommit.ok).toBe(false)
    expect(discardChapterDraft(begun.draftId, intruder)).toBe(false)
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toThrow()
    // 归属正确的一方仍可收口
    expect(discardChapterDraft(begun.draftId, owner)).toBe(true)
  })

  it('任务终态收口按发起会话清：只清本任务为各书起草的草稿，不误删他任务', () => {
    const mine = globalOwner('g1')
    const theirs = globalOwner('g2')
    const a = beginChapterDraft(mine, bookDomain(), `${C().dirNames.mainText}/第1章.txt`)
    const b = beginChapterDraft(mine, { novelId: 'novel-b', cwd }, `${C().dirNames.mainText}/第2章.txt`)
    const other = beginChapterDraft(theirs, bookDomain(), `${C().dirNames.mainText}/第3章.txt`)
    expect(a.ok && b.ok && other.ok).toBe(true)
    if (!a.ok || !b.ok || !other.ok) return
    discardDraftsForTask('g1')
    expect(chapterDraftSnapshot(a.draftId)).toBeNull()
    expect(chapterDraftSnapshot(b.draftId)).toBeNull()
    expect(chapterDraftSnapshot(other.draftId)).not.toBeNull()
    discardDraftsForTask('g2')
  })
})

describe('草稿生命周期收口与只读面（续）', () => {
  it('任务终态收口只丢弃本任务名下的草稿（同小说并发任务的在途草稿不受牵连）', () => {
    const a = begin(`${C().dirNames.mainText}/第1章.txt`)
    const b = begin(`${C().dirNames.mainText}/第2章.txt`)
    const concurrent = beginChapterDraft({ novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }, { novelId: NOVEL_ID, cwd }, `${C().dirNames.mainText}/第3章.txt`)
    expect(concurrent.ok).toBe(true)
    discardDraftsForTask('t1')
    expect(chapterDraftSnapshot(a)).toBeNull()
    expect(chapterDraftSnapshot(b)).toBeNull()
    if (concurrent.ok) expect(chapterDraftSnapshot(concurrent.draftId)).not.toBeNull()
  })

  it('只读快照面给出 id/路径/段数/标题/硬停五项，写入目标同样可读', () => {
    const draftId = begin()
    expect(chapterDraftSnapshot(draftId)).toMatchObject({
      id: draftId,
      filePath: BODY,
      blockCount: 0,
      title: null,
      hardStopped: false,
    })
    appendOk(draftId, ['第1章 起', '段一。', '段二。'])
    // blockCount 含标题位：首块是标题，同样计入「已写成的段」
    expect(chapterDraftSnapshot(draftId)).toMatchObject({ blockCount: 3, title: '第1章 起' })
    expect(chapterDraftWriteTarget(draftId)).toEqual({ novelId: NOVEL_ID, cwd, normalizedRel: BODY })
    // 查无此草稿时两个面都返回 null（调用方据此拒绝而非读空壳）
    expect(chapterDraftSnapshot('查无此草稿')).toBeNull()
    expect(chapterDraftWriteTarget('查无此草稿')).toBeNull()
  })
})

describe('chapter_patch 定向修补（正文第五动词）', () => {
  /** 已落盘的合规正文（标题行 / 唯一空行 / 逐段两全角空格缩进 / LF / 尾随换行）。
   *  行号映射：1=标题、2=空行、3=第一段、4=第二段、5=第三段、6=尾随换行产生的空行 */
  const ASSEMBLED = '第1章 起风\n\n　　第一段。\n　　第二段。\n　　第三段。\n'
  const P1 = 3
  const P2 = 4
  const P3 = 5
  const OPTIONS = { agentId: 'novel-writer', taskId: 't' }

  beforeEach(async () => {
    await writeFile(join(cwd, BODY), ASSEMBLED, 'utf-8')
  })

  it('单区间替换：只改命中的那一段，其余段落逐字不变', async () => {
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: P2, endLine: P2, text: '第二段改写。' }], OPTIONS)
    expect(patched.ok).toBe(true)
    expect(patched.patched).toBe(1)
    expect(patched.filePath).toBe(BODY)
    expect(await readFile(join(cwd, BODY), 'utf-8'))
      .toBe('第1章 起风\n\n　　第一段。\n　　第二段改写。\n　　第三段。\n')
  })

  it('观察台账基线：未观察拒绝、观察后被外部修改拒绝、基线一致放行', async () => {
    const unobserved = await patchChapterBody(identity(), BODY, [{ startLine: P2, endLine: P2, text: '第二段改写。' }], {
      ...OPTIONS,
      baseline: null,
    })
    expect(unobserved.ok).toBe(false)
    expect(unobserved.reason).toBe(C().uiMessages.writeTargetNotObserved)

    const drifted = await patchChapterBody(identity(), BODY, [{ startLine: P2, endLine: P2, text: '第二段改写。' }], {
      ...OPTIONS,
      baseline: '旧内容',
    })
    expect(drifted.ok).toBe(false)
    expect(drifted.reason).toBe(C().uiMessages.writeConflictDetected)

    const matched = await patchChapterBody(identity(), BODY, [{ startLine: P2, endLine: P2, text: '第二段改写。' }], {
      ...OPTIONS,
      baseline: ASSEMBLED,
    })
    expect(matched.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('第二段改写。')
  })

  it('多区间替换：补丁按行号升序求值，互不重叠时一次落盘', async () => {
    const patched = await patchChapterBody(identity(), BODY, [
      { startLine: P3, endLine: P3, text: '第三段改写。' },
      { startLine: P1, endLine: P1, text: '第一段改写。' },
    ], OPTIONS)
    expect(patched.ok).toBe(true)
    expect(patched.patched).toBe(2)
    expect(await readFile(join(cwd, BODY), 'utf-8'))
      .toBe('第1章 起风\n\n　　第一段改写。\n　　第二段。\n　　第三段改写。\n')
  })

  it('落盘走装配器：替换文本不带缩进也自动补两全角空格，字数走平台口径', async () => {
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: P1, endLine: P1, text: '第一段改写。' }], OPTIONS)
    expect(patched.ok).toBe(true)
    expect(patched.words).toBe(countWords(await readFile(join(cwd, BODY), 'utf-8')))
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('　　第一段改写。')
  })

  it('留一个版本快照：改动行数随替换文本给出，可从版本历史回滚', async () => {
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: P1, endLine: P1, text: '第一段改写。\n补一段新的。' }], OPTIONS)
    expect(patched.ok).toBe(true)
    expect(patched.addedLines).toBeGreaterThan(0)
    const versions = await getVersionRepository(cwd, NOVEL_ID).listVersions({ limit: 5 })
    expect(versions.items.some(item => item.filePath === BODY)).toBe(true)
  })

  it('同路径有未提交草稿即拒绝：两条写入车道并存必然丢内容', async () => {
    begin()
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: P1, endLine: P1, text: '越权改写。' }], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).toBe(C().uiMessages.chapterPatchDraftInFlight)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('只接正文路径：非正文目录即按 begin 同款中文原因拒绝（判在读盘之前）', async () => {
    const patched = await patchChapterBody(identity(), '卷纲/第一卷.md', [{ startLine: 1, endLine: 1, text: '改' }], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).toBe(C().uiMessages.chapterDraftBeginRefused)
  })

  it('目标位置不是文件（同名目录）：读盘故障原样上抛（不静默当成「无可补段落」）', async () => {
    // 正文路径下放一个同名目录：readFile 抛 EISDIR（既不是 ENOENT 也不是空文件），
    // 归一化成「无可补段落」会把真实故障说成内容问题，模型会一直重试同一个坏目标
    const dirBody = `${C().dirNames.mainText}/0099-目录.txt`
    await mkdir(join(cwd, dirBody), { recursive: true })
    await expect(patchChapterBody(identity(), dirBody, [{ startLine: P1, endLine: P1, text: '改' }], OPTIONS)).rejects.toThrow()
  })

  it('落盘前装配器兜底闸门：原文件含字符坏点（不在补丁行上）即整次拒收，磁盘不动', async () => {
    // 补丁文本自身过闸门，但落盘内容是把原文件整体装配后的结果：原文件里的坏点同样拦得住，
    // 否则这次修补会把一份带坏字符的正文固化进版本历史
    const broken = `第1章 起风\n\n　　第一段${BROKEN}。\n　　第二段。\n`
    await writeFile(join(cwd, BODY), broken, 'utf-8')
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: 4, endLine: 4, text: '第二段改写。' }], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).toContain(C().uiMessages.chapterPatchBlocked.replace('{issues}', '').trim())
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(broken)
  })

  it('目标文件不存在或内容为空：无可补段落', async () => {
    const missing = await patchChapterBody(identity(), `${C().dirNames.mainText}/9999-空.txt`, [{ startLine: P1, endLine: P1, text: 'x' }], OPTIONS)
    expect(missing.ok).toBe(false)
    expect(missing.reason).toBe(C().uiMessages.chapterPatchNothing)
    await writeFile(join(cwd, `${C().dirNames.mainText}/9998-空.txt`), '   \n', 'utf-8')
    const blank = await patchChapterBody(identity(), `${C().dirNames.mainText}/9998-空.txt`, [{ startLine: P1, endLine: P1, text: 'x' }], OPTIONS)
    expect(blank.ok).toBe(false)
    expect(blank.reason).toBe(C().uiMessages.chapterPatchNothing)
  })

  it('补丁数组为空：整次拒收并给出可读原因，磁盘不动', async () => {
    const empty = await patchChapterBody(identity(), BODY, [], OPTIONS)
    expect(empty.ok).toBe(false)
    expect(empty.reason).toBe(C().uiMessages.chapterPatchEmpty)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('一次可打任意数量区间（去味逐句改写常见十几处，不限条数）', async () => {
    // 条数闸门已删：去味定向修复常一次要改十几处，maxRangesPerCall=20 只会逼模型多轮。
    // 区间互不相交与逐段完整性仍逐条校验（见 applyLinePatches）。
    const paragraphs = Array.from({ length: 40 }, (_, i) => `　　原第${i + 1}段。`)
    await writeFile(join(cwd, BODY), `第1章 起风\n\n${paragraphs.join('\n')}\n`, 'utf-8')
    const many = Array.from({ length: 40 }, (_, i) => ({
      startLine: 3 + i,
      endLine: 3 + i,
      text: `改后的第${i + 1}段。`,
    }))
    const patched = await patchChapterBody(identity(), BODY, many, OPTIONS)
    expect(patched.ok).toBe(true)
    if (!patched.ok) throw new Error(patched.reason)
    expect(patched.patched).toBe(40)
    const onDisk = await readFile(join(cwd, BODY), 'utf-8')
    expect(onDisk).toContain('改后的第1段。')
    expect(onDisk).toContain('改后的第40段。')
  })

  it('行号非法（0 / 倒置 / 越界 / 非整数）与空替换文本：给出带区间与原因的中文提示', async () => {
    for (const [range, reason] of [
      [{ startLine: 0, endLine: 1, text: 'x' }, '行号必须是 1 起的整数闭区间'],
      [{ startLine: 5, endLine: 4, text: 'x' }, '行号必须是 1 起的整数闭区间'],
      [{ startLine: 99, endLine: 99, text: 'x' }, '行号必须是 1 起的整数闭区间'],
      [{ startLine: 4.5, endLine: 4.5, text: 'x' }, '行号必须是 1 起的整数闭区间'],
      [{ startLine: P1, endLine: P1, text: '   ' }, '替换文本为空'],
    ] as const) {
      const patched = await patchChapterBody(identity(), BODY, [range], OPTIONS)
      expect(patched.ok, JSON.stringify(range)).toBe(false)
      expect(patched.reason).toContain(reason)
    }
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('单区间可替换任意长度文本（局部重写不限字数）', async () => {
    // 替换文本字符上限已删：整段重写就是「按行区间局部修改」的主用法，
    // 上限只会逼模型把一次重写拆成多轮补丁。
    const long = '长'.repeat(20_000)
    const patched = await patchChapterBody(
      identity(),
      BODY,
      [{ startLine: P1, endLine: P1, text: long }],
      OPTIONS,
    )
    expect(patched.ok).toBe(true)
    if (!patched.ok) throw new Error(patched.reason)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain(long)
  })

  it('区间落在标题行、空行或尾随空行上即拒绝：补丁只认自然段行', async () => {
    const title = await patchChapterBody(identity(), BODY, [{ startLine: 1, endLine: 1, text: '第1章 换标题' }], OPTIONS)
    expect(title.ok).toBe(false)
    expect(title.reason).toBe(C().uiMessages.chapterPatchNoParagraph)
    const blank = await patchChapterBody(identity(), BODY, [{ startLine: 2, endLine: 2, text: '塞进空行' }], OPTIONS)
    expect(blank.ok).toBe(false)
    expect(blank.reason).toBe(C().uiMessages.chapterPatchNoParagraph)
    // 跨到尾随空行（3-6）同样整段拒绝，不做部分受理
    const span = await patchChapterBody(identity(), BODY, [{ startLine: P1, endLine: 6, text: '合并一段' }], OPTIONS)
    expect(span.ok).toBe(false)
    expect(span.reason).toBe(C().uiMessages.chapterPatchNoParagraph)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('区间互相重叠即拒绝并点出两段区间', async () => {
    const patched = await patchChapterBody(identity(), BODY, [
      { startLine: P1, endLine: P2, text: '甲' },
      { startLine: P2, endLine: P3, text: '乙' },
    ], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).toBe(C().uiMessages.chapterPatchOverlap
      .replace('{a}', String(P1)).replace('{b}', String(P2)).replace('{c}', String(P2)).replace('{d}', String(P3)))
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('替换文本含字符坏点即整次拒收（磁盘不动，findings 转可读原因）', async () => {
    const patched = await patchChapterBody(identity(), BODY, [{ startLine: P1, endLine: P1, text: `含坏点${BROKEN}的段` }], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).toContain('本次修补未落盘')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe(ASSEMBLED)
  })

  it('越界路径按围栏原因拒绝，不静默改写目标', async () => {
    const patched = await patchChapterBody(identity(), `${C().dirNames.mainText}/../../逃逸.txt`, [{ startLine: P1, endLine: P1, text: 'x' }], OPTIONS)
    expect(patched.ok).toBe(false)
    expect(patched.reason).not.toBe(C().uiMessages.chapterDraftBeginRefused)
  })
})

describe('writeWholeChapter 整篇写入（chapter_write 的宿主实现）', () => {
  const OPTIONS = { agentId: 'novel-writer', taskId: 't' }

  it('整章文本一次落盘：标题与逐行段落自动装配缩进空行，字数走平台口径', async () => {
    const written = await writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。\n\n第二段。', OPTIONS)
    expect(written.ok).toBe(true)
    expect(written.filePath).toBe(BODY)
    expect(written.blocks).toBe(3)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 起风\n\n　　第一段。\n　　第二段。\n')
    expect(written.words).toBe(countWords(await readFile(join(cwd, BODY), 'utf-8')))
    expect(written.range).toBeNull()
  })

  it('区间核对只报告不阻塞：区间外仍落盘并回 within=false', async () => {
    const written = await writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。', { ...OPTIONS, range: { min: 5000, max: 6000 } })
    expect(written.ok).toBe(true)
    expect(written.range).toEqual({ min: 5000, max: 6000, within: false })
  })

  it('回执 operation 与写入基线语义对齐（CAS 裁决而非落盘前采样）', async () => {
    // 无基线 + 文件缺失：新建
    const fresh = await writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。', OPTIONS)
    expect(fresh.ok).toBe(true)
    expect(fresh.operation).toBe('create')
    // 内容基线（观察台账登记的旧内容）命中：替换
    const replaced = await writeWholeChapter(identity(), BODY, '第1章 新风\n第一段。', {
      ...OPTIONS,
      baseline: '第1章 起风\n\n　　第一段。\n',
    })
    expect(replaced.ok).toBe(true)
    expect(replaced.operation).toBe('replace')
    // 显式 null 基线 = 模型观察到目标不存在（expectMissing CAS）：新建
    const second = await writeWholeChapter(identity(), `${C().dirNames.mainText}/第2章.txt`, '第2章 起风\n第一段。', { ...OPTIONS, baseline: null })
    expect(second.ok).toBe(true)
    expect(second.operation).toBe('create')
    // 无基线 + 文件已在：按采样回替换
    const resampled = await writeWholeChapter(identity(), BODY, '第1章 三风\n第一段。', OPTIONS)
    expect(resampled.ok).toBe(true)
    expect(resampled.operation).toBe('replace')
  })

  it('空内容与非正文路径一律拒绝，磁盘不动', async () => {
    expect((await writeWholeChapter(identity(), BODY, '   \n\n  ', OPTIONS)).reason).toBe(C().uiMessages.chapterDraftEmpty)
    expect((await writeWholeChapter(identity(), '卷纲/第一卷.md', '第1章 起风', OPTIONS)).reason).toBe(C().uiMessages.chapterDraftBeginRefused)
    await expect(readFile(join(cwd, BODY), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('任一段含字符坏点即整篇拒收（全有全无，磁盘保持原样）', async () => {
    await writeFile(join(cwd, BODY), '第1章 旧风\n\n　　旧段。\n', 'utf-8')
    const written = await writeWholeChapter(identity(), BODY, `第1章 新风\n含坏点${BROKEN}的段\n好段。`, OPTIONS)
    expect(written.ok).toBe(false)
    expect(written.reason).toContain('本次写入未落盘')
    expect(await readFile(join(cwd, BODY), 'utf-8')).toBe('第1章 旧风\n\n　　旧段。\n')
  })

  it('单段超长即整篇拒收并给出上限', async () => {
    const tooLong = '长'.repeat(C().chapterDraft.maxBlockChars + 1)
    const written = await writeWholeChapter(identity(), BODY, `第1章 起风\n${tooLong}`, OPTIONS)
    expect(written.ok).toBe(false)
    expect(written.reason).toContain(String(C().chapterDraft.maxBlockChars))
  })

  it('整章段落数不限（数百段一次整章写入照常落盘）', async () => {
    // 段数闸门已删：一章正文就是几十上百段，整章车道理应一次收下。
    // 逐段字符上限仍在（见上一条），这里只验段数不再构成拒绝理由。
    const lines = ['第1章 起风', ...Array.from({ length: 300 }, (_, index) => `第${index + 2}段。`)]
    const written = await writeWholeChapter(identity(), BODY, lines.join('\n'), OPTIONS)
    expect(written.ok).toBe(true)
    if (!written.ok) throw new Error(written.reason)
    expect(written.blocks).toBe(301)
  })

  it('同文件有未提交草稿时拒绝（两条车道不互相覆盖）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风'])
    const written = await writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。', OPTIONS)
    expect(written.ok).toBe(false)
    expect(written.reason).toBe(C().uiMessages.chapterWriteDraftInFlight)
  })

  it('越界路径按围栏拒绝', async () => {
    const written = await writeWholeChapter(identity(), `${C().dirNames.mainText}/../../逃逸.txt`, '第1章 起风', OPTIONS)
    expect(written.ok).toBe(false)
    expect(written.reason).not.toBe(C().uiMessages.chapterDraftBeginRefused)
  })
})

/**
 * 一个文件同一时刻只有一个写入方。
 *
 * 直写（整篇 / 补丁）在首个 await 之前同步占位：若只在异步落盘前查一次草稿表，检查与落盘
 * 之间的窗口里新起的草稿就能穿透，它稍后提交会覆盖刚写入的内容。以下用例都用「不 await
 * 先发起」的方式把调用停在首个 await 处，验证占位在真实并发窗口内生效。
 */
describe('目标写入互斥（草稿 × 直写 / 直写 × 直写）', () => {
  const OPTIONS = { agentId: 'novel-writer', taskId: 't1' }

  it('整篇写入在途时 begin 被拒，落盘收口后占位释放', async () => {
    const inFlight = writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。', OPTIONS)
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(false)
    if (!begun.ok) expect(begun.reason).toBe(C().uiMessages.chapterTargetBusy)
    expect((await inFlight).ok).toBe(true)
    // 占位不泄漏：直写结束后同一目标可正常开草稿
    expect(beginChapterDraft(identity(), identity(), BODY).ok).toBe(true)
  })

  it('补丁在途时 begin 被拒（草稿稍后提交不得覆盖补丁结果）', async () => {
    await writeFile(join(cwd, BODY), '第1章 起风\n\n　　第一段。\n', 'utf-8')
    const inFlight = patchChapterBody(identity(), BODY, [{ startLine: 3, endLine: 3, text: '第一段改写。' }], OPTIONS)
    const begun = beginChapterDraft(identity(), identity(), BODY)
    expect(begun.ok).toBe(false)
    if (!begun.ok) expect(begun.reason).toBe(C().uiMessages.chapterTargetBusy)
    expect((await inFlight).ok).toBe(true)
  })

  it('两条整篇写入同一目标不并发落盘：后发起者被拒，先发起者照常完成', async () => {
    const first = writeWholeChapter(identity(), BODY, '第1章 起风\n第一段。', OPTIONS)
    const second = await writeWholeChapter(identity(), BODY, '第1章 起风\n第二段。', OPTIONS)
    expect(second.ok).toBe(false)
    expect(second.reason).toBe(C().uiMessages.chapterTargetBusy)
    expect((await first).ok).toBe(true)
    const landed = await readFile(join(cwd, BODY), 'utf-8')
    expect(landed).toContain('第一段。')
    expect(landed).not.toContain('第二段。')
  })

  it('字符闸拒收同样释放占位（失败路径不泄漏）', async () => {
    const rejected = await writeWholeChapter(identity(), BODY, `第1章 起风\n坏段${BROKEN}`, OPTIONS)
    expect(rejected.ok).toBe(false)
    expect(beginChapterDraft(identity(), identity(), BODY).ok).toBe(true)
  })
})

/**
 * 提交在途的目标独占。
 *
 * 装配完成到落盘收口之间是一次异步等待：这段窗口里若还能追加，追加的段落不会进入
 * 已装配的正文（静默丢失）；若能放弃，模型拿到「已放弃」而内容照样落盘；若能重置或
 * 再次提交，两次落盘互相覆盖。故 commit 同步独占草稿，收口（成功或失败）释放。
 */
describe('提交在途的目标独占', () => {
  const OPTIONS = { agentId: 'novel-writer', taskId: 't1' }

  it('提交在途时追加/放弃/重置/再次提交全部被拒，落盘照常完成', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风', '第一段。'])

    const inFlight = commitChapterDraft(draftId, commitOptions())
    // 同步窗口内：草稿仍标记为提交中，四个可能搅局的动作都必须失败
    expect(chapterDraftSnapshot(draftId)?.committing).toBe(true)
    const appended = appendChapterBlocks(draftId, ['半途追加的段。'], identity())
    expect(appended.ok).toBe(false)
    if (!appended.ok) expect(appended.reason).toBe(C().uiMessages.chapterDraftCommitting)
    expect(discardChapterDraft(draftId, identity())).toBe(false)
    const restarted = beginChapterDraft(identity(), identity(), BODY)
    expect(restarted.ok).toBe(false)
    if (!restarted.ok) expect(restarted.reason).toBe(C().uiMessages.chapterDraftCommitting)
    const again = await commitChapterDraft(draftId, commitOptions())
    expect(again.ok).toBe(false)
    expect(again.reason).toBe(C().uiMessages.chapterDraftCommitting)

    const committed = await inFlight
    expect(committed.ok).toBe(true)
    // 半途追加没有混进落盘结果，提交后草稿即销毁
    const landed = await readFile(join(cwd, BODY), 'utf-8')
    expect(landed).toContain('第一段。')
    expect(landed).not.toContain('半途追加的段。')
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })

  it('提交在途时直写车道同样被挡（草稿仍在目标索引里）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风', '第一段。'])
    const inFlight = commitChapterDraft(draftId, commitOptions())
    const written = await writeWholeChapter(identity(), BODY, '第1章 抢写\n别段。', OPTIONS)
    expect(written.ok).toBe(false)
    expect(written.reason).toBe(C().uiMessages.chapterWriteDraftInFlight)
    expect((await inFlight).ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('第一段。')
  })

  it('落盘失败释放独占且草稿可重试（失败不留下「永远提交中」）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风', '第一段。'])
    // 同名目录占住正文路径：落盘必失败（EISDIR），模拟磁盘/权限类异常
    await mkdir(join(cwd, BODY), { recursive: true })
    await expect(commitChapterDraft(draftId, commitOptions())).rejects.toThrow()
    expect(chapterDraftSnapshot(draftId)?.committing).toBe(false)
    // 故障排除后可照常重试，追加也恢复可用
    await rm(join(cwd, BODY), { recursive: true, force: true })
    expect(appendChapterBlocks(draftId, ['第二段。'], identity()).ok).toBe(true)
    const committed = await commitChapterDraft(draftId, commitOptions())
    expect(committed.ok).toBe(true)
    expect(await readFile(join(cwd, BODY), 'utf-8')).toContain('第二段。')
  })

  it('提交在途时任务收口：收口后草稿一并丢弃，不给死任务留下永久占位', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风', '第一段。'])
    const inFlight = commitChapterDraft(draftId, commitOptions())
    // 任务收口与提交落盘并发：不能当场删表（直写会穿透），记待弃
    discardDraftsForTask('t1')
    expect(chapterDraftSnapshot(draftId)).not.toBeNull()
    expect((await inFlight).ok).toBe(true)
    expect(chapterDraftSnapshot(draftId)).toBeNull()
    // 目标已释放：新任务可为同一文件重新起草
    expect(beginChapterDraft({ novelId: NOVEL_ID, cwd, ownerTaskId: 't-other' }, { novelId: NOVEL_ID, cwd }, BODY).ok).toBe(true)
  })

  it('提交在途失败且任务已收口：草稿同样被丢弃（失败也不留占位）', async () => {
    const draftId = begin()
    appendOk(draftId, ['第1章 起风', '第一段。'])
    await mkdir(join(cwd, BODY), { recursive: true })
    const inFlight = commitChapterDraft(draftId, commitOptions())
    discardDraftsForTask('t1')
    await expect(inFlight).rejects.toThrow()
    expect(chapterDraftSnapshot(draftId)).toBeNull()
  })
})
