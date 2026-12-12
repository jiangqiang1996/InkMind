/**
 * 工作空间配置修复补充覆盖二（src/main/fs/workspace-repair.ts 的「出厂已删键收敛」降级分支）
 *
 * 覆盖点（全部经公开 API repairWorkspaceConfig 驱动）：
 * - 覆盖层原文读取失败（非 ENOENT）→ 收敛静默返回，覆盖层原样保留、不触发常量重载；
 * - 覆盖层原文解析失败（收敛侧读到非 JSON）→ 同样静默返回，交由配置修复路径处理；
 * - 出厂常量读取失败 → 留痕跳过键收敛，覆盖层保留现状；
 * - 键收敛落盘失败 → 记录失败项（覆盖层键收敛失败）并留痕，覆盖层保留现状。
 *
 * 夹具：八份出厂配置按捆绑内容逐份现取（全部完好，收敛之外零写盘），覆盖层单独构造并挂陈旧键。
 * 故障注入：node:fs/promises 的 readFile 按「目标路径 + 第 N 次读取起」注入（抛错或返回文本），
 * 其余调用委托真实实现；writeTextAtomically 与 readBundleText 经模块 spy 定向注入。
 * 技能面置空（listBundledSkills → []），用例只关心常量覆盖层收敛链。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type * as Fsp from 'node:fs/promises'
import type { AppConstants } from '../../../src/shared/app-constants'

// workspace-seed → builtin-defaults 顶层 import electron；桩为抛错让捆绑目录定位走向上查找
vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app 在单测中不可用') },
    getAppPath: () => { throw new Error('electron app 在单测中不可用') },
  },
}))

interface ReadRule {
  /** 归一化（POSIX）目标路径 */
  path: string
  /** 该路径第 N 次读取起命中（1 = 始终命中） */
  fromCall: number
  /** 已命中前统计的读取次数 */
  seen: number
  /** 命中时抛出的异常（与 text 二选一） */
  error?: unknown
  /** 命中时返回的文本（不抛错，用于制造解析失败） */
  text?: string
}

const fsCtl = vi.hoisted(() => ({
  real: null as unknown as typeof Fsp.readFile,
  rules: [] as Array<{ path: string; fromCall: number; seen: number; error?: unknown; text?: string }>,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()
  fsCtl.real = actual.readFile
  return {
    ...actual,
    default: actual,
    readFile: (async (target: unknown, ...rest: unknown[]) => {
      const key = String(target).replace(/\\/g, '/')
      const rule = fsCtl.rules.find(item => item.path === key)
      if (rule) {
        rule.seen += 1
        if (rule.seen >= rule.fromCall) {
          if (rule.text !== undefined) return rule.text
          throw rule.error
        }
      }
      return (fsCtl.real as (...a: unknown[]) => Promise<unknown>)(target, ...rest)
    }) as unknown as typeof Fsp.readFile,
  }
})

import { repairWorkspaceConfig } from '../../../src/main/fs/workspace-repair'
import { readBundleText } from '../../../src/main/fs/builtin-defaults'
import { C } from '../../../src/shared/app-config'
import { CONSTANTS_FILE } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

// 出厂配置文件清单（与 workspace-repair 的 configSpecs 同构）
const CONFIG_RELS = [
  CONSTANTS_FILE,
  C().paths.agentPresetsFile,
  C().paths.pipelineTemplatesFile,
  C().paths.modelsFile,
  join(C().paths.agentDir, C().paths.toolBindingsFile),
  join(C().paths.agentDir, C().paths.skillBindingsFile),
  join(C().paths.agentDir, C().paths.directoryMappingFile),
  join(C().paths.agentDir, C().paths.scopeMatrixFile),
]

// 覆盖层合法基底（真源 = 出厂键空间）与两个陈旧键（出厂已无，收敛应剔除）
const KEEP_TOP = 'paths'
const KEEP_NESTED = 'workspaceInstructionsFile'
const STALE_TOP = 'retiredTopKey'
const STALE_NESTED = 'retiredNestedKey'

let wsRoot: string
let inkmindDir: string
let reloadSpy: MockInstance<() => AppConstants>
let logSpy: MockInstance<(...args: unknown[]) => void>

function overlayPath(): string {
  return join(inkmindDir, CONSTANTS_FILE)
}

/** 铺一份八份配置全部完好的工作空间：除覆盖层外逐份取捆绑内容，收敛之外零写盘 */
async function seedIntactConfigs(): Promise<void> {
  const factoryPaths = (JSON.parse(await readBundleText(CONSTANTS_FILE)) as { paths: Record<string, unknown> }).paths
  const overlay = {
    [KEEP_TOP]: { [KEEP_NESTED]: factoryPaths[KEEP_NESTED], [STALE_NESTED]: '出厂已删的嵌套值' },
    [STALE_TOP]: { deep: 1 },
  }
  for (const rel of CONFIG_RELS) {
    const target = join(inkmindDir, rel)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, rel === CONSTANTS_FILE ? JSON.stringify(overlay, null, 2) : await readBundleText(rel), 'utf-8')
  }
}

/** 读回覆盖层（断言「保留现状」是真保留）：走真实 readFile，绕开本用例注入的故障 */
async function readOverlay(): Promise<Record<string, Record<string, unknown>>> {
  const raw = await (fsCtl.real as (path: string, encoding: 'utf-8') => Promise<string>)(overlayPath(), 'utf-8')
  return JSON.parse(raw) as Record<string, Record<string, unknown>>
}

/** 注册一条 readFile 故障规则（POSIX 路径 + 第 N 次读取起） */
function ruleOnRead(path: string, fromCall: number, outcome: { error?: unknown; text?: string }): ReadRule {
  const rule: ReadRule = { path: path.replace(/\\/g, '/'), fromCall, seen: 0, ...outcome }
  fsCtl.rules.push(rule)
  return rule
}

