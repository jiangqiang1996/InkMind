// 文件系统操作（02-editor 文件树/读写/增删改）+ 版本化写盘唯一车道（写前 CAS 比较、
// 文件锁执法、字数统计缓存、角色卡性别取样、目录树监听）
import { join, dirname, relative, resolve, sep, basename, normalize, isAbsolute, parse } from 'node:path'
import { mkdir, rm, readdir, rename, cp, writeFile as fsWriteFile, readFile as fsReadFile, lstat } from 'node:fs/promises'
import { writeTextAtomically } from './json-ops.js'
import { assertCanonicalWorkspacePath, bumpWorkspaceMutationGeneration, CONFIG_DIR_ERROR, evictWorkspaceRealPath, filesystemPathKey, isInkmindPathSegment, PATH_ESCAPE_ERROR, withWorkspaceMutationLocks } from './workspace-path-guard.js'
import { existsSync } from 'node:fs'
import { watch, type FSWatcher } from 'node:fs'
import { longWatchPath } from './watch-path.js'
import type { FileTreeNodeData } from '../../shared/types/index.js'
import { lockViolation } from './lock-guard.js'
import { countWords } from '../../shared/word-count.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { isTextFileName, isImageFileName, editorFileModeOf, isBodyFileName } from '../../shared/text-files.js'
import { isOutlineGraphFormat, outlineFormatOf, isCharacterDesignDir } from '../../shared/outline-formats.js'
import { isCharacterGraphFileName } from '../../shared/character-graph-format.js'
import { isScriptFileName } from '../../shared/script-format.js'
import { readCharacterCardGender } from '../../shared/character-card-format.js'
import { getDirectorySortOrder } from '../../shared/design-catalog.js'
import { detectProjectKind } from './project-kind.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { writeLog } from '../logger.js'
import { toPosixPath as toPosix } from './posix-path.js'
import { isUnderChapterOutline } from '../../shared/chapter-title-uniqueness.js'
import { assertUniqueChapterOutlineTitle, assertUniqueChapterOutlineTransfer, withChapterTitleMutationLock } from './chapter-title-check.js'

import { describeError } from '../../shared/error-text.js'
// 字数统计缓存：key=absPath, value={ mtimeMs, count, gender }
// 仅在文件 mtime 变化时重新读取内容计数字数；角色卡的性别与字数是同一次读盘的副产品
const wordCountCache = new Map<string, { mtimeMs: number; count: number; gender: string }>()

/** 章纲写入额外串行化「查重 + 落盘」；其它文件保持原有写锁链。 */
function withOptionalChapterTitleLock<T>(cwd: string, relPath: string, task: () => Promise<T>): Promise<T> {
  return isUnderChapterOutline(relPath)
    ? withChapterTitleMutationLock(cwd, task)
    : task()
}

/** 任务并发闸：目录树字数统计会为每个文本文件 stat+读全量内容，条目无上限时
 *  一次性打开数千个句柄并让全部正文同时驻留内存。上限真源 files.wordCountConcurrency。 */
function createTaskLimiter(limitOf: () => number) {
  let running = 0
  const waiting: Array<() => void> = []
  const drain = (): void => {
    const limit = Math.max(1, limitOf())
    while (running < limit && waiting.length > 0) {
      running += 1
      waiting.shift()?.()
    }
  }
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < Math.max(1, limitOf())) running += 1
    else await new Promise<void>(resolve => { waiting.push(resolve) })
    try {
      return await task()
    } finally {
      running -= 1
      drain()
    }
  }
}
const withWordCountSlot = createTaskLimiter(() => C().files.wordCountConcurrency)


// 按前缀清除目录子树的字数缓存条目：删除/移动目录后避免残留指向已不存在路径的陈旧键（缓存无界增长）
function invalidateWordCountCacheTree(absDir: string): void {
  const prefix = absDir + sep
  for (const key of wordCountCache.keys()) {
    if (key.startsWith(prefix)) wordCountCache.delete(key)
  }
}

/** 释放某小说根目录子树的全部字数缓存（窗口关闭/小说删除时调用）：
 *  缓存键为绝对路径且跨小说只增不减，无释放路径即慢性泄漏；
 *  canonical 根真实路径缓存同键释放（目录删除重建后链接形态可能已变） */
export function evictWordCountCache(cwd: string): void {
  invalidateWordCountCacheTree(cwd)
  evictWorkspaceRealPath(cwd)
}

// 路径规范化为 POSIX 风格（06 api.md §路径索引约定）
// 获取工作空间相对路径
function toRelative(cwd: string, absPath: string): string {
  return toPosix(relative(cwd, absPath))
}

/** 工作空间路径守卫的 file-ops 适配层：统一消费 canonical 相对路径与真实路径包含性结果。 */
function assertInsideCwd(cwd: string, candidate: string): void {
  try {
    assertCanonicalWorkspacePath(cwd, candidate, { allowRoot: true, allowMissing: true, blockConfig: true })
  } catch (error) {
    // 对外统一既有中文越界文案；链接拒绝仍 fail-closed。
    if (error instanceof Error && error.message.startsWith('路径包含链接')) throw new Error(PATH_ESCAPE_ERROR)
    throw error
  }
}

// 文件树 = 工作空间根目录的真实全量树（IDEA Project 视图同构）：
// 根下所有目录与文件全部展示，不做扩展名/位置过滤；仅排除两类系统条目——
// .inkmind（应用配置目录，写/删/移入口另有结构拒绝）与原子写临时文件（保存瞬间的幽灵条目）。
// skipWordCount：仅需路径清单的消费方（全局搜索作用域）跳过逐文件 stat+读取计字数——
// 即输即搜每次按键触发，字数对搜索无用，全部文本文件会被完整读两遍（树一遍、匹配一遍）
interface ReadTreeOptions {
  skipWordCount?: boolean
  /** 作品类型（排序规则按类型区分；缺省按目录事实识别，再缺省按小说） */
  projectKind?: WorkKind
}

export async function readTree(cwd: string, options: ReadTreeOptions = {}): Promise<FileTreeNodeData[]> {
  try {
    const projectKind = options.projectKind ?? detectProjectKind(cwd) ?? 'novel'
    return await buildSubTree(cwd, cwd, options.skipWordCount === true, projectKind)
  } catch (err) {
    // 根目录不可读属异常态（工作空间被外部删除/权限破坏）：上抛让 IPC 以失败返回——
    // 渲染层 loadFileTree 已有 fileTreeError 错误态与重试 UI；静默降级空树会让
    // 「目录被删」与「真空小说」不可区分，刷新按钮的报错路径永不触发
    console.error(`[file-ops] 文件树根目录读取失败: ${cwd}`, err)
    throw new Error(`工作空间目录读取失败：${describeError(err)}`)
  }
}

