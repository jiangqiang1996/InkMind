import { useDialog, type DialogOptions } from 'naive-ui'
import { registerEscapeLayer } from '../utils/escape-layers'

/**
 * 为一次确认框登记 Escape 层：宿主装有仲裁分发器时（小说窗口），必须先关最上面的确认框，
 * 不能被下层浮层（树右键菜单/全局搜索）抢走这次 Esc；无分发器的窗口则由 naive 自带路径关闭。
 * 返回释放函数（五路回调任一落定时调用；重复调用幂等）。
 */
function escapeLayerFor(instance: { destroy?: () => void } | undefined, cancel: () => void): () => void {
  const unregister = registerEscapeLayer(() => {
    // 先注销再收口：注册表本身幂等，重复释放无副作用；层被消费后不得留在栈上
    unregister()
    instance?.destroy?.()
    cancel()
    return true
  })
  return unregister
}

/**
 * 可 await 的确认对话框：naive-ui dialog.warning() 返回 DialogReactive 而非 Promise，
 * 直接 `await` 会立即 resolve，导致「取消」分支永远走不到。
 * 统一通过本工具把确认结果包成 Promise，false 表示用户取消/关闭。
 * Esc 路径必须显式接：naive-ui 的 closeOnEsc 缺省 true，Esc 只触发 onEsc 后隐藏对话框，
 * onClose/onNegativeClick/onMaskClick 均不派发（DialogEnvironment.handleEsc 仅调用户 onEsc）——
 * 缺 onEsc 时 awaited Promise 永不 settle，调用方无限挂起。
 * 悬挂警告（注释固化）：naive-ui 的 dialog.destroyAll() 会强制关闭对话框且不触发任何回调
 * （含 onClose/onEsc）——未落定的 confirm/confirmUnsaved Promise 将永不 settle，await 方无限挂起。
 * 调用 destroyAll 前必须确认无在途确认框（当前全仓无 destroyAll 调用点，此约束登记于此）。
 */
export function useConfirmDialog() {
  const dialog = useDialog()

  function confirm(options: Pick<DialogOptions, 'title' | 'content'> & { positiveText?: string; negativeText?: string }): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>()
    let releaseLayer: (() => void) | null = null
    // resolve 幂等（二次调用 no-op），无需 settled 守卫：与 confirmUnsaved 同口径，
    // naive-ui 五路回调（positive/negative/close/mask/esc）至多触发一路语义由组件保证
    const settle = (value: boolean): void => {
      releaseLayer?.()
      releaseLayer = null
      resolve(value)
    }
    const instance = dialog.warning({
      title: options.title,
      content: options.content,
      positiveText: options.positiveText ?? '确认',
      negativeText: options.negativeText ?? '取消',
      onPositiveClick: () => settle(true),
      onNegativeClick: () => settle(false),
      onClose: () => settle(false),
      onMaskClick: () => settle(false),
      onEsc: () => settle(false),
    }) as { destroy?: () => void } | undefined
    releaseLayer = escapeLayerFor(instance, () => settle(false))
    return promise
  }

  /** 关闭或离开编辑器时，保存、放弃与取消分别处理。 */
  function confirmUnsaved(options: Pick<DialogOptions, 'title' | 'content'>): Promise<'save' | 'discard' | 'cancel'> {
    const { promise, resolve } = Promise.withResolvers<'save' | 'discard' | 'cancel'>()
    let releaseLayer: (() => void) | null = null
    const settle = (value: 'save' | 'discard' | 'cancel'): void => {
      releaseLayer?.()
      releaseLayer = null
      resolve(value)
    }
    const instance = dialog.warning({
      ...options,
      positiveText: '保存并继续',
      negativeText: '放弃修改',
      onPositiveClick: () => settle('save'),
      onNegativeClick: () => settle('discard'),
      onClose: () => settle('cancel'),
      onMaskClick: () => settle('cancel'),
      onEsc: () => settle('cancel'),
    }) as { destroy?: () => void } | undefined
    releaseLayer = escapeLayerFor(instance, () => settle('cancel'))
    return promise
  }

  return { confirm, confirmUnsaved }
}
