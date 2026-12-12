/**
 * 版本历史仓库（agent/version-repository.ts）历史目录树围栏补充分支：
 *
 * assertSafeGitTree 是历史对象目录的安全围栏（拒绝 symlink/junction/非普通文件、确认目录真实身份
 * 仍在历史根内）。它先走同步围栏（workspace-path-guard 的 assertCanonicalPathWithinRoot，内部用
 * node:fs 的 lstatSync），再走异步 readdir（目录项类型取 dirent）+ lstat/realpath；两层之间的外部
 * 改动（TOCTOU）正是各条拒绝分支要挡的场景，本文件用**部分 mock**（其余导出委托真实实现、只在命中
 * 目标路径时改变行为）逐条触达。
 *
 * load() 的历史目录准备阶段另有三条：
 * - 工作空间根不可解析等非「链接/越界」错误原样上抛（不被改写成中文围栏文案）；
 * - 工作空间配置目录本身是链接时按「历史目录必须是工作区内的普通目录」拒绝；
 * - 配置目录 lstat 抛非 ENOENT 错误（权限类）原样上抛。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { VersionRepository } from '../../../../src/main/agent/version-repository.js'
import { C, setAppConstants } from '../../../../src/shared/app-config.js'
import type { AppConstants } from '../../../../src/shared/app-constants.js'
import { INKMIND_DIR } from '../../../../src/shared/protocol.js'
import { evictWorkspaceRealPath } from '../../../../src/main/fs/workspace-path-guard.js'
import { rmWithRetry } from '../../../helpers/cleanup'

const { mockLstatSync, mockLstat, mockRealdir, mockReaddir, realFs, realFsPromises } = vi.hoisted(() => ({
  mockLstatSync: vi.fn(),
  mockLstat: vi.fn(),
  mockRealdir: vi.fn(),
  mockReaddir: vi.fn(),
  realFs: {} as { lstatSync?: typeof Fs.lstatSync },
  realFsPromises: {} as { lstat?: typeof FsPromises.lstat; realpath?: typeof FsPromises.realpath; readdir?: typeof FsPromises.readdir },
}))

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

// 同步 IO：只改写 lstatSync（同步围栏的可注入点），其余委托真实实现
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  realFs.lstatSync = actual.lstatSync
  mockLstatSync.mockImplementation(actual.lstatSync as never)
  return { ...actual, default: actual, lstatSync: mockLstatSync }
})

// 异步 IO：lstat/realpath/readdir 三个可注入点（围栏检查之后的第二道）
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  realFsPromises.lstat = actual.lstat
  realFsPromises.realpath = actual.realpath
  realFsPromises.readdir = actual.readdir
  mockLstat.mockImplementation(actual.lstat as never)
  mockRealdir.mockImplementation(actual.realpath as never)
  mockReaddir.mockImplementation(actual.readdir as never)
  return { ...actual, default: actual, lstat: mockLstat, realpath: mockRealdir, readdir: mockReaddir }
})

const factoryConstants = JSON.parse(JSON.stringify(C())) as AppConstants

let cwd: string

/** 造一个 stat 形态变体：复用真实 Stats 的字段，只替换判定方法 */
function statAs(real: Stats, overrides: Partial<Stats>): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(real)) as Stats, real, overrides)
}

/** 造一个 readdir dirent 形态变体：只实现围栏判定用到的三个方法（等价于真实 Dirent 的对外契约）。
 *  不传任何标记 = 类型不明（个别文件系统返回 UNKNOWN），围栏会回退到 lstat 逐项判定。 */
function direntOf(name: string, flags: { link?: boolean; dir?: boolean; file?: boolean }): {
  name: string
  isSymbolicLink: () => boolean
  isDirectory: () => boolean
  isFile: () => boolean
} {
  return {
    name,
    isSymbolicLink: () => flags.link === true,
    isDirectory: () => flags.dir === true,
    isFile: () => flags.file === true,
  }
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-ver-guard-'))
  evictWorkspaceRealPath(cwd)
  mockLstatSync.mockReset()
  mockLstatSync.mockImplementation(realFs.lstatSync as never)
  mockLstat.mockReset()
  mockLstat.mockImplementation(realFsPromises.lstat as never)
  mockRealdir.mockReset()
  mockRealdir.mockImplementation(realFsPromises.realpath as never)
  mockReaddir.mockReset()
  mockReaddir.mockImplementation(realFsPromises.readdir as never)
  setAppConstants(factoryConstants)
})

afterEach(async () => {
  setAppConstants(factoryConstants)
  evictWorkspaceRealPath(cwd)
  vi.restoreAllMocks()
  await rmWithRetry(cwd)
})

