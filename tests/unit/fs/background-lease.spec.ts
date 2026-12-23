// 无窗后台任务租约（src/main/fs/background-lease.ts）行为面：
// 取得/释放的落盘形状、幂等、跨进程存活判定（PID 存活 × 心跳时效 × 自己跳过）、
// 死租约与损坏残留的顺带清理。删除守卫（novel-busy-guard）据此拦住
// 「GUI 委派运行期间 CLI 删书」的跨进程盲区。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 竞态注入：死租约摘牌/读回窗口内模拟外部心跳写入（仅用于验证并发续租防线） */
const fsRace = vi.hoisted(() => ({
  beforeClaim: null as null | ((path: string) => void),
  failClaimedRead: false,
  recreateOnClaimedRead: false,
  failLeaseRead: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (String(to).includes('.dead-')) {
        const hook = fsRace.beforeClaim
        fsRace.beforeClaim = null
        hook?.(String(from))
      }
      return actual.renameSync(from, to)
    },
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      if (fsRace.failLeaseRead && String(path).endsWith('blocked.json')) {
        throw Object.assign(new Error('模拟权限拒绝'), { code: 'EACCES' })
      }
      if (String(path).includes('.dead-')) {
        if (fsRace.failClaimedRead) throw Object.assign(new Error('模拟读取失败'), { code: 'EACCES' })
        if (fsRace.recreateOnClaimedRead) {
          const original = String(path).replace(/\.dead-[0-9a-f-]+$/i, '')
          if (!existsSync(original)) {
            actual.writeFileSync(original, JSON.stringify({ pid: 424242, at: new Date().toISOString() }), 'utf-8')
          }
        }
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.readFileSync,
  }
})

import { acquireBackgroundTaskLease, releaseBackgroundTaskLease, hasForeignLiveTaskLease } from '../../../src/main/fs/background-lease'
import { C } from '../../../src/shared/app-config'

let root: string
let novelDir: string

const leaseDirOf = (dir: string): string => join(dir, '.inkmind', C().paths.backgroundTasksDir)
const leaseFileOf = (dir: string, taskId: string): string => join(leaseDirOf(dir), `${taskId}.json`)

/** 直接铺外部租约文件（模拟另一进程写入；目录不存在时先建） */
function writeForeignLease(dir: string, taskId: string, lease: { pid: number; at: string }): void {
  mkdirSync(leaseDirOf(dir), { recursive: true })
  writeFileSync(leaseFileOf(dir, taskId), JSON.stringify(lease), 'utf-8')
}

function readLease(dir: string, taskId: string): { pid: number; at: string } {
  return JSON.parse(readFileSync(leaseFileOf(dir, taskId), 'utf-8'))
}

/** 以指定行为桩替 process.kill：'alive' 成功 / 'EPERM' 保守存活 / 'dead' 进程不存在 */
function stubKill(mode: 'alive' | 'EPERM' | 'dead' | 'throw'): ReturnType<typeof vi.spyOn> {
  const impl = (): boolean => {
    if (mode === 'alive') return true
    if (mode === 'EPERM') {
      const error = new Error('EPERM') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    }
    if (mode === 'throw') throw new Error('unexpected kill')
    const error = new Error('ESRCH') as NodeJS.ErrnoException
    error.code = 'ESRCH'
    throw error
  }
  return vi.spyOn(process, 'kill').mockImplementation(impl as unknown as typeof process.kill)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inkmind-bg-lease-'))
  novelDir = join(root, 'novel')
  // 目录可不存在：acquire 负责逐段创建（.inkmind 由小说初始化先建，这里连它一起验证）
  rmSync(novelDir, { force: true, recursive: true })
})

afterEach(() => {
  // 全部租约释放（停心跳）后清理临时目录，Windows EBUSY 重试兜底
  releaseBackgroundTaskLease(novelDir, 'task-1')
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(root, { force: true, recursive: true })
      break
    } catch {
      // EBUSY：心跳 unref 不阻塞退出，短暂等待后重试
    }
  }
  fsRace.beforeClaim = null
  fsRace.failClaimedRead = false
  fsRace.recreateOnClaimedRead = false
  fsRace.failLeaseRead = false
  vi.restoreAllMocks()
})

