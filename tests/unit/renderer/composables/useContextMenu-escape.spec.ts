// @vitest-environment jsdom
/**
 * 树右键菜单的 Escape 契约：菜单打开时注册为仲裁栈顶（不被常驻画布层抢走），
 * 一次按键关闭菜单；组件卸载时注销层，后续 Esc 不再命中。
 */
import { describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent } from 'vue'
import type { FileTreeNodeData } from '@shared/types'
import { useContextMenu, type WorkspaceContextMenuOptions } from '@/renderer/composables/useContextMenu'
import { dispatchEscape } from '@/renderer/utils/escape-layers'

function createOptions(): WorkspaceContextMenuOptions {
  return {
    loadTree: vi.fn().mockResolvedValue(undefined),
    selectPath: vi.fn(),
    message: { error: vi.fn(), warning: vi.fn() },
    status: {
      setStatus: vi.fn().mockResolvedValue(undefined),
      syncDelete: vi.fn().mockResolvedValue(undefined),
      syncRename: vi.fn().mockResolvedValue(undefined),
      syncMove: vi.fn().mockResolvedValue(undefined),
    },
    confirmDelete: vi.fn().mockResolvedValue(true),
  }
}

function escapeEvent(): { key: string; preventDefault: () => void; stopImmediatePropagation: () => void } {
  return { key: 'Escape', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() }
}

describe('useContextMenu：Escape 层生命周期', () => {
  it('打开时置为栈顶并消费 Esc；卸载后层被注销', () => {
    let ctx!: ReturnType<typeof useContextMenu>
    const app = createApp(defineComponent({
      setup() {
        ctx = useContextMenu(createOptions())
        return () => null
      },
    }))
    app.mount(document.createElement('div'))

    const node: FileTreeNodeData = { type: 'file', name: 'a.md', path: 'a.md' }
    ctx.open(new MouseEvent('contextmenu', { clientX: 10, clientY: 10 }), node)
    expect(ctx.context.value.visible).toBe(true)

    const first = escapeEvent()
    expect(dispatchEscape(first)).toBe(true)
    expect(first.preventDefault).toHaveBeenCalledOnce()
    expect(ctx.context.value.visible).toBe(false)

    // 重新打开后卸载组件：卸载清理必须注销层，否则 Esc 会被一个已消失的菜单吞掉
    ctx.open(new MouseEvent('contextmenu', { clientX: 10, clientY: 10 }), node)
    app.unmount()
    expect(dispatchEscape(escapeEvent())).toBe(false)
  })
})
