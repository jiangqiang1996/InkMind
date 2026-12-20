// IPC 事件所属作品的项目类型裁决：优先使用作品记录里固化的 kind（目录被全删也保持类型），
// 记录缺失/读取失败/列表页等无作品场景回退目录事实，最终缺省按小说项目处理。
import type { WindowManager } from '../window-manager.js'
import { getAppConfigPath, getWorkspaceRoot } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import { resolveProjectKind } from '../fs/project-kind.js'
import type { WorkKind } from '../../shared/work-kind.js'

export async function projectKindOfEvent(
  windowManager: WindowManager,
  event: { sender?: unknown } | null | undefined,
  cwd: string,
): Promise<WorkKind> {
  try {
    const sender = event?.sender as Electron.WebContents | undefined
    const novelId = sender && typeof windowManager.getNovelIdByWebContents === 'function'
      ? windowManager.getNovelIdByWebContents(sender)
      : null
    const root = novelId ? await getWorkspaceRoot() : null
    if (root && novelId) {
      const record = await getNovelRecord(root, novelId, getAppConfigPath()).catch(() => null)
      if (record) return resolveProjectKind(record, cwd)
    }
  } catch {
    // 回落目录事实
  }
  return resolveProjectKind(null, cwd)
}
