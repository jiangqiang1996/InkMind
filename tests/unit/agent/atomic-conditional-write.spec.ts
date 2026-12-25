/**
 * 原子条件写（agent/atomic-conditional-write.ts）单测：
 *
 * 契约面：
 * - 路径围栏：非法相对路径（越界/绝对/含 NUL）在进锁前即中文拒绝；
 * - 目标锁定：章节被锁定时按 entryLocked 拒绝写入；
 * - CAS：expectedContent 缺省走「目标必须仍不存在」的 hard-link no-replace 发布；
 *   expectedContent 提供走「内容 + 文件身份」双复核的 rename 替换；
 * - 竞态窗口：检查后目标被创建（link EEXIST / 复核发现已存在）一律按漂移拒绝，绝不覆盖用户改动；
 * - 身份漂移：目标在校验与提交之间从普通文件变成非普通文件时按「写入目标不是普通文件」失败关闭；
 * - 重试：link/rename 命中 EPERM/EBUSY 走有界退避重试；配置被污染成非数值时明确失败关闭。
 *
 * 竞态注入手法：部分 mock node:fs / node:fs/promises（其余导出委托真实实现），
 * 只在命中本用例目标路径时改变行为，模拟「检查与提交之间」的外部写入。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { C, setAppConstants } from '@shared/app-config'
import type { AppConstants } from '@shared/app-constants'
import { INKMIND_DIR } from '@shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockLinkSync, mockRenameSync, mockLstatSync, mockMkdir, mockOpen, mockUnlink, realFs, realFsPromises } = vi.hoisted(() => ({
  mockLinkSync: vi.fn(),
  mockRenameSync: vi.fn(),
  mockLstatSync: vi.fn(),
  mockMkdir: vi.fn(),
  mockOpen: vi.fn(),
  mockUnlink: vi.fn(),
  realFs: {} as Record<string, unknown>,
  realFsPromises: {} as Record<string, unknown>,
}))

// 同步 IO：只改写 link/rename/lstat 三个可注入点，其余委托真实实现
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof Fs>()
  realFs.linkSync = actual.linkSync
  realFs.renameSync = actual.renameSync
  realFs.lstatSync = actual.lstatSync
  realFs.writeFileSync = actual.writeFileSync
  mockLinkSync.mockImplementation((...args: unknown[]) => (realFs.linkSync as (...a: unknown[]) => unknown)(...args))
  mockRenameSync.mockImplementation((...args: unknown[]) => (realFs.renameSync as (...a: unknown[]) => unknown)(...args))
  mockLstatSync.mockImplementation((...args: unknown[]) => (realFs.lstatSync as (...a: unknown[]) => unknown)(...args))
  return { ...actual, linkSync: mockLinkSync, renameSync: mockRenameSync, lstatSync: mockLstatSync }
})

// 异步 IO：mkdir/open/unlink 三个可注入点（writeTemporary 与父目录创建）
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>()
  realFsPromises.mkdir = actual.mkdir
  realFsPromises.open = actual.open
  realFsPromises.unlink = actual.unlink
  mockMkdir.mockImplementation((...args: unknown[]) => (realFsPromises.mkdir as (...a: unknown[]) => unknown)(...args))
  mockOpen.mockImplementation((...args: unknown[]) => (realFsPromises.open as (...a: unknown[]) => unknown)(...args))
  mockUnlink.mockImplementation((...args: unknown[]) => (realFsPromises.unlink as (...a: unknown[]) => unknown)(...args))
  return { ...actual, mkdir: mockMkdir, open: mockOpen, unlink: mockUnlink }
})

import { writeTextAtomicallyIfUnchanged } from '../../../src/main/agent/atomic-conditional-write.js'
import { evictWorkspaceRealPath } from '../../../src/main/fs/workspace-path-guard.js'
import { evictStatusStoreCache, STATUS_SCHEMA_VERSION } from '../../../src/main/fs/status-store.js'

const factoryConstants = JSON.parse(JSON.stringify(C())) as AppConstants
const TARGET = '正文/第一章.txt'

let workspace: string
let targetAbs: string

/** 目标父目录不存在时的写入（首次发布语义） */
async function seedFresh(): Promise<void> {
  await mkdir(join(workspace, '正文'), { recursive: true })
  targetAbs = join(workspace, '正文', '第一章.txt')
}

