// 小说级线性版本历史；对象写入只使用显式文本，绝不扫描工作区或暂存配置。
import fs from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { join, sep } from 'node:path'
import git from 'isomorphic-git'
import { lineChanges, requireVersionId, requireVersionPath } from './version-paths.js'
import { registerVersionRepository, registerVersionRepositoryReleaseHook, registeredVersionRepository } from './version-repository-registry.js'

export { lineChanges, requireVersionId, requireVersionPath } from './version-paths.js'
import { readFile as readWorkspaceFile, writeFile as writeWorkspaceFile } from '../fs/file-ops.js'
import { writeJson, writeTextAtomically } from '../fs/json-ops.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import { applyRenameRule, isPathRenameRule, renameRuleKey, type PathRenameRule } from '../../shared/path-rename.js'
import type { VersionListItem, VersionListRequest, VersionListResponse, VersionFileStat, VersionDiffResponse, RollbackVersionResponse } from '../../shared/types/version.js'
import { prepareBodyText } from '../../shared/body-format.js'
import { pathContains } from '../fs/path-fence.js'
import { textIntegrityMessage } from '../../shared/text-integrity.js'
import { writeLog } from '../logger.js'
import { assertCanonicalPathWithinRoot, filesystemPathKey } from '../fs/workspace-path-guard.js'
import { lockViolation } from '../fs/lock-guard.js'

import { describeError } from '../../shared/error-text.js'
const locks = new Map<string, Promise<unknown>>()

/** 历史条目进程内缓存（按 gitdir 键控，仅存 git 真值路径的条目，不含重命名映射结果）。
 *  entries 是纯派生数据，冷装载需要 git.log 全量重放（实测 2231 条 ≈2.2s）；关窗释放实例后
 *  再开同一本小说会重建实例，无缓存则每次开窗都重放一遍。缓存以 head 为有效性凭据——commit
 *  不可变，head 相同即条目相同；提交时按「旧 head → 新 head」增量维护，重命名规则由各实例
 *  在自己的副本上重新映射（缓存只存 git 真值，不存映射结果，避免跨实例重复映射）。 */
interface EntriesCache { head: string; entries: Entry[] }
const entriesCache = new Map<string, EntriesCache>()

/** 缓存键与串行锁键都按文件系统口径归一（win32/darwin 大小写不敏感）：
 *  同一物理仓库以两种大小写拼写进入时，缓存不得分裂、写队列不得分成两把锁。 */
function repositoryKey(gitdir: string): string {
  return filesystemPathKey(gitdir)
}

// 关窗释放仓库实例时同步回收该工作区的派生条目缓存：不释放会让长期会话按「打开过的书数」
// 线性增长（每本几百到几千条元数据，且同一本书重开还会再复制一份）。
registerVersionRepositoryReleaseHook(cwd => {
  const prefix = `${filesystemPathKey(cwd)}${sep}`
  for (const key of entriesCache.keys()) {
    if (key === filesystemPathKey(cwd) || key.startsWith(prefix)) entriesCache.delete(key)
  }
})

/** 条目深拷贝：metadata 会被 applyRenameRules 就地改写，缓存与实例不得共享对象 */
function cloneEntries(entries: Entry[]): Entry[] {
  return entries.map(entry => ({ versionId: entry.versionId, metadata: { ...entry.metadata } }))
}

/** 目录项类型判定（readdir 的 dirent 一次系统调用批量带回真实属性/类型）：
 *  顺序不可换——Windows 的 junction/符号链接目录可能同时被报成目录，必须先判链接。 */
function entryKind(entry: Dirent): 'link' | 'dir' | 'file' | 'unknown' {
  if (entry.isSymbolicLink()) return 'link'
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  return 'unknown'
}

/** 历史目录树逐项检查：拒绝 symlink/junction/非普通目录，并确认目录的真实身份仍在历史根内。
 *
 *  成本约束（白屏成因之一）：git 对象目录的文件数随历史长度线性增长（实测 2231 条历史 = 10182 个
 *  对象文件），旧实现逐项 lstat+realpath 实测 2.7s/次，且 load() 每次装载复核两遍——开窗即付数秒
 *  主线程 I/O。现按以下口径等价收敛：
 *  - 目录项类型直接取 readdir 的 dirent，仅在类型不明（个别网络盘/文件系统返回 UNKNOWN）时才对该
 *    项补 lstat；
 *  - 普通文件不再逐个 realpath：父目录已确认是「历史根内的真实目录」，入口本身又不是链接，其真实
 *    路径必然同在其内——结论与逐项 realpath 等价，省掉的是十万级 syscall；
 *  - 目录仍逐层 lstat + realpath + 同步围栏（目录数远小于文件数，成本可忽略）。 */
