// 悬浮助手窗口几何与拖动会话（FloatingAssistant.vue 域内常量与公共逻辑，单一来源）
import { C } from '@shared/app-config'

/** 悬浮窗几何取值快照（调用方在 setup 期取一次；禁止模块顶层调 C()） */
export function dockGeometry() {
  return C().floatingDock
}

/** 位置/尺寸的 localStorage 记忆键前缀：字面量单一来源 C().storageKeys
 *  （dockPosPrefix/dockSizePrefix，跨文件协议常量），实际键按小说 ID 派生
 *  （dockPosStorageKey/dockSizeStorageKey）。
 *  多个小说窗口同源共享 localStorage，全局单键会互相覆盖几何（窗口 A 拖动落盘后
 *  窗口 B 以自身视口钳制结果覆写同键），故键必须携带小说维度隔离 */
// 键前缀仅本文件的派生函数消费（FloatingAssistant 走 dockPosStorageKey/dockSizeStorageKey）：
// 收窄为模块内函数，防止外部绕过派生函数直拼全局单键（多小说窗口互相覆盖几何）
function dockPosKeyPrefix(): string {
  return C().storageKeys.dockPosPrefix
}

function dockSizeKeyPrefix(): string {
  return C().storageKeys.dockSizePrefix
}

/** 按小说 ID 派生位置记忆键（与 EditorLayout recentStorageKey 同口径：路由参数缺省回退占位名） */
export function dockPosStorageKey(novelId: string): string {
  return `${dockPosKeyPrefix()}:${novelId}`
}

/** 按小说 ID 派生尺寸记忆键 */
export function dockSizeStorageKey(novelId: string): string {
  return `${dockSizeKeyPrefix()}:${novelId}`
}

/** 悬浮窗位置（视口坐标 px） */
export interface DockPosition { x: number; y: number }
/** 悬浮窗尺寸（px） */
export interface DockSize { w: number; h: number }

