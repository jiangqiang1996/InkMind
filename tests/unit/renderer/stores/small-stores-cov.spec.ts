/**
 * 小型 store 覆盖率补漏单测：agentSuggestions / aiMode / persisted-config / selectionActions。
 *
 * 只补既有 spec 未走到的防御分支（均为真实运行中难以自然到达的空值/竞态兜底臂）：
 * - aiMode.setTask：已存在不同 taskId 的拒绝臂与同 taskId 幂等臂；clear 的 expectedTaskId 守卫两臂
 * - persisted-config.reload：在途 load 以失败结算时吞掉拒绝（.catch 兜底回调）后发起全新读取
 * - selectionActions.normalize：IPC 响应缺失 actions 字段时 `payload ?? []` 的空值回退臂
 * - agentSuggestions.suggestionsFor：落盘表缺失代理键时回退出厂表的兜底臂
 *   （内置键由归一化保证齐全，真实可达场景是注册表长出的自定义代理尚未落表，经替换 persisted-config 工厂注入稀疏表触发）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setActivePinia, createPinia } from 'pinia'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import { useSelectionActionsStore } from '@/renderer/stores/selectionActions'
import { createPersistedConfig } from '@/renderer/stores/persisted-config'
import { defaultSelectionActions } from '@/shared/selection-actions'
import { C } from '@/shared/app-config'
import type { AppConstants } from '@/shared/app-constants'

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('@/renderer/stores/persisted-config')
  vi.resetModules()
})

describe('aiMode store 守卫分支', () => {
  it('setTask 已存在不同 taskId 时拒绝写入；相同 taskId 幂等通过', () => {
    const store = useAiModeStore()
    store.activate('assistant', 'task-1')
    // 拒绝臂：在途任务与来路 taskId 不一致，不得覆盖
    store.setTask('task-2', 'assistant')
    expect(store.taskId).toBe('task-1')
    // 幂等臂：同 taskId 重复设置不报错、值不变
    store.setTask('task-1', 'assistant')
    expect(store.taskId).toBe('task-1')
    expect(store.activeMode).toBe('assistant')
  })

  it('setTask 指定模式与当前激活模式不符时不做任何事', () => {
    const store = useAiModeStore()
    store.activate('assistant')
    store.setTask('task-9', 'chat')
    expect(store.taskId).toBeNull()
    expect(store.activeMode).toBe('assistant')
  })

  it('clear 带 expectedTaskId：不匹配时保持原状，匹配时正常清空', () => {
    const store = useAiModeStore()
    store.activate('chat', 'task-3')
    // 拒绝臂：期望 taskId 与当前不符（迟到的 clear 不得误杀新任务）
    store.clear('chat', 'task-other')
    expect(store.activeMode).toBe('chat')
    expect(store.taskId).toBe('task-3')
    // 匹配臂：正常清空两者
    store.clear('chat', 'task-3')
    expect(store.activeMode).toBeNull()
    expect(store.taskId).toBeNull()
    expect(store.isRunning).toBe(false)
  })
})

interface Items {
  entries: string[]
}

/** 出厂默认：每次调用产出新副本（与真实 store 的 fallback 同契约） */
function makeFallback(): Items {
  return { entries: ['fallback'] }
}

/** 测试归一化：合法形状逐字段拷贝，缺失/损坏回退出厂默认 */
function normalizePayload(payload: unknown): Items {
  const entries = (payload as { entries?: unknown } | null | undefined)?.entries
  return Array.isArray(entries) ? { entries: [...entries] as string[] } : makeFallback()
}

