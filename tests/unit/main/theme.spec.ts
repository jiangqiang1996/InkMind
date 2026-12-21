/**
 * 主进程主题偏好单元测试（src/main/theme.ts）
 * 覆盖：启动恢复（dark/light/缺失/损坏）、内存态立即生效、严格读-改-写不丢既有配置字段、
 * 持久化失败时 rejection 语义与会话内主题保持、写队列不被前序失败阻断、
 * 背景色取自 C().theme（出厂常量真源）。
 * electron 经 vi.mock 指向临时 userData 目录，workspace-init 走真实文件读写。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nativeTheme } from 'electron'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AppConstants } from '../../../src/shared/app-constants'
import { rmWithRetry } from '../../helpers/cleanup'

// electron mock：app.getPath('userData') 指向每个用例独立的临时目录（hoisted 可变持有者）；
// nativeTheme 持有者跨 resetModules 稳定：theme 模块重载后写入的仍是同一对象，静态导入的引用可直接断言
const h = vi.hoisted(() => ({ userDataDir: '', nativeTheme: { themeSource: 'system' } }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir },
  // nativeTheme.themeSource：原生标题栏配色随主题同步（theme.ts 在初始化与切换时写入）
  nativeTheme: h.nativeTheme,
}))

// 出厂常量（与 setup 同一真源文件）：theme 模块状态跨用例持久，需 resetModules 重载并重新填充
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FACTORY = JSON.parse(readFileSync(join(REPO_ROOT, 'defaults', 'constants.json'), 'utf-8')) as AppConstants

type ThemeModule = typeof import('../../../src/main/theme.js')

/** 每个用例取全新 theme 模块实例（模块级内存态 current/写队列不跨用例泄漏） */
async function loadThemeModule(): Promise<ThemeModule> {
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  shared.setAppConstants(FACTORY)
  return await import('../../../src/main/theme.js')
}

let theme: ThemeModule
let configPath: string

beforeEach(async () => {
  h.userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-theme-'))
  configPath = join(h.userDataDir, 'config.json')
  // 损坏配置用例的留痕输出静音（行为经返回值/文件断言）
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  theme = await loadThemeModule()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(h.userDataDir)
})

describe('initThemeFromConfig', () => {
  it('配置中为暗色时启动恢复暗色，背景色取 C().theme.darkBackground', async () => {
    await writeFile(configPath, JSON.stringify({ workspaceRoot: null, novels: [], uiPreferences: { themeVariant: 'dark' } }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getThemeBackgroundColor()).toBe(FACTORY.theme.darkBackground)
    expect(nativeTheme.themeSource).toBe('dark')
  })

  it('配置文件缺失时保持亮色，背景色取 C().theme.lightBackground', async () => {
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('light')
    expect(theme.getThemeBackgroundColor()).toBe(FACTORY.theme.lightBackground)
    expect(nativeTheme.themeSource).toBe('light')
  })

  it('配置损坏时不抛错并保持亮色（不阻塞建窗）', async () => {
    await writeFile(configPath, '{ 损坏的 json', 'utf-8')
    await expect(theme.initThemeFromConfig()).resolves.toBeUndefined()
    expect(theme.getCurrentThemeVariant()).toBe('light')
  })

  it('仅精确匹配 dark 才恢复暗色：light 与大小写漂移值都保持亮色', async () => {
    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'light' } }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('light')

    const fresh = await loadThemeModule()
    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'DARK' } }), 'utf-8')
    await fresh.initThemeFromConfig()
    expect(fresh.getCurrentThemeVariant()).toBe('light')
  })

  it('内存态从暗色回到亮色：配置变亮/清空后重新初始化不残留 dark 与旧配色', async () => {
    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'dark', themePalette: 'teal' } }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getCurrentThemePalette()).toBe('teal')

    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'light' } }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('light')
    expect(theme.getCurrentThemePalette()).toBe(FACTORY.theme.defaultPalette)

    await theme.applyThemePreference({ variant: 'dark' })
    await writeFile(configPath, JSON.stringify({ uiPreferences: {} }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemeVariant()).toBe('light')
    expect(theme.getCurrentThemePalette()).toBe(FACTORY.theme.defaultPalette)
  })
})

describe('applyThemeVariant', () => {
  it('落盘成功后才提交内存态并同步原生标题栏', async () => {
    await theme.applyThemeVariant('dark')
    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getThemeBackgroundColor()).toBe(FACTORY.theme.darkBackground)
    expect(nativeTheme.themeSource).toBe('dark')

    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences.themeVariant).toBe('dark')
  })

  it('持久化走严格读-改-写：既有 workspaceRoot/novels 字段不丢失', async () => {
    await writeFile(configPath, JSON.stringify({
      workspaceRoot: 'D:/novels',
      novels: [{ id: 'n1', name: '测试小说', createdAt: null }],
      uiPreferences: { themeVariant: 'light' },
    }), 'utf-8')

    await theme.applyThemeVariant('dark')

    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.workspaceRoot).toBe('D:/novels')
    expect(saved.novels).toEqual([{ id: 'n1', name: '测试小说', createdAt: null }])
    expect(saved.uiPreferences.themeVariant).toBe('dark')
  })

  it('配置损坏时持久化 reject 且内存态保持不变（不产生窗口/磁盘分叉）', async () => {
    await writeFile(configPath, '{ 损坏的 json', 'utf-8')
    await theme.initThemeFromConfig()
    await expect(theme.applyThemeVariant('dark')).rejects.toThrow()
    expect(theme.getCurrentThemeVariant()).toBe('light')
    expect(nativeTheme.themeSource).toBe('light')
  })

  it('前序写入失败不阻断后续写入（串行队列吞掉失败自愈）', async () => {
    await writeFile(configPath, '{ 损坏的 json', 'utf-8')
    await expect(theme.applyThemeVariant('dark')).rejects.toThrow()

    // 修复配置后再次写入：队列未被前序 rejection 卡死
    await writeFile(configPath, JSON.stringify({ workspaceRoot: null, novels: [], uiPreferences: {} }), 'utf-8')
    await expect(theme.applyThemeVariant('light')).resolves.toBeUndefined()

    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences.themeVariant).toBe('light')
    expect(theme.getCurrentThemeVariant()).toBe('light')
  })

  it('配置文件不存在时首次写入自动创建（严格读取对 ENOENT 回默认配置）', async () => {
    await theme.applyThemeVariant('dark')
    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences.themeVariant).toBe('dark')
    expect(saved.workspaceRoot).toBeNull()
    expect(saved.novels).toEqual([])
  })
})

