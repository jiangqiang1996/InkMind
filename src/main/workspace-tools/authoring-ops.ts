// 宿主创作事务的 MCP 适配执行体（内部模式与外部驱动模式共用）：
// 把内置会话已有的章节事务 / 剧本事务 / 字数统计 / 正文体检 / 章节标题查重 / 草稿 / 技能脚本
// 能力直接暴露给外部 AI 软件（MCP），不依赖内置模型或代理会话身份。
// 所有写操作仍复用既有事务实现（格式装配、字符完整性闸门、版本历史），不另写一套落盘口径。
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, stat, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { validateImageRequestOptions } from '../../shared/image-options.js'
import type { ImageGenerateRequest } from '../../shared/types/image.js'
import { countWords } from '../../shared/word-count.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { checkScriptRanges, describeScriptRangeFailures, isScriptPath, parseScript } from '../../shared/script-format.js'
import { isBodyPath } from '../../shared/body-format.js'
import { inspectBody, type BodyInspectMode, type FlavorLexicon } from '../../shared/body-inspect.js'
import { isSafePathSegment, isSafeRelativePath } from '../../shared/rel-path.js'
import { isTextFileName } from '../../shared/text-files.js'
import { describeError } from '../../shared/error-text.js'
import { runSkillScript, SkillScriptBoundaryError } from '../agent/skill-script-runner.js'
import { authorizeSkillScriptPath } from '../agent/skill-script-access.js'
import { resolveSkillDir, resolveSkillEnableState } from '../skills/skills-manager.js'
import { resolveFlavorLexicons, traditionalCharSet } from '../skills/body-inspect-context.js'
import { resolveChapterWordRange, resolveProjectWritingParams, resolveScriptRanges } from '../settings/writing-params.js'
import { checkChapterTitles, checkWorkspaceChapterTitles } from '../fs/chapter-title-check.js'
import type { ChapterTitleScope } from '../../shared/chapter-title-uniqueness.js'
import {
  writeWholeChapter,
  patchChapterBody,
  beginChapterDraft,
  appendChapterBlocks,
  commitChapterDraft,
  discardChapterDraft,
  chapterDraftSnapshot,
  chapterDraftWriteTarget,
  type ChapterPatchRange,
  type ChapterDraftOwner,
} from '../agent/chapter-draft.js'
import { writeWholeScript, patchScript, inspectScriptFile, type ScriptPatchRange } from '../agent/script-write.js'
import { resolveNovelTarget } from '../agent/novel-path.js'
import { getNovelRecord, listNovelRecords } from '../fs/novel-ops.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { assertCanonicalPathWithinRoot, assertCanonicalWorkspacePath, filesystemPathKey } from '../fs/workspace-path-guard.js'
import { draftsRootDir } from '../agent/global-mount-registry.js'
import { pathIsWithin, validatePath } from '../fs/path-fence.js'
import { isConfigPath } from '../agent/fs-access.js'
import { readTextIfExists } from '../fs/read-text.js'
import { lockViolation } from '../fs/lock-guard.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { emitGeneratedImages, generateImages, getEffectiveNovelMeta, hasImageModelConfigured } from '../image/image-service.js'
import { RenameOperations } from '../fs/rename-ops.js'
import { writeLog } from '../logger.js'

export const MCP_AGENT_ID = 'mcp'

async function workspaceRoot(): Promise<string> {
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  return root
}

interface ResolvedAuthoringTarget {
  novelId: string
  cwd: string
  relPath: string
  kind: WorkKind
}

function projectKindOf(record: { kind?: unknown } | null | undefined): WorkKind {
  return record?.kind === 'screenplay' ? 'screenplay' : 'novel'
}

function requireProjectKind(target: ResolvedAuthoringTarget, expected: WorkKind, action: string): void {
  if (target.kind === expected) return
  const actualLabel = target.kind === 'screenplay' ? '剧本' : '小说'
  const expectedLabel = expected === 'screenplay' ? '剧本' : '小说'
  throw new Error(`${action}仅适用于${expectedLabel}项目（当前作品为${actualLabel}项目）`)
}

async function assertAuthoringWriteUnlocked(cwd: string, relPath: string): Promise<void> {
  const reason = await lockViolation(cwd, relPath, 'write')
  if (reason) throw new Error(reason)
}

