/**
 * novel-ops 补充覆盖分片二（-extra2，方案 §2.1/§2.5/§五：随机目录 ID 与书籍信息更新）
 *
 * 覆盖点：
 * - generateNovelDirId：无碰撞直接返回 <前缀><hex> 格式 ID；existsSync 查重循环（前两次
 *   候选被占用后第三次成功）；连续 maxAttempts 次碰撞抛中文错误并 writeLog 留痕
 * - updateNovelMeta：改名（trim / 空回退占位名 / id 与 path 终身不变）、改作者名、
 *   author 空串=清除字段（回落全局默认作者名）、非法 novelId 拒绝、记录不存在抛中文错、
 *   未提供字段拒绝、锁内串行更新（并发改名/改作者名互不覆盖）
 * - getNovelRecord：path 缺失/非字符串/目录名与 id 不一致/非直接子目录的 canonical 守卫拒绝
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, stat, symlink } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import { C } from '../../../src/shared/app-config'
import type * as NodeFs from 'node:fs'
import type * as LoggerModule from '../../../src/main/logger.js'

const { mockExistsSync, mockRealpathSync, mockWriteLog, mockLstatSync } = vi.hoisted(() => ({
  mockExistsSync: vi.fn(),
  mockRealpathSync: vi.fn(),
  mockWriteLog: vi.fn(),
  mockLstatSync: vi.fn(),
}))

const actualFs = await vi.importActual<typeof NodeFs>('node:fs')

// 只替换 existsSync / realpathSync / lstatSync（generateNovelDirId 查重与 assertNovelPath 路径可信度判定的注入点），
// 其余 node:fs 导出保持真实
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
    realpathSync: (...args: unknown[]) => mockRealpathSync(...args),
    lstatSync: (...args: unknown[]) => mockLstatSync(...args),
  }
})

// node:fs/promises 部分 mock：仅 lstat 可受控（守卫逐段 lstat 通过后、rm 之前的身份复核注入点），
// 其余导出保持真实
const lstatCtl = vi.hoisted(() => ({
  rule: null as { suffix: string; mode: 'symlink' | 'file' } | null,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      const rule = lstatCtl.rule
      const key = String(args[0]).replace(/\\/g, '/')
      const info = await actual.lstat(...args)
      if (!rule || !key.endsWith(rule.suffix)) return info
      // 派生副本：以真实 Stats 为原型，仅改写形态判定（模拟守卫放行后条目被替换为链接/文件）
      const derived = Object.create(info) as typeof info & { isSymbolicLink: () => boolean; isFile: () => boolean }
      derived.isSymbolicLink = () => rule.mode === 'symlink'
      derived.isFile = () => rule.mode === 'file'
      return derived as typeof info
    }) as typeof actual.lstat,
  }
})

// importOriginal 展开保留真实导出（installConsoleHook 等消费方不受影响），仅 writeLog 替换为 spy
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

import { generateNovelDirId, updateNovelMeta, getNovelRecord, deleteNovel, resolveNovelByDirName } from '../../../src/main/fs/novel-ops.js'

// ID 格式断言真源：app.novelDirId（前缀 + randomBytes*2 个 hex 字符），不硬编码字面量
const { prefix: ID_PREFIX, randomBytes: ID_BYTES, maxAttempts: ID_MAX_ATTEMPTS } = C().app.novelDirId
const ID_PATTERN = new RegExp(`^${ID_PREFIX}[0-9a-f]{${ID_BYTES * 2}}$`)

let workspaceRoot: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'novel-ops-x2-'))
  mockExistsSync.mockReset()
  mockRealpathSync.mockReset()
  mockWriteLog.mockReset()
  mockLstatSync.mockReset()
  lstatCtl.rule = null
  // 默认无碰撞（查重循环首试即中）；碰撞用例逐次覆写
  mockExistsSync.mockReturnValue(false)
  // 路径可信度用例按需覆写为真实解析/故障注入
  mockRealpathSync.mockImplementation(actualFs.realpathSync)
  // lstatSync 默认真实（守卫逐段身份判定与提交前复核共用）
  mockLstatSync.mockImplementation((...args: unknown[]) => (actualFs.lstatSync as (...a: unknown[]) => unknown)(...args))
})

afterEach(async () => {
  await rmWithRetry(workspaceRoot)
})

describe('generateNovelDirId（随机目录 ID）', () => {
  it('无碰撞时返回 <前缀><hex> 格式 ID 且只查重一次（根直接子目录路径）', () => {
    const id = generateNovelDirId(workspaceRoot)
    expect(id).toMatch(ID_PATTERN)
    expect(mockExistsSync).toHaveBeenCalledTimes(1)
    expect(dirname(String(mockExistsSync.mock.calls[0][0]))).toBe(workspaceRoot)
  })

  it('查重循环：前两次候选目录被占用（existsSync=true）时第三次仍返回合法 ID', () => {
    mockExistsSync.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(false)
    const id = generateNovelDirId(workspaceRoot)
    expect(id).toMatch(ID_PATTERN)
    expect(mockExistsSync).toHaveBeenCalledTimes(3)
  })

  it(`连续 ${ID_MAX_ATTEMPTS} 次碰撞超过 maxAttempts：抛中文错误并 writeLog 留痕`, () => {
    mockExistsSync.mockReturnValue(true)
    expect(() => generateNovelDirId(workspaceRoot)).toThrow('生成小说目录 ID 失败')
    expect(mockExistsSync).toHaveBeenCalledTimes(ID_MAX_ATTEMPTS)
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'novel-ops', expect.stringContaining('碰撞'))
  })
})

// ── updateNovelMeta（真实临时文件系统 + 显式 recordsPath，锁与落盘走生产路径）────

const NOVEL_ID = `${ID_PREFIX}0123456789abcdef`

/** 播种 novels.json 记录文件并返回路径（record 缺省形态与 createNovel 落盘结构一致） */
async function seedRecords(novels: Array<Record<string, unknown>>): Promise<string> {
  const recordsPath = join(workspaceRoot, 'records.json')
  await writeFile(recordsPath, JSON.stringify({ novels }), 'utf-8')
  return recordsPath
}

