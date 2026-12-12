// 模型调用失败文案的统一出口：把上游失败码翻成面向用户的中文可执行提示。
//
// 上下文窗口溢出（官方 CONTEXT_WINDOW_EXCEEDED）表示自动压缩（剪枝 + 最大平衡头部压缩 + 重试）
// 已经跑过仍放不下：给出「压缩会话 / 换更大窗口模型」这条唯一可执行路径，而不是透传上游英文原句。
// 其余失败码一律透传上游原句（不猜、不改写上游的失败原因）。
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { C } from '../../shared/app-config.js'

/**
 * 失败文案：按上游失败码映射为可执行提示（无匹配码时透传上游原句）。
 *
 * @param error - 上游失败（message 为上游原句，code 为分类码）
 * @returns 面向用户的中文失败文案
 */
export function describeModelFailure(error: { message: string; code?: string } | undefined): string {
  if (!error) return ''
  if (error.code === CONTEXT_WINDOW_EXCEEDED_CODE) return C().uiMessages.contextWindowExceeded
  return error.message
}