function normalizeRelInput(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function isInsidePath(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
}

/** 解析作品内路径：优先 novelId + 作品内相对路径；缺省时按工作空间相对路径首段或绝对路径反查作品。 */
export async function resolveAuthoringTarget(novelIdRaw: unknown, pathRaw: unknown, label = 'file_path'): Promise<ResolvedAuthoringTarget> {
  const root = await workspaceRoot()
  const novelId = typeof novelIdRaw === 'string' ? novelIdRaw.trim() : ''
  if (typeof pathRaw !== 'string' || !pathRaw.trim()) throw new Error(`缺少 ${label} 参数`)
  const rawPath = pathRaw.trim()
  if (novelId) {
    const record = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!record) throw new Error(`小说不存在：${novelId}`)
    let relPath: string
    if (isAbsolute(rawPath)) {
      if (!isInsidePath(record.path, rawPath)) throw new Error(`${label} 必须位于作品目录内`)
      relPath = normalizeRelInput(relative(record.path, resolve(rawPath)))
    } else {
      relPath = normalizeRelInput(rawPath)
      const first = relPath.split('/')[0]
      if (first && filesystemPathKey(first) === filesystemPathKey(record.id)) {
        relPath = relPath.split('/').slice(1).join('/')
      }
    }
    if (!relPath || !isSafeRelativePath(relPath)) throw new Error(`${label} 不是合法的作品内相对路径：${rawPath}`)
    return { novelId: record.id, cwd: record.path, relPath, kind: projectKindOf(record) }
  }
  if (isAbsolute(rawPath)) {
    const records = await listNovelRecords(root, getAppConfigPath())
    const record = records.find(item => isInsidePath(item.path, rawPath))
    if (!record) throw new Error(`${label} 不在任何作品目录内：${rawPath}`)
    const relPath = normalizeRelInput(relative(record.path, resolve(rawPath)))
    if (!relPath || !isSafeRelativePath(relPath)) throw new Error(`${label} 不是合法的作品内相对路径：${rawPath}`)
    return { novelId: record.id, cwd: record.path, relPath, kind: projectKindOf(record) }
  }
  const rel = normalizeRelInput(rawPath)
  const resolved = await resolveNovelTarget(root, rel, null)
  if (!resolved) {
    // 可能是工作空间内但在作品目录外的普通文件（如 临时/...）：返回工作空间域，调用方按需拒绝
    throw new Error(`${label} 必须带作品目录前缀（<作品目录>/...）或同时提供 novelId：${rawPath}`)
  }
  if (!resolved.relPath || !isSafeRelativePath(resolved.relPath)) throw new Error(`${label} 不是合法的作品内相对路径：${rawPath}`)
  const record = await getNovelRecord(root, resolved.novelId, getAppConfigPath())
  return { novelId: resolved.novelId, cwd: resolved.cwd, relPath: resolved.relPath, kind: projectKindOf(record) }
}

/** 解析工作空间内可读路径（支持绝对路径、工作空间相对路径；novelId 存在时按作品内相对路径补全）。
 *  所有分支统一走 canonical 根围栏：拒绝符号链接/junction 逃逸与 `.inkmind` 配置目录读取。 */
async function resolveWorkspaceFile(rawPath: unknown, novelIdRaw?: unknown): Promise<{ absPath: string; relPath: string }> {
  const root = await workspaceRoot()
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('缺少 path 参数')
  const raw = rawPath.trim()
  const novelId = typeof novelIdRaw === 'string' ? novelIdRaw.trim() : ''
  let absPath: string
  if (novelId && !isAbsolute(raw)) {
    const target = await resolveAuthoringTarget(novelId, raw, 'path')
    absPath = join(target.cwd, ...target.relPath.split('/'))
  } else if (isAbsolute(raw)) {
    if (!isInsidePath(root, raw)) throw new Error(`路径不在工作空间内：${raw}`)
    absPath = resolve(raw)
  } else {
    const normalized = normalizeRelInput(raw)
    if (!isSafeRelativePath(normalized)) throw new Error(`路径无效：${rawPath}`)
    absPath = resolve(root, normalized)
  }
  const checked = assertCanonicalWorkspacePath(root, absPath, { allowMissing: true, blockConfig: true })
  return { absPath: checked.absPath, relPath: checked.relativePath }
}

async function readScriptRanges(cwd?: string) {
  return resolveScriptRanges(cwd)
}

async function readChapterWordsRange(cwd?: string): Promise<{ min: number; max: number }> {
  return resolveChapterWordRange(cwd)
}

/** 按绝对路径定位所属作品（用于项目级写作参数的自动核对） */
async function owningProjectOf(absPath: string): Promise<{ cwd: string; relPath: string } | null> {
  const root = await workspaceRoot()
  const records = await listNovelRecords(root, getAppConfigPath())
  const record = records.find(item => item.path === absPath || isInsidePath(item.path, absPath))
  if (!record) return null
  return { cwd: record.path, relPath: normalizeRelInput(relative(record.path, absPath)) }
}

function scriptReceipt(written: Awaited<ReturnType<typeof writeWholeScript>>): Record<string, unknown> {
  const stats = written.stats
  const notes: string[] = []
  if (written.historyWarning) notes.push(written.historyWarning)
  const rangeFailures = written.range ? describeScriptRangeFailures(written.range) : []
  if (rangeFailures.length > 0) notes.push(...rangeFailures)
  return {
    filePath: written.filePath,
    scenes: stats?.scenes ?? 0,
    words: stats?.words ?? 0,
    dialogueWords: stats?.dialogueWords ?? 0,
    actionWords: stats?.actionWords ?? 0,
    estimatedSeconds: stats?.estimatedSeconds ?? 0,
    estimatedMinutes: stats?.estimatedMinutes ?? 0,
    sceneDurations: stats?.sceneDurations ?? [],
    characters: stats?.characters ?? [],
    locations: stats?.locations ?? [],
    range: written.range,
    rangeFailures,
    validation: { ok: written.range?.ok ?? true, formatOk: true, rangeOk: written.range?.ok ?? true, rangeFailures },
    addedLines: written.addedLines,
    removedLines: written.removedLines,
    ...(notes.length ? { notes } : {}),
  }
}

function parseScriptPatches(raw: unknown): ScriptPatchRange[] {
  if (!Array.isArray(raw)) throw new Error('patches 必须是补丁数组')
  return raw.map((item, index) => {
    const entry = item as { start_line?: unknown; end_line?: unknown; text?: unknown }
    if (typeof entry?.start_line !== 'number' || typeof entry?.end_line !== 'number') {
      throw new Error(`第 ${index + 1} 个补丁缺 start_line / end_line（1 起行号，含端点）`)
    }
    if (typeof entry.text !== 'string') throw new Error(`第 ${index + 1} 个补丁缺 text`)
    return { startLine: entry.start_line, endLine: entry.end_line, text: entry.text }
  })
}

