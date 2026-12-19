// dsh 插件目录装载器单测（扫描 / 装载 / 指纹 / 监听）。
//
// 边界策略：真实文件系统（临时 DSH_HOME 下的 plugins 目录）+ 真实动态 import。
// 插件入口就是「一个 cordis 插件对象」的最小形态，装载器只负责找到它们并 import，
// 这里因此能覆盖「入口形态不对」「入口抛错」两类失败隔离——这两条正是线上最常见的坏插件形态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'

const state = vi.hoisted(() => ({ dshHome: '' }))
const fsState = vi.hoisted(() => ({
  failEntryStat: false,
  failReaddir: false,
  failRm: false,
  failEntryExists: false,
  failMkdirSync: false,
  failWatch: false,
  watchers: [] as unknown[],
}))

vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd(), getPath: () => tmpdir() } }))
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn(),
  describeError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))
vi.mock('@deepseek-ai/dsh-home-paths', () => ({ resolveDshHome: () => state.dshHome }))
// 故障注入面：默认透传真实实现，用例按需置位覆盖兜底分支
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (fsState.failEntryStat) {
        fsState.failEntryStat = false
        throw new Error('入口文件已消失')
      }
      return await actual.stat(...args)
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (fsState.failReaddir) {
        fsState.failReaddir = false
        throw new Error('目录不可读')
      }
      return await actual.readdir(...args)
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fsState.failRm) {
        fsState.failRm = false
        throw new Error('删除失败（句柄占用）')
      }
      return await actual.rm(...args)
    },
  }
})
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
      if (fsState.failEntryExists && String(path).endsWith('index.js')) {
        fsState.failEntryExists = false
        return false
      }
      return actual.existsSync(path)
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      if (fsState.failMkdirSync) throw new Error('创建目录失败')
      return actual.mkdirSync(...args)
    },
    watch: (...args: Parameters<typeof actual.watch>) => {
      if (fsState.failWatch) {
        fsState.failWatch = false
        throw new Error('监听不可用')
      }
      const watcher = actual.watch(...args)
      fsState.watchers.push(watcher)
      return watcher
    },
  }
})

const {
  listInstalledPlugins, loadPlugins, pluginRootDir, pluginSetFingerprint, onPluginsChanged,
  startPluginWatch, stopPluginWatch, installPluginPackage, removePluginPackage,
} = await import('../../../src/main/agent/plugin-loader.js')
const { C, setAppConstants } = await import('../../../src/shared/app-config.js')
const { writeLog: mockWriteLog } = await import('../../../src/main/logger.js')

const factoryConstants = structuredClone(C())

let dshHome = ''

/** 造一个插件目录（标准 npm 包形态：package.json + main 入口） */
async function makePlugin(name: string, source: string, manifest: Record<string, unknown> = {}): Promise<string> {
  const dir = join(dshHome, 'plugins', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '0.1.0', main: 'index.js', ...manifest }),
    'utf-8',
  )
  await writeFile(join(dir, 'index.js'), source, 'utf-8')
  return dir
}

beforeEach(async () => {
  dshHome = await mkdtemp(join(tmpdir(), 'inkmind-plugin-'))
  state.dshHome = dshHome
  process.env.DSH_HOME = dshHome
  fsState.failEntryStat = false
  fsState.failReaddir = false
  fsState.failRm = false
  fsState.failEntryExists = false
  fsState.failMkdirSync = false
  fsState.failWatch = false
  fsState.watchers.length = 0
  stopPluginWatch()
})

afterEach(async () => {
  stopPluginWatch()
  delete process.env.DSH_HOME
  await rmWithRetry(dshHome)
})

