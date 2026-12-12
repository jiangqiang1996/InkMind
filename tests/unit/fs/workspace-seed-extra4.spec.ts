/**
 * workspace-seed 补充覆盖四批（镜像 src/main/fs/workspace-seed.ts 未触达分支）：
 * - digestSkillPackage 的包目录同步读取 catch（readdirSync 抛错 → 该层直接返回，
 *   读不到的子树文件不进摘要）：首种子照常交付技能包，摘要按「零文件包」记账。
 *
 * 桩口径：node:fs 的 readdirSync 委托包装，仅对指定捆绑技能包目录（及其子目录）
 * 注入 EACCES 故障；其余调用一律委托真实实现。
 *
 * 超时口径：每个用例都要重跑一次整轮出厂种子（技能包交付为 cp + 两次 rename + canonical 复查），
 * 满载 worker 下明显变慢，统一按 60s 上限执行（断言口径不变）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'

const { mockFsSync, fsSyncActual } = vi.hoisted(() => ({
  mockFsSync: { readdirSync: vi.fn() },
  fsSyncActual: { readdirSync: null as unknown as typeof import('node:fs').readdirSync },
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), getAppPath: () => { throw new Error('electron app 在单测中不可用') } },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsSyncActual.readdirSync = actual.readdirSync
  mockFsSync.readdirSync.mockImplementation(actual.readdirSync as never)
  return { ...actual, default: actual, readdirSync: mockFsSync.readdirSync }
})

import { seedWorkspaceDefaults, seedMarkerPath } from '../../../src/main/fs/workspace-seed'
import { C } from '../../../src/shared/app-config'
import { rmWithRetry } from '../../helpers/cleanup'

const SKILL_ID = 'de-ai-flavor'
const SKILL_ID_POSIX = join('defaults', 'skills', SKILL_ID).split(sep).join('/')
/** 零文件包的摘要：可读文件集合为空时 digestSkillPackage 的返回值（sha256 无输入） */
const EMPTY_PACKAGE_DIGEST = createHash('sha256').digest('hex')

describe('出厂技能包摘要：包目录读取 IO 故障', () => {
  let workspaceRoot: string
  let inkmindDir: string

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-seed4-'))
    inkmindDir = join(workspaceRoot, '.inkmind')
    await mkdir(inkmindDir, { recursive: true })
  })

  afterEach(async () => {
    mockFsSync.readdirSync.mockClear()
    mockFsSync.readdirSync.mockImplementation(fsSyncActual.readdirSync as never)
    vi.restoreAllMocks()
    await rmWithRetry(workspaceRoot)
  }, 60_000)

  /** 令捆绑技能包目录（含其下所有子目录）的同步枚举抛 EACCES */
  function stubSkillPackageReaddirFault(): void {
    mockFsSync.readdirSync.mockImplementation((path: unknown, ...rest: unknown[]) => {
      const normalized = String(path).replace(/\\/g, '/')
      // win32 上 realpath 可能改写盘符大小写，故比对时统一小写
      if (normalized.toLowerCase().includes(SKILL_ID_POSIX.toLowerCase())) {
        throw Object.assign(new Error('包目录枚举桩故障'), { code: 'EACCES' })
      }
      return (fsSyncActual.readdirSync as (...args: unknown[]) => unknown)(path, ...rest)
    })
  }

  async function readMarkerDigests(): Promise<Record<string, string>> {
    const marker = JSON.parse(await readFile(seedMarkerPath(inkmindDir), 'utf-8')) as {
      seededSkills: string[]
      seededSkillDigests?: Record<string, string>
    }
    expect(marker.seededSkills).toContain(SKILL_ID)
    return marker.seededSkillDigests ?? {}
  }

  it('包目录枚举失败 → 该包摘要按零文件记账，技能包本身照常交付到工作空间', async () => {
    stubSkillPackageReaddirFault()

    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 交付不受摘要故障牵连：技能包文件真实落盘（复制走 fs/promises 面，与同步枚举故障互不相干）
    expect(existsSync(join(inkmindDir, C().paths.skillsDir, SKILL_ID, 'SKILL.md'))).toBe(true)
    // 摘要按「读不到任何文件」记账：与零文件包的摘要一致，且不同于真实包内容的摘要
    const digests = await readMarkerDigests()
    expect(digests[SKILL_ID]).toBe(EMPTY_PACKAGE_DIGEST)
  }, 60_000)

  it('无故障对照：同一技能包在枚举正常时摘要非零文件包值（证明上一例的零值只由枚举故障造成）', async () => {
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    const digests = await readMarkerDigests()
    expect(typeof digests[SKILL_ID]).toBe('string')
    expect(digests[SKILL_ID]).not.toBe(EMPTY_PACKAGE_DIGEST)
  }, 60_000)

  it('包目录枚举故障 → 摘要台账推进到零文件包值，在盘副本按内容变化整包覆盖（哨兵清除）', async () => {
    // 先正常种子建立台账基线，再在增量交付那轮注入枚举故障
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)
    const baseline = (await readMarkerDigests())[SKILL_ID]
    expect(baseline).not.toBe(EMPTY_PACKAGE_DIGEST)
    const sentinel = join(inkmindDir, C().paths.skillsDir, SKILL_ID, 'sentinel.txt')
    await writeFile(sentinel, '哨兵', 'utf-8')
    // 摘要缓存按应用版本复用：跨过版本边界才会重新读取捆绑包（本用例模拟升级后的首启）
    const markerPath = seedMarkerPath(inkmindDir)
    const marker = JSON.parse(await readFile(markerPath, 'utf-8')) as Record<string, unknown>
    await writeFile(markerPath, JSON.stringify({ ...marker, appVersion: 'stale-release' }), 'utf-8')

    stubSkillPackageReaddirFault()
    await seedWorkspaceDefaults(workspaceRoot, inkmindDir)

    // 摘要与台账不一致即按内容变化整包覆盖：哨兵清除，台账推进到本次算出的零文件包摘要
    expect(existsSync(sentinel)).toBe(false)
    expect((await readMarkerDigests())[SKILL_ID]).toBe(EMPTY_PACKAGE_DIGEST)
  }, 60_000)
})