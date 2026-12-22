// 章节事务：正文产出的宿主状态机（两条写入车道 + 定向修补 + 放弃）。
//
// 为什么需要它：模型单次生成上千字正文时可能产出字符级坏点（替换字符、私用区字符、
// 孤立代理对等），而整文件写入是全有全无的一次操作——一次退化等于整章报废，且重试
// 会用退化的新内容覆盖掉可用的旧内容，越改越糟。本模块据此提供两条车道：
//
//   整篇车道（主车道，一次到位）
//     chapter_write   整章文本一次过闸、一次落盘、一个版本快照；任一段有字符问题即整篇拒收
//   分段车道（长章分块产出与残章恢复用）
//     chapter_begin   建立草稿（磁盘不动），返回 draftId
//     chapter_append  逐块过完整性闸门；部分受理是常态，拒收块带行列码位返回
//     chapter_commit  原子落盘 + 一个版本快照（提交已受理的块，允许残章）
//   修补与放弃
//     chapter_patch   按行区间定向修补已落盘正文（去味/改写类回合用），原子落盘 + 一个版本快照
//     chapter_abort   丢弃草稿，磁盘不动
//
// 格式规范由宿主装配施加（shared/body-format assembleBody）：模型不负责缩进与空行。
// 退化输出不回灌上下文——被拒块原文不进对话记录，模型只拿到结构化 findings，
// 截断循环靠 maxConsecutiveRejections 硬停打断。
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import { inspectText, textIntegrityMessage, type TextIntegrityFinding } from '../../shared/text-integrity.js'
import { prepareBodyText, isBodyPath } from '../../shared/body-format.js'
import { splitBodyParagraphs } from '../../shared/body-inspect.js'
import { countWords } from '../../shared/word-count.js'
import { loadVersionRepository } from './version-repository-loader.js'
import { isWriteOkHistoryFailed } from './agent-write.js'
import { lineChanges } from './version-paths.js'
import { validatePath } from '../fs/path-fence.js'
import { filesystemPathKey } from '../fs/workspace-path-guard.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
interface ChapterBlockReceipt {
  /** 块序号（0 基，对应本次 blocks 入参下标） */
  index: number
  accepted: boolean
  /** 拒收原因（仅 rejected 时有值）：完整性闸门或尺寸闸门 */
  reason?: string
  /** 完整性命中明细（行列码位；模型据此重新生成该段） */
  findings?: TextIntegrityFinding[]
}

/** 草稿归属：发起会话的域身份（begin / append / commit / abort 的裁决依据）。
 *  与写入域分开：全局助手会话（cwd = 工作空间根）为某本书起草时，发起方是全局会话、
 *  写入域是目标小说——合并成一个三元组时，要么跨书归属失守，要么自己的后续动词全部失配。 */
export interface ChapterDraftOwner {
  novelId: string
  cwd: string
  /** 归属任务（对话任务 / 工作流单元 / 子会话）：终态收口只清自己的草稿，不误删并发他方的在途草稿 */
  ownerTaskId: string
}

/** 草稿的写入域：正文落盘、版本历史、写执法与路径索引所在的书籍域 */
interface ChapterWriteDomain {
  novelId: string
  cwd: string
}

interface ChapterDraft {
  id: string
  owner: ChapterDraftOwner
  writeDomain: ChapterWriteDomain
  /** 相对写入域 cwd 的正文路径（已过 validatePath 归一） */
  filePath: string
  /** 已受理段落（按追加序；每项为装配后的段落文本） */
  blocks: string[]
  /** 首块作为章节标题行；null 表示尚未收到首块 */
  title: string | null
  /** 连续拒收次数（达上限即硬停） */
  consecutiveRejections: number
  /** 是否已硬停（硬停后拒绝一切 append 直到 abort/begin） */
  hardStopped: boolean
  /** 提交进行中：装配完成到落盘收口之间同步置位。期间追加/放弃/重置/再次提交一律拒绝——
   *  否则「放弃」会回成功文案而内容照样落盘，追加的段落则落不进已装配好的那份正文。 */
  committing: boolean
  /** 提交在途时任务已收口：落盘收口后连草稿一并丢弃（失败也不给死任务留下永久占住目标的内存草稿） */
  doomed: boolean
  /** 起草时的磁盘基线（null = 文件不存在）：提交按 CAS 落盘，用户/外部在起草期间的编辑不被静默覆盖 */
  baseContent: string | null
}

const drafts = new Map<string, ChapterDraft>()

/** 章节草稿的路径索引（值即草稿对象，与 drafts 同一份）：一个文件同时只允许一个在途草稿。
 *  同一任务重复 begin 即重置（模型改策略重来一次）；异任务的在途草稿不静默顶掉——
 *  begin 显式冲突（草稿内容只在内存，顶掉即不可恢复的数据丢失） */
const byTarget = new Map<string, ChapterDraft>()

/** 整篇写入与补丁的同步占位：两条车道在首个 await 之前认领、落盘收口时释放。
 *  beginChapterDraft 是同步函数——若直写只在异步落盘前查一次草稿表，检查与落盘之间的窗口里
 *  新起的草稿就能穿透，它稍后提交会覆盖刚写入的内容。占位把「一个文件同一时刻只有一个写入方」
 *  变成结构性约束，而不是两条车道各自检查后留下的时间窗。 */