function parseChapterPatches(raw: unknown): ChapterPatchRange[] {
  if (!Array.isArray(raw)) throw new Error('patches 必须是补丁数组')
  return raw.map((item, index) => {
    const entry = item as { start_line?: unknown; end_line?: unknown; text?: unknown }
    if (typeof entry?.start_line !== 'number' || typeof entry?.end_line !== 'number') {
      throw new Error(`第 ${index + 1} 个补丁缺 start_line / end_line（1 起行号，含端点）`)
    }
    if (typeof entry.text !== 'string') throw new Error(`第 ${index + 1} 个补丁缺 text`)
    return { startLine: entry.start_line, endLine: entry.end_line, text: entry.text }
  })
}

function mcpTaskId(): string {
  return `mcp:${randomUUID()}`
}

function targetAbsPath(target: ResolvedAuthoringTarget): string {
  return join(target.cwd, ...target.relPath.split('/'))
}

export async function scriptOperation(args: Record<string, unknown>): Promise<unknown> {
  const action = typeof args.action === 'string' ? args.action.trim() : ''
  if (action === 'limits') {
    const root = await workspaceRoot()
    const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
    if (!novelId) throw new Error('缺少 novelId 参数（剧本时长口径需要指定作品）')
    const record = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!record) throw new Error(`小说不存在：${novelId}`)
    requireProjectKind({ novelId: record.id, cwd: record.path, relPath: '', kind: projectKindOf(record) }, 'screenplay', '剧本时长口径')
    const payload = await resolveProjectWritingParams(record.path, 'screenplay')
    const range = payload.effective['screenplay.episodeSeconds'] ?? { min: 0, max: C().writing.rangeMaxValue }
    return {
      episodeSeconds: { min: range.min, max: range.max },
      maxSeconds: range.max,
      source: payload.sources['screenplay.episodeSeconds'] ?? 'factory',
      revision: payload.revision,
      enforced: true,
      sceneSeconds: { enforced: false, note: '单场时长只按正文自动估算展示，用于节奏参考，不参与校验。' },
      note: '唯一硬约束是整集总时长区间（各场自动估算时长之和）；剧本字数、场数与单场时长不设门槛。',
    }
  }
  if (action === 'write') {
    const target = await resolveAuthoringTarget(args.novelId, args.file_path)
    requireProjectKind(target, 'screenplay', '剧本写入')
    if (!isScriptPath(target.relPath)) throw new Error(`只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径`)
    if (typeof args.content !== 'string' || !args.content.trim()) throw new Error('缺少 content 参数（整集剧本）')
    await assertAuthoringWriteUnlocked(target.cwd, target.relPath)
    const baseline = await readTextIfExists(targetAbsPath(target))
    const ranges = await readScriptRanges(target.cwd)
    const written = await writeWholeScript({ novelId: target.novelId, cwd: target.cwd }, target.relPath, args.content, {
      agentId: MCP_AGENT_ID,
      taskId: mcpTaskId(),
      baseline,
      ranges,
    })
    if (!written.ok) throw new Error(written.reason ?? '剧本写入失败')
    writeLog('info', 'mcp-server', `[mcp-script] whole_written novel=${target.novelId} file=${target.relPath} scenes=${written.stats?.scenes ?? 0}`)
    return scriptReceipt(written)
  }
  if (action === 'patch') {
    const target = await resolveAuthoringTarget(args.novelId, args.file_path)
    requireProjectKind(target, 'screenplay', '剧本修补')
    if (!isScriptPath(target.relPath)) throw new Error(`只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径`)
    const patches = parseScriptPatches(args.patches)
    await assertAuthoringWriteUnlocked(target.cwd, target.relPath)
    const ranges = await readScriptRanges(target.cwd)
    const patched = await patchScript({ novelId: target.novelId, cwd: target.cwd }, target.relPath, patches, {
      agentId: MCP_AGENT_ID,
      taskId: mcpTaskId(),
      ranges,
    })
    if (!patched.ok) throw new Error(patched.reason ?? '剧本修补失败')
    writeLog('info', 'mcp-server', `[mcp-script] patched novel=${target.novelId} file=${target.relPath} patches=${patches.length}`)
    return scriptReceipt(patched)
  }
  if (action === 'inspect') {
    const rawPaths = args.paths
    const paths: string[] = Array.isArray(rawPaths)
      ? rawPaths.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
      : typeof rawPaths === 'string'
        ? rawPaths.split(',').map(item => item.trim()).filter(Boolean)
        : []
    if (paths.length === 0) throw new Error('缺少 paths 参数（剧本文件路径，多个用逗号分隔）')
    if (paths.length > 20) throw new Error('单次最多检查 20 个剧本文件')
    let summaryRanges = await readScriptRanges()
    let summaryInitialized = false
    let allValid = true
    const files: Array<Record<string, unknown>> = []
    for (const rawPath of paths) {
      try {
        const target = await resolveAuthoringTarget(args.novelId, rawPath, 'paths')
        requireProjectKind(target, 'screenplay', '剧本体检')
        if (!isScriptPath(target.relPath)) {
          allValid = false
          files.push({ path: rawPath, error: `只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径` })
          continue
        }
        const targetRanges = await readScriptRanges(target.cwd)
        if (!summaryInitialized) {
          summaryRanges = targetRanges
          summaryInitialized = true
        }
        const inspected = await inspectScriptFile({ novelId: target.novelId, cwd: target.cwd }, target.relPath, targetRanges)
        if (!inspected.ok) {
          allValid = false
          files.push({ path: rawPath, error: inspected.reason })
          continue
        }
        const doc = inspected.doc
        const rangeFailures = describeScriptRangeFailures(inspected.range)
        const formatOk = !doc.issues.some(issue => issue.severity === 'error')
        const valid = formatOk && inspected.range.ok
        if (!valid) allValid = false
        files.push({
          path: rawPath,
          ok: valid,
          formatOk,
          rangeOk: inspected.range.ok,
          scenes: doc.stats.scenes,
          words: doc.stats.words,
          dialogueWords: doc.stats.dialogueWords,
          actionWords: doc.stats.actionWords,
          estimatedSeconds: doc.stats.estimatedSeconds,
          estimatedMinutes: doc.stats.estimatedMinutes,
          sceneDurations: doc.stats.sceneDurations,
          characters: doc.stats.characters,
          locations: doc.stats.locations,
          interiorScenes: doc.stats.interiorScenes,
          exteriorScenes: doc.stats.exteriorScenes,
          range: inspected.range,
          rangeFailures,
          validation: { ok: valid, formatOk, rangeOk: inspected.range.ok, rangeFailures },
          issues: doc.issues,
          sceneList: doc.scenes.map(scene => ({
            number: scene.number,
            heading: scene.heading,
            cast: scene.cast,
            words: scene.words,
            estimatedSeconds: scene.estimatedSeconds,
            timing: scene.timing,
            startLine: scene.startLine,
            endLine: scene.endLine,
          })),
        })
      } catch (error) {
        allValid = false
        files.push({ path: rawPath, error: describeError(error) })
      }
    }
    return { files, range: summaryRanges, ok: allValid }
  }
  throw new Error('action 必须是 limits / write / patch / inspect')
}

