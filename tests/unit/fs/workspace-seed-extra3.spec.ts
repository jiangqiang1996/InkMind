/**
 * workspace-seed 补充覆盖两批（镜像 src/main/fs/workspace-seed.ts 未触达分支）：
 * - digestSkillPackage 的单文件读取 catch（捆绑包内某文件读不到 → 该项不进摘要）：
 *   摘要与台账不一致即按内容变化整包覆盖；无故障时摘要一致不覆盖。
 * - 出厂工具绑定表增量交付（syncFactoryToolMatrixAdditions）的台账/副本降级分支：
 *   台账口径 = 「只补台账外的出厂新增绑定项」，工作空间与台账均无记录的代理按整行交付。
 * 桩口径：node:fs 的 readFileSync 委托包装，仅对捆绑技能包内 SKILL.md 注入 EACCES 故障。
 *
 * 超时口径：每个用例都要重跑一次整轮出厂种子（技能包交付为 cp + 两次 rename + canonical 复查），
 * 满载 worker 下明显变慢，统一按 60s 上限执行（断言口径不变）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type * as FsPromises from 'node:fs/promises'

const { mockFsPromises, fsActual, mockFsSync, fsSyncActual } = vi.hoisted(() => ({
  mockFsPromises: { readFile: vi.fn(), writeFile: vi.fn() },
  fsActual: { readFile: null as unknown as typeof FsPromises.readFile, writeFile: null as unknown as typeof FsPromises.writeFile },
  // 包摘要走 node:fs 的同步读（readdirSync/readFileSync），故障桩挂在这里
  mockFsSync: { readFileSync: vi.fn() },
  fsSyncActual: { readFileSync: null as unknown as typeof import('node:fs').readFileSync },
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), getAppPath: () => { throw new Error('electron app 在单测中不可用') } },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  fsActual.readFile = actual.readFile
  fsActual.writeFile = actual.writeFile
  mockFsPromises.readFile.mockImplementation(actual.readFile as never)
  mockFsPromises.writeFile.mockImplementation(actual.writeFile as never)
  return { ...actual, default: actual, readFile: mockFsPromises.readFile, writeFile: mockFsPromises.writeFile }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsSyncActual.readFileSync = actual.readFileSync
  mockFsSync.readFileSync.mockImplementation(actual.readFileSync as never)
  return { ...actual, default: actual, readFileSync: mockFsSync.readFileSync }
})

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed'
import { readBundledToolBindings } from '../../../src/main/fs/builtin-defaults'
import { effectiveToolBindings } from '../../../src/main/fs/agent-config'
import { resolveAppVersion } from '../../../src/main/app-version'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const SKILL_ID = 'de-ai-flavor'
const BUNDLED_SKILL_MD_SUFFIX = join('defaults', 'skills', SKILL_ID, 'SKILL.md')

describe('出厂技能包摘要读取 IO 故障（增量交付跳过覆盖比对）', () => {
  let workspaceRoot: string
  let inkmindDir: string

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed3-'))
    inkmindDir = join(workspaceRoot, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
    // 首种子：落种子标记与技能副本（真实捆绑 defaults）
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
  })

  afterEach(async () => {
    mockFsPromises.readFile.mockClear()
    mockFsPromises.readFile.mockImplementation(fsActual.readFile as never)
    mockFsPromises.writeFile.mockClear()
    mockFsPromises.writeFile.mockImplementation(fsActual.writeFile as never)
    mockFsSync.readFileSync.mockClear()
    mockFsSync.readFileSync.mockImplementation(fsSyncActual.readFileSync as never)
    vi.restoreAllMocks()
    await rmWithRetry(workspaceRoot)
  }, 60_000)

  it('捆绑包内容读取故障：跳过覆盖并保留现有副本（不写入缺项摘要）', async () => {
    const markerPath = seedMarkerPath(inkmindDir)
    const marker = JSON.parse(await readFile(markerPath, 'utf-8')) as {
      seededSkills: string[]
      seededSkillDigests?: Record<string, string>
    }
    expect(marker.seededSkills).toContain(SKILL_ID)
    const bundledDigest = marker.seededSkillDigests?.[SKILL_ID]
    expect(typeof bundledDigest).toBe('string')
    // 摘要缓存按应用版本复用：跨过版本边界才会重新读取捆绑包（本用例模拟升级后的首启）
    await writeFile(markerPath, JSON.stringify({ ...marker, appVersion: 'stale-release' }), 'utf-8')
    const sentinel = join(inkmindDir, C().paths.skillsDir, SKILL_ID, 'sentinel.txt')
    await writeFile(sentinel, '哨兵', 'utf-8')

    // 条件桩：捆绑包内 SKILL.md 同步读抛 EACCES → 无法产出完整摘要 → 跳过本技能的交付/更新
    mockFsSync.readFileSync.mockImplementation((path: unknown, ...rest: unknown[]) => {
      if (String(path).split(sep).join('/').endsWith(BUNDLED_SKILL_MD_SUFFIX.split(sep).join('/'))) {
        throw Object.assign(new Error('包内容读取桩故障'), { code: 'EACCES' })
      }
      return (fsSyncActual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
    })

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 读取故障不得把缺项摘要当成「包内容变化」：现有副本不被覆盖，交付台账保持原值
    expect(existsSync(sentinel)).toBe(true)
    const after = JSON.parse(await readFile(markerPath, 'utf-8')) as {
      seededSkillDigests?: Record<string, string>
      skillBundleDigests?: Record<string, string>
    }
    expect(after.seededSkillDigests?.[SKILL_ID]).toBe(bundledDigest)
    expect(after.skillBundleDigests?.[SKILL_ID]).toBeUndefined()
  }, 60_000)

  it('无故障对照：在盘内容与捆绑包一致时不触发覆盖（目录身份与台账不变）', async () => {
    const markerPath = seedMarkerPath(inkmindDir)
    const marker = JSON.parse(await readFile(markerPath, 'utf-8')) as { seededSkillDigests?: Record<string, string> }
    const bundledDigest = marker.seededSkillDigests?.[SKILL_ID]
    const skillDir = join(inkmindDir, C().paths.skillsDir, SKILL_ID)
    const beforeIno = statSync(skillDir).ino

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 摘要一致：不发生整包 rename 替换（目录 inode 不变），台账保持
    expect(statSync(skillDir).ino).toBe(beforeIno)
    const after = JSON.parse(await readFile(markerPath, 'utf-8')) as { seededSkillDigests?: Record<string, string> }
    expect(after.seededSkillDigests?.[SKILL_ID]).toBe(bundledDigest)
  }, 60_000)
})

// ── 出厂工具绑定增量交付（syncFactoryToolMatrixAdditions）──────────────────
// 台账口径：只补「出厂有、台账无、工作空间无」的新增绑定项；用户移除不复活；
// 工作空间副本缺失/顶层无效不合并（读取侧已回退出厂全量）；落盘/台账失败留痕重试。
// 副本形状与出厂同构 = { bindings: { agentId: string[] } }，台账（种子标记 seededTools）记裸映射。
describe('出厂工具绑定增量交付', () => {
  let workspaceRoot: string
  let inkmindDir: string
  let bindingsPath: string
  let markerPath: string

  type Bindings = Record<string, string[]>

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed3-tool-'))
    inkmindDir = join(workspaceRoot, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    bindingsPath = join(inkmindDir, C().paths.agentDir, C().paths.toolBindingsFile)
    markerPath = seedMarkerPath(inkmindDir)
  })

  afterEach(async () => {
    mockFsPromises.readFile.mockClear()
    mockFsPromises.readFile.mockImplementation(fsActual.readFile as never)
    mockFsPromises.writeFile.mockClear()
    mockFsPromises.writeFile.mockImplementation(fsActual.writeFile as never)
    vi.restoreAllMocks()
    await rmWithRetry(workspaceRoot)
  }, 60_000)

  async function readMarker(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(markerPath, 'utf-8')) as Record<string, unknown>
  }

  async function writeMarker(marker: Record<string, unknown>): Promise<void> {
    await writeFile(markerPath, JSON.stringify(marker), 'utf-8')
  }

  async function readBindings(): Promise<Bindings> {
    return (JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Bindings }).bindings
  }

  async function writeBindings(bindings: unknown): Promise<void> {
    await writeFile(bindingsPath, JSON.stringify({ bindings }), 'utf-8')
  }

  function stubReadFault(suffix: string): void {
    const needle = suffix.split(sep).join('/')
    mockFsPromises.readFile.mockImplementation((path: unknown, ...rest: unknown[]) => {
      if (String(path).split(sep).join('/').includes(needle)) {
        throw Object.assign(new Error('绑定表读取桩故障'), { code: 'EACCES' })
      }
      return (fsActual.readFile as (...a: unknown[]) => unknown)(path, ...rest)
    })
  }

  function stubWriteFault(suffix: string): void {
    const needle = suffix.split(sep).join('/')
    mockFsPromises.writeFile.mockImplementation((path: unknown, ...rest: unknown[]) => {
      if (String(path).split(sep).join('/').includes(needle)) {
        throw Object.assign(new Error('落盘桩故障'), { code: 'EACCES' })
      }
      return (fsActual.writeFile as (...a: unknown[]) => unknown)(path, ...rest)
    })
  }

  it('出厂绑定表读取失败 → warn 留痕跳过增量交付', async () => {
    const before = (await readMarker()).seededTools
    stubReadFault(join('defaults', 'agents', C().paths.toolBindingsFile))
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(console.warn).toHaveBeenCalledWith('[workspace-seed] 出厂工具矩阵读取失败（跳过矩阵增量交付）:', expect.any(Error))
    // 跳过交付：台账保持种子时点快照不变
    expect((await readMarker()).seededTools).toEqual(before)
  }, 60_000)

  it('工作空间副本缺失或顶层无效 → 不合并不落盘（读取侧已回退出厂全量）', async () => {
    await rm(bindingsPath, { force: true })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(existsSync(bindingsPath)).toBe(false)
    await writeFile(bindingsPath, '[1,2,3]', 'utf-8')
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(await readFile(bindingsPath, 'utf-8')).toBe('[1,2,3]')
  }, 60_000)

  it('工作空间与台账均无记录的代理：整行交付出厂绑定并记台账快照', async () => {
    const factory = await readBundledToolBindings()
    const globalId = C().globalAssistant.agentId
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    // 台账同步剔除 global（否则初种子台账已记录 → 按用户删除不复活口径跳过）
    await writeMarker({
      ...(await readMarker()),
      seededTools: Object.fromEntries(Object.entries(factory).filter(([id]) => id !== globalId)),
    })

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect((await readBindings())[globalId]).toEqual(factory[globalId])
    expect((await readMarker()).seededTools).toEqual(factory)
  }, 60_000)

  it('台账已记录的用户删除行不复活', async () => {
    const factory = await readBundledToolBindings()
    const globalId = C().globalAssistant.agentId
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    await writeMarker({ ...(await readMarker()), seededTools: factory })

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    expect((await readBindings())[globalId]).toBeUndefined()
  }, 60_000)

  it('首次种子后读侧一致：effectiveToolBindings 等于出厂快照（副本无冗余键）', async () => {
    // 读侧口径（绑定表是授权面）：种子副本经 agent-config 读回必须与出厂逐项一致，
    // 副本里不得出现既非代理 id、也非通用代理行的冗余键
    const factory = await readBundledToolBindings()
    await expect(effectiveToolBindings(inkmindDir)).resolves.toEqual(factory)
  }, 60_000)

  it('台账形状非法条目剔除、顶层非法回退工作空间基线', async () => {
    const factory = await readBundledToolBindings()
    const globalId = C().globalAssistant.agentId
    // 顶层非法 → recordedLedger null → 基线取工作空间现状（无 global 记录）→ 整行交付
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    await writeMarker({ ...(await readMarker()), seededTools: 'garbage' })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect((await readBindings())[globalId]).toEqual(factory[globalId])
    // 条目级非法剔除：坏条目不进台账基线；global 行再删后按整行交付
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    await writeMarker({
      ...(await readMarker()),
      seededTools: { [globalId]: 'bad', [C().agents.novelWriterId]: 'x', cover: [] },
    })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect((await readBindings())[globalId]).toEqual(factory[globalId])
  }, 60_000)

  it('稳态（台账已记录且无新增）不回写：标记 canary 保留', async () => {
    const factory = await readBundledToolBindings()
    await writeMarker({ ...(await readMarker()), seededTools: factory, canary: 'x' })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const marker = await readMarker()
    expect(marker.canary).toBe('x')
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining('工具矩阵增量交付'), expect.any(String))
  }, 60_000)

  it('稳态但 appVersion 落后：推进一次版本号（摘要缓存恢复可复用），清单与 canary 原样保留', async () => {
    // 回归：稳态早退若不推进 appVersion，升级后整个版本周期内每次启动都全量重算捆绑包摘要
    await writeMarker({ ...(await readMarker()), appVersion: '0.0.0-test-old', canary: 'keep' })
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const marker = await readMarker()
    expect(marker.appVersion).toBe(resolveAppVersion())
    expect(marker.canary).toBe('keep')
    expect(Array.isArray(marker.seededSkills)).toBe(true)
    expect(Array.isArray(marker.seededSkillDigests)).toBe(false)
  }, 60_000)

  it('绑定表落盘失败 → warn 留痕跳过（下次启动重试）', async () => {
    const factory = await readBundledToolBindings()
    const globalId = C().globalAssistant.agentId
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    await writeMarker({
      ...(await readMarker()),
      seededTools: Object.fromEntries(Object.entries(factory).filter(([id]) => id !== globalId)),
    })
    stubWriteFault(join(C().paths.agentDir, C().paths.atomicWriteTmpPrefix))
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(console.warn).toHaveBeenCalledWith('[workspace-seed] 工具矩阵增量落盘失败（跳过，下次启动重试）:', expect.any(Error))
  }, 60_000)

  it('台账写入失败 → warn 留痕（下次启动重试）', async () => {
    const globalId = C().globalAssistant.agentId
    await writeBindings(Object.fromEntries(
      Object.entries(await readBindings()).filter(([id]) => id !== globalId),
    ))
    const factory = await readBundledToolBindings()
    await writeMarker({
      ...(await readMarker()),
      seededTools: Object.fromEntries(Object.entries(factory).filter(([id]) => id !== globalId)),
    })
    stubWriteFault(join('.inkmind', C().paths.atomicWriteTmpPrefix))
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    expect(console.warn).toHaveBeenCalledWith('[workspace-seed] 种子标记工具台账写入失败（下次启动重试）:', expect.any(Error))
  }, 60_000)
})