const activeDirectWrites = new Set<string>()

type DirectWriteClaim = { ok: true } | { ok: false; reason: string }

/** 认领直写目标（同步；调用方必须在首个 await 之前调用）。
 *  draftInFlight 由调用方给本车道专属文案——两条直写对「草稿在途」的补救说明不同。 */
function claimDirectWrite(novelId: string, filePath: string, draftInFlight: string): DirectWriteClaim {
  const key = targetKey(novelId, filePath)
  if (byTarget.has(key)) return { ok: false, reason: draftInFlight }
  if (activeDirectWrites.has(key)) return { ok: false, reason: C().uiMessages.chapterTargetBusy }
  activeDirectWrites.add(key)
  return { ok: true }
}

function releaseDirectWrite(novelId: string, filePath: string): void {
  // 占位期间 begin 与其它直写都已拒绝，位置必然属于本次调用；无条件删除让失败路径不会泄漏占位
  activeDirectWrites.delete(targetKey(novelId, filePath))
}

/** 正文草稿的进程内索引键：小说目录名 + 章节相对路径。
 *  用 join 而非裸分隔符拼接——目录分隔符不可能出现在小说 id 与工作空间相对路径内部，
 *  键因此天然无歧义，且源码里不留 NUL 控制字节（裸控制字节会让编辑工具把文件判成二进制）。
 *  再按文件系统身份归一大小写：Windows/macOS 上 `正文/0001-A.txt` 与 `正文/0001-a.txt`
 *  是同一个物理文件，不归一会让「同一文件同一时刻只有一个写入方」的占位失效。 */
function targetKey(novelId: string, filePath: string): string {
  return filesystemPathKey(join(novelId, filePath))
}

/**
 * 草稿归属裁决（append / commit / abort 三个动词共用单一真源）。
 *
 * draftId 是 randomUUID，模型看不到别人的草稿 id，但 id 会经子会话卡片与对话上下文
 * 流转——全局助手在同一轮里对 A、B 两本书分别委派时，两个子会话的 chapter_begin
 * 返回值都进同一份对话，模型完全可能拿 A 的 draftId 去 B 的会话里 commit。
 * 不校验归属的后果：任一代理可提交或丢弃他任务的在途草稿（内容只在内存，
 * abort 即静默数据丢失），提交还会以草稿的写入域落盘到另一本书里。
 *
 * 归属三元组逐项比对：任务 id（并发他方任务）、小说 id（跨书委派）、cwd（跨工作空间）。
 * 比对对象是发起会话（owner），不是写入域：全局助手会话为某本书起草后，后续动词仍由
 * 同一全局会话发起，归它自己；换一个会话（哪怕同一本书）同样不得接手。
 */
function draftBelongsTo(draft: ChapterDraft, owner: ChapterDraftOwner): boolean {
  return draft.owner.ownerTaskId === owner.ownerTaskId
    && draft.owner.novelId === owner.novelId
    && draft.owner.cwd === owner.cwd
}

/** chapter_begin 的宿主返回：失败区分路径问题与异任务在途草稿冲突（工具层据此给不同错误码） */
type ChapterDraftBeginResult =
  | { ok: true; draftId: string }
  | { ok: false; kind: 'path' | 'conflict'; reason: string }

/**
 * 开始/重置草稿。返回 draftId。
 * 磁盘不动：提交前该文件始终是上一版内容，任何失败都不破坏既有产物。
 *
 * owner 是发起会话的身份（归属裁决用），writeDomain 是正文真正落盘的书籍域——
 * 全局助手会话为 `<小说目录>/正文/…` 起草时两者不同；小说域会话两者相同。
 */
