// @vitest-environment jsdom
/**
 * usePipelineDrawer 单元测试（jsdom：真实 document/localStorage/MouseEvent，真实组件挂载驱动 onUnmounted）
 * 覆盖契约：
 * - 初始宽度：存量经 parseInt 与钳制后采用；存量缺失/非法回退默认宽度；上下限随视口（innerWidth - 视口留白，与 CSS min() 同口径）
 * - 拖拽：仅主键受理、向左拖增宽/向右拖收窄、拖拽中双向钳制、mouseup 落盘并结束会话（此后 mousemove 失效）
 * - 重入：二次按下先结束旧会话并以当前宽度重锚（旧会话的 user-select 抑制不残留到手势结束）
 * - 卸载：拖拽中卸载先落盘再注销在途会话；未拖拽卸载不落盘
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createApp, defineComponent } from 'vue'
import { C } from '@shared/app-config'
import { usePipelineDrawer } from '@/renderer/composables/usePipelineDrawer'

const STORAGE_KEY = C().pipeline.drawerWidthStorageKey
const MIN_WIDTH = C().pipeline.drawerMinWidth
const DEFAULT_WIDTH = C().pipeline.drawerDefaultWidth
const VIEWPORT_GAP = C().pipeline.drawerViewportGap
/** 固定视口：默认宽度落在钳制区间内，上限由 innerWidth 派生（避免依赖 jsdom 默认视口尺寸） */
const VIEWPORT_WIDTH = 1440

const originalInnerWidth = window.innerWidth

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
}

/** 视口上限：与 CSS width: min(…, calc(100vw - var(--pipeline-drawer-gap))) 同口径 */
function viewportMaxWidth(): number {
  return window.innerWidth - VIEWPORT_GAP
}

interface Harness {
  drawer: () => ReturnType<typeof usePipelineDrawer>
  unmount: () => void
}

/** 挂载一个持有抽屉状态的组件：onUnmounted 的落盘/注销路径需真实组件生命周期 */
function mountDrawer(): Harness {
  let api!: ReturnType<typeof usePipelineDrawer>
  const app = createApp(defineComponent({
    setup() {
      api = usePipelineDrawer()
      return () => null
    },
  }))
  app.mount(document.createElement('div'))
  return { drawer: () => api, unmount: () => app.unmount() }
}

function pressMouse(clientX: number, button = 0): MouseEvent {
  return new MouseEvent('mousedown', { button, clientX })
}

function moveMouse(clientX: number): void {
  document.dispatchEvent(new MouseEvent('mousemove', { clientX }))
}

function releaseMouse(): void {
  document.dispatchEvent(new MouseEvent('mouseup'))
}

