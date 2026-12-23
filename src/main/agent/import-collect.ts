// 导入置备层（单一真源）：外部源 → 原件/（逐字节全量镜像）+ 文本/（规范化 UTF-8 投影）+ 清单.json + 编码与转换报告.md。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 三条硬不变式：
//   ① 原件/ 全量镜像：外部选中的每个文件都逐字节复制进来，保留来源目录结构（支持任意目录形态）；
//   ② 文本/ 是模型与搬运的唯一读取面（编码归一 + docx/epub 解包），原件永不被改写；
//   ③ 同内容副本按 sha256 标注（不同格式的同一份稿不重复进入模型裁决，也不重复导入）。

import { constants as fsConstants, createReadStream, type Dirent } from 'node:fs'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import { C } from '../../shared/app-config.js'
import { isSafePathSegment } from '../../shared/rel-path.js'
import { detectAndDecode } from '../../shared/import-encoding.js'
import { countLines } from '../../shared/import-text.js'
import { convertContainer, detectContainerKind, type ContainerKind } from './import-container.js'
import { writeLog } from '../logger.js'
import { sha256Hex } from '../fs/content-hash.js'
import { toPosixPath as toPosix } from '../fs/posix-path.js'

import { describeError } from '../../shared/error-text.js'
import { replacePlaceholder } from '../../shared/text-template.js'
type FidelityLevel = 'L1' | 'L2' | 'archive'

/** 流式 sha256：超大原件不整份读入内存（分块喂 hasher） */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

interface ManifestEntry {
  /** 相对来源根的 posix 路径（文件源=文件名；目录源=相对该目录根的路径） */
  sourcePath: string
  /** 来源根目录名（原件/ 与 文本/ 下的首段，多源不撞名） */
  sourceRoot: string
  /** 原件/ 下的相对 posix 路径（与来源目录结构同构） */
  originalPath: string
  /** 文本/ 下的相对 posix 路径，无则 null */
  textPath: string | null
  bytes: number
  sha256: string
  encoding: string | null
  converted: ContainerKind | null
  textSha256: string | null
  lineCount: number
  fidelity: FidelityLevel
  /** 编码是否已证明字节级可逆 */
  provablyLossless: boolean
  /** 同内容副本：指向主条目的 sourcePath（null = 主条目） */
  duplicateOf: string | null
}

interface CollectSkipped {
  sourcePath: string
  reason: string
}

export interface ImportManifest {
  version: number
  novelDirName: string
  entries: ManifestEntry[]
  skipped: CollectSkipped[]
  rejected: CollectSkipped[]
}

interface CollectOutcome {
  manifest: ImportManifest
  /** 置备目录（小说相对 posix） */
  sourceDirRel: string
  /** 有可读文本的条目（供章节候选表消费） */
  texts: CollectedText[]
  /** 主条目数（同内容副本已剔除） */
  usableTextCount: number
}

/** 可读文本条目（文本投影的读侧视图；章节候选表与搬运的唯一读取面） */
export interface CollectedText {
  /** 文本投影相对路径（小说相对 posix，搬运计划的 source 取值域） */
  relPath: string
  /** 外部源相对路径 */
  sourcePath: string
  /** 来源根目录名 */
  sourceRoot: string
  text: string
  encoding: string
  lineCount: number
}

/**
 * 展开目录源为文件清单（递归、深度上限、符号链接拒绝）。
 * 文件总数是**跨源共享**的全局预算（budget.remaining）：单目录展开不会各自重置上限，
 * 触顶即停不再逐文件登记（只给首个溢出条目一条 count_exceed），防止多源导入把总量放大到 N 倍。
 */
