// 统一 MCP 的工作空间文件与目录操作（无内置模型）：
// 外部 AI 工具即使没有任何本地文件权限，仅凭本 MCP 也能创建、读取、编辑、删除、
// 移动、复制、检索与查看工作空间内任意文件与目录。
//
// 路径纪律：
// - 入参接受完整绝对路径（也兼容工作空间相对路径，按工作空间根归一）；
// - 所有回执路径字段一律为完整绝对路径（absPath / fromAbsPath / toAbsPath）；
// - 写/删/移/复制拒绝 .inkmind 配置树（软件设置与版本历史由专用工具维护），
//   读与检索允许访问 .inkmind，保证「工作空间内任何文件可读」；
// - 统一走 assertCanonicalWorkspacePath 逐段链接检查，拒绝符号链接/junction 越界。
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { C } from '../../../shared/app-config.js'
import { INKMIND_DIR } from '../../../shared/protocol.js'
import { compareNaturalName } from '../../../shared/natural-sort.js'
import { assertCanonicalWorkspacePath, CONFIG_DIR_ERROR, filesystemPathKey, PATH_ESCAPE_ERROR } from '../../fs/workspace-path-guard.js'
import { requireWorkspace } from '../../workspace-tools/basic-ops.js'
import type { ToolCapability } from '../../workspace-tools/capability-types.js'

const HARD_READ_MAX_BYTES = 32 * 1024 * 1024

type PathOptions = {
  allowRoot?: boolean
  allowMissing?: boolean
  blockConfig?: boolean
  kind?: 'any' | 'file' | 'directory'
}

/** 参数路径 → 工作空间内绝对路径（带逐段链接与配置目录护栏） */
async function safePath(input: unknown, label: string, options: PathOptions = {}): Promise<string> {
  if (input !== undefined && input !== null && typeof input !== 'string') throw new Error(`${label} 必须是字符串`)
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) throw new Error(`${label} 不能为空（请提供完整绝对路径）`)
  if (raw.includes('\0')) throw new Error(`${label} 包含非法字符`)
  const { root } = await requireWorkspace()
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
  const result = assertCanonicalWorkspacePath(root, candidate, {
    allowRoot: options.allowRoot ?? false,
    allowMissing: options.allowMissing ?? false,
    blockConfig: options.blockConfig ?? false,
    ...(options.kind ? { kind: options.kind } : {}),
  })
  return result.absPath
}

/** 写/删/移/复制的目标不得落在 .inkmind 配置树内 */
async function mutablePath(input: unknown, label: string, options: PathOptions = {}): Promise<string> {
  const abs = await safePath(input, label, { ...options, blockConfig: true })
  const { root } = await requireWorkspace()
  const rel = resolve(root, abs).slice(resolve(root).length).replace(/^[\\/]/, '')
  if (rel === '' || rel.split(/[\\/]/)[0] === INKMIND_DIR) {
    throw new Error(abs === resolve(root) ? '不允许操作工作空间根目录' : CONFIG_DIR_ERROR)
  }
  return abs
}

async function pathExists(abs: string): Promise<boolean> {
  return stat(abs).then(() => true).catch(() => false)
}

function stringArg(value: unknown, label: string): string {
  // 文件内容必须原样写入：不能 trim，否则尾随换行与缩进会被吞掉
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value
}

function intArg(value: unknown, label: string, fallback: number, min = 1): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new Error(`${label} 必须是 ${min} 起的整数`)
  return value
}

async function statPathTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await safePath(args.path, 'path', { allowRoot: true, allowMissing: true })
  const info = await stat(absPath).catch(() => null)
  if (!info) {
    return { absPath, name: basename(absPath), parentAbsPath: dirname(absPath), exists: false, isFile: false, isDirectory: false, bytes: 0 }
  }
  return {
    absPath,
    name: basename(absPath),
    parentAbsPath: dirname(absPath),
    exists: true,
    isFile: info.isFile(),
    isDirectory: info.isDirectory(),
    isSymbolicLink: info.isSymbolicLink(),
    bytes: info.isFile() ? info.size : 0,
    createdAt: info.birthtime.toISOString(),
    modifiedAt: info.mtime.toISOString(),
  }
}

