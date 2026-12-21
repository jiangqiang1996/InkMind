/**
 * harness-profile 单测（官方 dsh profile 引导底座）：
 * - ensureHarnessProfile：首建三件套（组合包）与 profile 清单/用户层；用户产物不被覆盖；
 *   组合包按内容差分重写（手改被抹平）；profile 根引导侧重写；
 * - resolveInstallAnchor：候选探针（命中/跳过/全缺抛中文）；
 * - bootHarnessTree：官方构件调用序（loadProfileDirectory → createRuntimeResolution →
 *   readProfilePatches → boot+prepare）、prepare 提供 profileContext/空启动环境/PluginPackages、
 *   桥回调驱动 buildRuntime、DSH_HOME 落工作空间、dispose 释放根 fiber、桥注入后清除；
 *   失败面：skippedBundles / 组合条目未启用 / 构建失败释放整树 / 树装配失败透传。
 * 依赖边界：真实临时文件系统；官方 @deepseek-ai/dsh-app-boot 全 mock（不触真实 Loader）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import {
  HARNESS_BRIDGE_KEY,
  HARNESS_BUNDLE_NAME,
  ensureHarnessProfile,
  resolveInstallAnchor,
  bootHarnessTree,
} from '../../../src/main/agent/harness-profile'
import { rmWithRetry } from '../../helpers/cleanup'

const h = vi.hoisted(() => ({
  boot: vi.fn(),
  loadProfileDirectory: vi.fn(),
  createRuntimeResolution: vi.fn(),
  readProfilePatches: vi.fn(),
}))

vi.mock('@deepseek-ai/dsh-app-boot', () => ({
  boot: h.boot,
  loadProfileDirectory: h.loadProfileDirectory,
  createRuntimeResolution: h.createRuntimeResolution,
  readProfilePatches: h.readProfilePatches,
  PluginPackages: { name: 'plugin-packages', apply: vi.fn() },
  PROFILE_PATCH_FILENAME: 'cordis.patch.yml',
  PROFILES_DIR: 'profiles',
}))

let dshHome: string
let profileDir: string

function makeHostCtx(): { provided: Array<[unknown, unknown]>; pluginCalls: unknown[]; fiber: { dispose: ReturnType<typeof vi.fn> } } {
  return {
    provided: [],
    pluginCalls: [],
    fiber: { dispose: vi.fn(async () => undefined) },
  } as unknown as { provided: Array<[unknown, unknown]>; pluginCalls: unknown[]; fiber: { dispose: ReturnType<typeof vi.fn> } } & object
}

beforeEach(async () => {
  vi.clearAllMocks()
  dshHome = await mkdtemp(join(tmpdir(), 'inkmind-harness-profile-'))
  profileDir = join(dshHome, 'profiles', 'desktop')
  h.loadProfileDirectory.mockImplementation((_bin: string, dir: string) => ({
    name: 'desktop',
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    layers: [{ packageName: HARNESS_BUNDLE_NAME, packageDir: join(dir, 'node_modules', HARNESS_BUNDLE_NAME), patchPaths: [], patches: [] }],
    patches: [],
    skippedBundles: [],
  }))
  h.createRuntimeResolution.mockResolvedValue({})
  h.readProfilePatches.mockReturnValue([])
})

afterEach(async () => {
  delete (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY]
  await rmWithRetry(dshHome)
})

describe('ensureHarnessProfile（profile 就绪）', () => {
  it('首建：profile 清单 + 用户层 + 组合包三件套；重复调用内容稳定', async () => {
    const dir = ensureHarnessProfile(dshHome)
    expect(dir).toBe(profileDir)
    const bundleDir = join(profileDir, 'node_modules', HARNESS_BUNDLE_NAME)
    const bundleManifest = JSON.parse(await readFile(join(bundleDir, 'package.json'), 'utf8')) as { name: string; dsh: { bundle: { patch: string } } }
    expect(bundleManifest.name).toBe(HARNESS_BUNDLE_NAME)
    expect(bundleManifest.dsh.bundle.patch).toBe('./cordis.patch.yml')
    const patch = await readFile(join(bundleDir, 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain('id: inkmind-harness')
    expect(patch).toContain(`name: '${HARNESS_BUNDLE_NAME}'`)
    const plugin = await readFile(join(bundleDir, 'lib', 'index.js'), 'utf8')
    expect(plugin).toContain(HARNESS_BRIDGE_KEY)
    const profileManifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    expect(profileManifest.dsh.profile.bundles).toEqual([HARNESS_BUNDLE_NAME])
    const userPatch = await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')
    expect(userPatch).toContain('用户覆写层')

    const first = await readFile(join(bundleDir, 'lib', 'index.js'), 'utf8')
    ensureHarnessProfile(dshHome)
    expect(await readFile(join(bundleDir, 'lib', 'index.js'), 'utf8')).toBe(first)
  })

  it('用户产物不被覆盖（清单/用户层手改保留）；组合包按内容差分重写', async () => {
    ensureHarnessProfile(dshHome)
    await writeFile(join(profileDir, 'package.json'), '{"custom":true}\n', 'utf8')
    await writeFile(join(profileDir, 'cordis.patch.yml'), '# 用户自定义\n[]\n', 'utf8')
    await writeFile(join(profileDir, 'node_modules', HARNESS_BUNDLE_NAME, 'lib', 'index.js'), '// tampered\n', 'utf8')
    ensureHarnessProfile(dshHome)
    expect(await readFile(join(profileDir, 'package.json'), 'utf8')).toBe('{"custom":true}\n')
    expect(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe('# 用户自定义\n[]\n')
    expect(await readFile(join(profileDir, 'node_modules', HARNESS_BUNDLE_NAME, 'lib', 'index.js'), 'utf8')).toContain(HARNESS_BRIDGE_KEY)
  })
})

describe('resolveInstallAnchor（安装锚点）', () => {
  it('按候选顺序取首个存在者；全缺抛中文', async () => {
    const missing = join(dshHome, 'nope', 'package.json')
    const present = join(dshHome, 'package.json')
    await writeFile(present, '{}\n', 'utf8')
    expect(resolveInstallAnchor([missing, present, join(dshHome, 'other.json')])).toBe(present)
    expect(() => resolveInstallAnchor([missing])).toThrow('安装锚点解析失败')
  })
})

describe('bootHarnessTree（官方构件引导）', () => {
  it('构件调用序、prepare 三提供、桥驱动构建、dispose 释放根 fiber', async () => {
    const host = makeHostCtx()
    const prepareCalls: Array<string> = []
    h.boot.mockImplementation(async (...args: unknown[]) => {
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      const prepareHost = {
        ...host,
        provide: (key: unknown, value: unknown) => { host.provided.push([key, value]); prepareCalls.push(String(key)) },
        plugin: (...pluginArgs: unknown[]) => { host.pluginCalls.push(pluginArgs) },
      }
      await prepare?.(prepareHost)
      const bridge = (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY] as ((ctx: unknown) => unknown) | undefined
      expect(typeof bridge).toBe('function')
      void bridge!(prepareHost)
      return host
    })
    const buildRuntime = vi.fn(async () => ({ ok: true }))

    const booted = await bootHarnessTree<{ ok: boolean }>({ dshHome, buildRuntime })
    expect(booted.runtime).toEqual({ ok: true })
    expect(process.env.DSH_HOME).toBe(dshHome)
    expect(h.loadProfileDirectory).toHaveBeenCalledWith('inkmind', profileDir, expect.stringContaining('package.json'))
    expect(h.createRuntimeResolution).toHaveBeenCalledWith(expect.objectContaining({ home: dshHome }))
    expect(h.readProfilePatches).toHaveBeenCalled()
    expect(prepareCalls[0]).toBe('profileContext')
    expect(host.provided).toHaveLength(2)
    // 空启动环境快照（惰性对象）：按 key 身份与 get 能力断言（快照层结构由官方模块决定）
    expect(host.provided[1][0]).toBe(DSH_LAUNCH_ENVIRONMENT_KEY)
    expect(typeof (host.provided[1][1] as { get?: unknown }).get).toBe('function')
    expect(host.pluginCalls).toHaveLength(1)
    expect(buildRuntime).toHaveBeenCalledTimes(1)
    // 桥在 boot 返回后清除；dispose 释放根 fiber
    expect((globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY]).toBeUndefined()
    await booted.dispose()
    expect(host.fiber.dispose).toHaveBeenCalledTimes(1)
  })

  it('组合包被跳过：中文原因拒绝且不涉引导', async () => {
    h.loadProfileDirectory.mockReturnValue({
      name: 'desktop', dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml'),
      layers: [], patches: [],
      skippedBundles: [{ packageName: HARNESS_BUNDLE_NAME, reason: 'cannot resolve' }],
    })
    await expect(bootHarnessTree({ dshHome, buildRuntime: vi.fn() })).rejects.toThrow(`InkMind harness 组合包加载失败：${HARNESS_BUNDLE_NAME}（cannot resolve）`)
    expect(h.boot).not.toHaveBeenCalled()
  })

  it('组合条目未启用（用户层停用）：释放整树（含拆除失败被吞）并抛中文', async () => {
    const host = makeHostCtx()
    host.fiber.dispose.mockRejectedValueOnce(new Error('根释放失败'))
    h.boot.mockResolvedValue(host)
    await expect(bootHarnessTree({ dshHome, buildRuntime: vi.fn() })).rejects.toThrow('组合条目未启用')
    expect(host.fiber.dispose).toHaveBeenCalledTimes(1)
  })

  it('构建失败：释放已装配整树并原样透传；树装配失败：透传且吞掉在途构建', async () => {
    const host = makeHostCtx()
    h.boot.mockImplementation(async (...args: unknown[]) => {
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      await prepare?.({ provide: () => {}, plugin: () => {} })
      const bridge = (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY] as ((ctx: unknown) => unknown) | undefined
      void bridge!({ provide: () => {}, plugin: () => {} })
      return host
    })
    await expect(bootHarnessTree({ dshHome, buildRuntime: async () => { throw new Error('构建炸了') } }))
      .rejects.toThrow('构建炸了')
    expect(host.fiber.dispose).toHaveBeenCalledTimes(1)

    h.boot.mockImplementation(async (...args: unknown[]) => {
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      await prepare?.({ provide: () => {}, plugin: () => {} })
      const bridge = (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY] as ((ctx: unknown) => unknown) | undefined
      void bridge!({ provide: () => {}, plugin: () => {} }) // 在途构建（随后裸奔拒绝，须被吞掉）
      throw new Error('树装配失败')
    })
    await expect(bootHarnessTree({ dshHome, buildRuntime: async () => { throw new Error('在途构建拒绝') } }))
      .rejects.toThrow('树装配失败')
  })

  it('并发引导隔离：全局桥单槽按异步调用链路由，各自构建器互不串线且引用计数清理', async () => {
    const order: string[] = []
    const firstGate = Promise.withResolvers<void>()
    const secondGate = Promise.withResolvers<void>()
    const firstHost = makeHostCtx()
    const secondHost = makeHostCtx()
    const captureBridge = () => {
      const bridge = (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY] as ((ctx: unknown) => unknown) | undefined
      expect(typeof bridge).toBe('function')
      return bridge!
    }
    h.boot.mockImplementationOnce(async (...args: unknown[]) => {
      order.push('first:boot')
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      await prepare?.({ ...firstHost, provide: () => {}, plugin: () => {} })
      await firstGate.promise
      void captureBridge()(firstHost)
      return firstHost
    }).mockImplementationOnce(async (...args: unknown[]) => {
      order.push('second:boot')
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      await prepare?.({ ...secondHost, provide: () => {}, plugin: () => {} })
      await secondGate.promise
      void captureBridge()(secondHost)
      return secondHost
    })
    const firstBuild = vi.fn(async () => { order.push('first:build'); return 'first-runtime' })
    const secondBuild = vi.fn(async () => { order.push('second:build'); return 'second-runtime' })

    const first = bootHarnessTree<string>({ dshHome: join(dshHome, 'a'), buildRuntime: firstBuild })
    const second = bootHarnessTree<string>({ dshHome: join(dshHome, 'b'), buildRuntime: secondBuild })
    // 两次引导可同时在途（dsh-runtime 代际切换依赖并发收尾，不串行排队）
    await vi.waitFor(() => expect(order).toEqual(['first:boot', 'second:boot']))

    firstGate.resolve()
    expect((await first).runtime).toBe('first-runtime')
    expect(secondBuild).not.toHaveBeenCalled()
    // 仍有在途引导：全局桥不得被先完成者提前删除
    expect(typeof (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY]).toBe('function')
    secondGate.resolve()
    expect((await second).runtime).toBe('second-runtime')
    expect(firstBuild).toHaveBeenCalledTimes(1)
    expect(secondBuild).toHaveBeenCalledTimes(1)
    expect((globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY]).toBeUndefined()
  })

  it('残留桥引用在引导上下文外调用 fail-closed（不误调任何一次引导的构建器）', async () => {
    let captured: ((ctx: unknown) => unknown) | undefined
    const host = makeHostCtx()
    h.boot.mockImplementationOnce(async (...args: unknown[]) => {
      const prepare = args[3] as (ctx: unknown) => Promise<void> | void
      await prepare?.({ ...host, provide: () => {}, plugin: () => {} })
      captured = (globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY] as (ctx: unknown) => unknown
      void captured(host)
      return host
    })
    const booted = await bootHarnessTree<{ ok: boolean }>({ dshHome, buildRuntime: async () => ({ ok: true }) })
    expect(typeof captured).toBe('function')
    expect((globalThis as Record<string, unknown>)[HARNESS_BRIDGE_KEY]).toBeUndefined()
    expect(() => captured!({})).toThrow('宿主桥在引导上下文之外被调用')
    await booted.dispose()
  })
})
