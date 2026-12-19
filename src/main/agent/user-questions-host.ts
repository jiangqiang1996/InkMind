// 官方问答栈宿主桥：按 novel/task 单飞接纳提问，终态（作答/取消/关窗）统一结算。
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { C } from '../../shared/app-config.js'
import type { QuestionAskedPayload, QuestionAnswerItem, QuestionSettledPayload } from '../../shared/types/agent.js'
import { getAgentIdentity } from './dsh-tools.js'
import { writeLog } from '../logger.js'
import type { WindowManager } from '../window-manager.js'
import { sendRendererEvent } from '../renderer-events.js'

import { describeError } from '../../shared/error-text.js'
/** 官方 AskUserQuestionRequest 的宿主消费子集（seam 类型面不进依赖，形状按官方 types.d.ts 声明） */
interface AskUserQuestionRequestLike {
  questions: Array<{
    id: string
    question: string
    detail?: string
    header?: string
    options?: Array<{ label: string; description?: string }>
    multiSelect?: boolean
  }>
  agent?: Agent
  signal?: AbortSignal
}

interface PendingRequest {
  novelId: string
  /** 对话宿主面（列表窗 / 小说窗）：作答归属窗口的裁决依据，与推送路由同源 */
  hostSurface: 'list' | 'novel'
  scopeKey: string
  resolve: (answers: QuestionAnswerItem[]) => void
  reject: (reason: unknown) => void
  settle: (reason: QuestionSettledPayload['reason']) => void
  /** abort 监听收口：正常作答/关窗结算时摘除，防闭包随会话级 signal 线性累积 */
  signal?: AbortSignal
  onAbort?: () => void
}

let windowManager: WindowManager | null = null
const pending = new Map<string, PendingRequest>()
/** novel/task → requestId：同一会话只允许一个在途提问，避免模型 Promise 无限悬挂。 */
const activeByScope = new Map<string, string>()

export function attachUserQuestionsWindowManager(manager: WindowManager): void {
  windowManager = manager
}

/** 窗口关闭收口：该小说的在途问答按取消结算。列表窗宿主的跨书委派不因目标书窗口关闭被误杀
 *  （与 approval-host 同口径：只取消宿主面为小说窗的请求）。 */
export function cancelQuestionsForNovel(novelId: string): void {
  for (const [requestId, entry] of [...pending]) {
    if (entry.novelId !== novelId || entry.hostSurface !== 'novel') continue
    const settled = settleEntry(requestId, 'cancelled')
    settled?.reject(abortError())
  }
}

/** 结算收口单一实现：删条目、释放 novel/task 单飞、摘 abort 监听、推终态。 */
function settleEntry(requestId: string, reason: QuestionSettledPayload['reason']): PendingRequest | undefined {
  const entry = pending.get(requestId)
  if (!entry) return undefined
  pending.delete(requestId)
  if (activeByScope.get(entry.scopeKey) === requestId) activeByScope.delete(entry.scopeKey)
  if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
  entry.settle(reason)
  return entry
}

export function pendingNovelOf(requestId: string): string | null {
  return pending.get(requestId)?.novelId ?? null
}

/** 待答请求的对话宿主面（与推送路由同源）：作答归属窗口必须按它裁决 */
export function pendingHostSurfaceOf(requestId: string): 'list' | 'novel' | null {
  return pending.get(requestId)?.hostSurface ?? null
}

export function resolveQuestion(requestId: string, answers: QuestionAnswerItem[]): boolean {
  const entry = settleEntry(requestId, 'answered')
  if (!entry) return false
  entry.resolve(answers)
  return true
}

/** 用户放弃整组问题：按 cancelled 结算并让等待中的提问 Promise 以取消错误收束。 */
export function cancelQuestion(requestId: string): boolean {
  const entry = settleEntry(requestId, 'cancelled')
  if (!entry) return false
  entry.reject(Object.assign(new Error(C().uiMessages.questionCancelledByUser), {
    name: 'UserQuestionError',
    code: 'ASK_ABORTED',
  }))
  return true
}

function abortError(): Error {
  return Object.assign(new Error(C().uiMessages.questionCancelled), {
    name: 'UserQuestionError',
    code: 'ASK_ABORTED',
  })
}

function questionError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'UserQuestionError',
    code: 'ASK_ABORTED',
  })
}