interface DirectoryEntry {
  absPath: string
  name: string
  type: 'file' | 'directory'
  bytes: number
  depth: number
}

async function walkDirectory(
  absDir: string,
  depth: number,
  maxDepth: number,
  includeConfig: boolean,
  budget: { left: number; dirs: number },
  out: DirectoryEntry[],
): Promise<boolean> {
  if (budget.dirs <= 0) return true
  budget.dirs -= 1
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return false
  }
  entries.sort((a, b) => compareNaturalName(a.name, b.name))
  let truncated = false
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    if (!includeConfig && entry.name === INKMIND_DIR && depth === 0) continue
    const absPath = join(absDir, entry.name)
    if (entry.isDirectory()) {
      out.push({ absPath, name: entry.name, type: 'directory', bytes: 0, depth })
      if (depth < maxDepth) {
        truncated = (await walkDirectory(absPath, depth + 1, maxDepth, includeConfig, budget, out)) || truncated
      } else if (budget.dirs > 0) {
        truncated = true
      }
      continue
    }
    if (!entry.isFile()) continue
    if (budget.left <= 0) return true
    budget.left -= 1
    const bytes = await stat(absPath).then(info => info.size).catch(() => 0)
    out.push({ absPath, name: entry.name, type: 'file', bytes, depth })
  }
  return truncated
}

async function listDirectoryTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await safePath(args.path ?? '.', 'path', { allowRoot: true, kind: 'directory' })
  const recursive = args.recursive === true
  const includeConfig = args.includeConfig === true
  const limit = intArg(args.limit, 'limit', C().mcpServer.external.fileListLimit)
  const budget = { left: limit, dirs: limit }
  const entries: DirectoryEntry[] = []
  const truncated = await walkDirectory(absPath, 0, recursive ? Number.MAX_SAFE_INTEGER : 0, includeConfig, budget, entries)
  return {
    ok: true,
    absPath,
    recursive,
    includeConfig,
    count: entries.length,
    truncated,
    entries,
    note: truncated ? '条目数达到上限，请用更深的 path 分目录列举或增大 limit。' : '所有 absPath 均为完整绝对路径；符号链接已跳过。',
  }
}

async function readFileTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await safePath(args.path, 'path', { kind: 'file' })
  const encoding = args.encoding === 'base64' ? 'base64' : 'utf-8'
  const info = await stat(absPath)
  if (!info.isFile()) throw new Error(`不是普通文件：${absPath}`)
  const hardMax = intArg(args.maxBytes, 'maxBytes', Math.min(C().limits.readMaxBytes, HARD_READ_MAX_BYTES))
  if (info.size > hardMax) {
    throw new Error(`文件过大（${info.size} 字节，上限 ${hardMax} 字节）；可用 startLine/lineCount 分段读取或提高 maxBytes`)
  }
  if (encoding === 'base64') {
    const buffer = await readFile(absPath)
    const text = buffer.toString('base64')
    const limit = C().mcpServer.external.maxOutputChars
    return { absPath, encoding, bytes: buffer.length, content: text.length > limit ? text.slice(0, limit) : text, truncated: text.length > limit, note: text.length > limit ? 'base64 内容超过输出字符预算，请分段读取或用更小的文件。' : undefined }
  }
  const raw = await readFile(absPath, 'utf-8')
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const startLine = intArg(args.startLine, 'startLine', 1)
  const lineCount = args.lineCount === undefined ? lines.length : intArg(args.lineCount, 'lineCount', 1)
  const slice = lines.slice(startLine - 1, startLine - 1 + lineCount)
  const content = slice.join('\n')
  const maxChars = C().mcpServer.external.maxOutputChars
  const output = content.length > maxChars ? content.slice(0, maxChars) : content
  return {
    absPath,
    encoding,
    bytes: info.size,
    totalLines: raw === '' ? 0 : lines.length,
    startLine,
    endLine: Math.min(lines.length, startLine - 1 + slice.length),
    content: output,
    truncated: output.length < content.length || startLine - 1 + lineCount < lines.length,
    note: output.length < content.length ? '内容超过单次输出上限，请通过 startLine/lineCount 分段读取。' : undefined,
  }
}