/** 临时文件残留检查：写完（含失败路径）不得留下 .tmp- 前缀的孤儿文件 */
async function tempLeftovers(): Promise<string[]> {
  const entries = await readdir(join(workspace, '正文')).catch(() => [] as string[])
  return entries.filter(name => name.startsWith(C().paths.atomicWriteTmpPrefix))
}

/** errno 形态的错��（NodeJS.ErrnoException 的 code 是可重试/不可重试判定的唯一依据） */
function errno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'inkmind-atomic-'))
  evictWorkspaceRealPath(workspace)
  evictStatusStoreCache(workspace)
  mockLinkSync.mockClear()
  mockRenameSync.mockClear()
  mockLstatSync.mockClear()
  mockMkdir.mockClear()
  mockOpen.mockClear()
  mockUnlink.mockClear()
  mockLinkSync.mockImplementation((...args: unknown[]) => (realFs.linkSync as (...a: unknown[]) => unknown)(...args))
  mockRenameSync.mockImplementation((...args: unknown[]) => (realFs.renameSync as (...a: unknown[]) => unknown)(...args))
  mockLstatSync.mockImplementation((...args: unknown[]) => (realFs.lstatSync as (...a: unknown[]) => unknown)(...args))
  mockMkdir.mockImplementation((...args: unknown[]) => (realFsPromises.mkdir as (...a: unknown[]) => unknown)(...args))
  mockOpen.mockImplementation((...args: unknown[]) => (realFsPromises.open as (...a: unknown[]) => unknown)(...args))
  mockUnlink.mockImplementation((...args: unknown[]) => (realFsPromises.unlink as (...a: unknown[]) => unknown)(...args))
})

afterEach(async () => {
  setAppConstants(factoryConstants)
  evictWorkspaceRealPath(workspace)
  evictStatusStoreCache(workspace)
  await rmWithRetry(workspace)
})

describe('路径与锁定前置门', () => {
  it.each([
    ['越界相对路径', '../越界.txt'],
    ['绝对路径', join(tmpdir(), 'inkmind-absolute.txt')],
    ['含 NUL 的路径', '正文/第一章\0.txt'],
  ])('%s：进锁前即中文拒绝，不落任何文件', async (_label, path) => {
    await seedFresh()
    await expect(writeTextAtomicallyIfUnchanged(workspace, path, '正文内容')).rejects.toThrow('写入目标路径无效')
    expect(mockOpen, '非法路径不应创建临时文件').not.toHaveBeenCalled()
    expect(await tempLeftovers()).toEqual([])
  })

  it('章节处于锁定态：按 entryLocked 中文拒绝写入（状态台账为准）', async () => {
    await seedFresh()
    await mkdir(join(workspace, INKMIND_DIR), { recursive: true })
    await writeFile(
      join(workspace, '.inkmind', C().paths.novelStatusFile),
      JSON.stringify({
        schemaVersion: STATUS_SCHEMA_VERSION,
        files: { [TARGET]: { status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' } },
      }),
      'utf-8',
    )

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '正文内容', '')).rejects.toThrow(C().uiMessages.entryLocked)

    // 目标既没被创建也没被改写
    await expect(readFile(targetAbs, 'utf-8')).rejects.toThrow()
    expect(await tempLeftovers()).toEqual([])
  })
})

