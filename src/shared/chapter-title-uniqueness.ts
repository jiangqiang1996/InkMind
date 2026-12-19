// 章节标题唯一性（纯函数）：文件名章号之后的标题经剥号、trim 后作为唯一键。
// 章纲与正文是两套对应产物，允许同章同名；因此 all 只在各自目录域内查重，不跨域误报。
import { C } from './app-config.js'
import { splitChapterFileName, stripChapterOrderPrefix } from './chapter-title.js'
import { outlineExtensions } from './outline-formats.js'

export type ChapterTitleScope = 'outline' | 'body' | 'all'
export type ChapterTitleDomain = Exclude<ChapterTitleScope, 'all'>

export interface DuplicateChapterTitle {
  title: string
  paths: string[]
}

export interface ChapterTitleUniquenessReport {
  scope: ChapterTitleScope
  total: number
  unique: number
  hasDuplicates: boolean
  duplicates: DuplicateChapterTitle[]
}

interface ChapterTitleEntry {
  domain: ChapterTitleDomain
  title: string
  path: string
}

function normalizedPath(filePath: string): string | null {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return null
  const posix = filePath.replace(/\\/g, '/')
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) return null
  const segments = posix.split('/')
  if (segments.includes('..')) return null
  return segments.filter(segment => segment !== '' && segment !== '.').join('/')
}

function entryOf(filePath: string): ChapterTitleEntry | null {
  const path = normalizedPath(filePath)
  if (!path) return null
  const segments = path.split('/')
  if (segments.length < 2) return null
  const dirs = C().dirNames
  const root = segments[0]
  const domain: ChapterTitleDomain | null = root === dirs.chapterOutline
    ? 'outline'
    : root === dirs.mainText ? 'body' : null
  if (domain === null) return null

  const fileName = segments[segments.length - 1]
  const lower = fileName.toLowerCase()
  const supported = domain === 'outline'
    ? outlineExtensions().some(ext => lower.endsWith(ext.toLowerCase()))
    : lower.endsWith(dirs.bodyFileExt.toLowerCase())
  if (!supported) return null

  const chapter = splitChapterFileName(fileName)
  if (chapter.number === null) return null
  return {
    domain,
    title: stripChapterOrderPrefix(chapter.title).trim(),
    path,
  }
}

/** 章节文件名归一后的标题；空标题、非章节文件或不在章纲/正文域时返回 null。 */
export function chapterTitleOf(filePath: string): string | null {
  return entryOf(filePath)?.title || null
}

/** 是否为受支持的章节文件路径（空标题仍算章节文件，由统计层忽略）。 */
export function isChapterTitleFilePath(filePath: string): boolean {
  return entryOf(filePath) !== null
}

/** 路径是否位于章纲目录域下（含卷子目录自身；用于写入/移动/复制的串行锁判定）。 */
export function isUnderChapterOutline(filePath: string): boolean {
  const path = normalizedPath(filePath)
  return path !== null && path.split('/')[0] === C().dirNames.chapterOutline
}

/** 目录域判定：写入闸门只拦截章纲，正文查重由工具按 scope 提供。 */
export function chapterTitleDomainOf(filePath: string): ChapterTitleDomain | null {
  return entryOf(filePath)?.domain ?? null
}

/**
 * 对路径清单做标题查重。total/unique 都只计有效章节；all 的 unique 为两域各自去重数之和，
 * 因而 unique < total 与任一域存在重复严格等价。duplicates 保留每组标题与全部文件路径。
 */
export function summarizeChapterTitleUniqueness(
  filePaths: readonly string[],
  scope: ChapterTitleScope = 'all',
): ChapterTitleUniquenessReport {
  const groups = new Map<string, { title: string; paths: string[] }>()
  const seenPaths = new Set<string>()
  let total = 0

  for (const filePath of filePaths) {
    const entry = entryOf(filePath)
    if (entry === null || (scope !== 'all' && entry.domain !== scope)) continue
    // 同一路径重复传入只算一个文件；自身编辑的排除由写入闸门负责，不污染纯统计。
    if (seenPaths.has(entry.path)) continue
    seenPaths.add(entry.path)
    if (!entry.title) continue
    total += 1
    const key = `${entry.domain}\u0000${entry.title}`
    const group = groups.get(key)
    if (group) group.paths.push(entry.path)
    else groups.set(key, { title: entry.title, paths: [entry.path] })
  }

  const duplicates = [...groups.values()].filter(group => group.paths.length > 1)
  const unique = groups.size
  return {
    scope,
    total,
    unique,
    hasDuplicates: unique < total,
    duplicates,
  }
}
