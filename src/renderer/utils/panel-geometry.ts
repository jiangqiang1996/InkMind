// 工作台面板几何持久化（EditorLayout 三栏拖拽/折叠的 localStorage 读写单一实现）。
// 载入只钳下限（上限随视口收敛由 clamp 逻辑承担）；存储不可用（隐私模式/配额）一律静默回退缺省。
import { C } from '@shared/app-config'

// 三栏拖拽几何真源 defaults/constants.json ui.workspaceLayout（centerMinWidth 与 .workspace-center min-width 同源）
// CSS 侧为字面量，需人工同步（当前无构建期生成/测试对账）：
//   centerMinWidth() → EditorLayout.vue .workspace-center { min-width }
//   handleWidth()    → EditorLayout.vue .resize-handle { width } 与 GlobalAssistantPanel.vue .ga-resize-handle { width }
// 读取一律走函数（模块顶层读 C() 会让测试/非渲染环境 import 即抛）
export function sidebarMinWidth(): number {
  return C().ui.workspaceLayout.sidebarMinWidth
}

export function panelMinWidth(): number {
  return C().ui.workspaceLayout.panelMinWidth
}

export function centerMinWidth(): number {
  return C().ui.workspaceLayout.centerMinWidth
}

/** 与 .resize-handle 的 width 保持一致（见文件头对账点清单） */
export function handleWidth(): number {
  return C().ui.workspaceLayout.handleWidth
}

export function sidebarDefaultWidth(): number {
  return C().ui.workspaceLayout.sidebarDefaultWidth
}

export function panelDefaultWidth(): number {
  return C().ui.workspaceLayout.panelDefaultWidth
}

// 底栏高度拖拽界限：下限保住页签条 + 版本列表或角色时空面板可读；默认高度首开页签不被压成滚动条
export function timelineMinHeight(): number {
  return C().ui.workspaceLayout.timelineMinHeight
}

export function timelineDefaultHeight(): number {
  return C().ui.workspaceLayout.timelineDefaultHeight
}

/** 拖拽手柄键盘步进像素（方向键调整三栏尺寸，B5 键盘等价路径真源） */
export function resizeKeyboardStepPx(): number {
  return C().ui.workspaceLayout.resizeKeyboardStepPx
}

export function minWidthFor(side: 'sidebar' | 'panel'): number {
  return side === 'sidebar' ? sidebarMinWidth() : panelMinWidth()
}

export function loadPanelWidth(key: string, fallback: number, min: number): number {
  try {
    const stored = localStorage.getItem(key)
    if (stored) {
      const v = parseInt(stored, 10)
      if (v >= min) return v
    }
  } catch { /* localStorage unavailable */ }
  return fallback
}

export function savePanelWidth(key: string, value: number): void {
  try { localStorage.setItem(key, String(value)) } catch { /* ignore */ }
}

export function loadCollapsed(key: string, fallback: boolean): boolean {
  try {
    const stored = localStorage.getItem(key)
    if (stored !== null) return stored === 'true'
  } catch { /* ignore */ }
  return fallback
}

export function saveCollapsed(key: string, value: boolean): void {
  try { localStorage.setItem(key, String(value)) } catch { /* ignore */ }
}