/** 时序控制用 deferred：精确编排 load 失败与 reload 的交错 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createPersistedConfig reload 在途失败分支', () => {
  it('在途 load 以失败结算时：reload 吞掉其拒绝并发起全新读取，最终落地新数据', async () => {
    const gate = deferred<unknown>()
    let calls = 0
    // 首次读取悬挂后失败；reload 触发的第二次读取成功返回新数据
    const read = vi.fn((): Promise<unknown> => {
      calls += 1
      return calls === 1 ? gate.promise : Promise.resolve({ entries: ['fresh'] })
    })
    const write = vi.fn(async (next: Items): Promise<unknown> => next)
    const config = createPersistedConfig<Items>({ fallback: makeFallback, normalize: normalizePayload, read, write })

    const first = config.load()
    const reloading = config.reload()
    gate.reject(new Error('网络断开'))
    await first
    await reloading

    // 在途失败被 reload 的 catch 兜底吞掉（否则产生未处理拒绝）；随后全新 load 成功
    expect(read).toHaveBeenCalledTimes(2)
    expect(config.data.value).toEqual({ entries: ['fresh'] })
    // 第二次 load 成功：error 清空、loadedOnce 置位、loading 归位
    expect(config.error.value).toBeNull()
    expect(config.loadedOnce.value).toBe(true)
    expect(config.loading.value).toBe(false)
  })

  it('在途 load 自身拒绝时：reload 吞掉该拒绝不冒泡，随后全新读取成功落地', async () => {
    const gate = deferred<unknown>()
    let readCalls = 0
    const read = vi.fn((): Promise<unknown> => {
      readCalls += 1
      return readCalls === 1 ? gate.promise : Promise.resolve({ entries: ['fresh'] })
    })
    // load 的失败降级臂内 fallback 抛错 → 在途 load promise 以拒绝结算（唯一能让 loadInFlight 拒绝的路径）
    let fallbackCalls = 0
    const fallback = vi.fn((): Items => {
      fallbackCalls += 1
      if (fallbackCalls === 2) throw new Error('配置目录爆炸')
      return makeFallback()
    })
    const write = vi.fn(async (next: Items): Promise<unknown> => next)
    const config = createPersistedConfig<Items>({ fallback, normalize: normalizePayload, read, write })

    const first = config.load()
    const reloading = config.reload()
    gate.reject(new Error('网络断开'))
    // 契约：load 不吞自身降级路径的内部错误，拒绝如实上抛
    await expect(first).rejects.toThrow('配置目录爆炸')
    // 契约：reload 不因前次在途失败而拒绝（catch 兜底吞掉），并重发全新读取
    await reloading
    expect(read).toHaveBeenCalledTimes(2)
    expect(config.data.value).toEqual({ entries: ['fresh'] })
    expect(config.error.value).toBeNull()
    expect(config.loadedOnce.value).toBe(true)
  })
})

describe('selectionActions store 空值回退分支', () => {
  it('load 响应缺失 actions 字段时回退默认配置（normalize 前 ?? [] 兜底）', async () => {
    // IPC 响应结构异常：整个响应为 undefined，read 的 ?.actions 取出 undefined
    vi.stubGlobal('window', {
      inkmind: {
        settings: {
          selectionActionsGet: vi.fn(async () => undefined),
          selectionActionsSave: vi.fn(),
        },
      },
    })
    const store = useSelectionActionsStore()
    await store.load()
    // undefined ?? [] → 空数组归一化回退默认表，且视为成功加载
    expect(store.loadedOnce).toBe(true)
    expect(store.error).toBeNull()
    expect(store.actions).toEqual(defaultSelectionActions())
  })
})

describe('agentSuggestions store 缺失代理键兜底分支', () => {
  it('落盘表缺失代理键时 suggestionsFor 回退出厂表并保持冻结浅拷贝契约', async () => {
    // 归一化保证内置代理键齐全，该兜底臂的可达场景是自定义代理（注册表长出后尚未落表）：
    // 替换 persisted-config 工厂注入稀疏表（无任何代理键）直接驱动 suggestionsFor
    vi.resetModules()
    vi.doMock('@/renderer/stores/persisted-config', async () => {
      const { ref } = await import('vue')
      return {
        createPersistedConfig: () => ({
          data: ref({}),
          loading: ref(false),
          loadedOnce: ref(true),
          saving: ref(false),
          error: ref(null),
          load: vi.fn(async () => undefined),
          reload: vi.fn(async () => undefined),
          save: vi.fn(async () => true),
        }),
      }
    })
    // 动态 import 必要：vi.doMock 仅对 mock 之后新解析的模块图生效，静态导入拿到的是未打桩实例
    // resetModules 同时重建了 @shared/app-config 副本（原 setup 填充的是旧实例）：
    // 回出厂表兜底臂走 C()，须给新实例重新装载常量
    const { setAppConstants } = await import('@/shared/app-config')
    setAppConstants(JSON.parse(readFileSync(resolve(process.cwd(), 'defaults/constants.json'), 'utf-8')) as AppConstants)
    const { useAgentSuggestionsStore } = await import('@/renderer/stores/agentSuggestions')
    // 重置的只是源码模块注册表（node_modules 的 pinia 实例不受影响）：静态 pinia 仍有效，重建 activePinia 即可
    setActivePinia(createPinia())

    const store = useAgentSuggestionsStore()
    // 缺键回退出厂默认（内置取本表、自定义取通用代理种子），且保持冻结浅拷贝契约（消费方原地修改不回渗）
    const list = store.suggestionsFor('novel-writer')
    expect(list).toEqual(C().defaultAgentSuggestions['novel-writer'])
    expect(Object.isFrozen(list)).toBe(true)
    expect(list[0]).toBeTypeOf('object')
    expect(Object.isFrozen(list[0])).toBe(true)
    expect(store.suggestionsFor('my-custom-agent')).toEqual(C().defaultAgentSuggestions[C().agents.novelGeneralId])
  })
})