describe('插件目录解析', () => {
  it('根目录落在 dsh 主目录下（DSH_HOME 优先）', () => {
    expect(pluginRootDir()).toBe(join(dshHome, 'plugins'))
  })

  it('目录不存在时清单为空（不是错误）', async () => {
    expect(await listInstalledPlugins()).toEqual([])
    expect(pluginSetFingerprint()).toBeDefined()
  })

  it('清单按名字排序并带版本与说明', async () => {
    await makePlugin('b-plugin', 'export const apply = () => {}')
    await makePlugin('a-plugin', 'export const apply = () => {}', { description: '示例插件' })
    const list = await listInstalledPlugins()
    expect(list.map(item => item.name)).toEqual(['a-plugin', 'b-plugin'])
    expect(list[0]).toMatchObject({ name: 'a-plugin', version: '0.1.0', description: '示例插件' })
  })

  it('缺 package.json 或入口不存在的目录不算插件', async () => {
    await mkdir(join(dshHome, 'plugins', 'bare-dir'), { recursive: true })
    await makePlugin('good', 'export const apply = () => {}')
    const broken = join(dshHome, 'plugins', 'broken-entry')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'package.json'), JSON.stringify({ name: 'broken-entry', main: 'nope.js' }), 'utf-8')
    // 清单损坏（非法 JSON）同样不能算插件（解析失败按入口缺失处理）
    const corrupt = join(dshHome, 'plugins', 'corrupt-manifest')
    await mkdir(corrupt, { recursive: true })
    await writeFile(join(corrupt, 'package.json'), '{ 不是 JSON', 'utf-8')
    expect((await listInstalledPlugins()).map(item => item.name)).toEqual(['good'])
  })

  it('根目录不可读时清单回空数组（不是错误）', async () => {
    await makePlugin('readable', 'export const apply = () => {}')
    fsState.failReaddir = true
    expect(await listInstalledPlugins()).toEqual([])
  })

  it('manifest main 支持合法 ./ 前缀并拒绝越界入口；缺省 main 回落 index.js', async () => {
    const dotted = await makePlugin('dotted-entry', 'export const apply = () => {}', { main: './nested/entry.js' })
    await mkdir(join(dotted, 'nested'), { recursive: true })
    await writeFile(join(dotted, 'nested', 'entry.js'), 'export const apply = () => {}\n', 'utf-8')
    const defaultMain = join(dshHome, 'plugins', 'default-main')
    await mkdir(defaultMain, { recursive: true })
    await writeFile(join(defaultMain, 'package.json'), JSON.stringify({ name: 'default-main', version: '1.0.0' }), 'utf-8')
    await writeFile(join(defaultMain, 'index.js'), 'export const apply = () => {}\n', 'utf-8')
    const escaped = join(dshHome, 'plugins', 'escaped-main')
    await mkdir(escaped, { recursive: true })
    await writeFile(join(escaped, 'package.json'), JSON.stringify({ name: 'escaped-main', main: '../../escape.js' }), 'utf-8')
    const nonString = join(dshHome, 'plugins', 'non-string-main')
    await mkdir(nonString, { recursive: true })
    await writeFile(join(nonString, 'package.json'), JSON.stringify({ name: 'non-string-main', main: 42 }), 'utf-8')
    expect((await listInstalledPlugins()).map(item => item.name)).toEqual(['default-main', 'dotted-entry'])
    expect((await loadPlugins()).map(item => item.name)).toEqual(['default-main', 'dotted-entry'])
  })
})

describe('插件装载', () => {
  it('装载出插件对象（函数或含 apply 的对象两种形态都收）', async () => {
    await makePlugin('obj-plugin', 'export const name = "obj-plugin"\nexport const apply = () => {}\n')
    await makePlugin('fn-plugin', 'export default function apply(ctx) {}\n')
    const loaded = await loadPlugins()
    expect(loaded.map(item => item.name)).toEqual(['fn-plugin', 'obj-plugin'])
    expect(typeof loaded[0]?.plugin).toBe('function')
    expect(typeof (loaded[1]?.plugin as { apply?: unknown }).apply).toBe('function')
  })

  it('同名覆盖安装后重装：ESM 模块缓存被入口 mtime 破除（拿到新代码）', async () => {
    await makePlugin('hot', 'export const apply = () => {}\nexport const version = 1\n')
    expect((await loadPlugins())[0]?.plugin).toMatchObject({ version: 1 })
    const entry = join(dshHome, 'plugins', 'hot', 'index.js')
    await writeFile(entry, 'export const apply = () => {}\nexport const version = 2\n', 'utf-8')
    const future = new Date(Date.now() + 5000)
    await utimes(entry, future, future)
    expect((await loadPlugins())[0]?.plugin).toMatchObject({ version: 2 })
  })

  it('入口抛错或形态非法时跳过该插件，其余照常装载（坏插件不废整栈）', async () => {
    await makePlugin('a-ok', 'export const apply = () => {}\n')
    await makePlugin('b-broken', 'throw new Error("入口炸了")\n')
    await makePlugin('c-shape', 'export default 42\n')
    const loaded = await loadPlugins()
    expect(loaded.map(item => item.name)).toEqual(['a-ok'])
  })
})