function seedNovel(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: NOVEL_ID,
    name: '旧书名',
    path: join(workspaceRoot, NOVEL_ID),
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: null,
    chapterCount: 0,
    ...fields,
  }
}

async function persistedRecord(recordsPath: string): Promise<Record<string, unknown>> {
  const parsed = JSON.parse(await readFile(recordsPath, 'utf-8')) as { novels: Array<Record<string, unknown>> }
  const record = parsed.novels.find(novel => novel.id === NOVEL_ID)
  if (!record) throw new Error(`记录缺失: ${recordsPath}`)
  return record
}

describe('updateNovelMeta（书籍信息更新）', () => {
  it('改名：返回新 NovelItem（name trim、id/path 终身不变、其余字段保留）并落盘', async () => {
    const recordsPath = await seedRecords([seedNovel({ author: '张三' })])
    const updated = await updateNovelMeta(workspaceRoot, NOVEL_ID, { name: ' 新书名 ' }, recordsPath)
    expect(updated).toEqual(expect.objectContaining({
      id: NOVEL_ID,
      name: '新书名',
      path: join(workspaceRoot, NOVEL_ID),
      createdAt: '2026-01-01T00:00:00.000Z',
      author: '张三',
    }))
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: '新书名', author: '张三' })
  })

  it('name 空白回退占位名（validateNovelDisplayName 口径，工作台内联命名可留空）', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    const updated = await updateNovelMeta(workspaceRoot, NOVEL_ID, { name: '   ' }, recordsPath)
    expect(updated.name).toBe(C().app.untitledNovelName)
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: C().app.untitledNovelName })
  })

  it('改作者名：trim 后落盘并随 NovelItem 返回', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    const updated = await updateNovelMeta(workspaceRoot, NOVEL_ID, { author: ' 李四 ' }, recordsPath)
    expect(updated.author).toBe('李四')
    expect(await persistedRecord(recordsPath)).toMatchObject({ author: '李四' })
  })

  it('author 空串=清除：记录与返回值均不再含 author 键（回落全局默认作者名）', async () => {
    const recordsPath = await seedRecords([seedNovel({ author: '张三' })])
    const updated = await updateNovelMeta(workspaceRoot, NOVEL_ID, { author: '' }, recordsPath)
    expect('author' in updated).toBe(false)
    expect('author' in await persistedRecord(recordsPath)).toBe(false)
  })

  it('非法 novelId（路径遍历符）拒绝，记录不被触碰', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(updateNovelMeta(workspaceRoot, '..', { name: 'x' }, recordsPath)).rejects.toThrow('无效的小说 ID')
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: '旧书名' })
  })

  it('记录不存在抛中文错误（调用方经广播让渲染层刷新自愈）', async () => {
    const recordsPath = await seedRecords([])
    await expect(updateNovelMeta(workspaceRoot, NOVEL_ID, { name: 'x' }, recordsPath)).rejects.toThrow('小说记录不存在')
  })

  it('记录 path 不可信时整体拒绝：改名不落盘（先校验后写入的事务语义）', async () => {
    const recordsPath = await seedRecords([seedNovel({ path: join(workspaceRoot, 'sub', NOVEL_ID) })])
    await expect(updateNovelMeta(workspaceRoot, NOVEL_ID, { name: '新名' }, recordsPath))
      .rejects.toThrow('小说工作空间路径必须是全局工作空间根目录的直接子目录')
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: '旧书名' })
  })

  it('未提供任何更新字段时拒绝（空 patch 不落盘）', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(updateNovelMeta(workspaceRoot, NOVEL_ID, {}, recordsPath)).rejects.toThrow('未提供任何更新字段')
  })

  it('并发更新经锁串行：改名与改作者名互不覆盖', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await Promise.all([
      updateNovelMeta(workspaceRoot, NOVEL_ID, { name: '并发名' }, recordsPath),
      updateNovelMeta(workspaceRoot, NOVEL_ID, { author: '并发作者' }, recordsPath),
    ])
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: '并发名', author: '并发作者' })
  })

  it('作者名含 NUL 或超长时拒绝，记录不被触碰', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(updateNovelMeta(workspaceRoot, NOVEL_ID, { author: '张三\0' }, recordsPath)).rejects.toThrow('作者名无效')
    const tooLong = 'x'.repeat(C().validation.authorNameMaxLength + 1)
    await expect(updateNovelMeta(workspaceRoot, NOVEL_ID, { author: tooLong }, recordsPath))
      .rejects.toThrow(`作者名不能超过 ${C().validation.authorNameMaxLength} 字符`)
    expect(await persistedRecord(recordsPath)).toMatchObject({ name: '旧书名' })
  })
})

