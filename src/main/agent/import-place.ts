// 搬运层（单一真源）：搬运计划 → 正文 / 设计层的逐字落盘 + 回读校验。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
//
// 为什么「模型裁决 + 程序搬运」：章节正文与原稿设计稿动辄数万字，模型逐字复述既慢又必然走形
//（改写、补写、漏段都是镀金）。因此模型只产出**归属与行号引用**（哪一章、哪一段、落到哪个文件），
// 内容一律由本模块从文本投影按行区间取原文，经落盘闸门装配后回读比对——
// 装配前先与落盘车道同一装配器求「磁盘应有什么」，回读逐字相等才收该条，绝不把「大概意思」
// 写进作品，也不允许源区间里任何一段因首行（标题行）处置而静默消失。
//
// 三条硬不变式：
//   ① 源只认台账登记的文本投影（计划里的路径不在台账即拒收，不给越权读取留口子）；
//   ② 正文经 writeAgentFile 落盘（版本快照 + 正文装配闸门同车道），设计稿只允许落在设计 / 规划目录；
//   ③ 逐条回读校验，内容差异记为失败并如实回报，不静默落盘。

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { splitLines, sliceByLineRange, type LineSpan } from '../../shared/import-text.js'
import { isSafePathSegment, isSafeRelativePath } from '../../shared/rel-path.js'
import { importChapterFileStem, deriveUniqueStem } from '../../shared/import-naming.js'
import { splitChapterFileName } from '../../shared/chapter-title.js'
import { isTitleLine, titleTextOf } from '../../shared/import-structure.js'
import { prepareBodyText } from '../../shared/body-format.js'
import { textIntegrityMessage } from '../../shared/text-integrity.js'
import { readManifest, type ImportManifest } from './import-collect.js'
import { sha256Hex } from '../fs/content-hash.js'
import { writeAgentFile } from './agent-write.js'
import { loadVersionRepository } from './version-repository-loader.js'
import { updateNovelMeta, validateNovelDisplayName } from '../fs/novel-ops.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
/** 搬运计划（模型产出，落 `资料库/导入原稿/搬运计划.json`） */
export interface ImportPlan {
  version: number
  /** 识别出的书名（写入小说记录；缺省即保留匿名占位名） */
  title?: string
  chapters: ImportPlanChapter[]
  design: ImportPlanDesign[]
  notes?: string
}

interface ImportPlanChapter {
  /** 章号（1 基，同书内唯一；缺省按数组序推导） */
  index?: number
  /** 章节标题（文件名标题段与正文第 1 行标题都由它派生） */
  title: string
  /** 所属卷名（缺省根卷；给 null 同缺省） */
  volume?: string | null
  /** 文本投影相对路径（取值域 = 候选表 text 字段） */
  source?: string
  /** 章起始行（1 基闭区间；与 startCandidate 二选一） */
  startLine?: number
  /** 章结束行（1 基闭区间） */
  endLine?: number
  /** 章起始候选 id（候选表 id，程序据此取 source 与行号） */
  startCandidate?: string
}

interface ImportPlanDesign {
  /** 目标相对路径（小说相对 posix；限设计 / 规划目录） */
  target: string
  /** 源文本投影相对路径 */
  source: string
  startLine: number
  endLine: number
}

interface PlacedChapter {
  index: number
  bodyPath: string
  source: string
  startLine: number
  endLine: number
  sha256: string
  bytes: number
}

interface PlacedDesign {
  target: string
  source: string
  startLine: number
  endLine: number
  sha256: string
}

export interface PlaceOutcome {
  /** 书名已回写 */
  titleApplied: string | null
  chapters: PlacedChapter[]
  /** 搬运失败的章（逐条带原因，章号留洞不重排） */
  failed: Array<{ index: number; reason: string }>
  design: PlacedDesign[]
  /** 章号空洞（成功章号序列不连续处） */
  holes: number[]
  /** 计划里的非法条目（字段缺失 / 越权路径 / 源不在台账） */
  rejections: string[]
}

