// 临时读取授权：selection ticket → task grant → dsh read 单一文件授权链。
// 本模块只服务用户本轮显式选择的文件/目录；write、脚本和其它工具不读取此模块。
import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { C, compiledRegex } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { toPosixPath as toPosix } from '../fs/posix-path.js'
import { filesystemPathKey } from '../fs/workspace-path-guard.js'

import { describeError } from '../../shared/error-text.js'
interface FileIdentity {
  key: string
}

export interface TaskReadSelection {
  readonly novelId: string
  readonly cwd: string
  readonly entries: ReadonlyArray<ReadGrantEntry>
}

interface AuthorizedFile {
  readonly realPath: string
  readonly identity: FileIdentity
  readonly size: number
}

interface GrantChild {
  readonly name: string
  readonly realPath: string
  readonly isDirectory: boolean
  readonly identity: FileIdentity
}

interface FileGrantEntry {
  readonly kind: 'file'
  readonly realPath: string
  readonly identity: FileIdentity
  readonly size: number
}

interface DirectoryGrantEntry {
  readonly kind: 'directory'
  readonly realPath: string
  readonly identity: FileIdentity
  /** 挂载时刻的一级条目快照：模型首次 read 该目录看到的实况（快照外的后建文件按下述 descendant 口径解析） */
  readonly children: readonly GrantChild[]
}

/**
 * 授权目录内的子项（用户挂载的是目录本身，其内部文件按需解析而非逐个钉身份）：
 * 授权边界钉在目录根上，子项每次读取时复核「根身份未变 + 目标仍在根内 + 路径无链接分量」，
 * 因此不持有子项的身份快照——目录内文件可能在挂载之后才出现或被替换。
 */
interface DirectoryDescendantGrantEntry {
  readonly kind: 'directory-descendant'
  readonly rootRealPath: string
  readonly rootIdentity: FileIdentity
  readonly realPath: string
  readonly isDirectory: boolean
}

interface AncestorGrantEntry {
  readonly kind: 'ancestor'
  readonly realPath: string
  readonly identity: FileIdentity
  readonly children: readonly GrantChild[]
}

type ReadGrantEntry = FileGrantEntry | DirectoryGrantEntry | AncestorGrantEntry

/** 授权条目：快照条目（挂载时钉住身份）+ 目录内子项（解析时按根授权合成，不入快照） */
type GrantEntry = ReadGrantEntry | DirectoryDescendantGrantEntry

export interface GrantReadTarget {
  readonly absPath: string
  readonly realPath: string
  readonly normalizedRel: string
  readonly kind: 'file' | 'directory'
  readonly entry: GrantEntry
}

interface TicketRecord {
  readonly id: string
  readonly novelId: string
  readonly senderId: number
  readonly expiresAt: number
  readonly selection: TaskReadSelection
}

interface ExternalApproval {
  readonly files: Map<string, FileIdentity>
  readonly directories: Map<string, FileIdentity>
  /** 原生选择时收到的原始绝对路径（按 cwd 词法解析后的路径键）：
   *  context 分档前的审批预检靠它零触盘裁决，避免未审批路径经 stat 探测存在性 */
  readonly rawFiles: Set<string>
  readonly rawDirectories: Set<string>
}

interface IssueSelectionInput {
  readonly novelId: string
  readonly senderId: number
  readonly cwd: string
  readonly files: readonly string[]
  readonly directoryRoots?: readonly string[]
}

type ContextSelectionInput = IssueSelectionInput

const tickets = new Map<string, TicketRecord>()
const taskGrants = new Map<string, TaskReadGrant>()
const externalApprovals = new Map<string, ExternalApproval>()

/** 票据只在选择确认到任务创建的短窗口内有效；时长由应用 limits 配置提供。 */
function ticketTtlMs(): number {
  return C().limits.selectionTicketTtlMs
}

function pathKey(path: string): string {
  // 文件系统身份键单一真源 = workspace-path-guard.filesystemPathKey（win32/darwin 大小写不敏感）
  return filesystemPathKey(resolve(path))
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

function isWithin(root: string, candidate: string): boolean {
  const rootKey = pathKey(root)
  const candidateKey = pathKey(candidate)
  if (candidateKey === rootKey) return true
  const prefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep
  return candidateKey.startsWith(prefix)
}

function logPaths(paths: readonly string[]): string {
  return paths.map(path => path.replace(/[\r\n]/g, ' ')).join('|')
}

/** 选择路径词法围栏（零触盘）：NUL / `..` 段 / NTFS 备用数据流在本函数拒绝。
 *  context 分档前的预检与票据物化（canonicalFile/canonicalDirectory）共用同一实现，
 *  「先 stat 后校验」的探测缺口由此收敛到单一围栏。 */
export function rawPath(cwd: string, raw: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) throw new Error('选择路径无效')
  const normalized = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw
  if (normalized.split('/').some(segment => segment === '..')) throw new Error('选择路径不得包含 .. 段')
  if (hasAlternateDataStreamSegment(normalized)) throw new UnsafeSelectionPathError('选择路径不得包含 NTFS 备用数据流')
  return resolve(cwd, normalized)
}

