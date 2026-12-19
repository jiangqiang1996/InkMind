// 编辑器跨实例运行时与会话态缓存：切标签 / 进出 diff 对比页 / 组件重挂载都不丢撤销历史
//
// CodeMirror 6 的撤销栈、选区、行折叠都活在 EditorState 里。此前编辑器以
// :key=tabId 整实例重建，切走再切回时 undo 历史清零（Ctrl+Z 无从回退此前的
// 编辑）。本模块按标签 id 归档 EditorState 快照与滚动位置：装载时经
// EditorView.setState / 构造参数原样带回，历史随行。
//
// 缓存必须模块级（跨组件实例存活）：diff 标签页会整体卸载编辑器组件，回到
// 文件标签时是新实例——实例内缓存救不了这条路。
//
// 由此派生两条跨实例纪律：
// 1. 随 state 缓存的 Compartment 必须是模块级单例：Compartment 只在构建
//    state 时绑定一次，后续 reconfigure 按「同一实例」寻址——跨实例的缓存
//    state 只有共享同一组 Compartment 才能被当前组件收敛到最新配置。
// 2. 闭包组件实例状态（props/refs/emit）的扩展必须经 runtime 委托：缓存
//    state 里内嵌的扩展是构建那一刻的单例，若直接闭包实例状态，恢复后事件链
//    会写回旧实例。共享扩展只认 bindEditorCanvasRuntime 登记的当前实例。
import { Compartment, Prec, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view'
import { openInkSearchPanel } from '../components/canvas/search-panel'
import type { MarkdownFormat } from './markdown-formatting'

const states = new Map<string, EditorState>()
const scrollTops = new Map<string, number>()

/** 主扩展槽（键位/基础套装/搜索面板/主题/gutter/语言模式，随当前标签重配） */
export const editorMainCompartment = new Compartment()
/** 只读槽（文件锁定：EditorView.editable + EditorState.readOnly） */
export const editorReadonlyCompartment = new Compartment()
/** 占位符槽（按文件模式取 MODE_PLACEHOLDERS） */
export const editorPlaceholderCompartment = new Compartment()

/** 组件实例交给共享扩展的回调面：共享扩展是模块级单例（随缓存的 state 跨实例存活），
 *  一切实例状态经此中转——绑定方只允许是当前存活的 EditorCanvas 实例 */
export interface EditorCanvasRuntime {
  /** ViewUpdate 出口（选区捕获/语法激活态刷新） */
  onUpdate(update: ViewUpdate): void
  /** 文档变化出口（等价旧 vue-codemirror onChange；合成期由实现方吞掉） */
  onDocChange(doc: string): void
  compositionStart(): void
  compositionEnd(): void
  /** 行内格式键位（Mod-b/i/u/Mod-Shift-x）：守卫未过返回 false 让位 CM 默认命令 */
  inlineFormat(format: MarkdownFormat): boolean
  /** 插入链接键位（Mod-k） */
  insertLink(): boolean
  /** 列表行回车（Enter）：非列表行返回 false 让位 */
  listEnter(view: EditorView): boolean
  /** 列表缩进/反缩进（Tab / Shift-Tab）：选区无列表行返回 false 让位 */
  listIndent(view: EditorView, outdent: boolean): boolean
}

let activeRuntime: EditorCanvasRuntime | null = null

/** 登记当前存活的 EditorCanvas 实例回调面（实例卸载时以 unbindEditorCanvasRuntime 解绑） */
export function bindEditorCanvasRuntime(runtime: EditorCanvasRuntime | null): void {
  activeRuntime = runtime
}

/** 解绑实例回调面：仅当当前登记的就是该实例时才置空（组件换装期间新实例可能已绑定） */
export function unbindEditorCanvasRuntime(runtime: EditorCanvasRuntime): void {
  if (activeRuntime === runtime) activeRuntime = null
}

// ── 共享扩展单例（随缓存的 EditorState 跨实例存活）────────────────────────
// 委托转发都是具名导出：单测（node 环境、无 DOM）直接驱动转发函数即可覆盖
// 全部委托路径，不必构造真实 EditorView。

/** ViewUpdate / docChanged 出口：始终委托到当前实例 */
export function forwardEditorUpdate(update: ViewUpdate): void {
  activeRuntime?.onUpdate(update)
  if (update.docChanged) activeRuntime?.onDocChange(update.state.doc.toString())
}
export const editorUpdateListener = EditorView.updateListener.of(forwardEditorUpdate)

/** IME 合成转发（一律返回 false 不 preventDefault） */
export function forwardCompositionStart(): boolean {
  activeRuntime?.compositionStart()
  return false
}
export function forwardCompositionEnd(): boolean {
  activeRuntime?.compositionEnd()
  return false
}
export const editorCompositionGuard = EditorView.domEventHandlers({
  compositionstart: forwardCompositionStart,
  compositionend: forwardCompositionEnd,
})

/** Mod-f / Mod-r 转发（面板工厂按 view 弱引用寻址，无实例闭包） */
export function runEditorSearch(view: EditorView, focusReplace = false): boolean {
  openInkSearchPanel(view, focusReplace)
  return true
}

/** 编辑器内 Mod-f / Mod-r 走自定义入口（选区预填 + Ctrl+R 展开替换行）。
 *  必须前置于 basicSetup：CM6 keymap facet「先注册先检查」，basicSetup 内
 *  searchKeymap 的 Mod-f=openSearchPanel 恒返 true——数组位置在后仍会被吞，
 *  显式提权才能压过。 */
export const editorInkSearchKeymap = Prec.high(keymap.of([
  { key: 'Mod-f', run: view => runEditorSearch(view) },
  { key: 'Mod-r', run: view => runEditorSearch(view, true) },
]))

/** 编辑器焦点内的 Markdown 快捷键转发（守卫与实现都在实例侧）：真实冲突面
 *  （defaultKeymap 的 Mod-i、historyKeymap 的 Mod-u）由 Prec.high 压过
 *  basicSetup 内置 keymap 解决 */
export function runEditorInlineFormat(format: MarkdownFormat): boolean {
  return activeRuntime?.inlineFormat(format) ?? false
}
export function runEditorInsertLink(): boolean {
  return activeRuntime?.insertLink() ?? false
}
export function runEditorListEnter(view: EditorView): boolean {
  return activeRuntime?.listEnter(view) ?? false
}
export function runEditorListIndent(view: EditorView, outdent: boolean): boolean {
  return activeRuntime?.listIndent(view, outdent) ?? false
}
export const editorInkFormatKeymap = Prec.high(keymap.of([
  { key: 'Mod-b', run: () => runEditorInlineFormat('bold') },
  { key: 'Mod-i', run: () => runEditorInlineFormat('italic') },
  { key: 'Mod-u', run: () => runEditorInlineFormat('underline') },
  { key: 'Mod-Shift-x', run: () => runEditorInlineFormat('strikethrough') },
  { key: 'Mod-k', run: () => runEditorInsertLink() },
  { key: 'Enter', run: view => runEditorListEnter(view) },
  { key: 'Tab', run: view => runEditorListIndent(view, false) },
  { key: 'Shift-Tab', run: view => runEditorListIndent(view, true) },
]))

/** 需要进入每个 EditorState 的跨实例共享扩展（buildEditorState 的固定项） */
export function editorSharedExtensions(): Extension[] {
  return [editorInkFormatKeymap, editorInkSearchKeymap, editorUpdateListener, editorCompositionGuard]
}

// ── 会话态缓存 ─────────────────────────────────────────────────────────────

/** 归档条目：EditorState 快照 + 归档时的滚动位置 */
interface EditorSessionSnapshot {
  state: EditorState
  scrollTop: number
}

/** 取出归档的会话（取出即从缓存移除：装载即消费，避免残留引用拖住已闭标签的文档；
 *  滚动位置随条目一并取走——未装载的归档不残留陈旧滚动值） */
export function takeEditorSession(tabId: string): EditorSessionSnapshot | undefined {
  const state = states.get(tabId)
  if (!state) return undefined
  states.delete(tabId)
  const scrollTop = scrollTops.get(tabId)
  scrollTops.delete(tabId)
  return { state, ...(scrollTop !== undefined ? { scrollTop } : { scrollTop: 0 }) }
}

/** 归档当前会话态与滚动位置（切走标签 / 编辑器卸载前调用） */
export function stashEditorSessionState(tabId: string, state: EditorState, scrollTop: number): void {
  states.set(tabId, state)
  scrollTops.set(tabId, scrollTop)
}

/** 重命名/移动后迁移未挂载标签的会话缓存（撤销栈/滚动位置），避免换键把已缓存状态当作已关闭标签清掉 */
export function remapEditorSessionState(fromId: string, toId: string): void {
  if (fromId === toId) return
  const state = states.get(fromId)
  if (state) {
    states.delete(fromId)
    states.set(toId, state)
  }
  const scrollTop = scrollTops.get(fromId)
  if (scrollTop !== undefined) {
    scrollTops.delete(fromId)
    scrollTops.set(toId, scrollTop)
  }
}


/** 按仍打开的标签清单清理缓存：闭掉的标签不拖住失效的文档与撤销栈 */
export function pruneEditorSessions(keepIds: readonly string[]): void {
  const keep = new Set(keepIds)
  for (const id of [...states.keys()]) if (!keep.has(id)) states.delete(id)
  for (const id of [...scrollTops.keys()]) if (!keep.has(id)) scrollTops.delete(id)
}
