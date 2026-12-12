/** diff 对比右栏草稿：用户在对比框内的实时编辑只存于此模块级 Map，保存按钮才落盘。
 *  键为对比主体标识（版本 versionId），关闭对比标签即丢弃——同一文件的同一版本
 *  再次打开对比时右栏恒为该记录的历史基线内容。
 *  键格式契约由下方 versionDraftKey 构造器单一来源固化，消费方禁止手写前缀。
 *
 *  baseline 与 content 分开记：关闭标签前要能判断「右栏是否被改过」并提示，
 *  仅凭 content 无法区分「打开后未动过」与「改过但恰好与内容相等」的场景。 */
interface DiffDraftEntry {
  content: string
  baseline: string
}

const drafts = new Map<string, DiffDraftEntry>()

/** 版本对比草稿键（DiffViewer/EditorLayout 共用构造器，前缀契约单一来源） */
export function versionDraftKey(versionId: string): string {
  return `version:${versionId}`
}

export function getDiffDraft(key: string): string | undefined {
  return drafts.get(key)?.content
}

/** 登记对比基线（打开对比时调用）：已有草稿保留内容，基线刷新为本次版本的历史内容 */
export function setDiffBaseline(key: string, baseline: string): void {
  const existing = drafts.get(key)
  drafts.set(key, { content: existing?.content ?? baseline, baseline })
}

export function setDiffDraft(key: string, content: string): void {
  const existing = drafts.get(key)
  drafts.set(key, { content, baseline: existing?.baseline ?? content })
}

/** 右栏相对基线是否被改过（关闭标签前的确认判据） */
export function isDiffDraftDirty(key: string): boolean {
  const entry = drafts.get(key)
  return entry !== undefined && entry.content !== entry.baseline
}

export function dropDiffDraft(key: string): void {
  drafts.delete(key)
}