/** NTFS 备用数据流段判定：相对路径任一段含冒号即命中；win32 绝对路径跳过盘符/UNC 前缀后
 *  其余段照查（此前绝对路径整条跳过，`C:\目录\a.txt:stream` 形态的守卫缺口）；
 *  POSIX 平台冒号是普通文件名字符，绝对路径维持不查（相对路径口径不变）。 */
function hasAlternateDataStreamSegment(normalized: string): boolean {
  if (!isAbsolute(normalized)) return normalized.split('/').some(segment => segment.includes(':'))
  if (process.platform !== 'win32') return false
  const segments = normalized.split('/')
  // UNC（//server/share）与扩展前缀（//?/C:）占前四段，盘符（C:）占一段；其后任一段含冒号即数据流形态
  const prefixLength = segments[0] === '' ? 4 : 1
  return segments.slice(prefixLength).some(segment => segment.includes(':'))
}

function displayPath(cwd: string, realPath: string): string {
  const rel = relative(cwd, realPath)
  if (rel && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) return toPosix(rel)
  return toPosix(realPath)
}

function identityOf(stats: { dev: number; ino: number; size: number; mtimeMs: number; mode: number; isDirectory(): boolean }): FileIdentity {
  // 目录只认 dev:ino：目录的 size/mtime 随子项增删而变（在授权目录里新建一个文件就会漂移），
  // 把它算进身份会让整棵授权在正常使用中永久失效。目录内容的可信度由链接分量复核 +
  // realpath 包含性检查承担；文件仍保留完整身份（同 inode 的内容改写也能被发现）。
  return { key: stats.isDirectory() ? `${stats.dev}:${stats.ino}` : `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.mode}` }
}

/** 路径安全形态拒绝（链接分量 / NTFS 备用数据流）：native 选择同样硬失败，不静默跳过——
 *  两类形态都会绕开文件级锁定与版本历史（ADS 指向同名文件的隐藏数据流）或指向授权根之外
 *  （链接分量），跳过会让绕过尝试无痕。调用方按类型判定，不靠错误文案子串匹配。 */
class UnsafeSelectionPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeSelectionPathError'
  }
}