// 递归构建目录子树：目录优先、文件殿后；目录间按「产出顺序 → 自建目录自然序 → 资料库」——
// 产出顺序按作品类型（小说/剧本）取创作动线，资料库恒排所有目录最后；
// 自建目录排预设目录之后自然序（「第十二章」排在「第三章」后；纯 localeCompare 拼音序会把章序排乱）
async function buildSubTree(cwd: string, dirPath: string, skipWordCount: boolean, projectKind: WorkKind): Promise<FileTreeNodeData[]> {
  // 每个目录只做一次完整守卫（父目录已验证 + 子项非符号链接 ⇒ 子项不可能逃出根）。
  // 逐条目再跑一遍 assertCanonicalWorkspacePath 会对每个条目重复 lstat/realpath 整条祖先链，
  // 500 条 × 深度 3 就是数千次同步系统调用，全部落在主进程事件循环上。
  assertCanonicalWorkspacePath(cwd, dirPath, {
    kind: 'directory',
    allowMissing: false,
    allowRoot: dirPath === cwd,
    blockConfig: true,
  })
  const entries = await readdir(dirPath, { withFileTypes: true })

  const nodes = (
    await Promise.all(
      entries.map(async (entry): Promise<FileTreeNodeData | null> => {
        // 符号链接/junction 不纳入文件树，避免递归读取工作区外目标。
        if (entry.isSymbolicLink()) return null
        // 过滤 .inkmind 应用配置目录（Windows/macOS 大小写归一）。
        if (isInkmindPathSegment(entry.name)) return null
        const childPath = join(dirPath, entry.name)
        // 过滤原子写临时文件：保存瞬间 rename 未完成时不得闪现为树节点
        if (entry.name.startsWith(C().paths.atomicWriteTmpPrefix)) return null

        const absPath = childPath
        const relPath = toRelative(cwd, absPath)
        // readdir 之后条目可能被替换/移除（TOCTOU）：真实身份必须是普通文件或目录。
        // 只 stat 本条目一次（祖先链已由目录级守卫覆盖），特殊形态/链接条目静默丢弃。
        let info
        try {
          info = await lstat(absPath)
        } catch {
          return null
        }
        if (!info.isFile() && !info.isDirectory()) return null

        if (entry.isDirectory()) {
          let children: FileTreeNodeData[]
          try {
            children = await buildSubTree(cwd, absPath, skipWordCount, projectKind)
          } catch {
            // 目录在读取窗口内被替换/移除：跳过该子树，不拖垮整棵树（与既有逐条目守卫同口径）
            return null
          }
          return {
            type: 'directory',
            name: entry.name,
            path: relPath,
            children,
            expanded: false
          }
        }

        const node: FileTreeNodeData = {
          type: 'file',
          name: entry.name,
          path: relPath,
          // 文本可预览标记（渲染层据此门控打开；二进制文件仅展示不可打开）
          text: isTextFileName(entry.name),
          // 图片标记（编辑区以只读图片预览打开，不进文本缓冲；判定单一来源 text-files.ts）
          image: isImageFileName(entry.name),
        }
        // 编辑模式徽章标记（树节点 fileType 徽章与标签页编辑模式同源：editorFileModeOf 单一裁决；
        // 正文扩展名判定与 editorFileModeOf 共用 isBodyFileName 的大小写归一，TXT 大写同样出徽章）
        const mode = editorFileModeOf(entry.name)
        if (mode !== 'txt' || isBodyFileName(entry.name)) {
          node.fileType = mode
        }
        // 大纲图格式标记（.mind/.tl）：目录树图标与打开路由共用同一映射表（shared/outline-formats）
        if (isOutlineGraphFormat(entry.name)) {
          node.outlineKind = outlineFormatOf(entry.name)
        } else if (isCharacterGraphFileName(entry.name)) {
          // 角色关系图（.rel）：与大纲图格式共用树图标/徽章通道（shared/character-graph-format）
          node.outlineKind = 'characterGraph'
        } else if (isScriptFileName(entry.name)) {
          // 剧本正文（.script）：目录树图标与打开路由共用同一判定（shared/script-format）
          node.outlineKind = 'screenplay'
        }
        // 文本文件计算字数（skipWordCount 消费方跳过：字数非其所需）。
        // 体积闸门：超过读取上限的文件不整份解码进主进程（几百 MB 的合集会在大目录刷新时
        // 造成数秒主线程停顿与整份字符串内存翻倍；P7 性能门禁与 OOM 风险都由这一步挡住）。
        // 角色设计域的 .md 顺带取 front matter 的 gender（同一次读盘，不额外 IO）：目录树性别色点用，
        // 解析只取单个标量、坏卡返回空串，不影响字数统计与其它文件。
        const readsGender = isCharacterDesignDir(relPath) && entry.name.toLowerCase().endsWith('.md')
        if (!skipWordCount && node.text && info.size <= C().limits.readMaxBytes) {
          await withWordCountSlot(async () => {
            try {
              const cached = wordCountCache.get(absPath)
              if (cached && cached.mtimeMs === info.mtimeMs) {
                node.wordCount = cached.count
                if (readsGender && cached.gender !== '') node.gender = cached.gender
              } else {
                const content = await fsReadFile(absPath, 'utf-8')
                const cnt = countWords(content)
                const gender = readsGender ? readCharacterCardGender(content) : ''
                wordCountCache.set(absPath, { mtimeMs: info.mtimeMs, count: cnt, gender })
                node.wordCount = cnt
                if (gender !== '') node.gender = gender
              }
            } catch {
              // 读取失败（权限、文件消失等）不设置 wordCount，静默降级
            }
          })
        }
        return node
      })
    )
  ).filter((n): n is FileTreeNodeData => n !== null)

  // 产出顺序每目录取一次：已知预设目录按顺序，未知目录居中自然序，资料库恒排目录最后
  const ordered = getDirectorySortOrder(toRelative(cwd, dirPath), projectKind)
  const orderIndex = new Map(ordered.map((name, index) => [name, index] as const))
  const unknownRank = ordered.length
  const materialName = C().dirNames.material
  const materialRank = ordered.length + 1
  const rankOf = (name: string): number => {
    if (name === materialName) return materialRank
    return orderIndex.get(name) ?? unknownRank
  }
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    if (a.type === 'directory') {
      const ra = rankOf(a.name)
      const rb = rankOf(b.name)
      if (ra !== rb) return ra - rb
    }
    return compareNaturalName(a.name, b.name)
  })

  return nodes
}

