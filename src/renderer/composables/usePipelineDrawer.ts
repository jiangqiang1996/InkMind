// 流水线抽屉宽度：左缘拖拽调整 + localStorage 记忆（宽度上下限与存储键单一来源 C().pipeline.drawer*）。
// 下限钳 pipeline.drawerMinWidth，上限与 CSS width: min(…, calc(100vw - var(--pipeline-drawer-gap))) 同口径：
// 超出视口的存量值会被 CSS 钳制而 JS 值继续增大，拖回时先空耗一段「死区」位移才重新响应。
// 视口留白单源：PipelinePanel 经 :style 下发 --pipeline-drawer-gap（同取 drawerViewportGap），样式表无字面量双源
import { onUnmounted, ref } from 'vue'
import { C } from '@shared/app-config'
import { beginPointerSession } from '../utils/pointer-session'
import { resizeKeyboardStepPx } from '../utils/panel-geometry'

export function usePipelineDrawer() {
  function clampDrawerWidth(w: number): number {
    return Math.max(C().pipeline.drawerMinWidth, Math.min(window.innerWidth - C().pipeline.drawerViewportGap, Math.round(w)))
  }

  function loadDrawerWidth(): number {
    try {
      const stored = localStorage.getItem(C().pipeline.drawerWidthStorageKey)
      if (stored) {
        const v = parseInt(stored, 10)
        if (Number.isFinite(v)) return clampDrawerWidth(v)
      }
    } catch { /* localStorage 不可用 */ }
    return clampDrawerWidth(C().pipeline.drawerDefaultWidth)
  }

  const drawerWidth = ref(loadDrawerWidth())
  const resizingDrawer = ref(false)

  function handleViewportResize(): void {
    // CSS 会按视口钳制显示宽度；同步 ref，避免下一次拖拽从过期 startWidth 计算死区。
    drawerWidth.value = clampDrawerWidth(drawerWidth.value)
  }
  window.addEventListener('resize', handleViewportResize)
  /** 当前拖拽会话的拆除句柄：组件卸载时若拖拽进行中同样需要注销，防止泄漏的闭包持续写入 drawerWidth */
  let stopDrawerResize: (() => void) | null = null

  /** 落盘口径单一来源（存储键与取值形态）：拖拽结束与卸载冲刷两条路径共用 */
  function persistDrawerWidth() {
    try { localStorage.setItem(C().pipeline.drawerWidthStorageKey, String(drawerWidth.value)) } catch { /* localStorage 不可用 */ }
  }

  function startDrawerResize(event: MouseEvent) {
    // 仅响应主键：右键/中键按下同样会触发 mousedown，但随后的系统菜单可能吞掉 mouseup，
    // 令抽屉进入「粘滞拖拽」状态
    if (event.button !== 0) return
    // 重入前先结束旧会话：直接覆盖 stopDrawerResize 会泄漏旧会话的 document 监听器
    stopDrawerResize?.()
    resizingDrawer.value = true
    const startX = event.clientX
    const startWidth = drawerWidth.value
    const onUp = () => {
      resizingDrawer.value = false
      persistDrawerWidth()
      stopDrawerResize?.()
      stopDrawerResize = null
    }
    // 监听装配/user-select 抑制/blur 兜底由 beginPointerSession 统一承担（EditorLayout/floating-dock 同源）
    stopDrawerResize = beginPointerSession(ev => {
      drawerWidth.value = clampDrawerWidth(startWidth + (startX - ev.clientX))
    }, onUp)
  }

  /** 键盘调宽（与对话面板手柄同契约）：← 加宽、→ 收窄（右缘锚定），Home 复位默认宽 */
  function handleDrawerResizeKey(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return
    event.preventDefault()
    if (event.key === 'Home') drawerWidth.value = clampDrawerWidth(C().pipeline.drawerDefaultWidth)
    else {
      const step = resizeKeyboardStepPx()
      drawerWidth.value = clampDrawerWidth(drawerWidth.value + (event.key === 'ArrowLeft' ? step : -step))
    }
    persistDrawerWidth()
  }

  onUnmounted(() => {
    window.removeEventListener('resize', handleViewportResize)
    // 卸载先落盘（对齐 pointer-session 收尾口径）：拖拽进行中卸载时 onUp 不会触发，
    // 不落盘则本次拖拽结果跨会话丢失
    if (resizingDrawer.value) {
      persistDrawerWidth()
      resizingDrawer.value = false
    }
    // 拖拽进行中卸载需注销在途会话（局部收尾，不作为公开接口暴露）
    stopDrawerResize?.()
  })

  return { drawerWidth, resizingDrawer, startDrawerResize, handleDrawerResizeKey }
}
