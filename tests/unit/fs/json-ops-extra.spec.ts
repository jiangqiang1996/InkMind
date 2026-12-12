/**
 * json-ops 补充覆盖（-extra，不改动既有 json-ops.spec.ts）
 *
 * 补充覆盖点：
 * - writeTextAtomically：wx 写入因 EEXIST 失败时不清理并发写入者的临时文件（created 假分支）；
 *   rename 前 N 次失败后重试成功、耗尽重试仍失败抛错且无 tmp 残留（退避重试行为）
 * - writeJsonSync：正常写入/目录自动创建/覆盖写入；wx EEXIST 与非 EEXIST 失败分支；
 *   renameSync 失败时 finally 清理临时文件且不残留；rmSync 清理失败被吞噬、原始错误不被掩盖
 * - readJsonSync：正常读取、ENOENT 返回默认值、内容损坏留痕后返回默认值
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile, readdir } from 'node:fs/promises'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readJsonSync, writeJsonSync, writeTextAtomically } from '../../../src/main/fs/json-ops.js'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config.js'

// 故障注入开关（模块级 hoisted，mock 工厂与用例共享）：
// - failTmpWriteOnceWithEexist：下一次 wx 临时文件写入以 EEXIST 失败（并发碰撞语义）
// - failNonEexistOnce：下一次 wx 临时文件写入以非 EEXIST（ENOSPC）失败
// - failTmpWriteSync / failRenameSyncOnce：writeJsonSync 的写入/renameSync 故障注入
// - failTmpRmSyncOnce：finally 清理 rmSync 故障注入（须被吞噬且不掩盖原始错误）
const ctl = vi.hoisted(() => ({
  failTmpWriteOnceWithEexist: false,
  failNonEexistOnce: false,
  failTmpWriteSync: false,
  failRenameSyncOnce: false,
  failTmpRmSyncOnce: false,
  renameFailTimes: 0,
  failTmpRmOnce: false,
}))

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`模拟故障: ${code}`) as NodeJS.ErrnoException
  err.code = code
  return err
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    writeFile: ((...args: Parameters<typeof actual.writeFile>) => {
      const opts = args[2] as { flag?: string } | undefined
      // 仅拦截 wx 独占写（原子写临时文件），其余写入走真实实现
      if (opts && typeof opts === 'object' && (opts as { flag?: string }).flag === 'wx') {
        if (ctl.failTmpWriteOnceWithEexist) {
          ctl.failTmpWriteOnceWithEexist = false
          return Promise.reject(errno('EEXIST'))
        }
        if (ctl.failNonEexistOnce) {
          ctl.failNonEexistOnce = false
          return Promise.reject(errno('ENOSPC'))
        }
      }
      return actual.writeFile(...args)
    }) as typeof actual.writeFile,
    rename: ((...args: Parameters<typeof actual.rename>) => {
      if (ctl.renameFailTimes > 0) {
        ctl.renameFailTimes--
        return Promise.reject(errno('EBUSY'))
      }
      return actual.rename(...args)
    }) as typeof actual.rename,
    rm: ((...args: Parameters<typeof actual.rm>) => {
      if (ctl.failTmpRmOnce) {
        ctl.failTmpRmOnce = false
        return Promise.reject(errno('EBUSY'))
      }
      return actual.rm(...args)
    }) as typeof actual.rm,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  return {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      const opts = args[2] as { flag?: string } | undefined
      if (opts && typeof opts === 'object' && opts.flag === 'wx') {
        if (ctl.failTmpWriteOnceWithEexist) {
          ctl.failTmpWriteOnceWithEexist = false
          throw errno('EEXIST')
        }
        if (ctl.failNonEexistOnce) {
          ctl.failNonEexistOnce = false
          throw errno('ENOSPC')
        }
        if (ctl.failTmpWriteSync) throw errno('EIO')
      }
      return actual.writeFileSync(...args)
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (ctl.failRenameSyncOnce) {
        ctl.failRenameSyncOnce = false
        throw errno('EPERM')
      }
      return actual.renameSync(...args)
    }) as typeof actual.renameSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      if (ctl.failTmpRmSyncOnce) {
        ctl.failTmpRmSyncOnce = false
        throw errno('EBUSY')
      }
      return actual.rmSync(...args)
    }) as typeof actual.rmSync,
  }
})

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'json-ops-extra-'))
  ctl.failTmpWriteOnceWithEexist = false
  ctl.failNonEexistOnce = false
  ctl.failTmpWriteSync = false
  ctl.failRenameSyncOnce = false
  ctl.failTmpRmSyncOnce = false
  ctl.renameFailTimes = 0
  ctl.failTmpRmOnce = false
})

afterEach(async () => {
  await rmWithRetry(tmpDir)
})

/** 目录下除期望条目外无任何临时文件残留 */
async function expectNoTmpLeft(dir: string, expected: string[] = []): Promise<void> {
  const entries = await readdir(dir)
  expect(entries.filter(n => n.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
  expect(entries.sort()).toEqual([...expected].sort())
}

describe('writeTextAtomically（补充）', () => {
  it('wx 写入因 EEXIST 失败时不清理临时文件（tmp 归并发写入者所有）', async () => {
    ctl.failTmpWriteOnceWithEexist = true
    await expect(writeTextAtomically(join(tmpDir, 'a.txt'), '内容')).rejects.toMatchObject({ code: 'EEXIST' })
    // EEXIST 语义：tmpPath 属并发写入者，finally 不得删除；本目录本就无残留条目
    await expectNoTmpLeft(tmpDir, [])
  })

  it('wx 写入因非 EEXIST 失败时按独占创建清理临时文件', async () => {
    ctl.failNonEexistOnce = true
    await expect(writeTextAtomically(join(tmpDir, 'b.txt'), '内容')).rejects.toMatchObject({ code: 'ENOSPC' })
    // 半截文件计入 created 交给 finally 清理，不遗留工作区
    await expectNoTmpLeft(tmpDir, [])
  })

  it('finally 清理 rm 失败被吞噬，不掩盖原始写入错误', async () => {
    ctl.failNonEexistOnce = true
    ctl.failTmpRmOnce = true
    await expect(writeTextAtomically(join(tmpDir, 'rm-fail.txt'), '内容')).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(existsSync(join(tmpDir, 'rm-fail.txt'))).toBe(false)
  })

  it('rename 前几次失败后重试成功：最终落盘且无 tmp 残留', async () => {
    ctl.renameFailTimes = C().limits.atomicWriteRenameRetries - 1
    const target = join(tmpDir, 'retry-ok.txt')
    await writeTextAtomically(target, '重试后成功')
    expect(readFileSync(target, 'utf-8')).toBe('重试后成功')
    await expectNoTmpLeft(tmpDir, ['retry-ok.txt'])
  })

  it('rename 重试耗尽仍失败：抛错、目标未变更、无 tmp 残留', async () => {
    const target = join(tmpDir, 'retry-fail.txt')
    await writeFile(target, '原内容', 'utf-8')
    ctl.renameFailTimes = C().limits.atomicWriteRenameRetries
    await expect(writeTextAtomically(target, '新内容')).rejects.toMatchObject({ code: 'EBUSY' })
    // 原子性：提交失败时目标保持原内容，临时文件由 finally 清理
    expect(readFileSync(target, 'utf-8')).toBe('原内容')
    await expectNoTmpLeft(tmpDir, ['retry-fail.txt'])
  })
})

describe('readJsonSync', () => {
  it('正常读取合法 JSON 文件', () => {
    const filePath = join(tmpDir, 'sync.json')
    writeFileSync(filePath, JSON.stringify({ key: '同步值' }), 'utf-8')
    expect(readJsonSync(filePath, {})).toEqual({ key: '同步值' })
  })

  it('文件不存在时返回默认值（ENOENT 静默）', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(readJsonSync(join(tmpDir, '不存在.json'), { d: 1 })).toEqual({ d: 1 })
    // ENOENT 属预期路径，不留痕
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('内容损坏时留痕后返回默认值', () => {
    const filePath = join(tmpDir, 'bad.json')
    writeFileSync(filePath, '这不是JSON', 'utf-8')
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(readJsonSync(filePath, null)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('writeJsonSync', () => {
  it('正常写入：目录自动创建、内容格式化落盘', () => {
    const filePath = join(tmpDir, 'deep', 'dir', 'out.json')
    writeJsonSync(filePath, { name: '同步写' })
    expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ name: '同步写' })
  })

  it('覆盖写入已有文件', () => {
    const filePath = join(tmpDir, 'ow.json')
    writeJsonSync(filePath, { v: 1 })
    writeJsonSync(filePath, { v: 2 })
    expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ v: 2 })
  })

  it('wx 写入因 EEXIST 失败时抛出且不清理临时文件', () => {
    ctl.failTmpWriteOnceWithEexist = true
    expect(() => writeJsonSync(join(tmpDir, 'e.json'), { v: 1 })).toThrowError(
      expect.objectContaining({ code: 'EEXIST' }),
    )
    expect(existsSync(join(tmpDir, 'e.json'))).toBe(false)
    // EEXIST：tmp 归并发写入者所有，不得删除
    const entries = readdirSyncDir()
    expect(entries.filter(n => n.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
  })

  it('wx 写入因非 EEXIST 失败时清理独占创建的临时文件', () => {
    ctl.failTmpWriteSync = true
    expect(() => writeJsonSync(join(tmpDir, 'io.json'), { v: 1 })).toThrowError(
      expect.objectContaining({ code: 'EIO' }),
    )
    // finally 清理半截文件：目标未创建、目录无 tmp 残留
    expect(existsSync(join(tmpDir, 'io.json'))).toBe(false)
    const entries = readdirSyncDir()
    expect(entries.filter(n => n.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
  })

  it('renameSync 失败时抛出原始错误并清理临时文件，目标保持原内容', () => {
    const filePath = join(tmpDir, 'rn.json')
    writeJsonSync(filePath, { v: 1 })
    ctl.failRenameSyncOnce = true
    expect(() => writeJsonSync(filePath, { v: 2 })).toThrowError(expect.objectContaining({ code: 'EPERM' }))
    expect(JSON.parse(readFileSync(filePath, 'utf-8'))).toEqual({ v: 1 })
    expect(readdirSyncDir().filter(n => n.startsWith(C().paths.atomicWriteTmpPrefix))).toEqual([])
  })

  it('finally 清理失败（rmSync EBUSY）被吞噬，不掩盖原始错误', () => {
    ctl.failNonEexistOnce = true
    ctl.failTmpRmSyncOnce = true
    // 原始错误（ENOSPC）必须原样抛出；rmSync 的 EBUSY 不得替换它
    expect(() => writeJsonSync(join(tmpDir, 'swallow.json'), { v: 1 })).toThrowError(
      expect.objectContaining({ code: 'ENOSPC' }),
    )
    expect(existsSync(join(tmpDir, 'swallow.json'))).toBe(false)
  })
})

/** 读取临时目录条目（同步版断言辅助） */
function readdirSyncDir(): string[] {
  return readdirSync(tmpDir)
}
