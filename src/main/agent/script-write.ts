// 剧本事务：.script 整集写入与按行修补（AI 唯一写入车道）。
//
// 与章节事务同构的宿主职责：
// - 解析 + 归一化（场号重排、头/场/块规范形态）后才落盘；
// - 字符完整性闸门（与正文共用 shared/text-integrity）；
// - 一次原子写 + 一个版本快照（version repository，与章节/文件工具同一历史）；
// - 返回场数/字数/预计时长与短剧区间核对，供模型自检与工作流判定。
// 作者手编不经过本模块（编辑器只体检，不改原文）。
import { readFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import {
  checkScriptRanges,
  describeScriptRangeFailures,
  isScriptPath,
  normalizeScriptContent,
  parseScript,
  serializeScript,
  type ScriptDocument,
  type ScriptRangeCheck,
  type ScriptRanges,
} from '../../shared/script-format.js'
import { hashString } from '../../shared/hash.js'
import { inspectText, textIntegrityMessage } from '../../shared/text-integrity.js'
import { loadVersionRepository } from './version-repository-loader.js'
import { historyFailureOf } from './history-failure.js'
import { lineChanges } from './version-paths.js'
import { resolveEntryAbsPath } from '../fs/file-ops.js'
import { readTextIfExists } from '../fs/read-text.js'
import { validatePath } from '../fs/path-fence.js'
import { writeLog } from '../logger.js'
import { describeError } from '../../shared/error-text.js'

export interface ScriptWriteDomain {
  novelId: string
  cwd: string
}

export interface ScriptPatchRange {
  startLine: number
  endLine: number
  text: string
}

export interface ScriptWriteResult {
  ok: boolean
  filePath?: string
  stats?: ScriptDocument['stats']
  range?: ScriptRangeCheck
  addedLines?: number
  removedLines?: number
  reason?: string
  historyWarning?: string
  fileChange?: FileChangeSummary
  content?: string
  operation?: 'create' | 'replace'
}

function rejectReason(doc: ScriptDocument): string | null {
  const blocking = doc.issues.filter(item => item.severity === 'error' && item.code !== 'scene-number-duplicate')
  if (blocking.length === 0) return null
  return blocking.map(item => `第 ${item.line} 行：${item.message}`).join('；')
}

function integrityReason(content: string): string | null {
  const findings = inspectText(content)
  if (findings.length === 0) return null
  return findings.map(textIntegrityMessage).join('；')
}

/** 补/刷新血缘指纹。整集重写（refreshSources）把来源指纹更新为当前源内容，重新改编后
 *  才能从「源已更新」回到「已同步」；局部修补只补缺失值，避免改个错别字就宣称已重新改编。
 *  `已小说化` 只在缺失时补：目标章节的外部改动仍应显示「源已更新」。
 *  指纹是宿主可复核的事实，不能要求模型猜测；路径经文件域围栏与 .inkmind 拒绝后才读取。 */
async function stampLineageHashes(
  cwd: string,
  content: string,
  fileName: string,
  options: { refreshSources?: boolean } = {},
): Promise<string> {
  const doc = parseScript(content, { fileName })
  let changed = false
  const stamp = async (ref: { path: string; hash: string }): Promise<void> => {
    try {
      const target = resolveEntryAbsPath(cwd, ref.path.replace(/\\/g, '/'))
      const source = await readFile(target.absPath, 'utf-8')
      const hash = hashString(source).slice(0, 8)
      if (ref.hash !== hash) {
        ref.hash = hash
        changed = true
      }
    } catch {
      // 来源尚不存在/不可读：保留原记录（缺失时即「未记录版本」），由作者或后续改编补齐
    }
  }
  for (const ref of doc.header.sources) {
    if (ref.hash && options.refreshSources !== true) continue
    await stamp(ref)
  }
  for (const ref of doc.header.novelized) {
    if (ref.hash) continue
    await stamp(ref)
  }
  return changed ? serializeScript(doc) : content
}

/** 整集写入：解析 → 结构性错误拒收 → 归一化 → 完整性闸门 → 版本仓库原子写 */
export async function writeWholeScript(
  domain: ScriptWriteDomain,
  relPath: string,
  content: string,
  options: { agentId: string; taskId: string; baseline?: string | null; ranges?: ScriptRanges },
): Promise<ScriptWriteResult> {
  if (!isScriptPath(relPath)) {
    return { ok: false, reason: `只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径` }
  }
  let target: { absPath: string; normalizedRel: string }
  try {
    target = validatePath(domain.cwd, relPath)
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
  const parsed = parseScript(content, { fileName: target.normalizedRel })
  const structural = rejectReason(parsed)
  if (structural) return { ok: false, reason: `剧本格式错误：${structural}` }

  const normalized = normalizeScriptContent(content, { fileName: target.normalizedRel })
  const finalContent = await stampLineageHashes(domain.cwd, normalized, target.normalizedRel, { refreshSources: true })
  const finalDoc = parseScript(finalContent, { fileName: target.normalizedRel })
  const integrity = integrityReason(finalContent)
  if (integrity) return { ok: false, reason: `字符完整性校验未通过：${integrity}` }

  const { getVersionRepository } = await loadVersionRepository()
  const existingOnDisk = options.baseline === undefined ? await readTextIfExists(target.absPath) : null
  const previousContent = options.baseline === null ? '' : options.baseline ?? existingOnDisk ?? ''
  let summary: FileChangeSummary | undefined
  let historyWarning: string | undefined
  try {
    summary = await getVersionRepository(domain.cwd, domain.novelId).write({
      filePath: target.normalizedRel,
      content: finalContent,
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
      before: previousContent,
      after: finalContent,
      taskId: options.taskId,
    })
    if (!partial) throw error
    summary = partial.fileChange
    historyWarning = partial.message
  }

  const range = checkScriptRanges(finalDoc.stats, options.ranges ?? {})
  writeLog('info', 'agent', `[script-write] whole_written file=${target.normalizedRel} scenes=${finalDoc.stats.scenes} words=${finalDoc.stats.words} seconds=${finalDoc.stats.estimatedSeconds} ok=${range.ok} history=${historyWarning ? 'failed' : 'ok'}`)
  return {
    ok: true,
    filePath: target.normalizedRel,
    stats: finalDoc.stats,
    range,
    addedLines: summary?.addedLines ?? 0,
    removedLines: summary?.removedLines ?? 0,
    ...(historyWarning ? { historyWarning } : {}),
    ...(summary ? { fileChange: summary } : {}),
    content: finalContent,
    operation: options.baseline === null ? 'create' : options.baseline !== undefined ? 'replace' : (existingOnDisk !== null ? 'replace' : 'create'),
  }
}

function applyLinePatches(original: string, patches: readonly ScriptPatchRange[]): { ok: true; content: string } | { ok: false; reason: string } {
  const lines = original.replace(/\r\n?/g, '\n').split('\n')
  const ordered = [...patches].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine)
  let previousEnd = 0
  for (const patch of ordered) {
    if (!Number.isInteger(patch.startLine) || !Number.isInteger(patch.endLine)) return { ok: false, reason: '修补行号必须是整数' }
    if (patch.startLine < 1 || patch.endLine < patch.startLine || patch.endLine > lines.length) {
      return { ok: false, reason: `修补行号越界：${patch.startLine}-${patch.endLine}（文件共 ${lines.length} 行）` }
    }
    if (patch.startLine <= previousEnd) return { ok: false, reason: '修补区间重叠或未按顺序给出' }
    previousEnd = patch.endLine
  }
  for (let index = ordered.length - 1; index >= 0; index--) {
    const patch = ordered[index]
    lines.splice(patch.startLine - 1, patch.endLine - patch.startLine + 1, ...patch.text.replace(/\r\n?/g, '\n').split('\n'))
  }
  return { ok: true, content: lines.join('\n') }
}

/** 按行区间修补（改写类回合用）：一次原子写 + 一个版本快照；修补后仍走解析归一与完整性闸门 */
export async function patchScript(
  domain: ScriptWriteDomain,
  relPath: string,
  patches: readonly ScriptPatchRange[],
  options: { agentId: string; taskId: string; ranges?: ScriptRanges; baseline?: string | null },
): Promise<ScriptWriteResult> {
  if (!isScriptPath(relPath)) return { ok: false, reason: `只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径` }
  if (patches.length === 0) return { ok: false, reason: '缺少 patches' }
  let target: { absPath: string; normalizedRel: string }
  try {
    target = validatePath(domain.cwd, relPath)
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
  let original: string
  try {
    original = await readFile(target.absPath, 'utf-8')
  } catch (error) {
    return { ok: false, reason: `读取剧本失败：${describeError(error)}` }
  }
  if (options.baseline === null) return { ok: false, reason: C().uiMessages.writeTargetNotObserved }
  if (typeof options.baseline === 'string' && options.baseline !== original) {
    return { ok: false, reason: C().uiMessages.writeConflictDetected }
  }
  const patched = applyLinePatches(original, patches)
  if (!patched.ok) return { ok: false, reason: patched.reason }
  const parsed = parseScript(patched.content, { fileName: target.normalizedRel })
  const structural = rejectReason(parsed)
  if (structural) return { ok: false, reason: `剧本格式错误：${structural}` }
  const normalized = normalizeScriptContent(patched.content, { fileName: target.normalizedRel })
  const finalContent = await stampLineageHashes(domain.cwd, normalized, target.normalizedRel)
  const finalDoc = parseScript(finalContent, { fileName: target.normalizedRel })
  const integrity = integrityReason(finalContent)
  if (integrity) return { ok: false, reason: `字符完整性校验未通过：${integrity}` }
  const before = original
  const changes = lineChanges(before, finalContent)
  const { getVersionRepository } = await loadVersionRepository()
  let summary: FileChangeSummary | undefined
  let historyWarning: string | undefined
  try {
    summary = await getVersionRepository(domain.cwd, domain.novelId).write({
      filePath: target.normalizedRel,
      content: finalContent,
      source: 'ai',
      agentId: options.agentId,
      taskId: options.taskId,
      operation: 'replace',
      expectedContent: before,
    })
  } catch (error) {
    const partial = historyFailureOf(error, {
      filePath: target.normalizedRel,
      before,
      after: finalContent,
      taskId: options.taskId,
    })
    if (!partial) throw error
    summary = partial.fileChange
    historyWarning = partial.message
  }
  const range = checkScriptRanges(finalDoc.stats, options.ranges ?? {})
  writeLog('info', 'agent', `[script-write] patched file=${target.normalizedRel} patches=${patches.length} scenes=${finalDoc.stats.scenes} words=${finalDoc.stats.words} ok=${range.ok}`)
  return {
    ok: true,
    filePath: target.normalizedRel,
    stats: finalDoc.stats,
    range,
    addedLines: summary?.addedLines ?? changes.addedLines,
    removedLines: summary?.removedLines ?? changes.removedLines,
    ...(historyWarning ? { historyWarning } : {}),
    ...(summary ? { fileChange: summary } : {}),
    content: finalContent,
    operation: 'replace',
  }
}

/** 剧本体检：读取磁盘文件并解析（script action=inspect 的宿主实现；不写盘、不建版本） */
export async function inspectScriptFile(
  domain: ScriptWriteDomain,
  relPath: string,
  ranges?: ScriptRanges,
): Promise<{ ok: true; content: string; doc: ScriptDocument; range: ScriptRangeCheck } | { ok: false; reason: string }> {
  if (!isScriptPath(relPath)) return { ok: false, reason: `只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径` }
  let target: { absPath: string; normalizedRel: string }
  try {
    target = validatePath(domain.cwd, relPath)
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
  let content: string
  try {
    content = await readFile(target.absPath, 'utf-8')
  } catch (error) {
    return { ok: false, reason: `读取剧本失败：${describeError(error)}` }
  }
  const doc = parseScript(content, { fileName: target.normalizedRel })
  return { ok: true, content, doc, range: checkScriptRanges(doc.stats, ranges ?? {}) }
}

/** `script` 工具写/补动作的对外回执：统计、区间核对与历史告警的统一投影（单一实现，两个调用方共用） */
export function scriptReceipt(written: ScriptWriteResult): Record<string, unknown> {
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

