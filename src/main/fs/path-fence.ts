// 工作空间路径围栏（单一真源）：相对路径 → 绝对路径的规范化、realpath 包含性与
// 符号链接逃逸防护。工具层（read/write）、工作流安全、
// 目录清单扫描共用同一套裁决，改判定口径时只改本文件。
import { existsSync, realpathSync } from 'node:fs'
import { dirname, basename, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { toPosixPath } from './posix-path.js'

/** 目标路径越出当前工作空间边界（含符号链接逃逸）；调用方据此向模型返回 EAGENT_PATH */
export class WorkspaceBoundaryError extends Error {
  constructor(relPath: string) {
    super(`文件操作只允许影响当前工作空间内的文件: ${relPath}`)
    this.name = 'WorkspaceBoundaryError'
  }
}

/** 仅按本机分隔符切分（POSIX 宿主上原样返回，避免把文件名里的反斜杠误当分隔符）。
 *  实现单一真源 = `fs/posix-path.ts`（4 个模块共用同一份）。 */
export function toNativePosix(value: string): string {
  return toPosixPath(value)
}

/** root 是否包含 candidate（含 root 自身）：前缀对齐到分隔符，避免 'C:\ws\novel' 误包含 'C:\ws\novel2' */
export function pathIsWithin(root: string, candidate: string): boolean {
  const normalizedRoot = normalize(root)
  const normalizedCandidate = normalize(candidate)
  if (normalizedCandidate === normalizedRoot) return true
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep
  return normalizedCandidate.startsWith(rootPrefix)
}

/** root 是否包含 candidate（按路径段判定，双方先 resolve）：目录树/授权/归档解包共同的包含性口径。
 *  与 pathIsWithin 的差异只在实现方式（relative 判段边界 vs 前缀对齐），两者都拒绝 `..` 逃逸；
 *  真实路径围栏统一用 pathIsWithin，业务层「这个路径是否在根内」统一用本函数。 */
export function pathContains(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * 真实路径归一（围栏/技能根包含性比较的唯一口径）：
 * 优先 native —— Windows 8.3 短名（ADMINI~1）与长名（Administrator）经它投影为同一拼写，
 * JS 版 realpath 会保留调用方拼写导致同一目录在包含性比较中失配；测试替身未挂 native 或
 * 不可用时回退 JS 实现。
 */
export function canonicalRealPath(path: string): string {
  const nativeRealpath = (realpathSync as typeof realpathSync & { native?: typeof realpathSync.native }).native
  return typeof nativeRealpath === 'function' ? nativeRealpath(path) : realpathSync(path)
}

/**
 * Resolve the nearest existing parent. Resolving only the target lets a
 * nonexistent file below an escaping symlink bypass workspace containment.
 * root 用于父目录上溯的词法早停；boundary 是 realpath 归一后的根，用于最终包含性判定。
 */
function nearestExistingRealPath(path: string, root: string, boundary: string): { realPath: string; canonicalPath: string } | null {
  let current = path
  const suffix: string[] = []
  for (;;) {
    try {
      const real = canonicalRealPath(current)
      if (!pathIsWithin(boundary, real)) return null
      return { realPath: real, canonicalPath: resolve(real, ...suffix) }
    } catch (error) {
      // 仅 ENOENT（路径不存在）继续上溯找最近存在祖先；其它 IO 错误（ENOTDIR=路径分量不是目录、
      // EACCES=父目录无搜索权限等）原样上抛真实原因——仍 fail-closed（工具调用被拒），
      // 但不再把工作空间内的畸形路径误报为「越出工作空间边界」的误导性诊断
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return null
      if (!pathIsWithin(root, parent)) return null
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

export interface FencedPath {
  /** 词法解析出的绝对路径（目标不存在时也成立） */
  absPath: string
  /** 归一后的相对路径（POSIX 分隔；已剔除 '..' 段与盘符前缀） */
  normalizedRel: string
  /** 围栏内的 realpath 逐段投影（相对 boundary，POSIX 分隔；不含 '..' 段） */
  canonicalRel: string
}

/** 相对路径 → 工作空间内绝对路径，越界即抛 WorkspaceBoundaryError。
 *  绝对路径可用于后续 readdir/readFile；相对路径形态用于权限矩阵与路径回显。 */
export function validatePath(cwd: string, relPath: string): FencedPath {
  if (!relPath || relPath.includes('\0')) throw new Error('路径无效')
  const absPath = resolve(cwd, relPath)
  // 与 file-ops.assertInsideCwd 对齐：根路径先 realpath 归一再比较（失败回退原值），避免工作
  // 空间根含符号链接/Windows 短名/大小写偏差时前缀比较失配，导致工具被恒拒
  let boundary = cwd
  try { boundary = canonicalRealPath(cwd) } catch { /* cwd 不可解析时保留词法边界 */ }
  const nearest = nearestExistingRealPath(absPath, cwd, boundary)
  if (nearest === null) throw new WorkspaceBoundaryError(relPath)
  // canonicalRel 是 boundary 内的 realPath 逐段投影的结果（suffix 由 dirname/basename 累积，
  // 不含 '..' 段），必然仍落在 boundary 之内——越界裁决已由 nearestExistingRealPath 对 realPath 完成
  const canonicalRel = toNativePosix(relative(boundary, nearest.canonicalPath))
  const lexicalRel = toNativePosix(normalize(relPath))
  // 绝对路径若已通过 realpath 边界校验，统一按 canonical 投影还原为 relative 形：
  // Windows 盘符绝对路径及 POSIX 绝对路径均还原；Windows 下 '/foo' 形态仍按原口径拒绝。
  const normalizedRel = process.platform === 'win32'
    ? (/^[A-Za-z]:\//.test(lexicalRel) ? canonicalRel : lexicalRel)
    : (isAbsolute(relPath) ? canonicalRel : lexicalRel)
  if (normalizedRel === '..' || normalizedRel.startsWith('../') || normalizedRel.startsWith('/')) {
    throw new WorkspaceBoundaryError(relPath)
  }
  // 拒绝 NTFS 备用数据流（ADS，如 foo.txt:zone.identifier）：工作空间相对路径段内的冒号会被
  // Windows 解释为宿主文件的隐藏数据流，读写会绕开文件级锁定与版本历史
  // （与写入车道拒绝 ':' 同口径）；盘符绝对路径已在上方边界校验被拒，
  // 此处只针对相对路径
  if (normalizedRel.includes(':')) {
    throw new Error('路径无效：不允许 NTFS 备用数据流（相对路径中含冒号）')
  }
  // Win32 路径段尾随空格/点会被 CreateFileW 静默剥离：'正文 /第1章.txt' 与 '正文/第1章.txt'
  // 是同一物理文件，若放行会让文件锁、版本历史与正文分类按不同拼写得出相异裁决。
  if (normalizedRel !== '.' && normalizedRel.split('/').some(segment => /[ .]$/.test(segment))) {
    throw new Error('路径无效：路径段不能以空格或点结尾')
  }
  return { absPath, normalizedRel, canonicalRel }
}

/** 仅测试替身允许在虚拟 cwd 下退回词法路径；生产 cwd 缺失时继续走真实围栏并拒绝。 */
export function canUseVirtualCwd(cwd: string): boolean {
  return process.env.NODE_ENV === 'test' && !existsSync(cwd)
}
