// 主题偏好（亮暗 × 配色）持久化与窗口外观同步：
// ①「外观」轴 ThemeVariant = light | dark：决定新窗口 backgroundColor（避免闪白）与
//    nativeTheme.themeSource（Chromium 映射到原生标题栏字幕条配色）；
// ②「配色」轴 ThemePalette：只影响渲染层 CSS 令牌与 naive 覆盖色板，不影响窗口底色
//    （两轴正交：同一外观下切换配色不重建窗口、不闪白），取值域真源 = constants theme.palettes。
import { nativeTheme } from 'electron'
import { readAppConfig, readAppConfigStrict, writeAppConfig } from './fs/workspace-init.js'
import { C } from '../shared/app-config.js'
import type { ThemePalette, ThemeVariant } from '../shared/types/theme.js'
import { normalizeThemePalette } from '../shared/theme-palette.js'
import { withConfigWriteLock } from './settings/settings-write-queue.js'
import { writeLog } from './logger.js'

import { describeError } from '../shared/error-text.js'
export type { ThemePalette, ThemeVariant } from '../shared/types/theme.js'

// 新窗口背景色：真源 defaults/constants.json 的 theme 段（与渲染层 --ink-bg、naive-theme body 色一致），
// 经 C() 同步直读（建窗路径同步调用 getThemeBackgroundColor，常量在引导期已装载）。
// 渲染层副本（variables.scss / naive-theme.ts / e2e theme.ts）仍为结构性重复，修改任一侧需同步。

let current: ThemeVariant = 'light'
let currentPalette = ''

/** 原生标题栏配色同步：内存态 current 为页面背景与系统字幕条的唯一真源 */
function syncNativeTheme(): void {
  nativeTheme.themeSource = current
}

/** 启动时从应用配置恢复主题与配色（配置缺失/损坏时保持出厂默认） */
export async function initThemeFromConfig(): Promise<void> {
  try {
    // readAppConfig 已保证 uiPreferences 为对象（结构校验兜底），无需可选链；
    // 读取失败保持默认，不阻塞建窗。两轴均以磁盘配置为准显式赋值：
    // 恢复出厂/配置清空后内存态必须回到 light，不能停留在重置前的 dark。
    const prefs = (await readAppConfig()).uiPreferences
    current = prefs.themeVariant === 'dark' ? 'dark' : 'light'
    currentPalette = normalizeThemePalette(prefs.themePalette)
  } catch (err) {
    current = 'light'
    currentPalette = normalizeThemePalette(undefined)
    writeLog('warn', 'settings', `主题偏好读取失败，保持默认: ${describeError(err)}`)
  }
  // 读取失败保持默认兜底同样需要同步：否则 OS 暗色时字幕条与浅色页面再次错配
  syncNativeTheme()
}

// 配置写入串行队列：config.json 读-改-写无锁并发可能互相覆盖丢配置。
// 队列本体收敛到 settings/settings-write-queue.ts 共享模块（与 ipc/settings.ts 的
// AUTHOR_SAVE / WORKSPACE_MIGRATE 同一条锁，消除历史上多把互不相干锁的丢更新缺陷）

/** 保存主题偏好的两轴并落盘（先持久化、成功后才提交内存态：写失败时窗口/内存/磁盘三方保持一致）。
 *  只写补丁里给出的轴：未给出的轴保持磁盘原值（两轴各自独立写入，避免用内存态互相覆盖） */
function persistTheme(patch: { variant?: ThemeVariant; palette?: ThemePalette }): Promise<void> {
  const nextVariant = patch.variant ?? current
  const nextPalette = patch.palette ?? currentPalette
  return withConfigWriteLock(async () => {
    try {
      // 写路径必须严格读取：宽容版在损坏/瞬时读取失败时静默回默认值，随后落盘会清空用户 novels 与 workspaceRoot
      const config = await readAppConfigStrict()
      config.uiPreferences = {
        ...config.uiPreferences,
        ...(patch.variant ? { themeVariant: nextVariant } : {}),
        ...(patch.palette ? { themePalette: nextPalette } : {}),
      }
      await writeAppConfig(config)
      // 落盘成功后才提交内存态：写失败时新窗口底色、原生标题栏与 theme:get 必须仍与磁盘一致，
      // 否则窗口/重启读到新值而当前窗口停在旧值（两端分叉且无处对账）
      if (patch.variant) {
        current = nextVariant
        syncNativeTheme()
      }
      if (patch.palette) currentPalette = nextPalette
    } catch (err) {
      writeLog('warn', 'settings', `主题偏好持久化失败（内存态保持不变）: ${describeError(err)}`)
      throw err
    }
  })
}

/**
 * 两轴原子保存（切换外观同时改配色、设置包导入主题共用）：单次 withConfigWriteLock 事务落盘，
 * 避免先写 variant 后写 palette 两次事务交错导致盘上混合两笔请求的轴，或 palette 失败留下半更新。
 */
export function applyThemePreference(patch: { variant: ThemeVariant; palette?: ThemePalette }): Promise<void> {
  return persistTheme({
    variant: patch.variant,
    ...(patch.palette === undefined ? {} : { palette: normalizeThemePalette(patch.palette) }),
  })
}

/** 保存外观轴（亮/暗）并更新内存状态（仅需单改外观轴的调用方使用） */
export function applyThemeVariant(variant: ThemeVariant): Promise<void> {
  return persistTheme({ variant })
}

/** 保存配色轴并更新内存状态 */
export function applyThemePalette(palette: ThemePalette): Promise<void> {
  return persistTheme({ palette: normalizeThemePalette(palette) })
}

/** 新窗口背景色（与渲染层 --ink-bg 一致，只随外观轴变化） */
export function getThemeBackgroundColor(): string {
  return current === 'dark' ? C().theme.darkBackground : C().theme.lightBackground
}

/** 当前生效外观（内存态，启动时已从 config.json 恢复）：渲染层启动对账的权威值 */
export function getCurrentThemeVariant(): ThemeVariant {
  return current
}

/** 当前生效配色（内存态）：与外观轴一并下发渲染层启动对账 */
export function getCurrentThemePalette(): ThemePalette {
  return normalizeThemePalette(currentPalette)
}
