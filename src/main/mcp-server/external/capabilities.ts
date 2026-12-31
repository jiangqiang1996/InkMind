// 外部驱动模式工具集（无内置模型）：
// - 建书 / 列书 / 选书 / 路径布局 / 章节规划 / 格式规范 / 校验 / 字数与整书统计 / 文件发现 / 导入编排；
// - 技能包只读使用（list_skills / read_skill_file / run_skill_script）：停用技能不出列，
//   脚本只允许执行 skill.json 清单内声明的条目（复用技能脚本运行器的全部门闸）；
// - 不暴露 chat、工作流、版本历史、内置代理/插件与内容文件读写（本文件不提供 write_file/read_file）；
// - 全部工具 mutation: 'direct'：外部模式不需要软件内审批，也不建确认卡。
//
// 所有小说级工具都要求显式 novelId；缺省/不存在时返回结构化错误（external/context.ts）。
// 路径参数接受绝对路径；不做来源授权/工作空间围栏（用户已明确要求），只做存在性、
// 体积、格式与导入落点合法性检查。
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { lstat, readFile, readdir, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { C } from '../../../shared/app-config.js'
import { INKMIND_DIR } from '../../../shared/protocol.js'
import { pathIsWithin } from '../../fs/path-fence.js'
import { isInkmindPathSegment } from '../../fs/workspace-path-guard.js'
import { isSafePathSegment, isSafeRelativePath } from '../../../shared/rel-path.js'
import { skillDomainAllowedForWorkKind, type WorkKind, type SkillDomain } from '../../../shared/work-kind.js'
import { prepareBodyText, isBodyPath } from '../../../shared/body-format.js'
import { assembleChapterTitle, parseChapterNumber, splitChapterFileName } from '../../../shared/chapter-title.js'
import { countWords } from '../../../shared/word-count.js'
import { formatWordRange } from '../../../shared/writing-range.js'
import { checkScriptRanges, describeScriptRangeFailures, isScriptBodyPath, isScriptFileName, parseScript } from '../../../shared/script-format.js'
import { buildProjectWritingParamsToolResult, resolveChapterWordRange, resolveScriptRanges } from '../../settings/writing-params.js'
import { inspectText, textIntegrityMessage } from '../../../shared/text-integrity.js'
import { inspectBody, type BodyInspectMode, type FlavorLexicon } from '../../../shared/body-inspect.js'
import { bodyChapterEntry, planWritingContext } from '../../../shared/writing-context.js'
import { parseMindmap } from '../../../shared/mindmap-format.js'
import { parseTimeline } from '../../../shared/timeline-format.js'
import { parseCharacterGraph } from '../../../shared/character-graph-format.js'
import { readCharacterCard } from '../../../shared/character-card-format.js'
import { importChapterFileStem } from '../../../shared/import-naming.js'
import { chapterBodyPath } from '../../agent/import-place.js'
import { placeImportFromDisk } from '../../agent/import-ops.js'
import { assertActiveImport, finishImport, resolveImportSources, stageImport } from '../../agent/import-staging.js'
import { newMcpTaskId } from '../task-id.js'
import { listTextFiles, listOutlineEntryStems, listOutlineFiles } from '../../fs/dir-listing.js'
import { readCharacterGraph } from '../../fs/character-graph-store.js'
import { resolveFlavorLexicons, traditionalCharSet } from '../../skills/body-inspect-context.js'
import { writeLog } from '../../logger.js'
import { compareNaturalName } from '../../../shared/natural-sort.js'
import { describeError } from '../../../shared/error-text.js'
import { runSkillScript, SkillScriptBoundaryError } from '../../agent/skill-script-runner.js'
import { authorizeSkillScriptPath } from '../../agent/skill-script-access.js'
import { listSkillFiles, readSkillFileText, resolveSkillDir, resolveSkillEnableState, resolveSkillEnableStates } from '../../skills/skills-manager.js'
import type { ToolCapability } from '../../workspace-tools/capability-types.js'
import { createNovelRecord, listNovelOptions, requireWorkspace } from '../../workspace-tools/basic-ops.js'
import {
  novelLayout,
  resolveNovelContext,
  resolveNovelMatches,
  workspaceLayout,
  novelRelativePath,
  workspaceRoot,
  type NovelLayout,
} from './context.js'
import { formatSpec, formatSpecKinds, formatSpecPurposes, type FormatSpecKind, type FormatSpecPurpose } from './format-specs.js'
import { externalPromptNames, renderWorkflow } from './prompts.js'
import { ToolCallError } from '../schema.js'
import { externalAuthoringCapabilities } from '../../workspace-tools/authoring-capabilities.js'
import { workspaceFileCapabilities } from './workspace-ops.js'
import { configCapabilities } from './config-ops.js'
import { exportScriptOperation } from '../../workspace-tools/export-ops.js'

/** 外部模式统一的会话标识（只用于版本/任务字段，不落盘为“当前书”） */
const EXTERNAL_AGENT_ID = 'external-mcp'

function contextBlock(layout: NovelLayout): Record<string, unknown> {
  return {
    novelId: layout.novelId,
    novelPath: layout.novelPath,
    projectInstructionsPath: layout.projectInstructionsPath,
    globalInstructionsPath: layout.globalInstructionsPath,
    keepForNextCalls: true,
    note: '后续所有作品级工具与流程都必须带这个 novelId；用户切换作品时先调用 resolve_novel。',
  }
}

function requireAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  const path = value.trim()
  if (!isAbsolute(path)) throw new Error(`${label} 必须是绝对路径`)
  return path
}

async function readText(path: string, maxBytes: number): Promise<string> {
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`不是文件：${path}`)
  if (info.size > maxBytes) throw new Error(`文件过大（${info.size} 字节，上限 ${maxBytes} 字节）`)
  return readFile(path, 'utf-8')
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true).catch(() => false)
}

/** 绝对路径 → 正文相对路径（保留章号/标题装配所需的 `正文/...` 前缀） */
function bodyRelPathOf(path: string): string | null {
  const parts = path.replace(/\\/g, '/').split('/')
  const index = parts.lastIndexOf(C().dirNames.mainText)
  if (index < 0) return null
  const rel = parts.slice(index).join('/')
  return isBodyPath(rel) ? rel : null
}

/** 绝对路径 → 小说正文目录所属作品根（外部模式无会话 cwd，只能从 正文/ 段反推项目目录） */
function bodyProjectCwdOf(path: string): string | null {
  const parts = path.replace(/\\/g, '/').split('/')
  const index = parts.lastIndexOf(C().dirNames.mainText)
  if (index <= 0) return null
  return parts.slice(0, index).join('/')
}

/** 绝对路径 → 剧本正文相对路径与作品根（外部模式无会话 cwd，只能从 剧本/ 段反推项目目录） */
function scriptPathOf(path: string): { rel: string; cwd: string } | null {
  const parts = path.replace(/\\/g, '/').split('/')
  const index = parts.lastIndexOf(C().dirNames.screenplayBody)
  if (index <= 0) return null
  const fileName = parts[parts.length - 1] ?? ''
  if (!isScriptFileName(fileName)) return null
  const rel = parts.slice(index).join('/')
  if (!isScriptBodyPath(rel)) return null
  return { rel, cwd: parts.slice(0, index).join('/') }
}

/** 外部模式剧本区间：项目写作参数 > 00-剧本设定.md > 全局 > 出厂默认 */
async function externalScriptRanges(cwd: string) {
  return resolveScriptRanges(cwd)
}

/** 角色设计目录下的递归 .rel 查找（外部软件不传 graphPath 时用；有界、跳过链接） */
async function firstGraphFile(dir: string, depth = 0): Promise<string | null> {
  if (depth > C().characterGraph.maxCards) return null
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  const ext = C().outlineFormats.characterGraph.ext
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const abs = join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) return abs
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const found = await firstGraphFile(join(dir, entry.name), depth + 1)
    if (found) return found
  }
  return null
}

async function pathInfo(novelPath: string, relPath: string): Promise<{ absPath: string; exists: boolean }> {
  const absPath = join(novelPath, ...relPath.split('/'))
  return { absPath, exists: await exists(absPath) }
}