// ── getNovelRecord（渲染层展示名数据源）────

describe('getNovelRecord（单条记录查询）', () => {
  it('命中返回记录快照；path 非字符串时 canonical 守卫拒绝（不再回退标准位置）', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .resolves.toMatchObject({ id: NOVEL_ID, name: '旧书名', path: join(workspaceRoot, NOVEL_ID) })

    // 一步到位重构：配置记录 path 为唯一真源，缺失即身份不可信（回退 join(根, id) 会凭空认领目录）
    const missingPath = await seedRecords([seedNovel({ path: undefined })])
    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, missingPath)).rejects.toThrow('小说工作空间路径无效')
    const brokenPath = await seedRecords([seedNovel({ path: 42 })])
    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, brokenPath)).rejects.toThrow('小说工作空间路径无效')
  })

  it('记录目录名与小说 ID 不一致时拒绝（canonical 守卫目录名-身份一致性裁决）', async () => {
    const recordsPath = await seedRecords([seedNovel({ path: join(workspaceRoot, `${ID_PREFIX}other`) })])
    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('小说工作空间路径与小说 ID 不一致')
  })

  it('记录目录是根外/嵌套路径时拒绝（必须为工作空间根直接子目录）', async () => {
    const nested = await seedRecords([seedNovel({ path: join(workspaceRoot, 'sub', NOVEL_ID) })])
    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, nested))
      .rejects.toThrow('小说工作空间路径必须是全局工作空间根目录的直接子目录')
  })

  it('无该记录返回 null（渲染层回退占位名）；非法 ID 拒绝', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(getNovelRecord(workspaceRoot, `${ID_PREFIX}ffffffffffffffff`, recordsPath)).resolves.toBeNull()
    await expect(getNovelRecord(workspaceRoot, '..', recordsPath)).rejects.toThrow('无效的小说 ID')
  })
})

