// 全局查找/替换引擎（02-editor 扩展：在工作空间中查找/替换，IDEA Find in Files 语义）
//
// 作用域单一事实源：当场 readTree(cwd) 展平——左侧目录树不可见的文件
// （.inkmind/、符号链接）结构上搜不到、替不到。
// 收敛一层：仅文本文件参与（树节点 text 标记；二进制树可见但跳过，防替换损坏）。
//
// 匹配模型：全文档正则（flags g/m/u），支持跨行命中（IDEA 同款）；
// 非正则模式将 query 转义后走同一条正则路径，整词以 Unicode 环视实现（\b 对中文失效）。
//
// 替换模型：按命中序号剔除 excludes 后倒序逐命中 splice（保证前方命中偏移不失效）；
// $ 反向引用以 expandReplacement 按原始 exec 结果手工展开（对孤立命中片段重跑正则
// 会在 lookahead 跨界/空匹配场景产生错误展开，String.replace 语义按原 exec 精确复刻）。
// 落盘由 IPC 注入版本事务，统一继承路径/锁定/原子写与版本记录。
import { sha256Hex } from './content-hash.js'
import { join } from 'node:path'
import { readFile as fsReadFile, stat } from 'node:fs/promises'
import { readTree } from './file-ops.js'
import { StatusStore } from './status-store.js'
import { buildSearchRegExp } from '../../shared/search-regex.js'
import { globToRegExp } from '../../shared/glob-match.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { describeError, describeErrorDetail, errorCodeOf } from '../../shared/error-text.js'
import type { FileTreeNodeData } from '../../shared/types/index.js'
import type {
  SearchInFilesInput,
  SearchInFilesResult,
  SearchFileResult,
  SearchFileRevision,
  SearchMatch,
  ReplaceInFilesInput,
  ReplaceInFilesResult,
  ReplaceFileResult,
} from '../../shared/types/search.js'

interface ScopeFile {
  path: string
  absPath: string
}

interface StableFileSnapshot {
  content: string
  revision: SearchFileRevision
}

class SearchFileTooLargeError extends Error {}

// ── 作用域管线 ──

function flattenFiles(nodes: FileTreeNodeData[], out: string[]): void {
  for (const node of nodes) {
    if (node.type === 'file') {
      // 仅文本文件参与搜索（readTree 的 text 标记；二进制文件跳过防替换损坏）
      if (node.text !== false) out.push(node.path)
    } else if (node.children) {
      flattenFiles(node.children, out)
    }
  }
}

// glob → RegExp 单一来源 shared/glob-match.ts：仅支持 * 与 ?（* 跨 '/'，? 不跨 '/'），其余字符转义。
// （与工作流工作集 glob 同一份实现；历史上两处各自维护、`?` 语义分歧）

interface MaskRule {
  exclude: boolean
  re: RegExp
  /** 不含 '/' 时按文件名匹配（IDEA File mask 惯例：'*.txt'/'!章节?.md' 匹配任意目录下的文件）；
   *  含 '/' 时按全路径 glob 匹配。include/exclude 同口径——'?' 不跨 '/'，
   *  exclude 若按全路径锚定会让不含 '/' 的 ? 模式永不命中（静默失效） */
  byName: boolean
}

/** 解析 File mask 串：逗号分隔，'!' 前缀为 exclude；空串/纯空白项忽略 */
function parseMask(mask: string | undefined): MaskRule[] {
  if (!mask || !mask.trim()) return []
  return mask.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const exclude = part.startsWith('!')
    const raw = exclude ? part.slice(1).trim() : part
    return { exclude, re: globToRegExp(raw), byName: !raw.includes('/') }
  })
}

/** exclude 优先：命中任何 exclude 即拒；无 include 规则时默认全收，有则须命中其一 */
function maskAllows(rules: MaskRule[], path: string): boolean {
  if (rules.length === 0) return true
  const name = path.slice(path.lastIndexOf('/') + 1)
  const hasInclude = rules.some(rule => !rule.exclude)
  let included = !hasInclude
  for (const rule of rules) {
    const target = rule.byName ? name : path
    if (!rule.re.test(target)) continue
    if (rule.exclude) return false
    included = true
  }
  return included
}

