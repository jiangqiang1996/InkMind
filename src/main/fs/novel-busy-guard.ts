// 小说级「在途任务」守卫（破坏性操作的前置忙判定，与 settings 的迁移/恢复出厂守卫同族）：
// 流水线活动运行（内存登记 + 跨进程磁盘租约）、在途导入（内存登记 + 记录态）与无窗后台会话
// （跨书委派 / 流水线引擎经 backgroundCwd 登记）都在写小说目录；删盘后这些写入会把已删目录
// 逐段重建为孤儿目录，运行继续空烧 token。删除入口（列表页 IPC / CLI）必须在删盘前统一裁决。
// 关窗只能中止小说窗口内的会话任务，覆盖不到上述三条无窗车道——守卫是主进程的权威防线，
// 渲染层的置灰与二次确认不构成执法（IPC 直调与 CLI 都绕不过主进程）。
import type { WindowManager } from '../window-manager.js'
import { hasActiveRun } from '../pipeline/run-registry.js'
import { hasForeignLiveLease } from '../pipeline/records.js'
import { hasForeignLiveTaskLease } from './background-lease.js'
import { isImportRunning } from '../agent/import-staging.js'
import { C } from '../../shared/app-config.js'
import type { NovelItem } from '../../shared/types/index.js'

/** 本进程内在途判定（三个内存登记表）：流水线活动运行 / 在途导入 / 无窗后台会话（委派与流水线引擎）。
 *  CLI 进程没有 windowManager 与任务登记，传 null 即只作内存表空判（无窗车道在 CLI 内不可并发）。 */
function isNovelBusyInProcess(novelId: string, windowManager: WindowManager | null | undefined): boolean {
  return hasActiveRun(novelId) || isImportRunning(novelId) || (windowManager?.hasBackgroundCwd?.(novelId) ?? false)
}

/** 单本在途判定（本进程内存登记 + 跨进程磁盘租约/导入态）：删除守卫与工作空间迁移/恢复出厂
 *  守卫共用同一裁决，避免两处漏掉后台会话/跨进程任务。record.path 损坏时无租约可读，按不忙处理。 */
export async function isNovelBusy(
  record: Pick<NovelItem, 'id' | 'path' | 'importState'>,
  windowManager: WindowManager | null | undefined,
): Promise<boolean> {
  if (isNovelBusyInProcess(record.id, windowManager)) return true
  if (record.importState === 'importing') return true
  if (typeof record.path !== 'string' || !record.path) return false
  if (await hasForeignLiveLease(record.path)) return true
  return hasForeignLiveTaskLease(record.path)
}

/** 工作空间级在途判定：任一本小说命中在途车道即忙（记录 id 非字符串损坏条目跳过） */
export async function isAnyNovelBusy(
  novels: ReadonlyArray<Pick<NovelItem, 'id' | 'path' | 'importState'>>,
  windowManager: WindowManager | null | undefined,
): Promise<boolean> {
  for (const novel of novels) {
    if (typeof novel.id !== 'string' || !novel.id) continue
    if (await isNovelBusy(novel, windowManager)) return true
  }
  return false
}

/** 删除守卫的统一裁决（逐本调用）：命中任一在途车道返回中文原因（constants 单源），否则 null。
 *  record.importState 的 importing 是导入在途的磁盘信号——除本进程登记外，它还覆盖其它进程
 *  （CLI 与桌面端可并存）里正在跑的导入（其内存登记在本进程不可见）；崩溃残留的 importing
 *  已被 GUI 启动自愈归一，正常运行期磁盘上出现 importing 即有真实在途导入。
 *  跨进程流水线按运行目录租约心跳判定（lease.json 的 PID + 心跳时效，崩溃残留自动失效）；
 *  无窗后台会话（跨书委派 / chat）按 background-tasks 租约判定——这两条车道此前只有发起
 *  进程的内存登记（backgroundCwd），GUI 委派运行期间 CLI 删书不被拦截，删盘后运行把已删
 *  目录逐段重建为孤儿目录。 */
export async function findNovelDeletionBlockReason(
  record: NovelItem,
  windowManager: WindowManager | null | undefined,
): Promise<string | null> {
  return (await isNovelBusy(record, windowManager)) ? C().novelListUi.deleteDialog.busyHint : null
}