async function expandSource(
  root: string,
  maxDepth: number,
  budget: { remaining: number },
): Promise<{ files: string[]; skipped: CollectSkipped[] }> {
  const files: string[] = []
  const skipped: CollectSkipped[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) {
      skipped.push({ sourcePath: toPosix(relative(root, dir) || '.'), reason: 'depth_exceed' })
      return
    }
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // ENOENT 是并发删除（与 directory-guide 同口径静默）；其余失败（权限/句柄/非目录）
      // 不能伪装成空目录：登记 unreadable，报告与清单里能看到这部分来源没被收编
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        skipped.push({ sourcePath: toPosix(relative(root, dir) || '.'), reason: 'unreadable' })
      }
      return
    }
    for (const entry of entries) {
      if (budget.remaining <= 0) {
        skipped.push({ sourcePath: toPosix(relative(root, join(dir, entry.name))), reason: 'count_exceed' })
        return
      }
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        skipped.push({ sourcePath: toPosix(relative(root, full)), reason: 'link_rejected' })
        continue
      }
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      files.push(full)
      budget.remaining -= 1
    }
  }
  await walk(root, 0)
  return { files, skipped }
}

/**
 * 来源 → 落盘前缀：目录源以其目录名为首段（保留来源目录结构，支持任意目录形态），
 * 文件源不加前缀（单文件稿直接落在 原件/ 与 文本/ 根下，不套一层同名壳）。
 * 多源撞名在各自的名字位派生 -2（同名文件源、同名目录源各自独立计数）。
 */
class SourceLayout {
  private readonly usedDirs = new Set<string>()
  private readonly usedFiles = new Set<string>()

  /** 目录源：返回首段目录名（basename 可能是 `..`/`:` 等非法段：`C:\x\sub\..` 上溯到 `C:\x`，
   *  直接拼进 原件/文本 相对路径会逃出目标目录，故不合法时回退固定名） */
  dirPrefix(source: string): string {
    const name = basename(source)
    const raw = isSafePathSegment(name) ? name : 'source'
    let candidate = raw
    let suffix = 2
    while (this.usedDirs.has(candidate.toLowerCase())) {
      candidate = `${raw}-${suffix}`
      suffix += 1
    }
    this.usedDirs.add(candidate.toLowerCase())
    return candidate
  }

  /** 文件源：返回可直接落盘的文件名（撞名派生 -2，派生位落在扩展名之前） */
  fileName(name: string): string {
    const ext = extname(name)
    const raw = ext.length > 0 ? name.slice(0, name.length - ext.length) : name
    let candidate = name
    let suffix = 2
    while (this.usedFiles.has(candidate.toLowerCase())) {
      candidate = `${raw}-${suffix}${ext}`
      suffix += 1
    }
    this.usedFiles.add(candidate.toLowerCase())
    return candidate
  }
}

/**
 * 二进制判定：解码结果含 NUL，或「可打印非空白字符占比」低于下限 → 判为二进制。
 * latin1 回退对任何字节序列都能「解码成功」，不加此闸图片 / 压缩包会带着乱码进 文本/，
 * 并在候选阶段被误当正文候选。
 * 可打印按 Unicode 类别判定（字母/数字/标点/符号/组合标记）：与编码候选的 CJK 族占比（cjkRatio）
 * 解耦——俄文/希腊文/越南文/泰文与弯引号、破折号、省略号都是合法文本，不得因非 CJK 被归档；
 * 误按 latin1 解出的 UTF-8 字节与随机二进制仍大量落在控制字符区，占比照样低于下限。
 * 调用点已先滤掉「全空白」文本（trim 为空即按不可读跳过），故此处不必再判 total === 0。
 */
function looksBinary(text: string, printableFloor: number): boolean {
  if (text.includes('\u0000')) return true
  let total = 0
  let printable = 0
  for (const char of text) {
    if (/\s/.test(char)) continue
    total += 1
    if (/[\p{L}\p{N}\p{P}\p{S}\p{M}]/u.test(char)) printable += 1
  }
  return printable / total < printableFloor
}

/** 台账条目骨架（原件已落盘，仅文本投影结果不同）。 */
function archiveEntry(
  base: Omit<ManifestEntry, 'textPath' | 'encoding' | 'converted' | 'textSha256' | 'lineCount' | 'fidelity' | 'duplicateOf'>,
  fidelity: FidelityLevel,
  converted: ContainerKind | null,
  textSha256: string | null,
  lineCount: number,
): ManifestEntry {
  return {
    ...base,
    textPath: null,
    encoding: null,
    converted,
    textSha256,
    lineCount,
    fidelity,
    duplicateOf: null,
  }
}

