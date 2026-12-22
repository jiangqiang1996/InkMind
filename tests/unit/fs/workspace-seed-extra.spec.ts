/**
 * 工作空间出厂种子补充单元测试（src/main/fs/workspace-seed.ts 失败/降级分支）：
 * - seedWorkspaceDefaults 复制与目录读取失败留痕跳过、路径身份异常 fail-closed；
 * - replaceSkillPackage 原子替换、中断恢复、提交/回滚/清理失败；
 * - mergeFactoryBindingsFor 的文件缺失/损坏、出厂绑定读取失败、条目非数组、写入失败；
 * - reseedAgentConfig 恢复范围边界。
 * 故障注入经 node:fs/promises 与 builtin-defaults 部分 mock（默认委托真实实现，按路径受控失败）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as Fsp from 'node:fs/promises'

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

const fsp = vi.hoisted(() => ({ real: null as unknown as typeof Fsp }))
const { mockWriteFile, mockMkdir, mockRename, mockRm } = vi.hoisted(() => ({
  mockWriteFile: vi.fn(),
  mockMkdir: vi.fn(),
  mockRename: vi.fn(),
  mockRm: vi.fn(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof Fsp>()
  fsp.real = mod
  mockWriteFile.mockImplementation(mod.writeFile)
  mockMkdir.mockImplementation(mod.mkdir)
  mockRename.mockImplementation(mod.rename)
  mockRm.mockImplementation(mod.rm)
  return { ...mod, default: { ...mod, writeFile: mockWriteFile, mkdir: mockMkdir, rename: mockRename, rm: mockRm }, writeFile: mockWriteFile, mkdir: mockMkdir, rename: mockRename, rm: mockRm }
})

const fspSync = vi.hoisted(() => ({ real: null as unknown as typeof import('node:fs') }))
const { mockLstatSync } = vi.hoisted(() => ({ mockLstatSync: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>()
  fspSync.real = mod
  mockLstatSync.mockImplementation((...args: Parameters<typeof mod.lstatSync>) => mod.lstatSync(...args))
  return { ...mod, lstatSync: mockLstatSync }
})

import type * as BuiltinDefaults from '../../../src/main/fs/builtin-defaults.js'
const bundled = vi.hoisted(() => ({ real: null as unknown as typeof import('../../../src/main/fs/builtin-defaults.js') }))
const { mockListBundledSkills, mockReadBundledSkillBindings } = vi.hoisted(() => ({
  mockListBundledSkills: vi.fn(),
  mockReadBundledSkillBindings: vi.fn(),
}))
vi.mock('../../../src/main/fs/builtin-defaults.js', async (importOriginal) => {
  const mod = await importOriginal<typeof BuiltinDefaults>()
  bundled.real = mod
  mockListBundledSkills.mockImplementation(() => mod.listBundledSkills())
  mockReadBundledSkillBindings.mockImplementation(() => mod.readBundledSkillBindings())
  return { ...mod, listBundledSkills: mockListBundledSkills, readBundledSkillBindings: mockReadBundledSkillBindings }
})

import {
  seedWorkspaceDefaults,
  reseedAgentConfig,
  seedMarkerPath,
  replaceSkillPackage,
  mergeFactoryBindingsFor,
} from '../../../src/main/fs/workspace-seed'
import { readBundledSkillBindings } from '../../../src/main/fs/builtin-defaults'
import { CONSTANTS_FILE } from '../../../src/shared/protocol'
import { C } from '../../../src/shared/app-config'

const FACTORY_BINDINGS = await readBundledSkillBindings()

let wsRoot: string
let inkmindDir: string

beforeEach(() => {
  mockWriteFile.mockReset(); mockWriteFile.mockImplementation(fsp.real.writeFile)
  mockMkdir.mockReset(); mockMkdir.mockImplementation(fsp.real.mkdir)
  mockRename.mockReset(); mockRename.mockImplementation(fsp.real.rename)
  mockRm.mockReset(); mockRm.mockImplementation(fsp.real.rm)
  mockLstatSync.mockReset(); mockLstatSync.mockImplementation(fspSync.real.lstatSync)
  mockListBundledSkills.mockReset(); mockListBundledSkills.mockImplementation(() => bundled.real.listBundledSkills())
  mockReadBundledSkillBindings.mockReset(); mockReadBundledSkillBindings.mockImplementation(() => bundled.real.readBundledSkillBindings())
})

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed-extra-'))
  inkmindDir = join(wsRoot, '.inkmind')
  await mkdir(inkmindDir, { recursive: true })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(wsRoot)
})

function stagingResiduePrefixes(skillId: string): string[] {
  return [`${skillId}.tmp-`, `${skillId}.bak-`]
}

async function makeSourceSkill(name = 'source'): Promise<string> {
  const dir = join(wsRoot, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '# 新版技能', 'utf-8')
  return dir
}

describe('seedWorkspaceDefaults 失败降级路径', () => {
  it('捆绑文件复制失败留痕跳过：agents/ 四配置缺失，其余文件与种子标记照常落盘', async () => {
    mockMkdir.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.mkdir>[1]) => {
      if (String(target).endsWith(C().paths.agentDir)) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return fsp.real.mkdir(target, opts)
    }) as typeof Fsp.mkdir)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂文件复制失败（跳过）'))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.agentPresetsFile))).toBe(true)
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(true)
  }, 60_000)

  it('工作空间 AGENTS.md 种子写入失败：不写种子标记并上抛', async () => {
    mockRename.mockImplementation((async (from: Parameters<typeof Fsp.rename>[0], to: Parameters<typeof Fsp.rename>[1]) => {
      if (String(to).endsWith(C().paths.workspaceInstructionsFile)) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow('工作空间指令文件种子失败')
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
  }, 60_000)

  it('出厂文件在复制后校验阶段发现路径身份异常：fail-closed 上抛', async () => {
    const presetsTarget = join(inkmindDir, C().paths.agentPresetsFile).replace(/\\/g, '/')
    let seen = 0
    mockLstatSync.mockImplementation((...args: Parameters<typeof fspSync.real.lstatSync>) => {
      const info = fspSync.real.lstatSync(...args) as import('node:fs').Stats
      if (String(args[0]).replace(/\\/g, '/') !== presetsTarget) return info
      seen += 1
      if (seen < 1) return info
      const asDirectory = Object.create(info) as import('node:fs').Stats
      asDirectory.isFile = () => false
      asDirectory.isDirectory = () => true
      return asDirectory
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`路径不是普通文件：.*${C().paths.agentPresetsFile}`))

    expect(seen).toBe(1)
    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂文件复制失败（跳过）'))).toBe(false)
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
  }, 60_000)

  it('出厂技能目录读取失败：跳过技能种子（标记清单为空），配置文件照常种子', async () => {
    mockListBundledSkills.mockRejectedValue(new Error('内置技能目录读取失败（skills/）'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂技能目录读取失败（跳过技能种子）'))).toBe(true)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).toEqual([])
    expect(existsSync(join(inkmindDir, C().paths.agentPresetsFile))).toBe(true)
  }, 60_000)

  it('单个技能复制失败留痕跳过：其余技能照常交付且不进标记清单，失败技能无中转残留', async () => {
    const skills = await bundled.real.listBundledSkills()
    const failing = skills[0]!.id
    mockWriteFile.mockImplementation((async (file: never, data: never, opts: never) => {
      if (String(file).replace(/\\/g, '/').includes(`/${failing}.tmp-`)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fsp.real.writeFile(file, data, opts)
    }) as typeof Fsp.writeFile)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes(`出厂技能复制失败（跳过）: ${failing}`))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, failing))).toBe(false)
    const entries = await readdir(join(inkmindDir, C().paths.skillsDir))
    for (const prefix of stagingResiduePrefixes(failing)) {
      expect(entries.filter(name => name.startsWith(prefix))).toEqual([])
    }
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(failing)
    expect(marker.seededSkills.length).toBe(skills.length - 1)
  }, 60_000)

  it('种子标记写入失败：错误上抛，种子本体已落盘（幂等重试无副作用）', async () => {
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(dest).endsWith(C().paths.workspaceSeedMarkerFile)) {
        throw Object.assign(new Error('EPERM: rename 被占用'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)

    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow('EPERM')

    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.agentPresetsFile))).toBe(true)
  }, 60_000)

  it('捆绑文件目标身份异常（被目录占用）：canonical 守卫 fail-closed 抛错', async () => {
    const presetsTarget = join(inkmindDir, C().paths.agentPresetsFile)
    await mkdir(presetsTarget, { recursive: true })
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`出厂种子目标不是普通文件：.*${C().paths.agentPresetsFile}`))

    await rm(presetsTarget, { recursive: true, force: true })
    await mkdir(join(wsRoot, C().paths.workspaceInstructionsFile), { recursive: true })
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`出厂种子目标不是普通文件：.*${C().paths.workspaceInstructionsFile}`))
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
  }, 60_000)
})

describe('replaceSkillPackage 原子替换与中断恢复', () => {
  it('目标不存在：复制到临时目录后 rename 提交；目标已存在：旧包备份成功后清理', async () => {
    const source = await makeSourceSkill()
    const target = join(inkmindDir, 'skills', 'demo')
    await replaceSkillPackage(inkmindDir, source, target)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 新版技能')

    const source2 = join(wsRoot, 'source2')
    await mkdir(source2, { recursive: true })
    await writeFile(join(source2, 'SKILL.md'), '# 第二版', 'utf-8')
    await replaceSkillPackage(inkmindDir, source2, target)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 第二版')
    const entries = await readdir(join(inkmindDir, 'skills'))
    for (const prefix of stagingResiduePrefixes('demo')) {
      expect(entries.filter(name => name.startsWith(prefix))).toEqual([])
    }
  })

  it('中断恢复：目标缺失且存在内部备份时先恢复备份再继续替换；残留临时/备份目录被清理', async () => {
    const source = await makeSourceSkill()
    const skillsDir = join(inkmindDir, 'skills')
    const target = join(skillsDir, 'demo')
    await mkdir(skillsDir, { recursive: true })
    const backup = join(skillsDir, 'demo.bak-11111111-1111-4111-8111-111111111111')
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'SKILL.md'), '# 旧版技能', 'utf-8')
    const staleTemp = join(skillsDir, 'demo.tmp-22222222-2222-4222-8222-222222222222')
    await mkdir(staleTemp, { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await replaceSkillPackage(inkmindDir, source, target)

    expect(warn.mock.calls.some(call => String(call[0]).includes('已恢复被中断替换的技能包'))).toBe(true)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 新版技能')
    expect(existsSync(backup)).toBe(false)
    expect(existsSync(staleTemp)).toBe(false)
  })

  it('提交失败：旧包回滚保留，临时包清理，不残留中转目录', async () => {
    const source = await makeSourceSkill()
    const target = join(inkmindDir, 'skills', 'demo')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), '# 旧版技能', 'utf-8')
    const targetKey = target.replace(/\\/g, '/')
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(src).replace(/\\/g, '/').includes('.tmp-') && String(dest).replace(/\\/g, '/') === targetKey) {
        throw Object.assign(new Error('EPERM: 提交被占用'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)

    await expect(replaceSkillPackage(inkmindDir, source, target)).rejects.toThrow('提交被占用')
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 旧版技能')
    const entries = await readdir(join(inkmindDir, 'skills'))
    for (const prefix of stagingResiduePrefixes('demo')) {
      expect(entries.filter(name => name.startsWith(prefix))).toEqual([])
    }
  })

  it('提交与回滚均失败：告警留痕，备份目录保留待人工清理', async () => {
    const source = await makeSourceSkill()
    const target = join(inkmindDir, 'skills', 'demo')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), '# 旧版技能', 'utf-8')
    const targetKey = target.replace(/\\/g, '/')
    mockRename.mockImplementation((async (src: string, dest: string) => {
      const from = String(src).replace(/\\/g, '/')
      const to = String(dest).replace(/\\/g, '/')
      if (to === targetKey && (from.includes('.tmp-') || from.includes('.bak-'))) {
        throw Object.assign(new Error('EPERM: 提交与回滚均被占用'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(replaceSkillPackage(inkmindDir, source, target)).rejects.toThrow('提交与回滚均被占用')
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('技能旧包恢复失败'))).toBe(true)
    const entries = await readdir(join(inkmindDir, 'skills'))
    expect(entries.filter(name => name.startsWith('demo.bak-')).length).toBeGreaterThan(0)
  })

  it('备份清理失败：告警留痕但目标已更新；临时包清理失败不掩盖原始错误', async () => {
    const source = await makeSourceSkill()
    const target = join(inkmindDir, 'skills', 'demo')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), '# 旧版技能', 'utf-8')
    mockRm.mockImplementation((async (path: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(path).replace(/\\/g, '/').includes('.bak-')) {
        throw Object.assign(new Error('EBUSY: 目录被占用'), { code: 'EBUSY' })
      }
      return fsp.real.rm(path, opts)
    }) as typeof Fsp.rm)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await replaceSkillPackage(inkmindDir, source, target)
    expect(warn.mock.calls.some(call => String(call[0]).includes('技能旧包备份清理失败'))).toBe(true)
    expect(await readFile(join(target, 'SKILL.md'), 'utf-8')).toBe('# 新版技能')

    const source2 = await makeSourceSkill('source2')
    const target2 = join(inkmindDir, 'skills', 'demo2')
    mockWriteFile.mockImplementation((async (file: never, data: never, opts: never) => {
      if (String(file).replace(/\\/g, '/').includes('.tmp-')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fsp.real.writeFile(file, data, opts)
    }) as typeof Fsp.writeFile)
    mockRm.mockImplementation((async (path: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(path).replace(/\\/g, '/').includes('.tmp-')) {
        throw Object.assign(new Error('EBUSY: 临时目录被占用'), { code: 'EBUSY' })
      }
      return fsp.real.rm(path, opts)
    }) as typeof Fsp.rm)

    await expect(replaceSkillPackage(inkmindDir, source2, target2)).rejects.toThrow('EBUSY')
    expect(warn.mock.calls.some(call => String(call[0]).includes('技能临时包清理失败'))).toBe(true)
  })
})

describe('mergeFactoryBindingsFor 边界', () => {
  async function writeBindings(value: unknown): Promise<void> {
    await mkdir(join(inkmindDir, C().paths.agentDir), { recursive: true })
    await writeFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), typeof value === 'string' ? value : JSON.stringify(value), 'utf-8')
  }

  it('绑定文件缺失：跳过合并视为成功且不创建文件', async () => {
    await expect(mergeFactoryBindingsFor(inkmindDir, ['write-body'])).resolves.toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile))).toBe(false)
  })

  it('绑定文件损坏（bindings 非对象）：跳过合并，文件原样不重建', async () => {
    await writeBindings('{"bindings":[1,2]}')
    await expect(mergeFactoryBindingsFor(inkmindDir, ['write-body'])).resolves.toBe(true)
    expect(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')).toBe('{"bindings":[1,2]}')
  })

  it('出厂绑定读取失败：返回 false 并留痕', async () => {
    const stripped: Record<string, string[]> = {}
    for (const agentId of Object.keys(FACTORY_BINDINGS)) stripped[agentId] = []
    await writeBindings({ bindings: stripped })
    mockReadBundledSkillBindings.mockRejectedValue(new Error('出厂绑定读取失败'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(mergeFactoryBindingsFor(inkmindDir, ['write-body'])).resolves.toBe(false)
    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂技能绑定读取失败（跳过绑定合并）'))).toBe(true)
  })

  it('只向既有数组追加交付技能；代理条目非数组不重建；无新增不写盘', async () => {
    const targetAgent = Object.keys(FACTORY_BINDINGS)[0]!
    const factory = FACTORY_BINDINGS[targetAgent]!
    expect(factory.length).toBeGreaterThan(0)
    const delivered = factory[0]!
    const stripped: Record<string, unknown> = {}
    for (const agentId of Object.keys(FACTORY_BINDINGS)) stripped[agentId] = []
    stripped['broken-agent'] = '用户改坏'
    await writeBindings({ bindings: stripped })

    await expect(mergeFactoryBindingsFor(inkmindDir, [delivered, 'not-installed'])).resolves.toBe(true)
    const after = JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')) as { bindings: Record<string, unknown> }
    expect(after.bindings['broken-agent']).toBe('用户改坏')
    const merged = after.bindings[targetAgent] as string[]
    expect(merged).toContain(delivered)
    expect(merged).not.toContain('not-installed')

    const before = await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')
    await expect(mergeFactoryBindingsFor(inkmindDir, [delivered])).resolves.toBe(true)
    expect(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')).toBe(before)
  })

  it('绑定合并写入失败：返回 false 并留痕，文件保持原样', async () => {
    const targetAgent = Object.keys(FACTORY_BINDINGS)[0]!
    const factory = FACTORY_BINDINGS[targetAgent]!
    const delivered = factory[0]!
    const stripped: Record<string, string[]> = {}
    for (const agentId of Object.keys(FACTORY_BINDINGS)) stripped[agentId] = []
    await writeBindings({ bindings: stripped })
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(dest).endsWith(C().paths.skillBindingsFile)) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(mergeFactoryBindingsFor(inkmindDir, [delivered])).resolves.toBe(false)
    expect(warn.mock.calls.some(call => String(call[0]).includes('技能绑定合并写入失败'))).toBe(true)
    const after = JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(after.bindings[targetAgent]).toEqual([])
  })
})

describe('reseedAgentConfig（恢复默认）范围边界', () => {
  it('恢复范围文件全部缺失时：删除 no-op，出厂内容重新落盘且排除项不创建', async () => {
    await mkdir(inkmindDir, { recursive: true })

    await reseedAgentConfig(inkmindDir)

    expect(existsSync(join(inkmindDir, C().paths.agentPresetsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.scopeMatrixFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.modelsFile))).toBe(false)
    expect(existsSync(join(inkmindDir, CONSTANTS_FILE))).toBe(false)
  }, 60_000)
})