export async function chapterWriteOperation(args: Record<string, unknown>): Promise<unknown> {
  const target = await resolveAuthoringTarget(args.novelId, args.file_path)
  requireProjectKind(target, 'novel', '章节写入')
  if (typeof args.content !== 'string' || !args.content.trim()) throw new Error('缺少 content 参数（整章文本）')
  await assertAuthoringWriteUnlocked(target.cwd, target.relPath)
  const baseline = await readTextIfExists(targetAbsPath(target))
  const range = await readChapterWordsRange(target.cwd)
  const written = await writeWholeChapter({ novelId: target.novelId, cwd: target.cwd }, target.relPath, args.content, {
    agentId: MCP_AGENT_ID,
    taskId: mcpTaskId(),
    baseline,
    range,
  })
  if (!written.ok) throw new Error(written.reason ?? '整章写入失败')
  const notes: string[] = []
  if (written.historyWarning) notes.push(written.historyWarning)
  if (written.range && !written.range.within) notes.push(`字数 ${written.words ?? 0} 不在 ${written.range.min}-${written.range.max} 区间`)
  writeLog('info', 'mcp-server', `[mcp-chapter] whole_written novel=${target.novelId} file=${target.relPath} words=${written.words ?? 0}`)
  return {
    filePath: target.relPath,
    blocks: written.blocks,
    words: written.words,
    range: written.range,
    addedLines: written.addedLines,
    removedLines: written.removedLines,
    ...(notes.length ? { notes } : {}),
  }
}

export async function chapterPatchOperation(args: Record<string, unknown>): Promise<unknown> {
  const target = await resolveAuthoringTarget(args.novelId, args.file_path)
  requireProjectKind(target, 'novel', '章节修补')
  const patches = parseChapterPatches(args.patches)
  await assertAuthoringWriteUnlocked(target.cwd, target.relPath)
  const patched = await patchChapterBody({ novelId: target.novelId, cwd: target.cwd }, target.relPath, patches, {
    agentId: MCP_AGENT_ID,
    taskId: mcpTaskId(),
  })
  if (!patched.ok) throw new Error(patched.reason ?? '修补失败')
  writeLog('info', 'mcp-server', `[mcp-chapter] patched novel=${target.novelId} file=${target.relPath} patches=${patches.length}`)
  return {
    filePath: target.relPath,
    patched: patched.patched,
    words: patched.words,
    addedLines: patched.addedLines,
    removedLines: patched.removedLines,
    ...(patched.historyWarning ? { notes: [patched.historyWarning] } : {}),
  }
}

/** 每次 chapter_begin 生成独立归属并登记在草稿句柄表：不同外部客户端互不覆盖，空闲超时自动放弃，
 *  提交/放弃后随草稿生命周期摘除，避免占位永久残留。 */
const mcpDraftOwners = new Map<string, { ownerTaskId: string; lastTouchedAt: number }>()

function pruneExpiredMcpDrafts(now = Date.now()): void {
  const ttl = C().mcpServer.authoringDraftTtlMs
  for (const [draftId, entry] of mcpDraftOwners) {
    if (now - entry.lastTouchedAt <= ttl) continue
    const target = chapterDraftWriteTarget(draftId)
    if (!target) {
      mcpDraftOwners.delete(draftId)
      continue
    }
    const owner: ChapterDraftOwner = { novelId: target.novelId, cwd: target.cwd, ownerTaskId: entry.ownerTaskId }
    if (discardChapterDraft(draftId, owner)) mcpDraftOwners.delete(draftId)
  }
}

