/**
 * 工作空间初始化补充单元测试（src/main/fs/workspace-init.ts 缺口分支）
 *
 * 覆盖既有 workspace-init.spec.ts 未触达的路径：
 * - getWorkspaceRoot 的 mtime 缓存命中/失效、stat 非 ENOENT 故障留痕、读盘竞态（stat 后 ENOENT）；
 * - readAppConfigStrict 的读取失败/损坏/非对象中文错误与 readAppConfig 回退留痕；
 * - normalizeConfig 的 workspaceRoot 非字符串回退；
 * - moveDirectory 的跨分区（EXDEV）降级：cp+rm 成功、cp 失败清理半成品、旧目录删除失败经
 *   writeLog 留痕、非 EXDEV 直抛；
 * - migrateWorkspace 的 .inkmind/AGENTS.md 随迁与冲突中止、小说记录消毒跳过（非法 id/path、
 *   非直接子目录、源目录缺失）。
 * 故障注入经 node:fs/promises 部分 mock（默认委托真实实现，按路径受控失败）；
 * INKMIND_DEFAULTS_DIR 指向最小假捆绑目录加速种子（本文件断言不依赖捆绑内容）。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, parse, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as Fsp from 'node:fs/promises'

// electron mock：getPath 可控（userData 指向临时目录）；getAppPath 不会走到
// （INKMIND_DEFAULTS_DIR 注入优先）
const { mockGetPath } = vi.hoisted(() => ({ mockGetPath: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args),
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

// node:fs/promises 部分 mock：默认委托真实实现，stat/readFile/rename/cp/rm 按用例受控失败
const fsp = vi.hoisted(() => ({ real: null as unknown as typeof Fsp }))
const { mockStat, mockReadFile, mockRename, mockCp, mockRm, mockMkdir } = vi.hoisted(() => ({
  mockStat: vi.fn(),
  mockReadFile: vi.fn(),
  mockRename: vi.fn(),
  mockCp: vi.fn(),
  mockRm: vi.fn(),
  mockMkdir: vi.fn(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof Fsp>()
  fsp.real = mod
  mockStat.mockImplementation(mod.stat)
  mockReadFile.mockImplementation(mod.readFile)
  mockRename.mockImplementation(mod.rename)
  mockCp.mockImplementation(mod.cp)
  mockRm.mockImplementation(mod.rm)
  mockMkdir.mockImplementation(mod.mkdir)
  return {
    ...mod,
    default: { ...mod, stat: mockStat, readFile: mockReadFile, rename: mockRename, cp: mockCp, rm: mockRm, mkdir: mockMkdir },
    stat: mockStat,
    readFile: mockReadFile,
    rename: mockRename,
    cp: mockCp,
    rm: mockRm,
    mkdir: mockMkdir,
  }
})

import {
  initWorkspace,
  getWorkspaceRoot,
  readAppConfig,
  readAppConfigStrict,
  writeAppConfig,
  migrateWorkspace,
  adoptUnregisteredNovels,
  getAppConfigPath,
  type InkMindConfig,
} from '../../../src/main/fs/workspace-init'
import { createNovel, deleteNovel, upsertNovelRecord } from '../../../src/main/fs/novel-ops'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { C, setAppConstants } from '../../../src/shared/app-config'
import type * as LoggerModule from '../../../src/main/logger.js'

// 迁移回滚/降级留痕（logMigrationFailure）经 logger.writeLog 落盘（动态 import 避静态循环），
// 不再走 console.error：断言改钉 writeLog 通道，其余真实导出保持不变
const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return { ...actual, writeLog: mockWriteLog }
})

const ENV_KEY = 'INKMIND_DEFAULTS_DIR'
const originalEnv = process.env[ENV_KEY]
let fakeBundle: string

beforeAll(async () => {
  // 最小假捆绑：只有 constants.json 锚点文件——种子对本文件断言只是旁路流程，加速用例
  fakeBundle = await mkdtemp(join(tmpdir(), 'inkmind-init-bundle-'))
  await writeFile(join(fakeBundle, CONSTANTS_FILE_NAME), '{}', 'utf-8')
  process.env[ENV_KEY] = fakeBundle
})

afterAll(async () => {
  if (originalEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = originalEnv
  await rmWithRetry(fakeBundle)
})

// 锚点文件名取协议常量（禁止硬编码业务常量）
import { CONSTANTS_FILE as CONSTANTS_FILE_NAME } from '../../../src/shared/protocol'

let tmpDir: string

const consoleSpies = {
  warn: vi.spyOn(console, 'warn'),
  error: vi.spyOn(console, 'error'),
  info: vi.spyOn(console, 'info'),
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'inkmind-init-extra-'))
  mockGetPath.mockReset()
  mockGetPath.mockReturnValue(tmpDir)
  // mockReset 清空 factory 默认实现：逐一恢复真实委托
  mockStat.mockReset(); mockStat.mockImplementation(fsp.real.stat)
  mockReadFile.mockReset(); mockReadFile.mockImplementation(fsp.real.readFile)
  mockRename.mockReset(); mockRename.mockImplementation(fsp.real.rename)
  mockCp.mockReset(); mockCp.mockImplementation(fsp.real.cp)
  mockRm.mockReset(); mockRm.mockImplementation(fsp.real.rm)
  mockMkdir.mockReset(); mockMkdir.mockImplementation(fsp.real.mkdir)
  mockWriteLog.mockReset()
  for (const spy of Object.values(consoleSpies)) {
    spy.mockReset()
    spy.mockImplementation(() => undefined)
  }
})

afterEach(async () => {
  await rmWithRetry(tmpDir)
})

/** 带 code 的系统错误（模拟 errno） */
function errno(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

/** 写应用配置（绕过 writeAppConfig 的缓存失效，直接落盘） */
async function writeConfigRaw(config: Record<string, unknown>): Promise<string> {
  const file = join(tmpDir, 'config.json')
  await writeFile(file, JSON.stringify(config), 'utf-8')
  return file
}

/** 小说记录工厂（NovelItem 形状） */
function novel(id: unknown, path: unknown): Record<string, unknown> {
  return { id, name: 'N', path, createdAt: '2026-01-01', updatedAt: '2026-01-01' }
}

describe('getWorkspaceRoot mtime 缓存与故障留痕', () => {
  it('mtime 未变时命中缓存不再读盘；配置改写后缓存失效重读', async () => {
    const configFile = await writeConfigRaw({ workspaceRoot: '/ws/a', novels: [], uiPreferences: {} })
    const readsOf = () => mockReadFile.mock.calls.filter(call => String(call[0]) === configFile).length

    expect(await getWorkspaceRoot()).toBe('/ws/a')
    const readsAfterFirst = readsOf()

    // 第二次调用 mtime 未变：命中缓存，readFile 不再发生
    expect(await getWorkspaceRoot()).toBe('/ws/a')
    expect(readsOf()).toBe(readsAfterFirst)

    // 用户手工改写配置（mtime 变化）：缓存失效，重读拿到新根
    const { promise: slept, resolve: doneSleeping } = Promise.withResolvers<void>()
    setTimeout(doneSleeping, 25)
    await slept
    await writeConfigRaw({ workspaceRoot: '/ws/b', novels: [], uiPreferences: {} })
    expect(await getWorkspaceRoot()).toBe('/ws/b')
    expect(readsOf()).toBeGreaterThan(readsAfterFirst)
  })

  it('stat 非 ENOENT 故障：留痕后按未配置返回 null', async () => {
    await writeConfigRaw({ workspaceRoot: '/ws/a', novels: [], uiPreferences: {} })
    mockStat.mockRejectedValueOnce(errno('EPERM: operation not permitted', 'EPERM'))

    expect(await getWorkspaceRoot()).toBeNull()
    expect(consoleSpies.error.mock.calls.some(call => String(call[0]).includes('配置读取失败'))).toBe(true)
  })

  it('读盘竞态（stat 成功后文件被删）：按未配置返回 null 且不误报故障', async () => {
    await writeConfigRaw({ workspaceRoot: '/ws/a', novels: [], uiPreferences: {} })
    mockReadFile.mockRejectedValueOnce(errno('ENOENT: no such file', 'ENOENT'))

    expect(await getWorkspaceRoot()).toBeNull()
    // ENOENT 是正常竞态路径：不留故障痕迹
    expect(consoleSpies.error.mock.calls.some(call => String(call[0]).includes('配置读取失败'))).toBe(false)
  })
})

describe('readAppConfigStrict / readAppConfig 错误契约', () => {
  it('读取故障（非 ENOENT）：strict 抛中文错误，宽容版回退默认并留痕', async () => {
    await writeConfigRaw({ workspaceRoot: '/ws/a', novels: [], uiPreferences: {} })
    mockReadFile.mockImplementation((async (file: string) => {
      if (String(file).endsWith('config.json')) throw errno('EBUSY: resource busy', 'EBUSY')
      return fsp.real.readFile(file, 'utf-8')
    }) as unknown as typeof Fsp.readFile)

    await expect(readAppConfigStrict()).rejects.toThrow('工作空间配置文件读取失败')
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBeNull()
    expect(config.novels).toEqual([])
    expect(consoleSpies.warn.mock.calls.some(call => String(call[0]).includes('已回退默认配置'))).toBe(true)
  })

  it('损坏 JSON：strict 抛中文损坏错误，宽容版回退默认并留痕', async () => {
    await writeFile(join(tmpDir, 'config.json'), 'not valid json{{{', 'utf-8')

    await expect(readAppConfigStrict()).rejects.toThrow('工作空间配置文件损坏，请手动检查或删除后重新初始化')
    const config = await readAppConfig()
    expect(config.workspaceRoot).toBeNull()
    expect(consoleSpies.warn.mock.calls.some(call => String(call[0]).includes('已回退默认配置'))).toBe(true)
  })

  it('合法 JSON 但非对象（字面量 null）：strict 抛中文损坏错误', async () => {
    await writeFile(join(tmpDir, 'config.json'), 'null', 'utf-8')
    await expect(readAppConfigStrict()).rejects.toThrow('工作空间配置文件损坏，请手动检查或删除后重新初始化')
  })

  it('结构损坏字段回退默认值：非字符串 root / 非数组 novels / 数组 uiPreferences', async () => {
    await writeConfigRaw({ workspaceRoot: 42, novels: 'oops', uiPreferences: [1, 2] })

    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBeNull()
    expect(config.novels).toEqual([])
    expect(config.uiPreferences).toEqual({})
  })
})

describe('migrateWorkspace .inkmind 与工作空间指令随迁', () => {
  it('.inkmind、AGENTS.md、小说目录整体随迁（rename 跨分区失败时降级 cp+rm）', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(join(oldRoot, INKMIND_DIR, 'local'), { recursive: true })
    await writeFile(join(oldRoot, INKMIND_DIR, 'local', 'auth.json'), '{"p1":"cipher"}', 'utf-8')
    await writeFile(join(oldRoot, C().paths.workspaceInstructionsFile), '# 全局指令', 'utf-8')
    await mkdir(join(oldRoot, 'n1'), { recursive: true })
    await writeFile(join(oldRoot, 'n1', 'chapter.txt'), '正文', 'utf-8')
    await writeConfigRaw({
      workspaceRoot: oldRoot,
      novels: [novel('n1', join(oldRoot, 'n1'))],
      uiPreferences: {},
    })
    // 模拟跨磁盘分区：oldRoot 下的 rename 一律 EXDEV，其余（配置原子写提交等）照常
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(from).startsWith(oldRoot)) throw errno('EXDEV: cross-device link not permitted', 'EXDEV')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)

    await migrateWorkspace(oldRoot, newRoot)

    // .inkmind 凭据随迁：新根就位、旧根清空
    expect(await readFile(join(newRoot, INKMIND_DIR, 'local', 'auth.json'), 'utf-8')).toBe('{"p1":"cipher"}')
    expect(existsSync(join(oldRoot, INKMIND_DIR))).toBe(false)
    // AGENTS.md 随迁
    expect(await readFile(join(newRoot, C().paths.workspaceInstructionsFile), 'utf-8')).toBe('# 全局指令')
    expect(existsSync(join(oldRoot, C().paths.workspaceInstructionsFile))).toBe(false)
    // 小说目录搬迁且配置路径更新
    expect(await readFile(join(newRoot, 'n1', 'chapter.txt'), 'utf-8')).toBe('正文')
    expect(existsSync(join(oldRoot, 'n1'))).toBe(false)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(newRoot)
    expect(config.novels[0]!.path).toBe(join(newRoot, 'n1'))
  }, 30_000)

  it('目标已有 .inkmind 配置目录：中止迁移，旧根与配置原样', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(join(oldRoot, INKMIND_DIR), { recursive: true })
    await writeFile(join(oldRoot, INKMIND_DIR, 'models.json'), '{"providers":[]}', 'utf-8')
    await mkdir(join(newRoot, INKMIND_DIR), { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('配置目录，为避免覆盖既有配置已中止迁移')

    expect(existsSync(join(oldRoot, INKMIND_DIR, 'models.json'))).toBe(true)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(oldRoot)
  })

  it('目标已有 AGENTS.md：中止迁移，旧根指令原样', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(oldRoot, { recursive: true })
    await writeFile(join(oldRoot, C().paths.workspaceInstructionsFile), '# 旧根指令', 'utf-8')
    await mkdir(newRoot, { recursive: true })
    await writeFile(join(newRoot, C().paths.workspaceInstructionsFile), '# 新根指令', 'utf-8')
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('为避免覆盖既有指令已中止迁移')

    expect(await readFile(join(oldRoot, C().paths.workspaceInstructionsFile), 'utf-8')).toBe('# 旧根指令')
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(oldRoot)
  })

  it('dsh 根级资产随迁：插件目录/用户 profile/附件', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    const pluginDir = C().app.ecosystemAdapters.pluginDir
    const attachmentDir = C().factoryReset.workspaceAttachmentDirs[0]!
    await mkdir(join(oldRoot, pluginDir, 'p1'), { recursive: true })
    await mkdir(join(oldRoot, 'profiles', 'desktop'), { recursive: true })
    await mkdir(join(oldRoot, attachmentDir), { recursive: true })
    await writeFile(join(oldRoot, pluginDir, 'p1', 'index.js'), 'export const apply = () => {}\n', 'utf-8')
    await writeFile(join(oldRoot, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: x\n', 'utf-8')
    await writeFile(join(oldRoot, attachmentDir, 'a.txt'), '附件', 'utf-8')
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await migrateWorkspace(oldRoot, newRoot)

    expect(existsSync(join(newRoot, pluginDir, 'p1', 'index.js'))).toBe(true)
    expect(existsSync(join(newRoot, 'profiles', 'desktop', 'cordis.patch.yml'))).toBe(true)
    expect(await readFile(join(newRoot, attachmentDir, 'a.txt'), 'utf-8')).toBe('附件')
    expect(existsSync(join(oldRoot, pluginDir))).toBe(false)
  })

  it('目标已有同名 dsh 资产：中止迁移且不覆盖', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    const pluginDir = C().app.ecosystemAdapters.pluginDir
    await mkdir(join(oldRoot, pluginDir, 'old-plugin'), { recursive: true })
    await mkdir(join(newRoot, pluginDir, 'new-plugin'), { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('为避免覆盖既有数据已中止迁移')
    expect(existsSync(join(newRoot, pluginDir, 'new-plugin'))).toBe(true)
    expect(existsSync(join(oldRoot, pluginDir, 'old-plugin'))).toBe(true)
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
  })

  it('dsh 资产常量被改坏（空串/上溯）：跳过该条目，不把工作空间根误判成冲突', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(oldRoot, { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })
    const factory = structuredClone(C())
    const patched = structuredClone(factory)
    patched.app.ecosystemAdapters.pluginDir = '../escape'
    setAppConstants(patched)
    try {
      await expect(migrateWorkspace(oldRoot, newRoot)).resolves.toBeUndefined()
      expect((await readAppConfigStrict()).workspaceRoot).toBe(newRoot)
    } finally {
      setAppConstants(factory)
    }
  })
})

