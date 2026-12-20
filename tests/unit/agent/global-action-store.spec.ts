/**
 * global-action-store 单测：确认卡队列的状态机契约。
 * - 创建：pending 态 + 出厂标签（C().globalAssistant.confirmCardLabels）+ 变更事件广播（副本语义）
 * - 确认：pending → executing 立即返回并推送；执行器异步跑完落 executed/failed 再推送；
 *   执行器缺失按 failed 落地；非 pending 卡（executing/终态）重复确认返回 null（并发确认拒绝）
 * - 放弃：pending 放弃后从队列消失；executing 中放弃后执行器收尾不得把卡复活推送
 * - 清空：clearGlobalActions 清空全部卡片
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  saveGlobalAction,
  onGlobalActionChanged,
  listGlobalActions,
  getGlobalAction,
  startGlobalAction,
  discardGlobalAction,
  clearGlobalActions,
  registerGlobalActionExecutor,
} from '../../../src/main/agent/global-action-store.js'
import type { GlobalActionCard } from '../../../src/shared/types/global-assistant.js'

beforeEach(() => {
  clearGlobalActions()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

function createCard(kind: 'createNovel' | 'updateSettings' = 'createNovel', sessionId = 's-1'): GlobalActionCard {
  return saveGlobalAction({
    sessionId,
    kind,
    params: kind === 'createNovel'
      ? { name: '测试书', drafts: [] }
      : { patch: {} },
    preview: ['创建小说：测试书'],
  })
}

/** 等待指定卡的终态推送（executed/failed 命中即退订；须在 startGlobalAction 前订阅） */
function waitTerminal(id: string): Promise<GlobalActionCard> {
  const { promise, resolve } = Promise.withResolvers<GlobalActionCard>()
  const unsubscribe = onGlobalActionChanged(card => {
    if (card.id !== id) return
    if (card.status !== 'executed' && card.status !== 'failed') return
    unsubscribe()
    resolve(card)
  })
  return promise
}

/** 冲刷微任务与一轮宏任务：执行器收尾（状态落定 + 推送）在其后必然完成 */
function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 0)
  return promise
}