function chapterDraftOwner(draftId: string): ChapterDraftOwner | null {
  pruneExpiredMcpDrafts()
  const entry = mcpDraftOwners.get(draftId)
  if (!entry) return null
  const target = chapterDraftWriteTarget(draftId)
  if (!target) {
    mcpDraftOwners.delete(draftId)
    return null
  }
  entry.lastTouchedAt = Date.now()
  return { novelId: target.novelId, cwd: target.cwd, ownerTaskId: entry.ownerTaskId }
}

export async function chapterBeginOperation(args: Record<string, unknown>): Promise<unknown> {
  pruneExpiredMcpDrafts()
  const target = await resolveAuthoringTarget(args.novelId, args.file_path)
  requireProjectKind(target, 'novel', '章节草稿')
  await assertAuthoringWriteUnlocked(target.cwd, target.relPath)
  const ownerTaskId = mcpTaskId()
  const owner: ChapterDraftOwner = { novelId: target.novelId, cwd: target.cwd, ownerTaskId }
  const begun = beginChapterDraft(owner, { novelId: target.novelId, cwd: target.cwd }, target.relPath)
  if (!begun.ok) throw new Error(begun.reason)
  mcpDraftOwners.set(begun.draftId, { ownerTaskId, lastTouchedAt: Date.now() })
  return { draftId: begun.draftId, filePath: target.relPath }
}

export async function chapterAppendOperation(args: Record<string, unknown>): Promise<unknown> {
  const draftId = typeof args.draftId === 'string' ? args.draftId.trim() : typeof args.draft_id === 'string' ? args.draft_id.trim() : ''
  if (!draftId) throw new Error('缺少 draftId 参数')
  if (!Array.isArray(args.blocks)) throw new Error('blocks 必须是段落数组')
  const owner = chapterDraftOwner(draftId)
  if (!owner) throw new Error(C().uiMessages.chapterDraftNotFound)
  const outcome = appendChapterBlocks(draftId, args.blocks as string[], owner)
  if (!outcome.ok) throw new Error(outcome.reason)
  const snapshot = chapterDraftSnapshot(draftId)
  return {
    accepted: outcome.acceptedCount,
    rejected: outcome.receipts.filter(item => !item.accepted).length,
    receipts: outcome.receipts,
    totalBlocks: snapshot?.blockCount ?? 0,
    hardStopped: outcome.hardStopped,
  }
}

export async function chapterCommitOperation(args: Record<string, unknown>): Promise<unknown> {
  const draftId = typeof args.draftId === 'string' ? args.draftId.trim() : typeof args.draft_id === 'string' ? args.draft_id.trim() : ''
  if (!draftId) throw new Error('缺少 draftId 参数')
  const owner = chapterDraftOwner(draftId)
  if (!owner) throw new Error(C().uiMessages.chapterDraftNotFound)
  const range = await readChapterWordsRange(owner.cwd)
  const committed = await commitChapterDraft(draftId, { agentId: MCP_AGENT_ID, taskId: owner.ownerTaskId, range, owner })
  if (!committed.ok) throw new Error(committed.reason ?? '提交草稿失败')
  if (!chapterDraftSnapshot(draftId)) mcpDraftOwners.delete(draftId)
  const notes: string[] = []
  if (committed.historyWarning) notes.push(committed.historyWarning)
  if (committed.range && !committed.range.within) notes.push(`字数 ${committed.words ?? 0} 不在 ${committed.range.min}-${committed.range.max} 区间`)
  return {
    filePath: committed.filePath,
    words: committed.words,
    range: committed.range,
    addedLines: committed.addedLines,
    removedLines: committed.removedLines,
    ...(notes.length ? { notes } : {}),
  }
}

export async function chapterAbortOperation(args: Record<string, unknown>): Promise<unknown> {
  const draftId = typeof args.draftId === 'string' ? args.draftId.trim() : typeof args.draft_id === 'string' ? args.draft_id.trim() : ''
  if (!draftId) throw new Error('缺少 draftId 参数')
  const snapshot = chapterDraftSnapshot(draftId)
  if (!snapshot) throw new Error(C().uiMessages.chapterDraftNotFound)
  if (snapshot.committing) throw new Error(C().uiMessages.chapterDraftCommitting)
  const owner = chapterDraftOwner(draftId)
  if (!owner) throw new Error(C().uiMessages.chapterDraftNotFound)
  if (!discardChapterDraft(draftId, owner)) throw new Error(C().uiMessages.chapterDraftNotOwned)
  mcpDraftOwners.delete(draftId)
  return { aborted: true, draftId }
}

