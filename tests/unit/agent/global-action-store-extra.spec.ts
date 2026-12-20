/**
 * global-action-store 补充单测：确认卡状态机的防御分支。
 * - 未知 kind 的标签回退（confirmCardLabels 无对应键时 label = kind 本身）
 * - 执行器返回 ok:false → failed；抛非 Error → result.message 为 String(err)
 * - 执行结果缺失 message 时完成日志占位 '-'
 * - 终态卡放弃：仍返回 true 且仅从队列移除（不回写 discarded）
 * - 变更事件监听器抛错：留痕不中断，其余监听器照常收到广播
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  saveGlobalAction,
  onGlobalActionChanged,
  getGlobalAction,
  startGlobalAction,
  discardGlobalAction,
  clearGlobalActions,
  registerGlobalActionExecutor,
} from '../../../src/main/agent/global-action-store.js'
import type { GlobalActionCard, GlobalActionKind, GlobalActionParams } from '../../../src/shared/types/global-assistant.js'
import { C } from '../../../src/shared/app-config.js'

const params: GlobalActionParams = { name: '测试书', drafts: [] }
const SESSION_ID = 's-1'

beforeEach(() => {
  clearGlobalActions()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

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

/** 建卡 → 确认 → 等终态推送（防御分支共用驱动） */
async function confirmToTerminal(): Promise<GlobalActionCard> {
  const card = saveGlobalAction({ sessionId: SESSION_ID, kind: 'createNovel', params, preview: [] })
  const terminal = waitTerminal(card.id)
  expect(startGlobalAction(card.id)?.status).toBe('executing')
  return terminal
}

describe('全局助手确认卡防御分支', () => {
  it('未知 kind：出厂标签缺失时 label 回退 kind 本身', () => {
    const labels = C().globalAssistant.confirmCardLabels
    const fakeKind = 'unknownKind'
    expect(fakeKind in labels).toBe(false)
    const card = saveGlobalAction({ sessionId: SESSION_ID, kind: fakeKind as GlobalActionKind, params, preview: [] })
    expect(card.label).toBe(fakeKind)
  })

  it('确认执行：执行器返回 ok:false 落 failed 并保留失败消息', async () => {
    registerGlobalActionExecutor('createNovel', async () => ({ ok: false, message: '目标已被占用' }))
    const settled = await confirmToTerminal()
    expect(settled.status).toBe('failed')
    expect(settled.result).toEqual({ ok: false, message: '目标已被占用' })
  })

  it('确认执行：执行器抛非 Error 值时 result.message 为 String(err)', async () => {
    registerGlobalActionExecutor('createNovel', async () => {
      throw '底层字符串故障'
    })
    const settled = await confirmToTerminal()
    expect(settled.status).toBe('failed')
    expect(settled.result).toEqual({ ok: false, message: '底层字符串故障' })
  })

  it('确认执行：结果缺失 message 时完成日志以 "-" 占位', async () => {
    registerGlobalActionExecutor('createNovel', async () => ({ ok: true, message: undefined as unknown as string }))
    const settled = await confirmToTerminal()
    expect(settled.status).toBe('executed')
    const logged = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n')
    expect(logged).toContain('message=-')
  })

  it('放弃：终态卡仍返回 true 且仅从队列移除（不回写 discarded）', async () => {
    registerGlobalActionExecutor('createNovel', async () => ({ ok: true, message: '已创建' }))
    const settled = await confirmToTerminal()
    expect(settled.status).toBe('executed')
    expect(discardGlobalAction(settled.id)).toBe(true)
    expect(getGlobalAction(settled.id)).toBeNull()
  })

  it('变更事件监听器抛错：留痕不中断，后续监听器照常收到广播', () => {
    const received: string[] = []
    const unsubscribeThrowing = onGlobalActionChanged(() => {
      throw new Error('监听器故障')
    })
    const unsubscribe = onGlobalActionChanged(card => received.push(card.id))
    const card = saveGlobalAction({ sessionId: SESSION_ID, kind: 'createNovel', params, preview: [] })
    expect(card.status).toBe('pending')
    expect(card.sessionId).toBe(SESSION_ID)
    expect(received).toEqual([card.id])
    expect(console.warn).toHaveBeenCalledTimes(1)
    unsubscribeThrowing()
    unsubscribe()
  })
})