async function collectScope(cwd: string, mask: string | undefined): Promise<ScopeFile[]> {
  const tree = await readTree(cwd, { skipWordCount: true })
  const paths: string[] = []
  flattenFiles(tree, paths)
  const rules = parseMask(mask)
  return paths.filter(path => maskAllows(rules, path)).map(path => ({ path, absPath: join(cwd, path) }))
}

function sameRevision(left: SearchFileRevision, right: SearchFileRevision): boolean {
  return left.mtimeMs === right.mtimeMs && left.size === right.size && left.contentHash === right.contentHash
}

/** 搜索与替换共用的稳定读取：读前/读后 mtime+size 一致才发布，内容 hash 随快照返回。 */
async function readStableFile(file: ScopeFile, enforceSizeLimit = true): Promise<StableFileSnapshot> {
  const before = await stat(file.absPath)
  if (enforceSizeLimit && before.size > C().search.maxFileSize) throw new SearchFileTooLargeError()
  const content = await fsReadFile(file.absPath, 'utf-8')
  const after = await stat(file.absPath)
  if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
    writeLog('warn', 'main', `search_read_raced path=${file.absPath} beforeMtime=${before.mtimeMs} afterMtime=${after.mtimeMs} beforeSize=${before.size} afterSize=${after.size}`)
    throw new Error('读取期间文件已变化')
  }
  return {
    content,
    revision: { mtimeMs: after.mtimeMs, size: after.size, contentHash: sha256Hex(content) },
  }
}

// ── 匹配引擎 ──

/** String.replace 的 $ 引用展开：$$ $& $` $' $n $<name>；无效引用原样保留、未命中的命名组展开为空串（均与原生语义一致） */
function expandReplacement(template: string, match: RegExpExecArray): string {
  const input = match.input
  const groupCount = match.length - 1
  let out = ''
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]
    if (ch !== '$') {
      out += ch
      continue
    }
    const next = template[i + 1]
    if (next === undefined) { out += '$'; continue }
    if (next === '$') { out += '$'; i++; continue }
    if (next === '&') { out += match[0]; i++; continue }
    if (next === '`') { out += input.slice(0, match.index); i++; continue }
    if (next === "'") { out += input.slice(match.index + match[0].length); i++; continue }
    if (next === '<') {
      const close = template.indexOf('>', i + 2)
      if (close !== -1 && match.groups) {
        out += match.groups[template.slice(i + 2, close)] ?? ''
        i = close
        continue
      }
      out += '$'
      continue
    }
    if (next >= '0' && next <= '9') {
      const two = template.slice(i + 1, i + 3)
      if (two.length === 2 && two[1] >= '0' && two[1] <= '9' && Number(two) >= 1 && Number(two) <= groupCount) {
        out += match[Number(two)] ?? ''
        i += 2
        continue
      }
      if (Number(next) >= 1 && Number(next) <= groupCount) {
        out += match[Number(next)] ?? ''
        i++
        continue
      }
    }
    out += '$'
  }
  return out
}

interface RawHit {
  exec: RegExpExecArray
  from: number
  to: number
  line: number
  column: number
  endLine: number
}

/** 行首偏移表 + 二分定位：offset → 1 基行号/列号 */
function buildLineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1)
  }
  return starts
}

function locateOffset(lineStarts: number[], offset: number): { line: number; column: number } {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return { line: lo + 1, column: offset - lineStarts[lo] + 1 }
}

/** 预览三段：命中区间前后各 search.previewRadius 字符；内部换行渲染为 ⏎；截断端加 … */
function buildPreview(content: string, from: number, to: number): { before: string; match: string; after: string } {
  const render = (text: string) => text.replace(/\r?\n/g, '⏎')
  const beforeStart = Math.max(0, from - C().search.previewRadius)
  const afterEnd = Math.min(content.length, to + C().search.previewRadius)
  const before = (beforeStart > 0 ? '…' : '') + render(content.slice(beforeStart, from))
  const after = render(content.slice(to, afterEnd)) + (afterEnd < content.length ? '…' : '')
  return { before, match: render(content.slice(from, to)), after }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF
}

