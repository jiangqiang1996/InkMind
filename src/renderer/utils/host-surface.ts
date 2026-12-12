// 本窗对话宿主面判定（审批卡与问答卡共用，单一实现）。
// 单一真源是路由 hash 的顶层段——列表窗为 `#/`，小说窗为 `#/novel/<id>`。
// 与主进程 window-manager 的投递路由一一对应，改路由形态时两处必须同步。
import { C } from '@shared/app-config'

type HostSurface = 'list' | 'novel'

export function ownHostSurface(): HostSurface {
  return window.location.hash.includes(C().routes.novelPrefix) ? 'novel' : 'list'
}
