// 小说级启动锁：跨进程「检查 → 起跑」之间的原子互斥。
//
// .start.lock 只是可读的持有者元数据，不再承担排他判断：真正的锁由内核持有
// （Windows 命名信号量 / POSIX flock）。进程退出时内核自动释放，死 PID、PID 复用、
// 元数据损坏或「已拿锁但尚未写元数据」都不会让竞争进程误判锁状态。
//
// 释放与残留清理只在持有同一内核锁时删除元数据，从根上关闭「先读后 unlink」的
// TOCTOU：竞争进程不可能在检查与删除之间取得同名新锁。POSIX 的 guard 文件必须
// 长期稳定存在，绝不能 unlink 后重建，否则 flock 会锁在不同 inode 上而失去互斥。
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { writeJsonSync } from '../fs/json-ops.js'
import { writeLog } from '../logger.js'

interface StartLock {
  pid: number
  runId: string
  at: string
  /** 新协议每次取得锁都会轮换；释放时只删除属于本次持有者的元数据。 */
  token?: string
}

type GuardRelease = () => void
type PosixFlock = (fd: number, operation: number) => number

// 操作系统标志（不是业务参数）：flock(LOCK_EX | LOCK_NB) 与 Win32 WAIT_TIMEOUT。
const POSIX_LOCK_EXCLUSIVE_NONBLOCKING = 6
const WINDOWS_WAIT_TIMEOUT = 258

interface HeldStartLock {
  runId: string
  token: string
  release: GuardRelease
}

interface Win32Api {
  createSemaphore: (attributes: unknown, initial: number, maximum: number, name: string) => number
  wait: (handle: number, milliseconds: number) => number
  releaseSemaphore: (handle: number, count: number, previous: unknown) => number
  closeHandle: (handle: number) => number
  lastError: () => number
}

interface KoffiLibrary {
  func: (...args: unknown[]) => (...args: unknown[]) => unknown
}

interface KoffiModule {
  load: (name: string | null) => KoffiLibrary
  errno: () => number
  os: { errno: Record<string, number> }
}

const nodeRequire = createRequire(import.meta.url)
const heldLocks = new Map<string, HeldStartLock>()
let win32Api: Win32Api | undefined
let posixFlock: PosixFlock | undefined

function lockPath(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir, '.start.lock')
}

function guardPath(cwd: string): string {
  return `${lockPath(cwd)}.guard`
}

/** 同一目录经符号链接/大小写别名进入时仍映射到同一个内核锁。 */
function canonicalGuardPath(path: string): string {
  let canonical = resolve(path)
  try {
    canonical = join(realpathSync(dirname(path)), basename(path))
  } catch {
    // 父目录尚未创建时由调用方先建；解析失败仍用绝对词法路径，acquire 会 fail-closed
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function readLock(path: string): StartLock | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<StartLock> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (!Number.isInteger(parsed.pid) || (parsed.pid ?? 0) <= 0 || typeof parsed.runId !== 'string' || typeof parsed.at !== 'string') return null
    return {
      pid: parsed.pid as number,
      runId: parsed.runId,
      at: parsed.at,
      ...(typeof parsed.token === 'string' ? { token: parsed.token } : {}),
    }
  } catch {
    return null
  }
}

function koffi(): KoffiModule {
  // koffi 已随官方 dsh 运行时进入应用依赖闭包；主进程现有 Windows 控制台接驳也走同一座桥。
  return nodeRequire('koffi') as KoffiModule
}

