// 「丢弃这段对话会回滚哪些文件」的唯一实现（工作台右栏对话与全局助手共用）。
//
// 口径：从被操作的用户消息起（含）到末尾，只统计助手消息上的版本化写入（fileChanges 带 versionId），
// 按文件路径聚合增删行数；messageCount 是被丢弃的消息条数（文件影响面板的展示基数）。
// 纯函数：不改动入参，供两个宿主 store 与单测直接调用。
import type { ChatMessage, DiscardedFileEntry, DiscardedFilesPlan } from '@shared/types'

export function planDiscardedFiles(messages: readonly ChatMessage[], message: ChatMessage): DiscardedFilesPlan {
  const index = messages.findIndex(m => m.id === message.id)
  const range = index === -1 ? [] : messages.slice(index)
  const entries: DiscardedFileEntry[] = []
  for (let i = range.length - 1; i >= 0; i -= 1) {
    // 文件写入只挂在助手消息上（user 气泡不承载执行产物）
    if (range[i].role !== 'assistant') continue
    const changes = range[i].fileChanges ?? []
    for (let j = changes.length - 1; j >= 0; j -= 1) {
      const change = changes[j]
      if (!change.versionId) continue
      entries.push({
        versionId: change.versionId,
        filePath: change.filePath,
        addedLines: change.addedLines,
        removedLines: change.removedLines,
      })
    }
  }
  const files: DiscardedFilesPlan['files'] = []
  const byPath = new Map<string, DiscardedFilesPlan['files'][number]>()
  for (const entry of entries) {
    const existing = byPath.get(entry.filePath)
    if (existing) {
      existing.added += entry.addedLines
      existing.removed += entry.removedLines
    } else {
      const row = { path: entry.filePath, added: entry.addedLines, removed: entry.removedLines }
      byPath.set(entry.filePath, row)
      files.push(row)
    }
  }
  return { messageCount: range.length, entries, files }
}
