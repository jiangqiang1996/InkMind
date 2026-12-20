/**
 * 工作空间出厂种子补充单元测试（二：增量交付的台账/矩阵/指令段缺口分支）
 *
 * 覆盖既有 spec 未触达的分支：
 * - 技能目录已在盘但不在标记清单 → 认领入清单（不重复复制、不覆盖用户改动）；
 * - 工具绑定增量：出厂绑定表读取失败、工作空间副本缺失/顶层形状无效/内容损坏、整行交付、
 *   副本落盘失败、种子标记台账写入失败；
 * - 指令段增量：出厂指令文件不可读、出厂无该段、工作空间指令文件路径身份异常（canonical 守卫
 *   fail-closed）、提交前并发修改（mtime/内容 CAS 放弃交付）、段落写入失败；
 * - 技能版本更新：整包覆盖经「同盘临时目录 → 备份 rename → 提交」交付，成功后无 .tmp- 与 .bak- 中转残留。
 *
 * 故障注入经 builtin-defaults（readBundleText 出厂文本读取缝）/ json-ops / node:fs/promises
 * 部分 mock（默认委托真实实现，按路径受控失败）；出厂文本的读取缝是 readBundleText——
 * workspace-seed 经它读捆绑文件，替换 resolveBundledDefaultsDir 不再影响模块内部的读取。
 * 工作空间夹具由真实种子生成（seedWorkspaceDefaults 自身即出厂真源），不硬编码出厂数据。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as Fsp from 'node:fs/promises'

// electron mock：单测环境无 electron（builtin-defaults 经向上查找定位仓库真实 defaults/）
vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

// builtin-defaults 部分 mock：出厂绑定表读取与捆绑文本读取可受控失败/替换
import type * as BuiltinDefaults from '../../../src/main/fs/builtin-defaults.js'
const bundled = vi.hoisted(() => ({ real: null as unknown as typeof import('../../../src/main/fs/builtin-defaults.js') }))
const { mockReadBundledToolBindings, mockReadBundleText } = vi.hoisted(() => ({
  mockReadBundledToolBindings: vi.fn(),
  mockReadBundleText: vi.fn(),
}))
vi.mock('../../../src/main/fs/builtin-defaults.js', async (importOriginal) => {
  const mod = await importOriginal<typeof BuiltinDefaults>()
  bundled.real = mod
  mockReadBundledToolBindings.mockImplementation(() => mod.readBundledToolBindings())
  mockReadBundleText.mockImplementation((relPath: string) => mod.readBundleText(relPath))
  return {
    ...mod,
    readBundledToolBindings: mockReadBundledToolBindings,
    readBundleText: mockReadBundleText,
  }
})

// node:fs/promises 部分 mock：readFile 可受控（默认委托真实实现），用于模拟提交前的并发修改
const fspActual = vi.hoisted(() => ({ readFile: null as unknown as typeof Fsp.readFile, real: null as unknown as typeof import('node:fs') }))
const { mockReadFile } = vi.hoisted(() => ({ mockReadFile: vi.fn() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof Fsp>()
  fspActual.readFile = mod.readFile
  mockReadFile.mockImplementation((...args: unknown[]) => (mod.readFile as (...a: unknown[]) => unknown)(...args))
  return { ...mod, default: { ...mod, readFile: mockReadFile }, readFile: mockReadFile }
})

// node:fs 部分 mock：lstatSync 可受控（默认委托真实实现），
// 驱动「canonical 守卫放行后条目被换成非普通文件」的竞态窗口
const { mockLstatSync } = vi.hoisted(() => ({ mockLstatSync: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>()
  fspActual.real = mod
  mockLstatSync.mockImplementation((...args: Parameters<typeof mod.lstatSync>) => mod.lstatSync(...args))
  return { ...mod, lstatSync: mockLstatSync }
})

// json-ops 部分 mock：writeJson 可受控失败（默认委托真实实现）
import type * as JsonOps from '../../../src/main/fs/json-ops.js'
const jsonOps = vi.hoisted(() => ({ real: null as unknown as typeof import('../../../src/main/fs/json-ops.js') }))
const { mockWriteJson } = vi.hoisted(() => ({ mockWriteJson: vi.fn() }))
vi.mock('../../../src/main/fs/json-ops.js', async (importOriginal) => {
  const mod = await importOriginal<typeof JsonOps>()
  jsonOps.real = mod
  mockWriteJson.mockImplementation((filePath: string, data: unknown) => mod.writeJson(filePath, data))
  return { ...mod, writeJson: mockWriteJson }
})

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed.js'
import { effectiveToolBindings } from '../../../src/main/fs/agent-config.js'
import { C } from '../../../src/shared/app-config.js'

let wsRoot: string
let inkmindDir: string
let warnSpy: ReturnType<typeof vi.spyOn>

/** 工作空间工具绑定副本路径（与出厂同构的 { bindings: { agentId: string[] } }） */
function matrixPath(): string {
  return join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile)
}

