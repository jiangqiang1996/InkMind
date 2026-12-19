// 硬门禁宿主（Pipeline 2.0）
//
// 只负责：
//   1. 按声明式 writes 现读产物；
//   2. 装配词库与繁简字表上下文；
//   3. 逐项求值并汇总。
//
// 模型审阅已移出本模块：只读审阅任务由 unit-runner 直接产出报告。

import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { PipelineCheck, PipelineDefect, PipelineStyleMetric, PipelineVerdict } from '../../shared/types/pipeline.js'
import { isSafePathSegment } from '../../shared/rel-path.js'
import {
  evaluateProgramCheck,
  mergeDefects,
  programChecksPassed,
  type CheckBodyContext,
  type CheckFileSnapshot,
  type CheckFileTable,
} from '../../shared/pipeline/checks.js'
import { resolveFlavorLexicons, traditionalCharSet } from '../skills/body-inspect-context.js'
import { assertCanonicalWorkspacePath, isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { C } from '../../shared/app-config.js'
import { isScriptPath } from '../../shared/script-format.js'
import { writeLog } from '../logger.js'

/** 目录内普通文件相对路径（递归）：dir-nonempty 与章纲标题查重共用同一枚举——空子目录不算产出，
 *  链接不跟随，并按目录扫描上限止损。返回相对该目录的 POSIX 路径；空目录返回空数组。 */
async function listRegularFilesInDir(dir: string): Promise<string[]> {
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: dir, rel: '', depth: 0 }]
  const files: string[] = []
  let dirs = 0
  while (queue.length > 0) {
    const current = queue.shift()!
    const info = await lstat(current.abs)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('目录产物包含链接或非目录组件')
    dirs += 1
    if (dirs > C().limits.directoryScanMaxDirs) throw new Error('目录产物扫描超过目录上限')
    for (const entry of await readdir(current.abs, { withFileTypes: true })) {
      const abs = join(current.abs, entry.name)
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (current.depth + 1 > C().limits.directoryScanMaxDepth) throw new Error('目录产物扫描超过深度上限')
        queue.push({ abs, rel, depth: current.depth + 1 })
      } else if (entry.isFile()) {
        const childInfo = await lstat(abs)
        if (childInfo.isSymbolicLink() || !childInfo.isFile()) continue
        files.push(rel)
        if (files.length > C().limits.directoryScanMaxFiles) throw new Error('目录产物扫描超过文件上限')
      }
    }
  }
  return files
}

function isControlledRunReport(body: string): boolean {
  const parts = body.split('/')
  return parts.length === 5
    && isInkmindPathSegment(parts[0]!)
    && parts[1] === C().paths.pipelineRunsDir
    && !!parts[2] && !parts[2]!.startsWith('.') && isSafePathSegment(parts[2]!)
    && parts[3] === 'reports'
    && !!parts[4] && isSafePathSegment(parts[4]!)
}

