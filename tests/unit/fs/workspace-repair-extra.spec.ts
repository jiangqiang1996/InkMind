/**
 * 工作空间配置修复补充覆盖（src/main/fs/workspace-repair.ts 的 IO 故障分支）
 * - 读取配置原文的非 ENOENT 故障（EACCES 桩）→ 无原件可备份，记录失败保留现状，不盲写；
 * - 技能恢复后出厂绑定合并失败 → 该技能记为恢复失败（缺绑定的技能对模型不可见，等同没恢复）。
 * 桩口径：node:fs/promises 的 readFile 委托包装，仅对指定目标路径注入一次性故障。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, symlink, writeFile, readFile } from 'node:fs/promises'
import { existsSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as FsPromises from 'node:fs/promises'

const { mockFsPromises, fsActual } = vi.hoisted(() => ({
  mockFsPromises: { readFile: vi.fn() },
  fsActual: { readFile: null as unknown as typeof FsPromises.readFile },
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  fsActual.readFile = actual.readFile
  mockFsPromises.readFile.mockImplementation(actual.readFile as never)
  return { ...actual, default: actual, readFile: mockFsPromises.readFile }
})

import { seedWorkspaceDefaults } from '../../../src/main/fs/workspace-seed'
import { repairWorkspaceConfig } from '../../../src/main/fs/workspace-repair'
import { listBundledSkills } from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const BUNDLED_SKILLS = await listBundledSkills()

let wsRoot: string
let inkmindDir: string

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'workspace-repair-extra-'))
  inkmindDir = join(wsRoot, '.inkmind')
  mockFsPromises.readFile.mockImplementation(fsActual.readFile as never)
  await seedWorkspaceDefaults(wsRoot, inkmindDir)
})

afterEach(async () => {
  vi.restoreAllMocks()
  mockFsPromises.readFile.mockImplementation(fsActual.readFile as never)
  await rmWithRetry(wsRoot)
})

describe('workspace-repair IO 故障分支', () => {
  it('配置原文读取报 EACCES：无原件可备份，记录失败并保留现状', async () => {
    const modelsPath = join(inkmindDir, C().paths.modelsFile)
    const raw = await fsActual.readFile(modelsPath, 'utf-8')
    mockFsPromises.readFile.mockImplementation((async (file: never, options: never) => {
      if (file === modelsPath) {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException
        error.code = 'EACCES'
        throw error
      }
      return fsActual.readFile(file as unknown as string, options as never)
    }) as never)

    const report = await repairWorkspaceConfig(inkmindDir)

    const failure = report.failures.find(f => f.target === C().paths.modelsFile)
    expect(failure?.reason).toContain('读取失败')
    expect(failure?.reason).toContain('EACCES')
    // 原文件保持原样（未被覆盖成出厂内容，也未产生备份）；校验读走真实实现（避开故障桩）
    expect(await fsActual.readFile(modelsPath, 'utf-8')).toBe(raw)
    expect(readdirSync(inkmindDir).filter(name => name.includes(C().paths.configCorruptBackupSuffix))).toEqual([])
  }, 60_000)

  it('技能包内文件被符号链接顶替：判定损坏并从出厂整包恢复为普通文件', async () => {
    const skill = BUNDLED_SKILLS[0]
    const targetDir = join(inkmindDir, C().paths.skillsDir, skill.id)
    const manifestPath = join(targetDir, 'SKILL.md')
    const external = join(wsRoot, '外部副本.md')
    const validManifest = await fsActual.readFile(manifestPath, 'utf-8')
    await writeFile(external, validManifest, 'utf-8')
    await rm(manifestPath, { force: true })
    await symlink(external, manifestPath, 'file')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).toContain(skill.id)
    expect(report.failures).toEqual([])
    const restoredInfo = lstatSync(manifestPath)
    expect(restoredInfo.isSymbolicLink()).toBe(false)
    expect(restoredInfo.isFile()).toBe(true)
    expect(await readFile(manifestPath, 'utf-8')).toBe(validManifest)
  }, 60_000)

  it('技能包内非清单文件被符号链接顶替：判定损坏并从出厂整包恢复为普通文件', async () => {
    const skill = BUNDLED_SKILLS.find(item => existsSync(join(item.dir, 'skill.json')))!
    expect(skill).toBeTruthy()
    const targetPath = join(inkmindDir, C().paths.skillsDir, skill.id, 'skill.json')
    const external = join(wsRoot, '外部清单副本.json')
    const validContent = await fsActual.readFile(targetPath, 'utf-8')
    await writeFile(external, validContent, 'utf-8')
    await rm(targetPath, { force: true })
    await symlink(external, targetPath, 'file')

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).toContain(skill.id)
    expect(report.failures).toEqual([])
    const restoredInfo = lstatSync(targetPath)
    expect(restoredInfo.isSymbolicLink()).toBe(false)
    expect(restoredInfo.isFile()).toBe(true)
    expect(await readFile(targetPath, 'utf-8')).toBe(validContent)
  }, 60_000)

  it('技能包 SKILL.md 缺失：判定损坏并整包恢复', async () => {
    const skill = BUNDLED_SKILLS[0]
    const manifestPath = join(inkmindDir, C().paths.skillsDir, skill.id, 'SKILL.md')
    await rm(manifestPath, { force: true })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).toContain(skill.id)
    expect(report.failures).toEqual([])
    expect(existsSync(manifestPath)).toBe(true)
    expect((await readFile(manifestPath, 'utf-8')).trim().length).toBeGreaterThan(0)
  }, 60_000)

  it('技能包目录读取异常：该技能记为恢复失败，其余照常收口', async () => {
    const skill = BUNDLED_SKILLS[0]
    const fsPromises = await import('node:fs/promises')
    const realReaddir = fsPromises.readdir
    const target = String(skill.dir).replace(/\\/g, '/')
    vi.spyOn(fsPromises, 'readdir').mockImplementation((async (path: never, options: never) => {
      if (String(path).replace(/\\/g, '/') === target) throw new Error('EIO: 技能包目录读取失败')
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(path, options)
    }) as never)

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures.some(f => f.target === `${C().paths.skillsDir}/${skill.id}`)).toBe(true)
  }, 60_000)

  it('技能恢复后出厂绑定合并失败：记为恢复失败（缺绑定的技能对模型不可见）', async () => {
    const skill = BUNDLED_SKILLS[0]
    await rm(join(inkmindDir, C().paths.skillsDir, skill.id), { recursive: true, force: true })
    await writeMarkerWithoutSkills()
    vi.spyOn(
      await import('../../../src/main/fs/workspace-seed'),
      'mergeFactoryBindingsFor',
    ).mockResolvedValue(false)

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredSkills).not.toContain(skill.id)
    expect(report.failures.some(f => f.target === `${C().paths.skillsDir}/${skill.id}` && f.reason.includes('绑定合并失败'))).toBe(true)
    // 技能包本身已落盘（复制成功），绑定缺失由上条失败记录留痕
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, skill.id, 'SKILL.md'))).toBe(true)
  }, 60_000)
})

/** 空交付清单的种子标记：复现「打包态复制失败留下零交付」的工作空间状态 */
async function writeMarkerWithoutSkills(): Promise<void> {
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(inkmindDir, C().paths.workspaceSeedMarkerFile), JSON.stringify({ seededAt: '2026-01-01T00:00:00.000Z', seededSkills: [] }), 'utf-8')
}
