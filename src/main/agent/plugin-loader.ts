// dsh 官方插件目录装载器（「把插件放到指定目录即自动生效」的唯一实现）。
//
// 形态对齐官方 dsh 客户端：`<dsh 主目录>/plugins/<插件名>/` 下一个标准 npm 包
// （package.json + main 指向的入口）。入口默认导出即 cordis 插件
// （函数，或含 name/inject/apply 的对象）——与 dsh-runtime 内置挂载的官方插件同形态。
//
// 三条纪律：
//   1. 单插件失败隔离：装载/挂载任一插件抛错只留痕并跳过该插件，绝不阻断运行时引导
//      （一个坏插件不能废掉整个软件）；
//   2. 变更即重引导：插件集合的指纹（名 + 入口 mtime + 包版本）变化时，运行时按代际
//       dispose 重建——已存活的会话继续用它自己那份挂载，新会话拿到新插件面；
//   3. 入口只从磁盘读：不做网络安装、不解析依赖树（插件自带的 node_modules 自己管）。
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { readdir, readFile, stat, mkdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { watch, type FSWatcher } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { dshHomeDir } from './ecosystem-paths.js'
import { longWatchPath } from '../fs/watch-path.js'
import { writeLog } from '../logger.js'

import { describeError } from '../../shared/error-text.js'
/** 插件根目录（`<dsh 主目录>/plugins`；段名可经 constants 覆盖，越界值回退缺省） */
export function pluginRootDir(): string {
  const configured = C().app.ecosystemAdapters.pluginDir
  const posix = typeof configured === 'string' ? configured.replace(/\\/g, '/').trim() : ''
  if (!posix || posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || posix.split('/').includes('..')) {
    return join(dshHomeDir(), 'plugins')
  }
  return join(dshHomeDir(), ...posix.split('/'))
}

/** 已安装插件条目（目录形态；入口缺失/不可读的目录不算插件） */
interface InstalledPlugin {
  name: string
  dir: string
  /** 入口文件绝对路径（package.json main 解析） */
  entry: string
  version?: string
  description?: string
}

/** 解析插件 package.json 的 main（缺省 index.js；剥去常见 ./ 前缀后过共享相对路径守卫） */
function resolveManifestMain(raw: unknown): string | null {
  if (raw === undefined) return 'index.js'
  if (typeof raw !== 'string') return null
  let main = raw.trim().replace(/\\/g, '/')
  if (!main) return 'index.js'
  while (main.startsWith('./')) main = main.slice(2)
  main = main.replace(/\/+$/, '')
  return isSafeRelativePath(main) ? main : null
}

/** 解析插件目录的入口（package.json main 缺省 index.js）：失败原因写入日志，
 *  否则「插件放进目录却完全不生效」在主进程日志里查不到任何线索 */
async function resolveEntry(dir: string): Promise<string | null> {
  const name = basename(dir)
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return null
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as { main?: unknown; version?: unknown }
    const main = resolveManifestMain(manifest.main)
    if (main === null) {
      writeLog('warn', 'agent', `plugin_skipped name=${name} reason=package.json main 不是合法相对路径`)
      return null
    }
    const entry = join(dir, ...main.split('/'))
    if (!existsSync(entry)) {
      writeLog('warn', 'agent', `plugin_skipped name=${name} reason=入口不存在 main=${main}`)
      return null
    }
    return entry
  } catch (error) {
    writeLog('warn', 'agent', `plugin_skipped name=${name} reason=package.json 无法解析 detail=${describeError(error)}`)
    return null
  }
}

/** 扫描插件根目录（不 import；供设置面板与 MCP 工具列清单） */
export async function listInstalledPlugins(): Promise<InstalledPlugin[]> {
  const root = pluginRootDir()
  if (!existsSync(root)) return []
  let names: string[]
  try {
    names = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => entry.name)
  } catch (error) {
    // 目录在 existsSync 之后消失（ENOENT）属正常竞态；权限/句柄等真实故障必须留痕
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'agent', `plugin_dir_read_failed root=${root} detail=${describeError(error)}`)
    }
    return []
  }
  const plugins: InstalledPlugin[] = []
  for (const name of names.sort()) {
    const dir = join(root, name)
    const entry = await resolveEntry(dir)
    if (!entry) continue
    let version: string | undefined
    let description: string | undefined
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8')) as {
        version?: unknown
        description?: unknown
      }
      if (typeof manifest.version === 'string') version = manifest.version
      if (typeof manifest.description === 'string') description = manifest.description
    } catch {
      // 清单缺字段只影响展示，不影响装载
    }
    plugins.push({ name, dir, entry, ...(version ? { version } : {}), ...(description ? { description } : {}) })
  }
  return plugins
}