async function writingContext(novelPath: string, anchorRelPath: string): Promise<{
  plan: Awaited<ReturnType<typeof planWritingContext>>
  previousBody: { absPath: string; exists: boolean } | null
  nextBody: { absPath: string; exists: boolean } | null
}> {
  const dirs = C().dirNames
  // 大纲三目录走 listOutlineFiles（.md/.mind/.tl 同表）：与 GUI 会话与工作流单元的
  // 同一推导口径一致，.mind/.tl 章纲不得在外部车道被当成「缺章纲」
  const [bodyFiles, mainOutlineFiles, volumeOutlineFiles, volumeOutlineEntryNames, chapterOutlineFiles] = await Promise.all([
    listTextFiles(novelPath, dirs.mainText),
    listOutlineFiles(novelPath, dirs.mainOutline),
    listOutlineFiles(novelPath, dirs.volumeOutline),
    listOutlineEntryStems(novelPath, dirs.volumeOutline),
    listOutlineFiles(novelPath, dirs.chapterOutline),
  ])
  const plan = planWritingContext({
    anchorRelPath,
    bodyFiles,
    mainOutlineFiles,
    volumeOutlineFiles,
    volumeOutlineEntryNames,
    chapterOutlineFiles,
  })
  const neighborPaths = plan.items.find(item => item.kind === 'bodyNeighbors')?.paths ?? []
  const anchorNumber = plan.anchorNumber
  const neighbors = await Promise.all(neighborPaths.map(rel => pathInfo(novelPath, rel)))
  const before = neighbors.filter(item => {
    const number = parseChapterNumber(basename(item.absPath))
    return number !== null && anchorNumber !== null && number < anchorNumber
  })
  const after = neighbors.filter(item => {
    const number = parseChapterNumber(basename(item.absPath))
    return number !== null && anchorNumber !== null && number > anchorNumber
  })
  return {
    plan,
    previousBody: before[0] ?? null,
    nextBody: after[0] ?? null,
  }
}

// ── 工具实现 ────────────────────────────────────────────────────────────────

interface ChapterBodyValidation {
  bodyRel: string | null
  errors: string[]
  warnings: string[]
  format: Record<string, unknown> | null
  words: number | null
  wordsRange: { min: number; max: number; text: string } | null
}

/**
 * 章节正文体检核心：validate_file 的 chapter-body 分支与 check_body_text（写前体检）共用，
 * 与落盘闸门同一求值函数（prepareBodyText 装配对比 + inspectBody + 平台口径字数 + 写作参数区间）。
 */
async function validateChapterBody(
  path: string,
  content: string,
  options: { withExpectedContent: boolean },
): Promise<ChapterBodyValidation> {
  const result: ChapterBodyValidation = { bodyRel: bodyRelPathOf(path), errors: [], warnings: [], format: null, words: null, wordsRange: null }
  if (!result.bodyRel) {
    result.errors.push('文件不在正文目录下，无法按章节正文校验')
    return result
  }
  const prepared = prepareBodyText(result.bodyRel, content)
  if (!prepared.ok) {
    result.errors.push(...prepared.findings.map(finding => `第 ${finding.line} 行：${textIntegrityMessage(finding)}`))
  } else if (prepared.content !== content) {
    const expectedLines = prepared.content.split('\n')
    const actualLines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    const mismatch = expectedLines.findIndex((line, index) => line !== actualLines[index])
    const at = mismatch < 0 ? Math.max(expectedLines.length, actualLines.length) - 1 : mismatch
    result.format = {
      expectedTitleLine: expectedLines[0] ?? '',
      expectedIndent: C().writing.bodyIndent,
      firstMismatchLine: at + 1,
      expectedLine: expectedLines[at] ?? '',
      actualLine: actualLines[at] ?? '',
      ...(options.withExpectedContent ? { expectedContent: prepared.content } : {}),
    }
    result.errors.push(`正文格式与装配结果不一致（第 ${at + 1} 行）：期望「${expectedLines[at] ?? ''}」，实际「${actualLines[at] ?? ''}」`)
  }
  const inspection = inspectBody(content, 'format', result.bodyRel ? { path: result.bodyRel } : {})
  for (const finding of inspection.blockers) result.errors.push(`第 ${finding.line} 行：${finding.message}`)
  for (const finding of inspection.candidates) result.warnings.push(`第 ${finding.line} 行：${finding.message}`)
  result.words = countWords(content)
  const range = await resolveChapterWordRange(bodyProjectCwdOf(path))
  result.wordsRange = { ...range, text: formatWordRange(range) }
  if (result.words < range.min || result.words > range.max) {
    result.errors.push(`字数 ${result.words} 不在写作参数区间 ${formatWordRange(range)} 内`)
  }
  return result
}

async function createProjectTool(args: Record<string, unknown>, forcedKind?: 'novel' | 'screenplay'): Promise<unknown> {
  const kind = forcedKind ?? (args.kind === 'screenplay' ? 'screenplay' : args.kind === 'novel' ? 'novel' : undefined)
  if (args.kind !== undefined && kind === undefined) throw new Error('kind 只能是 novel 或 screenplay')
  const sourceNovelId = typeof args.sourceNovelId === 'string' && args.sourceNovelId.trim() ? args.sourceNovelId.trim() : undefined
  const novel = await createNovelRecord({
    ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
    ...(typeof args.author === 'string' && args.author ? { author: args.author } : {}),
    ...(kind ? { kind } : {}),
    ...(sourceNovelId ? { sourceNovelId } : {}),
  })
  const context = await resolveNovelContext(novel.id)
  const layout = await novelLayout(context)
  return { ...layout, kind: novel.kind ?? kind ?? 'novel', context: contextBlock(layout) }
}

async function createNovelTool(args: Record<string, unknown>): Promise<unknown> {
  return createProjectTool(args)
}

async function createScreenplayTool(args: Record<string, unknown>): Promise<unknown> {
  return createProjectTool(args, 'screenplay')
}

/** 写作参数（外部 MCP）：与内置 get_writing_params 同一结构化 JSON 解析/回执，不读设定文档 */
async function getWritingParamsTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  const kind = context.novel.kind === 'screenplay' ? 'screenplay' : 'novel'
  const result = await buildProjectWritingParamsToolResult(context.novelPath, kind, context.novelId)
  return {
    ok: true,
    novelId: context.novelId,
    novelName: context.novel.name,
    ...result,
  }
}

async function getNovelLayoutTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  const layout = await novelLayout(context)
  return { ...layout, context: contextBlock(layout) }
}

/** 有界递归列文件：文件预算 = 输出上限；目录独立预算（同值）防深层空目录链；链接跳过；.inkmind 整树跳过 */
async function walkNovelTree(
  absDir: string,
  out: Array<{ absPath: string; bytes: number }>,
  budget: { left: number; dirs: number },
): Promise<boolean> {
  if (budget.dirs <= 0) return true
  budget.dirs -= 1
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return false
  }
  entries.sort((a, b) => compareNaturalName(a.name, b.name))
  let truncated = false
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const absPath = join(absDir, entry.name)
    if (entry.isDirectory()) {
      if (isInkmindPathSegment(entry.name)) continue
      truncated = (await walkNovelTree(absPath, out, budget)) || truncated
      continue
    }
    if (!entry.isFile()) continue
    if (budget.left <= 0) return true
    budget.left -= 1
    const bytes = await lstat(absPath).then(info => info.size).catch(() => 0)
    out.push({ absPath, bytes })
  }
  return truncated
}

/** 递归列出小说/剧本项目目录树（所有回执路径均为完整绝对路径） */
async function listNovelFilesTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  const dirInput = typeof args.dir === 'string' ? args.dir.trim() : ''
  let baseRel = ''
  if (dirInput && dirInput !== '.' && dirInput !== './') {
    if (isAbsolute(dirInput)) {
      const rel = novelRelativePath(context.novelPath, dirInput)
      // 小说根自身：helper 对同路径返回 null（其余调用点把根视为非法落点），列表工具允许列根
      if (rel === null && resolve(dirInput) !== resolve(context.novelPath)) {
        throw new Error('dir 必须是小说目录内的相对路径或绝对路径')
      }
      baseRel = rel ?? ''
    } else {
      if (!isSafeRelativePath(dirInput)) throw new Error('dir 必须是小说目录内的相对路径或绝对路径')
      baseRel = dirInput.replace(/\\/g, '/')
    }
    if (baseRel.split('/').some(isInkmindPathSegment)) throw new Error('不能列出配置目录 .inkmind')
  }
  const baseAbs = join(context.novelPath, ...baseRel.split('/'))
  const baseInfo = await stat(baseAbs).catch(() => null)
  if (!baseInfo?.isDirectory()) throw new Error(`目录不存在：${baseAbs}`)
  const budget = { left: Math.max(1, C().mcpServer.external.fileListLimit), dirs: Math.max(1, C().mcpServer.external.fileListLimit) }
  const files: Array<{ absPath: string; bytes: number }> = []
  const truncated = await walkNovelTree(baseAbs, files, budget)
  return {
    ok: true,
    novelId: context.novelId,
    novelPath: context.novelPath,
    dir: baseAbs,
    fileCount: files.length,
    truncated,
    files,
    note: `含文本与二进制全部普通文件（跳过 ${INKMIND_DIR} 与符号链接）；所有路径均为完整绝对路径。truncated 时用 dir 参数按子目录分批。`,
  }
}