describe('migrateWorkspace 小说记录消毒', () => {
  it('id/path 形状非法的记录跳过迁移：合法记录照常搬迁', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(oldRoot, { recursive: true })
    await mkdir(join(oldRoot, 'good'), { recursive: true })
    await writeFile(join(oldRoot, 'good', 'a.txt'), 'A', 'utf-8')
    const badRecords = [
      novel(123, join(oldRoot, 'num-id')),
      novel(INKMIND_DIR, join(oldRoot, 'reserved')),
      novel('n1', 42),
      novel('n2', ''),
    ]
    await writeConfigRaw({
      workspaceRoot: oldRoot,
      novels: [...badRecords, novel('good', join(oldRoot, 'good'))],
      uiPreferences: {},
    })

    await migrateWorkspace(oldRoot, newRoot)

    expect(consoleSpies.warn.mock.calls.filter(call => String(call[0]).includes('小说记录 id/path 无效，迁移时清除'))).toHaveLength(badRecords.length)
    // 合法记录搬迁成功；非法记录清除（不以旧根绝对路径写进新配置）
    expect(existsSync(join(newRoot, 'good', 'a.txt'))).toBe(true)
    expect(existsSync(join(newRoot, 'num-id'))).toBe(false)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(newRoot)
    expect(config.novels).toHaveLength(1)
    expect(config.novels[0]!.path).toBe(join(newRoot, 'good'))
  }, 30_000)

  it('path 不是旧根直接子目录的记录清除（防任意目录整体搬移与永久断链）', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    const outside = join(tmpDir, 'outside')
    await mkdir(join(oldRoot, 'sub', 'deep'), { recursive: true })
    await mkdir(outside, { recursive: true })
    const skipped = [
      novel('deep', join(oldRoot, 'sub', 'deep')),
      novel('outside', outside),
      novel('rootself', oldRoot),
    ]
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: skipped, uiPreferences: {} })

    await migrateWorkspace(oldRoot, newRoot)

    expect(consoleSpies.warn.mock.calls.filter(call => String(call[0]).includes('不是旧工作空间根的直接子目录，迁移时清除'))).toHaveLength(skipped.length)
    // 目录全部原地未动
    expect(existsSync(join(oldRoot, 'sub', 'deep'))).toBe(true)
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(oldRoot)).toBe(true)
    const config = await readAppConfigStrict()
    expect(config.novels).toEqual([])
  }, 30_000)

  it('小说路径是普通文件/非目录时清除记录，不把文件搬进新根', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(oldRoot, { recursive: true })
    await writeFile(join(oldRoot, 'not-a-dir'), 'x', 'utf-8')
    await writeConfigRaw({
      workspaceRoot: oldRoot,
      novels: [novel('not-a-dir', join(oldRoot, 'not-a-dir'))],
      uiPreferences: {},
    })

    await migrateWorkspace(oldRoot, newRoot)

    expect(consoleSpies.warn.mock.calls.some(call => String(call[0]).includes('不符合小说目录契约'))).toBe(true)
    expect(existsSync(join(oldRoot, 'not-a-dir'))).toBe(true)
    expect(existsSync(join(newRoot, 'not-a-dir'))).toBe(false)
    expect((await readAppConfigStrict()).novels).toEqual([])
  }, 30_000)

  it('源目录缺失的记录迁移即清除：新根配置不留断链孤儿', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    await mkdir(oldRoot, { recursive: true })
    const ghost = novel('ghost', join(oldRoot, 'ghost'))
    const alive = novel('alive', join(oldRoot, 'alive'))
    await mkdir(join(oldRoot, 'alive'), { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [ghost, alive], uiPreferences: {} })

    await migrateWorkspace(oldRoot, newRoot)

    expect(consoleSpies.warn.mock.calls.some(call => String(call[0]).includes('小说 ghost 的源目录不存在，迁移时清除孤儿记录'))).toBe(true)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(newRoot)
    // 孤儿记录清除；存活记录照常搬迁到新根
    expect(config.novels.map(item => item.id)).toEqual(['alive'])
    expect(config.novels[0].path).toBe(join(newRoot, 'alive'))
  }, 30_000)
})