export function attachUserQuestionsAnswerer(ctx: Context): void {
  ctx.on('user-questions/request', (request: AskUserQuestionRequestLike) => {
    const identity = getAgentIdentity(request.agent)
    if (!identity) {
      writeLog('warn', 'main', '[user-questions] 提问缺少代理身份，拒绝')
      return Promise.reject(abortError())
    }
    // 工作流节点会话 / 非交互会话绝不得向渲染端推送问答卡：宿主 seam 兜底直接拒绝
    if (identity.workflowScope || identity.questionsVisible === false || identity.approvalExempt === true) {
      writeLog('warn', 'main', `[user-questions] 非交互会话提问已拒绝 agent=${identity.agentId}`)
      return Promise.reject(abortError())
    }
    // 全局助手身份在部分运行时没有 novelId；锚定到全局会话，WindowManager 会路由到列表窗。
    const novelId = identity.scope.novelId || C().globalAssistant.sessionId
    const taskId = identity.scope.taskId || identity.scope.sessionId || 'session'
    // 对话面与文件域解耦：委派会话的文件域是目标小说，对话面却是列表窗的全局助手面板。
    // 按 novelId 取 webContents 会把列表窗发起的提问投到小说窗口——用户在列表窗看不到问题、
    // 也答不了，对话被劈成两半。单飞键须含 hostSurface：两个不同小说的委派都在列表窗对话，
    // 只按 novelId 分区会让它们互相判「同一会话已有在途提问」而拒掉后一个
    const hostSurface = identity.scope.hostSurface ?? (novelId === C().globalAssistant.sessionId ? 'list' : 'novel')
    const scopeKey = `${hostSurface} ${novelId}\u0000${taskId}`
    const webContents = windowManager?.getConversationHostWebContents(novelId, hostSurface) ?? null
    if (!webContents) {
      writeLog('warn', 'main', `[user-questions] 提问无归属窗口，拒绝 novelId=${novelId} host=${hostSurface} questions=${request.questions.length}`)
      return Promise.reject(abortError())
    }
    if (activeByScope.has(scopeKey)) {
      writeLog('warn', 'main', `[user-questions] 同一会话已有在途提问，拒绝新请求 novel=${novelId} task=${taskId}`)
      return Promise.reject(questionError(C().uiMessages.aiMutexBusy))
    }

    const requestId = randomUUID()
    const payload: QuestionAskedPayload = {
      requestId,
      taskId: identity.scope.taskId ?? '',
      agentId: identity.agentId,
      hostSurface,
      ownerNovelId: novelId,
      questions: request.questions.map(question => ({
        id: question.id,
        question: question.question,
        ...(question.detail !== undefined ? { detail: question.detail } : {}),
        ...(question.header !== undefined ? { header: question.header } : {}),
        ...(question.options ? { options: question.options } : {}),
        ...(question.multiSelect !== undefined ? { multiSelect: question.multiSelect } : {}),
      })),
    }
    return new Promise<{ answers: QuestionAnswerItem[] }>((resolve, reject) => {
      const settle = (reason: QuestionSettledPayload['reason']): void => {
        try {
          if (!webContents.isDestroyed()) {
            sendRendererEvent(webContents, C().ipcChannels.AGENT_QUESTION_SETTLED, { requestId, reason } satisfies QuestionSettledPayload)
          }
        } catch (err) {
          writeLog('warn', 'main', `[user-questions] 终态推送失败 requestId=${requestId}: ${describeError(err)}`)
        }
      }
      const entry: PendingRequest = { novelId, hostSurface, scopeKey, resolve: answers => resolve({ answers }), reject, settle }
      const onAbort = (): void => {
        const settled = settleEntry(requestId, 'cancelled')
        settled?.reject(abortError())
      }
      entry.signal = request.signal
      entry.onAbort = onAbort
      pending.set(requestId, entry)
      activeByScope.set(scopeKey, requestId)
      // signal 在注册前已 aborted 时浏览器不会补发事件，必须显式收口。
      // 注册之后的同步段没有让出点，不存在注册后瞬间转 aborted 的中间态：
      // 期间真的 abort，事件也会在监听器上同步触发 onAbort，无需再补一次检查。
      if (request.signal?.aborted) {
        onAbort()
        return
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      if (!sendRendererEvent(webContents, C().ipcChannels.AGENT_QUESTION_ASKED, payload)) {
        writeLog('warn', 'main', `[user-questions] 提问推送失败 requestId=${requestId}: 渲染窗口不可用`)
        settleEntry(requestId, 'cancelled')?.reject(abortError())
        return
      }
      writeLog('info', 'main', `[user-questions] 提问已推送 requestId=${requestId} novel=${novelId} task=${payload.taskId} questions=${request.questions.length}`)
    })
  })
}
