// 锁定台账存储（锁定/未锁定 二态模型，schemaVersion 3：文件与目录分表，目录条目对后代继承）
// 历史代际数据不做迁移：schema 无效（含旧代际）即确认读取完成后备份 .bak，再重建空结构。
import { sha256Hex } from './content-hash.js'
import { dirname, join } from 'node:path'
import { readFile, writeFile, readdir, stat, mkdir } from 'node:fs/promises'
import { writeTextAtomically } from './json-ops.js'
import { normalizePathForCompare } from '../../shared/rel-path.js'
import type { StatusFile, LockStatus, LockKind, LockStatusEntry, LockSnapshot } from '../../shared/types/status.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { writeLog } from '../logger.js'
import { describeErrorDetail } from '../../shared/error-text.js'

/** status.json 当前 schema 代际（transfer 导入校验共用的单一真源；
 *  历史代际数据不做迁移，schema 不符即备份重建） */
export const STATUS_SCHEMA_VERSION = 3

/** 空台账结构工厂（首次自愈创建与损坏/schema 无效重建共用）：文件与目录两张表一律 null 原型对象——
 *  磁盘/IPC 的病态键（如 '__proto__'，requireRelativePath 不拦截）在普通字面量上赋值会命中
 *  Object.prototype setter 替换原型而非写入条目（静默丢失 + 违约返回） */
function emptyStatus(): StatusFile {
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    files: Object.create(null) as Record<string, LockStatusEntry>,
    directories: Object.create(null) as Record<string, LockStatusEntry>,
  }
}

function statusPathFor(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.novelStatusFile)
}

/** 单张锁定表的逐条归一：丢弃非法条目、补齐缺失时间戳。changed=true 表示磁盘形态需要回写。 */
function normalizeMap(raw: Record<string, unknown>): { entries: Record<string, LockStatusEntry>; changed: boolean } {
  const entries: Record<string, LockStatusEntry> = Object.create(null) as Record<string, LockStatusEntry>
  let changed = false
  for (const [path, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') { changed = true; continue }
    const status = (entry as Record<string, unknown>).status
    const updatedAt = (entry as Record<string, unknown>).updatedAt
    if (status !== 'locked' && status !== 'unlocked') { changed = true; continue }
    if (typeof updatedAt !== 'string') changed = true
    entries[path] = { status, updatedAt: typeof updatedAt === 'string' ? updatedAt : new Date().toISOString() }
  }
  return { entries, changed }
}

/** 路径的身份归一（大小写/分隔符/冗余段）：锁定判定必须跨拼写变体命中，否则模型换一种
 *  拼写即可绕过写保护。导出给展示面（目录树锁定徽章合并）共用——执法与展示必须同一键语义，
 *  展示面按精确键合并时，Windows 上台账键与节点路径大小写不一致会让徽章消失而写执法仍生效。 */
export function lockKey(path: string): string {
  // 段级身份归一（Win32 剥段尾空格/点、大小写折叠、分隔符统一）：与展示面/写执法同键
  return normalizePathForCompare(path.replace(/\\/g, '/'))
}


function matchesTxtExtension(name: string): boolean {
  const pattern = compiledRegex(C().validation.txtExtPattern)
  // 工作空间覆盖允许 g/y；每次分类前归零，避免 lastIndex 跨文件名造成交替漏计。
  pattern.lastIndex = 0
  return pattern.test(name)
}

/** 递归串行统计目录下 .txt 文件数量（大小写不敏感；小说列表章节数统计用）。
 *  串行下潜避免大目录树一次创建无界 readdir 任务；任一分支故障显式落盘。 */
export async function countTxtFiles(dirPath: string): Promise<number> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    let count = 0
    for (const entry of entries) {
      if (entry.isDirectory()) count += await countTxtFiles(join(dirPath, entry.name))
      else if (matchesTxtExtension(entry.name)) count++
    }
    return count
  } catch (err) {
    // 仅目录不存在视为 0 章节；权限/句柄等真实故障留痕后再降级，便于排查统计异常
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'main', `status_txt_count_failed path=${dirPath} detail=${describeErrorDetail(err)}`)
    }
    return 0
  }
}