/** 计划读取与解析（非法即整体拒收：计划是模型裁决的载体，格式错误没有「部分可用」语义）。
 *  planRel 缺省即出厂计划路径；工具契约允许模型自报路径时按给定路径读——此前固定读默认路径，
 *  模型按描述写到别处会被静默忽略（读到旧计划，回执却回显用户传的路径，极具误导性）。 */
export async function readImportPlan(novelPath: string, planRel?: string): Promise<ImportPlan | null> {
  const config = C().novelImport
  if (planRel !== undefined && !isSafeRelativePath(planRel)) return null
  const rel = planRel ?? [C().dirNames.material, config.sourceDir, config.planFile].join('/')
  const path = join(novelPath, ...rel.split('/'))
  const raw = await readFile(path, 'utf-8').catch(() => null)
  if (raw === null) return null
  const parsed = parseImportPlan(raw)
  return parsed
}

/** 计划解析（纯函数）：形态非法返回 null。 */
export function parseImportPlan(raw: string): ImportPlan | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const chapters = normalizeChapters(record.chapters)
  const design = normalizeDesign(record.design)
  if (chapters === null || design === null) return null
  const planTitle = typeof record.title === 'string' ? cleanLabel(record.title) : ''
  const title = planTitle || undefined
  const notes = typeof record.notes === 'string' ? record.notes : undefined
  return {
    version: typeof record.version === 'number' ? record.version : 1,
    ...(title ? { title } : {}),
    chapters,
    design,
    ...(notes ? { notes } : {}),
  }
}

/** 标题 / 卷名归一：换行与连续空白折成单空格——二者分别进入标题行与目录名，
 *  带换行的标题会破坏「第 1 行是标题」的文件文法，带路径分隔符的卷名由单级段守卫拒收。 */
function cleanLabel(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 搬运计划章号上限：章号用于文件排序与 1..max 连续性核对，无限值会让一次
 *  合法整数校验通过后按 1..max 线性展开（10 亿章 = 主进程卡死/数 GB 数组）。
 *  十万章远超任何真实作品，超出即视为计划非法。 */
export const IMPORT_CHAPTER_INDEX_LIMIT = 100_000

function normalizeChapters(value: unknown): ImportPlanChapter[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const out: ImportPlanChapter[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    const title = typeof entry.title === 'string' ? cleanLabel(entry.title) : ''
    if (!title) return null
    const index = typeof entry.index === 'number' && Number.isSafeInteger(entry.index) && entry.index > 0 && entry.index <= IMPORT_CHAPTER_INDEX_LIMIT
      ? entry.index
      : undefined
    // 章号超上限是计划级错误（后续按 1..max 展开会卡死主进程），不是可忽略的单条坏字段
    if (typeof entry.index === 'number' && entry.index > IMPORT_CHAPTER_INDEX_LIMIT) return null
    const volume = typeof entry.volume === 'string' ? cleanLabel(entry.volume) || null : null
    const source = typeof entry.source === 'string' && entry.source.trim() ? entry.source.trim() : undefined
    const startLine = typeof entry.startLine === 'number' && Number.isSafeInteger(entry.startLine) && entry.startLine > 0 ? entry.startLine : undefined
    const endLine = typeof entry.endLine === 'number' && Number.isSafeInteger(entry.endLine) && entry.endLine > 0 ? entry.endLine : undefined
    const startCandidate = typeof entry.startCandidate === 'string' && entry.startCandidate.trim() ? entry.startCandidate.trim() : undefined
    out.push({
      ...(index !== undefined ? { index } : {}),
      title,
      ...(volume !== null ? { volume } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(startCandidate !== undefined ? { startCandidate } : {}),
    })
  }
  return out
}

function normalizeDesign(value: unknown): ImportPlanDesign[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const out: ImportPlanDesign[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    const target = typeof entry.target === 'string' ? entry.target.trim() : ''
    const source = typeof entry.source === 'string' ? entry.source.trim() : ''
    const startLine = typeof entry.startLine === 'number' ? entry.startLine : 0
    const endLine = typeof entry.endLine === 'number' ? entry.endLine : 0
    if (!target || !source) return null
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) return null
    out.push({ target, source, startLine, endLine })
  }
  return out
}

/** 章节正文相对路径（卷级结构体现为子目录）。 */
export function chapterBodyPath(volume: string | null, stem: string): string {
  const dir = C().dirNames.mainText
  return volume ? `${dir}/${volume}/${stem}${C().dirNames.bodyFileExt}` : `${dir}/${stem}${C().dirNames.bodyFileExt}`
}

/** 设计 / 规划目录前缀白名单（搬运计划的 target 只允许落在这些目录下） */
function allowedDesignPrefixes(): string[] {
  const dirs = C().dirNames
  return [`${dirs.design}/`, `${dirs.mainOutline}/`, `${dirs.volumeOutline}/`, `${dirs.chapterOutline}/`]
}

/** 内容归一（与正文装配闸门同口径的等价类：CRLF→LF、去 BOM、去行首尾空白、丢空行） */
function normalizedContentLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/﻿/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
}

