import { onMounted, onUnmounted } from 'vue'
import type { MacWindow, MacWindowCommand } from '@shared/mac-commands'

export function useMacMenu<W extends MacWindow>(
  handlers: Record<MacWindowCommand<W>, () => void>,
  blocked?: () => boolean,
) {
  let unsubscribe: (() => void) | undefined
  onMounted(() => {
    unsubscribe = window.inkmind?.app?.onMacMenuCommand?.(command => {
      // 原生菜单没有 DOM 事件目标，不能依赖 event.target 判断是否会穿透弹窗。
      if (blocked?.() || document.querySelector('.n-modal, .n-dialog, .n-drawer, .workflow-studio')) return
      if (Object.hasOwn(handlers, command)) handlers[command as MacWindowCommand<W>]()
    })
  })
  onUnmounted(() => unsubscribe?.())
}