/** 全文档匹配：返回原始命中（含 exec 结果，供 $ 引用展开）。
 * 收集至 search.maxTotalMatches + 1 条即止：多出的 1 条仅作「还有更多」哨兵。 */
function matchContent(content: string, queryRe: RegExp): RawHit[] {
  const lineStarts = buildLineStarts(content)
  const hits: RawHit[] = []
  queryRe.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = queryRe.exec(content)) !== null) {
    const from = match.index
    const to = from + match[0].length
    const start = locateOffset(lineStarts, from)
    const end = locateOffset(lineStarts, Math.max(to - 1, from))
    hits.push({ exec: match, from, to, line: start.line, column: start.column, endLine: end.line })
    if (match[0] === '') {
      const index = queryRe.lastIndex
      const high = isHighSurrogate(content.charCodeAt(index))
      const low = isLowSurrogate(content.charCodeAt(index + 1))
      queryRe.lastIndex = high && low ? index + 2 : index + 1
    }
    if (hits.length > C().search.maxTotalMatches) break
  }
  return hits
}

function toSearchMatch(hit: RawHit, index: number, content: string, replacement: string | undefined): SearchMatch {
  const match: SearchMatch = {
    index,
    from: hit.from,
    to: hit.to,
    line: hit.line,
    column: hit.column,
    endLine: hit.endLine,
    preview: buildPreview(content, hit.from, hit.to),
  }
  if (replacement !== undefined) {
    try {
      match.replacedPreview = expandReplacement(replacement, hit.exec)
    } catch {
      match.replacedPreview = null
    }
  }
  return match
}

// ── 搜索 ──

export async function searchInFiles(cwd: string, input: SearchInFilesInput, signal?: AbortSignal): Promise<SearchInFilesResult> {
  if (signal?.aborted) throw new Error('搜索已被新请求取代')
  const queryRe = buildSearchRegExp(input.query, input)
  const scope = await collectScope(cwd, input.mask)
  const statusStore = await StatusStore.loadForRead(cwd)
  const replacement = input.mode === 'replace' ? input.replacement : undefined

  const skippedOversize: string[] = []
  const skippedErrors: Array<{ path: string; reason: string }> = []
  const files: SearchFileResult[] = []
  let totalMatches = 0
  let truncated = false

  // 串行逐文件读取、匹配、转换为裁剪后的结果；单文件正文与 RegExpExecArray 在循环轮次末即可释放。
  // 达到预算后继续扫描到首个额外哨兵（或扫描完无哨兵），truncated 只表达真实未消费结果。
  for (const file of scope) {
    // 新搜索请求已到达：立即停扫（调用方按序号丢弃旧响应；继续读完整个工作空间只是白烧 I/O）
    if (signal?.aborted) throw new Error('搜索已被新请求取代')
    let snapshot: StableFileSnapshot
    try {
      snapshot = await readStableFile(file)
    } catch (error) {
      if (error instanceof SearchFileTooLargeError) {
        skippedOversize.push(file.path)
        truncated = true
        continue
      }
      const detail = describeError(error)
      const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? '已不存在' : detail
      skippedErrors.push({ path: file.path, reason })
      truncated = true
      writeLog('warn', 'main', `search_file_skipped path=${file.absPath} code=${errorCodeOf(error)} detail=${describeErrorDetail(error)}`)
      continue
    }

    const hits = matchContent(snapshot.content, queryRe)
    if (hits.length === 0) continue
    if (files.length >= C().search.maxResultFiles) {
      truncated = true
      break
    }
    const remaining = C().search.maxTotalMatches - totalMatches
    if (remaining <= 0) {
      truncated = true
      break
    }
    const take = hits.slice(0, remaining)
    files.push({
      path: file.path,
      locked: statusStore.isLocked(file.path),
      matchCount: take.length,
      matches: take.map((hit, index) => toSearchMatch(hit, index, snapshot.content, replacement)),
      revision: snapshot.revision,
    })
    totalMatches += take.length
    if (take.length < hits.length) {
      truncated = true
      break
    }
  }

  return {
    files,
    truncated,
    totalMatches,
    totalFiles: files.length,
    skippedOversize,
    skippedErrors,
  }
}

