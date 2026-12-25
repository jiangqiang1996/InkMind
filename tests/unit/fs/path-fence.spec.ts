/**
 * 工作空间路径围栏（镜像 src/main/fs/path-fence.ts）：
 * 工具层 read/write/propose_file_change、工作流循环上下文、目录清单扫描共用的唯一路径入口。
 * 覆盖词法归一、realpath 包含性、符号链接/junction 逃逸、ADS 拒绝与上溯早停各分支。
 * node:fs 以委托包装替换：仅 realpathSync 可注入一次性故障（Windows 下 ENOTDIR
 * 无法经真实 FS 稳定构造，非 ENOENT 上抛分支用 EACCES 桩触达）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { existsSync, symlinkSync } from 'node:fs'
import { basename, join, parse, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fs from 'node:fs'

const { mockRealpathSync, mockRealpathNative } = vi.hoisted(() => ({ mockRealpathSync: vi.fn(), mockRealpathNative: vi.fn() }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  // 委托包装：默认转发真实实现，测试内用 mockImplementationOnce 注入一次性故障
  mockRealpathSync.mockImplementation(actual.realpathSync as never)
  mockRealpathNative.mockImplementation(actual.realpathSync.native as never)
  ;(mockRealpathSync as unknown as { native: typeof mockRealpathNative }).native = mockRealpathNative
  return { ...actual, default: actual, realpathSync: mockRealpathSync }
})

import { validatePath, WorkspaceBoundaryError, canUseVirtualCwd } from '../../../src/main/fs/path-fence'
import { rmWithRetry } from '../../helpers/cleanup'

/** 找一个当前机器上不存在的盘符根（上溯到文件系统根仍 ENOENT 的场景） */
function freeDriveRoot(): string {
  for (const letter of 'ZYXWVUTSRQPONMLKJIHGFEDC') {
    const root = `${letter}:${sep}`
    if (!existsSync(root)) return root
  }
  throw new Error('测试环境无可用空盘符')
}

describe('validatePath 工作空间边界', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-path-fence-'))
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一章.txt'), '原文')
  })

  afterEach(async () => {
    await rmWithRetry(cwd)
  })

  it('解析工作空间相对路径并归一化为 POSIX 形式', () => {
    const target = validatePath(cwd, '正文/第一章.txt')
    expect(target.normalizedRel).toBe('正文/第一章.txt')
    expect(target.absPath).toBe(join(cwd, '正文', '第一章.txt'))
  })

  it('允许尚不存在的工作空间内路径（新建文件场景）', () => {
    const target = validatePath(cwd, '正文/新章节.txt')
    expect(target.normalizedRel).toBe('正文/新章节.txt')
  })

  it('canonicalRel 是围栏内的 realpath 逐段投影（symlink 指向工作空间内时跟随投影）', () => {
    const inner = join(cwd, '正文', '第一章.txt')
    expect(validatePath(cwd, '正文/第一章.txt').canonicalRel).toBe(relative(realpathOrSelf(cwd), realpathOrSelf(inner)).split('\\').join('/'))
  })

  it('拒绝 ../ 遍历逃逸：外部路径最多只读，不允许进入工具', () => {
    expect(() => validatePath(cwd, '../escape.md')).toThrow(WorkspaceBoundaryError)
    expect(() => validatePath(cwd, '正文/../../escape.md')).toThrow(WorkspaceBoundaryError)
  })

  it('拒绝工作空间外的绝对路径', () => {
    const external = resolve(cwd, '..', 'external.md')
    expect(() => validatePath(cwd, external)).toThrow(WorkspaceBoundaryError)
  })

  it('拒绝空路径与 NUL 字节', () => {
    expect(() => validatePath(cwd, '')).toThrow('路径无效')
    expect(() => validatePath(cwd, '正文\0第一章')).toThrow('路径无效')
  })

  // A29/OcrR06：相对路径段内的冒号是 NTFS 备用数据流（ADS）语义，读写会绕开文件级审阅/锁定
  it('拒绝含 ":" 的路径段（NTFS ADS 备用数据流）', () => {
    expect(() => validatePath(cwd, '正文/第一章.txt:zone.identifier')).toThrow('不允许 NTFS 备用数据流')
    expect(() => validatePath(cwd, '正文:stream/第一章.txt')).toThrow('不允许 NTFS 备用数据流')
    expect(() => validatePath(cwd, 'C:evil.txt')).toThrow()
  })
})