export function beginChapterDraft(owner: ChapterDraftOwner, writeDomain: ChapterWriteDomain, relPath: string): ChapterDraftBeginResult {
  if (!isBodyPath(relPath)) {
    return { ok: false, kind: 'path', reason: C().uiMessages.chapterDraftBeginRefused }
  }
  let target: { normalizedRel: string }
  try {
    target = validatePath(writeDomain.cwd, relPath)
  } catch (error) {
    return { ok: false, kind: 'path', reason: describeError(error) }
  }
  // 起草即固定磁盘基线：提交时按 CAS 落盘，起草期间的用户/外部编辑不会被整篇覆盖。
  // begin 是同步路径，同步读一次单章文件（MB 级以内）换取「草稿窗口内不静默覆盖」的硬保证。
  let baseContent: string | null
  try {
    baseContent = readFileSync(join(writeDomain.cwd, target.normalizedRel), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      baseContent = null
    } else {
      return { ok: false, kind: 'path', reason: describeError(error) }
    }
  }
  const key = targetKey(writeDomain.novelId, target.normalizedRel)
  // 直写占位期间不得起草稿：直写落盘后再提交草稿会静默覆盖刚写入的内容
  if (activeDirectWrites.has(key)) {
    writeLog('warn', 'agent', `[chapter-draft] begin_denied_direct_write_in_flight file=${target.normalizedRel} caller=${owner.ownerTaskId}`)
    return { ok: false, kind: 'conflict', reason: C().uiMessages.chapterTargetBusy }
  }
  // 同一文件已有在途草稿：同任务即重置（模型换策略的一次重试）；异任务显式冲突，
  // 不静默顶掉——草稿内容只在内存，顶掉即不可恢复的数据丢失
  const previous = byTarget.get(key)
  if (previous?.committing) {
    // 提交进行中：同任务「换策略重来」也不得把草稿从表里抹掉——提交已在落盘路上，
    // 重置只会让本次提交的成功回执与新草稿互相覆盖，谁后落盘谁赢
    writeLog('warn', 'agent', `[chapter-draft] begin_denied_commit_in_flight file=${target.normalizedRel} owner=${previous.owner.ownerTaskId} caller=${owner.ownerTaskId}`)
    return { ok: false, kind: 'conflict', reason: C().uiMessages.chapterDraftCommitting }
  }
  if (previous) {
    if (previous.owner.ownerTaskId !== owner.ownerTaskId) {
      writeLog('warn', 'agent', `[chapter-draft] begin_denied_owner_in_flight file=${target.normalizedRel} owner=${previous.owner.ownerTaskId} caller=${owner.ownerTaskId}`)
      return { ok: false, kind: 'conflict', reason: C().uiMessages.chapterDraftBeginBusy }
    }
    drafts.delete(previous.id)
  }
  const id = randomUUID()
  const draft: ChapterDraft = {
    id,
    owner: { ...owner },
    writeDomain: { ...writeDomain },
    filePath: target.normalizedRel,
    blocks: [],
    title: null,
    consecutiveRejections: 0,
    hardStopped: false,
    committing: false,
    doomed: false,
    baseContent,
  }
  drafts.set(id, draft)
  byTarget.set(key, draft)
  return { ok: true, draftId: id }
}

/**
 * 提交若干段落。逐块受理：完整块入库，坏块拒收并给出可执行坐标。
 * 部分受理是常态——返回逐块回执，模型据此只重生成被拒的那些段。
 */
export function appendChapterBlocks(
  draftId: string,
  blocks: readonly string[],
  owner: ChapterDraftOwner,
): { ok: true; receipts: ChapterBlockReceipt[]; acceptedCount: number; hardStopped: boolean } | { ok: false; reason: string } {
  const draft = drafts.get(draftId)
  if (!draft) return { ok: false, reason: C().uiMessages.chapterDraftNotFound }
  if (!draftBelongsTo(draft, owner)) {
    writeLog('warn', 'agent', `[chapter-draft] append_denied_owner_mismatch draft=${draftId} owner=${draft.owner.ownerTaskId} caller=${owner.ownerTaskId}`)
    return { ok: false, reason: C().uiMessages.chapterDraftNotOwned }
  }
  const limits = C().chapterDraft

  // 提交已开始装配：此刻追加的段落不会进入正在落盘的正文，静默受理等于让它凭空消失
  if (draft.committing) {
    return { ok: false, reason: C().uiMessages.chapterDraftCommitting }
  }
  if (draft.hardStopped) {
    return {
      ok: true,
      receipts: [],
      acceptedCount: 0,
      hardStopped: true,
    }
  }
  // 不限单次提交的段落数：一章正文就几千字，段落动辄几十上百，模型理应一次交完。
  // 逐块受理本身就是「部分受理」语义——坏块拒收、好块入库，无需再叠一道段数闸门
  // 把模型逼成多轮。逐段字符上限（maxBlockChars）与连续拒收硬停仍在：
  // 前者拦单个畸形大段，后者拦模型在同一条路上反复产出坏段。

  const receipts: ChapterBlockReceipt[] = []
  /** 逐块记账：连续拒收达上限立即硬停（同一批后续好块不得把计数清零绕过硬停） */
  const rejectBlock = (receipt: ChapterBlockReceipt): boolean => {
    receipts.push(receipt)
    draft.consecutiveRejections += 1
    if (draft.consecutiveRejections < limits.maxConsecutiveRejections) return true
    draft.hardStopped = true
    writeLog('warn', 'agent', `[chapter-draft] hard_stop draft=${draftId} file=${draft.filePath} rejections=${draft.consecutiveRejections}`)
    return false
  }
  for (const [index, raw] of blocks.entries()) {
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (text === '') {
      if (!rejectBlock({ index, accepted: false, reason: C().uiMessages.chapterDraftBlockEmpty })) break
      continue
    }
    if (text.length > limits.maxBlockChars) {
      if (!rejectBlock({
        index,
        accepted: false,
        reason: replacePlaceholder(C().uiMessages.chapterDraftBlockTooLarge, '{max}', String(limits.maxBlockChars)),
      })) break
      continue
    }
    // 完整性闸门先行：命中即拒收该块，磁盘与草稿已受理块均不受影响
    const findings = inspectText(text)
    if (findings.length > 0) {
      const issues = findings.map(textIntegrityMessage).join('；')
      writeLog('warn', 'agent', `[chapter-draft] block_rejected_integrity draft=${draftId} file=${draft.filePath} block=${index} novel=${draft.writeDomain.novelId} codepoints=${findings.map(f => f.codepoint).join(',')}`)
      if (!rejectBlock({
        index,
        accepted: false,
        reason: C().uiMessages.chapterDraftBlocked.replace('{issues}', () => issues),
        findings,
      })) break
      continue
    }
    receipts.push({ index, accepted: true })
    if (draft.title === null) draft.title = text
    else draft.blocks.push(text)
    draft.consecutiveRejections = 0
  }

  const acceptedCount = receipts.filter(r => r.accepted).length
  return {
    ok: true,
    receipts,
    acceptedCount,
    hardStopped: draft.hardStopped,
  }
}

