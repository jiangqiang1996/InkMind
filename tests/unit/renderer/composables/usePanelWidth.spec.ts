/**
 * usePanelWidth 单元测试（jsdom 环境）
 *
 * 覆盖契约（全仓唯一的面板宽度实现，三个消费方共用）：
 * - 载入钳下限、localStorage 不可用时静默回落缺省；
 * - 拖拽按锚缘换算符号（锚左缘右移加宽 / 锚右缘左移加宽），拖拽中不被视口收敛打断；
 * - 鼠标抬起、窗口失焦与组件卸载都收尾并落盘；
 * - 键盘等价路径：方向键按屏幕方向换算、Home 复位缺省、未处理的键不 preventDefault；
 * - 上限反推：上限低于下限时保底优先（极窄视口下侧栏不被压没）；
 * - clampOnResize 两种模式（单面板自收敛——载入与 resize 都收敛 / 工作台三栏由宿主统一编排）。
 *
 * 用真实组件挂载（createApp + jsdom）：onMounted / onBeforeUnmount 只在组件实例上生效，
 * effectScope 不会触发卸载钩子，卸载路径无法用裸组合式函数覆盖。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import type { App } from 'vue'
import { C } from '@shared/app-config'
import { usePanelWidth, type PanelAnchor } from '@/renderer/composables/usePanelWidth'

const STORAGE_KEY = 'test-panel-width'
const STEP = C().ui.workspaceLayout.resizeKeyboardStepPx

interface Harness {
  app: App
  width: ReturnType<typeof ref<number>>
  dragging: () => boolean
  startDrag: (event: MouseEvent) => void
  handleResizeKey: (event: KeyboardEvent) => void
  clamp: () => void
}

/** 把控制器挂进真实组件：返回可触发的宿主面与卸载句柄 */
function mount(options: {
  width: number
  defaultWidth: number
  minWidth: number
  maxWidth: () => number
  anchor?: PanelAnchor
  clampOnResize?: boolean
}): Harness {
  const width = ref(options.width)
  let controller!: ReturnType<typeof usePanelWidth>
  const app = createApp(defineComponent({
    setup() {
      controller = usePanelWidth({
        width,
        storageKey: STORAGE_KEY,
        defaultWidth: options.defaultWidth,
        minWidth: options.minWidth,
        maxWidth: options.maxWidth,
        ...(options.anchor ? { anchor: options.anchor } : {}),
        ...(options.clampOnResize === undefined ? {} : { clampOnResize: options.clampOnResize }),
      })
      return () => h('div')
    },
  }))
  app.mount(document.createElement('div'))
  return {
    app,
    width,
    dragging: () => controller.dragging.value,
    startDrag: controller.startDrag,
    handleResizeKey: controller.handleResizeKey,
    clamp: controller.clamp,
  }
}

function key(h: Harness, k: string): { preventDefault: ReturnType<typeof vi.fn> } {
  const event = { key: k, preventDefault: vi.fn() }
  h.handleResizeKey(event as unknown as KeyboardEvent)
  return event
}

let apps: App[] = []

beforeEach(() => {
  localStorage.clear()
  window.innerWidth = 1600
})

afterEach(() => {
  for (const app of apps.splice(0)) {
    try { app.unmount() } catch { /* 已卸载 */ }
  }
  vi.restoreAllMocks()
})

function track(h: Harness): Harness {
  apps.push(h.app)
  return h
}

describe('上限反推与收敛', () => {
  it('clamp 收敛到当前上限', () => {
    const h = track(mount({ width: 1200, defaultWidth: 480, minWidth: 360, maxWidth: () => 900 }))
    h.clamp()
    expect(h.width.value).toBe(900)
  })

  it('上限低于下限时保底优先（极窄视口下侧栏不被压没）', () => {
    const h = track(mount({ width: 1200, defaultWidth: 480, minWidth: 360, maxWidth: () => 100 }))
    h.clamp()
    expect(h.width.value).toBe(360)
  })

  it('clamp 在拖拽中空转（拖拽手势不被视口收敛打断）', () => {
    // 拖拽中上限收缩（视口变窄）也不得把在途手势打断：收敛让位到手势结束后
    let ceiling = 500
    const h = track(mount({ width: 500, defaultWidth: 480, minWidth: 360, maxWidth: () => ceiling }))
    h.startDrag({ clientX: 100 } as MouseEvent)
    expect(h.dragging()).toBe(true)
    ceiling = 400
    h.clamp()
    expect(h.width.value).toBe(500)
    h.app.unmount()
  })

  it('载入即收敛到当前上限（存量宽度来自更宽视口/旧版保底时不越界）', () => {
    const h = track(mount({ width: 1100, defaultWidth: 480, minWidth: 360, maxWidth: () => 700 }))
    expect(h.width.value).toBe(700)
  })

  it('clampOnResize=false 时载入不收敛（工作台由宿主编排收敛顺序）', () => {
    const h = track(mount({ width: 1100, defaultWidth: 480, minWidth: 360, maxWidth: () => 700, clampOnResize: false }))
    expect(h.width.value).toBe(1100)
  })

  it('clampOnResize 缺省为真：resize 事件自动收敛', async () => {
    let ceiling = 1200
    const h = track(mount({ width: 1100, defaultWidth: 480, minWidth: 360, maxWidth: () => ceiling }))
    await nextTick()
    ceiling = 700
    window.dispatchEvent(new Event('resize'))
    expect(h.width.value).toBe(700)
  })

  it('clampOnResize=false：工作台三栏由宿主统一编排收敛顺序，本控制器不自行介入', async () => {
    const h = track(mount({ width: 1100, defaultWidth: 480, minWidth: 360, maxWidth: () => 700, clampOnResize: false }))
    await nextTick()
    window.dispatchEvent(new Event('resize'))
    expect(h.width.value).toBe(1100)
    // 宿主显式调用 clamp() 时照常收敛
    h.clamp()
    expect(h.width.value).toBe(700)
  })
})