/**
 * 装载全部插件（动态 import 入口；失败插件跳过并留痕）。
 * 返回可直接交给 ctx.plugin 的插件对象数组（顺序 = 名字序，保证挂载确定性）。
 */
export async function loadPlugins(): Promise<Array<{ name: string; plugin: unknown }>> {
  const installed = await listInstalledPlugins()
  const loaded: Array<{ name: string; plugin: unknown }> = []
  for (const item of installed) {
    try {
      // ESM 模块表按 URL 缓存：同名覆盖安装后重引导仍会拿到旧模块实例。
      // 入口 mtime 作为查询串破除缓存（未变时 URL 稳定，不产生额外模块实例）。
      const stamp = statSync(item.entry).mtimeMs
      const mod = (await import(`${pathToFileURL(item.entry).href}?v=${stamp}`)) as { default?: unknown }
      const plugin = mod.default ?? mod
      if (typeof plugin !== 'function' && (typeof plugin !== 'object' || plugin === null)) {
        writeLog('warn', 'agent', `plugin_skipped name=${item.name} reason=入口既非函数也无默认导出`)
        continue
      }
      loaded.push({ name: item.name, plugin })
    } catch (error) {
      writeLog('warn', 'agent', `plugin_load_failed name=${item.name} detail=${describeError(error)}`)
    }
  }
  return loaded
}

/** 插件目录名守卫：单段目录名（无路径分隔符/盘符/上溯/控制字符） */
function isSafePluginName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false
  // Windows 文件系统保留字符：允许出现在包里会把目录写到意外位置或无提示失败
  return !/[<>:"|?*]/.test(trimmed)
}

/** 一次插件安装的文件清单（外部 MCP 上传的包内容） */
interface PluginFileInput {
  path: string
  content: string
}

/**
 * 把一个标准 npm 包形态的插件写入插件目录（外部 MCP 的「安装插件」落点）。
 *
 * - 目录名一段、包内路径一律相对且经 isSafeRelativePath（zip-slip 双防线）；
 * - 必须携带 package.json 与入口文件（否则装了也不会被装载）；
 * - 目标目录已存在即拒绝（覆盖安装必须显式 remove 后再装，避免半覆盖的坏包）；
 * - 落盘失败整体回滚（不留半个插件目录）。
 */
