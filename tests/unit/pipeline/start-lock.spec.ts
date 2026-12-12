// 小说级启动锁：内核互斥、元数据安全接管、按持有者释放
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  acquirePipelineStartLock,
  readPipelineStartLock,
  releasePipelineStartLock,
  withExclusiveFileLock,
  withExclusiveFileLockAsync,
} from '../../../src/main/pipeline/start-lock.js'
import { C } from '../../../src/shared/app-config.js'

let cwd: string
const lockPath = (): string => join(cwd, '.inkmind', C().paths.pipelineRunsDir, '.start.lock')
const guardPath = (): string => `${lockPath()}.guard`

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-start-lock-'))
  await mkdir(join(cwd, '.inkmind', C().paths.pipelineRunsDir), { recursive: true })
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('pipeline start lock', () => {
  it('首次抢占成功；释放后可再次抢占', () => {
    expect(acquirePipelineStartLock(cwd, 'r1')).toBe(true)
    releasePipelineStartLock(cwd, 'r1')
    expect(acquirePipelineStartLock(cwd, 'r2')).toBe(true)
    releasePipelineStartLock(cwd, 'r2')
  })

  it('持锁期间拒绝第二次抢占；不是持有者不可释放', () => {
    expect(acquirePipelineStartLock(cwd, 'r1')).toBe(true)
    releasePipelineStartLock(cwd, 'other')
    expect(acquirePipelineStartLock(cwd, 'r1')).toBe(false)
    expect(readPipelineStartLock(cwd)?.runId).toBe('r1')
    releasePipelineStartLock(cwd, 'r1')
  })

  it('死 PID 残留元数据可在内核锁保护下安全接管', async () => {
    await writeFile(lockPath(), JSON.stringify({ pid: 999_999, runId: 'stale', at: '损坏' }), 'utf-8')
    expect(acquirePipelineStartLock(cwd, 'r2')).toBe(true)
    expect(readPipelineStartLock(cwd)).toMatchObject({ pid: process.pid, runId: 'r2' })
    releasePipelineStartLock(cwd, 'r2')
  })

  it('PID 复用叠加非法时间戳不会形成永久锁', async () => {
    await writeFile(lockPath(), JSON.stringify({ pid: process.pid, runId: 'stale', at: 'not-a-date' }), 'utf-8')
    expect(acquirePipelineStartLock(cwd, 'r2')).toBe(true)
    releasePipelineStartLock(cwd, 'r2')
  })

  it('内核锁已取得但元数据尚未发布时仍拒绝竞争进程', async () => {
    expect(acquirePipelineStartLock(cwd, 'r1')).toBe(true)
    // 模拟持有者在发布元数据前崩溃/暂停：互斥真源是内核锁，不是可被删除的元数据文件
    await unlink(lockPath())
    expect(acquirePipelineStartLock(cwd, 'r2')).toBe(false)
    releasePipelineStartLock(cwd, 'r1')
    expect(acquirePipelineStartLock(cwd, 'r2')).toBe(true)
    releasePipelineStartLock(cwd, 'r2')
  })

  it('残留清理不能删除竞争进程刚取得的新锁', async () => {
    await writeFile(lockPath(), JSON.stringify({ pid: 999_999, runId: 'stale', at: 'not-a-date' }), 'utf-8')
    const result = withExclusiveFileLock(guardPath(), () => ({
      acquired: acquirePipelineStartLock(cwd, 'r2'),
      released: (() => {
        releasePipelineStartLock(cwd, 'stale')
        return true
      })(),
    }))
    expect(result.acquired).toBe(true)
    if (result.acquired) expect(result.value).toEqual({ acquired: false, released: true })
    expect(JSON.parse(await readFile(lockPath(), 'utf-8'))).toMatchObject({ pid: 999_999, runId: 'stale' })
  })

  it('异步临界区在整个 await 期间持锁，结束后竞争者可取得', async () => {
    const gate = Promise.withResolvers<void>()
    const first = withExclusiveFileLockAsync(guardPath(), async () => {
      await gate.promise
      return 'first'
    })
    const second = await withExclusiveFileLockAsync(guardPath(), async () => 'second')
    expect(second.acquired).toBe(false)
    gate.resolve()
    await expect(first).resolves.toEqual({ acquired: true, value: 'first' })
    await expect(withExclusiveFileLockAsync(guardPath(), async () => 'third')).resolves.toEqual({ acquired: true, value: 'third' })
  })

  it('释放不删除同 runId 新持有者的元数据', async () => {
    expect(acquirePipelineStartLock(cwd, 'r1')).toBe(true)
    const oldToken = readPipelineStartLock(cwd)?.token
    await writeFile(lockPath(), JSON.stringify({
      pid: process.pid,
      runId: 'r1',
      at: new Date().toISOString(),
      token: 'new-holder-token',
    }), 'utf-8')
    releasePipelineStartLock(cwd, 'r1')
    expect(JSON.parse(await readFile(lockPath(), 'utf-8'))).toMatchObject({ runId: 'r1', token: 'new-holder-token' })
    expect(oldToken).toBeTruthy()
  })
})
