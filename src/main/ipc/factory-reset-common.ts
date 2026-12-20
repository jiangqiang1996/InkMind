// 恢复出厂设置后的进程内收口（设置页 SETTINGS_FACTORY_RESET 与对话路径 factoryReset 执行器共用）。
// 两条路径都要做同一套「清盘后的运行态对账」：常量覆盖层回出厂（进程内快照重载）、主题内存态
// 对账、技能目录回出厂种子（官方注册表缓存失效 + skillBindings 广播刷新渲染层）。此前只有对话
// 路径做了技能侧收口，设置页路径在重启被跳过/失败的会话里会带着陈旧技能目录继续运行。
import type { WindowManager } from '../window-manager.js'
import { reloadAppConstants } from '../app-config.js'
import { initThemeFromConfig } from '../theme.js'
import { invalidateSkillCatalog } from '../skills/skill-provider.js'
import { invalidateApprovalModeCache } from '../agent/approval-host.js'
import { notifySettingsChanged } from '../settings/runtime-settings.js'
import { C } from '../../shared/app-config.js'

/** 恢复出厂执行互斥（设置页 IPC 与对话 factoryReset 执行器共用同一把进程级闸门） */
let factoryResetRunning = false

export function isFactoryResetRunning(): boolean {
  return factoryResetRunning
}

export function markFactoryResetRunning(running: boolean): void {
  factoryResetRunning = running
}

export async function applyFactoryResetRuntimeRefresh(windowManager: WindowManager): Promise<void> {
  // 常量覆盖层随清盘回到出厂：进程内快照重载；主题内存态从刚复位后的配置重新对账
  reloadAppConstants()
  // 审批设置段已被清空：必须让在途旧读取与进程内缓存一起失效，否则 full/manual 会残留到下一次工具调用。
  invalidateApprovalModeCache()
  await initThemeFromConfig()
  // 技能目录随清盘回到出厂种子：官方注册表缓存必须失效，否则旧技能清单仍在内存里；
  // 广播让两个对话宿主的技能面板立即重读（幂等，重复调用无副作用）
  invalidateSkillCatalog()
  windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
  windowManager.broadcastRendererConfigChanged({ kind: 'approvalMode' })
  // 通知设置订阅者时使用恢复出厂后的常量真源，避免覆盖层旧 namespace 残留。
  notifySettingsChanged(C().approval.settingsNamespace)
}
