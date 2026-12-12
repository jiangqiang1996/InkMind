import { onMounted, onUnmounted } from 'vue'

// 工作区右键菜单互斥协调器。
// 树/标签页/编辑器三处右键菜单各自持有本地状态，
// 通过 window 级 CustomEvent 广播"我打开了"，其他菜单收到后自行关闭。
// （模块级说明用行注释：此前的 JSDoc 与下方 MENU_OPEN_EVENT 的 JSDoc 连续堆叠，成为悬空注释）
/** 菜单互斥广播事件名：useContextMenu 的树菜单广播与 EditorLayout 的监听共用此常量 */
export const MENU_OPEN_EVENT = 'inkmind:context-menu-opened'

/**
 * 注册一个菜单：打开时调用 open() 广播；同时监听其他菜单的打开事件并回调 onClose。
 * 返回 open 函数，在自身菜单弹出时调用。
 * 注意：内部依赖 onMounted/onUnmounted，必须在组件 setup 内同步调用。
 */
export function useContextMenuCoordinator(onClose: () => void) {
  // 实例身份在 setup 时固定（声明先于闭包引用，避免 TDZ）；每次广播复用同一 id
  const instanceId = `menu-${crypto.randomUUID()}`
  const handleOtherOpened = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail
    // 自身打开的广播 detail 与 instanceId 相同，不回调 onClose（onClose 亦为幂等的隐藏操作）
    if (detail !== instanceId) onClose()
  }
  onMounted(() => window.addEventListener(MENU_OPEN_EVENT, handleOtherOpened))
  onUnmounted(() => window.removeEventListener(MENU_OPEN_EVENT, handleOtherOpened))
  /** 打开自身菜单时调用：广播并返回（其他菜单将关闭） */
  function open() {
    window.dispatchEvent(new CustomEvent(MENU_OPEN_EVENT, { detail: instanceId }))
  }
  return { open }
}
