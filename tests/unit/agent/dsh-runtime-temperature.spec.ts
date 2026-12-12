/**
 * 代理采样温度注入（dsh-runtime installAgentTemperature）单元测试
 *
 * 钉住「温度经官方 agent/request waterfall 进入每次模型请求」的三条契约：
 * 1. 注册的就是 agent/request waterfall 监听（与官方 installModelSelection 同一事件）；
 * 2. 设置后把 temperature 写进请求配置，且不破坏 provider/model/reasoningEffort 等其它字段；
 * 3. 未设置时删除已存在的 temperature 键——resume 的种子配置含上一轮的持久化请求头，
 *    原样返回会让用户已取消的温度复活。
 */
import { describe, it, expect, vi } from 'vitest'

// dsh-runtime 传递依赖 electron / safeStorage（凭据加载）：单测以最小桩隔离
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') }
}))
vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val),
    encrypt: vi.fn((val: string) => val),
    isAvailable: vi.fn(() => true)
  }
}))

import { installAgentTemperature } from '../../../src/main/agent/agent-temperature'

type LlmCallConfigLike = Record<string, unknown>
type RequestHandler = (payload: unknown, next: () => Promise<LlmCallConfigLike>) => Promise<LlmCallConfigLike>

/**
 * 最小 agentCtx 桩 + waterfall 驱动：按官方语义收集全部 agent/request 监听，
 * 后注册者包裹先注册者（它的 next() 拿到前者的产出），种子配置由最后一个 next() 给出。
 * 这样可同时验证「与官方 selection 监听叠加时互不覆盖」。
 */
function captureChain(): { ctx: Parameters<typeof installAgentTemperature>[0]; events: string[]; run: (seed: LlmCallConfigLike) => Promise<LlmCallConfigLike> } {
  const handlers: RequestHandler[] = []
  const events: string[] = []
  const ctx = {
    on: vi.fn((event: string, listener: RequestHandler) => {
      events.push(event)
      if (event === 'agent/request') handlers.push(listener)
      return () => undefined
    })
  }
  const run = async (seed: LlmCallConfigLike): Promise<LlmCallConfigLike> => {
    let cursor = handlers.length - 1
    const next = async (): Promise<LlmCallConfigLike> => {
      const current = handlers[cursor]
      cursor -= 1
      return cursor < 0 ? current({}, async () => seed) : current({}, next)
    }
    return next()
  }
  return { ctx: ctx as unknown as Parameters<typeof installAgentTemperature>[0], events, run }
}

const seed = { provider: 'p1', model: 'm1', reasoningEffort: 'high', maxTokens: 8192 }

describe('installAgentTemperature', () => {
  it('注册的是 agent/request waterfall 监听（与官方 installModelSelection 同一事件）', () => {
    const { ctx, events } = captureChain()
    installAgentTemperature(ctx, 0.7)
    expect(events).toEqual(['agent/request'])
  })

  it('设置后把 temperature 写进请求配置，其它字段原样保留', async () => {
    const { ctx, run } = captureChain()
    installAgentTemperature(ctx, 0.7)
    expect(await run({ ...seed })).toEqual({ ...seed, temperature: 0.7 })
  })

  it('未设置时删除配置里已存在的 temperature（取消设置不得借 resume 种子复活）', async () => {
    const { ctx, run } = captureChain()
    installAgentTemperature(ctx, undefined)
    const request = await run({ ...seed, temperature: 1.4 })
    expect('temperature' in request).toBe(false)
    expect(request).toEqual(seed)
  })

  it('与链上其它 listener 叠加：只裁温度一个维度，改写路由的监听不受影响', async () => {
    const { ctx, run, events } = captureChain()
    // 官方 selection 同款监听：改写 provider/model/effort（先注册，被本监听包裹）
    ctx.on?.call(null, 'agent/request', async (_payload: unknown, next: () => Promise<LlmCallConfigLike>) => {
      const resolved = await next()
      return { ...resolved, model: 'switched', reasoningEffort: 'low' }
    })
    installAgentTemperature(ctx, 0.2)
    expect(events).toHaveLength(2)
    expect(await run({ ...seed })).toEqual({ ...seed, model: 'switched', reasoningEffort: 'low', temperature: 0.2 })
  })
})