describe('acquireBackgroundTaskLease', () => {
  it('写入 PID + 心跳租约，目录逐段创建', () => {
    acquireBackgroundTaskLease(novelDir, 'task-1')
    const lease = readLease(novelDir, 'task-1')
    expect(lease.pid).toBe(process.pid)
    expect(Number.isFinite(Date.parse(lease.at))).toBe(true)
  })

  it('同 taskId 重复取得幂等：仍只有一份租约文件，心跳内容刷新', () => {
    acquireBackgroundTaskLease(novelDir, 'task-1')
    const first = readLease(novelDir, 'task-1')
    acquireBackgroundTaskLease(novelDir, 'task-1')
    const second = readLease(novelDir, 'task-1')
    expect(Date.parse(second.at)).toBeGreaterThanOrEqual(Date.parse(first.at)) // 重取刷新心跳，at 不回退
    expect(readdirSync(leaseDirOf(novelDir))).toHaveLength(1)
  })

  it('异常 taskId 确定性消毒：文件仍落盘且形状完整，release 能摘到同一份租约', () => {
    // 消毒必须确定性（随机回退会让 release 摘不到 acquire 的租约与心跳——租约被心跳
    // 永久续写，删除守卫恒判存活）：同一次 acquire/release 的两次消毒必须落到同一文件
    acquireBackgroundTaskLease(novelDir, '../escape')
    const files = readdirSync(leaseDirOf(novelDir))
    expect(files).toHaveLength(1)
    expect(files[0].endsWith('.json')).toBe(true)
    const lease = JSON.parse(readFileSync(join(leaseDirOf(novelDir), files[0]), 'utf-8'))
    expect(lease.pid).toBe(process.pid)
    releaseBackgroundTaskLease(novelDir, '../escape')
    expect(readdirSync(leaseDirOf(novelDir))).toHaveLength(0)
  })

  it('release 删除自己的租约文件并停心跳（幂等）', () => {
    acquireBackgroundTaskLease(novelDir, 'task-1')
    releaseBackgroundTaskLease(novelDir, 'task-1')
    expect(existsSync(leaseFileOf(novelDir, 'task-1'))).toBe(false)
    releaseBackgroundTaskLease(novelDir, 'task-1') // 幂等
    expect(existsSync(leaseFileOf(novelDir, 'task-1'))).toBe(false)
  })

  it('写盘失败只留痕不阻断任务（novelDir 落在文件路径上）', () => {
    // 父路径是文件：mkdirSync 逐段创建必然失败
    const fileAsDir = join(root, 'not-a-dir')
    writeFileSync(fileAsDir, 'x', 'utf-8')
    expect(() => acquireBackgroundTaskLease(fileAsDir, 'task-x')).not.toThrow()
    releaseBackgroundTaskLease(fileAsDir, 'task-x') // 释放失败同样只留痕
  })

  it('release 遇到同名的目录形态残留（非本模块产物）只留痕不抛', () => {
    mkdirSync(leaseDirOf(novelDir), { recursive: true })
    mkdirSync(leaseFileOf(novelDir, 'weird'), { recursive: true })
    expect(() => releaseBackgroundTaskLease(novelDir, 'weird')).not.toThrow()
  })
})