async function planChapterTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  if (context.novel.kind === 'screenplay') {
    throw new Error(`plan_chapter 只服务小说项目；剧本项目请用 get_novel_layout 取 ${C().dirNames.screenplayBody} 与下一集编号，再用 script 工具写入整集剧本（文件名 NNNN-标题${C().dirNames.screenplayBodyFileExt}）`)
  }
  const layout = await novelLayout(context)
  const dirs = C().dirNames
  const titleInput = typeof args.title === 'string' ? args.title.trim() : ''
  const volumeInput = typeof args.volume === 'string' ? args.volume.trim() : ''
  const chapterPath = typeof args.chapterPath === 'string' ? args.chapterPath.trim() : ''
  const chapterNumberRaw = args.chapterNumber

  let targetRel: string
  let targetNumber: number
  let title: string
  let volume: string

  if (chapterPath) {
    const rel = isAbsolute(chapterPath)
      ? novelRelativePath(context.novelPath, chapterPath)
      : isSafeRelativePath(chapterPath) ? chapterPath.replace(/\\/g, '/') : null
    if (!rel || !rel.startsWith(`${dirs.mainText}/`) || !rel.toLowerCase().endsWith(dirs.bodyFileExt.toLowerCase())) {
      throw new Error('chapterPath 必须是小说正文目录下的绝对路径或相对路径')
    }
    const entry = bodyChapterEntry(rel)
    if (entry.number === null) throw new Error('chapterPath 的文件名解析不出章号（必须为 NNNN-标题）')
    targetRel = rel
    targetNumber = entry.number
    title = splitChapterFileName(basename(rel)).title
    volume = entry.volume
  } else {
    if (chapterNumberRaw !== undefined && (typeof chapterNumberRaw !== 'number' || !Number.isInteger(chapterNumberRaw) || chapterNumberRaw < 1)) {
      throw new Error('chapterNumber 必须是 1 起的整数')
    }
    targetNumber = typeof chapterNumberRaw === 'number' ? chapterNumberRaw : layout.nextChapterNumber
    if (volumeInput) {
      if (!isSafePathSegment(volumeInput)) throw new Error('volume 必须是单级目录名')
      volume = volumeInput
    } else if (layout.volumes.length === 1) {
      volume = layout.volumes[0]
    } else if (layout.volumes.length > 1) {
      throw new ToolCallError('需要先确定卷', {
        ok: false,
        code: 'VOLUME_REQUIRED',
        message: '这本书有多个卷目录，请先让用户选择卷，或在 chapterPath 中给出完整正文路径。',
        volumes: layout.volumes,
        nextChapterNumber: targetNumber,
      })
    } else {
      volume = ''
    }
    if (!titleInput) {
      throw new ToolCallError('需要章节标题', {
        ok: false,
        code: 'TITLE_REQUIRED',
        message: '请先让用户给出本章标题（文件名 NNNN-标题 与标题行都由它派生）。',
        chapterNumber: targetNumber,
        volumes: layout.volumes,
        suggestedFileNamePattern: `${String(targetNumber).padStart(C().chapterLayout.numberDigits, '0')}-<标题>${dirs.bodyFileExt}`,
      })
    }
    const stem = importChapterFileStem(targetNumber - 1, titleInput)
    targetRel = chapterBodyPath(volume || null, stem)
    title = splitChapterFileName(stem).title
  }

  if (!isSafeRelativePath(targetRel)) throw new Error('章节目标路径非法')
  const writing = await writingContext(context.novelPath, targetRel)
  const chapterOutlineExpectedRel = (() => {
    const parts = targetRel.split('/')
    const stem = parts[parts.length - 1].replace(/\.[^.]+$/, '')
    return [dirs.chapterOutline, ...parts.slice(1, -1), `${stem}${dirs.defaultFileExt}`].join('/')
  })()
  const chapterOutlineExpected = await pathInfo(context.novelPath, chapterOutlineExpectedRel)
  const charterRel = `${dirs.design}/${dirs.designCharterFile}`
  const charter = await pathInfo(context.novelPath, charterRel)
  const mainOutline = await Promise.all(writing.plan.items.find(item => item.kind === 'mainOutline')?.paths.map(rel => pathInfo(context.novelPath, rel)) ?? [])
  const volumeOutline = await Promise.all(writing.plan.items.find(item => item.kind === 'volumeOutline')?.paths.map(rel => pathInfo(context.novelPath, rel)) ?? [])
  const chapterOutline = await Promise.all(writing.plan.items.find(item => item.kind === 'chapterOutline')?.paths.map(rel => pathInfo(context.novelPath, rel)) ?? [])
  const target = await pathInfo(context.novelPath, targetRel)
  const titleLine = assembleChapterTitle(targetRel, '')

  return {
    ok: true,
    novelId: context.novelId,
    novelName: context.novel.name,
    novelPath: context.novelPath,
    projectInstructionsPath: context.projectInstructionsPath,
    globalInstructionsPath: context.globalInstructionsPath,
    chapter: {
      number: targetNumber,
      title,
      volume: volume || null,
      absPath: target.absPath,
      exists: target.exists,
      titleLine,
    },
    chapterOutline: {
      expectedAbsPath: chapterOutlineExpected.absPath,
      expectedExists: chapterOutlineExpected.exists,
      found: chapterOutline[0] ?? null,
    },
    context: {
      charter,
      mainOutline,
      volumeOutline,
      chapterOutline,
      previousBody: writing.previousBody,
      nextBody: writing.nextBody,
    },
    bodyFormat: {
      titleLine,
      blankLineAfterTitle: true,
      paragraphIndent: C().writing.bodyIndent,
      lineEnding: 'LF',
      trailingNewline: true,
      noMarkdown: true,
      noHtml: true,
    },
    chapterWords: layout.chapterWords,
    volumes: layout.volumes,
    existingChapterCount: layout.chapterCount,
    nextChapterNumber: layout.nextChapterNumber,
  }
}

async function readCharacterGraphTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  const dirs = C().dirNames
  const requested = typeof args.relPath === 'string' ? args.relPath.trim() : ''
  const ext = C().outlineFormats.characterGraph.ext
  let graphRel: string | null = null
  if (requested) {
    graphRel = isAbsolute(requested)
      ? novelRelativePath(context.novelPath, requested)
      : isSafeRelativePath(requested) ? requested.replace(/\\/g, '/') : null
    if (!graphRel || !graphRel.toLowerCase().endsWith(ext)) {
      throw new Error('relPath 必须是小说目录内以 .rel 结尾的路径')
    }
  } else {
    const found = await firstGraphFile(join(context.novelPath, dirs.design, dirs.characterDesign))
    if (found) graphRel = novelRelativePath(context.novelPath, found)
  }
  if (!graphRel) {
    return {
      ok: false,
      code: 'GRAPH_NOT_FOUND',
      message: '未找到 .rel 关系图文件；可先让用户选定或创建一张关系图。',
      directory: join(context.novelPath, dirs.design, dirs.characterDesign),
    }
  }
  const result = await readCharacterGraph(context.novelPath, graphRel)
  return {
    ...result,
    ok: true,
    novelId: context.novelId,
    graphAbsPath: join(context.novelPath, ...graphRel.split('/')),
    projectInstructionsPath: context.projectInstructionsPath,
  }
}

type ValidateKind = 'mindmap' | 'timeline' | 'character-card' | 'character-graph' | 'chapter-body' | 'script' | 'text'

const VALIDATE_KINDS = new Set<ValidateKind>(['mindmap', 'timeline', 'character-card', 'character-graph', 'chapter-body', 'script', 'text'])

function inferKind(path: string, content: string): ValidateKind {
  const ext = extname(path).toLowerCase()
  const formats = C().outlineFormats
  if (ext === formats.mind.ext) return 'mindmap'
  if (ext === formats.timeline.ext) return 'timeline'
  if (ext === formats.characterGraph.ext) return 'character-graph'
  if (ext === formats.characterCard.ext) {
    const segments = path.replace(/\\/g, '/').split('/')
    // 角色设计目录下的普通 Markdown（如剧本种子 角色表.md）没有受管 front matter，属纯正文文档：
    // 只有以 --- 开头才按角色卡推断；显式传 kind=character-card 时仍严格校验
    return segments.includes(C().dirNames.characterDesign) && content.replace(/^\uFEFF/, '').startsWith('---')
      ? 'character-card'
      : 'text'
  }
  if (ext === C().dirNames.bodyFileExt.toLowerCase()) {
    return bodyRelPathOf(path) ? 'chapter-body' : 'text'
  }
  if (isScriptFileName(basename(path)) && scriptPathOf(path)) return 'script'
  return 'text'
}