async function ensureParent(abs: string): Promise<void> {
  await mkdir(dirname(abs), { recursive: true })
}

async function writeFileTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await mutablePath(args.path, 'path', { allowMissing: true })
  const content = stringArg(args.content, 'content')
  const encoding = args.encoding === 'base64' ? 'base64' : 'utf-8'
  const append = args.append === true
  const existed = await pathExists(absPath)
  if (existed) {
    const info = await stat(absPath)
    if (!info.isFile()) throw new Error(`目标不是普通文件：${absPath}`)
  }
  await ensureParent(absPath)
  const buffer = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8')
  if (append && existed) {
    await writeFile(absPath, buffer, { flag: 'a' })
  } else {
    await writeFile(absPath, buffer)
  }
  return { ok: true, absPath, bytes: buffer.length, encoding, created: !existed, appended: append && existed }
}

async function createDirectoryTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await mutablePath(args.path, 'path', { allowMissing: true })
  const existed = await pathExists(absPath)
  if (existed) {
    const info = await stat(absPath)
    if (!info.isDirectory()) throw new Error(`目标已存在且不是目录：${absPath}`)
  } else {
    await mkdir(absPath, { recursive: true })
  }
  return { ok: true, absPath, created: !existed }
}

async function deletePathTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = await mutablePath(args.path, 'path')
  const recursive = args.recursive === true
  const info = await stat(absPath)
  if (info.isDirectory() && !recursive) throw new Error('删除目录需传 recursive=true')
  await rm(absPath, { recursive: info.isDirectory(), force: false })
  return { ok: true, absPath, wasDirectory: info.isDirectory(), recursive }
}

async function movePathTool(args: Record<string, unknown>): Promise<unknown> {
  const fromAbsPath = await mutablePath(args.from, 'from')
  const toAbsPath = await mutablePath(args.to, 'to', { allowMissing: true })
  const { root } = await requireWorkspace()
  if (filesystemPathKey(resolve(root, fromAbsPath)) === filesystemPathKey(resolve(root, toAbsPath))) {
    throw new Error('源路径与目标路径相同')
  }
  if (await pathExists(toAbsPath)) {
    if (args.overwrite !== true) throw new Error(`目标已存在：${toAbsPath}（需覆盖请传 overwrite=true）`)
    await rm(toAbsPath, { recursive: true, force: true })
  }
  await ensureParent(toAbsPath)
  await rename(fromAbsPath, toAbsPath)
  return { ok: true, fromAbsPath, toAbsPath }
}

async function copyPathTool(args: Record<string, unknown>): Promise<unknown> {
  const fromAbsPath = await safePath(args.from, 'from')
  const toAbsPath = await mutablePath(args.to, 'to', { allowMissing: true })
  const { root } = await requireWorkspace()
  if (filesystemPathKey(resolve(root, fromAbsPath)) === filesystemPathKey(resolve(root, toAbsPath))) {
    throw new Error('源路径与目标路径相同')
  }
  const info = await stat(fromAbsPath)
  if (info.isDirectory()) {
    await mkdir(toAbsPath, { recursive: true })
    const entries = await readdir(fromAbsPath, { withFileTypes: true })
    let copiedFiles = 0
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const from = join(fromAbsPath, entry.name)
      const to = join(toAbsPath, entry.name)
      if (entry.isDirectory()) {
        const nested = await copyPathTool({ from, to, ...(args.overwrite === true ? { overwrite: true } : {}) }) as { copiedFiles: number }
        copiedFiles += nested.copiedFiles
      } else if (entry.isFile()) {
        if (await pathExists(to) && args.overwrite !== true) continue
        await copyFile(from, to)
        copiedFiles += 1
      }
    }
    return { ok: true, fromAbsPath, toAbsPath, copiedFiles }
  }
  if (await pathExists(toAbsPath) && args.overwrite !== true) throw new Error(`目标已存在：${toAbsPath}（需覆盖请传 overwrite=true）`)
  await ensureParent(toAbsPath)
  await copyFile(fromAbsPath, toAbsPath)
  return { ok: true, fromAbsPath, toAbsPath, copiedFiles: 1 }
}

