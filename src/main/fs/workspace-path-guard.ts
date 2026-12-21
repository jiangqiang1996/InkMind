// 主进程工作空间路径围栏：所有工作空间文件操作共享的 canonical 路径裁决与同路径互斥。
// 词法 resolve 只负责确定候选位置；真实路径检查从根目录向下逐段 lstat，拒绝符号链接、
// junction/其它重解析点，并把最近存在祖先 realpath 投影到根 realpath 后做包含性复核。
// 这样别名目录、工作区内 symlink/junction、创建中的父目录都走同一套边界规则。
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { normalizePathSegmentForCompare } from '../../shared/rel-path.js'
import { toPosixPath as toPosix } from './posix-path.js'
import { pathContains } from './path-fence.js'

type CanonicalPathKind = 'any' | 'file' | 'directory'

interface CanonicalPathOptions {
  /** 目标允许指向根本身；默认 false。 */
  allowRoot?: boolean
  /**
   * 目标不存在时允许通过最近存在祖先校验；默认 false（默认抛「路径不存在」）。
   * 想要「不存在也放行」的调用点必须显式传 true —— 提交前复核与配对的 `!x.exists` 复核
   * 依赖该语义才能走到自己的中文文案（否则守卫会先抛，绝对路径直达渲染层）。
   */
  allowMissing?: boolean
  /** 目标已存在时的类型要求；默认 any。 */
  kind?: CanonicalPathKind
  /** 是否拒绝 .inkmind 配置目录；工作空间用户文件入口默认 true。 */
  blockConfig?: boolean
  /** 配置目录命中时的中文错误文案。 */
  configMessage?: string
}

interface CanonicalPathResult {
  /** 词法绝对路径；调用方使用它拼接实际 I/O。 */
  absPath: string
  /** 相对根目录的 POSIX 规范路径；根为 ''。 */
  relativePath: string
  /** 根的真实路径。 */
  realRoot: string
  /** 目标（或最近存在祖先投影）的真实路径。 */
  realPath: string
  exists: boolean
  isFile: boolean
  isDirectory: boolean
}

/** 越界统一文案（跨文件契约：file-ops 各入口与 builtin-defaults 的错误分类都按它识别） */
export const PATH_ESCAPE_ERROR = '路径越界'
/** 配置目录结构拒绝统一文案（file-ops assertNotConfigPath 共用） */
export const CONFIG_DIR_ERROR = '.inkmind 为应用配置目录，不可写入、删除或移动'
const realRootCache = new Map<string, string>()

/** 文件系统身份键（同一物理路径的多种拼写归一）：Windows/macOS 大小写不敏感，
 *  锁表、占位表、串行队列等「同一文件只能有一个写入方」的键必须与真实目录身份一致。 */
export function filesystemPathKey(path: string): string {
  // Windows 与 macOS 默认文件系统大小写不敏感；锁键必须与实际目录身份一致。
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path
}

function realpath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return realpathSync(path)
  }
}

type FileStat = NonNullable<ReturnType<typeof lstatSync>>

function lstatOrNull(path: string): FileStat | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`路径无法访问：${path}`, { cause: error })
  }
}

function assertOrdinary(info: FileStat, path: string, kind: CanonicalPathKind): void {
  if (info.isSymbolicLink()) throw new Error(`路径包含链接，已拒绝：${path}`)
  if (kind === 'file' && !info.isFile()) throw new Error(`路径不是普通文件：${path}`)
  if (kind === 'directory' && !info.isDirectory()) throw new Error(`路径不是普通目录：${path}`)
  if (kind === 'any' && !info.isFile() && !info.isDirectory()) throw new Error(`路径不是普通文件或目录：${path}`)
}

function rootRealPath(root: string): { lexical: string; real: string } {
  const lexical = resolve(root)
  const cached = realRootCache.get(filesystemPathKey(lexical))
  if (cached !== undefined) return { lexical, real: cached }
  const info = lstatOrNull(lexical)
  if (!info) throw new Error('工作空间根目录不存在')
  // 根目录本身允许由用户选择的符号链接承载；根以下所有组件仍逐段拒绝链接。
  if (!info.isDirectory() && !info.isSymbolicLink()) throw new Error('工作空间根目录不是目录')
  let real: string
  try {
    real = realpath(lexical)
  } catch (error) {
    throw new Error('工作空间根目录无法解析真实路径', { cause: error })
  }
  if (!lstatOrNull(real)?.isDirectory()) throw new Error('工作空间根目录不是目录')
  realRootCache.set(filesystemPathKey(lexical), real)
  return { lexical, real }
}

