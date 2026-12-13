/**
 * 工作空间出厂种子补充单元测试（src/main/fs/workspace-seed.ts 缺口分支）
 *
 * 覆盖既有 workspace-seed.spec.ts 未触达的失败/降级路径：
 * - copyBundledFile / seedSkills / syncFactorySkillPackages 的复制与目录读取失败留痕跳过；
 * - 技能包原子替换（replaceSkillPackage）的提交失败：旧包原位保留、临时/备份目录不残留；
 * - 捆绑技能包内容摘要与在盘不一致（seededSkillDigests 台账）→ 整包覆盖更新；
 *   提交失败的旧包回滚、中转目录不残留、摘要台账不推进；
 * - mergeFactoryBindingsFor 的文件缺失/损坏、出厂绑定读取失败、条目非数组、写入失败，
 *   以及「绑定合并未就绪 → 已交付技能不进标记清单」（下次启动重试）。
 * 故障注入经 node:fs/promises 与 builtin-defaults 部分 mock（默认委托真实实现，按路径受控失败）；
 * 技能包复制的落点已是同盘唯一临时目录（<技能 id>.tmp-<uuid>），故障按该路径形态注入。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, cp } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as Fsp from 'node:fs/promises'

// electron mock：getPath/getAppPath 抛错与既有 spec 同口径（builtin-defaults 经向上查找定位仓库真实 defaults/）
vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

// node:fs/promises 部分 mock：委托真实实现，writeFile/mkdir/rename/rm 按用例受控失败
// （技能包复制走 tree-copy 的 asar 安全实现，落盘面是 writeFile，故技能复制故障注入点为 writeFile）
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

// node:fs 部分 mock：lstatSync / realpathSync 可受控（默认委托真实实现），
// 驱动「守卫放行后条目被换成非普通文件/链接」与「真实身份解析前后不一致」两类竞态窗口
const fspSync = vi.hoisted(() => ({
  real: null as unknown as typeof import('node:fs'),
  realpathRule: null as null | { suffix: string; nth: number; to: string },
  realpathCount: 0,
}))
const { mockLstatSync, mockRealpathSync } = vi.hoisted(() => ({ mockLstatSync: vi.fn(), mockRealpathSync: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>()
  fspSync.real = mod
  mockLstatSync.mockImplementation((...args: Parameters<typeof mod.lstatSync>) => mod.lstatSync(...args))
  const realpathImpl = (target: Parameters<typeof mod.realpathSync.native>[0], opts?: unknown) => {
    const key = String(target).replace(/\\/g, '/')
    const rule = fspSync.realpathRule
    if (rule && key.endsWith(rule.suffix)) {
      fspSync.realpathCount += 1
      if (fspSync.realpathCount === rule.nth) return rule.to
    }
    return mod.realpathSync.native(target, opts as never)
  }
  mockRealpathSync.mockImplementation(realpathImpl)
  const realpathSync = ((target: Parameters<typeof mod.realpathSync>[0], opts?: unknown) =>
    realpathImpl(target, opts)) as typeof mod.realpathSync
  realpathSync.native = realpathImpl as typeof mod.realpathSync.native
  return { ...mod, lstatSync: mockLstatSync, realpathSync }
})

// builtin-defaults 部分 mock：出厂读取器可受控失败（默认委托真实实现读仓库 defaults/）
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
  return {
    ...mod,
    listBundledSkills: mockListBundledSkills,
    readBundledSkillBindings: mockReadBundledSkillBindings,
  }
})

import {
  seedWorkspaceDefaults,
  reseedAgentConfig,
  seedMarkerPath,
} from '../../../src/main/fs/workspace-seed'
import { readBundledSkillBindings } from '../../../src/main/fs/builtin-defaults'
import { CONSTANTS_FILE } from '../../../src/shared/protocol'
import { C } from '../../../src/shared/app-config'

// 期望值真源：仓库真实 defaults/ 捆绑内容（动态读取，不硬编码出厂数据）
const FACTORY_BINDINGS = await readBundledSkillBindings()

let wsRoot: string
let inkmindDir: string

beforeEach(() => {
  // mockReset 会清空 factory 里设置的默认实现：逐一恢复为真实委托
  mockWriteFile.mockReset(); mockWriteFile.mockImplementation(fsp.real.writeFile)
  mockMkdir.mockReset(); mockMkdir.mockImplementation(fsp.real.mkdir)
  mockRename.mockReset(); mockRename.mockImplementation(fsp.real.rename)
  mockRm.mockReset(); mockRm.mockImplementation(fsp.real.rm)
  mockLstatSync.mockReset(); mockLstatSync.mockImplementation(fspSync.real.lstatSync)
  // realpath 桩在 factory 内按 ctl 状态判定，用例只重置状态（规则为空即透传真实实现）
  fspSync.realpathRule = null; fspSync.realpathCount = 0
  mockListBundledSkills.mockReset(); mockListBundledSkills.mockImplementation(() => bundled.real.listBundledSkills())
  mockReadBundledSkillBindings.mockReset(); mockReadBundledSkillBindings.mockImplementation(() => bundled.real.readBundledSkillBindings())
})

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed-extra-'))
  inkmindDir = join(wsRoot, '.inkmind')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(wsRoot)
})

/** 出厂捆绑各技能的包内容摘要（更新交付的判定基线，与 workspace-seed.digestSkillPackage 同算法）：
 *  真实 defaults/ 逐包算出，不硬编码。测试侧独立复算一遍，避免与实现共错 */