interface StatusFileMetadata {
  mtimeMs: number
  ctimeMs: number
  size: number
}

interface StatusRevision extends StatusFileMetadata {
  contentHash: string
}

interface StatusSnapshot {
  raw: string
  revision: StatusRevision
}

interface StatusCacheEntry {
  revision: StatusRevision
  store: StatusStore
}

/** 每 cwd 一份实例缓存。发布缓存的 revision 同时含读前/读后元数据与正文 hash。 */
const statusStoreCache = new Map<string, StatusCacheEntry>()
/** 每 cwd 当前代际令牌：本 cwd 被逐出后在途 load 不得重新发布旧缓存。
 *  令牌来自全局单调计数器（见 generationSeq）：按 cwd 分桶保证 A 小说关窗不会影响 B 的在途加载。 */
const cacheGenerations = new Map<string, number>()
/** 全局单调令牌：代际值一经发放永不复用。因此逐出时可以直接删掉 cwd 的条目——
 *  任何在途操作捕获的旧令牌都不可能再与新一代相同（若用「0/递增数字」重置，
 *  删条目后旧操作的 0 会与新一代 0 相等，旧缓存会被误发布）。 */
let generationSeq = 0

function generationOf(cwd: string): number {
  let generation = cacheGenerations.get(cwd)
  if (generation === undefined) {
    generation = ++generationSeq
    cacheGenerations.set(cwd, generation)
  }
  return generation
}

/** 每 cwd 的 load/save 串行队列：进程内状态变更与磁盘 CAS 共享一条顺序线。 */
const statusIoQueues = new Map<string, Promise<unknown>>()

function enqueueStatusIo<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const previous = statusIoQueues.get(cwd) ?? Promise.resolve()
  const result = previous.then(task, task)
  const tracked = result.then(() => undefined, () => undefined)
  statusIoQueues.set(cwd, tracked)
  void tracked.then(() => {
    if (statusIoQueues.get(cwd) === tracked) statusIoQueues.delete(cwd)
  })
  return result
}

function serializeStatus(data: StatusFile): string {
  return JSON.stringify(data, null, 2)
}

function sameMetadata(left: StatusFileMetadata, right: StatusFileMetadata): boolean {
  return left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.size === right.size
}

function sameRevision(left: StatusRevision, right: StatusRevision): boolean {
  return sameMetadata(left, right) && left.contentHash === right.contentHash
}

function concurrentReadError(path: string): Error {
  return new Error(`状态文件读取期间发生变化: ${path}`)
}

function concurrentSaveError(path: string): Error {
  return new Error(`状态文件已被外部修改，拒绝覆盖: ${path}`)
}

/** 释放某小说的状态缓存（窗口关闭/小说删除时调用，防跨小说无界增长）。
 *  只作废该 cwd 自己的代际：其他 cwd 的在途加载不受影响。
 *  令牌全局唯一，删条目即可（下一次 generationOf 会发一个全新的号），不留下永久 key。 */
export function evictStatusStoreCache(cwd: string): void {
  cacheGenerations.delete(cwd)
  statusStoreCache.delete(cwd)
}

export class StatusStore {
  private data: StatusFile
  private baseline: StatusRevision
  /** 实例内变更序号：save 排队期间再次变更时，写后缓存不得把未落盘内存态标成最新。 */
  private mutationVersion = 0

  private constructor(data: StatusFile, baseline: StatusRevision) {
    this.data = data
    this.baseline = baseline
  }