function sameFileIdentity(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

async function readHandlePrefix(handle: Awaited<ReturnType<typeof open>>, length: number): Promise<string> {
  if (length <= 0) return ''
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return buffer.subarray(0, offset).toString('utf-8')
}

/** 单个声明产物的读取：fullContent=false 时非正文文件超过 artifactReadMaxBytes 只读前缀
 *  （验收用，避免大文件把主进程内存打爆）；fullContent=true 用于写入基线——把截断内容
 *  当作 CAS 期望值会让超过上限的文件每次写入都被判「外部改动」。 */
async function readSingleArtifact(cwd: string, path: string, fullContent: boolean): Promise<CheckFileSnapshot> {
  // Windows 形态反斜杠先归一为 POSIX 段，再同时做词法围栏与真实路径围栏；报告目录是唯一
  // 受控 .inkmind 例外，链接与越界仍照常拒绝。
  const normalized = path.replace(/\\/g, '/')
  const body = normalized.replace(/\/$/, '')
  const report = isControlledRunReport(body)
  const configBlocked = body.split('/').some(isInkmindPathSegment) && !report
  if (!body || body.includes('\0') || body.startsWith('/') || /^[a-zA-Z]:/.test(body)
    || body.split('/').some(part => part === '..' || part === '.' || part === '')
    || configBlocked) {
    return { exists: false }
  }
  const directory = normalized.endsWith('/')
  try {
    const target = assertCanonicalWorkspacePath(cwd, normalized, {
      allowMissing: true,
      kind: directory ? 'directory' : 'file',
      blockConfig: !report,
    })
    if (!target.exists) return directory ? { exists: false, entries: 0 } : { exists: false }
    if (directory) {
      const files = await listRegularFilesInDir(target.absPath)
      assertCanonicalWorkspacePath(cwd, normalized, { kind: 'directory', blockConfig: !report })
      const hasFiles = files.length > 0
      return { exists: hasFiles, entries: hasFiles ? 1 : 0, ...(hasFiles ? { files } : {}) }
    }

    const absPath = target.absPath
    const before = await lstat(absPath)
    if (before.isSymbolicLink() || !before.isFile()) throw new Error('产物不是普通文件')
    const handle = await open(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = await handle.stat()
      if (!sameFileIdentity(before, opened) || !opened.isFile()) throw new Error('产物在 stat→open 间发生实体替换')
      // 正文与剧本正文都要全文读取：验收判定需要完整结构，截断前缀会把尾部场次误判为缺失
      const isBodyArtifact = body.startsWith(`${C().dirNames.mainText}/`) || isScriptPath(body)
      const cap = C().pipeline.artifactReadMaxBytes
      // 正文与剧本正文也要全文读取（验收判定需要完整结构，截断前缀会把尾部场次误判为缺失），
      // 但必须受读取上限约束：文件被外部替换成超大文件时不得按 opened.size 无界分配内存。
      if ((fullContent || isBodyArtifact) && opened.size > C().limits.readMaxBytes) {
        throw new Error(`产物超过读取上限（${C().limits.readMaxBytes} 字节）`)
      }
      const length = fullContent || isBodyArtifact ? opened.size : Math.min(opened.size, cap)
      const content = await readHandlePrefix(handle, length)
      const afterRead = await handle.stat()
      const afterPath = await lstat(absPath)
      if (!sameFileIdentity(opened, afterRead) || !sameFileIdentity(opened, afterPath) || afterPath.isSymbolicLink()) {
        throw new Error('产物在读取期间发生实体替换')
      }
      assertCanonicalWorkspacePath(cwd, normalized, { kind: 'file', blockConfig: !report })
      if (fullContent || isBodyArtifact) {
        if (afterRead.size !== opened.size) throw new Error('全文产物在读取期间大小发生变化')
        return { exists: true, content }
      }
      if (afterRead.size > cap) {
        writeLog('warn', 'pipeline', `artifact_truncated path=${path} size=${afterRead.size} cap=${cap}`)
        return { exists: true, content, truncated: true }
      }
      return { exists: true, content }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    if (code !== 'ENOENT') writeLog('warn', 'pipeline', directory ? `artifact_dir_read_failed path=${path} code=${code}` : `artifact_read_failed path=${path} code=${code}`)
    return directory ? { exists: false, entries: 0 } : { exists: false }
  }
}

/** 产物快照表。 */
export async function readDeclaredArtifacts(cwd: string, writes: readonly string[]): Promise<CheckFileTable> {
  const table: Map<string, CheckFileSnapshot> = new Map()
  for (const path of writes) {
    table.set(path, await readSingleArtifact(cwd, path, false))
  }
  return table
}

/** 写入基线的全文读取：与验收读取共用路径围栏，但不做体积截断（CAS 期望值必须与磁盘全等）。 */
export async function readArtifactForWrite(cwd: string, path: string): Promise<CheckFileSnapshot> {
  return readSingleArtifact(cwd, path, true)
}

/** 正文检查上下文：词库 + 繁简字表 */
export async function bodyCheckContext(
  agentDir: string,
  style: readonly PipelineStyleMetric[] = [],
): Promise<CheckBodyContext> {
  const lexiconPaths = style
    .filter((metric): metric is Extract<PipelineStyleMetric, { kind: 'ai-flavor' }> => metric.kind === 'ai-flavor')
    .map(metric => metric.lexicon)
  return {
    lexicons: await resolveFlavorLexicons(agentDir, lexiconPaths),
    traditionalChars: await traditionalCharSet(),
  }
}

/** 硬门禁求值：带 path 的逐路径；正文类只作用于主产物 */
export function evaluateChecks(
  checks: readonly PipelineCheck[],
  artifacts: CheckFileTable,
  body: CheckBodyContext,
  primary: string | undefined,
): PipelineVerdict[] {
  const pathBound = checks.filter(check => 'path' in check)
  const bodyScoped = checks.filter(check => !('path' in check))
  const results: PipelineVerdict[] = []
  for (const check of pathBound) {
    const path = (check as { path: string }).path
    const table: CheckFileTable = new Map([[path, artifacts.get(path) ?? { exists: false }]])
    results.push(evaluateProgramCheck(check, table, body))
  }
  if (bodyScoped.length > 0 && primary === undefined) {
    for (const check of bodyScoped) {
      results.push({
        kind: check.kind,
        passed: false,
        reason: '本单元没有声明产物，正文判定无从执行',
        defects: [{ subject: check.kind, suggestion: '给该任务声明输出路径（writes）' }],
      })
    }
    return results
  }
  if (bodyScoped.length > 0) {
    const table: CheckFileTable = new Map([[primary!, artifacts.get(primary!) ?? { exists: false }]])
    for (const check of bodyScoped) results.push(evaluateProgramCheck(check, table, body))
  }
  return results
}

interface CheckOutcome {
  passed: boolean
  verdicts: PipelineVerdict[]
  defects: PipelineDefect[]
}

/** 汇总：只看硬门禁 */
export function summarizeChecks(verdicts: readonly PipelineVerdict[]): CheckOutcome {
  const passed = programChecksPassed(verdicts)
  const defects = mergeDefects(...verdicts.map(verdict => verdict.defects))
  return { passed, verdicts: [...verdicts], defects }
}
