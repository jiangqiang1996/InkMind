// 浮层 Escape 关闭层（宿主可能装有 escape-layers 分发器的场景统一入口）。
//
// 为什么需要：naive-ui 的 n-modal / dialog 自带 document 级 Esc 处理，但它注册在宿主
// 分发器之后；分发器只要在更下层找到「可以关的东西」（树右键菜单、全局搜索、diff 标签），
// 就会 stopImmediatePropagation，模态框永远收不到这次 Esc。反过来说，模态框自己也没有
// 把关闭动作登记进仲裁栈，于是「一次按键只退一层」在最上层是失效的。
//
// 用法：组件 setup 期调用一次，传「当前是否打开」与「关闭动作」：
//   useEscapeClose(() => visible.value && !busy.value, () => { visible.value = false })
// 条件返回 false 时放行给下层（例如提交中不允许关闭，Esc 继续向下问）。
//
// 无分发器的窗口（列表窗/设置窗）调用本组合式无副作用：层只留在模块数组里，
// 关闭仍由 naive 自带路径完成，不会出现两种关闭路径互相抢。
import { getCurrentScope, onScopeDispose } from 'vue'
import { registerEscapeLayer } from '../utils/escape-layers'

export function useEscapeClose(isOpen: () => boolean, close: () => void): void {
  const unregister = registerEscapeLayer(() => {
    if (!isOpen()) return false
    close()
    return true
  })
  // 组件 setup 与 effectScope（store/组合式测试）都挂在同一 scope 上；无 scope 时没有可归置的
  // 生命周期，层随宿主存活到进程结束（调用方都是组件/作用域，正常路径必命中）
  if (getCurrentScope()) onScopeDispose(unregister)
}
