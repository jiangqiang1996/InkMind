// 外部驱动模式的「小说上下文」解析（单一真源）。
//
// MCP 服务端不保存“当前小说”：每次小说级工具调用都必须显式传 novelId。
// 缺省/非法 id 一律返回结构化错误（NOVEL_REQUIRED / NOVEL_NOT_FOUND + 可选小说列表），
// 由外部软件决定是询问用户、create_novel 还是 import_novel。
import { isAbsolute, join, relative, resolve } from 'node:path'
import { stat } from 'node:fs/promises'
import { C } from '../../../shared/app-config.js'
import { getAppConfigPath } from '../../fs/workspace-init.js'
import { getNovelRecord } from '../../fs/novel-ops.js'
import { getCatalogTree } from '../../../shared/design-catalog.js'
import { listScriptFiles, listTextFiles } from '../../fs/dir-listing.js'
import { parseChapterNumber } from '../../../shared/chapter-title.js'
import { effectiveChapterWords, formatWordRange } from '../../../shared/writing-range.js'
import { getChapterWordsSetting, getScreenplayRangesSetting } from '../../settings/runtime-settings.js'
import { effectiveScriptRanges, type ScriptRanges } from '../../../shared/script-format.js'
import { mergeScreenplayRanges, screenplaySettingsPath } from '../../../shared/screenplay-settings.js'
import { loadScreenplayProjectSettings } from '../../agent/screenplay-settings.js'
import { filesystemPathKey } from '../../fs/workspace-path-guard.js'
import type { NovelItem } from '../../../shared/types/index.js'
import type { NovelOption } from '../../workspace-tools/basic-ops.js'
import { listNovelOptions, requireWorkspace } from '../../workspace-tools/basic-ops.js'
import { readInstructionPair, type InlineInstruction } from './instructions-inline.js'
import { ToolCallError } from '../schema.js'

type NovelContextErrorCode = 'NOVEL_REQUIRED' | 'NOVEL_NOT_FOUND'

/** 小说上下文错误：payload 以 JSON 文本回给外部模型（含可选小说列表） */
export class NovelContextError extends ToolCallError {
  constructor(readonly code: NovelContextErrorCode, message: string, novels: readonly NovelOption[]) {
    const limit = Math.max(0, C().mcpServer.external.novelListLimit)
    super(message, {
      ok: false,
      code,
      message,
      suggestedTools: ['list_novels', 'resolve_novel', 'create_novel', 'create_screenplay', 'import_novel'],
      novels: novels.slice(0, limit),
      totalNovels: novels.length,
    })
    this.name = 'NovelContextError'
  }
}

interface NovelContext {
  novel: NovelItem
  novelId: string
  novelPath: string
  workspaceRoot: string
  globalInstructionsPath: string
  projectInstructionsPath: string
}

/** 解析小说 id；缺省/记录不存在即抛出带可选列表的结构化错误 */
export async function resolveNovelContext(novelId: unknown): Promise<NovelContext> {
  const { root } = await requireWorkspace()
  const options = await listNovelOptions()
  const id = typeof novelId === 'string' ? novelId.trim() : ''
  if (!id) {
    throw new NovelContextError(
      'NOVEL_REQUIRED',
      '该操作必须指定小说（作品）。请先让用户选择一部作品，或调用 create_novel / create_screenplay / import_novel 新建。',
      options,
    )
  }
  const record = await getNovelRecord(root, id, getAppConfigPath())
  if (!record) {
    throw new NovelContextError(
      'NOVEL_NOT_FOUND',
      `小说不存在（作品不存在）：${id}。请从可选作品中选择，或调用 create_novel / create_screenplay / import_novel 新建。`,
      options,
    )
  }
  return {
    novel: record,
    novelId: record.id,
    novelPath: record.path,
    workspaceRoot: root,
    globalInstructionsPath: join(root, C().paths.workspaceInstructionsFile),
    projectInstructionsPath: join(record.path, C().paths.workspaceInstructionsFile),
  }
}

interface ChapterWordRange {
  min: number
  max: number
  text: string
}