// ── deleteNovel 路径可信度（目录链接越界与解析竞态 fail-closed）────

describe('deleteNovel 路径可信度', () => {
  it('记录路径被换成指向根外的目录链接：逐段 lstat 拒链接，仅删除记录，链接目标原样保留', async () => {
    // 真实探测：canonical 守卫逐段 lstat 必须在真实文件系统上判定链接身份
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const outside = await mkdtemp(join(tmpdir(), 'novel-ops-x2-outside-'))
    try {
      await writeFile(join(outside, 'keep.txt'), 'K', 'utf-8')
      const linkName = `${ID_PREFIX}link`
      await symlink(outside, join(workspaceRoot, linkName), 'junction')
      const recordsPath = await seedRecords([seedNovel({ path: join(workspaceRoot, linkName) })])

      await deleteNovel(workspaceRoot, NOVEL_ID, true, recordsPath)

      // 链接目标未被递归删除（pathTrusted=false 时只清记录）
      expect((await stat(join(outside, 'keep.txt'))).isFile()).toBe(true)
      expect(JSON.parse(await readFile(recordsPath, 'utf-8'))).toEqual({ novels: [] })
      // 留痕钉住新守卫的逐段链接拒绝文案（真实身份包含性检查之前即被拦下）
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'novel-ops', expect.stringContaining('路径包含链接，已拒绝'))
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('lstat 与真实路径解析之间路径消失（解析竞态）：同样按不可信处理，磁盘不动', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    await writeFile(join(novelDir, 'a.txt'), 'A', 'utf-8')
    const recordsPath = await seedRecords([seedNovel()])
    // 竞态注入：逐段 lstat 判定为普通目录后，最近存在祖先的真实路径解析失败（目录被外部删除）
    mockRealpathSync.mockImplementation((target: unknown) => {
      if (String(target) === novelDir) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
      return actualFs.realpathSync(target as string)
    })

    await deleteNovel(workspaceRoot, NOVEL_ID, true, recordsPath)

    expect((await stat(join(novelDir, 'a.txt'))).isFile()).toBe(true)
    expect(JSON.parse(await readFile(recordsPath, 'utf-8'))).toEqual({ novels: [] })
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'novel-ops', expect.stringContaining('小说记录路径无效'))
  })

  it('守卫放行后目录被替换为链接（rm 前的身份复核）：拒绝删除，记录与目录均不动', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    await writeFile(join(novelDir, 'a.txt'), 'A', 'utf-8')
    const recordsPath = await seedRecords([seedNovel()])
    // 竞态注入：守卫（同步 lstat 逐段）判为普通目录，rm 之前的异步身份复核判为链接
    lstatCtl.rule = { suffix: novelDir.replace(/\\/g, '/'), mode: 'symlink' }

    await expect(deleteNovel(workspaceRoot, NOVEL_ID, true, recordsPath)).rejects.toThrow('小说路径必须是普通目录')

    lstatCtl.rule = null
    // 拒绝面不得递归删除，也不得提交记录删除（记录与磁盘保持一致）
    expect((await stat(join(novelDir, 'a.txt'))).isFile()).toBe(true)
    expect(await persistedRecord(recordsPath)).toMatchObject({ id: NOVEL_ID })
  })
})

// ── resolveNovelByDirName（全局会话写 <novelDir>/… 形态路径的小说归属反查）────

