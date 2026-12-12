/**
 * toProfiles / profileKeyForRoute 同供应商多协议补充覆盖。
 *
 * 回归背景：OpenCode Go 按官方端点表逐模型分线（chat/completions、responses、messages 三协议并存），
 * pi-ai 的协议粒度 = 路由键粒度（模型条目无 api），挂载侧按模型生效协议拆分 profile：
 * 供应商级协议组沿用供应商 id，其余组挂 `id__api` 派生键，请求装配经 profileKeyForRoute 映射。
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

import { toProfile, toProfiles, profileKeyForRoute, checkProviderRoute } from '../../../src/main/agent/dsh-runtime'
import { resolveModelApi } from '../../../src/shared/model-endpoint'
type ProfileProvider = Parameters<typeof toProfile>[1]

function goProvider(models: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}): ProfileProvider {
  return {
    id: 'opencode-go',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    api: 'openai-completions',
    models,
    ...overrides,
  } as unknown as ProfileProvider
}

const missingProvider = (id: string): string => `供应商 ${id} 配置缺失`

describe('resolveModelApi 生效协议解析', () => {
  const supported = ['openai-completions', 'openai-responses', 'anthropic-messages']
  it('模型级合法值优先于供应商级', () => {
    expect(resolveModelApi('openai-responses', 'openai-completions', supported)).toBe('openai-responses')
  })
  it('模型缺席/非法时回退供应商级', () => {
    expect(resolveModelApi(undefined, 'anthropic-messages', supported)).toBe('anthropic-messages')
    expect(resolveModelApi('nope', 'anthropic-messages', supported)).toBe('anthropic-messages')
  })
  it('两级均非法时回退 openai-completions（与 toProfile 同口径）', () => {
    expect(resolveModelApi('nope', 'nope', supported)).toBe('openai-completions')
    expect(resolveModelApi(undefined, undefined, supported)).toBe('openai-completions')
  })
})

describe('toProfiles 协议分组挂载', () => {
  it('单协议供应商：单组且键为供应商 id（与历史 toProfile 一致）', () => {
    const provider = goProvider([{ id: 'own-model-a', name: 'Flash' }])
    const groups = toProfiles('opencode-go', provider)
    expect(groups.map(g => g.key)).toEqual(['opencode-go'])
    expect(groups[0].profile.api).toBe('openai-completions')
    expect(groups[0].profile.models!.map(m => m.id)).toEqual(['own-model-a'])
    expect(toProfile('opencode-go', provider)).toEqual(groups[0].profile)
  })

  it('混合协议：默认组沿用供应商 id，其余组挂派生键', () => {
    const provider = goProvider([
      { id: 'own-model-a' },
      { id: 'own-model-b', api: 'openai-responses' },
      { id: 'own-model-c', api: 'anthropic-messages' },
    ])
    const groups = toProfiles('opencode-go', provider)
    expect(groups.map(g => g.key)).toEqual([
      'opencode-go',
      'opencode-go__openai-responses',
      'opencode-go__anthropic-messages',
    ])
    expect(groups.map(g => g.profile.api)).toEqual([
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
    ])
    expect(groups[0].profile.models!.map(m => m.id)).toEqual(['own-model-a'])
    expect(groups[1].profile.models!.map(m => m.id)).toEqual(['own-model-b'])
  })

  it('派生组与默认组共享凭据引用与请求头注入（同一供应商同一 Key）', () => {
    const provider = goProvider([{ id: 'own-model-b', api: 'openai-responses' }])
    const groups = toProfiles('opencode-go', provider)
    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('opencode-go__openai-responses')
    const solo = toProfiles('solo', goProvider([{ id: 'm1' }], { id: 'solo' }))
    expect(groups[0].profile.apiKeyEnv).not.toBe(solo[0].profile.apiKeyEnv)
    expect(groups[0].profile.headers?.['x-opencode-session']).toMatch(/^inkmind-/)
    expect(groups[0].profile.headers?.['user-agent']).toBeTruthy()
  })

  it('非法模型级 api 不建派生组（继承供应商组）', () => {
    const provider = goProvider([{ id: 'm1', api: 'nope' }])
    expect(toProfiles('opencode-go', provider).map(g => g.key)).toEqual(['opencode-go'])
  })

  it('toProfile 混合供应商：仅返回默认组（其余组经 toProfiles 挂载）', () => {
    const provider = goProvider([
      { id: 'own-model-a' },
      { id: 'own-model-b', api: 'openai-responses' },
    ])
    expect(toProfile('opencode-go', provider)?.models?.map(m => m.id)).toEqual(['own-model-a'])
  })
})

describe('profileKeyForRoute 请求装配映射', () => {
  function providers(): Map<string, ProfileProvider> {
    return new Map<string, ProfileProvider>([[
      'opencode-go',
      goProvider([
        { id: 'own-model-a' },
        { id: 'own-model-b', api: 'openai-responses' },
      ]),
    ]])
  }
  it('默认组模型回供应商 id，覆盖模型回派生键', () => {
    const map = providers()
    expect(profileKeyForRoute(map, 'opencode-go', 'own-model-a')).toBe('opencode-go')
    expect(profileKeyForRoute(map, 'opencode-go', 'own-model-b')).toBe('opencode-go__openai-responses')
  })
  it('未知供应商/未知模型/原生协议回退供应商 id（门侧中文报错先行）', () => {
    const map = providers()
    expect(profileKeyForRoute(map, 'ghost', 'm1')).toBe('ghost')
    expect(profileKeyForRoute(map, 'opencode-go', 'ghost-model')).toBe('opencode-go')
    map.set('deepseek-official', { id: 'deepseek-official', api: 'deepseek-native', models: [{ id: 'deepseek-chat' }] } as unknown as ProfileProvider)
    expect(profileKeyForRoute(map, 'deepseek-official', 'deepseek-chat')).toBe('deepseek-official')
  })
})

describe('checkProviderRoute 跨组校验', () => {
  it('派生组模型放行（历史单 profile 口径会误拒）', () => {
    const provider = goProvider([
      { id: 'own-model-a' },
      { id: 'own-model-b', api: 'openai-responses' },
    ])
    expect(checkProviderRoute('opencode-go', provider, 'own-model-a', missingProvider)).toBeNull()
    expect(checkProviderRoute('opencode-go', provider, 'own-model-b', missingProvider)).toBeNull()
    expect(checkProviderRoute('opencode-go', provider, 'ghost', missingProvider)).toBe('模型 ghost 未在供应商 opencode-go 的模型列表中配置')
  })
})