async function assertNoLinkComponents(path: string): Promise<void> {
  let current = resolve(path)
  for (;;) {
    const info = await lstat(current)
    if (info.isSymbolicLink()) {
      // macOS 的系统临时目录经 /var 或 /tmp 进入 /private。只认可这两个
      // 系统入口和固定目标，继续检查目标祖先，用户目录内的链接仍然拒绝。
      if (process.platform === 'darwin' && (current === '/var' || current === '/tmp')
        && await realpath(current) === '/private' + current) {
        current = '/private' + current
        continue
      }
      throw new UnsafeSelectionPathError('选择路径包含符号链接或 junction')
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/** 目录内条目的链接检查：父级链在签发/复核时已整体验证过（canonicalDirectory / validateGrantDirectory），
 *  逐条目再走一遍到根目录的祖先链是纯重复——挂载 500 个文件时等于多出数千次 lstat。
 *  这里只拒绝条目自身是符号链接/junction；条目经 realpath 解析后的目标仍会在调用点复核包含性。 */
async function assertNotLinkEntry(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new UnsafeSelectionPathError('选择路径包含符号链接或 junction')
}

async function canonicalFile(cwd: string, raw: string): Promise<AuthorizedFile> {
  const absPath = rawPath(cwd, raw)
  await assertNoLinkComponents(absPath)
  const info = await lstat(absPath)
  if (!info.isFile()) throw new Error('选择目标不是普通文件')
  const realPath = await realpath(absPath)
  return { realPath, identity: identityOf(info), size: info.size }
}

async function canonicalDirectory(cwd: string, raw: string): Promise<{ absPath: string; realPath: string; identity: FileIdentity }> {
  const absPath = rawPath(cwd, raw)
  await assertNoLinkComponents(absPath)
  const info = await lstat(absPath)
  if (!info.isDirectory()) throw new Error('选择目标不是目录')
  return { absPath, realPath: await realpath(absPath), identity: identityOf(info) }
}

async function describeChild(path: string, name: string): Promise<GrantChild> {
  const childPath = join(path, name)
  // 父级链在签发入口已由 canonicalFile/canonicalDirectory 整体验证；此处只拒绝条目自身是链接
  await assertNotLinkEntry(childPath)
  const info = await lstat(childPath)
  const realPath = await realpath(childPath)
  return {
    name,
    realPath,
    isDirectory: info.isDirectory(),
    identity: identityOf(info),
  }
}

async function childrenForDirectory(directory: string, files: readonly AuthorizedFile[]): Promise<GrantChild[]> {
  const childNames = new Set<string>()
  for (const file of files) {
    const rel = relative(directory, file.realPath)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue
    const first = rel.split(sep)[0]
    if (first) childNames.add(first)
  }
  // 一级条目按目录实况枚举：用户挂载的是目录本身，目录内文件可能一个都没被逐个选中，
  // 只按已选文件推导名字会让模型 read 该目录得到「空目录」，看不到任何线索
  const cap = C().limits.externalMountMaxDirEntries
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (childNames.size >= cap) break
    childNames.add(entry.name)
  }
  const children: GrantChild[] = []
  for (const name of [...childNames].sort((a, b) => a.localeCompare(b, 'zh-CN'))) {
    // 条目在枚举后失效或含链接分量时逐条跳过：目录里有一个坏条目不该让整个挂载签发失败
    try {
      children.push(await describeChild(directory, name))
    } catch {
      continue
    }
  }
  return children
}

async function addAncestor(
  target: string,
  workspaceRoot: string,
  ancestors: Map<string, Map<string, GrantChild>>,
): Promise<void> {
  let current = target
  for (;;) {
    const parent = dirname(current)
    if (parent === current) return
    const rel = relative(parent, current)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return
    const name = rel
    let children = ancestors.get(parent)
    if (!children) {
      children = new Map<string, GrantChild>()
      ancestors.set(parent, children)
    }
    if (!children.has(name)) children.set(name, await describeChild(parent, name))
    current = parent
    if (samePath(current, workspaceRoot) && isWithin(workspaceRoot, target)) return
  }
}

async function buildGrantEntries(
  cwd: string,
  files: readonly AuthorizedFile[],
  directoryRoots: readonly { realPath: string; identity: FileIdentity }[],
): Promise<ReadonlyArray<ReadGrantEntry>> {
  const workspaceRoot = await realpath(cwd)
  const entries: ReadGrantEntry[] = files.map(file => ({
    kind: 'file',
    realPath: file.realPath,
    identity: file.identity,
    size: file.size,
  }))
  for (const root of directoryRoots) {
    const scopedFiles = files.filter(file => isWithin(root.realPath, file.realPath))
    entries.push({
      kind: 'directory',
      realPath: root.realPath,
      identity: root.identity,
      children: await childrenForDirectory(root.realPath, scopedFiles),
    })
  }

  const ancestors = new Map<string, Map<string, GrantChild>>()
  for (const file of files) await addAncestor(file.realPath, workspaceRoot, ancestors)
  for (const root of directoryRoots) await addAncestor(root.realPath, workspaceRoot, ancestors)
  for (const [realPath, children] of ancestors) {
    const info = await lstat(realPath)
    entries.push({
      kind: 'ancestor',
      realPath,
      identity: identityOf(info),
      children: [...children.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    })
  }
  return entries
}

function ownerKey(senderId: number, novelId: string): string {
  return `${senderId}:${novelId}`
}

function approvalFor(senderId: number, novelId: string): ExternalApproval {
  const key = ownerKey(senderId, novelId)
  let value = externalApprovals.get(key)
  if (!value) {
    value = {
      files: new Map<string, FileIdentity>(),
      directories: new Map<string, FileIdentity>(),
      rawFiles: new Set<string>(),
      rawDirectories: new Set<string>(),
    }
    externalApprovals.set(key, value)
  }
  return value
}

/** 登记原生选择时收到的原始绝对路径键（词法解析，不触盘；非法条目跳过——native 模式对它们本就逐条降级）。
 *  与 recordApproval 的文件身份表并行：身份表服务票据物化，原始路径表服务 context 分档前的零触盘预检。 */
function recordRawApprovals(senderId: number, novelId: string, cwd: string, files: readonly string[], directoryRoots: readonly string[]): void {
  const approval = approvalFor(senderId, novelId)
  for (const raw of files) {
    try { approval.rawFiles.add(pathKey(rawPath(cwd, raw))) } catch { /* 非法形态本就被 native 车道跳过 */ }
  }
  for (const raw of directoryRoots) {
    try { approval.rawDirectories.add(pathKey(rawPath(cwd, raw))) } catch { /* 同上 */ }
  }
}

/** context 分档前的审批预检（零触盘）：工作空间外路径必须是本窗口经原生选择器确认过的路径
 *  （或落在其确认目录内），否则 stat 会成为未审批路径的存在性探测通道。 */
export function isContextPathApproved(senderId: number, novelId: string, absPath: string): boolean {
  const approval = externalApprovals.get(ownerKey(senderId, novelId))
  if (!approval) return false
  if (approval.rawFiles.has(pathKey(absPath))) return true
  for (const directory of approval.rawDirectories) {
    if (isWithin(directory, absPath)) return true
  }
  return false
}

function isExternal(cwdReal: string, path: string): boolean {
  return !isWithin(cwdReal, path)
}

function approvedFileIdentity(senderId: number, novelId: string, path: string): FileIdentity | undefined {
  return externalApprovals.get(ownerKey(senderId, novelId))?.files.get(pathKey(path))
}

function approvedDirectoryIdentity(senderId: number, novelId: string, path: string): FileIdentity | undefined {
  const approval = externalApprovals.get(ownerKey(senderId, novelId))
  if (!approval) return undefined
  const key = pathKey(path)
  const exact = approval.directories.get(key)
  if (exact) return exact
  for (const [directory, identity] of approval.directories) {
    if (isWithin(directory, path)) return identity
  }
  return undefined
}

function recordApproval(senderId: number, novelId: string, files: readonly AuthorizedFile[], directories: readonly { realPath: string; identity: FileIdentity }[]): void {
  const approval = approvalFor(senderId, novelId)
  for (const file of files) approval.files.set(pathKey(file.realPath), file.identity)
  for (const directory of directories) approval.directories.set(pathKey(directory.realPath), directory.identity)
}

async function materializeSelection(input: IssueSelectionInput, mode: 'native' | 'context'): Promise<{
  files: AuthorizedFile[]
  directories: { realPath: string; identity: FileIdentity }[]
}> {
  const cwdReal = await realpath(input.cwd)
  if (input.files.length > C().limits.externalPickMaxFileCount) throw new Error('选择文件数量超过上限')
  const files: AuthorizedFile[] = []
  const seenFiles = new Set<string>()
  for (const raw of input.files) {
    let file: AuthorizedFile
    try {
      file = await canonicalFile(input.cwd, raw)
    } catch (error) {
      // 安全形态错误必须硬失败（native 也不得静默跳过）；其余（不存在/非普通文件等）native 模式逐条跳过
      if (mode === 'context' || error instanceof UnsafeSelectionPathError) throw error
      continue
    }
    if (file.size > C().limits.externalPickMaxFileSize) {
      if (mode === 'context') throw new Error('选择文件超过大小上限')
      continue
    }
    const key = pathKey(file.realPath)
    if (seenFiles.has(key)) continue
    if (mode === 'context' && isExternal(cwdReal, file.realPath)) {
      const approved = approvedFileIdentity(input.senderId, input.novelId, file.realPath)
      if (!approved || approved.key !== file.identity.key) throw new Error('外部文件尚未由本窗口选择确认或身份已变化')
    }
    seenFiles.add(key)
    files.push(file)
  }

  const directories: { realPath: string; identity: FileIdentity }[] = []
  const seenDirectories = new Set<string>()
  for (const raw of input.directoryRoots ?? []) {
    const directory = await canonicalDirectory(input.cwd, raw)
    if (mode === 'context' && isExternal(cwdReal, directory.realPath)) {
      const approved = approvedDirectoryIdentity(input.senderId, input.novelId, directory.realPath)
      if (!approved || approved.key !== directory.identity.key) throw new Error('外部目录尚未由本窗口选择确认或身份已变化')
    }
    const key = pathKey(directory.realPath)
    if (seenDirectories.has(key)) continue
    seenDirectories.add(key)
    directories.push(directory)
  }
  if (files.length === 0 && directories.length === 0) throw new Error('未选择可读文件')
  return { files, directories }
}

async function issueMaterializedTicket(
  input: IssueSelectionInput,
  materialized: { files: AuthorizedFile[]; directories: { realPath: string; identity: FileIdentity }[] },
): Promise<string> {
  removeExpiredTickets(Date.now())
  const selection: TaskReadSelection = {
    novelId: input.novelId,
    cwd: await realpath(input.cwd),
    entries: await buildGrantEntries(input.cwd, materialized.files, materialized.directories),
  }
  const id = randomUUID()
  tickets.set(id, {
    id,
    novelId: input.novelId,
    senderId: input.senderId,
    expiresAt: Date.now() + ticketTtlMs(),
    selection,
  })
  const paths = logPaths([
    ...materialized.files.map(file => file.realPath),
    ...materialized.directories.map(directory => directory.realPath),
  ])
  writeLog('info', 'agent', `selection_ticket_issued id=${id} novel=${input.novelId} paths=${paths} files=${materialized.files.length} directories=${materialized.directories.length} result=ok`)
  return id
}

async function issueTicket(input: IssueSelectionInput, mode: 'native' | 'context'): Promise<string> {
  return issueMaterializedTicket(input, await materializeSelection(input, mode))
}

/** 原生外部选择器签发 ticket，并登记同一 sender/小说后续范围确认所需的外部路径。 */
export async function issueNativeSelectionTicket(input: IssueSelectionInput): Promise<string> {
  const materialized = await materializeSelection({ ...input, directoryRoots: input.directoryRoots ?? [] }, 'native')
  const selectionId = await issueMaterializedTicket(input, materialized)
  recordApproval(input.senderId, input.novelId, materialized.files, materialized.directories)
  recordRawApprovals(input.senderId, input.novelId, input.cwd, input.files, input.directoryRoots ?? [])
  return selectionId
}

/** 工作空间文件范围确认/发送前刷新 ticket；裸路径只作为选择确认载荷，聊天 IPC 只消费 selectionId。 */
export async function issueContextSelectionTicket(input: ContextSelectionInput): Promise<string> {
  return issueTicket(input, 'context')
}

/**
 * 全局助手外部挂载授权：列表窗无选择票据链（用户挂载的绝对路径即授权来源），
 * 但读取面要与小说窗口同款，故把挂载路径物化成同一种任务级 grant。
 * 逐条按实盘形态分档（目录 / 普通文件），目录与文件各自去重并受既有上限收窄：
 * 链接分量、超限文件与消失条目逐条跳过，不因一份失效挂载中断整轮。
 * 无可授权目标时返回 undefined（本轮不授予任何临时读取），调用方按无 grant 继续——
 * 本函数恒不抛错，外部参考缺失只是上下文少一块，不是对话失败。
 */
export async function createMountedSelectionGrant(
  taskId: string,
  scopeId: string,
  cwd: string,
  mountedPaths: readonly string[],
): Promise<TaskReadGrant | undefined> {
  const maxFileCount = C().limits.externalPickMaxFileCount
  const files: AuthorizedFile[] = []
  const directories: { realPath: string; identity: FileIdentity }[] = []
  const seenFiles = new Set<string>()
  const seenDirectories = new Set<string>()
  for (const raw of mountedPaths.slice(0, maxFileCount)) {
    try {
      const info = await lstat(resolve(cwd, raw))
      if (info.isDirectory()) {
        const directory = await canonicalDirectory(cwd, raw)
        if (seenDirectories.has(pathKey(directory.realPath))) continue
        seenDirectories.add(pathKey(directory.realPath))
        directories.push(directory)
        continue
      }
      if (!info.isFile()) continue
      const file = await canonicalFile(cwd, raw)
      // 单份文件超限时跳过（与 native 选择器同口径：用户已挂载，超限的那份不进授权面）
      if (file.size > C().limits.externalPickMaxFileSize) continue
      const key = pathKey(file.realPath)
      if (seenFiles.has(key)) continue
      seenFiles.add(key)
      files.push(file)
    } catch {
      continue
    }
  }
  if (files.length === 0 && directories.length === 0) return undefined
  const selection: TaskReadSelection = {
    novelId: scopeId,
    cwd: await realpath(cwd),
    entries: await buildGrantEntries(cwd, files, directories),
  }
  return new TaskReadGrant(taskId, selection)
}

function removeExpiredTickets(now: number): void {
  for (const [id, ticket] of tickets) {
    if (ticket.expiresAt <= now) {
      tickets.delete(id)
      writeLog('warn', 'agent', `selection_ticket id=${id} novel=${ticket.novelId} result=expired`)
    }
  }
}

/** 读取并校验票据但不删除：会话受理失败（互斥/参数校验）时票据仍然有效，用户可直接重发。 */
export function peekSelectionTicket(id: string, senderId: number, novelId: string): TaskReadSelection {
  const now = Date.now()
  removeExpiredTickets(now)
  const ticket = tickets.get(id)
  if (!ticket) {
    writeLog('warn', 'agent', `selection_ticket id=${id} novel=${novelId} result=invalid`)
    throw new Error('选择票据无效或已过期')
  }
  if (ticket.senderId !== senderId || ticket.novelId !== novelId) {
    writeLog('warn', 'agent', `selection_ticket id=${id} novel=${novelId} result=owner_mismatch`)
    throw new Error('选择票据不属于当前窗口或小说')
  }
  return ticket.selection
}

export function consumeSelectionTicket(id: string, senderId: number, novelId: string): TaskReadSelection {
  const selection = peekSelectionTicket(id, senderId, novelId)
  tickets.delete(id)
  writeLog('info', 'agent', `selection_ticket_consumed id=${id} novel=${novelId} paths=${logPaths(selection.entries.map(entry => entry.realPath))} entries=${selection.entries.length} result=ok`)
  return selection
}

function clearExternalSelectionApprovals(novelId: string): void {
  for (const key of externalApprovals.keys()) {
    if (key.endsWith(`:${novelId}`)) externalApprovals.delete(key)
  }
}

export function clearTaskReadGrantState(): void {
  tickets.clear()
  taskGrants.clear()
  externalApprovals.clear()
}

async function currentFileContent(file: AuthorizedFile): Promise<string> {
  await assertNoLinkComponents(file.realPath)
  const before = await lstat(file.realPath)
  if (!before.isFile()) throw new Error('授权文件已被替换')
  const realBefore = await realpath(file.realPath)
  if (!samePath(realBefore, file.realPath) || identityOf(before).key !== file.identity.key) {
    throw new Error('授权文件身份已变化')
  }
  const handle = await open(file.realPath, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || identityOf(opened).key !== file.identity.key) throw new Error('授权文件身份已变化')
    const content = await handle.readFile({ encoding: 'utf8' })
    const after = await lstat(file.realPath)
    if (!after.isFile() || identityOf(after).key !== file.identity.key) throw new Error('授权文件在读取期间发生变化')
    return content
  } finally {
    await handle.close()
  }
}

/** 授权目录根身份复核（挂载目录自身与目录内子项读取共用）：根被替换或换身份即整棵授权失效 */
async function assertDirectoryRoot(rootRealPath: string, rootIdentity: FileIdentity): Promise<void> {
  await assertNoLinkComponents(rootRealPath)
  const info = await lstat(rootRealPath)
  if (!info.isDirectory()) throw new Error('授权目录已被替换')
  const real = await realpath(rootRealPath)
  if (!samePath(real, rootRealPath) || identityOf(info).key !== rootIdentity.key) throw new Error('授权目录身份已变化')
}

async function validateGrantDirectory(target: GrantReadTarget, grant: TaskReadGrant): Promise<void> {
  if (!grant.isActive()) throw new Error('临时读取授权已结束')
  if (target.entry.kind === 'directory-descendant') {
    // 目录内子目录：授权边界仍是挂载时的那个根，子目录身份未钉快照。
    // 目标路径链每次读取前整体复核一次（resolvePath 的检查可能已过去很久），
    // 之后逐条目只需要拒绝条目自身的链接——不必为每个子项重复走一遍祖先链。
    if (!target.entry.isDirectory || !isWithin(target.entry.rootRealPath, target.realPath)) throw new Error('授权目录不属于当前任务')
    await assertDirectoryRoot(target.entry.rootRealPath, target.entry.rootIdentity)
    await assertNoLinkComponents(target.realPath)
    return
  }
  await assertNoLinkComponents(target.realPath)
  const info = await lstat(target.realPath)
  if (!info.isDirectory()) throw new Error('授权目录已被替换')
  const real = await realpath(target.realPath)
  if (!samePath(real, target.realPath) || identityOf(info).key !== target.entry.identity.key) throw new Error('授权目录身份已变化')
}

/**
 * 授权目录内子项的按需读取：钉住的根身份复核 + 目标仍是根内普通文件 + 无链接分量。
 * 子项身份不与快照比对（目录内文件可能在挂载之后才出现），改以「根未变 + 仍在根内」为准。
 */
async function currentDescendantContent(entry: DirectoryDescendantGrantEntry): Promise<string> {
  if (entry.isDirectory) throw new Error('授权目标不是文件')
  if (!isWithin(entry.rootRealPath, entry.realPath)) throw new Error('授权目录之外的路径')
  await assertDirectoryRoot(entry.rootRealPath, entry.rootIdentity)
  await assertNoLinkComponents(entry.realPath)
  const before = await lstat(entry.realPath)
  if (!before.isFile()) throw new Error('授权文件已被替换')
  // 目录内子项未逐个选中，挂载时没有单文件体积闸门（逐个选中的 FileGrantEntry 在签发时已查）：
  // 读取前按同一上限拒绝，避免把挂载后才出现的数百 MB 大文件整读进内存。
  const maxBytes = C().limits.externalPickMaxFileSize
  if (before.size > maxBytes) throw new Error(`授权文件超过大小上限（${maxBytes} 字节）`)
  const real = await realpath(entry.realPath)
  if (!samePath(real, entry.realPath) || !isWithin(entry.rootRealPath, real)) throw new Error('授权文件身份已变化')
  const handle = await open(real, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) throw new Error('授权文件身份已变化')
    if (opened.size > maxBytes) throw new Error(`授权文件超过大小上限（${maxBytes} 字节）`)
    const content = await handle.readFile({ encoding: 'utf8' })
    const after = await lstat(real)
    if (!after.isFile() || identityOf(after).key !== identityOf(opened).key) throw new Error('授权文件在读取期间发生变化')
    return content
  } finally {
    await handle.close()
  }
}

export class TaskReadGrant {
  private revoked = false

  constructor(
    readonly taskId: string,
    readonly selection: TaskReadSelection,
  ) {
    // 路径摘要在登记之前求值：畸形 selection 导致的 TypeError 在持久化之前抛出（不留半成品 grant）；
    // 已登记后的留痕失败只降级为控制台告警，不得向上抛错破坏调用方的授权/取消语义。
    const paths = logPaths(selection.entries.map(entry => entry.realPath))
    taskGrants.set(taskId, this)
    try {
      writeLog('info', 'agent', `task_read_grant_created taskId=${taskId} novel=${selection.novelId} paths=${paths} entries=${selection.entries.length} result=ok`)
    } catch (error) {
      console.warn('[task-read-grant] 创建授权留痕失败:', error)
    }
  }

  isActive(): boolean {
    return !this.revoked
  }

  async resolvePath(cwd: string, raw: string): Promise<GrantReadTarget | null> {
    if (!this.isActive() || typeof raw !== 'string' || !raw.trim()) return null
    const currentCwd = await realpath(cwd)
    if (!samePath(currentCwd, this.selection.cwd)) throw new Error('授权工作目录不匹配')
    const absPath = rawPath(cwd, raw)
    let realPath: string
    try {
      await assertNoLinkComponents(absPath)
      realPath = await realpath(absPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const potentiallyAuthorized = this.selection.entries.some(entry =>
      samePath(entry.realPath, realPath) || isWithin(entry.realPath, realPath) || isWithin(realPath, entry.realPath),
    )
    if (!potentiallyAuthorized) return null
    const file = this.selection.entries.find((entry): entry is FileGrantEntry => entry.kind === 'file' && samePath(entry.realPath, realPath))
    if (file) {
      return { absPath, realPath, normalizedRel: raw, kind: 'file', entry: file }
    }
    const directory = this.selection.entries.find((entry): entry is DirectoryGrantEntry => entry.kind === 'directory' && samePath(entry.realPath, realPath))
    if (directory) {
      return { absPath, realPath, normalizedRel: raw, kind: 'directory', entry: directory }
    }
    const ancestor = this.selection.entries.find((entry): entry is AncestorGrantEntry => entry.kind === 'ancestor' && samePath(entry.realPath, realPath))
    if (ancestor) {
      return { absPath, realPath, normalizedRel: raw, kind: 'directory', entry: ancestor }
    }
    // 挂载目录的子树：目录本身已授权，其内部文件/子目录按需放行（根身份与根内包含性在读取时复核）
    const root = this.selection.entries.find((entry): entry is DirectoryGrantEntry => entry.kind === 'directory' && isWithin(entry.realPath, realPath))
    if (root) {
      const info = await lstat(realPath)
      const entry: DirectoryDescendantGrantEntry = {
        kind: 'directory-descendant',
        rootRealPath: root.realPath,
        rootIdentity: root.identity,
        realPath,
        isDirectory: info.isDirectory(),
      }
      return { absPath, realPath, normalizedRel: raw, kind: info.isDirectory() ? 'directory' : 'file', entry }
    }
    return null
  }

  async readFileContent(target: GrantReadTarget): Promise<string> {
    if (!this.isActive() || target.kind !== 'file' || !samePath(target.realPath, target.entry.realPath)) throw new Error('授权文件读取失败')
    let content: string
    if (target.entry.kind === 'directory-descendant') {
      content = await currentDescendantContent(target.entry)
    } else if (target.entry.kind === 'file' && this.selection.entries.includes(target.entry)) {
      content = await currentFileContent(target.entry)
    } else {
      throw new Error('授权文件读取失败')
    }
    if (!this.isActive()) throw new Error('临时读取授权已结束')
    return content
  }

  async listDirectory(target: GrantReadTarget): Promise<string> {
    if (target.kind !== 'directory' || !samePath(target.realPath, target.entry.realPath)) throw new Error('授权目录不属于当前任务')
    await validateGrantDirectory(target, this)
    const names: string[] = []
    if (target.entry.kind === 'directory-descendant') {
      // 目录内子目录：条目按读取时的实况枚举（快照只覆盖挂载目录自身那一层），
      // 含链接分量的条目逐条跳过——授权只覆盖根内真实子项
      const entries = await readdir(target.realPath, { withFileTypes: true })
      for (const entry of entries) {
        const childPath = join(target.realPath, entry.name)
        try {
          await assertNotLinkEntry(childPath)
        } catch {
          continue
        }
        names.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
      }
    } else {
      if (!this.selection.entries.includes(target.entry)) throw new Error('授权目录不属于当前任务')
      const children = target.entry.kind === 'directory' || target.entry.kind === 'ancestor'
        ? target.entry.children
        : []
      for (const child of children) {
        const childPath = join(target.realPath, child.name)
        await assertNotLinkEntry(childPath)
        const info = await lstat(childPath)
        const real = await realpath(childPath)
        if (!samePath(real, child.realPath) || info.isDirectory() !== child.isDirectory) throw new Error('授权目录条目已变化')
        if (identityOf(info).key !== child.identity.key) throw new Error('授权条目已变化')
        names.push(child.isDirectory ? `${child.name}/` : child.name)
      }
    }
    if (!this.isActive()) throw new Error('临时读取授权已结束')
    return names.length > 0 ? [...names].sort((a, b) => a.localeCompare(b, 'zh-CN')).join('\n') : '（空目录）'
  }

  async readSelectedFiles(): Promise<Array<{ path: string; content: string }>> {
    if (!this.isActive()) throw new Error('临时读取授权已结束')
    const pattern = compiledRegex(C().validation.contextTextFilePattern)
    const files = this.selection.entries.filter((entry): entry is FileGrantEntry => entry.kind === 'file')
    const result: Array<{ path: string; content: string }> = []
    for (const file of files) {
      if (!pattern.test(file.realPath.split(sep).pop() ?? '')) continue
      let content: string
      try {
        content = await currentFileContent(file)
      } catch (error) {
        // 单份挂载文件在上下文装配期间被替换/删除：跳过该份而非让整轮对话失败
        // （与自动上下文装配「读不到就跳过」同口径，用户看得见 chip 仍在）
        writeLog('warn', 'agent', `task_read_grant_inject_skipped taskId=${this.taskId} path=${logPaths([file.realPath])} result=${describeError(error)}`)
        continue
      }
      if (!this.isActive()) throw new Error('临时读取授权已结束')
      result.push({ path: displayPath(this.selection.cwd, file.realPath), content })
    }
    return result
  }

  /**
   * 本轮挂载的目录清单（上下文注入用）：只给路径，不内联目录内容。
   * 模型据其按需 read，目录内文件的读取量由模型的实际需要决定，不做整棵预注入。
   */
  async readSelectedDirectories(): Promise<string[]> {
    if (!this.isActive()) throw new Error('临时读取授权已结束')
    return this.selection.entries
      .filter((entry): entry is DirectoryGrantEntry => entry.kind === 'directory')
      .map(entry => displayPath(this.selection.cwd, entry.realPath))
  }

  revoke(reason = 'completed'): void {
    if (this.revoked) return
    this.revoked = true
    if (taskGrants.get(this.taskId) === this) taskGrants.delete(this.taskId)
    writeLog('info', 'agent', `task_read_grant_revoked taskId=${this.taskId} novel=${this.selection.novelId} result=${reason}`)
  }
}

export function createTaskReadGrant(taskId: string, selection: TaskReadSelection): TaskReadGrant {
  return new TaskReadGrant(taskId, selection)
}

export function revokeTaskReadGrant(taskId: string, reason = 'completed'): void {
  taskGrants.get(taskId)?.revoke(reason)
}

function revokeTaskReadGrantsForNovel(novelId: string, reason = 'window_closed'): void {
  for (const grant of [...taskGrants.values()]) {
    if (grant.selection.novelId === novelId) grant.revoke(reason)
  }
}

/** 小说窗口关闭时同时撤销 grant、清理未消费 ticket 与外部选择批准记录。 */
export function clearTaskReadAuthorizationForNovel(novelId: string, reason = 'window_closed'): void {
  revokeTaskReadGrantsForNovel(novelId, reason)
  for (const [id, ticket] of tickets) {
    if (ticket.novelId !== novelId) continue
    tickets.delete(id)
    writeLog('info', 'agent', `selection_ticket_revoked id=${id} novel=${novelId} result=${reason}`)
  }
  clearExternalSelectionApprovals(novelId)
}