describe('applyThemePreference（两轴原子保存）', () => {
  it('variant + palette 单次事务写入并同步内存两轴，保留其余配置字段', async () => {
    await writeFile(configPath, JSON.stringify({
      workspaceRoot: 'D:/novels',
      novels: [{ id: 'n1', name: '测试小说', createdAt: null }],
      uiPreferences: { themeVariant: 'light', themePalette: 'ink' },
    }), 'utf-8')

    await theme.applyThemePreference({ variant: 'dark', palette: 'teal' })

    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getCurrentThemePalette()).toBe('teal')
    expect(nativeTheme.themeSource).toBe('dark')
    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.workspaceRoot).toBe('D:/novels')
    expect(saved.novels).toHaveLength(1)
    expect(saved.uiPreferences).toMatchObject({ themeVariant: 'dark', themePalette: 'teal' })
  })

  it('只给 variant 时保留既有配色轴；非法配色/配置损坏走与单轴相同的拒绝语义', async () => {
    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'light', themePalette: 'teal' } }), 'utf-8')
    await theme.initThemeFromConfig()
    await theme.applyThemePreference({ variant: 'dark' })
    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getCurrentThemePalette()).toBe('teal')
    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences).toMatchObject({ themeVariant: 'dark', themePalette: 'teal' })

    await writeFile(configPath, '{ 损坏的 json', 'utf-8')
    await expect(theme.applyThemePreference({ variant: 'light', palette: 'teal' })).rejects.toThrow()
    expect(theme.getCurrentThemeVariant()).toBe('dark')
    expect(theme.getCurrentThemePalette()).toBe('teal')
  })
})

describe('配色轴（多主题：外观 × 配色）', () => {
  it('启动恢复合法配色；缺失/非法/大小写漂移一律回落出厂默认', async () => {
    await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'dark', themePalette: 'teal' } }), 'utf-8')
    await theme.initThemeFromConfig()
    expect(theme.getCurrentThemePalette()).toBe('teal')

    for (const raw of [undefined, 'sepia', 'TEAL', 42]) {
      const fresh = await loadThemeModule()
      await writeFile(configPath, JSON.stringify({ uiPreferences: { themeVariant: 'dark', ...(raw === undefined ? {} : { themePalette: raw }) } }), 'utf-8')
      await fresh.initThemeFromConfig()
      expect(fresh.getCurrentThemePalette(), `themePalette=${String(raw)}`).toBe(FACTORY.theme.defaultPalette)
    }
  })

  it('applyThemePalette 落盘成功后生效；窗口背景色不随配色变化（只随外观轴）', async () => {
    await theme.applyThemeVariant('light')
    await theme.applyThemePalette('teal')
    expect(theme.getCurrentThemePalette()).toBe('teal')
    // 配色轴与窗口底色解耦：切换配色不改变建窗底色（避免重建窗口/闪白）
    expect(theme.getThemeBackgroundColor()).toBe(FACTORY.theme.lightBackground)

    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences.themePalette).toBe('teal')
    // 两轴互不覆盖：外观轴保持
    expect(saved.uiPreferences.themeVariant).toBe('light')
  })

  it('applyThemePalette 非法值回落出厂默认（绝不写回非法值）', async () => {
    await theme.applyThemePalette('sepia')
    expect(theme.getCurrentThemePalette()).toBe(FACTORY.theme.defaultPalette)
    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.uiPreferences.themePalette).toBe(FACTORY.theme.defaultPalette)
  })

  it('配色持久化同样走严格读-改-写：既有字段与外观轴都不丢', async () => {
    await writeFile(configPath, JSON.stringify({
      workspaceRoot: 'D:/novels',
      novels: [{ id: 'n1', name: '测试小说', createdAt: null }],
      uiPreferences: { themeVariant: 'dark' },
    }), 'utf-8')

    await theme.applyThemePalette('amber')

    const saved = JSON.parse(await readFile(configPath, 'utf-8'))
    expect(saved.workspaceRoot).toBe('D:/novels')
    expect(saved.novels).toEqual([{ id: 'n1', name: '测试小说', createdAt: null }])
    expect(saved.uiPreferences).toEqual({ themeVariant: 'dark', themePalette: 'amber' })
  })

  it('配置损坏时配色持久化 reject 且配色保持不变', async () => {
    await writeFile(configPath, '{ 损坏的 json', 'utf-8')
    await expect(theme.applyThemePalette('amber')).rejects.toThrow()
    expect(theme.getCurrentThemePalette()).toBe(FACTORY.theme.defaultPalette)
  })
})
