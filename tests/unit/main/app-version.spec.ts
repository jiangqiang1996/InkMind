/**
 * 应用版本解析单元测试（src/main/app-version.ts）
 *
 * 覆盖：官方来源 app.getVersion() 直接命中（打包态）；开发/e2e 态 app.getVersion() 回退成
 * Electron 自身版本时改读应用根 package.json（逐级上溯命中应用树根）；
 * package.json 损坏 / version 非字符串 / version 空串 → 不误取；全链无 package.json → 占位值；
 * electron 不可用 → 占位值；进程内缓存语义（版本运行期不变）。
 *
 * 模块级缓存要求每个场景 vi.resetModules() + 动态 import 取全新模块实例。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock：app.getVersion/getAppPath 可控（返回值 / 抛错模拟 electron 不可用）
const { mockGetVersion, mockGetAppPath } = vi.hoisted(() => ({
  mockGetVersion: vi.fn(),
  mockGetAppPath: vi.fn(),
}))
vi.mock('electron', () => ({
  app: {
    getVersion: (...args: unknown[]) => mockGetVersion(...args),
    getAppPath: (...args: unknown[]) => mockGetAppPath(...args),
  },
}))

// node:fs 部分 mock：existsSync 可控（「全链无 package.json」场景返回 false 让上溯走到文件系统根）
const { mockExistsSync } = vi.hoisted(() => ({ mockExistsSync: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>()
  const wrapped = (...args: Parameters<typeof mod.existsSync>) => mockExistsSync(...args)
  return { ...mod, existsSync: wrapped, default: { ...mod, existsSync: wrapped } }
})
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs')

type AppVersionModule = typeof import('../../../src/main/app-version.js')

/** 取全新 app-version 模块实例（模块级 cached 随实例重置） */
async function freshModule(): Promise<AppVersionModule> {
  vi.resetModules()
  return await import('../../../src/main/app-version.js')
}

const tempDirs: string[] = []

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-appver-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  mockExistsSync.mockImplementation(actualFs.existsSync)
  mockGetVersion.mockReset()
  mockGetAppPath.mockReset()
  mockGetVersion.mockReturnValue('0.9.1')
  mockGetAppPath.mockReturnValue(join(tmpdir(), 'inkmind-no-such-root'))
})

afterEach(() => {
  mockExistsSync.mockReset()
})

afterAll(async () => {
  for (const dir of tempDirs) await rmWithRetry(dir)
})

describe('resolveAppVersion', () => {
  it('app.getVersion() 直接命中应用版本（打包态）', async () => {
    mockGetVersion.mockReturnValue('1.2.3')
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('1.2.3')
  })

  it('app.getVersion() 回退成 Electron 自身版本（开发/e2e 态）：改读应用根 package.json', async () => {
    const root = await makeDir()
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'inkmind', version: '0.9.1' }), 'utf-8')
    mockGetVersion.mockReturnValue(process.versions.electron)
    // 应用路径下无 package.json（out/main），逐级上溯命中应用树根
    mockGetAppPath.mockReturnValue(join(root, 'out', 'main'))
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.9.1')
  })

  it('app.getVersion() 返回空串：走 package.json 解析（读不到即占位值）', async () => {
    mockGetVersion.mockReturnValue('')
    mockExistsSync.mockReturnValue(false)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('app.getVersion() 抛错（electron 不可用）：走 package.json 解析（读不到即占位值）', async () => {
    mockGetVersion.mockImplementation(() => { throw new Error('electron unavailable') })
    mockExistsSync.mockReturnValue(false)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('package.json 损坏（非法 JSON）：不误取、继续上溯', async () => {
    const root = await makeDir()
    await writeFile(join(root, 'package.json'), '{ 坏掉的 json', 'utf-8')
    mockGetVersion.mockReturnValue(process.versions.electron)
    mockExistsSync.mockImplementation((path: unknown) => path === join(root, 'package.json'))
    mockGetAppPath.mockReturnValue(root)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('package.json 的 version 非字符串：视为「此处不是应用根」', async () => {
    const root = await makeDir()
    await writeFile(join(root, 'package.json'), JSON.stringify({ version: 123 }), 'utf-8')
    mockGetVersion.mockReturnValue(process.versions.electron)
    mockExistsSync.mockImplementation((path: unknown) => path === join(root, 'package.json'))
    mockGetAppPath.mockReturnValue(root)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('package.json 的 version 为空串：视为「此处不是应用根」', async () => {
    const root = await makeDir()
    await writeFile(join(root, 'package.json'), JSON.stringify({ version: '' }), 'utf-8')
    mockGetVersion.mockReturnValue(process.versions.electron)
    mockExistsSync.mockImplementation((path: unknown) => path === join(root, 'package.json'))
    mockGetAppPath.mockReturnValue(root)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('全链无 package.json（上溯到文件系统根）：回退占位值', async () => {
    mockGetVersion.mockReturnValue(process.versions.electron)
    mockExistsSync.mockReturnValue(false)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.0.0')
  })

  it('进程内缓存：版本解析一次即固定（重复调用不再读盘）', async () => {
    const root = await makeDir()
    const pkg = join(root, 'package.json')
    await writeFile(pkg, JSON.stringify({ version: '0.9.1' }), 'utf-8')
    mockGetVersion.mockReturnValue(process.versions.electron)
    mockGetAppPath.mockReturnValue(root)
    const mod = await freshModule()
    expect(mod.resolveAppVersion()).toBe('0.9.1')
    await writeFile(pkg, JSON.stringify({ version: '9.9.9' }), 'utf-8')
    expect(mod.resolveAppVersion()).toBe('0.9.1')
  })
})
