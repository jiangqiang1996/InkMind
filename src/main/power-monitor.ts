// 电源/系统事件韧性（Electron 官方 powerMonitor）：桌面应用长时间运行会经历睡眠/唤醒/锁屏，
// 唤醒后 fs.watch 目录监听需主动重建——Windows 上跨睡眠/唤醒常静默停止投递事件
// （watcher 句柄存活但不再回调），旧行为只能靠重开小说窗口恢复文件树推送；
// 唤醒即幂等重建各小说窗口 watcher。
// 仅 app ready 后可用（powerMonitor 契约）；安装幂等，返回卸载函数（重复安装返回同一卸载器，供退出清理用）。
import { powerMonitor } from 'electron'
import { writeLog } from './logger.js'

interface PowerMonitorHooks {
  /** 唤醒后重建小说窗口目录树监听（WindowManager.rearmNovelWatchers） */
  rearmWatchers: () => void
}

/** 首次安装的卸载函数（兼作安装幂等标记）：重复安装原样返回同一卸载器，
 *  避免调用方拿到无操作卸载器的语义陷阱（此前 installed 分支返回 () => undefined） */
let uninstallInstalled: (() => void) | null = null

export function installPowerMonitor(hooks: PowerMonitorHooks): () => void {
  if (uninstallInstalled) return uninstallInstalled

  const onResume = (): void => {
    writeLog('info', 'main', '系统唤醒（powerMonitor resume）：重建文件监听')
    try {
      hooks.rearmWatchers()
    } catch (err) {
      writeLog('error', 'main', `唤醒重建文件监听失败: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
    }
  }
  const onSuspend = (): void => writeLog('info', 'main', '系统进入睡眠（powerMonitor suspend）')
  const onLock = (): void => writeLog('info', 'main', '屏幕锁定（powerMonitor lock-screen）')
  const onUnlock = (): void => writeLog('info', 'main', '屏幕解锁（powerMonitor unlock-screen）')

  powerMonitor.on('resume', onResume)
  powerMonitor.on('suspend', onSuspend)
  powerMonitor.on('lock-screen', onLock)
  powerMonitor.on('unlock-screen', onUnlock)
  writeLog('info', 'main', '电源事件监听已安装（powerMonitor）')

  uninstallInstalled = (): void => {
    powerMonitor.off('resume', onResume)
    powerMonitor.off('suspend', onSuspend)
    powerMonitor.off('lock-screen', onLock)
    powerMonitor.off('unlock-screen', onUnlock)
    uninstallInstalled = null
  }
  return uninstallInstalled
}
