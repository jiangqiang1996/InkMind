// @vitest-environment jsdom
/**
 * IDEA 式文件内查找/替换面板单测（src/renderer/components/canvas/search-panel.ts）
 *
 * jsdom 中以真实 CM6（EditorState/EditorView/@codemirror/search）挂载编辑器驱动面板，
 * 断言全部落在可观察结果：DOM 属性/类名/文本、CM6 状态层 SearchQuery、文档内容、
 * 共享历史链（useFindHistory/useReplaceHistory）。不触碰面板私有字段。
 *
 * 覆盖：openInkSearchPanel（首开/重开/focusReplace/选区预填/意图一次性）、
 * 构造器（uiState 持久恢复、状态层查询不回填、微任务对齐派发与 destroyed 守卫）、
 * DOM 构建（按钮/输入/历史下拉互斥与外点收起）、handleKeydown（IME/Esc 级联/
 * Alt+CWX/Enter 导航与替换）、dispatchQuery（非法正则红框保留旧查询/空查询/相等不重发）、
 * refreshCount（无结果/n/N/上限+/prebuilt 复用/构建失败静默）、去抖（真实定时器+轮询）、
 * syncReadOnly 与 mount/update/destroy 生命周期。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  search,
  openSearchPanel,
  closeSearchPanel,
  getSearchQuery,
  setSearchQuery,
  SearchQuery,
} from '@codemirror/search'
import { C } from '@shared/app-config'
import { buildSearchSource, countMatches } from '@shared/search-regex'
import { MATCH_OPTION_DEFS } from '@renderer/utils/search-options'
import { useFindHistory, useReplaceHistory } from '@renderer/composables/useSearchHistory'
import { createInkSearchPanel, openInkSearchPanel } from '@renderer/components/canvas/search-panel'

// jsdom 缺失的测量 API 最小 stub：CM6 measureTextSize 经 Range.getClientRects 取字形尺寸，
// jsdom 未实现该方法会在 rAF 测量回调里抛错；补空矩形列表即可（不影响被测行为）
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) }) as DOMRect
}

// ── 基础设施 ──

const live: EditorView[] = []

/** 建真实编辑器并挂载到 document.body；ink:false 时用 CM6 默认面板（不接自定义面板） */
function makeView(doc: string, extra: Extension[] = [], opts: { ink?: boolean } = {}): EditorView {
  const searchExt = opts.ink === false
    ? search()
    : search({ top: true, createPanel: createInkSearchPanel })
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [searchExt, ...extra] }),
    parent: document.body,
  })
  live.push(view)
  return view
}

function resetHistory(): void {
  localStorage.clear()
  // useSearchHistory 为模块级共享实例：直接清空 entries，保证用例间历史链隔离
  useFindHistory().entries.value = []
  useReplaceHistory().entries.value = []
}

beforeEach(resetHistory)

afterEach(() => {
  while (live.length) {
    const view = live.pop()!
    view.destroy()
    view.dom.remove()
  }
  document.body.innerHTML = ''
  resetHistory()
})

// ── DOM 定位辅助（全部走面板公开类名/属性契约） ──

const dom = (view: EditorView): HTMLElement => view.dom.querySelector<HTMLElement>('.ink-search-panel')!
const findInputOf = (view: EditorView): HTMLInputElement => dom(view).querySelector<HTMLInputElement>('input[main-field]')!
const replaceRowOf = (view: EditorView): HTMLElement => dom(view).querySelector<HTMLElement>('.isp-replace-row')!
const replaceInputOf = (view: EditorView): HTMLInputElement => dom(view).querySelector<HTMLInputElement>('.isp-replace-row .isp-input')!
const countOf = (view: EditorView): HTMLElement => dom(view).querySelector<HTMLElement>('.isp-count')!
const errorOf = (view: EditorView): HTMLElement => dom(view).querySelector<HTMLElement>('.isp-error')!
const panelGone = (view: EditorView): boolean => view.dom.querySelector('.ink-search-panel') === null

function toggleByKey(view: EditorView, key: 'caseSensitive' | 'wholeWord' | 'regex'): HTMLElement {
  const index = MATCH_OPTION_DEFS.findIndex(def => def.key === key)
  return dom(view).querySelectorAll<HTMLElement>('.isp-toggle')[index]!
}

