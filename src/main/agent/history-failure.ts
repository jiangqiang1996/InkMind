// 版本历史部分成功（磁盘已写入、仅历史提交失败）的统一摘要：章节事务与剧本事务共用一份实现。
// version-repository.write 直接抛带哨兵前缀的普通 Error（writer 车道的 WriteOkHistoryFailedError
// 同样命中该前缀）；两种形态都在这里归一成可记账的摘要，调用方据此照常推送文件变更并回填观察台账。
import type { FileChangeSummary } from '../../shared/types/index.js'
import { isWriteOkHistoryFailed } from './agent-write.js'
import { lineChanges } from './version-paths.js'

export function historyFailureOf(
  error: unknown,
  fallback: { filePath: string; before: string; after: string; taskId: string },
): { fileChange: FileChangeSummary; message: string } | null {
  if (!isWriteOkHistoryFailed(error)) return null
  const message = error instanceof Error ? error.message : String(error)
  const changes = lineChanges(fallback.before, fallback.after)
  return {
    fileChange: {
      versionId: '',
      filePath: fallback.filePath,
      operation: 'replace',
      addedLines: changes.addedLines,
      removedLines: changes.removedLines,
      lineChanges: changes.addedLines + changes.removedLines,
      taskId: fallback.taskId,
    },
    message,
  }
}