export async function installPluginPackage(name: string, files: readonly PluginFileInput[]): Promise<InstalledPlugin> {
  if (!isSafePluginName(name)) throw new Error('插件名无效（只允许单段目录名）')
  if (files.length === 0) throw new Error('插件文件清单为空')
  if (files.length > C().app.ecosystemAdapters.pluginInstallMaxFiles) {
    throw new Error(`插件文件数超过上限（${C().app.ecosystemAdapters.pluginInstallMaxFiles}）`)
  }
  const root = pluginRootDir()
  const targetDir = join(root, name.trim())
  if (existsSync(targetDir)) throw new Error(`插件已存在：${name}（先移除再安装）`)
  const seen = new Set<string>()
  let totalBytes = 0
  for (const file of files) {
    const rel = file.path.replace(/\\/g, '/').trim()
    if (!isSafeRelativePath(rel)) throw new Error(`插件文件路径无效：${file.path}`)
    if (seen.has(rel)) throw new Error(`插件文件重复：${rel}`)
    seen.add(rel)
    const bytes = Buffer.byteLength(file.content, 'utf-8')
    if (bytes > C().app.ecosystemAdapters.pluginInstallMaxFileBytes) {
      throw new Error(`插件文件过大：${rel}（单文件上限 ${C().app.ecosystemAdapters.pluginInstallMaxFileBytes} 字节）`)
    }
    totalBytes += bytes
  }
  if (!seen.has('package.json')) throw new Error('插件包缺少 package.json')
  const manifest = files.find(file => file.path.replace(/\\/g, '/').trim() === 'package.json')
  let entry: string | undefined
  try {
    const parsed = JSON.parse(manifest?.content ?? '{}') as { main?: unknown }
    const resolved = resolveManifestMain(parsed.main)
    if (resolved === null) throw new Error(`插件入口路径无效：${String(parsed.main)}`)
    entry = resolved
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('插件入口路径无效')) throw error
    throw new Error('插件 package.json 不是合法 JSON')
  }
  if (!seen.has(entry)) throw new Error(`插件入口文件缺失：${entry}`)
  await mkdir(root, { recursive: true })
  try {
    for (const file of files) {
      const rel = file.path.replace(/\\/g, '/').trim()
      const abs = join(targetDir, ...rel.split('/'))
      // 递归建父目录（顶层文件时父目录就是包根，一并建出来）
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, file.content, 'utf-8')
    }
    const installed = await listInstalledPlugins()
    const found = installed.find(plugin => plugin.name === name.trim())
    if (!found) throw new Error('插件写入后未能解析出入口')
    writeLog('info', 'agent', `plugin_installed name=${found.name} files=${files.length} bytes=${totalBytes}`)
    return found
  } catch (error) {
    await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** 移除插件目录（只允许单段名字；删除后由目录监听/调用方触发运行时重引导） */
export async function removePluginPackage(name: string): Promise<void> {
  if (!isSafePluginName(name)) throw new Error('插件名无效（只允许单段目录名）')
  const root = pluginRootDir()
  const targetDir = join(root, name.trim())
  if (!existsSync(targetDir)) throw new Error(`插件不存在：${name}`)
  await rm(targetDir, { recursive: true, force: true })
  writeLog('info', 'agent', `plugin_removed name=${name.trim()}`)
}

/** 插件集合指纹（名 + 版本 + 入口 mtime 的稳定摘要；空集合 = 空串） */
export async function pluginSetFingerprint(): Promise<string> {
  const installed = await listInstalledPlugins()
  if (installed.length === 0) return ''
  const parts: string[] = []
  for (const item of installed) {
    let mtime = 0
    try {
      mtime = (await stat(item.entry)).mtimeMs
    } catch {
      mtime = 0
    }
    parts.push(`${item.name}@${item.version ?? ''}:${Math.floor(mtime)}`)
  }
  return createHash('sha256').update(parts.sort().join('|')).digest('hex').slice(0, 16)
}

// ── 目录监听（放进来 / 拿走都触发重引导）─────────────────────────────────

let watcher: FSWatcher | null = null
let watchedRoot: string | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
/** 插件变更观察者（dsh-runtime 订阅后按代际重引导） */
type PluginChangeListener = () => void
const changeListeners = new Set<PluginChangeListener>()

/** 订阅插件集合变更（返回退订函数；变更经去抖合并后逐个通知） */
export function onPluginsChanged(listener: PluginChangeListener): () => void {
  changeListeners.add(listener)
  return () => { changeListeners.delete(listener) }
}

function stopWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (watcher) {
    try {
      watcher.close()
    } catch {
      // 关闭失败只影响后续监听，不影响已装载插件
    }
    watcher = null
  }
  watchedRoot = null
}

/** 启动监听（幂等：同根已监听则 no-op；根变化则重挂）。失败只留痕，不阻断启动。 */
export function startPluginWatch(): void {
  if (!C().app.ecosystemAdapters.pluginWatch) return
  const root = pluginRootDir()
  if (watcher && watchedRoot === root) return
  stopWatcher()
  // 目录不存在时先建出来：否则「第一次放入插件」没有任何监听者，
  // 自动生效要等下一次重启（与官方客户端「放进去即生效」的口径不符）
  try {
    mkdirSync(root, { recursive: true })
  } catch (error) {
    writeLog('info', 'agent', `plugin_watch_unavailable root=${root} detail=${describeError(error)}`)
    return
  }
  try {
    watcher = watch(longWatchPath(root), { recursive: true }, () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      // 去抖：拷贝/解压一个插件会产生一串事件，合并成一次重引导
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        for (const listener of [...changeListeners]) {
          try {
            listener()
          } catch (error) {
            writeLog('warn', 'agent', `plugin_change_listener_failed detail=${describeError(error)}`)
          }
        }
      }, C().app.ecosystemAdapters.pluginWatchDebounceMs)
    })
    // 监听器故障（目录被删/句柄失效）默认静默：不挂 error 会让「放进去不生效」无从定位
    watcher.on('error', error => {
      writeLog('warn', 'agent', `plugin_watch_failed root=${root} detail=${describeError(error)}`)
      stopWatcher()
    })
    watchedRoot = root
    writeLog('info', 'agent', `plugin_watch_started root=${root}`)
  } catch (error) {
    // 目录不存在（从未装过插件）时监听起不来：属正常，用户放入第一个插件后需重启或经 MCP 安装触发
    stopWatcher()
    writeLog('info', 'agent', `plugin_watch_unavailable root=${root} detail=${describeError(error)}`)
  }
}

/** 停止监听（应用退出调用） */
export function stopPluginWatch(): void {
  stopWatcher()
}