/**
 * 源区间首行是否承担本章标题（因而不再作为正文段落）：
 * - 经候选命中起始行：候选按定义就是标题行，恒是；
 * - 首行属于强标题族（第N章 / 装饰形 / 编号形 / 卷头…）：是；
 * - 首行文本与落盘文件名的标题段同文：是（覆盖 bare-short 候选，如裸写的「起风」）。
 * 判否时首行是正文——调用方必须保留它，用计划标题合成装配器要消费的那一行。
 */
function firstLineIsHeading(first: string, effectiveTitle: string, candidateKind: string | undefined): boolean {
  if (candidateKind !== undefined) return true
  if (isTitleLine(first)) return true
  const comparable = (value: string): string => titleTextOf(value).replace(/\s+/g, '')
  return comparable(first) === comparable(effectiveTitle)
}

/** 章号空洞（成功章号序列须自 1 起连续；留洞不重排，与 import_finish 的 1..max 核对同口径） */
export function findHoles(indexes: readonly number[]): number[] {
  const sorted = [...indexes].sort((a, b) => a - b)
  const holes: number[] = []
  if (sorted.length === 0) return holes
  for (let missing = 1; missing < sorted[0]; missing += 1) holes.push(missing)
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] !== sorted[i - 1] + 1) {
      for (let missing = sorted[i - 1] + 1; missing < sorted[i]; missing += 1) holes.push(missing)
    }
  }
  return holes
}

export interface PlaceInput {
  /** 小说目录绝对路径 */
  novelPath: string
  /** 小说 id（记录目录名；写入车道与书名回写用） */
  novelId: string
  plan: ImportPlan
  /** 候选表（startCandidate 解析用；缺省则不允许用候选 id）。kind = 候选标题族，
   *  起始行经候选命中时该行按标题行处置（不进入正文段落）。 */
  candidates?: { files: Array<{ text: string; candidates: Array<{ id: string; line: number; kind?: string }> }> } | null
  agentId: string
  taskId: string
  signal?: AbortSignal
  /** 是否写入版本历史（缺省 true；外部驱动模式传 false——外部写入不记版本） */
  recordVersion?: boolean
}

/**
 * 按计划搬运：正文逐字落盘 + 设计稿逐字落盘 + 书名回写 + 搬运校验台账。
 * 任何一条失败都只影响该条（失败清单如实回报），不阻断其余条目。
 */
