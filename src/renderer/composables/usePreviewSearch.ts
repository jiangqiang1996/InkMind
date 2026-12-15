// Markdown 预览面查找状态（只读：只高亮与导航，不提供替换）。
//
// - 仅作用于渲染后的 .markdown-preview，不触碰 v-html 结构；
// - 高亮走 CSS Custom Highlight API（Chromium/Electron 内置），jsdom 等无该 API 时
//   面板计数/导航仍可用，只是没有可视高亮；
// - Esc 关闭走统一 Escape 仲裁层（registerEscapeLayer），不新增 document 级监听。
import { computed, nextTick, onUnmounted, reactive, ref, watch, type Ref } from 'vue'
import { C } from '@shared/app-config'
import type { SearchMatchOptions } from '@shared/types/search'
import { collectPreviewSearchRanges } from '../utils/preview-search'
import { registerEscapeLayer } from '../utils/escape-layers'
import { describeThrown } from '../utils/errors'

const HIGHLIGHT_ALL = 'ink-preview-search'
const HIGHLIGHT_CURRENT = 'ink-preview-search-current'

interface HighlightRegistryLike {
  set(name: string, highlight: unknown): void
  delete(name: string): void
}

type HighlightCtor = new (...ranges: Range[]) => unknown

/** CSS Custom Highlight API 的最小形状（不依赖 lib.dom 是否已声明）：不可用返回 null */
function highlightApi(): { registry: HighlightRegistryLike; create: HighlightCtor } | null {
  const css = typeof CSS === 'undefined'
    ? undefined
    : CSS as unknown as { highlights?: HighlightRegistryLike }
  const create = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight
  return css?.highlights && create ? { registry: css.highlights, create } : null
}

export function usePreviewSearch(
  previewRef: Ref<HTMLElement | null>,
  renderedMarkdown: Ref<string>,
  inputRef: Ref<HTMLInputElement | null>,
  hooks: { onClosed?: () => void } = {},
) {
  const open = ref(false)
  const query = ref('')
  const options = reactive<SearchMatchOptions>({ caseSensitive: false, wholeWord: false, regex: false })
  const total = ref(0)
  /** 1 基当前命中序号；0 = 无命中 */
  const current = ref(0)
  const capped = ref(false)
  const error = ref('')
  /** 命中区间按文档顺序；非响应式，随 refresh 整体替换 */
  let ranges: Range[] = []
  let currentIndex = -1
  let refreshTimer: number | null = null
  let destroyed = false

  const countLabel = computed(() => {
    if (!open.value || error.value || query.value.trim() === '') return ''
    if (total.value > 0) return `${current.value}/${total.value}${capped.value ? '+' : ''}`
    return '无结果'
  })

  function cancelScheduledRefresh(): void {
    if (refreshTimer !== null) {
      window.clearTimeout(refreshTimer)
      refreshTimer = null
    }
  }

  function clearHighlights(): void {
    const api = highlightApi()
    if (!api) return
    api.registry.delete(HIGHLIGHT_ALL)
    api.registry.delete(HIGHLIGHT_CURRENT)
  }

  function applyHighlights(): void {
    const api = highlightApi()
    if (!api) return
    if (ranges.length === 0) {
      clearHighlights()
      return
    }
    api.registry.set(HIGHLIGHT_ALL, new api.create(...ranges))
    api.registry.delete(HIGHLIGHT_CURRENT)
    const active = currentIndex >= 0 ? ranges[currentIndex] : undefined
    if (active) api.registry.set(HIGHLIGHT_CURRENT, new api.create(active))
  }

  function scrollToCurrent(): void {
    const root = previewRef.value
    const range = currentIndex >= 0 ? ranges[currentIndex] : undefined
    if (!root || !range) return
    // jsdom/无布局环境没有 Range.getBoundingClientRect：跳过滚动（高亮/计数不受影响）
    if (typeof range.getBoundingClientRect !== 'function') return
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return
    const rootRect = root.getBoundingClientRect()
    const top = rect.top - rootRect.top + root.scrollTop
    const bottom = top + rect.height
    if (top < root.scrollTop + 24 || bottom > root.scrollTop + root.clientHeight - 24) {
      root.scrollTop = Math.max(0, top - root.clientHeight / 2)
    }
  }

  function refresh(keepCurrent = false): void {
    cancelScheduledRefresh()
    const previousIndex = keepCurrent ? currentIndex : -1
    clearHighlights()
    total.value = 0
    current.value = 0
    capped.value = false
    error.value = ''
    ranges = []
    currentIndex = -1
    const root = previewRef.value
    const text = query.value.trim()
    if (!open.value || !root || !text) return
    try {
      const found = collectPreviewSearchRanges(root, query.value, options)
      ranges = found.ranges
      total.value = ranges.length
      capped.value = found.capped
      if (ranges.length > 0) {
        // 内容热刷新保留用户当前正在看的命中（按新命中数收敛）；查询/选项变化才回到第一处
        currentIndex = previousIndex >= 0 && previousIndex < ranges.length ? previousIndex : 0
        current.value = currentIndex + 1
      }
      applyHighlights()
      // 后台内容刷新不主动滚动：用户正在阅读的位置不因一次重渲染被拽走
      if (!keepCurrent) scrollToCurrent()
    } catch (cause) {
      error.value = describeThrown(cause, '查找表达式无效')
    }
  }

  function scheduleRefresh(keepCurrent = false): void {
    cancelScheduledRefresh()
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null
      if (!destroyed) refresh(keepCurrent)
    }, C().editor.refreshCountDebounceMs)
  }

  function openSearch(prefill = ''): void {
    open.value = true
    const selected = prefill.replace(/\s+/g, ' ').trim()
    if (selected) query.value = selected.slice(0, C().search.maxQueryLength)
    void nextTick(() => {
      if (destroyed) return
      inputRef.value?.focus()
      inputRef.value?.select()
      refresh()
    })
  }

  function close(): void {
    open.value = false
    cancelScheduledRefresh()
    clearHighlights()
    total.value = 0
    current.value = 0
    capped.value = false
    error.value = ''
    ranges = []
    currentIndex = -1
    // 关闭面板会移除正在聚焦的输入框：不把焦点还给预览面，后续键入会落到 body 上凭空丢失
    hooks.onClosed?.()
  }

  function move(delta: number): void {
    if (ranges.length === 0) return
    currentIndex = currentIndex < 0
      ? 0
      : (currentIndex + delta + ranges.length) % ranges.length
    current.value = currentIndex + 1
    applyHighlights()
    scrollToCurrent()
  }

  function toggleOption(key: keyof SearchMatchOptions): void {
    options[key] = !options[key]
    refresh()
  }

  // 预览内容随编辑/流式写入变化：面板打开时重算命中（去抖，避免每帧全文 DOM 扫描）
  watch(renderedMarkdown, () => {
    if (open.value) scheduleRefresh(true)
  })

  const unregisterEscape = registerEscapeLayer(() => {
    if (!open.value) return false
    close()
    return true
  })

  onUnmounted(() => {
    destroyed = true
    unregisterEscape()
    cancelScheduledRefresh()
    clearHighlights()
  })

  return {
    open,
    query,
    options,
    total,
    current,
    capped,
    error,
    countLabel,
    openSearch,
    close,
    refresh,
    scheduleRefresh,
    move,
    toggleOption,
  }
}