/** warn / error 两级的留痕正文 */
function logLines(level: 'warn' | 'error'): string[] {
  return logSpy.mock.calls.filter(call => call[0] === level).map(call => String(call[2]))
}

beforeEach(async () => {
  wsRoot = await mkdtemp(join(tmpdir(), 'workspace-repair-x2-'))
  inkmindDir = join(wsRoot, '.inkmind')
  fsCtl.rules.length = 0
  await seedIntactConfigs()
  // 技能面置空：本组用例只关心覆盖层收敛链，避免技能整包恢复的耗时与噪声
  vi.spyOn(await import('../../../src/main/fs/builtin-defaults'), 'listBundledSkills').mockResolvedValue([])
  logSpy = vi.spyOn(await import('../../../src/main/logger.js'), 'writeLog').mockImplementation(() => undefined)
  const appConfig = await import('../../../src/main/app-config')
  reloadSpy = vi.spyOn(appConfig, 'reloadAppConstants').mockImplementation(() => C())
})

afterEach(async () => {
  vi.restoreAllMocks()
  fsCtl.rules.length = 0
  await rmWithRetry(wsRoot)
})

describe('覆盖层键收敛 · 覆盖层自身读不到', () => {
  it('覆盖层原文读取失败（EACCES）：收敛静默返回，覆盖层保留现状且不触发重载', async () => {
    // fromCall=1：配置修复与键收敛两次读取都失败——前者记「读取失败」，后者静默放弃收敛
    const rule = ruleOnRead(overlayPath(), 1, { error: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) })

    const report = await repairWorkspaceConfig(inkmindDir)

    // 覆盖层确被读了两次（配置修复一次 + 收敛一次），即收敛确实走到自己的读取分支
    expect(rule.seen).toBe(2)
    expect(report.restoredFiles).toEqual([])
    expect(report.intactFiles).toBe(CONFIG_RELS.length - 1)
    // 唯一失败项来自配置修复路径的「读取失败」，收敛路径自身静默（不重复记账、不抛错）
    expect(report.failures).toHaveLength(1)
    expect(report.failures[0].target).toBe(CONSTANTS_FILE)
    expect(report.failures[0].reason).toContain('EACCES')
    // 无键被剔除即无需重载快照，陈旧键原样保留
    expect((await readOverlay())[KEEP_TOP][STALE_NESTED]).toBe('出厂已删的嵌套值')
    expect(reloadSpy).not.toHaveBeenCalled()
  }, 60_000)

  it('覆盖层原文解析失败（收敛侧读到非 JSON）：静默返回，损坏交由配置修复路径处理', async () => {
    // fromCall=2：配置修复读到完好副本（判 intact），收敛侧读到损坏文本
    const rule = ruleOnRead(overlayPath(), 2, { text: '{{ 损坏' })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(rule.seen).toBe(2)
    expect(report.intactFiles).toBe(CONFIG_RELS.length)
    expect(report.restoredFiles).toEqual([])
    expect(report.failures).toEqual([])
    // 收敛没生效：陈旧键仍在，磁盘副本未被改写，快照不重载
    expect((await readOverlay())[KEEP_TOP][STALE_NESTED]).toBe('出厂已删的嵌套值')
    expect(reloadSpy).not.toHaveBeenCalled()
  }, 60_000)
})

describe('覆盖层键收敛 · 出厂键空间拿不到', () => {
  it('出厂常量读取失败：留痕跳过键收敛，覆盖层保留现状', async () => {
    const appConfig = await import('../../../src/main/app-config')
    vi.spyOn(appConfig, 'getBundledConstantsSnapshot').mockImplementation(() => {
      throw new Error('内置默认值文件读取失败（constants.json）：EIO')
    })

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.restoredFiles).toEqual([])
    expect(report.failures).toEqual([])
    expect(logLines('warn').some(line => line.includes('出厂常量读取失败（跳过覆盖层键收敛）'))).toBe(true)
    // 出厂键空间拿不到 → 一个键都不剔除：陈旧键保留、不重载快照
    expect((await readOverlay())[KEEP_TOP][STALE_NESTED]).toBe('出厂已删的嵌套值')
    expect((await readOverlay())[STALE_TOP]).toEqual({ deep: 1 })
    expect(reloadSpy).not.toHaveBeenCalled()
  }, 60_000)
})

describe('覆盖层键收敛 · 落盘失败', () => {
  it('剔除结果写盘失败：记录覆盖层收敛失败并留痕，覆盖层保留现状', async () => {
    // 落盘缝故障（EPERM）：键已裁剪出来但写不进去 → 整条收敛失败，磁盘副本原样
    const jsonOps = await import('../../../src/main/fs/json-ops')
    vi.spyOn(jsonOps, 'writeTextAtomically').mockRejectedValue(new Error('EPERM: 拒绝访问'))

    const report = await repairWorkspaceConfig(inkmindDir)

    expect(report.failures.some(f => f.target === CONSTANTS_FILE && f.reason.startsWith('覆盖层键收敛失败'))).toBe(true)
    expect(logLines('error').some(line => line.includes('覆盖层键收敛失败（保留现状）'))).toBe(true)
    // 收敛失败不让整次修复失败：其余项照常收口，覆盖层保留现状（陈旧键仍在）、不重载快照
    expect(report.intactFiles).toBe(CONFIG_RELS.length)
    expect((await readOverlay())[KEEP_TOP][STALE_NESTED]).toBe('出厂已删的嵌套值')
    expect(reloadSpy).not.toHaveBeenCalled()
  }, 60_000)
})