describe('validatePath 补充分支', () => {
  let wsRoot: string

  beforeEach(async () => {
    wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-path-fence-extra-'))
    await mkdir(join(wsRoot, 'sub'), { recursive: true })
    await writeFile(join(wsRoot, 'inner.txt'), '内部', 'utf-8')
  })

  afterEach(async () => {
    await rmWithRetry(wsRoot)
  })

  it('root 以分隔符结尾时仍正确判定包含性（pathIsWithin 前缀对齐）', () => {
    const target = validatePath(wsRoot + sep, join('sub', 'new.txt'))
    expect(target.normalizedRel).toBe('sub/new.txt')
    expect(target.absPath).toBe(join(wsRoot, 'sub', 'new.txt'))
  })

  it('realpath 逃逸（目录 junction 指向工作空间外）→ WorkspaceBoundaryError', async () => {
    const external = await mkdtemp(join(tmpdir(), 'inkmind-path-fence-ext-'))
    try {
      await writeFile(join(external, 'secret.txt'), '外部机密', 'utf-8')
      // Windows 目录 junction 不需要管理员权限；realpathSync 会解析到外部真实路径
      symlinkSync(external, join(wsRoot, 'link'), 'junction')
      expect(() => validatePath(wsRoot, 'link/secret.txt')).toThrow(WorkspaceBoundaryError)
    } finally {
      await rmWithRetry(external)
    }
  })

  it('realpathSync 抛出非 ENOENT 错误时原样上抛（不误报为越界）', () => {
    const eacces = Object.assign(new Error('权限拒绝'), { code: 'EACCES' })
    mockRealpathNative
      .mockImplementationOnce((...args: unknown[]) => mockRealpathNative.getMockImplementation()!(...args)) // boundary 归一（吞掉）
      .mockImplementationOnce(() => { throw eacces }) // nearestExistingRealPath(absPath)
    expect(() => validatePath(wsRoot, 'inner.txt')).toThrow('权限拒绝')
  })

  it('同一目录的 8.3 短名/长名拼写差异：native realpath 规范化后仍判在围栏内', () => {
    const original = mockRealpathNative.getMockImplementation()!
    const lexicalCwd = resolve(wsRoot)
    const aliasRoot = join(parse(lexicalCwd).root, 'inkmind-long-alias-workspace')
    mockRealpathNative.mockImplementation((target: Parameters<typeof mockRealpathNative>[0]) => {
      const raw = resolve(String(target))
      if (raw === lexicalCwd) return aliasRoot
      if (raw.startsWith(lexicalCwd + sep)) return join(aliasRoot, raw.slice(lexicalCwd.length + 1))
      if (raw === aliasRoot) return aliasRoot
      if (raw.startsWith(aliasRoot + sep)) return raw
      return original(target)
    })
    try {
      expect(validatePath(wsRoot, join(aliasRoot, 'sub', 'new.txt')).canonicalRel).toBe('sub/new.txt')
      expect(() => validatePath(wsRoot, join(aliasRoot, '..', 'outside.txt'))).toThrow(WorkspaceBoundaryError)
    } finally {
      mockRealpathNative.mockImplementation(original)
    }
  })

  it('上溯到文件系统根仍不存在（空盘符）→ WorkspaceBoundaryError', () => {
    expect(() => validatePath(freeDriveRoot(), 'file.txt')).toThrow(WorkspaceBoundaryError)
  })

  it('normalizedRel 为 ".."、以 "../" 开头、以 "/" 开头三种形态都拒绝', () => {
    const driveRoot = parse(wsRoot).root
    // 盘符根作为 cwd：'..' 解析后仍是根本身（nearest 命中），由 normalizedRel 检查拒绝
    expect(() => validatePath(driveRoot, '..')).toThrow(WorkspaceBoundaryError)
    // '/<根下第一段>'：resolve 到盘符根下真实存在的一级目录（nearest 命中），'/' 前缀拒绝
    const firstSegment = relative(driveRoot, tmpdir()).split(sep)[0]
    if (process.platform === 'win32') {
      expect(() => validatePath(driveRoot, '/' + firstSegment)).toThrow(WorkspaceBoundaryError)
    } else {
      // POSIX 上 / 是绝对根，根内绝对路径应还原为相对路径。
      expect(validatePath(wsRoot, join(wsRoot, 'inner.txt')).normalizedRel).toBe('inner.txt')
    }
    // '../<wsRoot 目录名>/inner.txt'：resolve 回工作空间内真实文件（nearest 命中），'../' 前缀拒绝
    expect(() => validatePath(wsRoot, `../${basename(wsRoot)}/inner.txt`)).toThrow(WorkspaceBoundaryError)
  })

  it('上溯途中越过工作空间根即判越界（词法早停，不继续向文件系统根上溯）', () => {
    // wsRoot/../ 已在围栏外：上溯到父目录时 pathIsWithin(root, parent) 失配即返回 null
    expect(() => validatePath(join(wsRoot, 'sub'), '../..')).toThrow(WorkspaceBoundaryError)
  })
})

describe('canUseVirtualCwd', () => {
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv
  })

  it('非测试环境恒为 false（生产 cwd 缺失时继续走真实围栏并拒绝）', () => {
    process.env.NODE_ENV = 'production'
    expect(canUseVirtualCwd(join(tmpdir(), 'inkmind-does-not-exist-'))).toBe(false)
  })

  it('测试环境下仅对不存在的虚拟 cwd 放行，真实存在的 cwd 仍走围栏', async () => {
    process.env.NODE_ENV = 'test'
    expect(canUseVirtualCwd(join(tmpdir(), 'inkmind-does-not-exist-'))).toBe(true)
    const real = await mkdtemp(join(tmpdir(), 'inkmind-virtual-cwd-'))
    try {
      expect(canUseVirtualCwd(real)).toBe(false)
    } finally {
      await rmWithRetry(real)
    }
  })
})

/** realpath 归一失败时回退词法值（与围栏自身的边界归一口径一致，便于断言） */
function realpathOrSelf(path: string): string {
  try {
    return mockRealpathNative.getMockImplementation()!(path) as string
  } catch {
    return path
  }
}