  private static async statMetadata(path: string): Promise<StatusFileMetadata | null> {
    try {
      const info = await stat(path)
      return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** 读前 stat → readFile → 读后 stat；三项元数据稳定后才发布带内容 hash 的 revision。 */
  private static async readStableSnapshot(path: string): Promise<StatusSnapshot> {
    const before = await StatusStore.statMetadata(path)
    if (!before) throw new Error(`状态文件不存在: ${path}`)
    const raw = await readFile(path, 'utf-8')
    const after = await StatusStore.statMetadata(path)
    if (!after || !sameMetadata(before, after)) {
      writeLog('warn', 'main', `status_read_raced path=${path} before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
      throw concurrentReadError(path)
    }
    return { raw, revision: { ...after, contentHash: sha256Hex(raw) } }
  }

  static load(cwd: string): Promise<StatusStore> {
    const generation = generationOf(cwd)
    return enqueueStatusIo(cwd, () => StatusStore.loadInner(cwd, generation, { noCreate: false }))
  }

  /** 只读装载（写执法热路径）：台账不存在时返回空快照，不创建目录/文件。
   *  写操作不能为了「查一下锁」而制造 .inkmind/status.json（也会干扰按 IO 次数构造的测试）。
   *  noCreate 全程生效：首次 stat 与装载内 statMetadata 之间文件被删（窗口极窄的竞态）同样
   *  按空快照返回，绝不走 createDefault 重建台账/复活 .inkmind 目录壳。 */
  static async loadForRead(cwd: string): Promise<StatusStore> {
    try {
      await stat(join(cwd, INKMIND_DIR, C().paths.novelStatusFile))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new StatusStore(emptyStatus(), { mtimeMs: 0, ctimeMs: 0, size: 0, contentHash: '' })
      }
      throw error
    }
    const generation = generationOf(cwd)
    return enqueueStatusIo(cwd, () => StatusStore.loadInner(cwd, generation, { noCreate: true }))
  }

  private static async loadInner(
    cwd: string,
    generation: number,
    options: { noCreate: boolean },
  ): Promise<StatusStore> {
    const statusPath = join(cwd, INKMIND_DIR, C().paths.novelStatusFile)
    let metadata: StatusFileMetadata | null
    try {
      metadata = await StatusStore.statMetadata(statusPath)
    } catch (error) {
      writeLog('error', 'main', `status_stat_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }

    const cached = statusStoreCache.get(cwd)
    if (cached && metadata && sameMetadata(cached.revision, metadata)) return cached.store

    if (!metadata) {
      // 只读装载在装载窗口内文件消失：按空快照返回（查锁不落盘契约），不重建台账
      if (options.noCreate) {
        return new StatusStore(emptyStatus(), { mtimeMs: 0, ctimeMs: 0, size: 0, contentHash: '' })
      }
      return StatusStore.createDefault(cwd, statusPath, generation)
    }

    let snapshot: StatusSnapshot
    try {
      snapshot = await StatusStore.readStableSnapshot(statusPath)
    } catch (error) {
      writeLog('error', 'main', `status_read_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(snapshot.raw) as Record<string, unknown>
    } catch (error) {
      writeLog('warn', 'main', `status_corrupt_json path=${statusPath} detail=${describeErrorDetail(error)}`)
      if (options.noCreate) throw new Error('状态文件损坏，无法确认文件锁定状态，已拒绝写入')
      return StatusStore.backupAndRebuild(cwd, statusPath, snapshot, '状态文件 JSON 损坏', generation)
    }

    return StatusStore.rebuild(cwd, statusPath, snapshot, parsed, generation, options.noCreate)
  }

  private static async cacheAndReturn(
    cwd: string,
    data: StatusFile,
    revision: StatusRevision,
    generation: number,
  ): Promise<StatusStore> {
    const store = new StatusStore(data, revision)
    if (generation !== generationOf(cwd)) return store
    let current: StatusFileMetadata | null
    try {
      current = await StatusStore.statMetadata(statusPathFor(cwd))
    } catch (error) {
      statusStoreCache.delete(cwd)
      writeLog('error', 'main', `status_cache_publish_stat_failed path=${statusPathFor(cwd)} detail=${describeErrorDetail(error)}`)
      throw error
    }
    if (generation !== generationOf(cwd)) return store
    if (!current || !sameMetadata(current, revision)) {
      statusStoreCache.delete(cwd)
      writeLog('warn', 'main', `status_cache_publish_rejected path=${statusPathFor(cwd)} reason=concurrent_change`)
      return store
    }
    statusStoreCache.set(cwd, { revision, store })
    return store
  }

  /** 首次创建走 wx 独占创建：树快照与 stat 间若出现外部文件，创建失败并重读，禁止 rename 覆盖。 */
  private static async createDefault(cwd: string, statusPath: string, generation: number): Promise<StatusStore> {
    if (generation !== generationOf(cwd)) throw new Error('状态存储生命周期已结束')
    const data = emptyStatus()
    const raw = serializeStatus(data)
    await mkdir(dirname(statusPath), { recursive: true })
    if (generation !== generationOf(cwd)) throw new Error('状态存储生命周期已结束')
    try {
      await writeFile(statusPath, raw, { encoding: 'utf-8', flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return StatusStore.loadInner(cwd, generation, { noCreate: false })
      writeLog('error', 'main', `status_create_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }
    let snapshot: StatusSnapshot
    try {
      snapshot = await StatusStore.readStableSnapshot(statusPath)
    } catch (error) {
      writeLog('error', 'main', `status_create_verify_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }
    if (snapshot.revision.contentHash !== sha256Hex(raw)) {
      statusStoreCache.delete(cwd)
      throw concurrentReadError(statusPath)
    }
    writeLog('warn', 'main', `status_created path=${statusPath}`)
    return StatusStore.cacheAndReturn(cwd, data, snapshot.revision, generation)
  }

  /** 备份原始全文并以当前数据替换。备份或替换前复核原 revision；任何失败都保留原档并向上抛出。 */
  private static async backupAndReplace(
    cwd: string,
    statusPath: string,
    snapshot: StatusSnapshot,
    next: StatusFile,
    reason: string,
    generation: number,
  ): Promise<{ data: StatusFile; revision: StatusRevision }> {
    if (generation !== generationOf(cwd)) throw new Error('状态存储生命周期已结束')
    const backupPath = `${statusPath}.bak`
    try {
      await writeTextAtomically(backupPath, snapshot.raw)
    } catch (error) {
      writeLog('error', 'main', `status_backup_failed path=${backupPath} reason=${reason} detail=${describeErrorDetail(error)}`)
      throw error
    }
    if (generation !== generationOf(cwd)) throw new Error('状态存储生命周期已结束')

    let current: StatusSnapshot
    try {
      current = await StatusStore.readStableSnapshot(statusPath)
    } catch (error) {
      writeLog('error', 'main', `status_rebuild_precheck_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }
    if (!sameRevision(current.revision, snapshot.revision)) {
      statusStoreCache.delete(cwd)
      writeLog('warn', 'main', `status_rebuild_rejected_concurrent path=${statusPath}`)
      throw concurrentSaveError(statusPath)
    }
    if (generation !== generationOf(cwd)) throw new Error('状态存储生命周期已结束')

    const raw = serializeStatus(next)
    await writeTextAtomically(statusPath, raw)
    let after: StatusSnapshot
    try {
      after = await StatusStore.readStableSnapshot(statusPath)
    } catch (error) {
      statusStoreCache.delete(cwd)
      writeLog('error', 'main', `status_rebuild_postcheck_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
      throw error
    }
    if (after.revision.contentHash !== sha256Hex(raw)) {
      statusStoreCache.delete(cwd)
      writeLog('warn', 'main', `status_rebuild_postcheck_failed path=${statusPath}`)
      throw concurrentReadError(statusPath)
    }
    writeLog('warn', 'main', `status_rebuilt path=${statusPath} backup=${backupPath} reason=${reason}`)
    return { data: next, revision: after.revision }
  }

  private static async backupAndRebuild(
    cwd: string,
    statusPath: string,
    snapshot: StatusSnapshot,
    reason: string,
    generation: number,
  ): Promise<StatusStore> {
    const rebuilt = await StatusStore.backupAndReplace(cwd, statusPath, snapshot, emptyStatus(), reason, generation)
    return StatusStore.cacheAndReturn(cwd, rebuilt.data, rebuilt.revision, generation)
  }

  /** 校验并规范化数据：损坏项先备份再替换；合法条目中的局部脏字段同样保留原档后修正。 */
  private static async rebuild(
    cwd: string,
    statusPath: string,
    snapshot: StatusSnapshot,
    data: Record<string, unknown>,
    generation: number,
    readOnly: boolean,
  ): Promise<StatusStore> {
    const schemaVersion = data.schemaVersion
    // 两张表缺省即空表（v3 初始形态允许只写一张表）；出现非法形态才按 schema 无效处理
    const filesValid = data.files === undefined || (typeof data.files === 'object' && data.files !== null && !Array.isArray(data.files))
    const directoriesValid = data.directories === undefined || (typeof data.directories === 'object' && data.directories !== null && !Array.isArray(data.directories))
    if (schemaVersion === STATUS_SCHEMA_VERSION && filesValid && directoriesValid) {
      const normalized = normalizeMap((data.files ?? {}) as Record<string, unknown>)
      const directories = normalizeMap((data.directories ?? {}) as Record<string, unknown>)
      const normalizedData: StatusFile = { schemaVersion: STATUS_SCHEMA_VERSION, files: normalized.entries, directories: directories.entries }
      if (!normalized.changed && !directories.changed) {
        return StatusStore.cacheAndReturn(cwd, normalizedData, snapshot.revision, generation)
      }
      if (readOnly) throw new Error('状态文件损坏或形态无效，无法确认文件锁定状态，已拒绝写入')
      const rebuilt = await StatusStore.backupAndReplace(
        cwd,
        statusPath,
        snapshot,
        normalizedData,
        '状态条目形态需要规范化',
        generation,
      )
      return StatusStore.cacheAndReturn(cwd, rebuilt.data, rebuilt.revision, generation)
    }

    if (readOnly) throw new Error('状态文件损坏或形态无效，无法确认文件锁定状态，已拒绝写入')
    return StatusStore.backupAndRebuild(cwd, statusPath, snapshot, '状态文件 schema 无效', generation)
  }

  async save(cwd: string): Promise<void> {
    const statusPath = join(cwd, INKMIND_DIR, C().paths.novelStatusFile)
    const serialized = serializeStatus(this.data)
    const saveMutationVersion = this.mutationVersion
    const generation = generationOf(cwd)
    await enqueueStatusIo(cwd, async () => {
      let current: StatusSnapshot
      try {
        current = await StatusStore.readStableSnapshot(statusPath)
      } catch (error) {
        statusStoreCache.delete(cwd)
        writeLog('error', 'main', `status_save_precheck_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
        throw error
      }
      if (!sameRevision(current.revision, this.baseline)) {
        statusStoreCache.delete(cwd)
        writeLog('warn', 'main', `status_save_cas_rejected path=${statusPath} baseline=${JSON.stringify(this.baseline)} current=${JSON.stringify(current.revision)}`)
        throw concurrentSaveError(statusPath)
      }

      try {
        await writeTextAtomically(statusPath, serialized)
      } catch (error) {
        statusStoreCache.delete(cwd)
        writeLog('error', 'main', `status_save_write_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
        throw error
      }
      let after: StatusSnapshot
      try {
        after = await StatusStore.readStableSnapshot(statusPath)
      } catch (error) {
        statusStoreCache.delete(cwd)
        writeLog('error', 'main', `status_save_postcheck_failed path=${statusPath} detail=${describeErrorDetail(error)}`)
        throw error
      }
      if (after.revision.contentHash !== sha256Hex(serialized)) {
        statusStoreCache.delete(cwd)
        writeLog('warn', 'main', `status_save_postcheck_failed path=${statusPath}`)
        throw concurrentReadError(statusPath)
      }
      this.baseline = after.revision
      // 排队期间实例又发生变更时，磁盘基线已更新但内存仍有未落盘值；此时禁止把本实例发布为缓存。
      if (generation === generationOf(cwd) && this.mutationVersion === saveMutationVersion) {
        statusStoreCache.set(cwd, { revision: after.revision, store: this })
      }
    })
  }

  /** 单条目直接状态（不向上折叠祖先目录；未记录视为未锁定） */
  getStatus(path: string, kind: LockKind): { path: string; kind: LockKind; status: LockStatus; updatedAt: string | null } {
    const map = this.mapOf(kind)
    const direct = map[path]
    if (direct) return { path, kind, status: direct.status, updatedAt: direct.updatedAt }
    const key = lockKey(path)
    for (const [existing, entry] of Object.entries(map)) {
      if (lockKey(existing) === key) return { path, kind, status: entry.status, updatedAt: entry.updatedAt }
    }
    return { path, kind, status: 'unlocked', updatedAt: null }
  }

  /** 条目自身是否有直接锁定记录（不含继承） */
  isDirectlyLocked(path: string, kind: LockKind): boolean {
    return this.getStatus(path, kind).status === 'locked'
  }

  /**
   * 路径是否可写（生效锁定）：文件直接锁定、目录直接锁定、或任一祖先目录锁定即返回 true。
   * 写操作前校验的单一查询——目录锁定对后代继承，后代无需逐条落盘。
   */
  isLocked(path: string): boolean {
    if (this.isDirectlyLocked(path, 'file') || this.isDirectlyLocked(path, 'directory')) return true
    return this.ancestorLocked(path)
  }

  /** 锁定来源：自身直接锁定 / 祖先目录锁定 / 未锁定（文案与 UI 提示按来源分流） */
  lockSourceOf(path: string): 'self' | 'ancestor' | null {
    if (this.isDirectlyLocked(path, 'file') || this.isDirectlyLocked(path, 'directory')) return 'self'
    return this.ancestorLocked(path) ? 'ancestor' : null
  }

  /** 目录子树内是否存在任何已锁定条目（含自身）：删除/移动目录前的完整性守卫 */
  hasLockedUnder(path: string): boolean {
    const key = lockKey(path)
    const prefix = `${key}/`
    const under = (map: Record<string, LockStatusEntry>): boolean =>
      Object.entries(map).some(([existing, entry]) => {
        if (entry.status !== 'locked') return false
        const normalized = lockKey(existing)
        return normalized === key || normalized.startsWith(prefix)
      })
    return under(this.data.files) || under(this.data.directories)
  }

  /** 写入/解除锁定（文件与目录共用）：同身份的旧键先清掉，避免解锁后仍从大小写变体命中。 */
  setStatus(path: string, kind: LockKind, status: LockStatus): { path: string; kind: LockKind; status: LockStatus; updatedAt: string } {
    const updatedAt = new Date().toISOString()
    const map = this.mapOf(kind)
    const key = lockKey(path)
    for (const existing of Object.keys(map)) {
      if (existing !== path && lockKey(existing) === key) delete map[existing]
    }
    map[path] = { status, updatedAt }
    this.mutationVersion++
    return { path, kind, status, updatedAt }
  }

  /** 获取全部锁定条目（用于树节点状态合并）：null 原型快照，与内部表同构——
   *  普通字面量展开会让原型链键（'toString' 等）渗入消费方的 in/遍历判定 */
  getAllEntries(): LockSnapshot {
    return {
      files: Object.assign(Object.create(null) as Record<string, LockStatusEntry>, this.data.files),
      directories: Object.assign(Object.create(null) as Record<string, LockStatusEntry>, this.data.directories),
    }
  }

  // EP-106 status:sync-delete
  syncDelete(path: string): { path: string; removed: boolean } {
    // 删除同样按文件系统身份命中：外部删除/重建后路径大小写可能变化，
    // 精确键删除会留下陈旧锁，重名的合法文件被误判为锁定。
    // 目录删除连带清理其全部后代的直接条目（继承条目本就不落盘）。
    const key = lockKey(path)
    const prefix = `${key}/`
    let removed = false
    for (const map of [this.data.files, this.data.directories]) {
      for (const existing of Object.keys(map)) {
        const normalized = lockKey(existing)
        if (normalized === key || normalized.startsWith(prefix)) {
          delete map[existing]
          removed = true
        }
      }
    }
    if (removed) this.mutationVersion++
    return { path, removed }
  }

  // EP-107 status:sync-rename（文件与目录共用）：目录重命名/移动时按 `oldPath/` 前缀批量 re-key 子孙条目。
  syncRename(oldPath: string, newPath: string): { oldPath: string; newPath: string; migrated: boolean } {
    if (oldPath === newPath) return { oldPath, newPath, migrated: false }
    let migrated = false
    // 按文件系统身份比对旧前缀（大小写/分隔符变体），但相对段从原始键切出，
    // 避免键风格与入参风格不同步时丢掉子孙条目。
    const oldKey = lockKey(oldPath)
    const prefix = `${oldKey}/`
    for (const map of [this.data.files, this.data.directories]) {
      for (const key of Object.keys(map)) {
        const normalized = lockKey(key)
        if (normalized !== oldKey && !normalized.startsWith(prefix)) continue
        // 子孙键按「去掉 oldPath（含尾部分隔符）后的相对段」重接到 newPath：
        // 切 prefix.length 会连带吃掉分隔符（正文/卷1/章1.txt → 正文/第一卷章1.txt），
        // 目录重命名后子孙章节的锁定态静默丢失。相对段优先取原始键的尾段（保持键的原样拼写）；
        // 原始键拼写与 oldPath 不一致（大小写/分隔符变体）时改取归一键的相对段——
        // 偏移按 oldPath 原样长度硬切会从错误位置切出空串或残段，产出损坏键
        const relativeSegment = key.startsWith(`${oldPath}/`)
          ? key.slice(oldPath.length + 1)
          : normalized.slice(prefix.length)
        const nextKey = normalized === oldKey ? newPath : `${newPath}/${relativeSegment}`
        // 迁移命中已存在的键（历史大小写变体/脏数据）：锁定态按迁移结果覆盖，但必须留痕——
        // 静默覆盖会让「检查与写入之间无冲突裁决」的丢条目无从排查
        if (nextKey !== key && map[nextKey] !== undefined && map[nextKey] !== map[key]) {
          writeLog('warn', 'main', `status_rename_overwrite key=${key} target=${nextKey} previous=${JSON.stringify(map[nextKey])}`)
        }
        map[nextKey] = map[key]
        delete map[key]
        migrated = true
      }
    }
    if (migrated) this.mutationVersion++
    return { oldPath, newPath, migrated }
  }

  // EP-108 status:sync-move（语义同 rename：精确键 + 子孙前缀键一并迁移）
  syncMove(oldPath: string, newPath: string): { oldPath: string; newPath: string; migrated: boolean } {
    return this.syncRename(oldPath, newPath)
  }

  private mapOf(kind: LockKind): Record<string, LockStatusEntry> {
    return kind === 'file' ? this.data.files : this.data.directories
  }

  /** 祖先目录锁定判定：按路径段逐级查找目录表（表很小，线性查找足够） */
  private ancestorLocked(path: string): boolean {
    const key = lockKey(path)
    const segments = key.split('/')
    for (let depth = 1; depth < segments.length; depth++) {
      const prefix = segments.slice(0, depth).join('/')
      for (const [existing, entry] of Object.entries(this.data.directories)) {
        if (entry.status === 'locked' && lockKey(existing) === prefix) return true
      }
    }
    return false
  }
}
