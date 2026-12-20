// 全局助手确认卡存储（内存态）：四类全局变更（建书/设置/MCP/技能）的「模型工具建卡 → 用户确认 →
// 主进程异步执行」队列。安全姿态：模型只能创建待确认卡，执行入口只在
// IPC 层（用户点击确认）。确认即启动执行器并立刻返回 executing 态，全部状态迁移（executing →
// executed/failed）经变更监听推送列表窗——确认 IPC 若等待执行器返回，建书+后置任务这类长耗时
// 执行会把卡片钉死在 pending 态且渲染层 busy 锁死「中止执行」入口。
// 有意不持久化：确认卡是会话内的即时决策队列，应用重启后模型上下文（对话历史）仍在，
// 用户可让模型重新发起；持久化会让过期参数（如已被占用的书名）在重启后仍可被确认执行。
import { randomUUID } from 'node:crypto'
import type { GlobalActionCard, GlobalActionKind, GlobalActionParams } from '../../shared/types/global-assistant.js'
import { C } from '../../shared/app-config.js'

import { describeError } from '../../shared/error-text.js'
/** 执行器注册表：kind → 执行函数（ipc/global-assistant.ts 在模块装载时注入；
 *  store 本身零业务依赖，保持可单测。执行失败抛错由 confirm 入口捕获落 failed 态） */
type GlobalActionExecutor = (card: GlobalActionCard) => Promise<{ ok: boolean; message: string; novelId?: string }>

const executors = new Map<GlobalActionKind, GlobalActionExecutor>()

export function registerGlobalActionExecutor(kind: GlobalActionKind, executor: GlobalActionExecutor): void {
  executors.set(kind, executor)
}

/** 卡片状态变更监听（IPC 层转发 GLOBAL_ACTION_CHANGED 到列表窗）：创建与全部状态迁移共用 */
type ChangedListener = (card: GlobalActionCard) => void
const changedListeners = new Set<ChangedListener>()

/** 全量卡片表：id → card。内存单例（主进程生命周期），按会话归属隔离，列表窗关闭时全量清空 */
const cards = new Map<string, GlobalActionCard>()

interface SaveGlobalActionInput {
  sessionId: string
  kind: GlobalActionKind
  params: GlobalActionParams
  preview: string[]
}

/** 建卡入库（待确认态；入库即深拷贝的隔离口径见下）：
 *  入库即深拷贝——调用方持有 params/preview 原引用，确认前修改会让 UI 预览与实际执行漂移、
 *  甚至改变待确认目标。与本 store 全部读边界（list/get/start 返回 structuredClone）同口径隔离。 */
function insertCard(input: SaveGlobalActionInput): GlobalActionCard {
  const card: GlobalActionCard = {
    id: randomUUID(),
    sessionId: input.sessionId,
    kind: input.kind,
    label: C().globalAssistant.confirmCardLabels[input.kind] ?? input.kind,
    status: 'pending',
    params: structuredClone(input.params),
    preview: structuredClone(input.preview),
    createdAt: new Date().toISOString(),
  }
  cards.set(card.id, card)
  emitChange(card)
  return card
}

/** 创建待确认卡并广播；返回卡片副本（工具侧把 id/label 回给模型，供其在回复中引用） */
export function saveGlobalAction(input: SaveGlobalActionInput): GlobalActionCard {
  const card = insertCard(input)
  console.log(`[global-action] 确认卡已创建 id=${card.id} kind=${card.kind}`)
  return structuredClone(card)
}

/** 状态变更广播：仅当卡片仍在登记表时推送——executing 中被放弃的卡已出队，
 *  执行器收尾不得把它重新推回渲染层（upsert 语义会凭空复活已移除的卡） */
function emitChange(card: GlobalActionCard): void {
  if (cards.get(card.id) !== card) return
  for (const listener of changedListeners) {
    try { listener(structuredClone(card)) } catch (err) { console.warn('[global-action] 变更事件监听器执行失败（不中断）:', err) }
  }
}

export function onGlobalActionChanged(listener: ChangedListener): () => void {
  changedListeners.add(listener)
  return () => changedListeners.delete(listener)
}

/** 按会话列出确认卡（省略 sessionId 时返回全量，仅供诊断/测试）；创建序（Map 插入序）返回副本：
 *  渲染层列表与推送载荷不共享引用 */
export function listGlobalActions(sessionId?: string): GlobalActionCard[] {
  const list = sessionId === undefined
    ? [...cards.values()]
    : [...cards.values()].filter(card => card.sessionId === sessionId)
  return list.map(card => structuredClone(card))
}

/** 测试/诊断用：按 id 取确认卡快照；产品面只经推送与列表快照消费。 */
export function getGlobalAction(actionId: string): GlobalActionCard | null {
  const card = cards.get(actionId)
  return card ? structuredClone(card) : null
}

/** 执行器异步启动（确认执行与直执行共用）：跑完落 executed/failed 并广播终态。
 *  执行器缺失（IPC 模块未注册，防御态）按 failed 落地 */
function kickExecutor(card: GlobalActionCard): void {
  const executor = executors.get(card.kind)
  void (async () => {
    try {
      if (!executor) throw new Error(`确认卡类型无执行器: ${card.kind}`)
      const result = await executor({ ...card })
      card.status = result.ok ? 'executed' : 'failed'
      card.result = result
    } catch (err) {
      card.status = 'failed'
      card.result = { ok: false, message: describeError(err) }
    }
    card.settledAt = new Date().toISOString()
    console.log(`[global-action] 确认卡执行完成 id=${card.id} kind=${card.kind} status=${card.status} message=${card.result?.message ?? '-'}`)
    emitChange(card)
  })()
}

/** 确认执行：pending → executing（立即返回 + 推送）→ 执行器异步跑完落 executed/failed（再推送）。
 *  并发确认同卡：非 pending 态直接拒绝（返回 null 由调用方报「该操作正在执行中」） */
export function startGlobalAction(actionId: string, sessionId?: string): GlobalActionCard | null {
  const card = cards.get(actionId)
  if (!card) return null
  if (sessionId !== undefined && card.sessionId !== sessionId) return null
  if (card.status !== 'pending') return null
  card.status = 'executing'
  emitChange(card)
  kickExecutor(card)
  return structuredClone(card)
}

/** 放弃卡片：pending/executing/终态均可放弃（终态放弃仅从队列移除，不回滚已执行效果）。
 *  注意：放弃 executing 卡只做「出队 + 终态推送不再复活」，本 store 没有执行中止通道——
 *  非委派执行器（createNovel/updateSettings/updateMcp/manageSkills）仍会跑完并落盘，
 *  仅建书后置任务的委派在途执行经 IPC 层 abortDelegatedRun（registerDelegatedRun 登记的
 *  同键控制器）真正中止。 */
export function discardGlobalAction(actionId: string, sessionId?: string): boolean {
  const card = cards.get(actionId)
  if (!card) return false
  if (sessionId !== undefined && card.sessionId !== sessionId) return false
  if (card.status === 'pending') card.status = 'discarded'
  cards.delete(actionId)
  console.log(`[global-action] 确认卡已放弃 id=${actionId}`)
  return true
}

/** 清空卡片：给定 sessionId 只清该会话；省略则全量清空（列表窗关闭 / SessionManager.dispose(GLOBAL_ID) 挂点） */
export function clearGlobalActions(sessionId?: string): void {
  if (sessionId === undefined) {
    cards.clear()
    return
  }
  for (const [id, card] of cards) {
    if (card.sessionId === sessionId) cards.delete(id)
  }
}