interface ChapterCommitResult {
  ok: boolean
  filePath?: string
  words?: number
  range?: { min: number; max: number; within: boolean } | null
  addedLines?: number
  removedLines?: number
  reason?: string
  /** 章节已落盘、仅版本历史提交失败时的如实说明（磁盘内容仍然有效） */
  historyWarning?: string
  /** 版本仓库提交摘要（章节事务的宿主记账载荷） */
  fileChange?: FileChangeSummary
  /** 实际落盘的完整正文（观察台账回填用） */
  content?: string
  /** 本次落盘对既有文件的形态（版本仓库自身不返回 create/replace） */
  operation?: 'create' | 'replace'
}

/** 版本历史部分成功：磁盘已写入、历史提交失败。章节事务仍应按成功收口，只带一条警告。
 *  version-repository.write 直接抛带哨兵前缀的普通 Error（writer 车道的 WriteOkHistoryFailedError
 *  同样命中该前缀）；两种形态都在这里归一成可记账的摘要。 */
function historyFailureOf(
  error: unknown,
  fallback: { filePath: string; before: string; after: string; taskId: string },
): { fileChange: FileChangeSummary; message: string } | null {
  if (!isWriteOkHistoryFailed(error)) return null
  const message = error instanceof Error ? error.message : String(error)
  const changes = lineChanges(fallback.before, fallback.after)
  return {
    fileChange: {
      versionId: '',
      filePath: fallback.filePath,
      operation: 'replace',
      addedLines: changes.addedLines,
      removedLines: changes.removedLines,
      lineChanges: changes.addedLines + changes.removedLines,
      taskId: fallback.taskId,
    },
    message,
  }
}

/**
 * 提交草稿：把已受理段落装配成正文并原子落盘，附一个版本快照。
 * 允许提交残章（提交已受理的块）——半章好过坏章，用户能看到哪几段没写成。
 * 字数区间核对只报告不阻塞：区间不达标的章节仍落盘，由模型与用户决定是否续写。
 */