export async function generateImageOperation(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : typeof args.novel_id === 'string' ? args.novel_id.trim() : ''
  if (!novelId) throw new Error('缺少 novelId 参数（目标作品 ID）')
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在：${novelId}`)
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt) throw new Error('缺少 prompt 参数')
  if (prompt.length > C().misc.promptMaxLength) throw new Error('图片提示词超长')
  const isEdit = args.mode === 'image-edit' || (typeof args.mask_image === 'string' && args.mask_image.trim() !== '')
  const mode = args.mode
  const validModes = ['auto', 'text-to-image', 'image-to-image', 'image-edit']
  if (mode !== undefined && (typeof mode !== 'string' || !validModes.includes(mode))) {
    throw new Error(`图片模式参数无效（可选：${validModes.join('、')}）`)
  }
  const resolveRel = (value: unknown, label: string): string => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}参数无效`)
    const target = validatePath(record.path, value.trim())
    if (isConfigPath(target.canonicalRel)) throw new Error(`${INKMIND_DIR} 配置目录不可写入: ${target.normalizedRel}`)
    return target.normalizedRel
  }
  let referencePaths: string[] | undefined
  if (args.reference_images !== undefined) {
    if (!Array.isArray(args.reference_images)) throw new Error('参考图路径参数无效')
    referencePaths = args.reference_images.map((item) => resolveRel(item, '参考图路径'))
  }
  const maskPath = args.mask_image === undefined ? undefined : resolveRel(args.mask_image, '蒙版图路径')
  // 与服务侧/内置工具同一校验单源：枚举值域、压缩率、user、cover_text 一次裁决
  validateImageRequestOptions({
    quality: args.quality,
    style: args.style,
    background: args.background,
    outputFormat: args.output_format,
    outputCompression: args.output_compression,
    moderation: args.moderation,
    inputFidelity: args.input_fidelity,
    user: args.user,
    coverText: args.cover_text,
  })
  if (isEdit && (!referencePaths || referencePaths.length === 0)) throw new Error('图片编辑必须提供 reference_images 底图')
  const outputDir = resolveRel(args.output_dir ?? C().imageGeneration.outputDir, '输出目录')
  const requestedModel = typeof args.model === 'string' ? args.model : undefined
  if (!(await hasImageModelConfigured(join(root, '.inkmind'), requestedModel))) throw new Error(C().imageGeneration.notConfiguredMessage)
  const coverText = isEdit ? args.cover_text === true : args.cover_text !== false
  let title = typeof args.title === 'string' && args.title.trim() ? args.title : undefined
  let author = typeof args.author === 'string' && args.author.trim() ? args.author : undefined
  if (coverText) {
    const meta = await getEffectiveNovelMeta(novelId).catch(() => null)
    title = title ?? meta?.title
    author = author ?? meta?.author
  }
  const request: ImageGenerateRequest = {
    novelId,
    prompt,
    ...(typeof mode === 'string' ? { mode: mode as ImageGenerateRequest['mode'] } : isEdit ? { mode: 'image-edit' as const } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(isEdit || args.cover_text !== undefined ? { coverText } : {}),
    ...(requestedModel !== undefined ? { modelId: requestedModel } : {}),
    ...(typeof args.size === 'string' ? { size: args.size } : {}),
    ...(typeof args.n === 'number' ? { n: args.n } : {}),
    ...(typeof args.seed === 'number' ? { seed: args.seed } : {}),
    ...(referencePaths !== undefined ? { referencePaths } : {}),
    ...(maskPath !== undefined ? { maskPath } : {}),
    ...(typeof args.quality === 'string' ? { quality: args.quality as ImageGenerateRequest['quality'] } : {}),
    ...(typeof args.style === 'string' ? { style: args.style as ImageGenerateRequest['style'] } : {}),
    ...(typeof args.background === 'string' ? { background: args.background as ImageGenerateRequest['background'] } : {}),
    ...(typeof args.output_format === 'string' ? { outputFormat: args.output_format as ImageGenerateRequest['outputFormat'] } : {}),
    ...(typeof args.output_compression === 'number' ? { outputCompression: args.output_compression } : {}),
    ...(typeof args.moderation === 'string' ? { moderation: args.moderation as ImageGenerateRequest['moderation'] } : {}),
    ...(typeof args.input_fidelity === 'string' ? { inputFidelity: args.input_fidelity as ImageGenerateRequest['inputFidelity'] } : {}),
    ...(typeof args.user === 'string' && args.user.trim() ? { user: args.user } : {}),
    outputDir,
  }
  const outcome = await generateImages(request)
  emitGeneratedImages(novelId, outcome.files, outcome.model, 'tool')
  writeLog('info', 'mcp-server', `[mcp-image] generated novel=${novelId} files=${outcome.files.length} model=${outcome.model}`)
  return { files: outcome.files, model: outcome.model, warnings: outcome.warnings }
}

/** MCP 只读扫描独立快照池：不外溢桌面端确认对话框的共享快照表，避免外部轮询挤掉用户待确认快照 */
const externalRenameScans = new RenameOperations()