// 读取文件内容（仅文本文件：二进制文件树中可见但不可预览，utf-8 强读会产生乱码缓冲）
export async function readFile(cwd: string, filePath: string): Promise<string> {
  const absPath = resolve(cwd, filePath)
  try {
    assertInsideCwd(cwd, absPath)
  } catch (error) {
    // 根目录/目标在守卫阶段消失时与读盘 ENOENT 同口径，保留 code 供 version-repository 分支。
    if (error instanceof Error && /工作空间根目录/.test(error.message)) {
      const missing = new Error(`${C().uiMessages.fileMissing}：${filePath}`) as NodeJS.ErrnoException
      missing.code = 'ENOENT'
      throw missing
    }
    throw error
  }
  if (!isTextFileName(basename(filePath))) throw new Error('仅支持文本文件格式的预览')
  try {
    return await fsReadFile(absPath, 'utf-8')
  } catch (e) {
    // 原生英文错误（ENOENT: no such file or directory, open '...'）直达渲染层 toast
    // 违反中文错误约定：文件被外部删除/移动的竞态下归一为中文文案。
    // 保留 code='ENOENT'：version-repository.disk()/dsh-tools 等调用方以 code 判定
    // 「首写/文件不存在」分支，丢 code 会把首写误判为真实 IO 故障。
    // 其余 errno（EISDIR/EACCES/EPERM/EBUSY 等）与写/删/移入口同口径走 normalizeEntryOpError
    // 归一为 entryOpErrors 中文文案（保留 code），不再把原生英文消息直达渲染层
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      const normalized = new Error(`${C().uiMessages.fileMissing}：${filePath}`) as NodeJS.ErrnoException
      normalized.code = 'ENOENT'
      throw normalized
    }
    throw normalizeEntryOpError(e as NodeJS.ErrnoException)
  }
}


// 写入文件内容（实时保存 R9，debounce 由渲染进程处理）
//
// expectedContent（可选）：**写前比较并交换（CAS）**——传了就要求「磁盘此刻仍是自己以为的那份」，
// 不是就拒写（抛 writeConflictDetected），交由渲染层走分叉横幅（用户的未保存版本与外部版本都保住）。
// 为什么必须有：自动保存是防抖触发的，外部工具（另一个编辑器/脚本/AI）在这期间改了同一文件时，
// 事件驱动的分叉检测可能还没回来 → 没有 CAS 就会把旧缓冲写回去，**外部的新内容被静默覆盖**。
// 比较放在写车道锁内（与写入同一把锁）：否则「检查—写入」之间仍有被别人改掉的窗口。
interface WriteFileExpectation {
  /** 磁盘此刻必须仍是这份内容；文件不存在一律视为冲突（空文件与「文件被删」是两种事实） */
  expectedContent?: string
  /** 目标必须仍不存在（新建车道）；与 expectedContent 互斥，同时给出时以 expectMissing 为准 */
  expectMissing?: boolean
}

export async function writeFile(
  cwd: string,
  filePath: string,
  content: string,
  expectation?: string | WriteFileExpectation,
): Promise<void> {
  const expected: WriteFileExpectation = typeof expectation === 'string' ? { expectedContent: expectation } : expectation ?? {}
  const absPath = resolve(cwd, filePath)
  assertInsideCwd(cwd, absPath)
  assertNotConfigPath(toPosix(normalize(filePath)))
  // 锁定检查：被锁定的文件（或所在目录被锁定）禁止任何修改（人为编辑 + AI 落盘）；
  // 锁定键为 POSIX 相对路径，检查前与 dsh-tools 的 normalizedRel 口径一致地归一化
  // （反斜杠/./ 前缀/冗余段），避免非规范路径绕过写保护
  const lockPath = toPosix(normalize(filePath))
  const violation = await lockViolation(cwd, lockPath, 'write')
  if (violation) throw new Error(violation)
  return withOptionalChapterTitleLock(cwd, lockPath, () => withWorkspaceMutationLocks(cwd, [filePath], async () => {
    // 锁定复核放在写锁内：首次检查到拿到锁之间可能被用户锁定，窗口期内直接写会破坏
    // 「锁定文件禁止任何修改」的硬保证（等待锁的时间越长，这个窗口越明显）。
    const violationNow = await lockViolation(cwd, lockPath, 'write')
    if (violationNow) throw new Error(violationNow)
    // mkdir/原子写前后都复核，阻断父目录在等待期间被替换为链接或越界别名。
    assertCanonicalWorkspacePath(cwd, absPath, { allowMissing: true })
    // 章纲标题唯一性在真正落盘前检查；同文件自身编辑由 sourcePath=target 排除。
    await assertUniqueChapterOutlineTitle(cwd, lockPath)
    await mkdir(dirname(absPath), { recursive: true })
    const commitTarget = assertCanonicalWorkspacePath(cwd, absPath, { allowMissing: true })
    const writePath = commitTarget.exists ? commitTarget.realPath : absPath
    // CAS 比较（锁内）：磁盘此刻必须仍是调用方以为的那份。
    // 「文件不存在」与「空文件」是两种事实：期望内容为 '' 时文件被删同样按冲突拒绝，
    // 否则任务期间被删除的空文件会被下一次保存/AI 写入静默重建。
    if (expected.expectMissing) {
      if (existsSync(writePath)) throw new Error(C().uiMessages.writeConflictDetected)
    } else if (expected.expectedContent !== undefined) {
      const current = await readFileForCompare(cwd, filePath)
      if (current === null || current !== expected.expectedContent) {
        throw new Error(C().uiMessages.writeConflictDetected)
      }
    }
    // TOCTOU/环境错误归一：writeTextAtomically 重试耗尽后的 EPERM/EBUSY（杀毒软件/索引服务占用句柄）、
    // EACCES/ENOSPC 是原生英文消息，不得直达渲染端自动保存 toast（其余条目入口同口径）
    await writeTextAtomically(writePath, content).catch((e: NodeJS.ErrnoException) => {
      throw normalizeEntryOpError(e)
    })
    // 写入后清除字数缓存，下次 readTree 时重新计算
    wordCountCache.delete(absPath)
  }))
}