async function validateFileTool(args: Record<string, unknown>): Promise<unknown> {
  const path = requireAbsolutePath(args.path, 'path')
  const requestedKind = typeof args.kind === 'string' ? args.kind as ValidateKind : null
  if (requestedKind && !VALIDATE_KINDS.has(requestedKind)) {
    throw new Error(`kind 必须是：${[...VALIDATE_KINDS].join(' / ')}`)
  }
  const content = await readText(path, C().bodyInspect.inspectMaxFileBytes)
  const kind = requestedKind ?? inferKind(path, content)
  const errors: string[] = []
  const warnings: string[] = []
  let format: Record<string, unknown> | null = null
  let words: number | null = null
  let wordsRange: ChapterBodyValidation['wordsRange'] = null

  if (kind === 'chapter-body') {
    const validation = await validateChapterBody(path, content, { withExpectedContent: false })
    errors.push(...validation.errors)
    warnings.push(...validation.warnings)
    if (validation.format) format = validation.format
    if (validation.words !== null) words = validation.words
    wordsRange = validation.wordsRange
  } else if (kind === 'mindmap') {
    const parsed = parseMindmap(content)
    if (!parsed.ok) errors.push(...parsed.errors)
  } else if (kind === 'timeline') {
    const parsed = parseTimeline(content)
    if (!parsed.ok) errors.push(...parsed.errors)
  } else if (kind === 'character-graph') {
    const parsed = parseCharacterGraph(content)
    if (!parsed.ok) errors.push(...parsed.errors)
    try {
      const raw = JSON.parse(content) as Record<string, unknown>
      if (raw.nodes !== undefined || raw.edges !== undefined || raw.relations !== undefined) {
        warnings.push('.rel 不应包含 nodes/edges/relations：节点与关系来自同目录角色卡')
      }
    } catch {
      // parseCharacterGraph 已给出 JSON 语法错误
    }
  } else if (kind === 'character-card') {
    const parsed = readCharacterCard(content, basename(path).replace(/\.[^.]+$/, ''))
    if (parsed.state === 'invalid') errors.push(...parsed.errors)
    else if (parsed.state === 'unregistered') errors.push('缺少受管 front matter（--- 包围的 YAML）；至少写 id/name 并建议写 relations')
    else warnings.push(...parsed.warnings)
  } else if (kind === 'script') {
    const doc = parseScript(content, { fileName: basename(path) })
    for (const issue of doc.issues) {
      const message = `第 ${issue.line} 行：${issue.message}`
      if (issue.severity === 'error') errors.push(message)
      else warnings.push(message)
    }
    for (const finding of inspectText(content)) errors.push(`第 ${finding.line} 行：${textIntegrityMessage(finding)}`)
    words = doc.stats.words
    const script = scriptPathOf(path)
    const range = script ? checkScriptRanges(doc.stats, await externalScriptRanges(script.cwd)) : undefined
    const rangeFailures = range ? describeScriptRangeFailures(range) : []
    errors.push(...rangeFailures)
    format = {
      scenes: doc.stats.scenes,
      dialogueWords: doc.stats.dialogueWords,
      actionWords: doc.stats.actionWords,
      estimatedSeconds: doc.stats.estimatedSeconds,
      ...(range ? { range, rangeFailures } : {}),
    }
  } else {
    for (const finding of inspectText(content)) errors.push(`第 ${finding.line} 行：${textIntegrityMessage(finding)}`)
    words = countWords(content)
  }

  return {
    path,
    kind,
    ok: errors.length === 0,
    errors,
    warnings,
    ...(format ? { format } : {}),
    ...(words !== null ? { words } : {}),
    ...(wordsRange ? { wordsRange } : {}),
  }
}

async function inspectBodyTool(args: Record<string, unknown>): Promise<unknown> {
  const path = requireAbsolutePath(args.path, 'path')
  const mode = args.mode
  if (mode !== 'format' && mode !== 'flavor') throw new Error('mode 只能是 format 或 flavor（字数请用 count_words）')
  const content = await readText(path, C().bodyInspect.inspectMaxFileBytes)
  let lexicon: FlavorLexicon | undefined
  if (mode === 'flavor') {
    const root = await workspaceRoot()
    const lexicons = await resolveFlavorLexicons(join(root, INKMIND_DIR), [C().bodyInspect.aiFlavorLexiconPath])
    lexicon = lexicons.get(C().bodyInspect.aiFlavorLexiconPath)?.lexicon
    if (!lexicon) {
      return {
        path,
        mode,
        unavailable: true,
        reason: 'AI 味词库不可用（技能已停用或词库缺失），本次不给出 AI 味结论',
      }
    }
  }
  const traditionalChars = await traditionalCharSet()
  const script = scriptPathOf(path)
  const bodyRel = bodyRelPathOf(path)
  const inspection = inspectBody(content, mode as BodyInspectMode, {
    ...(lexicon ? { lexicon } : {}),
    traditionalChars,
    ...(script ? { path: script.rel } : bodyRel ? { path: bodyRel } : {}),
  })
  let screenplay: Record<string, unknown> | undefined
  if (script) {
    const range = checkScriptRanges(parseScript(content, { fileName: basename(path) }).stats, await externalScriptRanges(script.cwd))
    screenplay = { range, rangeFailures: describeScriptRangeFailures(range), ok: range.ok }
  }
  return {
    path,
    mode,
    inspection,
    ...(screenplay ? { screenplay } : {}),
  }
}

async function countWordsTool(args: Record<string, unknown>): Promise<unknown> {
  const path = requireAbsolutePath(args.path, 'path')
  const content = await readText(path, C().bodyInspect.inspectMaxFileBytes)
  const words = countWords(content)
  const result: Record<string, unknown> = {
    path,
    words,
    lines: content === '' ? 0 : content.split('\n').length,
  }
  // 写作参数融入具体工具：章节正文路径自动按章节字数区间核对；剧本只限制单集总时长，不按字数核对，剧本时长用 script inspect
  if (bodyRelPathOf(path)) {
    const range = await resolveChapterWordRange(bodyProjectCwdOf(path))
    result.chapterWords = { ...range, text: formatWordRange(range) }
    result.within = words >= range.min && words <= range.max
    result.autoRange = 'chapter'
    return result
  }
  return result
}