function windowsApi(): Win32Api {
  if (win32Api) return win32Api
  const kernel32 = koffi().load('kernel32.dll')
  win32Api = {
    createSemaphore: kernel32.func('__stdcall', 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']) as Win32Api['createSemaphore'],
    wait: kernel32.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']) as Win32Api['wait'],
    releaseSemaphore: kernel32.func('__stdcall', 'ReleaseSemaphore', 'int', ['intptr', 'int', 'void*']) as Win32Api['releaseSemaphore'],
    closeHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr']) as Win32Api['closeHandle'],
    lastError: kernel32.func('__stdcall', 'GetLastError', 'uint', []) as Win32Api['lastError'],
  }
  return win32Api
}

function windowsError(operation: string, path: string, code: number): Error {
  return Object.assign(new Error(`${operation} failed (Win32 ${code}): ${path}`), { code: 'EIO', win32Code: code })
}

function acquireWindowsGuard(path: string): GuardRelease | null {
  const api = windowsApi()
  const name = `Local\\inkmind-pipeline-file-lock-${createHash('sha256').update(canonicalGuardPath(path)).digest('hex')}`
  const handle = api.createSemaphore(null, 1, 1, name)
  if (!handle) throw windowsError('CreateSemaphoreW', path, api.lastError())
  const waited = api.wait(handle, 0)
  if (waited === 0) {
    return () => {
      try {
        if (!api.releaseSemaphore(handle, 1, null)) writeLog('warn', 'pipeline', `file_lock_release_failed path=${path} detail=${windowsError('ReleaseSemaphore', path, api.lastError()).message}`)
      } finally {
        api.closeHandle(handle)
      }
    }
  }
  const errorCode = api.lastError()
  api.closeHandle(handle)
  // WAIT_TIMEOUT：正常竞争，不记故障日志。
  if (waited === WINDOWS_WAIT_TIMEOUT) return null
  throw windowsError('WaitForSingleObject', path, errorCode)
}

function flock(fd: number, operation: number): number {
  if (!posixFlock) {
    const libc = koffi().load(null)
    posixFlock = libc.func('int', 'flock', ['int', 'int']) as PosixFlock
  }
  return posixFlock(fd, operation)
}

function acquirePosixGuard(path: string): GuardRelease | null {
  // LOCK_EX | LOCK_NB；guard 文件由 open('a+') 创建后长期保留，release 只关闭描述符。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fd = openSync(path, 'a+')
    let close = true
    try {
      if (flock(fd, POSIX_LOCK_EXCLUSIVE_NONBLOCKING) !== 0) {
        const errno = koffi().errno()
        const { EAGAIN, EWOULDBLOCK } = koffi().os.errno
        if (errno === EAGAIN || errno === EWOULDBLOCK) return null
        throw Object.assign(new Error(`flock failed (errno ${errno}): ${path}`), { code: 'EIO', errno })
      }
      const held = fstatSync(fd, { bigint: true })
      let current: { dev: bigint; ino: bigint }
      try {
        current = statSync(path, { bigint: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (held.dev !== current.dev || held.ino !== current.ino) continue
      close = false
      return () => {
        try { closeSync(fd) } catch { /* 进程退出也会释放 flock */ }
      }
    } finally {
      if (close) closeSync(fd)
    }
  }
  return null
}

function acquireFileGuard(path: string): GuardRelease | null {
  try {
    return process.platform === 'win32' ? acquireWindowsGuard(path) : acquirePosixGuard(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'pipeline', `file_lock_acquire_failed path=${path} detail=${String(error)}`)
    }
    return null
  }
}

/** 同步临界区；竞争或内核锁不可用时返回 acquired=false，不执行 action。
 *  控制投递等短临界区可传入有界重试预算；启动锁本身仍保持单次非阻塞抢占。 */
export function withExclusiveFileLock<T>(
  path: string,
  action: () => T,
  options: { attempts?: number; retryDelayMs?: number } = {},
): { acquired: true; value: T } | { acquired: false } {
  const attempts = Math.max(1, options.attempts ?? 1)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const release = acquireFileGuard(path)
    if (release) {
      try {
        return { acquired: true, value: action() }
      } finally {
        release()
      }
    }
    if (attempt < attempts - 1) {
      const delay = Math.max(0, options.retryDelayMs ?? 0)
      if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay * (attempt + 1))
    }
  }
  return { acquired: false }
}

/** 异步临界区：内核锁持有期覆盖整个 Promise，供需要 await IO 的跨进程读-改-写使用。 */
export async function withExclusiveFileLockAsync<T>(
  path: string,
  action: () => Promise<T>,
  options: { attempts?: number; retryDelayMs?: number } = {},
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const attempts = Math.max(1, options.attempts ?? 1)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const release = acquireFileGuard(path)
    if (release) {
      try {
        return { acquired: true, value: await action() }
      } finally {
        release()
      }
    }
    if (attempt < attempts - 1) {
      const delay = Math.max(0, options.retryDelayMs ?? 0)
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay * (attempt + 1)))
    }
  }
  return { acquired: false }
}

/** 尝试取得小说级启动锁；返回 false 表示另一进程正在起跑/运行。 */
export function acquirePipelineStartLock(cwd: string, runId: string): boolean {
  const path = lockPath(cwd)
  const guard = guardPath(cwd)
  const key = canonicalGuardPath(guard)
  try {
    mkdirSync(join(cwd, INKMIND_DIR, C().paths.pipelineRunsDir), { recursive: true })
  } catch (error) {
    writeLog('warn', 'pipeline', `start_lock_mkdir_failed path=${path} detail=${String(error)}`)
    return false
  }
  if (heldLocks.has(key)) return false
  const release = acquireFileGuard(guard)
  if (!release) return false
  const token = randomUUID()
  try {
    // 原子替换元数据：读者只会看到旧持有者或新持有者，不会看到半截 JSON。
    writeJsonSync(path, { pid: process.pid, runId, at: new Date().toISOString(), token } satisfies StartLock)
    heldLocks.set(key, { runId, token, release })
    return true
  } catch (error) {
    release()
    writeLog('warn', 'pipeline', `start_lock_acquire_failed path=${path} detail=${String(error)}`)
    return false
  }
}

/** 读取当前启动锁元数据（恢复器判断锁龄用）；无锁或内容残缺返回 null。 */
export function readPipelineStartLock(cwd: string): StartLock | null {
  return readLock(lockPath(cwd))
}

/** 释放锁或清理崩溃残留；只有成功持有内核锁的调用方才可能删除元数据。 */
export function releasePipelineStartLock(cwd: string, runId: string): void {
  const path = lockPath(cwd)
  const guard = guardPath(cwd)
  const key = canonicalGuardPath(guard)
  const held = heldLocks.get(key)
  if (held) {
    if (held.runId !== runId) return
    heldLocks.delete(key)
    try {
      const current = readLock(path)
      // 同 runId 也可能已换成新持有者；token 不同就不能删除它的元数据。
      if (current?.token === held.token) unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        writeLog('warn', 'pipeline', `start_lock_release_failed path=${path} detail=${String(error)}`)
      }
    } finally {
      held.release()
    }
    return
  }

  // 恢复器没有本进程持有句柄：先竞争内核锁，再在锁内复核 runId。
  // 若另一进程已取得新锁，这里直接让位，绝不会删除它刚发布的元数据。
  const release = acquireFileGuard(guard)
  if (!release) return
  try {
    if (readLock(path)?.runId === runId) unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'pipeline', `start_lock_cleanup_failed path=${path} detail=${String(error)}`)
    }
  } finally {
    release()
  }
}