export async function placeImportPlan(input: PlaceInput): Promise<PlaceOutcome> {
  const config = C().novelImport
  const outcome: PlaceOutcome = { titleApplied: null, chapters: [], failed: [], design: [], holes: [], rejections: [] }
  const manifest = await readManifest(input.novelPath)
  if (!manifest) throw new Error('搬运失败：未找到置备台账（先完成置备再搬运）')
  // 上一次成功搬运的台账：重跑时只有「磁盘内容仍等于上次搬运结果」的目标才允许覆盖。
  // 用户已在未完成的书里改过正文/设计稿时，绝不能拿原稿再盖一遍（版本历史可回滚，但不该静默覆盖）。
  const priorLedgerPath = join(input.novelPath, C().dirNames.material, config.sourceDir, config.checksumFile)
  const priorLedger = await readFile(priorLedgerPath, 'utf-8')
    .then(raw => JSON.parse(raw) as {
      chapters?: Array<{ index?: unknown; bodyPath?: unknown; sha256?: unknown }>
      design?: Array<{ target?: unknown; sha256?: unknown }>
    })
    .catch(() => null)
  const priorPlaced = new Map<string, string>()
  const priorChapterPathByIndex = new Map<number, string>()
  for (const entry of priorLedger?.chapters ?? []) {
    if (typeof entry?.bodyPath === 'string' && typeof entry.sha256 === 'string') priorPlaced.set(entry.bodyPath, entry.sha256)
    if (typeof entry?.index === 'number' && typeof entry.bodyPath === 'string') priorChapterPathByIndex.set(entry.index, entry.bodyPath)
  }
  for (const entry of priorLedger?.design ?? []) {
    if (typeof entry?.target === 'string' && typeof entry.sha256 === 'string') priorPlaced.set(entry.target, entry.sha256)
  }
  const textBuffers = await loadTextBuffers(input.novelPath, manifest)
  const spanCache = new Map<string, LineSpan[]>()
  const spanOf = (relPath: string, buffer: Buffer): LineSpan[] => {
    let spans = spanCache.get(relPath)
    if (!spans) {
      spans = splitLines(buffer)
      spanCache.set(relPath, spans)
    }
    return spans
  }
  const usedStems = new Set<string>()
  // 章号唯一性必须在写盘前裁决：重号会让两章争同一目录寻址（版本历史、续写推导都按章号定位），
  // 缺省章号严格按数组序推导（第 i 条 → i+1），显式 index 与之冲突即如实拒收该条
  const claimedIndexes = new Set<number>()

  for (const [position, item] of input.plan.chapters.entries()) {
    if (input.signal?.aborted) throw new Error('导入已中止')
    const index = item.index ?? position + 1
    if (claimedIndexes.has(index)) {
      outcome.failed.push({
        index,
        reason: item.index === undefined
          ? `章号与其它条目冲突: ${index}（显式 index 占用了该数组位置的推导章号；请统一显式给出全部章号或全部省略）`
          : `章号重复: ${index}（同一计划内章号必须唯一）`,
      })
      continue
    }
    claimedIndexes.add(index)
    const resolved = resolveChapterRange(item, input.candidates)
    if ('error' in resolved) {
      outcome.failed.push({ index, reason: resolved.error })
      continue
    }
    const { source, startLine, endLine, candidateKind } = resolved
    const buffer = textBuffers.get(source)
    if (!buffer) {
      outcome.failed.push({ index, reason: `源文本不在置备台账内: ${source}` })
      continue
    }
    const spans = spanOf(source, buffer)
    if (startLine > endLine || endLine > spans.length) {
      outcome.failed.push({ index, reason: `行区间非法: ${startLine}-${endLine}（该文件共 ${spans.length} 行）` })
      continue
    }
    const rawSlice = sliceByLineRange(buffer, spans, startLine, endLine)
    // 「区间里只有空行」是模型给错计划（多半是裸短行候选误判），按失败回报而不是落一个空章
    const sourceLines = normalizedContentLines(rawSlice.toString('utf8'))
    if (sourceLines.length === 0) {
      outcome.failed.push({ index, reason: '行区间内容为空（该区间没有可搬运的正文）' })
      continue
    }
    const volume = item.volume ?? null
    // 卷名直接参与路径拼装且只应占一层（`正文/<卷名>/`）：含分隔符会静默多出目录层级，
    // 与卷纲同名推导、卷枚举口径失配，故在派生文件名与任何读盘之前按单级段拒收
    if (volume !== null && !isSafePathSegment(volume)) {
      outcome.failed.push({
        index,
        reason: `卷名非法（必须是单级目录名：不得包含路径分隔符、Windows 保留字符或保留设备名，不得以点或空格结尾）: ${volume}`,
      })
      continue
    }
    const stem = deriveUniqueStem(importChapterFileStem(index - 1, item.title), usedStems)
    const bodyPath = chapterBodyPath(volume, stem)
    // 同一章号的旧落盘路径与本次不同（标题/卷名改了）：直接写新文件会留下两份同章号正文，
    // 后续续写与版本历史都会指向错文件。拒绝该条并要求先移走旧文件，避免静默制造重复章。
    const priorPath = priorChapterPathByIndex.get(index)
    if (priorPath !== undefined && priorPath !== bodyPath) {
      outcome.failed.push({
        index,
        reason: `该章上次落盘为 ${priorPath}，本次标题/卷名变化会留下重复章号；请先移走旧文件或保持原标题`,
      })
      continue
    }
    // 计划是不可信输入，目录常量也允许工作空间覆盖：拼出的整条目标路径再过一次全路径守卫
    if (!isSafeRelativePath(bodyPath)) {
      outcome.failed.push({ index, reason: `章节目标路径非法: ${bodyPath}` })
      continue
    }
    // 首行承担标题时由装配器消费（标题真源是文件名，该行不落盘）；首行是正文时必须保留——
    // 用计划标题合成装配器要消费的那一行，源区间从第一段起一段不丢
    const effectiveTitle = splitChapterFileName(stem).title
    const paragraphs = firstLineIsHeading(sourceLines[0], effectiveTitle, candidateKind)
      ? sourceLines.slice(1)
      : sourceLines
    const content = [item.title, ...paragraphs].join('\n')
    // 先过一遍与落盘车道同一个装配器：拿到「磁盘上应当是什么」的确定答案，
    // 同时把完整性拒收提前到写盘之前（不再依赖写后撤回兜底）
    const prepared = prepareBodyText(bodyPath, content)
    if (!prepared.ok) {
      outcome.failed.push({ index, reason: `内容被完整性闸门拒收（该章未落盘）: ${prepared.findings.map(textIntegrityMessage).join('；')}` })
      continue
    }
    // 写入前先留一份既有内容：拒收时要恢复到写入前，而不是删掉用户本就有的正文
    const previousContent = await readContentBeforeWrite(input.novelPath, bodyPath)
    if (previousContent === undefined) {
      outcome.failed.push({ index, reason: '目标章节的当前状态读取失败，为避免覆盖已中止该章' })
      continue
    }
    // 重跑只允许覆盖「上次导入落盘、且其后未被修改」的同一目标；用户改过的章节拒绝覆盖
    if (previousContent !== null && priorPlaced.get(bodyPath) !== sha256Hex(previousContent)) {
      // 上次搬运中途退出（写盘成功、台账尚未落盘）后的重跑：磁盘内容恰好等于本计划将写入的内容，
      // 说明这一章已经搬过，补记成功继续，而不是把用户永久卡在「目标章节已存在」的死局
      if (!priorPlaced.has(bodyPath) && previousContent === prepared.content) {
        outcome.chapters.push({
          index,
          bodyPath,
          source,
          startLine,
          endLine,
          sha256: sha256Hex(previousContent),
          bytes: Buffer.byteLength(previousContent, 'utf8'),
        })
        continue
      }
      outcome.failed.push({
        index,
        reason: priorPlaced.has(bodyPath)
          ? '该章在导入后被修改过，拒绝用原稿覆盖（如需重搬先还原该文件，或改用其它章名）'
          : '目标章节已存在且不是本次导入落盘的内容，拒绝覆盖（换章名或先移走该文件）',
      })
      continue
    }
    let written: Awaited<ReturnType<typeof writeAgentFile>>
    try {
      written = await writeAgentFile({
        cwd: input.novelPath,
        novelId: input.novelId,
        relPath: bodyPath,
        content,
        agentId: input.agentId,
        taskId: input.taskId,
        // 到写入前一刻仍是这份磁盘内容才写：检查与落盘之间的外部修改同样被挡下
        baseline: previousContent,
        ...(input.recordVersion === false ? { skipVersion: true } : {}),
      })
    } catch (error) {
      outcome.failed.push({ index, reason: `落盘失败: ${describeError(error)}` })
      continue
    }
    // 回读校验：落盘车道对正文的唯一变换就是 prepareBodyText，磁盘内容必须与它的产物逐字相等。
    // 不存在「跳过首行」的比对口子——那会让首段随标题一起被吞掉却仍判通过。
    const writtenContent = await readFile(join(input.novelPath, ...bodyPath.split('/')), 'utf-8').catch(() => null)
    if (writtenContent === null) {
      // 拒收即撤回：留着半成品会让重跑撞上「文件已存在」，done 核对也永远收不了口
      await rollbackPlacedFile(input, bodyPath, previousContent, written)
      outcome.failed.push({ index, reason: '落盘后回读失败（已撤回该章）' })
      continue
    }
    if (writtenContent !== prepared.content) {
      await rollbackPlacedFile(input, bodyPath, previousContent, written)
      outcome.failed.push({ index, reason: '回读内容与装配结果不一致（已撤回该章）' })
      continue
    }
    outcome.chapters.push({
      index,
      bodyPath,
      source,
      startLine,
      endLine,
      sha256: sha256Hex(writtenContent),
      bytes: Buffer.byteLength(writtenContent, 'utf8'),
    })
  }

  const prefixes = allowedDesignPrefixes()
  // 同一目标只允许成功搬运一次：两条都写会静默覆盖前者，而回执里两条都显示成功，
  // 模型与用户都看不出设计层丢了一段。键大小写不敏感（Win/mac 文件系统同名的
  // 大小写变体落同一个文件），与 EntryNameLedger / isExcludedRelative 同口径。
  // 只在写入成功后登记：首条因源/区间非法被拒时，同目标的后一条仍可正常搬运。
  const placedDesignTargets = new Set<string>()
  for (const item of input.plan.design) {
    if (input.signal?.aborted) throw new Error('导入已中止')
    if (!isSafeRelativePath(item.target) || !prefixes.some(prefix => item.target.startsWith(prefix))) {
      outcome.rejections.push(`设计稿目标越权（只允许设计 / 规划目录）: ${item.target}`)
      continue
    }
    const targetKey = item.target.toLowerCase()
    if (placedDesignTargets.has(targetKey)) {
      outcome.rejections.push(`设计稿目标重复（同一目标只搬运一次，后一条未写入）: ${item.target}`)
      continue
    }
    const buffer = textBuffers.get(item.source)
    if (!buffer) {
      outcome.rejections.push(`设计稿源不在置备台账内: ${item.source}`)
      continue
    }
    const spans = spanOf(item.source, buffer)
    if (item.endLine > spans.length) {
      outcome.rejections.push(`设计稿行区间越界: ${item.source} ${item.startLine}-${item.endLine}`)
      continue
    }
    const rawSlice = sliceByLineRange(buffer, spans, item.startLine, item.endLine)
    // 与正文同口径：区间里只有空行即无可搬运内容（写一份空文档进设计层是净损失）
    if (normalizedContentLines(rawSlice.toString('utf8')).length === 0) {
      outcome.rejections.push(`设计稿行区间内容为空: ${item.source} ${item.startLine}-${item.endLine}`)
      continue
    }
    const text = rawSlice.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const previousDesign = await readContentBeforeWrite(input.novelPath, item.target)
    if (previousDesign === undefined) {
      outcome.rejections.push(`设计稿当前状态读取失败，为避免覆盖已跳过: ${item.target}`)
      continue
    }
    if (previousDesign !== null && priorPlaced.get(item.target) !== sha256Hex(previousDesign)) {
      outcome.rejections.push(priorPlaced.has(item.target)
        ? `设计稿在导入后被修改过，拒绝用原稿覆盖: ${item.target}`
        : `设计稿目标已存在且不是本次导入落盘的内容，拒绝覆盖: ${item.target}`)
      continue
    }
    try {
      await writeAgentFile({
        cwd: input.novelPath,
        novelId: input.novelId,
        relPath: item.target,
        content: text,
        agentId: input.agentId,
        taskId: input.taskId,
        baseline: previousDesign,
        ...(input.recordVersion === false ? { skipVersion: true } : {}),
      })
    } catch (error) {
      outcome.rejections.push(`设计稿落盘失败: ${item.target}（${describeError(error)}）`)
      continue
    }
    outcome.design.push({
      target: item.target,
      source: item.source,
      startLine: item.startLine,
      endLine: item.endLine,
      sha256: sha256Hex(text),
    })
    placedDesignTargets.add(targetKey)
  }

  outcome.holes = findHoles(outcome.chapters.map(item => item.index))

  if (input.plan.title) {
    const applied = await applyNovelTitle(input.novelId, input.plan.title)
    outcome.titleApplied = applied
  }

  const checksumPath = join(input.novelPath, C().dirNames.material, config.sourceDir, config.checksumFile)
  // 台账是 import_finish 的唯一闸门：半截写入会被判定「台账损坏」并逼用户整轮回炉，必须原子落盘
  await writeTextAtomically(
    checksumPath,
    `${JSON.stringify({ version: 1, chapters: outcome.chapters, design: outcome.design, failed: outcome.failed, holes: outcome.holes, rejections: outcome.rejections }, null, 2)}\n`,
  )

  writeLog(
    'info',
    'main',
    `[import-place] 搬运完成 章=${outcome.chapters.length} 失败=${outcome.failed.length} 设计稿=${outcome.design.length} 越权拒收=${outcome.rejections.length} 空洞=${outcome.holes.length} 书名=${outcome.titleApplied ?? '(未改)'}`,
  )
  return outcome
}