function btnByLabel(view: EditorView, label: string): HTMLElement {
  const found = [...dom(view).querySelectorAll<HTMLElement>('button')].find(btn => btn.textContent === label)
  if (!found) throw new Error(`按钮不存在: ${label}`)
  return found
}

const historyBtnsOf = (view: EditorView): NodeListOf<HTMLElement> => dom(view).querySelectorAll<HTMLElement>('.isp-history-btn')
const historyListsOf = (view: EditorView): NodeListOf<HTMLElement> => dom(view).querySelectorAll<HTMLElement>('.isp-history-list')

/** 查询动作按钮组（上一处/下一处/替换/全部替换）：查询有效性门统一控制其 disabled */
function actionButtonsOf(view: EditorView): HTMLButtonElement[] {
  return ['↑', '↓', '替换', '全部替换'].map(label => btnByLabel(view, label) as HTMLButtonElement)
}

// ── 交互辅助 ──

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function pressKey(el: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  el.dispatchEvent(event)
  return event
}

function pointerDownOn(el: Element): void {
  el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
}

/** 构造器里的 queueMicrotask 对齐派发：一个微任务 tick 即可落地 */
const flushMicrotasks = (): Promise<void> => Promise.resolve()

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** 打开面板并等待构造期微任务派发完成（不传参路径覆盖 focusReplace 默认值） */
async function openPanel(view: EditorView, ...args: [] | [focusReplace: boolean]): Promise<void> {
  openInkSearchPanel(view, ...args)
  await flushMicrotasks()
}

/** 去抖窗口取自常量 C()（禁止硬编码毫秒数）：轮询等待计数标签落地 */
async function waitForCount(view: EditorView, text: string): Promise<void> {
  await vi.waitFor(
    () => expect(countOf(view).textContent).toBe(text),
    { timeout: C().editor.refreshCountDebounceMs + 3000, interval: 25 },
  )
}

/** 期望的正则源串（与面板同一构建器，避免手写字面量） */
const sourceOf = (query: string, opts: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean } = {}): string =>
  buildSearchSource(query, opts)

// ── openInkSearchPanel ──

describe('openInkSearchPanel', () => {
  it('首开无选区：面板出现、查找框聚焦、计数为空，微任务把状态层查询对齐为包装源', async () => {
    const view = makeView('hello world')
    openInkSearchPanel(view)
    expect(dom(view)).not.toBeNull()
    // 面板置顶：CM6 top panel 容器内的自定义面板（底部容器不再承载内部查找）
    expect(view.dom.querySelector('.cm-panels-top .ink-search-panel')).not.toBeNull()
    expect(document.activeElement).toBe(findInputOf(view))
    expect(findInputOf(view).value).toBe('')
    expect(countOf(view).textContent).toBe('')
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(errorOf(view).hidden).toBe(true)
    await flushMicrotasks()
    expect(getSearchQuery(view.state).regexp).toBe(true)
    expect(getSearchQuery(view.state).search).toBe('')
  })

  it('首开有选区：预填查找框并全选，状态层查询为包装源', async () => {
    const view = makeView('hello world')
    view.dispatch({ selection: { anchor: 6, head: 11 } })
    openInkSearchPanel(view)
    const input = findInputOf(view)
    expect(input.value).toBe('world')
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(5)
    expect(countOf(view).textContent).toBe('1/1')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('world'))
  })

  it('首开 focusReplace：替换行展开且焦点落在替换框', async () => {
    const view = makeView('hello world')
    await openPanel(view, true)
    expect(replaceRowOf(view).hidden).toBe(false)
    expect(document.activeElement).toBe(replaceInputOf(view))
  })

  it('面板已开时重开：控制器直接驱动选区预填、展开替换行与聚焦', async () => {
    const view = makeView('alpha beta gamma')
    await openPanel(view)
    expect(findInputOf(view).value).toBe('')

    view.dispatch({ selection: { anchor: 6, head: 10 } })
    openInkSearchPanel(view)
    const input = findInputOf(view)
    expect(input.value).toBe('beta')
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(4)
    expect(document.activeElement).toBe(input)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('beta'))

    openInkSearchPanel(view, true)
    expect(replaceRowOf(view).hidden).toBe(false)
    expect(document.activeElement).toBe(replaceInputOf(view))

    // 替换行已展开时再开：showReplaceRow 无操作，行保持展开
    openInkSearchPanel(view, true)
    expect(replaceRowOf(view).hidden).toBe(false)
  })

  it('重开意图一次性：focusReplace 意图被消费清除，面板重建后不复活', async () => {
    const readOnlyComp = new Compartment()
    const view = makeView('foo bar', [readOnlyComp.of(EditorState.readOnly.of(true))])
    await openPanel(view)
    expect(replaceRowOf(view).hidden).toBe(true)

    // readOnly 下重开带 focusReplace：showReplaceRow 被抑制，意图仍被立即清除
    openInkSearchPanel(view, true)
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(document.activeElement).toBe(findInputOf(view))

    // 模拟主题切换重建：关闭后以 CM6 命令重开（无意图，构造器 fresh=false）
    closeSearchPanel(view)
    expect(panelGone(view)).toBe(true)
    openSearchPanel(view)
    await flushMicrotasks()

    // 恢复可编辑：若意图滞留，替换行会在此复活展开；实际应保持收起
    view.dispatch({ effects: readOnlyComp.reconfigure(EditorState.readOnly.of(false)) })
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(btnByLabel(view, '⇄').hidden).toBe(false)
  })

  it('未接入自定义面板的编辑器：安全返回，打开的是 CM6 默认查找面板', () => {
    const view = makeView('some text', [], { ink: false })
    openInkSearchPanel(view)
    expect(view.dom.querySelector('.ink-search-panel')).toBeNull()
    expect(view.dom.querySelector('.cm-panel')).not.toBeNull()
    openInkSearchPanel(view, true)
    expect(view.dom.querySelector('.ink-search-panel')).toBeNull()
  })
})

