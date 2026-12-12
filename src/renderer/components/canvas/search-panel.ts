// IDEA 式文件内查找/替换面板（CM6 search({ createPanel }) 自定义面板）
//
// 与 CM6 默认面板的差异（对齐 IDEA 内联搜索条）：
// - n/N 命中计数（当前命中序号随 Next/Prev/选区更新）
// - 打开时以编辑器选区预填查找框（全选输入框文本）
// - 查找/替换历史下拉（localStorage 持久化，useSearchHistory）
// - Alt+C/W/X 切换大小写/整词/正则；Enter/Shift+Enter 下/上一处；Esc 关闭
// - 非法正则：输入框红框 + 中文错误文案；清空 CM6 查询并锁定全部查找/替换动作
// - 整词以 Unicode 环视包装（shared/search-regex），CJK 整词成立；
//   派发给 CM6 的 SearchQuery 恒为 regexp:true + search=buildSearchSource(...)，
//   wholeWord:false（环视已包装）、caseSensitive 透传（CM6 据此加 i flag），
//   与主进程全局搜索 buildSearchRegExp 同一语义源
import type { EditorView, Panel, ViewUpdate } from '@codemirror/view'
import {
  SearchQuery,
  getSearchQuery,
  setSearchQuery,
  findNext,
  findPrevious,
  replaceNext,
  replaceAll,
  closeSearchPanel,
  openSearchPanel,
} from '@codemirror/search'
import { buildSearchSource, buildSearchRegExp, countMatches } from '@shared/search-regex'
import { useFindHistory, useReplaceHistory, type SearchHistory } from '../../composables/useSearchHistory'
import { isImeComposing } from '../../utils/ime'
import { describeThrown } from '../../utils/errors'
import { MATCH_OPTION_DEFS, matchOptionForAltKey } from '../../utils/search-options'
import { C } from '@shared/app-config'

interface PanelUiState {
  search: string
  replace: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  replaceRowVisible: boolean
}

type QueryState =
  | { valid: true; regexp: RegExp }
  | { valid: false; error: string }

// 面板 UI 状态跨开合持久（WeakMap 键为 view，随编辑器销毁自动回收）：
// 重新打开面板时恢复用户上次的开关组合与替换串
const uiStates = new WeakMap<EditorView, PanelUiState>()
// openInkSearchPanel 的本次打开意图（面板构造时消费；消费后立即删除——
// 意图是一次性的，滞留会在主题切换重建面板时复活陈旧 focusReplace 覆盖持久化 uiState）
const openIntents = new WeakMap<EditorView, { focusReplace: boolean }>()
// mount 后的活动面板控制器：openInkSearchPanel 在面板已开时直接驱动
const controllers = new WeakMap<EditorView, InkSearchPanel>()

function defaultUiState(): PanelUiState {
  return { search: '', replace: '', caseSensitive: false, wholeWord: false, regex: false, replaceRowVisible: false }
}

/**
 * 打开文件内搜索面板（IDEA Ctrl+F / Ctrl+R 语义）。
 * - 编辑器有非空选区 → 预填查找框并全选（IDEA 行为）
 * - focusReplace → 展开替换行并把焦点落到替换输入框
 */
export function openInkSearchPanel(view: EditorView, focusReplace = false): void {
  openIntents.set(view, { focusReplace })
  openSearchPanel(view)
  const controller = controllers.get(view)
  if (!controller) return
  // 面板已开：本次打开未经重建路径，意图不会被构造器消费——
  // 立即清除滞留意图，防止主题切换重建面板时复活陈旧 focusReplace 覆盖持久化 uiState
  openIntents.delete(view)
  if (focusReplace) controller.showReplaceRow()
  const { from, to } = view.state.selection.main
  if (from !== to) controller.setSearchFromSelection(view.state.sliceDoc(from, to))
  controller.focus(focusReplace)
}

