// 无窗后台任务租约（跨书委派 / 工作空间 chat 等在发起进程后台写小说目录的车道）：
// 删除守卫的跨进程磁盘信号。工作流运行与无窗后台会话（跨书委派/chat 等）都会在小说目录写盘，
// 跨进程（含 CLI）删除守卫据此识别未结束任务，避免删盘后运行把已删目录重建为孤儿目录。
// 删盘后运行会把已删目录逐段重建为孤儿目录并继续空烧 token。租约落
// <小说>/.inkmind/<backgroundTasksDir>/<taskId>.json（PID + 心跳 at），与工作流租约同一套
// 存活判据：PID 存活且心跳新鲜；崩溃残留自动失效，扫描时顺带清理死租约文件。
//
// 本进程持有的租约在跨进程判定里跳过（pid === process.pid）：本进程在途由内存登记
// （backgroundCwd / 工作流活动登记）裁决，与 hasForeignLiveLease 的「只查别人」口径一致。
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { hashString } from '../../shared/hash.js'
import { writeLog } from '../logger.js'
import { writeJsonSync } from './json-ops.js'
import { filesystemPathKey } from './workspace-path-guard.js'

/** 租约文件形状（与工作流 RunLease 同构：pid + 心跳 ISO 时间戳） */
interface BackgroundTaskLease {
  pid: number
  at: string
}

/** 心跳定时器（每个存活租约一个；unref 不阻止进程退出） */
const heartbeats = new Map<string, ReturnType<typeof setInterval>>()

function leaseDir(novelDir: string): string {
  return join(novelDir, INKMIND_DIR, C().paths.backgroundTasksDir)
}

function leasePath(novelDir: string, taskId: string): string {
  return join(leaseDir(novelDir), `${taskId}.json`)
}

/** 心跳表键：绝对路径归一并按平台文件系统大小写口径折叠，避免同一目录不同写法互相失配 */
function heartbeatKey(path: string): string {
  return filesystemPathKey(resolve(path))
}

/** taskId 取自代码侧生成（delegate-<ts>-<uuid> / chat 任务 id），防御性消毒：
 *  意外字符整串取内容哈希——消毒必须**确定性**（acquire 与 release 各自调用一次），
 *  随机回退会让 release 摘不到 acquire 写下的租约文件与心跳：租约文件被心跳永久续写，
 *  跨进程删除守卫恒判存活，该小说从此删不掉。租约文件名不承载业务语义，哈希即自洽。 */
function safeTaskId(taskId: string): string {
  return /^[A-Za-z0-9._-]+$/.test(taskId) ? taskId : hashString(taskId)
}

function leaseAlive(lease: BackgroundTaskLease): boolean {
  if (!Number.isInteger(lease.pid) || lease.pid <= 0) return false
  // 心跳字段缺失/非法同样按死租约处理：否则损坏残留会凭 PID 复用永久驻留，删除守卫一直拒绝
  if (typeof lease.at !== 'string' || !lease.at) return false
  const at = Date.parse(lease.at)
  if (!Number.isFinite(at) || Date.now() - at > C().misc.backgroundLeaseTtlMs) return false
  try {
    process.kill(lease.pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程存在但当前用户无信号权限（跨用户运行）：保守按存活处理，不碰它的记录
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 取得租约并启动心跳（幂等：同 taskId 重复取得只刷新心跳内容）。写盘失败只留痕不阻断任务：
 *  守卫侧按「无租约」处理（降级为只有本进程内存登记可见），与工作流租约的失败口径一致。 */
export function acquireBackgroundTaskLease(novelDir: string, taskId: string): void {
  const id = safeTaskId(taskId)
  const path = leasePath(novelDir, id)
  const write = (): void => {
    try {
      mkdirSync(leaseDir(novelDir), { recursive: true })
      const lease: BackgroundTaskLease = { pid: process.pid, at: new Date().toISOString() }
      // 原子写：就地截断写时并发读者会读到半截 JSON 并误删存活租约
      writeJsonSync(path, lease)
    } catch (error) {
      writeLog('warn', 'agent', `background_lease_write_failed path=${path} error=${String(error)}`)
    }
  }
  write()
  const key = heartbeatKey(path)
  if (heartbeats.has(key)) return
  const timer = setInterval(write, C().misc.backgroundLeaseHeartbeatMs)
  timer.unref?.()
  heartbeats.set(key, timer)
}

/** 收尾撤租约（幂等）：停心跳、删自己的租约文件。 */
export function releaseBackgroundTaskLease(novelDir: string, taskId: string): void {
  const id = safeTaskId(taskId)
  const path = leasePath(novelDir, id)
  const key = heartbeatKey(path)
  const timer = heartbeats.get(key)
  if (timer) {
    clearInterval(timer)
    heartbeats.delete(key)
  }
  try {
    rmSync(path, { force: true })
  } catch (error) {
    writeLog('warn', 'agent', `background_lease_remove_failed path=${path} error=${String(error)}`)
  }
}

/** 其它进程是否在该小说上持有存活租约（删除守卫的跨进程判定）。
 *  本进程租约跳过（内存登记已裁决）；死租约顺带清理，残留文件不累积。 */
export function hasForeignLiveTaskLease(novelDir: string): boolean {
  let entries: string[]
  try {
    entries = readdirSync(leaseDir(novelDir))
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const path = join(leaseDir(novelDir), entry)
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch {
      // 读取故障（权限/占用/并发删除）：无法判定，不删除且继续看其余租约
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      // 原子写下损坏 JSON 只可能是崩溃残留：按死租约清理（本目录由本模块独占）
      try { rmSync(path, { force: true }) } catch { /* 清理失败不影响判定 */ }
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      try { rmSync(path, { force: true }) } catch { /* 清理失败不影响判定 */ }
      continue
    }
    const lease = parsed as Partial<BackgroundTaskLease>
    if (typeof lease.pid !== 'number' || !Number.isInteger(lease.pid) || lease.pid <= 0) {
      try { rmSync(path, { force: true }) } catch { /* 清理失败不影响判定 */ }
      continue
    }
    if (lease.pid === process.pid) {
      // 仅本进程仍在心跳表内的活跃租约跳过；同 PID 但无心跳的是崩溃残留/PID 复用，按死租约清理
      if (heartbeats.has(heartbeatKey(path))) continue
      try { rmSync(path, { force: true }) } catch { /* 清理失败不影响判定 */ }
      continue
    }
    if (leaseAlive({ pid: lease.pid, at: typeof lease.at === 'string' ? lease.at : '' })) return true
    try { rmSync(path, { force: true }) } catch { /* 清理失败不影响判定 */ }
  }
  return false
}