async function assertSafeGitTree(workspaceRoot: string, gitdir: string): Promise<void> {
  const root = await realpath(workspaceRoot)
  const visit = async (directory: string): Promise<void> => {
    const state = assertCanonicalPathWithinRoot(workspaceRoot, directory, { allowRoot: true, allowMissing: true, blockConfig: false })
    if (!state.exists) return
    const info = await lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('历史目录必须是普通目录')
    const realDirectory = await realpath(directory)
    if (!pathContains(root, realDirectory)) throw new Error('历史目录真实路径越界')
    let entries: Dirent[]
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      // 权限受限的子目录无法证明其内容，但 lstat 已确认当前层无链接；留痕后跳过该子树，
      // 避免单个对象目录权限故障阻断整条历史链加载。
      if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EPERM') {
        console.warn('[version-repository] 历史目录子树不可读，已跳过检查:', { directory, error })
        return
      }
      throw error
    }
    for (const entry of entries) {
      const child = join(directory, entry.name)
      const kind = entryKind(entry)
      if (kind === 'link') throw new Error(`历史目录树包含链接：${child}`)
      if (kind === 'dir') {
        await visit(child)
        continue
      }
      if (kind === 'file') continue
      // dirent 类型不明：回退 lstat 逐项判定（与旧实现同语义）
      const childInfo = await lstat(child)
      if (childInfo.isSymbolicLink()) throw new Error(`历史目录树包含链接：${child}`)
      if (childInfo.isDirectory()) await visit(child)
      else if (!childInfo.isFile()) throw new Error(`历史目录树包含非普通文件：${child}`)
    }
  }
  await visit(gitdir)
}

// git 默认分支名（init 的 defaultBranch 与 HEAD 损坏检测 'ref: refs/heads/<branch>' 共用单一来源，
// 单改一处会让历史加载永久失败）：真源 repository.gitDefaultBranch，使用点直读 C()

// 「文件已落盘、历史提交失败」错误的哨兵前缀（write()/rollbackVersion() 构造与 agent-write.ts
// 的 startsWith 判定共用）：单一来源 uiMessages.writeOkHistoryFailed，使用点直读 C()
//（部分成功语义——磁盘已变必须记账，错误交给调用方汇报）

// 路径判定与差异统计的实现已移到 version-paths（纯函数，不连 isomorphic-git）；
// 本模块保留再导出，运行时内部与既有测试的引用口径不变。

interface VersionWriteInput {
  filePath: string
  content: string
  source: VersionListItem['source']
  operation?: VersionListItem['operation']
  agentId?: string
  taskId?: string
  /** AI 写入的生成基线；用户保存省略。 */
  expectedContent?: string
  expectMissing?: boolean
  /** 显式历史基线（before 内容）：提供时优先采用，跳过磁盘 before 推断——
   *  调用方在文件已落盘后补录历史时，磁盘推断只会产 before==after 的零差异提交 */
  beforeContent?: string
}

/** 提交元数据（写在提交消息的版本标记之后）。
 *  刻意不含 novelId：历史仓库随小说目录走（<小说>/.inkmind/history），归属由「目录即归属」裁决，
 *  不由提交里的书号裁决——导出→导入必然换新书号（书号解耦：目录=新随机 ID），以书号归属会让
 *  导入后的整条历史拒载（历史提交元数据无效），连带保存/AI 写入/正文落盘全部报错。 */
interface Metadata extends Omit<VersionListItem, 'versionId' | 'isCurrent'> {
  beforeOid: string
  afterOid: string
  baseVersionId?: string
  restoredFromVersionId?: string
}
interface Entry { versionId: string; metadata: Metadata }
interface HistorySettings {
  author: { name: string; email: string }
  pageSize: number
  maxPageSize: number
}

/** 路径重命名台账条目（versions.json 索引持久化）：历史提交的 metadata.filePath 是提交时刻的
 *  旧路径且 git 提交不可改写——文件重命名/移动后按台账把旧路径条目映射到新路径，
 *  否则「恢复此版本」会把内容写回已不存在的旧路径（复活重复文件、历史链断裂）。
 *  at 为重命名时刻：仅映射早于该时刻的条目，重命名后在旧路径新建的文件不受影响。
 *  规则形态与映射函数单一真源 shared/path-rename.ts（写入车道目标路径同口径消费） */

/** 跨服务实例共用队列（按物理仓库 gitdir 键控），涵盖读盘、冲突检查、原子写盘和提交。 */
export class VersionRepository {
  readonly gitdir: string
  private entries: Entry[] = []
  private initialized = false
  private head?: string
  private settings?: HistorySettings
  /** 路径重命名台账（versions.json 索引持久化，load 重建历史后映射条目 filePath）：
   *  内存态跨 load 复用，仅 recordRename 变更并落盘 */
  private renames: PathRenameRule[] = []
  private renamesLoaded = false

  constructor(readonly cwd: string, readonly novelId: string) {
    this.gitdir = join(cwd, INKMIND_DIR, C().paths.historyDir)
  }

  private get options() { return { fs, dir: this.cwd, gitdir: this.gitdir } }

