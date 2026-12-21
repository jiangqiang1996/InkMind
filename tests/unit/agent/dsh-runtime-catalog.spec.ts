/**
 * 官方目录路由（catalog）单元测试：最小 profile 装配、路由键映射、路由门、环境值收集与凭据缝解析。
 *
 * 数据源为真实 pi-ai 内置目录（版本钉死 0.87.1）：目录内容随版本漂移，本文件只钉「装配口径」
 * 与「少数稳定形态」（三个询问过的平台 id 存在性由 provider-catalog.spec.ts 覆盖）。
 */
import { describe, it, expect, vi } from 'vitest'

// dsh-runtime 传递依赖 safe-storage/local-credentials（electron）：单测以最小桩隔离
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData') },
}))
vi.mock('../../../src/main/safe-storage', () => ({
  SafeStorageHelper: {
    decrypt: vi.fn((val: string) => val),
    encrypt: vi.fn((val: string) => val),
    isAvailable: vi.fn(() => true),
  },
}))
// CredentialProvider 基类在此文件只作构造与类型面：真实基类需要完整 Service 上下文，
// 单测以桩类隔离（Service 行为由 dsh-runtime-extra.spec.ts 的引导路径覆盖）
vi.mock('@deepseek-ai/dsh-credentials', () => {
  class CredentialProvider {
    constructor(_ctx: unknown) {}
  }
  return { CredentialProvider }
})

import {
  collectCatalogEnvValues,
  checkProviderRoute,
  credentialRefFor,
  InkMindCredentialProvider,
  profileKeyForRoute,
  toProfile,
  toProfiles,
} from '../../../src/main/agent/dsh-runtime'
import { getCatalogProvider } from '../../../src/main/agent/provider-catalog'

type ProviderConfig = Parameters<typeof toProfiles>[1]

function catalogProvider(overrides: Record<string, unknown> = {}): ProviderConfig {
  return { id: 'openrouter', catalog: true, ...overrides } as unknown as ProviderConfig
}