describe('resolveNovelByDirName（按目录名反查记录）', () => {
  it('目录名形态非法时直接返回 null（不查记录、不抛错）', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(resolveNovelByDirName(workspaceRoot, '..', recordsPath)).resolves.toBeNull()
    await expect(resolveNovelByDirName(workspaceRoot, `${ID_PREFIX}bad/name`, recordsPath)).resolves.toBeNull()
  })

  it('形态合法且命中记录时返回记录快照；未命中返回 null', async () => {
    const recordsPath = await seedRecords([seedNovel()])
    await expect(resolveNovelByDirName(workspaceRoot, NOVEL_ID, recordsPath))
      .resolves.toMatchObject({ id: NOVEL_ID, name: '旧书名', path: join(workspaceRoot, NOVEL_ID) })
    await expect(resolveNovelByDirName(workspaceRoot, `${ID_PREFIX}ffffffffffffffff`, recordsPath)).resolves.toBeNull()
  })
})

// ── assertNovelPath 真实身份裁决（经 getNovelRecord 走生产调用链）────

describe('assertNovelPath 真实身份（路径守卫的末段复核）', () => {
  it('真实路径解析落在根内但目录名与小说 ID 不一致时拒绝', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    const recordsPath = await seedRecords([seedNovel()])
    // 竞态注入：守卫放行后该目录的真实身份解析到根内另一个目录名（别名/替换）
    mockRealpathSync.mockImplementation((target: unknown) =>
      String(target) === novelDir ? join(workspaceRoot, `${ID_PREFIX}alias`) : actualFs.realpathSync(target as string))

    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('小说工作空间路径真实身份与小说 ID 不一致')
  })

  it('小说路径是普通文件而非目录时拒绝', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    // 记录 path 指向一个真实存在的普通文件：词法与目录名都合法，末段目录性复核必须拦下
    await writeFile(join(workspaceRoot, NOVEL_ID), '不是目录', 'utf-8')
    const recordsPath = await seedRecords([seedNovel()])

    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('小说工作空间路径必须是普通目录')
  })

  it('守卫放行后路径被替换为链接时拒绝（末段 lstat 复核）', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    const recordsPath = await seedRecords([seedNovel()])
    // 竞态注入：守卫第 1 次逐段 lstat 判为普通目录，末段复核（第 2 次）判为链接
    const realLstatSync = actualFs.lstatSync as (...a: unknown[]) => NodeFs.Stats
    let seen = 0
    mockLstatSync.mockImplementation((...args: unknown[]) => {
      if (String(args[0]) === novelDir) {
        seen += 1
        if (seen >= 2) {
          const derived = Object.create(realLstatSync(...args)) as NodeFs.Stats
          derived.isSymbolicLink = () => true
          return derived
        }
      }
      return realLstatSync(...args)
    })

    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('小说工作空间路径不能是链接')
  })

  it('exists 复核与末段 lstat 之间目录被删：ENOENT 归一为中文口径（英文串不直达渲染层）', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    const recordsPath = await seedRecords([seedNovel()])
    // 竞态注入：末段 lstatSync（第 2 次）抛 ENOENT（删书竞态窗口）
    const realLstatSync = actualFs.lstatSync as (...a: unknown[]) => NodeFs.Stats
    let seen = 0
    mockLstatSync.mockImplementation((...args: unknown[]) => {
      if (String(args[0]) === novelDir) {
        seen += 1
        if (seen >= 2) throw Object.assign(new Error('ENOENT: no such file or directory, lstat'), { code: 'ENOENT' })
      }
      return realLstatSync(...args)
    })

    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('小说工作空间路径无效')
  })

  it('末段 lstat 非 ENOENT 故障：原始错误原样上抛（不吞真实 IO 故障）', async () => {
    mockExistsSync.mockImplementation(actualFs.existsSync)
    const novelDir = join(workspaceRoot, NOVEL_ID)
    await mkdir(novelDir, { recursive: true })
    const recordsPath = await seedRecords([seedNovel()])
    const realLstatSync = actualFs.lstatSync as (...a: unknown[]) => NodeFs.Stats
    let seen = 0
    mockLstatSync.mockImplementation((...args: unknown[]) => {
      if (String(args[0]) === novelDir) {
        seen += 1
        if (seen >= 2) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      return realLstatSync(...args)
    })

    await expect(getNovelRecord(workspaceRoot, NOVEL_ID, recordsPath))
      .rejects.toThrow('EACCES: permission denied')
  })
})
