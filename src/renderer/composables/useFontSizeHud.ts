// 字号缩放中央 HUD（IDEA 式）：缩放时窗口正中浮出当前字号数字，防抖自动消失。
// 只展示数字不展示区域小字（区域由鼠标位置自证，标签是冗余噪音）。
// 停留时长真源 constants.json editor.fontSizeHudDurationMs；卸载经 clearFontSizeHudTimer 收口防泄漏。
import { ref } from 'vue'
import { C } from '@shared/app-config'
import type { FontSizeArea } from '@shared/font-sizes'
import { useFontSizeStore } from '../stores/fontSize'

export function useFontSizeHud() {
  const fontSizeStore = useFontSizeStore()
  const fontSizeHud = ref<{ area: FontSizeArea; size: number } | null>(null)
  let fontSizeHudTimer: ReturnType<typeof setTimeout> | null = null

  /** 缩放入口（ctrl+滚轮/键位）共用：即时读取 store 内存值展示 */
  function flashFontSizeHud(area: FontSizeArea): void {
    fontSizeHud.value = { area, size: fontSizeStore.fontSizes[area] }
    if (fontSizeHudTimer) clearTimeout(fontSizeHudTimer)
    fontSizeHudTimer = setTimeout(() => {
      fontSizeHud.value = null
      fontSizeHudTimer = null
    }, C().editor.fontSizeHudDurationMs)
  }

  function clearFontSizeHudTimer(): void {
    if (fontSizeHudTimer) clearTimeout(fontSizeHudTimer)
    fontSizeHudTimer = null
  }

  return { fontSizeHud, flashFontSizeHud, clearFontSizeHudTimer }
}