class InkSearchPanel implements Panel {
  readonly dom: HTMLElement
  /** CM6 按 Panel.top 选择 .cm-panels-top/.cm-panels-bottom；自定义面板必须自带该 getter，
   *  否则 search({ top: true }) 只对内置 SearchPanel 生效，自定义面板仍落底部 */
  readonly top = true
  private view: EditorView
  private ui: PanelUiState
  private findInput!: HTMLInputElement
  private replaceInput!: HTMLInputElement
  private replaceRow!: HTMLElement
  private replaceToggleBtn!: HTMLElement
  private previousButton!: HTMLButtonElement
  private nextButton!: HTMLButtonElement
  private replaceButton!: HTMLButtonElement
  private replaceAllButton!: HTMLButtonElement
  private countLabel!: HTMLElement
  private errorLabel!: HTMLElement
  private toggles = new Map<string, HTMLElement>()
  /** 当前输入查询的唯一有效性状态：合法值携带已编译正则供计数复用；非法值持有展示错误。
   *  失效入口会清空 CM6 状态层查询，所有面板动作与计数刷新均只认此状态。 */
  private queryState: QueryState = { valid: false, error: '' }
  private findHistory = useFindHistory()
  private replaceHistory = useReplaceHistory()
  /** destroy 后拒绝延迟派发：面板可能在微任务到期前已被关闭重建 */
  private destroyed = false
  /** refreshCount 去抖定时器：面板打开期间 update()（按键/光标移动）高频触发，
   *  doc.toString() 全文扫描必须合并（约 120ms）；destroy 时清理 */
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  /** 当前展开的历史下拉（查找/替换互斥，同一时刻至多一个）：Esc 级联与外点收起都只针对它 */
  private openHistoryList: HTMLElement | null = null
  /** 展开中的历史下拉归属（record 后按同一 render 重建列表，保证展开期间条目序实时刷新） */
  private openHistoryEntry: { history: SearchHistory; render: () => void } | null = null

  constructor(view: EditorView) {
    this.view = view
    this.ui = uiStates.get(view) ?? defaultUiState()
    uiStates.set(view, this.ui)
    const intent = openIntents.get(view)
    openIntents.delete(view)
    if (intent?.focusReplace) this.ui.replaceRowVisible = true

    this.dom = this.buildDom()
    this.syncReadOnly()

    // uiStates（WeakMap）跨面板重建持久保存用户原始输入 ui.search，即查询文本唯一真源；
    // 状态层 getSearchQuery(view.state).search 恒为 buildSearchSource 转换后的正则源串
    // （非正则已 escapeRegExp、整词被环视包装），绝不回填 UI——否则含元字符/整词的查询
    // 会以转义串展示，微任务 dispatchQuery 再对其二次转义，搜索语义破坏、命中归零。
    // 构造发生在 openSearchPanel 的 dispatch/update 周期内：此处同步 view.dispatch 会重入
    // createPanel 造成无限递归（E2E 实测栈溢出）。searchState 为持久 state field，面板开合
    // 不重置查询，构造期无需同步派发；延迟到微任务（脱离 update 周期）以原始文本重建
    // 同源串 dispatchQuery，与状态层天然对齐
    queueMicrotask(() => {
      if (this.destroyed) return
      this.dispatchQuery()
    })
    this.refreshCount()
  }

  // ── DOM 构建 ──

  private buildDom(): HTMLElement {
    const root = document.createElement('div')
    root.className = 'ink-search-panel cm-panel'

    const row1 = document.createElement('div')
    row1.className = 'isp-row'

    this.findInput = this.buildInput(row1, '查找', this.findHistory, (value) => {
      this.ui.search = value
      this.dispatchQuery()
    })
    // CM6 openSearchPanel/selectSearchInput 以 [main-field] 定位查找输入框（重开面板时聚焦）
    this.findInput.setAttribute('main-field', 'true')

    // 选项定义单一来源在 utils/search-options（与 GlobalSearchPanel 共用，消除双写漂移）
    for (const def of MATCH_OPTION_DEFS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'isp-toggle'
      btn.textContent = def.label
      btn.title = def.title
      btn.setAttribute('aria-pressed', String(this.ui[def.key]))
      if (this.ui[def.key]) btn.classList.add('is-active')
      btn.addEventListener('click', () => this.toggleOption(def.key))
      this.toggles.set(def.key, btn)
      row1.appendChild(btn)
    }

    this.countLabel = document.createElement('span')
    this.countLabel.className = 'isp-count'
    this.countLabel.setAttribute('aria-live', 'polite')
    row1.appendChild(this.countLabel)

    this.previousButton = this.buildButton('↑', '上一处（Shift+Enter）', () => this.navigatePrevious())
    row1.appendChild(this.previousButton)
    this.nextButton = this.buildButton('↓', '下一处（Enter）', () => this.navigateNext())
    row1.appendChild(this.nextButton)
    this.replaceToggleBtn = this.buildButton('⇄', '展开替换', () => this.toggleReplaceRow())
    row1.appendChild(this.replaceToggleBtn)
    row1.appendChild(this.buildButton('✕', '关闭（Esc）', () => { closeSearchPanel(this.view); this.view.focus() }))

    root.appendChild(row1)

    this.replaceRow = document.createElement('div')
    this.replaceRow.className = 'isp-row isp-replace-row'
    this.replaceRow.hidden = !this.ui.replaceRowVisible
    this.replaceInput = this.buildInput(this.replaceRow, '替换', this.replaceHistory, (value) => {
      this.ui.replace = value
      this.dispatchQuery()
    })
    this.replaceButton = this.buildButton('替换', '替换当前命中并跳下一处', () => this.replaceNext())
    this.replaceButton.classList.add('isp-text-btn')
    this.replaceRow.appendChild(this.replaceButton)
    this.replaceAllButton = this.buildButton('全部替换', '替换全部命中', () => this.replaceAll())
    this.replaceAllButton.classList.add('isp-text-btn')
    this.replaceRow.appendChild(this.replaceAllButton)
    root.appendChild(this.replaceRow)

    this.errorLabel = document.createElement('div')
    this.errorLabel.className = 'isp-error'
    this.errorLabel.hidden = true
    root.appendChild(this.errorLabel)

    this.findInput.value = this.ui.search
    this.replaceInput.value = this.ui.replace

    // 面板级快捷键：输入框内 Enter/Shift+Enter/Esc/Alt+CWX（编辑器级 searchKeymap 仍负责 Mod-f/F3 等）
    root.addEventListener('keydown', (event) => this.handleKeydown(event))
    return root
  }