describe('moveDirectory 跨分区降级与故障', () => {
  /** 单小说迁移场景脚手架：返回 oldRoot/newRoot/novel 路径 */
  async function scaffoldNovel(): Promise<{ oldRoot: string; newRoot: string; novelDir: string; novelTo: string }> {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    const novelDir = join(oldRoot, 'n1')
    await mkdir(novelDir, { recursive: true })
    await writeFile(join(novelDir, 'a.txt'), 'A', 'utf-8')
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [novel('n1', novelDir)], uiPreferences: {} })
    return { oldRoot, newRoot, novelDir, novelTo: join(newRoot, 'n1') }
  }

  it('cp 中途失败：半成品目标就地清理后抛原始错误，整体迁移回滚', async () => {
    const { oldRoot, newRoot, novelDir, novelTo } = await scaffoldNovel()
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(from) === novelDir) throw errno('EXDEV: cross-device link not permitted', 'EXDEV')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)
    mockCp.mockImplementation((async () => {
      throw errno('ENOSPC: no space left on device', 'ENOSPC')
    }) as typeof Fsp.cp)
    // 半成品清理的 rm 也失败（Windows 占用）：.catch 吞掉后仍抛 cp 原始错误
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target) === novelTo) throw errno('EBUSY: resource busy', 'EBUSY')
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败')

    // 源数据原样；newRoot（迁移前不存在）被回滚清理；配置仍指旧根
    expect(existsSync(join(novelDir, 'a.txt'))).toBe(true)
    expect(existsSync(newRoot)).toBe(false)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(oldRoot)
  }, 30_000)

  it('cp 成功后旧目录删除失败：留痕提示人工清理，迁移继续完成', async () => {
    const { oldRoot, newRoot, novelDir } = await scaffoldNovel()
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(from) === novelDir) throw errno('EXDEV: cross-device link not permitted', 'EXDEV')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target) === novelDir) throw errno('EBUSY: resource busy', 'EBUSY')
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)

    await migrateWorkspace(oldRoot, newRoot)

    // 留痕钉住 writeLog 通道（迁移故障统一经 logMigrationFailure 落盘，用户需看到两份残留副本）
    expect(mockWriteLog).toHaveBeenCalledWith('error', 'workspace-init', expect.stringContaining(`跨分区迁移后清理旧目录 ${novelDir}`))
    // 新位置数据完整，旧位置残留副本（人工清理口径）
    expect(await readFile(join(newRoot, 'n1', 'a.txt'), 'utf-8')).toBe('A')
    expect(existsSync(join(novelDir, 'a.txt'))).toBe(true)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(newRoot)
    expect(config.novels[0]!.path).toBe(join(newRoot, 'n1'))
  }, 30_000)

  it('rename 非 EXDEV 失败：原样上抛并整体回滚', async () => {
    const { oldRoot, newRoot, novelDir } = await scaffoldNovel()
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(from) === novelDir) throw errno('EPERM: operation not permitted', 'EPERM')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败')

    expect(existsSync(join(novelDir, 'a.txt'))).toBe(true)
    expect(existsSync(newRoot)).toBe(false)
    const config = await readAppConfigStrict()
    expect(config.workspaceRoot).toBe(oldRoot)
  }, 30_000)
})

