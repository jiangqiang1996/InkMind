// 主进程生命周期共享状态（跨模块读写的两个位）：
// index.ts 的 before-quit 链、window-manager 的关窗拦截、托盘退出菜单都要读写它们，
// 而三者互相静态导入会成环（index ↔ window-manager / tray-manager）——
// 拆成无依赖的独立小模块，各方只 import 本模块，环不存在。

/** 应用是否已进入退出流程（before-quit 首次触发或托盘退出菜单置位）：
 *  关窗拦截据此放行原生关闭（quit 期间 hide 会阻断 Electron 收尾窗口） */
let appQuitting = false

/** 托盘收窗开关的运行时派生量（真源 = settings.yaml 托盘段，经 tray-manager 同步）：
 *  window-manager 每次关窗事件现读本位，不持有对 tray-manager 的依赖 */
let closeToTrayEnabled = false

export function markAppQuitting(): void {
  appQuitting = true
}

export function isAppQuitting(): boolean {
  return appQuitting
}

export function setTrayCloseToTray(enabled: boolean): void {
  closeToTrayEnabled = enabled
}

export function isTrayCloseToTray(): boolean {
  return closeToTrayEnabled
}

/** 测试钩子：单测共用同一模块实例，用例间复位两个位 */
export function resetLifecycleStateForTests(): void {
  appQuitting = false
  closeToTrayEnabled = false
}
