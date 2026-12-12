import { ref, watch } from 'vue'
import { discreteMessage, updateDiscreteTheme } from './discrete'
import { C } from '@shared/app-config'
import type { ThemePalette, ThemeVariant } from '@shared/types/theme'
import { normalizeThemePalette } from '@shared/theme-palette'

export type { ThemePalette, ThemeVariant } from '@shared/types/theme'

/** 自举兜底配色：C() 尚未装载（引导早期/无 DOM 单测环境）时的最后回落值。
 *  与 shared/protocol.ts 的自举锚点同性质——只在常量装载前可达，值必须与出厂默认配色一致 */
const BOOTSTRAP_PALETTE: ThemePalette = 'ink'

// 模块顶层只放 ref（不触 C()）：主题初始化由 initTheme 在渲染入口/首次 useTheme 显式执行，
// 避免「常量尚未注入时 import 即抛」的引导顺序缺陷。
const theme = ref<ThemeVariant>('light')
const palette = ref<ThemePalette>(BOOTSTRAP_PALETTE)
let initialized = false
// 本地切换代际：setMode/setPalette/广播每次本地变更递增；对账响应返回时代际已推进 =
// 毫秒窗口内用户已切换过主题，无条件覆写会让 UI 回退旧主题并与主进程新值分叉——跳过赋值
let localThemeGeneration = 0

function loadTheme(): ThemeVariant {
  try {
    const stored = localStorage.getItem(C().storageKeys.theme)
    if (stored === 'dark' || stored === 'light') return stored
  } catch { /* localStorage unavailable */ }
  return 'light'
}

function loadPalette(): ThemePalette {
  try {
    return normalizeThemePalette(localStorage.getItem(C().storageKeys.themePalette))
  } catch {
    // localStorage 不可用或 C() 未装载：不抛错，回落自举/出厂默认档
    return BOOTSTRAP_PALETTE
  }
}

/** 本地应用主题两轴：DOM 属性 + localStorage + 离散 API 主题，不触 IPC。
 *  切换原子性：组件层各自带不同 durations 的颜色 transition，属性翻转后各区域
 *  按各自速度动画变色，产生先后顺序切换的闪烁。切换期间挂 .theme-switching 类全局禁用
 *  transition/animation，双 rAF（下一帧完成重绘）后移除，整屏单帧原子换色 */
function applyThemeLocal(mode: ThemeVariant, pal: ThemePalette) {
  // 守卫统一在入口：无 DOM 环境（SSR/单测 stub）下 watch 触发也安全
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList?.add('theme-switching')
  root.setAttribute('data-theme', mode)
  root.setAttribute('data-palette', pal)
  try {
    localStorage.setItem(C().storageKeys.theme, mode)
    localStorage.setItem(C().storageKeys.themePalette, pal)
  } catch { /* ignore */ }
  updateDiscreteTheme(mode, pal)
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList?.remove('theme-switching')))
  } else {
    root.classList?.remove('theme-switching')
  }
}

/** 持久化主题偏好到主进程：主进程据此匹配新窗口背景色，避免暗色下开窗闪白；
 *  两轴同拍拍上报，主进程按同一载荷广播其余窗口 */
function persistThemeToMain(mode: ThemeVariant, pal: ThemePalette) {
  // （单测 stub 可能只提供 document 而无 window，故保留 typeof 守卫）
  const api = typeof window !== 'undefined' ? window.inkmind : undefined
  // 持久化失败不静默吞错：主进程 rejection（如 config 损坏）是偏好丢失的唯一信号，必须让用户可感知
  void api?.settings?.themeSet?.({ variant: mode, palette: pal })?.catch(() => {
    discreteMessage.warning('主题偏好保存失败，重启后可能丢失')
  })
}

/**
 * 主题初始化（幂等）：渲染入口在 mount 前调用（首帧不闪），App setup 内的 useTheme 也会兜底调用。
 * 顺序：本地值先应用（localStorage 可能已是最新）→ 与主进程持久化值对账 → 注册跨窗口广播。
 * 对账与广播赋值都不得回写持久化：值本就源自主进程 config（已落盘），回写是冗余写，
 * 且与用户快速连切构成乱序覆盖（在途广播的旧值可覆盖主进程新值，config 与 UI 分叉）。
 */
export function initTheme(): void {
  if (initialized) return
  initialized = true
  theme.value = loadTheme()
  palette.value = loadPalette()
  applyThemeLocal(theme.value, palette.value)
  if (typeof window === 'undefined') return
  const generationAtRequest = localThemeGeneration
  window.inkmind?.settings?.themeGet?.()
    ?.then(result => {
      if (generationAtRequest !== localThemeGeneration) return
      if (result.variant === 'dark' || result.variant === 'light') theme.value = result.variant
      palette.value = normalizeThemePalette(result.palette)
    })
    ?.catch(() => { /* 主进程不可达时沿用 localStorage 值，不阻塞启动 */ })
  // 跨窗口主题同步：任一窗口切换主题时主进程广播其余窗口（发送方除外）。
  // 写入同一 theme/palette ref 复用下方 watch 的本地应用；不回写持久化（主进程即广播值的落盘方）。
  // 退订句柄有意丢弃（注释固化取舍）：本 composable 为模块级单例订阅、与窗口同寿命，
  // 无组件级卸载场景需要退订；HMR 重复执行模块由 vite 的模块热替换整模块重建承担
  window.inkmind?.settings?.onThemeChanged?.((payload) => {
    if (!payload || typeof payload !== 'object') return
    const nextVariant = 'variant' in payload ? payload.variant : undefined
    const nextPalette = 'palette' in payload ? payload.palette : undefined
    if (nextVariant === 'dark' || nextVariant === 'light') {
      localThemeGeneration += 1
      theme.value = nextVariant
      palette.value = normalizeThemePalette(nextPalette)
    }
  })
  // Watch 只做本地应用（DOM 属性/localStorage/离散 API）；持久化唯一入口是 setMode/setPalette（用户意图）
  watch([theme, palette], ([mode, pal]) => {
    applyThemeLocal(mode, pal)
  })
}

export function useTheme() {
  initTheme()

  function setMode(mode: ThemeVariant) {
    if (theme.value === mode) return
    // 代际递增：使在途 themeGet 对账响应过期（见上方模块级对账注释）
    localThemeGeneration += 1
    theme.value = mode
    // 持久化与本地应用同源同拍：主进程落盘后广播其余窗口，发送方不再回写
    persistThemeToMain(mode, palette.value)
  }

  function toggleTheme() {
    setMode(theme.value === 'light' ? 'dark' : 'light')
  }

  function setPalette(next: ThemePalette) {
    const normalized = normalizeThemePalette(next)
    if (palette.value === normalized) return
    localThemeGeneration += 1
    palette.value = normalized
    persistThemeToMain(theme.value, normalized)
  }

  return { theme, palette, setMode, toggleTheme, setPalette }
}
