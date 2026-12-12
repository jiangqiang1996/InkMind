// 流水线宿主读取安全边界（编排层读盘的唯一入口）
//
// 声明式 reads 与工作项集枚举都由主进程直接读盘并注入模型，必须复用工作空间真实路径守卫。
// 三条边界：
//   1. 词法围栏：工作空间相对路径，拒绝绝对路径与上溯（path-fence.validatePath）；
//   2. 实体围栏：lstat 拒符号链接、realpath 包含性复核、打开句柄身份复核（dev/ino）；
//   3. 能力围栏：读范围由会话所在小说目录界定（读取范围段由 main/agent/read-policy.ts 注入系统提示词，
//      文件读写执法单源 main/agent/fs-access.ts），目录条目与文件内容都经本模块读取，越界路径在词法围栏即拒。
// 任一环节失败即抛固定分类错误（不携带宿主绝对路径、条目名或文件内容），禁止注入部分上下文。
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { pathIsWithin, validatePath } from '../fs/path-fence.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { toPosixPath } from '../fs/posix-path.js'
import { C } from '../../shared/app-config.js'
import { errorCodeOf } from '../../shared/error-text.js'
// glob 匹配（工作项集 files 来源的 `match` 字段）语义单一来源 shared/glob-match.ts：
// `*` 跨分隔符、`?` 单字符且不跨分隔符，锚定整串（与编辑器搜索 File mask 同一份实现）
import { globToRegExp } from '../../shared/glob-match.js'

type PipelineHostReadErrorCode = 'permission' | 'boundary' | 'missing' | 'read'

/** 对外错误只暴露固定分类，不携带宿主绝对路径、条目名或文件内容。 */
export class PipelineHostReadError extends Error {
  constructor(readonly code: PipelineHostReadErrorCode, message: string) {
    super(message)
    this.name = 'PipelineHostReadError'
  }
}

function hostReadError(code: PipelineHostReadErrorCode, message: string): PipelineHostReadError {
  return new PipelineHostReadError(code, message)
}

/** 目录真实边界：词法围栏 → 拒符号链接 → realpath；目录不存在返回 null（交调用方按空集处理）。 */
export async function resolveDirectoryBoundary(
  cwd: string,
  relativeDirectory: string,
  label: string,
): Promise<{ relativePath: string; absolutePath: string; realPath: string } | null> {
  if (relativeDirectory.split(/[\\/]+/).some(isInkmindPathSegment)) {
    throw hostReadError('boundary', `${label}不得指向工作空间配置目录`)
  }
  let absolutePath: string
  try {
    absolutePath = validatePath(cwd, relativeDirectory).absPath
  } catch {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  let info
  try {
    info = await lstat(absolutePath)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null
    throw hostReadError('read', `${label}读取失败`)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  let canonical: string
  try {
    canonical = await realpath(absolutePath)
  } catch {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  return { relativePath: relativeDirectory, absolutePath, realPath: canonical }
}

/** 目录条目（含形态）：形态取 readdir 的 Dirent，不由文件名点号推断（点号不是类型信号，如卷目录名可含点）。 */
interface HostDirectoryEntry {
  /** 相对 relativeDirectory 的 POSIX 路径（含子目录前缀） */
  path: string
  kind: 'file' | 'directory'
}

/**
 * 目录枚举（自然序，含形态）：返回相对 `relativeDirectory` 的 POSIX 路径与条目形态。
 * `recursive: false` 时只取一层条目（含目录名本身）；符号链接条目跳过；目录不存在返回空数组。
 * 这是目录读盘的单一实现：`listDirectoryEntries` 只是去掉形态的路径投影，需要 Dirent 事实的
 * 消费方（如卷枚举）走本函数，不得用文件名形态自行推断。
 */
export async function listDirectoryEntryInfos(
  cwd: string,
  relativeDirectory: string,
  label: string,
  options: { recursive?: boolean; maxEntries?: number } = {},
): Promise<HostDirectoryEntry[]> {
  const boundary = await resolveDirectoryBoundary(cwd, relativeDirectory, label)
  if (!boundary) return []
  const collected: HostDirectoryEntry[] = []
  const push = (entry: HostDirectoryEntry): void => {
    if (options.maxEntries !== undefined && collected.length >= options.maxEntries) {
      throw hostReadError('read', `${label}超过条目上限`)
    }
    collected.push(entry)
  }
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let canonical: string
    try {
      canonical = await realpath(absolute)
    } catch {
      throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
    }
    if (!pathIsWithin(boundary.realPath, canonical)) {
      throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
    }
    let entries: Dirent[]
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return
      throw hostReadError('read', `${label}读取失败`)
    }
    for (const entry of entries) {
      const name = toPosixPath(entry.name)
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.isSymbolicLink() || isInkmindPathSegment(name)) continue
      if (entry.isDirectory()) {
        push({ path: rel, kind: 'directory' })
        if (options.recursive !== false) await walk(`${absolute}/${name}`, rel)
      } else if (entry.isFile()) {
        push({ path: rel, kind: 'file' })
      }
    }
  }
  await walk(boundary.absolutePath, '')
  return collected
}