export interface NovelLayout extends NovelContext {
  name: string
  author: string
  kind: 'novel' | 'screenplay'
  projectInstructionsExists: boolean
  globalInstructionsExists: boolean
  nextChapterNumber: number
  chapterCount: number
  volumes: string[]
  chapterWords: ChapterWordRange
  /** 剧本项目专属设定与生效区间（设计/剧本设定/00-剧本设定.md 优先于全局缺省） */
  screenplay?: {
    settingsPath: string
    form: string
    aspect: string
    seasons: string
    episodeCount: string
    outlineBatch: number | null
    ranges: ScriptRanges
  }
  directories: Array<{ relPath: string; absPath: string; depth: number; description: string }>
  /** 导入原稿目录（存在时）；外部导入的原稿永久保留在这里 */
  importArchiveDir: string | null
  /** 全局与项目 AGENTS.md 内联（有界）：选书即生效，外部软件拿到布局的同时拿到指令内容 */
  instructions: { global: InlineInstruction; project: InlineInstruction }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** 小说布局与写作参数（无模型；一次读盘给外部软件完整路径契约） */
export async function novelLayout(context: NovelContext): Promise<NovelLayout> {
  const dirs = C().dirNames
  const kind = context.novel.kind === 'screenplay' ? 'screenplay' : 'novel'
  // 小说取「正文/*.txt」章节，剧本取「正文/*.script」集；下一章号/集号口径同用文件名 NNNN 契约
  const bodyFiles = kind === 'screenplay'
    ? await listScriptFiles(context.novelPath, dirs.screenplayBody)
    : await listTextFiles(context.novelPath, dirs.mainText)
  const numbers = bodyFiles.map(path => parseChapterNumber(path.slice(path.lastIndexOf('/') + 1))).filter((value): value is number => value !== null)
  const nextChapterNumber = numbers.length > 0 ? Math.max(...numbers) + 1 : 1
  const volumes = kind === 'screenplay'
    ? []
    : [...new Set(bodyFiles
      .map(path => path.split('/'))
      .filter(parts => parts.length >= 3)
      .map(parts => parts[1]))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  const range = effectiveChapterWords(await getChapterWordsSetting().catch(() => null))
  let screenplay: NovelLayout['screenplay']
  if (kind === 'screenplay') {
    const projectSettings = await loadScreenplayProjectSettings(context.novelPath)
    const raw = await getScreenplayRangesSetting().catch(() => ({ seconds: null, words: null, scenes: null, sceneSeconds: null }))
    const base = effectiveScriptRanges(raw.words, raw.seconds, raw.scenes, raw.sceneSeconds)
    const ranges = projectSettings ? mergeScreenplayRanges(base, projectSettings) : base
    screenplay = {
      settingsPath: screenplaySettingsPath(),
      form: projectSettings?.form ?? '',
      aspect: projectSettings?.aspect ?? '',
      seasons: projectSettings?.seasons ?? '',
      episodeCount: projectSettings?.episodeCount ?? '',
      outlineBatch: projectSettings?.outlineBatch ?? null,
      ranges,
    }
  }
  const archive = join(context.novelPath, dirs.material, C().novelImport.sourceDir)
  const archiveDirExists = await stat(archive).then(info => info.isDirectory()).catch(() => false)
  const instructions = await readInstructionPair(
    context.globalInstructionsPath,
    context.projectInstructionsPath,
    C().mcpServer.external.instructionsInlineMaxChars,
  )
  return {
    ...context,
    name: context.novel.name,
    author: context.novel.author ?? '',
    kind,
    projectInstructionsExists: await fileExists(context.projectInstructionsPath),
    globalInstructionsExists: await fileExists(context.globalInstructionsPath),
    nextChapterNumber,
    chapterCount: bodyFiles.length,
    volumes,
    chapterWords: { ...range, text: formatWordRange(range) },
    ...(screenplay ? { screenplay } : {}),
    directories: getCatalogTree(kind).map(entry => ({
      relPath: entry.path,
      absPath: join(context.novelPath, ...entry.path.split('/')),
      depth: entry.depth,
      description: entry.description,
    })),
    importArchiveDir: archiveDirExists ? archive : null,
    instructions,
  }
}

/** 工作空间级布局（不要求 novelId） */
export async function workspaceLayout(): Promise<{
  workspaceRoot: string
  globalInstructionsPath: string
  globalInstructionsExists: boolean
  tempDir: string
  novels: NovelOption[]
  directories: Array<{ relPath: string; depth: number; description: string }>
}> {
  const { root } = await requireWorkspace()
  return {
    workspaceRoot: root,
    globalInstructionsPath: join(root, C().paths.workspaceInstructionsFile),
    globalInstructionsExists: await fileExists(join(root, C().paths.workspaceInstructionsFile)),
    tempDir: join(root, C().dirNames.temp),
    novels: await listNovelOptions(),
    directories: getCatalogTree().map(entry => ({ relPath: entry.path, depth: entry.depth, description: entry.description })),
  }
}

function pathKey(value: string): string {
  // 文件系统身份键单一真源 = workspace-path-guard.filesystemPathKey（win32/darwin 大小写不敏感）
  return filesystemPathKey(resolve(value))
}

interface ResolveNovelResult {
  query: string
  selected: NovelLayout | null
  needsChoice: boolean
  matches: NovelOption[]
  suggestions: NovelOption[]
}

/** 按 id / 书名 / 绝对路径查找小说（切换书籍用；多命中不猜，返回候选） */
export async function resolveNovelMatches(query: unknown): Promise<ResolveNovelResult> {
  const options = await listNovelOptions()
  const limit = Math.max(0, C().mcpServer.external.novelListLimit)
  const raw = typeof query === 'string' ? query.trim() : ''
  if (!raw) {
    return {
      query: '',
      selected: null,
      needsChoice: options.length > 0,
      matches: options.slice(0, limit),
      suggestions: options.slice(0, limit),
    }
  }
  const lower = raw.toLowerCase()
  const exact = options.filter(option =>
    option.id.toLowerCase() === lower
    || option.name.toLowerCase() === lower
    || pathKey(option.path) === pathKey(raw),
  )
  const matches = exact.length > 0
    ? exact
    : options.filter(option =>
      option.id.toLowerCase().includes(lower)
      || option.name.toLowerCase().includes(lower)
      || option.path.toLowerCase().includes(lower),
    )
  if (matches.length !== 1) {
    return {
      query: raw,
      selected: null,
      needsChoice: matches.length > 1,
      matches: matches.slice(0, limit),
      suggestions: options.slice(0, limit),
    }
  }
  const selected = await resolveNovelContext(matches[0].id)
  return {
    query: raw,
    selected: await novelLayout(selected),
    needsChoice: false,
    matches,
    suggestions: options,
  }
}

/** 把绝对路径归一为小说相对 POSIX 路径；不在该小说目录下返回 null（仅用于导入计划的落点核对） */
export function novelRelativePath(novelPath: string, candidate: string): string | null {
  if (typeof candidate !== 'string' || candidate.includes('\0')) return null
  const abs = resolve(candidate)
  const rel = relative(novelPath, abs)
  if (rel === '' || rel === '..' || isAbsolute(rel) || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) return null
  return rel.split(/[\\/]+/).join('/')
}

/** 工作空间根（供外部工具读取路径/大小；未初始化时抛出中文错误） */
export async function workspaceRoot(): Promise<string> {
  return (await requireWorkspace()).root
}