/** CAS 比较用的磁盘现值：文件不存在返回 null（与空文件区分）；其余读失败不吞（fail-closed：读不到就不写） */
async function readFileForCompare(cwd: string, filePath: string): Promise<string | null> {
  try {
    return await readFile(cwd, filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}


function validateEntryName(name: string): string {
  const messages = C().uiMessages
  if (typeof name !== 'string') throw new Error(messages.entryNameInvalid)
  const trimmed = name.trim()
  // 与渲染层 useContextMenu 校验对齐：分隔符已被正则拦截，仅拒绝纯 '.'/'..'，
  // 放行「第1..2章合并.md」等内嵌 .. 的合法文件名
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('\0') || /[\\/]/.test(trimmed)) {
    throw new Error(messages.entryNameSeparator)
  }
  // 非法字符正则真源 validation.entryNameForbiddenChars（与渲染层同源）
  if (compiledRegex(C().validation.entryNameForbiddenChars).test(trimmed)) throw new Error(messages.entryNameInvalidChars)
  // 跨平台对齐（与 transfer.assertSafeEntryName / isSafePathSegment 同口径）：Win32 会剥掉段尾点号，
  // 保留设备名（CON/NUL/COM1…，含扩展名形态）会写向设备——两者都不得作为普通条目名落盘
  if (/[ .]$/.test(trimmed)) throw new Error(messages.entryNameInvalid)
  if (C().validation.windowsReservedNames.includes(trimmed.split('.')[0].toUpperCase())) throw new Error(messages.entryNameInvalid)
  return trimmed
}

/** 同一路径或位于其子树内（段边界；大小写不敏感平台按文件系统身份归一） */
function isSameOrDescendantPath(candidate: string, ancestor: string): boolean {
  const candidateKey = filesystemPathKey(candidate.replace(/\\/g, '/')).replace(/\/+$/, '')
  const ancestorKey = filesystemPathKey(ancestor.replace(/\\/g, '/')).replace(/\/+$/, '')
  return candidateKey === ancestorKey || (ancestorKey !== '' && candidateKey.startsWith(`${ancestorKey}/`))
}

// 条目路径守卫：拒绝空路径、根路径与任何含 `..` 段的路径，
// 防止 join(cwd, '') 解析为工作空间根后被整树删除/移动。
// 返回归一化规范形（与 writeFile 写保护归一化 toPosix(normalize(...)) 同口径：折叠 '.' 段与冗余分隔符、
// 反斜杠转 posix、去尾斜杠），调用方一律以返回值做守卫匹配与 join——
// '设计/'、'设计\.' 等变体 join 后与 '设计' 同目标，'.\' 类变体解析回工作空间根，原始串精确匹配会漏判
function assertValidEntryPath(path: string): string {
  // 路径无效文案：真源 uiMessages.entryPathInvalid
  const invalid = C().uiMessages.entryPathInvalid
  if (!path || path === '.' || path === '/') throw new Error(invalid)
  const posix = path.replace(/\\/g, '/')
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) throw new Error(invalid)
  if (path.split(/[\\/]/).some(segment => segment === '..')) throw new Error(invalid)
  const canonical = toPosix(normalize(path)).replace(/\/+$/, '')
  if (!canonical || canonical === '.') throw new Error(invalid)
  return canonical
}

// 条目增删改操作的原生竞态错误归一（readFile 的 ENOENT 归一先例同口径）：existsSync/stat 预检与
// 实际 rename/rm 之间条目状态可能被外部改变（TOCTOU），原生英文错误（EEXIST/ENOENT/EBUSY/EPERM）
// 不得直达渲染端 toast；归一为既有中文文案（uiMessages.entryOpErrors 真源），保留原 code 供调用方分支判定
function normalizeEntryOpError(e: NodeJS.ErrnoException): NodeJS.ErrnoException {
  const message = e.code ? C().uiMessages.entryOpErrors[e.code] : undefined
  if (!message) return e
  const normalized = new Error(message) as NodeJS.ErrnoException
  normalized.code = e.code
  return normalized
}

// 配置目录结构拒绝：.inkmind/ 为应用配置目录（status.json/novels.json 等），
// directory-guide 声明其任何时候不可写入；buildSubTree 仅在展示层过滤，写/删/移入口须结构拒绝。
// 段归一与真实路径解析同源 workspace-path-guard 的 isInkmindPathSegment（大小写/尾随点空格只此一处）
function assertNotConfigPath(canonical: string): void {
  if (canonical.split('/').some(isInkmindPathSegment)) {
    throw new Error(CONFIG_DIR_ERROR)
  }
}