/** 读回工作空间副本的 bindings 键（整条交付用例的断言落在读侧口径：绑定表是授权面，
 *  读回经 agent-config 的归一，非数组值的冗余键被逐条剔除） */
async function readBindings(): Promise<Record<string, string[]>> {
  return effectiveToolBindings(inkmindDir)
}

function skillPath(id: string): string {
  return join(inkmindDir, C().paths.skillsDir, id, 'SKILL.md')
}

async function readMarker(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as Record<string, unknown>
}

async function writeMarker(marker: Record<string, unknown>): Promise<void> {
  await writeFile(seedMarkerPath(inkmindDir), JSON.stringify(marker), 'utf-8')
}

/** 首次全量种子（夹具真源：出厂内容由种子自身落盘） */
async function seedOnce(): Promise<void> {
  await seedWorkspaceDefaults(wsRoot, inkmindDir)
}

function warnMessages(): string[] {
  return warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))
}

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed-x2-'))
  inkmindDir = join(wsRoot, '.inkmind')
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  mockReadBundledToolBindings.mockReset()
  mockReadBundledToolBindings.mockImplementation(() => bundled.real.readBundledToolBindings())
  mockReadBundleText.mockReset()
  mockReadBundleText.mockImplementation((relPath: string) => bundled.real.readBundleText(relPath))
  mockReadFile.mockReset()
  mockReadFile.mockImplementation((...args: unknown[]) => (fspActual.readFile as (...a: unknown[]) => unknown)(...args))
  mockLstatSync.mockReset()
  mockLstatSync.mockImplementation((...args: unknown[]) => (fspActual.real as unknown as { lstatSync: (...a: unknown[]) => unknown }).lstatSync(...args))
  mockWriteJson.mockReset()
  mockWriteJson.mockImplementation((filePath: string, data: unknown) => jsonOps.real.writeJson(filePath, data))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(wsRoot)
})