// ── 构造器与生命周期 ──

describe('面板构造与生命周期', () => {
  it('首开时状态层已有查询：不回填（ui.search 才是真源），微任务把状态层对齐为空查询', async () => {
    const view = makeView('preset text here')
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'preset' })) })
    openInkSearchPanel(view)
    // 状态层查询恒为 buildSearchSource 转换后的正则源串：回填会污染输入框展示并二次转义，
    // 首开且 ui.search 为空时输入框保持空（外部 setSearchQuery 预置不构成 UI 真源）
    expect(findInputOf(view).value).toBe('')
    expect(getSearchQuery(view.state).regexp).toBe(false) // 微任务尚未运行
    await flushMicrotasks()
    const query = getSearchQuery(view.state)
    expect(query.regexp).toBe(true)
    expect(query.search).toBe('') // 以原始文本（空）重建同源串对齐
    expect(countOf(view).textContent).toBe('')
  })

  it('createInkSearchPanel 直建面板：微任务前 destroy 则不再派发查询', async () => {
    const view = makeView('preset text')
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'preset' })) })
    const panel = createInkSearchPanel(view)
    expect(panel.dom.querySelector<HTMLInputElement>('input[main-field]')!.value).toBe('')
    panel.destroy!()
    await flushMicrotasks()
    expect(getSearchQuery(view.state).regexp).toBe(false)
  })

  it('面板关闭后重开：查找/替换文本、选项开关与替换行可见性全部恢复', async () => {
    const view = makeView('doc text')
    await openPanel(view)
    typeInto(findInputOf(view), 'abc')
    click(toggleByKey(view, 'caseSensitive'))
    click(btnByLabel(view, '⇄'))
    typeInto(replaceInputOf(view), 'xyz')
    click(btnByLabel(view, '✕'))
    expect(panelGone(view)).toBe(true)

    await openPanel(view)
    expect(findInputOf(view).value).toBe('abc')
    expect(replaceInputOf(view).value).toBe('xyz')
    expect(replaceRowOf(view).hidden).toBe(false)
    const caseBtn = toggleByKey(view, 'caseSensitive')
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true')
    expect(caseBtn.classList.contains('is-active')).toBe(true)
    expect(getSearchQuery(view.state).caseSensitive).toBe(true)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('abc', { caseSensitive: true }))
  })

  it('✕ 按钮关闭面板', async () => {
    const view = makeView('text')
    await openPanel(view)
    click(btnByLabel(view, '✕'))
    expect(panelGone(view)).toBe(true)
  })

  it('关闭面板清理未到期的去抖定时器', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    view.dispatch({ changes: { from: 7, insert: ' foo' } }) // 挂起去抖定时器
    pressKey(findInputOf(view), { key: 'Escape' })
    expect(panelGone(view)).toBe(true)
    await sleep(C().editor.refreshCountDebounceMs + 150)
    expect(panelGone(view)).toBe(true)
  })
})

