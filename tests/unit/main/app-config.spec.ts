/**
 * 应用常量装载器单元测试（src/main/app-config.ts）
 * 覆盖：内置真源装载、工作空间覆盖层逐键深合并、数组整体替换、
 * 类型不符/未知键/正则编译失败回退内置并 warn 留痕、覆盖文件损坏整体回退、
 * 删除工作空间副本恢复出厂（reloadAppConstants）、快照深度冻结、
 * initAppConfig 注册 preload 同步取数通道（GET_CONSTANTS_CHANNEL）。
 *
 * 夹具：mkdtemp 临时目录承载 userData（config.json 指向 workspaceRoot）与工作空间
 * （.inkmind/constants.json 覆盖层）；electron 与 logger 经 vi.mock 隔离；
 * 内置真源经 INKMIND_DEFAULTS_DIR 指向仓库出厂 defaults/（与被测代码同一取值来源）。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AppConstants } from '../../../src/shared/app-constants'
import { GET_CONSTANTS_CHANNEL } from '../../../src/shared/protocol'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock：app.getPath('userData') → 临时目录；ipcMain.on 捕获通道注册，
// removeAllListeners 同步清空捕获（模拟真实 electron 语义：重复引导不叠加监听器）
const h = vi.hoisted(() => {
  const listeners: Array<(event: { returnValue?: unknown }) => void> = []
  return {
    userDataDir: '',
    channels: [] as string[],
    listeners,
    removeAllListeners: vi.fn(() => {
      listeners.length = 0
    }),
  }
})
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir },
  ipcMain: {
    on: (channel: string, listener: (event: { returnValue?: unknown }) => void) => {
      h.channels.push(channel)
      h.listeners.push(listener)
    },
    removeAllListeners: h.removeAllListeners,
  },
}))

// logger mock：writeLog 捕获告警（断言回退留痕行为，不依赖日志文件落盘）
const mockWriteLog = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

// 出厂常量真源（与被测代码读取的 defaults/constants.json 同一文件）
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const DEFAULTS_DIR = join(REPO_ROOT, 'defaults')
const FACTORY = JSON.parse(readFileSync(join(DEFAULTS_DIR, 'constants.json'), 'utf-8')) as AppConstants

let workspaceRoot: string

beforeEach(async () => {
  h.userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-cfg-'))
  workspaceRoot = join(h.userDataDir, 'workspace')
  h.channels.length = 0
  h.listeners.length = 0
  h.removeAllListeners.mockClear()
  mockWriteLog.mockClear()
  // 内置真源定位：环境变量注入仓库出厂 defaults/（builtin-defaults 第一优先级，测试注入通道）
  process.env.INKMIND_DEFAULTS_DIR = DEFAULTS_DIR
})

afterEach(async () => {
  await rmWithRetry(h.userDataDir)
})

afterAll(() => {
  delete process.env.INKMIND_DEFAULTS_DIR
})

type MainConfig = typeof import('../../../src/main/app-config.js')
type SharedConfig = typeof import('../../../src/shared/app-config.js')

/**
 * 取全新模块实例：app-config 的 bundledCache/mergedSnapshot 与 shared 持有者都是模块级单例，
 * resetModules 保证用例间无状态泄漏（shared 与 main 同批重载，持有者互通）
 */
async function loadModules(): Promise<{ main: MainConfig; shared: SharedConfig }> {
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  const main = await import('../../../src/main/app-config.js')
  return { main, shared }
}

/** 写入 userData/config.json，把 workspaceRoot 指向工作空间夹具目录 */
async function pointWorkspaceAtFixture(): Promise<void> {
  await writeFile(join(h.userDataDir, 'config.json'), JSON.stringify({ workspaceRoot }), 'utf-8')
}

/** 写入工作空间覆盖层 .inkmind/constants.json（传字符串则原样写入，用于损坏形态用例） */
async function writeOverride(content: unknown): Promise<void> {
  const dir = join(workspaceRoot, '.inkmind')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'constants.json'), typeof content === 'string' ? content : JSON.stringify(content), 'utf-8')
}

/** 收集 writeLog 的 warn 级消息（回退留痕的可观察面） */
function warnMessages(): string[] {
  return mockWriteLog.mock.calls
    .filter(([level]) => level === 'warn')
    .map(([, , message]) => String(message))
}

describe('内置真源装载', () => {
  it('无工作空间配置时返回出厂全量常量，并填充 C() 全局持有者', async () => {
    const { main, shared } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot).toEqual(FACTORY)
    expect(shared.C()).toBe(snapshot)
  })

  it('userData/config.json 缺失或损坏时同样只按内置值装载（不抛错）', async () => {
    const { main } = await loadModules()
    expect(main.loadAppConstants()).toEqual(FACTORY)

    await writeFile(join(h.userDataDir, 'config.json'), '{ 损坏', 'utf-8')
    const fresh = await loadModules()
    expect(fresh.main.loadAppConstants()).toEqual(FACTORY)
  })

  it('装载快照深度冻结：嵌套对象与数组不可篡改（主进程共享引用防写）', async () => {
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.theme)).toBe(true)
    expect(Object.isFrozen(snapshot.app.apiTypes)).toBe(true)
  })
})