describe('出厂技能增量交付：清单外但已在盘的技能', () => {
  it('技能目录已在盘而清单未记录：认领入清单并按出厂包恢复内容（副本不是定制通道）', async () => {
    await seedOnce()
    const marker = await readMarker()
    const ids = marker.seededSkills as string[]
    const [adopted] = ids
    await writeMarker({ ...marker, seededSkills: ids.slice(1) })
    await writeFile(skillPath(adopted!), '# 用户改动', 'utf-8')

    await seedOnce()

    // 认领入清单（追加到清单末尾，顺序无关紧要）
    expect((await readMarker()).seededSkills).toEqual(expect.arrayContaining(ids))
    expect(((await readMarker()).seededSkills as string[]).sort()).toEqual([...ids].sort())
    // 出厂管理内容：清单外但已在盘的同名出厂技能目录被认领后按捆绑包恢复
    const bundledMd = await readFile(join(bundled.real.resolveBundledDefaultsDir(), 'skills', adopted!, 'SKILL.md'), 'utf-8')
    expect(await readFile(skillPath(adopted!), 'utf-8')).toBe(bundledMd)
  }, 60_000)

  it('清单与摘要台账均未登记但同名目录内容与出厂包一致：认领交付并补记摘要台账', async () => {
    await seedOnce()
    const marker = await readMarker()
    const ids = marker.seededSkills as string[]
    const digests = marker.seededSkillDigests as Record<string, string>
    const [adopted] = ids
    const originalDigest = digests[adopted!]!
    // 模拟上次交付后标记写盘前中断：目录已与出厂包完全一致，但清单与摘要台账均无该技能记录
    const nextDigests = { ...digests }
    delete nextDigests[adopted!]
    await writeMarker({ ...marker, seededSkills: ids.slice(1), seededSkillDigests: nextDigests })
    const beforeContent = await readFile(skillPath(adopted!), 'utf-8')

    await seedOnce()

    const after = await readMarker()
    expect((after.seededSkills as string[]).sort()).toEqual([...ids].sort())
    expect((after.seededSkillDigests as Record<string, string>)[adopted!]).toBe(originalDigest)
    // 内容一致：认领不触发覆盖复制，原样保留
    expect(await readFile(skillPath(adopted!), 'utf-8')).toBe(beforeContent)
  }, 60_000)
})