/** 配置目录名按平台默认文件系统语义归一：Windows/macOS 大小写不敏感，尾随点/空格按 Win32 规则剥离。 */
export function isInkmindPathSegment(segment: string): boolean {
  return normalizePathSegmentForCompare(segment) === normalizePathSegmentForCompare(INKMIND_DIR)
}

function configPathMatches(root: string, absPath: string, realPath: string): boolean {
  const rel = relative(root, absPath)
  if (rel.split(sep).some(isInkmindPathSegment)) return true
  // 即使调用方传入的词法段没有 .inkmind，真实路径仍可能落在配置目录（大小写变体、junction 等）。
  const configAbs = resolve(root, INKMIND_DIR)
  const configInfo = lstatOrNull(configAbs)
  if (!configInfo || configInfo.isSymbolicLink() || !configInfo.isDirectory()) return false
  let realConfig: string
  try {
    realConfig = realpath(configAbs)
  } catch {
    return false
  }
  return pathContains(realConfig, realPath)
}

/**
 * canonical 路径守卫。root 以下的每一段都必须是普通文件/目录；目标不存在时从最近存在祖先
 * 做真实路径包含性检查。调用方应在实际 I/O 前再次调用本函数，形成提交前复查。
 */
export function assertCanonicalPathWithinRoot(rootPath: string, candidatePath: string, options: CanonicalPathOptions = {}): CanonicalPathResult {
  const root = rootRealPath(rootPath)
  const rootLexical = root.lexical
  const candidate = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(rootLexical, candidatePath)
  const rel = relative(rootLexical, candidate)
  if (!pathContains(rootLexical, candidate) || (!options.allowRoot && rel === '')) throw new Error(PATH_ESCAPE_ERROR)

  // 先逐段 lstat：即使最终目标尚不存在，也能识别工作区内 alias/junction 指向根外或配置目录。
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean)
  let current = rootLexical
  let nearestExisting = rootLexical
  let nearestInfo = lstatOrNull(rootLexical)
  if (!nearestInfo) throw new Error('工作空间根目录不存在')
  if (nearestInfo.isSymbolicLink()) {
    const realRootInfo = lstatOrNull(root.real)
    if (!realRootInfo?.isDirectory()) throw new Error('工作空间根目录不是目录')
  } else {
    assertOrdinary(nearestInfo, rootLexical, 'directory')
  }
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const info = lstatOrNull(current)
    if (info) {
      assertOrdinary(info, current, 'any')
      if (index < segments.length - 1 && !info.isDirectory()) throw new Error(`路径父级不是目录：${current}`)
      nearestExisting = current
      nearestInfo = info
    } else {
      // 余下路径均不存在，停止向上查找；最近的普通目录已在 nearestExisting。
      break
    }
  }

  let realPath: string
  try {
    realPath = realpath(nearestExisting)
  } catch (error) {
    throw new Error(`路径真实位置无法解析：${candidate}`, { cause: error })
  }
  if (!pathContains(root.real, realPath) && nearestExisting !== rootLexical) throw new Error(PATH_ESCAPE_ERROR)
  if (nearestExisting === rootLexical && !pathContains(root.real, realPath)) throw new Error(PATH_ESCAPE_ERROR)
  // 投影：目标不存在时按「最近存在祖先的真实路径 + 缺失尾段」给出目标真实位置。
  // nearestExisting 恒为 candidate 的词法前缀（缺失即止于最近存在祖先），relative 段不含
  // '..'，且上面已判定 realPath 在根真实路径内，故投影必然同在界内，无需再次判定
  realPath = resolve(realPath, relative(nearestExisting, candidate))
  if (options.blockConfig !== false && configPathMatches(rootLexical, candidate, realPath)) {
    throw new Error(options.configMessage ?? CONFIG_DIR_ERROR)
  }

  // 词法身份比较走 filesystemPathKey：Windows/macOS 大小写不敏感，大小写不同的合法拼写仍指向同一目标，
  // 裸字符串比较会把已存在条目误判为缺失并跳过 kind 校验
  const exists = filesystemPathKey(nearestExisting) === filesystemPathKey(candidate)
  const kind = options.kind ?? 'any'
  if (exists) assertOrdinary(nearestInfo!, candidate, kind)
  else if (!options.allowMissing) throw new Error(`路径不存在：${candidate}`)
  return {
    absPath: candidate,
    relativePath: toPosix(rel),
    realRoot: root.real,
    realPath,
    exists,
    isFile: exists ? nearestInfo!.isFile() : false,
    isDirectory: exists ? nearestInfo!.isDirectory() : false,
  }
}