describe('hasForeignLiveTaskLease', () => {
  it('目录不存在（从未有委派）：false', () => {
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
  })

  it('本进程租约跳过（内存登记已裁决），不误报', () => {
    acquireBackgroundTaskLease(novelDir, 'task-1')
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
  })

  it('同一目录不同写法：心跳表归一命中，不把本进程活跃租约误判为死租约删除', () => {
    acquireBackgroundTaskLease(join(novelDir, '.'), 'task-1')
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'task-1'))).toBe(true)
    releaseBackgroundTaskLease(novelDir, 'task-1')
    expect(existsSync(leaseFileOf(novelDir, 'task-1'))).toBe(false)
  })

  it('外部进程存活租约：true（守卫据此拒绝删书）', () => {
    stubKill('alive')
    writeForeignLease(novelDir, 'foreign', { pid: 424242, at: new Date().toISOString() })
    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
    // 存活租约不清理
    expect(existsSync(leaseFileOf(novelDir, 'foreign'))).toBe(true)
  })

  it('EPERM（跨用户无信号权限）保守按存活处理：true', () => {
    stubKill('EPERM')
    writeForeignLease(novelDir, 'foreign', { pid: 424242, at: new Date().toISOString() })
    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
  })

  it('外部进程已退出：false，死租约顺带清理', () => {
    stubKill('dead')
    writeForeignLease(novelDir, 'dead-run', { pid: 424242, at: new Date().toISOString() })
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'dead-run'))).toBe(false)
  })

  it('心跳过期（超过 TTL）：PID 仍活也按死处理并清理（防 PID 复用；短路在 PID 探测之前）', () => {
    stubKill('alive')
    writeForeignLease(novelDir, 'stale', {
      pid: 424242,
      at: new Date(Date.now() - C().misc.backgroundLeaseTtlMs - 60_000).toISOString(),
    })
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'stale'))).toBe(false)
  })

  it('缺少或非法心跳时间的租约按死租约清理（即使 PID 存活，防损坏残留永久占位）', () => {
    stubKill('alive')
    mkdirSync(leaseDirOf(novelDir), { recursive: true })
    writeFileSync(leaseFileOf(novelDir, 'no-at'), JSON.stringify({ pid: 424242 }), 'utf-8')
    writeFileSync(leaseFileOf(novelDir, 'bad-at'), JSON.stringify({ pid: 424242, at: 'not-a-date' }), 'utf-8')
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'no-at'))).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'bad-at'))).toBe(false)
  })

  it('同 PID 但不在本进程心跳表的崩溃残留按死租约清理', () => {
    writeForeignLease(novelDir, 'self-stale', { pid: process.pid, at: new Date().toISOString() })
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'self-stale'))).toBe(false)
  })

  it('损坏残留（非法 JSON）：false 且顺带清理', () => {
    mkdirSync(leaseDirOf(novelDir), { recursive: true })
    writeFileSync(leaseFileOf(novelDir, 'broken'), '{not-json', 'utf-8')
    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'broken'))).toBe(false)
  })

  it('死租约清理前心跳抢先续租：新租约被恢复且本轮保守判定存活', () => {
    const staleAt = new Date(Date.now() - C().misc.backgroundLeaseTtlMs - 60_000).toISOString()
    const fresh = { pid: 424242, at: new Date().toISOString() }
    writeForeignLease(novelDir, 'race', { pid: 424242, at: staleAt })
    fsRace.beforeClaim = path => { writeFileSync(path, JSON.stringify(fresh), 'utf-8') }

    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
    expect(readLease(novelDir, 'race')).toEqual(fresh)
    expect(readdirSync(leaseDirOf(novelDir)).filter(name => name.includes('.dead-'))).toEqual([])
  })

  it('摘牌前死租约已被并发删除/改写：按仍存活保守处理且不误删', () => {
    const staleAt = new Date(Date.now() - C().misc.backgroundLeaseTtlMs - 60_000).toISOString()
    writeForeignLease(novelDir, 'vanished', { pid: 424242, at: staleAt })
    fsRace.beforeClaim = path => { rmSync(path, { force: true }) }

    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
    expect(readdirSync(leaseDirOf(novelDir)).filter(name => name.includes('.dead-'))).toEqual([])
  })

  it('摘牌后读回失败：保守判定存活并尽力恢复原租约', () => {
    const staleAt = new Date(Date.now() - C().misc.backgroundLeaseTtlMs - 60_000).toISOString()
    writeForeignLease(novelDir, 'unreadable-claim', { pid: 424242, at: staleAt })
    fsRace.failClaimedRead = true

    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
    expect(existsSync(leaseFileOf(novelDir, 'unreadable-claim'))).toBe(true)
    expect(readdirSync(leaseDirOf(novelDir)).filter(name => name.includes('.dead-'))).toEqual([])
  })

  it('恢复新租约时原路径已被更新心跳重建：保留新文件（link EEXIST 不覆盖）', () => {
    const staleAt = new Date(Date.now() - C().misc.backgroundLeaseTtlMs - 60_000).toISOString()
    writeForeignLease(novelDir, 'recreated', { pid: 424242, at: staleAt })
    fsRace.recreateOnClaimedRead = true

    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
    expect(Number.isFinite(Date.parse(readLease(novelDir, 'recreated').at))).toBe(true)
    expect(readdirSync(leaseDirOf(novelDir)).filter(name => name.includes('.dead-'))).toEqual([])
  })

  it('租约目录不可列（非 ENOENT）：无法判定按存活处理（删除守卫 fail-closed）', () => {
    mkdirSync(join(novelDir, '.inkmind'), { recursive: true })
    // 同名文件顶替租约目录：readdirSync 抛 ENOTDIR（权限故障同属无法判定）
    writeFileSync(leaseDirOf(novelDir), 'not-a-dir', 'utf-8')
    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
  })

  it('租约文件读取遇到权限故障：保守按存活处理（不把不确定当无租约）', () => {
    writeForeignLease(novelDir, 'blocked', { pid: 424242, at: new Date().toISOString() })
    fsRace.failLeaseRead = true
    expect(hasForeignLiveTaskLease(novelDir)).toBe(true)
  })

  it('非 .json 条目跳过；读取失败的 .json 条目（目录占用）跳过且不删除；残畸形对象/非法 pid 清理', () => {
    mkdirSync(leaseDirOf(novelDir), { recursive: true })
    writeFileSync(join(leaseDirOf(novelDir), 'notes.txt'), 'ignore', 'utf-8')
    mkdirSync(join(leaseDirOf(novelDir), 'unreadable.json'), { recursive: true })
    writeFileSync(leaseFileOf(novelDir, 'array-shape'), '[]', 'utf-8')
    writeFileSync(leaseFileOf(novelDir, 'bad-pid'), JSON.stringify({ pid: 0, at: '' }), 'utf-8')

    expect(hasForeignLiveTaskLease(novelDir)).toBe(false)
    // 目录占用条目不删除；可读的畸形残留被清理
    expect(existsSync(join(leaseDirOf(novelDir), 'unreadable.json'))).toBe(true)
    expect(existsSync(leaseFileOf(novelDir, 'array-shape'))).toBe(false)
    expect(existsSync(leaseFileOf(novelDir, 'bad-pid'))).toBe(false)
    expect(existsSync(join(leaseDirOf(novelDir), 'notes.txt'))).toBe(true)
  })
})