/** 撤回一条已落盘但校验未过的章节：恢复到**写入前**的磁盘状态，而不是无脑删文件。
 *  拒收的语义是「这一章没搬」，但搬运前就存在的正文（重跑旧计划 / 用户已有章节）不能被连带毁掉：
 *  此前不存在 → 删除；此前有内容 → 原样恢复。
 *  版本车道已提交的坏版本必须同时回滚（否则版本 HEAD 指向磁盘上已不存在的「新正文」）：
 *  优先用版本仓库回滚该次写入，保留精确原文并留下回滚节点；版本回滚不可用时才退为直接恢复。
 *  撤回失败同样只记日志——调用方要看到的是真正的校验失败原因，不是清理动作的副作用。 */
async function rollbackPlacedFile(
  input: PlaceInput,
  relPath: string,
  previous: string | null,
  written: { fileChange?: { versionId?: string } } | undefined,
): Promise<void> {
  const versionId = written?.fileChange?.versionId
  if (previous !== null && input.recordVersion !== false && versionId) {
    try {
      const { getVersionRepository } = await loadVersionRepository()
      const restored = await getVersionRepository(input.novelPath, input.novelId).rollbackVersion(versionId, true)
      if (restored.success) return
      writeLog('warn', 'main', `[import-place] 拒收章节版本回滚未生效 path=${relPath} reason=${restored.reason}`)
    } catch (error) {
      writeLog('warn', 'main', `[import-place] 拒收章节版本回滚失败 path=${relPath}: ${describeError(error)}`)
    }
  }
  const abs = join(input.novelPath, ...relPath.split('/'))
  try {
    if (previous === null) await rm(abs, { force: true })
    else await writeFile(abs, previous, 'utf-8')
  } catch (error) {
    writeLog('warn', 'main', `[import-place] 拒收章节撤回失败 path=${relPath}: ${describeError(error)}`)
  }
}

