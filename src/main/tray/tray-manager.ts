// 系统托盘（最小化到托盘模式）：用户意图真源 = settings.yaml 托盘段（runtime-settings），
// 本模块按意图创建/销毁托盘并把派生量写进 lifecycle-state（window-manager 关窗拦截读它）。
// 托盘左键点击与右键菜单「打开主界面」还原列表窗口；「退出」置退出位后走既有 before-quit 收口链
// （MCP 与日志冲刷等异步清理不绕过）。
import { app, Menu, nativeImage, Tray } from 'electron'
import { C } from '../../shared/app-config.js'
import { describeErrorDetail } from '../../shared/error-text.js'
import { getTraySettings, onSettingsUpdated } from '../settings/runtime-settings.js'
import { markAppQuitting, setTrayCloseToTray } from '../lifecycle-state.js'
import { APP_ICON_PATH } from '../app-icon.js'
import { writeLog } from '../logger.js'
import type { WindowManager } from '../window-manager.js'

let tray: Tray | null = null
let windowManager: WindowManager | null = null
let unsubscribeSettings: (() => void) | null = null
// 收敛串行链：多次 sync 并发触发时按调用顺序逐次落定，后一次读盘必然在前一次应用之后
let syncChain: Promise<void> = Promise.resolve()
// 销毁代际：shutdown 后让仍在等待读盘的旧 sync 作废，不得把托盘重新创建出来
let syncEpoch = 0
function ignoreRejection(): void {
  // 错误分支占位：run 自身收口所有失败，保留同一处理器兼容链上异常，不产生未处理的 Promise 拒绝
}

/** 还原列表窗（托盘点击/菜单共用）：还原失败只留痕（托盘交互无渲染层可弹错误） */
function restoreListWindow(): void {
  const wm = windowManager
  if (!wm) return
  wm.restoreListWindow().catch(err => {
    writeLog('warn', 'main', `托盘还原列表窗口失败: ${describeErrorDetail(err)}`)
  })
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: C().tray.ui.menuShow,
      click: () => restoreListWindow(),
    },
    { type: 'separator' },
    {
      label: C().tray.ui.menuQuit,
      click: () => {
        // 先置退出位再 quit：关窗拦截（window-manager close 事件）据此放行原生关闭；
        // 既有 before-quit 链负责全部异步收口，这里不得绕行 app.exit
        // macOS 可能被未保存确认取消，交给主进程在确认后置位。
        if (process.platform !== 'darwin') markAppQuitting()
        app.quit()
      },
    },
  ])
}

function createTray(): boolean {
  let created: Tray | null = null
  try {
    created = new Tray(APP_ICON_PATH ?? nativeImage.createEmpty())
    created.setToolTip(C().app.name)
    created.setContextMenu(buildTrayMenu())
    created.on('click', () => restoreListWindow())
    tray = created
    writeLog('info', 'main', '系统托盘已创建（最小化到托盘已启用）')
    return true
  } catch (err) {
    // 部分构造失败（图标占位被销毁/设置菜单抛错）同样不得留下半成品托盘或开启收窗拦截：
    // 没有托盘图标时把窗口藏进「托盘」会让应用不可见且无法恢复
    try { created?.destroy() } catch { /* 清理失败不掩盖原始创建错误 */ }
    tray = null
    writeLog('error', 'main', `系统托盘创建失败（托盘模式本轮不生效）: ${describeErrorDetail(err)}`)
    return false
  }
}

function destroyTray(): void {
  if (tray === null) return
  tray.destroy()
  tray = null
  writeLog('info', 'main', '系统托盘已销毁（最小化到托盘已关闭）')
}

/** 按用户意图收敛托盘与收窗派生量（幂等；设置订阅与引导期共用）。
 *  读取失败按关闭处理并留痕：托盘模式是增强行为，配置损坏不得阻断应用。
 *  并发调用按序串行，且已进入销毁收口后的旧调用不得再落盘/创建托盘。 */
export function syncTrayFeature(): Promise<void> {
  const epoch = syncEpoch
  const run = async (): Promise<void> => {
    let enabled = false
    try {
      enabled = (await getTraySettings()).enabled
    } catch (err) {
      writeLog('warn', 'main', `托盘设置读取失败（按关闭处理）: ${describeErrorDetail(err)}`)
    }
    if (epoch !== syncEpoch) return
    if (enabled) {
      if (tray === null) createTray()
      // 只有托盘图标确实存在才开启收窗进入托盘：创建失败时保持关闭，关闭窗口走正常退出，
      // 绝不出现「窗口已隐藏、托盘无图标」的不可恢复状态
      setTrayCloseToTray(tray !== null)
    } else {
      if (tray !== null) destroyTray()
      setTrayCloseToTray(false)
    }
  }
  const next = syncChain.then(run, run)
  syncChain = next.then(ignoreRejection, ignoreRejection)
  return next
}

/** 引导期装配：登记窗口管理器 + 订阅托盘段变更（设置页保存与外部 MCP set_setting 都经
 *  runtime-settings 写盘广播）+ 立即按当前意图收敛一次 */
export function initTrayFeature(wm: WindowManager): void {
  windowManager = wm
  if (unsubscribeSettings === null) {
    unsubscribeSettings = onSettingsUpdated(namespace => {
      if (namespace !== C().tray.settingsNamespace) return
      void syncTrayFeature()
    })
  }
  void syncTrayFeature()
}

/** 退出收口：摘除设置订阅并销毁托盘（图标残留在通知区会误导用户应用仍在运行） */
export function shutdownTrayFeature(): void {
  syncEpoch += 1
  unsubscribeSettings?.()
  unsubscribeSettings = null
  windowManager = null
  destroyTray()
  setTrayCloseToTray(false)
}