describe('出厂工具绑定增量交付降级路径', () => {
  it('出厂绑定表读取失败：留痕跳过，工作空间副本保持原样', async () => {
    await seedOnce()
    const before = await readFile(matrixPath(), 'utf-8')
    mockReadBundledToolBindings.mockRejectedValue(new Error('捆绑绑定表不可读'))

    await seedOnce()

    expect(warnMessages().some(message => message.includes('出厂工具矩阵读取失败（跳过矩阵增量交付）'))).toBe(true)
    expect(await readFile(matrixPath(), 'utf-8')).toBe(before)
  }, 60_000)

  it('工作空间副本文件缺失：跳过合并且不创建文件', async () => {
    await seedOnce()
    await rm(matrixPath(), { force: true })

    await seedOnce()

    expect(existsSync(matrixPath())).toBe(false)
    expect(warnMessages().filter(message => message.includes('工具矩阵'))).toEqual([])
  }, 60_000)

  it('工作空间副本顶层形状无效（数组）：跳过合并且不覆盖原文件', async () => {
    await seedOnce()
    await writeFile(matrixPath(), '[1,2,3]', 'utf-8')

    await seedOnce()

    expect(await readFile(matrixPath(), 'utf-8')).toBe('[1,2,3]')
    expect(warnMessages().filter(message => message.includes('工具矩阵'))).toEqual([])
  }, 60_000)

  it('工作空间副本内容损坏（非法 JSON）：跳过合并且不覆盖原文件', async () => {
    await seedOnce()
    await writeFile(matrixPath(), '{oops', 'utf-8')

    await seedOnce()

    expect(await readFile(matrixPath(), 'utf-8')).toBe('{oops')
    expect(warnMessages().filter(message => message.includes('工具矩阵'))).toEqual([])
  }, 60_000)

  it('首次种子时出厂绑定表读取失败：标记台账留空，种子本体照常落盘', async () => {
    mockReadBundledToolBindings.mockRejectedValue(new Error('捆绑绑定表不可读'))

    await seedOnce()

    expect(warnMessages().some(message => message.includes('出厂工具矩阵读取失败（种子标记台账留空，下次启动补齐）'))).toBe(true)
    const marker = await readMarker()
    expect(marker.seededTools).toBeUndefined()
    expect(Array.isArray(marker.seededSkills)).toBe(true)
    // 绑定副本本体已复制进工作空间（下次启动可据此补齐台账）
    expect(existsSync(matrixPath())).toBe(true)
  }, 60_000)

  it('工作空间无条目且台账无记录：升级新增内置代理整条交付并回写台账', async () => {
    await seedOnce()
    const factory = await bundled.real.readBundledToolBindings()
    const marker = await readMarker()
    // 工作空间副本清空 + 台账清空：出厂全部代理均视为升级新增内置代理
    await writeFile(matrixPath(), '{"bindings":{}}', 'utf-8')
    await writeMarker({ ...marker, seededTools: {} })

    await seedOnce()

    expect(await readBindings()).toEqual(factory)
    expect((await readMarker()).seededTools).toEqual(factory)
  }, 60_000)

  it('副本落盘失败：留痕跳过且不回写台账（下次启动重试）', async () => {
    await seedOnce()
    const marker = await readMarker()
    await writeFile(matrixPath(), '{"bindings":{}}', 'utf-8')
    await writeMarker({ ...marker, seededTools: {} })
    mockWriteJson.mockImplementation((filePath: string, data: unknown) =>
      filePath === matrixPath() ? Promise.reject(new Error('EPERM: 拒绝访问')) : jsonOps.real.writeJson(filePath, data))

    await seedOnce()

    expect(warnMessages().some(message => message.includes('工具矩阵增量落盘失败（跳过，下次启动重试）'))).toBe(true)
    expect((await readMarker()).seededTools).toEqual({})
    expect(await readFile(matrixPath(), 'utf-8')).toBe('{"bindings":{}}')
  }, 60_000)

  it('台账写入失败：副本已交付，仅台账留痕（下次启动重试）', async () => {
    await seedOnce()
    const factory = await bundled.real.readBundledToolBindings()
    const marker = await readMarker()
    await writeFile(matrixPath(), '{"bindings":{}}', 'utf-8')
    await writeMarker({ ...marker, seededTools: {} })
    mockWriteJson.mockImplementation((filePath: string, data: unknown) =>
      filePath === seedMarkerPath(inkmindDir) ? Promise.reject(new Error('EPERM: 拒绝访问')) : jsonOps.real.writeJson(filePath, data))

    await seedOnce()

    expect(warnMessages().some(message => message.includes('种子标记工具台账写入失败（下次启动重试）'))).toBe(true)
    // 副本交付已完成（落盘失败只影响台账留痕）
    expect(await readBindings()).toEqual(factory)
    expect((await readMarker()).seededTools).toEqual({})
  }, 60_000)
})


