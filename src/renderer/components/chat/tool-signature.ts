import type { ToolEventSummary } from '@shared/types'

/** 工具结果签名：工具条目完成时就地 Object.assign 写入 phase/success/resultSummary，
 *  toolEvents/timeline 长度均不变，须逐工具项跟踪 phase:resultSummary.length 才能触发
 *  pinned 跟随滚动，消除以工具结果收尾且无后续文本的回合停在视口外
 *  （ChatMessageList 与 SubSessionView 共用，单一来源） */
export function toolSignature(tools: ToolEventSummary[] | undefined): string {
  return (tools ?? []).map(tool => `${tool.phase}:${tool.resultSummary?.length ?? 0}`).join(',')
}