describe('CAS 发布与漂移拒绝', () => {
  it('expectedContent 缺省 + 目标不存在：hard-link 原子发布并返回 created', async () => {
    await seedFresh()
    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')
    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
    expect(mockLinkSync, '新建走 hard-link 的 no-replace 语义').toHaveBeenCalledTimes(1)
    expect(await tempLeftovers()).toEqual([])
  })

  it('expectedContent 缺省 + 目标已存在：按漂移拒绝，不覆盖磁盘内容', async () => {
    await seedFresh()
    await writeFile(targetAbs, '用户原稿', 'utf-8')

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文')).rejects.toThrow(C().uiMessages.writeConflictDetected)

    expect(await readFile(targetAbs, 'utf-8')).toBe('用户原稿')
    expect(await tempLeftovers()).toEqual([])
  })

  it('expectedContent 提供 + 内容一致：rename 原子替换并返回 replaced', async () => {
    await seedFresh()
    await writeFile(targetAbs, '原始内容', 'utf-8')

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '改写后内容', '原始内容')

    expect(result).toBe('replaced')
    expect(await readFile(targetAbs, 'utf-8')).toBe('改写后内容')
    expect(mockRenameSync).toHaveBeenCalledTimes(1)
    expect(await tempLeftovers()).toEqual([])
  })

  it('expectedContent 提供 + 内容已被外部改动：按漂移拒绝，磁盘现状保留', async () => {
    await seedFresh()
    await writeFile(targetAbs, '用户又改了一遍', 'utf-8')

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文', '原始内容')).rejects.toThrow(C().uiMessages.writeConflictDetected)

    expect(await readFile(targetAbs, 'utf-8')).toBe('用户又改了一遍')
    expect(mockRenameSync, '漂移时不得进入 rename 提交点').not.toHaveBeenCalled()
    expect(await tempLeftovers()).toEqual([])
  })

  it('expectedContent 提供 + 目标已被删除：按漂移拒绝（不复用新写语义）', async () => {
    await seedFresh()
    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文', '原始内容')).rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await tempLeftovers()).toEqual([])
  })

  it('检查后用户创建同名文件：提交点复核命中已存在 → 漂移拒绝，临时文件清理干净', async () => {
    await seedFresh()
    // 注入点：父目录创建成功后落一个同名文件，模拟「检查后、提交前」用户新建
    mockMkdir.mockImplementation(async (dir: unknown, options: unknown) => {
      const result = await (realFsPromises.mkdir as (...a: unknown[]) => unknown)(dir, options)
      if (dir === join(workspace, '正文')) await writeFile(targetAbs, '用户抢先建的', 'utf-8')
      return result
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文')).rejects.toThrow(C().uiMessages.writeConflictDetected)

    expect(await readFile(targetAbs, 'utf-8')).toBe('用户抢先建的')
    expect(mockLinkSync, '复核已判漂移，不应进入 link 提交点').not.toHaveBeenCalled()
    expect(await tempLeftovers()).toEqual([])
  })

  it('复核通过后目标仍被抢占：link 命中 EEXIST → 漂移拒绝（no-replace 语义生效）', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation((from: string, to: string) => {
      ;(realFs.writeFileSync as unknown as (p: string, d: string, e: string) => void)(to, '提交瞬间抢占', 'utf-8')
      ;(realFs.linkSync as (...a: unknown[]) => unknown)(from, to)
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文')).rejects.toThrow(C().uiMessages.writeConflictDetected)

    expect(await readFile(targetAbs, 'utf-8')).toBe('提交瞬间抢占')
    expect(await tempLeftovers()).toEqual([])
  })

  it('目标在校验与提交之间从普通文件变成目录：按「写入目标不是普通文件」失败关闭', async () => {
    await seedFresh()
    await writeFile(targetAbs, '原始内容', 'utf-8')
    // lstat 对该目标：第一次（围栏校验）返回真实文件，其后一律返回目录形态，
    // 模拟文件被删除并由同名目录顶替的 TOCTOU 场景
    let probes = 0
    mockLstatSync.mockImplementation((path: string, options: unknown) => {
      if (path !== targetAbs) return (realFs.lstatSync as (...a: unknown[]) => unknown)(path, options)
      probes += 1
      if (probes === 1) return (realFs.lstatSync as (...a: unknown[]) => unknown)(path, options)
      const dirStat = (realFs.lstatSync as (p: string) => Fs.Stats)(join(workspace, '正文'))
      return options ? Object.assign(Object.create(Object.getPrototypeOf(dirStat)), dirStat) : dirStat
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '改写后内容', '原始内容')).rejects.toThrow('写入目标不是普通文件')
    // 身份漂移在 rename 提交点之前被拦下
    expect(mockRenameSync).not.toHaveBeenCalled()
  })

  it('目标在校验与提交之间变成非普通文件（新建语义）：CAS 复核同样按身份异常失败关闭', async () => {
    await seedFresh()
    let probes = 0
    mockLstatSync.mockImplementation((path: string, options: unknown) => {
      if (path !== targetAbs) return (realFs.lstatSync as (...a: unknown[]) => unknown)(path, options)
      probes += 1
      // 围栏放行（目标不存在）；此后 lstat 一律抛非 ENOENT 错误模拟句柄失效
      if (probes === 1) throw Object.assign(new Error('不存在') as NodeJS.ErrnoException, { code: 'ENOENT' })
      throw Object.assign(new Error('句柄失效') as NodeJS.ErrnoException, { code: 'EBADF' })
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('句柄失效')
    expect(mockLinkSync).not.toHaveBeenCalled()
    expect(await tempLeftovers()).toEqual([])
  })
})

describe('临时文件与提交点容错', () => {
  it('临时文件写入失败：关闭句柄、清理临时文件后把原始错误抛给调用方', async () => {
    await seedFresh()
    mockOpen.mockImplementation(async (path: string, flags: string) => {
      const handle = await (realFsPromises.open as (...a: unknown[]) => Promise<{ close: () => Promise<void> }>)(path, flags)
      return {
        writeFile: async () => { throw errno('ENOSPC', '磁盘空间不足') },
        sync: async () => {},
        close: () => handle.close(),
      }
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('磁盘空间不足')

    expect(await tempLeftovers(), '写入失败的临时文件必须被清理').toEqual([])
    expect(mockLinkSync).not.toHaveBeenCalled()
  })

  it('临时文件写入失败且句柄关闭与清理也失败：按原始写入错误收口，清理失败留痕', async () => {
    await seedFresh()
    mockOpen.mockImplementation(async (path: string, flags: string) => {
      const handle = await (realFsPromises.open as typeof FsPromises.open)(path, flags)
      return {
        writeFile: async () => { throw errno('ENOSPC', '磁盘空间不足') },
        sync: async () => {},
        close: async () => {
          await handle.close()
          throw new Error('句柄已失效')
        },
      }
    })
    mockUnlink.mockRejectedValue(Object.assign(new Error('文件被占用'), { code: 'EPERM' }))

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('磁盘空间不足')

    // 清理失败只留痕不改口径：调用方拿到的仍是真实的写入失败原因
    expect(mockUnlink).toHaveBeenCalledTimes(1)
  })

  it('正常路径下句柄关闭失败：不影响提交结果（内容已落盘）', async () => {
    await seedFresh()
    mockOpen.mockImplementation(async (path: string, flags: string) => {
      const handle = await (realFsPromises.open as (...a: unknown[]) => Promise<{ writeFile: (d: string, e: string) => Promise<void>; sync: () => Promise<void>; close: () => Promise<void> }>)(path, flags)
      return {
        writeFile: (data: string, encoding: string) => handle.writeFile(data, encoding),
        sync: () => handle.sync(),
        close: async () => {
          await handle.close()
          throw new Error('关闭回报失败')
        },
      }
    })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
    expect(await tempLeftovers()).toEqual([])
  })

  it('临时文件清理失败（非 ENOENT）：提交结果照常返回，失败留痕', async () => {
    await seedFresh()
    mockUnlink.mockImplementation(async (path: string) => {
      if (typeof path === 'string' && path.includes(C().paths.atomicWriteTmpPrefix)) throw errno('EPERM', '文件被占用')
      await (realFsPromises.unlink as (...a: unknown[]) => unknown)(path)
    })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
  })

  it('link 命中可重试错误（EBUSY）：有界退避后重试成功', async () => {
    await seedFresh()
    let attempts = 0
    mockLinkSync.mockImplementation((...args: unknown[]) => {
      attempts += 1
      if (attempts === 1) throw errno('EBUSY', '文件被杀毒软件占用')
      return (realFs.linkSync as (...a: unknown[]) => unknown)(...args)
    })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(attempts).toBe(2)
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
  })

  it('link 命中不可重试错误：直接失败关闭，不做退避重试', async () => {
    await seedFresh()
    let attempts = 0
    mockLinkSync.mockImplementation(() => {
      attempts += 1
      throw errno('EXDEV', '跨设备')
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('跨设备')
    expect(attempts, '不可重试错误不应重试').toBe(1)
    expect(await tempLeftovers()).toEqual([])
  })

  it('rename 命中可重试错误（EPERM）：有界退避后重试成功', async () => {
    await seedFresh()
    await writeFile(targetAbs, '原始内容', 'utf-8')
    let attempts = 0
    mockRenameSync.mockImplementation((...args: unknown[]) => {
      attempts += 1
      if (attempts === 1) throw errno('EPERM', '被其它进程占用')
      return (realFs.renameSync as (...a: unknown[]) => unknown)(...args)
    })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '改写后内容', '原始内容')

    expect(result).toBe('replaced')
    expect(attempts).toBe(2)
    expect(await readFile(targetAbs, 'utf-8')).toBe('改写后内容')
  })

  it('rename 一路命中可重试错误直至重试耗尽：按最后一次错误失败关闭，磁盘内容保留', async () => {
    await seedFresh()
    await writeFile(targetAbs, '原始内容', 'utf-8')
    let attempts = 0
    mockRenameSync.mockImplementation(() => {
      attempts += 1
      throw errno('EBUSY', `第 ${attempts} 次被占用`)
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '改写后内容', '原始内容')).rejects.toThrow(`第 ${C().limits.atomicWriteRenameRetries} 次被占用`)

    expect(attempts).toBe(C().limits.atomicWriteRenameRetries)
    expect(await readFile(targetAbs, 'utf-8')).toBe('原始内容')
    expect(await tempLeftovers()).toEqual([])
  })

  it('重试次数配置被污染成非数值：提交循环不执行，明确失败关闭（绝不静默当作已写入）', async () => {
    await seedFresh()
    const polluted = JSON.parse(JSON.stringify(C())) as AppConstants
    polluted.limits.atomicWriteRenameRetries = Number.NaN
    setAppConstants(polluted)

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('原子条件写重试耗尽')

    await expect(readFile(targetAbs, 'utf-8')).rejects.toThrow()
    expect(mockLinkSync).not.toHaveBeenCalled()
  })
})

describe('硬链接不可用卷的回退（FAT/exFAT/网络盘）', () => {
  it('link 报 ENOTSUP：独占创建回退仍以 no-replace 语义发布成功', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('ENOTSUP', 'operation not supported') })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
    expect(await tempLeftovers()).toEqual([])
  })

  it('回退路径同样守 no-replace：外部抢先创建时按漂移拒绝，不覆盖对方内容', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('ENOTSUP', 'operation not supported') })
    let openCalls = 0
    mockOpen.mockImplementation(async (path: unknown, flags: unknown) => {
      openCalls += 1
      // 第 1 次是临时文件写入；第 2 次（独占创建发布点）前模拟外部进程抢先落盘
      if (openCalls === 2) await writeFile(String(path), '外部抢先内容', 'utf-8')
      return (realFsPromises.open as (...a: unknown[]) => unknown)(path, flags)
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, 'AI 新正文')).rejects.toThrow(C().uiMessages.writeConflictDetected)

    expect(await readFile(targetAbs, 'utf-8')).toBe('外部抢先内容')
    expect(await tempLeftovers()).toEqual([])
  })

  it('link 持续 EPERM（重试耗尽）：最终仍走回退发布，不把整次写入判失败', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('EPERM', 'operation not permitted') })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
    expect(await tempLeftovers()).toEqual([])
  })

  it('回退独占创建失败（非 EEXIST）：原样上抛（如 EACCES）', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('ENOTSUP', 'operation not supported') })
    let openCalls = 0
    mockOpen.mockImplementation(async (path: unknown, flags: unknown) => {
      openCalls += 1
      if (openCalls === 2) throw errno('EACCES', '拒绝访问')
      return (realFsPromises.open as (...a: unknown[]) => unknown)(path, flags)
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('拒绝访问')
  })

  it('回退写入失败：清理半成品（close 与 unlink 失败只留痕）并上抛原错误', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('ENOTSUP', 'operation not supported') })
    let openCalls = 0
    mockOpen.mockImplementation(async (path: unknown, flags: unknown) => {
      openCalls += 1
      if (openCalls === 2) {
        return {
          writeFile: async () => { throw errno('EIO', '写盘故障') },
          sync: async () => undefined,
          close: async () => { throw errno('EBUSY', '关闭故障') },
        }
      }
      return (realFsPromises.open as (...a: unknown[]) => unknown)(path, flags)
    })
    mockUnlink.mockImplementation(async (path: unknown) => {
      if (String(path) === targetAbs) throw errno('EBUSY', '删除故障')
      return (realFsPromises.unlink as (...a: unknown[]) => unknown)(path)
    })

    await expect(writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')).rejects.toThrow('写盘故障')
    expect(await tempLeftovers()).toEqual([])
  })

  it('回退成功后 close 失败：只留痕，结果仍是 created', async () => {
    await seedFresh()
    mockLinkSync.mockImplementation(() => { throw errno('ENOTSUP', 'operation not supported') })
    let openCalls = 0
    mockOpen.mockImplementation(async (path: unknown, flags: unknown) => {
      openCalls += 1
      if (openCalls === 2) {
        return {
          writeFile: async (content: string) => { await writeFile(String(path), content, 'utf-8') },
          sync: async () => undefined,
          close: async () => { throw errno('EBUSY', '关闭故障') },
        }
      }
      return (realFsPromises.open as (...a: unknown[]) => unknown)(path, flags)
    })

    const result = await writeTextAtomicallyIfUnchanged(workspace, TARGET, '第一章正文')

    expect(result).toBe('created')
    expect(await readFile(targetAbs, 'utf-8')).toBe('第一章正文')
    expect(await tempLeftovers()).toEqual([])
  })
})