// ── 选项切换与替换行 ──

describe('选项切换与替换行', () => {
  it('点击 Aa/W/.* 按钮：aria-pressed 与 is-active 同步，状态层查询源随选项重建', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo'))

    const caseBtn = toggleByKey(view, 'caseSensitive')
    click(caseBtn)
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true')
    expect(caseBtn.classList.contains('is-active')).toBe(true)
    expect(getSearchQuery(view.state).caseSensitive).toBe(true)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo', { caseSensitive: true }))
    click(caseBtn)
    expect(caseBtn.getAttribute('aria-pressed')).toBe('false')
    expect(caseBtn.classList.contains('is-active')).toBe(false)
    expect(getSearchQuery(view.state).caseSensitive).toBe(false)

    const wordBtn = toggleByKey(view, 'wholeWord')
    click(wordBtn)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo', { wholeWord: true }))

    const regexBtn = toggleByKey(view, 'regex')
    click(regexBtn)
    typeInto(findInputOf(view), 'f.o')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('f.o', { wholeWord: true, regex: true }))
  })

  it('⇄ 展开替换行时聚焦替换框，再点收起', async () => {
    const view = makeView('text')
    await openPanel(view)
    expect(replaceRowOf(view).hidden).toBe(true)
    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(false)
    expect(document.activeElement).toBe(replaceInputOf(view))
    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(true)
  })

  it('readOnly 编辑器：替换行与展开钮隐藏，点击与 focusReplace 意图均被抑制，查找保持可用', async () => {
    const view = makeView('foo bar foo', [EditorState.readOnly.of(true)])
    await openPanel(view)
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(btnByLabel(view, '⇄').hidden).toBe(true)

    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(true)

    openInkSearchPanel(view, true)
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(document.activeElement).toBe(findInputOf(view))

    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')
  })

  it('readOnly 动态切换：update 同步替换行与展开钮可见性；readOnly 下已展开的行仍可收起', async () => {
    const readOnlyComp = new Compartment()
    const view = makeView('text', [readOnlyComp.of(EditorState.readOnly.of(false))])
    await openPanel(view)
    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(false)

    view.dispatch({ effects: readOnlyComp.reconfigure(EditorState.readOnly.of(true)) })
    expect(replaceRowOf(view).hidden).toBe(true)
    expect(btnByLabel(view, '⇄').hidden).toBe(true)

    // readOnly 且行已展开（ui 状态仍为展开）：允许收起
    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(true)

    view.dispatch({ effects: readOnlyComp.reconfigure(EditorState.readOnly.of(false)) })
    expect(replaceRowOf(view).hidden).toBe(true) // ui 状态已收起
    expect(btnByLabel(view, '⇄').hidden).toBe(false)

    click(btnByLabel(view, '⇄'))
    expect(replaceRowOf(view).hidden).toBe(false)
    expect(document.activeElement).toBe(replaceInputOf(view))
  })
})

// ── 键盘 ──