  private buildInput(
    parent: HTMLElement,
    placeholder: string,
    history: SearchHistory,
    onInput: (value: string) => void,
  ): HTMLInputElement {
    const field = document.createElement('div')
    field.className = 'isp-field'
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'isp-input'
    input.placeholder = placeholder
    input.addEventListener('input', () => onInput(input.value))
    field.appendChild(input)

    const historyBtn = document.createElement('button')
    historyBtn.type = 'button'
    historyBtn.className = 'isp-history-btn'
    historyBtn.textContent = '▾'
    historyBtn.title = '历史'
    const list = document.createElement('div')
    list.className = 'isp-history-list'
    list.hidden = true
    const renderList = (): void => {
      list.replaceChildren(...history.entries.value.map(item => {
        const option = document.createElement('button')
        option.type = 'button'
        option.className = 'isp-history-item'
        option.textContent = item
        option.addEventListener('click', () => {
          input.value = item
          onInput(item)
          this.closeHistoryList()
          input.focus()
        })
        return option
      }))
    }
    historyBtn.addEventListener('click', () => {
      const wasOpen = this.openHistoryList === list
      // 互斥口径：打开任一下拉前先收起上一个（查找/替换历史同一时刻至多一个展开）
      this.closeHistoryList()
      if (wasOpen) return
      renderList()
      list.hidden = false
      this.openHistoryList = list
      this.openHistoryEntry = { history, render: renderList }
    })
    field.appendChild(historyBtn)
    field.appendChild(list)
    parent.appendChild(field)
    return input
  }

  private buildButton(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'isp-btn'
    btn.textContent = label
    btn.title = title
    btn.addEventListener('click', onClick)
    return btn
  }

  /** 收起当前展开的历史下拉（幂等）：Esc 级联、外点收起、选项选中三处共用出口 */
  private closeHistoryList(): void {
    if (!this.openHistoryList) return
    this.openHistoryList.hidden = true
    this.openHistoryList = null
    this.openHistoryEntry = null
  }

  /** 历史记录统一入口：record 后若该历史的下拉正展开则重建列表（展开期间按 Enter 后不再显示旧条目序） */
  private recordHistory(history: SearchHistory, value: string): void {
    history.record(value)
    if (this.openHistoryEntry?.history === history) this.openHistoryEntry.render()
  }

  /** 查询动作门：按钮与 Enter 共用。非法正则期拒绝所有导航/写动作，避免 CM6 旧查询被误操作。 */
  private canRunQueryAction(write = false): boolean {
    if (!this.queryState.valid || (write && this.view.state.readOnly)) {
      this.syncActionAvailability()
      return false
    }
    return true
  }

  private navigateNext(): void {
    if (!this.canRunQueryAction()) return
    findNext(this.view)
    this.recordHistory(this.findHistory, this.ui.search)
    this.refreshCount()
  }