describe('出厂技能包内容更新交付（seededSkillDigests 台账）', () => {
  const SKILL_ID = 'import-novel'

  function bundledSkillFile(rel: string): Promise<string> {
    return readFile(join(bundled.real.resolveBundledDefaultsDir(), 'skills', SKILL_ID, rel), 'utf-8')
  }

  /** 捆绑技能包内容摘要（与 workspace-seed.digestSkillPackage 同算法，测试侧独立复算） */
  function bundledSkillDigest(): string {
    const dir = join(bundled.real.resolveBundledDefaultsDir(), 'skills', SKILL_ID)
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

  /** 技能包替换的中转残留：<技能 id>.tmp-<uuid> / <技能 id>.bak-<uuid> 目录名 */
  async function stagingResidue(skillId: string): Promise<string[]> {
    const entries = await readdir(join(inkmindDir, C().paths.skillsDir))
    return entries.filter(name => name.startsWith(`${skillId}.tmp-`) || name.startsWith(`${skillId}.bak-`))
  }

  it('旧标记无摘要台账：在盘技能一次性整包归一为出厂内容并补记台账', async () => {
    await seedOnce()
    const target = skillPath(SKILL_ID)
    await writeFile(target, '旧版技能正文（工作空间遗留副本）', 'utf-8')
    const marker = await readMarker()
    delete marker.seededSkillDigests
    await writeMarker(marker)

    await seedOnce()

    expect(await readFile(target, 'utf-8')).toBe(await bundledSkillFile('SKILL.md'))
    const digests = (await readMarker()).seededSkillDigests as Record<string, string>
    expect(digests[SKILL_ID]).toBe(bundledSkillDigest())
    // 整包归一经「同盘临时目录 → 备份 rename → 提交」：临时包与旧包备份均被清理
    expect(await stagingResidue(SKILL_ID)).toEqual([])
  }, 60_000)

  it('在盘内容与出厂一致：稳态不触发覆盖（无中转目录残留）', async () => {
    await seedOnce()
    const before = await readFile(skillPath(SKILL_ID), 'utf-8')

    await seedOnce()

    expect(await readFile(skillPath(SKILL_ID), 'utf-8')).toBe(before)
    expect(await stagingResidue(SKILL_ID)).toEqual([])
    // 稳态下摘要台账不推进（内容未变，值本就相等）
    expect(((await readMarker()).seededSkillDigests as Record<string, string>)[SKILL_ID]).toBe(bundledSkillDigest())
  }, 60_000)

  it('用户手改工作空间副本：与出厂包不一致即整包恢复（副本不是定制通道）', async () => {
    await seedOnce()
    const edited = '用户手改正文（出厂包未变也不保留：出厂技能包由版本更新维护）'
    await writeFile(skillPath(SKILL_ID), edited, 'utf-8')

    await seedOnce()

    expect(await readFile(skillPath(SKILL_ID), 'utf-8')).toBe(await bundledSkillFile('SKILL.md'))
    expect(await stagingResidue(SKILL_ID)).toEqual([])
    expect(((await readMarker()).seededSkillDigests as Record<string, string>)[SKILL_ID]).toBe(bundledSkillDigest())
  }, 60_000)

  it('出厂包内容变化（摘要台账落后）：整包覆盖交付且摘要台账更新', async () => {
    await seedOnce()
    const stray = join(inkmindDir, C().paths.skillsDir, SKILL_ID, 'stray.txt')
    await writeFile(stray, '用户遗留文件', 'utf-8')
    // 制造摘要差额：台账记的是上次交付的包内容，本次出厂包已变
    const marker = await readMarker()
    // 摘要缓存只在同一应用版本内复用：模拟出厂包随新版本变化（版本号跨过边界 → 重算摘要）
    marker.appVersion = 'stale-release'
    marker.seededSkillDigests = {
      ...(marker.seededSkillDigests as Record<string, string>),
      [SKILL_ID]: '0'.repeat(64),
    }
    await writeMarker(marker)

    await seedOnce()

    expect(await readFile(skillPath(SKILL_ID), 'utf-8')).toBe(await bundledSkillFile('SKILL.md'))
    const digests = (await readMarker()).seededSkillDigests as Record<string, string>
    expect(digests[SKILL_ID]).toBe(bundledSkillDigest())
    // 覆盖成功后旧包备份被删除：盘上只剩新包
    expect(await stagingResidue(SKILL_ID)).toEqual([])
    // 整包覆盖 = 整目录替换：旧包内的用户遗留文件随备份一并清除
    expect(existsSync(stray)).toBe(false)
  }, 60_000)

  it('用户删除的技能：包内容变化亦不复活（清单保护优先）', async () => {
    await seedOnce()
    await rm(join(inkmindDir, C().paths.skillsDir, SKILL_ID), { recursive: true, force: true })
    const marker = await readMarker()
    marker.appVersion = 'stale-release'
    marker.seededSkillDigests = {
      ...(marker.seededSkillDigests as Record<string, string>),
      [SKILL_ID]: '0'.repeat(64),
    }
    await writeMarker(marker)

    await seedOnce()

    expect(existsSync(join(inkmindDir, C().paths.skillsDir, SKILL_ID))).toBe(false)
  }, 60_000)
})