interface SearchHit {
  absPath: string
  name: string
  type: 'file' | 'directory'
  bytes: number
  line?: number
  snippet?: string
}

async function searchFilesTool(args: Record<string, unknown>): Promise<unknown> {
  const absPath = args.path === undefined ? (await requireWorkspace()).root : await safePath(args.path, 'path', { kind: 'directory', allowRoot: true })
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  const caseSensitive = args.caseSensitive === true
  const includeContent = args.includeContent === true
  const limit = intArg(args.limit, 'limit', 200)
  const needle = caseSensitive ? query : query.toLowerCase()
  const hits: SearchHit[] = []
  const budget = { left: limit, dirs: limit }
  const contentBudget = C().bodyInspect.inspectMaxFileBytes

  const visit = async (dir: string): Promise<boolean> => {
    if (budget.dirs <= 0) return true
    budget.dirs -= 1
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    entries.sort((a, b) => compareNaturalName(a.name, b.name))
    let truncated = false
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === INKMIND_DIR && dir === resolve(absPath) && args.includeConfig !== true) continue
      const candidate = join(dir, entry.name)
      const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null
      if (!type) continue
      const nameMatch = needle === '' || (caseSensitive ? entry.name : entry.name.toLowerCase()).includes(needle)
      if (nameMatch) {
        if (budget.left <= 0) return true
        budget.left -= 1
        const bytes = type === 'file' ? await stat(candidate).then(info => info.size).catch(() => 0) : 0
        hits.push({ absPath: candidate, name: entry.name, type, bytes })
      }
      if (type === 'file' && includeContent && needle !== '' && !nameMatch) {
        const info = await stat(candidate).catch(() => null)
        if (info && info.size <= contentBudget) {
          const text = await readFile(candidate, 'utf-8').catch(() => '')
          const lines = text.replace(/\r\n/g, '\n').split('\n')
          const index = lines.findIndex(line => (caseSensitive ? line : line.toLowerCase()).includes(needle))
          if (index >= 0) {
            if (budget.left <= 0) return true
            budget.left -= 1
            hits.push({ absPath: candidate, name: entry.name, type: 'file', bytes: info.size, line: index + 1, snippet: lines[index]?.slice(0, 300) })
          }
        }
      }
      if (type === 'directory') truncated = (await visit(candidate)) || truncated
    }
    return truncated
  }
  const truncated = await visit(absPath)
  return { ok: true, absPath, query, includeContent, limit, count: hits.length, truncated, hits }
}