describe('插件集合指纹', () => {
  it('空目录为空串；放入插件后变化；入口改写后再次变化', async () => {
    expect(await pluginSetFingerprint()).toBe('')
    await makePlugin('p1', 'export const apply = () => {}\n')
    const first = await pluginSetFingerprint()
    expect(first).not.toBe('')
    expect(await pluginSetFingerprint()).toBe(first)
    await writeFile(join(dshHome, 'plugins', 'p1', 'index.js'), 'export const apply = () => {}\n// v2\n', 'utf-8')
    await rm(join(dshHome, 'plugins', 'p1', 'index.js'))
    await writeFile(join(dshHome, 'plugins', 'p1', 'index.js'), 'export const apply = () => {}\n// v2\n', 'utf-8')
    expect(await pluginSetFingerprint()).not.toBe(first)
  })
})

describe('目录监听', () => {
  it('目录变化经去抖合并后通知；退订后不再收到', async () => {
    await mkdir(join(dshHome, 'plugins'), { recursive: true })
    let notified = 0
    const off = onPluginsChanged(() => { notified += 1 })
    startPluginWatch()
    const watcher = fsState.watchers.at(-1) as { emit: (event: string, type: string, file: string) => boolean } | undefined
    expect(watcher).toBeTruthy()
    // 直接经真实 FSWatcher 的事件入口投递（与内核回调同一接线），不赌重载下 OS 事件的到达时机：
    // 同批两次变化应被去抖合并成一次通知
    watcher!.emit('change', 'rename', 'live-plugin')
    watcher!.emit('change', 'change', 'live-plugin/package.json')
    await vi.waitFor(() => expect(notified).toBe(1), { timeout: 5000 })
    const seen = notified
    off()
    watcher!.emit('change', 'rename', 'second-plugin')
    // 等待超过去抖窗口（1200ms > 800ms）再断言：退订后即使变更落地也不得回调
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(notified).toBe(seen)
    stopPluginWatch()
  })

  it('监听器错误（目录被删/句柄失效）留痕并停止，不静默死亡', () => {
    startPluginWatch()
    const watcher = fsState.watchers.at(-1) as { emit: (event: string, error: Error) => void }
    watcher.emit('error', new Error('监听句柄失效'))
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'agent', expect.stringContaining('plugin_watch_failed'))
  })

  it('插件根缺失时监听先建目录（放进去即生效的前提）', () => {
    expect(existsSync(join(dshHome, 'plugins'))).toBe(false)
    startPluginWatch()
    expect(existsSync(join(dshHome, 'plugins'))).toBe(true)
    stopPluginWatch()
  })

  it('去抖等待期间停止监听会清掉待触发定时器（不再通知）', async () => {
    await mkdir(join(dshHome, 'plugins'), { recursive: true })
    let notified = 0
    onPluginsChanged(() => { notified += 1 })
    startPluginWatch()
    const watcher = fsState.watchers.at(-1) as { emit: (event: string, type: string, file: string) => boolean }
    watcher.emit('change', 'rename', 'pending-stop')
    stopPluginWatch()
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(notified).toBe(0)
  })

  it('监听关闭时不创建目录（总开关语义）', () => {
    const off = structuredClone(factoryConstants)
    off.app.ecosystemAdapters.pluginWatch = false
    setAppConstants(off)
    try {
      startPluginWatch()
      expect(existsSync(join(dshHome, 'plugins'))).toBe(false)
    } finally {
      setAppConstants(structuredClone(factoryConstants))
    }
  })

  it('重复 start 是幂等 no-op（同根已在监听）', () => {
    startPluginWatch()
    expect(existsSync(join(dshHome, 'plugins'))).toBe(true)
    startPluginWatch()
    stopPluginWatch()
  })

  it('建目录失败与监听失败都只留痕（不抛错、不阻断启动）', () => {
    fsState.failMkdirSync = true
    expect(() => startPluginWatch()).not.toThrow()
    fsState.failMkdirSync = false
    fsState.failWatch = true
    expect(() => startPluginWatch()).not.toThrow()
  })

  it('监听回调中的监听者抛错只留痕，不影响其余监听者', async () => {
    startPluginWatch()
    let second = 0
    onPluginsChanged(() => { throw new Error('监听者崩了') })
    onPluginsChanged(() => { second += 1 })
    await makePlugin('listener-probe', 'export const apply = () => {}\n')
    await vi.waitFor(() => expect(second).toBeGreaterThan(0), { timeout: 5000 })
    expect(second).toBeGreaterThan(0)
    stopPluginWatch()
  })
})