async function factorySkillDigests(): Promise<Record<string, string>> {
  const digests: Record<string, string> = {}
  for (const skill of await bundled.real.listBundledSkills()) {
    digests[skill.id] = digestOfDir(skill.dir)
  }
  return digests
}

/** 目录内容摘要：按相对路径排序后逐项喂 sha256（符号链接与非常规条目跳过） */
function digestOfDir(dir: string): string {
  const hash = createHash('sha256')
  const rels: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.isFile()) rels.push(relative(dir, full).split(sep).join('/'))
    }
  }
  walk(dir)
  rels.sort()
  for (const rel of rels) {
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(join(dir, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** 技能包替换的中转目录名前缀：<技能 id>.tmp-<uuid>（临时包）/ <技能 id>.bak-<uuid>（旧包备份） */
function stagingResiduePrefixes(skillId: string): string[] {
  return [`${skillId}.tmp-`, `${skillId}.bak-`]
}

/** 构造「已种子」工作空间：标记 + 全部捆绑技能目录 + 出厂绑定文件；返回捆绑技能 ID 清单。
 *  标记带出厂摘要台账（归一已完成的形态），用例按需单独制造摘要差额 */
async function buildSeeded(marker: Record<string, unknown>): Promise<string[]> {
  const skills = await bundled.real.listBundledSkills()
  await mkdir(join(inkmindDir, C().paths.agentDir), { recursive: true })
  for (const skill of skills) {
    await mkdir(join(inkmindDir, C().paths.skillsDir, skill.id), { recursive: true })
    await writeFile(join(inkmindDir, C().paths.skillsDir, skill.id, 'SKILL.md'), '# 技能', 'utf-8')
  }
  await writeFile(
    join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile),
    JSON.stringify({ bindings: FACTORY_BINDINGS }),
    'utf-8',
  )
  await writeFile(seedMarkerPath(inkmindDir), JSON.stringify({
    seededSkillDigests: await factorySkillDigests(),
    ...marker,
  }), 'utf-8')
  return skills.map(skill => skill.id)
}

/** 模拟升级：某捆绑技能未交付过（盘上删除 + 标记清单剔除），下次启动走增量交付 */
async function undeliver(ids: string[]): Promise<string> {
  const missing = ids[0]!
  await rm(join(inkmindDir, C().paths.skillsDir, missing), { recursive: true, force: true })
  const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as Record<string, unknown>
  await writeFile(seedMarkerPath(inkmindDir), JSON.stringify({ ...marker, seededSkills: ids.slice(1) }), 'utf-8')
  // 工作空间绑定同步去掉 missing：交付后出厂绑定合并（mergeFactoryBindingsFor）才会真正触发
  const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
  const stripped = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
  for (const agentId of Object.keys(stripped.bindings)) {
    stripped.bindings[agentId] = stripped.bindings[agentId]!.filter(id => id !== missing)
  }
  await writeFile(bindingsPath, JSON.stringify(stripped), 'utf-8')
  return missing
}

describe('seedWorkspaceDefaults 失败降级路径', () => {
  it('捆绑文件复制失败留痕跳过：agents/ 四配置缺失，其余文件与种子标记照常落盘', async () => {
    // mkdir 对 agents/ 目标受控失败 → copyBundledFile 捕获留痕跳过（其余目标独立复制不受牵连）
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

  it('工作空间 AGENTS.md 种子写入失败：不写种子标记并上抛（不留下永久缺文件的工作空间）', async () => {
    mockRename.mockImplementation((async (from: Parameters<typeof Fsp.rename>[0], to: Parameters<typeof Fsp.rename>[1]) => {
      if (String(to).endsWith(C().paths.workspaceInstructionsFile)) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return fsp.real.rename(from, to)
    }) as typeof Fsp.rename)
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow('工作空间指令文件种子失败')
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
  }, 60_000)

  it('出厂文件在复制后校验阶段发现路径身份异常：fail-closed 上抛（不按 I/O 故障静默跳过）', async () => {
    // agent-presets.yml 落盘后，提交前 canonical 复核（kind: file）判为目录形态
    // → copyBundledFile 识别为路径身份异常并原样上抛（与普通 I/O 故障的「留痕跳过」分流）
    const presetsTarget = join(inkmindDir, C().paths.agentPresetsFile).replace(/\\/g, '/')
    let seen = 0
    mockLstatSync.mockImplementation((...args: Parameters<typeof fspSync.real.lstatSync>) => {
      // throwIfNoEntry 缺省下真实 lstatSync 恒返回 Stats（不存在的路径直接抛错）
      const info = fspSync.real.lstatSync(...args) as import('node:fs').Stats
      if (String(args[0]).replace(/\\/g, '/') !== presetsTarget) return info
      // 落盘前两次守卫均判「不存在」（lstat 抛 ENOENT），落盘后的提交前复核（首次成功的 lstat）判为目录形态
      seen += 1
      if (seen < 1) return info
      // 派生对象：保留真实 Stats 的原型链（isSymbolicLink 等方法读自身字段），只改形态判定
      const asDirectory = Object.create(info) as import('node:fs').Stats
      asDirectory.isFile = () => false
      asDirectory.isDirectory = () => true
      return asDirectory
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`路径不是普通文件：.*${C().paths.agentPresetsFile}`))

    // 路径身份异常不在可降级面内：不得被记为「复制失败（跳过）」后继续种子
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
    // 技能包先复制进同盘唯一临时目录（<id>.tmp-<uuid>）再 rename 提交：按临时目录内的落盘路径注入故障
    mockWriteFile.mockImplementation((async (file: never, data: never, opts: never) => {
      if (String(file).replace(/\\/g, '/').includes(`/${failing}.tmp-`)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fsp.real.writeFile(file, data, opts)
    }) as typeof Fsp.writeFile)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes(`出厂技能复制失败（跳过）: ${failing}`))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, failing))).toBe(false)
    // 复制失败的临时目录由 replaceSkillPackage 的 catch 清理，不留中转残留
    const entries = await readdir(join(inkmindDir, C().paths.skillsDir))
    for (const prefix of stagingResiduePrefixes(failing)) {
      expect(entries.filter(name => name.startsWith(prefix))).toEqual([])
    }
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(failing)
    expect(marker.seededSkills.length).toBe(skills.length - 1)
  }, 60_000)

  it('种子标记写入失败：错误上抛，种子本体已落盘（幂等重试无副作用）', async () => {
    // writeJson 经 writeTextAtomically 的 rename 提交：只对种子标记路径的 rename 受控失败，
    // 其余捆绑文件（同走原子写）与技能包提交（cp+rename）照常落盘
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

  it('捆绑文件目标身份异常（被目录占用）：canonical 守卫 fail-closed 抛错，.inkmind 与工作空间根同口径', async () => {
    // agent-presets.yml 位置被目录占用 → copyBundledFile 的普通文件校验 fail-closed 抛出（不静默跳过）
    const presetsTarget = join(inkmindDir, C().paths.agentPresetsFile)
    await mkdir(presetsTarget, { recursive: true })
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`出厂种子目标不是普通文件：.*${C().paths.agentPresetsFile}`))

    // 工作空间根 AGENTS.md 同口径（copyBundledFile 的根参数为 workspaceRoot）
    await rm(presetsTarget, { recursive: true, force: true })
    await mkdir(join(wsRoot, C().paths.workspaceInstructionsFile), { recursive: true })
    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).rejects.toThrow(new RegExp(`出厂种子目标不是普通文件：.*${C().paths.workspaceInstructionsFile}`))
    expect(existsSync(seedMarkerPath(inkmindDir))).toBe(false)
  }, 60_000)
})