/** 工作空间文件/目录完整操作能力（全部绝对路径回执） */
export const workspaceFileCapabilities: readonly ToolCapability[] = [
  {
    name: 'stat_path',
    title: '查看路径信息',
    description: '查看工作空间内任意文件/目录的绝对路径、存在性、类型、字节大小与时间戳（含 .inkmind 内的文件）。',
    parameters: {
      path: { type: 'string', required: true, description: '完整绝对路径（也兼容工作空间相对路径）' },
    },
    mutation: 'direct',
    run: statPathTool,
  },
  {
    name: 'list_directory',
    title: '列出目录（绝对路径）',
    description: '列出工作空间内任意目录的条目（每项含完整绝对路径、类型与字节数）；支持递归、配置目录可见与条数上限。',
    parameters: {
      path: { type: 'string', description: '目录绝对路径（缺省 = 工作空间根）' },
      recursive: { type: 'boolean', description: '是否递归列出子目录（缺省 false）' },
      includeConfig: { type: 'boolean', description: '是否包含 .inkmind 配置目录（缺省 false）' },
      limit: { type: 'integer', description: '最大条目数（缺省 500）' },
    },
    mutation: 'direct',
    run: listDirectoryTool,
  },
  {
    name: 'read_file',
    title: '读取任意文件',
    description: '读取工作空间内任意文件的数据本身（含小说/剧本项目下任何文件及 .inkmind 配置文件）。UTF-8 文本支持 startLine/lineCount 分段，base64 编码可读取二进制文件。返回文件完整绝对路径与内容。',
    parameters: {
      path: { type: 'string', required: true, description: '文件完整绝对路径' },
      encoding: { type: 'string', enum: ['utf-8', 'base64'], description: 'utf-8（缺省）或 base64（二进制）' },
      startLine: { type: 'integer', description: '起始行号（1 起，缺省 1）' },
      lineCount: { type: 'integer', description: '读取行数（缺省读到输出上限）' },
      maxBytes: { type: 'integer', description: '允许读取的最大字节数（缺省受平台上限约束）' },
    },
    mutation: 'direct',
    run: readFileTool,
  },
  {
    name: 'write_file',
    title: '写入任意文件',
    description: '在工作空间内创建或覆盖任意文件（自动创建缺失父目录；支持追加与 base64 二进制写入）。禁止写入 .inkmind 配置树（设置请用专用设置工具）。返回完整绝对路径。',
    parameters: {
      path: { type: 'string', required: true, description: '目标文件完整绝对路径' },
      content: { type: 'string', required: true, description: '文件全文（base64 模式为编码后的文本）' },
      encoding: { type: 'string', enum: ['utf-8', 'base64'], description: 'utf-8（缺省）或 base64' },
      append: { type: 'boolean', description: 'true = 追加到文件末尾' },
    },
    mutation: 'direct',
    run: writeFileTool,
  },
  {
    name: 'create_directory',
    title: '创建目录',
    description: '在工作空间内创建目录（含缺失父目录，幂等）。禁止写入 .inkmind 配置树。返回完整绝对路径。',
    parameters: {
      path: { type: 'string', required: true, description: '目标目录完整绝对路径' },
    },
    mutation: 'direct',
    run: createDirectoryTool,
  },
  {
    name: 'delete_path',
    title: '删除文件或目录',
    description: '删除工作空间内的文件或目录（目录须传 recursive=true）。禁止删除工作空间根目录与 .inkmind 配置树。',
    parameters: {
      path: { type: 'string', required: true, description: '目标完整绝对路径' },
      recursive: { type: 'boolean', description: '目录递归删除开关' },
    },
    mutation: 'direct',
    run: deletePathTool,
  },
  {
    name: 'move_path',
    title: '移动或重命名',
    description: '在工作空间内移动/重命名文件或目录（自动创建目标父目录）。禁止操作 .inkmind 配置树。返回源与目标的完整绝对路径。',
    parameters: {
      from: { type: 'string', required: true, description: '源完整绝对路径' },
      to: { type: 'string', required: true, description: '目标完整绝对路径' },
      overwrite: { type: 'boolean', description: '目标已存在时是否覆盖' },
    },
    mutation: 'direct',
    run: movePathTool,
  },
  {
    name: 'copy_path',
    title: '复制文件或目录',
    description: '在工作空间内复制文件或目录（目录递归复制，跳过符号链接）。返回源与目标的完整绝对路径。',
    parameters: {
      from: { type: 'string', required: true, description: '源完整绝对路径' },
      to: { type: 'string', required: true, description: '目标完整绝对路径' },
      overwrite: { type: 'boolean', description: '目标已存在时是否覆盖' },
    },
    mutation: 'direct',
    run: copyPathTool,
  },
  {
    name: 'search_files',
    title: '搜索文件或内容',
    description: '按文件名子串或文件内容子串搜索工作空间，返回命中项的完整绝对路径与行号/片段（有界）。',
    parameters: {
      query: { type: 'string', description: '搜索词（省略则列出全部条目）' },
      path: { type: 'string', description: '起点目录绝对路径（缺省 = 工作空间根）' },
      includeContent: { type: 'boolean', description: '是否同时搜索文本文件内容' },
      includeConfig: { type: 'boolean', description: '是否包含 .inkmind 配置目录（缺省 false）' },
      caseSensitive: { type: 'boolean', description: '是否区分大小写' },
      limit: { type: 'integer', description: '最大命中数（缺省 200）' },
    },
    mutation: 'direct',
    run: searchFilesTool,
  },
]

export { PATH_ESCAPE_ERROR }