/** 写入前读取目标文件已有内容：null = 此前不存在；undefined = 读取出错（状态判定不了）。
 *  撤回判定的唯一输入，读不出就如实说「不知道」，绝不猜。 */
async function readContentBeforeWrite(novelPath: string, relPath: string): Promise<string | null | undefined> {
  try {
    return await readFile(join(novelPath, ...relPath.split('/')), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return undefined
  }
}

/** 章行区间解析（startCandidate → source + 行号；与显式 source/startLine 二选一） */
function resolveChapterRange(
  item: ImportPlanChapter,
  candidates: PlaceInput['candidates'],
): { source: string; startLine: number; endLine: number; candidateKind?: string } | { error: string } {
  let source = item.source
  let startLine = item.startLine
  let candidateKind: string | undefined
  if (item.startCandidate) {
    if (!candidates) return { error: '未提供候选表，无法解析候选 id' }
    let hit: { line: number; kind?: string } | undefined
    for (const file of candidates.files) {
      hit = file.candidates.find(candidate => candidate.id === item.startCandidate)
      if (hit) {
        source = file.text
        startLine = hit.line
        candidateKind = hit.kind
        break
      }
    }
    // 给了 startCandidate 就必须命中：静默退回 startLine 会让整章从另一个位置起搬，
    // 正文错位且回执上完全看不出来
    if (!hit) return { error: `候选 id 不在候选表内: ${item.startCandidate}` }
  }
  if (!source) return { error: '缺少源文本路径（source 或 startCandidate 二选一）' }
  if (startLine === undefined) return { error: '缺少章起始行（startLine 或 startCandidate 二选一）' }
  if (item.endLine === undefined) return { error: '缺少章结束行 endLine' }
  return { source, startLine, endLine: item.endLine, ...(candidateKind !== undefined ? { candidateKind } : {}) }
}

/** 台账登记的文本投影 → 字节视图（不在台账内的路径读不到：计划的 source 只认这里） */
async function loadTextBuffers(
  novelPath: string,
  manifest: ImportManifest,
): Promise<Map<string, Buffer>> {
  const config = C().novelImport
  const textRoot = join(novelPath, C().dirNames.material, config.sourceDir, config.textDir)
  const out = new Map<string, Buffer>()
  for (const entry of manifest.entries) {
    if (!entry.textPath || entry.duplicateOf !== null) continue
    if (!isSafeRelativePath(entry.textPath)) continue
    const bytes = await readFile(join(textRoot, entry.textPath)).catch(() => null)
    if (bytes) out.set(entry.textPath, bytes)
  }
  return out
}

/** 书名回写（校验非法即跳过并留痕，恒不抛错：书名落不了不该毁掉已搬运的正文） */
async function applyNovelTitle(novelId: string, title: string): Promise<string | null> {
  try {
    const validated = validateNovelDisplayName(title)
    const { getWorkspaceRoot, getAppConfigPath } = await import('../fs/workspace-init.js')
    const root = await getWorkspaceRoot()
    if (!root) return null
    await updateNovelMeta(root, novelId, { name: validated }, getAppConfigPath())
    writeLog('info', 'main', `[import-place] 书名回写 novel=${novelId} name=${validated}`)
    return validated
  } catch (error) {
    writeLog('warn', 'main', `[import-place] 书名回写失败（保留占位名）novel=${novelId} err=${describeError(error)}`)
    return null
  }
}

/** 置备目录绝对路径（novelPath → 资料库/导入原稿）。 */
export function importSourceDirAbs(novelPath: string): string {
  return join(novelPath, C().dirNames.material, C().novelImport.sourceDir)
}