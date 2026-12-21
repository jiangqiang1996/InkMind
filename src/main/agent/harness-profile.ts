// InkMind harness profile（官方 dsh profile 形态的引导底座）：
//
// 工作空间内 <DSH_HOME>/profiles/desktop 是官方形态 harness 目录——package.json 的
// `dsh.profile.bundles` 组合 `inkmind.bundle`，同目录 cordis.patch.yml 是用户覆写层
// （按 id 寻址的官方补丁格式）。组合包（package.json + 补丁 + 条目插件）由本模块随引导
// 按内容差分生成：改行为 = 改本文件重新构建（与内置 MCP 同口径，生成文件不接受手改）。
//
// 引导走官方 @deepseek-ai/dsh-app-boot 构件：loadProfileDirectory 解析组合包补丁层与
// 用户层、createRuntimeResolution 提供安装包解析面（PluginPackages 拦截 Node 解析）、
// boot 用官方 Loader 把补丁层叠在空根上装配。组合包条目插件的 apply 经 globalThis 桥
// 回调宿主——InkMind 的组合与运行时全部构建在该条目插件的作用域内：条目停用即整树下线，
// 官方「按 id 停用一行」的条目语义真实成立；作用域内的服务与 fiber 随条目释放收口。
//
// 与官方 runProfile 的差异（刻意，均有据）：
// 1. 不装 fail-loud（那会让任意未处理拒绝直接 process.exit(1)——GUI 主进程不可接受），
//    进程生命周期由宿主自管（app 收尾走既有 dispose 链）；
// 2. 不启用 dsh-hmr 热重载：热卸载整个 harness 会把在跑会话连根拔起，配置变更走
//    工作空间迁移/重启引导（用户层文件仍按官方格式保留，供排障与后续条目扩展）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  boot,
  createRuntimeResolution,
  loadProfileDirectory,
  PROFILE_PATCH_FILENAME,
  PluginPackages,
  PROFILES_DIR,
  readProfilePatches,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'

const HARNESS_BIN_NAME = 'inkmind'
const HARNESS_PROFILE_NAME = 'desktop'
export const HARNESS_BUNDLE_NAME = 'inkmind.bundle'
/** 宿主桥全局键：bundle 条目插件 apply 时回读（缺注入即 fail-closed） */
export const HARNESS_BRIDGE_KEY = '__inkmindHarnessBridge'
/** 官方 profile 根配置文件名（与 dsh profile-boot 的 PROFILE_ROOT_FILENAME 同字面量） */
const PROFILE_ROOT_FILENAME = 'cordis.yml'

/** 组合包 manifest（官方 bundle 声明：dsh.bundle.patch） */
const BUNDLE_PACKAGE_JSON = `${JSON.stringify({
  name: HARNESS_BUNDLE_NAME,
  version: '1.0.0',
  private: true,
  type: 'module',
  main: 'lib/index.js',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2)}\n`

/** 组合包补丁：InkMind 组合以单一条目承载（条目插件的 apply = 宿主组合构建器） */
const BUNDLE_PATCH = `# InkMind harness 组合（官方 dsh bundle 补丁形态）：条目按 id 寻址，用户层
# （profiles/desktop/cordis.patch.yml）可按 id 覆写或停用本行。
# 本行插件（inkmind.bundle）在宿主进程内承载 InkMind 组合与运行时接线：停用即整树下线
# （核心服务随之缺失，仅供排障；恢复请回改用户层并重启应用）。
- insert:
    - id: inkmind-harness
      name: '${HARNESS_BUNDLE_NAME}'
`

/** 组合包条目插件：桥回宿主注入的组合构建器（不得被其它宿主独立引导） */
const BUNDLE_PLUGIN = `// inkmind.bundle 条目插件：桥回宿主进程注入的 InkMind 组合构建器。
// 宿主（桌面端主进程）在官方 loader 引导前经 globalThis.${HARNESS_BRIDGE_KEY} 注入；
// 缺失即 fail-closed——本组合包不得被其它宿主独立使用（与内置 MCP 强绑定同口径）。
const BRIDGE_KEY = '${HARNESS_BRIDGE_KEY}'

export default {
  name: '${HARNESS_BUNDLE_NAME}',
  apply(ctx) {
    const bridge = globalThis[BRIDGE_KEY]
    if (typeof bridge !== 'function') {
      throw new Error('${HARNESS_BUNDLE_NAME}：宿主桥未注入（globalThis.' + BRIDGE_KEY + '）——本组合包只能由 InkMind 桌面端进程引导')
    }
    // 不返回桥的 Promise：官方 Loader 的插件 effect 不接受 Promise（Invalid effect），
    // 构建结果由宿主侧持有并 await（bootHarnessTree 收口）
    bridge(ctx)
  },
}
`