// 新建文件/目录（IDEA 同构：任意层级、任意文件名与扩展名，名称原样落盘不做收敛）
export async function createEntry(cwd: string, parentPath: string, name: string, type: 'file' | 'directory'): Promise<void> {
  // 根级别（''/'.'）= 工作空间根：与其余层级同权创建，仅 .inkmind 结构拒绝
  const parentCanonical = parentPath === '' || parentPath === '.' || parentPath === '/' ? '' : assertValidEntryPath(parentPath)
  const entryName = validateEntryName(name)
  // 配置目录结构拒绝：父目录与「父目录+新名称」一并校验（'.inkmind' 作为新名称建目录同拒）
  assertNotConfigPath(parentCanonical === '' ? entryName : `${parentCanonical}/${entryName}`)
  const parentAbsPath = join(cwd, parentCanonical)
  assertInsideCwd(cwd, parentAbsPath)
  // 父目录必须真实存在且为普通目录：否则 recursive/普通 mkdir 可能把别名目录带入写入链。
  // allowMissing 与上方 existsSync 预检同口径：父目录在预检后消失时由下方 exists 复核给出中文文案，
  // 不得把守卫的「路径不存在：<绝对路径>」直达渲染层
  if (!existsSync(parentAbsPath)) throw new Error('父目录不存在')
  const parent = assertCanonicalWorkspacePath(cwd, parentAbsPath, { allowRoot: true, allowMissing: true, kind: 'directory' })
  if (!parent.exists) throw new Error('父目录不存在')
  const absPath = join(parentAbsPath, entryName)
  assertInsideCwd(cwd, absPath)
  const newEntryCanonical = parentCanonical === '' ? entryName : `${parentCanonical}/${entryName}`
  return withOptionalChapterTitleLock(cwd, newEntryCanonical, () => withWorkspaceMutationLocks(cwd, [absPath], async () => {
    // 提交前再次检查父目录与目标，锁内不接受外部替换后的链接/越界路径。
    // allowMissing 与预检同口径：父目录在预检与锁获取之间被外部删除时给出「父目录不存在」中文文案，
    // 不得把守卫的「路径不存在：<绝对路径>」直达渲染层（目标复核同为 allowMissing 语义）
    const violation = await lockViolation(cwd, newEntryCanonical, 'create')
    if (violation) throw new Error(violation)
    const parent = assertCanonicalWorkspacePath(cwd, parentAbsPath, { allowRoot: true, allowMissing: true, kind: 'directory' })
    if (!parent.exists) throw new Error('父目录不存在')
    assertCanonicalWorkspacePath(cwd, absPath, { allowMissing: true })
    if (existsSync(absPath)) throw new Error(C().uiMessages.entryCreateExists)
    if (type === 'file') await assertUniqueChapterOutlineTitle(cwd, newEntryCanonical)
    // 原子创建语义：文件使用 wx，目录使用非递归 mkdir；目标在检查后被抢占时由原生 EEXIST 拒绝。
    if (type === 'directory') {
      await mkdir(absPath).catch((e: NodeJS.ErrnoException) => {
        throw normalizeEntryOpError(e)
      })
    } else {
      await fsWriteFile(absPath, '', { encoding: 'utf-8', flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
        throw normalizeEntryOpError(e)
      })
    }
    assertCanonicalWorkspacePath(cwd, absPath, { kind: type === 'directory' ? 'directory' : 'file' })
  }))
}

// 重命名：名称原样落盘（IDEA 同构，不做扩展名收敛）；返回最终磁盘文件名供调用方拼接新路径
export async function renameEntry(cwd: string, oldPath: string, newName: string): Promise<{ finalName: string }> {
  const entryPath = assertValidEntryPath(oldPath)
  assertNotConfigPath(entryPath)
  const resolvedNewName = validateEntryName(newName)
  const oldAbs = join(cwd, entryPath)
  assertNotConfigPath(resolvedNewName)
  const newAbs = join(dirname(oldAbs), resolvedNewName)
  assertInsideCwd(cwd, oldAbs)
  assertInsideCwd(cwd, newAbs)
  const caseInsensitivePlatform = process.platform === 'win32' || process.platform === 'darwin'
  const caseOnlyRename = caseInsensitivePlatform && newAbs.toLowerCase() === oldAbs.toLowerCase()
  const newEntryCanonical = toPosix(join(dirname(entryPath), resolvedNewName))

  return withOptionalChapterTitleLock(cwd, newEntryCanonical, () => withWorkspaceMutationLocks(cwd, [oldAbs, newAbs], async () => {
    const violation = await lockViolation(cwd, entryPath, 'move')
    if (violation) throw new Error(violation)
    if (!existsSync(oldAbs)) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const source = assertCanonicalWorkspacePath(cwd, oldAbs, { allowMissing: true, kind: 'any' })
    if (!source.exists) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const sourceInfo = await lstat(oldAbs).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
    if (sourceInfo.isSymbolicLink()) throw new Error(PATH_ESCAPE_ERROR)
    assertCanonicalWorkspacePath(cwd, dirname(oldAbs), { allowRoot: true, allowMissing: true, kind: 'directory' })
    // 提交前再次检查目标；case-only 重命名的目标就是源实体本身。
    const target = assertCanonicalWorkspacePath(cwd, newAbs, { allowMissing: true })
    if (target.exists && !caseOnlyRename) throw new Error(C().uiMessages.entryOpErrors.EEXIST)
    if (sourceInfo.isFile()) await assertUniqueChapterOutlineTitle(cwd, newEntryCanonical, entryPath)
    // 双路径锁 + 提交前复查收紧覆盖窗口；原生 EEXIST/ENOENT/EBUSY 统一走既有中文文案。
    await rename(oldAbs, newAbs).catch((e: NodeJS.ErrnoException) => { throw normalizeEntryOpError(e) })
    assertCanonicalWorkspacePath(cwd, newAbs, { kind: sourceInfo.isDirectory() ? 'directory' : 'file' })
    wordCountCache.delete(oldAbs)
    wordCountCache.delete(newAbs)
    // 目录改名与 move 同口径：源子树缓存键以旧绝对路径为前缀，不清除即永久残留。
    invalidateWordCountCacheTree(oldAbs)
    return { finalName: resolvedNewName }
  }))
}
// 删除（递归销毁用户数据，成功必留痕）
export async function deleteEntry(cwd: string, path: string): Promise<void> {
  const entryPath = assertValidEntryPath(path)
  assertNotConfigPath(entryPath)
  const absPath = join(cwd, entryPath)
  assertInsideCwd(cwd, absPath)
  return withWorkspaceMutationLocks(cwd, [absPath], async () => {
    const violation = await lockViolation(cwd, entryPath, 'delete')
    if (violation) throw new Error(violation)
    if (!existsSync(absPath)) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const target = assertCanonicalWorkspacePath(cwd, absPath, { allowMissing: true, kind: 'any' })
    if (!target.exists) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const info = await lstat(absPath).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
    if (info.isSymbolicLink()) throw new Error(PATH_ESCAPE_ERROR)
    // 删除前再次复核真实身份，避免守卫后父目录被替换为 junction。
    assertCanonicalWorkspacePath(cwd, absPath, { kind: info.isDirectory() ? 'directory' : 'file' })
    await rm(absPath, { recursive: true, force: false }).catch((e: NodeJS.ErrnoException) => {
      throw normalizeEntryOpError(e)
    })
    wordCountCache.delete(absPath)
    invalidateWordCountCacheTree(absPath)
    writeLog('info', 'main', `[file-ops] 条目已删除 path=${entryPath}`)
  })
}

// 移动/复制共用的目标目录守卫文案（constants 无对应键，提为模块级常量防两处字面量漂移）
const DEST_DIR_MISSING = '目标目录不存在'
const DEST_NOT_DIRECTORY = '目标路径不是目录'