  private navigatePrevious(): void {
    if (!this.canRunQueryAction()) return
    findPrevious(this.view)
    this.recordHistory(this.findHistory, this.ui.search)
    this.refreshCount()
  }

  private replaceNext(): void {
    if (!this.canRunQueryAction(true)) return
    replaceNext(this.view)
    this.recordHistory(this.replaceHistory, this.ui.replace)
    this.refreshCount()
  }

  private replaceAll(): void {
    if (!this.canRunQueryAction(true)) return
    replaceAll(this.view)
    this.recordHistory(this.replaceHistory, this.ui.replace)
    this.refreshCount()
  }

  /** 文档级外点收起：pointerdown 落在所属字段（isp-field）之外即收起下拉；
   *  列表与开关按钮位于字段内，其点击由各自处理器负责选中/互斥，不在此误收 */
  private readonly handleDocumentPointerDown = (event: MouseEvent): void => {
    const list = this.openHistoryList
    if (!list) return
    const field = list.parentElement
    if (field && event.target instanceof Node && field.contains(event.target)) return
    this.closeHistoryList()
  }

  // ── 行为 ──

  private handleKeydown(event: KeyboardEvent): void {
    // 中文 IME 组合期守卫（与 CommandPalette/GlobalSearchPanel 同款）：组合期的 Enter 上屏候选词、
    // Esc 取消候选，不得触发查找导航/替换/关面板
    if (isImeComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      // Esc 一次只退一层：历史下拉展开时先收下拉，无下拉才关面板（与右键菜单级联语义一致）
      if (this.openHistoryList) {
        this.closeHistoryList()
        return
      }
      closeSearchPanel(this.view)
      this.view.focus()
      return
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const opt = matchOptionForAltKey(event.key)
      if (opt) {
        event.preventDefault()
        this.toggleOption(opt)
      }
      return
    }
    if (event.key === 'Enter' && (event.target === this.findInput || event.target === this.replaceInput)) {
      // 只在查找/替换输入框内接管 Enter（导航/替换）；面板按钮与历史项上的 Enter
      // 放行浏览器默认激活行为，键盘用户能用 Enter 触发「全部替换」「展开替换」等按钮
      event.preventDefault()
      if (event.shiftKey) this.navigatePrevious()
      else if (event.target === this.replaceInput) this.replaceNext()
      else this.navigateNext()
    }
  }

  private toggleOption(opt: 'caseSensitive' | 'wholeWord' | 'regex'): void {
    this.ui[opt] = !this.ui[opt]
    const btn = this.toggles.get(opt)
    btn?.classList.toggle('is-active', this.ui[opt])
    btn?.setAttribute('aria-pressed', String(this.ui[opt]))
    this.dispatchQuery()
  }

  private toggleReplaceRow(): void {
    if (this.view.state.readOnly && !this.ui.replaceRowVisible) return
    this.ui.replaceRowVisible = !this.ui.replaceRowVisible
    this.replaceRow.hidden = !this.ui.replaceRowVisible
    if (this.ui.replaceRowVisible) this.replaceInput.focus()
  }

  showReplaceRow(): void {
    if (!this.ui.replaceRowVisible && !this.view.state.readOnly) {
      this.ui.replaceRowVisible = true
      this.replaceRow.hidden = false
    }
  }

  setSearchFromSelection(text: string): void {
    this.ui.search = text
    this.findInput.value = text
    this.findInput.select()
    this.dispatchQuery()
  }

  focus(replaceField: boolean): void {
    const target = replaceField && this.ui.replaceRowVisible ? this.replaceInput : this.findInput
    target.focus()
    if (!replaceField) this.findInput.select()
  }