describe('工作空间覆盖层深合并', () => {
  it('对象键逐键合并：覆盖键生效，未覆盖的兄弟键与其余段保留内置值', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ theme: { darkBackground: '#000000' } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.theme.darkBackground).toBe('#000000')
    expect(snapshot.theme.lightBackground).toBe(FACTORY.theme.lightBackground)
    expect(snapshot.pipeline).toEqual(FACTORY.pipeline)
    expect(warnMessages()).toHaveLength(0)
  })

  it('标量覆盖生效（字符串/数值各自类型匹配时）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({
      app: { name: '测试应用' },
      pipeline: { nameMaxLength: 100 },
    })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.app.name).toBe('测试应用')
    expect(snapshot.app.titlePrefixTemplate).toBe(FACTORY.app.titlePrefixTemplate)
    expect(snapshot.pipeline.nameMaxLength).toBe(100)
  })

  it('dirNames 的伏笔目录与角色索引文件名支持工作空间覆盖，兄弟键保留', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ dirNames: { foreshadow: '线索库', characterIndexFile: '00-人物索引.md' } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.dirNames.foreshadow).toBe('线索库')
    expect(snapshot.dirNames.characterIndexFile).toBe('00-人物索引.md')
    expect(snapshot.dirNames.mainText).toBe(FACTORY.dirNames.mainText)
    expect(warnMessages()).toHaveLength(0)
  })

  it('数组整体替换（不与内置逐元素合并）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ app: { apiTypes: ['custom-protocol'] } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.app.apiTypes).toEqual(['custom-protocol'])
    expect(warnMessages()).toHaveLength(0)
  })

  it('数组元素类型与内置不一致时整键回退内置并 warn（键路径留痕）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ app: { apiTypes: [1, 2, 3] } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.app.apiTypes).toEqual(FACTORY.app.apiTypes)
    expect(warnMessages().some(m => m.includes('app.apiTypes'))).toBe(true)
  })

  it('数组位置给出非数组形态时回退内置并 warn', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ app: { apiTypes: '不是数组' } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.app.apiTypes).toEqual(FACTORY.app.apiTypes)
    expect(warnMessages().some(m => m.includes('app.apiTypes'))).toBe(true)
  })

  it('覆盖层出现内置无此键的遗留深层键：忽略并 warn，快照不含该键', async () => {
    // limits.defaultReasoningEfforts 是旧思考档位机制的遗物，出厂真源已删除；
    // 覆盖层里的遗留键按未知键口径处置（忽略留痕，不进快照、不新增键）
    await pointWorkspaceAtFixture()
    await writeOverride({ limits: { defaultReasoningEfforts: { off: 'disabled' } } })
    const { main } = await loadModules()
    expect('defaultReasoningEfforts' in main.loadAppConstants().limits).toBe(false)
    expect(warnMessages().some(m => m.includes('limits.defaultReasoningEfforts'))).toBe(true)
  })

  it('覆盖值为 null 一律拒绝（键回退内置并 warn）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ app: { name: null } })
    const { main } = await loadModules()
    expect(main.loadAppConstants().app.name).toBe(FACTORY.app.name)
    expect(warnMessages().some(m => m.includes('app.name'))).toBe(true)
  })
})

