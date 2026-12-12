// 托盘收窗拦截（列表窗 close 事件挂点）：托盘模式下关闭主窗口 = hide 而非 close，
// 应用常驻托盘。拦截判定与隐藏回调都由注入方传入（window-manager），本模块只挂事件，
// 不持有托盘/设置状态——可单测覆盖（EventEmitter 桩即可，不必拉起真实 BrowserWindow）。
import type { BrowserWindow } from 'electron'

interface TrayCloseInterceptionOptions {
  /** 返回 true = 本次 close 拦截为收进托盘（quit 期间必须返回 false，否则阻断退出收尾） */
  shouldIntercept: () => boolean
  /** 拦截生效后的回调（登记托盘隐藏态、留痕） */
  onHide: () => void
}

/** 在窗口上挂 close 拦截：命中时 preventDefault + hide（窗口存活，仅不可见）。
 *  同一窗口重复挂载会叠加监听，调用方须保证单窗只挂一次（列表窗单例创建即挂）。 */
export function attachTrayCloseInterception(win: BrowserWindow, options: TrayCloseInterceptionOptions): void {
  win.on('close', event => {
    if (!options.shouldIntercept()) return
    event.preventDefault()
    win.hide()
    options.onHide()
  })
}