export async function commitChapterDraft(
  draftId: string,
  options: { agentId: string; taskId: string; range?: { min: number; max: number } | null; owner: ChapterDraftOwner },
): Promise<ChapterCommitResult> {
  const draft = drafts.get(draftId)
  if (!draft) return { ok: false, reason: C().uiMessages.chapterDraftNotFound }
  if (!draftBelongsTo(draft, options.owner)) {
    writeLog('warn', 'agent', `[chapter-draft] commit_denied_owner_mismatch draft=${draftId} owner=${draft.owner.ownerTaskId} caller=${options.owner.ownerTaskId} novel=${draft.writeDomain.novelId}`)
    return { ok: false, reason: C().uiMessages.chapterDraftNotOwned }
  }
  if (draft.title === null) return { ok: false, reason: C().uiMessages.chapterDraftEmpty }
  if (draft.committing) return { ok: false, reason: C().uiMessages.chapterDraftCommitting }

  const assembled = assembleDraft(draft)
  if (!assembled.ok) return { ok: false, reason: assembled.reason }

  // 装配完成到落盘收口之间独占草稿（同步置位，调用方在首个 await 前）：这段时间里
  // 追加的段落不会进已装配的正文、放弃会让内容照样落盘、重置会与本次提交互相覆盖。
  // 草稿仍在 byTarget 里，直写车道因此也照旧被挡在外面。
  draft.committing = true
  let summary: FileChangeSummary | undefined
  let historyWarning: string | undefined
  try {
    const { getVersionRepository } = await loadVersionRepository()
    const repository = getVersionRepository(draft.writeDomain.cwd, draft.writeDomain.novelId)
    summary = await repository.write({
      filePath: draft.filePath,
      content: assembled.content,
      source: 'ai',
      agentId: options.agentId,
      taskId: options.taskId,
      operation: 'replace',
      // 起草时的磁盘基线：章纲/正文在草稿窗口内被用户编辑过即拒收（版本历史可回滚，但不静默覆盖）
      ...(draft.baseContent === null ? { expectMissing: true } : { expectedContent: draft.baseContent }),
    })
  } catch (error) {
    const partial = historyFailureOf(error, {
      filePath: draft.filePath,
      before: draft.baseContent ?? '',
      after: assembled.content,
      taskId: options.taskId,
    })
    if (!partial) {
      // 起草期间磁盘被外部改动：保留草稿与已受理段落，把基线刷新为当前磁盘内容。
      // 不刷新会让之后每次提交都撞同一个陈旧基线（模型按提示重新读文件也无法恢复），
      // 唯一出路变成 abort/begin，整章草稿白丢。刷新后模型显式重试即可覆盖（版本历史可回滚）。
      if (error instanceof Error && error.message === C().uiMessages.writeConflictDetected) {
        try {
          draft.baseContent = await readFile(join(draft.writeDomain.cwd, draft.filePath), 'utf-8')
        } catch (readError) {
          // 起草期间文件被外部删除（含原有空文件被删）：基线改为「不存在」，重试走 expectMissing 新建；
          // 其余读盘故障无法重定基线，不得伪称已 rebase
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
            draft.baseContent = null
          } else {
            writeLog('warn', 'agent', `[chapter-draft] conflict rebase read failed draft=${draftId} file=${draft.filePath}: ${describeError(readError)}`)
            throw readError
          }
        }
        writeLog('warn', 'agent', `[chapter-draft] commit_conflict_rebased draft=${draftId} file=${draft.filePath}`)
        return { ok: false, reason: C().uiMessages.chapterDraftConflictRebased }
      }
      throw error
    }
    // 磁盘已是新正文、仅历史提交失败：草稿基线已失效，不能再让它占住目标
    summary = partial.fileChange
    historyWarning = partial.message
    discardDraft(draftId)
  } finally {
    draft.committing = false
    // 提交在途时任务已收口（用户中止/失败收口）：草稿随本次收口一并丢弃，
    // 否则死任务的内存草稿会永久占住这个文件（后续 begin 全被判冲突）
    if (draft.doomed) discardDraft(draftId)
  }
  if (!historyWarning) discardDraft(draftId)
  const words = countWords(assembled.content)
  const range = options.range
    ? { min: options.range.min, max: options.range.max, within: words >= options.range.min && words <= options.range.max }
    : null
  writeLog('info', 'agent', `[chapter-draft] committed draft=${draftId} file=${draft.filePath} words=${words} within=${range?.within ?? 'n/a'} history=${historyWarning ? 'failed' : 'ok'}`)
  return {
    ok: true,
    filePath: draft.filePath,
    words,
    range,
    // 摘要恒存在：零变更短路是用户手编车道专有（version-repository.write 的 source==='user' 分支），
    // AI 提交每次都留一个可回滚节点，即便内容与磁盘完全一致。可选链兜底只防未来口径漂移。
    addedLines: summary?.addedLines ?? 0,
    removedLines: summary?.removedLines ?? 0,
    ...(historyWarning ? { historyWarning } : {}),
    ...(summary ? { fileChange: summary } : {}),
    content: assembled.content,
    operation: draft.baseContent === null ? 'create' : 'replace',
  }
}

interface ChapterWholeWriteResult {
  ok: boolean
  filePath?: string
  /** 实际落盘的段落数（含标题行） */
  blocks?: number
  words?: number
  range?: { min: number; max: number; within: boolean } | null
  addedLines?: number
  removedLines?: number
  reason?: string
  /** 章节已落盘、仅版本历史提交失败时的如实说明（磁盘内容仍然有效） */
  historyWarning?: string
  /** 版本仓库提交摘要（章节事务的宿主记账载荷） */
  fileChange?: FileChangeSummary
  /** 实际落盘的完整正文（观察台账回填用） */
  content?: string
  operation?: 'create' | 'replace'
}

/**
 * 整篇正文一次写入（chapter_write 的宿主实现）。
 *
 * 车道语义：整章文本一次过闸、一次落盘、一个版本快照。任一段命中字符完整性闸门即整篇拒收——
 * 整篇车道要么整章落盘、要么磁盘不动，不做部分受理（部分受理是分段车道的语义）。
 * 输入是整章文本而非段落数组：首行标题、其后逐行自然段，空行只是视觉分隔，缩进与空行由宿主装配。
 * 与草稿互斥：同文件有未提交草稿时拒绝，避免两条车道写同一个目标互相覆盖（先 commit/abort）。
 */