  /** 队列粒度 = 物理仓库（gitdir），与「实例按 (cwd, novelId) 登记」解耦：
   *  ①同一目录被两个书号共用时必须共用一把锁——否则一边 init（写 HEAD）另一边 commit（读 HEAD）
   *  并发，提交会读到尚不存在的 HEAD（isomorphic-git `_commit` 对 null 取 startsWith 直接抛）；
   *  ②不同工作区各有自己的 gitdir，不得互相排队（同名书号在两个工作区时，旧键会让后一个工作区
   *  的写入等前一个工作区残留的尾巴）。
   *  键控 Map 形态（按 gitdir 分键 + 闲置自清理）与共享件 createSerialQueue 的单实例形态不同构，
   *  不改用共享件；排队语义（链尾恒 settle、rejection 保留给调用方）与其一致。 */
  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    const key = repositoryKey(this.gitdir)
    const previous = locks.get(key) ?? Promise.resolve()
    const queued = previous.catch(() => undefined).then(operation)
    locks.set(key, queued)
    try { return await queued } finally {
      if (locks.get(key) === queued) locks.delete(key)
    }
  }

  private async disk(filePath: string): Promise<{ content: string; exists: boolean }> {
    try { return { content: await readWorkspaceFile(this.cwd, filePath), exists: true } } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: '', exists: false }
      throw error
    }
  }

  /** 锁定守卫：版本仓库是所有版本文本落盘（编辑器保存 / AI 直写 / 工作流 / 恢复版本 / 批量替换）的
   *  唯一收口。文件写入层（file-ops）也有同一把锁，但那里在漂移确认与保护提交之后才拒绝——
   *  恢复版本的 force 分支会先落一条「用户保存」保护提交再失败，锁定状态必须在任何历史副作用之前裁决。 */
  private async assertWriteUnlocked(filePath: string): Promise<void> {
    // 用统一执法出口拿正确文案（自身锁定 / 祖先目录锁定）；只读台账，不因查锁创建文件
    const reason = await lockViolation(this.cwd, filePath, 'write')
    if (reason) throw new Error(reason)
  }

  private async load(): Promise<void> {
    try {
      // 快速路径：已初始化且 HEAD 未变 → 直接返回。写路径每次保存都会调用 load()，而历史
      // 仓库的整树安全复核与全历史重放随章节数线性增长——每条保存都重跑是数量级放大。
      // HEAD 变化（本类提交会把 this.head 同步更新；外部写入/回滚则不同）时才走完整装载；
      // 整树复核与元数据校验因此仍在首次装载与任何 HEAD 变化后各跑一次。无提交的空仓库
      // （this.head undefined）同样走完整装载；resolveRef 的损坏错误由下方统一 catch 包装
      // （与改动前的装载路径同口径）。
      if (this.initialized && this.head !== undefined) {
        const head = await git.resolveRef({ ...this.options, ref: 'HEAD' })
        if (head === this.head) return
      }
      if (!this.settings) {
        const settings = C().versionHistory as Partial<HistorySettings> | undefined
        if (!settings || typeof settings.author?.name !== 'string' || !settings.author.name.trim()
          || typeof settings.author.email !== 'string' || !settings.author.email.trim()
          || typeof settings.pageSize !== 'number' || !Number.isSafeInteger(settings.pageSize) || settings.pageSize < 1
          || typeof settings.maxPageSize !== 'number' || !Number.isSafeInteger(settings.maxPageSize)
          || settings.maxPageSize < settings.pageSize) throw new Error('版本历史配置无效，请检查 defaults/constants.json')
        this.settings = settings as HistorySettings
      }
      // 应用私有目录也拒绝链接，避免历史对象写出工作区；先校验配置路径，再逐层创建缺失目录。
      try {
        assertCanonicalPathWithinRoot(this.cwd, this.gitdir, { allowRoot: true, allowMissing: true, blockConfig: false })
      } catch (error) {
        if (error instanceof Error && /链接|越界/.test(error.message)) throw new Error('历史目录必须是工作区内的普通目录')
        throw error
      }
      for (const directory of [join(this.cwd, INKMIND_DIR), this.gitdir]) {
        try {
          assertCanonicalPathWithinRoot(this.cwd, directory, { allowRoot: true, allowMissing: true, blockConfig: false })
        } catch (error) {
          if (error instanceof Error && /链接|越界/.test(error.message)) throw new Error('历史目录必须是工作区内的普通目录')
          throw error
        }
        const info = await lstat(directory).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        })
        if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error('历史目录必须是工作区内的普通目录')
        if (!info) {
          await mkdir(directory)
          assertCanonicalPathWithinRoot(this.cwd, directory, { kind: 'directory', blockConfig: false })
        }
      }
      await assertSafeGitTree(this.cwd, this.gitdir)
      let fresh = false
      try { await readFile(join(this.gitdir, 'HEAD'), 'utf-8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        // 已有对象而 HEAD 丢失时拒绝重新初始化，保留损坏证据。
        if ((await readdir(this.gitdir)).length) throw new Error('历史仓库 HEAD 丢失')
        await git.init({ ...this.options, defaultBranch: C().repository.gitDefaultBranch })
        fresh = true
      }
      // git init 刚创建了新的目录结构 → 需要再复核一次；未新建时上一行已复核同一棵树，重复走无意义
      if (fresh) await assertSafeGitTree(this.cwd, this.gitdir)
      if (!this.initialized) {
        // 排除应用私有目录：历史仓库不追踪 .inkmind/ 与 .git/ 自身（目录名与 INKMIND_DIR 单一来源对齐）
        const excludePath = join(this.gitdir, 'info', 'exclude')
        assertCanonicalPathWithinRoot(this.cwd, excludePath, { allowMissing: true, blockConfig: false })
        await writeTextAtomically(excludePath, `${INKMIND_DIR}/\n.git/\n**/${INKMIND_DIR}/\n`)
      }
      let head: string | undefined
      try { head = await git.resolveRef({ ...this.options, ref: 'HEAD' }) } catch (error) {
        if (!(error instanceof git.Errors.NotFoundError)) throw error
        // init 后无提交的 main 合法；任意其他 HEAD 内容视为损坏。
        const ref = (await readFile(join(this.gitdir, 'HEAD'), 'utf-8')).trim()
        if (ref !== `ref: refs/heads/${C().repository.gitDefaultBranch}`) throw error
        if (!fresh && this.head) throw error
        if (!fresh) {
          const savedHead = (await this.readIndexFile())?.head
          if (typeof savedHead === 'string' && compiledRegex(C().validation.versionIdPattern).test(savedHead)) throw new Error('历史分支引用丢失')
          // 走到此处 savedHead 必不可用（可用哈希已在上一行抛出）：索引丢失/损坏后不得直接按空历史
          // 重新初始化——若对象库仍有 commit 对象，说明历史提交链存在过，重建后续提交会让旧链
          // 永久不可达（静默清空）。孤儿 blob/tree 与 bases 引用不构成历史（提交失败会留下它们，
          // 见单测「历史提交失败仍保留已写正文」，恢复流程必须放行），只认 commit 对象与包文件
          if (await this.hasCommitObjects()) {
            throw new Error('历史索引与分支引用已丢失但提交对象仍在，为避免静默清空版本历史已拒绝加载，请备份后手动清理历史目录')
          }
        }
      }
      if (!this.initialized || head !== this.head) {
        // 派生条目缓存命中：head 未变即条目相同（commit 不可变），跳过 git.log 全量重放与元数据校验。
        const cacheKey = repositoryKey(this.gitdir)
        const cached = head === undefined ? undefined : entriesCache.get(cacheKey)
        const reusable = cached && cached.head === head ? cached.entries : undefined
        let entries: Entry[]
        if (reusable) {
          entries = cloneEntries(reusable)
        } else {
          entries = []
          if (head) {
            const marker = C().paths.versionMarker
            for (const { oid, commit } of await git.log({ ...this.options, ref: head })) {
              const offset = commit.message.lastIndexOf(marker)
              if (offset < 0) throw new Error('历史提交缺少元数据')
              const metadata = JSON.parse(commit.message.slice(offset + marker.length)) as Metadata
              requireVersionPath(metadata.filePath)
              requireVersionId(metadata.beforeOid)
              requireVersionId(metadata.afterOid)
              if (!['ai', 'user', 'rollback'].includes(metadata.source)
                || !['replace', 'append', 'rollback'].includes(metadata.operation)
                || !Number.isFinite(Date.parse(metadata.timestamp))
                || !Number.isSafeInteger(metadata.addedLines) || metadata.addedLines < 0
                || !Number.isSafeInteger(metadata.removedLines) || metadata.removedLines < 0
                || (metadata.agentId !== undefined && typeof metadata.agentId !== 'string')
                || (metadata.taskId !== undefined && typeof metadata.taskId !== 'string')
                || (metadata.baseVersionId !== undefined && typeof metadata.baseVersionId !== 'string')
                || (metadata.restoredFromVersionId !== undefined && typeof metadata.restoredFromVersionId !== 'string')) throw new Error('历史提交元数据无效')
              entries.push({ versionId: oid, metadata })
            }
            // 缓存 git 真值条目（本行早于 applyRenameRules 的就地改写）
            entriesCache.set(cacheKey, { head, entries: cloneEntries(entries) })
          } else {
            entriesCache.delete(cacheKey)
          }
        }
        if (!this.renamesLoaded) await this.loadRenames()
        this.entries = entries
        this.head = head
        this.initialized = true
        this.applyRenameRules()
        console.info('[version-repository] 历史加载完成:', { novelId: this.novelId, gitdir: this.gitdir, versions: this.entries.length, head: this.head, cached: reusable !== undefined })
      }
    } catch (error) {
      this.initialized = false
      console.error('[version-repository] 历史加载失败:', { novelId: this.novelId, gitdir: this.gitdir, error })
      throw new Error(`版本历史读取或初始化失败：${describeError(error)}`, { cause: error })
    }
  }

  /** 读取 versions.json 索引原文（head 损坏检测与重命名台账共用单一读取口）：
   *  缺失/语法损坏/路径被目录占用（EISDIR）等不可读情形一律返回 null——按「无持久索引」
   *  降级不阻断加载（提交日志是权威数据，索引仅 head 损坏检测与台账用途）；非缺失留痕 */
  private async readIndexFile(): Promise<{ head?: unknown; renames?: unknown } | null> {
    const indexPath = join(this.gitdir, C().paths.versionsIndexFile)
    try {
      const info = await lstat(indexPath)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('历史索引必须是普通文件')
      assertCanonicalPathWithinRoot(this.cwd, indexPath, { kind: 'file', blockConfig: false })
      return JSON.parse(await readFile(indexPath, 'utf-8')) as { head?: unknown; renames?: unknown }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[version-repository] 索引不可读，按无持久索引降级:', { novelId: this.novelId, error })
      }
      return null
    }
  }

  /** 台账从索引文件载入（每个实例首次 load 一次）：损坏/缺失按空台账起步（旧历史条目
   *  保持原始路径，与迁移引入前的行为一致——降级可用，不阻断历史加载） */
  private async loadRenames(): Promise<void> {
    const index = await this.readIndexFile()
    this.renames = Array.isArray(index?.renames) ? index.renames.filter(isPathRenameRule) : []
    this.renamesLoaded = true
  }

  private async saveIndex(): Promise<void> {
    // 索引文件仅持久化 head 与 renames 台账：entries 是派生数据，load() 恒从 git 提交日志重建（见上方 load 的
    // head 漂移分支），文件里的 entries 从无读取方——此前每次提交把全部历史条目序列化落盘，
    // 写千次后每次保存重序列化千条元数据，纯属为不被消费的数据付 O(历史长度) 成本。
    // head 仍是 load() 损坏检测分支（ref 丢失时比对 savedHead 判定「历史分支引用丢失」）的唯一读取项，保留；
    // renames 是 loadRenames() 的唯一读取来源（重命名台账跨实例恢复、applyRenameRules 的历史条目路径映射
    // 全依赖它），不得随 entries 一并删除——否则回滚会写回已不存在的旧路径、复活重复文件。
    const indexPath = join(this.gitdir, C().paths.versionsIndexFile)
    try {
      // 只校验本次真实写入的目标文件；整棵 .git 的逐对象 lstat+realpath 复核放在 load() 的
      // 首次装载/HEAD 变化路径（见上方 load 的快速路径注释）。此前每次提交都重跑整树复核，
      // 历史对象数随章节数线性增长 → 每次保存付出 O(对象数) 的扫描成本，而索引写盘本身
      // 只接触 versions.json 一个文件，整树复核对本次写入不构成任何额外保护。
      assertCanonicalPathWithinRoot(this.cwd, indexPath, { allowMissing: true, blockConfig: false })
      await writeJson(indexPath, { head: this.head, renames: this.renames })
    } catch (error) {
      // 提交日志是权威数据；下次加载会从日志重建派生索引。
      console.error('[version-repository] 历史索引写入失败，提交已保留:', { novelId: this.novelId, head: this.head, error })
    }
  }

  /** 把台账规则按时序应用到内存条目（新规则追加后同样适用，无需重建 git 日志）：
   *  映射只改内存派生数据，git 提交元数据保持原始路径不动 */
  private applyRenameRules(): void {
    for (const entry of this.entries) {
      for (const rule of this.renames) {
        if (Date.parse(entry.metadata.timestamp) >= Date.parse(rule.at)) continue
        entry.metadata.filePath = applyRenameRule(entry.metadata.filePath, rule)
      }
    }
  }

  /** 记录文件/目录重命名（rename/move IPC 成功后调用）：追加映射规则并落盘索引。
   *  目录重命名传目录路径——规则对子树前缀生效，其下全部历史条目随之迁移。
   *  链式压缩：既有规则的终点若正是本次重命名的源，就地改写终点（A→B 后 B→C 得 A→C），
   *  保证任意旧路径单跳可解；回环（已有 A→B 再 B→A）把既有规则退化为恒等后滤除。
   *  同一源路径的多次重命名不合并旧规则——时间戳过滤保证各代条目各归其位 */
  async recordRename(from: string, to: string): Promise<PathRenameRule | null> {
    if (from === to || !from || !to) return null
    return this.serial(async () => {
      await this.load()
      // 台账跨实例共享，而 load() 的 HEAD 快速路径不会重读索引（重命名不产生提交）：
      // 直接以本实例内存整体落盘会覆盖别的实例刚登记的规则。写前并入磁盘最新规则。
      const diskIndex = await this.readIndexFile()
      if (Array.isArray(diskIndex?.renames)) {
        const known = new Set(this.renames.map(renameRuleKey))
        for (const rule of diskIndex.renames.filter(isPathRenameRule)) {
          if (!known.has(renameRuleKey(rule))) this.renames.push(rule)
        }
      }
      const at = new Date().toISOString()
      for (const rule of this.renames) {
        if (rule.to === from) rule.to = to
      }
      const rule: PathRenameRule = { from, to, at }
      this.renames.push(rule)
      this.renames = this.renames.filter(item => item.from !== item.to)
      this.applyRenameRules()
      await this.saveIndex()
      console.info('[version-repository] 路径重命名已登记:', { novelId: this.novelId, from, to })
      return rule
    })
  }

  /** gitdir 对象库是否存在提交链证据：任意 .pack 包文件，或任意 commit 类型松散对象。
   *  仅在「分支引用不可解析 + 索引丢失」的损坏恢复路径调用（罕见），逐对象解压读头部可接受；
   *  单个损坏对象跳过不影响判定。InkMind 正常运行从不产 pack，出现 .pack 即视为历史存在 */
  private async hasCommitObjects(): Promise<boolean> {
    const objectsDir = join(this.gitdir, 'objects')
    const entries = await readdir(objectsDir, { withFileTypes: true }).catch(() => [] as Dirent[])
    if (entries.some(entry => entry.name === 'pack')) {
      const packs = await readdir(join(objectsDir, 'pack')).catch(() => [] as string[])
      if (packs.some(name => name.endsWith('.pack'))) return true
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue
      const names = await readdir(join(objectsDir, entry.name)).catch(() => [] as string[])
      for (const name of names) {
        try {
          // 松散对象为 zlib 压缩的 '<type> <len>\0<content>'：解压取头部类型即可
          const header = inflateSync(await readFile(join(objectsDir, entry.name, name))).subarray(0, 6).toString('latin1')
          if (header === 'commit') return true
        } catch { /* 损坏对象跳过，继续扫描其余对象 */ }
      }
    }
    return false
  }

  initialize(): Promise<void> { return this.serial(() => this.load()) }

  private async blob(oid: string): Promise<string> {
    return Buffer.from((await git.readBlob({ ...this.options, oid })).blob).toString('utf-8')
  }

  private summary(entry: Entry): FileChangeSummary {
    const m = entry.metadata
    return { versionId: entry.versionId, filePath: m.filePath, operation: m.operation, taskId: m.taskId,
      addedLines: m.addedLines, removedLines: m.removedLines, lineChanges: m.addedLines + m.removedLines,
      restoredFromVersionId: m.restoredFromVersionId }
  }

  private async updateTree(oid: string | undefined, parts: string[], blob: string): Promise<string> {
    const tree = oid ? (await git.readTree({ ...this.options, oid })).tree : []
    const path = parts[0]
    const previous = tree.find(entry => entry.path === path)
    const nested = parts.length > 1
    // 同名文件被替换为目录（或反向）时允许树节点换型：旧路径在最新树中已不存在，
    // 保留旧 blob 作为父节点会令后续所有历史提交永久失败。
    const nextOid = nested ? await this.updateTree(previous?.type === 'tree' ? previous.oid : undefined, parts.slice(1), blob) : blob
    return git.writeTree({ ...this.options, tree: [
      ...tree.filter(entry => entry.path !== path),
      { path, oid: nextOid, type: nested ? 'tree' : 'blob', mode: nested ? '040000' : '100644' },
    ] })
  }

  private async prepareRecord(input: VersionWriteInput, beforeContent: string, extra: Partial<Pick<Metadata, 'restoredFromVersionId'>> = {}): Promise<{ tree: string; metadata: Metadata }> {
    const beforeOid = await git.writeBlob({ ...this.options, blob: Buffer.from(beforeContent) })
    const afterOid = await git.writeBlob({ ...this.options, blob: Buffer.from(input.content) })
    // 从 HEAD 构建单文件树，失败的提交不会污染下次提交的暂存区。
    const parentTree = this.head ? (await git.readCommit({ ...this.options, oid: this.head })).commit.tree : undefined
    const tree = await this.updateTree(parentTree, input.filePath.split('/'), afterOid)
    const baseVersionId = this.entries.find(entry => entry.metadata.filePath === input.filePath)?.versionId
    const metadata: Metadata = { filePath: input.filePath, source: input.source,
      operation: input.operation ?? 'replace', agentId: input.agentId, taskId: input.taskId,
      timestamp: new Date().toISOString(), beforeOid, afterOid, baseVersionId,
      ...lineChanges(beforeContent, input.content), ...extra }
    // before blob 由专用引用保护，标准 Git 对象清理也能保留首次写入前的内容。
    await git.writeRef({ ...this.options, ref: `refs/inkmind/bases/${beforeOid}`, value: beforeOid, force: true })
    return { tree, metadata }
  }

  private async commitRecord({ tree, metadata }: { tree: string; metadata: Metadata }): Promise<FileChangeSummary> {
    const label = { ai: 'AI写入', user: '用户保存', rollback: '回滚' }[metadata.source]
    const versionId = await git.commit({ ...this.options, author: this.settings!.author, tree,
      message: `${label}：${metadata.filePath}\n${C().paths.versionMarker}${JSON.stringify(metadata)}` })
    const entry = { versionId, metadata }
    const previousHead = this.head
    this.entries.unshift(entry)
    this.extendEntriesCache(previousHead, entry, versionId)
    this.head = versionId
    await this.saveIndex()
    console.info('[version-repository] 版本提交成功:', { novelId: this.novelId, versionId, filePath: metadata.filePath,
      source: metadata.source, operation: metadata.operation, taskId: metadata.taskId,
      addedLines: metadata.addedLines, removedLines: metadata.removedLines })
    return this.summary(entry)
  }

  /** 提交后增量维护派生条目缓存：仅当缓存仍停在提交前 head 时续写一条（新条目已是 git 真值路径，
   *  不参与后续重命名映射）；缓存缺失/失配即失效，由下个装载实例自行重放 git 日志。 */
  private extendEntriesCache(previousHead: string | undefined, entry: Entry, versionId: string): void {
    const cacheKey = repositoryKey(this.gitdir)
    const cached = entriesCache.get(cacheKey)
    if (!cached || cached.head !== previousHead) {
      entriesCache.delete(cacheKey)
      return
    }
    cached.entries.unshift({ versionId: entry.versionId, metadata: { ...entry.metadata } })
    cached.head = versionId
  }

  private async record(input: VersionWriteInput, beforeContent: string, extra: Partial<Pick<Metadata, 'restoredFromVersionId'>> = {}): Promise<FileChangeSummary> {
    return this.commitRecord(await this.prepareRecord(input, beforeContent, extra))
  }

  async write(input: VersionWriteInput): Promise<FileChangeSummary | undefined> {
    // async 方法体内的 throw 进入返回的 rejection：校验失败与磁盘失败同口径异步上抛，
    // 调用方无需区分同步异常（旧写法同步 throw 会被 await 调用方误当作已捕获）
    const filePath = requireVersionPath(input.filePath)
    if (typeof input.content !== 'string' || input.content.includes('\0')) throw new Error('版本内容必须是文本')
    // AI 写入的正文闸门（write-body 技能契约的程序化执法）：模型自律（提示词+自检脚本）之外的
    // 确定性收口，source='ai' 的对话直写与工作流直写在此统一经过
    // prepareBodyText——字符完整性先行 fail-closed（损坏内容不得落盘），再规范归一与装配。
    // 装配幂等（同一输入两次结果一致），operation='append' 传的是完整新文而非片段，故不受影响；
    // 用户手编（source='user'）、回滚与外部导入不触碰本闸门。
    let content = input.content
    if (input.source === 'ai') {
      const prepared = prepareBodyText(filePath, input.content)
      if (!prepared.ok) {
        writeLog('warn', 'agent', `[version-repository] ai_write_blocked_integrity novel=${this.novelId} file=${filePath} task=${input.taskId} findings=${JSON.stringify(prepared.findings.slice(0, 5))}`)
        throw new Error(`写入被完整性闸门拒收：${prepared.findings.map(textIntegrityMessage).join('；')}`)
      }
      content = prepared.content
    }
    return this.serial(async () => {
      await this.assertWriteUnlocked(filePath)
      const current = await this.disk(filePath)
      if ((input.expectedContent !== undefined && input.expectedContent !== current.content) || (input.expectMissing && current.exists)) {
        throw new Error(C().uiMessages.writeConflictDetected)
      }
      // 显式 beforeContent 优先（写后钩子补录场景：磁盘已是新内容，磁盘推断会产零差异提交）
      const beforeContent = input.beforeContent !== undefined ? input.beforeContent : current.content
      // 历史不可写时仍保留既有写盘语义，随后用明确错误告知部分成功。
      // CAS 必须交给写车道锁内复核：serial 队列只串行化版本仓库自身，编辑器保存走的是
      // 同一文件的另一把工作空间锁——在锁外比较再无条件写会丢掉「比较后、写入前」的保存。
      await writeWorkspaceFile(
        this.cwd,
        filePath,
        content,
        input.expectMissing
          ? { expectMissing: true }
          : input.expectedContent !== undefined
            ? { expectedContent: input.expectedContent }
            : undefined,
      )
      try {
        await this.load()
        if (input.source === 'user') {
          // 零变更短路：显式 beforeContent 提供时直接与其对比（最新版本 blob 口径在补录场景失真），
          // 缺省行为不变——与最新版本 blob 对比
          if (input.beforeContent !== undefined) {
            if (input.beforeContent === content) return undefined
          } else {
            const latest = this.entries.find(entry => entry.metadata.filePath === filePath)
            if (latest && await this.blob(latest.metadata.afterOid) === content) return undefined
          }
        }
        return await this.record({ ...input, filePath, content }, beforeContent)
      } catch (error) {
        this.initialized = false
        console.error('[version-repository] 文件已写入、历史记录失败:', { novelId: this.novelId, filePath, error })
        throw new Error(`${C().uiMessages.writeOkHistoryFailed}：${describeError(error)}`, { cause: error })
      }
    })
  }

  async listVersions(data: VersionListRequest = {}): Promise<VersionListResponse> {
    // async 方法体：参数校验失败同样以 rejection 上抛（IPC handle 侧统一转错误响应）
    const filePath = data.filePath === undefined ? undefined : requireVersionPath(data.filePath)
    if (data.cursor !== undefined) requireVersionId(data.cursor)
    return this.serial(async () => {
      await this.load()
      const limit = data.limit ?? this.settings!.pageSize
      if (!Number.isInteger(limit) || limit < 1 || limit > this.settings!.maxPageSize) throw new Error('版本分页大小无效')
      // 来源筛选与文件筛选同为服务端过滤：面板按来源切换时一次分页即得完整结果，
      // 旧版前端跨页扫描限流常量随之删除
      const bySource = this.entries.filter(entry => !data.source || entry.metadata.source === data.source)
      const filtered = bySource.filter(entry => !filePath || entry.metadata.filePath === filePath)
      const cursorIndex = data.cursor ? filtered.findIndex(entry => entry.versionId === data.cursor) : -1
      if (data.cursor && cursorIndex < 0) throw new Error('版本分页游标不存在')
      const page = filtered.slice(cursorIndex + 1, cursorIndex + 1 + limit)
      const current = new Map<string, string>()
      for (const entry of this.entries) if (!current.has(entry.metadata.filePath)) current.set(entry.metadata.filePath, entry.versionId)
      // 文件统计忽略 filePath 过滤：左栏文件列表在选中某文件后仍展示全部候选
      const stats = new Map<string, VersionFileStat>()
      for (const entry of bySource) {
        const stat = stats.get(entry.metadata.filePath)
        // entries 新前旧后：首见即该文件最新变更
        if (stat) stat.count += 1
        else stats.set(entry.metadata.filePath, { filePath: entry.metadata.filePath, count: 1, latestTimestamp: entry.metadata.timestamp })
      }
      return { items: page.map(({ versionId, metadata: m }) => ({ versionId, timestamp: m.timestamp, filePath: m.filePath,
        source: m.source, operation: m.operation, agentId: m.agentId, taskId: m.taskId, addedLines: m.addedLines,
        removedLines: m.removedLines, isCurrent: current.get(m.filePath) === versionId })),
        files: [...stats.values()],
        nextCursor: cursorIndex + 1 + page.length < filtered.length ? page.at(-1)?.versionId : undefined }
    })
  }

  private async diff(versionId: string): Promise<VersionDiffResponse> {
    const entry = this.entries.find(item => item.versionId === versionId)
    if (!entry) throw new Error('版本不存在')
    const m = entry.metadata
    const [beforeContent, afterContent, current] = await Promise.all([this.blob(m.beforeOid), this.blob(m.afterOid), this.disk(m.filePath)])
    return { versionId, filePath: m.filePath, beforeContent, afterContent, baseVersionId: m.baseVersionId,
      ...lineChanges(beforeContent, afterContent), currentContent: current.content, currentExists: current.exists }
  }

  getVersionDiff(versionId: string): Promise<VersionDiffResponse> {
    requireVersionId(versionId)
    return this.serial(async () => {
      await this.load()
      try { return await this.diff(versionId) } catch (error) {
        console.error('[version-repository] 读取版本差异失败:', { novelId: this.novelId, versionId, error })
        throw new Error(`读取版本差异失败：${describeError(error)}`, { cause: error })
      }
    })
  }

  /** content 缺省=该次写入前内容（纯回滚）；提供时以编辑后的恢复目标落盘，漂移校验仍对照该次写入后内容 */
  async rollbackVersion(versionId: string, force = false, content?: string): Promise<RollbackVersionResponse> {
    // async 方法体：requireVersionId 校验失败以 rejection 上抛（与 write/listVersions 同口径）
    requireVersionId(versionId)
    return this.serial<RollbackVersionResponse>(async () => {
      await this.load()
      const target = await this.diff(versionId)
      await this.assertWriteUnlocked(target.filePath)
      const entry = this.entries.find(item => item.versionId === versionId)!
      if (content !== undefined && (typeof content !== 'string' || content.includes('\0'))) throw new Error('恢复内容必须是文本')
      const targetContent = content ?? target.beforeContent
      if (target.currentExists && target.currentContent !== target.afterContent && !force) {
        return { success: false, reason: 'working-tree-changed', currentContent: target.currentContent,
          targetContent, baseContent: target.afterContent }
      }
      if (force && target.currentExists) {
        // 保护提交成功后才允许覆盖磁盘，空内容同样可恢复。与最新版本内容一致（before===after）时
        // 跳过：零变更条目会污染版本列表、文件统计 count 与后续 rollback 条目的 baseVersionId 链。
        // 磁盘上文件已被外部删除时不做保护提交（与非强转路径同款）：缺席状态不由空内容版本表达，
        // 那会落一条语义为「用户保存了空文件」的假版本，之后按它恢复只会得到空文件而非删除态
        const latest = this.entries.find(item => item.metadata.filePath === target.filePath)!
        const latestContent = await this.blob(latest.metadata.afterOid)
        if (latestContent !== target.currentContent) {
          await this.record({ filePath: target.filePath, content: target.currentContent, source: 'user' }, latestContent)
        }
      }
      // 覆盖前读取并准备完整目标树；对象损坏或保护失败时保留当前磁盘。
      const prepared = await this.prepareRecord({ filePath: target.filePath, content: targetContent, source: 'rollback',
        operation: 'rollback', agentId: entry.metadata.agentId, taskId: entry.metadata.taskId }, target.currentContent,
        { restoredFromVersionId: versionId })
      // 对象准备期间外部编辑器仍可能写入；新的漂移需要重新确认，force 也只覆盖已保护的内容。
      const current = await this.disk(target.filePath)
      if (current.exists !== target.currentExists || current.content !== target.currentContent) {
        return { success: false, reason: 'working-tree-changed', currentContent: current.content,
          targetContent, baseContent: target.afterContent }
      }
      // 覆盖前最后一次漂移检查仍在版本仓库队列内；真正落盘的交由写车道锁内 CAS 复核，
      // 阻断「复核后、写入前」的外部保存被静默覆盖。
      await writeWorkspaceFile(
        this.cwd,
        target.filePath,
        targetContent,
        target.currentExists
          ? { expectedContent: target.currentContent }
          : { expectMissing: true },
      )
      try {
        const fileChange = await this.commitRecord(prepared)
        return { success: true, filePath: target.filePath, content: targetContent, fileChange }
      } catch (error) {
        this.initialized = false
        console.error('[version-repository] 文件已写入、回滚历史记录失败:', error)
        throw new Error(`${C().uiMessages.writeOkHistoryFailed}，请检查历史目录权限与磁盘空间`, { cause: error })
      }
    }).catch(error => {
      // 哨兵错误（文件已落盘、仅历史提交失败）透传不包装：写入车道的 startsWith 判定
      // 与调用方「部分成功」语义依赖消息前缀，加「回滚版本失败：」前缀会使其永不命中
      if (error instanceof Error && error.message.startsWith(C().uiMessages.writeOkHistoryFailed)) throw error
      throw new Error(`回滚版本失败：${describeError(error)}`, { cause: error })
    })
  }
}

// 应用窗口复用仓库元数据；关闭时释放缓存，磁盘历史继续保留。
// 登记表在轻量模块里（不连 isomorphic-git），关窗释放不需要加载整个仓库实现。
export { releaseVersionRepository } from './version-repository-registry.js'

export function getVersionRepository(cwd: string, novelId: string): VersionRepository {
  const existing = registeredVersionRepository<VersionRepository>(cwd, novelId)
  if (existing) return existing
  const repository = new VersionRepository(cwd, novelId)
  registerVersionRepository(cwd, novelId, repository)
  return repository
}
