// 内联改名骨架（书名/作者名/面包屑共用）：编辑态与草稿管理单一实现。
// 占位名转换（占位值 → 空串草稿）、Enter/blur 提交、Esc 取消、IME 合成期让位与
// nextTick 聚焦选中都在骨架内；提交通道由调用方注入（store 直写 / emit 给宿主）。
import { nextTick, ref } from 'vue'
import { isImeComposing } from '../utils/ime'

export function useInlineNameEdit(options: {
  /** 当前展示值（getter 注入保持响应性；与草稿同值时提交早退） */
  current: () => string
  /** 占位值：等于占位值时草稿置空串、空串提交早退（书名场景传「Untitled」占位名；作者名场景不传） */
  placeholder?: string
  /** 提交回调（入参已 trim；空串 = 清除回落，由调用方按各自语义落盘） */
  commit: (next: string) => void
}) {
  const editing = ref(false)
  const draft = ref('')
  const inputRef = ref<HTMLInputElement | null>(null)

  function start(): void {
    const current = options.current()
    draft.value = options.placeholder !== undefined && current === options.placeholder ? '' : current
    editing.value = true
    void nextTick(() => { inputRef.value?.focus(); inputRef.value?.select() })
  }

  function cancel(): void {
    editing.value = false
  }

  function commit(): void {
    if (!editing.value) return
    editing.value = false
    const next = draft.value.trim()
    // 空值提交在已是占位值时等同同值（主进程本就会回退占位名），不发无谓更新
    if (options.placeholder !== undefined && next === '' && options.current() === options.placeholder) return
    // 无变化不提交：避免无谓落盘与广播（含「空串且本就无值」）
    if (next === options.current()) return
    options.commit(next)
  }

  /** 中文输入法合成期的 Enter = 上屏候选词，不得当作「提交」（否则会把拼音半成品写进记录）；
   *  Esc 同理只取消候选，不关闭编辑态 */
  function handleEnter(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    event.preventDefault()
    commit()
  }

  function handleEscape(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    event.preventDefault()
    cancel()
  }

  /** 模板函数 ref 绑定（:ref）：字符串 ref 属性不计入 vue-tsc 使用面 */
  function setInputRef(el: unknown): void {
    inputRef.value = el instanceof HTMLInputElement ? el : null
  }

  return { editing, draft, inputRef, setInputRef, start, cancel, commit, handleEnter, handleEscape }
}