describe('migrateWorkspace 目标根创建形态', () => {
  it('目标路径已存在同名文件：中止迁移并回滚配置（不带着「目标根是文件」继续搬迁）', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const blocked = join(tmpDir, 'blocked-ws')
    await mkdir(oldRoot, { recursive: true })
    await writeFile(blocked, '占位文件', 'utf-8')
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await expect(migrateWorkspace(oldRoot, blocked)).rejects.toThrow(`工作空间迁移失败：工作空间路径已存在同名文件：${blocked}`)

    // 目标文件原样；配置仍指旧根
    expect((await stat(blocked)).isFile()).toBe(true)
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
  }, 30_000)

  it('目标为父目录缺失的深层新路径：递归补齐后完成迁移', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'deep', 'nested', 'ws')
    await mkdir(oldRoot, { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })

    await migrateWorkspace(oldRoot, newRoot)

    expect((await stat(newRoot)).isDirectory()).toBe(true)
    expect((await readAppConfigStrict()).workspaceRoot).toBe(newRoot)
  }, 30_000)

  it('目标根 mkdir 报非 EEXIST/ENOENT 故障：原样上抛并回滚配置', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const permRoot = join(tmpDir, 'perm-ws')
    await mkdir(oldRoot, { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })
    mockMkdir.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.mkdir>[1]) => {
      if (String(target) === permRoot) throw errno('EPERM: operation not permitted', 'EPERM')
      return fsp.real.mkdir(target, opts)
    }) as typeof Fsp.mkdir)

    await expect(migrateWorkspace(oldRoot, permRoot)).rejects.toThrow('工作空间迁移失败：EPERM: operation not permitted')

    expect(existsSync(permRoot)).toBe(false)
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
  }, 30_000)

  it('目标目录非本次创建且 .inkmind 为本次产物：回滚清理失败不掩盖原始错误', async () => {
    const oldRoot = join(tmpDir, 'old-ws')
    const existing = join(tmpDir, 'existing-ws')
    await mkdir(oldRoot, { recursive: true })
    // 目标目录预先存在（非本次创建），且无 .inkmind（回滚只允许清本次产物）
    await mkdir(existing, { recursive: true })
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [], uiPreferences: {} })
    const inkmindDir = join(existing, INKMIND_DIR)
    // 结构初始化失败触发回滚；回滚清理 .inkmind 也失败（Windows 句柄占用）——原始错误必须原样上抛
    mockMkdir.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.mkdir>[1]) => {
      if (String(target) === inkmindDir) throw errno('EPERM: operation not permitted', 'EPERM')
      return fsp.real.mkdir(target, opts)
    }) as typeof Fsp.mkdir)
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target) === inkmindDir) throw errno('EBUSY: resource busy or locked', 'EBUSY')
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)

    await expect(migrateWorkspace(oldRoot, existing)).rejects.toThrow('工作空间迁移失败')

    // 清理失败被吞（原始错误保留），配置回滚到旧根
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
  }, 30_000)
})