/** profile manifest：组合包清单（首次创建；用户可增删 bundles，官方语义原样保留） */
const PROFILE_PACKAGE_JSON = `${JSON.stringify({
  name: 'inkmind-profile-desktop',
  private: true,
  dsh: { profile: { bundles: [HARNESS_BUNDLE_NAME] } },
}, null, 2)}\n`

/** 用户覆写层模板（仅首次创建；之后归用户所有，不被覆盖） */
const PROFILE_USER_PATCH = `# InkMind harness 用户覆写层（官方 dsh profile 补丁形态）。
# 在组合包补丁之上按 id 覆写、停用或删除条目；格式与官方一致（- insert / - update / - remove）。
# 示例：停用整个 InkMind 组合（核心服务缺失会使应用拒绝引导，仅供排障）：
# - update:
#     - id: inkmind-harness
#       disabled: true
[]
`

/** profile 根配置（Loader 拥有、每次引导重写：组合完全由补丁层叠出，勿手改） */
const PROFILE_ROOT_CONFIG = `# InkMind profile 根：空条目列表，组合完全由补丁层叠出（Loader 拥有本文件，勿手改；
# 需要用户覆写请编辑同目录 cordis.patch.yml）。
[]
`

function writeIfDifferent(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function writeIfMissing(path: string, content: string): void {
  if (existsSync(path)) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

/**
 * 确保工作空间 harness profile 就绪（幂等、按内容差分）：
 * - profile manifest 与用户层只在缺失时创建（用户产物不被覆盖）；
 * - 组合包三件套随源码内容差分重写（改行为 = 改源码重新构建）；
 * - 根配置每次引导由引导侧重写（Loader 拥有）。
 * @param dshHome - harness home（工作空间根；与 attachments 的 dshHome 同源）
 * @returns profile 目录绝对路径
 */
export function ensureHarnessProfile(dshHome: string): string {
  const profileDir = join(dshHome, PROFILES_DIR, HARNESS_PROFILE_NAME)
  writeIfMissing(join(profileDir, 'package.json'), PROFILE_PACKAGE_JSON)
  writeIfMissing(join(profileDir, PROFILE_PATCH_FILENAME), PROFILE_USER_PATCH)
  const bundleDir = join(profileDir, 'node_modules', HARNESS_BUNDLE_NAME)
  writeIfDifferent(join(bundleDir, 'package.json'), BUNDLE_PACKAGE_JSON)
  writeIfDifferent(join(bundleDir, 'cordis.patch.yml'), BUNDLE_PATCH)
  writeIfDifferent(join(bundleDir, 'lib', 'index.js'), BUNDLE_PLUGIN)
  return profileDir
}

/**
 * 安装锚点解析（官方两锚之一：应用 package.json）：
 * 内置产物从 out/main 向上的应用根取；vitest 直跑源码时从 src/main/agent 向上取；
 * 打包态落在 app.asar 内（fs 读 asar 由 Electron 承接）。候选均可注入以便测试。
 */
export function resolveInstallAnchor(candidates?: readonly string[]): string {
  const list = candidates ?? [
    fileURLToPath(new URL('../../package.json', import.meta.url)),
    fileURLToPath(new URL('../../../package.json', import.meta.url)),
  ]
  for (const candidate of list) if (existsSync(candidate)) return candidate
  throw new Error('InkMind 安装锚点解析失败：未找到应用 package.json（out/main 或源码布局均未命中）')
}

interface HarnessBootOptions<T> {
  dshHome: string
  /** 组合构建器（在 inkmind-harness 条目插件的作用域内执行；返回运行时门面） */
  buildRuntime: (hostCtx: Context) => Promise<T>
}

interface HarnessBooted<T> {
  runtime: T
  /** 整树释放（Loader 根 fiber dispose；在途会话随应用收尾一并终止） */
  dispose: () => Promise<void>
}

/**
 * 引导 harness 树：profile 就绪 → 官方剖面加载 → 官方 Loader 装配 → 条目插件回调构建运行时。
 * 任何一步失败都在本函数内释放已装配部分；组合条目未启用（被用户层停用/移除）时
 * 释放整树并抛中文原因（fail-closed，绝不让「空 harness」混到会话层才暴露）。
 */
interface HarnessBridgeSlot<T = unknown> {
  buildRuntime: (hostCtx: Context) => Promise<T>
  runtimePromise?: Promise<T>
}

/**
 * 宿主桥是单槽全局键，但并发引导（工作空间切换/旧引导未收尾）各自有独立的组合构建器：
 * 用 AsyncLocalStorage 把当前引导的 slot 绑定到异步调用链，桥回调取本调用链的 slot，
 * 既不阻塞并发引导（dsh-runtime 的代际切换依赖并发收尾），也不让旧引导读到新引导的构建器。
 */
const harnessBridgeSlots = new AsyncLocalStorage<HarnessBridgeSlot>()
let activeHarnessBoots = 0

function resolveHarnessBridge(hostCtx: Context): Promise<unknown> {
  const slot = harnessBridgeSlots.getStore()
  if (!slot) {
    throw new Error(`${HARNESS_BUNDLE_NAME}：宿主桥在引导上下文之外被调用（globalThis.${HARNESS_BRIDGE_KEY}）`)
  }
  const runtimePromise = slot.buildRuntime(hostCtx)
  slot.runtimePromise = runtimePromise
  return runtimePromise
}

export function bootHarnessTree<T>(options: HarnessBootOptions<T>): Promise<HarnessBooted<T>> {
  const slot: HarnessBridgeSlot<T> = { buildRuntime: options.buildRuntime }
  activeHarnessBoots += 1
  const globals = globalThis as Record<string, unknown>
  globals[HARNESS_BRIDGE_KEY] = resolveHarnessBridge
  const booting = harnessBridgeSlots.run(slot as HarnessBridgeSlot, () => bootHarnessTreeSerial(options, slot))
  const releaseBridge = (): void => {
    activeHarnessBoots -= 1
    if (activeHarnessBoots === 0 && globals[HARNESS_BRIDGE_KEY] === resolveHarnessBridge) {
      delete globals[HARNESS_BRIDGE_KEY]
    }
  }
  return booting.finally(releaseBridge)
}

async function bootHarnessTreeSerial<T>(options: HarnessBootOptions<T>, slot: HarnessBridgeSlot<T>): Promise<HarnessBooted<T>> {
  const { dshHome } = options
  // 官方 home 解析（dshHomePath 服务、home 层补丁、声明式表达式）全部经 DSH_HOME：
  // 工作空间即 harness home，绝不落到用户主目录的 ~/.dsh（环境隔离纪律）
  process.env.DSH_HOME = dshHome
  const profileDir = ensureHarnessProfile(dshHome)
  const installAnchor = resolveInstallAnchor()
  const profile = loadProfileDirectory(HARNESS_BIN_NAME, profileDir, installAnchor)
  if (profile.skippedBundles.length > 0) {
    const detail = profile.skippedBundles.map(item => `${item.packageName}（${item.reason}）`).join('；')
    throw new Error(`InkMind harness 组合包加载失败：${detail}`)
  }
  const resolution = await createRuntimeResolution({ installAnchor, profile, home: dshHome })
  const profileContext: ProfileContext = {
    name: HARNESS_PROFILE_NAME,
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor,
    startedBundles: profile.layers.map(layer => layer.packageName),
    cwd: process.cwd(),
    home: dshHome,
    overlayPaths: [],
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  }
  // 补丁层序：组合包层 → profile 用户层 → home 层（$DSH_HOME/cordis.patch.yml）→ overlays
  const patches = readProfilePatches(HARNESS_BIN_NAME, profileContext, profile)
  const rootConfig = join(profile.dir, PROFILE_ROOT_FILENAME)
  writeIfDifferent(rootConfig, PROFILE_ROOT_CONFIG)

  let rootCtx: Context | undefined
  try {
    rootCtx = await boot(HARNESS_BIN_NAME, rootConfig, patches, async hostCtx => {
      // 与官方 runProfile 的 prepare 同口径：profileContext 与空启动环境快照先于条目装载
      hostCtx.provide('profileContext', profileContext)
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
      await hostCtx.plugin(PluginPackages as never, { resolution } as never)
    })
  } catch (error) {
    // 树装配失败：已启动的组合构建若仍在途，吞掉其结果（boot 已释放整树）
    slot.runtimePromise?.catch(() => undefined)
    throw error
  }
  const dispose = async (): Promise<void> => {
    await rootCtx?.fiber.dispose().catch(() => undefined)
  }
  if (slot.runtimePromise === undefined) {
    await dispose()
    throw new Error(`InkMind harness 组合条目未启用：${join(profile.dir, PROFILE_PATCH_FILENAME)} 中 inkmind-harness 行被停用或移除（排障后请恢复并重启应用）`)
  }
  try {
    return { runtime: await slot.runtimePromise, dispose }
  } catch (error) {
    // 构建失败：释放已装配的整树（组合可能已挂了一半）
    await dispose()
    throw error
  }
}