export async function writeWholeChapter(
  domain: ChapterWriteDomain,
  relPath: string,
  content: string,
  options: { agentId: string; taskId: string; range?: { min: number; max: number } | null; baseline?: string | null },
): Promise<ChapterWholeWriteResult> {
  const messages = C().uiMessages
  if (!isBodyPath(relPath)) return { ok: false, reason: messages.chapterDraftBeginRefused }
  let target: { absPath: string; normalizedRel: string }
  try {
    target = validatePath(domain.cwd, relPath)
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
  const claim = claimDirectWrite(domain.novelId, target.normalizedRel, messages.chapterWriteDraftInFlight)
  if (!claim.ok) return { ok: false, reason: claim.reason }
  try {
    // 段落切分：逐行取非空行 = 一个自然段。空行与首尾空白只是视觉分隔，宿主装配时重排
    const blocks = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map(line => line.trim()).filter(line => line !== '')
    if (blocks.length === 0) return { ok: false, reason: messages.chapterDraftEmpty }
    const limits = C().chapterDraft
    for (const text of blocks) {
      if (text.length > limits.maxBlockChars) {
        return { ok: false, reason: replacePlaceholder(messages.chapterDraftBlockTooLarge, '{max}', String(limits.maxBlockChars)) }
      }
    }
    // 字符完整性闸门走 prepareBodyText 的整篇入口（与装配同一函数、同一口径）：命中即整篇拒收，
    // findings 带行列码位供模型定位重写；不做逐块预检（那会与这里的同一闸门重复且分支不可达）。
    const prepared = prepareBodyText(target.normalizedRel, blocks.join('\n'))
    if (!prepared.ok) {
      writeLog('warn', 'agent', `[chapter-draft] whole_write_rejected_integrity file=${target.normalizedRel} findings=${prepared.findings.length}`)
      return { ok: false, reason: messages.chapterWriteBlocked.replace('{issues}', () => prepared.findings.map(textIntegrityMessage).join('；')) }
    }
    const { getVersionRepository } = await loadVersionRepository()
    const existed = existsSync(target.absPath)
    let summary: FileChangeSummary | undefined
    let historyWarning: string | undefined
    try {
      summary = await getVersionRepository(domain.cwd, domain.novelId).write({
        filePath: target.normalizedRel,
        content: prepared.content,
        source: 'ai',
        agentId: options.agentId,
        taskId: options.taskId,
        operation: 'replace',
        ...(options.baseline === null
          ? { expectMissing: true }
          : options.baseline !== undefined
            ? { expectedContent: options.baseline }
            : {}),
      })
    } catch (error) {
      const partial = historyFailureOf(error, {
        filePath: target.normalizedRel,
        before: typeof options.baseline === 'string' ? options.baseline : '',
        after: prepared.content,
        taskId: options.taskId,
      })
      if (!partial) {
        // 基线为 null = 写入开始时目标不存在；落盘前被创建按官方 FS_NOT_OBSERVED 口径回报，
        // 不把「未观察」说成「观察后被改动」（两者补救动作不同）
        if (options.baseline === null && error instanceof Error && error.message === C().uiMessages.writeConflictDetected) {
          throw new Error(C().uiMessages.writeTargetNotObserved)
        }
        throw error
      }
      summary = partial.fileChange
      historyWarning = partial.message
    }
    const words = countWords(prepared.content)
    const range = options.range
      ? { min: options.range.min, max: options.range.max, within: words >= options.range.min && words <= options.range.max }
      : null
    writeLog('info', 'agent', `[chapter-draft] whole_written file=${target.normalizedRel} blocks=${blocks.length} words=${words} within=${range?.within ?? 'n/a'} history=${historyWarning ? 'failed' : 'ok'}`)
    // 回执 operation 与 CAS 语义对齐：基线为 null = 版本仓库锁内 expectMissing 成立（落盘即新建）；
    // 基线为字符串 = 命中内容基线（文件在写入时刻必然存在）。仅无基线的调用回落采样值——
    // await 窗口内的并发建删会让「先采样再落盘」的 existed 与磁盘事实相反
    const operation = options.baseline === null ? 'create' : options.baseline !== undefined ? 'replace' : (existed ? 'replace' : 'create')
    return {
      ok: true,
      filePath: target.normalizedRel,
      blocks: blocks.length,
      words,
      range,
      addedLines: summary?.addedLines ?? 0,
      removedLines: summary?.removedLines ?? 0,
      ...(historyWarning ? { historyWarning } : {}),
      ...(summary ? { fileChange: summary } : {}),
      content: prepared.content,
      operation,
    }
  } finally {
    releaseDirectWrite(domain.novelId, target.normalizedRel)
  }
}

/**
 * 放弃草稿：磁盘不动（提交前草稿内容从未落盘，放弃即等于从未开始）。
 *
 * 归属必校：草稿内容只在内存里，abort 掉别人的在途草稿是静默数据丢失且不可恢复，
 * 而 draftId 一旦泄露（同轮两次委派的返回值进同一份对话）就能被误用。
 * 返回 false 表示草稿不存在或不属于调用方，调用方据此给出模型可见错误，
 * 不静默回成功文案（否则模型以为草稿已清而重写，白丢已写段落）。
 */
export function discardChapterDraft(
  draftId: string,
  owner: ChapterDraftOwner,
): boolean {
  const draft = drafts.get(draftId)
  if (!draft) return false
  if (!draftBelongsTo(draft, owner)) {
    writeLog('warn', 'agent', `[chapter-draft] abort_denied_owner_mismatch draft=${draftId} owner=${draft.owner.ownerTaskId} caller=${owner.ownerTaskId}`)
    return false
  }
  // 提交已进入落盘：放弃无法撤回已在写的磁盘变更，回 true 会让模型以为内容被丢弃
  if (draft.committing) return false
  discardDraft(draftId)
  return true
}

/** chapter_patch 的单个补丁：把正文第 [startLine, endLine] 行（1 起、含端点）整段替换为 text */
export interface ChapterPatchRange {
  startLine: number
  endLine: number
  /** 替换文本：可含多个自然段（空行分隔），格式与缩进由宿主装配器施加 */
  text: string
}

interface ChapterPatchResult {
  ok: boolean
  filePath?: string
  /** 命中的补丁条数 */
  patched?: number
  words?: number
  addedLines?: number
  removedLines?: number
  reason?: string
  /** 章节已落盘、仅版本历史提交失败时的如实说明（磁盘内容仍然有效） */
  historyWarning?: string
  /** 版本仓库提交摘要（章节事务的宿主记账载荷） */
  fileChange?: FileChangeSummary
  /** 实际落盘的完整正文（观察台账回填用） */
  content?: string
  operation?: 'create' | 'replace'
}

/**
 * 正文定向修补：按行区间替换已落盘正文的若干自然段，一次原子写 + 一个版本快照。
 *
 * 为什么需要它：去 AI 味这类「命中少」的修复必须能逐段改写。整段重写会把好句子一起换掉，
 * 逐处替换才是正解；而 write 对正文一律拒绝（正文只接受事务车道），所以定向修复必须落在
 * 这条车道上——否则模型只剩「重写整章」与「放弃修复」两个选择。
 *
 * 三道闸门：区间必须整体落在自然段行上（否则会把标题行或空行改掉）；区间之间不得重叠；
 * 替换文本过字符完整性闸门。行号口径与 inspect_body / 工作流判定给出的缺陷行号同源
 * （共用 splitBodyParagraphs 的切分），模型拿判定行号直接就能打补丁。
 *
 * 与草稿互斥：同路径有未提交草稿时拒绝——草稿车道与补丁车道落同一个文件，
 * 谁后落盘谁覆盖前者，两条车道并存必然丢内容。
 */
export async function patchChapterBody(
  domain: ChapterWriteDomain,
  relPath: string,
  patches: readonly ChapterPatchRange[],
  options: { agentId: string; taskId: string; baseline?: string | null },
): Promise<ChapterPatchResult> {
  const messages = C().uiMessages
  if (!isBodyPath(relPath)) return { ok: false, reason: messages.chapterDraftBeginRefused }
  let target: { absPath: string; normalizedRel: string }
  try {
    target = validatePath(domain.cwd, relPath)
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
  const claim = claimDirectWrite(domain.novelId, target.normalizedRel, messages.chapterPatchDraftInFlight)
  if (!claim.ok) return { ok: false, reason: claim.reason }
  try {
    // 不限区间数：去味逐句改写常一次要改十几处，段数闸门只会把模型逼成多轮
    // （区间互不相交与逐段完整性仍逐条校验，见 applyLinePatches）
    if (patches.length === 0) {
      return { ok: false, reason: messages.chapterPatchEmpty }
    }
    let original: string
    try {
      original = await readFile(target.absPath, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: messages.chapterPatchNothing }
      throw error
    }
    if (original.trim() === '') return { ok: false, reason: messages.chapterPatchNothing }
    if (options.baseline === null) return { ok: false, reason: messages.writeTargetNotObserved }
    if (typeof options.baseline === 'string' && options.baseline !== original) {
      return { ok: false, reason: messages.writeConflictDetected }
    }
    const applied = applyLinePatches(original, patches)
    if ('error' in applied) return { ok: false, reason: applied.error }
    const prepared = prepareBodyText(target.normalizedRel, applied.content)
    if (!prepared.ok) {
      return { ok: false, reason: messages.chapterPatchBlocked.replace('{issues}', () => prepared.findings.map(textIntegrityMessage).join('；')) }
    }
    // CAS：行区间补丁依赖读取时的行号，文件在读取之后被外部改动则行号已失效，宁可拒绝也不能错位改写
    const { getVersionRepository } = await loadVersionRepository()
    let summary: FileChangeSummary | undefined
    let historyWarning: string | undefined
    try {
      summary = await getVersionRepository(domain.cwd, domain.novelId).write({
        filePath: target.normalizedRel,
        content: prepared.content,
        expectedContent: original,
        source: 'ai',
        agentId: options.agentId,
        taskId: options.taskId,
        operation: 'replace',
      })
    } catch (error) {
      const partial = historyFailureOf(error, {
        filePath: target.normalizedRel,
        before: original,
        after: prepared.content,
        taskId: options.taskId,
      })
      if (!partial) throw error
      summary = partial.fileChange
      historyWarning = partial.message
    }
    const words = countWords(prepared.content)
    writeLog('info', 'agent', `[chapter-draft] patched file=${target.normalizedRel} ranges=${applied.patched} words=${words} novel=${domain.novelId} history=${historyWarning ? 'failed' : 'ok'}`)
    return {
      ok: true,
      filePath: target.normalizedRel,
      patched: applied.patched,
      words,
      addedLines: summary?.addedLines ?? 0,
      removedLines: summary?.removedLines ?? 0,
      ...(historyWarning ? { historyWarning } : {}),
      ...(summary ? { fileChange: summary } : {}),
      content: prepared.content,
      operation: 'replace',
    }
  } finally {
    releaseDirectWrite(domain.novelId, target.normalizedRel)
  }
}

/**
 * 行区间补丁求值（纯函数）：区间必须落在自然段行上、互不相交、替换文本过完整性闸门。
 * 段落行判定复用正文体检的切分（splitBodyParagraphs 是正文分段的单一真源），
 * 故补丁行号与 inspect_body / 工作流判定给出的缺陷行号始终同一口径。
 */
function applyLinePatches(
  original: string,
  patches: readonly ChapterPatchRange[],
): { ok: true; content: string; patched: number } | { error: string } {
  const messages = C().uiMessages
  const lines = original.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const paragraphLines = new Set(splitBodyParagraphs(original).paragraphs.map(paragraph => paragraph.line))
  const out: string[] = []
  let cursor = 0
  let previous = { startLine: 0, endLine: 0 }
  const ordered = [...patches].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine)
  for (const patch of ordered) {
    const range = `${patch.startLine}-${patch.endLine}`
    const invalid =
      !Number.isInteger(patch.startLine)
      || !Number.isInteger(patch.endLine)
      || patch.startLine < 1
      || patch.endLine < patch.startLine
      || patch.endLine > lines.length
    if (invalid) {
      return { error: messages.chapterPatchRangeInvalid.replace('{range}', () => range).replace('{reason}', '行号必须是 1 起的整数闭区间，且不超过文件行数') }
    }
    if (patch.text.trim() === '') {
      return { error: messages.chapterPatchRangeInvalid.replace('{range}', () => range).replace('{reason}', '替换文本为空') }
    }
    const findings = inspectText(patch.text)
    if (findings.length > 0) {
      return { error: messages.chapterPatchBlocked.replace('{issues}', () => findings.map(textIntegrityMessage).join('；')) }
    }
    for (let line = patch.startLine; line <= patch.endLine; line += 1) {
      if (!paragraphLines.has(line)) return { error: messages.chapterPatchNoParagraph }
    }
    if (patch.startLine <= previous.endLine) {
      return {
        error: replacePlaceholder(
          replacePlaceholder(
            replacePlaceholder(
              replacePlaceholder(messages.chapterPatchOverlap, '{a}', String(previous.startLine)),
              '{b}', String(previous.endLine),
            ),
            '{c}', String(patch.startLine),
          ),
          '{d}', String(patch.endLine),
        ),
      }
    }
    out.push(...lines.slice(cursor, patch.startLine - 1), ...patch.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n'))
    cursor = patch.endLine
    previous = { startLine: patch.startLine, endLine: patch.endLine }
  }
  out.push(...lines.slice(cursor))
  return { ok: true, content: out.join('\n'), patched: ordered.length }
}

function discardDraft(draftId: string): void {
  const draft = drafts.get(draftId)
  if (!draft) return
  drafts.delete(draftId)
  const key = targetKey(draft.writeDomain.novelId, draft.filePath)
  if (byTarget.get(key) === draft) byTarget.delete(key)
}

/** 装配草稿：标题行 + 全部已受理段落 → 合规正文文本 */
function assembleDraft(draft: ChapterDraft): { ok: true; content: string } | { ok: false; reason: string } {
  const raw = [draft.title ?? '', ...draft.blocks].join('\n')
  const prepared = prepareBodyText(draft.filePath, raw)
  if (!prepared.ok) return { ok: false, reason: prepared.findings.map(textIntegrityMessage).join('；') }
  if (prepared.content.trim() === '') return { ok: false, reason: C().uiMessages.chapterDraftEmpty }
  return { ok: true, content: prepared.content }
}

/** 任务终态收口：丢弃该任务名下的全部在途草稿（任务中止/失败后不留悬空暂存态）。
 *  按任务归属收口而不是按小说：对话任务与工作流单元可并发同行，按小说清会误删他方在途草稿。 */
export function discardDraftsForTask(taskId: string): void {
  for (const [id, draft] of [...drafts]) {
    if (draft.owner.ownerTaskId !== taskId) continue
    // 提交在途：此刻删表会让直写车道在落盘途中穿透同一目标；记下待弃，收口时由 commit 自行丢弃
    if (draft.committing) {
      draft.doomed = true
      continue
    }
    discardDraft(id)
  }
}

/** 草稿只读快照（诊断与渲染层回执用；不暴露可变引用） */
export function chapterDraftSnapshot(draftId: string): { id: string; filePath: string; blockCount: number; title: string | null; hardStopped: boolean; committing: boolean } | null {
  const draft = drafts.get(draftId)
  if (!draft) return null
  return {
    id: draft.id,
    filePath: draft.filePath,
    blockCount: draft.blocks.length + (draft.title === null ? 0 : 1),
    title: draft.title,
    hardStopped: draft.hardStopped,
    committing: draft.committing,
  }
}

/** 草稿的写权限校验目标：commit 车道需按草稿自身写入域与正文路径过写执法链，
 *  故按 validatePath 的归一目标形状暴露（{ cwd, normalizedRel }）。草稿不存在时返回 null。
 *  消费方须用返回的 cwd 作为审计根重新围栏（canonicalRel 在提交时刻现算），
 *  否则写执法与写入对象不在同一坐标系。 */
export function chapterDraftWriteTarget(draftId: string): { novelId: string; cwd: string; normalizedRel: string } | null {
  const draft = drafts.get(draftId)
  return draft ? { novelId: draft.writeDomain.novelId, cwd: draft.writeDomain.cwd, normalizedRel: draft.filePath } : null
}