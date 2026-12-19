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

/** turn 非正常结束（blocked/interrupted 等）且无任何可见产出时的明确错误文案。
 *  替代泛化的「未收到 AI 回复内容」，让用户据实排查（如 blocked 多为路径权限拦截）；
 *  completed/max-tokens/aborted/unknown 各有既有路径或无额外信息，回退通用文案。 */
export function turnEndFailureMessage(reason: string | undefined): string {
  switch (reason) {
    case 'blocked':
      return '本轮被安全策略拦截，未产生回复：请检查代理读写范围与工具权限设置'
    case 'interrupted':
      return '本轮被中断，未产生回复：请重试'
    case 'error':
      return '模型运行出错，未产生回复：请重试或检查供应商配置'
    default:
      return '未收到 AI 回复内容'
  }
}

/** 空产出（无文本、无提案、无文件变更）时的错误文案：按优先级拆解——
 *  模型调用失败 > 输出截断 > turn 非正常结束（走 turnEndFailureMessage），每级各据实报告。 */
export function emptyOutputErrorMessage(
  runError: { message: string; code?: string } | undefined,
  outputTruncated: boolean,
  lastTurnEndReason: string | undefined,
): string {
  if (runError) return `模型调用失败：${describeModelFailure(runError)}`
  // 整轮输出预算被耗尽（推理吃满/正文前截断）且续写仍无产出：如实上报截断，
  // 泛化的「未收到 AI 回复内容」会掩盖真实原因（模型其实回复了，只是产出全部落在被截断的思考里）
  if (outputTruncated) return '模型输出达到长度上限被截断，未产生可见回复：可在设置中调高该模型的 maxTokens 后重试'
  return turnEndFailureMessage(lastTurnEndReason)
}