describe('syncFactorySkillPackages（增量交付）降级路径', () => {
  it('标记文件损坏（非对象）：直通返回不抛错不复活内容', async () => {
    await mkdir(inkmindDir, { recursive: true })
    await writeFile(seedMarkerPath(inkmindDir), 'null', 'utf-8')

    await expect(seedWorkspaceDefaults(wsRoot, inkmindDir)).resolves.toBeUndefined()
    expect(existsSync(join(inkmindDir, C().paths.skillsDir))).toBe(false)
  })

  it('出厂技能目录读取失败：跳过增量交付，标记原样', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    await rm(join(inkmindDir, C().paths.skillsDir, ids[0]!), { recursive: true, force: true })
    mockListBundledSkills.mockRejectedValue(new Error('目录读取失败'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂技能目录读取失败（跳过增量技能交付）'))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, ids[0]!))).toBe(false)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).toEqual([])
  }, 60_000)

  it('增量复制失败留痕跳过：标记清单不含失败技能（下次启动重试）', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const failing = await undeliver(ids)
    mockWriteFile.mockImplementation((async (file: never, data: never, opts: never) => {
      // 只对技能包中转目录的落盘注入故障：标记与绑定写入照常
      if (String(file).replace(/\\/g, '/').includes('.tmp-')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fsp.real.writeFile(file, data, opts)
    }) as typeof Fsp.writeFile)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes(`出厂技能增量复制失败（跳过）: ${failing}`))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, failing))).toBe(false)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(failing)
  }, 60_000)

  it('标记清单写入失败留痕：技能已交付、绑定已合并，仅清单未回写', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    // 只对种子标记路径的 rename 受控失败（绑定合并写入不受影响）
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(dest).includes(C().paths.workspaceSeedMarkerFile)) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('种子标记技能清单写入失败（下次启动重试）'))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing, 'SKILL.md'))).toBe(true)
    const bindings = JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(Object.values(bindings.bindings).flat()).toContain(missing)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(missing)
  }, 60_000)

  it('包内容更新提交失败：旧包原位保留、备份回滚成功，中转目录无残留且摘要台账不推进', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const updating = ids[1]!
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkillDigests: Record<string, string>
    }
    const factoryDigest = marker.seededSkillDigests[updating]!
    // 制造摘要差额：台账记别的摘要 → 正常路径整包覆盖更新
    marker.seededSkillDigests = { ...marker.seededSkillDigests, [updating]: '0'.repeat(64) }
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify(marker), 'utf-8')
    const staleBody = '# 旧版技能正文（版本落后场景）'
    await writeFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), staleBody, 'utf-8')
    // 只让「临时包 → 目标」这一步提交失败：备份 rename 与回滚 rename 放行，旧包得以原位恢复
    const target = join(inkmindDir, C().paths.skillsDir, updating).replace(/\\/g, '/')
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(src).replace(/\\/g, '/').includes('.tmp-') && String(dest).replace(/\\/g, '/') === target) {
        throw Object.assign(new Error('EPERM: 提交被占用'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes(`出厂技能更新交付失败（保留旧包）: ${updating}`))).toBe(true)
    // 旧包完整回位（回滚 rename 成功），未被临时包截断
    expect(await readFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), 'utf-8')).toBe(staleBody)
    // 临时包与备份目录均被清理：盘上只剩技能包本身
    const entries = await readdir(join(inkmindDir, C().paths.skillsDir))
    for (const prefix of stagingResiduePrefixes(updating)) {
      expect(entries.filter(name => name.startsWith(prefix))).toEqual([])
    }
    // 摘要台账不推进：下次启动继续重试同一次更新
    const after = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkillDigests: Record<string, string> }
    expect(after.seededSkillDigests[updating]).toBe('0'.repeat(64))
    expect(factoryDigest).not.toBe('0'.repeat(64))
  }, 60_000)

  it('捆绑技能包内容与在盘一致：不触发覆盖更新（摘要台账稳态）', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const stable = ids[0]!
    // buildSeeded 写入的占位 SKILL.md 与捆绑包内容不同，先整包同步成捆绑内容
    const bundledDir = (await bundled.real.listBundledSkills()).find(skill => skill.id === stable)!.dir
    await rm(join(inkmindDir, C().paths.skillsDir, stable), { recursive: true, force: true })
    await cp(bundledDir, join(inkmindDir, C().paths.skillsDir, stable), { recursive: true })
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      await seedWorkspaceDefaults(wsRoot, inkmindDir)
      expect(info.mock.calls.some(call => String(call[0]).includes(`更新交付出厂技能: ${stable}`))).toBe(false)
    } finally {
      info.mockRestore()
    }
  }, 60_000)

  it('捆绑技能包内容与在盘不同（摘要可算）：整包覆盖更新并推进摘要台账', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const updating = ids[0]!
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkillDigests: Record<string, string>
    }
    const staleDigest = marker.seededSkillDigests[updating]!
    // 捆绑包内容换成与在盘不同的形态 → 摘要变化触发整包覆盖
    const fakeSkillDir = await mkdtemp(join(tmpdir(), 'inkmind-bundled-skill-'))
    await writeFile(join(fakeSkillDir, 'SKILL.md'), '# 出厂新版技能正文', 'utf-8')
    const newDigest = digestOfDir(fakeSkillDir)
    mockListBundledSkills.mockImplementation(async () => (await bundled.real.listBundledSkills())
      .map(skill => (skill.id === updating ? { id: skill.id, dir: fakeSkillDir } : skill)))
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      await seedWorkspaceDefaults(wsRoot, inkmindDir)
      expect(await readFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), 'utf-8')).toBe('# 出厂新版技能正文')
      expect(info.mock.calls.some(call => String(call[0]).includes(`更新交付出厂技能: ${updating}`))).toBe(true)
      const after = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkillDigests: Record<string, string> }
      expect(after.seededSkillDigests[updating]).toBe(newDigest)
      expect(after.seededSkillDigests[updating]).not.toBe(staleDigest)
    } finally {
      info.mockRestore()
      await rmWithRetry(fakeSkillDir)
    }
  }, 60_000)

  it('捆绑技能包只含目录项（无可算文件）：摘要稳定为同一值，不误触发覆盖', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const broken = ids[0]!
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkillDigests: Record<string, string>
    }
    // 空包（只有子目录、无普通文件）：摘要为「空内容」固定值，与台账一致时不覆盖
    const fakeSkillDir = await mkdtemp(join(tmpdir(), 'inkmind-bundled-skill-'))
    await mkdir(join(fakeSkillDir, 'references'), { recursive: true })
    const emptyDigest = digestOfDir(fakeSkillDir)
    marker.seededSkillDigests = { ...marker.seededSkillDigests, [broken]: emptyDigest }
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify(marker), 'utf-8')
    mockListBundledSkills.mockImplementation(async () => (await bundled.real.listBundledSkills())
      .map(skill => (skill.id === broken ? { id: skill.id, dir: fakeSkillDir } : skill)))
    const userBody = '# 用户正文（摘要一致时不得被覆盖）'
    await writeFile(join(inkmindDir, C().paths.skillsDir, broken, 'SKILL.md'), userBody, 'utf-8')
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      await seedWorkspaceDefaults(wsRoot, inkmindDir)
      expect(await readFile(join(inkmindDir, C().paths.skillsDir, broken, 'SKILL.md'), 'utf-8')).toBe(userBody)
      expect(info.mock.calls.some(call => String(call[0]).includes(`更新交付出厂技能: ${broken}`))).toBe(false)
    } finally {
      info.mockRestore()
      await rmWithRetry(fakeSkillDir)
    }
  }, 60_000)

  it('包内容更新提交失败且旧包回滚也失败：留痕告警，备份目录保留待人工清理', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const updating = ids[1]!
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkillDigests: Record<string, string>
    }
    marker.seededSkillDigests = { ...marker.seededSkillDigests, [updating]: '0'.repeat(64) }
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify(marker), 'utf-8')
    const staleBody = '# 旧版技能正文（回滚也失败场景）'
    await writeFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), staleBody, 'utf-8')
    const target = join(inkmindDir, C().paths.skillsDir, updating).replace(/\\/g, '/')
    // 提交失败（tmp → target）且回滚失败（backup → target）：旧包留在备份目录形态
    mockRename.mockImplementation((async (src: string, dest: string) => {
      const from = String(src).replace(/\\/g, '/')
      const to = String(dest).replace(/\\/g, '/')
      if (to === target && (from.includes('.tmp-') || from.includes('.bak-'))) {
        throw Object.assign(new Error('EPERM: 提交与回滚均被占用'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    // 回滚失败单独留痕（console.error 级）：旧包以 .bak-<uuid> 形态留在盘上，不静默丢弃
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('技能旧包恢复失败'))).toBe(true)
    const entries = await readdir(join(inkmindDir, C().paths.skillsDir))
    expect(entries.filter(name => name.startsWith(stagingResiduePrefixes(updating)[1]!)).length).toBeGreaterThan(0)
    // 摘要台账不推进：下次启动继续重试同一次更新
    const after = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkillDigests: Record<string, string> }
    expect(after.seededSkillDigests[updating]).toBe('0'.repeat(64))
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  }, 60_000)

  it('包内容更新成功但备份目录清理失败：留痕告警，技能内容已更新', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const updating = ids[1]!
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkillDigests: Record<string, string>
    }
    const factoryDigest = marker.seededSkillDigests[updating]!
    marker.seededSkillDigests = { ...marker.seededSkillDigests, [updating]: '0'.repeat(64) }
    await writeFile(seedMarkerPath(inkmindDir), JSON.stringify(marker), 'utf-8')
    await writeFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), '# 旧版技能正文', 'utf-8')
    // 提交成功后备份目录的 rm 失败（Windows 句柄占用）：交付已完成，仅留痕待人工清理
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target).replace(/\\/g, '/').includes('.bak-')) {
        throw Object.assign(new Error('EBUSY: 目录被占用'), { code: 'EBUSY' })
      }
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('技能旧包备份清理失败'))).toBe(true)
    // 内容已是出厂新版；摘要台账推进到出厂包摘要
    expect(await readFile(join(inkmindDir, C().paths.skillsDir, updating, 'SKILL.md'), 'utf-8')).not.toBe('# 旧版技能正文')
    const after = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkillDigests: Record<string, string> }
    expect(after.seededSkillDigests[updating]).toBe(factoryDigest)
  }, 60_000)

  it('技能包复制失败且临时目录清理也失败：留痕告警，不掩盖原始复制错误', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const failing = await undeliver(ids)
    // 复制中转目录落盘失败（EBUSY），其清理 rm 也失败：两条留痕都要出现，技能不进标记清单
    mockWriteFile.mockImplementation((async (file: never, data: never, opts: never) => {
      if (String(file).replace(/\\/g, '/').includes('.tmp-')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fsp.real.writeFile(file, data, opts)
    }) as typeof Fsp.writeFile)
    mockRm.mockImplementation((async (target: string, opts?: Parameters<typeof Fsp.rm>[1]) => {
      if (String(target).replace(/\\/g, '/').includes('.tmp-')) {
        throw Object.assign(new Error('EBUSY: 临时目录被占用'), { code: 'EBUSY' })
      }
      return fsp.real.rm(target, opts)
    }) as typeof Fsp.rm)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('技能临时包清理失败'))).toBe(true)
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(failing)
  }, 60_000)

  it('标记缺 seededSkills 清单（损坏标记）：跳过增量交付，标记与绑定原样', async () => {
    await buildSeeded({ seededAt: 'old' })
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    const before = await readFile(bindingsPath, 'utf-8')
    const markerBefore = await readFile(seedMarkerPath(inkmindDir), 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    // 损坏标记不作为交付依据：不补种技能、不合并绑定、不回写标记
    expect(await readFile(bindingsPath, 'utf-8')).toBe(before)
    expect(await readFile(seedMarkerPath(inkmindDir), 'utf-8')).toBe(markerBefore)
  }, 60_000)
})

