// 内置斜杠命令执行（/compact、/goal）：命令面由主进程直接处理，输出以转录消息插入消息流。
// ChatInput 的发送入口与 ContextUsage 的压缩按钮共用单一实现：流式期节流提示、失败中文 toast。
import type { AgentRunCommandRequest } from '@shared/types/agent'
import type { useChatStore } from '../stores/chat'
import { useAgentGoalStore } from '../stores/agent-goal'
import { discreteMessage, discreteWarnThrottled } from './discrete'
import { describeThrown } from '../utils/errors'
import { C } from '@shared/app-config'

type ChatStore = ReturnType<typeof useChatStore>

/** 执行内置命令：输出经 chat store 以转录消息插入消息流；失败弹中文 toast。返回 true 表示已受理 */
export async function runBuiltinCommand(
  chatStore: ChatStore,
  rawText: string,
  command: AgentRunCommandRequest['command'],
  input?: string,
): Promise<boolean> {
  // 与 sendMessage 守卫共用会话互斥：首个 await 前占用，覆盖流式、重复点击和普通发送竞态。
  if (!chatStore.beginCommand()) {
    discreteWarnThrottled('chat-busy', C().uiMessages.aiMutexCommand)
    return false
  }
  const agentGoalStore = useAgentGoalStore()
  try {
    const result = await agentGoalStore.runCommand({ sessionId: chatStore.sessionId, command, input })
    if (result.success) {
      chatStore.appendCommandTranscript(rawText, result.output || `命令 /${command} 已执行`)
      return true
    }
    discreteMessage?.error(result.error || `命令 /${command} 执行失败`)
    return false
  } catch (e) {
    discreteMessage?.error(describeThrown(e, `命令 /${command} 执行失败`))
    return false
  } finally {
    chatStore.endCommand()
  }
}
