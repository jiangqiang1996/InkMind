// 写入车道的条件原子提交：工作空间路径围栏 + 同路径互斥 + 缺失/内容基线 CAS。
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readFileSync, renameSync } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { assertCanonicalWorkspacePath, withWorkspaceMutationLock } from '../fs/workspace-path-guard.js'
import { StatusStore } from '../fs/status-store.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
function logError(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error)
  writeLog('error', 'agent', `${message}: ${detail}`)
}

interface ExistingSnapshot {
  content: string
  fingerprint: string
}

type ConditionalWriteResult = 'created' | 'replaced'

function retryDelay(attempt: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, C().limits.atomicWriteRetryBackoffMs * (attempt + 1))
  return promise
}

function isRetryable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY'
}

/** 硬链接能力缺失（FAT/exFAT、部分 SMB/网络盘返回 EPERM/ENOTSUP/EACCES）：走独占创建回退 */
function linkUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'ENOTSUP' || code === 'EACCES' || code === 'ENOSYS'
}

/** no-replace 发布回退（硬链接不可用的卷）：'wx' 独占创建同样保证「目标不存在才成功」，
 *  外部进程抢先创建时 EEXIST 仍映射为写入冲突；写入失败清理半成品，不留下损坏目标 */
async function createExclusiveFallback(absPath: string, content: string): Promise<'created'> {
  let handle
  try {
    handle = await open(absPath, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(C().uiMessages.writeConflictDetected)
    throw error
  }
  try {
    await handle.writeFile(content, 'utf-8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(closeError => logError(`conditional_write_fallback_close_failed path=${absPath}`, closeError))
    await unlink(absPath).catch(cleanupError => logError(`conditional_write_fallback_cleanup_failed path=${absPath}`, cleanupError))
    throw error
  }
  await handle.close().catch(error => logError(`conditional_write_fallback_close_failed path=${absPath}`, error))
  return 'created'
}

async function writeTemporary(absPath: string, content: string): Promise<string> {
  const tempPath = join(dirname(absPath), `${C().paths.atomicWriteTmpPrefix}${randomUUID()}`)
  const handle = await open(tempPath, 'wx')
  try {
    await handle.writeFile(content, 'utf-8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(closeError => logError(`conditional_write_failed_temp_close_failed path=${tempPath}`, closeError))
    await unlink(tempPath).catch(cleanupError => logError(`conditional_write_failed_temp_cleanup_failed path=${tempPath}`, cleanupError))
    throw error
  }
  await handle.close().catch(error => logError(`conditional_write_temp_close_failed path=${tempPath}`, error))
  return tempPath
}

function existingSnapshot(absPath: string): ExistingSnapshot {
  // lstat 拒绝符号链接；工作空间围栏还会逐段拒绝父级链接。内容与 inode/时间指纹同时比较，
  // 可识别同内容重写与读取窗口内的元数据漂移。
  const info = lstatSync(absPath, { bigint: true })
  if (!info.isFile()) throw new Error('写入目标不是普通文件')
  return {
    content: readFileSync(absPath, 'utf-8'),
    fingerprint: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`,
  }
}

function assertExpectedState(absPath: string, expectedContent: string | undefined, baseline: ExistingSnapshot | undefined): void {
  let current: ExistingSnapshot | undefined
  try {
    current = existingSnapshot(absPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') current = undefined
    else throw error
  }
  if (expectedContent === undefined) {
    if (current) throw new Error(C().uiMessages.writeConflictDetected)
    return
  }
  if (!current || current.content !== expectedContent || (baseline && current.fingerprint !== baseline.fingerprint)) {
    throw new Error(C().uiMessages.writeConflictDetected)
  }
}

/**
 * 原子条件写。
 * - expectedContent 未提供：目标必须仍不存在；用同目录临时文件 + hard-link no-replace 原子发布，
 *   用户在检查后创建同名文件时 link 命中 EEXIST，目标内容不会被覆盖。
 * - expectedContent 已提供：先校验内容与文件身份，临时文件完整落盘后，在原子 rename 的紧邻窗口
 *   同步复核路径围栏、内容和身份，再以 rename 原子替换。Node/Windows 未暴露跨进程 compare-exchange，
 *   同步复核把外部写入竞态窗口压到单次系统调用；版本仓库车道继续使用其独立 CAS 契约。
 */
export async function writeTextAtomicallyIfUnchanged(
  cwd: string,
  targetPath: string,
  content: string,
  expectedContent?: string,
): Promise<ConditionalWriteResult> {
  if (!isSafeRelativePath(targetPath)) throw new Error('写入目标路径无效')
  return withWorkspaceMutationLock(cwd, targetPath, async () => {
    try {
      const pathState = assertCanonicalWorkspacePath(cwd, targetPath, { kind: 'file', allowMissing: true })
      if (pathState.exists && expectedContent === undefined) throw new Error(C().uiMessages.writeConflictDetected)
      const store = await StatusStore.load(cwd)
      if (store.isLocked(pathState.relativePath)) throw new Error(C().uiMessages.entryLocked)

      let baseline: ExistingSnapshot | undefined
      if (expectedContent !== undefined) {
        try {
          baseline = existingSnapshot(pathState.absPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      assertExpectedState(pathState.absPath, expectedContent, baseline)
      await mkdir(dirname(pathState.absPath), { recursive: true })
      assertCanonicalWorkspacePath(cwd, targetPath, { kind: 'file', allowMissing: true })

      const tempPath = await writeTemporary(pathState.absPath, content)
      try {
        const retries = Math.max(1, C().limits.atomicWriteRenameRetries)
        for (let attempt = 0; attempt < retries; attempt++) {
          assertCanonicalWorkspacePath(cwd, targetPath, { kind: 'file', allowMissing: true })
          if (expectedContent === undefined) {
            assertExpectedState(pathState.absPath, undefined, undefined)
            try {
              // hard-link 创建具有 EEXIST 的 no-replace 语义，发布点前目标始终不存在或完整可见。
              linkSync(tempPath, pathState.absPath)
              return 'created'
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(C().uiMessages.writeConflictDetected)
              // 硬链接能力缺失（FAT/exFAT 等）或重试耗尽仍 EPERM：独占创建回退，保住 no-replace 语义
              if (linkUnsupported(error) && !isRetryable(error)) return await createExclusiveFallback(pathState.absPath, content)
              if (!isRetryable(error)) throw error
              if (attempt === retries - 1) return await createExclusiveFallback(pathState.absPath, content)
              await retryDelay(attempt)
              continue
            }
          }

          // rename 紧邻前同步复核；异步读取会扩大检查与替换之间的窗口。
          assertExpectedState(pathState.absPath, expectedContent, baseline)
          try {
            renameSync(tempPath, pathState.absPath)
            return 'replaced'
          } catch (error) {
            if (!isRetryable(error) || attempt === retries - 1) throw error
            await retryDelay(attempt)
          }
        }
        throw new Error('原子条件写重试耗尽')
      } finally {
        await unlink(tempPath).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            logError(`conditional_write_temp_cleanup_failed path=${tempPath}`, error)
          }
        })
      }
    } catch (error) {
      const reason = describeError(error)
      writeLog('warn', 'agent', `conditional_write_rejected cwd=${cwd} path=${targetPath} expected=${expectedContent === undefined ? 'missing' : 'content'} reason=${reason}`)
      throw error
    }
  })
}
