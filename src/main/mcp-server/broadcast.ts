// 对外 MCP 写入侧的渲染层广播（自服务面改配置/代理/技能后让已打开的窗口立即刷新）。
//
// 复用窗口管理器登记：未登记（窗口管理器不可用，如单测或应用退出后）静默 no-op——
// 磁盘已是权威，渲染层下次打开自然会读到新状态，广播只是「立即看到」。
import type { WindowManager } from '../window-manager.js'
import type { RendererConfigChangedPayload } from '../../shared/types/index.js'

type ConfigChangeKind = RendererConfigChangedPayload['kind']

let managerRef: WindowManager | null = null

/** 登记窗口管理器（MCP 服务启动时注入） */
export function attachBroadcastWindowManager(manager: WindowManager | null): void {
  managerRef = manager
}

/** 广播配置变更：kind 指明变更域（工具/技能绑定 → skillBindings，自定义代理 → customAgents）。
 *  无窗口时静默 no-op */
export function broadcastConfigChanged(kind: ConfigChangeKind = 'skillBindings'): void {
  managerRef?.broadcastRendererConfigChanged({ kind })
}

/** 广播小说列表变更（建书等改变列表的写入）：无窗口时静默 no-op */
export function broadcastNovelsChanged(): void {
  managerRef?.broadcastNovelsChanged()
}
