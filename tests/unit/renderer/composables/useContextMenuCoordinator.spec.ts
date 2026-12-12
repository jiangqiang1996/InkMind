/**
 * useContextMenuCoordinator 单元测试
 *
 * 覆盖契约：onMounted 注册 / onUnmounted 移除 window 级监听、open() 广播使其他菜单
 * 自行关闭、自身广播经 instanceId 过滤不自关、每次广播复用同一实例身份、
 * 与树菜单（useContextMenu 的 `tree-*` 随机标识）广播兼容。
 * 既有 useContextMenu*.spec 未覆盖本模块（其 window 桩无事件 API，广播路径被守卫跳过）。
 *
 * node 环境无 DOM：用 vue createRenderer 构造 no-op 自定义渲染器挂载真实组件，
 * 让 onMounted/onUnmounted 生命周期真实触发；window 桩用真实 EventTarget。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRenderer, defineComponent, nextTick } from 'vue'
import { useContextMenuCoordinator, MENU_OPEN_EVENT } from '@/renderer/composables/useContextMenuCoordinator'

// ---- no-op 自定义渲染器：仅为驱动组件生命周期，无真实渲染 ----

type StubNode = { parent: StubNode | null; children: StubNode[]; text?: string }

const nodeOps = {
  createElement: (): StubNode => ({ parent: null, children: [] }),
  createText: (text: string): StubNode => ({ parent: null, children: [], text }),
  createComment: (text: string): StubNode => ({ parent: null, children: [], text }),
  setText: (node: StubNode, text: string): void => { node.text = text },
  setElementText: (el: StubNode, text: string): void => { el.children = []; el.text = text },
  insert: (child: StubNode, parent: StubNode): void => {
    child.parent = parent
    parent.children.push(child)
  },
  remove: (child: StubNode): void => {
    const parent = child.parent
    if (parent) parent.children.splice(parent.children.indexOf(child), 1)
    child.parent = null
  },
  parentNode: (node: StubNode): StubNode | null => node.parent,
  nextSibling: (): StubNode | null => null,
  patchProp: (): void => {},
}

const { createApp } = createRenderer<StubNode, StubNode>(nodeOps)

interface MountedMenu {
  open: () => void
  unmount: () => Promise<void>
}

/** 挂载一个持有协调器的组件：setup 同步调用组合式函数，onMounted 走 post 队列需 nextTick 后监听才生效 */
async function mountMenu(onClose: () => void): Promise<MountedMenu> {
  let openFn!: () => void
  const app = createApp(defineComponent({
    setup() {
      const coordinator = useContextMenuCoordinator(onClose)
      openFn = coordinator.open
      return () => null
    },
  }))
  app.mount({ parent: null, children: [] })
  await nextTick()
  return {
    open: () => openFn(),
    async unmount() {
      app.unmount()
      // onUnmounted 同走 post-flush 队列
      await nextTick()
    },
  }
}

// ---- window 桩：真实 EventTarget（Node 全局自带 CustomEvent） ----

let windowStub: EventTarget

beforeEach(() => {
  windowStub = new EventTarget()
  vi.stubGlobal('window', windowStub)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 模拟外部广播（如树菜单的 `tree-*` 随机标识） */
function broadcast(detail: unknown): void {
  windowStub.dispatchEvent(new CustomEvent(MENU_OPEN_EVENT, { detail }))
}

// ---- tests ----

describe('useContextMenuCoordinator 菜单互斥协调器', () => {
  it('open 广播后其他已挂载菜单收到并自行关闭，自身广播不关闭自己', async () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const menuA = await mountMenu(closeA)
    await mountMenu(closeB)

    menuA.open()

    expect(closeB).toHaveBeenCalledTimes(1)
    // 自身过滤：广播 detail 与本实例身份相同，A 不得自关（否则菜单打开即消失）
    expect(closeA).not.toHaveBeenCalled()
  })

  it('同一实例连续多次 open：复用同一身份，他处每次都收到、自身始终不自关', async () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const menuA = await mountMenu(closeA)
    await mountMenu(closeB)

    menuA.open()
    menuA.open()

    expect(closeB).toHaveBeenCalledTimes(2)
    expect(closeA).not.toHaveBeenCalled()
  })

  it('兼容外部广播：detail 为任意非本实例标识（如树菜单 tree-* 字符串）时也触发关闭', async () => {
    const close = vi.fn()
    await mountMenu(close)

    // useContextMenu 树菜单广播的 detail 是 `tree-<随机串>`
    broadcast(`tree-${Math.random().toString(36).slice(2, 9)}`)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('非菜单互斥事件不触发关闭（监听只挂在 MENU_OPEN_EVENT 上）', async () => {
    const close = vi.fn()
    await mountMenu(close)

    windowStub.dispatchEvent(new CustomEvent('inkmind:other-event', { detail: 'x' }))
    expect(close).not.toHaveBeenCalled()
  })

  it('卸载后移除监听：其他菜单再广播不再触发 onClose', async () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const menuA = await mountMenu(closeA)
    const menuB = await mountMenu(closeB)

    await menuB.unmount()
    menuA.open()

    expect(closeB).not.toHaveBeenCalled()
  })

  it('卸载一个实例不影响其他实例继续响应广播', async () => {
    const closeA = vi.fn()
    const closeB = vi.fn()
    const menuA = await mountMenu(closeA)
    const menuB = await mountMenu(closeB)

    await menuB.unmount()
    broadcast('tree-x1')

    expect(closeA).toHaveBeenCalledTimes(1)
    expect(closeB).not.toHaveBeenCalled()
  })
})