// ── 替换 ──

/** 落盘缝：editor.ts 注入版本仓库写入（expectedContent CAS + AGENT_FILE_CHANGE 推送）；
 *  测试直接注入 file-ops.writeFile。签名与 version-repository.write 的调用口径对齐 */
type ReplaceWriteFn = (filePath: string, content: string, expectedContent: string) => Promise<void>

function validRevision(value: SearchFileRevision | undefined): value is SearchFileRevision {
  return !!value
    && Number.isFinite(value.mtimeMs)
    && Number.isInteger(value.size)
    && value.size >= 0
    && compiledRegex(C().validation.contentHashPattern).test(value.contentHash)
}

async function replaceOneFile(
  file: ScopeFile,
  queryRe: RegExp,
  input: ReplaceInFilesInput,
  expectedRevision: SearchFileRevision | undefined,
  excludeIndexes: Set<number>,
  statusStore: StatusStore,
  write: ReplaceWriteFn,
  visibleLimit: number | undefined,
): Promise<ReplaceFileResult> {
  if (statusStore.isLocked(file.path)) return { path: file.path, status: 'skipped', reason: '锁定' }
  if (!validRevision(expectedRevision)) {
    return { path: file.path, status: 'skipped', reason: '缺少文件版本，请重新搜索' }
  }

  let snapshot: StableFileSnapshot
  try {
    // enforceSizeLimit=false：替换面的体积上限由搜索面裁决（快照已发布版本），
    // 此处只关心「稳定读取」与漂移，SearchFileTooLargeError 在替换面不可达
    snapshot = await readStableFile(file, false)
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? '已不存在'
      : `读取失败：${describeError(error)}`
    writeLog('warn', 'main', `replace_file_read_failed path=${file.absPath} code=${errorCodeOf(error)} detail=${describeErrorDetail(error)}`)
    return { path: file.path, status: 'skipped', reason }
  }
  if (!sameRevision(expectedRevision, snapshot.revision)) {
    writeLog('warn', 'main', `replace_file_revision_drift path=${file.absPath} expected=${JSON.stringify(expectedRevision)} actual=${JSON.stringify(snapshot.revision)}`)
    return { path: file.path, status: 'skipped', reason: '文件已变化，请重新搜索', revision: snapshot.revision }
  }

  const hits = matchContent(snapshot.content, queryRe)
  const cap = Math.min(C().search.maxTotalMatches, visibleLimit ?? C().search.maxTotalMatches)
  const inScope = hits.length > cap ? hits.slice(0, cap) : hits
  const truncated = inScope.length < hits.length
  const kept = inScope.filter((_hit, index) => !excludeIndexes.has(index))
  if (kept.length === 0) {
    return { path: file.path, status: 'skipped', reason: '无命中', revision: snapshot.revision }
  }

  // 写前再次读取并对照搜索快照，覆盖“搜索后、用户确认前”这段窗口。
  let writeBaseline: StableFileSnapshot
  try {
    writeBaseline = await readStableFile(file, false)
  } catch (error) {
    const reason = `写入前复核失败：${describeError(error)}`
    writeLog('warn', 'main', `replace_file_precheck_failed path=${file.absPath} code=${errorCodeOf(error)} detail=${describeErrorDetail(error)}`)
    return { path: file.path, status: 'skipped', reason }
  }
  if (!sameRevision(expectedRevision, writeBaseline.revision)) {
    writeLog('warn', 'main', `replace_file_precheck_drift path=${file.absPath} expected=${JSON.stringify(expectedRevision)} actual=${JSON.stringify(writeBaseline.revision)}`)
    return { path: file.path, status: 'skipped', reason: '文件已变化，请重新搜索', revision: writeBaseline.revision }
  }

  let next = writeBaseline.content
  for (let i = kept.length - 1; i >= 0; i--) {
    const hit = kept[i]
    next = next.slice(0, hit.from) + expandReplacement(input.replacement, hit.exec) + next.slice(hit.to)
  }
  try {
    // expectedContent 由版本仓库执行最后一次内容 CAS；漂移文件明确归入 skipped。
    await write(file.path, next, writeBaseline.content)
  } catch (error) {
    writeLog('warn', 'main', `replace_file_write_failed path=${file.absPath} code=${errorCodeOf(error)} detail=${describeErrorDetail(error)}`)
    const observed = await readStableFile(file, false).catch(() => null)
    if (observed && !sameRevision(expectedRevision, observed.revision)) {
      return { path: file.path, status: 'skipped', reason: '文件已变化，请重新搜索', revision: observed.revision }
    }
    return { path: file.path, status: 'skipped', reason: `写入失败：${error instanceof Error ? error.message : '未知错误'}` }
  }

  let after: StableFileSnapshot
  try {
    after = await readStableFile(file, false)
  } catch (error) {
    // 写已落盘并留版本快照（write 成功在前），读不回只是复核读不到自己刚写的值：
    // 按 skipped 上报会让用户看不到替换计数、与磁盘事实分叉——按 replaced 计数上报，
    // 不带 newContent/revision（界面不动已打开缓冲，磁盘刷新走文件监听）
    writeLog('warn', 'main', `replace_file_postcheck_failed path=${file.absPath} code=${errorCodeOf(error)} detail=${describeErrorDetail(error)}`)
    return { path: file.path, status: 'replaced', replacements: kept.length, ...(truncated ? { truncated: true } : {}) }
  }
  if (after.revision.contentHash !== sha256Hex(next)) {
    // 同上：替换已发生（写入成功 + CAS 通过），哈希不合只说明写入后又被改过——
    // 按 replaced 计数并附观察到的最新版本，不返回 newContent（磁盘已是别人的内容）
    writeLog('warn', 'main', `replace_file_postcheck_drift path=${file.absPath}`)
    return { path: file.path, status: 'replaced', replacements: kept.length, revision: after.revision, ...(truncated ? { truncated: true } : {}) }
  }
  return {
    path: file.path,
    status: 'replaced',
    replacements: kept.length,
    newContent: next,
    revision: after.revision,
    ...(truncated ? { truncated: true } : {}),
  }
}