describe('官方目录路由装配', () => {
  it('toProfiles：目录条目产出最小 profile（displayName + 已配 Key 时的 apiKeyEnv），不写 api/baseURL/models', () => {
    const groups = toProfiles('openrouter', catalogProvider(), true)
    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('openrouter')
    expect(groups[0].profile).toEqual({ displayName: 'OpenRouter', apiKeyEnv: credentialRefFor('openrouter') })
  })

  it('未配置 Key：省略 apiKeyEnv（OAuth/云凭据链认证不被引用缺失拦截）', () => {
    const groups = toProfiles('amazon-bedrock', catalogProvider({ id: 'amazon-bedrock' }), false)
    expect(groups[0].profile).toEqual({ displayName: 'Amazon Bedrock' })
  })

  it('显示名/端点/高级字段透传：端点按 pi-ai 根地址归一（剥离误贴 wire 路径），坏值消毒', () => {
    const groups = toProfiles('azure', catalogProvider({
      id: 'azure',
      name: '我的 Azure',
      baseUrl: 'https://res.openai.azure.com/openai/v1/chat/completions',
      headers: { 'x-a': '1', bad: 2 },
      compat: { supportsStore: false },
      modelOverrides: { 'az-1': { contextWindow: 1000 } },
    }), true)
    expect(groups[0].profile).toEqual({
      displayName: '我的 Azure',
      apiKeyEnv: credentialRefFor('azure'),
      baseURL: 'https://res.openai.azure.com/openai/v1',
      headers: { 'x-a': '1' },
      compat: { supportsStore: false },
      modelOverrides: { 'az-1': { contextWindow: 1000 } },
    })
  })

  it('目录模型覆盖中的无效 maxTokens 按目标窗口收敛，合法覆盖原样保留', () => {
    const groups = toProfiles('azure', catalogProvider({
      id: 'azure',
      modelOverrides: {
        'az-1': { contextWindow: 4096, maxTokens: 4096 },
        'az-2': { contextWindow: 1000 },
      },
    }), true)
    expect(groups[0].profile.modelOverrides).toEqual({
      'az-1': { contextWindow: 4096, maxTokens: 768 },
      'az-2': { contextWindow: 1000 },
    })
  })

  it('未知目录 id：不挂载（保存入口已拦截，挂载层保持单条目失败隔离）', () => {
    expect(toProfiles('not-in-catalog', catalogProvider({ id: 'not-in-catalog' }))).toEqual([])
    expect(toProfile('not-in-catalog', catalogProvider({ id: 'not-in-catalog' }))).toBeNull()
  })

  it('toProfile 缺省按已配 Key 口径（历史行为兼容）', () => {
    expect(toProfile('openrouter', catalogProvider())).toEqual({
      displayName: 'OpenRouter',
      apiKeyEnv: credentialRefFor('openrouter'),
    })
  })

  it('profileKeyForRoute：目录条目恒回供应商 id（不派生协议组）', () => {
    const providers = new Map<string, ProviderConfig>([['openrouter', catalogProvider()]])
    expect(profileKeyForRoute(providers, 'openrouter', 'any-model')).toBe('openrouter')
  })

  it('checkProviderRoute：id 与模型都必须命中当前目录', () => {
    const missing = (id: string): string => `供应商 ${id} 配置缺失`
    expect(checkProviderRoute('ghost', catalogProvider({ id: 'ghost' }), 'm', missing)).toBe('供应商 ghost 配置缺失')
    expect(checkProviderRoute('openrouter', catalogProvider(), 'ghost-model', missing))
      .toBe('模型 ghost-model 未在供应商 openrouter 的模型列表中配置')
    const modelId = getCatalogProvider('openrouter')!.models[0].id
    expect(checkProviderRoute('openrouter', catalogProvider(), modelId, missing)).toBeNull()
  })

  it('collectCatalogEnvValues：仅目录条目 + 非空字符串值，同名后写覆盖', () => {
    const providers = new Map<string, ProviderConfig>([
      ['manual', { id: 'manual', baseUrl: 'https://x', api: 'openai-completions' } as unknown as ProviderConfig],
      ['catalog', { id: 'catalog', catalog: true, env: { A: '1', B: '', C: 3 } } as unknown as ProviderConfig],
      ['catalog2', { id: 'catalog2', catalog: true, env: { A: '2', D: '4' } } as unknown as ProviderConfig],
    ])
    expect([...collectCatalogEnvValues(providers).entries()]).toEqual([['A', '2'], ['D', '4']])
  })
})

describe('目录环境值的凭据缝解析', () => {
  it('环境名与供应商 Key 两类引用分流解析，形状非法条目忽略', async () => {
    const provider = new InkMindCredentialProvider({} as never)
    provider.update(
      new Map([['openrouter', 'sk-or']]),
      new Map([['CLOUDFLARE_ACCOUNT_ID', 'acct'], ['', 'bad'], ['BLANK', '']]),
    )
    await expect(provider.resolve(credentialRefFor('openrouter'))).resolves.toEqual({ value: 'sk-or', source: 'inkmind-auth' })
    await expect(provider.resolve(credentialRefFor('CLOUDFLARE_ACCOUNT_ID'))).resolves.toEqual({ value: 'acct', source: 'inkmind-catalog-env' })
    await expect(provider.resolve(credentialRefFor('BLANK'))).resolves.toBeUndefined()
    await expect(provider.resolve('INKMIND_KEY_UNKNOWN_000000')).resolves.toBeUndefined()
    await expect(provider.describe(credentialRefFor('CLOUDFLARE_ACCOUNT_ID'))).resolves.toEqual({ configured: true, writable: false })
    await expect(provider.describe('INKMIND_KEY_UNKNOWN_000000')).resolves.toEqual({ configured: false, writable: false })
  })
})