describe('全局助手确认卡存储', () => {
  it('创建即 pending 并带出厂标签，列表返回副本', () => {
    const card = createCard()
    expect(card.status).toBe('pending')
    expect(card.label).toBe('创建小说')
    expect(card.settledAt).toBeUndefined()

    const listed = listGlobalActions()
    expect(listed).toHaveLength(1)
    expect(listed[0].id).toBe(card.id)
    // 副本语义：改列表项不影响存储
    listed[0].preview.push('注入')
    expect(getGlobalAction(card.id)?.preview).toEqual(['创建小说：测试书'])
  })

  it('变更事件广播卡片副本，退订后不再接收', () => {
    const received: GlobalActionCard[] = []
    const unsubscribe = onGlobalActionChanged(card => received.push(card))
    const card = createCard()
    expect(received).toHaveLength(1)
    expect(received[0].id).toBe(card.id)
    // 广播副本与存储不共享引用
    received[0].status = 'executed'
    expect(getGlobalAction(card.id)?.status).toBe('pending')

    unsubscribe()
    createCard()
    expect(received).toHaveLength(1)
  })

  it('确认执行：立即返回 executing 并推送，执行器完成后落 executed 再推送', async () => {
    registerGlobalActionExecutor('createNovel', async () => ({ ok: true, message: '已创建', novelId: '测试书' }))
    const card = createCard()
    const terminal = waitTerminal(card.id)
    const pushed: GlobalActionCard[] = []
    const unsubscribe = onGlobalActionChanged(item => pushed.push(item))

    const started = startGlobalAction(card.id)
    expect(started?.status).toBe('executing')
    expect(started?.settledAt).toBeUndefined()
    expect(getGlobalAction(card.id)?.status).toBe('executing')

    const settled = await terminal
    unsubscribe()
    expect(settled.status).toBe('executed')
    expect(settled.result).toEqual({ ok: true, message: '已创建', novelId: '测试书' })
    expect(settled.settledAt).toBeDefined()
    // 推送序列：创建 pending → executing → executed（终态卡面由推送送达渲染层）
    expect(pushed.map(item => item.status)).toEqual(['executing', 'executed'])
  })

  it('确认执行：执行器抛错落 failed 并保留中文原因', async () => {
    registerGlobalActionExecutor('createNovel', async () => { throw new Error('已存在同名小说「测试书」') })
    const card = createCard()
    const terminal = waitTerminal(card.id)
    expect(startGlobalAction(card.id)?.status).toBe('executing')
    const settled = await terminal
    expect(settled.status).toBe('failed')
    expect(settled.result?.ok).toBe(false)
    expect(settled.result?.message).toBe('已存在同名小说「测试书」')
  })

  it('确认执行：执行器缺失按 failed 落地（防御态）', async () => {
    const card = createCard('updateSettings')
    // updateSettings 执行器未注册（模块级注册表按 kind 覆盖，此 kind 全程未注入）
    const pushed: GlobalActionCard[] = []
    const unsubscribe = onGlobalActionChanged(item => pushed.push(item))
    const terminal = waitTerminal(card.id)
    // 执行器查找同步抛错（异步收尾函数在首个 await 前失败）：确认被受理（返回非 null）但快照已落 failed，
    // 状态机仍先广播 executing 再广播 failed——渲染层据终态快照与推送的到达竞态做回退防护
    const started = startGlobalAction(card.id)
    expect(started).not.toBeNull()
    expect(started?.status).toBe('failed')
    const settled = await terminal
    unsubscribe()
    expect(settled.status).toBe('failed')
    expect(settled.result?.ok).toBe(false)
    expect(settled.result?.message).toContain('无执行器')
    expect(settled.settledAt).toBeDefined()
    expect(pushed.map(item => item.status)).toEqual(['executing', 'failed'])
    // 无执行器不得把卡留在 executing：终态卡再次确认仍被拒绝
    expect(startGlobalAction(card.id)).toBeNull()
  })

  it('重复确认：非 pending 卡返回 null', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    registerGlobalActionExecutor('createNovel', async () => {
      await gate
      return { ok: true, message: '完成' }
    })
    const card = createCard()
    const terminal = waitTerminal(card.id)
    expect(startGlobalAction(card.id)?.status).toBe('executing')
    // 执行器挂起期间卡处于 executing：并发确认被拒绝
    expect(startGlobalAction(card.id)).toBeNull()
    release()
    expect((await terminal).status).toBe('executed')
    // 终态卡再次确认同样拒绝
    expect(startGlobalAction(card.id)).toBeNull()
    // 未知 id 拒绝
    expect(startGlobalAction('nope')).toBeNull()
  })

  it('放弃：pending 卡移除且列表清空，未知 id 返回 false', () => {
    const card = createCard()
    expect(discardGlobalAction(card.id)).toBe(true)
    expect(listGlobalActions()).toEqual([])
    expect(getGlobalAction(card.id)).toBeNull()
    expect(discardGlobalAction(card.id)).toBe(false)
  })

  it('executing 中放弃：执行器收尾不推送，已出队的卡不复活', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const { promise: executed, resolve: markExecuted } = Promise.withResolvers<void>()
    registerGlobalActionExecutor('createNovel', async () => {
      await gate
      markExecuted()
      return { ok: true, message: '已创建' }
    })
    const card = createCard()
    expect(startGlobalAction(card.id)?.status).toBe('executing')
    expect(discardGlobalAction(card.id)).toBe(true)

    const pushed: GlobalActionCard[] = []
    const unsubscribe = onGlobalActionChanged(item => pushed.push(item))
    release()
    await executed
    await flush()
    unsubscribe()
    // 卡已出队：终态收尾静默（推送会让渲染层 upsert 复活已移除的卡）
    expect(pushed).toEqual([])
    expect(listGlobalActions()).toEqual([])
  })

  it('清空：clearGlobalActions 移除全部卡片', () => {
    createCard()
    createCard('updateSettings')
    expect(listGlobalActions()).toHaveLength(2)
    clearGlobalActions()
    expect(listGlobalActions()).toEqual([])
  })

  it('会话隔离：列表/确认/放弃/按会话清空互不影响其它会话', async () => {
    const a = createCard('createNovel', 'session-a')
    const b = createCard('createNovel', 'session-b')
    // 卡片携带归属会话
    expect(a.sessionId).toBe('session-a')
    expect(b.sessionId).toBe('session-b')
    // 列表按会话过滤
    expect(listGlobalActions('session-a').map(card => card.id)).toEqual([a.id])
    expect(listGlobalActions('session-b').map(card => card.id)).toEqual([b.id])
    expect(listGlobalActions().map(card => card.id)).toEqual([a.id, b.id])
    // 跨会话确认被拒（卡保持 pending，仍可在归属会话确认）
    expect(startGlobalAction(a.id, 'session-b')).toBeNull()
    expect(getGlobalAction(a.id)?.status).toBe('pending')
    // 跨会话放弃被拒（卡不删除）
    expect(discardGlobalAction(a.id, 'session-b')).toBe(false)
    expect(getGlobalAction(a.id)?.status).toBe('pending')
    // 按会话清空只清目标会话
    clearGlobalActions('session-a')
    expect(listGlobalActions('session-a')).toEqual([])
    expect(listGlobalActions('session-b').map(card => card.id)).toEqual([b.id])
    // 归属会话可正常确认
    expect(startGlobalAction(b.id, 'session-b')?.status).toBe('executing')
    await flush()
  })
})
