// 导出/导入传输（zip 容器）：小说包与设置包的打包/解包/清单校验/安全防护单一实现。
// 无 Electron 依赖（appVersion、uiPreferences 由 IPC 层传入），可直接在真实临时文件系统上单测。
// 容器结构（两类包共用）：
//   inkmind-manifest.json          清单（transfer.manifestFile 真源，识别包类型/版本/元信息）
//   novel/**                       小说包：小说目录内容（相对小说根，排除 transfer.novelExcludeRelative）
//   workspace/.inkmind/**          设置包：仅安全白名单数据（UI/模型绑定等）
// 安全防线：包文件大小上限（stat 先查）、原始条目数上限、解压后总字节上限（zip 炸弹）、
// 条目路径守卫（拒绝绝对路径/盘符/冒号/..遍历/空段，落盘前做 realpath 包含性与链接复核）；符号链接导出一律跳过。
import { join, dirname, resolve, relative, sep } from 'node:path'
import { createWriteStream, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, mkdir, writeFile, rm, stat, lstat, realpath, rename } from 'node:fs/promises'
import { once } from 'node:events'
import { Zip, ZipDeflate, Unzip, UnzipInflate, strToU8, strFromU8 } from 'fflate'
import { C, compiledRegex } from '../../shared/app-config.js'
import { positiveInt } from '../../shared/number-guard.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { TransferKind, TransferManifest } from '../../shared/types/transfer.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { generateNovelDirId, validateNovelDisplayName } from './novel-ops.js'
import { pathContains } from './path-fence.js'
import { STATUS_SCHEMA_VERSION } from './status-store.js'

/** 包内顶层前缀（容器结构契约，与文件头注释一致）：真源 transfer.novelPrefix/workspacePrefix，惰性函数封装 */
function novelPrefix(): string { return C().transfer.novelPrefix }
function settingsInkmindPrefix(): string { return `${C().transfer.workspacePrefix}${INKMIND_DIR}/` }
function settingsInstructionsEntry(): string { return `${C().transfer.workspacePrefix}${C().paths.workspaceInstructionsFile}` }

/** 排除清单命中判定：与排除项全等，或位于排除目录之下（'/' 分隔的包内相对路径）。
 *  大小写不敏感：落盘目标是大小写不敏感文件系统（Win 主平台 / mac 同），包内大小写变体条目
 *  （LOCAL/auth.json、NOVELS.JSON）必须同命中排除项——否则设置导入会覆盖加密凭据/小说台账 */
export function isExcludedRelative(relPath: string, excludeList: readonly string[]): boolean {
  const lower = relPath.toLowerCase()
  return excludeList.some(item => {
    const excluded = item.toLowerCase()
    return lower === excluded || lower.startsWith(`${excluded}/`)
  })
}

/** 目录遍历收集（导出共用）：符号链接跳过留痕（zip 不保留链接语义，跟随会逃逸目录边界）、
 *  原子写临时文件（paths.atomicWriteTmpPrefix）跳过（保存瞬间的半截副本无归档价值）。
 *  另收集「叶子空目录」：目录本身可读且其下没有任何收入包的文件/子目录（空目录或被排除/临时条目清空），
 *  导出侧写显式目录条目以在导入后保留（非空目录由文件写入自动重建，不重复写条目） */
async function walkCollect(
  rawRootDir: string,
  isExcluded: (relPath: string) => boolean
): Promise<{ files: Array<{ rel: string; abs: string }>; emptyDirs: string[] }> {
  // 尾随分隔符归一：rootDir 以分隔符结尾时 join 出的子路径会多剥一位，包内条目名丢失层级前缀
  const rootDir = rawRootDir.replace(/[\\/]+$/, '')
  const files: Array<{ rel: string; abs: string }> = []
  const directories: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    const relDir = dir === rootDir ? '' : dir.slice(rootDir.length + 1).split(sep).join('/')
    if (relDir && isExcluded(relDir)) continue
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      // 遍历中目录被并发删除（自动保存/清理竞态）：跳过留痕，不中断整包导出
      console.warn('[transfer] 目录读取失败，已跳过:', dir, err)
      continue
    }
    // readdir 成功才登记目录：消失/被排除的目录不进入空目录推断（否则会把未知目录误作空目录归档）；
    // .inkmind 配置根不参与空目录归档（其下只有被排除的会话目录时不应凭空产出空配置目录）
    if (relDir && relDir !== INKMIND_DIR) directories.push(relDir)
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (isExcluded(rel)) continue
      if (entry.isSymbolicLink()) {
        console.warn('[transfer] 符号链接不参与导出，已跳过:', join(dir, entry.name))
        continue
      }
      if (entry.isDirectory()) {
        stack.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.startsWith(C().paths.atomicWriteTmpPrefix)) continue
      files.push({ rel, abs: join(dir, entry.name) })
    }
  }
  const emptyDirs = directories
    .filter(dir => !files.some(file => file.rel.startsWith(`${dir}/`))
      && !directories.some(other => other !== dir && other.startsWith(`${dir}/`)))
    .sort()
  return { files, emptyDirs }
}

/** 导出供单测直调（模块内管线自用，非外部 API 面）。 */
export function buildManifest(kind: TransferKind, appVersion: string, extra?: Partial<TransferManifest>): TransferManifest {
  return { app: C().transfer.manifestApp, kind, formatVersion: C().transfer.formatVersion, exportedAt: new Date().toISOString(), appVersion, ...extra }
}