/**
 * 置备主流程：建目录 → 逐字节全量镜像 → 文本投影 → 同内容副本标注 → 台账与编码报告落盘。
 * @param novelPath 小说目录绝对路径
 * @param novelDirName 小说目录名（台账记名）
 * @param sources 外部源绝对路径清单（文件或目录，可混选）
 */
export async function collectSources(
  novelPath: string,
  novelDirName: string,
  sources: readonly string[],
  signal?: AbortSignal,
): Promise<CollectOutcome> {
  const config = C().novelImport
  const limits = {
    maxFileBytes: config.limits.maxFileBytes,
    maxFileCount: config.limits.maxFileCount,
    maxDepth: config.limits.maxDepth,
  }
  const sourceRoot = join(novelPath, C().dirNames.material, config.sourceDir)
  const originalRoot = join(sourceRoot, config.originalDir)
  const textRoot = join(sourceRoot, config.textDir)
  await mkdir(originalRoot, { recursive: true })
  await mkdir(textRoot, { recursive: true })

  // 展开清单（maxFileCount 是跨源共享的全局预算，逐条消耗）
  // prefix：目录源 = 目录名（保留来源目录结构）；文件源 = 空串（文件直接落在两份根下）
  interface Candidate { abs: string; rel: string; prefix: string; sourceRoot: string; originalName: string }
  const candidates: Candidate[] = []
  const skipped: CollectSkipped[] = []
  const layout = new SourceLayout()
  const fileBudget = { remaining: limits.maxFileCount }
  for (const source of sources) {
    throwIfAborted(signal)
    const info = await lstat(source).catch(() => null)
    if (!info) {
      skipped.push({ sourcePath: source, reason: 'unreadable' })
      continue
    }
    if (info.isSymbolicLink()) {
      skipped.push({ sourcePath: toPosix(source), reason: 'link_rejected' })
      continue
    }
    if (info.isFile()) {
      if (fileBudget.remaining <= 0) {
        skipped.push({ sourcePath: toPosix(source), reason: 'count_exceed' })
        continue
      }
      fileBudget.remaining -= 1
      // 文件源的落盘名在展开期就定（同名多源在此派生）：外部来源路径仍按原文件名登记
      candidates.push({ abs: source, rel: basename(source), prefix: '', sourceRoot: '', originalName: layout.fileName(basename(source)) })
      continue
    }
    if (info.isDirectory()) {
      const expanded = await expandSource(source, limits.maxDepth, fileBudget)
      skipped.push(...expanded.skipped)
      const root = layout.dirPrefix(source)
      for (const file of expanded.files) {
        candidates.push({ abs: file, rel: toPosix(relative(source, file)), prefix: `${root}/`, sourceRoot: root, originalName: toPosix(relative(source, file)) })
      }
      continue
    }
    skipped.push({ sourcePath: toPosix(source), reason: 'unreadable' })
  }

  const entries: ManifestEntry[] = []
  const rejected: CollectSkipped[] = []
  const texts: CollectedText[] = []
  // 文本投影名去重：同一来源下的 chapter-01.md 与 chapter-01.txt 投影到同一 stem，
  // 不派生会让后者覆盖前者（两份不同内容的原稿被静默吞掉一份）
  const usedTextRel = new Set<string>()
  const allocateTextRel = (prefix: string, rel: string): string => {
    const stem = stripExt(rel)
    let candidate = `${prefix}${stem}.txt`
    let suffix = 2
    while (usedTextRel.has(candidate.toLowerCase())) {
      candidate = `${prefix}${stem}-${suffix}.txt`
      suffix += 1
    }
    usedTextRel.add(candidate.toLowerCase())
    return candidate
  }

  for (const candidate of candidates) {
    throwIfAborted(signal)
    const rel = candidate.rel
    const info = await lstat(candidate.abs).catch(() => null)
    if (!info || !info.isFile()) {
      skipped.push({ sourcePath: rel, reason: 'unreadable' })
      continue
    }

    // 原件逐字节全量镜像：保留来源目录结构（任意目录形态都按原样落地）
    const originalRel = `${candidate.prefix}${candidate.originalName}`
    const originalAbs = join(originalRoot, ...originalRel.split('/'))
    await mkdir(dirname(originalAbs), { recursive: true })
    await copyFile(candidate.abs, originalAbs, fsConstants.COPYFILE_EXCL)
    // 先判大小再读：超大文件（视频/PDF/整库）只保留原件，不能为了算哈希把整份内容读进主进程内存
    const oversized = info.size > limits.maxFileBytes
    const originalBytes = oversized ? null : await readFile(originalAbs)
    const originalSha = originalBytes ? sha256Hex(originalBytes) : await sha256File(originalAbs)
    const base = {
      sourcePath: rel,
      sourceRoot: candidate.sourceRoot,
      originalPath: originalRel,
      bytes: info.size,
      sha256: originalSha,
      provablyLossless: true,
    }

    // 超大文件只留原件、不做文本投影（投影会把整本书再读一遍，收益低于风险）
    if (oversized) {
      skipped.push({ sourcePath: rel, reason: 'size_exceed' })
      entries.push(archiveEntry(base, 'archive', null, null, 0))
      continue
    }

    const originalName = basename(rel)
    const ext = extname(originalName).toLowerCase()
    const kind = detectContainerKind(originalName, originalBytes!, config.containerFormats)
    if (kind === 'rejected') {
      rejected.push({ sourcePath: rel, reason: ext === '.pdf' ? 'pdf_unsupported' : 'unsupported_type' })
      entries.push(archiveEntry(base, 'archive', null, null, 0))
      continue
    }

    if (kind === 'docx' || kind === 'epub') {
      let convertedText: string
      try {
        convertedText = convertContainer(kind, originalBytes!).text
      } catch (error) {
        rejected.push({ sourcePath: rel, reason: 'container_convert_failed' })
        writeLog('warn', 'main', `[import-collect] 容器转换失败 source=${rel} kind=${kind}: ${describeError(error)}`)
        entries.push(archiveEntry(base, 'archive', kind, null, 0))
        continue
      }
      const textRel = allocateTextRel(candidate.prefix, rel)
      const textAbs = join(textRoot, ...textRel.split('/'))
      await mkdir(dirname(textAbs), { recursive: true })
      const textBuffer = Buffer.from(convertedText, 'utf8')
      await writeFile(textAbs, textBuffer)
      const lineCount = countLines(textBuffer)
      entries.push({
        ...base,
        textPath: textRel,
        encoding: 'utf-8',
        converted: kind,
        textSha256: sha256Hex(textBuffer),
        lineCount,
        fidelity: 'L2',
        duplicateOf: null,
      })
      texts.push({ relPath: textRel, sourcePath: rel, sourceRoot: candidate.sourceRoot, text: convertedText, encoding: 'utf-8', lineCount })
      continue
    }

    // 文本类：编码检测 + 二进制闸门 + 规范化投影
    const decoded = detectAndDecode(originalBytes!, {
      candidates: config.encodings,
      cjkRatioFloor: config.decode.cjkRatioFloor,
    })
    if (decoded.text.trim().length === 0) {
      skipped.push({ sourcePath: rel, reason: 'unreadable' })
      entries.push(archiveEntry(base, 'archive', null, null, 0))
      continue
    }
    if (looksBinary(decoded.text, config.limits.printableFloor)) {
      entries.push(archiveEntry(base, 'archive', null, null, 0))
      continue
    }
    const textRel = allocateTextRel(candidate.prefix, rel)
    const textAbs = join(textRoot, ...textRel.split('/'))
    await mkdir(dirname(textAbs), { recursive: true })
    const textBuffer = Buffer.from(decoded.text, 'utf8')
    await writeFile(textAbs, textBuffer)
    const lineCount = countLines(textBuffer)
    entries.push({
      ...base,
      textPath: textRel,
      encoding: decoded.encoding,
      converted: null,
      textSha256: sha256Hex(textBuffer),
      lineCount,
      fidelity: 'L1',
      provablyLossless: decoded.provablyLossless,
      duplicateOf: null,
    })
    texts.push({ relPath: textRel, sourcePath: rel, sourceRoot: candidate.sourceRoot, text: decoded.text, encoding: decoded.encoding, lineCount })
  }

  // 同内容副本标注（不同格式的同一份稿：sha256 相同即副本，主条目为首个出现的）
  const primaryByHash = new Map<string, string>()
  for (const entry of entries) {
    if (!entry.textSha256) continue
    const primary = primaryByHash.get(entry.textSha256)
    if (primary === undefined) {
      primaryByHash.set(entry.textSha256, entry.sourcePath)
      continue
    }
    entry.duplicateOf = primary
  }
  // 副本的文本投影同样不进候选面：同一份稿只让模型裁决一次
  const primaryTextPaths = new Set(entries.filter(item => item.duplicateOf === null).map(item => item.textPath))
  const usableTexts = texts.filter(item => primaryTextPaths.has(item.relPath))

  const manifest: ImportManifest = {
    version: 2,
    novelDirName,
    entries,
    skipped,
    rejected,
  }
  const manifestPath = join(sourceRoot, config.manifestFile)
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await writeEncodingReport(sourceRoot, manifest, skipped, rejected)

  const duplicates = entries.filter(item => item.duplicateOf !== null).length
  writeLog(
    'info',
    'main',
    `[import-collect] 置备完成 条目=${entries.length} 文本=${usableTexts.length} 副本=${duplicates} 无文本=${entries.filter(item => item.textPath === null).length} 跳过=${skipped.length} 拒绝=${rejected.length}`,
  )

  return {
    manifest,
    sourceDirRel: `${C().dirNames.material}/${config.sourceDir}`,
    texts: usableTexts,
    usableTextCount: usableTexts.length,
  }
}