// 移动：名字与扩展名原样保留（文件身份不变），目标可为工作空间根（''/'.'）或任意目录
export async function moveEntry(cwd: string, srcPath: string, destDirPath: string): Promise<void> {
  const entryPath = assertValidEntryPath(srcPath)
  assertNotConfigPath(entryPath)
  const srcAbs = join(cwd, entryPath)
  assertInsideCwd(cwd, srcAbs)
  // 目标目录先做词法边界校验，'../escape' 等变体统一走「路径越界」而非结构无效文案。
  assertInsideCwd(cwd, resolve(cwd, destDirPath))
  const destIsRoot = resolve(cwd, destDirPath) === resolve(cwd)
  const destCanonical = destIsRoot ? '' : assertValidEntryPath(destDirPath)
  const destDirAbs = join(cwd, destCanonical)
  const destAbs = join(destDirAbs, basename(srcAbs))
  assertInsideCwd(cwd, destDirAbs)
  try {
    assertInsideCwd(cwd, destAbs)
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('路径父级不是目录') || error.message.startsWith('路径不是普通目录'))) throw new Error(DEST_NOT_DIRECTORY)
    throw error
  }
  assertNotConfigPath(toPosix(relative(cwd, destDirAbs)))
  assertNotConfigPath(toPosix(relative(cwd, destAbs)))
  const newEntryCanonical = toPosix(relative(cwd, destAbs))
  return withOptionalChapterTitleLock(cwd, newEntryCanonical, () => withWorkspaceMutationLocks(cwd, [srcAbs, destAbs], async () => {
    const sourceViolation = await lockViolation(cwd, entryPath, 'move')
    if (sourceViolation) throw new Error(sourceViolation)
    const destinationViolation = await lockViolation(cwd, destCanonical, 'paste')
    if (destinationViolation) throw new Error(destinationViolation)
    if (!existsSync(srcAbs)) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const source = assertCanonicalWorkspacePath(cwd, srcAbs, { allowMissing: true, kind: 'any' })
    if (!source.exists) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
    const sourceInfo = await lstat(srcAbs).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
    if (sourceInfo.isSymbolicLink()) throw new Error(PATH_ESCAPE_ERROR)
    // 自拖拽检查：源是目标目录的祖先则拒绝（不能将目录移入自身或其子目录）
    const normalizedSource = toPosix(relative(cwd, srcAbs)).replace(/\/$/, '')
    const normalizedDestination = toPosix(relative(cwd, destDirAbs)).replace(/\/$/, '')
    if (isSameOrDescendantPath(normalizedDestination, normalizedSource)) {
      throw new Error('不能将目录移动到自身或其子目录内')
    }
    if (!existsSync(destDirAbs)) throw new Error(DEST_DIR_MISSING)
    const destInfo = await lstat(destDirAbs).catch(() => { throw new Error(DEST_DIR_MISSING) })
    if (destInfo.isSymbolicLink() || !destInfo.isDirectory()) throw new Error(DEST_NOT_DIRECTORY)
    const destinationDir = assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, allowMissing: true, kind: 'directory' })
    if (!destinationDir.exists) throw new Error(DEST_DIR_MISSING)
    const target = assertCanonicalWorkspacePath(cwd, destAbs, { allowMissing: true })
    if (target.exists) throw new Error(C().uiMessages.entryOpErrors.EEXIST)
    await assertUniqueChapterOutlineTransfer(cwd, entryPath, newEntryCanonical, 'move')
    // 提交前再次复核源/目标，缩短外部替换父目录或抢占目标造成的竞态窗口。
    assertCanonicalWorkspacePath(cwd, srcAbs, { kind: sourceInfo.isDirectory() ? 'directory' : 'file' })
    assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, kind: 'directory' })
    assertCanonicalWorkspacePath(cwd, destAbs, { allowMissing: true })
    await rename(srcAbs, destAbs).catch((e: NodeJS.ErrnoException) => { throw normalizeEntryOpError(e) })
    wordCountCache.delete(srcAbs)
    wordCountCache.delete(destAbs)
    invalidateWordCountCacheTree(srcAbs)
    invalidateWordCountCacheTree(destAbs)
  }))
}

/** 复制源树逐段检查链接：cp 保留链接时，根外目标会成为下一次读取/执行的越权载体。 */
async function assertCopyTreeHasNoLinks(path: string): Promise<void> {
  // readdir 与 lstat 之间的消失窗口（并发删除）：按 ENOENT 中文文案归一，不直达渲染层
  const info = await lstat(path).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
  if (info.isSymbolicLink()) throw new Error(PATH_ESCAPE_ERROR)
  if (!info.isDirectory()) {
    if (!info.isFile()) throw new Error('路径不是普通文件或目录')
    return
  }
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) await assertCopyTreeHasNoLinks(join(path, entry.name))
}

// 粘贴冲突名解析（IDEA/资源管理器同构）：目标已存在时依次尝试「name - 副本」「name - 副本 2」…
// 扩展名保留在副本后缀之后（第二章.txt → 第二章 - 副本.txt）
function resolveCopyName(destDirAbs: string, name: string): string {
  if (!existsSync(join(destDirAbs, name))) return name
  const dot = name.lastIndexOf('.')
  // 点开头文件（.gitignore）的「扩展名」不参与拆分，整体加后缀
  const splitAt = dot > 0 ? dot : name.length
  const base = name.slice(0, splitAt)
  const ext = name.slice(splitAt)
  // 「副本」持久化进磁盘文件名：真源 uiMessages.copySuffix
  const suffix = C().uiMessages.copySuffix
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? `${base} - ${suffix}${ext}` : `${base} - ${suffix} ${i}${ext}`
    if (!existsSync(join(destDirAbs, candidate))) return candidate
  }
}

/** 复制文件/目录到目标目录（粘贴-复制语义）：同名冲突自动派生副本名。
 *  返回最终相对路径（渲染端据此刷新选中/展开态） */
