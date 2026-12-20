// 章节标题查重的文件系统适配层：递归章纲/正文卷目录，符号链接不展开。
// 统计口径全部来自 shared/chapter-title-uniqueness；本模块只负责读盘、写前拦截与同书串行化。
import { lstat, readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { describeError } from '../../shared/error-text.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import {
  chapterTitleDomainOf,
  chapterTitleOf,
  isChapterTitleFilePath,
  isUnderChapterOutline,
  summarizeChapterTitleUniqueness,
  type ChapterTitleScope,
  type ChapterTitleUniquenessReport,
} from '../../shared/chapter-title-uniqueness.js'
import { assertCanonicalWorkspacePath, filesystemPathKey, isInkmindPathSegment } from './workspace-path-guard.js'
import { toPosixPath } from './posix-path.js'
import { writeLog } from '../logger.js'

async function walkChapterFiles(cwd: string, relDir: string, output: string[]): Promise<void> {
  const absDir = join(cwd, relDir)
  const info = await lstat(absDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  // 根目录本身是链接也不跟随；递归条目同样先看 Dirent，再用 lstat 收紧读取窗口。
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) return
  assertCanonicalWorkspacePath(cwd, absDir, { kind: 'directory' })

  const entries = await readdir(absDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink() || isInkmindPathSegment(entry.name)) continue
    const childRel = `${relDir}/${entry.name}`
    const childAbs = join(cwd, childRel)
    // readdir 与 lstat 之间可能被换成链接/删除：链接跳过，消失跳过，其它 IO 故障上抛。
    const childInfo = await lstat(childAbs).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (childInfo === null || childInfo.isSymbolicLink()) continue
    if (childInfo.isDirectory()) {
      await walkChapterFiles(cwd, childRel, output)
    } else if (childInfo.isFile() && isChapterTitleFilePath(childRel)) {
      output.push(childRel)
    }
  }
}

/** 扫描当前小说根下的章纲/正文文件；返回自然序稳定的 POSIX 相对路径。 */
export async function scanChapterTitleFiles(cwd: string, scope: ChapterTitleScope = 'all'): Promise<string[]> {
  const dirs = C().dirNames
  const roots = scope === 'all'
    ? [dirs.chapterOutline, dirs.mainText]
    : [scope === 'outline' ? dirs.chapterOutline : dirs.mainText]
  const files: string[] = []
  try {
    for (const root of roots) await walkChapterFiles(cwd, root, files)
  } catch (error) {
    throw new Error(`章节标题查重失败：${describeError(error)}`, { cause: error })
  }
  return files.sort(compareNaturalName)
}

/** 当前小说章节标题查重。 */
export async function checkChapterTitles(cwd: string, scope: ChapterTitleScope = 'all'): Promise<ChapterTitleUniquenessReport> {
  return summarizeChapterTitleUniqueness(await scanChapterTitleFiles(cwd, scope), scope)
}

/** 全局助手按工作空间小说记录逐书查重；不同书之间不比较标题，返回路径带小说目录前缀。 */
export async function checkWorkspaceChapterTitles(
  workspaceRoot: string,
  scope: ChapterTitleScope = 'all',
): Promise<ChapterTitleUniquenessReport> {
  // 仅全局工具需要小说记录；惰性装载避免人类保存链路把工作空间初始化/Electron 拉进 file-ops。
  const [{ listNovelRecords }, { getAppConfigPath }] = await Promise.all([
    import('./novel-ops.js'),
    import('./workspace-init.js'),
  ])
  const novels = await listNovelRecords(workspaceRoot, getAppConfigPath())
  const seen = new Set<string>()
  const reports: ChapterTitleUniquenessReport[] = []
  for (const novel of novels) {
    const novelKey = filesystemPathKey(novel.path)
    if (seen.has(novelKey)) continue
    seen.add(novelKey)
    const report = await checkChapterTitles(novel.path, scope)
    const prefix = toPosixPath(relative(workspaceRoot, novel.path))
    reports.push({
      ...report,
      duplicates: report.duplicates.map(group => ({
        title: group.title,
        paths: group.paths.map(path => `${prefix}/${path}`),
      })),
    })
  }
  const total = reports.reduce((sum, report) => sum + report.total, 0)
  const unique = reports.reduce((sum, report) => sum + report.unique, 0)
  const duplicates = reports.flatMap(report => report.duplicates)
  return { scope, total, unique, hasDuplicates: unique < total, duplicates }
}