/** 清单解析校验：JSON 损坏/异应用/异类型/高版本一律抛中文错误（渲染端 toast 直显） */
export function parseManifest(raw: string, expectedKind: TransferKind): TransferManifest {
  const kindLabel = expectedKind === 'novel' ? '小说' : '设置'
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`导出包清单损坏，不是有效的${kindLabel}导出包`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`导出包清单无效，不是有效的${kindLabel}导出包`)
  const manifest = parsed as TransferManifest
  if (manifest.app !== C().transfer.manifestApp) throw new Error('该文件不是墨灵导出包')
  if (manifest.kind !== expectedKind) {
    throw new Error(manifest.kind === 'novel' ? '该文件是小说导出包，请在小说列表页导入' : `该文件不是${kindLabel}导出包`)
  }
  if (!Number.isInteger(manifest.formatVersion) || manifest.formatVersion < 1) throw new Error('导出包清单无效')
  if (manifest.formatVersion > C().transfer.formatVersion) throw new Error('导出包版本过新，请先升级墨灵后再导入')
  return manifest
}

/** 流式写盘辅助：write 返回 false 时等待 drain（大目录导出不撑爆内存） */
async function writeWithDrain(stream: NodeJS.WritableStream, chunk: Uint8Array): Promise<void> {
  if (!stream.write(chunk)) await once(stream, 'drain')
}

interface ArchiveSource {
  /** 包内条目名（'/' 分隔相对路径） */
  name: string
  /** 磁盘文件（与 data 二选一） */
  abs?: string
  /** 内存数据（与 abs 二选一，清单条目用） */
  data?: Uint8Array
  /** 空目录条目：名称以 '/' 结尾且写零字节；不读磁盘 */
  directory?: boolean
}

/** 打包：清单恒为第一条目；逐文件读取-压缩-落盘（事件循环在文件间呼吸，不长时间阻塞主进程）。
 *  磁盘源（abs）经 stat 预检：单文件超 maxExportFileBytes 或累计超 maxArchiveFileBytes（导入侧
 *  同键上限——超限产物自身无法再导入）一律跳过并计入 skippedFiles，不中止导出。
 *  覆盖既有目标走「临时文件写完再替换」：createWriteStream(destPath) 打开即截断，中途失败
 *  会把用户选定的既有导出连同半截新包一起毁掉（旧导出没了、新的也没有）。临时文件与目标
 *  同目录（rename 同盘保证；Windows 上 rename 对已存在目标按替换语义执行） */