/** 整书统计（平台口径与 count_words/编辑器一致）：总计 + 按卷聚合 + 逐章明细（有界） */
async function bookStatsTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  if (context.novel.kind === 'screenplay') {
    throw new Error(`book_stats 只服务小说项目；剧本项目请用 get_novel_layout 取 ${C().dirNames.screenplayBody}，再用 inspect_body / count_words 逐集统计`)
  }
  const bodyFiles = await listTextFiles(context.novelPath, C().dirNames.mainText)
  const volumeFilter = typeof args.volume === 'string' ? args.volume.trim() : ''
  const maxChapters = Math.max(1, C().mcpServer.external.bookStatsMaxChapters)
  // 卷筛选先于上限判定：超限书按报错建议传 volume 分批统计时不得仍被整书计数拒绝
  const scopedFiles = volumeFilter
    ? bodyFiles.filter(rel => {
        const parts = rel.split('/')
        return (parts.length >= 3 ? parts[1] : '') === volumeFilter
      })
    : bodyFiles
  if (scopedFiles.length > maxChapters) {
    throw new ToolCallError('正文文件数超过统计上限', {
      ok: false,
      code: 'TOO_MANY_CHAPTERS',
      message: `正文文件 ${scopedFiles.length} 个，超过统计上限 ${maxChapters}；请用 volume 参数按卷分批统计。`,
      files: scopedFiles.length,
      limit: maxChapters,
    })
  }
  const detailLimit = Math.max(1, C().mcpServer.external.bookStatsDetailLimit)
  const maxFileBytes = C().bodyInspect.inspectMaxFileBytes
  const chapters: Array<{ number: number; title: string; volume: string | null; absPath: string; words: number }> = []
  const skipped: Array<{ absPath: string; reason: string }> = []
  const volumeTotals = new Map<string, { chapterCount: number; words: number }>()
  let totalWords = 0
  for (const rel of scopedFiles) {
    const parts = rel.split('/')
    const volume = parts.length >= 3 ? parts[1] : ''
    const number = parseChapterNumber(basename(rel))
    const abs = join(context.novelPath, ...rel.split('/'))
    if (number === null) {
      skipped.push({ absPath: abs, reason: '文件名解析不出章号（章节文件名契约 = NNNN-标题）' })
      continue
    }
    try {
      const info = await stat(abs)
      if (!info.isFile()) {
        skipped.push({ absPath: abs, reason: '不是普通文件' })
        continue
      }
      if (info.size > maxFileBytes) {
        skipped.push({ absPath: abs, reason: `文件超过单文件上限 ${maxFileBytes} 字节` })
        continue
      }
      const words = countWords(await readFile(abs, 'utf-8'))
      chapters.push({ number, title: splitChapterFileName(basename(rel)).title, volume: volume || null, absPath: abs, words })
      totalWords += words
      const bucket = volumeTotals.get(volume) ?? { chapterCount: 0, words: 0 }
      bucket.chapterCount += 1
      bucket.words += words
      volumeTotals.set(volume, bucket)
    } catch (error) {
      skipped.push({ absPath: abs, reason: describeError(error) })
    }
  }
  chapters.sort((a, b) => a.number - b.number || compareNaturalName(a.absPath, b.absPath))
  const range = await resolveChapterWordRange(context.novelPath)
  const detail = chapters.slice(0, detailLimit)
  return {
    ok: true,
    novelId: context.novelId,
    novelName: context.novel.name,
    novelPath: context.novelPath,
    volume: volumeFilter || null,
    totalWords,
    chapterCount: chapters.length,
    chapterWords: { ...range, text: formatWordRange(range) },
    volumes: [...volumeTotals.entries()]
      .sort((a, b) => compareNaturalName(a[0], b[0]))
      .map(([name, totals]) => ({ name: name || null, chapterCount: totals.chapterCount, words: totals.words })),
    chapters: detail,
    chaptersTruncated: chapters.length > detail.length,
    skipped,
    wordsNote: '平台口径：汉字与标点逐字各计 1，连续英文单词/数字串各计 1，空白不计，章节标题行计入。',
  }
}

/** 正文写前体检（不落盘、不记版本）：把草稿按落盘同一装配器求值，回给「磁盘上应当是什么」 */
async function checkBodyTextTool(args: Record<string, unknown>): Promise<unknown> {
  const path = requireAbsolutePath(args.path, 'path')
  if (typeof args.content !== 'string' || args.content.trim() === '') {
    throw new Error('content 必须是要写入的正文全文（含或不含标题行均可，装配器会归一）')
  }
  const bodyRel = bodyRelPathOf(path)
  if (!bodyRel) {
    throw new ToolCallError('path 不是章节正文路径', {
      ok: false,
      code: 'NOT_BODY_PATH',
      message: '写前体检只服务章节正文：path 必须是 …/正文/[卷/]NNNN-标题.txt 形态；先用 plan_chapter 取得 chapter.absPath。',
    })
  }
  const validation = await validateChapterBody(path, args.content, { withExpectedContent: true })
  return {
    path,
    bodyAbsPath: path,
    titleLine: assembleChapterTitle(bodyRel, ''),
    ok: validation.errors.length === 0,
    errors: validation.errors,
    warnings: validation.warnings,
    ...(validation.format ? { format: validation.format } : {}),
    words: validation.words,
    wordsRange: validation.wordsRange,
    note: '写前体检不落盘、不写版本。format.expectedContent 是装配器认定的「磁盘上应当是什么」，直接把它写进文件即可通过 validate_file。',
  }
}

async function importNovelTool(args: Record<string, unknown>): Promise<unknown> {
  const sources = await resolveImportSources(args.sources)
  // 存在性在本层逐条预检（resolveImportSources 只做形态/数量校验）：不存在的来源若照常置备，
  // 会建出一本只有空台账的书，模型再去读候选表才发现什么都没有
  for (const source of sources) {
    const info = await stat(source).catch(() => null)
    if (!info) throw new Error(`原稿路径不存在：${source}`)
  }
  const taskId = newMcpTaskId()
  const staging = await stageImport(sources, { ownerTaskId: taskId })
  const context = await resolveNovelContext(staging.novelId)
  const layout = await novelLayout(context)
  const sourceDirAbs = join(context.novelPath, ...staging.sourceDirRel.split('/'))
  const candidateFileAbs = join(context.novelPath, ...staging.candidateFileRel.split('/'))
  const manifestFileAbs = join(context.novelPath, ...staging.manifestFileRel.split('/'))
  const planFileAbs = join(sourceDirAbs, C().novelImport.planFile)
  const candidateCount = staging.candidates.files.reduce((total, file) => total + file.candidates.length, 0)
  writeLog('info', 'mcp-server', `external_import_staged novel=${staging.novelId} sources=${sources.length} candidates=${candidateCount}`)
  return {
    ok: true,
    novelId: staging.novelId,
    novelPath: context.novelPath,
    novelName: context.novel.name,
    sourceArchiveDir: sourceDirAbs,
    candidateFile: candidateFileAbs,
    manifestFile: manifestFileAbs,
    planFile: planFileAbs,
    usableTextCount: staging.usableTextCount,
    duplicateCount: staging.duplicateCount,
    archiveOnlyCount: staging.archiveOnlyCount,
    candidateFiles: staging.candidates.files.length,
    candidateCount,
    context: contextBlock(layout),
    note: '原稿与导入台账会保留在资料库/导入原稿，不删除；请读候选表后写搬运计划，再调用 import_place。',
  }
}

async function importPlaceTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  assertActiveImport(context.novelId)
  const planPath = requireAbsolutePath(args.planPath, 'planPath')
  const placed = await placeImportFromDisk({
    novelId: context.novelId,
    planPath,
    agentId: EXTERNAL_AGENT_ID,
    taskId: newMcpTaskId(),
    recordVersion: false,
  })
  const sourceDirAbs = join(context.novelPath, C().dirNames.material, C().novelImport.sourceDir)
  const ledgerPath = join(sourceDirAbs, C().novelImport.checksumFile)
  const ok = placed.outcome.failed.length === 0 && placed.outcome.rejections.length === 0
  if (!ok) writeLog('warn', 'mcp-server', `external_import_place_incomplete novel=${context.novelId} failed=${placed.outcome.failed.length} rejections=${placed.outcome.rejections.length}`)
  // 大书的成功条目可能有数百条；回执只给计数与失败清单，完整台账在 ledgerPath，避免 MCP 输出截断把失败项吃掉。
  return {
    ok,
    novelId: context.novelId,
    planPath: placed.planPath,
    sourceArchiveDir: sourceDirAbs,
    ledgerPath,
    titleApplied: placed.outcome.titleApplied,
    chapterCount: placed.outcome.chapters.length,
    designCount: placed.outcome.design.length,
    failed: placed.outcome.failed,
    holes: placed.outcome.holes,
    rejections: placed.outcome.rejections,
    note: '原稿保留在资料库/导入原稿；MCP 搬运不写版本历史。有失败/拒收时先修计划再重跑，不要手写改正文。',
  }
}

async function importFinishTool(args: Record<string, unknown>): Promise<unknown> {
  const context = await resolveNovelContext(args.novelId)
  const outcome = args.outcome
  if (outcome !== 'done' && outcome !== 'unfinished') throw new Error('outcome 只能是 done 或 unfinished')
  const note = typeof args.note === 'string' ? args.note : undefined
  await finishImport(context.novelId, outcome, note)
  const sourceDirAbs = join(context.novelPath, C().dirNames.material, C().novelImport.sourceDir)
  return {
    ok: true,
    novelId: context.novelId,
    outcome,
    sourceArchiveDir: sourceDirAbs,
    note: '原稿与导入台账保留在资料库/导入原稿，不删除。',
  }
}

async function getInstructionsTool(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const globalPath = join(root, C().paths.workspaceInstructionsFile)
  // 缺省附带内容（有界）：外部模式让 AGENTS.md 尽可能生效——一次调用同时拿到路径与内容；传 false 只取路径
  const includeContent = args.includeContent !== false
  const maxContent = C().mcpServer.external.maxOutputChars
  const readInfo = async (path: string): Promise<Record<string, unknown>> => {
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) return { path, exists: false }
    const base = { path, exists: true, bytes: info.size }
    if (!includeContent) return base
    if (info.size > maxContent) return { ...base, contentOmitted: true, reason: `文件超过 ${maxContent} 字节，请用你自己的文件工具读取` }
    return { ...base, content: await readFile(path, 'utf-8') }
  }
  const global = await readInfo(globalPath)
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  if (!novelId) return { workspaceRoot: root, global }
  const context = await resolveNovelContext(novelId)
  return {
    workspaceRoot: root,
    global,
    novelId: context.novelId,
    novelName: context.novel.name,
    project: await readInfo(context.projectInstructionsPath),
  }
}

