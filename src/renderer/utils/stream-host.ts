// 流式消息宿主（右侧对话面板与悬浮写作助手共用的编排层）。
// 两个会话容器的「查找消息 → 终态守卫 → 早到缓冲 → 归约 → 任务终态迁移」此前逐行复制
// （8 组函数、注释互称「与另一侧一致」靠人肉对齐），统一收敛到此；
// store 侧只注入各自差异：消息查找、任务簿记、错误文案装饰、活动任务状态迁移。
// 本模块不依赖 Vue/Pinia，便于单测。
import type { ChatMessage, ChatState } from '@shared/types'
import type { ReasoningPayload, SubSessionEventPayload, ToolEventPayload } from '@shared/types/agent'
import {
  appendTextToMessage,
  applyReasoningToMessage,
  applySubSessionEventToMessage,
  applyToolEventToMessage,
  failMessageStream,
  finishMessageStream,
  type StreamEventBuffers,
} from './message-stream'

export interface StreamHostHooks {
  /** 按任务定位归属的助手消息；未创建（早到事件）返回 undefined */
  findMessage(taskId: string): ChatMessage | undefined
  /** 按 subTaskId 跨消息定位既有子会话卡片（父轮结束后后台子代理在续行轮才结算：
   *  终态旧消息里的卡片同样要能收到 done/error 回写，不能按新 taskId 另起一张或丢弃） */
  findSubSessionMessage?(subTaskId: string): ChatMessage | undefined
  /** 早到事件无归属消息时按需建合成宿主（确认卡委派直执行等无父对话任务的合成流；
   *  子会话 start 相携带 label，主通道事件（文本/思考/工具）不带；缺省保持早到缓冲行为） */
  ensureStreamingMessage?: (taskId: string, label?: string) => void
  /** 任务簿记释放：终态/孤儿/迟到事件的每条路径都会调用（如 floatingTasks.delete） */
  releaseTask?(taskId: string): void
  /** 错误文案装饰（chat 侧经 failureMessage 分类前缀；floating 侧调用方已分类，缺省原样） */
  decorateError?(error: string): string
  /** taskId 是否为宿主当前活动任务（活动任务的终态才迁移宿主全局状态） */
  isActiveTask(taskId: string): boolean
  /** 活动任务终态迁移：next 为宿主算好的目标状态（done/error/aborted） */
  onTaskSettled(taskId: string, next: Extract<ChatState, 'done' | 'error' | 'aborted'>): void
  /** 消息流被改动后的轻量通知（每次实际变更调一次）：宿主据此推进转录脏标记，
   *  无需为持久化对整棵消息树开 deep watch（流式逐 delta 的全树遍历是热路径开销） */
  onMutated?: () => void
  /** 诊断日志标签（DEV 构建逐事件留痕；生产构建整段被 tree-shake） */
  logLabel?: string
}

interface StreamHost {
  appendDelta(taskId: string, delta: string): void
  appendReasoning(payload: ReasoningPayload): void
  appendToolEvent(payload: ToolEventPayload): void
  appendSubSessionEvent(payload: SubSessionEventPayload): void
  /** 消息创建后统一冲刷该任务的早到缓冲事件（严格按入队顺序回放） */
  flushPendingEvents(taskId: string): void
  /** 完成一条流式消息；返回是否真正定格了一条在制消息（false = 无归属消息或消息已终态） */
  markStreamingDone(taskId: string, finishReason?: 'stop' | 'aborted', truncated?: boolean): boolean
  /** 定格一条流式消息为错误终态；返回是否真正定格了一条在制消息。
   *  参数序与 markStreamingDone 统一为 taskId 开头（三个 string 参数同型，换序 TS 不可拦截，
   *  此前 error 开头与 done 路径不一致属漂移面） */
  markStreamingError(taskId: string, error: string): boolean
}

const isTerminal = (msg: ChatMessage): boolean => msg.streamState === 'done' || msg.streamState === 'error'

/** 按 subTaskId 跨消息查找既有子会话卡片的承载消息（legacy 镜像仍在时优先命中；时间线为唯一真源） */
export function findMessageWithSubSession(messages: readonly ChatMessage[], subTaskId: string): ChatMessage | undefined {
  return messages.find(message =>
    message.subSessions?.some(sub => sub.subTaskId === subTaskId) === true
    || message.timeline?.some(item => item.kind === 'sub' && item.sub.subTaskId === subTaskId) === true)
}