export async function copyEntry(cwd: string, srcPath: string, destDirPath: string): Promise<{ finalPath: string }> {
  const entryPath = assertValidEntryPath(srcPath)
  assertNotConfigPath(entryPath)
  const srcAbs = join(cwd, entryPath)
  assertInsideCwd(cwd, srcAbs)
  assertInsideCwd(cwd, resolve(cwd, destDirPath))
  const destIsRoot = resolve(cwd, destDirPath) === resolve(cwd)
  const destCanonical = destIsRoot ? '' : assertValidEntryPath(destDirPath)
  const destDirAbs = join(cwd, destCanonical)
  assertInsideCwd(cwd, destDirAbs)
  assertNotConfigPath(toPosix(relative(cwd, destDirAbs)))
  if (!existsSync(srcAbs)) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
  const source = assertCanonicalWorkspacePath(cwd, srcAbs, { allowMissing: true, kind: 'any' })
  if (!source.exists) throw new Error(C().uiMessages.entryOpErrors.ENOENT)
  const sourceInfo = await lstat(srcAbs).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
  if (sourceInfo.isSymbolicLink()) throw new Error(PATH_ESCAPE_ERROR)
  // 目录不得复制进自身子树（无限递归结构错误，与 moveEntry 自拖拽守卫同口径）
  const normalizedSource = toPosix(relative(cwd, srcAbs)).replace(/\/$/, '')
  const normalizedDestination = toPosix(relative(cwd, destDirAbs)).replace(/\/$/, '')
  if (sourceInfo.isDirectory() && isSameOrDescendantPath(normalizedDestination, normalizedSource)) {
    throw new Error('不能将目录复制到自身或其子目录内')
  }
  if (!existsSync(destDirAbs)) throw new Error(DEST_DIR_MISSING)
  const destInfo = await lstat(destDirAbs).catch(() => { throw new Error(DEST_DIR_MISSING) })
  if (destInfo.isSymbolicLink() || !destInfo.isDirectory()) throw new Error(DEST_NOT_DIRECTORY)
  const destinationDir = assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, allowMissing: true, kind: 'directory' })
  if (!destinationDir.exists) throw new Error(DEST_DIR_MISSING)

  return withOptionalChapterTitleLock(cwd, destCanonical, () => withWorkspaceMutationLocks(cwd, [srcAbs, destDirAbs], async () => {
    const destinationViolation = await lockViolation(cwd, destCanonical, 'paste')
    if (destinationViolation) throw new Error(destinationViolation)
    assertCanonicalWorkspacePath(cwd, srcAbs, { kind: sourceInfo.isDirectory() ? 'directory' : 'file' })
    assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, kind: 'directory' })
    // 逐段无链接检查与 cp 同锁：锁外检查到复制之间源树内被并发植入的符号链接，
    // 会以链接形态落进目标目录（与 move/delete/rename 的锁内身份复核同口径）
    await assertCopyTreeHasNoLinks(srcAbs)
    const finalName = resolveCopyName(destDirAbs, basename(srcAbs))
    const destAbs = join(destDirAbs, finalName)
    const finalPath = destCanonical === '' ? finalName : `${destCanonical}/${finalName}`
    assertInsideCwd(cwd, destAbs)
    assertCanonicalWorkspacePath(cwd, destAbs, { allowMissing: true })
    await assertUniqueChapterOutlineTransfer(cwd, entryPath, finalPath, 'copy')
    // force:false：node:fs/promises cp 默认 force=true 会静默覆盖既有目标（errorOnExist 仅在 force=false 时生效）
    await cp(srcAbs, destAbs, { recursive: sourceInfo.isDirectory(), force: false, errorOnExist: true, dereference: false }).catch((e: NodeJS.ErrnoException) => {
      throw normalizeEntryOpError(e)
    })
    assertCanonicalWorkspacePath(cwd, destAbs, { kind: sourceInfo.isDirectory() ? 'directory' : 'file' })
    return { finalPath }
  }))
}

export interface ExternalImportEntry {
  sourcePath: string
  finalPath: string
  kind: 'file' | 'directory'
}

export interface ExternalImportResult {
  entries: ExternalImportEntry[]
  errors: Array<{ sourcePath: string; reason: string }>
}

/** 外部路径规范化（拖入/粘贴的系统绝对路径）：拒绝相对路径、NUL 与磁盘根目录 */
function normalizeExternalSourcePath(raw: string): string {
  const value = raw.trim()
  if (!value) throw new Error('外部路径为空')
  if (value.includes('\0')) throw new Error('外部路径含非法字符')
  if (!isAbsolute(value)) throw new Error('外部路径必须是绝对路径')
  const normalized = resolve(value)
  if (parse(normalized).root === normalized) throw new Error('不能导入磁盘根目录')
  return normalized
}

/** 把外部文件/文件夹导入到工作空间目标目录（IDEA 式粘贴/拖入语义）：
 *  - 逐个源复制，同名冲突沿用 copyEntry 的「副本」派生规则；单个失败不阻断其余条目；
 *  - 源顶层与树内符号链接一律拒绝（防止把外部链接树搬进工作区成为越权载体）；
 *  - 目标目录走与 copyEntry 同口径的路径围栏、配置目录拒绝与写锁检查。 */