describe('指针拖拽', () => {
  it('锚右缘：指针左移为加宽，上下限各自封顶，抬起后落盘', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    h.startDrag({ clientX: 1000 } as MouseEvent)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 900 }))
    expect(h.width.value).toBe(580)
    // 指针越过上限：夹到上限而非继续加宽
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200 }))
    expect(h.width.value).toBe(1200)
    // 指针越过下限：夹到下限而非出现负值
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 3000 }))
    expect(h.width.value).toBe(360)
    document.dispatchEvent(new MouseEvent('mouseup'))
    expect(h.dragging()).toBe(false)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('360')
  })

  it('锚左缘：指针右移为加宽（方向符号相反）', () => {
    const h = track(mount({ width: 300, defaultWidth: 300, minWidth: 240, maxWidth: () => 900, anchor: 'left' }))
    h.startDrag({ clientX: 1000 } as MouseEvent)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 1060 }))
    expect(h.width.value).toBe(360)
    h.app.unmount()
  })

  it('窗口失焦（Alt+Tab 后 mouseup 不到达）同样收尾并落盘', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    h.startDrag({ clientX: 1000 } as MouseEvent)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 960 }))
    window.dispatchEvent(new Event('blur'))
    expect(h.dragging()).toBe(false)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('520')
  })

  it('双拖互斥：后一次按下先收尾上一轮（上一轮的监听按身份精确摘除）', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    h.startDrag({ clientX: 1000 } as MouseEvent)
    // 第二轮按下收尾第一轮：自愈守卫使第一轮残留监听在标志复位后失效
    h.startDrag({ clientX: 1000 } as MouseEvent)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 }))
    expect(h.width.value).toBe(980)
    h.app.unmount()
  })

  it('右键按下不进入拖拽态：不装配移动监听、不改变宽度也不落盘', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    h.startDrag({ clientX: 1000, button: 2 } as MouseEvent)
    expect(h.dragging()).toBe(false)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 }))
    expect(h.width.value).toBe(480)
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    document.dispatchEvent(new MouseEvent('mouseup', { clientX: 400 }))
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('卸载时兜底拆除在途拖拽（拖拽中 mouseup 不会触发）', () => {
    const h = mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 })
    h.startDrag({ clientX: 1000 } as MouseEvent)
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 950 }))
    h.app.unmount()
    // 卸载后残留监听不再改写宽度（自愈守卫随 dragging 复位生效）
    const settled = h.width.value
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 }))
    expect(h.width.value).toBe(settled)
    expect(h.dragging()).toBe(false)
  })
})

describe('键盘等价路径', () => {
  it('锚右缘：ArrowLeft 加宽、ArrowRight 收窄、Home 复位缺省，每次都落盘', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    key(h, 'ArrowLeft')
    expect(h.width.value).toBe(480 + STEP)
    expect(localStorage.getItem(STORAGE_KEY)).toBe(String(480 + STEP))
    key(h, 'ArrowRight')
    expect(h.width.value).toBe(480)
    key(h, 'ArrowRight')
    expect(h.width.value).toBe(480 - STEP)
    key(h, 'Home')
    expect(h.width.value).toBe(480)
    expect(key(h, 'ArrowLeft').preventDefault).toHaveBeenCalledTimes(1)
  })

  it('锚左缘：ArrowRight 加宽（方向按屏幕而非按面板）', () => {
    const h = track(mount({ width: 300, defaultWidth: 300, minWidth: 240, maxWidth: () => 900, anchor: 'left' }))
    key(h, 'ArrowRight')
    expect(h.width.value).toBe(300 + STEP)
  })

  it('未处理的键不 preventDefault（Tab/Esc 的焦点与层级链不受影响）', () => {
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    const event = key(h, 'Tab')
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(h.width.value).toBe(480)
  })
})

describe('持久化降级', () => {
  it('localStorage 不可用（隐私模式/配额超限）时落盘静默失败，宽度照常调整', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('配额超限') })
    const h = track(mount({ width: 480, defaultWidth: 480, minWidth: 360, maxWidth: () => 1200 }))
    expect(() => key(h, 'ArrowLeft')).not.toThrow()
    expect(h.width.value).toBe(480 + STEP)
    setItem.mockRestore()
  })
})