describe('handleKeydown', () => {
  it('IME 组合期：Enter/Esc 均不生效', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')

    const enter = pressKey(findInputOf(view), { key: 'Enter', isComposing: true })
    expect(enter.defaultPrevented).toBe(false)
    expect(countOf(view).textContent).toBe('1/2')

    const esc = pressKey(findInputOf(view), { key: 'Escape', isComposing: true })
    expect(esc.defaultPrevented).toBe(false)
    expect(panelGone(view)).toBe(false)
    expect(countOf(view).textContent).toBe('1/2')
  })
  it('Esc 级联：先收历史下拉，再关面板', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    pressKey(findInputOf(view), { key: 'Enter' }) // 记录一条历史
    click(historyBtnsOf(view)[0]!)
    expect(historyListsOf(view)[0]!.hidden).toBe(false)

    const first = pressKey(findInputOf(view), { key: 'Escape' })
    expect(first.defaultPrevented).toBe(true)
    expect(historyListsOf(view)[0]!.hidden).toBe(true)
    expect(panelGone(view)).toBe(false)

    const second = pressKey(findInputOf(view), { key: 'Escape' })
    expect(second.defaultPrevented).toBe(true)
    expect(panelGone(view)).toBe(true)
  })

  it('Alt+C/W/X 切换匹配选项；Alt+其他键、Alt+Ctrl+C 与普通按键不触发', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo'))

    const evC = pressKey(findInputOf(view), { key: 'c', altKey: true })
    expect(evC.defaultPrevented).toBe(true)
    expect(toggleByKey(view, 'caseSensitive').getAttribute('aria-pressed')).toBe('true')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo', { caseSensitive: true }))

    const evC2 = pressKey(findInputOf(view), { key: 'c', altKey: true })
    expect(evC2.defaultPrevented).toBe(true)
    expect(toggleByKey(view, 'caseSensitive').getAttribute('aria-pressed')).toBe('false')

    const evW = pressKey(findInputOf(view), { key: 'w', altKey: true })
    expect(evW.defaultPrevented).toBe(true)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo', { wholeWord: true }))

    const evX = pressKey(findInputOf(view), { key: 'x', altKey: true })
    expect(evX.defaultPrevented).toBe(true)
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo', { wholeWord: true, regex: true }))

    const before = getSearchQuery(view.state)
    const evQ = pressKey(findInputOf(view), { key: 'q', altKey: true })
    expect(evQ.defaultPrevented).toBe(false)
    const evCtrl = pressKey(findInputOf(view), { key: 'c', altKey: true, ctrlKey: true })
    expect(evCtrl.defaultPrevented).toBe(false)
    const evMeta = pressKey(findInputOf(view), { key: 'c', altKey: true, metaKey: true })
    expect(evMeta.defaultPrevented).toBe(false)
    const evPlain = pressKey(findInputOf(view), { key: 'k' })
    expect(evPlain.defaultPrevented).toBe(false)
    expect(getSearchQuery(view.state)).toBe(before)
    expect(toggleByKey(view, 'caseSensitive').getAttribute('aria-pressed')).toBe('false')
  })

  it('Enter/Shift+Enter 与 ↓/↑ 按钮：导航命中、更新 n/N 并记录查找历史', async () => {
    const view = makeView('hello world foo foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('0/2')

    const enter = pressKey(findInputOf(view), { key: 'Enter' })
    expect(enter.defaultPrevented).toBe(true)
    expect(view.state.selection.main.from).toBe(12)
    expect(view.state.selection.main.to).toBe(15)
    expect(countOf(view).textContent).toBe('1/2')

    pressKey(findInputOf(view), { key: 'Enter' })
    expect(countOf(view).textContent).toBe('2/2')
    pressKey(findInputOf(view), { key: 'Enter', shiftKey: true })
    expect(countOf(view).textContent).toBe('1/2')

    click(btnByLabel(view, '↓'))
    expect(countOf(view).textContent).toBe('2/2')
    click(btnByLabel(view, '↑'))
    expect(countOf(view).textContent).toBe('1/2')

    expect(useFindHistory().entries.value).toContain('foo')
  })

  it('面板按钮上的 Enter 放行浏览器默认激活行为（不 preventDefault、不触发查找导航）', async () => {
    const view = makeView('hello world foo foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    const selectionBefore = view.state.selection.main.from

    const enter = pressKey(btnByLabel(view, '↓'), { key: 'Enter' })

    // 只有查找/替换输入框内的 Enter 才被面板接管；按钮上放行默认激活（键盘可触发按钮）
    expect(enter.defaultPrevented).toBe(false)
    expect(view.state.selection.main.from).toBe(selectionBefore)
  })
})

// ── 历史下拉 ──