describe('插件安装 / 移除（外部 MCP 自服务面）', () => {
  it('安装标准包：落盘可解析、清单可见；同名再装拒绝', async () => {
    const installed = await installPluginPackage('demo-plug', [
      { path: 'package.json', content: JSON.stringify({ name: 'demo-plug', version: '2.0.0', main: 'index.js' }) },
      { path: 'index.js', content: 'export const apply = () => {}\n' },
      { path: 'lib/helper.js', content: 'export const x = 1\n' },
    ])
    expect(installed).toMatchObject({ name: 'demo-plug', version: '2.0.0' })
    expect(existsSync(join(dshHome, 'plugins', 'demo-plug', 'lib', 'helper.js'))).toBe(true)
    expect((await listInstalledPlugins()).map(item => item.name)).toEqual(['demo-plug'])
    await expect(installPluginPackage('demo-plug', [
      { path: 'package.json', content: '{}' },
    ])).rejects.toThrow('插件已存在')
  })

  it('安装标准包：manifest main 带 ./ 前缀（含嵌套入口）照常落盘并解析', async () => {
    const installed = await installPluginPackage('dotted-install', [
      { path: 'package.json', content: JSON.stringify({ name: 'dotted-install', version: '1.0.0', main: './lib/index.js' }) },
      { path: 'lib/index.js', content: 'export const apply = () => {}\n' },
    ])
    expect(installed).toMatchObject({ name: 'dotted-install', version: '1.0.0' })
    expect(installed.entry).toBe(join(dshHome, 'plugins', 'dotted-install', 'lib', 'index.js'))
  })

  it('安装标准包：manifest main 空白回落缺省 index.js', async () => {
    const installed = await installPluginPackage('blank-main', [
      { path: 'package.json', content: JSON.stringify({ name: 'blank-main', main: '   ' }) },
      { path: 'index.js', content: 'export const apply = () => {}\n' },
    ])
    expect(installed.entry).toBe(join(dshHome, 'plugins', 'blank-main', 'index.js'))
  })

  it('非法包被拒且不落半成品（名字 / 清单 / 入口 / 路径 / 重复 / 体积）', async () => {
    await expect(installPluginPackage('../evil', [])).rejects.toThrow('插件名无效')
    await expect(installPluginPackage('', [])).rejects.toThrow('插件名无效')
    await expect(installPluginPackage('.', [])).rejects.toThrow('插件名无效')
    await expect(installPluginPackage('no-files', [])).rejects.toThrow('插件文件清单为空')
    await expect(installPluginPackage('no-manifest', [
      { path: 'index.js', content: 'x' },
    ])).rejects.toThrow('缺少 package.json')
    await expect(installPluginPackage('bad-json', [
      { path: 'package.json', content: '{ 不是 JSON' },
    ])).rejects.toThrow('不是合法 JSON')
    await expect(installPluginPackage('no-entry', [
      { path: 'package.json', content: JSON.stringify({ main: 'missing.js' }) },
    ])).rejects.toThrow('插件入口文件缺失')
    await expect(installPluginPackage('escape', [
      { path: 'package.json', content: '{}' },
      { path: '../index.js', content: 'x' },
    ])).rejects.toThrow('插件文件路径无效')
    await expect(installPluginPackage('dup', [
      { path: 'package.json', content: '{}' },
      { path: 'package.json', content: '{}' },
    ])).rejects.toThrow('插件文件重复')
    await expect(installPluginPackage('too-big', [
      { path: 'package.json', content: JSON.stringify({ main: 'index.js' }) },
      { path: 'index.js', content: 'x'.repeat(C().app.ecosystemAdapters.pluginInstallMaxFileBytes + 1) },
    ])).rejects.toThrow('插件文件过大')
    await expect(installPluginPackage('bad-entry-path', [
      { path: 'package.json', content: JSON.stringify({ main: '../evil.js' }) },
    ])).rejects.toThrow('插件入口路径无效')
    await expect(installPluginPackage('dotted-escape', [
      { path: 'package.json', content: JSON.stringify({ main: './../evil.js' }) },
    ])).rejects.toThrow('插件入口路径无效')
    await expect(installPluginPackage('blank-entry', [
      { path: 'package.json', content: JSON.stringify({ main: './' }) },
    ])).rejects.toThrow('插件入口路径无效')
    // 文件数上限：用最小合法包逐条凑到上限 + 1
    const overflow = Array.from({ length: C().app.ecosystemAdapters.pluginInstallMaxFiles + 1 }, (_, index) => ({
      path: index === 0 ? 'package.json' : `f${index}.js`,
      content: index === 0 ? JSON.stringify({ main: 'f1.js' }) : 'x',
    }))
    await expect(installPluginPackage('too-many', overflow)).rejects.toThrow('插件文件数超过上限')
    for (const name of ['no-manifest', 'bad-json', 'no-entry', 'escape', 'dup', 'too-big', 'bad-entry-path', 'dotted-escape', 'blank-entry', 'too-many']) {
      expect(existsSync(join(dshHome, 'plugins', name)), name).toBe(false)
    }
  })

  it('写入后解析不出口即回滚（世界在写入与复核之间变了）', async () => {
    fsState.failEntryExists = true
    await expect(installPluginPackage('vanished', [
      { path: 'package.json', content: JSON.stringify({ main: 'index.js' }) },
      { path: 'index.js', content: 'x' },
    ])).rejects.toThrow('未能解析出入口')
    expect(existsSync(join(dshHome, 'plugins', 'vanished'))).toBe(false)
  })

  it('回滚自身失败只留痕（原始错误照常上抛，不吞错）', async () => {
    fsState.failRm = true
    await expect(installPluginPackage('rollback-fail', [
      { path: 'package.json', content: JSON.stringify({ main: 'index.js' }) },
      { path: 'index.js', content: 'x' },
      { path: 'index.js/child.js', content: 'y' },
    ])).rejects.toThrow()
  })

  it('写入中途失败整体回滚（不留下无法装载的半个插件目录）', async () => {
    await expect(installPluginPackage('rollback', [
      { path: 'package.json', content: JSON.stringify({ main: 'index.js' }) },
      { path: 'index.js', content: 'x' },
      // index.js 已是文件：再把它当目录写子文件必然失败 → 触发整体回滚
      { path: 'index.js/child.js', content: 'y' },
    ])).rejects.toThrow()
    expect(existsSync(join(dshHome, 'plugins', 'rollback'))).toBe(false)
  })

  it('移除插件：不存在拒绝、非法名拒绝、成功后目录消失', async () => {
    await installPluginPackage('to-remove', [
      { path: 'package.json', content: JSON.stringify({ main: 'index.js' }) },
      { path: 'index.js', content: 'export const apply = () => {}\n' },
    ])
    await expect(removePluginPackage('missing-plug')).rejects.toThrow('插件不存在')
    await expect(removePluginPackage('a/b')).rejects.toThrow('插件名无效')
    await removePluginPackage('to-remove')
    expect(existsSync(join(dshHome, 'plugins', 'to-remove'))).toBe(false)
  })

  it('插件根目录段配置非法时回退缺省 plugins（不写任意路径）', () => {
    for (const bad of ['', '../evil', 'C:/absolute', '/abs', 'a/../b']) {
      const next = structuredClone(factoryConstants)
      next.app.ecosystemAdapters.pluginDir = bad
      setAppConstants(next)
      expect(pluginRootDir(), bad).toBe(join(dshHome, 'plugins'))
    }
    setAppConstants(structuredClone(factoryConstants))
    // 合法相对段（含多级）被采纳
    const nested = structuredClone(factoryConstants)
    nested.app.ecosystemAdapters.pluginDir = 'ext/plugins'
    setAppConstants(nested)
    expect(pluginRootDir()).toBe(join(dshHome, 'ext', 'plugins'))
    setAppConstants(structuredClone(factoryConstants))
  })

  it('指纹读取入口 mtime 失败时按 0 处理（不因瞬态消失抛错）', async () => {
    await makePlugin('fp-plugin', 'export const apply = () => {}\n')
    fsState.failEntryStat = true
    const fingerprint = await pluginSetFingerprint()
    expect(fingerprint).not.toBe('')
  })
})