export async function renameScanOperation(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  if (!novelId) throw new Error('缺少 novelId 参数（改名扫描需要指定作品）')
  const record = await getNovelRecord(root, novelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在：${novelId}`)
  const oldName = typeof args.oldName === 'string' ? args.oldName.trim() : ''
  if (!oldName) throw new Error('缺少 oldName 参数')
  const response = await externalRenameScans.scan(
    { cwd: record.path, novelId: record.id, senderId: -1 },
    { oldName },
  )
  if (!response.success) throw new Error(response.reason)
  return {
    ok: true,
    scanId: response.scanId,
    expiresAt: response.expiresAt,
    truncated: response.truncated,
    hitCount: response.hits.length,
    hits: response.hits,
    skipped: response.skipped,
    note: '只读扫描结果；替换由墨灵桌面端的改名确认对话框执行，本工具不提供模型可调用的应用入口。',
  }
}

export async function countWordsOperation(args: Record<string, unknown>): Promise<unknown> {
  const rawPath = args.path
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('缺少 path 参数')
  const min = typeof args.min === 'number' ? args.min : undefined
  const max = typeof args.max === 'number' ? args.max : undefined
  if (min !== undefined && max !== undefined && min > max) throw new Error(`字数区间反了：min=${min} 大于 max=${max}`)
  const resolved = await resolveWorkspaceFile(rawPath, args.novelId)
  const info = await stat(resolved.absPath).catch(() => null)
  if (resolved.relPath === '') throw new Error('路径无效')
  if (!info) throw new Error(`文件不存在: ${resolved.relPath}`)
  const readOne = async (absPath: string, relPath: string): Promise<{ path: string; words: number } | { path: string; error: string }> => {
    try {
      const statInfo = await stat(absPath)
      if (statInfo.size > C().limits.readMaxBytes) return { path: relPath, error: `文件过大（${statInfo.size} 字节，上限 ${C().limits.readMaxBytes} 字节）` }
      const content = await readFile(absPath, 'utf-8')
      return { path: relPath, words: countWords(content) }
    } catch (error) {
      return { path: relPath, error: describeError(error) }
    }
  }
  const files: Array<{ path: string; words: number } | { path: string; error: string }> = []
  let omitted = 0
  let single = false
  if (info.isDirectory()) {
    const pattern = compiledRegex(C().validation.contextTextFilePattern)
    const entries = (await readdir(resolved.absPath, { withFileTypes: true }))
      .filter(entry => entry.isFile() && !entry.name.startsWith('.') && isSafeRelativePath(entry.name))
      .filter(entry => pattern.test(entry.name))
      .map(entry => entry.name)
      .sort(compareNaturalName)
    const limit = C().limits.countWordsMaxDirEntries
    omitted = Math.max(0, entries.length - limit)
    for (const name of entries.slice(0, limit)) {
      const relPath = resolved.relPath === '.' ? name : `${resolved.relPath}/${name}`
      files.push(await readOne(join(resolved.absPath, name), relPath))
    }
  } else {
    single = true
    files.push(await readOne(resolved.absPath, resolved.relPath))
  }
  const counted = files.filter((item): item is { path: string; words: number } => 'words' in item)
  const total = counted.reduce((sum, item) => sum + item.words, 0)
  /** 唯一硬约束是单集总时长区间（各场估算之和）；单场时长仅展示，字数与场数只统计 */
  let autoRangeKind: 'chapter' | undefined
  let autoRange: { min: number; max: number } | undefined
  if (min === undefined && max === undefined && single && counted.length === 1) {
    const owning = await owningProjectOf(resolved.absPath)
    const rel = owning?.relPath ?? resolved.relPath.replace(/\\/g, '/')
    if (isScriptPath(rel)) {
      // 剧本只设单集时长门槛，不按字数自动核对：此处不设 autoRange
    } else if (isBodyPath(rel)) {
      autoRange = await readChapterWordsRange(owning?.cwd)
      autoRangeKind = 'chapter'
    }
  }
  const effectiveMin = min ?? autoRange?.min
  const effectiveMax = max ?? autoRange?.max
  const autoApplied = min === undefined && max === undefined && autoRange !== undefined
  const lower = effectiveMin ?? 0
  const upper = effectiveMax ?? Number.POSITIVE_INFINITY
  const within = counted.length > 0 && total >= lower && total <= upper
  const range = {
    ...(effectiveMin !== undefined ? { min: effectiveMin } : {}),
    ...(effectiveMax !== undefined ? { max: effectiveMax } : {}),
  }
  return {
    files,
    total,
    ...(omitted > 0 ? { truncated: true, omitted } : {}),
    ...(effectiveMin !== undefined || effectiveMax !== undefined ? { within, range } : {}),
    ...(autoApplied ? { autoRange: autoRangeKind } : {}),
  }
}

export async function inspectBodyOperation(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const rawPaths = args.paths
  const paths = Array.isArray(rawPaths)
    ? rawPaths.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : typeof rawPaths === 'string'
      ? rawPaths.split(',').map(item => item.trim()).filter(Boolean)
      : []
  if (paths.length === 0) throw new Error('缺少 paths 参数')
  const mode = args.mode
  if (mode !== 'format' && mode !== 'flavor') throw new Error('mode 只能是 format / flavor（字数统计请用 count_words）')
  const limit = C().bodyInspect.inspectMaxFiles
  if (paths.length > limit) throw new Error(`一次最多体检 ${limit} 个文件，当前 ${paths.length} 个，请分批调用`)
  let lexicon: FlavorLexicon | undefined
  if (mode === 'flavor') {
    const lexicons = await resolveFlavorLexicons(join(root, '.inkmind'), [C().bodyInspect.aiFlavorLexiconPath])
    lexicon = lexicons.get(C().bodyInspect.aiFlavorLexiconPath)?.lexicon
    if (!lexicon) {
      return {
        mode,
        unavailable: true,
        reason: 'AI 味词库不可用（技能已停用或词库缺失），本次不给出 AI 味结论',
        files: [],
      }
    }
  }
  const traditionalChars = await traditionalCharSet()
  const files: Array<{ path: string; inspection: unknown; error?: string; screenplay?: unknown }> = []
  for (const path of paths) {
    try {
      const resolved = await resolveWorkspaceFile(path, args.novelId)
      const info = await stat(resolved.absPath)
      if (!info.isFile()) { files.push({ path: resolved.relPath, inspection: null, error: '不是文件' }); continue }
      if (info.size > C().bodyInspect.inspectMaxFileBytes) {
        files.push({ path: resolved.relPath, inspection: null, error: `文件过大（${info.size} 字节，上限 ${C().bodyInspect.inspectMaxFileBytes} 字节）` })
        continue
      }
      const content = await readFile(resolved.absPath, 'utf-8')
      const owning = await owningProjectOf(resolved.absPath)
      const inspectRel = owning?.relPath ?? resolved.relPath
      const inspection = inspectBody(content, mode as BodyInspectMode, {
        ...(mode === 'flavor' ? { lexicon } : {}),
        traditionalChars,
        path: inspectRel,
      })
      let screenplay: Record<string, unknown> | undefined
      if (mode === 'format' && isScriptPath(inspectRel)) {
        const doc = parseScript(content, { fileName: inspectRel.slice(inspectRel.lastIndexOf('/') + 1) })
        const range = checkScriptRanges(doc.stats, await resolveScriptRanges(owning?.cwd))
        screenplay = { range, rangeFailures: describeScriptRangeFailures(range), ok: range.ok }
      }
      files.push({ path: resolved.relPath, inspection, ...(screenplay ? { screenplay } : {}) })
    } catch (error) {
      files.push({ path, inspection: null, error: describeError(error) })
    }
  }
  return { mode, files }
}

export async function checkChapterTitlesOperation(args: Record<string, unknown>): Promise<unknown> {
  const rawScope = args.scope === undefined ? 'all' : args.scope
  if (rawScope !== 'outline' && rawScope !== 'body' && rawScope !== 'all') {
    throw new Error(C().chapterTitleUniqueness.invalidScopeMessage)
  }
  const scope = rawScope as ChapterTitleScope
  const root = await workspaceRoot()
  const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
  if (novelId) {
    const record = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!record) throw new Error(`小说不存在：${novelId}`)
    return checkChapterTitles(record.path, scope)
  }
  return checkWorkspaceChapterTitles(root, scope)
}

export async function saveDraftOperation(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const draftName = typeof args.draftName === 'string' ? args.draftName.trim() : ''
  const fileName = typeof args.fileName === 'string' ? args.fileName.trim() : ''
  if (!draftName) throw new Error('缺少 draftName 参数')
  if (!fileName) throw new Error('缺少 fileName 参数')
  if (typeof args.content !== 'string' || !args.content.trim()) throw new Error('content 不能为空')
  for (const [label, value] of [['draftName', draftName], ['fileName', fileName]] as const) {
    if (!isSafePathSegment(value)) throw new Error(`${label} 含非法字符: ${value}`)
  }
  if (!isTextFileName(fileName)) throw new Error(`草稿文件仅支持文本扩展名: ${fileName}`)
  const maxBytes = C().limits.readMaxBytes
  if (Buffer.byteLength(args.content, 'utf8') > maxBytes) {
    throw new Error(`草稿内容过大（上限 ${maxBytes} 字节）`)
  }
  const target = join(draftsRootDir(join(root, '.inkmind')), draftName, fileName)
  assertCanonicalPathWithinRoot(root, target, { allowMissing: true, blockConfig: false })
  await mkdir(dirname(target), { recursive: true })
  assertCanonicalPathWithinRoot(root, target, { allowMissing: true, blockConfig: false })
  await writeTextAtomically(target, args.content)
  return { ok: true, draftName, fileName, chars: args.content.length }
}

export async function runSkillScriptOperation(args: Record<string, unknown>): Promise<unknown> {
  const root = await workspaceRoot()
  const agentDir = join(root, '.inkmind')
  const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
  const script = typeof args.script === 'string' ? args.script.trim() : ''
  if (!skillId) throw new Error('缺少 skillId 参数')
  if (!script) throw new Error('script 不能为空（技能包内相对路径，如 scripts/ledger-check.mjs）')
  const state = await resolveSkillEnableState(agentDir, skillId)
  if (!state) throw new Error(`技能不存在或未安装：${skillId}`)
  if (!state.enabled) throw new Error(`技能已被停用：${skillId}`)
  const skillDir = await resolveSkillDir(agentDir, skillId)
  if (!skillDir) throw new Error(`技能 ${skillId} 不是目录形态（单文件技能没有可执行脚本）`)
  const scriptPath = resolve(skillDir, script)
  let realSkillDir: string
  let realScriptPath: string
  try {
    realSkillDir = realpathSync(skillDir)
    realScriptPath = realpathSync(scriptPath)
  } catch {
    throw new Error(`脚本不存在或无法解析：skill=${skillId} script=${script}`)
  }
  if (!pathIsWithin(realSkillDir, realScriptPath)) throw new Error(`脚本越出技能包目录：skill=${skillId} script=${script}`)
  const scriptArgs = Array.isArray(args.args) ? args.args.filter((item): item is string => typeof item === 'string') : []
  const tunables = C().skillScript
  try {
    const outcome = await runSkillScript({
      scriptPath: realScriptPath,
      args: scriptArgs,
      cwd: root,
      timeoutMs: tunables.timeoutMs,
      maxOutputBytes: tunables.maxOutputBytes,
      authorizePathArg: (relativePath, mode) => authorizeSkillScriptPath(root, relativePath, mode),
    })
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr }
  } catch (error) {
    if (error instanceof SkillScriptBoundaryError) throw new Error(describeError(error))
    throw error
  }
}


