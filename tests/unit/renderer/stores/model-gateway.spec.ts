import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { C } from '@/shared/app-config'
import type { ModelGatewaySettings, ModelGatewayState } from '@/shared/types'
import { useModelGatewayStore } from '@/renderer/stores/model-gateway'

interface GatewayOption {
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

interface GatewayLoadResult {
  state: ModelGatewayState
  options: GatewayOption[]
}

function makeSettings(overrides: Partial<ModelGatewaySettings> = {}): ModelGatewaySettings {
  return {
    enabled: true,
    providerId: 'provider-a',
    modelId: 'model-a',
    requireAuth: true,
    lan: false,
    port: 3210,
    ...overrides,
  }
}

function makeState(overrides: Partial<ModelGatewayState> = {}): ModelGatewayState {
  return {
    settings: makeSettings(),
    eligible: true,
    reason: 'granted',
    online: true,
    host: '127.0.0.1',
    port: 3210,
    endpoint: 'http://127.0.0.1:3210/v1',
    lanEndpoints: [],
    key: 'gateway-key',
    model: { id: 'model-a', name: '模型甲' },
    error: '',
    ...overrides,
  }
}

function makeLoadResult(label = 'a'): GatewayLoadResult {
  return {
    state: makeState({
      settings: makeSettings({ enabled: label === 'a', port: label === 'a' ? 3210 : 3211 }),
      endpoint: `http://127.0.0.1:${label === 'a' ? 3210 : 3211}/v1`,
      key: `key-${label}`,
    }),
    options: [{
      providerId: `provider-${label}`,
      providerName: `供应商${label}`,
      modelId: `model-${label}`,
      modelName: `模型${label}`,
    }],
  }
}

function stubSettingsIpc(settings: Record<string, unknown>): void {
  vi.stubGlobal('window', { inkmind: { settings } })
}

describe('modelGateway store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('默认 draft 取出厂配置，其余状态为空且不处于加载或保存态', () => {
    const store = useModelGatewayStore()

    expect(store.state).toBeNull()
    expect(store.options).toEqual([])
    expect(store.draft).toEqual({
      enabled: C().modelGateway.defaultEnabled,
      providerId: '',
      modelId: '',
      requireAuth: C().modelGateway.defaultRequireAuth,
      lan: C().modelGateway.defaultLan,
      port: C().modelGateway.defaultPort,
    })
    expect(store.loading).toBe(false)
    expect(store.saving).toBe(false)
    expect(store.error).toBe('')
  })

  it('load 成功同步 state、options 与 settings 的独立 draft 副本，并清空旧错误', async () => {
    const result = makeLoadResult()
    const getMock = vi.fn(async () => result)
    stubSettingsIpc({ modelGatewayGet: getMock })
    const store = useModelGatewayStore()
    store.error = '上一次加载失败'

    await expect(store.load()).resolves.toBeUndefined()

    expect(getMock).toHaveBeenCalledTimes(1)
    expect(store.state).toEqual(result.state)
    expect(store.options).toEqual(result.options)
    expect(store.draft).toEqual(result.state.settings)
    expect(store.draft).not.toBe(store.state?.settings)
    expect(store.error).toBe('')
    expect(store.loading).toBe(false)

    store.draft.port = 9999
    expect(store.state?.settings.port).toBe(result.state.settings.port)
  })

  it('load 失败写入可读错误、保留已有数据并复位 loading', async () => {
    const existing = makeState({ key: 'existing-key' })
    const getMock = vi.fn(async () => { throw new Error('读取网关配置失败') })
    stubSettingsIpc({ modelGatewayGet: getMock })
    const store = useModelGatewayStore()
    store.state = existing
    store.options = [{ providerId: 'existing', providerName: '已有供应商', modelId: 'm', modelName: '已有模型' }]
    store.draft = makeSettings({ port: 4321 })

    await expect(store.load()).resolves.toBeUndefined()

    expect(getMock).toHaveBeenCalledTimes(1)
    expect(store.error).toBe('读取网关配置失败')
    expect(store.state).toEqual(existing)
    expect(store.options[0]?.providerId).toBe('existing')
    expect(store.draft.port).toBe(4321)
    expect(store.loading).toBe(false)
  })

  it('load 迟到成功被新版本丢弃，旧请求 finally 不提前清除新请求的 loading', async () => {
    const firstGate = Promise.withResolvers<GatewayLoadResult>()
    const secondGate = Promise.withResolvers<GatewayLoadResult>()
    const getMock = vi.fn<() => Promise<GatewayLoadResult>>()
      .mockImplementationOnce(() => firstGate.promise)
      .mockImplementationOnce(() => secondGate.promise)
    stubSettingsIpc({ modelGatewayGet: getMock })
    const store = useModelGatewayStore()
    const latest = makeLoadResult('b')

    const firstLoad = store.load()
    expect(store.loading).toBe(true)
    const secondLoad = store.load()
    expect(getMock).toHaveBeenCalledTimes(2)
    expect(store.loading).toBe(true)

    firstGate.resolve(makeLoadResult())
    await firstLoad

    expect(store.state).toBeNull()
    expect(store.options).toEqual([])
    expect(store.draft.providerId).toBe('')
    expect(store.error).toBe('')
    expect(store.loading).toBe(true)

    secondGate.resolve(latest)
    await secondLoad

    expect(store.state).toEqual(latest.state)
    expect(store.options).toEqual(latest.options)
    expect(store.draft).toEqual(latest.state.settings)
    expect(store.loading).toBe(false)
  })

  it('load 迟到失败被新版本丢弃，不写 error 且 finally 不清新请求的 loading', async () => {
    const firstGate = Promise.withResolvers<GatewayLoadResult>()
    const secondGate = Promise.withResolvers<GatewayLoadResult>()
    const getMock = vi.fn<() => Promise<GatewayLoadResult>>()
      .mockImplementationOnce(() => firstGate.promise)
      .mockImplementationOnce(() => secondGate.promise)
    stubSettingsIpc({ modelGatewayGet: getMock })
    const store = useModelGatewayStore()
    const latest = makeLoadResult('b')

    const firstLoad = store.load()
    const secondLoad = store.load()
    firstGate.reject(new Error('旧请求失败'))
    await firstLoad

    expect(store.error).toBe('')
    expect(store.state).toBeNull()
    expect(store.loading).toBe(true)

    secondGate.resolve(latest)
    await secondLoad

    expect(store.error).toBe('')
    expect(store.state).toEqual(latest.state)
    expect(store.loading).toBe(false)
  })

  it('save 成功提交 draft 副本，并用服务端 state 同步 state 与 draft', async () => {
    const submitted = makeSettings({ enabled: false, providerId: 'provider-b', modelId: 'model-b', lan: true, port: 4321 })
    const returned = makeState({
      settings: makeSettings({ enabled: false, providerId: 'provider-b', modelId: 'model-b', lan: true, port: 4322 }),
      port: 4322,
      endpoint: 'http://127.0.0.1:4322/v1',
    })
    const setMock = vi.fn(async (_data: ModelGatewaySettings) => returned)
    stubSettingsIpc({ modelGatewaySet: setMock })
    const store = useModelGatewayStore()
    const originalDraft = { ...submitted }
    store.draft = originalDraft
    store.error = '旧保存错误'

    await expect(store.save()).resolves.toBe(returned)

    expect(setMock).toHaveBeenCalledTimes(1)
    expect(setMock).toHaveBeenCalledWith(submitted)
    expect(setMock.mock.calls[0]?.[0]).not.toBe(originalDraft)
    expect(store.state).toEqual(returned)
    expect(store.draft).toEqual(returned.settings)
    expect(store.draft).not.toBe(store.state?.settings)
    expect(store.error).toBe('')
    expect(store.saving).toBe(false)

    store.draft.port = 9999
    expect(store.state?.settings.port).toBe(4322)
  })

  it('save 失败写 error、返回 null，保留原 state 与 draft 并复位 saving', async () => {
    const existing = makeState({ key: 'existing-key' })
    const draft = makeSettings({ port: 4567 })
    const setMock = vi.fn(async () => { throw '保存网关配置失败' })
    stubSettingsIpc({ modelGatewaySet: setMock })
    const store = useModelGatewayStore()
    store.state = existing
    store.draft = { ...draft }

    await expect(store.save()).resolves.toBeNull()

    expect(setMock).toHaveBeenCalledWith(draft)
    expect(store.error).toBe('保存网关配置失败')
    expect(store.state).toEqual(existing)
    expect(store.draft).toEqual(draft)
    expect(store.saving).toBe(false)
  })

  it('save 在途互斥：第二次调用直接返回 null，不并发发送 IPC 或清 error', async () => {
    const gate = Promise.withResolvers<ModelGatewayState>()
    const setMock = vi.fn(() => gate.promise)
    stubSettingsIpc({ modelGatewaySet: setMock })
    const store = useModelGatewayStore()
    store.error = '先前错误'

    const saving = store.save()
    expect(store.saving).toBe(true)
    expect(store.error).toBe('')

    store.error = '在途期间错误'
    await expect(store.save()).resolves.toBeNull()

    expect(setMock).toHaveBeenCalledTimes(1)
    expect(store.error).toBe('在途期间错误')
    expect(store.saving).toBe(true)

    const returned = makeState()
    gate.resolve(returned)
    await expect(saving).resolves.toBe(returned)
    expect(store.saving).toBe(false)
  })

  it.each(['save', 'rotateKey'] as const)('%s 开始时使在途 load 失效，迟到结果不能覆盖最新 state 与 draft', async action => {
    const loadGate = Promise.withResolvers<GatewayLoadResult>()
    const mutationGate = Promise.withResolvers<ModelGatewayState>()
    const getMock = vi.fn(() => loadGate.promise)
    const mutationMock = vi.fn(() => mutationGate.promise)
    stubSettingsIpc({
      modelGatewayGet: getMock,
      modelGatewaySet: mutationMock,
      modelGatewayRotate: mutationMock,
    })
    const store = useModelGatewayStore()
    const latest = makeState({ key: 'latest-key', settings: makeSettings({ enabled: false, port: 6543 }) })

    const loading = store.load()
    expect(store.loading).toBe(true)
    const mutation = store[action]()
    expect(store.loading).toBe(false)

    loadGate.resolve(makeLoadResult())
    await loading
    expect(store.state).toBeNull()
    expect(store.draft.providerId).toBe('')

    mutationGate.resolve(latest)
    await expect(mutation).resolves.toBe(latest)
    expect(store.state).toEqual(latest)
    if (action === 'save') expect(store.draft).toEqual(latest.settings)
    expect(store.loading).toBe(false)
  })

  it('rotateKey 成功只同步 state，不改 draft 或 options', async () => {
    const existingDraft = makeSettings({ enabled: false, port: 4567 })
    const existingOptions = [{ providerId: 'provider-a', providerName: '供应商甲', modelId: 'model-a', modelName: '模型甲' }]
    const rotated = makeState({ key: 'rotated-key', settings: makeSettings({ port: 5678 }) })
    const rotateMock = vi.fn(async () => rotated)
    stubSettingsIpc({ modelGatewayRotate: rotateMock })
    const store = useModelGatewayStore()
    store.draft = { ...existingDraft }
    store.options = [...existingOptions]
    store.error = '旧轮换错误'

    await expect(store.rotateKey()).resolves.toBe(rotated)

    expect(rotateMock).toHaveBeenCalledTimes(1)
    expect(store.state).toEqual(rotated)
    expect(store.draft).toEqual(existingDraft)
    expect(store.options).toEqual(existingOptions)
    expect(store.error).toBe('')
    expect(store.saving).toBe(false)
  })

  it('rotateKey 失败写 error、返回 null，保留原 state 与 draft 并复位 saving', async () => {
    const existing = makeState({ key: 'existing-key' })
    const draft = makeSettings({ port: 4567 })
    const rotateMock = vi.fn(async () => { throw new Error('轮换接入令牌失败') })
    stubSettingsIpc({ modelGatewayRotate: rotateMock })
    const store = useModelGatewayStore()
    store.state = existing
    store.draft = { ...draft }

    await expect(store.rotateKey()).resolves.toBeNull()

    expect(rotateMock).toHaveBeenCalledTimes(1)
    expect(store.error).toBe('轮换接入令牌失败')
    expect(store.state).toEqual(existing)
    expect(store.draft).toEqual(draft)
    expect(store.saving).toBe(false)
  })

  it('rotateKey 在途互斥：重复轮换直接返回 null 且不额外调用 IPC', async () => {
    const gate = Promise.withResolvers<ModelGatewayState>()
    const rotateMock = vi.fn(() => gate.promise)
    stubSettingsIpc({ modelGatewayRotate: rotateMock })
    const store = useModelGatewayStore()
    store.error = '先前错误'

    const rotating = store.rotateKey()
    expect(store.saving).toBe(true)
    expect(store.error).toBe('')

    store.error = '在途期间错误'
    await expect(store.rotateKey()).resolves.toBeNull()

    expect(rotateMock).toHaveBeenCalledTimes(1)
    expect(store.error).toBe('在途期间错误')
    expect(store.saving).toBe(true)

    const rotated = makeState({ key: 'rotated-key' })
    gate.resolve(rotated)
    await expect(rotating).resolves.toBe(rotated)
    expect(store.saving).toBe(false)
  })

  it('save 与 rotateKey 共用 saving 互斥：save 在途拒绝轮换，轮换在途拒绝保存，结束后均可重试', async () => {
    const saveGate = Promise.withResolvers<ModelGatewayState>()
    const rotateGate = Promise.withResolvers<ModelGatewayState>()
    const setMock = vi.fn<() => Promise<ModelGatewayState>>()
      .mockImplementationOnce(() => saveGate.promise)
      .mockImplementation(async () => makeState({ key: 'saved-key' }))
    const rotateMock = vi.fn<() => Promise<ModelGatewayState>>()
      .mockImplementationOnce(() => rotateGate.promise)
      .mockImplementation(async () => makeState({ key: 'rotated-key' }))
    stubSettingsIpc({ modelGatewaySet: setMock, modelGatewayRotate: rotateMock })
    const store = useModelGatewayStore()

    const saving = store.save()
    await expect(store.rotateKey()).resolves.toBeNull()
    expect(setMock).toHaveBeenCalledTimes(1)
    expect(rotateMock).not.toHaveBeenCalled()
    expect(store.saving).toBe(true)

    saveGate.resolve(makeState({ key: 'saved-key' }))
    await saving
    expect(store.saving).toBe(false)

    const rotating = store.rotateKey()
    await expect(store.save()).resolves.toBeNull()
    expect(setMock).toHaveBeenCalledTimes(1)
    expect(rotateMock).toHaveBeenCalledTimes(1)
    expect(store.saving).toBe(true)

    rotateGate.resolve(makeState({ key: 'rotated-key' }))
    await rotating
    expect(store.saving).toBe(false)

    await expect(store.save()).resolves.toMatchObject({ key: 'saved-key' })
    expect(store.saving).toBe(false)
    await expect(store.rotateKey()).resolves.toMatchObject({ key: 'rotated-key' })
    expect(store.saving).toBe(false)
    expect(setMock).toHaveBeenCalledTimes(2)
    expect(rotateMock).toHaveBeenCalledTimes(2)
  })
})