/** 写前闸门：目标章纲标题不得与其它章纲文件相同；sourcePath 用于排除自身编辑/改名。 */
export async function assertUniqueChapterOutlineTitle(
  cwd: string,
  targetPath: string,
  sourcePath: string = targetPath,
): Promise<void> {
  if (chapterTitleDomainOf(targetPath) !== 'outline') return
  const title = chapterTitleOf(targetPath)
  if (!title) return
  const files = await scanChapterTitleFiles(cwd, 'outline')
  const sourceKey = filesystemPathKey(resolve(cwd, sourcePath))
  const conflicts = files.filter(path => (
    filesystemPathKey(resolve(cwd, path)) !== sourceKey && chapterTitleOf(path) === title
  ))
  if (conflicts.length === 0) return
  const message = replacePlaceholder(C().chapterTitleUniqueness.duplicateMessage, '{title}', title)
  writeLog('warn', 'chapter-title', `duplicate_rejected title=${title} target=${targetPath} conflicts=${conflicts.join(',')}`)
  throw new Error(`${message}：${conflicts.join('、')}`)
}

// 移动/复制进入章纲域的写前闸门：把来源子树（文件或目录）映射到最终目标路径后，
// 与现有章纲文件合并核对标题唯一性；move 模式排除将被移走的旧路径，copy 模式保留源文件参与冲突判定。
async function walkTransferFiles(absDir: string, relPrefix: string, output: string[]): Promise<void> {
  const entries = await readdir(absDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink() || isInkmindPathSegment(entry.name)) continue
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) await walkTransferFiles(join(absDir, entry.name), rel, output)
    else if (entry.isFile()) output.push(rel)
  }
}

export async function assertUniqueChapterOutlineTransfer(
  cwd: string,
  sourceRelPath: string,
  targetRelPath: string,
  mode: 'move' | 'copy',
  sourceAbsOverride?: string,
): Promise<void> {
  if (!isUnderChapterOutline(targetRelPath)) return
  const sourceAbs = sourceAbsOverride ?? join(cwd, sourceRelPath)
  const info = await lstat(sourceAbs)
  const suffixes: string[] = []
  if (info.isDirectory()) await walkTransferFiles(sourceAbs, '', suffixes)
  else suffixes.push('')
  const sourcePaths = new Set(info.isDirectory()
    ? suffixes.map(suffix => `${sourceRelPath}/${suffix}`)
    : [sourceRelPath])
  const targets = info.isDirectory()
    ? suffixes.map(suffix => `${targetRelPath}/${suffix}`)
    : [targetRelPath]
  const groups = new Map<string, string[]>()
  const add = (path: string): void => {
    if (mode === 'move' && sourcePaths.has(path)) return
    const title = chapterTitleOf(path)
    if (!title) return
    const existing = groups.get(title)
    if (existing) existing.push(path)
    else groups.set(title, [path])
  }
  for (const path of await scanChapterTitleFiles(cwd, 'outline')) add(path)
  for (const path of targets) add(path)
  const duplicate = [...groups.entries()].find(([, paths]) => paths.length > 1)
  if (!duplicate) return
  const [title, conflicts] = duplicate
  const message = replacePlaceholder(C().chapterTitleUniqueness.duplicateMessage, '{title}', title)
  writeLog('warn', 'chapter-title', `duplicate_rejected title=${title} target=${targetRelPath} conflicts=${conflicts.join(',')}`)
  throw new Error(`${message}：${conflicts.join('、')}`)
}

// 同书章纲写入的进程内串行锁：查重与落盘必须同属一个临界区，否则两个不同目标同时新建
// 同名章纲会在彼此扫描完成后双双落盘。锁键按真实根路径归一，Windows 大小写变体不分裂。
const mutationTails = new Map<string, { tail: Promise<void> }>()

export function withChapterTitleMutationLock<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = filesystemPathKey(resolve(cwd))
  const previous = mutationTails.get(key)?.tail ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolvePromise => { release = resolvePromise })
  const tail = previous.then(() => current)
  mutationTails.set(key, { tail })
  return (async () => {
    await previous
    try {
      return await task()
    } finally {
      release()
      if (mutationTails.get(key)?.tail === tail) mutationTails.delete(key)
    }
  })()
}
