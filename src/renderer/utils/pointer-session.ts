/**
 * 按住拖动会话原语：面板拖拽（EditorLayout 侧栏/右栏）、抽屉缩放（PipelinePanel）、
 * 悬浮窗拖动/缩放（FloatingAssistant）四处共用的监听装配与拆除。
 */

/**
 * 开始一次「按住拖动」会话：统一挂 mousemove/mouseup/blur 监听并抑制文本选中。
 * mouseup 落定与窗口失焦（Alt+Tab 等，mouseup 不会到达）都触发 onEnd，
 * 由调用方在 onEnd 中统一收尾（落盘/复位拖拽态），避免 user-select:none 悬挂。
 * 返回拆除函数（幂等）：onEnd 之外调用方也可主动结束会话（组件卸载/重入互斥）。
 * 单一活动会话（注释固化，有意设计）：同组件的多个拖动入口在同一鼠标手势下物理互斥，
 * 一个会话在途时另一入口无法发起第二个会话，故不加并发会话互斥守卫；
 * 异常路径（合成事件等）真并发重入时，后发起会话的 userSelect 恢复值会覆盖先会话的，
 * 属已知接受边界——为不可达场景引入互斥锁只会增加复杂度。
 */
export function beginPointerSession(onMove: (event: MouseEvent) => void, onEnd: () => void): () => void {
  const previousUserSelect = document.body.style.userSelect
  document.body.style.userSelect = 'none'
  function teardown() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onEnd)
    window.removeEventListener('blur', onEnd)
    document.body.style.userSelect = previousUserSelect
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onEnd)
  window.addEventListener('blur', onEnd)
  return teardown
}