describe('mergeFactoryBindingsFor（增量交付的绑定合并）边界', () => {
  it('绑定文件缺失：交付技能但跳过绑定合并（缺失由读取回退覆盖出厂全量）', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    await rm(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), { force: true })

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile))).toBe(false)
    // 读取侧自动回退出厂全量绑定 = 无需合并，视为绑定已就绪：技能记入交付清单
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).toContain(missing)
  }, 60_000)

  it('绑定文件损坏（bindings 非对象）：跳过合并，文件原样不重建', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    await writeFile(bindingsPath, '{"bindings":[1,2]}', 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing))).toBe(true)
    expect(await readFile(bindingsPath, 'utf-8')).toBe('{"bindings":[1,2]}')
    // 损坏副本由读取侧回退出厂全量，交付记为完成
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).toContain(missing)
  }, 60_000)

  it('出厂绑定读取失败：技能交付保留，绑定合并跳过留痕且不进交付清单', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    mockReadBundledSkillBindings.mockRejectedValue(new Error('出厂绑定读取失败'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('出厂技能绑定读取失败（跳过绑定合并）'))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing))).toBe(true)
    const bindings = JSON.parse(await readFile(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile), 'utf-8')) as { bindings: Record<string, string[]> }
    expect(Object.values(bindings.bindings).flat()).not.toContain(missing)
    // 绑定未就绪 → 不写 delivered 标记：下次启动重试合并（否则绑定永久缺项）
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(missing)
  }, 60_000)

  it('代理条目被改成非数组：不重建不追加（尊重用户现状）', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    const broken: Record<string, string> = {}
    for (const agentId of Object.keys(FACTORY_BINDINGS)) broken[agentId] = '用户改坏'
    await writeFile(bindingsPath, JSON.stringify({ bindings: broken }), 'utf-8')

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing))).toBe(true)
    const after = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, unknown> }
    expect(after.bindings).toEqual(broken)
    // 无可追加项（非数组条目）不算合并失败：交付记为完成，用户可在设置页手动绑定
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).toContain(missing)
  }, 60_000)

  it('绑定合并写入失败：技能已交付，留痕且不进交付清单', async () => {
    const ids = await buildSeeded({ seededAt: 'x', seededSkills: [] })
    const missing = await undeliver(ids)
    // 工作空间绑定里去掉 missing：交付后出厂绑定才会真正合并（触发 persistSkillBindings）
    const bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile)
    const stripped = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    for (const agentId of Object.keys(stripped.bindings)) {
      stripped.bindings[agentId] = stripped.bindings[agentId]!.filter(id => id !== missing)
    }
    await writeFile(bindingsPath, JSON.stringify(stripped), 'utf-8')
    mockRename.mockImplementation((async (src: string, dest: string) => {
      if (String(dest).endsWith(C().paths.skillBindingsFile)) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return fsp.real.rename(src, dest)
    }) as typeof Fsp.rename)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await seedWorkspaceDefaults(wsRoot, inkmindDir)

    expect(warn.mock.calls.some(call => String(call[0]).includes('技能绑定合并写入失败'))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, missing))).toBe(true)
    // 绑定文件仍是合并前内容（写入失败不落半成品）
    const after = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(after.bindings).toEqual(stripped.bindings)
    // 合并失败不写 delivered：标记里没有该技能，下次启动继续重试合并
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as { seededSkills: string[] }
    expect(marker.seededSkills).not.toContain(missing)
  }, 60_000)
})

describe('reseedAgentConfig（恢复默认）范围边界', () => {
  it('恢复范围文件全部缺失时：删除 no-op，出厂内容重新落盘且排除项不创建', async () => {
    await mkdir(inkmindDir, { recursive: true })

    await reseedAgentConfig(inkmindDir)

    expect(existsSync(join(inkmindDir, C().paths.agentPresetsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.skillBindingsFile))).toBe(true)
    expect(existsSync(join(inkmindDir, C().paths.agentDir, C().paths.scopeMatrixFile))).toBe(true)
    // 排除项（模型凭据/流水线模板/全局常量）不创建
    expect(existsSync(join(inkmindDir, C().paths.modelsFile))).toBe(false)
    expect(existsSync(join(inkmindDir, C().paths.pipelineTemplatesFile))).toBe(false)
    expect(existsSync(join(inkmindDir, CONSTANTS_FILE))).toBe(false)
  }, 60_000)
})