/** 去掉扩展名（保留目录段）。 */
function stripExt(relPath: string): string {
  const dot = relPath.lastIndexOf('.')
  const slash = relPath.lastIndexOf('/')
  return dot > slash ? relPath.slice(0, dot) : relPath
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('导入已中止')
}

/** 编码与转换报告（人可读；逐条列格式、编码、保真级别、行数、重复关系）。 */
async function writeEncodingReport(
  sourceRoot: string,
  manifest: ImportManifest,
  skipped: readonly CollectSkipped[],
  rejected: readonly CollectSkipped[],
): Promise<void> {
  const config = C().novelImport
  const lines: string[] = ['# 编码与转换报告', '']
  lines.push('| 源文件 | 原件 | 格式 | 编码 | 保真 | 文本行数 | 备注 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const entry of manifest.entries) {
    // duplicateOf 是用户文件路径（自由文本）：占位符替换单源 replacePlaceholder
    const note = entry.duplicateOf !== null
      ? replacePlaceholder(config.states.duplicateHint, '{source}', entry.duplicateOf)
      : entry.textPath === null ? '仅留原件' : ''
    lines.push(
      `| ${entry.sourcePath} | ${entry.originalPath} | ${entry.converted ?? (entry.textPath ? '文本' : '二进制留档')} | ` +
      `${entry.encoding ?? '—'} | ${entry.fidelity} | ${entry.lineCount} | ${note} |`,
    )
  }
  if (skipped.length > 0) {
    lines.push('', '## 跳过（未产出可读文本）', '')
    for (const item of skipped) lines.push(`- ${item.sourcePath}：${config.skipReasons[item.reason] ?? item.reason}`)
  }
  if (rejected.length > 0) {
    lines.push('', '## 未纳入识别（仅留原件）', '')
    for (const item of rejected) lines.push(`- ${item.sourcePath}：${config.skipReasons[item.reason] ?? item.reason}`)
    if (rejected.some(item => item.reason === 'pdf_unsupported')) {
      lines.push('', `> ${config.rejectedPdfHint}`)
    }
  }
  const target = join(sourceRoot, config.encodingReportFile)
  await writeFile(target, `${lines.join('\n')}\n`, 'utf8')
}

/** 读既有清单（断点续跑判定）。 */
export async function readManifest(novelPath: string): Promise<ImportManifest | null> {
  const config = C().novelImport
  const path = join(novelPath, C().dirNames.material, config.sourceDir, config.manifestFile)
  const raw = await readFile(path, 'utf-8').catch(() => null)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as ImportManifest
    if (!parsed || !Array.isArray(parsed.entries)) return null
    return parsed
  } catch {
    return null
  }
}