export async function importExternalEntries(
  cwd: string,
  destDirPath: string,
  sourcePaths: readonly string[],
): Promise<ExternalImportResult> {
  if (sourcePaths.length === 0) throw new Error('缺少要导入的外部路径')
  const destIsRoot = resolve(cwd, destDirPath) === resolve(cwd)
  const destCanonical = destIsRoot ? '' : assertValidEntryPath(destDirPath)
  const destDirAbs = join(cwd, destCanonical)
  assertInsideCwd(cwd, destDirAbs)
  assertNotConfigPath(toPosix(relative(cwd, destDirAbs)))
  if (!existsSync(destDirAbs)) throw new Error(DEST_DIR_MISSING)
  const destInfo = await lstat(destDirAbs).catch(() => { throw new Error(DEST_DIR_MISSING) })
  if (destInfo.isSymbolicLink() || !destInfo.isDirectory()) throw new Error(DEST_NOT_DIRECTORY)
  const destinationDir = assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, allowMissing: true, kind: 'directory' })
  if (!destinationDir.exists) throw new Error(DEST_DIR_MISSING)

  const mayTargetOutline = isUnderChapterOutline(destCanonical) || sourcePaths.some(rawSource => {
    try {
      const base = basename(normalizeExternalSourcePath(rawSource))
      const candidate = destCanonical === '' ? base : `${destCanonical}/${base}`
      return isUnderChapterOutline(candidate)
    } catch {
      return false
    }
  })
  const runImport = () => withWorkspaceMutationLocks(cwd, [destDirAbs], async () => {
    const destinationViolation = await lockViolation(cwd, destCanonical, 'paste')
    if (destinationViolation) throw new Error(destinationViolation)
    assertCanonicalWorkspacePath(cwd, destDirAbs, { allowRoot: true, kind: 'directory' })

    const entries: ExternalImportEntry[] = []
    const errors: Array<{ sourcePath: string; reason: string }> = []
    for (const rawSource of sourcePaths) {
      let sourceAbs: string
      try {
        sourceAbs = normalizeExternalSourcePath(rawSource)
      } catch (error) {
        errors.push({ sourcePath: rawSource, reason: describeError(error) })
        continue
      }
      try {
        const info = await lstat(sourceAbs).catch(() => { throw new Error(C().uiMessages.entryOpErrors.ENOENT) })
        if (info.isSymbolicLink()) throw new Error('不支持导入符号链接')
        if (!info.isFile() && !info.isDirectory()) throw new Error('路径不是普通文件或目录')
        if (isInkmindPathSegment(basename(sourceAbs))) throw new Error('不能导入应用配置目录或文件')
        // 源位于工作区内时同样拒绝把配置目录树搬出来/搬回去
        const relFromCwd = toPosix(relative(cwd, sourceAbs))
        if (!relFromCwd.startsWith('../') && relFromCwd !== '..' && !isAbsolute(relFromCwd)
          && relFromCwd.split('/').some(isInkmindPathSegment)) {
          throw new Error('不能导入应用配置目录或文件')
        }
        // 目录不得导入进自身子树（含拖入外部目录是当前工作区祖先的场景）：按绝对路径比较目标目录与源目录
        if (info.isDirectory() && isSameOrDescendantPath(resolve(destDirAbs), resolve(sourceAbs))) {
          throw new Error('不能将目录导入到自身或其子目录内')
        }
        await assertCopyTreeHasNoLinks(sourceAbs)
        const finalName = resolveCopyName(destDirAbs, basename(sourceAbs))
        const destAbs = join(destDirAbs, finalName)
        assertInsideCwd(cwd, destAbs)
        assertCanonicalWorkspacePath(cwd, destAbs, { allowMissing: true })
        const finalPath = destCanonical === '' ? finalName : `${destCanonical}/${finalName}`
        await assertUniqueChapterOutlineTransfer(cwd, sourceAbs, finalPath, 'copy', sourceAbs)
        await cp(sourceAbs, destAbs, { recursive: info.isDirectory(), force: false, errorOnExist: true, dereference: false })
          .catch((e: NodeJS.ErrnoException) => { throw normalizeEntryOpError(e) })
        assertCanonicalWorkspacePath(cwd, destAbs, { kind: info.isDirectory() ? 'directory' : 'file' })
        entries.push({ sourcePath: sourceAbs, finalPath, kind: info.isDirectory() ? 'directory' : 'file' })
      } catch (error) {
        errors.push({ sourcePath: sourceAbs ?? rawSource, reason: describeError(error) })
      }
    }
    return { entries, errors }
  })
  return mayTargetOutline ? withChapterTitleMutationLock(cwd, runImport) : runImport()
}

/** 解析条目的工作空间绝对路径（「复制路径」菜单的唯一数据源）：
 *  非根路径与写/删/移入口同口径——assertValidEntryPath 归一 + assertNotConfigPath 拒绝 .inkmind、
 *  assertInsideCwd 拒绝词法越界与符号链接逃逸；根（'.'/''）与 copyEntry 目标根同口径特判为 cwd 自身；
 *  渲染层只持有相对路径，绝对路径不得在渲染层拼接 */
export function resolveEntryAbsPath(cwd: string, entryPath: string): { absPath: string } {
  const isRoot = resolve(join(cwd, entryPath)) === resolve(cwd)
  const canonical = isRoot ? '' : assertValidEntryPath(entryPath)
  if (canonical) assertNotConfigPath(canonical)
  const absPath = join(cwd, canonical)
  assertInsideCwd(cwd, absPath)
  return { absPath }
}

// 文件树实时同步（PERF-05：fs.watch 监听工作空间变化，通知渲染进程刷新文件树）
// 返回 FSWatcher，调用方负责在窗口关闭时 close()
export function watchTree(
  cwd: string,
  onChange: (event: 'change', relPath: string) => void
): FSWatcher {
  // recursive: true 递归监听子目录（Node 20+ 原生支持 Windows/macOS/Linux 全平台）
  // 监听根取长路径归一（watch-path 单一真源）：Windows 8.3 短名根会让 libuv 首个事件批次直接
  // 崩进程、或 rel 残留监听根叶名尾部（历史症状 'tAp2/正文/第1章.txt'），归一后两侧同形即消亡
  const watcher = watch(longWatchPath(cwd), { recursive: true }, (_eventType, filename) => {
    if (!filename) return
    // 规范化为 POSIX 风格相对路径（filename 相对 watchRoot，与 cwd 同树同构）
    const rel = toPosix(relative(cwd, join(cwd, filename)))
    // 过滤 .inkmind 隐藏目录（06 api.md §负向设计空间：status.json 不在文件树展示）
    if (rel === '' || rel.split('/').some(isInkmindPathSegment)) return
    // 过滤原子写临时文件事件：每次保存都会产生 tmp 创建/消失两连发，
    // 不过滤则每保存一次多一轮无意义树重建（渲染层收到 change 即整树重读）
    if (rel.split('/').some(segment => segment.startsWith(C().paths.atomicWriteTmpPrefix))) return
    // node:fs watch 仅产生 rename/change，无法区分新增/删除；统一以 'change' 通知（设计契约：
    // 消费方忽略事件类型，收到通知后重新读取文件树）
    // 监听事件同时推进工作空间变更代际（workspace-path-guard）：外部进程改盘（不经本进程
    // 写锁）也要让小说列表的章节计数缓存失效，否则列表刷新会展示陈旧计数
    bumpWorkspaceMutationGeneration()
    onChange('change', rel)
  })
  // error 后 watcher 进入失效态且底层错误可反复触发（监听目录被外部删除时刷日志）：
  // 关闭并一次性留痕，避免日志风暴；关窗清理对已关闭 watcher 是幂等 no-op。
  // 树推送在窗口存续期内失效属已知降级（与建窗失败降级同策略），重新打开小说窗口即恢复
  let errorLogged = false
  watcher.on('error', err => {
    if (!errorLogged) {
      errorLogged = true
      writeLog('error', 'main', `[file-ops] 文件树监听失败，已关闭 watcher（重新打开窗口可恢复）: cwd=${cwd} ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      console.error('[file-ops] watchTree 监听失败，已关闭 watcher（重新打开窗口可恢复）:', err)
    }
    watcher.close()
  })
  return watcher
}
