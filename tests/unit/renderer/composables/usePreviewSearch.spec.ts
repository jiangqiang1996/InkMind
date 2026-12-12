// @vitest-environment jsdom
/**
 * Markdown 预览查找 composable 单测（src/renderer/composables/usePreviewSearch.ts）。
 *
 * 用真实 Vue 应用挂载 composable（不依赖 @vue/test-utils）：验证打开/计数/导航/选项/
 * 内容变更重算/关闭清理，以及 CSS Custom Highlight API 存在与缺失两条路径。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { C } from '@shared/app-config'
import { usePreviewSearch } from '@renderer/composables/usePreviewSearch'
import { dispatchEscape } from '@renderer/utils/escape-layers'

let app: App | null = null
let api: ReturnType<typeof usePreviewSearch>
let preview: HTMLElement
let input: HTMLInputElement
let rendered: ReturnType<typeof ref<string>>
let root: HTMLElement

function mountComposable(): void {
  preview = document.createElement('article')
  preview.className = 'markdown-preview'
  preview.innerHTML = '<p>墨灵与玄灵</p><p>墨灵再现</p><p>Ink ink</p>'
  document.body.appendChild(preview)
  input = document.createElement('input')
  document.body.appendChild(input)
  rendered = ref(preview.innerHTML)
  const previewRef = ref<HTMLElement | null>(preview)
  const inputRef = ref<HTMLInputElement | null>(input)
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp({
    setup() {
      api = usePreviewSearch(previewRef, rendered, inputRef)
      return () => null
    },
  })
  app.mount(root)
}

beforeEach(() => {
  mountComposable()
})

afterEach(() => {
  app?.unmount()
  app = null
  document.body.innerHTML = ''
  delete (globalThis as { CSS?: unknown }).CSS
  delete (globalThis as { Highlight?: unknown }).Highlight
  vi.restoreAllMocks()
})

describe('usePreviewSearch', () => {
  it('打开后预填查询、统计命中并循环导航', async () => {
    api.openSearch('墨灵')
    await nextTick()
    expect(api.open.value).toBe(true)
    expect(api.query.value).toBe('墨灵')
    expect(api.total.value).toBe(2)
    expect(api.current.value).toBe(1)
    expect(api.countLabel.value).toBe('1/2')

    api.move(1)
    expect(api.current.value).toBe(2)
    api.move(1)
    expect(api.current.value).toBe(1)
    api.move(-1)
    expect(api.current.value).toBe(2)

    api.close()
    expect(api.open.value).toBe(false)
    expect(api.total.value).toBe(0)
    expect(api.countLabel.value).toBe('')
    // 关闭后导航/选项刷新均为无操作（open=false 早退）
    api.move(1)
    api.toggleOption('caseSensitive')
  })

  it('Escape 层：面板打开时消费并关闭，关闭后让位', async () => {
    api.openSearch('墨灵')
    await nextTick()
    const event = { key: 'Escape', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() }
    expect(dispatchEscape(event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(api.open.value).toBe(false)
    expect(dispatchEscape({ key: 'Escape', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() })).toBe(false)
  })

  it('选项切换重算命中；非法正则显示错误且不产生命中', async () => {
    api.openSearch('ink')
    await nextTick()
    expect(api.total.value).toBe(2)

    api.toggleOption('caseSensitive')
    expect(api.total.value).toBe(1)

    api.query.value = '('
    api.toggleOption('regex')
    expect(api.error.value).toContain('正则表达式无效')
    expect(api.total.value).toBe(0)
    expect(api.countLabel.value).toBe('')

    api.toggleOption('regex')
    expect(api.error.value).toBe('')
    expect(api.countLabel.value).toBe('无结果')
  })

  it('预览内容变化后按去抖窗口重算命中', async () => {
    api.openSearch('墨灵')
    await nextTick()
    expect(api.total.value).toBe(2)

    preview.innerHTML = '<p>墨灵 墨灵 墨灵</p>'
    rendered.value = preview.innerHTML
    await vi.waitFor(() => expect(api.total.value).toBe(3), {
      timeout: C().editor.refreshCountDebounceMs + 2000,
      interval: 25,
    })
    // 挂起去抖尚未触发时关闭：定时器被取消，不再刷新
    api.scheduleRefresh()
    api.close()
  })

  it('CSS Custom Highlight API 可用时写入/更新/清理高亮，并滚动到当前命中', async () => {
    const registry = new Map<string, unknown>()
    class FakeHighlight {
      constructor(readonly ranges: Range[]) {}
    }
    ;(globalThis as { CSS?: unknown }).CSS = {
      highlights: {
        set: (name: string, value: unknown) => registry.set(name, value),
        delete: (name: string) => registry.delete(name),
      },
    }
    ;(globalThis as { Highlight?: unknown }).Highlight = FakeHighlight

    const originalRangeRect = Range.prototype.getBoundingClientRect
    const originalRootRect = preview.getBoundingClientRect
    Range.prototype.getBoundingClientRect = () => ({
      top: 1000, bottom: 1020, height: 20, width: 10, left: 0, right: 10, x: 0, y: 1000,
      toJSON: () => ({}),
    }) as DOMRect
    preview.getBoundingClientRect = () => ({
      top: 0, bottom: 100, height: 100, width: 500, left: 0, right: 500, x: 0, y: 0,
      toJSON: () => ({}),
    }) as DOMRect
    Object.defineProperty(preview, 'clientHeight', { value: 100, configurable: true })
    preview.scrollTop = 0

    api.openSearch('墨灵')
    await nextTick()
    expect(registry.has('ink-preview-search')).toBe(true)
    expect(registry.has('ink-preview-search-current')).toBe(true)
    expect(preview.scrollTop).toBeGreaterThan(0)

    api.move(1)
    expect(registry.has('ink-preview-search-current')).toBe(true)
    api.close()
    expect(registry.size).toBe(0)

    // 无命中时 applyHighlights 走「清空全部高亮」分支
    api.openSearch('不存在')
    await nextTick()
    expect(registry.size).toBe(0)

    Range.prototype.getBoundingClientRect = originalRangeRect
    preview.getBoundingClientRect = originalRootRect
  })

  it('命中矩形为零（无布局）时不滚动，计数仍可用', async () => {
    const originalRangeRect = Range.prototype.getBoundingClientRect
    Range.prototype.getBoundingClientRect = () => ({
      top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0, x: 0, y: 0,
      toJSON: () => ({}),
    }) as DOMRect
    api.openSearch('墨灵')
    await nextTick()
    expect(api.total.value).toBe(2)
    expect(preview.scrollTop).toBe(0)
    Range.prototype.getBoundingClientRect = originalRangeRect
  })

  it('卸载后拒绝延迟刷新与再次打开（destroyed 守卫）', async () => {
    api.openSearch('墨灵')
    await nextTick()
    app?.unmount()
    app = null
    // 卸载后再次调用不抛错；nextTick 回调命中 destroyed 早退
    api.openSearch('墨灵')
    await nextTick()
  })
})