describe('migrateWorkspace 失败回滚自身也失败', () => {
  /** 单小说迁移脚手架（结构初始化阶段可被 mockMkdir 打断） */
  async function scaffold(): Promise<{ oldRoot: string; newRoot: string; novelDir: string; novelTo: string }> {
    const oldRoot = join(tmpDir, 'old-ws')
    const newRoot = join(tmpDir, 'new-ws')
    const novelDir = join(oldRoot, 'n1')
    await mkdir(novelDir, { recursive: true })
    await writeFile(join(novelDir, 'a.txt'), 'A', 'utf-8')
    await writeConfigRaw({ workspaceRoot: oldRoot, novels: [novel('n1', novelDir)], uiPreferences: {} })
    return { oldRoot, newRoot, novelDir, novelTo: join(newRoot, 'n1') }
  }

  /** 让结构初始化在目标根的 .inkmind 建目录处失败（触发回滚） */
  function failStructureInit(newRoot: string): void {
    const inkmindDir = join(newRoot, INKMIND_DIR)
    mockMkdir.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.mkdir>[1]) => {
      if (String(target) === inkmindDir) throw errno('EPERM: operation not permitted', 'EPERM')
      return fsp.real.mkdir(target, opts)
    }) as typeof Fsp.mkdir)
  }

  it('回滚搬迁也失败：保留目标根（唯一副本）并把路径写进错误回执', async () => {
    const { oldRoot, newRoot, novelDir, novelTo } = await scaffold()
    failStructureInit(newRoot)
    // 回滚方向（新位置 → 旧位置）失败：数据只剩新位置这一份，绝不能随目标根清理被删掉
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(from) === novelTo) throw errno('EBUSY: resource busy or locked', 'EBUSY')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('回滚未完成')

    expect(mockWriteLog).toHaveBeenCalledWith('error', 'workspace-init', expect.stringContaining(`回滚目录 ${novelTo} → ${novelDir}`))
    // 数据留在新位置且目标根保留；错误回执点名该目录，用户可据此找回
    expect(existsSync(novelDir)).toBe(false)
    expect(await readFile(join(novelTo, 'a.txt'), 'utf-8')).toBe('A')
    expect(existsSync(newRoot)).toBe(true)
    // 配置仍指旧根（提交前就失败，磁盘配置未被改动）
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
  }, 30_000)

  it('回滚清理新建目标根失败：留痕提示人工清理，原始错误不被掩盖', async () => {
    const { oldRoot, newRoot } = await scaffold()
    failStructureInit(newRoot)
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target) === newRoot) throw errno('EBUSY: resource busy or locked', 'EBUSY')
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败：EPERM: operation not permitted')

    expect(mockWriteLog).toHaveBeenCalledWith('error', 'workspace-init', expect.stringContaining('清理新建目标根目录'))
    // 目标根残留（留痕已提示人工清理），源数据完好
    expect(existsSync(newRoot)).toBe(true)
    expect(await readFile(join(oldRoot, 'n1', 'a.txt'), 'utf-8')).toBe('A')
  }, 30_000)

  it('配置提交失败且回滚写盘也失败：留痕提示恢复旧配置失败，磁盘仍是迁移前内容', async () => {
    const { oldRoot, newRoot, novelDir } = await scaffold()
    // 应用配置经原子写落盘（tmp → rename）：提交与回滚两次写盘的 rename 全部失败
    const configFile = join(tmpDir, 'config.json')
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(to) === configFile) throw errno('EACCES: permission denied', 'EACCES')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败：EACCES: permission denied')

    expect(mockWriteLog).toHaveBeenCalledWith('error', 'workspace-init', expect.stringContaining('恢复旧应用配置'))
    // 两次写盘都失败：磁盘配置仍是迁移前快照（未写半截内容）
    const persisted = JSON.parse(await readFile(configFile, 'utf-8')) as InkMindConfig
    expect(persisted.workspaceRoot).toBe(oldRoot)
    expect(await readFile(join(novelDir, 'a.txt'), 'utf-8')).toBe('A')
  }, 30_000)

  it('配置提交失败且目录回滚也失败：保留目标根（数据不丢），配置仍是旧根', async () => {
    const { oldRoot, newRoot, novelTo } = await scaffold()
    const configFile = join(tmpDir, 'config.json')
    mockRename.mockImplementation((async (from: string, to: string) => {
      if (String(to) === configFile) throw errno('EACCES: permission denied', 'EACCES')
      if (String(from) === novelTo) throw errno('EBUSY: resource busy or locked', 'EBUSY')
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('回滚未完成')
    // 配置提交未成功：磁盘配置仍是旧根；回滚失败的数据保留在目标根，错误信息点名目标目录
    expect((await readAppConfigStrict()).workspaceRoot).toBe(oldRoot)
    expect(existsSync(novelTo)).toBe(true)
    expect(existsSync(newRoot)).toBe(true)
  }, 30_000)

  it('留痕通道本身不可用（writeLog 抛错）：降级 console 留痕，迁移错误仍原样上抛', async () => {
    const { oldRoot, newRoot } = await scaffold()
    failStructureInit(newRoot)
    // 目标根清理也失败 → 触发 logMigrationFailure，而留痕通道此时不可用
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target) === newRoot) throw errno('EBUSY: resource busy or locked', 'EBUSY')
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)
    mockWriteLog.mockImplementation(() => { throw new Error('日志通道已关闭') })

    await expect(migrateWorkspace(oldRoot, newRoot)).rejects.toThrow('工作空间迁移失败：EPERM: operation not permitted')

    // 回滚清理留痕走不通时降级为 console.error（引导期 logger 尚不可用的形态）
    const fallbacks = consoleSpies.error.mock.calls.map(call => call.map(arg => String(arg)).join(' | '))
    expect(fallbacks.some(text => text.includes('工作空间迁移清理新建目标根目录失败且日志模块不可用'))).toBe(true)
    // 失败详情随第二个参数带出（不留痕通道时排障信息不丢）
    expect(fallbacks.some(text => text.includes('EBUSY: resource busy or locked'))).toBe(true)
    expect(await readFile(join(oldRoot, 'n1', 'a.txt'), 'utf-8')).toBe('A')
  }, 30_000)
})