describe('历史下拉', () => {
  it('打开列出历史项，点击项回填输入并派发查询、收起并聚焦', async () => {
    const view = makeView('foo bar baz')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    pressKey(findInputOf(view), { key: 'Enter' })
    typeInto(findInputOf(view), 'bar')
    pressKey(findInputOf(view), { key: 'Enter' })
    expect(useFindHistory().entries.value).toEqual(['bar', 'foo'])

    const [findBtn] = historyBtnsOf(view)
    const [findList] = historyListsOf(view)
    expect(findList!.hidden).toBe(true)
    click(findBtn!)
    expect(findList!.hidden).toBe(false)
    expect([...findList!.querySelectorAll('.isp-history-item')].map(el => el.textContent)).toEqual(['bar', 'foo'])

    click(findList!.querySelectorAll<HTMLElement>('.isp-history-item')[1]!)
    expect(findInputOf(view).value).toBe('foo')
    expect(getSearchQuery(view.state).search).toBe(sourceOf('foo'))
    expect(findList!.hidden).toBe(true)
    expect(document.activeElement).toBe(findInputOf(view))
  })

  it('查找/替换下拉互斥开合，同钮再点收起', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    pressKey(findInputOf(view), { key: 'Enter' })

    const [findBtn, replaceBtn] = historyBtnsOf(view)
    const [findList, replaceList] = historyListsOf(view)
    click(findBtn!)
    expect(findList!.hidden).toBe(false)

    // 打开替换下拉：查找下拉被互斥收起（替换历史为空 → 列表无项）
    click(replaceBtn!)
    expect(findList!.hidden).toBe(true)
    expect(replaceList!.hidden).toBe(false)
    expect(replaceList!.querySelectorAll('.isp-history-item').length).toBe(0)

    // 同钮再点：wasOpen 收起
    click(replaceBtn!)
    expect(replaceList!.hidden).toBe(true)
  })

  it('外点收起：字段外 pointerdown 收下拉，字段内与无下拉时不动作', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    pressKey(findInputOf(view), { key: 'Enter' })
    const [findBtn] = historyBtnsOf(view)
    const [findList] = historyListsOf(view)

    // 无展开下拉时外点：安全无操作
    pointerDownOn(document.body)

    click(findBtn!)
    expect(findList!.hidden).toBe(false)
    pointerDownOn(findInputOf(view)) // 字段内：不误收
    expect(findList!.hidden).toBe(false)
    pointerDownOn(document.body) // 字段外：收起
    expect(findList!.hidden).toBe(true)
  })
})

// ── 查询派发 ──

describe('dispatchQuery', () => {
  it('非法正则：红框+中文错误文案+计数清空，CM6 查询清空且全部动作禁用；恢复合法后复原', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')
    click(toggleByKey(view, 'regex'))

    typeInto(findInputOf(view), '((')
    expect(findInputOf(view).classList.contains('is-invalid')).toBe(true)
    expect(errorOf(view).hidden).toBe(false)
    expect(errorOf(view).textContent).toContain('正则表达式无效')
    expect(countOf(view).textContent).toBe('')
    // 失效期清空 CM6 状态层查询：全局 F3/快捷键不得继续消费上一次合法查询
    expect(getSearchQuery(view.state).search).toBe('')
    // 动作锁定：上一处/下一处/替换/全部替换全部禁用
    for (const button of actionButtonsOf(view)) expect(button.disabled).toBe(true)

    // 显式导航：非法期被动作门拒绝，不派发 CM6 导航、不重建计数、不抛出
    const enter = pressKey(findInputOf(view), { key: 'Enter' })
    expect(enter.defaultPrevented).toBe(true)
    expect(countOf(view).textContent).toBe('')
    expect(getSearchQuery(view.state).search).toBe('')

    typeInto(findInputOf(view), 'fo+')
    expect(findInputOf(view).classList.contains('is-invalid')).toBe(false)
    expect(errorOf(view).hidden).toBe(true)
    expect(getSearchQuery(view.state).search).toBe('fo+')
    expect(countOf(view).textContent).toBe('1/2')
    for (const button of actionButtonsOf(view)) expect(button.disabled).toBe(false)
  })

  it('空查询：状态层 search 置空且计数清空', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/1')
    typeInto(findInputOf(view), '')
    expect(getSearchQuery(view.state).search).toBe('')
    expect(countOf(view).textContent).toBe('')
  })

  it('查询相等不重复派发：状态层 spec 引用保持不变', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    const spec = getSearchQuery(view.state)
    typeInto(findInputOf(view), 'foo')
    expect(getSearchQuery(view.state)).toBe(spec)
    typeInto(findInputOf(view), 'fooo')
    expect(getSearchQuery(view.state)).not.toBe(spec)
  })
})