describe('历史目录树围栏（assertSafeGitTree）', () => {
  let repository: VersionRepository
  let gitdir: string

  beforeEach(async () => {
    repository = new VersionRepository(cwd, '小说甲')
    gitdir = repository.gitdir
    await repository.initialize()
  })

  it('对照组：正常历史目录可加载，围栏逐层放行', async () => {
    const versions = await new VersionRepository(cwd, '小说甲').listVersions()
    expect(versions.items).toEqual([])
  })

  it('子目录在同步围栏阶段已消失：跳过该子树检查（readdir 之后被删除的历史对象目录）', async () => {
    const objectsDir = join(gitdir, 'objects')
    // 同步围栏对该目录报 ENOENT（已被人删掉），异步 readdir 仍按目录枚举到达它
    mockLstatSync.mockImplementation(((target: string, options: unknown) => {
      if (target === objectsDir) {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
      }
      return (realFs.lstatSync as (...a: unknown[]) => unknown)(target, options)
    }) as never)

    const versions = await new VersionRepository(cwd, '小说甲').listVersions()

    expect(mockLstatSync, '同步围栏确实探到了该对象目录').toHaveBeenCalledWith(objectsDir)
    expect(versions.items).toEqual([])
  })

  it('子目录在父目录枚举后被换成链接：按「历史目录必须是普通目录」失败关闭', async () => {
    const objectsDir = join(gitdir, 'objects')
    // 父目录 readdir 的 dirent 说是普通目录，进入该子目录复核时它已被换成链接（TOCTOU）
    mockLstat.mockImplementation((async (target: string, options: unknown) => {
      if (target === objectsDir) {
        const real = await (realFsPromises.lstat as (p: string) => Promise<Stats>)(objectsDir)
        return statAs(real, { isSymbolicLink: () => true, isDirectory: () => false })
      }
      return (realFsPromises.lstat as (...a: unknown[]) => Promise<unknown>)(target, options)
    }) as never)

    await expect(new VersionRepository(cwd, '小说甲').listVersions()).rejects.toThrow('历史目录必须是普通目录')
  })

  it('历史目录真实路径被解析到工作空间根外：按「历史目录真实路径越界」失败关闭', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-ver-outside-'))
    try {
      mockRealdir.mockImplementation((async (target: string) => {
        if (target === gitdir) return outside
        return (realFsPromises.realpath as (p: string) => Promise<string>)(target)
      }) as never)

      await expect(new VersionRepository(cwd, '小说甲').listVersions()).rejects.toThrow('历史目录真实路径越界')
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('历史子树 readdir 抛非权限类错误：原样上抛（不静默跳过整棵子树）', async () => {
    const objectsDir = join(gitdir, 'objects')
    mockReaddir.mockImplementation((async (target: string, options: unknown) => {
      if (target === objectsDir) {
        throw Object.assign(new Error('不是目录'), { code: 'ENOTDIR' })
      }
      return (realFsPromises.readdir as (...a: unknown[]) => Promise<unknown>)(target, options)
    }) as never)

    // 权限类错误走「跳过子树」分支（已覆盖）；非权限类错误必须原样上抛，不静默放过整棵子树
    await expect(new VersionRepository(cwd, '小说甲').listVersions()).rejects.toThrow('不是目录')
  })

  it('历史目录下出现链接条目：按「历史目录树包含链接」失败关闭', async () => {
    const marker = join(gitdir, 'marker.txt')
    await writeFile(marker, '对象', 'utf-8')
    mockReaddir.mockImplementation((async (target: string, options: unknown) => {
      const real = await (realFsPromises.readdir as (...a: unknown[]) => Promise<unknown>)(target, options)
      // 链接在 readdir 的 dirent 层即带符号（Windows 上 junction 也按 SYMBOLIC_LINK 上报）
      if (target === gitdir) {
        return (real as any[]).map((entry: any) => entry.name === 'marker.txt' ? direntOf('marker.txt', { link: true }) : entry)
      }
      return real
    }) as never)

    await expect(new VersionRepository(cwd, '小说甲').listVersions())
      .rejects.toThrow(`历史目录树包含链接：${marker}`)
  })

  it('历史目录下出现既非目录也非普通文件的条目：按「历史目录树包含非普通文件」失败关闭', async () => {
    const marker = join(gitdir, 'marker.txt')
    await writeFile(marker, '对象', 'utf-8')
    // dirent 类型不明（个别文件系统返回 UNKNOWN）→ 回退 lstat 逐项判定，lstat 说它不是普通文件即拒绝
    mockReaddir.mockImplementation((async (target: string, options: unknown) => {
      const real = await (realFsPromises.readdir as (...a: unknown[]) => Promise<unknown>)(target, options)
      if (target === gitdir) {
        return (real as any[]).map((entry: any) => entry.name === 'marker.txt' ? direntOf('marker.txt', {}) : entry)
      }
      return real
    }) as never)
    mockLstat.mockImplementation((async (target: string, options: unknown) => {
      if (target === marker) {
        const real = await (realFsPromises.lstat as (p: string) => Promise<Stats>)(marker)
        return statAs(real, { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false })
      }
      return (realFsPromises.lstat as (...a: unknown[]) => Promise<unknown>)(target, options)
    }) as never)

    await expect(new VersionRepository(cwd, '小说甲').listVersions())
      .rejects.toThrow(`历史目录树包含非普通文件：${marker}`)
  })

  it('普通文件条目按 readdir 的 dirent 判定，不再逐项 lstat/realpath（性能契约）', async () => {
    // 普通文件既不是链接、父目录又已确认是「历史根内的真实目录」，其真实路径必然同在其内——
    // 「文件真实路径越界」仅对链接可达，而链接已在上层拒绝。逐项 syscall 是旧实现的主要成本
    // （实测 2231 条历史 = 10182 个对象文件 ≈2.7s/次），本契约钉死普通文件不再逐个 lstat/realpath。
    const marker = join(gitdir, 'marker.txt')
    await writeFile(marker, '对象', 'utf-8')
    const lstatCalls: string[] = []
    mockLstat.mockImplementation((async (target: string, options: unknown) => {
      lstatCalls.push(target)
      return (realFsPromises.lstat as (...a: unknown[]) => Promise<unknown>)(target, options)
    }) as never)

    await expect(new VersionRepository(cwd, '小说甲').listVersions()).resolves.toBeDefined()
    expect(lstatCalls).not.toContain(marker)
    expect(mockRealdir).not.toHaveBeenCalledWith(marker)
  })
})

describe('历史目录准备阶段（load）', () => {
  it('工作空间根不存在：原样上抛根错误（不被改写成历史目录围栏文案）', async () => {
    const missing = join(cwd, '不存在的书')
    const repository = new VersionRepository(missing, '小说乙')

    await expect(repository.initialize()).rejects.toThrow('工作空间根目录不存在')
    await expect(repository.initialize()).rejects.not.toThrow('历史目录必须是工作区内的普通目录')
  })

  it('历史目录配置在 .inkmind 之外且 .inkmind 是链接：按「历史目录必须是工作区内的普通目录」拒绝', async () => {
    // historyDir 被配置成逃出 .inkmind 的相对路径：此时对 gitdir 的预检不经过 .inkmind，
    // 配置目录本身的链接性质要到目录准备循环里才被裁决
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.paths.historyDir = `../${C().paths.historyDir}`
    setAppConstants(patched)
    const outsideDir = await mkdtemp(join(tmpdir(), 'inkmind-ver-hist-'))
    try {
      await symlink(outsideDir, join(cwd, INKMIND_DIR), 'junction')
      const repository = new VersionRepository(cwd, '小说丙')

      await expect(repository.initialize()).rejects.toThrow('历史目录必须是工作区内的普通目录')
    } finally {
      setAppConstants(factoryConstants)
      await rmWithRetry(outsideDir)
    }
  })

  it('历史目录配置在 .inkmind 之外且配置目录无法 lstat：原样上抛访问错误（不被改写成围栏文案）', async () => {
    // 与上一条同款前置（historyDir 逃出 .inkmind，预检不经过配置目录），但故障形态换成
    // 「配置目录不可访问」：这类错误不是链接/越界，必须原样上抛，供上层据实诊断
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.paths.historyDir = `../${C().paths.historyDir}`
    setAppConstants(patched)
    const agentDir = join(cwd, INKMIND_DIR)
    try {
      mockLstatSync.mockImplementation(((target: string, options: unknown) => {
        if (target === agentDir) throw Object.assign(new Error('拒绝访问'), { code: 'EACCES' })
        return (realFs.lstatSync as (...a: unknown[]) => unknown)(target, options)
      }) as never)
      const repository = new VersionRepository(cwd, '小说戊')

      await expect(repository.initialize()).rejects.toThrow(`路径无法访问：${agentDir}`)
      await expect(repository.initialize()).rejects.not.toThrow('历史目录必须是工作区内的普通目录')
    } finally {
      setAppConstants(factoryConstants)
    }
  })

  it('配置目录 lstat 抛权限类错误：原样上抛（不当作「不存在」重建目录）', async () => {    const agentDir = join(cwd, INKMIND_DIR)
    await mkdir(agentDir, { recursive: true })
    const repository = new VersionRepository(cwd, '小说丁')
    mockLstat.mockImplementation((async (target: string, options: unknown) => {
      if (target === agentDir) throw Object.assign(new Error('拒绝访问'), { code: 'EPERM' })
      return (realFsPromises.lstat as (...a: unknown[]) => Promise<unknown>)(target, options)
    }) as never)

    await expect(repository.initialize()).rejects.toThrow('拒绝访问')
    await expect(repository.initialize()).rejects.not.toThrow('历史目录必须是工作区内的普通目录')
  })
})