async function getFormatSpecTool(args: Record<string, unknown>): Promise<unknown> {
  const kind = args.kind
  if (!formatSpecKinds.includes(kind as FormatSpecKind)) {
    throw new Error(`kind 必须是：${formatSpecKinds.join(' / ')}`)
  }
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  const purpose = typeof args.purpose === 'string' && (formatSpecPurposes as readonly string[]).includes(args.purpose)
    ? args.purpose as FormatSpecPurpose
    : undefined
  const name = typeof args.name === 'string' ? args.name : undefined
  const novelPath = novelId ? (await resolveNovelContext(novelId)).novelPath : await workspaceRoot()
  return formatSpec(kind as FormatSpecKind, { novelPath, ...(purpose ? { purpose } : {}), ...(name ? { name } : {}) })
}

async function getWorkflowTool(args: Record<string, unknown>): Promise<unknown> {
  const workflow = typeof args.workflow === 'string' ? args.workflow : ''
  if (!externalPromptNames.includes(workflow)) throw new Error(`未知流程：${workflow}；可用：${externalPromptNames.join(' / ')}`)
  const text = await renderWorkflow(workflow)
  return { workflow, text }
}

async function projectKindFromArgs(args: Record<string, unknown>): Promise<WorkKind | null> {
  const raw = args.novelId
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('novelId 必须是作品 ID 字符串')
  const context = await resolveNovelContext(raw.trim())
  return context.novel.kind === 'screenplay' ? 'screenplay' : 'novel'
}

/** 技能启用态单点裁决（list/read/run 共用）：停用 = 全局完全不可见，与代理绑定相互独立 */
async function assertSkillUsable(agentDir: string, skillId: string, projectKind?: WorkKind | null): Promise<void> {
  if (!skillId) throw new Error('skillId 不能为空')
  const state = await resolveSkillEnableState(agentDir, skillId)
  if (!state) throw new Error(`技能不存在或未安装：${skillId}（可用 list_skills 查看全部可用技能）`)
  if (!state.enabled) throw new Error(`技能已被停用：${skillId}（设置 → 技能管理 可恢复）`)
  if (projectKind) {
    const skill = (await listSkillFiles(agentDir)).find(item => item.id === skillId)
    const skillDomain: SkillDomain = skill?.projectKind ?? 'novel'
    if (!skillDomainAllowedForWorkKind(skillDomain, projectKind)) {
      throw new Error(`技能 ${skillId} 不适用于当前作品类型（${projectKind === 'screenplay' ? '剧本' : '小说'}项目）`)
    }
  }
}

/** 列出全部启用的软件内技能（停用技能不出列：与运行时技能可见性同一裁决） */
async function listSkillsTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const projectKind = await projectKindFromArgs(args)
  const skillsDir = join(agentDir, C().paths.skillsDir)
  const [files, states] = await Promise.all([
    listSkillFiles(agentDir),
    resolveSkillEnableStates(agentDir),
  ])
  const skills: Array<Record<string, unknown>> = []
  for (const skill of files) {
    if (states.get(skill.id)?.enabled === false) continue
    const scope: SkillDomain = skill.projectKind ?? 'novel'
    if (!skillDomainAllowedForWorkKind(scope, projectKind)) continue
    // 目录形态按清单 id 经权威定位器解析（目录名可与清单 id 不同），单文件形态为 <id>.md
    const dir = await resolveSkillDir(agentDir, skill.id)
    const absPath = dir ?? join(skillsDir, `${skill.id}.md`)
    skills.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version ?? null,
      author: skill.author ?? null,
      projectKind: scope,
      form: dir ? 'dir' : 'single-file',
      absPath,
      scripts: (skill.scripts ?? []).map(item => ({
        absPath: join(dir ?? skillsDir, item.path),
        ...(item.pathArgs !== undefined ? { pathArgs: item.pathArgs } : {}),
      })),
      internalTools: skill.tools ?? [],
      scriptPolicyInvalid: skill.scriptPolicyInvalid === true,
    })
  }
  return {
    ok: true,
    skillsDir,
    count: skills.length,
    skills,
    note: 'internalTools 是技能正文引用的墨灵内置会话工具（本 MCP 不提供内置模型对话）：可用 MCP 文件/校验工具改编对应步骤。scripts 是技能包自带的 Node 脚本，可用 run_skill_script 执行（只允许清单内声明的脚本）。停用的技能不在此列；提供 novelId 时按作品类型过滤适用技能。',
  }
}

/** 读取技能包内文本文件（复用 skills-manager 的越界/链接/非文本/超限守卫；单文件技能只允许读它自己） */
async function readSkillFileTool(args: Record<string, unknown>): Promise<unknown> {
  const { agentDir } = await requireWorkspace()
  const projectKind = await projectKindFromArgs(args)
  const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
  const relPath = typeof args.path === 'string' ? args.path.trim() : ''
  if (!relPath) throw new Error('path 不能为空（技能包内相对路径，如 SKILL.md）')
  await assertSkillUsable(agentDir, skillId, projectKind)
  const content = await readSkillFileText(agentDir, skillId, relPath)
  const dir = await resolveSkillDir(agentDir, skillId)
  const absPath = dir
    ? join(dir, ...relPath.split('/'))
    : join(agentDir, C().paths.skillsDir, `${skillId}.md`)
  return { ok: true, skillId, absPath, content }
}

/** 执行技能包内声明的脚本（cwd = 工作空间根；与内置 run_skill_script 同一运行器与全部门闸） */
async function runSkillScriptTool(args: Record<string, unknown>): Promise<unknown> {
  const { root, agentDir } = await requireWorkspace()
  const projectKind = await projectKindFromArgs(args)
  const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
  const script = typeof args.script === 'string' ? args.script.trim() : ''
  if (!script) throw new Error('script 不能为空（技能包内相对路径，如 scripts/ledger-check.mjs）')
  const scriptArgs = Array.isArray(args.args) ? args.args.filter((item): item is string => typeof item === 'string') : []
  await assertSkillUsable(agentDir, skillId, projectKind)
  const skillDir = await resolveSkillDir(agentDir, skillId)
  if (!skillDir) throw new Error(`技能 ${skillId} 不是目录形态（单文件技能没有可执行脚本）`)
  // 脚本必须留在被授权的技能包内：runSkillScript 会按 scriptPath 反推技能上下文，
  // 允许 `../other-skill/...` 会绕过 assertSkillUsable（执行停用/未授权技能包里的脚本）。
  const scriptPath = isAbsolute(script) ? resolve(script) : resolve(skillDir, script)
  let realSkillDir: string
  let realScriptPath: string
  try {
    realSkillDir = realpathSync(skillDir)
    realScriptPath = realpathSync(scriptPath)
  } catch {
    throw new Error(`脚本不存在或无法解析：skill=${skillId} script=${script}`)
  }
  if (!pathIsWithin(realSkillDir, realScriptPath)) {
    throw new Error(`脚本越出技能包目录：skill=${skillId} script=${script}`)
  }
  const tunables = C().skillScript
  writeLog('info', 'mcp-server', `external_skill_script start skill=${skillId} script=${script} args=${JSON.stringify(scriptArgs)}`)
  try {
    const outcome = await runSkillScript({
      scriptPath: realScriptPath,
      args: scriptArgs,
      cwd: root,
      timeoutMs: tunables.timeoutMs,
      maxOutputBytes: tunables.maxOutputBytes,
      // 与内置 run_skill_script 同一权限裁决：外部模式 cwd 是整个工作空间根，
      // 但 `.inkmind` 与正文直写仍然必须拒绝（脚本不能绕过配置黑名单与正文装配器）。
      authorizePathArg: (relativePath, mode) => authorizeSkillScriptPath(root, relativePath, mode),
    })
    writeLog('info', 'mcp-server', `external_skill_script done skill=${skillId} script=${script} exitCode=${outcome.exitCode}`)
    return {
      ok: outcome.exitCode === 0,
      skillId,
      scriptAbsPath: realScriptPath,
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      note: '脚本工作目录 = 工作空间根；声明为路径的参数请传工作空间相对路径。scriptAbsPath 为脚本完整绝对路径。',
    }
  } catch (error) {
    if (error instanceof SkillScriptBoundaryError) throw new Error(describeError(error))
    throw error
  }
}