describe('initWorkspace 幂等补充', () => {
  it('writeAppConfig 后 getWorkspaceRoot 立即读到新根（写入收口失效缓存）', async () => {
    await initWorkspace()
    expect(await getWorkspaceRoot()).toBeNull()
    const config: InkMindConfig = { workspaceRoot: null, novels: [], uiPreferences: {} }
    await writeAppConfig({ ...config, workspaceRoot: join(tmpDir, 'ws') })
    expect(await getWorkspaceRoot()).toBe(join(tmpDir, 'ws'))
  }, 30_000)

  it('工作空间目录暂时不可达（非 ENOENT）：保留配置与记录并中止本次初始化', async () => {
    const ws = join(tmpDir, 'ws-locked')
    const configFile = await writeConfigRaw({
      workspaceRoot: ws,
      novels: [novel('n1', join(ws, 'n1'))],
      uiPreferences: {},
    })
    // EPERM/EACCES 等瞬时不可达（外部卷未挂载/网络盘掉线）：不得误判为用户删除而不可逆清空配置
    mockStat.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.stat>[1]) => {
      if (String(target) === ws) throw errno('EPERM: operation not permitted', 'EPERM')
      return fsp.real.stat(target, opts)
    }) as typeof Fsp.stat)

    await expect(initWorkspace()).rejects.toThrow('工作空间目录暂时不可达（外部卷未挂载或权限受限），配置已保留，请恢复后重试')

    expect(consoleSpies.error.mock.calls.some(call => String(call[0]).includes('工作空间目录暂时不可达'))).toBe(true)
    const persisted = JSON.parse(await readFile(configFile, 'utf-8')) as InkMindConfig
    expect(persisted.workspaceRoot).toBe(ws)
    expect(persisted.novels).toHaveLength(1)
  }, 30_000)

  it('工作空间目录 ENOENT 且卷根不可达：保留配置与记录并中止（不误判为用户删除）', async () => {
    const ws = join(tmpDir, 'ws-gone-volume')
    const configFile = await writeConfigRaw({
      workspaceRoot: ws,
      novels: [novel('n1', join(ws, 'n1'))],
      uiPreferences: { themeVariant: 'dark' },
    })
    mockStat.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.stat>[1]) => {
      if (String(target) === ws) throw errno('ENOENT: missing workspace', 'ENOENT')
      if (String(target) === parse(resolve(ws)).root) throw errno('ENOENT: missing volume root', 'ENOENT')
      return fsp.real.stat(target, opts)
    }) as typeof Fsp.stat)
    await expect(initWorkspace()).rejects.toThrow('工作空间目录暂时不可达')
    const persisted = JSON.parse(await readFile(configFile, 'utf-8')) as InkMindConfig
    expect(persisted.workspaceRoot).toBe(ws)
    expect(persisted.novels).toHaveLength(1)
    expect(persisted.uiPreferences).toEqual({ themeVariant: 'dark' })
  }, 30_000)

  it('工作空间路径被同名文件占据（非目录）：保留配置并中文中止，不让 ENOTDIR 英文异常直达启动兜底', async () => {
    const ws = join(tmpDir, 'ws-occupied')
    // 同名文件占位：stat 本身成功，旧实现放行后 ensureWorkspaceStructure 的 mkdir 抛英文 ENOTDIR
    await writeFile(ws, '占位文件', 'utf-8')
    const configFile = await writeConfigRaw({
      workspaceRoot: ws,
      novels: [novel('n1', join(ws, 'n1'))],
      uiPreferences: {},
    })

    await expect(initWorkspace()).rejects.toThrow('工作空间路径不是目录（被同名文件占据），配置已保留，请移除该文件后重试')

    expect(consoleSpies.error.mock.calls.some(call => String(call[0]).includes('工作空间路径不是目录'))).toBe(true)
    // 配置与既有记录保留，不自动恢复出厂（用户可自行移除占位文件）
    const persisted = JSON.parse(await readFile(configFile, 'utf-8')) as InkMindConfig
    expect(persisted.workspaceRoot).toBe(ws)
    expect(persisted.novels).toHaveLength(1)
  }, 30_000)
})