describe('覆盖被拒绝的回退路径', () => {
  it('内置无此键（未知键）被忽略并 warn，快照不含该键', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ notAFactoryKey: { deep: { unknown: true } } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot).toEqual(FACTORY)
    expect(warnMessages().some(m => m.includes('notAFactoryKey'))).toBe(true)
  })

  it('标量类型不符回退内置并 warn（键路径留痕）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ pipeline: { nameMaxLength: '四百' } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.pipeline.nameMaxLength).toBe(FACTORY.pipeline.nameMaxLength)
    expect(warnMessages().some(m => m.includes('pipeline.nameMaxLength'))).toBe(true)
  })

  it('对象位置给出非对象形态回退内置并 warn', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ theme: '暗色' })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.theme).toEqual(FACTORY.theme)
    expect(warnMessages().some(m => m.includes('theme'))).toBe(true)
  })

  it('正则覆盖：合法 pattern 生效且经统一编译入口可用', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ validation: { safeIdPattern: { pattern: '^[a-z]+$', flags: '' } } })
    const { main, shared } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.validation.safeIdPattern.pattern).toBe('^[a-z]+$')
    // 匹配语义随覆盖变化（不是只换了源文本）
    const regex = shared.compiledRegex(snapshot.validation.safeIdPattern)
    expect(regex.test('abc')).toBe(true)
    expect(regex.test('ABC')).toBe(false)
  })

  it('正则覆盖编译失败时回退内置并 warn（不带病运行）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ validation: { safeIdPattern: { pattern: '([' } } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.validation.safeIdPattern).toEqual(FACTORY.validation.safeIdPattern)
    expect(warnMessages().some(m => m.includes('validation.safeIdPattern'))).toBe(true)
  })

  it('正则位置给出非 { pattern } 形态回退内置并 warn', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ validation: { safeIdPattern: '^[a-z]+$' } })
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot.validation.safeIdPattern).toEqual(FACTORY.validation.safeIdPattern)
    expect(warnMessages().some(m => m.includes('validation.safeIdPattern'))).toBe(true)
  })

  it('覆盖文件 JSON 损坏时整体回退内置并 warn（留痕含文件路径）', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride('{ 损坏的 json')
    const { main } = await loadModules()
    const snapshot = main.loadAppConstants()
    expect(snapshot).toEqual(FACTORY)
    expect(warnMessages().some(m => m.includes('constants.json'))).toBe(true)
  })

  it('覆盖文件为合法 JSON 但非对象（标量）时整体回退内置并 warn', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride('123')
    const { main } = await loadModules()
    expect(main.loadAppConstants()).toEqual(FACTORY)
    expect(warnMessages().some(m => m.includes('constants.json'))).toBe(true)
  })

  it('覆盖文件缺失是常态（未种子/用户删除）：不产生任何 warn', async () => {
    await pointWorkspaceAtFixture()
    const { main } = await loadModules()
    expect(main.loadAppConstants()).toEqual(FACTORY)
    expect(warnMessages()).toHaveLength(0)
  })
})

describe('删除副本恢复出厂与重载', () => {
  it('删除工作空间副本后 reloadAppConstants 恢复出厂值', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ theme: { darkBackground: '#111111' } })
    const { main } = await loadModules()
    expect(main.loadAppConstants().theme.darkBackground).toBe('#111111')

    // 删除副本 = 恢复出厂（与技能/带默认值设置文件的加载语义一致）
    await rm(join(workspaceRoot, '.inkmind', 'constants.json'))
    const reloaded = main.reloadAppConstants()
    expect(reloaded).toEqual(FACTORY)
    expect(reloaded.theme.darkBackground).toBe(FACTORY.theme.darkBackground)
  })

  it('reloadAppConstants 拾取覆盖层修改并同步 C() 持有者', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ app: { name: '第一版' } })
    const { main, shared } = await loadModules()
    expect(main.loadAppConstants().app.name).toBe('第一版')

    await writeOverride({ app: { name: '第二版' } })
    const reloaded = main.reloadAppConstants()
    expect(reloaded.app.name).toBe('第二版')
    expect(shared.C()).toBe(reloaded)
    // 重载快照同样深度冻结
    expect(Object.isFrozen(reloaded)).toBe(true)
  })

  it('覆盖层拒绝告警在 reload 时同样留痕', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ pipeline: { nameMaxLength: true } })
    const { main } = await loadModules()
    main.loadAppConstants()
    mockWriteLog.mockClear()

    main.reloadAppConstants()
    expect(warnMessages().some(m => m.includes('pipeline.nameMaxLength'))).toBe(true)
  })
})

describe('initAppConfig 引导入口', () => {
  it('装载常量并注册 preload 同步取数通道，sendSync 应答合并快照', async () => {
    await pointWorkspaceAtFixture()
    await writeOverride({ theme: { darkBackground: '#222222' } })
    const { main, shared } = await loadModules()

    main.initAppConfig()

    expect(h.removeAllListeners).toHaveBeenCalledWith(GET_CONSTANTS_CHANNEL)
    expect(h.channels).toEqual([GET_CONSTANTS_CHANNEL])
    expect(h.listeners).toHaveLength(1)

    // preload sendSync 语义：监听器同步填充 event.returnValue，且与 C() 是同一快照对象
    const event: { returnValue?: unknown } = {}
    h.listeners[0](event)
    expect(event.returnValue).toBe(shared.C())
    expect((event.returnValue as AppConstants).theme.darkBackground).toBe('#222222')
  })

  it('重复调用 initAppConfig 不叠加监听器（注册前先清空旧监听）', async () => {
    const { main } = await loadModules()
    main.initAppConfig()
    main.initAppConfig()
    expect(h.removeAllListeners).toHaveBeenCalledTimes(2)
    expect(h.listeners).toHaveLength(1)
    const event: { returnValue?: unknown } = {}
    h.listeners[0](event)
    expect(event.returnValue).toEqual(FACTORY)
  })
})