export function createStreamHost(buffers: StreamEventBuffers, hooks: StreamHostHooks): StreamHost {
  const label = hooks.logLabel ? `[${hooks.logLabel}]` : '[stream-host]'
  /** DEV 构建逐事件诊断留痕；调用点静态门控，生产构建连同参数构造一起被 tree-shake */
  function log(message: string) {
    console.log(`${label} ${message}`)
  }

  function appendDelta(taskId: string, delta: string) {
    let msg = hooks.findMessage(taskId)
    if (!msg) {
      // 合成宿主（直执行卡主通道中继）：首个早到事件即建流式消息，实时输出不再滞留缓冲
      hooks.ensureStreamingMessage?.(taskId)
      msg = hooks.findMessage(taskId)
    }
    if (msg && msg.streamState === 'streaming') {
      appendTextToMessage(msg, delta)
      hooks.onMutated?.()
      if (import.meta.env.DEV) log(`appendDelta taskId=${taskId} len=${delta.length} total=${msg.content.length}`)
    } else if (msg) {
      // 终态消息：丢弃迟到 delta，避免缓冲内存泄漏
      if (import.meta.env.DEV) log(`appendDelta taskId=${taskId} terminal state, delta discarded`)
    } else {
      buffers.pushDelta(taskId, delta)
      if (import.meta.env.DEV) log(`appendDelta taskId=${taskId} buffered (no msg)`)
    }
  }

  function appendReasoning(payload: ReasoningPayload) {
    let msg = hooks.findMessage(payload.taskId)
    if (!msg) {
      hooks.ensureStreamingMessage?.(payload.taskId)
      msg = hooks.findMessage(payload.taskId)
    }
    if (!msg) {
      buffers.pushReasoning(payload)
      if (import.meta.env.DEV) log(`appendReasoning taskId=${payload.taskId} buffered (no msg)`)
      return
    }
    if (isTerminal(msg)) {
      if (import.meta.env.DEV) log(`appendReasoning taskId=${payload.taskId} terminal state, discarded`)
      return
    }
    if (import.meta.env.DEV) log(`appendReasoning taskId=${payload.taskId} len=${payload.delta.length}`)
    applyReasoningToMessage(msg, payload)
    hooks.onMutated?.()
  }

  function appendToolEvent(payload: ToolEventPayload) {
    let msg = hooks.findMessage(payload.taskId)
    if (!msg) {
      hooks.ensureStreamingMessage?.(payload.taskId)
      msg = hooks.findMessage(payload.taskId)
    }
    if (!msg) {
      buffers.pushTool(payload)
      if (import.meta.env.DEV) log(`appendToolEvent taskId=${payload.taskId} buffered (no msg) tool=${payload.tool}`)
      return
    }
    if (isTerminal(msg)) {
      if (import.meta.env.DEV) log(`appendToolEvent taskId=${payload.taskId} terminal state, discarded`)
      return
    }
    if (import.meta.env.DEV) log(`appendToolEvent taskId=${payload.taskId} tool=${payload.tool} phase=${payload.phase} success=${payload.success}`)
    applyToolEventToMessage(msg, payload)
    hooks.onMutated?.()
  }

  function appendSubSessionEvent(payload: SubSessionEventPayload) {
    // 既有卡片优先：后台子代理可能跨父轮结算（事件 taskId 已切到续行观察者任务，承载消息在上一轮且已终态）
    const existing = payload.subTaskId ? hooks.findSubSessionMessage?.(payload.subTaskId) : undefined
    if (existing) {
      applySubSessionEventToMessage(existing, payload)
      hooks.onMutated?.()
      return
    }
    let msg = hooks.findMessage(payload.taskId)
    if (!msg && payload.phase === 'start') {
      // 合成子会话流（确认卡委派执行）：无父对话任务，宿主按需建流式消息承载卡片；
      // 未注册 ensure 的宿主（右侧对话/浮窗）保持早到缓冲行为
      hooks.ensureStreamingMessage?.(payload.taskId, payload.label)
      msg = hooks.findMessage(payload.taskId)
    }
    if (!msg) {
      // 主进程不保证子会话事件晚于助手消息创建，先缓冲后补发
      buffers.pushSubSession(payload)
      if (import.meta.env.DEV) log(`appendSubSessionEvent taskId=${payload.taskId} buffered (no msg)`)
      return
    }
    if (isTerminal(msg)) {
      if (import.meta.env.DEV) log(`appendSubSessionEvent taskId=${payload.taskId} terminal state, discarded`)
      return
    }
    applySubSessionEventToMessage(msg, payload)
    hooks.onMutated?.()
  }

  function flushPendingEvents(taskId: string) {
    buffers.flush(taskId, {
      delta: delta => appendDelta(taskId, delta),
      reasoning: payload => appendReasoning(payload),
      tool: payload => appendToolEvent(payload),
      subSession: payload => appendSubSessionEvent(payload),
    })
  }

  function markStreamingDone(taskId: string, finishReason: 'stop' | 'aborted' = 'stop', truncated = false): boolean {
    const msg = hooks.findMessage(taskId)
    let settled = false
    if (msg) {
      // 终态守卫（与 markStreamingError 对称）：中止失败置 error 后主进程任务仍在跑，
      // 其迟到 DONE 不得把 error 消息覆盖回 done（否则错误提示行消失、状态不一致）
      if (isTerminal(msg)) {
        if (import.meta.env.DEV) log(`markStreamingDone taskId=${taskId} terminal state, done discarded`)
        hooks.releaseTask?.(taskId)
        return false
      }
      // done 到达时若无任何可见产出，finishMessageStream 标记为失败并提供重试入口
      finishMessageStream(msg, finishReason)
      if (finishReason === 'stop' && !truncated) {
        const startedAt = Date.parse(msg.timestamp)
        if (Number.isFinite(startedAt)) msg.durationMs = Math.max(1000, Date.now() - startedAt)
      }
      if (truncated) msg.truncated = true
      hooks.onMutated?.()
      settled = true
    } else {
      // 无归属消息的终态（孤儿任务）：整轮流式事件已滞留缓冲且永无消息可冲刷，
      // 按 taskId 丢弃，避免滞留到 newSession/switchAgent 的全量 clear()
      buffers.discard(taskId)
    }
    if (import.meta.env.DEV) log(`markStreamingDone taskId=${taskId} finishReason=${finishReason} settled=${settled}`)
    hooks.releaseTask?.(taskId)
    if (hooks.isActiveTask(taskId)) {
      let next: Extract<ChatState, 'done' | 'error' | 'aborted'> = 'done'
      if (msg?.streamState === 'error') next = 'error'
      else if (finishReason === 'aborted') next = 'aborted'
      hooks.onTaskSettled(taskId, next)
    }
    return settled
  }

  function markStreamingError(taskId: string, error: string): boolean {
    const msg = hooks.findMessage(taskId)
    // DEV 日志截断上限 100 为诊断留痕的内部约定（非用户可见文案/协议常量），维持现状注明：
    // 完整错误已在消息 failureReason 落盘，日志仅需可读前缀
    if (import.meta.env.DEV) log(`markStreamingError taskId=${taskId} error="${error.slice(0, 100)}"`)
    if (msg && isTerminal(msg)) {
      // 中止竞态：本地已置终态（如 abortChat 的 markStreamingDone('aborted')）后，
      // 主进程迟到的 AGENT_ERROR 不得把已完成/已中止的消息覆盖为 error 态并弹出重试按钮
      hooks.releaseTask?.(taskId)
      return false
    }
    if (msg) {
      failMessageStream(msg, hooks.decorateError ? hooks.decorateError(error) : error)
      hooks.onMutated?.()
    } else {
      // 同 markStreamingDone：孤儿任务的缓冲事件按 taskId 丢弃
      buffers.discard(taskId)
    }
    hooks.releaseTask?.(taskId)
    if (hooks.isActiveTask(taskId)) hooks.onTaskSettled(taskId, 'error')
    return Boolean(msg)
  }

  return {
    appendDelta,
    appendReasoning,
    appendToolEvent,
    appendSubSessionEvent,
    flushPendingEvents,
    markStreamingDone,
    markStreamingError,
  }
}
