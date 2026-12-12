/**
 * 主题偏好补充单元测试(src/main/theme.ts):启动恢复的读取失败留痕路径。
 * 既有 theme.spec.ts 以真实 workspace-init(仅 mock electron)覆盖配置缺失/损坏(宽容读取回默认值),
 * 本文件将 workspace-init 整体 mock 为 readAppConfig 抛错,覆盖 initThemeFromConfig 的 catch 留痕分支:
 * 读取 reject 时经 writeLog 留痕(主进程日志文件可查,与全仓留痕口径一致)且保持亮色(不阻塞建窗)。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nativeTheme } from 'electron'
import { join, resolve, dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { AppConstants } from '../../../src/shared/app-constants'

// workspace-init mock:readAppConfig 默认 reject(模拟配置读取瞬时失败,如 EBUSY/权限错误)
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  readAppConfig: vi.fn(),
  readAppConfigStrict: vi.fn(),
  writeAppConfig: vi.fn()
}))

// electron mock 持有者（vi.hoisted）：mock 工厂提升至文件顶部，模块级 const 会在首次 import 时落入 TDZ；
// 持有者对象跨 resetModules 稳定，theme 模块重载写入的仍是静态导入持有的同一对象
const h = vi.hoisted(() => ({ nativeTheme: { themeSource: 'system' } }))

// electron mock：nativeTheme.themeSource 为原生标题栏配色写入目标（theme.ts 初始化时同步）
vi.mock('electron', () => ({
  nativeTheme: h.nativeTheme,
}))

// logger mock:留痕断言目标(writeLog 而非 console.warn——运行期失败须进主进程日志文件)
const writeLogMock = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: writeLogMock,
}))

// 出厂常量(与 setup 同一真源文件):theme 模块状态跨用例持久,需 resetModules 重载并重新填充
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FACTORY = JSON.parse(readFileSync(join(REPO_ROOT, 'defaults', 'constants.json'), 'utf-8')) as AppConstants

type ThemeModule = typeof import('../../../src/main/theme.js')
let theme: ThemeModule

/** 每个用例取全新 theme 模块实例(模块级内存态 current 不跨用例泄漏) */
async function loadThemeModule(): Promise<ThemeModule> {
  vi.resetModules()
  const shared = await import('../../../src/shared/app-config.js')
  shared.setAppConstants(FACTORY)
  return await import('../../../src/main/theme.js')
}

describe('initThemeFromConfig 读取失败留痕', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeLogMock.mockClear()
    theme = await loadThemeModule()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('readAppConfig reject 时留痕警告且保持亮色 + 出厂默认配色', async () => {
    const { readAppConfig } = await import('../../../src/main/fs/workspace-init.js')
    vi.mocked(readAppConfig).mockRejectedValue(new Error('EBUSY: 配置读取瞬时失败'))

    await theme.initThemeFromConfig()

    expect(writeLogMock).toHaveBeenCalledTimes(1)
    expect(writeLogMock.mock.calls[0][0]).toBe('warn')
    // 读取失败同时兜底两轴（外观与配色），故留痕文案不再只提「保持亮色」
    expect(writeLogMock.mock.calls[0][2]).toContain('主题偏好读取失败，保持默认')
    expect(theme.getCurrentThemeVariant()).toBe('light')
    expect(theme.getCurrentThemePalette()).toBe(FACTORY.theme.defaultPalette)
    // 亮色兜底:背景色取 C().theme.lightBackground(出厂常量真源)
    expect(theme.getThemeBackgroundColor()).toBe(FACTORY.theme.lightBackground)
    // 亮色兜底同拍同步原生标题栏：OS 暗色环境下字幕条随页面保持浅色
    expect(nativeTheme.themeSource).toBe('light')
  })
})