  /** 派发 SearchQuery 到 CM6 状态层：恒 regexp:true + 预包装源串（与主进程同一语义源）。
   *  非法正则清空状态层查询，并经 queryState 失效全部动作；
   *  校验产物直接交给计数扫描复用：同一查询与选项只编译一次正则。 */
  private dispatchQuery(): void {
    let regexp: RegExp
    try {
      regexp = buildSearchRegExp(this.ui.search, this.ui)
    } catch (error) {
      // 失效期同时清空 CM6 状态查询：全局 F3/搜索快捷键也不得继续消费上一次合法查询。
      const emptyQuery = new SearchQuery({ search: '', caseSensitive: this.ui.caseSensitive, regexp: true, replace: '' })
      if (!getSearchQuery(this.view.state).eq(emptyQuery)) {
        this.view.dispatch({ effects: setSearchQuery.of(emptyQuery) })
      }
      this.setQueryState({ valid: false, error: describeThrown(error, '正则表达式无效') })
      return
    }
    this.setQueryState({ valid: true, regexp })
    const source = buildSearchSource(this.ui.search, this.ui)
    const query = new SearchQuery({
      search: this.ui.search ? source : '',
      caseSensitive: this.ui.caseSensitive,
      regexp: true,
      replace: this.ui.replace,
    })
    if (!getSearchQuery(this.view.state).eq(query)) {
      this.view.dispatch({ effects: setSearchQuery.of(query) })
    }
    this.refreshCount(regexp)
  }

  /** 查询有效性失效/恢复的唯一状态入口；同步错误态、计数与全部动作按钮。 */
  private setQueryState(state: QueryState): void {
    this.queryState = state
    this.findInput.classList.toggle('is-invalid', !state.valid)
    this.errorLabel.textContent = state.valid ? '' : state.error
    this.errorLabel.hidden = state.valid
    this.syncActionAvailability()
    if (!state.valid) this.countLabel.textContent = ''
  }

  private syncActionAvailability(): void {
    const navigationEnabled = this.queryState.valid
    this.previousButton.disabled = !navigationEnabled
    this.nextButton.disabled = !navigationEnabled
    const replacementEnabled = navigationEnabled && !this.view.state.readOnly
    this.replaceButton.disabled = !replacementEnabled
    this.replaceAllButton.disabled = !replacementEnabled
  }

  /** n/N 计数：对全文档跑同一构建器正则；当前序号 = 包含选区头偏移的命中。
   *  update() 高频路径经 scheduleRefreshCount 去抖调用；用户显式操作（Enter/按钮）直接调用即时刷新。
   *  prebuilt = dispatchQuery 已校验过的编译产物（免去同查询重复编译）；countMatches
   *  前后复位 lastIndex，跨调用共享正则对象不残留匹配状态 */
  private refreshCount(prebuilt?: RegExp): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    if (!this.ui.search || !this.queryState.valid) {
      this.countLabel.textContent = ''
      return
    }
    const content = this.view.state.doc.toString()
    const { total, current, capped } = countMatches(content, prebuilt ?? this.queryState.regexp, this.view.state.selection.main.head)
    this.countLabel.textContent = total === 0
      ? '无结果'
      : `${current}/${capped ? `${total}+` : total}`
  }

  /** update()（docChanged/selectionSet）与输入派发共用：约 120ms 去抖后跑全文计数扫描
   *  （窗口取 editor.refreshCountDebounceMs；prebuilt = 已编译正则，避免去抖窗口内重复编译） */
  private scheduleRefreshCount(prebuilt?: RegExp): void {
    if (this.refreshTimer !== null) clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      this.refreshCount(prebuilt)
    }, C().editor.refreshCountDebounceMs)
  }

  private syncReadOnly(): void {
    // 锁定/遮罩态（readOnly）：替换行与展开钮隐藏（find 保持可用，查找属只读操作）
    const readOnly = this.view.state.readOnly
    this.replaceRow.hidden = readOnly || !this.ui.replaceRowVisible
    this.replaceToggleBtn.hidden = readOnly
    this.syncActionAvailability()
  }

  mount(): void {
    controllers.set(this.view, this)
    // 外点收起历史下拉：document 级监听与面板同生命周期（destroy 成对移除）
    document.addEventListener('pointerdown', this.handleDocumentPointerDown)
    // 首开聚焦：openSearchPanel 的首开分支不聚焦任何元素（仅重开分支经 [main-field] 聚焦），
    // mount 时面板 DOM 已插入文档（panelPlugin sync 先于 mount），focus 生效
    this.findInput.focus()
  }

  update(update: ViewUpdate): void {
    // 面板开着时 readOnly 变化（锁定切换/遮罩启停）同步替换行可见性
    if (update.startState.readOnly !== update.state.readOnly) this.syncReadOnly()
    if (update.docChanged || update.selectionSet) this.scheduleRefreshCount()
  }

  destroy(): void {
    this.destroyed = true
    document.removeEventListener('pointerdown', this.handleDocumentPointerDown)
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    controllers.delete(this.view)
  }
}

export function createInkSearchPanel(view: EditorView): Panel {
  return new InkSearchPanel(view)
}