export async function createArchive(
  destPath: string,
  manifest: TransferManifest,
  sources: ArchiveSource[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ fileCount: number; totalBytes: number; skippedFiles: number }> {
  await mkdir(dirname(destPath), { recursive: true })
  const tmpPath = join(dirname(destPath), `${C().paths.atomicWriteTmpPrefix}${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const stream = createWriteStream(tmpPath)
  let streamError: Error | null = null
  stream.on('error', err => { streamError = err })
  let zipError: Error | null = null
  const pending: Uint8Array[] = []
  const zipper = new Zip((err, chunk) => {
    if (err) { zipError = err; return }
    pending.push(chunk)
  })
  let fileCount = 0
  let totalBytes = 0
  let skippedFiles = 0
  const flush = async (): Promise<void> => {
    while (pending.length > 0) await writeWithDrain(stream, pending.shift() as Uint8Array)
  }
  const pushEntry = async (name: string, data: Uint8Array): Promise<void> => {
    if (zipError) throw zipError
    if (streamError) throw streamError
    const entry = new ZipDeflate(name, { level: deflateLevel() })
    zipper.add(entry)
    entry.push(data, true)
    fileCount++
    totalBytes += data.byteLength
    await flush()
    // 让出事件循环：数百上千文件的大目录打包期间窗口消息循环不被独占
    await new Promise<void>(resume => setImmediate(resume))
  }
  // 大小上限预检（消费顺序 = 声明顺序，累计上限是确定性的）：逐源 stat 一次，超限/不可读跳过；
  // 读盘前判限（先判后读，超限文件不进内存）。清单字节计入累计基数（它是第一条目）。
  let cumulative = strToU8(JSON.stringify(manifest, null, 2)).byteLength
  const eligible: Array<{ source: ArchiveSource }> = []
  for (const source of sources) {
    if (source.directory === true || source.abs === undefined) {
      eligible.push({ source })
      continue
    }
    let info: import('node:fs').Stats
    try {
      info = await stat(source.abs)
    } catch (statError) {
      skippedFiles++
      console.warn(`[transfer] 导出跳过不可读文件：${source.name}`, statError)
      continue
    }
    if (info.size > C().transfer.maxExportFileBytes || cumulative + info.size > C().transfer.maxTotalUncompressedBytes) {
      skippedFiles++
      console.warn(`[transfer] 导出跳过超限文件 (${info.size} 字节)：${source.name}`)
      continue
    }
    cumulative += info.size
    eligible.push({ source })
  }
  const reads: Array<Promise<{ data: Uint8Array } | { error: unknown }>> = []
  try {
    await pushEntry(C().transfer.manifestFile, strToU8(JSON.stringify(manifest, null, 2)))
    // 读预取管线（transfer.exportReadAhead 有界并发 readFile）：读取与压缩/写盘重叠——
    // 12k 级版本历史小文件目录的导出墙钟时间由「逐文件串行读 + 压缩」降为「I/O 流水」；
    // 读取失败保持原语义（拒绝从消费点的 await 抛出，整体失败走下方清理路径）
    const readAhead = positiveInt(C().transfer.exportReadAhead) ?? 1
    let nextToRead = 0
    const scheduleNextRead = (): void => {
      if (nextToRead >= eligible.length) return
      const item = eligible[nextToRead]!
      nextToRead++
      const read = item.source.directory === true
        ? Promise.resolve(new Uint8Array(0))
        : item.source.abs === undefined
          ? Promise.resolve(item.source.data as Uint8Array)
          : readFile(item.source.abs).then(data => new Uint8Array(data))
      reads.push(read.then(data => ({ data }), error => ({ error })))
    }
    for (let i = 0; i < readAhead && nextToRead < eligible.length; i++) scheduleNextRead()
    for (const { source } of eligible) {
      const read = await reads.shift()!
      if ('error' in read) throw read.error
      scheduleNextRead()
      const entryName = source.directory === true && !source.name.endsWith('/') ? `${source.name}/` : source.name
      await pushEntry(entryName, read.data)
      onProgress?.(fileCount, eligible.length + 1)
    }
    zipper.end()
    await flush()
    if (zipError) throw zipError
    if (streamError) throw streamError
    stream.end()
    await once(stream, 'finish')
    // 完整包落盘成功才替换目标：失败路径目标文件原样保留
    await rename(tmpPath, destPath)
  } catch (err) {
    await Promise.allSettled(reads)
    stream.destroy()
    // 半截包无保留价值且会误导下次导入：先等句柄真正释放再清理——destroy 是异步关闭，
    // Windows 上句柄未释放时 rm 报 EBUSY/EPERM，被吞掉后半截 zip 残留磁盘（与清理意图相反）。
    // close(cb) 在句柄关闭后回调（已关闭则下一 tick 回调），不会像 once('close') 那样漏掉已发生的事件。
    // 清理只针对临时文件（目标未被触碰），失败至少留痕，不掩盖原始错误
    await new Promise<void>(resolve => stream.close(() => resolve()))
    await rm(tmpPath, { force: true }).catch((cleanupErr: unknown) => {
      console.warn(`[transfer] 半截导出包清理失败（需人工删除）：${tmpPath}`, cleanupErr)
    })
    throw err
  }
  return { fileCount, totalBytes, skippedFiles }
}

/** 条目名守卫：归一反斜杠后拒绝空名/绝对路径/盘符/'..' 与 '.' 段/空段/\0/Windows 保留设备名（zip-slip 主防线） */
export function assertSafeEntryName(name: string): string {
  if (!name || name.includes('\0')) throw new Error('导出包条目名无效')
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new Error('导出包含绝对路径条目，已拒绝导入')
  const segments = normalized.split('/')
  // 目录条目（结尾 '/'）由落盘侧 mkdir 递归补齐，此处按空段统一拒绝
  for (const segment of segments) {
    if (!segment || segment === '..' || segment === '.') {
      throw new Error('导出包含路径遍历条目，已拒绝导入')
    }
    // 任意路径段内冒号都可能形成 Windows 盘符语义或 NTFS 备用数据流（如 auth.json::$DATA）。
    if (segment.includes(':')) {
      throw new Error('导出包含 Windows 路径/备用数据流条目，已拒绝导入')
    }
    // 段尾空格/点号拒绝（'.. ' 与 '..'、'evil.' 与 'evil' 在 Win32 规范化下等价）：
    // 守卫与 writeEntryFile 的 resolve 复核都是纯词法判定，不做该归一——放行与 fail-closed 定位相悖
    //（与下方保留设备名检查同口径）
    if (segment !== segment.replace(/[ .]+$/, '')) {
      throw new Error('导出包含尾随空格/点号的路径段，已拒绝导入')
    }
    // 段级 Windows 保留设备名拒绝（首个 '.' 前的基名判定，覆盖 CON.txt 形态；大小写不敏感、扩展名无关）。
    // 伪造包 novel/CON 穿过守卫会写向 Windows 设备，导入侧 fail-closed 一律拒绝
    if (C().validation.windowsReservedNames.includes(segment.split('.')[0].toUpperCase())) {
      throw new Error('导出包含 Windows 保留设备名条目，已拒绝导入')
    }
  }
  return normalized
}

interface ReadArchiveResult {
  manifest: TransferManifest
  /** 内容条目（清单已剔除；键为守卫归一后的包内路径） */
  entries: Map<string, Uint8Array>
  /** 显式目录条目（以 '/' 结尾的 zip 目录条目；键为去掉尾斜杠后的归一包内路径） */
  directories: string[]
}

/** 条目名解析：目录条目（结尾 '/'）剥掉尾斜杠后走同一安全守卫；只允许单个尾斜杠（'a//' 仍按空段拒绝） */
function parseArchiveEntryName(rawName: string): { name: string; directory: boolean } {
  const normalized = rawName.replace(/\\/g, '/')
  const directory = normalized.endsWith('/')
  const candidate = directory ? normalized.slice(0, -1) : normalized
  if (directory && !candidate) throw new Error('导出包含路径遍历条目，已拒绝导入')
  return { name: assertSafeEntryName(candidate), directory }
}

/** 包内条目名台账（大小写不敏感）：同名重复与「同名路径既是文件又是目录」都在解压前拒绝。
 *  Windows/macOS 文件系统大小写不敏感——`novel/A.txt` 与 `novel/a.txt` 落盘是同一个路径，
 *  后写者静默覆盖前者，包内容与导入结果分叉；文件与目录同名则让解包在中途以 EISDIR/ENOTDIR
 *  失败。两者都是包内容问题，按词法判定 fail-closed，错误直接指回包而不是落盘期的系统错误。 */
class EntryNameLedger {
  private readonly entries = new Set<string>()
  private readonly fileKeys = new Set<string>()
  private readonly dirKeys = new Set<string>()

  /** 登记成功返回 null；冲突返回中文原因（冲突时不登记任何键） */
  register(name: string, isDirectory: boolean): string | null {
    const key = name.toLowerCase()
    if (isDirectory) {
      if (this.fileKeys.has(key)) return '导出包含文件与目录同名冲突的条目，已拒绝导入'
    } else if (this.dirKeys.has(key)) {
      return '导出包含文件与目录同名冲突的条目，已拒绝导入'
    }
    if (this.entries.has(key)) return '导出包含重复条目，已拒绝导入'
    const segments = key.split('/')
    const ancestors: string[] = []
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join('/')
      if (this.fileKeys.has(ancestor)) return '导出包含文件与目录同名冲突的条目，已拒绝导入'
      ancestors.push(ancestor)
    }
    for (const ancestor of ancestors) this.dirKeys.add(ancestor)
    if (isDirectory) this.dirKeys.add(key)
    else this.fileKeys.add(key)
    this.entries.add(key)
    return null
  }
}

/** 读包两遍扫描：第一遍只解压清单（校验包身份），第二遍在限额内收集内容条目。
 *  fflate 流式 Unzip 的 onfile 在 originalSize（中央目录权威值）已知后、解压开始前回调，
 *  超限条目直接不 start()——zip 炸弹在 inflate 之前被拦截 */
export async function readArchive(zipPath: string, expectedKind: TransferKind): Promise<ReadArchiveResult> {
  const transfer = C().transfer
  const info = await stat(zipPath)
  if (!info.isFile()) throw new Error('导出包不是有效文件')
  if (info.size > transfer.maxArchiveFileBytes) throw new Error('导出包超过大小上限，无法导入')
  const buf = new Uint8Array(await readFile(zipPath))

  // 第一遍：仅清单（对象承载：闭包内赋值不被 TS 控制流窄化为 never）
  const manifestHolder: { raw: string | null; seen: boolean } = { raw: null, seen: false }
  const first = new Unzip()
  first.register(UnzipInflate)
  const firstError: { value: Error | null } = { value: null }
  const ledger = new EntryNameLedger()
  let firstEntryCount = 0
  first.onfile = file => {
    if (firstError.value) return
    // 计数按 zip 原始 onfile 条目，不按 Map 唯一键；重复条目在第一遍即拒绝。
    firstEntryCount += 1
    if (firstEntryCount > transfer.maxEntries) {
      firstError.value = new Error('导出包条目数超过上限，已拒绝导入')
      return
    }
    let normalizedName: string
    let isDirectory: boolean
    try {
      const parsed = parseArchiveEntryName(file.name)
      normalizedName = parsed.name
      isDirectory = parsed.directory
    } catch (err) {
      firstError.value = err as Error
      return
    }
    if (normalizedName === transfer.manifestFile && manifestHolder.seen) {
      firstError.value = new Error('导出包含重复清单条目，已拒绝导入')
      return
    }
    const conflict = ledger.register(normalizedName, isDirectory)
    if (conflict !== null) {
      firstError.value = new Error(conflict)
      return
    }
    // 非清单条目本遍不 start()（省内存）；清单唯一性已由上面的 seen 判定裁决
    if (normalizedName !== transfer.manifestFile) return
    manifestHolder.seen = true
    // 清单体积上限（zip 炸弹防线：高压缩比巨型 manifest 在 inflate 阶段耗尽内存；
    // 第二遍的 maxTotalUncompressedBytes 只覆盖内容条目，不覆盖本遍）
    if (typeof file.originalSize === 'number' && file.originalSize > transfer.maxManifestBytes) {
      firstError.value = new Error('导出包清单超过大小上限，已拒绝导入')
      return
    }
    const chunks: Uint8Array[] = []
    let manifestBytes = 0
    file.ondata = (err, data, final) => {
      if (err) { firstError.value = firstError.value ?? (err instanceof Error ? err : new Error(String(err))); return }
      if (firstError.value) return
      manifestBytes += data.byteLength
      // 流式包无中央目录尺寸（originalSize=0）：解压侧按实际字节累计兜底
      if (manifestBytes > transfer.maxManifestBytes) {
        firstError.value = new Error('导出包清单超过大小上限，已拒绝导入')
        return
      }
      chunks.push(data)
      if (final) manifestHolder.raw = strFromU8(concatChunks(chunks))
    }
    file.start()
  }
  try {
    first.push(buf, true)
  } catch (err) {
    throw new Error(`导出包无法解析：${(err as Error).message}`, { cause: err })
  }
  if (firstError.value) throw new Error(`导出包无法解析：${firstError.value.message}`, { cause: firstError.value })
  if (manifestHolder.raw === null) throw new Error('导出包缺少清单文件，不是墨灵导出包')
  const manifest = parseManifest(manifestHolder.raw, expectedKind)

  // 第二遍：内容条目（限额校验先于解压）
  // 条目名与条目数上限已由第一遍在同一字节缓冲上逐条裁决（两遍 onfile 序列同源，
  // 第一遍已 fail-closed 的重复名/超限包不会走到这里），本遍只做解压体积闸门。
  const entries = new Map<string, Uint8Array>()
  const directories: string[] = []
  let totalUncompressed = 0
  let guardError: Error | null = null
  const second = new Unzip()
  second.register(UnzipInflate)
  second.onfile = file => {
    if (guardError) return
    const { name, directory } = parseArchiveEntryName(file.name)
    if (name === transfer.manifestFile && !directory) return
    // originalSize 为中央目录声明值：流式包（无中央目录尺寸）时为 0，解压侧按实际字节再累计兜底
    if (typeof file.originalSize === 'number' && totalUncompressed + file.originalSize > transfer.maxTotalUncompressedBytes) {
      guardError = new Error('导出包解压后体积超过上限，已拒绝导入')
      return
    }
    const chunks: Uint8Array[] = []
    file.ondata = (err, data, final) => {
      if (err) { guardError = guardError ?? (err instanceof Error ? err : new Error(String(err))); return }
      totalUncompressed += data.byteLength
      if (totalUncompressed > transfer.maxTotalUncompressedBytes) {
        guardError = guardError ?? new Error('导出包解压后体积超过上限，已拒绝导入')
        return
      }
      chunks.push(data)
      if (final && !guardError) {
        if (directory) directories.push(name)
        else entries.set(name, concatChunks(chunks))
      }
    }
    file.start()
  }
  try {
    second.push(buf, true)
  } catch (err) {
    throw new Error(`导出包无法解析：${(err as Error).message}`, { cause: err })
  }
  if (guardError) throw guardError
  return { manifest, entries, directories }
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/** deflate 级别（transfer.deflateLevel 真源）：配置值钳制进 fflate 的 0-9 字面量联合 */
function deflateLevel(): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 {
  const level = Math.round(C().transfer.deflateLevel)
  return (Math.min(9, Math.max(0, level)) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9)
}

/** 逐段检查落盘路径的链接/junction，并对已存在部分做 realpath 包含性复核。 */
async function assertNoLinkBelowRoot(root: string, target: string): Promise<void> {
  const rootResolved = resolve(root)
  const rootInfo = await lstat(rootResolved)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('导出包目标目录包含链接或非目录，已拒绝导入')
  }
  const rootReal = await realpath(rootResolved)
  const rel = relative(rootResolved, resolve(target))
  let current = rootResolved
  for (const segment of rel.split(/[\\/]/).filter(Boolean)) {
    current = join(current, segment)
    try {
      const info = await lstat(current)
      // lstat 捕获 POSIX symlink 与 Windows junction；同时用 realpath 捕获其它 reparse/替换形态。
      const real = await realpath(current)
      if (info.isSymbolicLink() || !pathContains(rootReal, real)) {
        throw new Error('导出包条目路径包含链接，已拒绝导入')
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
  }
}

/** 条目落盘（zip-slip 第二防线）：链接/junction 逐段拒绝 + 落盘前二次 realpath 复核 + 目标身份复核。
 *  条目名的词法边界由 assertSafeEntryName 单一裁决（'..'/绝对路径/盘符/空段/尾随点空格/
 *  保留设备名/备用数据流一律拒绝），故 relPath 恒为目标根内的相对路径，resolve 后不可能越界。 */
async function writeEntryFile(destRoot: string, relPath: string, data: Uint8Array): Promise<void> {
  const root = resolve(destRoot)
  const target = resolve(root, relPath.split('/').join(sep))
  await mkdir(root, { recursive: true })
  await assertNoLinkBelowRoot(root, target)
  await mkdir(dirname(target), { recursive: true })
  // mkdir 可能与外部替换竞态，落盘前再次逐段复核。
  await assertNoLinkBelowRoot(root, target)
  // 小说导入目标根是本次新建的空目录、条目名已在 readArchive 去重并校验
  // 「同名路径不能既是文件又是目录」，因此不存在需要在此复核的既有目标身份。
  const parentReal = await realpath(dirname(target))
  const rootReal = await realpath(root)
  if (!pathContains(rootReal, parentReal)) {
    throw new Error('导出包条目父目录包含链接，已拒绝导入')
  }
  await writeFile(target, data)
}

/** 空目录条目落盘：递归建目录并复核整条路径无链接（与 writeEntryFile 同防线） */
async function writeEntryDirectory(destRoot: string, relPath: string): Promise<void> {
  const root = resolve(destRoot)
  const target = resolve(root, relPath.split('/').join(sep))
  await mkdir(root, { recursive: true })
  await assertNoLinkBelowRoot(root, target)
  await mkdir(target, { recursive: true })
  await assertNoLinkBelowRoot(root, target)
}

/**
 * 设置包原子导入：先逐条校验并写同目录临时文件，全部成功后再 rename 提交；
 * 提交中任一失败按备份回滚已覆盖的旧文件（旧文件不存在则删除新文件）。
 * 这样不会出现「前半包已覆盖、后半包失败」的半套设置。
 */
async function writeSettingsEntriesAtomically(
  destRoot: string,
  entries: ReadonlyArray<{ rel: string; data: Uint8Array }>,
): Promise<void> {
  const root = resolve(destRoot)
  const staged: Array<{ target: string; temp: string; previous: Buffer | null; committed: boolean }> = []
  try {
    for (const item of entries) {
      const target = resolve(root, item.rel.split('/').join(sep))
      await mkdir(root, { recursive: true })
      await assertNoLinkBelowRoot(root, target)
      await mkdir(dirname(target), { recursive: true })
      await assertNoLinkBelowRoot(root, target)
      let previous: Buffer | null = null
      try {
        const info = await lstat(target)
        if (info.isSymbolicLink() || !info.isFile()) throw new Error('导出包条目目标是链接或非普通文件，已拒绝导入')
        previous = await readFile(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const parentReal = await realpath(dirname(target))
      if (!pathContains(await realpath(root), parentReal)) throw new Error('设置导入目标父目录包含链接，已拒绝导入')
      const temp = `${target}${C().paths.atomicWriteTmpPrefix}${randomUUID()}`
      // 先登记再写：writeFile 中途失败（如磁盘写满）留下半截临时文件时也能被下方回滚清理
      staged.push({ target, temp, previous, committed: false })
      await writeFile(temp, item.data, { flag: 'wx' })
    }
    for (const entry of staged) {
      await rename(entry.temp, entry.target)
      entry.committed = true
    }
  } catch (error) {
    // 回滚：已提交的恢复旧内容（不存在则删除），未提交的删临时文件；回滚失败如实留痕
    for (const entry of staged.reverse()) {
      try {
        if (entry.committed) {
          if (entry.previous === null) await rm(entry.target, { force: true })
          else await writeFile(entry.target, entry.previous)
        } else {
          await rm(entry.temp, { force: true })
        }
      } catch (rollbackError) {
        console.error('[transfer] 设置导入回滚失败，请检查目标文件:', entry.target, rollbackError)
      }
    }
    throw error
  }
}

// ── 小说包 ──────────────────────────────────────────────────────────────

/** 小说导出：整目录打包（含 .inkmind 版本历史/聊天历史，排除 transfer.novelExcludeRelative）；
 *  空目录写显式目录条目、清单携带作品类型（导入后原样还原） */
export async function exportNovelArchive(
  novelPath: string,
  destPath: string,
  novel: { name: string; createdAt: string | null; author?: string; kind?: WorkKind },
  appVersion: string,
  onProgress?: (done: number, total: number) => void
): Promise<{ fileCount: number; totalBytes: number; skippedFiles: number }> {
  const excludeList = C().transfer.novelExcludeRelative
  const { files, emptyDirs } = await walkCollect(novelPath, rel => isExcludedRelative(rel, excludeList))
  const manifest = buildManifest('novel', appVersion, {
    novel: {
      name: novel.name,
      createdAt: novel.createdAt,
      ...(novel.author ? { author: novel.author } : {}),
      ...(novel.kind ? { kind: novel.kind } : {}),
    },
  })
  const sources: ArchiveSource[] = [
    ...files.map(file => ({ name: `${novelPrefix()}${file.rel}`, abs: file.abs })),
    ...emptyDirs.map(rel => ({ name: `${novelPrefix()}${rel}/`, directory: true })),
  ]
  console.log(`[transfer] 小说导出开始 novel=${novel.name} 文件数=${files.length} 空目录=${emptyDirs.length} 目标=${destPath}`)
  const result = await createArchive(destPath, manifest, sources, onProgress)
  console.log(`[transfer] 小说导出完成 novel=${novel.name} 条目=${result.fileCount} 原始字节=${result.totalBytes}`)
  return result
}

/** 导出包文件名消毒（书名 → 合法文件名）：剥非法字符/控制字符，修剪首尾空白与点号
 *（Windows 文件名规则）；空/纯非法或命中 Windows 保留设备名回退 fallback（随机目录 ID，恒非空）。
 *  正则源真源 transfer.fileNameSanitize，保留名名单真源 validation.windowsReservedNames */
export function sanitizeFileName(rawName: string, fallback: string): string {
  const { illegalChars, trimEdge } = C().transfer.fileNameSanitize
  const cleaned = rawName.replace(compiledRegex(illegalChars), '').replace(compiledRegex(trimEdge), '')
  if (!cleaned) return fallback
  // 保留设备名（CON/NUL/COM1…）与扩展名无关：CON.zip 仍被 Windows 解析为设备名。
  // 名单真源 validation.windowsReservedNames（assertSafeEntryName 同键），命中即回退随机目录 ID
  if (C().validation.windowsReservedNames.includes(cleaned.split('.')[0].toUpperCase())) return fallback
  return cleaned
}

/** 导入展示名：manifest 名称经展示名规则校验（trim/长度/\0；允许重名），非法/空白回退缺省名 */
export function resolveImportBaseName(rawName: unknown): string {
  const fallback = C().transfer.importDefaultNovelName
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback
  try {
    return validateNovelDisplayName(rawName)
  } catch {
    return fallback
  }
}

/** 小说导入：校验清单 → 目录名=新随机 ID（书号解耦：与展示名无关，同名书并存互不冲突）→
 *  落盘（失败整体清理）→ 返回待注册的小说信息。
 *  记录注册由调用方（IPC 层）经 novel-ops upsertNovelRecord 完成，保持记录写入锁的单一入口 */
export async function importNovelArchive(
  archivePath: string,
  workspaceRoot: string
): Promise<{ novelDir: string; id: string; name: string; renamedFrom: string | null; manifest: TransferManifest }> {
  const { manifest, entries, directories } = await readArchive(archivePath, 'novel')
  const rawName = manifest.novel?.name
  const name = resolveImportBaseName(rawName)
  // renamedFrom 仅在非法名回退缺省名时非 null（展示名与 manifest 原值可辨时留痕）
  const renamedFrom = typeof rawName === 'string' && rawName.trim() && rawName.trim() !== name ? rawName.trim() : null
  const id = generateNovelDirId(workspaceRoot)
  const novelDir = join(workspaceRoot, id)
  console.log(`[transfer] 小说导入开始 包=${archivePath} 目标目录=${novelDir} 展示名=${name} 条目数=${entries.size + directories.length}`)
  // existsSync→mkdir 之间存在 TOCTOU 窗口：外部并发建同名随机目录时 mkdir（非 recursive）抛 EEXIST。
  // 此时目录非本次导入创建，catch 的 rm 会把既有目录整体删除（数据丢失）——EEXIST 直接报错不清理。
  let createdHere = false
  try {
    await mkdir(novelDir)
    createdHere = true
    const prefixRoot = novelPrefix().replace(/\/$/, '')
    for (const dirName of directories) {
      if (dirName === prefixRoot) continue
      if (!dirName.startsWith(novelPrefix())) throw new Error('导出包结构无效：存在小说目录之外的条目')
      await writeEntryDirectory(novelDir, dirName.slice(novelPrefix().length))
    }
    let contentCount = 0
    for (const [entryName, data] of entries) {
      if (!entryName.startsWith(novelPrefix())) throw new Error('导出包结构无效：存在小说目录之外的条目')
      await writeEntryFile(novelDir, entryName.slice(novelPrefix().length), data)
      contentCount++
    }
    // 手工重打包/旧版包缺失应用私有状态时补齐最小结构（与 createNovel 初始形态一致）
    if (!existsSync(join(novelDir, INKMIND_DIR, C().paths.novelStatusFile))) {
      await mkdir(join(novelDir, INKMIND_DIR), { recursive: true })
      await writeFile(join(novelDir, INKMIND_DIR, C().paths.novelStatusFile), JSON.stringify({ schemaVersion: STATUS_SCHEMA_VERSION, files: {}, directories: {} }, null, 2), 'utf-8')
    }
    console.log(`[transfer] 小说导入完成 id=${id} 展示名=${name} 写入文件数=${contentCount}`)
  } catch (err) {
    // 半截目录由本次 mkdir 创建才有清理价值：createdHere 为 true 时 mkdir 未抛错，
    // 且后续步骤（递归 mkdir / writeFile）均不抛 EEXIST，故无需再排除 EEXIST
    if (createdHere) {
      await rm(novelDir, { recursive: true, force: true }).catch(() => undefined)
    }
    throw err
  }
  return { novelDir, id, name, renamedFrom, manifest }
}

// ── 设置包 ──────────────────────────────────────────────────────────────

/** 设置包文件名判定集（禁入 + 安全）：按 C() 引用缓存——工作空间迁移会 reloadAppConstants
 *  换新快照，引用变化即重建，避免缓存把旧路径沿用下去；同一快照内不再逐条目重建 Set */
let settingsNameCache: { config: unknown; forbidden: Set<string>; safe: Set<string> } | null = null

function settingsNameSets(): { forbidden: Set<string>; safe: Set<string> } {
  const config = C()
  if (settingsNameCache?.config === config) return settingsNameCache
  const normalize = (item: string): string => item.replace(/\\/g, '/').toLowerCase()
  const forbidden = new Set([
    config.paths.settingsFile,
    config.paths.modelsFile,
    config.paths.agentPresetsFile,
    config.paths.customAgentsFile,
    config.paths.toolBindingsFile,
    config.paths.skillBindingsFile,
    config.paths.directoryMappingFile,
    config.paths.scopeMatrixFile,
  ].map(normalize))
  // 白名单配置本身来自可覆盖常量；再用 paths 段的明确安全文件名收口，避免工作空间覆盖
  // transfer 白名单后把 settings.yaml、端点、代理提示词或权限文件重新放行。
  const safe = new Set([
    config.paths.modelBindingsFile,
    config.paths.selectionActionsFile,
    config.paths.agentSuggestionsFile,
    config.paths.fontSizesFile,
  ].map(normalize))
  settingsNameCache = { config, forbidden, safe }
  return settingsNameCache
}

function isAllowedSettingsRelative(relPath: string, allowed: readonly string[]): boolean {
  const normalized = relPath.replace(/\\/g, '/').toLowerCase()
  const { forbidden, safe } = settingsNameSets()
  if (forbidden.has(normalized)) return false
  return safe.has(normalized) && allowed.some(item => item.replace(/\\/g, '/').toLowerCase() === normalized)
}

function isSafeSettingsJson(relPath: string, data: Uint8Array): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(strFromU8(data))
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (relPath.replace(/\\/g, '/').toLowerCase() !== C().paths.modelBindingsFile.toLowerCase()) return true
  // 模型绑定表写侧按严格结构读取：合法 JSON 但形状错误的文件不得导入，
  // 否则后续 BINDING_SAVE 严格读取拒绝覆盖，用户被锁死在坏文件上。
  const record = parsed as Record<string, unknown>
  if (record.defaultModelId !== undefined && record.defaultModelId !== null && typeof record.defaultModelId !== 'string') return false
  if (record.bindings !== undefined) {
    if (!Array.isArray(record.bindings)) return false
    if (record.bindings.some(binding => !binding || typeof binding !== 'object' || Array.isArray(binding))) return false
  }
  return true
}

/** 设置导出：只收集 transfer.settingsExportAllowedRelative 白名单内的安全数据。
 *  根 AGENTS.md、settings.yaml、模型端点、权限矩阵、技能与提示词均不进入归档。
 */
export async function exportSettingsArchive(
  workspaceRoot: string,
  destPath: string,
  uiPreferences: { themeVariant?: string; themePalette?: string },
  appVersion: string
): Promise<{ fileCount: number; totalBytes: number; skippedFiles: number }> {
  const inkmindDir = join(workspaceRoot, INKMIND_DIR)
  const excludeList = C().transfer.settingsExcludeRelative
  const allowedList = C().transfer.settingsExportAllowedRelative
  const sources: ArchiveSource[] = []
  if (existsSync(inkmindDir)) {
    const { files } = await walkCollect(inkmindDir, rel => (
      isExcludedRelative(rel, excludeList) || !isAllowedSettingsRelative(rel, allowedList)
    ))
    for (const file of files) sources.push({ name: `${settingsInkmindPrefix()}${file.rel}`, abs: file.abs })
  }
  const manifest = buildManifest('settings', appVersion, { uiPreferences })
  console.log(`[transfer] 设置导出开始 工作空间=${workspaceRoot} 文件数=${sources.length} 白名单=${allowedList.length} 目标=${destPath}`)
  const result = await createArchive(destPath, manifest, sources)
  console.log(`[transfer] 设置导出完成 条目=${result.fileCount} 原始字节=${result.totalBytes}`)
  return result
}

interface SettingsImportResult {
  /** 实际写入的安全数据文件数 */
  fileCount: number
  /** 导入永不写 constants.json；保留字段用于明确调用方无需重载协议常量。 */
  wroteConstants: false
  /** 因排除/安全白名单/JSON 校验跳过的条目总数 */
  skippedCount: number
  /** 含端点、执行能力、授权内容或未知设置条目的跳过数 */
  skippedUnsafeCount: number
  /** 命中凭据/种子/小说记录排除清单的跳过数 */
  skippedExcludedCount: number
  /** 实际写入的相对路径（.inkmind 下，'/' 分隔）：调用方据此判断哪些域需要导入后清洗/重载 */
  writtenRelPaths: string[]
  uiPreferences?: { themeVariant?: string; themePalette?: string }
}

/** 设置导入：先全量分类，再只写安全白名单数据。
 *  AGENTS.md、settings.yaml、skills、权限矩阵、提示词、模型端点与未知条目均不写入运行环境。
 */
export async function importSettingsArchive(archivePath: string, workspaceRoot: string): Promise<SettingsImportResult> {
  const { manifest, entries } = await readArchive(archivePath, 'settings')
  const inkmindDir = join(workspaceRoot, INKMIND_DIR)
  const excludeList = C().transfer.settingsExcludeRelative
  const allowedList = C().transfer.settingsImportAllowedRelative
  const instructionsEntry = settingsInstructionsEntry()
  console.log(`[transfer] 设置导入开始 包=${archivePath} 目标工作空间=${workspaceRoot} 条目数=${entries.size}`)
  const pending: Array<{ rel: string; data: Uint8Array }> = []
  let skippedUnsafeCount = 0
  let skippedExcludedCount = 0

  // 写盘前整体分类：循环内边写边校验会让中途抛错时先前条目已覆盖用户文件且无回滚。
  for (const [entryName, data] of entries) {
    if (entryName === instructionsEntry) {
      skippedUnsafeCount += 1
      continue
    }
    if (!entryName.startsWith(settingsInkmindPrefix())) {
      throw new Error('导出包结构无效：存在设置范围之外的条目')
    }
    const rel = entryName.slice(settingsInkmindPrefix().length)
    if (isExcludedRelative(rel, excludeList)) {
      skippedExcludedCount += 1
      continue
    }
    if (!isAllowedSettingsRelative(rel, allowedList) || !isSafeSettingsJson(rel, data)) {
      skippedUnsafeCount += 1
      continue
    }
    pending.push({ rel, data })
  }

  await writeSettingsEntriesAtomically(inkmindDir, pending)
  const skippedCount = skippedUnsafeCount + skippedExcludedCount
  console.log(`[transfer] 设置导入完成 写入文件数=${pending.length} 跳过=${skippedCount} 不安全=${skippedUnsafeCount} 排除=${skippedExcludedCount}`)
  return {
    fileCount: pending.length,
    wroteConstants: false,
    skippedCount,
    skippedUnsafeCount,
    skippedExcludedCount,
    writtenRelPaths: pending.map(item => item.rel),
    uiPreferences: manifest.uiPreferences,
  }
}