// ── 计数与去抖 ──

describe('refreshCount 与去抖', () => {
  it('无结果显示「无结果」，命中显示 n/N', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'zzz')
    expect(countOf(view).textContent).toBe('无结果')
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')
  })

  it('命中数达扫描上限时显示「总数+」', async () => {
    // 上限取自共享构建器 countMatches（默认 cap）：文档命中数刻意超出上限
    const content = 'a'.repeat(10_005)
    const { total, current, capped } = countMatches(content, /a/g, 0)
    expect(capped).toBe(true)
    const view = makeView(content)
    await openPanel(view)
    typeInto(findInputOf(view), 'a')
    expect(countOf(view).textContent).toBe(`${current}/${total}+`)
  })

  it('文档变更经去抖窗口刷新计数：同步不动，连续变更重排定时器', async () => {
    const view = makeView('foo bar')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/1')

    view.dispatch({ changes: { from: 7, insert: ' foo' } })
    expect(countOf(view).textContent).toBe('1/1') // 去抖窗口内保持旧值
    view.dispatch({ changes: { from: 11, insert: ' foo' } }) // 第二次调度：清除并重排
    expect(countOf(view).textContent).toBe('1/1')

    await waitForCount(view, '1/3')
  })

  it('选区移动同样经去抖刷新当前命中序号', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')

    view.dispatch({ selection: { anchor: 9 } })
    expect(countOf(view).textContent).toBe('1/2') // 同步不动
    await waitForCount(view, '2/2')
  })

  it('显式导航立即刷新并清除挂起的去抖定时器', async () => {
    const view = makeView('foo bar foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    expect(countOf(view).textContent).toBe('1/2')

    view.dispatch({ changes: { from: 11, insert: ' foo' } }) // 挂起去抖
    click(btnByLabel(view, '↓')) // findNext + 立即 refreshCount（清定时器）
    expect(countOf(view).textContent).toBe('1/3')

    await sleep(C().editor.refreshCountDebounceMs + 150)
    expect(countOf(view).textContent).toBe('1/3') // 无二次刷新
  })
})

// ── 替换流程 ──

describe('替换', () => {
  it('替换框内 Enter：替换当前命中并记录替换历史', async () => {
    const view = makeView('foo foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    click(btnByLabel(view, '⇄'))
    typeInto(replaceInputOf(view), 'bar')
    expect(getSearchQuery(view.state).replace).toBe('bar')

    click(btnByLabel(view, '↓')) // 选中第一处命中
    const ev = pressKey(replaceInputOf(view), { key: 'Enter' })
    expect(ev.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('bar foo')
    expect(countOf(view).textContent).toBe('1/1')
    expect(useReplaceHistory().entries.value).toContain('bar')
  })

  it('「替换」按钮替换当前命中，「全部替换」清空剩余命中', async () => {
    const view = makeView('foo foo foo')
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    click(btnByLabel(view, '⇄'))
    typeInto(replaceInputOf(view), 'bar')

    click(btnByLabel(view, '↓')) // 先选中第一处命中（replaceNext 只替换选中的命中）
    click(btnByLabel(view, '替换'))
    expect(view.state.doc.toString()).toBe('bar foo foo')
    click(btnByLabel(view, '全部替换'))
    expect(view.state.doc.toString()).toBe('bar bar bar')
    expect(countOf(view).textContent).toBe('无结果')
    expect(useReplaceHistory().entries.value).toContain('bar')
  })

  it('readOnly 下替换框内 Enter：不替换文档且不记录替换历史（与替换按钮路径同守卫）', async () => {
    const view = makeView('foo foo', [EditorState.readOnly.of(true)])
    await openPanel(view)
    typeInto(findInputOf(view), 'foo')
    // readOnly 下替换行隐藏但 DOM 仍存在：直接对替换输入框派发 Enter 走 handleKeydown 分支
    typeInto(replaceInputOf(view), 'bar')
    const ev = pressKey(replaceInputOf(view), { key: 'Enter' })
    expect(ev.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('foo foo')
    expect(useReplaceHistory().entries.value).not.toContain('bar')
  })
})
