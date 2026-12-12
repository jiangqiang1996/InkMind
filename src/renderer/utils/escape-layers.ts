// Escape 仲裁栈（Escape 收口）：全窗口只有本模块一个 document 级 Escape 监听器；
// 各浮层/面板把自己的关闭动作注册为「层」，一次按键只退最上面「实际关掉了东西」的那一层。
//
// 设计要点：
// - 层生命周期与组件挂载同序（注册在挂载、注销在卸载），不需要活动态监听：close() 返回
//   false 表示本次无可关（等价于该层不存在），分发器继续向下问下一层——于是「常驻兜底层」
//   （宿主级联）与「条件浮层」可以用同一契约表达。
// - 元素级焦点表面的 Esc 仍由该表面自己的 @keydown 处理（输入框、下拉、CodeMirror）；
//   分发器首行检查 defaultPrevented 让位，保证「焦点在谁身上谁先响应」的既有口径不变。
// - IME 组合期的 Esc 用于取消候选词：分发器统一跳过（取代各组件各自的 isImeComposing 分支）。
import { isImeComposing } from './ime'
export interface EscapeKeyboardEvent {
  key: string
  isComposing?: boolean
  /** Chromium 组合期固定标记（与 isComposing 取或；见 utils/ime 单一判定） */
  keyCode?: number
  defaultPrevented?: boolean
  target?: EventTarget | null
  preventDefault(): void
  stopImmediatePropagation(): void
}

/** 文档级键盘目标（document 的结构子集；测试注入假件） */
interface EscapeDomTarget {
  addEventListener(type: 'keydown', listener: (event: EscapeKeyboardEvent) => void): void
  removeEventListener(type: 'keydown', listener: (event: EscapeKeyboardEvent) => void): void
}

type EscapeLayer = (event: EscapeKeyboardEvent) => boolean

const layers: EscapeLayer[] = []

/** 注册一个 Escape 层（组件挂载期调用）；返回注销函数（组件卸载期调用）。栈序 = 注册序，后注册者在上 */
export function registerEscapeLayer(close: EscapeLayer): () => void {
  layers.push(close)
  let active = true
  return () => {
    if (!active) return
    active = false
    const index = layers.indexOf(close)
    if (index >= 0) layers.splice(index, 1)
  }
}

/**
 * 分发一次 Escape：从栈顶向下找第一个返回 true 的层（一次按键只退一层）。
 * 返回是否被消费；未消费时事件原样（不 preventDefault），与「没有可关的东西」一致。
 */
export function dispatchEscape(event: EscapeKeyboardEvent): boolean {
  if (event.key !== 'Escape') return false
  if (isImeComposing(event)) return false
  if (event.defaultPrevented === true) return false
  for (let index = layers.length - 1; index >= 0; index--) {
    const layer = layers[index]
    if (!layer) continue
    if (!layer(event)) continue
    event.preventDefault()
    event.stopImmediatePropagation()
    return true
  }
  return false
}

/** 绑定唯一的分发监听（宿主窗口挂载期调用一次）；返回解绑函数 */
export function bindEscapeDispatcher(dom: EscapeDomTarget): () => void {
  const listener = (event: EscapeKeyboardEvent): void => {
    dispatchEscape(event)
  }
  dom.addEventListener('keydown', listener)
  return () => {
    dom.removeEventListener('keydown', listener)
  }
}