const importNovelCapability: ToolCapability = {
  name: 'import_novel',
  title: '导入外部小说',
  description: '导入第 1 步：建匿名书、把绝对路径来源全量镜像到 资料库/导入原稿、生成章节候选表。返回 novelId、候选表/计划路径；原稿与台账永久保留。',
  parameters: {
    sources: { type: 'array', required: true, items: { type: 'string' }, description: '原稿绝对路径（文件或目录）' },
  },
  mutation: 'direct',
  run: importNovelTool,
}

const importPlaceCapability: ToolCapability = {
  name: 'import_place',
  title: '执行导入搬运',
  description: '导入第 2 步：按小说内的搬运计划逐字搬运正文与设计稿，回读校验并写搬运校验台账。原稿保留。',
  parameters: {
    novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
    planPath: { type: 'string', required: true, description: '搬运计划绝对路径' },
  },
  mutation: 'direct',
  run: importPlaceTool,
}

const importFinishCapability: ToolCapability = {
  name: 'import_finish',
  title: '导入收口',
  description: '导入第 3 步：done 前核对搬运校验台账；通过后清除导入态。原稿与台账保留在资料库/导入原稿。',
  parameters: {
    novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
    outcome: { type: 'string', required: true, enum: ['done', 'unfinished'], description: 'done = 完成；unfinished = 未完成' },
    note: { type: 'string', description: '收口备注（可省）' },
  },
  mutation: 'direct',
  run: importFinishTool,
}

/** 导入编排三步能力（外部模式与内部模式共用同一份执行体） */
export const externalImportCapabilities: readonly ToolCapability[] = [
  importNovelCapability,
  importPlaceCapability,
  importFinishCapability,
]