describe('usePipelineDrawer', () => {
  beforeEach(() => {
    localStorage.clear()
    setViewportWidth(VIEWPORT_WIDTH)
    document.body.style.userSelect = ''
  })

  afterEach(() => {
    setViewportWidth(originalInnerWidth)
    document.body.style.userSelect = ''
  })

  it('键盘调宽：← 加宽、→ 收窄、Home 复位默认宽并落盘', () => {
    const h = mountDrawer()
    try {
      const api = h.drawer()
      const key = (value: string): KeyboardEvent => ({ key: value, preventDefault: vi.fn() }) as unknown as KeyboardEvent
      const start = api.drawerWidth.value
      api.handleDrawerResizeKey(key('ArrowLeft'))
      expect(api.drawerWidth.value).toBeGreaterThan(start)
      const widened = api.drawerWidth.value
      api.handleDrawerResizeKey(key('ArrowRight'))
      expect(api.drawerWidth.value).toBeLessThan(widened)
      api.handleDrawerResizeKey(key('Home'))
      expect(api.drawerWidth.value).toBe(DEFAULT_WIDTH)
      expect(localStorage.getItem(STORAGE_KEY)).toBe(String(DEFAULT_WIDTH))
      // 非方向键不消费、不改宽
      const before = api.drawerWidth.value
      api.handleDrawerResizeKey(key('Escape'))
      expect(api.drawerWidth.value).toBe(before)
    } finally {
      h.unmount()
    }
  })

  it('初始宽度：无存量时取默认宽度', () => {
    const h = mountDrawer()
    try {
      expect(h.drawer().drawerWidth.value).toBe(DEFAULT_WIDTH)
      expect(h.drawer().resizingDrawer.value).toBe(false)
    } finally {
      h.unmount()
    }
  })

  it('初始宽度：存量经 parseInt 与钳制后采用（低于下限钳到下限）', () => {
    const cases: Array<{ stored: string; expected: number }> = [
      { stored: '1000', expected: 1000 },
      { stored: '700.9', expected: 700 },
      { stored: String(MIN_WIDTH - 1), expected: MIN_WIDTH },
    ]
    for (const { stored, expected } of cases) {
      localStorage.setItem(STORAGE_KEY, stored)
      const h = mountDrawer()
      try {
        expect(h.drawer().drawerWidth.value).toBe(expected)
      } finally {
        h.unmount()
      }
    }
  })

  it('初始宽度：存量超出视口上限时钳到视口上限（与 CSS min() 同口径，不产生死区）', () => {
    localStorage.setItem(STORAGE_KEY, String(VIEWPORT_WIDTH * 3))

    const h = mountDrawer()
    try {
      expect(h.drawer().drawerWidth.value).toBe(viewportMaxWidth())
    } finally {
      h.unmount()
    }
  })

  it('初始宽度：存量缺失或非法（空串/非数字）回退默认宽度', () => {
    for (const stored of [null, '', 'abc']) {
      if (stored === null) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, stored)
      const h = mountDrawer()
      try {
        expect(h.drawer().drawerWidth.value).toBe(DEFAULT_WIDTH)
      } finally {
        h.unmount()
      }
    }
  })

  it('初始宽度：视口收窄到默认宽度之下时上限跟随视口', () => {
    setViewportWidth(700)
    localStorage.setItem(STORAGE_KEY, String(DEFAULT_WIDTH))

    const h = mountDrawer()
    try {
      expect(h.drawer().drawerWidth.value).toBe(700 - VIEWPORT_GAP)
    } finally {
      h.unmount()
    }
  })

  it('拖拽：仅主键受理，右键/中键按下不进入拖拽态且不响应移动', () => {
    const h = mountDrawer()
    try {
      const d = h.drawer()
      for (const button of [1, 2]) {
        d.startDrawerResize(pressMouse(800, button))
        expect(d.resizingDrawer.value).toBe(false)
        expect(document.body.style.userSelect).toBe('')
      }
      moveMouse(400)
      expect(d.drawerWidth.value).toBe(DEFAULT_WIDTH)
    } finally {
      h.unmount()
    }
  })

  it('拖拽：向左拖增宽、向右拖收窄，mouseup 落盘并结束会话（此后移动不再改宽度）', () => {
    localStorage.setItem(STORAGE_KEY, '700')
    const h = mountDrawer()
    try {
      const d = h.drawer()
      d.startDrawerResize(pressMouse(800))
      expect(d.resizingDrawer.value).toBe(true)
      // 拖拽期间抑制文本选中（beginPointerSession 统一承担）
      expect(document.body.style.userSelect).toBe('none')

      moveMouse(700)
      expect(d.drawerWidth.value).toBe(800)
      moveMouse(900)
      expect(d.drawerWidth.value).toBe(600)

      releaseMouse()
      expect(d.resizingDrawer.value).toBe(false)
      expect(localStorage.getItem(STORAGE_KEY)).toBe('600')
      expect(document.body.style.userSelect).toBe('')

      moveMouse(300)
      expect(d.drawerWidth.value).toBe(600)
    } finally {
      h.unmount()
    }
  })

  it('拖拽：位移结果双向钳制（超视口上限/低于最小宽度）', () => {
    localStorage.setItem(STORAGE_KEY, '700')
    const h = mountDrawer()
    try {
      const d = h.drawer()
      d.startDrawerResize(pressMouse(800))

      moveMouse(100)
      expect(d.drawerWidth.value).toBe(viewportMaxWidth())

      moveMouse(2000)
      expect(d.drawerWidth.value).toBe(MIN_WIDTH)
    } finally {
      releaseMouse()
      h.unmount()
    }
  })

  it('重入：二次按下以当前宽度重锚，旧会话被结束（手势收尾时 user-select 抑制不残留）', () => {
    localStorage.setItem(STORAGE_KEY, '700')
    const h = mountDrawer()
    try {
      const d = h.drawer()
      d.startDrawerResize(pressMouse(800))
      moveMouse(700)
      expect(d.drawerWidth.value).toBe(800)

      // 二次按下（右键菜单吞掉 mouseup 等场景）：以当前宽度 800 与新光标位置重锚
      d.startDrawerResize(pressMouse(300))
      expect(d.resizingDrawer.value).toBe(true)
      moveMouse(250)
      expect(d.drawerWidth.value).toBe(850)

      releaseMouse()
      expect(d.resizingDrawer.value).toBe(false)
      expect(localStorage.getItem(STORAGE_KEY)).toBe('850')
      // 旧会话若未结束，其 user-select 恢复值（none）会在本次收尾时写回 body
      expect(document.body.style.userSelect).toBe('')
    } finally {
      h.unmount()
    }
  })

  it('卸载：拖拽中卸载先落盘再注销在途会话（卸载后移动不再改宽度）', () => {
    localStorage.setItem(STORAGE_KEY, '700')
    const h = mountDrawer()
    const d = h.drawer()
    d.startDrawerResize(pressMouse(800))
    moveMouse(650)
    expect(d.drawerWidth.value).toBe(850)

    h.unmount()

    // 拖拽中卸载：本次拖拽结果落盘，跨会话不丢失
    expect(localStorage.getItem(STORAGE_KEY)).toBe('850')
    expect(d.resizingDrawer.value).toBe(false)
    expect(document.body.style.userSelect).toBe('')

    moveMouse(100)
    expect(d.drawerWidth.value).toBe(850)
  })

  it('卸载：未拖拽时不落盘（不产生幽灵存量）', () => {
    const h = mountDrawer()
    h.unmount()

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('视口 resize：宽度按新视口重新钳制（不再从过期值继续增长）', () => {
    localStorage.setItem(STORAGE_KEY, '900')
    const h = mountDrawer()
    try {
      const d = h.drawer()
      expect(d.drawerWidth.value).toBe(900)

      // 视口收窄到 900 以下：CSS 已按 min() 钳制显示宽度，JS 值同步跟进，
      // 否则下一次拖拽会从过期 startWidth 起算，先空耗一段「死区」位移
      setViewportWidth(760)
      window.dispatchEvent(new Event('resize'))
      expect(d.drawerWidth.value).toBe(760 - VIEWPORT_GAP)

      // 视口放大：宽度不被撑大，仍是用户上次设定的值
      setViewportWidth(1920)
      window.dispatchEvent(new Event('resize'))
      expect(d.drawerWidth.value).toBe(760 - VIEWPORT_GAP)
    } finally {
      h.unmount()
    }
  })

  it('视口 resize：低于下限的存量值被钳到最小宽度', () => {
    localStorage.setItem(STORAGE_KEY, '500')
    const h = mountDrawer()
    try {
      const d = h.drawer()
      setViewportWidth(400)
      window.dispatchEvent(new Event('resize'))
      expect(d.drawerWidth.value).toBe(MIN_WIDTH)
    } finally {
      h.unmount()
    }
  })

  it('卸载后 resize 监听已注销：不再改动宽度', () => {
    localStorage.setItem(STORAGE_KEY, '900')
    const h = mountDrawer()
    const d = h.drawer()
    h.unmount()

    setViewportWidth(700)
    window.dispatchEvent(new Event('resize'))
    expect(d.drawerWidth.value).toBe(900)
  })
})