export async function replaceInFiles(cwd: string, input: ReplaceInFilesInput, write: ReplaceWriteFn): Promise<ReplaceInFilesResult> {
  const queryRe = buildSearchRegExp(input.query, input)
  const scope = await collectScope(cwd, input.mask)
  const statusStore = await StatusStore.loadForRead(cwd)

  const scopeMap = new Map(scope.map(file => [file.path, file]))
  const revisionMap = new Map<string, SearchFileRevision>()
  for (const item of input.revisions ?? []) {
    if (validRevision(item.revision)) revisionMap.set(item.path, item.revision)
  }
  const excludeMap = new Map<string, Set<number>>()
  for (const exclude of input.excludes ?? []) {
    let set = excludeMap.get(exclude.path)
    if (!set) {
      set = new Set<number>()
      excludeMap.set(exclude.path, set)
    }
    set.add(exclude.index)
  }
  const limitMap = new Map<string, number>()
  for (const limit of input.visibleLimits ?? []) {
    if (Number.isInteger(limit.limit) && limit.limit >= 0) limitMap.set(limit.path, limit.limit)
  }

  // 去重后按用户提交顺序串行处理：结果顺序稳定，同一 cwd 的读改写不并发。
  const results: ReplaceFileResult[] = []
  for (const path of new Set(input.paths)) {
    const file = scopeMap.get(path)
    if (!file) {
      results.push({ path, status: 'skipped', reason: '不在作用域' })
      continue
    }
    results.push(await replaceOneFile(
      file,
      queryRe,
      input,
      revisionMap.get(path),
      excludeMap.get(path) ?? new Set<number>(),
      statusStore,
      write,
      limitMap.get(path),
    ))
  }
  return { results }
}