export const externalCapabilities: readonly ToolCapability[] = [
  {
    name: 'list_novels',
    title: '列出作品（小说/剧本）',
    description: '列出工作空间全部作品（id、名称、作者、kind=novel|screenplay、目录、项目 AGENTS.md、最近打开时间）。作品级工具必须从这里取 novelId。',
    parameters: {},
    mutation: 'direct',
    run: async () => listNovelOptions(),
  },
  {
    name: 'resolve_novel',
    title: '查找或切换作品',
    description: '按 id / 名称 / 绝对路径查找作品（小说或剧本）。唯一命中返回作品上下文（novelId、kind、项目 AGENTS.md 等）；多命中返回候选，必须让用户选择；不要猜。',
    parameters: {
      query: { type: 'string', description: 'id / 名称 / 路径的子串；省略则列出全部作品' },
    },
    mutation: 'direct',
    run: async (args) => resolveNovelMatches(args.query),
  },
  {
    name: 'create_novel',
    title: '创建作品（小说/剧本）',
    description: '在工作空间创建一本新作品（标准目录 + 记录），不需要内置模型，也不写任何内容。返回 novelId、kind 与后续必须携带的上下文。'
      + 'kind 可选 novel（缺省）或 screenplay；sourceNovelId 可选，为另一类型项目的 ID（新建剧本可基于已有小说，新建小说可基于已有剧本）：只读源项目并把必要产物复制到新项目的 资料库/来源参考/，绝不修改源项目。',
    parameters: {
      name: { type: 'string', description: '书名/剧本名（可留空）' },
      author: { type: 'string', description: '作者名（可留空）' },
      kind: { type: 'string', enum: ['novel', 'screenplay'], description: '作品类型（缺省 novel；screenplay = 剧本项目）' },
      sourceNovelId: { type: 'string', description: '跨类型参考来源作品 ID（新建剧本可基于已有小说；新建小说可基于已有剧本；源只读）' },
    },
    mutation: 'direct',
    run: createNovelTool,
  },
  {
    name: 'create_screenplay',
    title: '创建剧本',
    description: '在工作空间创建一部新剧本项目（短剧/剧集/电影/舞台剧；目录与小说同构：设计/总纲/集纲/剧本/伏笔/资料库；创建标准目录 + 记录），不写任何内容。'
      + '返回 novelId、kind=screenplay 与后续必须携带的上下文。sourceNovelId 可选，为已有【小说项目】ID：新建剧本项目并把源小说的设计、总纲、卷纲、章纲、正文、伏笔复制到 资料库/来源参考/ 作为只读参考，绝不修改源小说；同类型来源会被拒绝。',
    parameters: {
      name: { type: 'string', description: '剧本名（可留空）' },
      author: { type: 'string', description: '作者名（可留空）' },
      sourceNovelId: { type: 'string', description: '来源小说项目 ID（可选；把已有小说转为剧本时填，复制到 资料库/来源参考/，不修改原小说）' },
    },
    mutation: 'direct',
    run: createScreenplayTool,
  },
  {
    name: 'get_workspace_layout',
    title: '读取工作空间布局',
    description: '返回工作空间绝对路径、全局 AGENTS.md、临时目录、全部作品与预设目录清单。',
    parameters: {},
    mutation: 'direct',
    run: async () => workspaceLayout(),
  },
  {
    name: 'get_novel_layout',
    title: '读取作品布局',
    description: '返回指定作品的绝对目录、项目/全局 AGENTS.md、预设目录、下一章/集编号、卷目录、写作字数区间与导入原稿目录（按作品类型枚举对应目录与正文/剧本文件）。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必填；来自 list_novels / resolve_novel / create_novel / create_screenplay / import_novel）' },
    },
    mutation: 'direct',
    run: getNovelLayoutTool,
  },
  {
    name: 'get_writing_params',
    title: '读取写作参数',
    description: '返回指定作品当前生效的写作参数（结构化 JSON：数值区间 { min, max }、单位 unit 与来源 source=project/global/factory）。数据来自应用管理的固定 JSON 配置，不读取 00-剧本设定.md 或其它设定文档。小说字段 novel.chapterWords（单位 word=字）；剧本字段 screenplay.episodeSeconds（单位 second=秒）。写正文/剧本前、核对要求或作者询问时调用；写完后仍用 count_words / validate_file / script 等校验工具取真实统计。只读，不修改参数。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
    },
    mutation: 'direct',
    run: getWritingParamsTool,
  },
  {
    name: 'list_novel_files',
    title: '列出作品文件',
    description: '递归列出小说或剧本项目目录树内的文件（完整绝对路径 + 字节大小，跳过 .inkmind 与符号链接；有界）。用于发现设计文件、伏笔台账/剧本设定等既有内容。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
      dir: { type: 'string', description: '起点的作品内相对路径或绝对路径（缺省 = 作品根）' },
    },
    mutation: 'direct',
    run: listNovelFilesTool,
  },
  {
    name: 'plan_chapter',
    title: '规划下一章路径',
    description: '按小说/卷/章号/标题推导正文与章纲的精确绝对路径，并返回总纲/卷纲/章纲/前后章/创作宪章/AGENTS.md 路径、标题行、缩进与字数区间。内容由外部软件自行写。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
      title: { type: 'string', description: '本章标题（不传会返回 TITLE_REQUIRED）' },
      volume: { type: 'string', description: '卷名（多卷小说不传会返回 VOLUME_REQUIRED）' },
      chapterNumber: { type: 'number', description: '章号（缺省 = 正文最大章号 + 1）' },
      chapterPath: { type: 'string', description: '已有/指定的正文绝对路径；提供时忽略 title/volume/chapterNumber' },
    },
    mutation: 'direct',
    run: planChapterTool,
  },
  {
    name: 'get_format_spec',
    title: '读取格式规范',
    description: '返回思维导图/时间轴/角色卡/关系图/章节正文/大纲/剧本单集的 JSON Schema 风格规范、示例、目标目录、文件名规则、约束与 validate_file 调用方式。不写文件。',
    parameters: {
      kind: { type: 'string', enum: [...formatSpecKinds], required: true, description: '格式种类' },
      novelId: { type: 'string', description: '小说 ID（提供时返回绝对目标目录）' },
      purpose: { type: 'string', enum: [...formatSpecPurposes], description: '用途（决定推荐目录）' },
      name: { type: 'string', description: '示例文件名（不含扩展名）' },
    },
    mutation: 'direct',
    run: getFormatSpecTool,
  },
  {
    name: 'read_character_graph',
    title: '读取角色关系图',
    description: '读取指定 .rel 的投影（节点、边、损坏/悬空引用报告）。不传 relPath 时自动在 设计/角色设计 下找第一个 .rel。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必填）' },
      relPath: { type: 'string', description: '.rel 的绝对路径或小说相对路径（可省）' },
    },
    mutation: 'direct',
    run: readCharacterGraphTool,
  },
  {
    name: 'validate_file',
    title: '校验文件格式',
    description: '按扩展名/kind 校验正文格式（标题行、标题后唯一空行、段落间无空白行、缩进、字数区间）、剧本 .script（场次结构、格式问题与单集区间）、完整性、思维导图、时间轴、角色卡 front matter 与关系图 .rel。只读，不修改文件。',
    parameters: {
      path: { type: 'string', required: true, description: '文件绝对路径' },
      kind: { type: 'string', enum: ['mindmap', 'timeline', 'character-card', 'character-graph', 'chapter-body', 'script', 'text'], description: '显式格式（缺省按扩展名推断）' },
    },
    mutation: 'direct',
    run: validateFileTool,
  },
  {
    name: 'inspect_body',
    title: '正文体检',
    description: '对正文/剧本文件做格式（标题行、标题后唯一空行、段落间无空白行、缩进；.script 按剧本结构解析并返回逐场预计时长构成 sceneDurations 与场景统计，单场时长仅展示不设门槛）与 AI 味体检（与内置工具同一求值函数，.txt/.script 均可用）。只读，不修改文件。',
    parameters: {
      path: { type: 'string', required: true, description: '文件绝对路径' },
      mode: { type: 'string', required: true, enum: ['format', 'flavor'], description: 'format = 格式；flavor = AI 味' },
    },
    mutation: 'direct',
    run: inspectBodyTool,
  },
  {
    name: 'count_words',
    title: '统计字数',
    description: '按平台口径统计一个文本文件的字数（汉字与标点逐字各计 1，连续英文单词/数字串各计 1，空白不计，标题行计入）。章节正文路径会自动按当前章节字数区间核对并回执 chapterWords / within / autoRange；剧本 .script 只统计字数供参考，不按字数设门槛（剧本唯一硬约束为单集总时长区间，由 script inspect 核对）。',
    parameters: {
      path: { type: 'string', required: true, description: '文件绝对路径' },
    },
    mutation: 'direct',
    run: countWordsTool,
  },
  {
    name: 'book_stats',
    title: '整书字数统计',
    description: '统计整本书（或指定卷）的平台口径字数：总计、按卷聚合、逐章明细（有界）。字数口径与编辑器/发布一致（标题行计入）。',
    parameters: {
      novelId: { type: 'string', required: true, description: '小说 ID（必填）' },
      volume: { type: 'string', description: '只统计该卷（可选；多卷大书建议按卷分批）' },
    },
    mutation: 'direct',
    run: bookStatsTool,
  },
  {
    name: 'check_body_text',
    title: '正文写前体检',
    description: '把还没落盘的正文草稿按落盘同一装配器体检：字符完整性、标题行、标题后唯一空行、段落间无空白行、缩进、换行、字数区间；返回「磁盘上应当是什么」（format.expectedContent）。不写文件、不记版本。',
    parameters: {
      path: { type: 'string', required: true, description: '目标章节文件的绝对路径（来自 plan_chapter 的 chapter.absPath）' },
      content: { type: 'string', required: true, description: '正文全文（含或不含标题行均可，装配器会归一）' },
    },
    mutation: 'direct',
    run: checkBodyTextTool,
  },
  ...externalImportCapabilities,
  {
    name: 'get_instructions',
    title: '读取指令文件',
    description: '返回全局/项目 AGENTS.md 的绝对路径、存在性、大小与内容（缺省附带内容，超上限只给大小；includeContent=false 只取路径）。布局回执会内联有界指令摘要；需要最新全文或超出摘要上限时调用本工具读取。',
    parameters: {
      novelId: { type: 'string', description: '小说 ID（可选；提供时返回项目 AGENTS.md）' },
      includeContent: { type: 'boolean', description: '是否附带文件内容（缺省附带；传 false 只给路径与大小）' },
    },
    mutation: 'direct',
    run: getInstructionsTool,
  },
  {
    name: 'get_workflow',
    title: '读取流程提示词',
    description: '按流程名返回内置提示词文本（给不支持 MCP Prompts 的客户端兜底）。',
    parameters: {
      workflow: { type: 'string', required: true, enum: [...externalPromptNames], description: '流程名（inkmind_*）' },
    },
    mutation: 'direct',
    run: getWorkflowTool,
  },
  {
    name: 'list_skills',
    title: '列出软件技能',
    description: '列出启用的软件内技能（id、名称、描述、适用项目类型、包路径、可执行脚本声明、内部工具依赖）。停用的技能不出列；提供 novelId 时按作品类型（小说/剧本）过滤。',
    parameters: {
      novelId: { type: 'string', description: '作品 ID（可选；提供时只列适用于该作品类型的技能）' },
    },
    mutation: 'direct',
    run: listSkillsTool,
  },
  {
    name: 'read_skill_file',
    title: '读取技能文件',
    description: '读取技能包内文本文件全文（SKILL.md、references/、scripts/ 等；越界/链接/非文本/超限拒绝）。可选 novelId 用于校验项目类型适用性。',
    parameters: {
      skillId: { type: 'string', required: true, description: '技能 ID（来自 list_skills）' },
      path: { type: 'string', required: true, description: '技能包内相对路径（如 SKILL.md、references/词库.md）' },
      novelId: { type: 'string', description: '作品 ID（可选；提供时校验技能适用于该作品类型）' },
    },
    mutation: 'direct',
    run: readSkillFileTool,
  },
  {
    name: 'run_skill_script',
    title: '执行技能脚本',
    description: '执行技能包内自带 Node 脚本（只能执行 skill.json 清单内声明的条目）。工作目录 = 工作空间根；可选 novelId 用于校验项目类型适用性；返回 { exitCode, stdout, stderr }。',
    parameters: {
      skillId: { type: 'string', required: true, description: '技能 ID（来自 list_skills）' },
      script: { type: 'string', required: true, description: '脚本在技能包内的相对路径（如 scripts/ledger-check.mjs）' },
      args: { type: 'array', items: { type: 'string' }, description: '传给脚本的命令行参数（声明为路径的参数请传工作空间相对路径）' },
      novelId: { type: 'string', description: '作品 ID（可选；提供时校验技能适用于该作品类型）' },
    },
    mutation: 'direct',
    run: runSkillScriptTool,
  },
  // 剧本导出：与桌面端 IPC 同一装配/打印/落盘实现（main/export/script-export），
  // 外部 AI 软件无需自己拼标题页与 A4 版式即可拿到可交付的 TXT/HTML/PDF
  {
    name: 'export_script',
    title: '导出剧本（TXT/HTML/PDF）',
    description: '把一个剧本项目导出为可交付文件（单集或全剧合并）。format=txt 纯文本、html 可打印网页、pdf 标准剧本版式（A4，含标题页与场次排版）。'
      + '单集传 path（作品内相对路径如 剧本/0001-夜雨.script，或作品目录内绝对路径）；全剧传 all=true（按集号自然序合并全部集）。'
      + 'outputPath 可选（绝对路径或作品内相对路径），缺省写到 <作品目录>/导出/<名称>.<ext>。'
      + 'PDF 由桌面应用打印生成，大篇幅全剧耗时更长。返回 { ok, novelId, path, format, episodeCount, bytes }。',
    parameters: {
      novelId: { type: 'string', required: true, description: '作品 ID（必须是剧本项目）' },
      format: { type: 'string', required: true, enum: ['txt', 'html', 'pdf'], description: '导出格式' },
      all: { type: 'boolean', description: 'true = 合并导出全剧；缺省导出单集（此时 path 必填）' },
      path: { type: 'string', description: '单集剧本路径（作品内相对路径或作品目录内绝对路径）' },
      outputPath: { type: 'string', description: '输出文件路径（绝对或作品内相对；缺省 <作品目录>/导出/<名称>.<ext>）' },
    },
    mutation: 'direct',
    run: exportScriptOperation,
  },
  // 工作空间任意文件与目录的完整操作（创建/编辑/读取/删除/移动/复制/搜索，全部绝对路径）
  ...workspaceFileCapabilities,
  // 软件内部信息（全局与项目记忆、代理/工具/技能/插件目录）与设置能力
  ...configCapabilities,
  // 内置创作事务能力的 MCP 暴露（剧本事务 script / 正文事务 chapter_write、chapter_patch /
  // 章节标题查重 / 改名扫描）：与内置工具同名同能力，事务闸门与版本快照同源；
  // 不暴露 generate_image（依赖软件内部图像模型）。
  ...externalAuthoringCapabilities.filter(capability => capability.name !== 'generate_image'),
]