/** 工作空间入口的语义化别名，调用方无需自行拼接根目录。 */
export function assertCanonicalWorkspacePath(cwd: string, relativeOrAbsolutePath: string, options: CanonicalPathOptions = {}): CanonicalPathResult {
  return assertCanonicalPathWithinRoot(cwd, relativeOrAbsolutePath, options)
}

/** 清除根真实路径缓存；根目录删除/重建后调用，避免旧身份继续命中。 */
export function evictWorkspaceRealPath(cwd: string): void {
  realRootCache.delete(filesystemPathKey(resolve(cwd)))
}

interface QueuedLock {
  tail: Promise<void>
}

const mutationQueues = new Map<string, QueuedLock>()
/** 持锁上下文带 active 位：持锁任务结束后，从它派生但未等待的游离续体即使继承了旧 Set，
 *  也不得把已释放的键当成仍持有而绕过锁；keys 随持有状态复用，避免每次重入复制。 */
interface MutationLockHolder {
  keys: ReadonlySet<string>
  active: boolean
}
const heldLocks = new AsyncLocalStorage<MutationLockHolder>()

function lockKey(rootPath: string, targetPath: string): string {
  return `${filesystemPathKey(resolve(rootPath))}\u0000${filesystemPathKey(isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootPath, targetPath))}`
}

async function acquireMutationLock(key: string): Promise<() => void> {
  const previous = mutationQueues.get(key)?.tail ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolvePromise => { release = resolvePromise })
  // 尾链恒为 resolve：current 只经 release() 兑现、previous 本身也是上一次的同类尾链，
  // 故续链与等待都无需 rejection 兜底
  const tail = previous.then(() => current)
  mutationQueues.set(key, { tail })
  await previous
  return () => {
    release()
    if (mutationQueues.get(key)?.tail === tail) mutationQueues.delete(key)
  }
}

/** 同路径写操作共享锁；支持 AsyncLocalStorage 重入，档案外层锁内调用版本仓库不会自锁。 */
export function withWorkspaceMutationLock<T>(rootPath: string, targetPath: string, task: () => Promise<T>): Promise<T> {
  return withWorkspaceMutationLocks(rootPath, [targetPath], task)
}

// 工作空间变更代际：每次真实的空间内变更（写/删/改名/移动/粘贴与导入的条件原子写，全部经
// withWorkspaceMutationLocks 收口）推进一次。小说列表的章节计数缓存以它判新——无变更的连续
// 刷新（多个广播触发同一动作）不再逐书递归 readdir 正文树。不走本锁的变更（小说删除 rm、
// 出图写盘）不改章节计数：前者缓存条目随小说从清单消失而失效，后者与计数无关。
let workspaceMutationGeneration = 0

/** 当前变更代际（缓存判新用，只读） */
export function currentWorkspaceMutationGeneration(): number {
  return workspaceMutationGeneration
}

/** 推进变更代际：不走写锁的变更源用（文件树监听对外部进程改盘的兜底失效） */
export function bumpWorkspaceMutationGeneration(): void {
  workspaceMutationGeneration += 1
}

/** 多路径操作按规范化锁键排序后获取，避免 rename/move 的双路径锁形成环。 */
export function withWorkspaceMutationLocks<T>(rootPath: string, targetPaths: readonly string[], task: () => Promise<T>): Promise<T> {
  const keys = [...new Set(targetPaths.map(path => lockKey(rootPath, path)))].sort()
  const inherited = heldLocks.getStore()
  return (async () => {
    const releases: Array<() => void> = []
    const acquired = new Set(inherited?.active === true ? inherited.keys : [])
    const holder: MutationLockHolder = { keys: new Set(acquired), active: false }
    try {
      for (const key of keys) {
        // 锁内重入（档案外层锁内调用版本仓库等）：已持有的键跳过获取，自死锁不可能
        if (acquired.has(key)) continue
        releases.push(await acquireMutationLock(key))
        acquired.add(key)
      }
      holder.keys = acquired
      holder.active = true
      return await heldLocks.run(holder, task)
    } finally {
      holder.active = false
      // 代际在任务结算后推进（先于锁释放）：并发读者若在推进前缓存了中途状态，
      // 推进后的下一次刷新仍会重算，不会把中途状态当作最新
      workspaceMutationGeneration += 1
      for (const release of releases.reverse()) release()
    }
  })()
}