describe('未登记小说目录只经显式扫描入库（启动/迁移一律不自动收编）', () => {
  /** 构造一条出厂书号形态的目录名（目录名即记录 id，形态真源 app.novelDirId） */
  function novelDirName(seed: string): string {
    const { prefix, randomBytes } = C().app.novelDirId
    return `${prefix}${seed.repeat(randomBytes * 2).slice(0, randomBytes * 2)}`
  }

  /** 在工作空间根下造一本「磁盘上有、列表里没有」的书（书号目录 + 指令文件提供展示名） */
  async function makeStrandedNovel(ws: string, dirName: string, title: string): Promise<string> {
    await mkdir(join(ws, dirName), { recursive: true })
    await writeFile(join(ws, dirName, C().paths.workspaceInstructionsFile), `# ${title}\n`, 'utf-8')
    return dirName
  }

  it('启动不收编：根下的未登记目录不进列表，配置零写盘', async () => {
    const ws = join(tmpDir, 'ws-no-auto-adopt')
    await mkdir(ws, { recursive: true })
    const strandedId = await makeStrandedNovel(ws, novelDirName('a'), '重启前的书')
    const configFile = await writeConfigRaw({ workspaceRoot: ws, novels: [], uiPreferences: {} })
    const before = await stat(configFile)

    await initWorkspace()
    await initWorkspace()

    // 回归钉住：启动自动收编会让「删除小说且不删文件」的书在下次启动复活，
    // 用户「不在这本书的列表里」的显式裁决不得被后台动作推翻
    const persisted = JSON.parse(await readFile(configFile, 'utf-8')) as InkMindConfig
    expect(persisted.novels).toEqual([])
    expect(persisted.workspaceRoot).toBe(ws)
    // 零写盘：启动对配置只读不写（mtime 不动）
    expect((await stat(configFile)).mtimeMs).toBe(before.mtimeMs)
    expect(strandedId).not.toBe('')
  }, 30_000)

  it('迁移不收编：目标根下的陌生目录不进列表（只有已在列表里的书随迁）', async () => {
    const ws = join(tmpDir, 'ws-migrate-target')
    await mkdir(ws, { recursive: true })
    await makeStrandedNovel(ws, novelDirName('b'), '目标根里的旧书')
    const oldRoot = join(tmpDir, 'ws-migrate-source')
    await mkdir(oldRoot, { recursive: true })

    await migrateWorkspace(oldRoot, ws)

    const persisted = JSON.parse(await readFile(getAppConfigPath(), 'utf-8')) as InkMindConfig
    expect(persisted.workspaceRoot).toBe(ws)
    expect(persisted.novels).toEqual([])
  }, 30_000)

  it('显式扫描：未登记目录被收编并落配置（展示名取指令文件一级标题）', async () => {
    const ws = join(tmpDir, 'ws-scan')
    await mkdir(ws, { recursive: true })
    const adoptedId = await makeStrandedNovel(ws, novelDirName('c'), '扫描找回的书')
    await writeConfigRaw({ workspaceRoot: ws, novels: [], uiPreferences: {} })

    const adopted = await adoptUnregisteredNovels(ws)

    expect(adopted.map(item => item.id)).toEqual([adoptedId])
    const persisted = JSON.parse(await readFile(getAppConfigPath(), 'utf-8')) as InkMindConfig
    expect(persisted.novels).toHaveLength(1)
    expect(persisted.novels[0]).toMatchObject({
      id: adoptedId,
      name: '扫描找回的书',
      path: join(ws, adoptedId),
      lastOpenedAt: null,
      chapterCount: 0,
    })
  }, 30_000)

  it('显式扫描幂等：重复扫描零新增且配置零写盘', async () => {
    const ws = join(tmpDir, 'ws-scan-twice')
    await mkdir(ws, { recursive: true })
    await makeStrandedNovel(ws, novelDirName('d'), '只应有一条')
    await writeConfigRaw({ workspaceRoot: ws, novels: [], uiPreferences: {} })

    await adoptUnregisteredNovels(ws)
    const afterFirst = await stat(getAppConfigPath())
    const second = await adoptUnregisteredNovels(ws)

    expect(second).toEqual([])
    expect((await stat(getAppConfigPath())).mtimeMs).toBe(afterFirst.mtimeMs)
    const persisted = JSON.parse(await readFile(getAppConfigPath(), 'utf-8')) as InkMindConfig
    expect(persisted.novels.map(item => item.id)).toEqual([novelDirName('d')])
  }, 30_000)

  it('删除后不删文件 → 重启不复活 → 扫描才回来（用户报告问题的完整闭环）', async () => {
    const ws = join(tmpDir, 'ws-delete-keep-files')
    await mkdir(ws, { recursive: true })
    await writeConfigRaw({ workspaceRoot: ws, novels: [], uiPreferences: {} })
    const novel = await createNovel(ws, { name: '仅移除列表的书' }, join(ws, 'records.json'))
    // 用应用的真实记录通道（config.json）建书，保证下面的删除与扫描走同一份配置
    await upsertNovelRecord(novel, getAppConfigPath())

    // 仅移除列表：目录与文件保留，配置记录摘除
    await deleteNovel(ws, novel.id, false, getAppConfigPath())
    expect(existsSync(novel.path)).toBe(true)

    // 重启（两次）：不复活
    await initWorkspace()
    await initWorkspace()
    expect((JSON.parse(await readFile(getAppConfigPath(), 'utf-8')) as InkMindConfig).novels).toEqual([])

    // 用户显式扫描：才回到列表
    const adopted = await adoptUnregisteredNovels(ws)
    expect(adopted.map(item => item.id)).toEqual([novel.id])
    expect((JSON.parse(await readFile(getAppConfigPath(), 'utf-8')) as InkMindConfig).novels.map(item => item.id))
      .toEqual([novel.id])
  }, 30_000)
})