/**
 * 目录枚举（自然序，只要路径）：`*` 跨分隔符、`?` 单字符，锚定整串。
 * `match` 缺省取全部条目（含子目录内的文件）；`recursive: false` 时只取一层条目名（含目录名本身）。
 * glob 匹配锚定整串且 `*` 跨分隔符，故 `*.txt` 命中深层文件、`0001*` 只命中首层章节名。
 * 目录不存在返回空数组（缺省即缺省，不报错）。
 */
export async function listDirectoryEntries(
  cwd: string,
  relativeDirectory: string,
  match: string | undefined,
  label: string,
  options: { recursive?: boolean; maxEntries?: number } = {},
): Promise<string[]> {
  const paths = (await listDirectoryEntryInfos(cwd, relativeDirectory, label, options)).map(entry => entry.path)
  if (match === undefined) return paths
  const pattern = globToRegExp(match)
  return paths.filter(name => pattern.test(name))
}

/**
 * 单文件读取（声明式 reads 与枚举源共用）：
 * 词法围栏 → 实体/真实路径包含性 → 打开句柄身份复核 → 读前读后大小与 mtime 比对 → 拒 NUL。
 * `maxBytes` 缺省读 constants.pipeline.inputMaxBytes（防单文件注入撑爆 prompt）。
 * 读取失败一律不返回部分文本。
 */
export async function readHostText(
  cwd: string,
  relativePath: string,
  options: { label?: string; maxBytes?: number } = {},
): Promise<string> {
  const label = options.label ?? '声明输入'
  const posix = relativePath.replace(/\\/g, '/')
  if (!posix || posix.includes('\0') || posix.startsWith('/') || /^[a-zA-Z]:/.test(posix) || posix.split('/').some(part => part === '..')) {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  // 配置目录黑名单：流水线的声明输入与产物判定都不得读取 .inkmind（会话/凭据/设置内容）
  if (posix.split('/').some(isInkmindPathSegment)) {
    throw hostReadError('boundary', `${label}不得指向工作空间配置目录`)
  }
  let absolutePath: string
  try {
    absolutePath = validatePath(cwd, posix).absPath
  } catch {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  let info
  try {
    info = await lstat(absolutePath)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') throw hostReadError('missing', `${label}不存在或已被移动`)
    throw hostReadError('read', `${label}读取失败`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  const maxBytes = options.maxBytes ?? C().pipeline.inputMaxBytes
  if (info.size > maxBytes) {
    throw hostReadError('read', `${label}超过单文件读取上限`)
  }
  // 目标文件与工作空间根两个 realpath 合并为一个失败面：任一无法解析即边界拒绝。
  // 分两段写会留下「文件可解析而根不可解析」的构造不可达分支——文件路径在根之下，
  // 根不可解析时文件必然也不可解析；合并后每条路径仍按当时的真实根裁决（不缓存根身份）。
  let canonical: string
  let workspaceRoot: string
  try {
    [workspaceRoot, canonical] = await Promise.all([realpath(cwd), realpath(absolutePath)])
  } catch {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  if (!pathIsWithin(workspaceRoot, canonical)) {
    throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
  }
  let handle
  try {
    handle = await open(absolutePath, 'r')
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') throw hostReadError('missing', `${label}不存在或已被移动`)
    throw hostReadError('read', `${label}读取失败`)
  }
  let completed = false
  try {
    // 打开后再验一次真实路径：父目录在 realpath→open 窗口被换成外部链接时，句柄身份
    // 与 lstat 可能一起指向外部，只有真实路径包含性能识破这类替换。
    let openedCanonical: string
    try {
      openedCanonical = await realpath(absolutePath)
    } catch {
      throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
    }
    if (!pathIsWithin(workspaceRoot, openedCanonical)) {
      throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
    }
    const before = await handle.stat()
    // 体积闸门必须同时挂在已打开的句柄事实上：lstat → open 的窗口内文件被原地追加时，
    // 仅凭打开前的尺寸会放进一个超限读取（before/after 比对只拦读取期间的变化）。
    if (before.size > maxBytes) throw hostReadError('read', `${label}超过单文件读取上限`)
    const current = await lstat(absolutePath)
    if (!before.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino) {
      throw hostReadError('boundary', `${label}未通过工作空间安全校验`)
    }
    // 有界读取 maxBytes+1：文件读取期间持续追加时，也不先把无界内容读进内存。
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) throw hostReadError('read', `${label}超过单文件读取上限`)
    }
    const content = buffer.subarray(0, total).toString('utf8')
    const after = await handle.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw hostReadError('read', `${label}读取期间发生变化`)
    }
    if (content.includes('\0')) throw hostReadError('read', `${label}不是有效文本`)
    completed = true
    return content
  } catch (error) {
    if (error instanceof PipelineHostReadError) throw error
    throw hostReadError('read', `${label}读取失败`)
  } finally {
    try {
      await handle.close()
    } catch {
      if (completed) throw hostReadError('read', `${label}读取失败`)
    }
  }
}
